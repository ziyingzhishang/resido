/**
 * distill_predistill.js — Cross-turn & sub-turn background pre-distillation helpers.
 * Split from distill.js (Wave D) with zero circular imports.
 */
import { selectSubTurnShadowSpan, isInternalSystemSession, eventDelta } from "./compact.js";
import { boundMap } from "@resido/core/config";
import {
  evaluatePostSnapYield,
  shouldDeferAsyncOnly,
  SUBTURN_PRE_MIN_SEQ_RATIO,
  SUBTURN_PRE_MIN_NOISE_RATIO,
  SUBTURN_PRE_ROLLING_SEQ_RATIO,
  SUBTURN_PRE_ROLLING_NOISE_RATIO,
  PRE_DISTILL_FAIL_WINDOW_MS,
} from "@resido/core/kv-profile";
import { distillWithLlm, effectiveLlmDistillSwitch } from "./llm_distill.js";
import { readRecentSettledTasks } from "./mustkeep.js";
import { reduceExecutionState } from "./execution.js";
import { readTriggerConfig, evaluateSnrTrigger, evaluateSubTurnTrigger, measureSpanSnr, computeWindowElasticScale, estimateInvalidatedTailTokens } from "./snr.js";

/** Extract a clean model ID string from a string or DSH model descriptor object (never "[object Object]"). */
function extractModelString(val) {
  if (!val) return "";
  if (typeof val === "string") {
    const s = val.trim();
    return (!s || s === "[object Object]") ? "" : s;
  }
  if (typeof val === "object") {
    for (const k of ["id", "model", "modelId", "name"]) {
      if (typeof val[k] === "string" && val[k].trim() && val[k].trim() !== "[object Object]") {
        return val[k].trim();
      }
    }
  }
  return "";
}

/** Resolve active model identifier from agent, snapshot, or live session header (never throws). */
export function resolveSessionModel(session, snap = null, agent = null) {
  try {
    const fromAgent = extractModelString(agent && agent.model);
    if (fromAgent) return fromAgent;
    const direct = extractModelString(snap && snap.model) || extractModelString(snap && snap.pressure && snap.pressure.model);
    if (direct) return direct;
    const rc = session && typeof session.requestContext === "function" ? session.requestContext() : null;
    const fromRc = extractModelString(rc && rc.model);
    if (fromRc) return fromRc;
    const hdr = session && typeof session.requestHeader === "function" ? session.requestHeader() : null;
    const fromHdr = extractModelString(hdr && hdr.config && hdr.config.model);
    if (fromHdr) return fromHdr;
    const fromSess = extractModelString(session && session.header && session.header.model) || extractModelString(session && session.model);
    if (fromSess) return fromSess;
  } catch (_err) { void _err; }
  return undefined;
}

const _lastKvDeferAt = new Map();
/** Throttled (60s per session+kind) fail-soft recorder for KV-cache deferral telemetry. */
export function recordKvDeferThrottled(store, sid, kind, reason, model, savedEst = 0) {
  if (!store || typeof store.recordKvDeferral !== "function" || !sid) return;
  const now = Date.now();
  const key = `${sid}:${kind}`;
  const prev = _lastKvDeferAt.get(key) || 0;
  if (prev > 0 && (now - prev) < 60000) return;
  boundMap(_lastKvDeferAt, key, now, 512);
  store.recordKvDeferral({ sessionId: sid, kind, reason, model: model || null, savedEst, now });
}

