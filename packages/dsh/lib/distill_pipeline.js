/**
 * distill_pipeline.js — Core page-refresh pipeline (LLM distillation + atomic SQLite/surface commit).
 * Split from distill.js (Wave D) with zero circular imports.
 */
import {
  applyContextRefresh, selectShadowSpan, makeCompactionId, isCheckpointEvent,
  DISTILL_PROVIDER,
} from "./compact.js";
import { boundSet, boundMap } from "@resido/core/config";
import { evaluatePostSnapYield, SUBTURN_PRE_MIN_SEQ_RATIO, SUBTURN_PRE_MIN_NOISE_RATIO } from "@resido/core/kv-profile";
import { distillWithLlm, LLM_DISTILL_TAG } from "./llm_distill.js";
import { readMustKeep, readRecentSettledTasks } from "./mustkeep.js";
import { renderWorkingSet, buildFallbackWorkingSet } from "./workset.js";
import { reduceExecutionState, ensureExecutionStateMaterialized } from "./execution.js";
import { readTriggerConfig, measureSpanSnr, computeWindowElasticScale } from "./snr.js";
import {
  snapMinIntervalSec, SNAP_MIN_INTERVAL_ENV, LEGACY_SNAP_MIN_INTERVAL_ENV,
  lastSnapshotTs, prepareFoldRollbackBackup,
} from "./distill_storage.js";

