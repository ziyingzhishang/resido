/**
 * @resido/dsh/lib/compact.js — DSH host adapter for compaction transactions and internal session matching.
 * Re-exports all host-agnostic helpers from `@resido/core/compact`.
 */
import {
  DISTILL_PROVIDER,
  buildSummaryBlocks,
  buildCheckpointMessage,
  registerInternalSessionMatcher,
} from "@resido/core/compact";

export * from "@resido/core/compact";

const DSH_INTERNAL_SESSION_PREFIXES = ["mnemon-run-", "mnemon-"];

/** Match DSH-specific internal background sessions (e.g., Mnemon run tasks). */
export function isDshInternalSession(sessionOrId) {
  if (!sessionOrId) return false;
  if (typeof sessionOrId === "string") {
    const s = sessionOrId.trim().toLowerCase();
    return DSH_INTERNAL_SESSION_PREFIXES.some((p) => s.startsWith(p));
  }
  const sid = String(sessionOrId.id || sessionOrId.sessionId || "").trim().toLowerCase();
  if (sid && DSH_INTERNAL_SESSION_PREFIXES.some((p) => sid.startsWith(p))) return true;
  const hdr = (sessionOrId.header && typeof sessionOrId.header === "object") ? sessionOrId.header : null;
  const origin = String((hdr && hdr.origin) || sessionOrId.origin || "").trim().toLowerCase();
  return origin === "mnemon";
}

let _defaultMatcherDisposer = registerInternalSessionMatcher(isDshInternalSession);

/** Explicitly ensure the DSH internal-session matcher is registered; returns its disposer. */
export function registerDshInternalSessionMatcher() {
  if (!_defaultMatcherDisposer) {
    _defaultMatcherDisposer = registerInternalSessionMatcher(isDshInternalSession);
  }
  return () => {
    if (_defaultMatcherDisposer) {
      const fn = _defaultMatcherDisposer;
      _defaultMatcherDisposer = null;
      fn();
    }
  };
}

/**
 * Derive the currently open turn number from a DSH Session event log.
 * Required by DSH v4 validator: compaction/start.turn must match the open turn (or null if none).
 */
export function deriveOpenTurn(session) {
  if (!session || typeof session.eventAt !== "function") return undefined;
  const MAX_SEQ = 500000;
  const safeAt = (seq) => {
    try { return session.eventAt(seq); } catch (_err) { void _err; return undefined; }
  };
  let lo = -1;
  if (Number.isInteger(session.seq) && session.seq > 0 && safeAt(session.seq - 1)) {
    lo = session.seq - 1;
  } else {
    if (!safeAt(0)) return null;
    lo = 0;
    let hi = 1;
    while (hi < MAX_SEQ && safeAt(hi)) {
      lo = hi;
      hi = Math.min(MAX_SEQ, hi * 2);
    }
    if (hi === MAX_SEQ && safeAt(hi)) {
      lo = MAX_SEQ;
    } else {
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (safeAt(mid)) lo = mid;
        else hi = mid;
      }
    }
  }
  for (let seq = lo; seq >= 0; seq--) {
    const ev = safeAt(seq);
    if (!ev) continue;
    if (ev.type === "turn/end") return null;
    if (ev.type === "turn/start") {
      return ev.data && ev.data.turn !== null && ev.data.turn !== undefined ? ev.data.turn : null;
    }
  }
  return null;
}

/**
 * Commit a DSH 4-event compaction replacement transaction on a live Session:
 *   compaction/start -> compaction/summary -> user/message(surfaceOp:replace) -> compaction/end
 */
export function applyContextRefresh(session, opts) {
  const {
    compactionId, workingSet, shadow, shadowedTokenCount,
    provider = DISTILL_PROVIDER, model = "resido-distill-v2", turn, msgId,
    focusId = null, residoMeta = null,
  } = opts || {};
  if (!session || typeof session.append !== "function") {
    return { ok: false, error: "session.append 不可用" };
  }
  if (!shadow || !Array.isArray(shadow.shadowedSeqs) || shadow.shadowedSeqs.length === 0) {
    return { ok: false, error: "shadow 区间为空" };
  }
  const derived = deriveOpenTurn(session);
  const ownerTurn = derived !== undefined ? derived : (turn ?? null);
  let startEvent;
  try {
    startEvent = session.append("compaction/start", { compactionId, turn: ownerTurn });
    const summaryEvent = session.append("compaction/summary", {
      compactionId,
      summary: buildSummaryBlocks(workingSet),
      shadowedRange: { start: shadow.startSeq, end: shadow.endSeq },
      shadowedSeqs: [...shadow.shadowedSeqs],
      shadowedTokenCount: shadowedTokenCount | 0,
      provider, model,
    });
    const checkpointMsg = buildCheckpointMessage(
      compactionId,
      workingSet,
      msgId,
      focusId,
      residoMeta && typeof residoMeta === "object" ? { v: 1, provider, ...residoMeta } : { v: 1, provider },
    );
    session.append("user/message", checkpointMsg, {
      surfaceOp: { op: "replace", startSeq: shadow.startSeq, endSeq: shadow.endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadow.shadowedSeqs],
    });
    const endEvent = session.append("compaction/end", { compactionId, turn: ownerTurn });
    return { ok: true, compactionId, startSeq: startEvent.seq, summarySeq: summaryEvent.seq, endSeq: endEvent.seq };
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 200);
    try {
      if (startEvent && typeof startEvent.seq === "number") {
        session.append("compaction/end", { compactionId, turn: ownerTurn, error: msg });
      }
    } catch (_err) {
      void _err;
    }
    return { ok: false, error: msg };
  }
}
