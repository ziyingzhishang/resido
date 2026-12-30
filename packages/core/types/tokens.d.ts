/** Exact subpath declarations for @resido/core/tokens. */
export {
  KV_WARM_HIT_THRESHOLD,
  KV_COLD_HIT_THRESHOLD,
  estimateTokens,
  extractStreamUsage,
  evaluateKvMutationRoi,
  computeKvAwareRoi,
} from "./index.d.ts";

// Wave 11 G9 parity declarations
export const AGED_GATE_FALLBACK_STEPS: number;
export const DEFAULT_CACHE_DISCOUNT: number;
export const DEFAULT_CACHE_HIT_RATE: number;
export const DEFAULT_COUNTERFACTUAL_STEP_CAP: number;
export const DEFAULT_PRUNE_STEP_CAP: number;
export const KV_PAGE_PENALTY_COEF: number;
export const KV_PRUNE_PENALTY_COEF: number;
export const KV_REBUILD_BASE_COEF: number;
export const KV_REBUILD_FALLBACK_COEF: number;
export const KV_REBUILD_HIT_WEIGHT: number;
export const KV_WARM_REBUILD_SLOPE: number;
export function computeKvRebuildCoef(cacheHitRatio?: number | null): number;
export function computeMultiTurnEventRoi(ev?: Record<string, unknown>): Record<string, unknown>;
export function summarizeMultiTurnSavings(events?: Array<Record<string, unknown>>): Record<string, unknown>;
