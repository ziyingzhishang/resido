/** store_maintenance.js — Bounded SQLite retention, WAL truncation, and incremental vacuum helpers. */
import fs from "node:fs";

export function createStoreMaintenance({ db, dbPath, inTx, retentionConfig }) {
  const DEFAULT_RETENTION_CONFIG = retentionConfig;

  let _writeCounter = 0;
  let _logEventCounter = 0;
  let _lastMaintainAt = Date.now();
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

  /** 周期性自动维护（每 150 次写入或每 30 分钟执行一次保留期清理 + WAL 截断，fail-soft）。 */
  function maybeAutoMaintain(force = false) {
    _writeCounter += 1;
    const now = Date.now();
    if (!force && _writeCounter < AUTO_MAINTAIN_WRITES && (now - _lastMaintainAt) < AUTO_MAINTAIN_MS) {
      return { ran: false };
    }
    _writeCounter = 0;
    _lastMaintainAt = now;
    try {
      pruneRetention();
      const wal = walCheckpoint("TRUNCATE");
      return { ran: true, wal };
    } catch {
      return { ran: false };
    }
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

  /** 安全清理冗余观测噪声（删守门正常心跳、3 天前旧版超时记录与换页纯跳过记录，绝不动活跃记忆/有效换页快照/撤销链）。 */
  function pruneNoiseLogs() {
    const cutoff3d = Date.now() - DEFAULT_RETENTION_CONFIG.skippedCheckpointMaxAgeDays * 24 * 3600 * 1000;
    let deletedGate = 0;
    let deletedLegacyTimeout = 0;
    let deletedSkippedCk = 0;
    inTx(() => {
      const r1 = db.prepare("DELETE FROM gate_events WHERE verdict IN ('optimal', 'optimal_agg')").run();
      const rTo = db.prepare("DELETE FROM gate_events WHERE verdict = 'timeout' AND created_at < ?").run(cutoff3d);
      const r2 = db.prepare("DELETE FROM checkpoints WHERE status = 'skipped'").run();
      deletedLegacyTimeout = Number(rTo && rTo.changes) || 0;
      deletedGate = (Number(r1 && r1.changes) || 0) + deletedLegacyTimeout;
      deletedSkippedCk = Number(r2 && r2.changes) || 0;
    });
    return { deletedGate, deletedLegacyTimeout, deletedSkippedCk, totalDeleted: deletedGate + deletedSkippedCk };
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
      deletedCurationLog: 0,
      incrementalVacuumRan: false,
    };

    inTx(() => {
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
               ORDER BY survival_count DESC, recall_cites DESC, updated_at DESC, id DESC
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
    });

    // 8) 非阻塞增量物理页回收（仅在 auto_vacuum = INCREMENTAL (2) 时生效，零卡顿）
    if (incPages > 0) {
      try {
        const av = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
        if (av === 2) {
          db.exec(`PRAGMA incremental_vacuum(${incPages});`);
          summary.incrementalVacuumRan = true;
        }
      } catch { /* ignore */ }
    }
    return summary;
  }

  /** 将存量旧库一次性升级为 auto_vacuum=INCREMENTAL 并紧缩物理磁盘页 + 截断 WAL（用于人工维护或冷启紧缩）。 */
  function compactDatabase() {
    if (dbPath === ":memory:") return { ok: true, skipped: "memory", autoVacuum: 2, beforeBytes: 0, afterBytes: 0 };
    let beforeBytes = 0;
    try { beforeBytes = fs.statSync(dbPath).size; } catch { /* ignore */ }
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
      try { afterBytes = fs.statSync(dbPath).size; } catch { /* ignore */ }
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
    compactDatabase,
  };
}
