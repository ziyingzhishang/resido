/**
 * @resido/core/mustkeep — Host-agnostic AuthoritySource / MustKeepProvider registry.
 *
 * Host-specific open-item/goal/plan readers (e.g., DSH `superagent-mode` + `session_projcache`,
 * DSH `ctx.goal`/`ctx.planMode`, Claude Code `CLAUDE.md`) live inside each host adapter package
 * and plug in via `setDefaultMustKeepProvider()` or `opts.provider`.
 */

export const MUSTKEEP_HEADER = "〔未结事项·必保留〕";
export const PEER_MUSTKEEP_HEADER = "〔同项目其他会话未结·仅供参考，非本会话指派勿主动执行〕";

let _defaultMustKeepProvider = null;
let _mustKeepReentrant = false;

function buildEmptyMustKeep(status = "no-source", scopeMode = "none") {
  return {
    status,
    scopeMode,
    dir: "",
    header: MUSTKEEP_HEADER,
    lines: [],
    markers: [],
    items: [],
    total: 0,
    shown: 0,
    peerHeader: PEER_MUSTKEEP_HEADER,
    peerLines: [],
    peerItems: [],
    peerTotal: 0,
    peerShown: 0,
    filtered: {
      otherSession: 0,
      otherProject: 0,
      globalOrOrphan: 0,
      stalePeer: 0,
      unscopedTotalOpen: 0,
    },
  };
}

/**
 * Register a host-provided MustKeepProvider / AuthoritySourcePort so @resido/core stays
 * decoupled from host filesystems. Passing null clears the registered provider.
 */
export function setDefaultMustKeepProvider(provider) {
  _defaultMustKeepProvider = (provider && typeof provider.readMustKeep === "function") ? provider : null;
  return _defaultMustKeepProvider;
}

export function getDefaultMustKeepProvider() {
  return _defaultMustKeepProvider;
}

export function createMustKeepResolver(provider) {
  if (!provider || typeof provider.readMustKeep !== "function") {
    throw new Error("MustKeepProvider must implement readMustKeep(opts)");
  }
  return {
    readMustKeep: (opts = {}) => provider.readMustKeep(opts),
    readRecentSettledTasks: (opts = {}) => (
      typeof provider.readRecentSettledTasks === "function"
        ? provider.readRecentSettledTasks(opts)
        : { lines: [], text: "" }
    ),
    resolveSessionCwd: (sid, opts = {}) => (
      typeof provider.resolveSessionCwd === "function"
        ? provider.resolveSessionCwd(sid, opts)
        : ""
    ),
  };
}

/**
 * Read active must-keep items from the explicit `opts.provider` or the registered default provider.
 * Returns the canonical `no-source` envelope when no host provider is registered.
 */
export function readMustKeep(opts = {}) {
  const provider = (opts && opts.provider && typeof opts.provider.readMustKeep === "function")
    ? opts.provider
    : _defaultMustKeepProvider;
  if (provider && typeof provider.readMustKeep === "function" && !(opts && opts._skipProvider) && !_mustKeepReentrant) {
    _mustKeepReentrant = true;
    try {
      return provider.readMustKeep({ ...opts, _skipProvider: true });
    } finally {
      _mustKeepReentrant = false;
    }
  }
  const hasScope = !!(opts && (opts.sessionId || opts.parentSessionId || opts.cwd));
  return buildEmptyMustKeep("no-source", hasScope ? "scoped" : "unscoped");
}

/**
 * Read recently settled tasks from the explicit `opts.provider` or the registered default provider.
 * Returns empty `{ lines: [], text: "" }` when no host provider is registered.
 */
export function readRecentSettledTasks(opts = {}) {
  const explicitProvider = (opts && opts.provider && typeof opts.provider === "object") ? opts.provider : null;
  const provider = explicitProvider || _defaultMustKeepProvider;
  if (provider && !(opts && opts._skipProvider) && !_mustKeepReentrant) {
    if (typeof provider.readRecentSettledTasks !== "function") {
      return { lines: [], text: "" };
    }
    _mustKeepReentrant = true;
    try {
      return provider.readRecentSettledTasks({ ...opts, _skipProvider: true });
    } finally {
      _mustKeepReentrant = false;
    }
  }
  return { lines: [], text: "" };
}

/** Hook for host providers that maintain internal file caches; no-op in host-agnostic core. */
export function clearMustKeepCache() {
  if (_defaultMustKeepProvider && typeof _defaultMustKeepProvider.clearCache === "function") {
    try {
      _defaultMustKeepProvider.clearCache();
    } catch (_err) {
      void _err;
    }
  }
}

export default {
  MUSTKEEP_HEADER,
  PEER_MUSTKEEP_HEADER,
  setDefaultMustKeepProvider,
  getDefaultMustKeepProvider,
  createMustKeepResolver,
  readMustKeep,
  readRecentSettledTasks,
  clearMustKeepCache,
};
