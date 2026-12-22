/**
 * smoke_v74_usage_kv_health.mjs — Resido v0.5 Iter 2 验收：
 *   1. extractEventUsage 兼容 DSH/Anthropic（additive）与 OpenAI（inclusive）及零缓存形态
 *   2. measureSurfaceUsage + collectSnapshot 接入真实 assistant/message.data.usage（消除 tokenMeter 不可达降级）
 *   3. 自适应 KV-ROI 门控：高缓存命中（99%）正确延后，零缓存网关（0%）绝不误延迟
 *   4. classifyContextHealthBand 绝对 Token 甜点区（25k–160k）判定，消除 1M 窗口 5%–15% 百分比错觉
 *   5. /v2/cockpit 与 /v2/workspace 透出 pressureBasis / cacheHitRatio / healthBand + client.js VM & 5 语言齐平
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { openStore } from "../lib/store.js";
import {
  extractEventUsage,
  measureSurfaceUsage,
  classifyContextHealthBand,
  evaluateSnrTrigger,
} from "../lib/snr.js";
import { collectSnapshot } from "../lib/distill.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

// ==================== 1. extractEventUsage 多厂商形态 ====================
console.log("1. extractEventUsage 多厂商字段归一化");
{
  const dshEv = {
    seq: 15866,
    type: "assistant/message",
    data: {
      usage: { inputTokens: 386, outputTokens: 301, totalTokens: 53295, cacheReadTokens: 52608 },
    },
  };
  const uDsh = extractEventUsage(dshEv);
  ok(uDsh && uDsh.promptTokens === 52994 && uDsh.cacheReadTokens === 52608 && Math.abs(uDsh.cacheHitRatio - 0.9927) < 0.001,
    `DSH additive 形态精确还原 promptTokens=${uDsh && uDsh.promptTokens}, cacheHit=${uDsh && uDsh.cacheHitRatio}`);

  const oaiEv = {
    seq: 100,
    type: "assistant/message",
    data: {
      usage: { prompt_tokens: 40000, completion_tokens: 500, total_tokens: 40500, prompt_tokens_details: { cached_tokens: 30000 } },
    },
  };
  const uOai = extractEventUsage(oaiEv);
  ok(uOai && uOai.promptTokens === 40000 && uOai.cacheReadTokens === 30000 && uOai.cacheHitRatio === 0.75,
    `OpenAI inclusive 形态精确还原 promptTokens=${uOai && uOai.promptTokens}, cacheHit=${uOai && uOai.cacheHitRatio}`);

  const zeroCacheEv = {
    seq: 101,
    type: "assistant/message",
    data: {
      usage: { inputTokens: 20000, cacheReadTokens: 0, outputTokens: 300, totalTokens: 20300 },
    },
  };
  const uZero = extractEventUsage(zeroCacheEv);
  ok(uZero && uZero.promptTokens === 20000 && uZero.cacheHitRatio === 0,
    "明确零缓存返回 cacheHitRatio=0（与无字段返回 null 区分）");
}

// ==================== 2. measureSurfaceUsage & collectSnapshot ====================
console.log("\n2. measureSurfaceUsage 与 collectSnapshot Tier 1.5 精准计量");
{
  const evMap = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "排查生产性能" } }],
    [2, {
      seq: 2, type: "assistant/message",
      data: {
        message: { role: "assistant", content: [{ type: "text", text: "好的，先查日志" }] },
        usage: { inputTokens: 1200, cacheReadTokens: 88800, outputTokens: 200, totalTokens: 90200 },
      },
    }],
    [3, {
      seq: 3, type: "tool/result",
      data: { message: { role: "tool", content: [{ type: "text", text: "a".repeat(4000) }] } },
    }],
  ]);
  const sess = {
    id: "sess-usage-1",
    header: { id: "sess-usage-1", cwd: "/repo/u" },
    surface: { nodes: [1, 2, 3] },
    eventAt: (s) => evMap.get(s),
    requestContext: () => ({ contextWindow: 1000000, provider: "deepseek", model: "deepseek-chat" }),
  };
  const mu = measureSurfaceUsage([1, 2, 3], (s) => evMap.get(s));
  ok(mu.found && mu.promptTokens === 90000 && mu.deltaTokens > 500 && mu.totalTokens > 90500 && Math.abs(mu.cacheHitRatio - 0.9867) < 0.002,
    `measureSurfaceUsage 精确叠加厂商 usage 与尾部增量（total=${mu.totalTokens}, delta=${mu.deltaTokens}, hit=${mu.cacheHitRatio}）`);

  const snap = collectSnapshot(sess, { seq: null, data: {} }, null, null);
  ok(snap.pressure.capacityBasis === "session-usage"
    && snap.pressure.pressureTokens === mu.totalTokens
    && snap.pressure.contextWindow === 1000000
    && Math.abs(snap.pressure.cacheHitRatio - mu.cacheHitRatio) < 0.001,
    `tokenMeter 不可达时 collectSnapshot 自动升级为 session-usage（basis=${snap.pressure.capacityBasis}, tok=${snap.pressure.pressureTokens}）`);

  const snapBrokenTm = collectSnapshot(sess, { seq: null, data: {} }, null, () => ({ pressureTokens: 0, contextWindow: 1000000 }));
  ok(snapBrokenTm.pressure.capacityBasis === "session-usage" && snapBrokenTm.pressure.pressureTokens === mu.totalTokens,
    "tokenMeter 断网清零时自动降级到 session-usage 精确口径");
}

// ==================== 3. 自适应 KV-ROI 门控 ====================
console.log("\n3. 实测 cacheHitRatio 驱动自适应 KV-ROI 门控");
{
  // 构造：已有 checkpoint + 3 轮，可折叠区约 10k 噪声（< 24k 硬穿透上限），但前缀总占用 180k（300k 窗 60%? 用 500k 窗 = 36%，避开 <18% 死区和 >=55% 穿透！）
  const evMap = new Map();
  const nodes = [];
  let seq = 1;
  const push = (type, data) => { const s = seq++; evMap.set(s, { seq: s, type, data }); nodes.push(s); return s; };
  push("user/message", { source: { kind: "compact-checkpoint", provider: "resido" }, content: "<compacted-summary>\n旧摘要\n</compacted-summary>" });
  push("user/message", { source: { kind: "user" }, content: "第1轮任务" });
  push("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: { cmd: "ls" } }] } });
  push("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "c1" }, content: [{ type: "text", text: "z".repeat(42000) }] } });
  push("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "第1轮完成" }] } });
  push("user/message", { source: { kind: "user" }, content: "第2轮任务" });
  push("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "第2轮完成" }] } });
  push("user/message", { source: { kind: "user" }, content: "第3轮任务" });
  push("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "第3轮进行中" }] } });

  const highCache = evaluateSnrTrigger({
    nodes,
    eventAt: (s) => evMap.get(s),
    hasPriorCheckpoint: true,
    lastCheckpointAt: 0,
    pressureTokens: 180000,
    contextWindow: 500000,
    cacheHitRatio: 0.99,
  });
  ok(highCache.shouldTrigger === false && highCache.kvDeferred === true && highCache.reason === "kv-roi-deferred",
    `高缓存命中（99%）大前缀小噪声正确触发 kv-roi-deferred（H=${highCache.kvBreakEvenSteps}）`);

  const zeroCache = evaluateSnrTrigger({
    nodes,
    eventAt: (s) => evMap.get(s),
    hasPriorCheckpoint: true,
    lastCheckpointAt: 0,
    pressureTokens: 180000,
    contextWindow: 500000,
    cacheHitRatio: 0,
  });
  ok(zeroCache.shouldTrigger === true && zeroCache.kvDeferred === false && zeroCache.triggerSource === "snr-degraded",
    `零缓存网关（0%）不产生虚假 KV 重建延迟，直接放行换页（reason=${zeroCache.reason}）`);
}

// ==================== 4. classifyContextHealthBand 甜点区判定 ====================
console.log("\n4. 绝对 Token 甜点区健康带判定");
{
  ok(classifyContextHealthBand({ pressureTokens: 114000, contextWindow: 1000000 }).band === "sweet-spot",
    "114k / 1M (11.4%) 判定为 sweet-spot 甜点区");
  ok(classifyContextHealthBand({ pressureTokens: 12000, contextWindow: 1000000 }).band === "light",
    "12k / 1M (1.2%) 判定为 light 轻负载");
  ok(classifyContextHealthBand({ pressureTokens: 210000, contextWindow: 1000000 }).band === "elevated",
    "210k / 1M (21%, >160k) 判定为 elevated 爬升区");
  ok(classifyContextHealthBand({ pressureTokens: 520000, contextWindow: 1000000 }).band === "critical",
    "520k / 1M (52%) 判定为 critical 超墙区");
  ok(classifyContextHealthBand({ pressureTokens: 18000, contextWindow: 1000000, deadzoneSuppressed: true }).band === "sweet-spot",
    "deadzoneSuppressed 低水位静默显式归入 sweet-spot");
}

// ==================== 5. /v2/cockpit & /v2/workspace API + client.js + 5 语言齐平 ====================
console.log("\n5. /v2/cockpit & /v2/workspace 健康带与 KV 命中率透传 + 前端校验");
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v74-"));
  const store = openStore(tmpDir);
  const evMap = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "测试实时健康水位" } }],
    [2, {
      seq: 2, type: "assistant/message",
      data: {
        message: { role: "assistant", content: [{ type: "text", text: "收到" }] },
        usage: { inputTokens: 800, cacheReadTokens: 99200, outputTokens: 120, totalTokens: 100120 },
      },
    }],
  ]);
  const liveSess = {
    id: "sess-ui-health-1",
    header: { id: "sess-ui-health-1", cwd: "/repo/health" },
    surface: { nodes: [1, 2] },
    eventAt: (s) => evMap.get(s),
    requestContext: () => ({ contextWindow: 1000000, provider: "deepseek", model: "deepseek-chat" }),
  };
  const routes = new Map();
  const mockCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
    sessions: { list: () => [liveSess], get: (id) => (id === "sess-ui-health-1" ? liveSess : null) },
    llm: {},
  };
  registerV2Routes(mockCtx, { bridgeDir: tmpDir, store, mustKeepFn: () => ({ status: "empty", lines: [], items: [], total: 0 }) });

  const ckRes = await (await routes.get("/api/resido/v2/cockpit")({
    method: "GET",
    url: "http://local/api/resido/v2/cockpit?range=24h",
  })).json();
  const row = (ckRes.sessions || []).find((s) => s.sessionId === "sess-ui-health-1");
  ok(row && row.pressureBasis === "session-usage" && row.pressureTokens === 100120
    && row.healthBand === "sweet-spot" && Math.abs(row.cacheHitRatio - 0.992) < 0.002,
    `/v2/cockpit 准确透出 session-usage / sweet-spot / cacheHit=${row && row.cacheHitRatio}`);

  const wsRes = await (await routes.get("/api/resido/v2/workspace")({
    method: "GET",
    url: "http://local/api/resido/v2/workspace?sessionId=sess-ui-health-1",
  })).json();
  ok(wsRes.snr && wsRes.snr.pressureBasis === "session-usage" && wsRes.snr.healthBand === "sweet-spot"
    && Math.abs(wsRes.snr.cacheHitRatio - 0.992) < 0.002,
    `/v2/workspace 准确透出 snr.healthBand=${wsRes.snr && wsRes.snr.healthBand}, pressureBasis=${wsRes.snr && wsRes.snr.pressureBasis}`);

  const clientCode = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"), "utf8");
  let loadedMod = null;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(m) { loadedMod = m; } } }, console });
  ok(loadedMod && clientCode.includes("sc.bandSweet") && clientCode.includes("sc.kvHitShort") && clientCode.includes("ck2.quadQuietZone"),
    "client.js 语法装载通过且包含健康甜点区、KV 命中率与静默带标注");

  const localesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/client/locales");
  const langFiles = ["zh-CN.json", "en.json", "ja.json", "zh-HK.json", "zh-TW.json"];
  const keySets = langFiles.map((f) => Object.keys(JSON.parse(fs.readFileSync(path.join(localesDir, f), "utf8"))).sort().join(","));
  ok(keySets.every((ks) => ks === keySets[0]), "5 语言 locale 文件键集 100% 齐平");

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v74_usage_kv_health: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
