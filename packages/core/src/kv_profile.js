/**
 * @resido/core/kv-profile — Provider-aware KV Cache pricing profiles,
 * O(N) sliding-window task change-point detection, and periodic thrashing detection.
 *
 * Empirical invariant (Wave 11 Experiment B):
 *   On high cache-write-penalty providers (e.g. Anthropic 1.25x write / 0.10x read),
 *   deferring folds blindly increases late forced rebuild cost; provider KV deferral
 *   MUST be paired with task change-point alignment (`shouldDeferForProviderKv`).
 */

export const PRUNE_TO_SUBTURN_COOLDOWN_MS = 30000;
export const POST_SNAP_MIN_YIELD_ETA = 0.50;
export const ASYNC_ONLY_PRESSURE_CEILING = 0.38;
export const SUBTURN_PRE_MIN_SEQ_RATIO = 0.50;
export const SUBTURN_PRE_MIN_NOISE_RATIO = 0.60;
export const SUBTURN_PRE_ROLLING_SEQ_RATIO = 0.65;
export const SUBTURN_PRE_ROLLING_NOISE_RATIO = 0.65;
export const PRE_DISTILL_MAX_CONSECUTIVE_FAILS = 2;
export const PRE_DISTILL_FAIL_WINDOW_MS = 300000;

export const PROVIDER_KV_PROFILES = Object.freeze({
  anthropic: Object.freeze({
    id: "anthropic",
    highWritePenalty: true,
    cacheWriteMult: 1.25,
    cacheReadMult: 0.10,
    kvBreakEvenMaxTurns: 10,
    kvPressureBypassRatio: 0.62,
    deadzoneNoiseCapTokens: 48000,
    minPruneNoiseTokens: 28000,
    warmPruneMinIntervalMs: 45000,
    skipWarmImageOffload: true,
  }),
  deepseek: Object.freeze({
    id: "deepseek",
    highWritePenalty: false,
    cacheWriteMult: 1.0,
    cacheReadMult: 0.26,
    kvBreakEvenMaxTurns: 4,
    kvPressureBypassRatio: 0.45,
    deadzoneNoiseCapTokens: 24000,
    minPruneNoiseTokens: 12000,
    warmPruneMinIntervalMs: 45000,
    skipWarmImageOffload: false,
  }),
  openai: Object.freeze({
    id: "openai",
    highWritePenalty: false,
    cacheWriteMult: 1.0,
    cacheReadMult: 0.25,
    kvBreakEvenMaxTurns: 4.5,
    kvPressureBypassRatio: 0.48,
    deadzoneNoiseCapTokens: 26000,
    minPruneNoiseTokens: 12000,
    warmPruneMinIntervalMs: 45000,
    skipWarmImageOffload: false,
  }),
  default: Object.freeze({
    id: "default",
    highWritePenalty: false,
    cacheWriteMult: 1.0,
    cacheReadMult: 0.10,
    kvBreakEvenMaxTurns: 4,
    kvPressureBypassRatio: 0.45,
    deadzoneNoiseCapTokens: 24000,
    minPruneNoiseTokens: 12000,
    warmPruneMinIntervalMs: 45000,
    skipWarmImageOffload: false,
  }),
});

/**
 * Resolve the KV Cache pricing & gating profile from a model name or provider identifier.
 */
export function resolveProviderKvProfile(modelOrProvider) {
  const s = String(modelOrProvider || "").trim().toLowerCase();
  if (!s) return PROVIDER_KV_PROFILES.default;
  if (/claude|sonnet|opus|haiku|anthropic/.test(s)) return PROVIDER_KV_PROFILES.anthropic;
  if (/deepseek/.test(s)) return PROVIDER_KV_PROFILES.deepseek;
  if (/gpt|openai|\bo[134]\b/.test(s)) return PROVIDER_KV_PROFILES.openai;
  return PROVIDER_KV_PROFILES.default;
}

