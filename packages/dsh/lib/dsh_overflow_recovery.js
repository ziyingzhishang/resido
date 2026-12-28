/**
 * @resido/dsh/lib/dsh_overflow_recovery.js — Official `agent/request-finish` overflow & image-offload recovery.
 *
 * Intercepts failed LLM request finishes matching `IMAGE_OFFLOAD_REQUIRED` or context-window overflow,
 * attempts targeted recovery (image/offload → intra-turn prune → forced distill refresh), and
 * returns `{ kind: "retry" }` ONLY when `session.surface.replaceGeneration` strictly advances.
 * Always delegates to `next()` on normal completion, abort, failure, or once per-turn cap is reached.
 */
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile } from "./distill.js";
import { isInternalSystemSession } from "./compact.js";
import {
  readPrunerConfig,
  pruneConsumedToolResults,
  offloadConsumedToolImages,
} from "./pruner.js";

const OVERFLOW_CODES = new Set([
  "context_length_exceeded",
  "context_window_exceeded",
  "prompt_too_long",
  "request_too_large",
  "max_tokens_exceeded",
  "input_too_long",
]);

const OVERFLOW_MSG_RE =
  /(?:context[_\s-]?length|maximum context|prompt is too long|too many tokens|exceeds? (?:the )?(?:model(?:'s)? )?context window|input length.*exceed)/i;

const DEFAULT_MAX_RECOVERIES_PER_TURN = 2;
const ATTEMPT_MAP_MAX = 256;

export function isImageOffloadFailure(failure) {
  if (!failure || typeof failure !== "object") return false;
  if (String(failure.code || "").trim().toUpperCase() === "IMAGE_OFFLOAD_REQUIRED") {
    return true;
  }
  if (Number.isSafeInteger(failure.offloadImages) && failure.offloadImages > 0) {
    return true;
  }
  return Array.isArray(failure.offloadImages) && failure.offloadImages.length > 0;
}

export function isContextOverflowFailure(failure) {
  if (!failure || typeof failure !== "object") return false;
  const code = String(failure.code || "").trim().toLowerCase();
  if (code && OVERFLOW_CODES.has(code)) return true;
  const msg = String(failure.message || "");
  return !!(msg && OVERFLOW_MSG_RE.test(msg));
}

function extractFailure(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.signal && payload.signal.aborted) return null;
  if (payload.reason !== undefined) {
    const r = payload.reason;
    if (!r || (r.kind !== "error" && r.kind !== "aborted")) return null;
    return r.failure || null;
  }
  return payload.failure || null;
}

function getSurfaceGeneration(session) {
  const s = session && session.surface;
  const g = s ? (s.replaceGeneration ?? s.replacementGeneration ?? 0) : 0;
  return Number.isFinite(Number(g)) ? Number(g) : 0;
}

function offloadOldestImagesCount(session, count) {
  if (!session || !session.surface || !Array.isArray(session.surface.nodes) || typeof session.append !== "function") {
    return false;
  }
  let remaining = count;
  const targets = [];
  for (const seq of session.surface.nodes) {
    if (remaining <= 0) break;
    const event = typeof session.eventAt === "function" ? session.eventAt(seq) : null;
    if (!event || (event.type !== "user/message" && event.type !== "tool/result")) continue;
    let message = null;
    if (typeof session.deriveEventMessage === "function") {
      try { message = session.deriveEventMessage(event); } catch (_err) { void _err; }
    }
    if (!message) message = (event.data && event.data.message) || event.data;
    const blocks = message && Array.isArray(message.content) ? message.content : null;
    if (!blocks) continue;
    const imageIndexes = [];
    let imageIndex = 0;
    for (const block of blocks) {
      if (remaining <= 0) break;
      if (block && block.type === "image") {
        if (block.offloaded !== true) {
          imageIndexes.push(imageIndex);
          remaining -= 1;
        }
        imageIndex += 1;
      }
    }
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes });
  }
  if (targets.length === 0) return false;
  session.append("image/offload", { targets });
  return true;
}

function normalizeOffloadTargets(offloadImages) {
  const targets = [];
  for (const item of offloadImages) {
    if (!item || typeof item !== "object") continue;
    const seq = Number(item.seq);
    if (!Number.isFinite(seq)) continue;
    const imageIndexes = Array.isArray(item.imageIndexes)
      ? item.imageIndexes.map(Number).filter(Number.isFinite)
      : (Number.isFinite(Number(item.imageIndex)) ? [Number(item.imageIndex)] : [0]);
    targets.push({ seq, imageIndexes });
  }
  return targets;
}

