/** lib/pruner.js — Resido DSH 宿主适配层（轮内已消费大工具结果语义感知瘦身 + 多模态截图步级卸载）。
 *
 * 全部纯算法（4 级语义分级、二因子保留效用、双档滞回水线、KV 前缀成本门控、计划文档纲要压缩、
 * 策略配置持久化、Re-read Miss 检测）已抽离至宿主无关内核 `@resido/core/pruner`。
 * 本文件仅保留 DSH 专有写回协议（`compaction/prune` + `tool/result` replace、`image/offload`）
 * 与 `agent/pre-step` 中间件装配。
 */
import {
  CL_PRUNE_MARKER_PREFIX,
  RESIDO_PRUNE_MARKER_PREFIX,
  LEGACY_PRUNE_MARKER_PREFIX,
  TOOL_CLASS,
  PRUNER_SEMANTIC_WEIGHTS,
  DEFAULT_PRUNER_CONFIG,
  computeCandidateUtility,
  readPrunerConfig,
  writePrunerConfig,
  classifyToolResult,
  pruneSupersededExecutionContent,
  summarizePlanArtifactContent,
  normalizeReReadPath,
  detectReReadMisses,
  pruneToolContent,
  selectPrunableToolResults,
  planPruneBatch,
} from "@resido/core/pruner";
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile, resolveContextWindow } from "./distill.js";
import { isInternalSystemSession } from "./compact.js";
import { KV_WARM_HIT_THRESHOLD, evaluateKvMutationRoi, estimateTokens } from "./tokens.js";
import { resolveProviderKvProfile, shouldDeferWarmImageOffload } from "@resido/core/kv-profile";
import { boundMap } from "@resido/core/config";
import { resolveSessionModel } from "./distill_predistill.js";
import { measureSpanSnr, measureSurfaceUsage, DEFAULT_CONTEXT_WINDOW } from "./snr.js";
import { selectOffloadableToolImagesFromEvents } from "./media.js";
import { createCompatPressureFn } from "./dsh_token_meter.js";

export {
  CL_PRUNE_MARKER_PREFIX,
  RESIDO_PRUNE_MARKER_PREFIX,
  LEGACY_PRUNE_MARKER_PREFIX,
  TOOL_CLASS,
  PRUNER_SEMANTIC_WEIGHTS,
  DEFAULT_PRUNER_CONFIG,
  computeCandidateUtility,
  readPrunerConfig,
  writePrunerConfig,
  classifyToolResult,
  pruneSupersededExecutionContent,
  summarizePlanArtifactContent,
  normalizeReReadPath,
  detectReReadMisses,
  pruneToolContent,
  selectPrunableToolResults,
  planPruneBatch,
};

function measureSessionSurfaceSnr(session) {
  try {
    const nodes = Array.from((session && session.surface && session.surface.nodes) || []);
    if (!nodes.length) return null;
    const evAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
    const m = measureSpanSnr(nodes, evAt);
    return (m && Number.isFinite(Number(m.snr))) ? Number(m.snr) : null;
  } catch {
    return null;
  }
}

/**
 * 执行一次批量轮内 tool/result 瘦身（完全遵循 DSH compaction/prune + tool/result replace 契约）。
 * 策略选择与水线/KV 前缀门控完全复用 `@resido/core/pruner` 的 `selectPrunableToolResults` + `planPruneBatch`。
 */
