/**
 * distill_rewrite.js — B-path official compaction rewrite helpers.
 * Split from distill.js (Wave D) with zero circular imports.
 */
import {
  applyContextRefresh, selectShadowSpan, makeCompactionId,
  DISTILL_PROVIDER, SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG,
} from "./compact.js";
import { boundMap, boundSet } from "@resido/core/config";
import { effectiveLlmDistillSwitch, readLlmDistillConfig, LLM_DISTILL_TAG, OFFICIAL_PRESERVED_TAG } from "./llm_distill.js";
import { readMustKeep } from "./mustkeep.js";
import { renderWorkingSet, buildFallbackWorkingSet, prependDeterministicGuards } from "./workset.js";
import { reduceExecutionState, ensureExecutionStateMaterialized } from "./execution.js";
import { readTriggerConfig, measureSpanSnr } from "./snr.js";
import { prepareFoldRollbackBackup } from "./distill_storage.js";

export function createDistillRewriter(deps) {
  const {
    bridgeDir, config, gateStateFn, sessionGateFn, sessionFileFn, sessionIdOf,
    mustKeepFn, resolveSessionCwd, beforeFoldFlushFn, isV2Mode, getV2Store,
    activeSessions, lastFoldAtBySid, mine, writeStatus, findOfficialSummary, shadowPriceTokens,
    isExecutionPlanProtectEnabled, readToolClassOverrides, estimateTokens,
    watermarkLine, audit, log,
  } = deps;

  function extractOfficialBody(ev) {
    if (!ev || !ev.data) return "";
    const d = ev.data;
    const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
    const raw = Array.isArray(c) ? c.map((b) => (b && b.text) || "").join("\n") : String(c || "");
    const i1 = raw.indexOf(SUMMARY_OPEN_TAG);
    const i2 = raw.lastIndexOf(SUMMARY_CLOSE_TAG);
    if (i1 < 0 || i2 <= i1) return "";
    const body = raw.slice(i1 + SUMMARY_OPEN_TAG.length, i2).trim();
    return body.length >= 20 ? body : "";
  }

  /** 单次改写内核（全部失败路径=返回 {applied:false}，官方 checkpoint 原样保留）。 */
  async function _rewriteInner(session, event, snap = null) {
    const t0 = Date.now();
    const official = (event.data && event.data.source) || {};
    const sid = sessionIdOf(session);
    if (activeSessions.has(sid)) {
      return { applied: false, reason: "refresh-in-progress" };
    }
    activeSessions.add(sid);
    try {
      const sessionPath = sessionFileFn(sid);
      const v2 = isV2Mode();
      // ---- 闸门（缺一即回退）----
      if (gateStateFn(bridgeDir) !== "on") {
        return { applied: false, reason: "gate-off" };
      }
      if (!sessionPath && !v2) {
        return { applied: false, reason: "session-path-unknown" };
      }
      if (sessionPath) {
        const g = sessionGateFn(bridgeDir, sessionPath);
        if (!g || !g.allowed) {
          return { applied: false, reason: "whitelist-miss" };
        }
      }
      // ---- 工作集取数：纯 SQLite + mustKeep（零 Python 子进程）----
      const v2Store = getV2Store();
      const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const parentSessionId = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
      const v2Mk = (mustKeepFn || readMustKeep)({ sessionId: sid, parentSessionId, cwd: sessCwd, store: v2Store, resolveSessionCwd });
      const v2Mems = (v2Store && typeof v2Store.listMemories === "function")
        ? v2Store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 200 })
        : [];
      // ---- 折叠区间 ----
      let nodes;
      try {
        nodes = Array.from((session.surface && session.surface.nodes) || []);
      } catch {
        return { applied: false, reason: "surface-read-failed" };
      }
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
      const preserveSeqs = [];
      const preserveSet = new Set();
      // 锚点=官方 checkpoint 节点自身（事件身份，非区间猜测；官方 summary 证明单节点替换合法）
      let cpSeq = Number.isFinite(event.seq) ? Number(event.seq) : null;
      if (cpSeq === null || !nodes.includes(cpSeq)) {
        cpSeq = nodes.find((n) => {
          const e = eventAt(n);
          return e && e.data && e.data.source && official.compactionId
            && e.data.source.compactionId === official.compactionId;
        }) ?? null;
      }
      const trigCfgLocal = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      const cfgKeepTurns = trigCfgLocal.keepRecentTurns;
      const tailBudgetRewrite = Number(trigCfgLocal.tailTokenBudget) || 0;
      const shadow0 = selectShadowSpan(nodes, eventAt, {
        keepRecentTurns: cfgKeepTurns,
        preserveSeqs,
        ...(tailBudgetRewrite > 0 ? { tailTokenBudget: tailBudgetRewrite } : {}),
      });
      // 快照（无论走哪条路都留档，下次一眼归因）
      const inputs = {
        nodes: nodes.length, nodesTail: nodes.slice(-8),
        keepRecentTurns: cfgKeepTurns,
        select: shadow0 ? (shadow0.skipped ? "skipped:" + shadow0.reason
          : "range[" + shadow0.startSeq + ".." + shadow0.endSeq + "]") : "null",
        officialSummary: findOfficialSummary(eventAt, cpSeq, official.compactionId),
        anchor: cpSeq,
      };
      let shadow = null;
      if (shadow0 && !shadow0.skipped && cpSeq !== null
          && shadow0.startIdx <= nodes.indexOf(cpSeq) && nodes.indexOf(cpSeq) <= shadow0.endIdx) {
        shadow = shadow0;                       // 增强路径：区间含 checkpoint，顺带折叠残留旧史
        inputs.decision = "span";
      } else if (cpSeq !== null && nodes.includes(cpSeq)) {
        if (preserveSet.has(cpSeq)) {
          writeStatus(bridgeDir, { lastInputs: inputs, lastDecision: "skip:anchor-in-preserve" });
          return { applied: false, reason: "anchor-in-preserve" };
        }
        // 锚定 fallback：单节点替换（与官方 compactRegion start=end 同形态）
        shadow = { startSeq: cpSeq, endSeq: cpSeq, shadowedSeqs: [cpSeq],
                   startIdx: nodes.indexOf(cpSeq), endIdx: nodes.indexOf(cpSeq),
                   preservedCount: 0, preservedSeqs: [], anchored: true };
        inputs.decision = "anchor";
      } else {
        writeStatus(bridgeDir, { lastInputs: inputs, lastDecision: "skip:anchor-missing" });
        return { applied: false, reason: "anchor-missing", inputs: inputs };
      }
      writeStatus(bridgeDir, { lastInputs: inputs });
      // ---- 改写前备份策略（默认零拷贝 zstd-tail：真实 Zstd 会话 0 字节拷贝）----
      const backupPrep = await prepareFoldRollbackBackup(bridgeDir, sid, sessionPath, log);
      if (!backupPrep.ok) {
        return { applied: false, reason: backupPrep.reason || "snapshot-failed" };
      }
      const snapRec = backupPrep.snapRec;
      const rollbackKind = backupPrep.rollbackKind;
      const preFoldSeq = Number.isInteger(session && session.seq) && session.seq > 0
        ? session.seq - 1
        : (nodes.length ? nodes[nodes.length - 1] : null);
      // ---- 改写（compact.js 4 事件事务；失败=官方产出保留 + end{error} 释锁）----
      const compactionId = makeCompactionId();
      boundSet(mine, compactionId, 512);
      const price = shadowPriceTokens(eventAt, shadow.shadowedSeqs);
      let chosenWs = "";
      let distillMode = "sqlite-fallback";
      let wmTag = "";
      const officialBody = extractOfficialBody(event);
      const llmCfg = readLlmDistillConfig(bridgeDir, config);
      const deriveMsg = (session && typeof session.deriveEventMessage === "function")
        ? (e) => session.deriveEventMessage(e) : null;
      const execState = !isExecutionPlanProtectEnabled(bridgeDir, config)
        ? null
        : reduceExecutionState(nodes, eventAt, { shadowedSeqs: shadow.shadowedSeqs, deriveMessage: deriveMsg, toolClassOverrides: readToolClassOverrides(bridgeDir) });
      const checkpointExecState = (execState && execState.shouldRender && !execState.inTail) ? execState : null;
      if (llmCfg.officialMode !== "preserve-official" && v2Mems.length > 0) {
        // Schema v2 默认 B 路护栏：已有结构化活跃记忆时优先渲染严格 6 槽工作集，避免被宿主自由文本散文摘要覆写
        const rendered = renderWorkingSet({ mustKeep: v2Mk, memories: v2Mems, executionState: checkpointExecState });
        chosenWs = rendered.text;
        distillMode = "official-structured";
        wmTag = LLM_DISTILL_TAG;
      } else if (officialBody && effectiveLlmDistillSwitch(bridgeDir, config)) {
        chosenWs = prependDeterministicGuards(officialBody, { mustKeep: v2Mk, memories: v2Mems, executionState: checkpointExecState });
        distillMode = "official-preserved";
        wmTag = OFFICIAL_PRESERVED_TAG;
      } else {
        const fb = buildFallbackWorkingSet({ mustKeep: v2Mk, memories: v2Mems, executionState: checkpointExecState, shadow, eventAt });
        chosenWs = fb.text;
      }
      if (checkpointExecState) {
        chosenWs = ensureExecutionStateMaterialized(chosenWs, checkpointExecState);
      }
      // 统一同口径（被折叠区间 price → 替换工作集 worksetTok，与 pruner.js 保持严格一致）：
      //   - beforeTokens = price（实际被折叠区间 Token 数，杜绝拿整张表面 160k 与纯工作集 756 错位对比虚高 2x 释放量）
      //   - afterTokens = worksetTok（替换后的结构化工作集 Token 数，Gate 判据②与工作台卡片读口精确一致）
      //   - retainedTailTokens = surfaceBeforeTok - price（未折叠保留尾窗 Token 数，落盘供 KV 重建折损与锯齿图精确核算）
      const worksetTok = estimateTokens(chosenWs);
      const surfaceBeforeTok = Math.max(
        price,
        Number(snap && snap.pressure && snap.pressure.pressureTokens) || shadowPriceTokens(eventAt, nodes),
      );
      const retainedTailTok = Math.max(0, surfaceBeforeTok - price);
      const beforeTok = price > 0 ? price : surfaceBeforeTok;
      const afterTok = worksetTok;
      const watermarked = watermarkLine({
        triggerSource: (snap && snap.triggerSource) || "unknown",
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        compactionId,
        tag: wmTag,
      }) + "\n" + chosenWs;
      if (typeof beforeFoldFlushFn === "function") {
        try { beforeFoldFlushFn(sid); } catch { /* fail-soft */ }
      }
      const r = applyContextRefresh(session, {
        compactionId,
        workingSet: watermarked,
        shadow,
        shadowedTokenCount: price > 0 ? price : estimateTokens(chosenWs),
        provider: DISTILL_PROVIDER,
        model: "cl-v2-official",
        focusId: null,
      });
      if (!r || !r.ok) {
        return { applied: false, reason: "apply-failed", error: r && r.error };
      }
      if (lastFoldAtBySid) boundMap(lastFoldAtBySid, sid, Date.now(), 512);
      if (v2Store) {
        try {
          const snrBefore = (snap && snap.snr && Number.isFinite(Number(snap.snr.snr)))
            ? Number(snap.snr.snr) : null;
          let snrAfter = null;
          try {
            const postNodes = Array.from((session && session.surface && session.surface.nodes) || []);
            if (postNodes.length > 0) {
              const evAtPost = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
              const mAfter = measureSpanSnr(postNodes, evAtPost);
              if (mAfter && Number.isFinite(Number(mAfter.snr))) snrAfter = Number(mAfter.snr);
            }
          } catch { /* ignore */ }
          v2Store.recordCheckpoint({
            id: compactionId,
            sessionId: sid,
            officialCompactionId: official.compactionId || null,
            triggerSource: (snap && snap.triggerSource) || "auto",
            triggerBasis: (snap && snap.triggerBasis) || "official-compaction",
            distillMode,
            status: "applied",
            shadowStartSeq: shadow.startSeq,
            shadowEndSeq: shadow.endSeq,
            shadowedCount: shadow.shadowedSeqs.length,
            beforeTokens: beforeTok,
            afterTokens: afterTok,
            retainedTailTokens: retainedTailTok,
            workingSet: chosenWs,
            snapshotPath: (snapRec && snapRec.backup) || null,
            preFoldSeq,
            rollbackKind,
            snrBefore,
            snrAfter,
            durationMs: Date.now() - t0,
          });
        } catch { /* 留痕失败不阻断换页 */ }
      }
      audit({
        session: sid, sessionPath,
        compactionId, officialCompactionId: official.compactionId || null,
        triggerSource: (snap && snap.triggerSource) || "unknown",
        triggerBasis: (snap && snap.triggerBasis) || null,
        pressure: (snap && snap.pressure) || null,
        mode: shadow.anchored ? "anchor" : "span",
        distillMode,
        shadowedCount: shadow.shadowedSeqs.length,
        preservedCount: shadow.preservedCount || 0,
        preservedSeqs: shadow.preservedSeqs || [],
        beforeTokens: beforeTok,
        afterTokens: afterTok,
        worksetTokens: worksetTok,
        foldedTokens: price,
        retainedTailTokens: retainedTailTok,
        snapshotPath: (snapRec && snapRec.backup) || null,
        preFoldSeq,
        rollbackKind,
      });
      log("distill-checkpoint applied: " + compactionId);
      return { applied: true, compactionId, shadowedCount: shadow.shadowedSeqs.length };
    } catch (e) {
      // 铁律兜底：任何异常 → 官方 checkpoint 原样保留
      return { applied: false, reason: "exception", error: String((e && e.message) || e).slice(0, 160) };
    } finally {
      activeSessions.delete(sid);
    }
  }

  /** 单次改写（决策单出口：生效记 distill-checkpoint，未生效记 distill-skip 供对账）。 */
  async function rewrite(session, event, snap = null) {
    const r = await _rewriteInner(session, event, snap);
    if (!r.applied) {
      audit({ action: "distill-skip",
              session: sessionIdOf(session),
              officialCompactionId: ((event.data || {}).source || {}).compactionId || null,
              triggerSource: (snap && snap.triggerSource) || "unknown",
              triggerBasis: (snap && snap.triggerBasis) || null,
              pressure: (snap && snap.pressure) || null,
              reason: r.reason, error: r.error || null });
    }
    return r;
  }

  /** 换页流水线（WI-139 节奏 / WI-150 G2 gate / 面板人工触发共用，唯一写回出口=applyContextRefresh）。
   * v2 模式零 Python 子进程：直读 SQLite + mustkeep + LLM 增量蒸馏，并落盘完整 workingSet 与 diff。 */

  return { rewrite };
}
