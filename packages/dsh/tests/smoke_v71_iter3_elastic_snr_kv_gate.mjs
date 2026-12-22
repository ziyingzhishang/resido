/**
 * smoke_v71_iter3_elastic_snr_kv_gate.mjs — v0.7 Iter 3 验收：
 *   1. 200k 锚点零回归（scale=1.0，lowPressureDeadzoneRatio=0，6.4k 噪声立触发 snr-degraded）
 *   2. 1M 超大窗口弹性缩放（scale=2.2x）+ 有界低水位静默（r<18% & noise<24k → low-pressure-deadzone）
 *      + 绝对噪声硬上限（>=24k）穿透静默区
 *   3. 软性 KV 回本门控（大前缀 120k + 小噪声 9k → kv-roi-deferred；噪声涨至 >=24k 穿透放行；小前缀 40k + 16k 噪声立即放行）
 *   4. 复合 (step >= 6 ∧ span >= 35k) sub-turn 早期风暴分段（subturn-early-storm）
 *   5. 驾驶舱 /v2/cockpit & /v2/workspace 防假告警：静默/KV 延迟的活会话不计入 warnCount、不误报“待换页”
 *   6. trigger.json 持久化 elasticWindowEnabled + client.js 装载 + 5 语言键集 100% 齐平
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  computeWindowElasticScale,
  evaluateSnrTrigger,
  evaluateSubTurnTrigger,
  readTriggerConfig,
  writeTriggerConfig,
} from "../lib/snr.js";
import { SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG } from "../lib/compact.js";
import { openStore } from "../lib/store.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

function makeSurface(events) {
  const map = new Map();
  const nodes = [];
  for (const e of events) {
    map.set(e.seq, e);
    nodes.push(e.seq);
  }
  return { nodes, eventAt: (s) => map.get(s), map };
}
function realUser(seq, text) {
  return { seq, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text }] } };
}
function assistantText(seq, text) {
  return { seq, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text }] } } };
}
function assistantToolCall(seq, name, arg = "") {
  return { seq, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-" + seq, name, input: { cmd: arg } }] } } };
}
function toolResult(seq, text) {
  return { seq, type: "tool/result", data: { message: { role: "tool", source: { kind: "tool", callId: "tc-" + (seq - 1), toolName: "bash" }, content: [{ type: "text", text }] } } };
}
function checkpointEv(seq, body) {
  return {
    seq,
    type: "user/message",
    data: {
      source: { kind: "compact-checkpoint", compactionId: "cp-" + seq, provider: "contextledger" },
      content: [{ type: "text", text: `${SUMMARY_OPEN_TAG}\n${body}\n${SUMMARY_CLOSE_TAG}` }],
    },
  };
}

// ==================== 1. 200k 锚点零回归与弹性缩放公式 ====================
console.log("1. 200k 锚点零回归与窗口弹性缩放公式");
{
  ok(computeWindowElasticScale(128000) === 1 && computeWindowElasticScale(200000) === 1,
    "<=200k 窗口弹性缩放系数严格为 1.0（零回归锚点）");
  const s400 = computeWindowElasticScale(400000);
  const s1m = computeWindowElasticScale(1000000);
  ok(s400 > 1.4 && s400 < 1.43 && s1m === 2.2,
    `超大窗弹性缩放符合 sqrt(W/200k) 封顶 2.2（400k=${s400}x, 1M=${s1m}x）`);

  const now = Date.now();
  const noisy6k = makeSurface([
    checkpointEv(1, "〔生效约束〕\n- 保持零回归"),
    realUser(2, "跑日志分析"),
    assistantToolCall(3, "bash", "analyze"),
    toolResult(4, "LOG_ENTRY=abcdef1234567890\n".repeat(920)), // ~6,400 tok
    assistantText(5, "发现慢查询。"),
    realUser(6, "继续看索引"),
    assistantText(7, "已定位。"),
    realUser(8, "下一步怎么改"),
  ]);
  const ev200 = evaluateSnrTrigger({
    nodes: noisy6k.nodes,
    eventAt: noisy6k.eventAt,
    hasPriorCheckpoint: true,
    lastCheckpointAt: now - 120_000,
    pressureTokens: 12000,
    contextWindow: 200000,
    now,
  });
  ok(ev200.shouldTrigger && ev200.triggerSource === "snr-degraded" && ev200.elasticScale === 1 && ev200.thresholds.lowPressureDeadzoneRatio === 0,
    "200k 窗口下 6.4k 噪声立触发 snr-degraded，不受超大窗低水位静默影响（严格零回归）");
}

// ==================== 2. 1M 超大窗有界低水位静默 + 绝对噪声穿透 ====================
console.log("2. 1M 超大窗有界低水位静默与绝对噪声上限穿透");
{
  const now = Date.now();
  const noisy12k = makeSurface([
    checkpointEv(1, "〔生效约束〕\n- 零回归"),
    realUser(2, "扫一遍构建日志"),
    assistantToolCall(3, "bash", "build"),
    toolResult(4, "BUILD_TRACE_ENTRY_0123456789abcdef\n".repeat(1550)), // ~13k tok (> 11k 1M 弹性门槛, < 24k 绝对帽)
    assistantText(5, "构建日志扫描完毕。"),
    realUser(6, "看下告警"),
    assistantText(7, "已分析。"),
    realUser(8, "继续处理"),
  ]);

  const evQuiet = evaluateSnrTrigger({
    nodes: noisy12k.nodes,
    eventAt: noisy12k.eventAt,
    hasPriorCheckpoint: true,
    lastCheckpointAt: now - 120_000,
    pressureTokens: 80000,      // r = 8% < 18%
    contextWindow: 1000000,
    now,
  });
  ok(!evQuiet.shouldTrigger && evQuiet.reason === "low-pressure-deadzone" && evQuiet.deadzoneSuppressed === true && evQuiet.elasticScale === 2.2,
    `1M 窗口低水位 r=8% 且噪声 ${evQuiet.metrics.noiseTokens} (<24k) 正确进入 low-pressure-deadzone 静默保 KV`);

  // 噪声暴涨至 >=24k：即使仍在 r=9.5% < 18%，也必须穿透静默区立即治理
  const storm28k = makeSurface([
    checkpointEv(1, "〔生效约束〕\n- 零回归"),
    realUser(2, "全量扫描"),
    assistantToolCall(3, "bash", "scan-all"),
    toolResult(4, "MASSIVE_DUMP_RECORD_0123456789abcdef\n".repeat(3400)), // ~28k+ tok
    assistantText(5, "扫描结束。"),
    realUser(6, "下一步"),
    assistantText(7, "继续。"),
    realUser(8, "开始修复"),
  ]);
  const evBypass = evaluateSnrTrigger({
    nodes: storm28k.nodes,
    eventAt: storm28k.eventAt,
    hasPriorCheckpoint: true,
    lastCheckpointAt: now - 120_000,
    pressureTokens: 95000,      // r = 9.5% < 18%
    contextWindow: 1000000,
    now,
  });
  ok(evBypass.shouldTrigger && evBypass.triggerSource === "snr-degraded" && !evBypass.deadzoneSuppressed,
    `1M 窗口虽 r=9.5%，但噪声 ${evBypass.metrics.noiseTokens} >= 24k 绝对上限，穿透静默区立即触发治理`);
}

// ==================== 3. 软性 KV 回本门控 ====================
console.log("3. 软性 KV 回本门控（大前缀小噪声延后 vs 高回报立即触发）");
{
  const now = Date.now();
  const noisy9k = makeSurface([
    checkpointEv(1, "〔生效约束〕\n- 零回归"),
    realUser(2, "检查一次小日志"),
    assistantToolCall(3, "bash", "check"),
    toolResult(4, "SMALL_NOISE_ROW_0123456789abcdef\n".repeat(1050)), // ~8.8k tok (> 7.07k at 400k)
    assistantText(5, "检查完毕。"),
    realUser(6, "看下指标"),
    assistantText(7, "指标正常。"),
    realUser(8, "继续"),
  ]);

  // 400k 窗口、前缀已达 120k (r=30% > 18% 静默区、低于 42% 红线)，只省 ~8.5k → 回本 >4 轮 → kv-roi-deferred!
  const evDefer = evaluateSnrTrigger({
    nodes: noisy9k.nodes,
    eventAt: noisy9k.eventAt,
    hasPriorCheckpoint: true,
    lastCheckpointAt: now - 120_000,
    pressureTokens: 120000,
    contextWindow: 400000,
    now,
  });
  ok(!evDefer.shouldTrigger && evDefer.reason === "kv-roi-deferred" && evDefer.kvDeferred === true && evDefer.kvBreakEvenSteps > 4,
    `400k 窗口 120k 大前缀仅省 ~${evDefer.metrics.noiseTokens} tok（预计回本 H=${evDefer.kvBreakEvenSteps} 轮 > 4）正确触发 kv-roi-deferred`);

  // 同批噪声在 40k 前缀（回本 < 2 轮）则立即触发
  const evPay = evaluateSnrTrigger({
    nodes: noisy9k.nodes,
    eventAt: noisy9k.eventAt,
    hasPriorCheckpoint: true,
    lastCheckpointAt: now - 120_000,
    pressureTokens: 40000,
    contextWindow: 200000,
    now,
  });
  ok(evPay.shouldTrigger && evPay.triggerSource === "snr-degraded" && evPay.kvBreakEvenSteps !== null && evPay.kvBreakEvenSteps <= 4,
    `40k 前缀回本仅 H=${evPay.kvBreakEvenSteps} 轮（<=4），立即放行 snr-degraded`);
}

// ==================== 4. 复合 (step >= 6 ∧ span >= 35k) sub-turn 早期风暴分段 ====================
console.log("4. 复合 (step >= 6 ∧ span >= 35k) sub-turn 早期风暴分段");
{
  const evs = [realUser(1, "分析整个单仓的构建与依赖图")];
  let sq = 2;
  for (let i = 1; i <= 7; i++) {
    evs.push(assistantToolCall(sq++, "bash", `dump_${i}`));
    evs.push(toolResult(sq++, `HUGE_SINGLE_TURN_STEP_${i}_0123456789abcdef\n`.repeat(1200))); // ~11k tok/step
    evs.push(assistantText(sq++, `步骤 ${i} 完成。`));
  }
  const surfStorm = makeSurface(evs);

  const subEarly = evaluateSubTurnTrigger({
    nodes: surfStorm.nodes,
    eventAt: surfStorm.eventAt,
    step: 7,
    contextWindow: 200000,
    pressureTokens: 78000,
  });
  ok(subEarly.shouldTrigger && subEarly.triggerSource === "sub-turn" && subEarly.reason === "subturn-early-storm",
    `step=7 (<12) 但可折叠区已达 ${subEarly.metrics.newFoldTokens} tok (>=35k) 提前触发 subturn-early-storm`);

  // 同样 step=7 但体积很小（~3k tok）则不触发，保持 below-min-step
  const smallEvs = [realUser(1, "读几个小文件")];
  let sq2 = 2;
  for (let i = 1; i <= 7; i++) {
    smallEvs.push(assistantToolCall(sq2++, "read_file", `f${i}.js`));
    smallEvs.push(toolResult(sq2++, `export const f${i} = ${i};\n`.repeat(20)));
    smallEvs.push(assistantText(sq2++, `已读 f${i}`));
  }
  const surfSmall = makeSurface(smallEvs);
  const subQuiet = evaluateSubTurnTrigger({
    nodes: surfSmall.nodes,
    eventAt: surfSmall.eventAt,
    step: 7,
    contextWindow: 200000,
    pressureTokens: 4000,
  });
  ok(!subQuiet.shouldTrigger && subQuiet.reason === "below-min-step",
    "step=7 但体积小（未达 35k）保持静默（below-min-step），绝不误触发");
}

// ==================== 5. 驾驶舱与工作台防假告警 + trigger.json + client.js + 5 语言 ====================
console.log("5. /v2/cockpit & /v2/workspace 防假告警 + 配置持久化 + client.js + 5 语言齐平");
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v71-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
  fs.writeFileSync(path.join(dataDir, "engine_v2_switch"), "on\n");
  fs.writeFileSync(path.join(dataDir, "observe.json"), JSON.stringify({ mode: "global" }));

  // 持久化 elasticWindowEnabled=false 并读回
  const savedOff = writeTriggerConfig(tmpDir, { elasticWindowEnabled: false });
  ok(savedOff.elasticWindowEnabled === false && readTriggerConfig(tmpDir).elasticWindowEnabled === false,
    "trigger.json 正确持久化并重载 elasticWindowEnabled=false");
  writeTriggerConfig(tmpDir, { elasticWindowEnabled: true });

  // 构造 1M 窗口低水位静默活会话：SNR 很低（~0.04 < 0.35），但因 r=8% < 18% 被 low-pressure-deadzone 静默
  const noisy12k = makeSurface([
    checkpointEv(1, "〔生效约束〕\n- 零回归"),
    realUser(2, "扫一遍构建日志"),
    assistantToolCall(3, "bash", "build"),
    toolResult(4, "BUILD_TRACE_ENTRY_0123456789abcdef\n".repeat(1550)),
    assistantText(5, "构建日志扫描完毕。"),
    realUser(6, "看下告警"),
    assistantText(7, "已分析。"),
    realUser(8, "继续处理"),
  ]);
  const liveSess = {
    id: "sess-v71-1m-quiet",
    header: { cwd: tmpDir, config: { provider: "anthropic", model: "claude-1m" } },
    surface: { nodes: noisy12k.nodes },
    eventAt: noisy12k.eventAt,
  };
  const store = openStore(tmpDir);
  const routes = new Map();
  const mockCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
    sessions: { list: () => [liveSess], get: (id) => (id === liveSess.id ? liveSess : null) },
    llm: {},
  };
  registerV2Routes(mockCtx, {
    bridgeDir: tmpDir,
    store,
    pressureFn: () => ({ pressureTokens: 80000, contextWindow: 1000000, model: "claude-1m" }),
    mustKeepFn: () => ({ status: "empty", lines: [], items: [], total: 0 }),
  });

  const wsRes = await (await routes.get("/api/resido/v2/workspace")({
    url: `http://local/api/resido/v2/workspace?sessionId=${liveSess.id}`,
  })).json();
  ok(wsRes.ok && wsRes.snr && !wsRes.snr.shouldTrigger && wsRes.snr.reason === "low-pressure-deadzone"
    && wsRes.snr.deadzoneSuppressed === true && wsRes.snr.elasticScale === 2.2,
  "/api/resido/v2/workspace 完整透出 elasticScale=2.2 与 deadzoneSuppressed=true");

  const ckRes = await (await routes.get("/api/resido/v2/cockpit")({
    url: "http://local/api/resido/v2/cockpit?range=24h",
  })).json();
  ok(ckRes.ok && ckRes.liveSummary && ckRes.liveSummary.warnCount === 0,
    `驾驶舱对低水位静默活会话（SNR=${wsRes.snr.metrics.snr} < 0.35 但 shouldTrigger=false）绝不误报 warnCount（实测 warnCount=${ckRes.liveSummary && ckRes.liveSummary.warnCount}）`);

  const clientCode = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"), "utf8");
  let loadedMod = null;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(m) { loadedMod = m; } } }, console });
  ok(loadedMod && clientCode.includes("low-pressure-deadzone") && clientCode.includes("kv-roi-deferred") && clientCode.includes("elasticWindowEnabled"),
    "client.js 语法装载通过且包含低水位静默/KV 延迟状态与弹性开关");

  const localesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/client/locales");
  const langFiles = ["zh-CN.json", "en.json", "ja.json", "zh-HK.json", "zh-TW.json"];
  const keySets = langFiles.map((f) => Object.keys(JSON.parse(fs.readFileSync(path.join(localesDir, f), "utf8"))).sort().join(","));
  ok(keySets.every((ks) => ks === keySets[0]), "5 语言 locale 文件键集 100% 齐平");

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v71_iter3_elastic_snr_kv_gate: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
