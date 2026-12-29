/** Exact subpath declarations for @resido/core/pruner. */
export type { ToolClass } from "./index.d.ts";
export {
  TOOL_CLASS,
  PRUNER_SEMANTIC_WEIGHTS,
  DEFAULT_PRUNER_CONFIG,
  computeCandidateUtility,
  readPrunerConfig,
  writePrunerConfig,
  classifyToolResult,
  pruneSupersededExecutionContent,
  summarizePlanArtifactContent,
  pruneToolContent,
  selectPrunableToolResults,
  planPruneBatch,
  normalizeReReadPath,
  detectReReadMisses,
} from "./index.d.ts";

// Wave 11 G9 parity declarations
export const CL_PRUNE_MARKER_PREFIX: string;
export const LEGACY_PRUNE_MARKER_PREFIX: string;
export const RESIDO_PRUNE_MARKER_PREFIX: string;
