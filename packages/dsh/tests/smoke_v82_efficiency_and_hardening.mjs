/**
 * smoke_v82_efficiency_and_hardening.mjs — Wave C/B/A 综合效率与加固回归验收：
 *   1. 1M 超大窗低水位热 KV 下 sub-turn 被 subturn-kv-roi-deferred 拦截 + 换页后 2s 内 pruner 联动冷却；
 *      同时验证 128K 压线与零缓存网关仍及时触发 sub-turn（零回归）
 *   2. pruner 4 漏洞与返工闭环：resolveContextWindow 透传、tool-call/thinking 后缀计入、
 *      drainBulkOnPrune 不被旧 HIGH_SIGNAL 提前 break 截断、25KB 测试日志末尾堆栈判 HIGH_SIGNAL、
 *      detectReReadMisses 命中后当轮豁免不再二次误杀
 *   3. ROI 步数真源与 pruneNoiseLogs() 解耦：清理 optimal_agg 后原 observedSteps 与正向净节约完整保留
 *   4. Dead Knobs & 隔离修复：minIntervalSec=20 真实生效、tailTokenBudget 生效、
 *      cold_sessions 遵守 DSH_HOME 且 600 个冷会话仅读取 limit 个标题
 *   5. /v2/live-pulse?buckets=24h 命中 fineBucketsCache（使用 listFinePulseInputs 轻量投影不读 working_set）
 *      + tools.js 默认 7 工具兼容与 toolProfile="core" 3 核心工具精简模式
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { evaluateSubTurnTrigger, writeTriggerConfig } from "@resido/core/snr";
import { classifyToolResult, selectPrunableToolResults, planPruneBatch, writePrunerConfig, detectReReadMisses, TOOL_CLASS } from "@resido/core/pruner";
import { openStore, closeAllStores } from "../lib/store.js";
import { createIntraTurnPruner } from "../lib/pruner.js";
import { createDistiller, resolveContextWindow } from "../lib/distill.js";
import { selectShadowSpan } from "../lib/compact.js";
import { createDshMustKeepProvider } from "../lib/dsh_mustkeep_provider.js";
import { getDefaultMustKeepProvider, setDefaultMustKeepProvider } from "../lib/mustkeep.js";
import { apply as applyDshPlugin } from "../index.js";
import { defaultSessionsRoot, discoverColdSessions } from "../lib/cold_sessions.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { listAvailableModels } from "../lib/llm_distill.js";
import { registerTools } from "../core/tools.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v82-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "gate_switch"), "check\n");

function buildSubTurnSession(opts = {}) {
  const {
    sid = "sess-v82-sub",
    steps = 16,
    cacheReadTokens = 135000,
    inputTokens = 1500,
    contextWindow = 1000000,
    textRepeat = 1400,
  } = opts;
  const evMap = new Map();
  let seq = 1;
  const push = (type, data) => {
    const s = seq++;
    evMap.set(s, { seq: s, time: Date.now() + s, type, data });
    return s;
  };
  push("user/message", { source: { kind: "user" }, content: "分析并重构全部模块" });
  for (let i = 0; i < steps; i++) {
    const cid = `tc_${i}`;
    push("assistant/message", {
      message: { role: "assistant", content: [{ type: "tool-call", id: cid, name: "bash", input: { cmd: `cat log_${i}.txt` } }] },
    });
    push("tool/result", {
      message: {
        role: "tool",
        source: { kind: "tool", callId: cid, toolName: "bash" },
        content: [{ type: "text", text: `LOG_LINE_${i}_0123456789abcdef\n`.repeat(textRepeat) }],
      },
    });
  }
  push("assistant/message", {
    message: { role: "assistant", content: [{ type: "text", text: "阶段检查完成。" }] },
    ...(cacheReadTokens != null ? { usage: { inputTokens, cacheReadTokens, outputTokens: 300 } } : {}),
  });
  return {
    id: sid,
    get seq() { return seq; },
    surface: { get nodes() { return [...evMap.keys()]; } },
    eventAt: (s) => evMap.get(s),
    requestContext: () => ({ contextWindow }),
    requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat" } }),
    append(type, data) {
      const s = seq++;
      evMap.set(s, { seq: s, time: Date.now(), type, data });
      return { seq: s };
    },
    _evMap: evMap,
  };
}

try {
  // =========================================================================
  // [1] 1M 窗 sub-turn KV 门控 + 换页后联动冷却 + 128K/零缓存网关零回归
  // =========================================================================
  console.log("\n[1] 1M 窗 sub-turn KV 门控与换页—瘦身联动冷却");
  {
    const sess1m = buildSubTurnSession({ steps: 16, cacheReadTokens: 185000, inputTokens: 1500, contextWindow: 1000000, textRepeat: 1400 });
    const nodes = [...sess1m.surface.nodes];
    const ev1mWarm = evaluateSubTurnTrigger({
      nodes,
      eventAt: (s) => sess1m.eventAt(s),
      step: 16,
      contextWindow: 1000000,
      pressureTokens: 190000,
      cacheHitRatio: 0.96,
    });
    ok(ev1mWarm.shouldTrigger === false && ev1mWarm.kvDeferred === true && ev1mWarm.reason === "subturn-kv-roi-deferred",
      `1M 窗 19% 水位（含真实尾窗）+ 96% 热 KV 的 sub-turn 被成功拦截（reason=${ev1mWarm.reason}, H=${ev1mWarm.kvBreakEvenSteps}）`);

    const ev1mCold = evaluateSubTurnTrigger({
      nodes,
      eventAt: (s) => sess1m.eventAt(s),
      step: 16,
      contextWindow: 1000000,
      pressureTokens: 190000,
      cacheHitRatio: 0,
    });
    ok(ev1mCold.shouldTrigger === true && ev1mCold.triggerSource === "sub-turn",
      "零缓存网关（0%）同一 1M 会话正常放行 sub-turn");

    const sess128k = buildSubTurnSession({ steps: 14, cacheReadTokens: 52000, inputTokens: 2000, contextWindow: 128000, textRepeat: 900 });
    const ev128k = evaluateSubTurnTrigger({
      nodes: [...sess128k.surface.nodes],
      eventAt: (s) => sess128k.eventAt(s),
      step: 14,
      contextWindow: 128000,
      pressureTokens: 58000,
      cacheHitRatio: 0.95,
    });
    ok(ev128k.shouldTrigger === true && ev128k.reason === "subturn-capacity-ceiling",
      "128K 小窗逼近压力天花板（45%）时穿透 KV 门控及时止暴");

    // 换页后 2s 内 pruner 联动冷却拦截（模拟 session-e610 共振场景）
    writePrunerConfig(bridge, { enabled: true, minStep: 4, keepRecentToolResults: 2, triggerNoiseTokens: 5000, minIntervalMs: 15000, kvGateEnabled: false });
    let appends = 0;
    const origAppend = sess128k.append.bind(sess128k);
    sess128k.append = (t, d, m) => { appends += 1; return origAppend(t, d, m); };
    let nowMs = 1_000_000;
    const foldTs = nowMs - 2000;
    const pruner = createIntraTurnPruner({
      bridgeDir: bridge,
      pressureFn: () => ({ contextWindow: 128000, pressureTokens: 50000 }),
      getLastFoldAtFn: () => foldTs,
      sessionFileFn: () => null,
      now: () => nowMs,
    });
    await pruner.middleware({ step: 14, agent: { session: sess128k } }, async () => ({ ok: true }));
    ok(appends === 0, "换页后 2s 内 pruner 被换页—瘦身联动冷却拦截（零二次劈砍共振）");
  }

  // =========================================================================
  // [2] pruner 4 漏洞与返工闭环
  // =========================================================================
  console.log("\n[2] pruner 4 漏洞修复与 Re-read Miss 同轮豁免闭环");
  {
    // 2a. 25KB 测试日志末尾堆栈判 HIGH_SIGNAL
    const longLog = "PASS trivial spec\n".repeat(1200) + "\nAssertionError: expected 1 to equal 2\n    at foo.test.js:42:9\n";
    ok(longLog.length > 20000, "测试日志长度 >20KB");
    const cls = classifyToolResult({ toolName: "bash", text: longLog });
    ok(cls === "HIGH_SIGNAL", `20KB+ 日志末尾 AssertionError 被首尾双抽样识别为 HIGH_SIGNAL（actual=${cls}）`);

    // 2b. tool-call 参数 + thinking 块计入 suffixFrom
    const evs = new Map();
    const ns = [];
    const add = (type, data) => { const s = ns.length + 1; evs.set(s, { seq: s, type, data }); ns.push(s); return s; };
    add("user/message", { content: "开始" });
    add("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: { cmd: "x" } }] } });
    add("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "c1", toolName: "bash" }, content: [{ type: "text", text: "B".repeat(12000) }] } });
    add("assistant/message", {
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "T".repeat(16000) },
          { type: "tool-call", id: "c2", name: "edit", input: { code: "E".repeat(16000) } },
        ],
      },
    });
    add("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "c2", toolName: "edit" }, content: [{ type: "text", text: "ok" }] } });
    const mockSess = { surface: { nodes: ns }, eventAt: (s) => evs.get(s) };
    const sel = selectPrunableToolResults(mockSess, { keepRecentToolResults: 1, thresholdTokens: 500 });
    ok(sel.surfaceTokens > 8000 && sel.suffixFrom[3] > 6000,
      `thinking + tool-call 大参数被精确计入 surfaceTokens(${sel.surfaceTokens}) 与 suffixFrom[3](${sel.suffixFrom[3]})`);

    // 2c. drainBulkOnPrune 不被排在前面的旧 HIGH_SIGNAL 提前 break 截断
    const candidates = [
      { seq: 1, nodeIdx: 1, toolClass: "HIGH_SIGNAL", savedTok: 3000, utility: 0.05, pruned: { strategy: "head-tail" } },
      { seq: 2, nodeIdx: 2, toolClass: "BULK", savedTok: 13000, utility: 0.12, pruned: { strategy: "head-tail" } },
      { seq: 3, nodeIdx: 3, toolClass: "BULK", savedTok: 13000, utility: 0.15, pruned: { strategy: "head-tail" } },
    ];
    const plan = planPruneBatch(
      { candidates, reclaimableTokens: 29000, surfaceTokens: 70000, suffixFrom: [70000, 70000, 55000, 40000] },
      { triggerNoiseTokens: 12000, kvGateEnabled: true, cacheHitRatio: 0.90, pressureRatio: 0.60, drainBulkOnPrune: true, waterlineHighValueRatio: 0.55 },
    );
    const bulkSelected = plan.selected.filter((x) => x.toolClass === "BULK").length;
    ok(plan.shouldPrune && bulkSelected === 2,
      `drainBulkOnPrune 单趟完整排空全部 2 条 BULK（reason=${plan.reason}, bulkSelected=${bulkSelected}）`);

    // 2d. detectReReadMisses 闭环豁免 + resolveContextWindow 透传
    const rEvs = new Map();
    const rNs = [];
    let rSeq = 1;
    const rAdd = (type, data) => { const s = rSeq++; rEvs.set(s, { seq: s, type, data }); rNs.push(s); return s; };
    rAdd("user/message", { content: "排查 auth.js" });
    rAdd("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "ra1", name: "read_file", input: { Path: "src/auth.js" } }] } });
    rAdd("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "ra1", toolName: "read_file" }, content: [{ type: "text", text: "export function a() {}\n".repeat(400) }] } });
    rAdd("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "ra2", name: "bash", input: { cmd: "ls" } }] } });
    rAdd("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "ra2", toolName: "bash" }, content: [{ type: "text", text: "log line\n".repeat(1200) }] } });
    rAdd("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "ra3", name: "read_file", input: { Path: "src/other.js" } }] } });
    rAdd("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "ra3", toolName: "read_file" }, content: [{ type: "text", text: "other\n".repeat(10) }] } });
    rAdd("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
    const rSess = {
      id: "sess-v82-reread",
      surface: { get nodes() { return rNs; } },
      eventAt: (s) => rEvs.get(s),
      requestContext: () => ({ contextWindow: 1000000 }),
      append(type, data) {
        if (type === "tool/result") {
          const s = rSeq++;
          rEvs.set(s, { seq: s, type, data });
          rNs.push(s);
        }
      },
    };
    const selWithExempt = selectPrunableToolResults(rSess, {
      keepRecentToolResults: 1,
      thresholdTokens: 500,
      exemptPaths: new Set(["src/auth.js"]),
    });
    ok(!selWithExempt.candidates.some((c) => c.filePath === "src/auth.js")
       && selWithExempt.reReadExemptCount >= 1
       && selWithExempt.protectedPlanCount === 0,
      "exemptPaths 精准跳过刚被重读的文件 src/auth.js 且独立计入 reReadExemptCount");
  }

  // =========================================================================
  // [3] ROI 步数真源与 pruneNoiseLogs() 解耦
  // =========================================================================
  console.log("\n[3] pruneNoiseLogs() 删前固化 observed_steps，多轮 ROI 不归零");
  {
    const store = openStore(bridge);
    const sid = "sess-v82-roi";
    const baseTs = Date.now() - 10 * 60 * 1000;
    store.recordCheckpoint({
      id: "ck-v82-1",
      sessionId: sid,
      triggerSource: "snr-degraded",
      distillMode: "llm-delta",
      status: "applied",
      beforeTokens: 60000,
      afterTokens: 1000,
      retainedTailTokens: 4000,
      llmInputTokens: 5000,
      llmOutputTokens: 500,
      createdAt: baseTs,
    });
    store.recordGateEvent({ sessionId: sid, verdict: "optimal_agg", count: 8, checkMs: 0.5, createdAt: baseTs + 60_000 });

    const beforeAna = store.getCockpitAnalytics({ range: "24h", sessionId: sid });
    const beforeSteps = beforeAna.multiTurn.observedAvgSteps;
    const beforeNet = beforeAna.multiTurn.realPromptNetSaved;
    const pruned = store.pruneNoiseLogs();
    const afterAna = store.getCockpitAnalytics({ range: "24h", sessionId: sid });
    const afterEvents = store.listSessionSavingsEvents({ sessionId: sid });

    ok(pruned.deletedGate >= 1, `pruneNoiseLogs 正常清理 optimal_agg 心跳行（deleted=${pruned.deletedGate}）`);
    ok(afterAna.multiTurn.observedAvgSteps === beforeSteps && beforeSteps === 8
       && afterAna.multiTurn.realPromptNetSaved === beforeNet && beforeNet > 0,
      `清噪后多轮 ROI 步数与净节约完整保留（steps=${afterAna.multiTurn.observedAvgSteps}, net=${afterAna.multiTurn.realPromptNetSaved}）`);
    ok(afterEvents.events.length === 1 && afterEvents.events[0].observedSteps === 8,
      "listSessionSavingsEvents 同步回读固化 observed_steps=8");

    // 第 2 轮清噪：新增 4 步 optimal 心跳，累计 observedSteps 应精确累加为 8 + 4 = 12（绝不 MAX 丢失历史）
    store.recordGateEvent({ sessionId: sid, verdict: "optimal", count: 4, checkMs: 0.4, createdAt: baseTs + 120_000 });
    const midAna = store.getCockpitAnalytics({ range: "24h", sessionId: sid });
    ok(midAna.multiTurn.observedAvgSteps === 12,
      `清噪后新增 4 步与已删除 8 步精确相加（actual=${midAna.multiTurn.observedAvgSteps}）`);
    const pruned2 = store.pruneNoiseLogs();
    const afterAna2 = store.getCockpitAnalytics({ range: "24h", sessionId: sid });
    ok(pruned2.deletedGate >= 1 && afterAna2.multiTurn.observedAvgSteps === 12,
      `第 2 轮清噪后 observed_steps 累计保持 12（actual=${afterAna2.multiTurn.observedAvgSteps}）`);
  }

  // =========================================================================
  // [4] Dead Knobs 修复 & cold_sessions DSH_HOME 隔离 + 标题惰性读取
  // =========================================================================
  console.log("\n[4] minIntervalSec / tailTokenBudget / cold_sessions DSH_HOME 隔离与 600 会话惰性读标题");
  {
    // 4a. DSH_HOME 隔离 + 600 个冷会话仅读取 limit=10 个标题
    const fakeDshHome = path.join(tmp, "fake-dsh-home");
    const fakeSessRoot = path.join(fakeDshHome, "sessions", "ws-1");
    fs.mkdirSync(fakeSessRoot, { recursive: true });
    for (let i = 0; i < 600; i++) {
      const sd = path.join(fakeSessRoot, `session-cold-${i}`);
      fs.mkdirSync(sd, { recursive: true });
      fs.writeFileSync(path.join(sd, "session.v4.jsonl.zstd"), Buffer.alloc(300, 1));
    }
    const prevDsh = process.env.DSH_HOME;
    const prevRoot = process.env.RESIDO_SESSIONS_ROOT;
    try {
      delete process.env.RESIDO_SESSIONS_ROOT;
      process.env.DSH_HOME = fakeDshHome;
      ok(path.resolve(defaultSessionsRoot()) === path.resolve(path.join(fakeDshHome, "sessions")),
        "cold_sessions.defaultSessionsRoot() 严格遵守 $DSH_HOME 隔离");
      let titleReads = 0;
      const list = discoverColdSessions({
        limit: 10,
        readSessionTitle: (sid) => { titleReads += 1; return `T:${sid}`; },
      });
      ok(list.length === 10 && titleReads === 10,
        `600 个历史冷会话仅对排序后前 10 条读取标题（titleReads=${titleReads}）`);
    } finally {
      if (prevDsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDsh;
      if (prevRoot === undefined) delete process.env.RESIDO_SESSIONS_ROOT; else process.env.RESIDO_SESSIONS_ROOT = prevRoot;
    }

    // 4b. minIntervalSec=20 不再被硬编码 60s 静默覆盖
    const store = openStore(bridge);
    const sidGap = "sess-v82-gap";
    store.recordCheckpoint({
      id: "ck-gap-prev",
      sessionId: sidGap,
      triggerSource: "snr-degraded",
      distillMode: "llm-delta",
      status: "applied",
      beforeTokens: 20000,
      afterTokens: 500,
      createdAt: Date.now() - 25_000, // 25s 前（大于配置 20s，但小于旧硬编码 60s）
    });
    writeTriggerConfig(bridge, { enabled: true, mode: "snr", minIntervalSec: 20 });
    const evsG = new Map();
    let sqG = 1;
    const pushG = (type, data) => { const s = sqG++; evsG.set(s, { seq: s, time: Date.now(), type, data }); return s; };
    pushG("user/message", { source: { kind: "user" }, content: "第1轮任务" });
    pushG("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "g1", name: "bash", input: {} }] } });
    pushG("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "g1" }, content: [{ type: "text", text: "Z".repeat(6000) }] } });
    pushG("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "完成1" }] } });
    pushG("user/message", { source: { kind: "user" }, content: "第2轮继续" });
    pushG("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "完成2" }] } });
    pushG("user/message", { source: { kind: "user" }, content: "第3轮推进" });
    const sessGap = {
      id: sidGap,
      get seq() { return sqG; },
      surface: { get nodes() { return [...evsG.keys()]; } },
      eventAt: (s) => evsG.get(s),
      append(type, data) { const s = sqG++; evsG.set(s, { seq: s, time: Date.now(), type, data }); return { seq: s }; },
    };
    const prevEnvMin = process.env.RESIDO_SNAP_MIN_INTERVAL_SEC;
    delete process.env.RESIDO_SNAP_MIN_INTERVAL_SEC;
    try {
      const dist = createDistiller({
        bridgeDir: bridge,
        store,
        sessionFileFn: () => null,
        mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
        llmDistillFn: async () => ({
          used: true, provider: "p", model: "m", ms: 5, sourceSeqs: [1], workingSet: "ws",
          parsed: { goal: "g", constraints: [], decisions: [], progress: [], open_issues: [], next_step: "" },
        }),
      });
      const rGap = await dist.triggerRefresh(sessGap, { triggerSource: "snr-degraded", triggerBasis: "test-gap" });
      ok(rGap && rGap.applied === true,
        `trigger.minIntervalSec=20s 真实生效（25s 间隔不再被旧 60s 硬编码拦截，applied=${rGap && rGap.applied}）`);
    } finally {
      if (prevEnvMin !== undefined) process.env.RESIDO_SNAP_MIN_INTERVAL_SEC = prevEnvMin;
    }

    // 4c. tailTokenBudget 动态尾窗、resolveContextWindow、detectReReadMisses 与 createIntraTurnPruner
    const tbEvs = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "turn1" } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "A".repeat(400) }] } } }],
      [3, { seq: 3, type: "user/message", data: { source: { kind: "user" }, content: "turn2" } }],
      [4, { seq: 4, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "B".repeat(12000) }] } } }],
      [5, { seq: 5, type: "user/message", data: { source: { kind: "user" }, content: "turn3" } }],
      [6, { seq: 6, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "C".repeat(12000) }] } } }],
    ]);
    const tbSpan = selectShadowSpan([...tbEvs.keys()], (s) => tbEvs.get(s), { keepRecentTurns: 2, tailTokenBudget: 4000 });
    ok(tbSpan && tbSpan.dynamicTailApplied === true && tbSpan.effectiveKeepTurns === 1,
      `tailTokenBudget 触发动态尾窗收缩（keep 2→${tbSpan && tbSpan.effectiveKeepTurns}）`);
    const cwRes = resolveContextWindow({ requestContext: () => ({ contextWindow: 500000 }) }, null);
    ok(cwRes && cwRes.contextWindow === 500000, `resolveContextWindow 正确解析宿主窗口（${cwRes && cwRes.contextWindow}）`);
    const missDet = detectReReadMisses(
      {
        surface: { nodes: [10, 11] },
        eventAt: (s) => s === 10
          ? { seq: 10, type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "rr1", name: "read_file", input: { path: "src/foo.js" } }] } } }
          : { seq: 11, type: "tool/result", data: { message: { source: { callId: "rr1", toolName: "read_file" }, content: "ok" } } },
      },
      [{ checkpointId: "ck-rr", pruneStep: 2, pruneMaxSeq: 2, remainingPaths: new Set(["src/foo.js"]) }],
      4,
      3,
    );
    ok(missDet.hits.length === 1 && missDet.hits[0].path === "src/foo.js", "detectReReadMisses 准确命中同路径重读");
    const prunerInst = createIntraTurnPruner({ bridgeDir: bridge, store, sessionFileFn: () => null });
    let nextCalled = false;
    await prunerInst.middleware({ step: 1, agent: { session: { id: "s-mw", surface: { nodes: [] }, eventAt: () => undefined } } }, async () => { nextCalled = true; });
    ok(nextCalled === true, "createIntraTurnPruner 低步数安全放行 next()");
  }

  // =========================================================================
  // [5] /v2/live-pulse?buckets=24h 轻量投影缓存 + toolProfile="core" 精简模式
  // =========================================================================
  console.log("\n[5] live-pulse fineBucketsCache 轻量投影 + tools.js toolProfile='core' 与默认 7 工具兼容");
  {
    const store = openStore(bridge);
    let fineCalls = 0;
    let heavyCalls = 0;
    const origFine = store.listFinePulseInputs.bind(store);
    const origHeavy = store.listCheckpoints.bind(store);
    const spyStore = Object.assign(Object.create(store), {
      listFinePulseInputs: (...a) => { fineCalls += 1; return origFine(...a); },
      listCheckpoints: (...a) => { heavyCalls += 1; return origHeavy(...a); },
      getWriteSeq: () => store.getWriteSeq(),
    });
    const routes = new Map();
    registerV2Routes({
      connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } },
      sessions: { list: () => [] },
    }, { bridgeDir: bridge, store: spyStore, enablePulseTimer: false });
    const lp = routes.get("/api/resido/v2/live-pulse");
    const r1 = await lp.fetch({ url: "http://local/api/resido/v2/live-pulse?windowHours=24&buckets=24h&sinceTs=0" });
    const j1 = await r1.json();
    const fineAfterR1 = fineCalls;
    const heavyAfterR1 = heavyCalls;
    const r2 = await lp.fetch({ url: "http://local/api/resido/v2/live-pulse?windowHours=24&buckets=24h&sinceTs=" + j1.serverTs });
    const j2 = await r2.json();
    ok(j1.ok === true && j2.ok === true && Number(j1.serverTs) > 0, "live-pulse 返回 serverTs 与 buckets24h");
    ok(fineAfterR1 === 1 && fineCalls === 1 && heavyAfterR1 === 0 && heavyCalls === 0,
      `连续两次 live-pulse 命中 fineBucketsCache 且冷启动零重量级 listCheckpoints（fineCalls=${fineCalls}, heavyR1=${heavyAfterR1}, heavy=${heavyCalls}）`);

    const fullNames = [];
    const coreNames = [];
    registerTools({ tools: { register: (t) => { coreNames.push(t.name); return () => {}; } } }, { bridgeDir: bridge, store });
    registerTools({ tools: { register: (t) => { fullNames.push(t.name); return () => {}; } } }, { bridgeDir: bridge, store, toolProfile: "full" });
    ok(coreNames.length === 3 && coreNames.includes("resido_recall") && coreNames.includes("resido_live"),
      `默认 toolProfile="core" 仅注册 3 个核心工具（actual=${coreNames.join(",")}）`);
    ok(fullNames.length === 7, `显式 toolProfile="full" 保持 7 工具兼容（actual=${fullNames.length}）`);

    // 5b. 热重载 apply()/dispose() 竞态安全（旧实例 dispose 不得关断新实例 plugin_gate / MustKeepProvider / 工具注册）
    const hotDir = path.join(tmp, "hot-reload");
    fs.mkdirSync(path.join(hotDir, "data"), { recursive: true });
    const regTools = new Map();
    const sharedToolsSvc = { register: (t) => { regTools.set(t.name, t); return () => { regTools.delete(t.name); }; } };
    const makeCtx = () => ({
      logger: { info() {}, warn() {} },
      sessions: { list: () => [], get: () => null },
      connection: { fetch: { register: () => () => {} } },
      tools: sharedToolsSvc,
      on: () => () => {},
    });
    const prevMk = getDefaultMustKeepProvider();
    const disposeA = applyDshPlugin(makeCtx(), { bridgeDir: hotDir });
    const disposeB = applyDshPlugin(makeCtx(), { bridgeDir: hotDir });
    const providerAfterB = getDefaultMustKeepProvider();
    disposeA(); // 延迟触发的旧实例清理
    const gateAfterOldDispose = fs.readFileSync(path.join(hotDir, "data", "plugin_gate"), "utf8").trim();
    ok(gateAfterOldDispose === "on", `热重载旧 dispose 不得关闭新实例 plugin_gate（actual=${gateAfterOldDispose}）`);
    ok(getDefaultMustKeepProvider() === providerAfterB && providerAfterB !== null,
      "热重载旧 dispose 不得清空新实例 MustKeepProvider");
    ok(regTools.size === 3, `热重载旧 dispose 不得卸载新实例工具（size=${regTools.size}）`);
    disposeB();
    setDefaultMustKeepProvider(prevMk);

    // 5c. dsh_mustkeep_provider 基础契约
    const mkP = createDshMustKeepProvider({ resolveSessionCwd: () => "" });
    ok(typeof mkP.readMustKeep === "function" && typeof mkP.readRecentSettledTasks === "function",
      "createDshMustKeepProvider 实现完整 MustKeepProvider 接口");

    // 5d. POST /api/resido/v2/settings 全链路（无脏 source、RESIDO_LEGACY_CONFIG_MIRROR=0、即时同步 gate 缓存）
    const setRoute = routes.get("/api/resido/v2/settings");
    const prevMir = process.env.RESIDO_LEGACY_CONFIG_MIRROR;
    process.env.RESIDO_LEGACY_CONFIG_MIRROR = "0";
    try {
      const pRes = await setRoute.fetch({
        method: "POST",
        json: async () => ({ gateMode: "check", trigger: { enabled: true, mode: "snr", minNoiseTokens: 6100 } }),
      });
      const pJson = await pRes.json();
      const rawSettings = JSON.parse(fs.readFileSync(path.join(bridge, "data", "settings.json"), "utf8"));
      ok(pJson.ok === true && pJson.gateMode === "check" && !("source" in rawSettings.trigger),
        "POST /v2/settings 不在 settings.json.trigger 落盘脏 source 字段");
    } finally {
      if (prevMir === undefined) delete process.env.RESIDO_LEGACY_CONFIG_MIRROR;
      else process.env.RESIDO_LEGACY_CONFIG_MIRROR = prevMir;
    }

    // 5e. W8-03: GET legacyConfigFiles + POST { action: "migrate-legacy-configs" }
    {
      const migDataDir = path.join(bridge, "data");
      const oldTime = new Date(Date.now() - 60_000);
      const staleRecallPath = path.join(migDataDir, "recall.json");
      fs.writeFileSync(staleRecallPath, JSON.stringify({ maxItems: 1 }));
      fs.utimesSync(staleRecallPath, oldTime, oldTime);
      const newerRecallRes = await setRoute.fetch({
        method: "POST",
        json: async () => ({ recall: { maxItems: 6 } }),
      });
      await newerRecallRes.json();
      const trigLegacyPath = path.join(migDataDir, "trigger.json");
      const futureTime = new Date(Date.now() + 5000);
      fs.writeFileSync(trigLegacyPath, JSON.stringify({ mode: "snr", minNoiseTokens: 7300 }));
      fs.utimesSync(trigLegacyPath, futureTime, futureTime);

      const getBefore = await (await setRoute.fetch({ method: "GET" })).json();
      ok(Array.isArray(getBefore.legacyConfigFiles)
        && getBefore.legacyConfigFiles.includes("trigger.json")
        && getBefore.legacyConfigFiles.includes("recall.json"),
      "GET /v2/settings 暴露 legacyConfigFiles 废弃文件列表");

      const migRes = await (await setRoute.fetch({
        method: "POST",
        json: async () => ({ action: "migrate-legacy-configs" }),
      })).json();
      ok(migRes.ok === true
        && migRes.action === "migrate-legacy-configs"
        && Array.isArray(migRes.legacyConfigFiles) && migRes.legacyConfigFiles.length === 0
        && Array.isArray(migRes.archived) && migRes.archived.includes("trigger.json") && migRes.archived.includes("recall.json")
        && fs.existsSync(path.join(migDataDir, ".legacy-config-backup", "trigger.json"))
        && fs.existsSync(path.join(migDataDir, ".legacy-config-backup", "recall.json")),
      "POST /v2/settings migrate-legacy-configs 归档旧文件并清零 legacyConfigFiles");

      const getAfter = await (await setRoute.fetch({ method: "GET" })).json();
      ok(getAfter.legacyConfigFiles.length === 0
        && getAfter.recall.maxItems === 6
        && getAfter.trigger.minNoiseTokens === 7300,
      "migrate-legacy-configs 保留更新的 settings.json 分区并合入更新的旧文件");
    }

    // 5f. listAvailableModels 并行有界超时 & GET /v2/settings getLlm/throwing ctx.llm fail-soft 保护
    {
      const hangLlm = {
        listProviders: async () => [{ id: "hang" }, { id: "fast" }],
        listModels: (prov) => prov === "hang"
          ? new Promise(() => {})
          : Promise.resolve([{ id: "fast-m1", name: "Fast M1" }]),
      };
      const t0 = Date.now();
      const lmRes = await listAvailableModels(hangLlm, { timeoutMs: 350 });
      const elapsed = Date.now() - t0;
      ok(lmRes.ok === true && elapsed < 1000 && lmRes.models.length === 1 && lmRes.models[0].model === "fast-m1",
        `listAvailableModels 单个 provider 挂起时不阻塞快速 provider（elapsed=${elapsed}ms）`);

      const throwRoutes = new Map();
      const throwingCtx = {
        connection: { fetch: { register: (r) => { throwRoutes.set(r.path, r); return () => {}; } } },
        sessions: { list: () => [] },
        get llm() { throw new Error("boom-llm-getter"); },
      };
      const disposeThrow = registerV2Routes(throwingCtx, {
        bridgeDir: bridge,
        store,
        enablePulseTimer: false,
        getLlm: () => hangLlm,
      });
      try {
        const sRes = await throwRoutes.get("/api/resido/v2/settings").fetch({ method: "GET" });
        const sJson = await sRes.json();
        ok(sRes.status === 200 && sJson.ok === true && Array.isArray(sJson.models) && sJson.models.some((m) => m.model === "fast-m1"),
          "GET /v2/settings 在 ctx.llm 抛错时安全回退 getLlm() 并返回 200");
      } finally {
        disposeThrow();
      }
    }
  }

  console.log(`\n✅ smoke_v82_efficiency_and_hardening 全部通过 (${passed} 项断言)`);
} finally {
  closeAllStores();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
