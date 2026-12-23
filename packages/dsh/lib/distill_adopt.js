/**
 * distill_adopt.js — Day-0 read-only session adoption & checkpoint rollback.
 * Split from distill.js (Wave D) with zero circular imports.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "../core/paths.js";
import { boundSet } from "@resido/core/config";
import { distillWithLlm } from "./llm_distill.js";
import { rollbackZstdSessionToCompaction } from "./zstd_rollback.js";
import { isZstdFile, maybeAutoPrune, snapshotSession } from "./distill_storage.js";

export function createAdoptAndRollback(deps) {
  const {
    bridgeDir, config, gateStateFn, sessionGateFn, sessionFileFn, llm, llmDistillFn,
    isV2Mode, getV2Store, isDistillSwitchExplicitlyOff, isInComp, activeSessions,
    adoptedSessions, sessionIdOf, isRealUserTurnEvent, writeStatus, audit, log,
  } = deps;

  function rollbackCheckpoint(checkpointId, opts = {}) {
    const st = getV2Store();
    const cp = st.getCheckpoint(checkpointId);
    if (!cp) return { ok: false, error: "未找到换页记录: " + checkpointId };
    if (opts && opts.memoriesOnly) {
      const memoryRollback = typeof st.restoreSessionMemoriesSnapshot === "function"
        ? st.restoreSessionMemoriesSnapshot(cp.id)
        : { restored: false, reason: "unsupported" };
      if (!memoryRollback.restored) {
        return { ok: false, error: "该次换页无可用的记忆态快照: " + (memoryRollback.reason || "unknown"), memoryRollback };
      }
      st.markCheckpointStatus(cp.id, "rolled_back");
      audit({ action: "distill-rollback-memories", session: cp.sessionId, checkpointId: cp.id, memoryRollback });
      return { ok: true, method: "memories-only", checkpointId: cp.id, sessionId: cp.sessionId, restoredFrom: null, memoryRollback };
    }
    if (opts && opts.isLiveSession && !opts.force) {
      return { ok: false, code: "session-live", error: "该会话正在内存中打开，请先关闭或切换离开该会话后再回滚（避免内存态覆写磁盘快照）" };
    }
    const targetPath = sessionFileFn(cp.sessionId);
    // 路径 1：历史/显式整文件快照恢复（向后兼容）
    if (cp.snapshotPath && fs.existsSync(cp.snapshotPath)) {
      const snapRoot = path.resolve(resolveDataRoot(bridgeDir), "cl_snapshots");
      const resolvedSnap = path.resolve(cp.snapshotPath);
      if (!resolvedSnap.startsWith(snapRoot + path.sep)) {
        return { ok: false, error: "快照路径越界，拒绝回滚" };
      }
      if (!targetPath || !fs.existsSync(targetPath)) {
        return { ok: false, error: "找不到对应会话文件: " + cp.sessionId };
      }
      // 回滚前留一份当前文件安全副本，保证回滚本身也可逆
      const preBak = snapshotSession(bridgeDir, cp.sessionId + "-pre-rollback", targetPath);
      fs.copyFileSync(resolvedSnap, targetPath);
      // Phase 3D：同步原子还原 SQLite 换页前记忆态（保留换页后人工锁定项）
      const memoryRollback = typeof st.restoreSessionMemoriesSnapshot === "function"
        ? st.restoreSessionMemoriesSnapshot(cp.id)
        : { restored: false, reason: "unsupported" };
      st.markCheckpointStatus(cp.id, "rolled_back");
      audit({
        action: "distill-rollback",
        method: "snapshot-restore",
        session: cp.sessionId,
        checkpointId: cp.id,
        restoredFrom: resolvedSnap,
        preRollbackBackup: preBak && preBak.backup || null,
        memoryRollback,
      });
      return { ok: true, method: "snapshot-restore", checkpointId: cp.id, sessionId: cp.sessionId, restoredFrom: resolvedSnap, memoryRollback };
    }

    // 路径 2：默认跨平台零拷贝 Zstd 帧级回滚（仅保存极小 .tail.zstd 差分备份）
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, error: "该次换页无写前快照文件，且找不到对应会话文件: " + cp.sessionId };
    }
    if (!isZstdFile(targetPath)) {
      return { ok: false, error: "该次换页无可用的写前快照文件，且会话文件非标准 Zstd 容器" };
    }
    const tailBackupDir = path.join(resolveDataRoot(bridgeDir), "cl_snapshots", "tails");
    const zRes = rollbackZstdSessionToCompaction({
      filePath: targetPath,
      compactionId: cp.id,
      tailBackupDir,
      sessionId: cp.sessionId,
    });
    if (!zRes || !zRes.ok) {
      return {
        ok: false,
        code: (zRes && zRes.code) || "zstd-rollback-failed",
        error: (zRes && zRes.error) || "Zstd 帧级回滚失败",
      };
    }
    const memoryRollback = typeof st.restoreSessionMemoriesSnapshot === "function"
      ? st.restoreSessionMemoriesSnapshot(cp.id)
      : { restored: false, reason: "unsupported" };
    st.markCheckpointStatus(cp.id, "rolled_back");
    maybeAutoPrune(bridgeDir);
    audit({
      action: "distill-rollback",
      method: "zstd-frame-truncate",
      session: cp.sessionId,
      checkpointId: cp.id,
      truncateOffset: zRes.truncateOffset,
      removedTailBytes: zRes.removedTailBytes,
      removedFrames: zRes.removedFrames,
      splitMixedFrame: zRes.splitMixedFrame,
      tailBackupPath: zRes.tailBackupPath,
      memoryRollback,
    });
    return {
      ok: true,
      method: "zstd-frame-truncate",
      checkpointId: cp.id,
      sessionId: cp.sessionId,
      restoredFrom: null,
      tailBackupPath: zRes.tailBackupPath,
      truncateOffset: zRes.truncateOffset,
      removedTailBytes: zRes.removedTailBytes,
      removedFrames: zRes.removedFrames,
      splitMixedFrame: zRes.splitMixedFrame,
      memoryRollback,
    };
  }

  /** 将异步任务真正推迟到 defer(...)（默认 setTimeout(0)）之后再启动，同时纳入 inflight 供 drain() 等待。 */

  async function adoptExistingSession(session, opts = {}) {
    const t0 = Date.now();
    try {
      if (!session || !isV2Mode()) return { adopted: false, reason: "not-v2" };
      const sid = sessionIdOf(session);
      if (!sid) return { adopted: false, reason: "no-sid" };
      if (!opts.force && adoptedSessions.has(sid)) return { adopted: false, reason: "already-adopted" };
      if (gateStateFn(bridgeDir) !== "on") return { adopted: false, reason: "gate-off" };
      if (!opts.force && isDistillSwitchExplicitlyOff(bridgeDir)) return { adopted: false, reason: "distill-switch-off" };
      if (activeSessions.has(sid) || isInComp(sid)) return { adopted: false, reason: "busy" };

      const v2Store = getV2Store();
      if (!opts.force) {
        const existingMems = v2Store.listMemories({ sessionId: sid, status: "active", includeShared: false, limit: 1 });
        const existingCk = v2Store.getLatestCheckpoint(sid, "applied", { includePrune: false });
        if (existingMems.length > 0 || existingCk) {
          boundSet(adoptedSessions, sid, 512);
          return { adopted: false, reason: "has-baseline" };
        }
      }

      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { adopted: false, reason: "whitelist-miss" };
      }

      boundSet(adoptedSessions, sid, 512);
      const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
      let nodes = [];
      try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }

      // 轻扫历史事件流（上限 100,000 seq，仅提取历次 compaction/summary 与被官方折走的早期真人提问，O(N) <10ms）
      const priorSummaries = [];
      const histUserSeqs = [];
      const surfaceSet = new Set(nodes);
      const maxSeq = Number.isInteger(session.seq) && session.seq > 0
        ? Math.min(session.seq, 100000)
        : (nodes.length ? Math.min(nodes[nodes.length - 1] + 1, 100000) : 0);

      for (let seq = 0; seq < maxSeq; seq++) {
        const ev = eventAt(seq);
        if (!ev || !ev.type) continue;
        if (ev.type === "compaction/summary") {
          const sb = ev.data && ev.data.summary;
          const txt = Array.isArray(sb)
            ? sb.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\n").trim()
            : String(sb || "").trim();
          if (txt.length >= 20) priorSummaries.push(txt.slice(0, 2000));
        } else if (ev.type === "user/message" && !surfaceSet.has(seq) && isRealUserTurnEvent(ev)) {
          histUserSeqs.push(seq);
        }
      }

      // 组合建基输入：保留早期被官方折走的真人提问（首 5 条 + 末 5 条）+ 当前 surface 全部非 system 对话节点
      const pickedHistUsers = histUserSeqs.length <= 10
        ? histUserSeqs
        : [...histUserSeqs.slice(0, 5), ...histUserSeqs.slice(-5)];
      const convSurface = nodes.filter((seq) => {
        const ev = eventAt(seq);
        return ev && (ev.type === "user/message" || ev.type === "assistant/message" || ev.type === "tool/result");
      });
      const combinedSeqs = [...new Set([...pickedHistUsers, ...convSurface])].sort((a, b) => a - b);
      if (!combinedSeqs.length && !priorSummaries.length) {
        return { adopted: false, reason: "empty-history" };
      }

      const syntheticShadow = {
        startSeq: combinedSeqs[0] ?? 0,
        endSeq: combinedSeqs[combinedSeqs.length - 1] ?? 0,
        shadowedSeqs: combinedSeqs,
        adoptReadOnly: true,
      };
      const runLlmDistill = llmDistillFn || distillWithLlm;
      const dr = await runLlmDistill({
        llm, session, shadow: syntheticShadow, eventAt, ck: null, bridgeDir, config, deadline: null,
        existingMemories: [], lockedMemories: [],
        priorSummaries: priorSummaries.slice(-3),
        timeoutMsOverride: 35000,
      });

      if (!dr || !dr.used || !dr.parsed) {
        adoptedSessions.delete(sid); // 允许后续重试
        writeStatus(bridgeDir, {
          lastAdoption: {
            at: new Date().toISOString(),
            session: sid,
            status: "skip",
            reason: (dr && dr.reason) || "llm-unused",
          },
        });
        return { adopted: false, reason: (dr && dr.reason) || "llm-unused" };
      }

      // Post-await concurrency guard: if a normal distill landed while LLM was running, skip adopting.
      try {
        const nowLatest = v2Store.getLatestCheckpoint(sid, "applied");
        const nowMems = v2Store.listMemories({ sessionId: sid, status: "active", includeShared: false, limit: 1 });
        if (nowLatest || (nowMems && nowMems.length > 0)) {
          boundSet(adoptedSessions, sid, 512);
          return { adopted: false, reason: "has-baseline" };
        }
      } catch (e) {
        log(`day0-adopt post-await recheck skipped: ${String((e && e.message) || e).slice(0, 80)}`);
      }

      const adoptId = "adopt-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
      const adoptCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const applied = v2Store.applyDistilledSlots(sid, dr.parsed, {
        checkpointId: adoptId,
        projectKey: adoptCwd,
        sourceSeqs: (dr.sourceSeqs && dr.sourceSeqs.length) ? dr.sourceSeqs : combinedSeqs.slice(-12),
        origin: "adopted",
        archiveMissing: false,
        bumpSurvival: false,
        autoPromote: false,
      });
      v2Store.recordCheckpoint({
        id: adoptId,
        sessionId: sid,
        triggerSource: "day0-adopt",
        triggerBasis: `adopt:histUsers=${histUserSeqs.length},priorSummaries=${priorSummaries.length},surf=${convSurface.length}`,
        distillMode: "adopt-readonly",
        provider: dr.provider || null,
        model: dr.model || null,
        reasoningEffort: dr.reasoningEffort ?? null,
        llmInputTokens: (dr.usage && dr.usage.inputTokens) || 0,
        llmOutputTokens: (dr.usage && dr.usage.outputTokens) || 0,
        llmCachedTokens: (dr.usage && dr.usage.cachedInputTokens) || 0,
        usageSource: (dr.usage && dr.usage.source) || null,
        status: "adopted",
        shadowStartSeq: syntheticShadow.startSeq,
        shadowEndSeq: syntheticShadow.endSeq,
        shadowedCount: combinedSeqs.length,
        beforeTokens: 0,
        afterTokens: 0,
        workingSet: dr.workingSet || "",
        diff: applied.diff,
        durationMs: Date.now() - t0,
      });
      writeStatus(bridgeDir, {
        lastAdoption: {
          at: new Date().toISOString(),
          session: sid,
          status: "adopted",
          memoriesAdded: (applied.diff && applied.diff.added && applied.diff.added.length) || 0,
          priorSummaries: priorSummaries.length,
          histUsers: histUserSeqs.length,
          ms: Date.now() - t0,
        },
      });
      log(`day0-adopt ready (readonly): sid=${sid.slice(0, 12)} memories=${(applied.diff && applied.diff.added && applied.diff.added.length) || 0} (${Date.now() - t0}ms)`);
      return {
        adopted: true,
        adoptId,
        memoriesCount: (applied.memories && applied.memories.length) || 0,
        diff: applied.diff,
        priorSummariesCount: priorSummaries.length,
        histUsersCount: histUserSeqs.length,
      };
    } catch (e) {
      adoptedSessions.delete(sid);
      return { adopted: false, reason: "error", error: String((e && e.message) || e).slice(0, 120) };
    }
  }

  /** session/event 观察入口（生产注册于 index.js，须传 {global:true} 绕过 Scoped 作用域过滤）。
   * 候选（官方 compact-checkpoint）无论开关都写 distill_status.json 自证计数；开关开才走改写。 */

  return { adoptExistingSession, rollbackCheckpoint };
}
