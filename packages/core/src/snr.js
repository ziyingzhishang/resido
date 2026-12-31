/** lib/snr.js — Resido Foldable-Span SNR & cold-start trigger evaluator (zero-LLM, O(N) <1ms). */
import { selectShadowSpan, selectSubTurnShadowSpan, isCheckpointEvent, isContextLedgerCheckpointEvent, isRealUserEvent } from "./compact.js";
import { evaluateKvMutationRoi } from "./tokens.js";
import {
  PRUNE_TO_SUBTURN_COOLDOWN_MS,
  ASYNC_ONLY_PRESSURE_CEILING,
  resolveProviderKvProfile,
  computeTaskChangePoint,
  detectThrashingLoop,
  shouldDeferForProviderKv,
  evaluatePostSnapYield,
} from "./kv_profile.js";
import {
  TOOL_SIGNAL_CAP_CHARS,
  TOOL_CALL_ARGS_CAP_CHARS,
  OFFICIAL_HARD_CEILING,
  DEFAULT_CONTEXT_WINDOW,
  HEALTH_BAND_SWEET_MIN,
  HEALTH_BAND_ELEVATED_MAX,
  DEFAULT_SNR_CONFIG,
  computeWindowElasticScale,
  readTriggerConfig,
  writeTriggerConfig,
  measureSpanSnr,
  extractEventUsage,
  measureSurfaceUsage,
  classifyContextHealthBand,
  resolveEffectiveCacheHitRatio,
} from "./snr_metrics.js";

export {
  TOOL_SIGNAL_CAP_CHARS,
  TOOL_CALL_ARGS_CAP_CHARS,
  OFFICIAL_HARD_CEILING,
  DEFAULT_CONTEXT_WINDOW,
  HEALTH_BAND_SWEET_MIN,
  HEALTH_BAND_ELEVATED_MAX,
  DEFAULT_SNR_CONFIG,
  computeWindowElasticScale,
  readTriggerConfig,
  writeTriggerConfig,
  measureSpanSnr,
  extractEventUsage,
  measureSurfaceUsage,
  classifyContextHealthBand,
  resolveEffectiveCacheHitRatio,
};

/**
 * Exclude untouched static system+tools prefix (~15k-45k tok) from KV suffix invalidation penalty
 * while preserving synthetic unit tests where `pressureTokens` >> stub event sizes.
 */
export function estimateInvalidatedTailTokens(arr, shadow, eventAt, prefixTok, totalFoldTokens) {
  const rawSuffixTok = Math.max(0, prefixTok - totalFoldTokens);
  if (!shadow || !Number.isInteger(shadow.endIdx) || !Array.isArray(arr) || shadow.endIdx + 1 >= arr.length) return rawSuffixTok;
  const tailSeqs = arr.slice(shadow.endIdx + 1);
  if (!tailSeqs.length) return 0;
  const measuredTailTok = Math.max(0, Number(measureSpanSnr(tailSeqs, eventAt)?.totalFoldTokens) || 0);
  const residualPrefixTok = rawSuffixTok - measuredTailTok;
  return (residualPrefixTok >= 0 && residualPrefixTok <= 45000 && measuredTailTok > 0) ? measuredTailTok : rawSuffixTok;
}

/**
 * 评估一个活会话当前是否应由 SNR + 冷启 + 容量兜底机制触发主动换页。
 * 纯读取、无副作用，同时供 distill.js（在线判定）与 v2_api.js（工作台实时遥测）复用。
 */
