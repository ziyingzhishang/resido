/**
 * TypeScript declarations for @resido/core (v0.7.0).
 * Pure Node.js >= 24 + built-in node:sqlite (Schema v12, WAL + FTS5), zero external runtime dependencies.
 */

export type MemorySlot =
  | "constraint"
  | "decision"
  | "goal"
  | "progress"
  | "open_issue"
  | "next_step"
  | "note";

export type MemoryScope = "session" | "project" | "global";
export type MemoryStatus = "active" | "archived" | "resolved" | "deleted";
export type ToolClass = "EXECUTION_STATE" | "PLAN_ARTIFACT" | "HIGH_SIGNAL" | "BULK";

export interface MemoryItem {
  id: string;
  sessionId: string;
  scope: MemoryScope;
  projectKey: string | null;
  slot: MemorySlot;
  content: string;
  tags: string[];
  status: MemoryStatus;
  userLocked: boolean;
  autoProtected: boolean;
  survivalCount: number;
  origin: string;
  sourceSeqs: number[];
  checkpointId: string | null;
  supersedesId: string | null;
  recallHits: number;
  recallCites: number;
  lastRecalledAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryConflictResult {
  conflict: boolean;
  confidence: number;
  reason: "value-mismatch" | "polarity-mismatch" | "explicit-replacement" | "subject-divergence" | null;
  sharedAnchors: string[];
  details: string;
}

export interface OpenStoreOptions {
  dataRoot?: string;
  dbPath?: string;
  autoMigrate?: boolean;
  readOnly?: boolean;
  bypassSingleton?: boolean;
}

export interface ResidoStore {
  readonly dbPath: string;
  createMemory(input: Partial<MemoryItem> & { content: string; sessionId?: string }): MemoryItem;
  getMemory(id: string): MemoryItem | null;
  updateMemory(id: string, patch: Partial<MemoryItem> & { recordLog?: boolean }): MemoryItem;
  supersedeMemory(oldId: string, input: Partial<MemoryItem> & { content: string }): { created: MemoryItem; superseded: MemoryItem };
  getMemoryLineage(id: string, maxDepth?: number): {
    current: MemoryItem;
    ancestors: MemoryItem[];
    descendants: MemoryItem[];
    chain: MemoryItem[];
  } | null;
  listMemories(filter?: {
    sessionId?: string;
    projectKey?: string | null;
    cwd?: string | null;
    scope?: MemoryScope;
    slot?: MemorySlot;
    status?: MemoryStatus;
    lockedOnly?: boolean;
    includeShared?: boolean;
    limit?: number;
  }): MemoryItem[];
  searchMemories(query: string, opts?: { sessionId?: string; projectKey?: string | null; limit?: number }): MemoryItem[];
  searchRecallPool(query: string, opts?: { sessionId?: string; projectKey?: string | null; terms?: string[]; limit?: number }): MemoryItem[];
  findProjectMemoryConflicts(candidate: { content: string; slot?: string }, opts?: { projectKey?: string | null; sessionId?: string; excludeId?: string; includeSession?: boolean; limit?: number }): Array<Record<string, unknown>>;
  listProjectConflicts(opts?: { projectKey?: string | null; sessionId?: string; limit?: number }): Array<Record<string, unknown>>;
  recordMemoryRecallOutcome(opts?: { hitIds?: string[]; citedIds?: string[]; now?: number }): { updatedHits: number; updatedCites: number };
  recordRecallEvent(ev: Record<string, unknown>): Record<string, unknown>;
  recordCheckpoint(rec: Record<string, unknown>): string;
  getCheckpoint(id: string): Record<string, unknown> | null;
  getLatestCheckpoint(sessionId: string, status?: string): Record<string, unknown> | null;
  listCheckpoints(opts?: { sessionId?: string; sinceMs?: number; untilMs?: number; limit?: number }): Array<Record<string, unknown>>;
  captureSessionMemoriesSnapshot(sessionId: string, opts?: { projectKey?: string | null }): string | null;
  restoreSessionMemoriesSnapshot(checkpointId: string): { restored: boolean; reason?: string; restoredCount?: number; revertedCreatedCount?: number; skippedUserLocked?: number };
  markCheckpointStatus(checkpointId: string, status: string): void;
  recordReReadMiss(checkpointId: string, delta?: number): { id: string; reReadMisses: number } | null;
  undoLastCuration(sessionId?: string | null): { ok: boolean; reason?: string; undone?: Record<string, unknown> };
  upsertSessionSnapshot(snap: Record<string, unknown>): Record<string, unknown> | null;
  getSessionSnapshot(sessionId: string): Record<string, unknown> | null;
  listSessionSnapshots(limit?: number): Array<Record<string, unknown>>;
  getCockpitAnalytics(opts?: Record<string, unknown>): Record<string, unknown>;
  getGateSummary(sessionId?: string | null): Record<string, unknown>;
  getRecallSummary(sessionId?: string | null): Record<string, unknown>;
  stats(): Record<string, unknown>;
  pruneArchivedEntities?(opts?: { now?: number; maxArchivedAgeDays?: number; ephemeralArchivedMaxAgeDays?: number }): {
    deletedEntities: number;
    deletedOrphan?: number;
    deletedExpired?: number;
    deletedEphemeral?: number;
    deletedOld?: number;
    activeEntities: number;
    archivedEntities: number;
  };
  diagnoseMemoryHygiene?(opts?: { projectKey?: string | null; limit?: number; summaryOnly?: boolean }): Record<string, unknown>;
  applyMemoryHygiene?(opts?: { projectKey?: string | null; apply?: boolean; limit?: number; now?: number }): Record<string, unknown>;
  getRecallChannelSummary?(opts?: { sinceMs?: number; sessionId?: string | null }): Array<{ key: string; count: number; cited: number }>;
  quickCheck?(): { ok: boolean; result: string };
  walCheckpoint(mode?: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE"): { ok: boolean; mode?: string; error?: string };
  close(): void;
}

// store.js
export const VALID_SLOTS: Set<MemorySlot>;
export const VALID_SCOPES: Set<MemoryScope>;
export const VALID_STATUSES: Set<MemoryStatus>;
export const EPHEMERAL_ENTITY_SLOTS: readonly string[];
export const DEFAULT_RETENTION_CONFIG: Readonly<Record<string, number>>;
export function resolveDefaultDbPath(root: string): string;
export function openStore(bridgeDir?: string | null, opts?: OpenStoreOptions): ResidoStore;
export function createMemoryStorePort(store: ResidoStore): Record<string, (...args: unknown[]) => unknown>;
export function closeAllStores(): void;
export function redactSecrets(text: string): string;
export function normalizeProjectKey(raw?: string | null): string | null;
export function looksLikeHardConstraint(text: string): boolean;
export function detectMemoryConflict(textA: string, textB: string, opts?: { slotA?: string; slotB?: string }): MemoryConflictResult;

// tokens.js
export const KV_WARM_HIT_THRESHOLD: number;
export const KV_COLD_HIT_THRESHOLD: number;
export function estimateTokens(text: string, opts?: { minOne?: boolean }): number;
export function extractStreamUsage(chunk: Record<string, unknown>): { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
export function evaluateKvMutationRoi(opts: {
  invalidatedSuffixTokens: number;
  savedTokens: number;
  distillCostTokens?: number;
  cacheHitRatio?: number | null;
  isPrune?: boolean;
}): {
  breakEvenSteps: number;
  rebuildPenalty: number;
  effectiveCoef: number;
  cacheHitRatio: number | null;
  warmCache: boolean;
};
export function computeKvAwareRoi(opts: Record<string, unknown>): Record<string, unknown>;

// workset.js
export const DEFAULT_WORKSET_MAX_TOKENS: number;
export function normalizeSlotName(slot: string, fallback?: string): MemorySlot;
export function renderWorkingSet(opts: {
  mustKeep?: Record<string, unknown> | null;
  memories?: MemoryItem[];
  executionState?: Record<string, unknown> | null;
  maxTokens?: number;
}): { text: string; tokens: number; counts: Record<string, number>; schema?: Record<string, unknown> };
export function estimateWorksetTokens(text: string): number;

// snr.js
export const OFFICIAL_HARD_CEILING: number;
export const DEFAULT_CONTEXT_WINDOW: number;
export const DEFAULT_SNR_CONFIG: Readonly<Record<string, unknown>>;
export function readTriggerConfig(bridgeDir?: string | null, opts?: { defaultMode?: "snr" | "turns" }): Record<string, unknown>;
export function writeTriggerConfig(bridgeDir: string, patch: Record<string, unknown>): Record<string, unknown>;
export function extractEventUsage(ev: Record<string, unknown>): {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRatio: number | null;
} | null;
export function measureSurfaceUsage(nodes: number[], eventAt: (seq: number) => Record<string, unknown> | undefined): Record<string, unknown>;
export function measureSpanSnr(seqList: number[], eventAt: (seq: number) => Record<string, unknown> | undefined): Record<string, unknown>;
export function evaluateSnrTrigger(opts: Record<string, unknown>): Record<string, unknown>;
export function evaluateSubTurnTrigger(opts: Record<string, unknown>): Record<string, unknown>;
export function classifyContextHealthBand(opts?: Record<string, unknown>): { band: "unknown" | "light" | "sweet-spot" | "elevated" | "critical"; ratio: number | null };

// recall.js
export const DEFAULT_RECALL_CONFIG: Readonly<Record<string, unknown>>;
export function readRecallConfig(bridgeDir?: string | null): Record<string, unknown>;
export function writeRecallConfig(bridgeDir: string, patch: Record<string, unknown>): Record<string, unknown>;
export function extractCueTokens(text: string): { identifiers: Set<string>; cjkBigrams: Set<string>; searchTerms: string[]; rawLower: string };
export function computeFeedbackMultiplier(mem: Partial<MemoryItem>, now?: number): number;
export function evaluatePushRecall(opts: Record<string, unknown>): Record<string, unknown>;

// pruner.js (Wave 3A host-agnostic semantic pruner)
export const TOOL_CLASS: Readonly<Record<ToolClass, ToolClass>>;
export const PRUNER_SEMANTIC_WEIGHTS: Readonly<Record<string, number>>;
export const DEFAULT_PRUNER_CONFIG: Readonly<Record<string, unknown>>;
export function computeCandidateUtility(opts?: { toolClass?: ToolClass; strategy?: string; stepAge?: number }): { utility: number; wSem: number; wAge: number };
export function readPrunerConfig(bridgeDir?: string | null): Record<string, unknown>;
export function writePrunerConfig(bridgeDir: string, patch: Record<string, unknown>): Record<string, unknown>;
export function classifyToolResult(opts?: { toolName?: string; filePath?: string; text?: string; overrides?: Record<string, string> | null }): ToolClass;
export function pruneSupersededExecutionContent(blocks: unknown, seq: number, opts?: { minTokens?: number; latestSeq?: number; toolName?: string }): Record<string, unknown> | null;
export function summarizePlanArtifactContent(blocks: unknown, seq: number, cfg?: Record<string, unknown>, meta?: { filePath?: string }): Record<string, unknown> | null;
export function pruneToolContent(blocks: unknown, seq: number, cfg?: Record<string, unknown>): Record<string, unknown> | null;
export function selectPrunableToolResults(session: { surface?: { nodes?: Iterable<number> }; eventAt: (seq: number) => unknown; deriveEventMessage?: (ev: unknown) => unknown }, cfg?: Record<string, unknown>): Record<string, unknown>;
export function planPruneBatch(sel: Record<string, unknown>, cfg?: Record<string, unknown>): {
  shouldPrune: boolean;
  reason: string;
  selected: Array<Record<string, unknown>>;
  kvDeferred?: boolean;
  kvBreakEvenSteps?: number;
  invalidatedSuffixTokens?: number;
  stoppedAtWaterline?: boolean;
  waterlineTargetTokens?: number;
  remainingNoiseAfter?: number;
  deferredCount?: number;
  deferredHighValueCount?: number;
  protectedPlanCount: number;
  supersededCount: number;
  planArtifactCount: number;
};
export function normalizeReReadPath(raw: string): string;
export function detectReReadMisses(session: unknown, trackedEntries: Array<Record<string, unknown>>, currentStep: number, maxWindowSteps?: number): { hits: Array<Record<string, unknown>>; remaining: Array<Record<string, unknown>> };

// transcript.js (Wave 3B host-agnostic chat transcript adapter)
export function extractEventPlainText(ev: unknown): string;
export function normalizeTranscriptMessages(messages?: Array<Record<string, unknown>>): {
  nodes: number[];
  eventAt: (seq: number) => Record<string, unknown> | undefined;
  events: Map<number, Record<string, unknown>>;
  session: { surface: { nodes: number[] }; eventAt: (seq: number) => Record<string, unknown> | undefined };
};

// llm_distill.js (Wave 3C host-agnostic complete adapter)
export interface DistillCompleteRequest {
  provider: string;
  model: string;
  system: string;
  prompt: string;
  messages: Array<{ role: "user"; content: string }>;
  maxTokens: number;
  temperature: number;
  sessionId?: string;
  purpose: "compaction";
  signal: AbortSignal;
}
export type DistillCompleteResult =
  | string
  | { text?: string; content?: string; usage?: Record<string, unknown>; provider?: string; model?: string };
export type DistillCompleteFn = (req: DistillCompleteRequest) => Promise<DistillCompleteResult> | DistillCompleteResult;
export function distillWithLlm(opts: {
  complete?: DistillCompleteFn;
  llm?: Record<string, unknown> & { complete?: DistillCompleteFn };
  session?: Record<string, unknown>;
  shadow: Record<string, unknown>;
  eventAt: (seq: number) => unknown;
  ck?: Record<string, unknown> | null;
  bridgeDir?: string | null;
  config?: Record<string, unknown>;
  deadline?: number | null;
  existingMemories?: MemoryItem[] | null;
  lockedMemories?: MemoryItem[] | null;
  priorSummaries?: string[] | null;
  timeoutMsOverride?: number | null;
  settledTasksText?: string;
  executionState?: Record<string, unknown> | null;
  deltaMode?: boolean;
  provider?: string;
  model?: string;
}): Promise<Record<string, unknown>>;

// config.js (Wave D unified settings registry & bounds SSOT)
export {
  SETTINGS_FILE,
  SETTINGS_SCHEMA_VERSION,
  LEGACY_POLICY_FILES,
  SETTINGS_BOUNDS,
  boundMap,
  boundSet,
  statSig,
  statMtimeNs,
  atomicWriteFileSync,
  readCachedText,
  readCachedJson,
  clearConfigCaches,
  settingsFilePath,
  shouldMirrorLegacyConfig,
  readUnifiedSettings,
  readSectionMtimeNs,
  writeUnifiedSettings,
  readConfigSection,
  writeConfigSection,
  detectLegacyConfigFiles,
  migrateLegacyConfigs,
} from "./config.js";

// mustkeep.js (host-agnostic provider inversion)
export interface MustKeepProvider {
  readMustKeep(opts?: Record<string, unknown>): Record<string, unknown>;
  readRecentSettledTasks?(opts?: Record<string, unknown>): { lines: string[]; text: string };
  resolveSessionCwd?(sessionId: string, opts?: Record<string, unknown>): string;
}
export function setDefaultMustKeepProvider(provider: MustKeepProvider | null): MustKeepProvider | null;
export function getDefaultMustKeepProvider(): MustKeepProvider | null;
export function createMustKeepResolver(provider: MustKeepProvider): Required<MustKeepProvider>;

// execution.js, compact.js, media.js, paths.js
export function reduceExecutionState(nodes: number[], eventAt: (seq: number) => unknown, opts?: Record<string, unknown>): Record<string, unknown>;
export function extractExecutionStateFromWorkingSet(workingSetText: string): Record<string, unknown>;
export function selectShadowSpan(nodes: number[], eventAt: (seq: number) => unknown, opts?: Record<string, unknown>): Record<string, unknown> | null;
export function selectSubTurnShadowSpan(nodes: number[], eventAt: (seq: number) => unknown, opts?: Record<string, unknown>): Record<string, unknown> | null;
export function isCheckpointEvent(ev: unknown): boolean;
export function isRealUserEvent(ev: unknown): boolean;
export function inspectEventMedia(ev: unknown, opts?: Record<string, unknown>): Record<string, unknown>;
export function selectOffloadableToolImagesFromEvents(nodes: number[], eventAt: (seq: number) => unknown, opts?: Record<string, unknown>): Record<string, unknown>;
export function formatEventTextWithMedia(ev: unknown, opts?: Record<string, unknown>): string;
export function defaultDataRoot(homeDir?: string): string;
export function resolveDataRoot(bridgeDir?: string | null, env?: Record<string, string | undefined>): string;
export function defaultBridgeDir(env?: Record<string, string | undefined>): string;
export * from "./ports.d.ts";
export * from "./tools.d.ts";
export * from "./paths.d.ts";
export * from "./ports.d.ts";
export * from "./config.d.ts";
export * from "./tokens.d.ts";
export * from "./media.d.ts";
export * from "./execution.d.ts";
export * from "./compact.d.ts";
export * from "./store.d.ts";
export * from "./mustkeep.d.ts";
export * from "./workset.d.ts";
export * from "./snr.d.ts";
export * from "./llm_distill.d.ts";
export * from "./recall.d.ts";
export * from "./pruner.d.ts";
export * from "./transcript.d.ts";
export * from "./memory_graph.d.ts";
export * from "./kv_profile.d.ts";
export * from "./plan_parser.d.ts";
