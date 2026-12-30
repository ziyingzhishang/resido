/**
 * store_sessions.js — Session savings pagination, summaries, DB stats, snapshots & fine-pulse inputs.
 * Split from store_events.js (Wave 16A) with zero circular imports.
 */
import fs from "node:fs";
import { computeMultiTurnEventRoi } from "./tokens.js";
import { DEFAULT_CONTEXT_WINDOW } from "./snr.js";
import { isPruneCheckpoint, isReadOnlyAdopt, getTableColumns } from "./store_maintenance.js";

export function createStoreSessions(ctx) {
  const {
    db, dbPath, getMeta, parseJsonSafe, bumpWriteSeq, DEFAULT_RETENTION_CONFIG,
  } = ctx;

  /** 单会话全周期多轮节约账单游标分页（不截断、不查总条数，与 getCockpitAnalytics ROI 核算口径 1:1 同源）。 */
  function listSessionSavingsEvents(opts = {}) {
    const sid = opts.sessionId ? String(opts.sessionId).trim() : "";
    if (!sid) return { events: [], hasMore: false, nextBeforeTs: null, nextBeforeId: "" };
    const lim = Math.max(1, Math.min(200, Number(opts.limit) || 30));
    const beforeTs = Number(opts.beforeTs) > 0 ? Number(opts.beforeTs) : 0;
    const beforeId = String(opts.beforeId || "").trim();
    const now = Number(opts.now) || Date.now();
    const MIN_MS = 60 * 1000;
    const DAY_MS = 24 * 3600 * 1000;

    const ckCols = getTableColumns(db, "checkpoints");
    const colOr = (name, fb) => (ckCols.size === 0 || ckCols.has(name)) ? name : `${fb} AS ${name}`;
    const ckRows = db.prepare(
      `SELECT id, trigger_source, distill_mode, before_tokens, after_tokens,
              ${colOr("retained_tail_tokens", "0")},
              ${ckCols.size === 0 || ckCols.has("observed_steps") ? "COALESCE(observed_steps, 0)" : "0"} AS observed_steps,
              ${colOr("llm_input_tokens", "0")},
              ${colOr("llm_output_tokens", "0")},
              ${colOr("llm_cached_tokens", "0")},
              created_at
       FROM checkpoints
       WHERE session_id = ? AND status = 'applied'
       ORDER BY created_at ASC, rowid ASC`
    ).all(sid);
    if (!ckRows.length) return { events: [], hasMore: false, nextBeforeTs: null, nextBeforeId: "" };

    const ticks = db.prepare(
      `SELECT count, created_at FROM gate_events WHERE session_id = ? ORDER BY created_at ASC`
    ).all(sid).map((r) => ({ ts: Number(r.created_at) || 0, count: Number(r.count) || 1 }));

    const sumGateStepsInWindow = (startExclusive, endInclusive) => {
      if (!ticks.length || endInclusive <= startExclusive) return 0;
      let lo = 0, hi = ticks.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ticks[mid].ts <= startExclusive) lo = mid + 1;
        else hi = mid;
      }
      let sum = 0;
      for (let i = lo; i < ticks.length && ticks[i].ts <= endInclusive; i++) {
        sum += ticks[i].count;
      }
      return sum;
    };

    const pageTsList = [];
    const evList = ckRows.filter((r) => !isReadOnlyAdopt(r.distill_mode)).map((r) => {
      const isPrune = isPruneCheckpoint(r.trigger_source, r.distill_mode);
      const before = Number(r.before_tokens) || 0;
      const after = Number(r.after_tokens) || 0;
      const retainedTail = Math.max(0, Number(r.retained_tail_tokens) || 0);
      const saved = Math.max(0, before - after);
      const ts = Number(r.created_at) || 0;
      const recIn = Math.max(0, Number(r.llm_input_tokens) || 0);
      const recOut = Math.max(0, Number(r.llm_output_tokens) || 0);
      const recCached = Math.min(recIn, Math.max(0, Number(r.llm_cached_tokens) || 0));
      const dmStr = String(r.distill_mode || "");
      let rowIn = recIn;
      let rowOut = recOut;
      if (!isPrune && dmStr.startsWith("llm") && recIn === 0 && recOut === 0) {
        rowIn = dmStr === "llm-delta" ? 7000 : (dmStr === "llm-predistill" ? 9000 : 10800);
        rowOut = dmStr === "llm-delta" ? 500 : (dmStr === "llm-predistill" ? 1000 : 1200);
      }
      if (!isPrune) pageTsList.push(ts);
      return {
        id: String(r.id || ""),
        ts,
        isPrune,
        triggerSource: r.trigger_source || "unknown",
        distillMode: r.distill_mode || "unknown",
        before,
        after,
        retainedTail,
        persistedObservedSteps: Math.max(0, Number(r.observed_steps) || 0),
        saved,
        rowIn,
        rowOut,
        recCached,
      };
    });

    let pagePtr = 0;
    const detailed = [];
    for (const ev of evList) {
      while (pagePtr < pageTsList.length && pageTsList[pagePtr] <= ev.ts) pagePtr += 1;
      const nextPageTs = pagePtr < pageTsList.length ? pageTsList[pagePtr] : now;
      const endTs = ev.isPrune ? Math.min(nextPageTs, ev.ts + 30 * MIN_MS) : nextPageTs;
      const observedSteps = Math.max(0, Number(ev.persistedObservedSteps) || 0)
        + sumGateStepsInWindow(ev.ts, endTs);
      const agedFallback = observedSteps === 0 && (now - ev.ts) > DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays * DAY_MS;

      const mt = computeMultiTurnEventRoi({
        savedTokens: ev.saved,
        afterTokens: ev.after,
        retainedTailTokens: ev.retainedTail,
        llmInputTokens: ev.rowIn,
        llmOutputTokens: ev.rowOut,
        cachedInputTokens: ev.recCached,
        isPrune: ev.isPrune,
        observedSteps,
        agedFallback,
      });
      detailed.push({
        id: ev.id,
        ts: ev.ts,
        isPrune: ev.isPrune,
        triggerSource: ev.triggerSource,
        distillMode: ev.distillMode,
        beforeTokens: ev.before,
        afterTokens: ev.after,
        savedTokens: ev.saved,
        observedSteps: mt.observedSteps,
        effectiveSteps: mt.effectiveSteps,
        wasCapped: mt.wasCapped,
        stepsSource: mt.stepsSource,
        distillRawTokens: mt.distillRawTokens,
        distillWeightedCost: mt.distillWeightedCost,
        kvPenalty: mt.kvPenalty,
        realPromptNetSaved: mt.realPromptNetSaved,
        realKvNetSaved: mt.realKvNetSaved,
        paidBackPrompt: mt.paidBackPrompt,
        paidBackKv: mt.paidBackKv,
        tailUnpaid: mt.tailUnpaid,
        roiMultiple: mt.roiMultiple,
      });
    }

    detailed.sort((a, b) => {
      const dt = (b.ts || 0) - (a.ts || 0);
      if (dt !== 0) return dt;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });

    const afterCursor = beforeTs > 0
      ? detailed.filter((ev) => (ev.ts || 0) < beforeTs || (beforeId && (ev.ts || 0) === beforeTs && ev.id < beforeId))
      : detailed;

    const hasMore = afterCursor.length > lim;
    const page = afterCursor.slice(0, lim);
    const tail = hasMore && page.length ? page[page.length - 1] : null;
    return {
      events: page,
      hasMore,
      nextBeforeTs: tail ? tail.ts : null,
      nextBeforeId: tail ? tail.id : "",
    };
  }

  /** 按会话汇总统计（供工作台顶部会话选择器与全局概览）。 */
  function listSessionSummaries() {
    const map = new Map();
    const touch = (sid) => {
      if (!sid || sid === "global" || sid === "project") return null;
      let s = map.get(sid);
      if (!s) {
        s = {
          sessionId: sid,
          activeMemories: 0,
          lockedMemories: 0,
          appliedCheckpoints: 0,
          skippedCheckpoints: 0,
          lastCheckpointAt: 0,
          lastDistillMode: null,
          lastBeforeTokens: 0,
          lastAfterTokens: 0,
          lastGateVerdict: null,
          lastGateAt: 0,
          lastActivityAt: 0,
        };
        map.set(sid, s);
      }
      return s;
    };
    for (const r of db.prepare(
      `SELECT session_id, COUNT(*) AS cnt, SUM(user_locked) AS locked_cnt, MAX(updated_at) AS last_at
       FROM memories WHERE status = 'active' AND scope = 'session' GROUP BY session_id`
    ).all()) {
      const s = touch(r.session_id);
      if (!s) continue;
      s.activeMemories = Number(r.cnt) || 0;
      s.lockedMemories = Number(r.locked_cnt) || 0;
      s.lastActivityAt = Math.max(s.lastActivityAt, Number(r.last_at) || 0);
    }
    const latestAppliedBySid = new Map();
    for (const r of db.prepare(
      `SELECT session_id, distill_mode, before_tokens, after_tokens
       FROM (
         SELECT session_id, distill_mode, before_tokens, after_tokens,
                ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
         FROM checkpoints
         WHERE status = 'applied' AND distill_mode NOT IN ('tool-prune', 'image-offload', 'adopt-readonly')
       ) WHERE rn = 1`
    ).all()) {
      latestAppliedBySid.set(r.session_id, r);
    }
    for (const r of db.prepare(
      `SELECT session_id,
              SUM(CASE WHEN status = 'applied' THEN 1 ELSE 0 END) AS applied_n,
              SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_n,
              MAX(created_at) AS last_at
       FROM checkpoints GROUP BY session_id`
    ).all()) {
      const s = touch(r.session_id);
      if (!s) continue;
      s.appliedCheckpoints = Number(r.applied_n) || 0;
      s.skippedCheckpoints = Number(r.skipped_n) || 0;
      s.lastCheckpointAt = Number(r.last_at) || 0;
      s.lastActivityAt = Math.max(s.lastActivityAt, s.lastCheckpointAt);
      const latest = latestAppliedBySid.get(r.session_id);
      if (latest) {
        s.lastDistillMode = latest.distill_mode || null;
        s.lastBeforeTokens = Number(latest.before_tokens) || 0;
        s.lastAfterTokens = Number(latest.after_tokens) || 0;
      }
    }
    for (const r of db.prepare(
      `SELECT g.session_id, g.verdict, g.created_at
       FROM gate_events g
       INNER JOIN (SELECT session_id, MAX(id) AS max_id FROM gate_events GROUP BY session_id) m
         ON g.id = m.max_id`
    ).all()) {
      const s = touch(r.session_id);
      if (!s) continue;
      s.lastGateVerdict = r.verdict;
      s.lastGateAt = Number(r.created_at) || 0;
      s.lastActivityAt = Math.max(s.lastActivityAt, s.lastGateAt);
    }
    return [...map.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  function stats() {
    const memActive = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get().n;
    const memLocked = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND user_locked = 1").get().n;
    const memAutoProt = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND user_locked = 0 AND auto_protected = 1").get().n;
    const ckTotal = db.prepare("SELECT COUNT(*) AS n FROM checkpoints").get().n;
    const gateTotal = db.prepare("SELECT COUNT(*) AS n FROM gate_events").get().n;
    const recallTotal = db.prepare("SELECT COUNT(*) AS n FROM recall_events").get().n;
    const schemaVersion = Number(getMeta("schema_version") || 0);
    let autoVacuum = 0;
    let freelistCount = 0;
    try {
      autoVacuum = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
      freelistCount = Number(db.prepare("PRAGMA freelist_count;").get()?.freelist_count || 0);
    } catch (_err) { void _err; }
    let dbBytes = 0;
    try { if (dbPath !== ":memory:") dbBytes = fs.statSync(dbPath).size; } catch (_err) { void _err; }
    return {
      dbPath,
      dbBytes,
      schemaVersion,
      autoVacuum,
      freelistCount,
      activeMemories: Number(memActive) || 0,
      lockedMemories: Number(memLocked) || 0,
      autoProtectedMemories: Number(memAutoProt) || 0,
      checkpoints: Number(ckTotal) || 0,
      gateEvents: Number(gateTotal) || 0,
      recallEvents: Number(recallTotal) || 0,
    };
  }

  /** 持久化单会话最新实测压力/SNR 快照（UPSERT 每会话 1 行，确保 DSH 重启后驾驶舱不归零）。 */
  function upsertSessionSnapshot(snap) {
    if (!snap || !snap.sessionId) return null;
    const sid = String(snap.sessionId).trim();
    if (!sid || sid === "global" || sid === "project") return null;
    const cw = Math.max(1, Number(snap.contextWindow) || DEFAULT_CONTEXT_WINDOW);
    const pt = Math.max(0, Math.round(Number(snap.pressureTokens) || 0));
    const rawPr = Number(snap.pressureRatio);
    const pr = (snap.pressureRatio != null && Number.isFinite(rawPr) && (rawPr > 0 || pt === 0))
      ? Number(rawPr.toFixed(4))
      : Number((pt / cw).toFixed(4));
    const snrVal = (snap.snr != null && Number.isFinite(Number(snap.snr)))
      ? Number(Number(snap.snr).toFixed(4))
      : null;
    const sampledAt = Number(snap.sampledAt) || Date.now();
    const turns = snap.turns != null && Number.isFinite(Number(snap.turns)) ? Math.max(0, Math.round(Number(snap.turns))) : null;
    db.prepare(
      `INSERT INTO session_snapshots(
        session_id, model, turns, context_window, pressure_tokens, pressure_ratio,
        snr, should_trigger, snr_reason, noise_json, sampled_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         model = COALESCE(excluded.model, session_snapshots.model),
         turns = COALESCE(excluded.turns, session_snapshots.turns),
         context_window = excluded.context_window,
         pressure_tokens = excluded.pressure_tokens,
         pressure_ratio = excluded.pressure_ratio,
         snr = COALESCE(excluded.snr, session_snapshots.snr),
         should_trigger = excluded.should_trigger,
         snr_reason = COALESCE(excluded.snr_reason, session_snapshots.snr_reason),
         noise_json = COALESCE(excluded.noise_json, session_snapshots.noise_json),
         sampled_at = excluded.sampled_at`
    ).run(
      sid,
      snap.model ? String(snap.model) : null,
      turns,
      cw,
      pt,
      pr,
      snrVal,
      snap.shouldTrigger ? 1 : 0,
      snap.snrReason ? String(snap.snrReason) : null,
      snap.noiseBreakdown ? JSON.stringify(snap.noiseBreakdown) : null,
      sampledAt,
    );
    bumpWriteSeq();
    return { sessionId: sid, pressureRatio: pr, snr: snrVal, sampledAt };
  }

  function hydrateSessionSnapshot(r) {
    if (!r) return null;
    return {
      sessionId: r.session_id,
      model: r.model || null,
      turns: r.turns != null ? Number(r.turns) : null,
      contextWindow: Number(r.context_window) || DEFAULT_CONTEXT_WINDOW,
      pressureTokens: Number(r.pressure_tokens) || 0,
      pressureRatio: r.pressure_ratio != null && Number.isFinite(Number(r.pressure_ratio)) ? Number(r.pressure_ratio) : null,
      snr: r.snr != null && Number.isFinite(Number(r.snr)) ? Number(r.snr) : null,
      shouldTrigger: !!r.should_trigger,
      snrReason: r.snr_reason || null,
      noiseBreakdown: parseJsonSafe(r.noise_json, null),
      sampledAt: Number(r.sampled_at) || 0,
    };
  }

  /** 读取单会话最新持久化压力/SNR 快照（主键 O(1) 查询）。 */
  function getSessionSnapshot(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const row = db.prepare("SELECT * FROM session_snapshots WHERE session_id = ?").get(sid);
    return hydrateSessionSnapshot(row);
  }

  /** 读取全部持久化会话快照（按采样时间倒序）。 */
  function listSessionSnapshots(limit = 200) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 200));
    return db.prepare("SELECT * FROM session_snapshots ORDER BY sampled_at DESC LIMIT ?").all(lim).map(hydrateSessionSnapshot);
  }

  function listFinePulseInputs(opts = {}) {
    const sinceMs = Number(opts && opts.sinceMs) || 0;
    const lim = Math.max(1, Math.min(2000, Number(opts && opts.limit) || 1000));
    const checkpoints = db.prepare(
      `SELECT created_at, status, distill_mode, before_tokens, after_tokens, pressure_ratio_before
       FROM checkpoints WHERE created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).all(sinceMs, lim);
    const recalls = db.prepare(
      `SELECT created_at, injected_tokens
       FROM recall_events WHERE created_at >= ? AND hit_count > 0 ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).all(sinceMs, lim);
    const gates = db.prepare(
      `SELECT created_at, count
       FROM gate_events WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?`
    ).all(sinceMs, lim);
    const snapshots = db.prepare(
      `SELECT sampled_at, pressure_ratio
       FROM session_snapshots WHERE sampled_at >= ? ORDER BY sampled_at DESC LIMIT ?`
    ).all(sinceMs, Math.min(256, lim));
    return { checkpoints, recalls, gates, snapshots };
  }

  return {
    listSessionSavingsEvents,
    listSessionSummaries,
    stats,
    upsertSessionSnapshot,
    getSessionSnapshot,
    listSessionSnapshots,
    listFinePulseInputs,
  };
}