export function createDistillPipeline(deps) {
  const {
    bridgeDir, config, gateStateFn, sessionGateFn, sessionFileFn, llm, llmDistillFn,
    mustKeepFn, resolveSessionCwd, beforeFoldFlushFn, getV2Store,
    isInComp, activeSessions, mine, preDistillCache, preDistillInflight,
    subTurnPreCache, subTurnPreInflight, lastSubTurnAtBySid, lastFoldAtBySid,
    PRE_DISTILL_TTL_MS, KEEP_RECENT_TURNS,
    spanMatchesPre, matchSubTurnPre, sessionIdOf, isRealUserTurnEvent,
    isExecutionPlanProtectEnabled, readToolClassOverrides, shadowPriceTokens,
    estimateTokens, watermarkLine, writeStatus, audit, scheduleDeferred, log,
  } = deps;

  const subTurnPreStats = { hits: 0, misses: 0, rollingRefreshes: 0, lastMissReason: null };
  const noteSubTurnRollingRefresh = () => {
    subTurnPreStats.rollingRefreshes += 1;
    writeStatus(bridgeDir, { subTurnPreStats: { ...subTurnPreStats } });
  };
  const diagnoseSubTurnMiss = (rec, targetShadow, curMemVersion, targetNoise) => {
    if (!rec) return "no-cache";
    if (rec.startSeq !== targetShadow.startSeq) return "start-seq-mismatch";
    if (curMemVersion != null && rec.memVersion != null && rec.memVersion !== curMemVersion) return "mem-version-changed";
    if (rec.createdAt && (Date.now() - rec.createdAt) >= 10 * 60 * 1000) return "ttl-expired";
    const endPos = Array.isArray(targetShadow.shadowedSeqs) ? targetShadow.shadowedSeqs.indexOf(rec.endSeq) : -1;
    if (endPos < 1) return "end-seq-not-in-span";
    const snapped = targetShadow.shadowedSeqs.slice(0, endPos + 1);
    const seqRatio = snapped.length / Math.max(1, targetShadow.shadowedSeqs.length);
    const noiseRatio = (targetNoise > 0 && rec.noiseTokens > 0) ? (rec.noiseTokens / targetNoise) : 0;
    if (seqRatio < SUBTURN_PRE_MIN_SEQ_RATIO) return "low-seq-coverage";
    if (targetNoise > 0 && Number(rec.noiseTokens) > 0 && noiseRatio < SUBTURN_PRE_MIN_NOISE_RATIO) return "low-noise-coverage";
    return "unbalanced";
  };

  async function refreshPipeline(session, snap, triggerBasis, deadline = null, abortSignal = null, extraOpts = {}) {
    const t0 = Date.now();
    const sid = sessionIdOf(session);
    const forceApplyMemories = !!(extraOpts && extraOpts.forceApplyMemories);
    const bypassMinInterval = !!(extraOpts && extraOpts.bypassMinInterval);
    const keepTurns = (extraOpts && Number.isInteger(extraOpts.keepRecentTurns) && extraOpts.keepRecentTurns >= 1)
      ? extraOpts.keepRecentTurns
      : (readTriggerConfig(bridgeDir, { defaultMode: "snr" }).keepRecentTurns || KEEP_RECENT_TURNS);
    const skip = (reason, extra) => {
      const ex = extra || {};
      audit({ action: "distill-skip", session: sid, officialCompactionId: null,
              triggerSource: snap.triggerSource, triggerBasis, pressure: snap.pressure,
              reason, memoriesPersisted: !!ex.memoriesPersisted, error: ex.error || null });
      try {
        const pInfo = snap && snap.pressure;
        const pRatio = (pInfo && Number(pInfo.contextWindow) > 0 && Number.isFinite(Number(pInfo.pressureTokens)))
          ? Number(pInfo.pressureTokens) / Number(pInfo.contextWindow) : null;
        const snrVal = (snap && snap.snr && Number.isFinite(Number(snap.snr.snr)))
          ? Number(snap.snr.snr) : null;
        getV2Store().recordCheckpoint({
          id: "skip-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
          sessionId: sid,
          triggerSource: snap.triggerSource,
          triggerBasis,
          distillMode: ex.distillMode || (forceApplyMemories ? "manual-apply" : "llm"),
          provider: (ex.llmMeta && ex.llmMeta.provider) || null,
          model: (ex.llmMeta && ex.llmMeta.model) || null,
          reasoningEffort: (ex.llmMeta && ex.llmMeta.reasoningEffort) || null,
          status: "skipped",
          skipReason: ex.memoriesPersisted ? (reason + ":memories-saved") : reason,
          workingSet: ex.workingSet || null,
          diff: ex.diff || null,
          durationMs: Date.now() - t0,
          snrBefore: snrVal,
          pressureRatioBefore: pRatio,
        });
      } catch (e) { log("checkpoint-skip-record-failed: " + String((e && e.message) || e).slice(0, 100)); }
      return { applied: false, reason, memoriesPersisted: !!ex.memoriesPersisted };
    };
    if (abortSignal && abortSignal.aborted) return skip("aborted");
    if (gateStateFn(bridgeDir) !== "on") return skip("gate-off");
    if (isInComp(sid)) return skip("compaction-in-progress");       // 防撞车：官方事务进行中跳过本轮（带 TTL）
    if (activeSessions.has(sid)) return skip("refresh-in-progress"); // 同会话在途换页互斥（防 25s LLM 窗口撞车）
    activeSessions.add(sid);
    try {
      const sessionPath = sessionFileFn(sid);
      if (sessionPath) {
        const g = sessionGateFn(bridgeDir, sessionPath);
        if (!g || !g.allowed) return skip("whitelist-miss");
      }
      const envMinGapRaw = process.env && (process.env[SNAP_MIN_INTERVAL_ENV] ?? process.env[LEGACY_SNAP_MIN_INTERVAL_ENV]);
      const minGapSec = (envMinGapRaw !== undefined && envMinGapRaw !== "")
        ? snapMinIntervalSec()
        : readTriggerConfig(bridgeDir, { defaultMode: "snr" }).minIntervalSec;
      if (!bypassMinInterval && minGapSec > 0) {
        let lastTs = lastSnapshotTs(bridgeDir, sid);
        try {
          const prevCk = getV2Store().getLatestCheckpoint(sid, "applied");
          if (prevCk && prevCk.createdAt > lastTs) lastTs = prevCk.createdAt;
        } catch (_err) { /* 间隔探查异常按无基线继续 */ void _err; }
        const gapMs = Date.now() - lastTs;
        if (gapMs >= 0 && gapMs < minGapSec * 1000) return skip("min-interval");
      }
      let snapRec = null;
      let rollbackKind = "logical";
      const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const parentSessionId = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
      const v2Store = getV2Store();
      const v2Mk = (mustKeepFn || readMustKeep)({ sessionId: sid, parentSessionId, cwd: sessCwd, store: v2Store, resolveSessionCwd });
      const v2PrevMems = v2Store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 200 });
      const ck = null;
      let nodes;
      try {
        nodes = Array.from((session.surface && session.surface.nodes) || []);
      } catch {
        return skip("surface-read-failed");
      }
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
      const preserveSeqs = [];
      const hasExplicitKeepTurns = !!(extraOpts && Number.isInteger(extraOpts.keepRecentTurns) && extraOpts.keepRecentTurns >= 1);
      const trigCfgPipe = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      const elasticPipe = computeWindowElasticScale(snap && snap.pressure && snap.pressure.contextWindow, trigCfgPipe);
      const tailBudgetPipe = (!hasExplicitKeepTurns && Number(trigCfgPipe.tailTokenBudget) > 0)
        ? Math.round(Number(trigCfgPipe.tailTokenBudget) * elasticPipe)
        : 0;
      let shadow = (extraOpts && extraOpts.subTurnShadow)
        ? extraOpts.subTurnShadow
        : selectShadowSpan(nodes, eventAt, {
            keepRecentTurns: keepTurns,
            preserveSeqs,
            ...(tailBudgetPipe > 0 ? { tailTokenBudget: tailBudgetPipe } : {}),
          });
      // 面板点击「立即应用已编辑记忆」时，即使近期回合数不足，若已有 checkpoint 节点可直接原地更新最新 checkpoint
      if ((!shadow || shadow.skipped) && forceApplyMemories) {
        let cpIdx = -1;
        for (let i = nodes.length - 1; i >= 0; i--) {
          if (isCheckpointEvent(eventAt(nodes[i]))) { cpIdx = i; break; }
        }
        if (cpIdx >= 0) {
          const cpSeq = nodes[cpIdx];
          shadow = {
            startSeq: cpSeq, endSeq: cpSeq, shadowedSeqs: [cpSeq],
            startIdx: cpIdx, endIdx: cpIdx, preservedCount: 0, preservedSeqs: [], anchored: true,
          };
        }
      }
      if (!shadow) return skip("no-foldable");
      if (shadow.skipped) return skip(shadow.reason);
      if (deadline && Date.now() > deadline) return skip("deadline");

      const curMemVersion = (v2Store && typeof v2Store.getMemoryVersion === "function")
        ? v2Store.getMemoryVersion(sid, { projectKey: sessCwd })
        : null;
      let preDistillHit = false;
      let preSnappedDr = null;
      // v0.5 Iter 1：sub-turn 精确前缀预蒸馏复用（先合流在途请求，再将 shadow 精确收敛至预热前缀，保证下游 price/execState/回滚 100% 对齐）
      if (shadow.subTurn && !forceApplyMemories) {
        const targetNoise = (snap && snap.snr && Number(snap.snr.noiseTokens)) || 0;
        const inflightSub = subTurnPreInflight.get(sid);
        if (inflightSub && matchSubTurnPre(inflightSub, shadow, eventAt, curMemVersion, targetNoise)) {
          try { await inflightSub.promise; } catch (_err) { void _err; }
        }
        const cachedSub = subTurnPreCache.get(sid);
        const matchedSub = cachedSub ? matchSubTurnPre(cachedSub, shadow, eventAt, curMemVersion, targetNoise) : null;
        if (matchedSub && matchedSub.dr) {
          subTurnPreCache.delete(sid);
          shadow = matchedSub.shadow;
          preSnappedDr = matchedSub.dr;
          preDistillHit = true;
          subTurnPreStats.hits += 1;
          writeStatus(bridgeDir, { subTurnPreStats: { ...subTurnPreStats } });
        } else {
          subTurnPreStats.misses += 1;
          subTurnPreStats.lastMissReason = diagnoseSubTurnMiss(cachedSub || inflightSub, shadow, curMemVersion, targetNoise);
          writeStatus(bridgeDir, { subTurnPreStats: { ...subTurnPreStats } });
        }
      }

      const compactionId = makeCompactionId();
      boundSet(mine, compactionId, 512);
      const price = shadowPriceTokens(eventAt, shadow.shadowedSeqs);
      if (shadow.subTurn && !forceApplyMemories && snap.triggerSource !== "panel" && snap.triggerSource !== "gate" && snap.triggerSource !== "capacity-ceiling") {
        const pInfo = snap && snap.pressure;
        const pRatio = (pInfo && Number(pInfo.contextWindow) > 0 && Number.isFinite(Number(pInfo.pressureTokens)))
          ? Number(pInfo.pressureTokens) / Number(pInfo.contextWindow) : null;
        const estSurfaceTok = Math.max(price, (pInfo && Number(pInfo.pressureTokens)) || shadowPriceTokens(eventAt, nodes));
        const estRetainedTail = Math.max(0, estSurfaceTok - price);
        const estSaved = Math.max(0, price - 800);
        const postYield = evaluatePostSnapYield({ savedTokens: estSaved, retainedTailTokens: estRetainedTail, pressureRatio: pRatio });
        if (!postYield.ok) return skip("post-snap-low-yield", { postSnapEta: postYield.eta });
      }
      const deriveMsg = (session && typeof session.deriveEventMessage === "function")
        ? (e) => session.deriveEventMessage(e) : null;
      const execState = !isExecutionPlanProtectEnabled(bridgeDir, config)
        ? null
        : reduceExecutionState(nodes, eventAt, { shadowedSeqs: shadow.shadowedSeqs, deriveMessage: deriveMsg, toolClassOverrides: readToolClassOverrides(bridgeDir) });
      // Tier 0.5 物化原则：仅当最新执行状态位于待折叠区间（!inTail）时物化进 Checkpoint；若在未折叠尾窗则留原文零重复
      const checkpointExecState = (execState && execState.shouldRender && !execState.inTail) ? execState : null;

      let chosenWs = "";
      let distillMode = "sqlite-fallback";
      let llmMeta = null;
      let wmTag = "";
      let diffObj = null;
      let pendingLlmDr = null;
      const runLlmDistill = llmDistillFn || distillWithLlm;

      const originTurnSeq = (extraOpts && Number.isFinite(Number(extraOpts.originTurnSeq)))
        ? Number(extraOpts.originTurnSeq) : null;
      const checkSurfaceIntact = () => {
        const curNodes = Array.from((session.surface && session.surface.nodes) || []);
        const sIdx = curNodes.indexOf(shadow.startSeq);
        const eIdx = curNodes.indexOf(shadow.endSeq);
        return sIdx >= 0 && eIdx >= sIdx
          && (eIdx - sIdx + 1) === shadow.shadowedSeqs.length
          && shadow.shadowedSeqs.every((sq, idx) => curNodes[sIdx + idx] === sq);
      };
      const hasActiveTurnProgressed = () => {
        if (originTurnSeq === null || shadow.subTurn || forceApplyMemories || snap.triggerSource === "panel") {
          return false;
        }
        const curNodes = Array.from((session.surface && session.surface.nodes) || []);
        for (let i = curNodes.length - 1; i >= 0; i--) {
          const sq = Number(curNodes[i]);
          if (!Number.isFinite(sq) || sq <= originTurnSeq) break;
          const ev = eventAt(curNodes[i]);
          if (ev && (ev.type === "assistant/message" || ev.type === "tool/result")) {
            return true;
          }
        }
        return false;
      };

      if (forceApplyMemories) {
        const rendered = renderWorkingSet({ mustKeep: v2Mk, memories: v2PrevMems, executionState: checkpointExecState });
        chosenWs = rendered.text || buildFallbackWorkingSet({ mustKeep: v2Mk, memories: v2PrevMems, executionState: checkpointExecState, shadow, eventAt }).text;
        distillMode = "manual-apply";
        wmTag = "🔒apply";
      } else if (snap.triggerSource !== "gate" || !deadline || (deadline - Date.now()) >= 5000) {
        const lockedMems = v2PrevMems.filter((m) => m.userLocked);
        const unlockedMems = v2PrevMems.filter((m) => !m.userLocked);
        try {
          // Iter 6 + Phase 1 + v0.5 Iter 1：优先复用后台预蒸馏（跨轮精确匹配 / sub-turn 精确前缀收敛）
          let dr = preSnappedDr;
          if (!dr && !shadow.subTurn) {
            const inflightPre = preDistillInflight.get(sid);
            if (inflightPre && spanMatchesPre(inflightPre, shadow, curMemVersion)) {
              try { await inflightPre.promise; } catch (e) { log("predistill-await-failed: " + String((e && e.message) || e).slice(0, 100)); }
            }
            const cachedPre = preDistillCache.get(sid);
            if (cachedPre && spanMatchesPre(cachedPre, shadow, curMemVersion) && (Date.now() - cachedPre.createdAt) < PRE_DISTILL_TTL_MS) {
              preDistillCache.delete(sid);
              dr = cachedPre.dr;
              preDistillHit = true;
            }
          }
          if (!dr) {
            // W14-03: Pre-LLM race guard — skip stale snr-degraded calls at 0ms before burning 11.5s LLM call.
            // Note: gate-deferred intentionally runs LLM to persist distilled memories non-destructively even when a turn progressed.
            if (abortSignal && abortSignal.aborted) return skip("aborted", { distillMode: "llm" });
            if (!shadow.subTurn && !forceApplyMemories && snap.triggerSource === "snr-degraded") {
              if (!checkSurfaceIntact()) return skip("surface-changed-pre-llm", { distillMode: "llm" });
              if (hasActiveTurnProgressed()) return skip("turn-progressed-pre-llm", { distillMode: "llm" });
            }
            let settledTasksText = "";
            try {
              settledTasksText = readRecentSettledTasks({ sessionId: sid, parentSessionId }).text || "";
            } catch (_err) { /* 已结工单可选读取 */ void _err; }
            dr = await runLlmDistill({
              llm, session, shadow, eventAt, ck, bridgeDir, config, deadline,
              existingMemories: unlockedMems, lockedMemories: lockedMems, settledTasksText,
              executionState: checkpointExecState,
              timeoutMsOverride: (shadow.subTurn || snap.triggerSource === "snr-coldstart") ? 35000 : null,
            });
          }
          if (dr && dr.used && (dr.parsed || dr.workingSet)) {
            if (preDistillHit) {
              writeStatus(bridgeDir, {
                lastPreDistill: {
                  at: new Date().toISOString(),
                  session: sid,
                  kind: shadow.subTurn ? "sub-turn" : "cross-turn",
                  status: "hit",
                  ms: Date.now() - t0,
                  span: [shadow.startSeq, shadow.endSeq],
                },
              });
            }
            pendingLlmDr = dr;
            if (!dr.parsed) {
              chosenWs = dr.workingSet;
            }
            distillMode = preDistillHit ? "llm-predistill" : (dr.deltaMode ? "llm-delta" : "llm");
            wmTag = preDistillHit ? "⚡llm-pre" : (dr.deltaMode ? "⚡llm-delta" : LLM_DISTILL_TAG);
            llmMeta = {
              used: true, preDistillHit, deltaMode: !!dr.deltaMode, deltaMeta: dr.deltaMeta || null,
              provider: dr.provider || null, model: dr.model || null,
              modelSource: dr.modelSource || null, reasoningEffort: dr.reasoningEffort ?? null,
              reasoningChars: dr.reasoningChars || 0,
              reasoningIgnoredOff: !!dr.reasoningIgnoredOff,
              usage: dr.usage || null,
              ms: preDistillHit ? (Date.now() - t0) : (dr.ms || 0),
              preDistillMs: preDistillHit ? (dr.ms || 0) : null,
              inChars: dr.inChars || 0, rawOutChars: dr.rawOutChars || 0, outChars: dr.outChars || 0, counts: dr.counts || null,
            };
          } else if (dr) {
            llmMeta = { used: false, reason: dr.reason || "fallback", error: dr.error || null, ms: dr.ms || 0 };
          }
        } catch (e) {
          llmMeta = { used: false, reason: "exception", error: String((e && e.message) || e).slice(0, 120) };
        }
      } else {
        // Phase 1 防失忆硬护栏：G2 守门 2s 紧预算无法跑 LLM 蒸馏时，绝不允许用旧轮次 sqlite-fallback 盲折未蒸馏新对话！
        // 改为跳过同步折叠并延后异步发起完整 LLM 蒸馏换页（不丢新进展、不阻断出站）。
        llmMeta = { used: false, reason: "gate-deadline-skip" };
        if (!shadow.anchored) {
          // 推导当前活跃轮起点 seq 传入 gate-deferred：防止延迟异步蒸馏耗时数秒后在轮中途改写 surface 劈断热 KV 缓存
          let activeUserSeq = null;
          for (let i = nodes.length - 1; i >= 0; i--) {
            const evNode = eventAt(nodes[i]);
            if (evNode && isRealUserTurnEvent(evNode) && !isCheckpointEvent(evNode)) {
              activeUserSeq = Number(nodes[i]);
              break;
            }
          }
          scheduleDeferred(() => refreshPipeline(session, { ...snap, triggerSource: "gate-deferred" }, triggerBasis, null, null, {
            bypassMinInterval: true,
            originTurnSeq: Number.isFinite(activeUserSeq) ? activeUserSeq : null,
          }));
          return skip("gate-defer-llm", { distillMode: "llm", llmMeta });
        }
      }

      if (!chosenWs && !(pendingLlmDr && pendingLlmDr.parsed)) {
        // Iter 8 防失忆硬护栏：单轮分段换页折叠的是当前轮尚未入库的新步骤，
        // 若 LLM 蒸馏超时/失败，绝不允许用旧轮次 sqlite-fallback 覆盖并抹掉本轮前 N 步进展！
        if (shadow.subTurn) {
          const llmErr = llmMeta && (llmMeta.error || llmMeta.reason) ? `${llmMeta.reason || "err"}:${llmMeta.error || ""}` : null;
          return skip("subturn-llm-failed", { distillMode: "llm", llmMeta, error: llmErr });
        }
        // 实机复核加固：snr-coldstart / snr-degraded 遇瞬时 LLM 超时/报错且压力未达 70% 紧急线时，
        // 跳过本次折叠等下轮重试，绝不用 500 tok 的 sqlite-fallback 盲折数万 tok 未蒸馏对话！
        const llmTransientFail = !!(llmMeta && (llmMeta.reason === "timeout" || llmMeta.reason === "llm-error" || llmMeta.reason === "exception"));
        const pInfoGuard = snap && snap.pressure;
        const pRatioGuard = (pInfoGuard && Number(pInfoGuard.contextWindow) > 0 && Number.isFinite(Number(pInfoGuard.pressureTokens)))
          ? (Number(pInfoGuard.pressureTokens) / Number(pInfoGuard.contextWindow)) : 0;
        if (llmTransientFail
            && (snap.triggerSource === "snr-coldstart" || snap.triggerSource === "snr-degraded")
            && pRatioGuard < 0.70) {
          const llmErr = `${llmMeta.reason || "err"}:${llmMeta.error || ""}`;
          return skip("llm-failed-skip", { distillMode: "llm", llmMeta, error: llmErr });
        }
        chosenWs = buildFallbackWorkingSet({ mustKeep: v2Mk, memories: v2PrevMems, executionState: checkpointExecState, shadow, eventAt }).text;
        distillMode = "sqlite-fallback";
      }

      // 写回前二次校验（Phase 1 消除 SQLite/Surface 状态撕裂）：
      // 先校验 abort/deadline/inComp/surface-changed，再决定提交方式：
      //   - abort/deadline/inComp：零写 SQLite 直接跳过；
      //   - surface-changed：仅做非破坏性增量落库（不归档旧记忆、不重复累加 survivalCount、不提前晋升），既不白烧 15s LLM 又不撕裂状态。
      const persistMemoriesNonDestructive = () => {
        let nonDestructiveDiff = null;
        let savedWs = chosenWs || null;
        if (pendingLlmDr && pendingLlmDr.parsed) {
          try {
            const applied = v2Store.applyDistilledSlots(sid, pendingLlmDr.parsed, {
              checkpointId: compactionId,
              projectKey: sessCwd,
              sourceSeqs: (pendingLlmDr.sourceSeqs && pendingLlmDr.sourceSeqs.length) ? pendingLlmDr.sourceSeqs : shadow.shadowedSeqs,
              archiveMissing: false,
              bumpSurvival: false,
              autoPromote: false,
            });
            nonDestructiveDiff = applied.diff;
            savedWs = renderWorkingSet({ mustKeep: v2Mk, memories: applied.memories, executionState: checkpointExecState }).text || pendingLlmDr.workingSet || savedWs;
          } catch (e) { log("nondestructive-persist-failed: " + String((e && e.message) || e).slice(0, 100)); }
        }
        return { nonDestructiveDiff, savedWs };
      };

      if (abortSignal && abortSignal.aborted) return skip("aborted", { distillMode, llmMeta });
      if (deadline && Date.now() > deadline) return skip("deadline", { distillMode, llmMeta });
      if (isInComp(sid)) return skip("compaction-in-progress", { distillMode, llmMeta });
      let surfaceIntact = false;
      try { surfaceIntact = checkSurfaceIntact(); } catch { return skip("surface-read-failed", { distillMode, llmMeta }); }
      if (!surfaceIntact) {
        const { nonDestructiveDiff, savedWs } = persistMemoriesNonDestructive();
        return skip("surface-changed", {
          memoriesPersisted: !!nonDestructiveDiff,
          diff: nonDestructiveDiff,
          workingSet: savedWs,
          distillMode,
          llmMeta,
        });
      }
      // 跨轮异步防竞态护栏：若等待蒸馏期间当前轮已发出 assistant/tool 步骤（热前缀已在使用），
      // 禁止在轮中途改写 surface 劈断 KV Cache；仅无损落库已蒸馏记忆并留待下轮起点生效。
      let turnProgressed = false;
      try { turnProgressed = hasActiveTurnProgressed(); } catch { turnProgressed = false; }
      if (turnProgressed) {
        const { nonDestructiveDiff, savedWs } = persistMemoriesNonDestructive();
        return skip("turn-in-flight", {
          memoriesPersisted: !!nonDestructiveDiff,
          diff: nonDestructiveDiff,
          workingSet: savedWs,
          distillMode,
          llmMeta,
        });
      }

      // 换页前备份策略（默认 zero-copy：真实 Zstd 日志 0 字节拷贝，仅记 preFoldSeq + rollbackKind="zstd-tail"）
      const backupPrep = await prepareFoldRollbackBackup(bridgeDir, sid, sessionPath, log);
      if (!backupPrep.ok) return skip(backupPrep.reason || "snapshot-failed", { distillMode, llmMeta });
      snapRec = backupPrep.snapRec;
      rollbackKind = backupPrep.rollbackKind;

      // 备份准备后极速复核 compaction 锁、活跃轮次与 surface 均未在窗口内飘移，再落库 SQLite 并提交 surface
      if (isInComp(sid)) return skip("compaction-in-progress", { distillMode, llmMeta });
      let postBackupProgressed = false;
      try { postBackupProgressed = hasActiveTurnProgressed(); } catch { postBackupProgressed = false; }
      if (postBackupProgressed) {
        const { nonDestructiveDiff, savedWs } = persistMemoriesNonDestructive();
        return skip("turn-in-flight", {
          memoriesPersisted: !!nonDestructiveDiff,
          diff: nonDestructiveDiff,
          workingSet: savedWs,
          distillMode,
          llmMeta,
        });
      }
      try {
        if (!checkSurfaceIntact()) {
          const { nonDestructiveDiff, savedWs } = persistMemoriesNonDestructive();
          return skip("surface-changed", {
            memoriesPersisted: !!nonDestructiveDiff,
            diff: nonDestructiveDiff,
            workingSet: savedWs,
            distillMode,
            llmMeta,
          });
        }
      } catch { return skip("surface-read-failed", { distillMode, llmMeta }); }

      const preFoldSeq = Number.isInteger(session && session.seq) && session.seq > 0
        ? session.seq - 1
        : (nodes.length ? nodes[nodes.length - 1] : null);

      let preMemoriesSnapshot = null;
      if (v2Store && typeof v2Store.captureSessionMemoriesSnapshot === "function") {
        try { preMemoriesSnapshot = v2Store.captureSessionMemoriesSnapshot(sid, { projectKey: sessCwd }); }
        catch { preMemoriesSnapshot = null; }
      }
      if (pendingLlmDr && pendingLlmDr.parsed) {
        const applied = v2Store.applyDistilledSlots(sid, pendingLlmDr.parsed, {
          checkpointId: compactionId,
          projectKey: sessCwd,
          sourceSeqs: (pendingLlmDr.sourceSeqs && pendingLlmDr.sourceSeqs.length) ? pendingLlmDr.sourceSeqs : shadow.shadowedSeqs,
        });
        const rendered = renderWorkingSet({ mustKeep: v2Mk, memories: applied.memories, executionState: checkpointExecState });
        chosenWs = rendered.text || pendingLlmDr.workingSet;
        diffObj = applied.diff;
      }

      // Iter 6：单轮分段换页时，若当前轮的原始用户诉求落入被折叠区间，确定性置顶保留原文，绝不让模型丢失当前任务目标
      if (shadow.subTurn && shadow.activeTurnUserText && !chosenWs.includes("〔本轮原始诉求〕")) {
        chosenWs = `〔本轮原始诉求〕\n  - ${shadow.activeTurnUserText}\n\n` + chosenWs;
      }
      // v0.7 Iter 1 硬不变量（先物化、后清理）：若最新执行计划位于待折叠区间，提交前必含 Tier 0.5 〔当前执行计划〕
      if (checkpointExecState) {
        chosenWs = ensureExecutionStateMaterialized(chosenWs, checkpointExecState);
      }

      // 统一同口径（被折叠区间 price → 替换工作集 worksetTok，并单独落盘 retainedTailTokens 供 KV 折损核算）：
      const worksetTok = estimateTokens(chosenWs);
      const surfaceBeforeTok = Math.max(price, Number(snap && snap.pressure && snap.pressure.pressureTokens) || shadowPriceTokens(eventAt, nodes));
      const retainedTailTok = Math.max(0, surfaceBeforeTok - price);
      const beforeTok = price > 0 ? price : surfaceBeforeTok;
      const afterTok = worksetTok;
      const watermarked = watermarkLine({
        triggerSource: snap.triggerSource,
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        compactionId,
        tag: wmTag,
      }) + "\n" + chosenWs;

      if (typeof beforeFoldFlushFn === "function") {
        try { beforeFoldFlushFn(sid); } catch (e) { log("before-fold-flush-failed: " + String((e && e.message) || e).slice(0, 100)); }
      }
      const r = applyContextRefresh(session, {
        compactionId,
        workingSet: watermarked,
        shadow,
        shadowedTokenCount: price > 0 ? price : estimateTokens(chosenWs),
        provider: DISTILL_PROVIDER,
        model: distillMode.startsWith("llm") && llmMeta && llmMeta.model
          ? ("cl-llm:" + llmMeta.model)
          : ("cl-v2-" + distillMode),
        turn: null,
        focusId: null,
      });
      if (!r || !r.ok) {
        // Phase 3D 原子补偿：若 surface 提交失败，立即用换页前快照还原 SQLite，避免台账与表面分裂
        if (v2Store && preMemoriesSnapshot && typeof v2Store.restoreMemoriesFromSnapshotJson === "function") {
          try { v2Store.restoreMemoriesFromSnapshotJson(sid, preMemoriesSnapshot, compactionId, { recordCuration: false }); }
          catch (e) { log("rollback-compensate-failed: " + String((e && e.message) || e).slice(0, 100)); }
        }
        return skip("apply-failed", { error: r && r.error, distillMode, llmMeta });
      }

      preDistillCache.delete(sid);
      subTurnPreCache.delete(sid);
      const foldNowTs = Date.now();
      boundMap(lastFoldAtBySid, sid, foldNowTs, 512);
      if (shadow.subTurn) boundMap(lastSubTurnAtBySid, sid, foldNowTs, 512);

      if (v2Store) {
        try {
          let snrBefore = (snap && snap.snr && Number.isFinite(Number(snap.snr.snr)))
            ? Number(snap.snr.snr) : null;
          if (snrBefore === null && shadow && Array.isArray(shadow.shadowedSeqs) && shadow.shadowedSeqs.length) {
            try {
              const evAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
              const m = measureSpanSnr(shadow.shadowedSeqs, evAt);
              if (m && Number.isFinite(Number(m.snr))) snrBefore = Number(m.snr);
            } catch (_err) { /* 折前 SNR 可选遥测 */ void _err; }
          }
          let snrAfter = null;
          try {
            const postNodes = Array.from((session && session.surface && session.surface.nodes) || []);
            if (postNodes.length > 0) {
              const evAtPost = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
              const mAfter = measureSpanSnr(postNodes, evAtPost);
              if (mAfter && Number.isFinite(Number(mAfter.snr))) snrAfter = Number(mAfter.snr);
            }
          } catch (_err) { /* 折后 SNR 可选遥测 */ void _err; }
          const pInfo = snap && snap.pressure;
          const pressureRatioBefore = (pInfo && Number(pInfo.contextWindow) > 0 && Number.isFinite(Number(pInfo.pressureTokens)))
            ? Number(pInfo.pressureTokens) / Number(pInfo.contextWindow) : null;
          v2Store.recordCheckpoint({
            id: compactionId,
            sessionId: sid,
            triggerSource: snap.triggerSource,
            triggerBasis,
            distillMode,
            provider: (llmMeta && llmMeta.provider) || null,
            model: (llmMeta && llmMeta.model) || null,
            reasoningEffort: (llmMeta && llmMeta.reasoningEffort) || null,
            status: "applied",
            shadowStartSeq: shadow.startSeq,
            shadowEndSeq: shadow.endSeq,
            shadowedCount: shadow.shadowedSeqs.length,
            beforeTokens: beforeTok,
            afterTokens: afterTok,
            retainedTailTokens: retainedTailTok,
            workingSet: chosenWs,
            diff: diffObj,
            snapshotPath: (snapRec && snapRec.backup) || null,
            preFoldSeq,
            rollbackKind,
            durationMs: Date.now() - t0,
            snrBefore,
            snrAfter,
            pressureRatioBefore,
            llmInputTokens: (llmMeta && llmMeta.usage && llmMeta.usage.inputTokens) || 0,
            llmOutputTokens: (llmMeta && llmMeta.usage && llmMeta.usage.outputTokens) || 0,
            llmCachedTokens: (llmMeta && llmMeta.usage && llmMeta.usage.cachedInputTokens) || 0,
            usageSource: (llmMeta && llmMeta.usage && llmMeta.usage.source) || null,
            memoriesSnapshotJson: preMemoriesSnapshot,
          });
        } catch (e) { log("checkpoint-applied-record-failed: " + String((e && e.message) || e).slice(0, 100)); }
      }

      const savedActual = Math.max(0, beforeTok - afterTok);
      const postSnapEta = (savedActual + retainedTailTok) > 0
        ? Number((savedActual / (savedActual + retainedTailTok)).toFixed(3)) : 1;
      audit({
        action: "distill-checkpoint", session: sid, sessionPath,
        compactionId, officialCompactionId: null,
        triggerSource: snap.triggerSource, triggerBasis,
        pressure: snap.pressure,
        snr: snap.snr || null,
        coldStart: snap.coldStart ?? null,
        effectiveKeepTurns: keepTurns,
        mode: shadow.anchored ? "anchor" : "span",
        distillMode,
        llmDistill: llmMeta,
        shadowedCount: shadow.shadowedSeqs.length,
        preservedCount: shadow.preservedCount || 0,
        preservedSeqs: shadow.preservedSeqs || [],
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        worksetTokens: worksetTok,
        foldedTokens: price,
        retainedTailTokens: retainedTailTok,
        postSnapEta,
        snapshotPath: (snapRec && snapRec.backup) || null,
        preFoldSeq,
        rollbackKind,
      });
      log(snap.triggerSource + " 换页 applied: " + compactionId);
      return {
        applied: true,
        compactionId,
        distillMode,
        preDistillHit,
        subTurn: !!shadow.subTurn,
        shadowedCount: shadow.shadowedSeqs.length,
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        postSnapEta,
        diff: diffObj,
      };
    } finally {
      activeSessions.delete(sid);
    }
  }


  return { refreshPipeline, noteSubTurnRollingRefresh };
}
