/**
 * @resido/core/ports — Host-agnostic tiered Ports & Adapters contract (zero runtime deps).
 *
 * Defines capability flags and optional/required port interfaces so @resido/core remains
 * pure while platform adapters (@resido/dsh, @resido/claude, @resido/mcp) implement host-native seams.
 */

export const DEFAULT_HOST_CAPABILITIES = Object.freeze({
  surfaceReplace: false,
  intraTurnPrune: false,
  imageOffload: false,
  liveSystemContext: false,
  pushRecall: false,
  subagentLifecycle: false,
  overflowRecovery: false,
  nativeCommands: false,
  nativeProjections: false,
});

const DEFAULT_MUSTKEEP_HEADER = "〔未结事项·必保留〕";

const PORT_METHOD_SPECS = Object.freeze({
  storagePath: ["resolveDataRoot"],
  sessionContext: ["getSessionId"],
  authoritySource: ["readMustKeep"],
  tokenMeter: ["measureSession", "estimateEvent"],
  distillModel: ["complete"],
  contextMutation: [],
  memoryStore: ["listMemories", "createMemory"],
  hostState: ["get", "set"],
  embedding: ["embed"],
});

/** Create a no-op EmbeddingPort so Core runs zero-dep FTS5 + entity-graph recall by default. */
export function createNoopEmbeddingPort() {
  return Object.freeze({
    isAvailable: () => false,
    dimensions: 0,
    modelId: "none",
    embed: async () => [],
  });
}

/** Create a no-op TokenMeterPort so Core falls back cleanly to built-in heuristics. */
export function createNoopTokenMeterPort() {
  return Object.freeze({
    isAvailable: () => false,
    measureSession: () => null,
    estimateEvent: () => null,
    resolveContextWindow: () => null,
  });
}

/** Create a no-op AuthoritySourcePort returning the canonical `no-source` envelope. */
export function createNoopAuthoritySourcePort() {
  const emptyResult = () => ({
    status: "no-source",
    scopeMode: "none",
    dir: "",
    header: DEFAULT_MUSTKEEP_HEADER,
    lines: [],
    markers: [],
    items: [],
    total: 0,
    shown: 0,
    peerHeader: "",
    peerLines: [],
    peerItems: [],
    peerTotal: 0,
    peerShown: 0,
    filtered: {},
  });
  return Object.freeze({
    readMustKeep: emptyResult,
    readRecentSettledTasks: () => ({ lines: [], text: "" }),
    resolveSessionCwd: () => "",
  });
}

/**
 * Validate a host adapter object and any supplied port implementations.
 * Throws a descriptive TypeError if required fields or port methods are malformed.
 */
export function validateHostAdapter(adapter) {
  if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) {
    throw new TypeError("ResidoHostAdapter must be a plain object");
  }
  if (typeof adapter.host !== "string" || !adapter.host.trim()) {
    throw new TypeError("ResidoHostAdapter.host must be a non-empty string");
  }
  if (adapter.capabilities !== undefined) {
    if (!adapter.capabilities || typeof adapter.capabilities !== "object" || Array.isArray(adapter.capabilities)) {
      throw new TypeError("ResidoHostAdapter.capabilities must be an object");
    }
    for (const [key, val] of Object.entries(adapter.capabilities)) {
      if (typeof val !== "boolean") {
        throw new TypeError(`ResidoHostAdapter.capabilities.${key} must be a boolean`);
      }
    }
  }
  for (const [portName, methods] of Object.entries(PORT_METHOD_SPECS)) {
    const port = adapter[portName];
    if (port === undefined || port === null) continue;
    if (typeof port !== "object" || Array.isArray(port)) {
      throw new TypeError(`ResidoHostAdapter.${portName} must be an object`);
    }
    for (const methodName of methods) {
      if (typeof port[methodName] !== "function") {
        throw new TypeError(`ResidoHostAdapter.${portName}.${methodName} must be a function`);
      }
    }
  }
  return adapter;
}

/**
 * Build a validated, frozen ResidoHostAdapter with default capabilities and no-op optional ports.
 */
export function createHostAdapter(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new TypeError("createHostAdapter spec must be a plain object");
  }
  const mergedCaps = { ...DEFAULT_HOST_CAPABILITIES };
  if (spec.capabilities && typeof spec.capabilities === "object" && !Array.isArray(spec.capabilities)) {
    for (const [key, val] of Object.entries(spec.capabilities)) {
      mergedCaps[key] = val;
    }
  }
  const adapter = {
    host: spec.host,
    capabilities: Object.freeze(mergedCaps),
    storagePath: spec.storagePath ?? null,
    sessionContext: spec.sessionContext ?? null,
    authoritySource: spec.authoritySource ?? createNoopAuthoritySourcePort(),
    tokenMeter: spec.tokenMeter ?? createNoopTokenMeterPort(),
    distillModel: spec.distillModel ?? null,
    contextMutation: spec.contextMutation ?? null,
    memoryStore: spec.memoryStore ?? null,
    hostState: spec.hostState ?? null,
    embedding: spec.embedding ?? null,
  };
  validateHostAdapter(adapter);
  return Object.freeze(adapter);
}

export default {
  DEFAULT_HOST_CAPABILITIES,
  createNoopTokenMeterPort,
  createNoopAuthoritySourcePort,
  createNoopEmbeddingPort,
  validateHostAdapter,
  createHostAdapter,
};
