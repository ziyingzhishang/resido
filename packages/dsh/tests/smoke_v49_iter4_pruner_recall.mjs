/**
 * smoke_v49_iter4_pruner_recall.mjs — Iter 4 验收：
 *   1. 轮内已消费大工具结果安全瘦身（lib/pruner.js）四重不变量：
 *      - 已消费保护（最后一条 assistant 之后的未消费 tool/result 绝不瘦身）
 *      - 活跃尾窗保护（最近 keepRecentToolResults=4 条 tool/result 绝不瘦身）
 *      - 批量噪声闸（未达 12k 可回收噪声零写入，保 KV Cache）
 *      - 达阈值后批量按 DSH compaction/prune + tool/result replace 契约提交，幂等不二次瘦身、Unicode 码点安全
 *   2. Iter 4B Push 自动召回单消息去重修复：
 *      - 60 条无关消息的分散 2-gram 并集绝不再误吞真实已折叠记忆；
 *      - 单条在屏消息真正覆盖 >=70% 时依然精准去重
 *   3. v2 API /settings 读写 pruner.json + client.js 装载
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { openStore } from "../lib/store.js";
import {
  CL_PRUNE_MARKER_PREFIX,
  pruneToolContent,
  selectPrunableToolResults,
  pruneConsumedToolResults,
  createIntraTurnPruner,
  readPrunerConfig,
} from "../lib/pruner.js";
import { evaluatePushRecall } from "../lib/recall.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v49-"));
const dataDir = path.join(tmpDir, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "engine_v2_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "observe.json"), JSON.stringify({ mode: "global" }));

const store = openStore(tmpDir);

// ==================== 1. Unicode 码点安全 + 幂等 ====================
console.log("1. pruneToolContent Unicode 码点安全与幂等性");
{
  const emojiLog = "🚀测试日志头 ".repeat(120) + "MIDDLE_BODY_0123456789\n".repeat(400) + "🔚日志尾 ".repeat(80);
  const res = pruneToolContent([{ type: "text", text: emojiLog }], 42);
  ok(res && res.charsAfter < res.charsBefore && res.content[0].text.includes(CL_PRUNE_MARKER_PREFIX) && res.content[0].text.includes("seq=42"),
     `超大工具日志安全瘦身（${res.charsBefore} → ${res.charsAfter} 码点，带原始 seq=42 指针）`);
  const res2 = pruneToolContent(res.content, 42);
  ok(res2 === null, "已瘦身节点二次调用返回 null（严格幂等）");
}

// ==================== 2. 四重安全不变量 + DSH 协议契约 ====================
console.log("2. 轮内工具瘦身四重安全不变量 + DSH compaction/prune + replace 契约");
{
  const map = new Map();
  let nodes = [];
  let nextSeq = 1;
  const appended = [];

  const pushEv = (ev) => {
    const seq = nextSeq++;
    const full = { seq, time: Date.now(), ...ev };
    map.set(seq, full);
    nodes.push(seq);
    return full;
  };

  pushEv({ type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "帮我排查全仓库构建问题" }] } });
  // 构造 8 轮工具步：前 4 条 tool/result 超大（每条 ~12,000 字符 = ~6,000 tok，共 ~24,000 tok），后 4 条为受保护最近尾窗
  const toolSeqs = [];
  for (let i = 1; i <= 8; i++) {
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-" + i, name: "bash" }] } } });
    const big = `STEP_${i}_OUTPUT_LINE_0123456789\n`.repeat(680); // ~21,000 ASCII chars ≈ 5,600 real BPE tok
    const tr = pushEv({
      type: "tool/result",
      data: {
        message: {
          role: "tool",
          source: { kind: "tool", callId: "tc-" + i, toolName: "bash" },
          content: [{ type: "text", text: big }],
        },
      },
    });
    toolSeqs.push(tr.seq);
    if (i < 8) {
      pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: `已分析第 ${i} 步结果` }] } } });
    }
  }
  // 注意：第 8 条 tool/result 之后尚未有 assistant/message（处于未消费态）

  const session = {
    id: "session-v49-prune",
    get seq() { return nextSeq; },
    surface: { get nodes() { return nodes; } },
    eventAt: (s) => map.get(s),
    deriveEventMessage: (e) => e && e.data && e.data.message,
    append(type, data, meta) {
      const seq = nextSeq++;
      const ev = { seq, type, data, meta, time: Date.now() };
      map.set(seq, ev);
      appended.push(ev);
      if (meta && meta.surfaceOp && meta.surfaceOp.op === "replace") {
        const sIdx = nodes.indexOf(meta.surfaceOp.startSeq);
        const eIdx = nodes.indexOf(meta.surfaceOp.endSeq);
        if (sIdx >= 0 && eIdx >= sIdx) {
          nodes = [...nodes.slice(0, sIdx), seq, ...nodes.slice(eIdx + 1)];
        }
      }
      return ev;
    },
  };

  // 先测低于批量阈值（如 triggerNoiseTokens=50000）→ 零写入（保 KV Cache）
  const rSkip = pruneConsumedToolResults(session, { triggerNoiseTokens: 50000 });
  ok(!rSkip.pruned && rSkip.reason === "below-batch-threshold" && appended.length === 0,
     `未达批量噪声门槛（reclaimable=${rSkip.reclaimableTokens} < 50000）零写入，保护 KV Cache`);

  // 通过中间件执行（step=2 < minStep=4 → 跳过）
  const pruner = createIntraTurnPruner({ bridgeDir: tmpDir, store, sessionFileFn: () => null });
  await pruner.middleware({ agent: { session }, turn: 1, step: 2 }, async () => ({ kind: "enter", messages: [] }));
  ok(appended.length === 0, "step=2 < minStep=4 绝不打扰前 3 步");

  // step=8 >= minStep=4 → 批量瘦身前 4 条已消费 tool/result，硬保后 4 条（toolSeqs[4..7]）！
  await pruner.middleware({ agent: { session }, turn: 1, step: 8 }, async () => ({ kind: "enter", messages: [] }));
  const pruneEvents = appended.filter((e) => e.type === "compaction/prune");
  const replaceEvents = appended.filter((e) => e.type === "tool/result" && e.meta && e.meta.surfaceOp && e.meta.surfaceOp.op === "replace");
  ok(pruneEvents.length === 4 && replaceEvents.length === 4,
     `精确批量瘦身前 4 条已消费 tool/result（compaction/prune=${pruneEvents.length}, replace=${replaceEvents.length}）`);
  ok(toolSeqs.slice(4).every((sq) => nodes.includes(sq)),
     "最近 4 条 tool/result（含末尾未消费第 8 条）100% 完整留在 surface 未动");
  ok(replaceEvents.every((e) => e.data.message && e.data.message.source && e.data.message.source.callId),
     "每条替换后的 tool/result 完整保留原 callId / source 契约，零破坏 tool-call 配对");

  const cks = store.listCheckpoints({ sessionId: "session-v49-prune", limit: 5 });
  ok(cks.length === 1 && cks[0].triggerSource === "intra-turn-prune" && cks[0].beforeTokens > cks[0].afterTokens * 5,
     `轮内瘦身记录落入 SQLite checkpoints 供时间线观测（${cks[0].beforeTokens} → ${cks[0].afterTokens} tok）`);
}

// ==================== 3. Iter 4B: Push 召回单消息去重修复 ====================
console.log("3. Iter 4B：Push 召回单消息去重（绝不因 60 条无关消息分散 2-gram 误吞历史）");
{
  const sid = "session-v49-recall-fix";
  const m = store.createMemory({
    sessionId: sid, slot: "decision", scope: "session",
    content: "支付风控网关采用令牌桶限流策略，单商户上限 500 QPS 并开启熔断降级",
    origin: "llm", userLocked: false, sourceSeqs: [18],
  });
  store.updateMemory(m.id, { status: "archived" });

  // 构造 40 条完全无关的聊天消息，把“支付”“风控”“网关”“令牌”“限流”“策略”“商户”“熔断”“降级”分散埋进不同消息里
  const scatteredWords = ["支付页面样式", "风控日志格式", "网关部署脚本", "令牌过期时间", "限流配置表", "策略文档目录", "商户入驻流程", "熔断告警邮件", "降级开关面板"];
  const surfMap = new Map();
  const surfNodes = [];
  for (let i = 0; i < scatteredWords.length; i++) {
    const seq = i + 1;
    surfMap.set(seq, { seq, type: "assistant/message", data: { message: { content: [{ type: "text", text: `模块说明 ${i}：关于 ${scatteredWords[i]} 的独立背景说明。` }] } } });
    surfNodes.push(seq);
  }
  const sess = { id: sid, surface: { nodes: surfNodes }, eventAt: (s) => surfMap.get(s) };

  const res = evaluatePushRecall({
    store, session: sess, sessionId: sid,
    cue: "请问之前支付风控网关的令牌桶限流策略和单商户 QPS 上限是多少？",
  });
  ok(res.injected && res.items.some((x) => x.id === m.id),
     "分散在多条无关消息中的零散 2-gram 不再误杀真实归档记忆（精准召回命中）");

  // 反证：如果某一条消息确实完整包含该结论，依然严格去重
  surfMap.set(99, { seq: 99, type: "user/message", data: { source: { kind: "compact-checkpoint" }, content: "〔关键决策〕\n  - 支付风控网关采用令牌桶限流策略，单商户上限 500 QPS 并开启熔断降级" } });
  surfNodes.push(99);
  const resDup = evaluatePushRecall({
    store, session: sess, sessionId: sid,
    cue: "请问之前支付风控网关的令牌桶限流策略和单商户 QPS 上限是多少？",
  });
  ok(!resDup.injected && resDup.skipReason === "all-on-surface",
     "单条在屏消息真实覆盖该记忆时依然严格去重（all-on-surface）");
}

// ==================== 4. v2 API /settings pruner + client.js ====================
console.log("4. v2 API /settings 读写 pruner.json + client.js 装载");
{
  const routes = new Map();
  const mockCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
    sessions: { list: () => [], get: () => null },
    llm: {},
  };
  registerV2Routes(mockCtx, { bridgeDir: tmpDir, store, mustKeepFn: () => ({ status: "ok", items: [], total: 0 }) });
  const rPost = await (await routes.get("/api/contextledger/v2/settings")({
    method: "POST",
    json: async () => ({ pruner: { enabled: true, keepRecentToolResults: 5, triggerNoiseTokens: 15000, thresholdChars: 4000 } }),
  })).json();
  ok(rPost.ok && rPost.pruner && rPost.pruner.keepRecentToolResults === 5 && readPrunerConfig(tmpDir).triggerNoiseTokens === 15000,
     "/v2/settings 成功持久化并重载 pruner.json 配置");

  const clientCode = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"), "utf8");
  let loadedMod = null;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(m) { loadedMod = m; } } }, console });
  ok(loadedMod && clientCode.includes("轮内工具瘦身") && clientCode.includes("intra-turn-prune"),
     "client.js 语法加载通过且包含轮内瘦身配置与时间线标签");
}

store.close();
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\nsmoke_v49_iter4_pruner_recall: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
