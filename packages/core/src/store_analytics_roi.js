/**
 * store_analytics_roi.js — Pure in-memory multi-turn ROI, sawtooth history & session row builders.
 * Split from store_analytics.js (Wave 16A); strictly zero SQL.
 */
import { computeMultiTurnEventRoi, summarizeMultiTurnSavings } from "./tokens.js";

const MIN_MS = 60 * 1000;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const GRAN_PRESETS = {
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

export function percentileSorted(arr, p) {
  if (!arr || !arr.length) return 0;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * p) - 1));
  return Math.round(arr[idx] * 100) / 100;
}

function sumGateStepsInWindow(ticks, startExclusive, endInclusive) {
  if (!ticks || !ticks.length || endInclusive <= startExclusive) return 0;
  let lo = 0;
  let hi = ticks.length;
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
}

/** 2b) 多轮真实节约核算（纯内存计算：基于同会话后续 gate_events 实际观测步数 S_i，O(N log G)）。 */
export function computeMultiTurnRoiAndSawtooth({
  sessAppliedEvents,
  sessGateTicks,
  sessMap,
  sid,
  now,
  gateLogMaxAgeDays,
}) {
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
      const agedFallback = observedSteps === 0 && (now - ev.ts) > gateLogMaxAgeDays * DAY_MS;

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

  return {
    globalMultiTurn: summarizeMultiTurnSavings(scopedMultiTurnEvents),
    sidSavingsEvents,
    sidSawtoothHistory,
  };
}

export function buildBySessionRows(sessMap) {
  return [...sessMap.values()].map((s) => {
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
}

export function buildSessionDetail({
  sid,
  sidSavingsEvents,
  sidSawtoothHistory,
  gateSum,
  criteriaFail,
  recallFunnel,
  kpiCk,
  pruneDurSum,
  pruneDurCnt,
}) {
  if (!sid) return null;
  return {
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
  };
}