export function evaluateSnrTrigger(opts) {
  const {
    nodes = [], eventAt = () => undefined, preserveSeqs = [], hasPriorCheckpoint = false, lastCheckpointAt = 0,
    pressureTokens = null, contextWindow = null, cacheHitRatio = null, model = null, provider = null,
    changePointScore = null, now = Date.now(), config = DEFAULT_SNR_CONFIG,
  } = opts || {};
  const provKv = resolveProviderKvProfile(model || provider);
  const cfg = { ...DEFAULT_SNR_CONFIG, ...(config || {}) };
  const arr = Array.isArray(nodes) ? nodes : [];
  let realTurns = 0;
  let checkpointsOnSurface = 0;
  let clCheckpointsOnSurface = 0;
  let officialCheckpointsOnSurface = 0;
  for (const seq of arr) {
    const ev = eventAt(seq);
    if (!ev) continue;
    if (isCheckpointEvent(ev)) {
      checkpointsOnSurface += 1;
      if (isContextLedgerCheckpointEvent(ev)) clCheckpointsOnSurface += 1;
      else officialCheckpointsOnSurface += 1;
    } else if (isRealUserEvent(ev)) {
      realTurns += 1;
    }
  }

  // Iter 8 Day-0 修复：只有 ContextLedger 自身存在基线（SQLite 有换页记录或表面存在 CL 自产 checkpoint）才算非冷启；
  // 既有会话仅有宿主官方 compaction-basic 摘要时，仍视为 coldStart，需要建基入库而非空转。
  const coldStart = !hasPriorCheckpoint && clCheckpointsOnSurface === 0;
  const hasOfficialCheckpointOnly = !hasPriorCheckpoint && clCheckpointsOnSurface === 0 && officialCheckpointsOnSurface > 0;
  const pressureRatio = (Number(contextWindow) > 0 && Number(pressureTokens) > 0)
    ? Number((Number(pressureTokens) / Number(contextWindow)).toFixed(4))
    : null;
  const elasticScale = computeWindowElasticScale(contextWindow, cfg);
  const isLargeWindow = cfg.elasticWindowEnabled !== false
    && Number(contextWindow) > Math.max(64000, Number(cfg.elasticAnchorWindow) || DEFAULT_SNR_CONFIG.elasticAnchorWindow);
  const effectiveThresholds = {
    minNoiseTokens: Math.round(cfg.minNoiseTokens * elasticScale),
    coldStartNoiseTokens: Math.round(cfg.coldStartNoiseTokens * elasticScale),
    coldStartFoldTokens: Math.round(cfg.coldStartFoldTokens * elasticScale),
    maxFoldTokens: Math.round(cfg.maxFoldTokens * elasticScale),
    minDeltaNoiseTokens: Math.round(cfg.minDeltaNoiseTokens * elasticScale),
    minDeltaFoldTokens: Math.round(cfg.minDeltaFoldTokens * elasticScale),
    earlyTurnStormNoiseTokens: Math.round(cfg.earlyTurnStormNoiseTokens * elasticScale),
    lowPressureDeadzoneRatio: isLargeWindow ? cfg.lowPressureDeadzoneRatio : 0,
    deadzoneNoiseCapTokens: cfg.deadzoneNoiseCapTokens,
    tailTokenBudget: cfg.tailTokenBudget > 0 ? Math.round(cfg.tailTokenBudget * elasticScale) : 0,
  };

  let effectiveKeepTurns = cfg.keepRecentTurns;
  let contractedEarlyTurn = false;
  let dynamicTailApplied = false;
  let shadow = selectShadowSpan(arr, eventAt, {
    keepRecentTurns: effectiveKeepTurns,
    preserveSeqs,
    tailTokenBudget: effectiveThresholds.tailTokenBudget,
  });
  if (shadow && !shadow.skipped && Number.isInteger(shadow.effectiveKeepTurns)) {
    effectiveKeepTurns = shadow.effectiveKeepTurns;
    dynamicTailApplied = !!shadow.dynamicTailApplied;
  }

  // 冷启 C 动态保底收缩：仅当 keepRecentTurns>1 无可折叠区、且已进入第 2 轮（realTurns >= 2，绝不切在途第 1 轮），
  // 且已结束的第 1 轮噪声 >= effectiveThresholds.earlyTurnStormNoiseTokens 时，允许临时收缩到 keepRecentTurns=1 折叠第 1 轮。
  if ((!shadow || shadow.skipped) && effectiveKeepTurns > 1 && realTurns >= 2) {
    const probe = selectShadowSpan(arr, eventAt, { keepRecentTurns: 1, preserveSeqs });
    if (probe && !probe.skipped) {
      const m1 = measureSpanSnr(probe.shadowedSeqs, eventAt);
      if (m1.noiseTokens >= effectiveThresholds.earlyTurnStormNoiseTokens) {
        shadow = probe;
        effectiveKeepTurns = 1;
        contractedEarlyTurn = true;
      }
    }
  }

    const explicitHit = (cacheHitRatio !== null && cacheHitRatio !== undefined && Number.isFinite(Number(cacheHitRatio)))
    ? Math.min(1, Math.max(0, Number(cacheHitRatio)))
    : null;
  const detectedUsage = explicitHit === null ? measureSurfaceUsage(arr, eventAt) : null;
  // 若最近 6 步内曾观测到高缓存命中（说明当前模型已开启 Prompt Caching），不因单步刚追加大日志或刚换页后的瞬时低读率误判为“无缓存”
  const detectedHit = resolveEffectiveCacheHitRatio(detectedUsage);
  const effectiveCacheHitRatio = explicitHit !== null ? explicitHit : detectedHit;

  const obsSample = (arr.length >= 6 && typeof eventAt === "function") ? arr.slice(-30).map((s) => eventAt(s)).filter(Boolean) : null;
  const obsCp = changePointScore != null ? Number(changePointScore) : (obsSample && obsSample.length >= 6 ? computeTaskChangePoint(obsSample) : null);
  const obsThrash = (obsSample && obsSample.length >= 6) ? detectThrashingLoop(obsSample) : null;
  const base = {
    coldStart, hasOfficialCheckpointOnly, realTurns, checkpointsOnSurface, clCheckpointsOnSurface,
    officialCheckpointsOnSurface, effectiveKeepTurns, dynamicTailApplied, contractedEarlyTurn,
    pressureTokens: Number(pressureTokens) || null, contextWindow: Number(contextWindow) || null,
    pressureRatio, cacheHitRatio: effectiveCacheHitRatio, elasticScale, deadzoneSuppressed: false,
    kvDeferred: false, kvBreakEvenSteps: null, kvProfile: provKv,
    changePoint: obsCp != null ? { score: obsCp } : null,
    thrashing: obsThrash ? { detected: !!obsThrash.thrashing } : null, effectiveThresholds,
    hasFoldableSpan: !!(shadow && !shadow.skipped),
    shadow: (shadow && !shadow.skipped) ? shadow : null,
    thresholds: {
      snrThreshold: cfg.snrThreshold, minNoiseTokens: cfg.minNoiseTokens,
      coldStartNoiseTokens: cfg.coldStartNoiseTokens, coldStartFoldTokens: cfg.coldStartFoldTokens,
      maxFoldTokens: cfg.maxFoldTokens, pressureRatioCeiling: cfg.pressureRatioCeiling,
      minDeltaNoiseTokens: cfg.minDeltaNoiseTokens, minDeltaFoldTokens: cfg.minDeltaFoldTokens,
      minIntervalSec: cfg.minIntervalSec, earlyTurnStormNoiseTokens: cfg.earlyTurnStormNoiseTokens,
      keepRecentTurns: cfg.keepRecentTurns, maxShadowImages: cfg.maxShadowImages,
      protectUserTurnImages: cfg.protectUserTurnImages, elasticWindowEnabled: cfg.elasticWindowEnabled !== false,
      lowPressureDeadzoneRatio: effectiveThresholds.lowPressureDeadzoneRatio,
      deadzoneNoiseCapTokens: cfg.deadzoneNoiseCapTokens,
    },
  };

  if (!shadow || shadow.skipped) {
    // 仍对整个非最新轮表面做观测指标估算（供工作台展示，不可折叠时不触发）
    const surfaceMetrics = measureSpanSnr(arr, eventAt);
    return {
      ...base,
      metrics: { ...surfaceMetrics, scope: "surface-preview" },
      shouldTrigger: false,
      triggerSource: null,
      triggerBasis: null,
      reason: shadow && shadow.skipped ? shadow.reason
        : (coldStart
            ? (realTurns <= 1 ? "cold-start-first-turn" : "cold-start-too-short")
            : (realTurns === 0 ? "post-checkpoint-in-turn" : "recent-turns-protected")),
    };
  }

  const metrics = { ...measureSpanSnr(shadow.shadowedSeqs, eventAt), scope: "shadow" };
  const basisTag = `snr=${metrics.snr.toFixed(2)},noise=${metrics.noiseTokens},fold=${metrics.totalFoldTokens}`
    + (metrics.activeImageCount > 0 ? `,imgs=${metrics.activeImageCount}` : "")
    + (contractedEarlyTurn ? ",keep=1" : "")
    + (elasticScale > 1 ? `,scale=${elasticScale}x` : "")
    + (pressureRatio !== null ? `,cap=${Math.round(pressureRatio * 100)}%` : "");
  const hitImageCap = cfg.maxShadowImages > 0 && metrics.activeImageCount >= cfg.maxShadowImages;
  const hitCeilingCap = pressureRatio !== null && pressureRatio >= cfg.pressureRatioCeiling;

  if (!cfg.enabled) {
    return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "trigger-disabled" };
  }

  // 防抖时间闸（已有换页基线时生效；冷启 B 无基线不受时间闸阻断）
  if (!coldStart && cfg.minIntervalSec > 0 && lastCheckpointAt > 0) {
    const gapSec = (now - lastCheckpointAt) / 1000;
    if (gapSec >= 0 && gapSec < cfg.minIntervalSec) {
      return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "min-interval" };
    }
  }

  // v0.7 有界低水位静默区（仅对超大窗 W > 200k 启用；绝对噪声 >= deadzoneNoiseCapTokens、高体量、图数软帽、容量红线均穿透）
  const hitDeadzone = isLargeWindow
    && effectiveThresholds.lowPressureDeadzoneRatio > 0
    && pressureRatio !== null
    && pressureRatio < effectiveThresholds.lowPressureDeadzoneRatio
    && !hitCeilingCap
    && !hitImageCap
    && metrics.noiseTokens < effectiveThresholds.deadzoneNoiseCapTokens
    && metrics.newFoldTokens < effectiveThresholds.maxFoldTokens;

  // 软性 KV Cache 回本门控（v0.5 升级：统一调用 tokens.js evaluateKvMutationRoi 单一真源，并纳入蒸馏成本与热缓存冷启保护）
  const evalKvDeferral = (optsKv = {}) => {
    const allowColdStart = !!(optsKv && optsKv.allowColdStart);
    if (cfg.kvRoiGateEnabled === false) return null;
    if ((!allowColdStart && coldStart) || hitCeilingCap || hitImageCap) return null;
    // 若实测厂商明确未启用 Prompt Cache（cacheHitRatio < 5%），不存在缓存重建损失，不延后换页
    if (effectiveCacheHitRatio !== null && effectiveCacheHitRatio < 0.05) {
      return { breakEvenSteps: 0, defer: false, cacheHitRatio: effectiveCacheHitRatio };
    }
    const prefixTok = Number(pressureTokens) || 0;
    const minPrefix = Math.max(8000, Number(cfg.kvPrefixMinTokens) || DEFAULT_SNR_CONFIG.kvPrefixMinTokens);
    const maxBreakEven = Math.max(1, Number(cfg.kvBreakEvenMaxTurns) || DEFAULT_SNR_CONFIG.kvBreakEvenMaxTurns);
    // 超大窗低水位热缓存护栏：已实测热缓存（>= 50%）且处于低水位（r < 25%）时，按窗口比例抬高硬穿透门槛（默认 20% 窗口），
    // 防止 1M 窗口仅 15% 占用（如读十几份文档产生 70k 工具噪声）直接击穿 KV 回本门控导致血亏冷重建。
    const isWarmLowLargeWindow = isLargeWindow
      && effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50
      && pressureRatio !== null && pressureRatio < 0.25;
    const windowScaledNoiseBypass = isWarmLowLargeWindow
      ? Math.round(Number(contextWindow) * 0.20)
      : 0;
    // 冷启热缓存护栏：显式观测到热缓存（>= 50%）且处于低水位（r < 25%）时，保护热缓存不被小/中噪声击穿
    if (allowColdStart && coldStart) {
      const isWarmCold = effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50;
      if (!isWarmCold) return null;
      const hardBypassCold = Math.max(
        effectiveThresholds.minNoiseTokens * 2,
        Math.round(effectiveThresholds.deadzoneNoiseCapTokens * elasticScale),
        windowScaledNoiseBypass,
      );
      if (metrics.noiseTokens >= hardBypassCold) return null;
      if (pressureRatio !== null && pressureRatio < 0.25) {
        const cpEstCold = Math.min(2000, Math.max(400, Math.round(metrics.signalTokens * 0.6)));
        const distillEstCold = Math.min(16000, Math.round(metrics.totalFoldTokens * 0.65)) + cpEstCold * 3;
        const retainedTailCold = estimateInvalidatedTailTokens(arr, shadow, eventAt, prefixTok, metrics.totalFoldTokens);
        const roiCold = evaluateKvMutationRoi({
          invalidatedSuffixTokens: retainedTailCold + cpEstCold, savedTokens: Math.max(1, metrics.totalFoldTokens - cpEstCold),
          distillCostTokens: distillEstCold, cacheHitRatio: effectiveCacheHitRatio, cacheWriteMultiplier: provKv.cacheWriteMult, isPrune: false,
        });
        return {
          breakEvenSteps: roiCold.breakEvenSteps,
          rebuildPenalty: roiCold.rebuildPenalty,
          perTurnSavings: Math.max(1, metrics.totalFoldTokens - cpEstCold),
          cacheHitRatio: effectiveCacheHitRatio,
          defer: roiCold.breakEvenSteps > Math.min(1.5, maxBreakEven),
        };
      }
    }
    if (prefixTok < minPrefix) return null;
    if (pressureRatio !== null && pressureRatio >= 0.55) return null;
    const hardNoiseBypass = Math.max(
      effectiveThresholds.minNoiseTokens * 2,
      Math.round(effectiveThresholds.deadzoneNoiseCapTokens * elasticScale),
      windowScaledNoiseBypass,
    );
    if (metrics.noiseTokens >= hardNoiseBypass) return null;

    const cpEst = Math.min(2000, Math.max(400, Math.round(metrics.signalTokens * 0.6)));
    const retainedTailTok = estimateInvalidatedTailTokens(arr, shadow, eventAt, prefixTok, metrics.totalFoldTokens);
    const perTurnSavings = Math.max(1, metrics.totalFoldTokens - cpEst);
    // 仅在实测到热缓存（>= 50%）时把蒸馏开销一并计入回本步数；无实测 cacheHitRatio 时保持旧口径零回归
    const distillCostTokens = (effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50)
      ? (Math.min(16000, Math.round(metrics.totalFoldTokens * 0.65)) + cpEst * 3)
      : 0;
    const roi = evaluateKvMutationRoi({
      invalidatedSuffixTokens: retainedTailTok + cpEst, savedTokens: perTurnSavings,
      distillCostTokens, cacheHitRatio: effectiveCacheHitRatio, cacheWriteMultiplier: provKv.cacheWriteMult, isPrune: false,
    });
    const maxH = Math.max(1, Number(cfg.kvBreakEvenMaxTurns) || DEFAULT_SNR_CONFIG.kvBreakEvenMaxTurns);
    if (provKv.highWritePenalty && effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50) {
      const cp = obsCp != null ? obsCp : 0;
      const isThr = Boolean(obsThrash && obsThrash.thrashing);
      if (shouldDeferForProviderKv({ profile: provKv, cacheHitRatio: effectiveCacheHitRatio, pressureRatio: pressureRatio ?? 0, changePointScore: cp, isThrashing: isThr, hardCeiling: OFFICIAL_HARD_CEILING })) {
        return { breakEvenSteps: roi.breakEvenSteps, rebuildPenalty: roi.rebuildPenalty, perTurnSavings, cacheHitRatio: effectiveCacheHitRatio, defer: true, changePointScore: cp };
      }
    }
    if (roi.breakEvenSteps > maxH) {
      return {
        breakEvenSteps: roi.breakEvenSteps,
        rebuildPenalty: roi.rebuildPenalty,
        perTurnSavings,
        cacheHitRatio: effectiveCacheHitRatio,
        defer: true,
      };
    }
    return { breakEvenSteps: roi.breakEvenSteps, defer: false, cacheHitRatio: effectiveCacheHitRatio };
  };

  const checkProvCpDefer = () => {
    if (!provKv.highWritePenalty || hitCeilingCap || effectiveCacheHitRatio === null || effectiveCacheHitRatio < 0.50) return null;
    if (pressureRatio !== null && pressureRatio >= OFFICIAL_HARD_CEILING) return null;
    const cp = obsCp != null ? obsCp : 0;
    const isThr = Boolean(obsThrash && obsThrash.thrashing);
    if (shouldDeferForProviderKv({ profile: provKv, cacheHitRatio: effectiveCacheHitRatio, pressureRatio: pressureRatio ?? 0, changePointScore: cp, isThrashing: isThr, hardCeiling: OFFICIAL_HARD_CEILING })) {
      return { ...base, kvDeferred: true, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: `cp-defer(cp=${cp}):` + basisTag, reason: "kv-changepoint-deferred" };
    }
    return null;
  };
  // 臂 2（冷启 B 引导）：无 SQLite 换页基线且无表面 checkpoint，基于 live surface 实际噪声/体量/多图软帽立即建基
  const MIN_CEILING_FOLD_TOKENS = 2000;
  if (coldStart) {
    const ceilingOnly = hitCeilingCap && metrics.noiseTokens < effectiveThresholds.coldStartNoiseTokens && metrics.totalFoldTokens < effectiveThresholds.coldStartFoldTokens && !hitImageCap;
    if (ceilingOnly && metrics.totalFoldTokens < MIN_CEILING_FOLD_TOKENS) {
      return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "below-ceiling-min-fold" };
    }
    if (metrics.noiseTokens >= effectiveThresholds.coldStartNoiseTokens || metrics.totalFoldTokens >= effectiveThresholds.coldStartFoldTokens
        || hitImageCap
        || hitCeilingCap) {
      if (hitDeadzone) {
        return {
          ...base,
          deadzoneSuppressed: true,
          metrics,
          shouldTrigger: false,
          triggerSource: null,
          triggerBasis: "deadzone:" + basisTag,
          reason: "low-pressure-deadzone",
        };
      }
      const coldKv = evalKvDeferral({ allowColdStart: true });
      if (coldKv && coldKv.defer === true) {
        return {
          ...base,
          kvDeferred: true,
          kvBreakEvenSteps: coldKv.breakEvenSteps,
          metrics,
          shouldTrigger: false,
          triggerSource: null,
          triggerBasis: `kv-defer-cold(H=${coldKv.breakEvenSteps}):` + basisTag,
          reason: "kv-roi-deferred",
        };
      }
      const cpCold = checkProvCpDefer();
      if (cpCold) return cpCold;
      return {
        ...base, metrics,
        shouldTrigger: true,
        triggerSource: "snr-coldstart",
        triggerBasis: "coldstart:" + basisTag,
        reason: hitImageCap ? "cold-start-image-cap" : (contractedEarlyTurn ? "cold-start-early-turn-storm" : "cold-start-bootstrap"),
      };
    }
    return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "below-coldstart-floor" };
  }

  // 已有换页基线：防抖增量闸（避免刚换完页又因微弱新增重复震荡；但窗口占用逼近天花板或活跃图片越上限时允许穿透）
  if (!hitCeilingCap && !hitImageCap && metrics.noiseTokens < effectiveThresholds.minDeltaNoiseTokens && metrics.newFoldTokens < effectiveThresholds.minDeltaFoldTokens) {
    return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "below-delta-floor" };
  }

  // 臂 1（主力）：可折叠区间信噪比劣化 + 达到弹性可回收噪声底线，或活跃图片张数达软帽
  const hitPrimarySnr = (metrics.snr < cfg.snrThreshold && metrics.noiseTokens >= effectiveThresholds.minNoiseTokens) || hitImageCap;
  if (hitPrimarySnr) {
    if (hitDeadzone) {
      return {
        ...base,
        deadzoneSuppressed: true,
        metrics,
        shouldTrigger: false,
        triggerSource: null,
        triggerBasis: "deadzone:" + basisTag,
        reason: "low-pressure-deadzone",
      };
    }
    const kvCheck = evalKvDeferral();
    if (kvCheck && kvCheck.defer !== false) {
      return {
        ...base,
        kvDeferred: true,
        kvBreakEvenSteps: kvCheck.breakEvenSteps,
        metrics,
        shouldTrigger: false,
        triggerSource: null,
        triggerBasis: `kv-defer(H=${kvCheck.breakEvenSteps}):` + basisTag,
        reason: "kv-roi-deferred",
      };
    }
    const cpHit = checkProvCpDefer();
    if (cpHit) return cpHit;
    return {
      ...base,
      kvBreakEvenSteps: kvCheck ? kvCheck.breakEvenSteps : null,
      metrics,
      shouldTrigger: true,
      triggerSource: "snr-degraded",
      triggerBasis: (hitImageCap ? "media:" : "snr:") + basisTag,
      reason: hitImageCap ? "snr-media-image-cap" : (contractedEarlyTurn ? "snr-degraded-early-storm" : "snr-degraded"),
    };
  }

  // 臂 3（高信噪比容量兜底）：纯高质量长对话或窗口占用逼近官方 50% 压缩线（防 <2K 空折）
  if (metrics.newFoldTokens >= effectiveThresholds.maxFoldTokens || hitCeilingCap) {
    if (metrics.newFoldTokens < effectiveThresholds.maxFoldTokens && hitCeilingCap && metrics.totalFoldTokens < MIN_CEILING_FOLD_TOKENS) {
      return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "below-ceiling-min-fold" };
    }
    // v0.5：若未逼近容量红线（!hitCeilingCap）、处于热缓存低水位（r < 25%）且未达大窗/2x 巨量折叠体量，走 KV 回本门控避免大窗低水位误折
    const warmVolBypassCap = Math.max(
      effectiveThresholds.maxFoldTokens * 2,
      isLargeWindow ? Math.round(Number(contextWindow) * 0.22) : 0,
    );
    if (!hitCeilingCap
      && effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50
      && pressureRatio !== null && pressureRatio < 0.25
      && metrics.newFoldTokens < warmVolBypassCap) {
      const kvCeil = evalKvDeferral();
      if (kvCeil && kvCeil.defer !== false) {
        return {
          ...base,
          kvDeferred: true,
          kvBreakEvenSteps: kvCeil.breakEvenSteps,
          metrics,
          shouldTrigger: false,
          triggerSource: null,
          triggerBasis: `kv-defer-vol(H=${kvCeil.breakEvenSteps}):` + basisTag,
          reason: "kv-roi-deferred",
        };
      }
    }
    const cpCeil = checkProvCpDefer();
    if (cpCeil) return cpCeil;
    return {
      ...base, metrics,
      shouldTrigger: true,
      triggerSource: "capacity-ceiling",
      triggerBasis: "ceiling:" + basisTag,
      reason: hitCeilingCap ? "pressure-ratio-ceiling" : "fold-volume-ceiling",
    };
  }

  return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "healthy-snr" };
}

