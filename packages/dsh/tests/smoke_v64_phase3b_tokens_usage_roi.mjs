/**
 * smoke_v64_phase3b_tokens_usage_roi.mjs — Phase 3B 分语言精准 Token 计量 + 真实 LLM usage + KV Cache 感知 ROI 验收：
 *   1. lib/tokens.js 分语言精准估算（英文/代码 ~0.25-0.35 tok/char、中文 ~0.68 tok/char、Emoji 代理对安全）
 *   2. extractStreamUsage 兼容 DSH / OpenAI / Anthropic 多形态 usage 负载
 *   3. distillWithLlm 捕获真实流式 usage（provider 实测 vs estimated 文本估算降级）
 *   4. Schema v9 持久化 llm_input_tokens / llm_output_tokens / llm_cached_tokens / usage_source
 *   5. store.getCockpitAnalytics KV Cache 感知 ROI 核算（真实 usage 覆盖率、KV 折损、3 步净省、回本步数）
 *   6. client.js 同步与驾驶舱实测 usage / 回本步数渲染校验
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { estimateTokens, extractStreamUsage, computeKvAwareRoi } from "../lib/tokens.js";
import { distillWithLlm } from "../lib/llm_distill.js";
import { openStore, closeAllStores } from "../lib/store.js";
import { createDistiller } from "../lib/distill.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v64-"));
const bridgeDir = path.join(tmpDir, "bridge");
fs.mkdirSync(path.join(bridgeDir, "data"), { recursive: true });

try {
  // ── 1. 分语言精准 Token 计量 ──────────────────────────────────────────────
  console.log("\n[1] 分语言精准 Token 计量");
  ok(estimateTokens("") === 0 && estimateTokens("", { minOne: true }) === 1, "空串返回 0（minOne=true 返回 1）");

  const enCode = "export async function verifyWebhookSignature(requestHeaders, rawBodyText) { return crypto.timingSafeEqual(a, b); }".repeat(10);
  const enTok = estimateTokens(enCode);
  const enRatio = enTok / enCode.length;
  ok(enRatio >= 0.24 && enRatio <= 0.36,
    `纯英文代码密度符合 BPE 实测区间（${enTok} tok / ${enCode.length} chars = ${enRatio.toFixed(3)} tok/char，消除旧 len/2 1.8x 虚高）`);

  const zhText = "严禁在未经用户明确授权的情况下修改生产环境数据库表结构或直接删除历史归档数据".repeat(10);
  const zhTok = estimateTokens(zhText);
  const zhRatio = zhTok / zhText.length;
  ok(zhRatio >= 0.65 && zhRatio <= 0.72,
    `纯中文密度符合 BPE 实测区间（${zhTok} tok / ${zhText.length} chars = ${zhRatio.toFixed(3)} tok/char，修正旧 len/2 低估）`);

  const emojiTok = estimateTokens("🛡️🚀✅");
  ok(emojiTok >= 4 && emojiTok <= 8, `Emoji 代理对安全计量（${emojiTok} tok）`);

  // ── 2. extractStreamUsage 多协议兼容 ──────────────────────────────────────
  console.log("\n[2] extractStreamUsage 多形态兼容");
  const u1 = extractStreamUsage({ type: "finish", usage: { inputTokens: 4200, outputTokens: 380, cachedInputTokens: 2000 } });
  ok(u1 && u1.inputTokens === 4200 && u1.outputTokens === 380 && u1.cachedInputTokens === 2000,
    "支持 DSH/AI-SDK 标准 camelCase usage");
  const u2 = extractStreamUsage({
    type: "usage",
    prompt_tokens: 3000,
    completion_tokens: 500,
    prompt_tokens_details: { cached_tokens: 1500 },
  });
  ok(u2 && u2.inputTokens === 3000 && u2.outputTokens === 500 && u2.cachedInputTokens === 1500,
    "支持 OpenAI snake_case + prompt_tokens_details.cached_tokens");
  const u3 = extractStreamUsage({ type: "finish", reason: { kind: "stop", usage: { input_tokens: 2800, output_tokens: 310, cache_read_input_tokens: 900 } } });
  // Anthropic Messages API 官方规范：input_tokens 为未命中部分，总输入 = input_tokens(2800) + cache_read_input_tokens(900) = 3700
  ok(u3 && u3.inputTokens === 3700 && u3.outputTokens === 310 && u3.cachedInputTokens === 900,
    "支持 Anthropic cache_read_input_tokens 嵌套在 finish.reason.usage（additive 总输入=3700）");
  const u4 = extractStreamUsage({
    type: "finish",
    usage: { inputTokens: 805, outputTokens: 282, totalTokens: 73628, cacheReadTokens: 72541 },
  });
  ok(u4 && u4.inputTokens === 73346 && u4.outputTokens === 282 && u4.cachedInputTokens === 72541,
    "支持 DSH/Agnes exclusive 形态（inputTokens=未命中增量 + cacheReadTokens = 总输入 73346，cached=72541）");
  const u5 = extractStreamUsage({
    type: "finish",
    usage: { prompt_tokens: 10000, completion_tokens: 500, total_tokens: 10500, prompt_tokens_details: { cached_tokens: 7000 } },
  });
  ok(u5 && u5.inputTokens === 10000 && u5.outputTokens === 500 && u5.cachedInputTokens === 7000,
    "支持 OpenAI inclusive + total_tokens 形态不重复累加（inputTokens=10000, cached=7000）");
  const u6 = extractStreamUsage({
    type: "finish",
    usage: { inputTokens: 83, outputTokens: 543, cacheReadTokens: 7400 },
  });
  ok(u6 && u6.inputTokens === 7483 && u6.outputTokens === 543 && u6.cachedInputTokens === 7400,
    "无 totalTokens 且 cacheReadTokens > inputTokens 时自动按 exclusive 合并总输入（7483）");

  // ── 3. distillWithLlm 真实流式 usage 捕获与估算降级 ───────────────────────
  console.log("\n[3] distillWithLlm 流式 usage 捕获与降级估算");
  const evMap = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "请重构支付签名模块，严禁关闭时间戳校验" } }],
    [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已修改 payments/verifier.js 并补全单测。" }] } } }],
  ]);
  const shadow = { startSeq: 1, endSeq: 2, shadowedSeqs: [1, 2] };
  const fakeSession = { id: "ses_v64", requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat" } }) };
  const jsonPayload = JSON.stringify({
    goal: "重构支付签名模块",
    constraints: ["严禁关闭时间戳校验"],
    decisions: ["采用 HMAC-SHA256"],
    progress: ["已修改 payments/verifier.js"],
    open_issues: [],
    next_step: "跑全量回归",
  });

  const mockLlmWithUsage = {
    async *stream() {
      yield { type: "text-delta", text: jsonPayload };
      yield { type: "finish", reason: { kind: "stop" }, usage: { inputTokens: 3200, outputTokens: 210, cachedInputTokens: 1600 } };
    },
  };
  const drReal = await distillWithLlm({
    llm: mockLlmWithUsage, session: fakeSession, shadow, eventAt: (s) => evMap.get(s), bridgeDir,
  });
  ok(drReal.used === true && drReal.usage && drReal.usage.source === "provider"
     && drReal.usage.inputTokens === 3200 && drReal.usage.outputTokens === 210 && drReal.usage.cachedInputTokens === 1600,
    "provider 返回 usage 时精确捕获（source=provider, in=3200, out=210, cached=1600）");

  const mockLlmNoUsage = {
    async *stream() {
      yield { type: "text-delta", text: jsonPayload };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const drEst = await distillWithLlm({
    llm: mockLlmNoUsage, session: fakeSession, shadow, eventAt: (s) => evMap.get(s), bridgeDir,
  });
  ok(drEst.used === true && drEst.usage && drEst.usage.source === "estimated"
     && drEst.usage.inputTokens > 100 && drEst.usage.outputTokens > 20,
    `provider 未返回 usage 时自动降级为分语言实测文本估算（source=estimated, in=${drEst.usage.inputTokens}, out=${drEst.usage.outputTokens}）`);

  // DSH/Agnes exclusive usage 与异常极小输入下限保护
  const bigEvMap = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "请排查支付模块延迟并保持时间校验红线：" + "日志明细_".repeat(1200) } }],
    [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已完成排查并修复。" }] } } }],
  ]);
  const mockLlmAgnesExclusive = {
    async *stream() {
      yield { type: "text-delta", text: jsonPayload };
      yield { type: "finish", reason: { kind: "stop" }, usage: { inputTokens: 83, outputTokens: 543, totalTokens: 7926, cacheReadTokens: 7300 } };
    },
  };
  const drAgnes = await distillWithLlm({
    llm: mockLlmAgnesExclusive, session: fakeSession, shadow, eventAt: (s) => bigEvMap.get(s), bridgeDir,
  });
  ok(drAgnes.used === true && drAgnes.usage && drAgnes.usage.source === "provider"
     && drAgnes.usage.inputTokens === 7383 && drAgnes.usage.cachedInputTokens === 7300 && drAgnes.usage.outputTokens === 543,
    "Agnes exclusive 流式 usage 正确合并总输入 7383 与缓存命中 7300");

  const mockLlmSuspiciousLow = {
    async *stream() {
      yield { type: "text-delta", text: jsonPayload };
      yield { type: "finish", reason: { kind: "stop" }, usage: { inputTokens: 72, outputTokens: 400 } };
    },
  };
  const drFloor = await distillWithLlm({
    llm: mockLlmSuspiciousLow, session: fakeSession, shadow, eventAt: (s) => bigEvMap.get(s), bridgeDir,
  });
  ok(drFloor.used === true && drFloor.usage && drFloor.usage.source === "estimated-floor"
     && drFloor.usage.inputTokens >= 1000 && drFloor.usage.outputTokens === 400,
    `无 cache 字段且上报异常极小输入（72 tok vs est>=1000）时触发 estimated-floor 下限保护（in=${drFloor.usage.inputTokens}, out=400）`);

  // ── 4. KV Cache 感知 ROI 模型检验 ─────────────────────────────────────────
  console.log("\n[4] KV Cache 感知 ROI 模型");
  const roiPage = computeKvAwareRoi({
    savedTokens: 20000,
    afterTokens: 4000,
    llmInputTokens: 4000,
    llmOutputTokens: 300,
    cachedInputTokens: 2000,
    isPrune: false,
  });
  // distillWeightedCost = (4000-2000) + 2000*0.25 + 300*3 = 2000 + 500 + 900 = 3400
  // kvPenalty = 4000 * 0.75 = 3000; directCost = 6400; breakEvenSteps = 6400/20000 = 0.32
  ok(roiPage.distillWeightedCost === 3400 && roiPage.kvPenalty === 3000 && roiPage.breakEvenSteps === 0.32,
    `全量换页 ROI 精确核算（distillCost=3400, kvPenalty=3000, breakEven=${roiPage.breakEvenSteps} 步）`);

  const roiPrune = computeKvAwareRoi({
    savedTokens: 15000,
    afterTokens: 8000,
    llmInputTokens: 0,
    llmOutputTokens: 0,
    isPrune: true,
  });
  // kvPenalty = 8000 * 0.25 = 2000 (远低于全量换页 0.75x)
  ok(roiPrune.kvPenalty === 2000 && roiPrune.distillWeightedCost === 0 && roiPrune.breakEvenSteps < 0.2,
    `轮内瘦身 KV 折损系数为 0.25x 且零 LLM 消耗（kvPenalty=${roiPrune.kvPenalty}, breakEven=${roiPrune.breakEvenSteps} 步）`);

  // ── 5. Schema v9 持久化与驾驶舱真实 ROI 聚合 ──────────────────────────────
  console.log("\n[5] Schema v9 持久化与 Cockpit 真实 ROI 聚合");
  const store = openStore(bridgeDir);
  ok(Number(store.getMeta("schema_version")) >= 9, "SQLite 自动升级至 Schema >= v9");

  store.recordCheckpoint({
    id: "ck_real_usage",
    sessionId: "ses_v64",
    triggerSource: "snr-degraded",
    distillMode: "llm-delta",
    status: "applied",
    beforeTokens: 30000,
    afterTokens: 4000,
    durationMs: 1200,
    llmInputTokens: 3200,
    llmOutputTokens: 210,
    llmCachedTokens: 1600,
    usageSource: "provider",
  });
  const ckRec = store.getCheckpoint("ck_real_usage");
  ok(ckRec.llmInputTokens === 3200 && ckRec.llmOutputTokens === 210
     && ckRec.llmCachedTokens === 1600 && ckRec.usageSource === "provider",
    "checkpoints 表完整持久化与回读 llmInputTokens / llmOutputTokens / llmCachedTokens / usageSource");

  const cockpit = store.getCockpitAnalytics({ range: "24h" });
  const kpi = cockpit.checkpoints;
  ok(kpi.realUsagePages === 1 && kpi.usageCoveragePct === 1
     && kpi.llmInputTokens === 3200 && kpi.llmOutputTokens === 210 && kpi.llmCachedTokens === 1600,
    "Cockpit KPI 精确汇总实测 usage 与 100% 覆盖率");
  ok(kpi.distillOverheadEst === 3410 && kpi.kvCachePenaltyEst === 3000
     && kpi.avgBreakEvenSteps !== null && kpi.avgBreakEvenSteps < 0.3 && kpi.netSaved3Steps > 70000,
    `Cockpit 淘汰硬编码 7500/10000/12000，按实测用量核算 KV ROI（开销=${kpi.distillOverheadEst}, KV折损=${kpi.kvCachePenaltyEst}, 回本=${kpi.avgBreakEvenSteps}步, 3步净省=${kpi.netSaved3Steps}）`);

  // ── 6. 端到端 distill.js（含 preDistillCache 命中）真实 usage 透传落库 ────
  console.log("\n[6] 端到端 distill.js + preDistillCache 真实 usage 透传");
  fs.writeFileSync(path.join(bridgeDir, "data", "plugin_gate"), "on\n");
  const sidE2E = "ses_v64_e2e_usage";
  const surfE = new Map([
    [1, { seq: 1, time: 1700000001000, type: "user/message", data: { source: { kind: "user" }, content: "第1轮：全量扫描" } }],
    [2, { seq: 2, time: 1700000002000, type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "tc_u1", name: "scan", input: "{}" }] } } }],
    [3, { seq: 3, time: 1700000002500, type: "tool/result", data: { toolCallId: "tc_u1", content: "U".repeat(65000) } }],
    [4, { seq: 4, time: 1700000003000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "扫描完毕。" }] } } }],
  ]);
  let seqU = 20;
  const sessU = {
    id: sidE2E,
    get seq() { return seqU; },
    requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat", maxTokens: 128000 } }),
    surface: { get nodes() { return [...surfE.keys()]; } },
    eventAt: (s) => surfE.get(s),
    append(type, data, meta) {
      const seq = seqU++;
      const ev = { type, seq, time: Date.now(), data, meta };
      const op = meta && meta.surfaceOp;
      if (op && op.op === "replace") {
        const keys = [...surfE.keys()];
        const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
        if (i >= 0 && j >= i) {
          for (const k of keys.slice(i, j + 1)) surfE.delete(k);
          surfE.set(seq, ev);
        }
      }
      return ev;
    },
  };
  let uLlmCalls = 0;
  const llmU = {
    async *stream() {
      uLlmCalls += 1;
      yield { type: "text-delta", text: jsonPayload };
      yield { type: "finish", reason: { kind: "stop" }, usage: { inputTokens: 4100, outputTokens: 260, cachedInputTokens: 2050 } };
    },
  };
  const distU = createDistiller({
    bridgeDir, config: { distillCheckpoint: true }, store, llm: llmU,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => null, defer: (fn) => fn(),
  });
  // 第 1 轮答完触发预蒸馏，第 2 轮发问命中预蒸馏缓存
  distU.onSessionEvent(sessU, surfE.get(4));
  await distU.drain();
  const uTurn2 = { seq: 5, time: 1700000004000, type: "user/message", data: { source: { kind: "user" }, content: "第2轮：继续下一步" } };
  surfE.set(5, uTurn2);
  distU.onSessionEvent(sessU, uTurn2);
  await distU.drain();

  const ckU = store.getLatestCheckpoint(sidE2E, "applied");
  ok(uLlmCalls === 1 && ckU && ckU.distillMode === "llm-predistill"
     && ckU.llmInputTokens === 4100 && ckU.llmOutputTokens === 260
     && ckU.llmCachedTokens === 2050 && ckU.usageSource === "provider",
    "端到端 distill.js（含 preDistillCache 命中）将真实 provider usage 完整落盘至 SQLite checkpoints");
  const cockpitAfter = store.getCockpitAnalytics({ range: "24h", sessionId: sidE2E });
  ok(cockpitAfter.checkpoints.realUsagePages === 1 && cockpitAfter.checkpoints.llmInputTokens === 4100
     && cockpitAfter.checkpoints.llmCachedTokens === 2050,
    "端到端 Cockpit 按单会话精准聚合预蒸馏真实 usage");

  // ── 7. client.js 静检 ────────────────────────────────────────────────────
  console.log("\n[7] client.js 驾驶舱 ROI 静检");
  const clientCode = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"),
    "utf8",
  );
  ok(clientCode.includes("kvCachePenaltyEst") && clientCode.includes("avgBreakEvenSteps") && clientCode.includes("realUsagePages"),
    "client.js 驾驶舱已展示实测 usage、KV 折损与回本步数");

  closeAllStores();
  console.log(`\n✅ smoke_v64_phase3b_tokens_usage_roi 全部通过 (${passed} 项断言)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
