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

  const buildTextFn = (boundSession = null) => (assembleCtx) => {
    try {
      if (!store || gateStateFn(bridgeDir) !== "on") return "";
      const ctxObj = (assembleCtx && typeof assembleCtx === "object" && !Array.isArray(assembleCtx))
        ? assembleCtx
        : null;
      const session = boundSession
        || (ctxObj && (ctxObj.session || (ctxObj.agent && ctxObj.agent.session)))
        || null;
      const sid = String(
        (boundSession && (boundSession.id || boundSession.sessionId))
        || (ctxObj && ctxObj.sessionId)
        || (session && (session.id || session.sessionId))
        || "",
      ).trim();
      if (!sid || isInternalSystemSession(session || sid)) return "";
      const spFile = sessionFileFn(sid);
      if (spFile) {
        const g = sessionGateFn(bridgeDir, spFile);
        if (!g || !g.allowed) return "";
      }
      const txt = buildLiveMemoryContextText({ store, session, sessionId: sid, maxTokens });
      return typeof txt === "string" ? txt : "";
    } catch (_err) {
      void _err;
      return "";
    }
  };

  let active = false;
  let disposed = false;
  let rawDisposer = null;
  let injectDispose = null;
  let agentCreatedDispose = null;
  const agentDisposers = new Set();

  const registerSpec = (sp, boundSession = null) => sp.context({
    name: SYSTEM_PROMPT_CONTEXT_NAME,
    order,
    interpolate: false,
    text: buildTextFn(boundSession),
  });

  const registerOn = (sp) => {
    if (disposed || rawDisposer || !sp || typeof sp.context !== "function") return null;
    try {
      const d = registerSpec(sp, null);
      rawDisposer = typeof d === "function" ? d : null;
      active = true;
      log(`system-prompt context registered (name=${SYSTEM_PROMPT_CONTEXT_NAME}, order=${order})`);
      if (typeof opts.onActivate === "function") {
        try { opts.onActivate(); } catch (_err) { void _err; }
      }
      return () => {
        if (rawDisposer) {
          const fn = rawDisposer;
          rawDisposer = null;
          try { fn(); } catch (_err) { void _err; }
        }
        active = false;
      };
    } catch (_err) {
      void _err;
      active = false;
      return null;
    }
  };

  if (ctx && typeof ctx.on === "function") {
    try {
      agentCreatedDispose = ctx.on("agent/created", ({ agent } = {}) => {
        try {
          if (disposed || !agent || !agent.ctx || !agent.session) return;
          const agentSp = agent.ctx.systemPrompt ?? (typeof agent.ctx.get === "function" ? agent.ctx.get("systemPrompt") : null);
          if (!agentSp || typeof agentSp.context !== "function") return;
          const d = registerSpec(agentSp, agent.session);
          if (typeof d === "function") {
            const wrapped = () => {
              agentDisposers.delete(wrapped);
              try { d(); } catch (_err) { void _err; }
            };
            if (agentDisposers.size >= 512) {
              const oldest = agentDisposers.values().next().value;
              if (oldest) oldest();
            }
            agentDisposers.add(wrapped);
            if (typeof agent.ctx.effect === "function") {
              try { agent.ctx.effect(() => wrapped, "resido:live-memory-agent"); } catch (_err) { void _err; }
            }
          }
        } catch (_err) {
          void _err;
        }
      }, { global: true });
    } catch (_err) {
      void _err;
      agentCreatedDispose = null;
    }
  }

  if (systemPrompt && typeof systemPrompt.context === "function") {
    registerOn(systemPrompt);
  } else if (ctx && typeof ctx.inject === "function") {
    try {
      injectDispose = ctx.inject(["systemPrompt"], (scope) => registerOn(scope && scope.systemPrompt));
    } catch (_err) {
      void _err;
      injectDispose = null;
    }
  } else if (!agentCreatedDispose) {
    return { active: false, channel: "pre-step", dispose: () => {} };
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      if (typeof agentCreatedDispose === "function") agentCreatedDispose();
    } catch (_err) {
      void _err;
    }
    agentCreatedDispose = null;
    for (const fn of [...agentDisposers]) {
      try { fn(); } catch (_err) { void _err; }
    }
    agentDisposers.clear();
    try {
      if (typeof injectDispose === "function") injectDispose();
      else if (injectDispose && typeof injectDispose.dispose === "function") injectDispose.dispose();
    } catch (_err) {
      void _err;
    }
    injectDispose = null;
    if (rawDisposer) {
      const fn = rawDisposer;
      rawDisposer = null;
      try { fn(); } catch (_err) { void _err; }
    }
    active = false;
  };

  return {
    get active() { return active; },
    get channel() { return active ? "system-prompt" : "pre-step"; },
    dispose,
  };
}

export default {
  SYSTEM_PROMPT_CONTEXT_NAME,
  DEFAULT_SYSTEM_PROMPT_CONTEXT_ORDER,
  buildLiveMemoryContextText,
  registerDshLiveMemoryContext,
};
