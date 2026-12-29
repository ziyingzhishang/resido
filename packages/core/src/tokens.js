/**
 * lib/tokens.js — ContextLedger 分语言精准 Token 计量、流式 LLM usage 提取与 KV Cache 感知 ROI 模型（零外部依赖）。
 *
 * 设计动机：
 *   旧版全仓分散 7 份 `Math.ceil(len / 2)` 粗估，对纯英文/代码/JSON 高估 ~1.8x、对纯中文低估 ~1.35x，
 *   系统性扭曲 SNR 触发阈值、工具瘦身门槛、工作集预算与驾驶舱 ROI。
 *   本模块作为单一真源，用 O(N) 单趟 charCodeAt 扫描按字符族加权估算，同时提供真实 LLM usage 提取与 KV 折损核算。
 */

/**
 * 分语言精准 Token 估算（O(N) 零正则分配，贴近 DeepSeek / GPT / Claude 现代 BPE 实测密度）：
 *   - CJK 表意文字 / 全角标点 / 日韩假名谚文：~0.68 tok/char（~1.47 字/token）
 *   - ASCII 字母数字（英文/标识符）：~0.25 tok/char（~4.0 字符/token）
 *   - ASCII 空白与代码/JSON 符号：~0.35 tok/char
 *   - 其余 Unicode / Emoji / 代理对：~0.75 tok/char
 */
export function estimateTokens(text, opts = null) {
  const s = typeof text === "string" ? text : (text == null ? "" : String(text));
  const len = s.length;
  if (len === 0) return (opts && opts.minOne) ? 1 : 0;

  let acc = 0;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x7F) {
      // ASCII
      if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A)) {
        acc += 0.25;
      } else {
        acc += 0.35;
      }
    } else if (
      (c >= 0x4E00 && c <= 0x9FFF) ||
      (c >= 0x3400 && c <= 0x4DBF) ||
      (c >= 0x3000 && c <= 0x30FF) ||
      (c >= 0xFF00 && c <= 0xFFEF) ||
      (c >= 0xAC00 && c <= 0xD7AF) ||
      (c >= 0xF900 && c <= 0xFAFF)
    ) {
      acc += 0.68;
    } else if (c >= 0xD800 && c <= 0xDBFF) {
      // UTF-16 高代理（与下一码元组成 1 个 Emoji/扩展字符，合计 ~1.5 tok）
      acc += 1.5;
      i += 1;
    } else {
      acc += 0.75;
    }
  }
  const n = Math.ceil(acc);
  return (opts && opts.minOne) ? Math.max(1, n) : n;
}