function extractStepTokens(ev) {
  if (!ev || typeof ev !== "object") return { sig: "", tokens: [] };
  const msg = (ev.data && ev.data.message) || ev.data || {};
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const toks = [];
  let sig = "";
  for (const b of blocks) {
    if (!b || typeof b !== "object" || b.type !== "tool-call") continue;
    const name = String(b.name || "");
    const inp = b.input && typeof b.input === "object" ? b.input : {};
    const fp = String(inp.Path || inp.path || inp.file_path || "");
    const cmd = String(inp.cmd || inp.CommandLine || "");
    if (name) toks.push(`t:${name}`);
    if (fp) {
      toks.push(`p:${fp.slice(0, 80)}`);
      const slash = fp.lastIndexOf("/");
      if (slash > 0) toks.push(`d:${fp.slice(0, slash)}`);
    }
    if (cmd) {
      for (const w of cmd.split(/\s+/).filter(Boolean).slice(0, 2)) toks.push(`c:${w}`);
    }
    const target = fp || cmd;
    const isGenericTarget = !target || /^(?:run|ok|test)$/i.test(target.trim());
    if (!sig && name && !isGenericTarget && !/screenshot/i.test(name)) {
      sig = `${name}:${target.slice(0, 60)}`;
    }
  }
  return { sig, tokens: toks };
}

/**
 * O(N) sliding-window task-phase change-point detector (Jaccard distance in [0, 1]).
 * Focuses on tool-call steps (ignoring raw tool/result & chatter) comparing last 3 vs prior 7 steps.
 */
export function computeTaskChangePoint(events) {
  if (!Array.isArray(events) || events.length < 6) return 0;
  const parsed = [];
  for (const ev of events) {
    if (!ev || ev.type !== "assistant/message") continue;
    const info = extractStepTokens(ev);
    if (info.tokens.length > 0) parsed.push(info);
  }
  if (parsed.length < 6) return 0;
  const recent = parsed.slice(-3);
  const prior = parsed.slice(Math.max(0, parsed.length - 10), -3);
  const setA = new Set(recent.flatMap((x) => x.tokens));
  const setB = new Set(prior.flatMap((x) => x.tokens));
  if (!setA.size && !setB.size) return 0;
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter += 1;
  const union = setA.size + setB.size - inter;
  return union > 0 ? Number((1 - inter / union).toFixed(4)) : 0;
}

/**
 * O(N) periodic thrashing-loop detector (repeats >= 3 of identical tool:target in last 6 tool steps).
 */
export function detectThrashingLoop(events) {
  if (!Array.isArray(events) || events.length < 4) {
    return { thrashing: false, signature: null, repeats: 0 };
  }
  const sigs = [];
  for (let i = events.length - 1; i >= 0 && sigs.length < 6; i -= 1) {
    const { sig } = extractStepTokens(events[i]);
    if (sig) sigs.push(sig);
  }
  if (sigs.length < 3) return { thrashing: false, signature: null, repeats: 0 };
  const counts = new Map();
  let bestSig = null;
  let bestCount = 0;
  for (const s of sigs) {
    const c = (counts.get(s) || 0) + 1;
    counts.set(s, c);
    if (c > bestCount) {
      bestCount = c;
      bestSig = s;
    }
  }
  return {
    thrashing: bestCount >= 3,
    signature: bestCount >= 3 ? bestSig : null,
    repeats: bestCount,
  };
}

/**
 * Paired provider-KV + change-point deferral decision.
 * Never defers on low-write-penalty providers or without verifying low change-point score & non-thrashing state.
 */
export function shouldDeferForProviderKv({
  profile,
  cacheHitRatio = null,
  pressureRatio = 0,
  changePointScore = 0,
  isThrashing = false,
  hardCeiling = 0.50,
} = {}) {
  if (!profile || !profile.highWritePenalty) return false;
  if (cacheHitRatio == null || !Number.isFinite(Number(cacheHitRatio)) || Number(cacheHitRatio) < 0.50) return false;
  if (isThrashing) return false;
  if (Number(pressureRatio) >= hardCeiling) return false;
  return Number(changePointScore) < 0.55;
}

/**
 * Defer mid-stream warm-cache image/offload on high-write-penalty providers below pressure bypass.
 */