export function pruneConsumedToolResults(session, cfg = DEFAULT_PRUNER_CONFIG) {
  const t0 = performance.now();
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  if (!c.enabled) return { pruned: false, reason: "disabled", count: 0, savedTokens: 0, beforeTokens: 0, afterTokens: 0, durationMs: 0 };
  if (!session || typeof session.append !== "function") {
    return { pruned: false, reason: "no-session-append", count: 0, savedTokens: 0, beforeTokens: 0, afterTokens: 0, durationMs: 0 };
  }

  const sel = selectPrunableToolResults(session, c);
  const plan = planPruneBatch(sel, c);
  if (!plan.shouldPrune) {
    return {
      pruned: false,
      reason: plan.reason,
      ...(plan.kvDeferred ? { kvDeferred: true, kvBreakEvenSteps: plan.kvBreakEvenSteps, invalidatedSuffixTokens: plan.invalidatedSuffixTokens } : {}),
      ...(plan.candidateCount !== undefined ? { candidateCount: plan.candidateCount } : {}),
      ...(plan.reclaimableTokens !== undefined ? { reclaimableTokens: plan.reclaimableTokens } : {}),
      count: 0,
      protectedPlanCount: plan.protectedPlanCount,
      supersededCount: plan.supersededCount,
      planArtifactCount: plan.planArtifactCount,
      savedTokens: 0,
      beforeTokens: 0,
      afterTokens: 0,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const {
    selected,
    stoppedAtWaterline,
    waterlineTargetTokens: activeWaterlineTarget,
    remainingNoiseAfter: remainingNoise,
    deferredCount,
    deferredHighValueCount,
    protectedPlanCount,
  } = plan;

  const snrBefore = c.measureSnr ? measureSessionSurfaceSnr(session) : null;

  let count = 0;
  let beforeTokens = 0;
  let afterTokens = 0;
  let appliedSupersededCount = 0;
  let appliedPlanArtifactCount = 0;
  const prunedSeqs = [];
  const prunedPathSet = new Set();

  for (const item of selected) {
    const { seq, ev, extracted, pruned } = item;
    let nextData;
    if (extracted.kind === "derived" || extracted.kind === "data-message") {
      const nextMsg = Object.freeze({ ...extracted.message, content: pruned.content });
      nextData = { ...(ev.data || {}), message: nextMsg };
    } else {
      nextData = { ...(ev.data || {}), content: pruned.content };
    }
    try {
      const officialTok = (c.tokenMeterPort && typeof c.tokenMeterPort.estimateEvent === "function")
        ? c.tokenMeterPort.estimateEvent(ev, session)
        : (typeof c.estimateEventFn === "function" ? c.estimateEventFn(ev, session) : null);
      const shadowTok = (Number.isFinite(officialTok) && officialTok > 0) ? Math.round(officialTok) : pruned.origTok;
      session.append("compaction/prune", {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: shadowTok,
      });
      session.append("tool/result", nextData, {
        surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      });
      count += 1;
      beforeTokens += pruned.origTok;
      afterTokens += pruned.afterTok;
      if (pruned.strategy === "superseded-execution") appliedSupersededCount += 1;
      if (pruned.strategy === "plan-outline") appliedPlanArtifactCount += 1;
      prunedSeqs.push(seq);
      const normFp = normalizeReReadPath(item.filePath);
      if (normFp) prunedPathSet.add(normFp);
    } catch {
      /* 单节点被宿主拒绝时 fail-soft 跳过，已提交节点仍合法一致 */
    }
  }

  const savedTokens = Math.max(0, beforeTokens - afterTokens);
  const utilityRange = selected.length
    ? [selected[0].utility, selected[selected.length - 1].utility]
    : null;
  const prunedPaths = [...prunedPathSet];
  return {
    pruned: count > 0,
    reason: count > 0 ? "applied" : "append-rejected",
    count,
    candidateCount: sel.candidates.length,
    prunedSeqs,
    prunedPaths,
    beforeTokens,
    afterTokens,
    savedTokens,
    protectedPlanCount,
    supersededCount: appliedSupersededCount,
    planArtifactCount: appliedPlanArtifactCount,
    stoppedAtWaterline,
    waterlineTargetTokens: activeWaterlineTarget,
    remainingNoiseAfter: remainingNoise,
    deferredCount,
    deferredHighValueCount,
    utilityRange,
    ...(snrBefore !== null ? { snrBefore } : {}),
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
}

/**
 * v0.3：扫描活会话表面，识别满足步级卸载条件的已消费旧 tool/result 截图（严禁动 user/message 参考图）。
 */
export function selectOffloadableToolImages(session, cfg = DEFAULT_PRUNER_CONFIG) {
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  let nodes = [];
  try { nodes = Array.from((session && session.surface && session.surface.nodes) || []); } catch { nodes = []; }
  if (!nodes.length) {
    return { targets: [], candidateImageCount: 0, reclaimableVisionTokens: 0, totalActiveToolImages: 0, shouldOffload: false, reason: "empty-surface" };
  }
  const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
  const deriveMessage = (session && typeof session.deriveEventMessage === "function")
    ? (ev) => session.deriveEventMessage(ev)
    : null;
  return selectOffloadableToolImagesFromEvents(nodes, eventAt, { config: c, deriveMessage });
}

/**
 * v0.3：复用 DSH 原生 `image/offload` 投影协议批量卸载旧工具截图像素（零消息重写、原图永久留存附件库）。
 */
export function offloadConsumedToolImages(session, cfg = DEFAULT_PRUNER_CONFIG, opts = {}) {
  const t0 = performance.now();
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  if (!c.imageOffloadEnabled) {
    return { offloaded: false, reason: "disabled", imageCount: 0, targetCount: 0, savedTokens: 0, seqs: [], durationMs: 0 };
  }
  if (!session || typeof session.append !== "function") {
    return { offloaded: false, reason: "no-session-append", imageCount: 0, targetCount: 0, savedTokens: 0, seqs: [], durationMs: 0 };
  }
  const sel = (opts && opts.preselected && typeof opts.preselected === "object")
    ? opts.preselected
    : selectOffloadableToolImages(session, c);
  if (!sel.shouldOffload || !sel.targets.length) {
    return {
      offloaded: false,
      reason: sel.reason || "below-batch-threshold",
      imageCount: 0,
      targetCount: 0,
      candidateImageCount: sel.candidateImageCount,
      reclaimableVisionTokens: sel.reclaimableVisionTokens,
      savedTokens: 0,
      seqs: [],
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
  const payloadTargets = sel.targets.map((t) => ({ seq: t.seq, imageIndexes: t.imageIndexes }));
  try {
    session.append("image/offload", { targets: payloadTargets });
  } catch {
    return {
      offloaded: false,
      reason: "append-rejected",
      imageCount: 0,
      targetCount: 0,
      savedTokens: 0,
      seqs: [],
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
  return {
    offloaded: true,
    reason: "applied",
    imageCount: sel.candidateImageCount,
    targetCount: payloadTargets.length,
    savedTokens: sel.reclaimableVisionTokens,
    seqs: payloadTargets.map((t) => t.seq),
    targets: payloadTargets,
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
}

/**
 * 创建轮内工具结果瘦身与多模态截图步级卸载中间件（挂在 agent/pre-step { global: true }，零 LLM 成本，<2ms）。
 */
export function createIntraTurnPruner(opts) {
  const {
    bridgeDir,
    store = null,
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    sessionFileFn = defaultSessionFile,
    tokenMeterPort = null,
    pressureFn: _rawPressureFn = null,
    getLastFoldAtFn = null,
    isDistillActiveFn = null,
    now = () => Date.now(),
    log = () => {},
  } = opts || {};
  const pressureFn = _rawPressureFn || (tokenMeterPort?.isAvailable?.() ? createCompatPressureFn(tokenMeterPort) : null);

  const lastPruneAtBySid = new Map();
  const lastImgOffloadAtBySid = new Map();
  const lastKvDeferAt = new Map();
  const recentPrunesBySid = new Map();
  const reReadExemptBySid = new Map();
  const recordKvDefer = (sid, kind, reason, model, savedEst = 0, tNow = Date.now()) => {
    if (!store || typeof store.recordKvDeferral !== "function" || !sid) return;
    const key = `${sid}:${kind}`;
    const prev = lastKvDeferAt.get(key) || 0;
    if (prev > 0 && (tNow - prev) < 60000) return;
    boundMap(lastKvDeferAt, key, tNow, 512);
    store.recordKvDeferral({ sessionId: sid, kind, reason, model: model || null, savedEst, now: tNow });
  };

  async function middleware(payload, next) {
    try {
      const cfg = readPrunerConfig(bridgeDir);
      if (!cfg.enabled && !cfg.imageOffloadEnabled) return next();
      const step = Number(payload && payload.step);
      const session = payload && payload.agent && payload.agent.session;
      const sid = String((session && (session.id || session.sessionId)) || "");
      if (sid && Number.isFinite(step) && step <= 1) {
        reReadExemptBySid.delete(sid);
      }
      if (!Number.isFinite(step) || step < cfg.minStep) {
        if (sid && Number.isFinite(step) && recentPrunesBySid.has(sid)) {
          const prev = recentPrunesBySid.get(sid);
          const kept = prev.filter((e) => e && Number.isFinite(e.pruneStep) && step >= e.pruneStep && (step - e.pruneStep) <= 3);
          if (kept.length > 0) recentPrunesBySid.set(sid, kept);
          else recentPrunesBySid.delete(sid);
        }
        return next();
      }
      if (gateStateFn(bridgeDir) !== "on") return next();
      if (!sid || isInternalSystemSession(session)) return next();

      const tracked = recentPrunesBySid.get(sid);
      if (tracked && tracked.length > 0) {
        const det = detectReReadMisses(session, tracked, step, 3);
        if (det.remaining.length > 0) recentPrunesBySid.set(sid, det.remaining);
        else recentPrunesBySid.delete(sid);
        if (det.hits.length > 0) {
          let exSet = reReadExemptBySid.get(sid);
          if (!exSet) {
            if (reReadExemptBySid.size >= 128) {
              const oldestSid = reReadExemptBySid.keys().next().value;
              if (oldestSid !== undefined) reReadExemptBySid.delete(oldestSid);
            }
            exSet = new Set();
            reReadExemptBySid.set(sid, exSet);
          }
          for (const h of det.hits) {
            if (h.path && exSet.size < 16) exSet.add(normalizeReReadPath(h.path));
            if (store && typeof store.recordReReadMiss === "function") {
              try { store.recordReReadMiss(h.checkpointId, 1); } catch (e) { log("reread-miss-record-failed: " + String((e && e.message) || e).slice(0, 100)); }
            }
          }
          log(`intra-turn-prune: re-read miss detected sid=${sid.slice(0, 12)} count=${det.hits.length} paths=${det.hits.map((h) => h.path).join(",")}`);
        }
      }

      if (typeof isDistillActiveFn === "function" && isDistillActiveFn(sid)) return next();

      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return next();
      }

      const tNow = now();
      const lastAt = lastPruneAtBySid.get(sid) || 0;
      let liveCacheHitRatio = null;
      let livePressureRatio = null;
      let liveContextWindow = 0;
      let surfUsageTokens = 0;
      try {
        const winRes = resolveContextWindow(session, pressureFn);
        liveContextWindow = Number(winRes && winRes.contextWindow)
          || Number((payload && payload.agent && payload.agent.contextWindow) || 0);
        const surfNodes = Array.from((session && session.surface && session.surface.nodes) || []);
        if (surfNodes.length > 0) {
          const evAtSurf = (s) => { try { return session.eventAt(s); } catch { return undefined; } };
          const usage = measureSurfaceUsage(surfNodes, evAtSurf);
          if (usage && usage.found) {
            surfUsageTokens = Number(usage.totalTokens) || 0;
            liveCacheHitRatio = (usage.recentPeakCacheHitRatio !== null && usage.cacheHitRatio !== null)
              ? Math.max(usage.cacheHitRatio, usage.recentPeakCacheHitRatio)
              : (usage.cacheHitRatio ?? usage.recentPeakCacheHitRatio);
            if (liveContextWindow > 0 && surfUsageTokens > 0) {
              livePressureRatio = surfUsageTokens / liveContextWindow;
            }
          }
        }
      } catch (_err) { /* 表面压力可选探针 */ void _err; }

      // Wave A：换页—瘦身联动冷却（消除 sub-turn 换页后 2~4s 内 pruner 二次劈砍前缀的共振）
      const lastFoldAt = (typeof getLastFoldAtFn === "function") ? (Number(getLastFoldAtFn(sid)) || 0) : 0;
      const foldCooldownMs = Math.max(Number(cfg.minIntervalMs) || 15000, 60000);
      if (lastFoldAt > 0 && (tNow - lastFoldAt) >= 0 && (tNow - lastFoldAt) < foldCooldownMs
          && (livePressureRatio === null || livePressureRatio < 0.70)) {
        return next();
      }

      const liveModel = resolveSessionModel(session, null, payload && payload.agent) || null;
      const provKv = resolveProviderKvProfile(liveModel);
      let prunedThisStep = false;
      const skipWarmHighWritePrune = provKv.highWritePenalty && liveCacheHitRatio !== null && liveCacheHitRatio >= KV_WARM_HIT_THRESHOLD
        && (livePressureRatio === null || livePressureRatio < provKv.kvPressureBypassRatio);
      if (cfg.enabled && skipWarmHighWritePrune) {
        recordKvDefer(sid, "pruner", "kv-warm-high-write", liveModel, 0, tNow);
      }
      const effPruneIntervalMs = (cfg.kvGateEnabled !== false && liveCacheHitRatio !== null && liveCacheHitRatio >= KV_WARM_HIT_THRESHOLD)
        ? Math.max(Number(cfg.minIntervalMs) || 0, Number(provKv.warmPruneMinIntervalMs) || 45000)
        : (Number(cfg.minIntervalMs) || 0);
      if (cfg.enabled && !skipWarmHighWritePrune && !(effPruneIntervalMs > 0 && lastAt > 0 && (tNow - lastAt) < effPruneIntervalMs)) {
        const exemptPaths = reReadExemptBySid.get(sid) || null;
        const pruneCfg = {
          ...cfg,
          measureSnr: true,
          ...(tokenMeterPort ? { tokenMeterPort } : {}),
          ...(exemptPaths && exemptPaths.size > 0 ? { exemptPaths } : {}),
          ...(liveCacheHitRatio !== null ? { cacheHitRatio: liveCacheHitRatio } : {}),
          ...(livePressureRatio !== null ? { pressureRatio: livePressureRatio } : {}),
          ...(liveContextWindow > 0 ? { contextWindow: liveContextWindow } : {}),
          ...(provKv.highWritePenalty ? { triggerNoiseTokens: Math.max(Number(cfg.triggerNoiseTokens) || 0, provKv.minPruneNoiseTokens), kvPressureBypassRatio: provKv.kvPressureBypassRatio } : {}),
        };
        const res = pruneConsumedToolResults(session, pruneCfg);
        if (!res.pruned && res.kvDeferred) {
          recordKvDefer(sid, "pruner", res.reason || "kv-prefix-deferred", liveModel, res.reclaimableTokens || 0, tNow);
        }
        if (res.pruned) {
          prunedThisStep = true;
          const snrBeforePrune = res.snrBefore ?? null;
          const snrAfterPrune = measureSessionSurfaceSnr(session);
          if (lastPruneAtBySid.size >= 512 && !lastPruneAtBySid.has(sid)) {
            const oldest = lastPruneAtBySid.keys().next().value;
            if (oldest !== undefined) lastPruneAtBySid.delete(oldest);
          }
          lastPruneAtBySid.set(sid, tNow);
          const ckId = "prune-" + tNow + "-" + Math.random().toString(36).slice(2, 6);
          if (Array.isArray(res.prunedPaths) && res.prunedPaths.length > 0) {
            let maxSeq = 0;
            try {
              const ns = Array.from((session.surface && session.surface.nodes) || []);
              if (ns.length) maxSeq = Math.max(...ns);
            } catch (_err) { /* 表面最大 seq 可选读取 */ void _err; }
            if (recentPrunesBySid.size >= 128 && !recentPrunesBySid.has(sid)) {
              const oldestSid = recentPrunesBySid.keys().next().value;
              if (oldestSid !== undefined) recentPrunesBySid.delete(oldestSid);
            }
            const prevArr = recentPrunesBySid.get(sid) || [];
            prevArr.push({
              checkpointId: ckId,
              pruneStep: step,
              pruneMaxSeq: maxSeq,
              lastScannedSeq: maxSeq,
              remainingPaths: new Set(res.prunedPaths),
            });
            recentPrunesBySid.set(sid, prevArr.slice(-6));
          }
          if (store && typeof store.recordCheckpoint === "function") {
            try {
              const semParts = [];
              if (res.protectedPlanCount > 0) semParts.push(`keptPlan=${res.protectedPlanCount}`);
              if (res.planArtifactCount > 0) semParts.push(`outlined=${res.planArtifactCount}`);
              if (res.supersededCount > 0) semParts.push(`superseded=${res.supersededCount}`);
              if (res.stoppedAtWaterline) semParts.push(`waterline=${res.remainingNoiseAfter}/${res.waterlineTargetTokens}`);
              if (res.deferredHighValueCount > 0) semParts.push(`sparedHV=${res.deferredHighValueCount}`);
              const semSuffix = semParts.length ? `,${semParts.join(",")}` : "";
              const wsSuffix = semParts.length ? `（${semParts.join(" · ")}）` : "";
              store.recordCheckpoint({
                id: ckId,
                sessionId: sid,
                triggerSource: "intra-turn-prune",
                triggerBasis: `step=${step || "?"}:pruned=${res.count},saved=${res.savedTokens}${semSuffix}`,
                distillMode: "tool-prune",
                status: "applied",
                shadowStartSeq: res.prunedSeqs[0] ?? null,
                shadowEndSeq: res.prunedSeqs[res.prunedSeqs.length - 1] ?? null,
                shadowedCount: res.count,
                beforeTokens: res.beforeTokens,
                afterTokens: res.afterTokens,
                snrBefore: snrBeforePrune,
                snrAfter: snrAfterPrune,
                reReadTargets: res.prunedPaths || [],
                workingSet: `轮内批量瘦身 ${res.count} 条已消费工具输出（seq: ${res.prunedSeqs.slice(0, 12).join(", ")}${res.prunedSeqs.length > 12 ? "…" : ""}），净释放 ${res.savedTokens} tok${wsSuffix}`,
                durationMs: Math.round(res.durationMs),
              });
            } catch (e) { log("prune-checkpoint-record-failed: " + String((e && e.message) || e).slice(0, 100)); }
          }
          log(`intra-turn-prune: sid=${sid.slice(0, 12)} pruned=${res.count} saved=${res.savedTokens} tok (${res.durationMs}ms)`);
        }
      }

      const lastImgAt = lastImgOffloadAtBySid.get(sid) || 0;
      const warmImgWait = cfg.kvGateEnabled !== false
        && !prunedThisStep
        && liveCacheHitRatio !== null
        && liveCacheHitRatio >= KV_WARM_HIT_THRESHOLD
        && (livePressureRatio === null || livePressureRatio < cfg.kvPressureBypassRatio);
      if (cfg.imageOffloadEnabled && !(cfg.minIntervalMs > 0 && lastImgAt > 0 && (tNow - lastImgAt) < cfg.minIntervalMs)) {
        const imgCfg = warmImgWait
          ? { ...cfg, imageOffloadMinCount: Math.max(cfg.imageOffloadMinCount, 4), imageOffloadMinTokens: Math.max(cfg.imageOffloadMinTokens * 2, 6000) }
          : cfg;
        let skipImgKv = false;
        let preselectedImg = null;
        if (warmImgWait && (livePressureRatio === null || livePressureRatio < 0.65)) {
          preselectedImg = selectOffloadableToolImages(session, imgCfg);
          if (preselectedImg && preselectedImg.shouldOffload && preselectedImg.targets.length > 0) {
            const nodesNow = Array.from((session && session.surface && session.surface.nodes) || []);
            const firstSeq = preselectedImg.targets[0].seq;
            const firstIdx = nodesNow.indexOf(firstSeq);
            const tailRatio = (nodesNow.length > 0 && firstIdx >= 0)
              ? Math.max(0.25, (nodesNow.length - firstIdx) / nodesNow.length)
              : 0.5;
            const estSuffix = surfUsageTokens > 0
              ? Math.max(0, Math.round(surfUsageTokens * tailRatio) - preselectedImg.reclaimableVisionTokens)
              : Math.max(0, preselectedImg.reclaimableVisionTokens);
            const imgRoi = evaluateKvMutationRoi({
              invalidatedSuffixTokens: estSuffix,
              savedTokens: preselectedImg.reclaimableVisionTokens,
              distillCostTokens: 0,
              cacheHitRatio: liveCacheHitRatio,
              cacheWriteMultiplier: provKv.cacheWriteMult,
              isPrune: true,
            });
            const maxImgBe = Math.max(1, Number(cfg.kvMaxBreakEvenSteps ?? DEFAULT_PRUNER_CONFIG.kvMaxBreakEvenSteps));
            if (imgRoi.breakEvenSteps > maxImgBe || shouldDeferWarmImageOffload({
              profile: provKv, cacheHitRatio: liveCacheHitRatio, pressureRatio: livePressureRatio ?? 0,
              activeImageCount: preselectedImg.activeImageCount ?? preselectedImg.targets.length,
            })) skipImgKv = true;
          }
        }
        if (skipImgKv) {
          recordKvDefer(sid, "image-offload", "kv-image-deferred", liveModel, (preselectedImg && preselectedImg.reclaimableVisionTokens) || 0, tNow);
        }
        const imgRes = skipImgKv
          ? { offloaded: false, reason: "kv-prefix-deferred", imageCount: 0, targetCount: 0, savedTokens: 0, seqs: [], durationMs: 0 }
          : offloadConsumedToolImages(session, imgCfg, preselectedImg ? { preselected: preselectedImg } : undefined);
        if (imgRes.offloaded) {
          if (lastImgOffloadAtBySid.size >= 512 && !lastImgOffloadAtBySid.has(sid)) {
            const oldest = lastImgOffloadAtBySid.keys().next().value;
            if (oldest !== undefined) lastImgOffloadAtBySid.delete(oldest);
          }
          lastImgOffloadAtBySid.set(sid, tNow);
          if (store && typeof store.recordCheckpoint === "function") {
            try {
              store.recordCheckpoint({
                id: "imgoff-" + tNow + "-" + Math.random().toString(36).slice(2, 6),
                sessionId: sid,
                triggerSource: "image-offload",
                triggerBasis: `step=${step || "?"}:imgs=${imgRes.imageCount},saved=${imgRes.savedTokens}`,
                distillMode: "image-offload",
                status: "applied",
                shadowStartSeq: imgRes.seqs[0] ?? null,
                shadowEndSeq: imgRes.seqs[imgRes.seqs.length - 1] ?? null,
                shadowedCount: imgRes.imageCount,
                beforeTokens: imgRes.savedTokens + imgRes.imageCount * 24,
                afterTokens: imgRes.imageCount * 24,
                workingSet: `轮内像素卸载 ${imgRes.imageCount} 张已消费旧工具截图（seq: ${imgRes.seqs.slice(0, 12).join(", ")}${imgRes.seqs.length > 12 ? "…" : ""}），净释放 ~${imgRes.savedTokens} vision tok（原图保留在附件库）`,
                durationMs: Math.round(imgRes.durationMs),
              });
            } catch (e) { log("image-offload-record-failed: " + String((e && e.message) || e).slice(0, 100)); }
          }
          log(`image-offload: sid=${sid.slice(0, 12)} imgs=${imgRes.imageCount} saved=${imgRes.savedTokens} tok (${imgRes.durationMs}ms)`);
        }
      }
    } catch (e) { log("intra-turn-pruner-failed: " + String((e && e.message) || e).slice(0, 100)); }
    return next();
  }

  return { middleware, getLastPruneAt: (sid) => lastPruneAtBySid.get(String(sid || "")) || 0 };
}

export default {
  CL_PRUNE_MARKER_PREFIX,
  RESIDO_PRUNE_MARKER_PREFIX,
  LEGACY_PRUNE_MARKER_PREFIX,
  TOOL_CLASS,
  PRUNER_SEMANTIC_WEIGHTS,
  DEFAULT_PRUNER_CONFIG,
  computeCandidateUtility,
  readPrunerConfig,
  writePrunerConfig,
  classifyToolResult,
  pruneSupersededExecutionContent,
  summarizePlanArtifactContent,
  normalizeReReadPath,
  detectReReadMisses,
  pruneToolContent,
  selectPrunableToolResults,
  planPruneBatch,
  pruneConsumedToolResults,
  selectOffloadableToolImages,
  offloadConsumedToolImages,
  createIntraTurnPruner,
};
