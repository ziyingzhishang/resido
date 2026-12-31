/** Exact subpath declarations for @resido/core/snr. */
export {
  OFFICIAL_HARD_CEILING,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_SNR_CONFIG,
  readTriggerConfig,
  writeTriggerConfig,
  extractEventUsage,
  measureSurfaceUsage,
  measureSpanSnr,
  evaluateSnrTrigger,
  evaluateSubTurnTrigger,
  classifyContextHealthBand,
} from "./index.d.ts";

// Wave 11 G9 parity declarations (strictly typed, zero any)
export const HEALTH_BAND_ELEVATED_MAX: number;
export const HEALTH_BAND_SWEET_MIN: number;
export const TOOL_CALL_ARGS_CAP_CHARS: number;
export const TOOL_SIGNAL_CAP_CHARS: number;
export function computeWindowElasticScale(contextWindow?: number | null, cfg?: Record<string, unknown> | null): number;
export function resolveEffectiveCacheHitRatio(usageSnap?: {
  found?: boolean;
  cacheHitRatio?: number | null;
  recentPeakCacheHitRatio?: number | null;
} | null): number | null;
export function estimateInvalidatedTailTokens(
  arr: number[],
  shadow: { endIdx?: number } | null | undefined,
  eventAt: (seq: number) => unknown,
  prefixTok: number,
  totalFoldTokens: number,
): number;