export function shouldDeferWarmImageOffload({
  profile,
  cacheHitRatio = null,
  pressureRatio = 0,
  activeImageCount = 0,
  maxShadowImages = 4,
} = {}) {
  if (!profile || !profile.skipWarmImageOffload) return false;
  if (cacheHitRatio == null || !Number.isFinite(Number(cacheHitRatio)) || Number(cacheHitRatio) < 0.50) return false;
  const bypass = Number(profile.kvPressureBypassRatio) || 0.62;
  if (Number(pressureRatio) >= bypass) return false;
  return Number(activeImageCount) <= Number(maxShadowImages) + 2;
}

/**
 * Post-snap net yield invariant (Wave 18 / Eq. 21):
 *   eta = savedTokens / (savedTokens + retainedTailTokens)
 * Bypasses unconditionally at pressureRatio >= pressureCeiling or when denom <= 0.
 */
export function evaluatePostSnapYield({
  savedTokens = 0,
  retainedTailTokens = 0,
  pressureRatio = null,
  pressureCeiling = ASYNC_ONLY_PRESSURE_CEILING,
  minEta = POST_SNAP_MIN_YIELD_ETA,
} = {}) {
  const saved = Math.max(0, Number(savedTokens) || 0);
  const tail = Math.max(0, Number(retainedTailTokens) || 0);
  const denom = saved + tail;
  const eta = denom > 0 ? Number((saved / denom).toFixed(4)) : 1;
  const pRatio = (pressureRatio !== null && pressureRatio !== undefined && Number.isFinite(Number(pressureRatio)))
    ? Number(pressureRatio)
    : null;
  if ((pRatio !== null && pRatio >= Number(pressureCeiling)) || denom <= 0) {
    return { ok: true, bypassed: true, eta, savedTokens: saved, retainedTailTokens: tail, minEta: Number(minEta) };
  }
  return { ok: eta >= Number(minEta), bypassed: false, eta, savedTokens: saved, retainedTailTokens: tail, minEta: Number(minEta) };
}

/**
 * Async-only-until-wall gate (Wave 18):
 * Only defers sync distillation for `sub-turn` / `snr-degraded` when pre-distill + LLM distill are enabled,
 * failure circuit breaker is closed, AND finite pressureRatio < pressureCeiling is observed.
 */
export function shouldDeferAsyncOnly({
  triggerSource = "",
  pressureRatio = null,
  preDistillEnabled = true,
  llmDistillEnabled = true,
  consecutiveFails = 0,
  pressureCeiling = ASYNC_ONLY_PRESSURE_CEILING,
  maxFails = PRE_DISTILL_MAX_CONSECUTIVE_FAILS,
} = {}) {
  if (triggerSource !== "sub-turn" && triggerSource !== "snr-degraded") return false;
  if (preDistillEnabled !== true || llmDistillEnabled !== true) return false;
  if (Number(consecutiveFails) >= Number(maxFails)) return false;
  if (pressureRatio === null || pressureRatio === undefined || !Number.isFinite(Number(pressureRatio))) return false;
  return Number(pressureRatio) < Number(pressureCeiling);
}

export default {
  PRUNE_TO_SUBTURN_COOLDOWN_MS,
  POST_SNAP_MIN_YIELD_ETA,
  ASYNC_ONLY_PRESSURE_CEILING,
  SUBTURN_PRE_MIN_SEQ_RATIO,
  SUBTURN_PRE_MIN_NOISE_RATIO,
  SUBTURN_PRE_ROLLING_SEQ_RATIO,
  SUBTURN_PRE_ROLLING_NOISE_RATIO,
  PRE_DISTILL_MAX_CONSECUTIVE_FAILS,
  PRE_DISTILL_FAIL_WINDOW_MS,
  PROVIDER_KV_PROFILES,
  resolveProviderKvProfile,
  computeTaskChangePoint,
  detectThrashingLoop,
  shouldDeferForProviderKv,
  shouldDeferWarmImageOffload,
  evaluatePostSnapYield,
  shouldDeferAsyncOnly,
};
