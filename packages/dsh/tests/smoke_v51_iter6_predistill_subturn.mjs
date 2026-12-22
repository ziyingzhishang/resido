/** smoke_v51_iter6_predistill_subturn.mjs — Iter 6 全链路验收测试：
 *  1. selectSubTurnShadowSpan 纯算法验证：tool-call 配对零拆散、不留孤立 tool/result、提取本轮原始诉求
 *  2. 后台预蒸馏（Pre-Distillation）端到端：助手回复结束触发后台只读蒸馏 → 下轮真人输入直接命中缓存（不等待 LLM，LLM 仅调用 1 次）
 *  3. 在途预蒸馏合并（In-Flight Coalescing）：用户快速发问时命中在途 Promise，不触发第 2 次 LLM 计费
 *  4. 超长单轮分段换页（Sub-Turn Compaction）：20 步单轮噪声越线触发 sub-turn 折叠，保留 〔本轮原始诉求〕 + Tier 0 + 尾部 6 步，且遵守冷却时间
 *  5. 并发防护：sub-turn 换页触发瞬间同步置位 activeSessions，同 tick 的 pruner 自动避让零 surface-changed
 *  6. 低摩擦提升建议（getPromotionSuggestions）：精准识别跨轮稳态 constraint/decision 供一键锁定或项目共享
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores } from "../lib/store.js";
import { selectSubTurnShadowSpan } from "../lib/compact.js";
import { evaluateSubTurnTrigger } from "../lib/snr.js";
import { createDistiller } from "../lib/distill.js";
import { createIntraTurnPruner } from "../lib/pruner.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v51-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");

function makeMockSession(id, initialEvents = []) {
  const surf = new Map();
  let nextSeq = 1;
  for (const e of initialEvents) {
    const seq = nextSeq++;
    surf.set(seq, { seq, time: Date.now() + seq, ...e });
  }
  return {
    id,
    get seq() { return nextSeq; },
    _surf: surf,
    push(type, data) {
      const seq = nextSeq++;
      const ev = { seq, time: Date.now() + seq, type, data };
      surf.set(seq, ev);
      return ev;
    },
    requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-v4-flash" } }),
    requestContext: () => ({ contextWindow: 128000 }),
    surface: { get nodes() { return [...surf.keys()]; } },
    eventAt: (s) => surf.get(s),
    append(type, data, meta) {
      const seq = nextSeq++;
      const ev = { type, seq, time: Date.now(), data, meta };
      const op = meta && meta.surfaceOp;
      if (op && op.op === "replace") {
        const keys = [...surf.keys()];
        const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
        if (i >= 0 && j >= i) {
          for (const k of keys.slice(i, j + 1)) surf.delete(k);
          surf.set(seq, ev);
        }
      }
      return ev;
    },
  };
}

const sessPath = path.join(tmp, "sess.jsonl.zstd");
fs.writeFileSync(sessPath, "dummy-zstd-bytes");
const store = openStore(bridge);

// =========================================================================
// 1. selectSubTurnShadowSpan 算法与 tool-call 配对不变量
// =========================================================================
console.log("\n[1] selectSubTurnShadowSpan 配对平衡与原文保留验证");
{
  const s = makeMockSession("s-subturn-algo");
  s.push("system/message", { message: { content: "system prompt" } });
  s.push("user/message", { source: { kind: "user" }, content: "请重构整个存储引擎并验证性能达标" });
  for (let i = 1; i <= 16; i++) {
    s.push("assistant/message", {
      message: {
        content: [
          { type: "text", text: `步骤 ${i} 检查模块` },
          { type: "tool-call", id: `call_${i}`, name: "read_file", arguments: "{}" },
        ],
      },
    });
    s.push("tool/result", {
      message: { role: "tool", content: [{ type: "text", text: `工具返回 #${i}：` + "X".repeat(6000) }] },
    });
  }
  const nodes = s.surface.nodes;
  const span = selectSubTurnShadowSpan(nodes, (q) => s.eventAt(q), { retainTailSteps: 6, minFoldSteps: 6 });
  ok(!!span && span.subTurn === true, `选出合法 sub-turn 折叠区间（foldedSteps=${span && span.foldedSteps}, retainedSteps=${span && span.retainedSteps}）`);
  ok(span.startSeq === nodes[1], "跳过 system/message，从首条对话节点开始折叠");
  ok(span.activeTurnUserText.includes("请重构整个存储引擎并验证性能达标"), "精准提取被折叠的当前轮原始用户指令");
  const tailFirst = s.eventAt(nodes[span.endIdx + 1]);
  ok(tailFirst && tailFirst.type === "assistant/message", `尾部首节点为 ${tailFirst && tailFirst.type}（绝非孤立 tool/result）`);
  const evalRes = evaluateSubTurnTrigger({
    nodes,
    eventAt: (q) => s.eventAt(q),
    step: 16,
    contextWindow: 128000,
    pressureTokens: 60000,
  });
  ok(evalRes.shouldTrigger === true && evalRes.triggerSource === "sub-turn",
    `evaluateSubTurnTrigger 正确触发（reason=${evalRes.reason}, basis=${evalRes.triggerBasis}）`);
}

// =========================================================================
// 2. 后台预蒸馏（Pre-Distillation）：助手回复完后台蒸馏 → 下轮零等待命中
// =========================================================================
console.log("\n[2] 后台预蒸馏：零等待缓存命中（LLM 仅调用 1 次）");
{
  const sid2 = "session-predistill-hit";
  const s2 = makeMockSession(sid2);
  // 第 1 轮（含配对完整的工具调用 + 大量工具噪声）
  s2.push("user/message", { source: { kind: "user" }, content: "请扫描所有日志文件并定位超时根因" });
  for (let i = 0; i < 4; i++) {
    s2.push("assistant/message", { message: { content: [{ type: "tool-call", id: `p2_${i}`, name: "read_log", arguments: "{}" }] } });
    s2.push("tool/result", { message: { role: "tool", content: [{ type: "text", text: `日志片段 ${i}：` + "N".repeat(12000) }] } });
  }
  s2.push("assistant/message", { message: { content: [{ type: "text", text: "已定位到同步阻塞根因。" }] } });
  // 第 2 轮刚刚结束（助手发出了无 tool-call 的最终回复）
  s2.push("user/message", { source: { kind: "user" }, content: "下一步怎么修？" });
  const finalReply = s2.push("assistant/message", { message: { content: [{ type: "text", text: "改为异步流式处理即可。" }] } });

  let llmCalls = 0;
  const LLM_DELAY_MS = 500;
  const countedLlm = {
    async prepareCall(proposed, _sig, configure) {
      llmCalls += 1;
      return {
        config: configure(proposed, { reasoning: { efforts: [{ id: "off" }] } }),
        async *stream() {
          await new Promise((r) => setTimeout(r, LLM_DELAY_MS));
          yield {
            type: "text-delta",
            text: JSON.stringify({
              goal: "修复日志扫描同步阻塞超时",
              constraints: [{ text: "严禁在事件循环调用同步子进程", seqs: [1], tags: ["防卡顿"] }],
              decisions: [{ text: "改为异步流式处理", seqs: [6], tags: ["异步化"] }],
              progress: [],
              open_issues: [],
              next_step: "实现并回归验证",
            }),
          };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      };
    },
  };

  const distiller = createDistiller({
    bridgeDir: bridge,
    config: { distillCheckpoint: true },
    store,
    llm: countedLlm,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => sessPath,
    defer: (fn) => fn(),
  });

  // 助手完成第 2 轮答复 → 触发后台预蒸馏
  distiller.onSessionEvent(s2, finalReply);
  await distiller.drain();
  ok(llmCalls === 1, `助手答复后后台预蒸馏自动执行（llmCalls=${llmCalls}）`);

  // 用户发出第 3 轮消息 → 必须零等待直接命中预蒸馏缓存（不等待 LLM，且不再调 LLM）
  const turn3 = s2.push("user/message", { source: { kind: "user" }, content: "好的，请立即动手修改并测试" });
  const t0 = performance.now();
  distiller.onSessionEvent(s2, turn3);
  await distiller.drain();
  const elapsedMs = performance.now() - t0;

  const latest = store.getLatestCheckpoint(sid2, "applied");
  ok(llmCalls === 1, `第 3 轮换页命中预蒸馏缓存，未重复调用 LLM（llmCalls=${llmCalls}）`);
  ok(latest && latest.distillMode === "llm-predistill", `落盘 checkpoint 模式为 ${latest && latest.distillMode}`);
  ok(elapsedMs < LLM_DELAY_MS, `第 3 轮换页端到端零等待完成（${elapsedMs.toFixed(1)}ms < ${LLM_DELAY_MS}ms LLM 耗时）`);
}

// =========================================================================
// 3. 在途预蒸馏合并（In-Flight Coalescing）：用户不等预蒸馏完就提问 → 共享同一 Promise
// =========================================================================
console.log("\n[3] 在途预蒸馏合并（用户快速发问不双倍计费）");
{
  const sid3 = "session-predistill-coalesce";
  const s3 = makeMockSession(sid3);
  s3.push("user/message", { source: { kind: "user" }, content: "第 1 轮长任务" });
  for (let i = 0; i < 4; i++) {
    s3.push("assistant/message", { message: { content: [{ type: "tool-call", id: `p3_${i}`, name: "read_log", arguments: "{}" }] } });
    s3.push("tool/result", { message: { role: "tool", content: [{ type: "text", text: "M".repeat(12000) }] } });
  }
  s3.push("assistant/message", { message: { content: [{ type: "text", text: "完成第 1 轮。" }] } });
  s3.push("user/message", { source: { kind: "user" }, content: "第 2 轮提问" });
  const reply2 = s3.push("assistant/message", { message: { content: [{ type: "text", text: "第 2 轮回复。" }] } });

  let llmCalls = 0;
  let releaseLlm;
  let started;
  const startedP = new Promise((r) => { started = r; });
  const slowLlm = {
    async prepareCall(proposed, _sig, configure) {
      llmCalls += 1;
      return {
        config: configure(proposed, { reasoning: { efforts: [{ id: "off" }] } }),
        async *stream() {
          started();
          await new Promise((r) => { releaseLlm = r; });
          yield {
            type: "text-delta",
            text: JSON.stringify({
              goal: "在途合并验证",
              constraints: [],
              decisions: [{ text: "共享在途预蒸馏 Promise", seqs: [1] }],
              progress: [],
              open_issues: [],
              next_step: "",
            }),
          };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      };
    },
  };

  const distiller = createDistiller({
    bridgeDir: bridge,
    config: { distillCheckpoint: true },
    store,
    llm: slowLlm,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => sessPath,
    defer: (fn) => fn(),
  });

  // 启动后台预蒸馏（尚未结束）
  distiller.onSessionEvent(s3, reply2);
  await startedP;
  ok(llmCalls === 1, "后台预蒸馏已启动且处于在途状态");

  // 用户在预蒸馏完成前就发出第 3 轮消息
  const turn3 = s3.push("user/message", { source: { kind: "user" }, content: "紧接着的第 3 轮输入" });
  distiller.onSessionEvent(s3, turn3);
  await new Promise((r) => setTimeout(r, 15));
  releaseLlm();
  await distiller.drain();

  const latest3 = store.getLatestCheckpoint(sid3, "applied");
  ok(llmCalls === 1, `在途合并生效：全程仅调用 1 次 LLM（llmCalls=${llmCalls}）`);
  ok(latest3 && latest3.distillMode === "llm-predistill", `合并完成后正确命中 pre-distill 并应用（mode=${latest3 && latest3.distillMode}）`);
}

// =========================================================================
// 4 & 5. 超长单轮分段换页 + pruner 同步避让 + 冷却闸
// =========================================================================
console.log("\n[4 & 5] 超长单轮分段换页 + pruner 同步避让 + 冷却闸");
{
  const sid4 = "session-subturn-live";
  const s4 = makeMockSession(sid4);
  s4.push("system/message", { message: { content: "sys" } });
  s4.push("user/message", { source: { kind: "user" }, content: "帮我完成 20 步全仓库重构并输出验收报告" });
  for (let i = 1; i <= 16; i++) {
    s4.push("assistant/message", {
      message: {
        content: [
          { type: "text", text: `步骤 ${i} 执行重构` },
          { type: "tool-call", id: `c_${i}`, name: "read_file", arguments: "{}" },
        ],
      },
    });
    s4.push("tool/result", {
      message: { role: "tool", content: [{ type: "text", text: `大文件输出 #${i}：` + "Z".repeat(16000) }] },
    });
  }

  let releaseSub;
  let subStarted;
  const subStartedP = new Promise((r) => { subStarted = r; });
  const subLlm = {
    async prepareCall(proposed, _sig, configure) {
      return {
        config: configure(proposed, { reasoning: { efforts: [{ id: "off" }] } }),
        async *stream() {
          subStarted();
          await new Promise((r) => { releaseSub = r; });
          yield {
            type: "text-delta",
            text: JSON.stringify({
              goal: "20 步全仓库重构",
              constraints: [],
              decisions: [{ text: "分模块渐进重构并保留测试", seqs: [2] }],
              progress: [{ text: "已完成前 10 步模块读取与分析", seqs: [10] }],
              open_issues: [],
              next_step: "继续执行剩余 10 步重构",
            }),
          };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      };
    },
  };

  const distiller = createDistiller({
    bridgeDir: bridge,
    config: { distillCheckpoint: true },
    store,
    llm: subLlm,
    mustKeepFn: () => ({ status: "ok", lines: ["  - [WI-600|working] 必保留事项"], markers: ["[WI-600|working]"], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => sessPath,
    defer: (fn) => fn(),
  });
  const pruner = createIntraTurnPruner({
    bridgeDir: bridge,
    store,
    sessionFileFn: () => sessPath,
    isDistillActiveFn: (s) => distiller.isSessionDistilling(s),
  });

  const nodesBefore = s4.surface.nodes.length;
  const trig = distiller.maybeSubTurnRefresh(s4, { step: 16 });
  ok(trig.triggered === true, `单轮第 16 步触发 sub-turn 分段换页（${trig.triggerBasis}）`);
  ok(distiller.isSessionDistilling(sid4) === true, "maybeSubTurnRefresh 同步置位 activeSessions 锁");

  // 同一 pre-step 链上紧随其后的 pruner 必须立刻避让
  const snapNodes = s4.surface.nodes.slice();
  await pruner.middleware({ step: 16, agent: { session: s4 } }, async () => ({ kind: "enter", messages: [] }));
  assert.deepStrictEqual(s4.surface.nodes, snapNodes);
  ok(true, "同 tick 的 pruner 立即感知 sub-turn 在途并避让，surface 零冲突");

  await subStartedP;
  releaseSub();
  const res4 = await trig.promise;
  ok(res4 && res4.applied === true && res4.subTurn === true,
    `sub-turn 分段换页成功 applied（before=${res4.beforeTokens} → after=${res4.afterTokens} tok, shadowed=${res4.shadowedCount}）`);
  ok(s4.surface.nodes.length < nodesBefore - 10, `表面节点从 ${nodesBefore} 锐减至 ${s4.surface.nodes.length}`);

  const ck4 = store.getLatestCheckpoint(sid4, "applied");
  ok(ck4 && ck4.workingSet.includes("〔本轮原始诉求〕") && ck4.workingSet.includes("帮我完成 20 步全仓库重构并输出验收报告"),
    "sub-turn 工作集完整置顶保留 〔本轮原始诉求〕 原文");
  ok(ck4.workingSet.includes("[WI-600|working]"), "sub-turn 工作集完整保留 Tier 0 mustKeep");

  // 立刻再次调用必须命中冷却闸（保护 KV Cache）
  const trig2 = distiller.maybeSubTurnRefresh(s4, { step: 17 });
  ok(trig2.triggered === false && trig2.reason === "subturn-cooldown",
    `冷却闸生效（reason=${trig2.reason}），防止连续步震荡破坏 KV Cache`);
}

// =========================================================================
// 6. getPromotionSuggestions 低摩擦记忆提升建议
// =========================================================================
console.log("\n[6] getPromotionSuggestions 低摩擦提升建议");
{
  const s6 = "session-promo";
  store.createMemory({
    sessionId: s6, scope: "session", slot: "constraint", userLocked: false, origin: "llm",
    content: "严禁在生产环境使用同步子进程", sourceSeqs: [10, 25],
  });
  store.createMemory({
    sessionId: s6, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "全项目统一采用 SQLite WAL + FTS5 单库架构", sourceSeqs: [12, 30],
  });
  store.createMemory({
    sessionId: s6, scope: "session", slot: "progress", userLocked: false, origin: "llm",
    content: "已完成单测编写", sourceSeqs: [14, 32],
  });
  const suggs = store.getPromotionSuggestions(s6);
  ok(suggs.length === 2, `精准筛出 2 条跨轮稳态高价值建议（排除 progress，实际=${suggs.length}）`);
  ok(suggs.some((x) => x.slot === "constraint" && x.recommendedAction === "lock"), "constraint 推荐一键锁定");
  ok(suggs.some((x) => x.slot === "decision" && x.recommendedAction === "promote-project"), "decision 推荐升为项目共享");
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n[smoke_v51_iter6_predistill_subturn] ALL ${passed}/${passed} ASSERTIONS PASSED`);