export function createPreDistiller(deps) {
  const {
    bridgeDir, config, gateStateFn, sessionGateFn, sessionFileFn, pressureFn,
    llm, llmDistillFn, getV2Store, isDistillSwitchExplicitlyOff,
    isInComp, activeSessions, inflight, preDistillCache, preDistillInflight,
    subTurnPreCache, subTurnPreInflight, lastSubTurnAtBySid,
    PRE_DISTILL_TTL_MS, SUBTURN_PRE_TTL_MS,
    sessionIdOf, collectSnapshot, isExecutionPlanProtectEnabled, readToolClassOverrides,
    writeStatus, getRefreshPipeline, getLastPruneAtFn = null, log,
  } = deps;

  const preDistillFails = new Map();
  const getPreFailCount = (sid) => {
    const rec = preDistillFails.get(sid);
    if (!rec) return 0;
    if ((Date.now() - rec.lastAt) > PRE_DISTILL_FAIL_WINDOW_MS) {
      preDistillFails.delete(sid);
      return 0;
    }
    return rec.count;
  };
  const notePreResult = (sid, ok) => {
    if (ok) preDistillFails.delete(sid);
    else boundMap(preDistillFails, sid, { count: getPreFailCount(sid) + 1, lastAt: Date.now() }, 128);
  };
  const pressureRatioOf = (snap0, fallback = null) => {
    if (fallback !== null && fallback !== undefined && Number.isFinite(Number(fallback))) return Number(fallback);
    const p = snap0 && snap0.pressure;
    const cw = Number(p && p.contextWindow);
    const pt = Number(p && p.pressureTokens);
    return (cw > 0 && Number.isFinite(pt) && pt > 0) ? (pt / cw) : null;
  };

  function spanMatchesPre(rec, shadow, curMemVersion = null) {
    if (!(rec && shadow && Array.isArray(shadow.shadowedSeqs)
      && rec.startSeq === shadow.startSeq
      && rec.endSeq === shadow.endSeq
      && rec.seqCount === shadow.shadowedSeqs.length)) return false;
    if (curMemVersion != null && rec.memVersion != null && rec.memVersion !== curMemVersion) return false;
    return true;
  }
const SUBTURN_COOLDOWN_TAIL_PREHEAT_SEC = 25;

  /** W7-02: 诊断 sub-turn 预蒸馏前缀缓存匹配结果（返回 { matched, reason }）。 */
  function diagnoseSubTurnPreMatch(rec, targetShadow, eventAt, curMemVersion = null, targetNoiseTokens = 0) {
    if (!rec) return { matched: null, reason: "no-cache" };
    if (!targetShadow || !targetShadow.subTurn || !Array.isArray(targetShadow.shadowedSeqs)) {
      return { matched: null, reason: "not-subturn" };
    }
    if (rec.startSeq !== targetShadow.startSeq) return { matched: null, reason: "start-seq-mismatch" };
    if (curMemVersion != null && rec.memVersion != null && rec.memVersion !== curMemVersion) {
      return { matched: null, reason: "mem-version-changed" };
    }
    if (rec.createdAt && (Date.now() - rec.createdAt) >= SUBTURN_PRE_TTL_MS) {
      return { matched: null, reason: "ttl-expired" };
    }
    const endPos = targetShadow.shadowedSeqs.indexOf(rec.endSeq);
    if (endPos < 1) return { matched: null, reason: "end-seq-not-in-span" };
    const snappedSeqs = targetShadow.shadowedSeqs.slice(0, endPos + 1);
    // 严格核验切口 tool-call 配对余额 === 0（防止 pruner 替换节点后引入悬挂调用）
    let bal = 0;
    for (const sq of snappedSeqs) bal += eventDelta(eventAt(sq));
    if (bal !== 0) return { matched: null, reason: "unbalanced" };
    // 覆盖率底线（W18-01 双门槛 || 语义）：seq 覆盖与（可用时）噪声覆盖均需达标，避免高 seq/低噪声陈旧前缀截断折叠区
    const seqRatio = snappedSeqs.length / Math.max(1, targetShadow.shadowedSeqs.length);
    const noiseRatio = (targetNoiseTokens > 0 && rec.noiseTokens > 0) ? (rec.noiseTokens / targetNoiseTokens) : 0;
    if (seqRatio < SUBTURN_PRE_MIN_SEQ_RATIO) return { matched: null, reason: "low-seq-coverage" };
    if (targetNoiseTokens > 0 && Number(rec.noiseTokens) > 0 && noiseRatio < SUBTURN_PRE_MIN_NOISE_RATIO) {
      return { matched: null, reason: "low-noise-coverage" };
    }
    return {
      matched: {
        shadow: {
          ...targetShadow,
          startSeq: snappedSeqs[0],
          endSeq: snappedSeqs[snappedSeqs.length - 1],
          shadowedSeqs: snappedSeqs,
          endIdx: Number.isInteger(targetShadow.startIdx) ? (targetShadow.startIdx + snappedSeqs.length - 1) : targetShadow.endIdx,
        },
        dr: rec.dr || null,
      },
      reason: null,
    };
  }
  /** v0.5 Iter 1：检验 sub-turn 预蒸馏前缀缓存是否仍是当前 targetShadow 的合法平衡前缀（零信息丢失、零破配对）。 */
  function matchSubTurnPre(rec, targetShadow, eventAt, curMemVersion = null, targetNoiseTokens = 0) {
    return diagnoseSubTurnPreMatch(rec, targetShadow, eventAt, curMemVersion, targetNoiseTokens).matched;
  }

  async function maybePreDistill(session, opts = {}) {
    try {
      if (!session) return { started: false, reason: "no-session" };
      const sid = sessionIdOf(session);
      if (!sid) return { started: false, reason: "no-sid" };
      if (gateStateFn(bridgeDir) !== "on") return { started: false, reason: "gate-off" };
      if (isDistillSwitchExplicitlyOff(bridgeDir)) return { started: false, reason: "distill-switch-off" };
      if (activeSessions.has(sid) || isInComp(sid)) return { started: false, reason: "busy" };
      const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      if (!trigCfg.enabled || trigCfg.mode !== "snr" || !trigCfg.preDistillEnabled) {
        return { started: false, reason: "predistill-disabled" };
      }
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { started: false, reason: "whitelist-miss" };
      }
      let nodes = [];
      try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch (_err) { void _err; }
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch (_err) { void _err; return undefined; } };
      const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
      let ev = { reason: "not-needed", realTurns: 0, shouldTrigger: false, shadow: null };
      let shadow = (opts && opts.overrideShadow && Array.isArray(opts.overrideShadow.shadowedSeqs) && opts.overrideShadow.shadowedSeqs.length > 0)
        ? opts.overrideShadow
        : null;
      if (!shadow) {
        // 关键几何对齐：当前轮刚结束时的 keepRecentTurns-1 恰好等于下轮真人输入到达后的 keepRecentTurns！
        const lookaheadKeep = Math.max(1, (trigCfg.keepRecentTurns || 2) - 1);
        let hasPriorCheckpoint = false;
        try { hasPriorCheckpoint = !!getV2Store().getLatestCheckpoint(sid, "applied"); } catch (_err) { void _err; }
        ev = evaluateSnrTrigger({
          nodes,
          eventAt,
          hasPriorCheckpoint,
          lastCheckpointAt: 0,
          pressureTokens: snap0.pressure && snap0.pressure.pressureTokens,
          contextWindow: snap0.pressure && snap0.pressure.contextWindow,
          cacheHitRatio: snap0.pressure && snap0.pressure.cacheHitRatio,
          model: resolveSessionModel(session, snap0),
          config: { ...trigCfg, keepRecentTurns: lookaheadKeep, minIntervalSec: 0 },
        });
        shadow = (ev.shouldTrigger && ev.shadow && !ev.shadow.skipped) ? ev.shadow : null;
      }
      // Iter 8 冷启第 1 轮早轮风暴预热：接入 elasticScale 与热缓存低水位门控，避免 1M 窗低水位白烧预蒸馏 LLM
      if (!shadow && ev.realTurns === 1 && nodes.length >= 2) {
        const preCw = Number(snap0.pressure && snap0.pressure.contextWindow) || 0;
        const preTok = Number(snap0.pressure && snap0.pressure.pressureTokens) || 0;
        const preRatio = (preCw > 0 && preTok > 0) ? (preTok / preCw) : null;
        const preHit = snap0.pressure ? snap0.pressure.cacheHitRatio : null;
        const warmLowSkip = preHit !== null && Number.isFinite(Number(preHit)) && Number(preHit) >= 0.50
          && preRatio !== null && preRatio < 0.25;
        if (!warmLowSkip) {
          const preScale = computeWindowElasticScale(preCw, trigCfg);
          const effEarlyStorm = Math.round(trigCfg.earlyTurnStormNoiseTokens * preScale);
          const isConv = (t) => t === "user/message" || t === "assistant/message" || t === "tool/result";
          let sIdx = -1;
          let bal = 0;
          let lastBalancedIdx = -1;
          for (let i = 0; i < nodes.length; i++) {
            const e = eventAt(nodes[i]);
            if (sIdx < 0 && e && isConv(e.type)) sIdx = i;
            bal += eventDelta(e);
            if (sIdx >= 0 && bal === 0) lastBalancedIdx = i;
          }
          if (sIdx >= 0 && lastBalancedIdx >= sIdx) {
            const seqs = nodes.slice(sIdx, lastBalancedIdx + 1);
            const m1 = measureSpanSnr(seqs, eventAt);
            if (m1.noiseTokens >= effEarlyStorm) {
              shadow = {
                startSeq: seqs[0],
                endSeq: seqs[seqs.length - 1],
                shadowedSeqs: seqs,
                startIdx: sIdx,
                endIdx: lastBalancedIdx,
                preservedCount: 0,
                preservedSeqs: [],
              };
            }
          }
        }
      }
      if (!shadow) {
        writeStatus(bridgeDir, {
          lastPreDistill: {
            at: new Date().toISOString(),
            session: sid,
            status: "skip",
            reason: ev.reason || "not-needed",
          },
        });
        return { started: false, reason: ev.reason || "not-needed" };
      }
      const v2Store = getV2Store();
      const preCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const preMemVersion = typeof v2Store.getMemoryVersion === "function"
        ? v2Store.getMemoryVersion(sid, { projectKey: preCwd })
        : null;
      const curCached = preDistillCache.get(sid);
      if (curCached && spanMatchesPre(curCached, shadow, preMemVersion) && (Date.now() - curCached.createdAt) < PRE_DISTILL_TTL_MS) {
        return { started: false, reason: "already-cached" };
      }
      const curInflight = preDistillInflight.get(sid);
      if (curInflight && spanMatchesPre(curInflight, shadow, preMemVersion)) {
        return { started: false, reason: "already-inflight" };
      }
      const prevMems = v2Store.listMemories({ sessionId: sid, projectKey: preCwd, status: "active", includeShared: true, limit: 200 });
      const lockedMems = prevMems.filter((m) => m.userLocked);
      const unlockedMems = prevMems.filter((m) => !m.userLocked);
      const runLlmDistill = llmDistillFn || distillWithLlm;
      const promise = (async () => {
        try {
          const preParentSid = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
          let settledTasksText = "";
          try {
            settledTasksText = readRecentSettledTasks({ sessionId: sid, parentSessionId: preParentSid }).text || "";
          } catch { /* fail-soft */ }
          const preDeriveMsg = (session && typeof session.deriveEventMessage === "function")
            ? (e) => session.deriveEventMessage(e) : null;
          const preExecState = !isExecutionPlanProtectEnabled(bridgeDir, config)
            ? null
            : reduceExecutionState(nodes, eventAt, { shadowedSeqs: shadow.shadowedSeqs, deriveMessage: preDeriveMsg, toolClassOverrides: readToolClassOverrides(bridgeDir) });
          const preCheckpointExecState = (preExecState && preExecState.shouldRender && !preExecState.inTail) ? preExecState : null;
          const dr = await runLlmDistill({
            llm, session, shadow, eventAt, ck: null, bridgeDir, config, deadline: null,
            existingMemories: unlockedMems, lockedMemories: lockedMems, settledTasksText,
            executionState: preCheckpointExecState,
          });
          if (dr && dr.used && (dr.parsed || dr.workingSet)) {
            boundMap(preDistillCache, sid, {
              startSeq: shadow.startSeq,
              endSeq: shadow.endSeq,
              seqCount: shadow.shadowedSeqs.length,
              memVersion: preMemVersion,
              dr,
              createdAt: Date.now(),
            }, 128);
            notePreResult(sid, true);
            writeStatus(bridgeDir, {
              lastPreDistill: {
                at: new Date().toISOString(),
                session: sid,
                kind: "cross-turn",
                status: "ready",
                ms: dr.ms || 0,
                span: [shadow.startSeq, shadow.endSeq],
              },
            });
            log(`pre-distill ready: sid=${sid.slice(0, 12)} span=[${shadow.startSeq}..${shadow.endSeq}] (${dr.ms || 0}ms)`);
            return { ok: true, cached: true };
          }
          notePreResult(sid, false);
          writeStatus(bridgeDir, {
            lastPreDistill: {
              at: new Date().toISOString(),
              session: sid,
              kind: "cross-turn",
              status: "failed",
              reason: (dr && dr.reason) || "llm-unused",
            },
          });
          return { ok: false, reason: (dr && dr.reason) || "llm-unused" };
        } catch (e) {
          notePreResult(sid, false);
          const errMsg = String((e && e.message) || e).slice(0, 120);
          writeStatus(bridgeDir, {
            lastPreDistill: { at: new Date().toISOString(), session: sid, kind: "cross-turn", status: "failed", reason: "exception" },
          });
          return { ok: false, reason: "exception", error: errMsg };
        } finally {
          const cur = preDistillInflight.get(sid);
          if (cur && cur.promise === promise) preDistillInflight.delete(sid);
        }
      })();
      preDistillInflight.set(sid, {
        startSeq: shadow.startSeq,
        endSeq: shadow.endSeq,
        seqCount: shadow.shadowedSeqs.length,
        memVersion: preMemVersion,
        promise,
      });
      inflight.add(promise);
      promise.finally(() => inflight.delete(promise));
      return { started: true, startSeq: shadow.startSeq, endSeq: shadow.endSeq, promise };
    } catch {
      return { started: false, reason: "error" };
    }
  }

  /** v0.5 Iter 1：超长单轮 sub-turn 后台精确前缀预蒸馏（不加 activeSessions 锁、零阻塞工具执行与 pruner）。 */
  function maybeSubTurnPreDistill(session, opts = {}) {
    try {
      if (!session) return { started: false, reason: "no-session" };
      if (isInternalSystemSession(session)) return { started: false, reason: "internal-system-session" };
      const sid = sessionIdOf(session);
      if (!sid) return { started: false, reason: "no-sid" };
      if (gateStateFn(bridgeDir) !== "on") return { started: false, reason: "gate-off" };
      if (isDistillSwitchExplicitlyOff(bridgeDir)) return { started: false, reason: "distill-switch-off" };
      if (activeSessions.has(sid) || isInComp(sid)) return { started: false, reason: "busy" };
      const trigCfg = opts.trigCfg || readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      if (!trigCfg.enabled || !trigCfg.subTurnEnabled || !trigCfg.preDistillEnabled) {
        return { started: false, reason: "predistill-disabled" };
      }
      const step = Number(opts && opts.step);
      const earlyStep = Math.max(3, Math.min(trigCfg.subTurnMinStep, Number(trigCfg.subTurnEarlyStep) || 6));
      if (!Number.isFinite(step) || step < earlyStep) return { started: false, reason: "below-min-step" };
      const lastSubAt = lastSubTurnAtBySid.get(sid) || 0;
      if (trigCfg.subTurnCooldownSec > 0 && lastSubAt > 0) {
        const elapsedSec = (Date.now() - lastSubAt) / 1000;
        const remainingSec = trigCfg.subTurnCooldownSec - elapsedSec;
        if (remainingSec > SUBTURN_COOLDOWN_TAIL_PREHEAT_SEC) {
          return { started: false, reason: "subturn-cooldown" };
        }
      }
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { started: false, reason: "whitelist-miss" };
      }
      let nodes = opts.nodes;
      if (!Array.isArray(nodes)) {
        try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }
      }
      const eventAt = opts.eventAt || ((seq) => { try { return session.eventAt(seq); } catch { return undefined; } });
      const snap0 = opts.snap0 || collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
      const retainSteps = Math.max(4, Math.min(6, Number(trigCfg.subTurnRetainSteps) || 6));
      const preShadow = selectSubTurnShadowSpan(nodes, eventAt, {
        retainTailSteps: retainSteps,
        minFoldSteps: 4,
        protectUserTurnImages: trigCfg.protectUserTurnImages !== false,
      });
      if (!preShadow || !Array.isArray(preShadow.shadowedSeqs) || preShadow.shadowedSeqs.length < 2) {
        return { started: false, reason: "no-subturn-span" };
      }
      const preMetrics = measureSpanSnr(preShadow.shadowedSeqs, eventAt);
      const elasticScale = computeWindowElasticScale(snap0.pressure && snap0.pressure.contextWindow, trigCfg);
      const preNoiseMin = Math.round(trigCfg.subTurnNoiseTokens * elasticScale * 0.55);
      const preVolMin = Math.round(trigCfg.subTurnHardFoldTokens * elasticScale * 0.58);
      const noiseWarm = preMetrics.snr < Math.max(trigCfg.snrThreshold, 0.45) && preMetrics.noiseTokens >= preNoiseMin;
      const volWarm = preMetrics.newFoldTokens >= preVolMin;
      if (opts.forceTrigger !== true && !noiseWarm && !volWarm) {
        return { started: false, reason: "below-preheat-threshold", noiseTokens: preMetrics.noiseTokens, preNoiseMin };
      }

      const v2Store = getV2Store();
      const preCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const preMemVersion = typeof v2Store.getMemoryVersion === "function"
        ? v2Store.getMemoryVersion(sid, { projectKey: preCwd })
        : null;
      const curCached = subTurnPreCache.get(sid);
      let isRollingRefresh = false;
      if (curCached && curCached.startSeq === preShadow.startSeq
          && (preMemVersion == null || curCached.memVersion == null || curCached.memVersion === preMemVersion)
          && (Date.now() - curCached.createdAt) < SUBTURN_PRE_TTL_MS) {
        const cachedSeqRatio = (Number(curCached.seqCount) || 0) / Math.max(1, preShadow.shadowedSeqs.length);
        const cachedNoiseRatio = (preMetrics.noiseTokens > 0 && Number(curCached.noiseTokens) > 0)
          ? (Number(curCached.noiseTokens) / preMetrics.noiseTokens)
          : 1;
        const minAgeMs = opts.rollingRefreshMinAgeMs != null ? Number(opts.rollingRefreshMinAgeMs) : 15000;
        const ageMs = Date.now() - (Number(curCached.createdAt) || 0);
        const coverageStale = cachedSeqRatio < SUBTURN_PRE_ROLLING_SEQ_RATIO
          || (preMetrics.noiseTokens > 0 && Number(curCached.noiseTokens) > 0 && cachedNoiseRatio < SUBTURN_PRE_ROLLING_NOISE_RATIO);
        if (opts.forceRollingRefresh || (coverageStale && ageMs >= minAgeMs)) {
          isRollingRefresh = true;
          if (typeof deps.onSubTurnRollingRefresh === "function") deps.onSubTurnRollingRefresh();
        } else {
          return { started: false, reason: "already-cached" };
        }
      }
      const curInflight = subTurnPreInflight.get(sid);
      if (curInflight && curInflight.startSeq === preShadow.startSeq
          && (preMemVersion == null || curInflight.memVersion == null || curInflight.memVersion === preMemVersion)) {
        return { started: false, reason: "already-inflight" };
      }

      const prevMems = v2Store.listMemories({ sessionId: sid, projectKey: preCwd, status: "active", includeShared: true, limit: 200 });
      const lockedMems = prevMems.filter((m) => m.userLocked);
      const unlockedMems = prevMems.filter((m) => !m.userLocked);
      const runLlmDistill = llmDistillFn || distillWithLlm;
      const promise = (async () => {
        try {
          const preParentSid = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
          let settledTasksText = "";
          try {
            settledTasksText = readRecentSettledTasks({ sessionId: sid, parentSessionId: preParentSid }).text || "";
          } catch { /* fail-soft */ }
          const preDeriveMsg = (session && typeof session.deriveEventMessage === "function")
            ? (e) => session.deriveEventMessage(e) : null;
          const preExecState = !isExecutionPlanProtectEnabled(bridgeDir, config)
            ? null
            : reduceExecutionState(nodes, eventAt, { shadowedSeqs: preShadow.shadowedSeqs, deriveMessage: preDeriveMsg, toolClassOverrides: readToolClassOverrides(bridgeDir) });
          const preCheckpointExecState = (preExecState && preExecState.shouldRender && !preExecState.inTail) ? preExecState : null;
          const dr = await runLlmDistill({
            llm, session, shadow: preShadow, eventAt, ck: null, bridgeDir, config, deadline: null,
            existingMemories: unlockedMems, lockedMemories: lockedMems, settledTasksText,
            executionState: preCheckpointExecState,
            timeoutMsOverride: 35000,
          });
          if (dr && dr.used && (dr.parsed || dr.workingSet)) {
            boundMap(subTurnPreCache, sid, {
              startSeq: preShadow.startSeq,
              endSeq: preShadow.endSeq,
              seqCount: preShadow.shadowedSeqs.length,
              noiseTokens: preMetrics.noiseTokens,
              memVersion: preMemVersion,
              dr,
              createdAt: Date.now(),
            }, 128);
            notePreResult(sid, true);
            writeStatus(bridgeDir, {
              lastPreDistill: {
                at: new Date().toISOString(),
                session: sid,
                kind: "sub-turn",
                status: "ready",
                ...(isRollingRefresh ? { rollingRefresh: true } : {}),
                ms: dr.ms || 0,
                span: [preShadow.startSeq, preShadow.endSeq],
              },
            });
            log(`sub-turn pre-distill ready: sid=${sid.slice(0, 12)} span=[${preShadow.startSeq}..${preShadow.endSeq}] (${dr.ms || 0}ms)`);
            return { ok: true, cached: true };
          }
          notePreResult(sid, false);
          writeStatus(bridgeDir, {
            lastPreDistill: { at: new Date().toISOString(), session: sid, kind: "sub-turn", status: "failed", reason: (dr && dr.reason) || "llm-unused" },
          });
          return { ok: false, reason: (dr && dr.reason) || "llm-unused" };
        } catch (e) {
          notePreResult(sid, false);
          writeStatus(bridgeDir, {
            lastPreDistill: { at: new Date().toISOString(), session: sid, kind: "sub-turn", status: "failed", reason: "exception" },
          });
          return { ok: false, reason: "exception", error: String((e && e.message) || e).slice(0, 120) };
        } finally {
          const cur = subTurnPreInflight.get(sid);
          if (cur && cur.promise === promise) subTurnPreInflight.delete(sid);
        }
      })();
      subTurnPreInflight.set(sid, {
        startSeq: preShadow.startSeq,
        endSeq: preShadow.endSeq,
        seqCount: preShadow.shadowedSeqs.length,
        noiseTokens: preMetrics.noiseTokens,
        memVersion: preMemVersion,
        promise,
      });
      inflight.add(promise);
      promise.finally(() => inflight.delete(promise));
      return { started: true, startSeq: preShadow.startSeq, endSeq: preShadow.endSeq, noiseTokens: preMetrics.noiseTokens, rollingRefresh: isRollingRefresh, promise };
    } catch {
      return { started: false, reason: "error" };
    }
  }

  /** Iter 6 + v0.5 Iter 1：超长单轮分段换页入口（挂在 agent/pre-step，在进入工具循环高步数且噪声越线时触发；未越线但进入预热区时静默触发后台预蒸馏）。
   *  同步置位 activeSessions 锁（在首个 await 前），保证同步内的 pruner.js 自动避让零碰撞。 */
  function maybeSubTurnRefresh(session, opts = {}) {
    try {
      if (!session) return { triggered: false, reason: "no-session" };
      if (isInternalSystemSession(session)) return { triggered: false, reason: "internal-system-session" };
      const sid = sessionIdOf(session);
      if (!sid) return { triggered: false, reason: "no-sid" };
      if (gateStateFn(bridgeDir) !== "on") return { triggered: false, reason: "gate-off" };
      if (isDistillSwitchExplicitlyOff(bridgeDir)) return { triggered: false, reason: "distill-switch-off" };
      if (activeSessions.has(sid) || isInComp(sid)) return { triggered: false, reason: "busy" };
      const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      if (!trigCfg.enabled || !trigCfg.subTurnEnabled) return { triggered: false, reason: "subturn-disabled" };
      const step = Number(opts && opts.step);
      const earlyStep = Math.max(3, Math.min(trigCfg.subTurnMinStep, Number(trigCfg.subTurnEarlyStep) || 6));
      if (!Number.isFinite(step) || step < earlyStep) return { triggered: false, reason: "below-min-step" };
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { triggered: false, reason: "whitelist-miss" };
      }
      let nodes = [];
      try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch (_err) { void _err; }
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch (_err) { void _err; return undefined; } };
      const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
      const subTurnModel = resolveSessionModel(session, snap0);
      const ev = evaluateSubTurnTrigger({
        nodes,
        eventAt,
        step,
        config: trigCfg,
        contextWindow: snap0.pressure && snap0.pressure.contextWindow,
        pressureTokens: snap0.pressure && snap0.pressure.pressureTokens,
        cacheHitRatio: snap0.pressure && snap0.pressure.cacheHitRatio,
        model: subTurnModel,
        lastSubTurnAt: lastSubTurnAtBySid.get(sid) || 0,
        lastPruneAt: typeof getLastPruneAtFn === "function" ? (Number(getLastPruneAtFn(sid)) || 0) : 0,
      });
      if (!ev.shouldTrigger || !ev.shadow) {
        if (ev.kvDeferred) {
          recordKvDeferThrottled(getV2Store(), sid, "sub-turn", ev.reason || "subturn-kv-roi-deferred", subTurnModel, (ev.metrics && ev.metrics.totalFoldTokens) || 0);
        }
        // v0.5 Iter 1 + W7-02：未达正式分段线时（含冷却尾窗 ≤25s，排除 KV 延迟态），静默触发后台预蒸馏
        if (trigCfg.preDistillEnabled && (ev.reason === "subturn-healthy" || ev.reason === "below-min-step" || ev.reason === "subturn-cooldown")) {
          maybeSubTurnPreDistill(session, { step, nodes, eventAt, trigCfg, snap0 });
        }
        return { triggered: false, reason: ev.reason || "subturn-healthy" };
      }
      // Wave 18 (W18-02 + W18-03): 前置 Async-Only 与 Post-Snap η 门控（在进入 refreshPipeline 之前，零 activeSessions 死锁、零 Timeline 废卡）
      const pRatio = pressureRatioOf(snap0, ev.pressureRatio);
      const asyncOnly = shouldDeferAsyncOnly({
        triggerSource: "sub-turn",
        pressureRatio: pRatio,
        preDistillEnabled: trigCfg.preDistillEnabled !== false,
        llmDistillEnabled: effectiveLlmDistillSwitch(bridgeDir, config),
        consecutiveFails: getPreFailCount(sid),
      });
      if (asyncOnly) {
        const v2Store = getV2Store();
        const cwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
        const curMemVersion = (v2Store && typeof v2Store.getMemoryVersion === "function")
          ? v2Store.getMemoryVersion(sid, { projectKey: cwd })
          : null;
        const cachedSub = subTurnPreCache.get(sid);
        const matchRes = diagnoseSubTurnPreMatch(cachedSub, ev.shadow, eventAt, curMemVersion, (ev.metrics && ev.metrics.noiseTokens) || 0);
        if (!matchRes.matched || !matchRes.matched.dr) {
          const forceRoll = matchRes.reason === "low-noise-coverage" || matchRes.reason === "low-seq-coverage";
          maybeSubTurnPreDistill(session, { step, nodes, eventAt, trigCfg, snap0, forceTrigger: true, forceRollingRefresh: forceRoll });
          recordKvDeferThrottled(v2Store, sid, "sub-turn", "async-only-awaiting-predistill", subTurnModel, (ev.metrics && ev.metrics.totalFoldTokens) || 0);
          writeStatus(bridgeDir, {
            lastSubTurn: {
              at: new Date().toISOString(), session: sid, step, model: subTurnModel || null,
              kvProfile: (ev.kvProfile && (ev.kvProfile.id || ev.kvProfile.provider)) || null,
              changePointScore: (ev.changePoint && ev.changePoint.score != null) ? ev.changePoint.score : null,
              thrashingDetected: Boolean(ev.thrashing && ev.thrashing.detected),
              triggerBasis: ev.triggerBasis,
              decision: "defer:async-only-awaiting-predistill",
              missReason: matchRes.reason || "no-cache",
            },
          });
          return { triggered: false, reason: "async-only-awaiting-predistill", missReason: matchRes.reason || "no-cache" };
        }
        const snapped = matchRes.matched.shadow;
        const snappedMetrics = measureSpanSnr(snapped.shadowedSeqs, eventAt);
        const estWsTok = Math.min(2000, Math.max(400, Math.round((snappedMetrics.signalTokens || 0) * 0.6)));
        const snappedSavedTok = Math.max(0, (snappedMetrics.totalFoldTokens || 0) - estWsTok);
        const snappedRetainedTail = estimateInvalidatedTailTokens(nodes, snapped, eventAt, Number(snap0.pressure && snap0.pressure.pressureTokens) || 0, snappedMetrics.totalFoldTokens || 0);
        const yieldRes = evaluatePostSnapYield({ savedTokens: snappedSavedTok, retainedTailTokens: snappedRetainedTail, pressureRatio: pRatio });
        if (!yieldRes.ok) {
          maybeSubTurnPreDistill(session, { step, nodes, eventAt, trigCfg, snap0, forceTrigger: true, forceRollingRefresh: true });
          recordKvDeferThrottled(v2Store, sid, "sub-turn", "post-snap-low-yield", subTurnModel, snappedSavedTok);
          writeStatus(bridgeDir, {
            lastSubTurn: {
              at: new Date().toISOString(), session: sid, step, model: subTurnModel || null,
              triggerBasis: ev.triggerBasis, decision: "defer:post-snap-low-yield", eta: yieldRes.eta,
            },
          });
          return { triggered: false, reason: "post-snap-low-yield", eta: yieldRes.eta };
        }
      }

      const snap = {
        triggerSource: "sub-turn",
        triggerBasis: ev.triggerBasis,
        pressure: snap0.pressure,
        snr: ev.metrics,
        coldStart: false,
        effectiveKeepTurns: 0,
      };
      // 直接启动 refreshPipeline（首个 await 前会同步写入 activeSessions.add(sid)），
      // 使得紧随其后的 pruner.js 立刻感知到在途蒸馏并避让，彻底消除并发串扰。
      const p = getRefreshPipeline()(session, snap, ev.triggerBasis, null, null, {
        subTurnShadow: ev.shadow,
        bypassMinInterval: true,
      }).then((r) => {
        writeStatus(bridgeDir, {
          lastSubTurn: {
            at: new Date().toISOString(),
            session: sid,
            step,
            model: subTurnModel || null,
            kvProfile: (ev.kvProfile && (ev.kvProfile.id || ev.kvProfile.provider)) || null,
            changePointScore: (ev.changePoint && ev.changePoint.score != null) ? ev.changePoint.score : null,
            thrashingDetected: Boolean(ev.thrashing && ev.thrashing.detected),
            triggerBasis: ev.triggerBasis,
            decision: r && r.applied ? "applied" : ("skip:" + (r && r.reason)),
          },
        });
        return r;
      }).catch(() => null);
      inflight.add(p);
      p.finally(() => inflight.delete(p));
      return { triggered: true, reason: ev.reason, triggerBasis: ev.triggerBasis, promise: p };
    } catch {
      return { triggered: false, reason: "error" };
    }
  }

  /** Iter 8（Day-0 既有会话 Shadow-First 只读建基）：
   *  首次遇到从未入库 SQLite 的既有长会话（含已被宿主官方 compaction-basic 压缩过的 B 类会话）时，
   *  轻扫其历史事件流（历次真人 user/message + 历次 compaction/summary + 当前表面关键对话），
   *  后台只读提炼结构化记忆写入 SQLite（origin='adopted'），绝不立刻强改 session.surface（保 KV Cache、零扰动）。 */

  function deferCrossTurnIfAsyncOnly(session, ev, snap0, trigCfg, sessModel) {
    try {
      if (!session || !ev || !ev.shadow || ev.shadow.skipped) return false;
      const sid = sessionIdOf(session);
      if (!sid) return false;
      const pRatio = pressureRatioOf(snap0, ev.pressureRatio);
      if (!shouldDeferAsyncOnly({
        triggerSource: ev.triggerSource,
        pressureRatio: pRatio,
        preDistillEnabled: trigCfg.preDistillEnabled !== false,
        llmDistillEnabled: effectiveLlmDistillSwitch(bridgeDir, config),
        consecutiveFails: getPreFailCount(sid),
      })) return false;
      const v2Store = getV2Store();
      const cwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const curMemVersion = (v2Store && typeof v2Store.getMemoryVersion === "function")
        ? v2Store.getMemoryVersion(sid, { projectKey: cwd })
        : null;
      const cached = preDistillCache.get(sid);
      if (cached && spanMatchesPre(cached, ev.shadow, curMemVersion) && (Date.now() - cached.createdAt) < PRE_DISTILL_TTL_MS) {
        return false;
      }
      maybePreDistill(session, { overrideShadow: ev.shadow });
      recordKvDeferThrottled(v2Store, sid, "snr", "async-only-awaiting-predistill", sessModel, (ev.metrics && ev.metrics.totalFoldTokens) || 0);
      writeStatus(bridgeDir, {
        lastCadence: {
          at: new Date().toISOString(), mode: "snr", triggerSource: ev.triggerSource,
          triggerBasis: ev.triggerBasis, decision: "defer:async-only-awaiting-predistill",
        },
      });
      return true;
    } catch (_err) {
      void _err;
      return false;
    }
  }

  return { spanMatchesPre, matchSubTurnPre, diagnoseSubTurnPreMatch, maybePreDistill, maybeSubTurnPreDistill, maybeSubTurnRefresh, deferCrossTurnIfAsyncOnly };
}