/**
 * Iter 6 + v0.7 Iter 3：超长单轮分段换页（Sub-Turn Compaction）触发评估器。
 * - 常规路径：step >= subTurnMinStep (12) 且前半段噪声/折叠量/占用越线；
 * - v0.7 复合路径：step >= subTurnEarlyStep (6) 且单轮可折叠区已爆发至 >= subTurnEarlySpanTokens (35k) 或逼近占用红线时提前止暴；
 * 严格保护尾部活跃步与 tool-call 配对完整性。
 */
export function evaluateSubTurnTrigger(opts) {
  const {
    nodes, eventAt, step = 0, config = DEFAULT_SNR_CONFIG, contextWindow = null, pressureTokens = null,
    cacheHitRatio = null, model = null, provider = null, changePointScore = null,
    lastSubTurnAt = 0, lastPruneAt = 0, preserveSeqs = null, now = Date.now(),
  } = opts || {};
  const provKv = resolveProviderKvProfile(model || provider);
  const cfg = { ...DEFAULT_SNR_CONFIG, ...(config || {}) };
  if (!cfg.enabled || !cfg.subTurnEnabled) {
    return { shouldTrigger: false, reason: "subturn-disabled", shadow: null, metrics: null };
  }
  const curStep = Number(step);
  const earlyStep = Math.max(3, Math.min(cfg.subTurnMinStep, Number(cfg.subTurnEarlyStep) || DEFAULT_SNR_CONFIG.subTurnEarlyStep));
  if (!Number.isFinite(curStep) || curStep < earlyStep) {
    return { shouldTrigger: false, reason: "below-min-step", shadow: null, metrics: null };
  }
  const pressureRatio = (Number(contextWindow) > 0 && Number(pressureTokens) > 0)
    ? (Number(pressureTokens) / Number(contextWindow)) : null;
  const hitCeiling = pressureRatio !== null && pressureRatio >= cfg.pressureRatioCeiling;
  // W17-03: Bidirectional prune → sub-turn cooldown (emergency >= 85% bypasses)
  if (lastPruneAt > 0 && (now - lastPruneAt) >= 0 && (now - lastPruneAt) < PRUNE_TO_SUBTURN_COOLDOWN_MS
      && (pressureRatio === null || pressureRatio < 0.85)) {
    return { shouldTrigger: false, triggerSource: null, kvDeferred: true, reason: "subturn-post-prune-cooldown", shadow: null, metrics: null, pressureRatio };
  }
  const isEarlyProbe = curStep < cfg.subTurnMinStep;
  const elasticScale = computeWindowElasticScale(contextWindow, cfg);
  const effCooldownSec = (elasticScale > 1 && pressureRatio !== null && pressureRatio < 0.22 && !hitCeiling)
    ? Math.round(cfg.subTurnCooldownSec * 1.5)
    : cfg.subTurnCooldownSec;
  if (effCooldownSec > 0 && lastSubTurnAt > 0 && ((now - lastSubTurnAt) / 1000) < effCooldownSec) {
    return { shouldTrigger: false, reason: "subturn-cooldown", shadow: null, metrics: null, pressureRatio, elasticScale };
  }
  const arr = Array.isArray(nodes) ? nodes : [];
  const shadow = selectSubTurnShadowSpan(arr, eventAt, {
    retainTailSteps: isEarlyProbe ? Math.min(cfg.subTurnRetainSteps, 3) : cfg.subTurnRetainSteps,
    minFoldSteps: isEarlyProbe ? 3 : Math.max(4, Math.min(6, cfg.subTurnRetainSteps)),
    protectUserTurnImages: cfg.protectUserTurnImages !== false,
    preserveSeqs,
  });
  if (!shadow) {
    return { shouldTrigger: false, reason: isEarlyProbe ? "below-min-step" : "no-subturn-span", shadow: null, metrics: null };
  }
  const metrics = { ...measureSpanSnr(shadow.shadowedSeqs, eventAt), scope: "subturn-shadow" };
  let effectiveCacheHitRatio = (cacheHitRatio !== null && cacheHitRatio !== undefined && Number.isFinite(Number(cacheHitRatio)))
    ? Math.max(0, Math.min(1, Number(cacheHitRatio)))
    : null;
  if (effectiveCacheHitRatio === null && arr.length > 0 && typeof eventAt === "function") {
    effectiveCacheHitRatio = resolveEffectiveCacheHitRatio(measureSurfaceUsage(arr, eventAt));
  }
  const basisTag = `subturn:step=${curStep},foldSteps=${shadow.foldedSteps},snr=${metrics.snr.toFixed(2)},noise=${metrics.noiseTokens},fold=${metrics.newFoldTokens}`
    + (elasticScale > 1 ? `,scale=${elasticScale}x` : "")
    + (pressureRatio !== null ? `,cap=${Math.round(pressureRatio * 100)}%` : "");

  const stObsSample = (arr.length >= 6 && typeof eventAt === "function") ? arr.slice(-30).map((s) => eventAt(s)).filter(Boolean) : null;
  const stCp = changePointScore != null ? Number(changePointScore) : (stObsSample && stObsSample.length >= 6 ? computeTaskChangePoint(stObsSample) : null);
  const stThrash = (stObsSample && stObsSample.length >= 6) ? detectThrashingLoop(stObsSample) : null;
  const stMeta = { kvProfile: provKv, changePoint: stCp != null ? { score: stCp } : null, thrashing: stThrash ? { detected: !!stThrash.thrashing } : null };
  // Wave A：热缓存低水位 sub-turn KV-ROI 与 Wave 18 净产出率 η 保护（仅实测 cacheHitRatio >= 0.50 且未逼近压力天花板时介入）
  const maybeDeferSubTurnKv = () => {
    if (hitCeiling || cfg.kvRoiGateEnabled === false) return null;
    if (effectiveCacheHitRatio === null || effectiveCacheHitRatio < 0.50) return null;
    const retainedTailTok = estimateInvalidatedTailTokens(arr, shadow, eventAt, Number(pressureTokens) || 0, metrics.totalFoldTokens);
    const cpEst = Math.min(2000, Math.max(400, Math.round(metrics.signalTokens * 0.6)));
    const savedEst = Math.max(1, metrics.totalFoldTokens - cpEst);
    const isLargeWindow = elasticScale > 1 && Number(contextWindow) > 0;
    const lowLargeWin = isLargeWindow
      && pressureRatio !== null && pressureRatio < 0.28
      && metrics.noiseTokens < Math.round(Number(contextWindow) * 0.20);
    const lowNormalWin = pressureRatio !== null && pressureRatio < 0.25
      && metrics.noiseTokens < Math.round(cfg.subTurnNoiseTokens * elasticScale * 2);
    if (lowLargeWin || lowNormalWin) {
      const distillCostTokens = Math.min(16000, Math.round(metrics.totalFoldTokens * 0.65)) + cpEst * 3;
      const roi = evaluateKvMutationRoi({
        invalidatedSuffixTokens: retainedTailTok + cpEst, savedTokens: savedEst,
        distillCostTokens, cacheHitRatio: effectiveCacheHitRatio, cacheWriteMultiplier: provKv.cacheWriteMult, isPrune: false,
      });
      const maxH = Math.max(1, Number(cfg.kvBreakEvenMaxTurns) || DEFAULT_SNR_CONFIG.kvBreakEvenMaxTurns);
      const cpDef = (provKv.highWritePenalty && effectiveCacheHitRatio >= 0.50) ? shouldDeferForProviderKv({
        profile: provKv, cacheHitRatio: effectiveCacheHitRatio, pressureRatio: pressureRatio ?? 0,
        changePointScore: stCp != null ? stCp : 0, isThrashing: Boolean(stThrash && stThrash.thrashing), hardCeiling: OFFICIAL_HARD_CEILING,
      }) : false;
      if (cpDef || roi.breakEvenSteps > maxH) {
        return {
          shouldTrigger: false, triggerSource: null, kvDeferred: true, kvBreakEvenSteps: roi.breakEvenSteps, ...stMeta,
          triggerBasis: `kv-defer-subturn(H=${roi.breakEvenSteps}):` + basisTag, reason: "subturn-kv-roi-deferred",
          shadow: null, metrics, pressureRatio, elasticScale,
        };
      }
    }
    if (pressureRatio !== null && pressureRatio < ASYNC_ONLY_PRESSURE_CEILING) {
      const yieldRes = evaluatePostSnapYield({ savedTokens: savedEst, retainedTailTokens: retainedTailTok, pressureRatio });
      if (!yieldRes.ok) {
        return {
          shouldTrigger: false, triggerSource: null, kvDeferred: true, postSnapEta: yieldRes.eta, ...stMeta,
          triggerBasis: `kv-defer-subturn(eta=${yieldRes.eta}):` + basisTag, reason: "subturn-kv-roi-deferred",
          shadow: null, metrics, pressureRatio, elasticScale,
        };
      }
    }
    return null;
  };

  if (isEarlyProbe) {
    const effEarlySpan = Math.round((Number(cfg.subTurnEarlySpanTokens) || DEFAULT_SNR_CONFIG.subTurnEarlySpanTokens) * elasticScale);
    const largeWinLowPressure = elasticScale > 1 && pressureRatio !== null && pressureRatio < 0.22;
    const earlyStormHit = metrics.newFoldTokens >= effEarlySpan && !largeWinLowPressure;
    if (earlyStormHit || hitCeiling) {
      const deferred = maybeDeferSubTurnKv();
      if (deferred) return deferred;
      return {
        shouldTrigger: true, triggerSource: "sub-turn", triggerBasis: basisTag, ...stMeta,
        reason: hitCeiling ? "subturn-capacity-ceiling" : "subturn-early-storm",
        shadow, metrics, pressureRatio, elasticScale,
      };
    }
    return {
      shouldTrigger: false,
      triggerSource: null,
      triggerBasis: basisTag,
      reason: "below-min-step",
      shadow: null,
      metrics,
      pressureRatio,
      elasticScale,
    };
  }

  const effSubNoise = Math.round(cfg.subTurnNoiseTokens * elasticScale);
  const effSubHardFold = Math.round(cfg.subTurnHardFoldTokens * elasticScale);
  const noiseHit = metrics.snr < Math.max(cfg.snrThreshold, 0.45) && metrics.noiseTokens >= effSubNoise;
  const volumeHit = metrics.newFoldTokens >= effSubHardFold;
  if (noiseHit || volumeHit || hitCeiling) {
    const deferred = maybeDeferSubTurnKv();
    if (deferred) return deferred;
    return {
      shouldTrigger: true, triggerSource: "sub-turn", triggerBasis: basisTag, ...stMeta,
      reason: hitCeiling ? "subturn-capacity-ceiling" : (noiseHit ? "subturn-noise" : "subturn-volume"),
      shadow, metrics, pressureRatio, elasticScale,
    };
  }
  return {
    shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, ...stMeta,
    reason: "subturn-healthy", shadow, metrics, pressureRatio, elasticScale,
  };
}

export default {
  OFFICIAL_HARD_CEILING,
  DEFAULT_CONTEXT_WINDOW,
  HEALTH_BAND_SWEET_MIN,
  HEALTH_BAND_ELEVATED_MAX,
  DEFAULT_SNR_CONFIG,
  computeWindowElasticScale,
  readTriggerConfig,
  writeTriggerConfig,
  measureSpanSnr,
  extractEventUsage,
  measureSurfaceUsage,
  resolveEffectiveCacheHitRatio,
  classifyContextHealthBand,
  estimateInvalidatedTailTokens,
  evaluateSnrTrigger,
  evaluateSubTurnTrigger,
};
