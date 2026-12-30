/**
 * store_events.js — Checkpoints, gate/recall telemetry, curation log, savings & snapshots.
 * Split from store.js (Wave D) with zero circular imports.
 */
import { getTableColumns } from "./store_maintenance.js";
import { createStoreSessions } from "./store_sessions.js";

export function createStoreEvents(ctx) {
  const {
    db, inTx, makeId, redactSecrets,
    hydrateCheckpoint, hydrateGateEvent, hydrateCuration, hydrateRecallEvent,
    bumpWriteSeq, maybeAutoMaintain, maybeTickLogMaintenance,
  } = ctx;

  function recordMemoryRecallOutcome({ hitIds = [], citedIds = [], now = Date.now() } = {}) {
    const hits = Array.isArray(hitIds) ? [...new Set(hitIds.map((x) => String(x || "").trim()).filter(Boolean))] : [];
    const cites = Array.isArray(citedIds) ? [...new Set(citedIds.map((x) => String(x || "").trim()).filter(Boolean))] : [];
    if (!hits.length && !cites.length) return { updatedHits: 0, updatedCites: 0 };
    const ts = Number(now) || Date.now();
    let updatedHits = 0;
    let updatedCites = 0;
    inTx(() => {
      if (hits.length) {
        const stmt = db.prepare("UPDATE memories SET recall_hits = recall_hits + 1, last_recalled_at = ? WHERE id = ?");
        for (const id of hits) {
          const r = stmt.run(ts, id);
          if (r && r.changes) updatedHits += 1;
        }
      }
      if (cites.length) {
        const stmt = db.prepare("UPDATE memories SET recall_cites = recall_cites + 1 WHERE id = ?");
        for (const id of cites) {
          const r = stmt.run(id);
          if (r && r.changes) updatedCites += 1;
        }
      }
    });
    if (updatedHits > 0 || updatedCites > 0) bumpWriteSeq();
    return { updatedHits, updatedCites };
  }

  function recordRecallEvent(ev) {
    const id = String((ev && ev.id) || makeId("rc"));
    const now = Number(ev && ev.createdAt) || Date.now();
    const items = Array.isArray(ev && ev.items) ? ev.items : [];
    db.prepare(
      `INSERT OR REPLACE INTO recall_events
       (id, session_id, turn, cue, candidate_count, hit_count, injected_tokens, items_json, cited, cited_count, skip_reason, check_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      String((ev && ev.sessionId) || "unknown"),
      ev && ev.turn != null ? Number(ev.turn) : null,
      redactSecrets(String((ev && ev.cue) || "")).slice(0, 300),
      Number(ev && ev.candidateCount) || 0,
      Number(ev && ev.hitCount) || 0,
      Number(ev && ev.injectedTokens) || 0,
      JSON.stringify(items),
      ev && ev.cited ? 1 : 0,
      Number(ev && ev.citedCount) || 0,
      (ev && ev.skipReason) || null,
      Number(ev && ev.checkMs) || 0,
      now,
    );
    if ((Number(ev && ev.hitCount) || 0) > 0 && items.length > 0) {
      recordMemoryRecallOutcome({ hitIds: items.map((x) => x && x.id).filter(Boolean), now });
    }
    bumpWriteSeq();
    maybeTickLogMaintenance();
    return hydrateRecallEvent(db.prepare("SELECT * FROM recall_events WHERE id = ?").get(id));
  }

  function markRecallCited(id, citedCount = 1, citedIds = null) {
    const n = Math.max(0, Number(citedCount) || 0);
    db.prepare("UPDATE recall_events SET cited = ?, cited_count = ? WHERE id = ?")
      .run(n > 0 ? 1 : 0, n, String(id || ""));
    if (Array.isArray(citedIds) && citedIds.length > 0) {
      recordMemoryRecallOutcome({ citedIds });
    }
    bumpWriteSeq();
  }

  function listRecallEvents(filter = {}) {
    const conds = [];
    const params = [];
    if (filter.sessionId) { conds.push("session_id = ?"); params.push(String(filter.sessionId)); }
    if (filter.injectedOnly) { conds.push("hit_count > 0"); }
    if (Number.isFinite(Number(filter.sinceMs)) && Number(filter.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(filter.sinceMs)); }
    if (Number.isFinite(Number(filter.untilMs)) && Number(filter.untilMs) > 0) { conds.push("created_at <= ?"); params.push(Number(filter.untilMs)); }
    if (Number.isFinite(Number(filter.beforeTs)) && Number(filter.beforeTs) > 0) {
      conds.push(filter.beforeTsInclusive ? "created_at <= ?" : "created_at < ?");
      params.push(Number(filter.beforeTs));
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(1000, Number(filter.limit) || 50));
    return db.prepare(`SELECT * FROM recall_events ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, lim).map(hydrateRecallEvent);
  }

  function normalizeSidArg(arg) {
    if (arg == null) return null;
    if (typeof arg === "object") {
      const s = String(arg.sessionId || "").trim();
      return s || null;
    }
    const s = String(arg).trim();
    return s || null;
  }

  function getRecallSummary(sessionId = null) {
    const sid = normalizeSidArg(sessionId);
    const where = sid ? "WHERE session_id = ?" : "";
    const params = sid ? [sid] : [];
    const r = db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN hit_count > 0 THEN 1 ELSE 0 END) AS injected,
              SUM(hit_count) AS total_hits,
              SUM(CASE WHEN hit_count > 0 AND cited = 1 THEN 1 ELSE 0 END) AS cited_events,
              SUM(injected_tokens) AS total_tokens,
              AVG(check_ms) AS avg_ms
       FROM recall_events ${where}`
    ).get(...params);
    const injected = Number(r && r.injected) || 0;
    const totalHits = Number(r && r.total_hits) || 0;
    const citedEvents = Number(r && r.cited_events) || 0;
    return {
      totalChecks: Number(r && r.total) || 0,
      injectedCount: injected,
      totalHits,
      citedEvents,
      citationRate: injected > 0 ? Number((citedEvents / injected).toFixed(4)) : null,
      totalInjectedTokens: Number(r && r.total_tokens) || 0,
      avgMs: Math.round((Number(r && r.avg_ms) || 0) * 100) / 100,
    };
  }


  function recordCheckpoint(rec) {
    const id = String((rec && rec.id) || makeId("ck"));
    const now = Number(rec && rec.createdAt) || Date.now();
    const snrBefore = rec && rec.snrBefore != null && Number.isFinite(Number(rec.snrBefore))
      ? Number(Number(rec.snrBefore).toFixed(4)) : null;
    const snrAfter = rec && rec.snrAfter != null && Number.isFinite(Number(rec.snrAfter))
      ? Number(Number(rec.snrAfter).toFixed(4)) : null;
    const pressureRatioBefore = rec && rec.pressureRatioBefore != null && Number.isFinite(Number(rec.pressureRatioBefore))
      ? Number(Number(rec.pressureRatioBefore).toFixed(4)) : null;
    const reReadMisses = Math.max(0, Math.round(Number(rec && rec.reReadMisses) || 0));
    const reReadTargetsJson = Array.isArray(rec && rec.reReadTargets) && rec.reReadTargets.length > 0
      ? JSON.stringify(rec.reReadTargets.slice(0, 64))
      : (rec && typeof rec.reReadTargetsJson === "string" && rec.reReadTargetsJson.length > 0 ? rec.reReadTargetsJson : null);
    const llmInputTokens = Math.max(0, Math.round(Number(rec && rec.llmInputTokens) || 0));
    const llmOutputTokens = Math.max(0, Math.round(Number(rec && rec.llmOutputTokens) || 0));
    const llmCachedTokens = Math.min(llmInputTokens, Math.max(0, Math.round(Number(rec && rec.llmCachedTokens) || 0)));
    const usageSource = (rec && rec.usageSource) ? String(rec.usageSource) : null;
    const memoriesSnapshotJson = (rec && typeof rec.memoriesSnapshotJson === "string" && rec.memoriesSnapshotJson.length > 0)
      ? rec.memoriesSnapshotJson : null;
    const preFoldSeq = (rec && rec.preFoldSeq != null && Number.isFinite(Number(rec.preFoldSeq)))
      ? Math.round(Number(rec.preFoldSeq)) : null;
    const rollbackKind = (rec && rec.rollbackKind) ? String(rec.rollbackKind) : null;
    const retainedTailTokens = Math.max(0, Math.round(Number(rec && rec.retainedTailTokens) || 0));
    db.prepare(
      `INSERT OR REPLACE INTO checkpoints
       (id, session_id, official_compaction_id, trigger_source, trigger_basis, distill_mode,
        provider, model, reasoning_effort, status, skip_reason, shadow_start_seq, shadow_end_seq,
        shadowed_count, before_tokens, after_tokens, retained_tail_tokens, working_set, diff_json, snapshot_path,
        duration_ms, snr_before, snr_after, pressure_ratio_before, re_read_misses, re_read_targets_json,
        llm_input_tokens, llm_output_tokens, llm_cached_tokens, usage_source, memories_snapshot_json,
        pre_fold_seq, rollback_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      String(rec.sessionId || "unknown"),
      rec.officialCompactionId || null,
      String(rec.triggerSource || "unknown"),
      rec.triggerBasis || null,
      String(rec.distillMode || "rules"),
      rec.provider || null,
      rec.model || null,
      rec.reasoningEffort || null,
      String(rec.status || "applied"),
      rec.skipReason || null,
      rec.shadowStartSeq != null ? Number(rec.shadowStartSeq) : null,
      rec.shadowEndSeq != null ? Number(rec.shadowEndSeq) : null,
      Number(rec.shadowedCount) || 0,
      Number(rec.beforeTokens) || 0,
      Number(rec.afterTokens) || 0,
      retainedTailTokens,
      rec.workingSet || null,
      rec.diff ? JSON.stringify(rec.diff) : null,
      rec.snapshotPath || null,
      Number(rec.durationMs) || 0,
      snrBefore,
      snrAfter,
      pressureRatioBefore,
      reReadMisses,
      reReadTargetsJson,
      llmInputTokens,
      llmOutputTokens,
      llmCachedTokens,
      usageSource,
      memoriesSnapshotJson,
      preFoldSeq,
      rollbackKind,
      now,
    );
    bumpWriteSeq();
    maybeAutoMaintain();
    return id;
  }

  function recordReReadMiss(checkpointId, delta = 1) {
    const cid = String(checkpointId || "").trim();
    const inc = Math.max(1, Math.round(Number(delta) || 1));
    if (!cid) return null;
    const r = db.prepare("UPDATE checkpoints SET re_read_misses = re_read_misses + ? WHERE id = ?").run(inc, cid);
    if (!r || !r.changes) return null;
    const row = db.prepare("SELECT id, re_read_misses FROM checkpoints WHERE id = ?").get(cid);
    bumpWriteSeq();
    return row ? { id: row.id, reReadMisses: Number(row.re_read_misses) || 0 } : null;
  }

  function getCheckpoint(id) {
    return hydrateCheckpoint(db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(String(id || "")));
  }

  /** 返回会话最新工作集换页记录（Iter 5/8 修复：默认排除 tool-prune 轮内瘦身与 adopt-readonly 只读建基，
   *  防止 gate.js / 会话摘要把工具残留或未改写 surface 的只读建基误读为工作集换页）。 */
  function getLatestCheckpoint(sessionId, status = "applied", opts = {}) {
    const excludePrune = !(opts && opts.includePrune === true);
    const pruneClause = excludePrune ? " AND distill_mode NOT IN ('tool-prune', 'image-offload', 'adopt-readonly')" : "";
    const row = status
      ? db.prepare(`SELECT * FROM checkpoints WHERE session_id = ? AND status = ?${pruneClause} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
          .get(String(sessionId), String(status))
      : db.prepare(`SELECT * FROM checkpoints WHERE session_id = ?${pruneClause} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
          .get(String(sessionId));
    return hydrateCheckpoint(row);
  }

  function listCheckpoints(opts = {}) {
    const conds = [];
    const params = [];
    if (opts.sessionId) { conds.push("session_id = ?"); params.push(String(opts.sessionId)); }
    if (Number.isFinite(Number(opts.sinceMs)) && Number(opts.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(opts.sinceMs)); }
    if (Number.isFinite(Number(opts.untilMs)) && Number(opts.untilMs) > 0) { conds.push("created_at <= ?"); params.push(Number(opts.untilMs)); }
    if (Number.isFinite(Number(opts.beforeTs)) && Number(opts.beforeTs) > 0) {
      conds.push(opts.beforeTsInclusive ? "created_at <= ?" : "created_at < ?");
      params.push(Number(opts.beforeTs));
    }
    if (opts.onlyAnomaly) {
      conds.push("(status = 'rolled_back' OR (status = 'skipped' AND (skip_reason LIKE '%fail%' OR skip_reason LIKE '%error%' OR skip_reason LIKE '%timeout%')))");
    } else if (opts.hideNoise) {
      conds.push("status != 'skipped'");
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(1000, Number(opts.limit) || 50));
    const rows = db.prepare(`SELECT * FROM checkpoints ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, lim);
    return rows.map(hydrateCheckpoint);
  }

  function getLatestCheckpointMeta(sessionId, status = "applied", opts = {}) {
    const excludePrune = !(opts && opts.includePrune === true);
    const pruneClause = excludePrune ? " AND distill_mode NOT IN ('tool-prune', 'image-offload', 'adopt-readonly')" : "";
    const cols = getTableColumns(db, "checkpoints");
    const colOr = (name, fb) => (cols.size === 0 || cols.has(name)) ? name : `${fb} AS ${name}`;
    const sql = `SELECT id, session_id, trigger_source, trigger_basis, distill_mode, status,
                        shadow_start_seq, shadow_end_seq, shadowed_count,
                        before_tokens, after_tokens, ${colOr("retained_tail_tokens", "0")},
                        ${colOr("snr_before", "NULL")}, ${colOr("snr_after", "NULL")},
                        ${colOr("pressure_ratio_before", "NULL")}, duration_ms, created_at
                 FROM checkpoints`;
    const row = status
      ? db.prepare(`${sql} WHERE session_id = ? AND status = ?${pruneClause} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
          .get(String(sessionId), String(status))
      : db.prepare(`${sql} WHERE session_id = ?${pruneClause} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
          .get(String(sessionId));
    if (!row) return null;
    return {
      id: row.id,
      sessionId: row.session_id,
      triggerSource: row.trigger_source || null,
      triggerBasis: row.trigger_basis || null,
      distillMode: row.distill_mode || null,
      status: row.status || null,
      shadowStartSeq: row.shadow_start_seq != null ? Number(row.shadow_start_seq) : null,
      shadowEndSeq: row.shadow_end_seq != null ? Number(row.shadow_end_seq) : null,
      shadowedCount: Number(row.shadowed_count) || 0,
      beforeTokens: Number(row.before_tokens) || 0,
      afterTokens: Number(row.after_tokens) || 0,
      retainedTailTokens: Math.max(0, Number(row.retained_tail_tokens) || 0),
      snrBefore: row.snr_before != null && Number.isFinite(Number(row.snr_before)) ? Number(row.snr_before) : null,
      snrAfter: row.snr_after != null && Number.isFinite(Number(row.snr_after)) ? Number(row.snr_after) : null,
      pressureRatioBefore: row.pressure_ratio_before != null && Number.isFinite(Number(row.pressure_ratio_before)) ? Number(row.pressure_ratio_before) : null,
      durationMs: Number(row.duration_ms) || 0,
      createdAt: Number(row.created_at) || 0,
    };
  }

  function listRecentCheckpointSummaries(opts = {}) {
    const conds = [];
    const params = [];
    if (opts.sessionId) { conds.push("session_id = ?"); params.push(String(opts.sessionId)); }
    if (Number.isFinite(Number(opts.sinceMs)) && Number(opts.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(opts.sinceMs)); }
    if (opts.status) { conds.push("status = ?"); params.push(String(opts.status)); }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(1000, Number(opts.limit) || 200));
    const cols = getTableColumns(db, "checkpoints");
    const colOr = (name, fb) => (cols.size === 0 || cols.has(name)) ? name : `${fb} AS ${name}`;
    return db.prepare(
      `SELECT id, session_id, trigger_source, distill_mode, status,
              before_tokens, after_tokens, ${colOr("retained_tail_tokens", "0")},
              ${colOr("pressure_ratio_before", "NULL")}, created_at
       FROM checkpoints ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).all(...params, lim).map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      triggerSource: row.trigger_source || null,
      distillMode: row.distill_mode || null,
      status: row.status || null,
      beforeTokens: Number(row.before_tokens) || 0,
      afterTokens: Number(row.after_tokens) || 0,
      retainedTailTokens: Math.max(0, Number(row.retained_tail_tokens) || 0),
      pressureRatioBefore: row.pressure_ratio_before != null && Number.isFinite(Number(row.pressure_ratio_before)) ? Number(row.pressure_ratio_before) : null,
      createdAt: Number(row.created_at) || 0,
    }));
  }

  function markCheckpointStatus(id, status) {
    db.prepare("UPDATE checkpoints SET status = ? WHERE id = ?").run(String(status), String(id));
    bumpWriteSeq();
  }

  function recordGateEvent(ev) {
    const now = Number(ev && ev.createdAt) || Date.now();
    db.prepare(
      `INSERT INTO gate_events
       (session_id, turn, step, verdict, count, reasons_json, criteria_json, readings_json, check_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      String((ev && ev.sessionId) || "unknown"),
      ev && ev.turn != null ? Number(ev.turn) : null,
      ev && ev.step != null ? Number(ev.step) : null,
      String((ev && ev.verdict) || "optimal"),
      Number(ev && ev.count) || 1,
      JSON.stringify((ev && ev.reasons) || []),
      JSON.stringify((ev && ev.criteria) || {}),
      JSON.stringify((ev && ev.readings) || {}),
      Number(ev && ev.checkMs) || 0,
      now,
    );
    bumpWriteSeq();
    maybeTickLogMaintenance();
  }

  function listGateEvents(opts = {}) {
    const conds = [];
    const params = [];
    if (opts.sessionId) { conds.push("session_id = ?"); params.push(String(opts.sessionId)); }
    if (Number.isFinite(Number(opts.sinceMs)) && Number(opts.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(opts.sinceMs)); }
    if (Number.isFinite(Number(opts.untilMs)) && Number(opts.untilMs) > 0) { conds.push("created_at <= ?"); params.push(Number(opts.untilMs)); }
    if (Number.isFinite(Number(opts.beforeTs)) && Number(opts.beforeTs) > 0) {
      conds.push(opts.beforeTsInclusive ? "created_at <= ?" : "created_at < ?");
      params.push(Number(opts.beforeTs));
    }
    if (opts.onlyAnomaly || opts.hideNoise) {
      conds.push("verdict NOT IN ('optimal', 'optimal_agg')");
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(1000, Number(opts.limit) || 50));
    const rows = db.prepare(`SELECT * FROM gate_events ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, lim);
    return rows.map(hydrateGateEvent);
  }

  function getGateSummary(sessionId = null) {
    const sid = normalizeSidArg(sessionId);
    const sql = sid
      ? `SELECT verdict, SUM(count) AS total, AVG(check_ms) AS avg_ms, MAX(created_at) AS last_at
         FROM gate_events WHERE session_id = ? GROUP BY verdict`
      : `SELECT verdict, SUM(count) AS total, AVG(check_ms) AS avg_ms, MAX(created_at) AS last_at
         FROM gate_events GROUP BY verdict`;
    const rows = sid ? db.prepare(sql).all(sid) : db.prepare(sql).all();
    const out = { checks: 0, optimal: 0, suboptimal: 0, timeouts: 0, avgMs: 0, lastAt: 0 };
    let weightedMs = 0;
    for (const r of rows) {
      const n = Number(r.total) || 0;
      const ms = Number(r.avg_ms) || 0;
      if (r.verdict === "optimal" || r.verdict === "optimal_agg") {
        out.optimal += n; out.checks += n; weightedMs += n * ms;
      } else if (r.verdict === "suboptimal") {
        out.suboptimal += n; out.checks += n; weightedMs += n * ms;
      } else if (r.verdict === "timeout") {
        out.timeouts += n; out.checks += n; weightedMs += n * ms;
      }
      out.lastAt = Math.max(out.lastAt, Number(r.last_at) || 0);
    }
    out.avgMs = out.checks ? Math.round((weightedMs / out.checks) * 100) / 100 : 0;
    return out;
  }

  function listCurationLog(opts = {}) {
    const conds = [];
    const params = [];
    if (opts.sessionId) { conds.push("session_id = ?"); params.push(String(opts.sessionId)); }
    if (Number.isFinite(Number(opts.sinceMs)) && Number(opts.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(opts.sinceMs)); }
    if (Number.isFinite(Number(opts.untilMs)) && Number(opts.untilMs) > 0) { conds.push("created_at <= ?"); params.push(Number(opts.untilMs)); }
    if (Number.isFinite(Number(opts.beforeTs)) && Number(opts.beforeTs) > 0) {
      conds.push(opts.beforeTsInclusive ? "created_at <= ?" : "created_at < ?");
      params.push(Number(opts.beforeTs));
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(200, Number(opts.limit) || 50));
    const rows = db.prepare(`SELECT * FROM curation_log ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, lim);
    return rows.map(hydrateCuration);
  }

  return {
    recordMemoryRecallOutcome,
    recordRecallEvent,
    markRecallCited,
    listRecallEvents,
    getRecallSummary,
    recordCheckpoint,
    recordReReadMiss,
    getCheckpoint,
    getLatestCheckpoint,
    getLatestCheckpointMeta,
    listRecentCheckpointSummaries,
    listCheckpoints,
    markCheckpointStatus,
    recordGateEvent,
    listGateEvents,
    getGateSummary,
    listCurationLog,
    ...createStoreSessions(ctx),
  };
}
