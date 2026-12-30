/** store_analytics.js — Lightweight read-only SQLite cockpit telemetry aggregation. */
import {
  computeKvAwareRoi,
  computeMultiTurnEventRoi,
  summarizeMultiTurnSavings,
} from "./tokens.js";
import { isPruneCheckpoint, isReadOnlyAdopt, getTableColumns } from "./store_maintenance.js";

export function percentileSorted(arr, p) {
  if (!arr || !arr.length) return 0;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * p) - 1));
  return Math.round(arr[idx] * 100) / 100;
}

export function createStoreAnalytics({ db, retentionConfig, parseJsonSafe, normalizeProjectKey, getSessionProjectKey, sharedScopeFilter, stats, getKvDeferSummary = null, getRecallChannelSummary = null }) {
  const DEFAULT_RETENTION_CONFIG = retentionConfig;

  /**
   * 全局驾驶舱聚合分析（纯 SQLite 轻量读，不读取 working_set / diff_json / items_json 大文本）。
   * 返回：KPI 汇总、真实等距时间桶（保留空桶）、触发/蒸馏/跳过归因、守门 6 判据与延迟分位、
   * Push 召回四级漏斗、结构化记忆 6 槽位与作用域构成、会话级聚合表、以及存储水位。
   */
  function getCockpitAnalytics(opts = {}) {
    const now = Number(opts.now) || Date.now();
    const range = String(opts.range || "24h");
    const rawGran = String(opts.granularity || "").trim().toLowerCase();
    const sid = opts.sessionId ? String(opts.sessionId).trim() : null;

    const MIN_MS = 60 * 1000;
    const HOUR_MS = 3600 * 1000;
    const DAY_MS = 24 * HOUR_MS;

    const GRAN_PRESETS = {
      "24h": {
        defaultId: "30m",
        options: [
          { id: "15m", label: "15m", bucketMs: 15 * MIN_MS, bucketCount: 96, unit: "15m 桶" },
          { id: "30m", label: "30m", bucketMs: 30 * MIN_MS, bucketCount: 48, unit: "30m 桶" },
          { id: "1h",  label: "1h",  bucketMs: HOUR_MS,     bucketCount: 24, unit: "1h 桶" },
        ],
      },
      "7d": {
        defaultId: "2h",
        options: [
          { id: "2h", label: "2h", bucketMs: 2 * HOUR_MS, bucketCount: 84, unit: "2h 桶" },
          { id: "6h", label: "6h", bucketMs: 6 * HOUR_MS, bucketCount: 28, unit: "6h 桶" },
        ],
      },
      "30d": {
        defaultId: "6h",
        options: [
          { id: "6h", label: "6h", bucketMs: 6 * HOUR_MS, bucketCount: 120, unit: "6h 桶" },
          { id: "1d", label: "1d", bucketMs: DAY_MS,      bucketCount: 30,  unit: "1d 桶" },
        ],
      },
      "all": {
        defaultId: "1d",
        options: [
          { id: "1d", label: "1d", bucketMs: DAY_MS,     bucketCount: 90, unit: "1d 桶" },
          { id: "1w", label: "周", bucketMs: 7 * DAY_MS, bucketCount: 14, unit: "周桶" },
        ],
      },
    };

    const preset = GRAN_PRESETS[range] || GRAN_PRESETS["24h"];
    const granSpec = preset.options.find((o) => o.id === rawGran)
      || preset.options.find((o) => o.id === preset.defaultId)
      || preset.options[0];
    const bucketOptions = preset.options.map((o) => ({ id: o.id, label: o.label }));
    const granularity = granSpec.id;

    let bucketMs = granSpec.bucketMs;
    let bucketCount = granSpec.bucketCount;
    let unit = granSpec.unit;
    let sinceMs = range === "7d" ? (now - 7 * DAY_MS)
      : range === "30d" ? (now - 30 * DAY_MS)
      : range === "all" ? 0
      : (now - DAY_MS);

    if (range === "all") {
      const minCk = db.prepare("SELECT MIN(created_at) AS m FROM checkpoints").get();
      const minGt = db.prepare("SELECT MIN(created_at) AS m FROM gate_events").get();
      const minRc = db.prepare("SELECT MIN(created_at) AS m FROM recall_events").get();
      const mins = [minCk && minCk.m, minGt && minGt.m, minRc && minRc.m]
        .map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
      const earliest = mins.length ? Math.min(...mins) : (now - 14 * DAY_MS);
      const span = Math.max(14 * DAY_MS, now - earliest);
      if (granularity === "1d") {
        const spanDays = Math.ceil(span / DAY_MS);
        bucketCount = Math.max(14, Math.min(90, spanDays));
        bucketMs = spanDays > 90 ? Math.ceil(span / bucketCount) : DAY_MS;
        unit = bucketMs > DAY_MS ? "多日桶" : "1d 桶";
      } else {
        bucketCount = 14;
        bucketMs = Math.max(DAY_MS, Math.ceil(span / bucketCount));
        unit = bucketMs >= 6 * DAY_MS ? "周桶" : "多日桶";
      }
    }
    const bucketOrigin = now - bucketCount * bucketMs;
    const bucketIdxOf = (ts) => {
      const t = Number(ts) || 0;
      if (t < bucketOrigin) return -1;
      const idx = Math.floor((t - bucketOrigin) / bucketMs);
      return idx >= bucketCount ? bucketCount - 1 : idx;
    };

    // 预先构建完整等距时间桶（空桶保留，绝不跳空）
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({
      startMs: bucketOrigin + i * bucketMs,
      endMs: bucketOrigin + (i + 1) * bucketMs,
      pageTok: 0,
      pruneTok: 0,
      ops: 0,
      rollbacks: 0,
      gateChecks: 0,
      gateOptimal: 0,
      gateRate: null,
      recallInj: 0,
      recallCited: 0,
    }));
    const bucketSidSets = Array.from({ length: bucketCount }, () => new Set());

    const sidCond = sid ? " AND session_id = ?" : "";
    const baseParams = sid ? [sinceMs, sid] : [sinceMs];

    // 会话级统计容器（供排行榜使用：始终按时间窗聚合全量会话，不受单会话过滤隐藏排行对比）
    const sessMap = new Map();
    const touchSess = (s) => {
      if (!s || s === "global" || s === "project") return null;
      let o = sessMap.get(s);
      if (!o) {
        o = {
          sessionId: s,
          savedPageTokens: 0,
          savedPruneTokens: 0,
          beforeTokens: 0,
          afterTokens: 0,
          appliedPages: 0,
          prunePasses: 0,
          prunedItems: 0,
          reReadMisses: 0,
          rolledBack: 0,
          skipped: 0,
          lastModel: null,
          lastCheckpointAt: 0,
          gateChecks: 0,
          gateOptimal: 0,
          gateSuboptimal: 0,
          gateTimeouts: 0,
          gateMsWeighted: 0,
          recallChecks: 0,
          recallCandidates: 0,
          recallInjected: 0,
          recallCited: 0,
          recallTokens: 0,
          activeMemories: 0,
          lockedMemories: 0,
          autoProtectedMemories: 0,
          byTrigger: {},
          criteriaFail: {},
          slotCounts: {},
          lastActivityAt: 0,
        };
        sessMap.set(s, o);
      }
      return o;
    };

    // 1) checkpoints 聚合（严禁 SELECT working_set / diff_json；兼容 pre-Wave-A 只读库）
    const ckCols = getTableColumns(db, "checkpoints");
    const colOr = (name, fallbackSql) => (ckCols.size === 0 || ckCols.has(name)) ? name : `${fallbackSql} AS ${name}`;
    const ckRowsAll = db.prepare(
      `SELECT session_id, trigger_source, trigger_basis, distill_mode, model, status, skip_reason,
              shadowed_count, before_tokens, after_tokens,
              ${colOr("retained_tail_tokens", "0")},
              ${ckCols.size === 0 || ckCols.has("observed_steps") ? "COALESCE(observed_steps, 0)" : "0"} AS observed_steps,
              duration_ms,
              ${colOr("snr_before", "NULL")},
              ${colOr("snr_after", "NULL")},
              ${colOr("pressure_ratio_before", "NULL")},
              ${colOr("re_read_misses", "0")},
              ${colOr("llm_input_tokens", "0")},
              ${colOr("llm_output_tokens", "0")},
              ${colOr("llm_cached_tokens", "0")},
              ${colOr("usage_source", "NULL")},
              created_at
       FROM checkpoints WHERE created_at >= ? ORDER BY created_at ASC`
    ).all(sinceMs);

    const parseSnrFromBasis = (basis) => {
      const s = String(basis || "");
      const mPct = s.match(/snr\s*[:=]\s*(\d+(?:\.\d+)?)\s*%/i);
      if (mPct) return Math.max(0, Math.min(1, Number(mPct[1]) / 100));
      const mDec = s.match(/snr\s*[:=]\s*(0?\.\d+|1(?:\.0+)?)/i);
      if (mDec) return Math.max(0, Math.min(1, Number(mDec[1])));
      return null;
    };

    const kpiCk = {
      savedPageTokens: 0,
      savedPruneTokens: 0,
      totalSavedTokens: 0,
      distillOverheadEst: 0,
      distillWeightedCost: 0,
      kvCachePenaltyEst: 0,
      netAfterDistillTokens: 0,
      netSaved3Steps: 0,
      avgBreakEvenSteps: null,
      llmInputTokens: 0,
      llmOutputTokens: 0,
      llmCachedTokens: 0,
      llmPages: 0,
      realUsagePages: 0,
      usageCoveragePct: null,
      totalBeforeTokens: 0,
      totalAfterTokens: 0,
      avgCompressRatio: null,
      appliedPages: 0,
      deltaPages: 0,
      prunePasses: 0,
      prunedItems: 0,
      reReadMisses: 0,
      reReadMissRate: null,
      rolledBack: 0,
      skipped: 0,
    };
    const trigMap = new Map();
    const modeMap = new Map();
    const skipMap = new Map();
    const llmDurs = [];
    const snrBeforeVals = [];
    const snrAfterVals = [];
    const snrDeltaVals = [];
    const snrBuckets = [
      { key: "lt20", label: "<20%", count: 0 },
      { key: "20_35", label: "20-35%", count: 0 },
      { key: "35_50", label: "35-50%", count: 0 },
      { key: "ge50", label: "≥50%", count: 0 },
    ];
    let pruneDurSum = 0, pruneDurCnt = 0;

    const sessAppliedEvents = new Map();
    const sessGateTicks = new Map();

    for (const r of ckRowsAll) {
      const isPrune = isPruneCheckpoint(r.trigger_source, r.distill_mode);
      const isAdoptReadOnly = isReadOnlyAdopt(r.distill_mode);
      const before = Number(r.before_tokens) || 0;
      const after = Number(r.after_tokens) || 0;
      const retainedTail = Math.max(0, Number(r.retained_tail_tokens) || 0);
      const saved = Math.max(0, before - after);
      const dur = Number(r.duration_ms) || 0;
      const ts = Number(r.created_at) || 0;

      const recIn = Math.max(0, Number(r.llm_input_tokens) || 0);
      const recOut = Math.max(0, Number(r.llm_output_tokens) || 0);
      const recCached = Math.min(recIn, Math.max(0, Number(r.llm_cached_tokens) || 0));
      const dmStr = String(r.distill_mode || "");
      let rowIn = recIn;
      let rowOut = recOut;
      if (r.status === "applied" && !isPrune && !isAdoptReadOnly && dmStr.startsWith("llm") && recIn === 0 && recOut === 0) {
        // 仅对 Schema v9 之前的历史无 usage 记录使用保守兜底估算（保持 7500 / 10000 / 12000 历史口径连续性）
        rowIn = dmStr === "llm-delta" ? 7000 : (dmStr === "llm-predistill" ? 9000 : 10800);
        rowOut = dmStr === "llm-delta" ? 500 : (dmStr === "llm-predistill" ? 1000 : 1200);
      }

      const so = touchSess(r.session_id);
      if (so) {
        so.lastActivityAt = Math.max(so.lastActivityAt, ts);
        if (r.model) so.lastModel = r.model;
        if (r.status === "applied") {
          if (!isAdoptReadOnly) so.lastCheckpointAt = Math.max(so.lastCheckpointAt, ts);
          so.beforeTokens += before;
          so.afterTokens += after;
          if (isPrune) {
            so.savedPruneTokens += saved;
            so.prunePasses += 1;
            so.prunedItems += Math.max(0, Number(r.shadowed_count) || 0);
            so.reReadMisses += Math.max(0, Number(r.re_read_misses) || 0);
          } else if (!isAdoptReadOnly) {
            so.savedPageTokens += saved;
            so.appliedPages += 1;
          }
          const tkS = r.trigger_source || "unknown";
          if (!so.byTrigger[tkS]) so.byTrigger[tkS] = { count: 0, savedTokens: 0 };
          so.byTrigger[tkS].count += 1;
          so.byTrigger[tkS].savedTokens += saved;
          if (!isAdoptReadOnly) {
            let arr = sessAppliedEvents.get(r.session_id);
            if (!arr) { arr = []; sessAppliedEvents.set(r.session_id, arr); }
            arr.push({
              ts,
              before,
              after,
              retainedTail,
              persistedObservedSteps: Math.max(0, Number(r.observed_steps) || 0),
              saved,
              isPrune,
            rowIn,
            rowOut,
            recCached,
            triggerSource: tkS,
            distillMode: dmStr || "rules",
            snrBefore: (r.snr_before != null && Number.isFinite(Number(r.snr_before)))
              ? Number(r.snr_before)
              : parseSnrFromBasis(r.trigger_basis),
            snrAfter: (r.snr_after != null && Number.isFinite(Number(r.snr_after)))
              ? Number(r.snr_after)
              : null,
            pressureRatioBefore: (r.pressure_ratio_before != null && Number.isFinite(Number(r.pressure_ratio_before)))
              ? Number(r.pressure_ratio_before)
              : null,
            });
          }
        } else if (r.status === "rolled_back") {
          so.rolledBack += 1;
        } else if (r.status === "skipped") {
          so.skipped += 1;
        }
      }

      if (sid && r.session_id !== sid) continue;

      const bi = bucketIdxOf(ts);
      if (r.status === "applied") {
        kpiCk.totalBeforeTokens += before;
        kpiCk.totalAfterTokens += after;
        if (isPrune) {
          kpiCk.savedPruneTokens += saved;
          kpiCk.prunePasses += 1;
          kpiCk.prunedItems += Math.max(0, Number(r.shadowed_count) || 0);
          kpiCk.reReadMisses += Math.max(0, Number(r.re_read_misses) || 0);
          pruneDurSum += dur;
          pruneDurCnt += 1;
          const pSnrBefore = (r.snr_before != null && Number.isFinite(Number(r.snr_before))) ? Number(r.snr_before) : null;
          const pSnrAfter = (r.snr_after != null && Number.isFinite(Number(r.snr_after))) ? Number(r.snr_after) : null;
          if (pSnrAfter != null) snrAfterVals.push(pSnrAfter);
          if (pSnrBefore != null && pSnrAfter != null) snrDeltaVals.push(pSnrAfter - pSnrBefore);
        } else if (!isAdoptReadOnly) {
          kpiCk.savedPageTokens += saved;
          kpiCk.appliedPages += 1;
          if (dmStr === "llm-delta") kpiCk.deltaPages += 1;
          if (dmStr.startsWith("llm")) {
            kpiCk.llmPages += 1;
            if (dur > 0) llmDurs.push(dur);
            if ((recIn > 0 || recOut > 0) && r.usage_source === "provider") {
              kpiCk.realUsagePages += 1;
            }
          }
          const snrVal = (r.snr_before != null && Number.isFinite(Number(r.snr_before)))
            ? Number(r.snr_before)
            : parseSnrFromBasis(r.trigger_basis);
          const snrAfterVal = (r.snr_after != null && Number.isFinite(Number(r.snr_after)))
            ? Number(r.snr_after)
            : null;
          if (snrVal != null && Number.isFinite(snrVal)) {
            snrBeforeVals.push(snrVal);
            if (snrVal < 0.20) snrBuckets[0].count += 1;
            else if (snrVal < 0.35) snrBuckets[1].count += 1;
            else if (snrVal < 0.50) snrBuckets[2].count += 1;
            else snrBuckets[3].count += 1;
          }
          if (snrAfterVal != null) {
            snrAfterVals.push(snrAfterVal);
            if (snrVal != null && Number.isFinite(snrVal)) {
              snrDeltaVals.push(snrAfterVal - snrVal);
            }
          }
        }
        const roi = computeKvAwareRoi({
          savedTokens: saved,
          afterTokens: after,
          retainedTailTokens: retainedTail,
          llmInputTokens: rowIn,
          llmOutputTokens: rowOut,
          cachedInputTokens: recCached,
          isPrune,
          horizonSteps: 3,
        });
        kpiCk.llmInputTokens += rowIn;
        kpiCk.llmOutputTokens += rowOut;
        kpiCk.llmCachedTokens += recCached;
        kpiCk.distillOverheadEst += roi.distillRawTokens;
        kpiCk.distillWeightedCost += roi.distillWeightedCost;
        kpiCk.kvCachePenaltyEst += roi.kvPenalty;
        const tk = r.trigger_source || "unknown";
        const te = trigMap.get(tk) || { key: tk, count: 0, savedTokens: 0 };
        te.count += 1;
        te.savedTokens += saved;
        trigMap.set(tk, te);

        const mk = r.distill_mode || "rules";
        modeMap.set(mk, (modeMap.get(mk) || 0) + 1);

        if (bi >= 0) {
          if (isPrune) buckets[bi].pruneTok += saved;
          else buckets[bi].pageTok += saved;
          buckets[bi].ops += 1;
          if (r.session_id) bucketSidSets[bi].add(r.session_id);
        }
      } else if (r.status === "rolled_back") {
        kpiCk.rolledBack += 1;
        if (bi >= 0) {
          buckets[bi].rollbacks += 1;
          if (r.session_id) bucketSidSets[bi].add(r.session_id);
        }
      } else if (r.status === "skipped") {
        kpiCk.skipped += 1;
        const sk = String(r.skip_reason || "unknown").split(":")[0];
        skipMap.set(sk, (skipMap.get(sk) || 0) + 1);
      }
    }
    kpiCk.totalSavedTokens = kpiCk.savedPageTokens + kpiCk.savedPruneTokens;
    kpiCk.netAfterDistillTokens = Math.max(0, kpiCk.totalSavedTokens - kpiCk.distillOverheadEst);
    const totalDirectCost = kpiCk.distillWeightedCost + kpiCk.kvCachePenaltyEst;
    kpiCk.netSaved3Steps = kpiCk.totalSavedTokens * 3 - totalDirectCost;
    kpiCk.avgBreakEvenSteps = kpiCk.totalSavedTokens > 0
      ? Number((totalDirectCost / kpiCk.totalSavedTokens).toFixed(2))
      : null;
    kpiCk.usageCoveragePct = kpiCk.llmPages > 0
      ? Number((kpiCk.realUsagePages / kpiCk.llmPages).toFixed(4))
      : null;
    if (kpiCk.totalBeforeTokens > 0) {
      kpiCk.avgCompressRatio = Number((kpiCk.totalSavedTokens / kpiCk.totalBeforeTokens).toFixed(4));
    }
    kpiCk.reReadMissRate = kpiCk.prunedItems > 0
      ? Number((kpiCk.reReadMisses / kpiCk.prunedItems).toFixed(4))
      : null;
    llmDurs.sort((a, b) => a - b);
    snrBeforeVals.sort((a, b) => a - b);
    snrAfterVals.sort((a, b) => a - b);
    const snrBeforeStats = {
      count: snrBeforeVals.length,
      avg: snrBeforeVals.length
        ? Number((snrBeforeVals.reduce((a, b) => a + b, 0) / snrBeforeVals.length).toFixed(4))
        : null,
      p50: snrBeforeVals.length ? percentileSorted(snrBeforeVals, 0.5) : null,
      highSnrFolds: snrBuckets[3].count,
      buckets: snrBuckets,
    };
    const snrAfterStats = {
      count: snrAfterVals.length,
      avg: snrAfterVals.length
        ? Number((snrAfterVals.reduce((a, b) => a + b, 0) / snrAfterVals.length).toFixed(4))
        : null,
      p50: snrAfterVals.length ? percentileSorted(snrAfterVals, 0.5) : null,
      avgDelta: snrDeltaVals.length
        ? Number((snrDeltaVals.reduce((a, b) => a + b, 0) / snrDeltaVals.length).toFixed(4))
        : null,
    };

    // 2) gate_events 聚合
    const gateRowsAll = db.prepare(
      `SELECT session_id, verdict, count, criteria_json, check_ms, created_at
       FROM gate_events WHERE created_at >= ? ORDER BY created_at ASC`
    ).all(sinceMs);

    const gateSum = { checks: 0, optimal: 0, suboptimal: 0, timeouts: 0, passRate: null, avgMs: 0 };
    const criteriaFail = { constitution: 0, mustKeep: 0, budget: 0, focus: 0, redundancy: 0, recent: 0 };
    const gateMsArr = [];
    let gateWeightedMs = 0;

    for (const r of gateRowsAll) {
      const cnt = Math.max(1, Number(r.count) || 1);
      const ms = Number(r.check_ms) || 0;
      const ts = Number(r.created_at) || 0;
      const isOpt = r.verdict === "optimal" || r.verdict === "optimal_agg";
      const isSub = r.verdict === "suboptimal";
      const isTo = r.verdict === "timeout";

      const so = touchSess(r.session_id);
      const critParsed = isSub ? parseJsonSafe(r.criteria_json, {}) : null;
      if (so) {
        let gArr = sessGateTicks.get(r.session_id);
        if (!gArr) { gArr = []; sessGateTicks.set(r.session_id, gArr); }
        gArr.push({ ts, count: cnt });
        so.lastActivityAt = Math.max(so.lastActivityAt, ts);
        so.gateChecks += cnt;
        so.gateMsWeighted += cnt * ms;
        if (isOpt) so.gateOptimal += cnt;
        else if (isSub) {
          so.gateSuboptimal += cnt;
          for (const ck of Object.keys(criteriaFail)) {
            const val = critParsed[ck];
            if (val === false || (val && typeof val === "object" && val.ok === false)) {
              so.criteriaFail[ck] = (so.criteriaFail[ck] || 0) + cnt;
            }
          }
        } else if (isTo) so.gateTimeouts += cnt;
      }

      if (sid && r.session_id !== sid) continue;

      gateSum.checks += cnt;
      gateWeightedMs += cnt * ms;
      if (ms >= 0) gateMsArr.push(ms);
      if (isOpt) gateSum.optimal += cnt;
      else if (isSub) {
        gateSum.suboptimal += cnt;
        for (const ck of Object.keys(criteriaFail)) {
          const val = critParsed[ck];
          if (val === false || (val && typeof val === "object" && val.ok === false)) {
            criteriaFail[ck] += cnt;
          }
        }
      } else if (isTo) {
        gateSum.timeouts += cnt;
      }

      const bi = bucketIdxOf(ts);
      if (bi >= 0) {
        buckets[bi].gateChecks += cnt;
        if (isOpt) buckets[bi].gateOptimal += cnt;
      }
    }
    gateSum.passRate = gateSum.checks > 0 ? Number((gateSum.optimal / gateSum.checks).toFixed(4)) : null;
    gateSum.avgMs = gateSum.checks > 0 ? Math.round((gateWeightedMs / gateSum.checks) * 100) / 100 : 0;
    gateMsArr.sort((a, b) => a - b);
    const gateLatency = {
      p50: percentileSorted(gateMsArr, 0.5),
      p95: percentileSorted(gateMsArr, 0.95),
      max: gateMsArr.length ? Math.round(gateMsArr[gateMsArr.length - 1] * 100) / 100 : 0,
      budget: 50,
      timeouts: gateSum.timeouts,
    };

    // 2b) 多轮真实节约核算（零额外 SQL：基于同会话后续 gate_events 实际观测步数 S_i，O(N log G)）
    const sumGateStepsInWindow = (ticks, startExclusive, endInclusive) => {
      if (!ticks || !ticks.length || endInclusive <= startExclusive) return 0;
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

    const scopedMultiTurnEvents = [];
    let sidSavingsEvents = null;
    let sidSawtoothHistory = null;

    for (const [sId, evList] of sessAppliedEvents.entries()) {
      const ticks = sessGateTicks.get(sId) || [];
      const pageTsList = [];
      for (const ev of evList) {
        if (!ev.isPrune) pageTsList.push(ev.ts);
      }
      let pagePtr = 0;
      const computed = [];
      const detailed = (sid && sId === sid) ? [] : null;
      const sawPts = (sid && sId === sid) ? [] : null;

      for (const ev of evList) {
        while (pagePtr < pageTsList.length && pageTsList[pagePtr] <= ev.ts) pagePtr += 1;
        const nextPageTs = pagePtr < pageTsList.length ? pageTsList[pagePtr] : now;
        const endTs = ev.isPrune ? Math.min(nextPageTs, ev.ts + 30 * MIN_MS) : nextPageTs;
        const observedSteps = Math.max(0, Number(ev.persistedObservedSteps) || 0)
          + sumGateStepsInWindow(ticks, ev.ts, endTs);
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
        computed.push(mt);
        if (!sid || sId === sid) scopedMultiTurnEvents.push(mt);
        if (detailed) {
          detailed.push({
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
        if (sawPts) {
          const pBefore = ev.pressureRatioBefore != null ? ev.pressureRatioBefore : null;
          const surfBefore = ev.before + (ev.retainedTail || 0);
          const surfAfter = ev.after + (ev.retainedTail || 0);
          const pAfter = (pBefore != null && surfBefore > 0)
            ? Number(Math.max(0, pBefore * (surfAfter / surfBefore)).toFixed(4))
            : null;
          sawPts.push({
            ts: ev.ts,
            tokens: ev.before,
            pressureRatio: pBefore,
            snr: ev.snrBefore,
            event: ev.isPrune ? "prune_before" : "page_before",
            deltaTokens: ev.saved,
          });
          sawPts.push({
            ts: ev.ts + 1,
            tokens: ev.after,
            pressureRatio: pAfter,
            // 仅在实测到 snrAfter 时填写真实值；未实测历史记录如实置 null，绝不编造
            snr: ev.snrAfter != null ? ev.snrAfter : null,
            event: ev.isPrune ? "prune_after" : "page_after",
            deltaTokens: ev.saved,
          });
        }
      }

      const so = sessMap.get(sId);
      if (so && computed.length > 0) {
        const sMt = summarizeMultiTurnSavings(computed);
        so.multiTurn = {
          promptNet: sMt.realPromptNetSaved,
          kvNet: sMt.realKvNetSaved,
          avgSteps: sMt.observedAvgSteps,
          paidBack: sMt.paidBackCount,
          pages: sMt.totalAppliedPages,
          tailUnpaid: sMt.tailUnpaidCount,
          roiX: sMt.effectiveRoiMultiple,
        };
      }
      if (detailed) sidSavingsEvents = detailed.slice(-30).reverse();
      if (sawPts) sidSawtoothHistory = sawPts.slice(-60);
    }

    const globalMultiTurn = summarizeMultiTurnSavings(scopedMultiTurnEvents);
    kpiCk.multiTurn = globalMultiTurn;

    // 3) recall_events 聚合（严禁 SELECT items_json）
    const recRowsAll = db.prepare(
      `SELECT session_id, candidate_count, hit_count, injected_tokens, cited, skip_reason, check_ms, created_at
       FROM recall_events WHERE created_at >= ? ORDER BY created_at ASC`
    ).all(sinceMs);

    const recallFunnel = {
      checks: 0, candidates: 0, injected: 0, cited: 0,
      citationRate: null, injectionRate: null, avgInjectedTokens: 0, totalInjectedTokens: 0, avgMs: 0,
    };
    const recSkipMap = new Map();
    let recMsSum = 0;

    for (const r of recRowsAll) {
      const cand = Number(r.candidate_count) || 0;
      const hits = Number(r.hit_count) || 0;
      const tok = Number(r.injected_tokens) || 0;
      const cited = !!r.cited;
      const ms = Number(r.check_ms) || 0;
      const ts = Number(r.created_at) || 0;

      const so = touchSess(r.session_id);
      if (so) {
        so.lastActivityAt = Math.max(so.lastActivityAt, ts);
        so.recallChecks += 1;
        if (cand > 0) so.recallCandidates += 1;
        if (hits > 0) {
          so.recallInjected += 1;
          so.recallTokens += tok;
          if (cited) so.recallCited += 1;
        }
      }

      if (sid && r.session_id !== sid) continue;

      recallFunnel.checks += 1;
      recMsSum += ms;
      if (cand > 0) recallFunnel.candidates += 1;
      if (hits > 0) {
        recallFunnel.injected += 1;
        recallFunnel.totalInjectedTokens += tok;
        if (cited) recallFunnel.cited += 1;
      } else {
        const sr = String(r.skip_reason || "below-threshold");
        recSkipMap.set(sr, (recSkipMap.get(sr) || 0) + 1);
      }

      const bi = bucketIdxOf(ts);
      if (bi >= 0 && hits > 0) {
        buckets[bi].recallInj += 1;
        if (cited) buckets[bi].recallCited += 1;
      }
    }
    recallFunnel.citationRate = recallFunnel.injected > 0 ? Number((recallFunnel.cited / recallFunnel.injected).toFixed(4)) : null;
    recallFunnel.injectionRate = recallFunnel.checks > 0 ? Number((recallFunnel.injected / recallFunnel.checks).toFixed(4)) : null;
    recallFunnel.avgInjectedTokens = recallFunnel.injected > 0 ? Math.round(recallFunnel.totalInjectedTokens / recallFunnel.injected) : 0;
    recallFunnel.avgMs = recallFunnel.checks > 0 ? Math.round((recMsSum / recallFunnel.checks) * 100) / 100 : 0;

    // 4) memories 活跃槽位 & 作用域构成（含 user_locked 与 auto_protected 真实保护口径 + 每会话槽位归因）
    const memCols = getTableColumns(db, "memories");
    const hasAutoProt = memCols.size === 0 || memCols.has("auto_protected");
    const autoProtSumExpr = hasAutoProt ? "SUM(CASE WHEN user_locked = 0 AND auto_protected = 1 THEN 1 ELSE 0 END)" : "0";
    for (const r of db.prepare(
      `SELECT session_id, slot, COUNT(*) AS cnt,
              SUM(user_locked) AS locked_cnt,
              ${autoProtSumExpr} AS auto_prot_cnt,
              MAX(updated_at) AS last_at
       FROM memories WHERE status = 'active' GROUP BY session_id, slot`
    ).all()) {
      const so = touchSess(r.session_id);
      if (!so) continue;
      const cnt = Number(r.cnt) || 0;
      const locked = Number(r.locked_cnt) || 0;
      const autoProt = Number(r.auto_prot_cnt) || 0;
      so.activeMemories += cnt;
      so.lockedMemories += locked;
      so.autoProtectedMemories += autoProt;
      if (r.slot && cnt > 0) {
        so.slotCounts[r.slot] = { total: cnt, locked, autoProtected: autoProt };
      }
      so.lastActivityAt = Math.max(so.lastActivityAt, Number(r.last_at) || 0);
    }

    let memWhere = "WHERE status = 'active'";
    let memParams = [];
    if (sid) {
      const sidPk = normalizeProjectKey(opts.projectKey || getSessionProjectKey(sid));
      const sfMem = sharedScopeFilter("", sidPk);
      memWhere = `WHERE status = 'active' AND (session_id = ? OR ${sfMem.sql})`;
      memParams = [sid, ...sfMem.params];
    } else if (opts.projectKey) {
      const pk = normalizeProjectKey(opts.projectKey);
      if (pk) {
        const sfMem = sharedScopeFilter("", pk);
        memWhere = `WHERE status = 'active' AND ${sfMem.sql}`;
        memParams = [...sfMem.params];
      }
    }
    const slotRows = db.prepare(
      `SELECT slot,
              SUM(CASE WHEN user_locked = 1 THEN 1 ELSE 0 END) AS locked_n,
              ${autoProtSumExpr} AS auto_prot_n,
              SUM(CASE WHEN user_locked = 0 AND origin = 'llm' THEN 1 ELSE 0 END) AS llm_n,
              SUM(CASE WHEN user_locked = 0 AND origin != 'llm' THEN 1 ELSE 0 END) AS other_n
       FROM memories ${memWhere} GROUP BY slot`
    ).all(...memParams);
    const slotOrder = ["constraint", "decision", "goal", "progress", "open_issue", "next_step", "note"];
    const slotByMap = new Map(slotRows.map((r) => [r.slot, r]));
    const memorySlots = slotOrder.map((k) => {
      const r = slotByMap.get(k);
      return {
        key: k,
        locked: Number(r && r.locked_n) || 0,
        autoProtected: Number(r && r.auto_prot_n) || 0,
        llm: Number(r && r.llm_n) || 0,
        other: Number(r && r.other_n) || 0,
      };
    }).filter((x) => (x.locked + x.llm + x.other) > 0);

    const scopeRows = db.prepare(
      `SELECT scope, COUNT(*) AS cnt FROM memories ${memWhere} GROUP BY scope`
    ).all(...memParams);
    const memoryScopes = { session: 0, project: 0, global: 0 };
    for (const r of scopeRows) {
      if (r.scope in memoryScopes) memoryScopes[r.scope] = Number(r.cnt) || 0;
    }
    const activeMemories = memorySlots.reduce((a, s) => a + s.locked + s.llm + s.other, 0);
    const lockedMemories = memorySlots.reduce((a, s) => a + s.locked, 0);
    const autoProtectedMemories = memorySlots.reduce((a, s) => a + s.autoProtected, 0);
    const protectedTotal = lockedMemories + autoProtectedMemories;

    // 5) curation_log 修订活力
    const curRows = db.prepare(
      `SELECT op, COUNT(*) AS cnt FROM curation_log WHERE created_at >= ?${sidCond} GROUP BY op`
    ).all(...baseParams);
    const curationOps = { create: 0, edit: 0, lock: 0, resolve: 0, undo: 0, other: 0 };
    let curationTotal = 0;
    for (const r of curRows) {
      const n = Number(r.cnt) || 0;
      curationTotal += n;
      const op = String(r.op || "").toLowerCase();
      if (op.includes("create")) curationOps.create += n;
      else if (op.includes("undo")) curationOps.undo += n;
      else if (op.includes("lock")) curationOps.lock += n;
      else if (op.includes("resolve")) curationOps.resolve += n;
      else if (op.includes("edit") || op.includes("update")) curationOps.edit += n;
      else curationOps.other += n;
    }

    // 计算时间桶守门率，并仅对有事件的桶挂载去重 sessionIds（空桶零额外字节）
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      b.gateRate = b.gateChecks > 0 ? Number((b.gateOptimal / b.gateChecks).toFixed(4)) : null;
      if (bucketSidSets[i].size > 0) {
        b.sids = [...bucketSidSets[i]];
      }
    }

    const dbSt = stats();
    const curCountRow = db.prepare("SELECT COUNT(*) AS n FROM curation_log").get();
    const bySession = [...sessMap.values()].map((s) => {
      const row = {
        sessionId: s.sessionId,
        savedPageTokens: s.savedPageTokens,
        savedPruneTokens: s.savedPruneTokens,
        totalSavedTokens: s.savedPageTokens + s.savedPruneTokens,
        avgCompressRatio: s.beforeTokens > 0 ? Number(((s.savedPageTokens + s.savedPruneTokens) / s.beforeTokens).toFixed(4)) : null,
        appliedPages: s.appliedPages,
        prunePasses: s.prunePasses,
        prunedItems: s.prunedItems,
        reReadMisses: s.reReadMisses,
        reReadMissRate: s.prunedItems > 0 ? Number((s.reReadMisses / s.prunedItems).toFixed(4)) : null,
        rolledBack: s.rolledBack,
        skipped: s.skipped,
        lastModel: s.lastModel,
        lastCheckpointAt: s.lastCheckpointAt,
        gateChecks: s.gateChecks,
        gateOptimal: s.gateOptimal,
        gateSuboptimal: s.gateSuboptimal,
        gateTimeouts: s.gateTimeouts,
        gatePassRate: s.gateChecks > 0 ? Number((s.gateOptimal / s.gateChecks).toFixed(4)) : null,
        gateAvgMs: s.gateChecks > 0 ? Math.round((s.gateMsWeighted / s.gateChecks) * 100) / 100 : 0,
        recallChecks: s.recallChecks,
        recallCandidates: s.recallCandidates,
        recallInjected: s.recallInjected,
        recallCited: s.recallCited,
        recallCiteRate: s.recallInjected > 0 ? Number((s.recallCited / s.recallInjected).toFixed(4)) : null,
        recallAvgTok: s.recallInjected > 0 ? Math.round(s.recallTokens / s.recallInjected) : 0,
        activeMemories: s.activeMemories,
        lockedMemories: s.lockedMemories,
        autoProtectedMemories: s.autoProtectedMemories || 0,
        lastActivityAt: s.lastActivityAt,
      };
      if (Object.keys(s.byTrigger).length > 0) row.byTrigger = s.byTrigger;
      if (Object.keys(s.criteriaFail).length > 0) row.criteriaFail = s.criteriaFail;
      if (Object.keys(s.slotCounts).length > 0) row.slotCounts = s.slotCounts;
      if (s.multiTurn) row.multiTurn = s.multiTurn;
      return row;
    });

    const sessionDetail = sid ? {
      sessionId: sid,
      savingsEvents: sidSavingsEvents || [],
      sawtoothHistory: sidSawtoothHistory || [],
      runtimeStages: {
        gate: {
          checks: gateSum.checks,
          optimal: gateSum.optimal,
          suboptimal: gateSum.suboptimal,
          timeouts: gateSum.timeouts,
          passRate: gateSum.passRate,
          avgMs: gateSum.avgMs,
          criteriaFail,
        },
        recall: {
          checks: recallFunnel.checks,
          injected: recallFunnel.injected,
          cited: recallFunnel.cited,
          citationRate: recallFunnel.citationRate,
          avgInjectedTokens: recallFunnel.avgInjectedTokens,
        },
        prune: {
          passes: kpiCk.prunePasses,
          prunedItems: kpiCk.prunedItems,
          savedTokens: kpiCk.savedPruneTokens,
          reReadMisses: kpiCk.reReadMisses,
          reReadMissRate: kpiCk.reReadMissRate,
          avgMs: pruneDurCnt > 0 ? Math.round((pruneDurSum / pruneDurCnt) * 100) / 100 : 0,
        },
        pages: {
          applied: kpiCk.appliedPages,
          rolledBack: kpiCk.rolledBack,
          skipped: kpiCk.skipped,
          savedTokens: kpiCk.savedPageTokens,
        },
      },
    } : null;

    const result = {
      range,
      sinceMs,
      now,
      bucketUnit: unit,
      bucketGranularity: granularity,
      bucketOptions,
      bucketMs,
      checkpoints: kpiCk,
      multiTurn: globalMultiTurn,
      snrBeforeStats,
      snrAfterStats,
      triggerDist: [...trigMap.values()].sort((a, b) => b.savedTokens - a.savedTokens || b.count - a.count),
      distillModes: [...modeMap.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count),
      skipReasons: [...skipMap.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count).slice(0, 6),
      gate: { summary: gateSum, criteriaFail, latency: gateLatency },
      kvDeferred: typeof getKvDeferSummary === "function" ? getKvDeferSummary({ sinceMs, sessionId: sid || null }) : { total: 0, pruner: 0, imageOffload: 0, snr: 0, subTurn: 0, savedEst: 0 },
      recall: {
        funnel: recallFunnel,
        channels: typeof getRecallChannelSummary === "function" ? getRecallChannelSummary({ sinceMs, sessionId: sid || null }) : [],
        skipReasons: [...recSkipMap.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count).slice(0, 6),
      },
      memories: {
        active: activeMemories,
        locked: lockedMemories,
        autoProtected: autoProtectedMemories,
        protectedTotal,
        protectedRatio: activeMemories > 0 ? Number((protectedTotal / activeMemories).toFixed(4)) : 0,
        shared: memoryScopes.project + memoryScopes.global,
        lockRatio: activeMemories > 0 ? Number((lockedMemories / activeMemories).toFixed(4)) : 0,
        slots: memorySlots,
        scopes: memoryScopes,
        curationTotal,
        curationOps,
      },
      buckets,
      bySession,
      selfObs: {
        llmP50: percentileSorted(llmDurs, 0.5),
        llmP95: percentileSorted(llmDurs, 0.95),
        pruneAvgMs: pruneDurCnt > 0 ? Math.round((pruneDurSum / pruneDurCnt) * 100) / 100 : 0,
        recallAvgMs: recallFunnel.avgMs,
        gateAvgMs: gateSum.avgMs,
        dbBytes: dbSt.dbBytes,
        gateRows: dbSt.gateEvents,
        gateCap: DEFAULT_RETENTION_CONFIG.gateLogMaxRows,
        recallRows: dbSt.recallEvents,
        recallCap: DEFAULT_RETENTION_CONFIG.recallLogMaxRows,
        curationRows: Number(curCountRow && curCountRow.n) || 0,
        curationCap: DEFAULT_RETENTION_CONFIG.curationLogMaxTotal,
      },
      dbStats: {
        ...dbSt,
        curationLog: Number(curCountRow && curCountRow.n) || 0,
      },
    };
    if (sessionDetail) result.sessionDetail = sessionDetail;
    return result;
  }

  return { getCockpitAnalytics };
}
