#!/usr/bin/env node
/**
 * smoke_v68_workbench_v2_roi.mjs — 工作台 v2 专项验证：
 *   [1] @resido/core 多轮真实节约核算（尾轮负收益、多轮放大回本、反事实 12 步封顶、>7天降级兜底、双口径核算）
 *   [2] store.getCockpitAnalytics() 多轮聚合、单会话 sessionDetail 账单/锯齿/4阶段实况、旧口径零回归
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  computeMultiTurnEventRoi,
  summarizeMultiTurnSavings,
  DEFAULT_COUNTERFACTUAL_STEP_CAP,
} from "../../core/src/tokens.js";
import { openStore } from "../../core/src/store.js";
import {
  registerV2Routes,
  createLivePulseCollector,
  PULSE_GLOBAL_MAX,
  PULSE_SESSION_MAX,
} from "../lib/v2_api.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

console.log("\n[1] 多轮真实节约核算纯函数 (tokens.js)");
{
  // 1a. 尾轮换页：S_i = 0（换页后未再继续对话）→ 诚实记为负收益并标 tailUnpaid=true
  const tail = computeMultiTurnEventRoi({
    savedTokens: 30000,
    afterTokens: 10000,
    llmInputTokens: 6000,
    llmOutputTokens: 400,
    cachedInputTokens: 2000,
    isPrune: false,
    observedSteps: 0,
    agedFallback: false,
  });
  ok(tail.tailUnpaid === true && tail.effectiveSteps === 0, "尾轮换页 S_i=0 标记 tailUnpaid=true 且有效步数为 0");
  ok(tail.realPromptNetSaved === -6400, `尾轮换页少发净节约如实记负（got=${tail.realPromptNetSaved}）`);
  ok(tail.realKvNetSaved < 0 && tail.paidBackKv === false, `尾轮换页 KV 净节约如实记负（got=${tail.realKvNetSaved}）`);

  // 1b. 多轮活跃会话：S_i = 8 步 → 真实复利回本
  const multi = computeMultiTurnEventRoi({
    savedTokens: 30000,
    afterTokens: 10000,
    llmInputTokens: 6000,
    llmOutputTokens: 400,
    cachedInputTokens: 2000,
    isPrune: false,
    observedSteps: 8,
  });
  ok(multi.effectiveSteps === 8 && multi.wasCapped === false, "S_i=8 未触发封顶");
  ok(multi.realPromptNetSaved === 30000 * 8 - 6400, `S_i=8 少发净节约精确核算（got=${multi.realPromptNetSaved}）`);
  ok(multi.realKvNetSaved > 0 && multi.paidBackKv === true, `S_i=8 KV 折算净节约正向回本（got=${multi.realKvNetSaved}, roi=${multi.roiMultiple}x）`);

  // 1c. 超长会话反事实封顶：S_i = 35 → 封顶至 DEFAULT_COUNTERFACTUAL_STEP_CAP (12)
  const capped = computeMultiTurnEventRoi({
    savedTokens: 20000,
    afterTokens: 8000,
    llmInputTokens: 5000,
    llmOutputTokens: 300,
    observedSteps: 35,
  });
  ok(capped.effectiveSteps === DEFAULT_COUNTERFACTUAL_STEP_CAP && capped.wasCapped === true && capped.observedSteps === 35,
    `超长会话 S_i=35 正确封顶至 ${DEFAULT_COUNTERFACTUAL_STEP_CAP} 步且保留原始步数 35`);

  // 1d. >7 天历史记录无 gate 日志时走 aged_fallback
  const aged = computeMultiTurnEventRoi({
    savedTokens: 25000,
    afterTokens: 8000,
    llmInputTokens: 5000,
    llmOutputTokens: 300,
    observedSteps: 0,
    agedFallback: true,
  });
  ok(aged.stepsSource === "aged_fallback" && aged.effectiveSteps === 3 && aged.tailUnpaid === false,
    "超 7 天无 gate 记录走 aged_fallback=3 步且不误判为尾轮未回本");

  // 1e. 汇总
  const sum = summarizeMultiTurnSavings([tail, multi, capped, aged]);
  ok(sum.totalAppliedPages === 4 && sum.tailUnpaidCount === 1 && sum.cappedCount === 1 && sum.agedFallbackCount === 1,
    "summarizeMultiTurnSavings 精准汇总总页数、尾轮数、封顶数与历史降级数");
}

console.log("\n[2] store.getCockpitAnalytics() 多轮真实核算与 sessionDetail");
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v68-roi-"));
  const store = openStore(tmpDir);
  try {
    const now = Date.now();
    const tBase = now - 3 * 3600 * 1000;

    // 会话 A：第 1 次换页后继续跑 6 步（回本），第 2 次换页在末尾无后续步（尾轮未回本）
    store.recordCheckpoint({
      sessionId: "ses-multi-a",
      triggerSource: "snr",
      triggerBasis: "snr=0.22",
      distillMode: "llm-delta",
      model: "deepseek-chat",
      status: "applied",
      beforeTokens: 52000,
      afterTokens: 12000,
      durationMs: 420,
      snrBefore: 0.22,
      pressureRatioBefore: 0.44,
      llmInputTokens: 4000,
      llmOutputTokens: 300,
      llmCachedTokens: 1500,
      usageSource: "provider",
      createdAt: tBase,
    });
    // 6 步 gate_events 在第 1 次换页之后、第 2 次换页之前
    store.recordGateEvent({
      sessionId: "ses-multi-a",
      verdict: "optimal_agg",
      count: 5,
      checkMs: 1.2,
      createdAt: tBase + 10 * 60 * 1000,
    });
    store.recordGateEvent({
      sessionId: "ses-multi-a",
      verdict: "optimal",
      count: 1,
      checkMs: 1.5,
      createdAt: tBase + 25 * 60 * 1000,
    });
    // 第 2 次换页（尾轮，之后无 gate_events）
    store.recordCheckpoint({
      sessionId: "ses-multi-a",
      triggerSource: "pressure",
      triggerBasis: "pressure=0.46",
      distillMode: "llm-delta",
      model: "deepseek-chat",
      status: "applied",
      beforeTokens: 48000,
      afterTokens: 16000,
      durationMs: 390,
      snrBefore: 0.31,
      pressureRatioBefore: 0.46,
      llmInputTokens: 4200,
      llmOutputTokens: 320,
      llmCachedTokens: 1200,
      usageSource: "provider",
      createdAt: tBase + 60 * 60 * 1000,
    });

    const globalData = store.getCockpitAnalytics({ range: "24h", now });
    ok(globalData.multiTurn && globalData.checkpoints.multiTurn, "全局 cockpit 同时输出顶层与 checkpoints.multiTurn");
    ok(globalData.multiTurn.totalAppliedPages === 2, `总换页次数=2（got=${globalData.multiTurn.totalAppliedPages}）`);
    ok(globalData.multiTurn.paidBackCount === 1 && globalData.multiTurn.tailUnpaidCount === 1,
      `精确识别 1 次已回本 + 1 次尾轮未回本（paid=${globalData.multiTurn.paidBackCount}, tail=${globalData.multiTurn.tailUnpaidCount}）`);
    ok(globalData.multiTurn.observedAvgSteps === 3, `平均观测有效步数=(6+0)/2=3（got=${globalData.multiTurn.observedAvgSteps}）`);
    ok(globalData.checkpoints.totalSavedTokens === 72000 && globalData.checkpoints.netSaved3Steps > 0,
      "既有静态/3步 ROI 字段 100% 保持原值无回归");
    ok(!globalData.sessionDetail, "全局查询省略 sessionDetail 保持响应体精简");

    const sessRow = globalData.bySession.find((s) => s.sessionId === "ses-multi-a");
    ok(sessRow && sessRow.multiTurn && sessRow.multiTurn.pages === 2 && sessRow.multiTurn.tailUnpaid === 1,
      "bySession 精确挂载紧凑单会话 multiTurn 汇总");

    // 单会话查询返回完整 sessionDetail（账单 + 锯齿 + 4 阶段实况）
    const singleData = store.getCockpitAnalytics({ range: "24h", sessionId: "ses-multi-a", now });
    ok(singleData.sessionDetail && singleData.sessionDetail.sessionId === "ses-multi-a", "单会话查询输出 sessionDetail");
    ok(singleData.sessionDetail.savingsEvents.length === 2, "savingsEvents 返回按时间倒序的 2 笔多轮明细");
    ok(singleData.sessionDetail.savingsEvents[0].tailUnpaid === true && singleData.sessionDetail.savingsEvents[1].observedSteps === 6,
      "明细顺序与每笔观测步数精确无误（最新尾轮 0 步，前次 6 步）");
    ok(singleData.sessionDetail.sawtoothHistory.length === 4, "sawtoothHistory 为每次换页生成 before/after 双点（2×2=4 点）");
    ok(singleData.sessionDetail.sawtoothHistory.filter((p) => String(p.event || "").endsWith("_after")).every((p) => p.snr === null),
      "sawtoothHistory 历史 *_after 点不编造假 +18% SNR（无实测值时如实置 null）");
    ok(singleData.sessionDetail.runtimeStages.gate.checks === 6 && singleData.sessionDetail.runtimeStages.pages.applied === 2,
      "runtimeStages 精确汇聚守门、召回、瘦身与换页实况");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log("\n[3] 轻量实时脉搏 RingBuffer 与 /api/resido/v2/live-pulse 路由");
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v68-pulse-"));
  const store = openStore(tmpDir);
  try {
    // 3a. RingBuffer 严格上限验证
    const collector = createLivePulseCollector({ bridgeDir: tmpDir });
    const t0 = Date.now() - 600_000;
    for (let i = 0; i < 420; i++) {
      collector.pushGlobal({ ts: t0 + i * 1000, cumSaved: i * 100, deltaSaved: 100, maxPressure: 0.35, avgPressure: 0.28, activeCount: 2 });
    }
    const sessCount = PULSE_SESSION_MAX + 60;
    for (let i = 0; i < sessCount; i++) {
      collector.pushSession("ses-live-1", { ts: t0 + i * 500, pressure: 0.2 + (i % 20) * 0.01, snr: 0.65, tokens: 25000, maxTokens: 128000 });
    }
    const qAll = collector.query({});
    ok(qAll.globalPoints.length === PULSE_GLOBAL_MAX, `全局缓冲严格封顶为 ${PULSE_GLOBAL_MAX} 点（got=${qAll.globalPoints.length}）`);
    const qSess = collector.query({ sessionId: "ses-live-1" });
    ok(qSess.sessionPoints.length === PULSE_SESSION_MAX, `单会话缓冲严格封顶为 ${PULSE_SESSION_MAX} 点（got=${qSess.sessionPoints.length}）`);

    // 3b. sinceTs 增量拉取仅返回新增点
    const cutTs = qAll.globalPoints[qAll.globalPoints.length - 3].ts;
    const qInc = collector.query({ sinceTs: cutTs, sessionId: "ses-live-1" });
    ok(qInc.globalPoints.length === 2, `sinceTs 增量拉取精确返回最新 2 点（got=${qInc.globalPoints.length}）`);
    ok(JSON.stringify(qInc).length < 2048, `增量响应体积严格 < 2KB（got=${JSON.stringify(qInc).length}B）`);

    // 3c. 路由注册双路径（主路径 + 兼容别名）+ 排除子代理污染
    const routes = new Map();
    const mainSess = {
      id: "ses-main-live",
      header: { id: "ses-main-live", kind: "chat" },
      surface: { nodes: [{ seq: 1, type: "user/message", content: "hello" }] },
      eventAt: (seq) => (seq === 1 ? { seq: 1, type: "user/message", content: "hello" } : null),
    };
    const subSess = {
      id: "ses-sub-noise",
      header: { id: "ses-sub-noise", origin: "subagent", delegationDepth: 1 },
      surface: { nodes: [] },
      eventAt: () => null,
    };
    const fakeCtx = {
      connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => routes.delete(spec.path); } } },
      sessions: { list: () => [mainSess, subSess] },
    };
    const disposeRoutes = registerV2Routes(fakeCtx, {
      bridgeDir: tmpDir,
      store,
      pressureFn: () => ({ currentTokens: 48000, contextWindow: 128000 }),
      enablePulseTimer: false,
    });
    ok(routes.has("/api/resido/v2/live-pulse") && routes.has("/api/contextledger/v2/live-pulse"),
      "同时精确注册 /api/resido/v2/live-pulse 与 /api/contextledger/v2/live-pulse 别名");

    store.recordGateEvent({
      sessionId: "ses-main-live",
      verdict: "suboptimal",
      criteria: { constitution: true, mustKeep: true, budget: true, focus: false, redundancy: true, recent: true },
      checkMs: 1.4,
      createdAt: Date.now(),
    });
    const r1 = await routes.get("/api/resido/v2/live-pulse")({ url: "http://local/api/resido/v2/live-pulse?windowHours=8&sessionId=ses-main-live" });
    const j1 = JSON.parse(await r1.text());
    ok(j1.ok === true && j1.liveMeta.activeCount === 1, `仅采集 1 个主活会话，自动剔除子代理（activeCount=${j1.liveMeta.activeCount}）`);
    ok(j1.windowMs === 8 * 3600 * 1000, `live-pulse 默认/显式 8H 滚动窗口精确返回 windowMs=8H（got=${j1.windowMs}）`);
    ok(Array.isArray(j1.sessionPoints) && j1.sessionPoints.length >= 1, "单会话实时锯齿点位已就绪");
    ok(j1.sessionGate && j1.sessionGate.verdict === "suboptimal" && Array.isArray(j1.sessionGate.failedCriteria) && j1.sessionGate.failedCriteria.includes("focus"),
      `单会话 live-pulse 精确附带最新守门触发状态 sessionGate（failed=${JSON.stringify(j1.sessionGate && j1.sessionGate.failedCriteria)}）`);

    const r24 = await routes.get("/api/resido/v2/live-pulse")({ url: "http://local/api/resido/v2/live-pulse?windowHours=24&buckets=24h" });
    const j24 = JSON.parse(await r24.text());
    ok(j24.ok === true && j24.buckets24h && Array.isArray(j24.buckets24h.buckets) && j24.buckets24h.buckets.length === 144,
      `buckets=24h 精确输出 144 个 10m 细粒度堆叠分桶覆盖完整 24H（got=${j24.buckets24h && j24.buckets24h.buckets && j24.buckets24h.buckets.length}）`);

    const rAlias = await routes.get("/api/contextledger/v2/live-pulse")({ url: `http://local/api/contextledger/v2/live-pulse?sinceTs=${j1.latestTs}` });
    const jAlias = JSON.parse(await rAlias.text());
    ok(jAlias.ok === true && jAlias.globalPoints.length === 0, "兼容别名路径增量查询行为完全一致");

    // 3c2. /api/resido/v2/timeline 单会话严格隔离 + 无总条数纯游标分页；/api/resido/v2/savings 全周期不截断游标分页
    const nowScope = Date.now();
    store.recordCheckpoint({ id: "ck-scope-1", sessionId: "ses-scope-a", status: "applied", beforeTokens: 15000, afterTokens: 6000, createdAt: nowScope - 2000 });
    store.recordCheckpoint({ id: "ck-scope-2", sessionId: "ses-scope-b", status: "applied", beforeTokens: 18000, afterTokens: 7000, createdAt: nowScope - 1000 });
    store.recordCheckpoint({ id: "ck-scope-old", sessionId: "ses-scope-a", status: "applied", beforeTokens: 16000, afterTokens: 6500, createdAt: nowScope - 3 * 24 * 3600 * 1000 });
    const tlRoute = routes.get("/api/resido/v2/timeline");
    const jTlAll = JSON.parse(await (await tlRoute({ url: "http://local/api/resido/v2/timeline?type=all&limit=20&hideNoise=1" })).text());
    const jTlStrictEmpty = JSON.parse(await (await tlRoute({ url: "http://local/api/resido/v2/timeline?type=all&limit=20&strictSession=1" })).text());
    const jTlScopeAP1 = JSON.parse(await (await tlRoute({ url: "http://local/api/resido/v2/timeline?type=all&limit=1&strictSession=1&sessionId=ses-scope-a&hideNoise=1" })).text());
    ok(jTlAll.events.some((e) => e.sessionId === "ses-scope-a") && jTlAll.events.some((e) => e.sessionId === "ses-scope-b") && jTlAll.totalCount === undefined,
      "全局 timeline 无 sessionId 时返回全部会话运作记录，且不额外计算 totalCount");
    ok(jTlStrictEmpty.ok === true && jTlStrictEmpty.events.length === 0,
      "strictSession=1 但未传 sessionId 时返回空列表，杜绝意外泄漏全部会话");
    ok(jTlScopeAP1.events.length === 1 && jTlScopeAP1.hasMore === true && jTlScopeAP1.nextBeforeTs != null && jTlScopeAP1.events.every((e) => e.sessionId === "ses-scope-a"),
      "单会话 timeline 全周期按 limit=1 游标返回第 1 批且 hasMore=true");
    const jTlScopeAP2 = JSON.parse(await (await tlRoute({ url: `http://local/api/resido/v2/timeline?type=all&limit=1&strictSession=1&sessionId=ses-scope-a&hideNoise=1&beforeTs=${jTlScopeAP1.nextBeforeTs}&beforeKeys=${encodeURIComponent((jTlScopeAP1.nextBeforeKeys || []).join(","))}` })).text());
    ok(jTlScopeAP2.events.length === 1 && jTlScopeAP2.hasMore === false && jTlScopeAP2.events[0].sessionId === "ses-scope-a",
      "单会话 timeline 游标追加第 2 批后覆盖全周期历史并正确结束 hasMore=false");

    const savRoute = routes.get("/api/resido/v2/savings");
    ok(!!savRoute && routes.has("/api/contextledger/v2/savings"), "同时注册 /api/resido/v2/savings 与兼容别名");
    const jSavP1 = JSON.parse(await (await savRoute({ url: "http://local/api/resido/v2/savings?sessionId=ses-scope-a&limit=1" })).text());
    ok(jSavP1.ok === true && jSavP1.events.length === 1 && jSavP1.hasMore === true && jSavP1.nextBeforeTs != null && jSavP1.totalCount === undefined,
      "/api/resido/v2/savings 按当前会话全周期游标分页返回第 1 批且不查 totalCount");
    const jSavP2 = JSON.parse(await (await savRoute({ url: `http://local/api/resido/v2/savings?sessionId=ses-scope-a&limit=1&beforeTs=${jSavP1.nextBeforeTs}&beforeId=${encodeURIComponent(jSavP1.nextBeforeId || "")}` })).text());
    ok(jSavP2.ok === true && jSavP2.events.length === 1 && jSavP2.hasMore === false && jSavP2.events[0].id === "ck-scope-old",
      "/api/resido/v2/savings 游标追加第 2 批完整返回 3 天前历史账单（突破原 24H/30 条截断）");

    // 3d. 变化感知防冲刷：连续 3s 静默采样不膨胀刷空 8H 历史，压力显著变化立即落点
    const idleCollector = createLivePulseCollector({
      bridgeDir: tmpDir,
      pressureFn: (s) => ({ pressureTokens: s._tok, contextWindow: 128000 }),
    });
    const liveS = { id: "ses-idle-1", header: { id: "ses-idle-1", kind: "chat" }, _tok: 32000, surface: { nodes: [{ seq: 1 }] } };
    const idleCtx = { sessions: { list: () => [liveS] } };
    const baseT = Date.now() - 300_000;
    for (let k = 0; k < 20; k++) {
      idleCollector.sampleLiveSessions(idleCtx, { now: baseT + k * 3000 });
    }
    const afterIdleCnt = idleCollector.query({}).globalPoints.length;
    ok(afterIdleCnt === 1, `连续 20 次（60s）无变化 3s 采样压缩为 1 点不冲刷 8H 历史（got=${afterIdleCnt}）`);
    liveS._tok = 44000; // +9.4% 压力跃迁
    idleCollector.sampleLiveSessions(idleCtx, { now: baseT + 63_000 });
    const afterJumpCnt = idleCollector.query({}).globalPoints.length;
    ok(afterJumpCnt === 2, `压力变化 >=0.2% 立即实时落点（got=${afterJumpCnt}）`);
    idleCollector.dispose();

    // 3e. 全局唯一真源（SSOT）元数据契约校验：/settings 下发 defaults + bounds，/cockpit 下发 hardCeiling + retentionDays
    const rSet = await routes.get("/api/resido/v2/settings")({ method: "GET", url: "http://local/api/resido/v2/settings" });
    const jSet = JSON.parse(await rSet.text());
    ok(jSet.ok === true
      && jSet.defaults && jSet.defaults.llmDistill && jSet.defaults.llmDistill.maxTokens === 2400
      && jSet.defaults.trigger && jSet.defaults.trigger.keepRecentTurns === 2
      && jSet.bounds && Array.isArray(jSet.bounds.imgKeepRecent) && jSet.bounds.imgKeepRecent[0] === 0 && jSet.bounds.imgKeepRecent[1] === 16
      && Array.isArray(jSet.bounds.keepRecentTurns) && jSet.bounds.keepRecentTurns[0] === 1 && jSet.bounds.keepRecentTurns[1] === 6,
      "/settings 精确下发后端 SSOT defaults(llmMaxTok=2400, keepRecentTurns=2) 与 bounds(imgKeepRecent=0..16)");
    const rCk = await routes.get("/api/resido/v2/cockpit")({ method: "GET", url: "http://local/api/resido/v2/cockpit?range=24h" });
    const jCk = JSON.parse(await rCk.text());
    ok(jCk.ok === true && jCk.engineStatus && jCk.engineStatus.hardCeiling === 0.50 && jCk.engineStatus.retentionDays === 7,
      "/cockpit engineStatus 精确下发内核 SSOT hardCeiling=0.50 与 retentionDays=7");
    const rPostSet = await routes.get("/api/resido/v2/settings")({
      method: "POST",
      url: "http://local/api/resido/v2/settings",
      json: async () => ({ pruner: { waterlineBulkRatio: 0.65, waterlineHighValueRatio: 0.40 } }),
    });
    const jPostSet = JSON.parse(await rPostSet.text());
    ok(jPostSet.ok === true && jPostSet.pruner && jPostSet.pruner.waterlineBulkRatio === 0.65 && jPostSet.pruner.waterlineHighValueRatio === 0.65,
      "POST /settings 强制滞回水线不变式（waterlineHighValueRatio >= waterlineBulkRatio），消灭保存值与运行值不一致");

    collector.dispose();
    ok(collector.query({}).globalPoints.length === 0, "collector.dispose() 清空全部内存缓冲零残留");
    disposeRoutes();
    ok(!routes.has("/api/resido/v2/live-pulse"), "disposeRoutes() 完整回收路由注册");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log("\n[4] client.js VM 无头渲染：全局驾驶舱 + 单会话驾驶舱（4段追踪/清晰工作记忆/多轮账单）+ 窄侧栏自动折叠");
{
  const clientCode = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"),
    "utf8"
  );
  let activeFiber = null;
  let pendingEffects = [];
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c != null && c !== false && c !== true) };
    },
    useState(init) {
      const f = activeFiber;
      const idx = f.hookIdx++;
      if (!(idx in f.hooks)) f.hooks[idx] = typeof init === "function" ? init() : init;
      const setState = (next) => { f.hooks[idx] = typeof next === "function" ? next(f.hooks[idx]) : next; };
      return [f.hooks[idx], setState];
    },
    useEffect(fn, deps) {
      const f = activeFiber;
      const idx = f.hookIdx++;
      const prev = f.hooks[idx];
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps)
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      f.hooks[idx] = { deps };
      if (changed) pendingEffects.push(fn);
    },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useRef(init) {
      const f = activeFiber;
      const idx = f.hookIdx++;
      if (!(idx in f.hooks)) f.hooks[idx] = { current: init };
      return f.hooks[idx];
    },
  };

  const now = Date.now();
  const mockData = {
    "/api/resido/v2/sessions": {
      ok: true,
      sessions: [{ sessionId: "ses-vm-1", title: "单会话联调", live: true, stateKind: "live", activeMemories: 4, lastActivityAt: now }],
    },
    "/api/resido/v2/live-pulse": {
      ok: true, now, latestTs: now,
      globalPoints: [{ ts: now - 60000, cumSaved: 120000, deltaSaved: 30000, maxPressure: 0.36, avgPressure: 0.31, activeCount: 1, pageEvt: 1, pruneEvt: 0 }],
      sessionPoints: [{ ts: now - 60000, pressure: 0.36, snr: 0.62, tokens: 46000, maxTokens: 128000, event: "page", deltaTokens: 30000 }],
      liveMeta: { activeCount: 1, maxPressure: 0.36, avgPressure: 0.31 },
    },
    "/api/resido/v2/cockpit": {
      ok: true, range: "24h",
      engineStatus: { pluginGate: "on", pressureCeiling: 0.42, snrThreshold: 0.35 },
      liveSummary: { liveCount: 1, observedCount: 1, totalSessions: 1, maxPressureRatio: 0.45, warnCount: 1 },
      checkpoints: { totalSavedTokens: 40000, savedPageTokens: 30000, savedPruneTokens: 10000, appliedPages: 2, prunePasses: 1, rolledBack: 0, llmPages: 2, realUsagePages: 2, kvCachePenaltyEst: 3200, avgBreakEvenSteps: 0.25 },
      multiTurn: { rawReleasedTokens: 40000, realPromptNetSaved: 185000, realKvNetSaved: 58000, observedAvgSteps: 4.5, totalAppliedPages: 2, paidBackCount: 1, paybackRate: 0.5, tailUnpaidCount: 1, stepCap: 12, cacheEffFactor: 0.37 },
      gate: { summary: { checks: 20, optimal: 19, suboptimal: 1, passRate: 0.95, avgMs: 1.1 }, criteriaFail: { budget: 1 } },
      recall: { funnel: { checks: 6, injected: 4, cited: 3, citationRate: 0.75, avgInjectedTokens: 210 } },
      memories: { active: 4, locked: 2 },
      timeline: { unit: "30m 桶", granularity: "30m", buckets: [{ startMs: now - 1800000, endMs: now, pageTok: 30000, pruneTok: 10000, gateRate: 0.95 }] },
      sessions: [{ sessionId: "ses-vm-1", title: "单会话联调", stateKind: "live", pressureRatio: 0.45, pressureTokens: 57600, contextWindow: 128000, snr: 0.32, activeMemories: 4, lockedMemories: 2, noiseBreakdown: { tool: 12000, host: 4000, dup: 2000, media: 0 }, multiTurn: { promptNet: 185000, kvNet: 58000, avgSteps: 4.5, paidBack: 1, pages: 2, tailUnpaid: 1, roiX: 5.2 }, lastActivityAt: now }],
      sessionDetail: {
        sessionId: "ses-vm-1",
        sawtoothHistory: [{ ts: now - 120000, pressureRatio: 0.45, snr: 0.28, event: "page_before" }, { ts: now - 119999, pressureRatio: 0.22, snr: 0.65, event: "page_after" }],
        runtimeStages: {
          gate: { checks: 20, optimal: 19, suboptimal: 1, passRate: 0.95, avgMs: 1.1 },
          recall: { checks: 6, injected: 4, cited: 3, citationRate: 0.75, avgInjectedTokens: 210 },
          prune: { passes: 1, savedTokens: 10000, avgMs: 2.3 },
          pages: { applied: 2, rolledBack: 0 },
        },
        savingsEvents: [
          { ts: now - 60000, isPrune: false, savedTokens: 10000, observedSteps: 0, effectiveSteps: 0, wasCapped: false, stepsSource: "observed", distillRawTokens: 4200, kvPenalty: 1800, realPromptNetSaved: -4200, realKvNetSaved: -6000, paidBackPrompt: false, paidBackKv: false, tailUnpaid: true },
          { ts: now - 300000, isPrune: false, savedTokens: 30000, observedSteps: 18, effectiveSteps: 12, wasCapped: true, stepsSource: "observed", distillRawTokens: 5000, kvPenalty: 3000, realPromptNetSaved: 355000, realKvNetSaved: 125000, paidBackPrompt: true, paidBackKv: true, tailUnpaid: false },
        ],
      },
      selfObs: { dbBytes: 81920 },
    },
    "/api/resido/v2/workspace": {
      ok: true, sessionId: "ses-vm-1", live: true,
      memories: [
        { id: "g1", slot: "constraint", scope: "session", status: "active", content: "必须先测后发", userLocked: true },
        { id: "p1", slot: "progress", scope: "session", status: "active", content: "已完成 Phase 6", userLocked: false },
      ],
      mustKeep: { status: "ok", total: 1, items: [{ id: "WI-1", state: "working", title: "核心护栏工单" }] },
      hostInstructions: { totalSources: 1, totalTokens: 300, sources: [{ id: "h1", label: "AGENTS.md", tokens: 300, summaryLines: ["仅改 resido"] }] },
      renderedWorkingSet: { text: "mock ws", tokens: 640, maxTokens: 2400 },
      resolved: [], recentCheckpoints: [],
    },
    "/api/resido/v2/savings": {
      ok: true,
      events: [
        { id: "sav-1", ts: now - 60000, isPrune: false, savedTokens: 10000, observedSteps: 0, effectiveSteps: 0, wasCapped: false, stepsSource: "observed", distillRawTokens: 4200, kvPenalty: 1800, realPromptNetSaved: -4200, realKvNetSaved: -6000, paidBackPrompt: false, paidBackKv: false, tailUnpaid: true },
        { id: "sav-2", ts: now - 300000, isPrune: false, savedTokens: 30000, observedSteps: 18, effectiveSteps: 12, wasCapped: true, stepsSource: "observed", distillRawTokens: 5000, kvPenalty: 3000, realPromptNetSaved: 355000, realKvNetSaved: 125000, paidBackPrompt: true, paidBackKv: true, tailUnpaid: false },
        ...Array.from({ length: 30 }, (_, i) => ({
          id: `sav-old-${i}`,
          ts: now - (2 * 24 * 3600 * 1000) - i * 60000,
          isPrune: false,
          savedTokens: 18000,
          observedSteps: 6,
          effectiveSteps: 6,
          wasCapped: false,
          stepsSource: "observed",
          distillRawTokens: 3000,
          kvPenalty: 1200,
          realPromptNetSaved: 105000,
          realKvNetSaved: 42000,
          paidBackPrompt: true,
          paidBackKv: true,
          tailUnpaid: false,
        })),
      ],
    },
    "/api/resido/v2/timeline": {
      ok: true,
      hasMore: false,
      events: [
        { kind: "checkpoint", ts: now - 30000, sessionId: "ses-vm-1", sessionTitle: "单会话联调", data: { id: "ck-vm-1", status: "applied", triggerSource: "snr-degraded", distillMode: "llm-delta", beforeTokens: 32000, afterTokens: 12000, durationMs: 850 } },
        { kind: "checkpoint", ts: now - 15000, sessionId: "ses-vm-other", sessionTitle: "其它会话记录", data: { id: "ck-vm-2", status: "applied", triggerSource: "snr-degraded", distillMode: "llm-delta", beforeTokens: 28000, afterTokens: 10000, durationMs: 720 } },
        ...Array.from({ length: 18 }, (_, i) => ({
          kind: "checkpoint",
          ts: now - (3 * 24 * 3600 * 1000) - i * 60000,
          sessionId: "ses-vm-1",
          sessionTitle: "单会话联调",
          data: { id: `ck-vm-old-${i}`, status: "applied", triggerSource: "snr-degraded", distillMode: "llm-delta", beforeTokens: 20000, afterTokens: 9000, durationMs: 600 },
        })),
      ],
    },
  };

  let loaded = null;
  const fetchedUrls = [];
  const sandbox = {
    window: { __ModuleLoader__: { load(m) { loaded = m.factory((n) => (n === "react" ? fakeReact : {})); } }, addEventListener: () => {}, removeEventListener: () => {} },
    fetch: async (url) => {
      fetchedUrls.push(String(url || ""));
      const p = String(url || "").split("?")[0];
      let body = mockData[p] || { ok: true };
      if (p === "/api/resido/v2/timeline") {
        const u = new URL(String(url || ""), "http://local");
        const qSid = u.searchParams.get("sessionId");
        const strict = u.searchParams.get("strictSession") === "1";
        const sinceMs = Number(u.searchParams.get("sinceMs")) || 0;
        const beforeTs = Number(u.searchParams.get("beforeTs")) || 0;
        const lim = Math.max(1, Number(u.searchParams.get("limit")) || 12);
        const allEvs = (body && body.events) || [];
        let evs = strict && !qSid ? [] : (qSid ? allEvs.filter((e) => e.sessionId === qSid) : allEvs);
        if (sinceMs > 0) evs = evs.filter((e) => (e.ts || 0) >= sinceMs);
        const afterCur = beforeTs > 0 ? evs.filter((e) => (e.ts || 0) < beforeTs) : evs;
        const page = afterCur.slice(0, lim);
        const hasMore = afterCur.length > lim;
        body = { ...body, events: page, hasMore, nextBeforeTs: hasMore ? page[page.length - 1].ts : null, nextBeforeKeys: [] };
      } else if (p === "/api/resido/v2/savings") {
        const u = new URL(String(url || ""), "http://local");
        const beforeTs = Number(u.searchParams.get("beforeTs")) || 0;
        const lim = Math.max(1, Number(u.searchParams.get("limit")) || 20);
        const allEvs = (body && body.events) || [];
        const afterCur = beforeTs > 0 ? allEvs.filter((e) => (e.ts || 0) < beforeTs) : allEvs;
        const page = afterCur.slice(0, lim);
        const hasMore = afterCur.length > lim;
        body = { ok: true, events: page, hasMore, nextBeforeTs: hasMore ? page[page.length - 1].ts : null, nextBeforeId: hasMore ? (page[page.length - 1].id || "") : "" };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {}, URL, console,
  };
  vm.runInNewContext(clientCode, sandbox);
  const slots = [];
  const dispose = loaded.apply({
    slots: {
      inject: (_s, fn) => { fn(); return () => {}; },
      register: (spec, comp) => { slots.push({ spec, comp }); return () => {}; },
    },
    layout: { selectPanel: () => {} },
    uiWorkspace: { openSession: () => {} },
    sidebarRight: { openTab: () => {} },
    sidebarRightTabs: { register: () => () => {} },
  });

  async function hydrateTree(Comp, props, clicks = []) {
    const clickList = Array.isArray(clicks) ? clicks : (clicks ? [clicks] : []);
    const fibers = new Map();
    const collect = (n, acc) => {
      if (n == null || typeof n === "boolean") return;
      if (typeof n === "string" || typeof n === "number") { acc.push(String(n)); return; }
      if (Array.isArray(n)) { for (const x of n) collect(x, acc); return; }
      if (typeof n === "object" && Array.isArray(n.children)) for (const c of n.children) collect(c, acc);
    };
    const findClick = (n, kw) => {
      if (!n || typeof n !== "object") return null;
      if (Array.isArray(n)) { for (const x of n) { const r = findClick(x, kw); if (r) return r; } return null; }
      const own = [];
      collect(n.children, own);
      if (n.type === "button" && own.join("").includes(kw) && typeof n.props.onClick === "function") return n;
      if (Array.isArray(n.children)) { for (const c of n.children) { const r = findClick(c, kw); if (r) return r; } }
      return null;
    };
    const render = (v, key, d = 0) => {
      if (!v || typeof v !== "object" || d > 15) return v;
      if (Array.isArray(v)) return v.map((x, i) => render(x, `${key}[${i}]`, d + 1));
      if (typeof v.type === "function") {
        const fk = `${key}:${v.type.name || "a"}`;
        let f = fibers.get(fk);
        if (!f) { f = { hooks: [], hookIdx: 0 }; fibers.set(fk, f); }
        f.hookIdx = 0;
        const prev = activeFiber;
        activeFiber = f;
        let out;
        try { out = v.type(v.props || {}); } finally { activeFiber = prev; }
        return render(out, fk, d + 1);
      }
      if (Array.isArray(v.children)) return { ...v, children: v.children.map((c, i) => render(c, `${key}.${i}`, d + 1)) };
      return v;
    };
    let tree = null;
    let nextClickIdx = 0;
    const totalIters = 3 + clickList.length * 3;
    for (let i = 0; i < totalIters; i++) {
      pendingEffects = [];
      tree = render(fakeReact.createElement(Comp, props), "r");
      if (nextClickIdx < clickList.length && i === 2 + nextClickIdx * 3) {
        const b = findClick(tree, clickList[nextClickIdx]);
        if (b && !b.props.disabled) b.props.onClick();
        nextClickIdx++;
      }
      const effs = pendingEffects.slice();
      pendingEffects = [];
      for (const fn of effs) fn();
      await new Promise((r) => setTimeout(r, 0));
    }
    const out = [];
    collect(tree, out);
    return { text: out.join("\n"), tree, findButton: (kw) => findClick(tree, kw) };
  }
  async function hydrate(Comp, props, clickText = null) {
    return (await hydrateTree(Comp, props, clickText ? [clickText] : [])).text;
  }

  const mainSlot = slots.find((s) => s.spec && s.spec.name === "main");
  const convSlot = slots.find((s) => s.spec && s.spec.name === "conversation.view");
  const sideSlot = slots.find((s) => s.spec && s.spec.name === "sidebar.right.pane.tab");
  const panelSlot = slots.find((s) => s.spec && s.spec.name === "sidebar.panellist");

  // 多语言标签检查（上下文治理 / Context Governance / コンテキスト管理）
  ok(panelSlot && panelSlot.spec.label() === "上下文治理" && convSlot && convSlot.spec.label() === "上下文治理",
    "zh-CN 会话顶部与侧边栏标签统一为「上下文治理」");
  if (loaded.__i18n) {
    loaded.__i18n.setLocalePref("en");
    ok(panelSlot.spec.label() === "Context Governance" && convSlot.spec.label() === "Context Governance",
      "en 会话顶部与侧边栏标签统一为「Context Governance」");
    loaded.__i18n.setLocalePref("ja");
    ok(panelSlot.spec.label() === "コンテキスト管理" && convSlot.spec.label() === "コンテキスト管理",
      "ja 会话顶部与侧边栏标签统一为「コンテキスト管理」");
    loaded.__i18n.setLocalePref("zh-HK");
    ok(panelSlot.spec.label() === "上下文治理" && convSlot.spec.label() === "上下文治理",
      "zh-HK 会话顶部与侧边栏标签统一为「上下文治理」");
    loaded.__i18n.setLocalePref("zh-TW");
    ok(panelSlot.spec.label() === "上下文治理" && convSlot.spec.label() === "上下文治理",
      "zh-TW 会话顶部与侧边栏标签统一为「上下文治理」");
    loaded.__i18n.setLocalePref("zh-CN");
  }

  fetchedUrls.length = 0;
  const globalP1 = await hydrateTree(mainSlot.comp, mainSlot.spec.inject());
  const globalTlUrls = fetchedUrls.filter((u) => u.startsWith("/api/resido/v2/timeline"));
  const gMoreBtn1 = globalP1.findButton("显示更多");
  ok(globalTlUrls.length > 0 && globalTlUrls.every((u) => !u.includes("sessionId=") && !u.includes("strictSession=1") && !u.includes("sinceMs="))
     && globalP1.text.includes("上下文治理") && !globalP1.text.includes("Resido")
     && globalP1.text.includes("单会话联调") && globalP1.text.includes("其它会话记录")
     && !globalP1.text.includes("运作记录 (") && !globalP1.text.includes("1 / 2") && !globalP1.text.includes("356px")
     && gMoreBtn1 && gMoreBtn1.props.disabled === false,
    "全局驾驶舱左上角统一展示「上下文治理」（零 Resido 内部名），右侧运作记录默认加载 2 屏全会话记录，不展示总条数/页数/像素宽度，并提供可点击「显示更多」");

  const globalP2 = await hydrateTree(mainSlot.comp, mainSlot.spec.inject(), ["显示更多"]);
  ok(globalP2.text.includes("已加载全部") && !globalP2.findButton("显示更多") && globalP2.text.includes("其它会话记录"),
    "全局运作记录点击「显示更多」游标追加剩余记录后收尾为「已加载全部」");

  const globalTxt = await hydrate(mainSlot.comp, mainSlot.spec.inject(), "检视");
  ok(globalTxt.includes("多轮真实净节约") && globalTxt.includes("+185.0K") && globalTxt.includes("尾轮未回本") && globalTxt.includes("多轮真实节约拆解") && globalTxt.includes("近 8H 实时分时") && globalTxt.includes("换页") && globalTxt.includes("瘦身") && globalTxt.includes("召回"),
    "全局驾驶舱 VM 水合渲染：正确展示多轮净节约 +185.0K、近 8H 实时分时与右下角堆叠图例、右侧栏「检视」ROI 公式拆解");

  const warnClickTxt = await hydrate(mainSlot.comp, mainSlot.spec.inject(), "个需关注");
  ok(warnClickTxt.includes("需关注会话列表") && warnClickTxt.includes("单会话联调") && !warnClickTxt.includes("实时上下文锯齿削峰"),
    "点击顶栏「需关注」打开全局右侧栏展示需关注会话列表，而非直接跳转进入单个会话");

  const convTxt = await hydrate(convSlot.comp, convSlot.spec.inject("ses-vm-1"));
  ok(convTxt.includes("● 实时") && convTxt.includes("实时上下文锯齿削峰") && convTxt.includes("10 分钟") && convTxt.includes("30 分钟") && convTxt.includes("8 小时") && convTxt.includes("信号") && convTxt.includes("噪声") && convTxt.includes("削峰") && !convTxt.includes("噪声明火") && convTxt.includes("4 阶段动态运行追踪") && convTxt.includes("✓ 6/6 纯净") && !convTxt.includes("✓ 锁定约束完整") && convTxt.includes("核心护栏") && convTxt.includes("任务推进") && convTxt.includes("Tier 0 固定护栏") && convTxt.includes("记忆注入") && convTxt.includes("~640 tok") && !convTxt.includes("工作集预算占用") && convTxt.includes("运作记录") && !convTxt.includes("仅看异常"),
    "单会话驾驶舱 (conv) VM 水合渲染：保留顶部[实时|24H|7天|全部]分段器、实时图表[10 分钟|30 分钟|8 小时]区间切换、主副分轨脉搏柱图例、只读记忆注入体积标、守门 6 判据纯净态默认折叠单行、融合语义分组工作记忆，且「运作记录」侧边栏默认收起");

  fetchedUrls.length = 0;
  const convOpsOpen = await hydrateTree(convSlot.comp, convSlot.spec.inject("ses-vm-1"), ["运作记录"]);
  const singleTlUrls = fetchedUrls.filter((u) => u.startsWith("/api/resido/v2/timeline"));
  const sMoreBtn1 = convOpsOpen.findButton("显示更多");
  ok(convOpsOpen.text.includes("核心护栏") && convOpsOpen.text.includes("仅看异常") && convOpsOpen.text.includes("仅当前会话")
     && singleTlUrls.length > 0 && singleTlUrls.every((u) => u.includes("strictSession=1") && u.includes("sessionId=ses-vm-1") && !u.includes("sinceMs="))
     && !convOpsOpen.text.includes("其它会话记录")
     && !convOpsOpen.text.includes("1 / 2") && !convOpsOpen.text.includes("共 19 条")
     && sMoreBtn1 && sMoreBtn1.props.disabled === false,
    "单会话「运作记录」默认按 2 屏游标加载当前会话全部记录（绝不含其它会话、不显示总条数/页数），提供「显示更多」");

  const convOpsP2 = await hydrateTree(convSlot.comp, convSlot.spec.inject("ses-vm-1"), ["运作记录", "显示更多"]);
  ok(convOpsP2.text.includes("已加载全部") && !convOpsP2.findButton("显示更多") && !convOpsP2.text.includes("其它会话记录"),
    "单会话运作记录点击「显示更多」游标追加剩余记录后显示「已加载全部」");

  fetchedUrls.length = 0;
  const billP1 = await hydrateTree(convSlot.comp, convSlot.spec.inject("ses-vm-1"), ["多轮节约账单"]);
  const savUrls1 = fetchedUrls.filter((u) => u.startsWith("/api/resido/v2/savings"));
  const billMoreBtn = billP1.findButton("显示更多");
  ok(savUrls1.length > 0 && savUrls1.every((u) => u.includes("sessionId=ses-vm-1"))
     && billP1.text.includes("尾轮未回本") && billP1.text.includes("已回本") && billP1.text.includes("原 18 步封顶")
     && !billP1.text.includes("多轮节约账单 (") && billMoreBtn && billMoreBtn.props.disabled === false,
    "单会话「多轮节约账单」独立游标分页加载当前会话全周期记录（不展示总条数/页数），超 2 屏时提供「显示更多」");

  const billP2 = await hydrateTree(convSlot.comp, convSlot.spec.inject("ses-vm-1"), ["多轮节约账单", "显示更多"]);
  ok(billP2.text.includes("已加载全部") && !billP2.findButton("显示更多") && billP2.text.includes("尾轮未回本"),
    "单会话「多轮节约账单」点击「显示更多」追加全部历史记录后显示「已加载全部」");

  const sideTxt = await hydrate(sideSlot.comp, sideSlot.spec.inject("ses-vm-1"));
  ok(sideTxt.includes("展开图表") && sideTxt.includes("核心护栏") && !sideTxt.includes("4 阶段动态运行追踪"),
    "窄侧栏模式 (sidebar) 默认自动折叠上方图表区，首屏直达清晰版工作记忆");

  dispose();
}

console.log(`\n✅ smoke_v68_workbench_v2_roi 全部通过 (${passed} 项断言)`);
