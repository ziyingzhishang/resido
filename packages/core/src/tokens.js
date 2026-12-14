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
      const hasExclusiveField = u.cacheReadTokens != null || u.cache_read_tokens != null
        || u.cacheReadInputTokens != null || u.cache_read_input_tokens != null
        || cacheWriteTokens > 0;
      isExclusive = hasExclusiveField && (cachedInputTokens > rawIn || cacheWriteTokens > 0);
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
export function computeKvAwareRoi(params = {}) {
  const savedTokens = Math.max(0, Number(params.savedTokens) || 0);
  const afterTokens = Math.max(0, Number(params.afterTokens) || 0);
  const llmInputTokens = Math.max(0, Number(params.llmInputTokens) || 0);
  const llmOutputTokens = Math.max(0, Number(params.llmOutputTokens) || 0);
  const cachedInputTokens = Math.min(llmInputTokens, Math.max(0, Number(params.cachedInputTokens) || 0));
  const isPrune = !!params.isPrune;
  const horizonSteps = Math.max(1, Number(params.horizonSteps) || 3);

  const nonCachedIn = Math.max(0, llmInputTokens - cachedInputTokens);
  const distillWeightedCost = Math.round(nonCachedIn + cachedInputTokens * 0.25 + llmOutputTokens * 3);
  const distillRawTokens = llmInputTokens + llmOutputTokens;
  const kvPenalty = savedTokens > 0 ? Math.round(afterTokens * (isPrune ? 0.25 : 0.75)) : 0;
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

export default { estimateTokens, extractStreamUsage, computeKvAwareRoi };