function readPosInt(...vals) {
  for (const v of vals) {
    if (v == null || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  return null;
}

/** 从 DSH / Agnes / OpenAI / Anthropic / AI-SDK 各类流式 chunk 中容错提取真实 token usage。
 *  自动区分 inclusive（OpenAI/DeepSeek：inputTokens 已含缓存）与 exclusive（DSH/Agnes/Anthropic：inputTokens 仅计未命中缓存输入）。 */
export function extractStreamUsage(chunk) {
  if (!chunk || typeof chunk !== "object") return null;
  const u = (chunk.usage && typeof chunk.usage === "object")
    ? chunk.usage
    : ((chunk.reason && chunk.reason.usage && typeof chunk.reason.usage === "object")
      ? chunk.reason.usage
      : (chunk.type === "usage" ? chunk : null));
  if (!u) return null;

  const inputTokens = readPosInt(
    u.inputTokens, u.promptTokens, u.input_tokens, u.prompt_tokens,
    u.prompt && u.prompt.tokens,
  );
  const outputTokens = readPosInt(
    u.outputTokens, u.completionTokens, u.output_tokens, u.completion_tokens,
    u.completion && u.completion.tokens,
  );
  const cachedInputTokens = readPosInt(
    u.cachedInputTokens, u.cacheReadTokens, u.cachedTokens, u.cacheReadInputTokens,
    u.cached_input_tokens, u.cache_read_tokens, u.cached_tokens, u.cache_read_input_tokens,
    u.promptTokensDetails && u.promptTokensDetails.cachedTokens,
    u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens,
    u.inputTokenDetails && u.inputTokenDetails.cacheReadTokens,
  ) ?? 0;
  const cacheWriteTokens = readPosInt(
    u.cacheCreationTokens, u.cacheWriteTokens, u.cacheCreationInputTokens,
    u.cache_creation_tokens, u.cache_write_tokens, u.cache_creation_input_tokens,
    u.inputTokenDetails && u.inputTokenDetails.cacheWriteTokens,
  ) ?? 0;
  const totalTokens = readPosInt(u.totalTokens, u.total_tokens);

  if (inputTokens == null && outputTokens == null && cachedInputTokens === 0) return null;
  const rawIn = inputTokens ?? 0;
  const rawOut = outputTokens ?? 0;

  let isExclusive = false;
  if (cachedInputTokens > 0 || cacheWriteTokens > 0) {
    if (totalTokens != null && totalTokens > 0) {
      const distExclusive = Math.abs((rawIn + cachedInputTokens + cacheWriteTokens + rawOut) - totalTokens);
      const distInclusive = Math.abs((rawIn + rawOut) - totalTokens);
      isExclusive = distExclusive < distInclusive;
    } else {
      // Vercel AI SDK v6 的 inputTokenDetails 属于 inclusive（inputTokens 已含 cacheReadTokens/cacheWriteTokens）；
      // Anthropic / DSH 原生 cache_read / cache_creation 字段为 exclusive（input_tokens 不含缓存读/写）。
      const isAiSdkV6Inclusive = !!(u.inputTokenDetails && typeof u.inputTokenDetails === "object");
      const hasExclusiveField = !isAiSdkV6Inclusive && (
        u.cacheReadTokens != null || u.cache_read_tokens != null
        || u.cacheReadInputTokens != null || u.cache_read_input_tokens != null
        || cacheWriteTokens > 0
      );
      isExclusive = hasExclusiveField;
    }
  }

  const effectiveIn = isExclusive ? (rawIn + cachedInputTokens + cacheWriteTokens) : rawIn;
  return {
    inputTokens: effectiveIn,
    outputTokens: rawOut,
    cachedInputTokens: Math.min(effectiveIn, cachedInputTokens),
  };
}

/**
 * KV Cache 感知 ROI 核算模型：
 *   - 蒸馏 LLM 计权成本 = 非命中输入 + 0.25 × 缓存命中输入 + 3 × 输出（反映主流 API 输出 ~3x 单价与 KV 命中折价）
 *   - KV 前缀重建折损：
 *       * 全量换页改写 surface 前缀，导致下一轮保留区（afterTokens）需冷重建 prefill：折损系数 0.75
 *       * 轮内工具瘦身（isPrune）通常只改写中后段旧工具结果，前缀大部仍可命中：折损系数 0.25
 *   - 回本步数（breakEvenSteps）= (distillCost + kvPenalty) / savedTokens
 */
export const KV_PAGE_PENALTY_COEF = 0.75;
export const KV_PRUNE_PENALTY_COEF = 0.25;
export const KV_REBUILD_BASE_COEF = 0.10;
export const KV_REBUILD_HIT_WEIGHT = 0.35;
export const KV_REBUILD_FALLBACK_COEF = 0.35;
export const KV_WARM_HIT_THRESHOLD = 0.50;
export const KV_COLD_HIT_THRESHOLD = 0.05;
export const KV_WARM_REBUILD_SLOPE = 3.0;

/** 在线 KV 重建惩罚系数单一真源（供 snr.js 门控与 tokens.js ROI 共享）：实测命中率驱动，无实测回退 0.35。 */
export function computeKvRebuildCoef(cacheHitRatio) {
  if (cacheHitRatio != null && Number.isFinite(Number(cacheHitRatio))) {
    const r = Math.max(0, Math.min(1, Number(cacheHitRatio)));
    return KV_REBUILD_BASE_COEF + KV_REBUILD_HIT_WEIGHT * r;
  }
  return KV_REBUILD_FALLBACK_COEF;
}

/**
 * 统一 KV Cache 前缀改写回本评估真源（供 snr.js 跨轮换页与 pruner.js 轮内瘦身共享）。
 * - 显式测得 cacheHitRatio < 0.05（未启用 Prompt Cache）：重建惩罚 = 0，直接放行；
 * - 显式测得热缓存（cacheHitRatio >= 0.50）：按真实 Prompt Cache 折价模型核算：
 *     每步保留旧内容的有效单价系数 c_eff = max(d, 1 - r × (1 - d))（默认 d = DEFAULT_CACHE_DISCOUNT = 0.10），
 *     改写后缀的一次性重建净损失 = r × (1 - d) × suffix，蒸馏成本按未命中原价计入，
 *     折算至每步缓存折价节省（saved × c_eff）后，等效重建系数 = r × (1 - d) / c_eff（r=0.85 约 3.26，r=0.99 约 8.10）；
 * - 无实测 cacheHitRatio（null/undefined）：回退既有保守系数 computeKvRebuildCoef(null)（0.35），保持旧契约零回归。
 */
export function evaluateKvMutationRoi({
  invalidatedSuffixTokens = 0,
  savedTokens = 0,
  distillCostTokens = 0,
  cacheHitRatio = null,
  cacheDiscount = DEFAULT_CACHE_DISCOUNT,
  cacheWriteMultiplier = 1.0,
  isPrune = false,
} = {}) {
  const suffix = Math.max(0, Number(invalidatedSuffixTokens) || 0);
  const saved = Math.max(0, Number(savedTokens) || 0);
  const distillCost = Math.max(0, Number(distillCostTokens) || 0);
  const hasHit = cacheHitRatio !== null && cacheHitRatio !== undefined && Number.isFinite(Number(cacheHitRatio));
  const hit = hasHit ? Math.max(0, Math.min(1, Number(cacheHitRatio))) : null;
  const discount = Number.isFinite(Number(cacheDiscount))
    ? Math.max(0.05, Math.min(0.50, Number(cacheDiscount)))
    : DEFAULT_CACHE_DISCOUNT;
  const writeMult = Math.max(1.0, Number(cacheWriteMultiplier) || 1.0);

  if (hit !== null && hit < KV_COLD_HIT_THRESHOLD) {
    const be = saved > 0 ? Number((distillCost / saved).toFixed(2)) : Infinity;
    return { breakEvenSteps: be, rebuildPenalty: 0, effectiveCoef: 0, cacheHitRatio: hit, warmCache: false };
  }

  let effectiveCoef;
  let warmCache = false;
  let cEff = 1;
  if (hit !== null && hit >= KV_WARM_HIT_THRESHOLD) {
    warmCache = true;
    cEff = Math.max(discount, 1 - hit * (1 - discount));
    effectiveCoef = Number(((hit * (writeMult - discount)) / cEff).toFixed(4));
  } else {
    effectiveCoef = computeKvRebuildCoef(hit);
  }
  const baseFixed = isPrune ? 0 : 1200;
  const rebuildPenalty = Math.round(effectiveCoef * suffix + baseFixed);
  const effectiveDistillCost = warmCache ? Math.round(distillCost / cEff) : distillCost;
  const totalCost = rebuildPenalty + effectiveDistillCost;
  const breakEvenSteps = saved > 0 ? Number((totalCost / saved).toFixed(2)) : Infinity;
  return {
    breakEvenSteps,
    rebuildPenalty,
    effectiveCoef,
    cacheHitRatio: hit,
    warmCache,
  };
}

export function computeKvAwareRoi(params = {}) {
  const savedTokens = Math.max(0, Number(params.savedTokens) || 0);
  const afterTokens = Math.max(0, Number(params.afterTokens) || 0);
  const retainedTailTokens = Math.max(0, Number(params.retainedTailTokens) || 0);
  const llmInputTokens = Math.max(0, Number(params.llmInputTokens) || 0);
  const llmOutputTokens = Math.max(0, Number(params.llmOutputTokens) || 0);
  const cachedInputTokens = Math.min(llmInputTokens, Math.max(0, Number(params.cachedInputTokens) || 0));
  const isPrune = !!params.isPrune;
  const horizonSteps = Math.max(1, Number(params.horizonSteps) || 3);

  const nonCachedIn = Math.max(0, llmInputTokens - cachedInputTokens);
  const distillWeightedCost = Math.round(nonCachedIn + cachedInputTokens * 0.25 + llmOutputTokens * 3);
  const distillRawTokens = llmInputTokens + llmOutputTokens;
  // 换页改写 surface 前缀导致「工作集 + 未折叠保留尾窗」整体冷重建；老记录无 retainedTailTokens 时平滑回退 afterTokens
  const kvRebuildBase = isPrune ? afterTokens : (afterTokens + retainedTailTokens);
  const kvPenalty = savedTokens > 0 ? Math.round(kvRebuildBase * (isPrune ? KV_PRUNE_PENALTY_COEF : KV_PAGE_PENALTY_COEF)) : 0;
  const directCost = distillWeightedCost + kvPenalty;
  const breakEvenSteps = savedTokens > 0 ? Number((directCost / savedTokens).toFixed(2)) : null;

  return {
    savedTokens,
    distillRawTokens,
    distillWeightedCost,
    kvPenalty,
    directCost,
    breakEvenSteps,
    netSavedSingleStep: savedTokens - directCost,
    netSavedHorizon: savedTokens * horizonSteps - directCost,
    horizonSteps,
  };
}

export const DEFAULT_COUNTERFACTUAL_STEP_CAP = 12;
export const DEFAULT_PRUNE_STEP_CAP = 4;
export const DEFAULT_CACHE_HIT_RATE = 0.70;
export const DEFAULT_CACHE_DISCOUNT = 0.10;
export const AGED_GATE_FALLBACK_STEPS = 3;

/**
 * 基于实际观测后续推理步数 S_i 的多轮真实节约核算（替代静态 ΣΔ 或硬编码 ×3 假定）：
 *   - 少发口径（Prompt 真实净节约） = Δ_i × S_{i,cap} - DistillRaw_i
 *   - KV 折算口径（计费真实净节约） = Δ_i × S_{i,cap} × c_eff - DistillWeighted_i - KVRebuild_i
 *     其中 c_eff = 1 - cacheHitRate × (1 - cacheDiscount)（默认 0.37）
 *   - 反事实封顶 S_{i,cap} = min(S_i, stepCap)（换页默认 12 步，瘦身默认 4 步），防止超长对话虚高复利
 *   - 超过 gate 7 天滚动保留期且 S_i=0 的老记录标 stepsSource="aged_fallback" 并按保守 3 步兜底；
 *     7 天内确无后续推理步的尾轮换页如实记为负收益并标 tailUnpaid=true。
 */
export function computeMultiTurnEventRoi(ev = {}) {
  const savedTokens = Math.max(0, Number(ev.savedTokens) || 0);
  const afterTokens = Math.max(0, Number(ev.afterTokens) || 0);
  const retainedTailTokens = Math.max(0, Number(ev.retainedTailTokens) || 0);
  const llmInputTokens = Math.max(0, Number(ev.llmInputTokens) || 0);
  const llmOutputTokens = Math.max(0, Number(ev.llmOutputTokens) || 0);
  const cachedInputTokens = Math.min(llmInputTokens, Math.max(0, Number(ev.cachedInputTokens) || 0));
  const isPrune = !!ev.isPrune;
  const rawSteps = Math.max(0, Math.round(Number(ev.observedSteps) || 0));
  const stepCap = Math.max(1, Math.round(Number(ev.stepCap) || (isPrune ? DEFAULT_PRUNE_STEP_CAP : DEFAULT_COUNTERFACTUAL_STEP_CAP)));
  const cacheHitRate = ev.cacheHitRate != null ? Math.max(0, Math.min(1, Number(ev.cacheHitRate))) : DEFAULT_CACHE_HIT_RATE;
  const cacheDiscount = ev.cacheDiscount != null ? Math.max(0, Math.min(1, Number(ev.cacheDiscount))) : DEFAULT_CACHE_DISCOUNT;
  const agedFallback = !!ev.agedFallback;

  const roi = computeKvAwareRoi({
    savedTokens,
    afterTokens,
    retainedTailTokens,
    llmInputTokens,
    llmOutputTokens,
    cachedInputTokens,
    isPrune,
    horizonSteps: 3,
  });

  const useFallback = rawSteps === 0 && agedFallback;
  const stepsSource = useFallback ? "aged_fallback" : "observed";
  const effectiveSteps = useFallback ? Math.min(stepCap, AGED_GATE_FALLBACK_STEPS) : Math.min(stepCap, rawSteps);
  const wasCapped = !useFallback && rawSteps > stepCap;
  const cEff = Number((1 - cacheHitRate * (1 - cacheDiscount)).toFixed(4));

  const promptGrossSaved = savedTokens * effectiveSteps;
  const realPromptNetSaved = Math.round(promptGrossSaved - roi.distillRawTokens);
  const kvGrossSaved = Math.round(savedTokens * effectiveSteps * cEff);
  const realKvNetSaved = Math.round(kvGrossSaved - roi.distillWeightedCost - roi.kvPenalty);

  const paidBackPrompt = realPromptNetSaved > 0;
  const paidBackKv = realKvNetSaved > 0;
  const tailUnpaid = !isPrune && stepsSource === "observed" && rawSteps === 0;
  const roiMultiple = roi.directCost > 0
    ? Number((kvGrossSaved / roi.directCost).toFixed(2))
    : (kvGrossSaved > 0 ? 99 : 0);

  return {
    savedTokens,
    isPrune,
    observedSteps: rawSteps,
    effectiveSteps,
    stepCap,
    wasCapped,
    stepsSource,
    cacheEffFactor: cEff,
    distillRawTokens: roi.distillRawTokens,
    distillWeightedCost: roi.distillWeightedCost,
    kvPenalty: roi.kvPenalty,
    directCost: roi.directCost,
    promptGrossSaved,
    realPromptNetSaved,
    kvGrossSaved,
    realKvNetSaved,
    paidBackPrompt,
    paidBackKv,
    tailUnpaid,
    roiMultiple,
  };
}

/** 汇总一组多轮核算事件（适用于全局驾驶舱或单会话 KPI）。 */
export function summarizeMultiTurnSavings(events = []) {
  let rawReleasedTokens = 0;
  let realPromptNetSaved = 0;
  let realKvNetSaved = 0;
  let distillCostRaw = 0;
  let distillCostWeighted = 0;
  let kvRebuildEst = 0;
  let kvGrossTotal = 0;
  let totalAppliedPages = 0;
  let totalPrunes = 0;
  let paidBackCount = 0;
  let paidBackPromptCount = 0;
  let tailUnpaidCount = 0;
  let agedFallbackCount = 0;
  let cappedCount = 0;
  let pageStepsSum = 0;
  let pageObservedStepsSum = 0;

  for (const e of events) {
    if (!e) continue;
    rawReleasedTokens += e.savedTokens || 0;
    realPromptNetSaved += e.realPromptNetSaved || 0;
    realKvNetSaved += e.realKvNetSaved || 0;
    distillCostRaw += e.distillRawTokens || 0;
    distillCostWeighted += e.distillWeightedCost || 0;
    kvRebuildEst += e.kvPenalty || 0;
    kvGrossTotal += e.kvGrossSaved || 0;
    if (e.stepsSource === "aged_fallback") agedFallbackCount += 1;
    if (e.wasCapped) cappedCount += 1;
    if (e.isPrune) {
      totalPrunes += 1;
    } else {
      totalAppliedPages += 1;
      pageStepsSum += e.effectiveSteps || 0;
      pageObservedStepsSum += e.observedSteps || 0;
      if (e.paidBackKv) paidBackCount += 1;
      if (e.paidBackPrompt) paidBackPromptCount += 1;
      if (e.tailUnpaid) tailUnpaidCount += 1;
    }
  }

  const totalDirectCost = distillCostWeighted + kvRebuildEst;
  const observedAvgSteps = totalAppliedPages > 0
    ? Number((pageStepsSum / totalAppliedPages).toFixed(2))
    : null;
  const rawObservedAvgSteps = totalAppliedPages > 0
    ? Number((pageObservedStepsSum / totalAppliedPages).toFixed(2))
    : null;
  const effectiveRoiMultiple = totalDirectCost > 0
    ? Number((kvGrossTotal / totalDirectCost).toFixed(2))
    : (kvGrossTotal > 0 ? 99 : null);
  const paybackRate = totalAppliedPages > 0
    ? Number((paidBackCount / totalAppliedPages).toFixed(4))
    : null;

  return {
    rawReleasedTokens,
    realPromptNetSaved,
    realKvNetSaved,
    observedAvgSteps,
    rawObservedAvgSteps,
    stepCap: DEFAULT_COUNTERFACTUAL_STEP_CAP,
    cacheEffFactor: Number((1 - DEFAULT_CACHE_HIT_RATE * (1 - DEFAULT_CACHE_DISCOUNT)).toFixed(4)),
    totalAppliedPages,
    totalPrunes,
    paidBackCount,
    paidBackPromptCount,
    paybackRate,
    tailUnpaidCount,
    agedFallbackCount,
    cappedCount,
    effectiveRoiMultiple,
    distillCostRaw,
    distillCostWeighted,
    kvRebuildEst,
  };
}

export default {
  estimateTokens,
  extractStreamUsage,
  computeKvRebuildCoef,
  evaluateKvMutationRoi,
  computeKvAwareRoi,
  computeMultiTurnEventRoi,
  summarizeMultiTurnSavings,
  KV_PAGE_PENALTY_COEF,
  KV_PRUNE_PENALTY_COEF,
  KV_REBUILD_BASE_COEF,
  KV_REBUILD_HIT_WEIGHT,
  KV_REBUILD_FALLBACK_COEF,
  KV_WARM_HIT_THRESHOLD,
  KV_COLD_HIT_THRESHOLD,
  KV_WARM_REBUILD_SLOPE,
  DEFAULT_COUNTERFACTUAL_STEP_CAP,
  DEFAULT_PRUNE_STEP_CAP,
  DEFAULT_CACHE_HIT_RATE,
  DEFAULT_CACHE_DISCOUNT,
  AGED_GATE_FALLBACK_STEPS,
};
