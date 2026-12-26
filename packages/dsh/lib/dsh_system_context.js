/**
 * @resido/dsh/lib/dsh_system_context.js — Cache-safe dynamic memory delivery via `ctx.systemPrompt.context()`.
 *
 * Uses DSH's native PromptContext seam so live protected/locked memories are assembled in a
 * cache-friendly slot instead of appending duplicate `runtime-context` user messages on every
 * `agent/pre-step`. Falls back cleanly to `createLiveMemorySync` when `ctx.systemPrompt.context`
 * is absent.
 */
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile } from "./distill.js";
import { isInternalSystemSession } from "./compact.js";
import { evaluateLiveMemoryPatch } from "./live_sync.js";

export const SYSTEM_PROMPT_CONTEXT_NAME = "resido:live-memory";
export const DEFAULT_SYSTEM_PROMPT_CONTEXT_ORDER = 60;
const DEFAULT_MAX_TOKENS = 800;

/**
 * Pure helper: render the live protected/locked memory snapshot text for a session.
 * Returns empty string when there is nothing pending to deliver (DSH omits empty context).
 */
export function buildLiveMemoryContextText({
  store,
  session,
  sessionId,
  maxTokens = DEFAULT_MAX_TOKENS,
} = {}) {
  const ev = evaluateLiveMemoryPatch({
    store,
    session,
    sessionId,
    messages: [],
    maxTokens,
  });
  if (ev && ev.shouldInject && !ev.revoked && ev.text) {
    return ev.text;
  }
  return "";
}

/**
 * Register `resido:live-memory` on `ctx.systemPrompt.context()` if available.
 * Returns `{ active, channel, dispose }`.
 */
export function registerDshLiveMemoryContext(ctx, opts = {}) {
  const {
    bridgeDir,
    store,
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    sessionFileFn = defaultSessionFile,
    order = DEFAULT_SYSTEM_PROMPT_CONTEXT_ORDER,
    maxTokens = DEFAULT_MAX_TOKENS,
    log = () => {},
  } = opts || {};

  let systemPrompt = opts.systemPrompt || null;
  if (!systemPrompt && ctx) {
    try {
      systemPrompt = ctx.systemPrompt ?? (typeof ctx.get === "function" ? ctx.get("systemPrompt") : null);
    } catch (_err) {
      void _err;
      systemPrompt = null;
    }
  }

  if (!systemPrompt || typeof systemPrompt.context !== "function") {
    return { active: false, channel: "pre-step", dispose: () => {} };
  }

  const rawDisposer = systemPrompt.context({
    name: SYSTEM_PROMPT_CONTEXT_NAME,
    order,
    text: (assembleCtx) => {
      try {
        if (!store || gateStateFn(bridgeDir) !== "on") return undefined;
        const session = (assembleCtx && (assembleCtx.session || (assembleCtx.agent && assembleCtx.agent.session))) || null;
        const sid = String(
          (assembleCtx && assembleCtx.sessionId)
          || (session && (session.id || session.sessionId))
          || "",
        ).trim();
        if (!sid || isInternalSystemSession(session || sid)) return undefined;
        const sp = sessionFileFn(sid);
        if (sp) {
          const g = sessionGateFn(bridgeDir, sp);
          if (!g || !g.allowed) return undefined;
        }
        const txt = buildLiveMemoryContextText({ store, session, sessionId: sid, maxTokens });
        return txt || undefined;
      } catch (_err) {
        void _err;
        return undefined;
      }
    },
  });

  log(`system-prompt context registered (name=${SYSTEM_PROMPT_CONTEXT_NAME}, order=${order})`);

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      if (typeof rawDisposer === "function") rawDisposer();
    } catch (_err) {
      void _err;
    }
  };

  return { active: true, channel: "system-prompt", dispose };
}

export default {
  SYSTEM_PROMPT_CONTEXT_NAME,
  DEFAULT_SYSTEM_PROMPT_CONTEXT_ORDER,
  buildLiveMemoryContextText,
  registerDshLiveMemoryContext,
};
