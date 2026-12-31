export interface ProviderKvProfile {
  readonly id: string;
  readonly highWritePenalty: boolean;
  readonly cacheWriteMult: number;
  readonly cacheReadMult: number;
  readonly kvBreakEvenMaxTurns: number;
  readonly kvPressureBypassRatio: number;
  readonly deadzoneNoiseCapTokens: number;
  readonly minPruneNoiseTokens: number;
  readonly warmPruneMinIntervalMs: number;
  readonly skipWarmImageOffload: boolean;
}

export const PRUNE_TO_SUBTURN_COOLDOWN_MS: number;
export const POST_SNAP_MIN_YIELD_ETA: number;
export const ASYNC_ONLY_PRESSURE_CEILING: number;
export const SUBTURN_PRE_MIN_SEQ_RATIO: number;
export const SUBTURN_PRE_MIN_NOISE_RATIO: number;
export const SUBTURN_PRE_ROLLING_SEQ_RATIO: number;
export const SUBTURN_PRE_ROLLING_NOISE_RATIO: number;
export const PRE_DISTILL_MAX_CONSECUTIVE_FAILS: number;
export const PRE_DISTILL_FAIL_WINDOW_MS: number;
export const PROVIDER_KV_PROFILES: Readonly<Record<"anthropic" | "deepseek" | "openai" | "default", ProviderKvProfile>>;

export interface PostSnapYieldResult {
  ok: boolean;
  bypassed: boolean;
  eta: number;
  savedTokens: number;
  retainedTailTokens: number;
  minEta: number;
}

export function resolveProviderKvProfile(modelOrProvider?: string | null): ProviderKvProfile;
export function computeTaskChangePoint(events: unknown[]): number;
export function detectThrashingLoop(events: unknown[]): { thrashing: boolean; signature: string | null; repeats: number };
export function shouldDeferForProviderKv(opts?: {
  profile?: ProviderKvProfile | null;
  cacheHitRatio?: number | null;
  pressureRatio?: number;
  changePointScore?: number;
  isThrashing?: boolean;
  hardCeiling?: number;
}): boolean;
export function shouldDeferWarmImageOffload(opts?: {
  profile?: ProviderKvProfile | null;
  cacheHitRatio?: number | null;
  pressureRatio?: number;
  activeImageCount?: number;
  maxShadowImages?: number;
}): boolean;
export function evaluatePostSnapYield(opts?: {
  savedTokens?: number;
  retainedTailTokens?: number;
  pressureRatio?: number | null;
  pressureCeiling?: number;
  minEta?: number;
}): PostSnapYieldResult;
export function shouldDeferAsyncOnly(opts?: {
  triggerSource?: string;
  pressureRatio?: number | null;
  preDistillEnabled?: boolean;
  llmDistillEnabled?: boolean;
  consecutiveFails?: number;
  pressureCeiling?: number;
  maxFails?: number;
}): boolean;

declare const _default: {
  PRUNE_TO_SUBTURN_COOLDOWN_MS: number;
  POST_SNAP_MIN_YIELD_ETA: number;
  ASYNC_ONLY_PRESSURE_CEILING: number;
  SUBTURN_PRE_MIN_SEQ_RATIO: number;
  SUBTURN_PRE_MIN_NOISE_RATIO: number;
  SUBTURN_PRE_ROLLING_SEQ_RATIO: number;
  SUBTURN_PRE_ROLLING_NOISE_RATIO: number;
  PRE_DISTILL_MAX_CONSECUTIVE_FAILS: number;
  PRE_DISTILL_FAIL_WINDOW_MS: number;
  PROVIDER_KV_PROFILES: typeof PROVIDER_KV_PROFILES;
  resolveProviderKvProfile: typeof resolveProviderKvProfile;
  computeTaskChangePoint: typeof computeTaskChangePoint;
  detectThrashingLoop: typeof detectThrashingLoop;
  shouldDeferForProviderKv: typeof shouldDeferForProviderKv;
  shouldDeferWarmImageOffload: typeof shouldDeferWarmImageOffload;
  evaluatePostSnapYield: typeof evaluatePostSnapYield;
  shouldDeferAsyncOnly: typeof shouldDeferAsyncOnly;
};
export default _default;
