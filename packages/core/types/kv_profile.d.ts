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
export const PROVIDER_KV_PROFILES: Readonly<Record<"anthropic" | "deepseek" | "openai" | "default", ProviderKvProfile>>;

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

declare const _default: {
  PRUNE_TO_SUBTURN_COOLDOWN_MS: number;
  PROVIDER_KV_PROFILES: typeof PROVIDER_KV_PROFILES;
  resolveProviderKvProfile: typeof resolveProviderKvProfile;
  computeTaskChangePoint: typeof computeTaskChangePoint;
  detectThrashingLoop: typeof detectThrashingLoop;
  shouldDeferForProviderKv: typeof shouldDeferForProviderKv;
  shouldDeferWarmImageOffload: typeof shouldDeferWarmImageOffload;
};
export default _default;