function recordAttempt(map, key, nextCount) {
  if (map.size >= ATTEMPT_MAP_MAX && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, nextCount);
}

/**
 * Create an `agent/request-finish` waterfall middleware for overflow & image-offload recovery.
 */
export function createOverflowRecovery(opts = {}) {
  const {
    bridgeDir,
    distillerRef = () => null,
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    sessionFileFn = defaultSessionFile,
    pruneFn = pruneConsumedToolResults,
    offloadFn = offloadConsumedToolImages,
    readPrunerConfigFn = readPrunerConfig,
    maxRecoveriesPerTurn = DEFAULT_MAX_RECOVERIES_PER_TURN,
    log = () => {},
  } = opts || {};

  const attemptsByTurn = new Map();

  async function middleware(payload, next) {
    try {
      const failure = extractFailure(payload);
      if (!failure) return next();
      const session = payload && payload.agent && payload.agent.session;
      const sid = String((session && (session.id || session.sessionId)) || "").trim();
      if (!session || !sid || isInternalSystemSession(session)) {
        return next();
      }
      if (gateStateFn(bridgeDir) !== "on") {
        return next();
      }
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return next();
      }

      const imgFail = isImageOffloadFailure(failure);
      const ovfFail = isContextOverflowFailure(failure);
      if (!imgFail && !ovfFail) {
        return next();
      }

      const turnKey = `${sid}:${payload.turn !== undefined ? String(payload.turn) : "0"}`;
      const used = attemptsByTurn.get(turnKey) || 0;
      if (used >= maxRecoveriesPerTurn) {
        log(`overflow-recovery: cap reached (${used}/${maxRecoveriesPerTurn}) sid=${sid.slice(0, 12)}`);
        return next();
      }

      const beforeGen = getSurfaceGeneration(session);
      const prunerCfg = readPrunerConfigFn(bridgeDir) || {};

      if (imgFail) {
        if (Number.isSafeInteger(failure.offloadImages) && failure.offloadImages > 0) {
          try {
            offloadOldestImagesCount(session, failure.offloadImages);
          } catch (_err) {
            void _err;
          }
        } else if (Array.isArray(failure.offloadImages) && failure.offloadImages.length > 0 && typeof session.append === "function") {
          const targets = normalizeOffloadTargets(failure.offloadImages);
          if (targets.length > 0) {
            try {
              session.append("image/offload", { targets });
            } catch (_err) {
              void _err;
            }
          }
        }
        if (getSurfaceGeneration(session) <= beforeGen) {
          try {
            offloadFn(session, {
              ...prunerCfg,
              imageOffloadEnabled: true,
              imageOffloadMinBatchImages: 1,
              imageOffloadKeepRecentTurns: 0,
              imageOffloadKeepRecentImages: 0,
            });
          } catch (_err) {
            void _err;
          }
        }
      }

      if (ovfFail || getSurfaceGeneration(session) <= beforeGen) {
        try {
          pruneFn(session, {
            ...prunerCfg,
            enabled: true,
            minBatchTokens: 1,
            kvGateEnabled: false,
          });
        } catch (_err) {
          void _err;
        }
        if (getSurfaceGeneration(session) <= beforeGen) {
          const dist = typeof distillerRef === "function" ? distillerRef() : distillerRef;
          if (dist) {
            try {
              if (typeof dist.triggerRefresh === "function") {
                await dist.triggerRefresh(session, { force: true, reason: "overflow-recovery" });
              } else if (typeof dist.manualRefresh === "function") {
                await dist.manualRefresh(session, { mode: "distill", force: true });
              }
            } catch (_err) {
              void _err;
            }
          }
        }
      }

      const afterGen = getSurfaceGeneration(session);
      if (afterGen > beforeGen) {
        recordAttempt(attemptsByTurn, turnKey, used + 1);
        log(`overflow-recovery: retry sid=${sid.slice(0, 12)} gen=${beforeGen}->${afterGen} attempt=${used + 1}/${maxRecoveriesPerTurn} img=${imgFail} ovf=${ovfFail}`);
        return { kind: "retry" };
      }

      log(`overflow-recovery: surface unchanged (gen=${afterGen}) sid=${sid.slice(0, 12)}, passing through`);
      return next();
    } catch (_err) {
      void _err;
      return next();
    }
  }

  return { middleware };
}

export default {
  isImageOffloadFailure,
  isContextOverflowFailure,
  createOverflowRecovery,
};
