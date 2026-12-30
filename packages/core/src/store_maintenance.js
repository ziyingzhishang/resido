/** store_maintenance.js — Bounded SQLite retention, WAL truncation, and incremental vacuum helpers. */
import fs from "node:fs";

export function isPruneCheckpoint(triggerSource, distillMode) {
  return triggerSource === "intra-turn-prune"
    || distillMode === "tool-prune"
    || distillMode === "image-offload";
}

export function isReadOnlyAdopt(distillMode) {
  return distillMode === "adopt-readonly";
}

export function getTableColumns(db, tableName) {
  const safe = String(tableName || "").replace(/[^a-zA-Z0-9_]/g, "");
  if (!safe) return new Set();
  try {
    const rows = db.prepare(`PRAGMA table_info(${safe});`).all();
    return new Set(rows.map((r) => String(r && r.name || "")).filter(Boolean));
  } catch {
    return new Set();
  }
}

export function createStoreMaintenance({ db, dbPath, inTx, retentionConfig, isClosed = () => false, onMutate = null }) {
  const DEFAULT_RETENTION_CONFIG = retentionConfig;

  let _writeCounter = 0;
  let _logEventCounter = 0;
  let _lastMaintainAt = Date.now();
  let _maintainPending = false;
  const AUTO_MAINTAIN_WRITES = 150;
  const AUTO_MAINTAIN_LOG_EVENTS = 500;
  const AUTO_MAINTAIN_MS = 30 * 60 * 1000;

  /** 非换页高频事件（gate_events / recall_events）低频触发维护检查，防止永不换页的长会话日志无界膨胀。 */
  function maybeTickLogMaintenance() {
    _logEventCounter += 1;
    if (_logEventCounter >= AUTO_MAINTAIN_LOG_EVENTS) {
      _logEventCounter = 0;
      maybeAutoMaintain(false);
    }
  }

  /** 主动压缩 WAL 到主库文件（防止长驻进程下 ledger.db-wal 持续膨胀至主库数十倍）。 */
  function walCheckpoint(mode = "TRUNCATE") {
    if (isClosed()) return { ok: false, skipped: "closed" };
    if (dbPath === ":memory:") return { ok: true, skipped: "memory" };
    const safeMode = ["PASSIVE", "FULL", "RESTART", "TRUNCATE"].includes(String(mode).toUpperCase())
      ? String(mode).toUpperCase() : "TRUNCATE";
    try {
      const row = db.prepare(`PRAGMA wal_checkpoint(${safeMode});`).get();
      return { ok: true, mode: safeMode, result: row || null };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  }

  /** 周期性自动维护：热路径（force=false）延后至 setImmediate 并用非阻塞 PASSIVE，绝不卡死主事件循环 5s。 */
  function maybeAutoMaintain(force = false) {
    if (isClosed()) return { ran: false };
    _writeCounter += 1;
    const now = Date.now();
    if (!force && _writeCounter < AUTO_MAINTAIN_WRITES && (now - _lastMaintainAt) < AUTO_MAINTAIN_MS) {
      return { ran: false };
    }
    _writeCounter = 0;
    _lastMaintainAt = now;
    if (force) {
      try {
        pruneRetention();
        const wal = walCheckpoint("TRUNCATE");
        if (typeof onMutate === "function") onMutate();
        return { ran: true, wal };
      } catch {
        return { ran: false };
      }
    }
    if (_maintainPending) return { ran: false, scheduled: true };
    _maintainPending = true;
    const timer = setImmediate(() => {
      _maintainPending = false;
      if (isClosed()) return;
      try {
        pruneRetention();
        walCheckpoint("PASSIVE");
        if (typeof onMutate === "function") onMutate();
      } catch (_err) { /* 后台维护 fail-soft */ void _err; }
    });
    timer.unref?.();
    return { ran: false, scheduled: true };
  }

  /** 预览两类安全清理的可回收条数（只读，绝不触碰活跃记忆、有效换页基线或撤销链）。 */
  function previewMaintenance() {
    const DAY = 24 * 3600 * 1000;
    const cutoffGate = Date.now() - DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays * DAY;
    const cutoffRecall = Date.now() - DEFAULT_RETENTION_CONFIG.recallLogMaxAgeDays * DAY;
    const cutoff3d = Date.now() - DEFAULT_RETENTION_CONFIG.skippedCheckpointMaxAgeDays * DAY;
    const expGate = Number(db.prepare("SELECT COUNT(*) AS n FROM gate_events WHERE created_at < ?").get(cutoffGate).n) || 0;
    const expRecall = Number(db.prepare("SELECT COUNT(*) AS n FROM recall_events WHERE created_at < ?").get(cutoffRecall).n) || 0;
    const noiseGateOptimal = Number(db.prepare("SELECT COUNT(*) AS n FROM gate_events WHERE verdict IN ('optimal', 'optimal_agg')").get().n) || 0;
    const noiseLegacyTimeout = Number(db.prepare("SELECT COUNT(*) AS n FROM gate_events WHERE verdict = 'timeout' AND created_at < ?").get(cutoff3d).n) || 0;
    const noiseGate = noiseGateOptimal + noiseLegacyTimeout;
    const noiseSkipCk = Number(db.prepare("SELECT COUNT(*) AS n FROM checkpoints WHERE status = 'skipped'").get().n) || 0;
    return {
      expiredTotal: expGate + expRecall,
      expiredGate: expGate,
      expiredRecall: expRecall,
      noiseTotal: noiseGate + noiseSkipCk,
      noiseGate,
      noiseLegacyTimeout,
      noiseSkippedCheckpoints: noiseSkipCk,
    };
  }

  /**
   * Exact additive accounting before deleting a concrete list of `gate_events` rows:
   * increments `checkpoints.observed_steps` ONLY by the step counts of the rows actually being deleted.
   * Skips immediately when 0 rows match the delete predicate (avoids N+1 scans).
   */
  function addDeletedGateStepsToCheckpoints(rowsToDelete, nowMs = Date.now()) {
    if (!Array.isArray(rowsToDelete) || rowsToDelete.length === 0) return 0;
    const MIN_MS = 60 * 1000;
    const bySession = new Map();
    for (const r of rowsToDelete) {
      const sid = r && r.session_id ? String(r.session_id) : "";
      if (!sid) continue;
      let arr = bySession.get(sid);
      if (!arr) { arr = []; bySession.set(sid, arr); }
      arr.push({ ts: Number(r.created_at) || 0, count: Math.max(1, Number(r.count) || 1) });
    }
    if (!bySession.size) return 0;

    const selCk = db.prepare(
      `SELECT id, trigger_source, distill_mode, created_at
       FROM checkpoints WHERE session_id = ? AND status = 'applied'
       ORDER BY created_at ASC, rowid ASC`
    );
    const addCk = db.prepare(
      "UPDATE checkpoints SET observed_steps = COALESCE(observed_steps, 0) + ? WHERE id = ?"
    );
    let updated = 0;
    for (const [sid, ticks] of bySession.entries()) {
      const cks = selCk.all(sid);
      if (!cks.length) continue;
      ticks.sort((a, b) => a.ts - b.ts);
      const pageTsList = [];
      for (const c of cks) {
        if (!isPruneCheckpoint(c.trigger_source, c.distill_mode) && !isReadOnlyAdopt(c.distill_mode)) {
          pageTsList.push(Number(c.created_at) || 0);
        }
      }
      let pagePtr = 0;
      for (const c of cks) {
        if (isReadOnlyAdopt(c.distill_mode)) continue;
        const ts = Number(c.created_at) || 0;
        const isPrune = isPruneCheckpoint(c.trigger_source, c.distill_mode);
        while (pagePtr < pageTsList.length && pageTsList[pagePtr] <= ts) pagePtr += 1;
        const nextPageTs = pagePtr < pageTsList.length ? pageTsList[pagePtr] : nowMs;
        const endTs = isPrune ? Math.min(nextPageTs, ts + 30 * MIN_MS) : nextPageTs;
        if (endTs <= ts) continue;
        let lo = 0, hi = ticks.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (ticks[mid].ts <= ts) lo = mid + 1;
          else hi = mid;
        }
        let sum = 0;
        for (let i = lo; i < ticks.length && ticks[i].ts <= endTs; i++) sum += ticks[i].count;
        if (sum > 0) {
          addCk.run(sum, c.id);
          updated += 1;
        }
      }
    }
    return updated;
  }

  /** 安全清理冗余观测噪声（删守门正常心跳、3 天前旧版超时记录与换页纯跳过记录，并标准化历史脏 model 字符串，绝不动活跃记忆/有效换页快照/撤销链）。 */
  function pruneNoiseLogs() {
    const nowMs = Date.now();
    const cutoff3d = nowMs - DEFAULT_RETENTION_CONFIG.skippedCheckpointMaxAgeDays * 24 * 3600 * 1000;
    let deletedGate = 0;
    let deletedLegacyTimeout = 0;
    let deletedSkippedCk = 0;
    let sanitizedKvDeferModels = 0;
    inTx(() => {
      const toDelete = db.prepare(
        "SELECT session_id, count, created_at FROM gate_events WHERE verdict IN ('optimal', 'optimal_agg') OR (verdict = 'timeout' AND created_at < ?)"
      ).all(cutoff3d);
      if (toDelete.length > 0) {
        addDeletedGateStepsToCheckpoints(toDelete, nowMs);
      }
      const r1 = db.prepare("DELETE FROM gate_events WHERE verdict IN ('optimal', 'optimal_agg')").run();
      const rTo = db.prepare("DELETE FROM gate_events WHERE verdict = 'timeout' AND created_at < ?").run(cutoff3d);
      const r2 = db.prepare("DELETE FROM checkpoints WHERE status = 'skipped'").run();
      try {
        const rKv = db.prepare("UPDATE kv_defer_events SET model = NULL WHERE model = '[object Object]'").run();
        sanitizedKvDeferModels = Number(rKv && rKv.changes) || 0;
      } catch (_err) { /* kv_defer_events 懒建表，尚无时忽略 */ void _err; }
      deletedLegacyTimeout = Number(rTo && rTo.changes) || 0;
      deletedGate = (Number(r1 && r1.changes) || 0) + deletedLegacyTimeout;
      deletedSkippedCk = Number(r2 && r2.changes) || 0;
    });
    if (typeof onMutate === "function") onMutate();
    return { deletedGate, deletedLegacyTimeout, deletedSkippedCk, sanitizedKvDeferModels, totalDeleted: deletedGate + deletedSkippedCk };
  }

  /** W14-02 / W17-01: Reclaim stale/orphaned/ephemeral-archived `memory_entities` rows while keeping 100% of active & user-locked rows. */
  function pruneArchivedEntities(opts = {}) {
    const now = Number(opts && opts.now) || Date.now();
    const DAY = 24 * 3600 * 1000;
    const maxDays = Math.max(1, Number(opts && opts.maxArchivedAgeDays) || Number(DEFAULT_RETENTION_CONFIG.entityArchivedMaxAgeDays) || 14);
    const ephDays = Math.max(0.1, Number(opts && opts.ephemeralArchivedMaxAgeDays) || Number(DEFAULT_RETENTION_CONFIG.entityEphemeralArchivedMaxAgeDays) || 1);
    const cutoffOld = now - maxDays * DAY;
    const cutoffEphemeral = now - ephDays * DAY;
    const runBody = () => {
      const rOrphan = db.prepare(
        "DELETE FROM memory_entities WHERE memory_id NOT IN (SELECT id FROM memories WHERE status != 'deleted')"
      ).run();
      const rExpired = db.prepare(
        `DELETE FROM memory_entities WHERE memory_id IN (
           SELECT id FROM memories WHERE status = 'archived' AND valid_to IS NOT NULL AND TRIM(valid_to) != ''
         )`
      ).run();
      const rEph = db.prepare(
        `DELETE FROM memory_entities WHERE memory_id IN (
           SELECT id FROM memories WHERE status = 'archived' AND user_locked = 0
             AND slot IN ('progress', 'next_step') AND updated_at < ?
         )`
      ).run(cutoffEphemeral);
      const rOldArch = db.prepare(
        `DELETE FROM memory_entities WHERE memory_id IN (
           SELECT id FROM memories WHERE status = 'archived' AND user_locked = 0 AND updated_at < ?
         )`
      ).run(cutoffOld);
      const deletedOrphan = Number(rOrphan && rOrphan.changes) || 0;
      const deletedExpired = Number(rExpired && rExpired.changes) || 0;
      const deletedEphemeral = Number(rEph && rEph.changes) || 0;
      const deletedOld = Number(rOldArch && rOldArch.changes) || 0;
      return {
        deletedEntities: deletedOrphan + deletedExpired + deletedEphemeral + deletedOld,
        deletedOrphan,
        deletedExpired,
        deletedEphemeral,
        deletedOld,
      };
    };
    let counts = { deletedEntities: 0, deletedOrphan: 0, deletedExpired: 0, deletedEphemeral: 0, deletedOld: 0 };
    try {
      counts = opts && opts.inExistingTx ? runBody() : inTx(runBody);
    } catch (_err) {
      void _err;
      return { ...counts, activeEntities: 0, archivedEntities: 0 };
    }
    let activeEntities = 0;
    let archivedEntities = 0;
    try {
      activeEntities = Number(db.prepare(
        "SELECT COUNT(*) AS n FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE m.status = 'active'"
      ).get()?.n || 0);
      archivedEntities = Number(db.prepare(
        "SELECT COUNT(*) AS n FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE m.status = 'archived'"
      ).get()?.n || 0);
    } catch (_err) { void _err; }
    if (counts.deletedEntities > 0 && !opts.inExistingTx && typeof onMutate === "function") onMutate();
    return { ...counts, activeEntities, archivedEntities };
  }

  /** 四层有界滚动保留清理（防止 SQLite 单调递增无控制增长；100% 豁免 user_locked=1 人工锁定记忆）。 */
  function pruneRetention(opts = {}) {
    const cfg = { ...DEFAULT_RETENTION_CONFIG, ...(opts && typeof opts === "object" ? opts : {}) };
    const now = Number(opts && opts.now) || Date.now();
    const DAY = 24 * 3600 * 1000;
    const cutoffGate = now - Math.max(1, Number(cfg.gateLogMaxAgeDays) || DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays) * DAY;
    const cutoffRecall = now - Math.max(1, Number(cfg.recallLogMaxAgeDays) || DEFAULT_RETENTION_CONFIG.recallLogMaxAgeDays) * DAY;
    const gateMaxRows = Math.max(100, Math.round(Number(cfg.gateLogMaxRows) || DEFAULT_RETENTION_CONFIG.gateLogMaxRows));
    const recallMaxRows = Math.max(100, Math.round(Number(cfg.recallLogMaxRows) || DEFAULT_RETENTION_CONFIG.recallLogMaxRows));
    const cutoffSkipped = now - Math.max(1, Number(cfg.skippedCheckpointMaxAgeDays) || 3) * DAY;
    const cutoffMemSnap = now - Math.max(1, Number(cfg.memorySnapshotMaxAgeDays) || 7) * DAY;
    const cutoffCkBody = now - Math.max(1, Number(cfg.checkpointBodyMaxAgeDays) || 14) * DAY;
    const cutoffStale = now - Math.max(1, Number(cfg.staleSessionArchiveDays) || 30) * DAY;
    const cutoffArch = now - Math.max(1, Number(cfg.archivedMemoryMaxAgeDays) || 30) * DAY;
    const cutoffCur = now - Math.max(1, Number(cfg.curationLogMaxAgeDays) || 30) * DAY;
    const cutoff30d = now - 30 * DAY;

    const ckPerSes = Math.max(1, Math.round(Number(cfg.checkpointMaxPerSession) || 50));
    const ckTotal = Math.max(1, Math.round(Number(cfg.checkpointMaxTotal) || 1500));
    const memSnapKeep = Math.max(1, Math.round(Number(cfg.memorySnapshotKeepPerSession) || 3));
    const ckBodyKeep = Math.max(1, Math.round(Number(cfg.checkpointBodyKeepPerSession) || 10));
    const projCap = Math.max(1, Math.round(Number(cfg.projectActiveMaxPerKey) || 30));
    const archCap = Math.max(1, Math.round(Number(cfg.archivedMemoryMaxTotal) || 1500));
    const curCap = Math.max(1, Math.round(Number(cfg.curationLogMaxTotal) || 1500));
    const curMinKeep = Math.max(0, Math.round(Number(cfg.curationLogMinKeep) || 200));
    const incPages = Math.max(0, Math.round(Number(cfg.incrementalVacuumPages) || 128));

    const summary = {
      deletedSkippedCheckpoints: 0,
      deletedOverflowCheckpoints: 0,
      nulledMemorySnapshots: 0,
      nulledCheckpointBodies: 0,
      archivedStaleSessionMemories: 0,
      archivedOverflowProjectMemories: 0,
      deletedMemories: 0,
      deletedArchivedEntities: 0,
      deletedCurationLog: 0,
      incrementalVacuumRan: false,
    };

    inTx(() => {
      const toDeleteGate = db.prepare(
        "SELECT session_id, count, created_at FROM gate_events WHERE created_at < ? OR id NOT IN (SELECT id FROM gate_events ORDER BY id DESC LIMIT ?)"
      ).all(cutoffGate, gateMaxRows);
      if (toDeleteGate.length > 0) {
        addDeletedGateStepsToCheckpoints(toDeleteGate, now);
      }
      db.prepare("DELETE FROM gate_events WHERE created_at < ?").run(cutoffGate);
      db.prepare("DELETE FROM gate_events WHERE id NOT IN (SELECT id FROM gate_events ORDER BY id DESC LIMIT ?)").run(gateMaxRows);
      db.prepare("DELETE FROM recall_events WHERE created_at < ?").run(cutoffRecall);
      db.prepare("DELETE FROM recall_events WHERE rowid NOT IN (SELECT rowid FROM recall_events ORDER BY created_at DESC LIMIT ?)").run(recallMaxRows);

      // 1) curation_log 30 天衰减 + 1,500 条全局上限（保底留存最新 200 条用于撤销栈）
      const rCur = db.prepare(
        `DELETE FROM curation_log
         WHERE (created_at < ? OR id NOT IN (SELECT id FROM curation_log ORDER BY id DESC LIMIT ?))
           AND id NOT IN (SELECT id FROM curation_log ORDER BY id DESC LIMIT ?)`
      ).run(cutoffCur, curCap, curMinKeep);
      summary.deletedCurationLog = Number(rCur && rCur.changes) || 0;

      // 2) checkpoints 分级清理：skipped 3 天清理 + 单会话 50 条 + 全局 1,500 条封顶
      const rSkip = db.prepare("DELETE FROM checkpoints WHERE status = 'skipped' AND created_at < ?").run(cutoffSkipped);
      summary.deletedSkippedCheckpoints = Number(rSkip && rSkip.changes) || 0;
      const rCkSes = db.prepare(
        `DELETE FROM checkpoints WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
             FROM checkpoints
           ) WHERE rn > ?
         )`
      ).run(ckPerSes);
      const rCkGlob = db.prepare(
        `DELETE FROM checkpoints WHERE id NOT IN (
           SELECT id FROM checkpoints ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`
      ).run(ckTotal);
      summary.deletedOverflowCheckpoints = (Number(rCkSes && rCkSes.changes) || 0) + (Number(rCkGlob && rCkGlob.changes) || 0);

      // 3) checkpoints 大载荷分级置空（保留轻量 KPI 元数据）：
      //    memories_snapshot_json 仅留每会话最新 3 条且 ≤7 天；working_set/diff_json 仅留每会话最新 10 条且 ≤14 天
      const rMemSnap = db.prepare(
        `UPDATE checkpoints SET memories_snapshot_json = NULL
         WHERE memories_snapshot_json IS NOT NULL
           AND (created_at < ? OR id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
               FROM checkpoints WHERE memories_snapshot_json IS NOT NULL
             ) WHERE rn > ?
           ))`
      ).run(cutoffMemSnap, memSnapKeep);
      summary.nulledMemorySnapshots = Number(rMemSnap && rMemSnap.changes) || 0;

      const rCkBody = db.prepare(
        `UPDATE checkpoints SET working_set = NULL, diff_json = NULL
         WHERE (working_set IS NOT NULL OR diff_json IS NOT NULL)
           AND (created_at < ? OR id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
               FROM checkpoints WHERE working_set IS NOT NULL OR diff_json IS NOT NULL
             ) WHERE rn > ?
           ))`
      ).run(cutoffCkBody, ckBodyKeep);
      summary.nulledCheckpointBodies = Number(rCkBody && rCkBody.changes) || 0;

      // 4) 僵死会话非锁定 active 记忆自动转 archived（保留冷召回与 getMemory 可查性，绝不误删）
      const rStale = db.prepare(
        `UPDATE memories SET status = 'archived', updated_at = ?
         WHERE scope = 'session' AND status = 'active' AND user_locked = 0 AND updated_at < ?
           AND session_id NOT IN (
             SELECT session_id FROM memories WHERE updated_at >= ?
             UNION SELECT session_id FROM checkpoints WHERE created_at >= ?
             UNION SELECT session_id FROM session_snapshots WHERE sampled_at >= ?
           )`
      ).run(now, cutoffStale, cutoffStale, cutoffStale, cutoffStale);
      summary.archivedStaleSessionMemories = Number(rStale && rStale.changes) || 0;

      // 5) 单项目 scope='project' 非锁定活跃记忆封顶（默认 30/project_key，user_locked=1 100% 豁免）
      const rProj = db.prepare(
        `UPDATE memories SET status = 'archived', updated_at = ?
         WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (
               PARTITION BY COALESCE(project_key, '')
               ORDER BY recall_cites DESC, updated_at DESC, survival_count DESC, id DESC
             ) AS rn
             FROM memories
             WHERE scope = 'project' AND status = 'active' AND user_locked = 0
           ) WHERE rn > ?
         )`
      ).run(now, projCap);
      summary.archivedOverflowProjectMemories = Number(rProj && rProj.changes) || 0;

      // 6) 清理超 30 天已软删记忆（已显式删除）与超期溢出的非锁定归档记忆（绝不触碰活跃/归档的 user_locked=1）
      const rDel1 = db.prepare("DELETE FROM memories WHERE status = 'deleted' AND updated_at < ?").run(cutoff30d);
      const rDel2 = db.prepare(
        `DELETE FROM memories WHERE status = 'archived' AND user_locked = 0 AND updated_at < ?
         AND id NOT IN (SELECT id FROM memories WHERE status = 'archived' ORDER BY updated_at DESC LIMIT ?)`
      ).run(cutoffArch, archCap);
      summary.deletedMemories = (Number(rDel1 && rDel1.changes) || 0) + (Number(rDel2 && rDel2.changes) || 0);

      // 7) 清理超 30 天且超出 500 行的陈旧会话压力快照
      db.prepare(
        `DELETE FROM session_snapshots WHERE sampled_at < ?
         AND session_id NOT IN (SELECT session_id FROM session_snapshots ORDER BY sampled_at DESC LIMIT 500)`
      ).run(cutoff30d);

      // 7b) W14-02 / W17-01: 清理失效/超龄/瞬态归档记忆关联的 memory_entities 索引行（100% 保留活跃与 user_locked 记忆实体）
      const entRes = pruneArchivedEntities({
        now,
        maxArchivedAgeDays: Number(cfg.entityArchivedMaxAgeDays) || 14,
        ephemeralArchivedMaxAgeDays: Number(cfg.entityEphemeralArchivedMaxAgeDays) || 1,
        inExistingTx: true,
      });
      summary.deletedArchivedEntities = entRes.deletedEntities;
    });

    // 8) 非阻塞增量物理页回收（仅在 auto_vacuum = INCREMENTAL (2) 时生效，零卡顿）
    if (incPages > 0) {
      try {
        const av = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
        if (av === 2) {
          db.exec(`PRAGMA incremental_vacuum(${incPages});`);
          summary.incrementalVacuumRan = true;
        }
      } catch (_err) { /* 增量物理回收可选 */ void _err; }
    }
    if (typeof onMutate === "function") onMutate();
    return summary;
  }

  /** 将存量旧库一次性升级为 auto_vacuum=INCREMENTAL 并紧缩物理磁盘页 + 截断 WAL（用于人工维护或冷启紧缩）。 */
  function compactDatabase() {
    if (dbPath === ":memory:") return { ok: true, skipped: "memory", autoVacuum: 2, beforeBytes: 0, afterBytes: 0 };
    let beforeBytes = 0;
    try { beforeBytes = fs.statSync(dbPath).size; } catch (_err) { /* 紧缩前尺寸可选 */ void _err; }
    try {
      const avBefore = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
      if (avBefore !== 2) {
        db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
        db.exec("VACUUM;");
      } else {
        db.exec("PRAGMA incremental_vacuum;");
      }
      const wal = walCheckpoint("TRUNCATE");
      const avAfter = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
      let afterBytes = 0;
      try { afterBytes = fs.statSync(dbPath).size; } catch (_err) { /* 紧缩后尺寸可选 */ void _err; }
      if (typeof onMutate === "function") onMutate();
      return { ok: true, beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes), autoVacuum: avAfter, wal };
    } catch (e) {
      return { ok: false, beforeBytes, error: String((e && e.message) || e).slice(0, 160) };
    }
  }

  return {
    maybeTickLogMaintenance,
    walCheckpoint,
    maybeAutoMaintain,
    previewMaintenance,
    pruneNoiseLogs,
    pruneRetention,
    pruneArchivedEntities,
    compactDatabase,
  };
}
