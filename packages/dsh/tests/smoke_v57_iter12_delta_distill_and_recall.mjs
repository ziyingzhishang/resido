/** smoke_v57_iter12_delta_distill_and_recall.mjs — Iter 12 全链路验收测试：
 *  1. 12A 增量 Delta 蒸馏：M1..Mn 短编号输入、keep/drop/add 无损合并（原字零漂移）
 *  2. 12A 护栏校验：userLocked 不可 drop、autoProtected 漏填 keep 仍隐式保底、兼容模型回退吐全量 JSON
 *  3. 12A distillWithLlm 端到端：>=3 条基线自动激活 deltaMode + subTurn 16k 输入精炼 + rawOutChars 遥测
 *  4. 12B 焦点复合线索召回（通道 A）：口语延续指令「我又做出了一些优化，请重新检查」借焦点强锚词唤醒归档历史
 *  5. 12B 严守 FPR=0%：纯寒暄「好的/谢谢」与无关话题即使提供 focusHint 也 100% 拒绝注入
 *  6. 12B 轮内工具发现延迟唤醒（通道 B）：step=1 信息空白未命中 → step=2 读文件后精准延迟推送 → step=3 严格幂等不重复
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores } from "../lib/store.js";
import { buildDistillInput, parseDeltaDistillJson, distillWithLlm } from "../lib/llm_distill.js";
import {
  isContinuationCue,
  extractCodeAnchors,
  buildFocusHint,
  extractToolDiscoveryCue,
  evaluatePushRecall,
  createPushRecall,
} from "../lib/recall.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v57-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "engine_v2"), "on\n");

const store = openStore(bridge);

// =========================================================================
// 1. 12A: 增量 Delta 蒸馏解析与防误删护栏
// =========================================================================
console.log("\n[1] 12A 增量 Delta 蒸馏与防误删护栏");
{
  const existing = [
    { id: "m1", slot: "constraint", content: "生产主线程严禁 execFileSync", userLocked: true, autoProtected: false, sourceSeqs: [1], tags: ["主线程"] },
    { id: "m2", slot: "constraint", content: "v2 模式不得新增 cl.py 依赖", userLocked: false, autoProtected: true, sourceSeqs: [2, 5], tags: ["去Python化"] },
    { id: "m3", slot: "decision", content: "采用 SQLite WAL + FTS5 单库", userLocked: false, autoProtected: false, sourceSeqs: [3], tags: ["单库"] },
    { id: "m4", slot: "progress", content: "已完成旧日志清理脚本（已过期临时步骤）", userLocked: false, autoProtected: false, sourceSeqs: [4], tags: [] },
    { id: "m5", slot: "goal", content: "完成 ContextLedger 提速与召回优化", userLocked: false, autoProtected: false, sourceSeqs: [1], tags: [] },
  ];
  const evMap = new Map([
    [10, { seq: 10, type: "user/message", data: { source: { kind: "user" }, content: "继续推进 delta 协议落地" } }],
    [11, { seq: 11, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已在 lib/llm_distill.js 落地 parseDeltaDistillJson。" }] } } }],
  ]);

  const built = buildDistillInput({ shadowedSeqs: [10, 11] }, (s) => evMap.get(s), 16000, {
    existingMemories: existing,
    withSeqs: true,
    deltaMode: true,
  });
  ok(built.text.includes("M1 [constraint]") && built.text.includes("M2 [constraint|🛡️]"),
    "Delta 输入携带 M1..Mn 短编号与 🛡️ 自动保护标记");
  ok(built.deltaCatalog.length === 5, `deltaCatalog 完整映射 5 条基线记忆（len=${built.deltaCatalog.length}）`);

  // 故意让模型：漏填 M2（autoProtected）、企图 drop M1（userLocked）、正常 drop M4、新增 1 条 progress
  const deltaOut = JSON.stringify({
    mode: "delta",
    keep: ["M3", "M5"],
    drop: ["M1", "M4"],
    add: [{ slot: "progress", text: "落地 lib/llm_distill.js 增量 Delta 协议，稳态输出降 70%", seqs: [11], tags: ["提速", "增量蒸馏"] }],
    next_step: "运行 smoke_v57 全量回归验证",
  });
  const merged = parseDeltaDistillJson(deltaOut, built.deltaCatalog, [10, 11]);
  ok(merged._deltaApplied === true, "parseDeltaDistillJson 标记 _deltaApplied=true");
  ok(merged.constraints.includes("生产主线程严禁 execFileSync"), "硬护栏：userLocked (M1) 即使被放进 drop 也绝不丢失");
  ok(merged.constraints.includes("v2 模式不得新增 cl.py 依赖"), "硬护栏：autoProtected (M2) 漏填进 keep 仍隐式保底保留");
  ok(merged.decisions.includes("采用 SQLite WAL + FTS5 单库"), "keep (M3) 原字保留零漂移");
  ok(!merged.progress.some((p) => p.includes("旧日志清理脚本")), "显式 drop (M4) 正常淘汰");
  ok(merged.progress.some((p) => p.includes("增量 Delta 协议")) && merged.next_step.includes("smoke_v57"),
    "新增 progress 与 next_step 精准并入标准 parsed 结构");

  // 兼容兜底：若模型仍吐出全量 JSON，无缝兼容不报错
  const fullFallback = JSON.stringify({
    goal: "全量兼容目标",
    constraints: ["保持零崩溃"],
    decisions: [],
    progress: ["完成兼容验证"],
    open_issues: [],
    next_step: "下一步",
  });
  const parsedFull = parseDeltaDistillJson(fullFallback, built.deltaCatalog, [10, 11]);
  ok(parsedFull._deltaApplied === false && parsedFull.goal === "全量兼容目标",
    "Delta 解析器无缝兼容模型回退输出的全量 JSON");
}

// =========================================================================
// 2. 12A: distillWithLlm 自动切换 Delta 模式 + subTurn 16k 输入精炼
// =========================================================================
console.log("\n[2] 12A distillWithLlm 自动 Delta 模式与 subTurn 输入精炼");
{
  const existing = [
    { id: "m1", slot: "constraint", content: "严禁阻塞主线程", userLocked: false, autoProtected: true, sourceSeqs: [1], tags: [] },
    { id: "m2", slot: "decision", content: "使用 WAL 模式", userLocked: false, autoProtected: false, sourceSeqs: [2], tags: [] },
    { id: "m3", slot: "goal", content: "优化性能", userLocked: false, autoProtected: false, sourceSeqs: [1], tags: [] },
  ];
  const evMap = new Map();
  const seqs = [];
  for (let i = 1; i <= 30; i++) {
    seqs.push(i);
    evMap.set(i, { seq: i, type: "tool/result", data: { message: { content: [{ type: "text", text: `log_${i}: ` + "A".repeat(1200) }] } } });
  }
  evMap.set(31, { seq: 31, type: "assistant/message", data: { message: { content: [{ type: "text", text: "完成第 30 步分析。" }] } } });
  seqs.push(31);

  let capturedSystem = "";
  let capturedUserLen = 0;
  const fakeLlm = {
    stream(req) {
      capturedSystem = req.system || "";
      capturedUserLen = (req.messages[0].content[0].text || "").length;
      return (async function* () {
        yield {
          type: "text-delta",
          text: JSON.stringify({
            mode: "delta",
            keep: ["M1", "M2", "M3"],
            drop: [],
            add: [{ slot: "progress", text: "完成 30 步日志分析", seqs: [31], tags: ["日志分析"] }],
          }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
  const fakeSession = {
    id: "sess-delta-1",
    requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-v4-flash" } }),
  };

  const dr = await distillWithLlm({
    llm: fakeLlm,
    session: fakeSession,
    shadow: { shadowedSeqs: seqs, subTurn: true },
    eventAt: (s) => evMap.get(s),
    bridgeDir: bridge,
    existingMemories: existing,
  });
  ok(dr.used === true && dr.deltaMode === true, "基线 >=3 条时 distillWithLlm 自动启用 Delta 模式");
  ok(capturedSystem.includes("增量上下文蒸馏器") && dr.rawOutChars < 300,
    `Delta 模式启用精简提示词且输出极紧凑（rawOutChars=${dr.rawOutChars}）`);
  ok(dr.inChars <= 16500 && capturedUserLen < 17500,
    `subTurn 模式下输入自动精炼至 <=16k 字符（inChars=${dr.inChars}）`);
}

// =========================================================================
// 3. 12B: 通道 A 焦点复合线索召回 + 负例 FPR=0% 护栏
// =========================================================================
console.log("\n[3] 12B 焦点复合线索召回（通道 A）与 FPR=0% 负例护栏");
{
  const sid = "session-iter12-recall";
  const mArchGate = store.createMemory({
    sessionId: sid, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "lib/gate.js 的 tfSampled 采样窗口限定首 1600 尾 400 字符，配合 256 槽 LRU tfCache 将延迟压至 0.94ms。",
    sourceSeqs: [18], tags: ["守门提速", "防超时"],
  });
  store.updateMemory(mArchGate.id, { status: "archived", recordLog: false });

  const mArchPruner = store.createMemory({
    sessionId: sid, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "lib/pruner.js 轮内瘦身保护最近 4 条 tool/result，批量触发噪声阈值 12000 tok，与蒸馏器共享互斥锁。",
    sourceSeqs: [25], tags: ["轮内瘦身", "单轮防爆"],
  });
  store.updateMemory(mArchPruner.id, { status: "archived", recordLog: false });

  ok(isContinuationCue("我又做出了一些优化，请重新检查") === true, "准确识别延续/复核类口语");
  ok(isContinuationCue("好的，谢谢！") === false, "纯寒暄句不触发焦点补全");
  ok(isContinuationCue("今天天气不错，帮我写一首关于春天的五言绝句") === false, "无关话题绝不触发焦点补全");

  const focusHint = buildFocusHint({
    messages: [
      { role: "assistant", content: "上一轮我们排查了 lib/gate.js 的 tfSampled 性能表现，接下来准备复测。" },
      { role: "user", source: { kind: "user" }, content: "我又做出了一些优化，请重新检查" },
    ],
    lastUserIdx: 1,
    activeMems: [{ slot: "next_step", content: "复核 lib/gate.js 压测延迟与 tfCache 命中率" }],
  });
  ok(focusHint.includes("gate.js") && focusHint.includes("tfSampled"), `buildFocusHint 精准抽出强代码锚词（${focusHint}）`);

  const fakeSess = { id: sid, surface: { nodes: [] }, eventAt: () => undefined };

  // 原口语若不带 focusHint → below-threshold
  const rNoFocus = evaluatePushRecall({ store, session: fakeSess, sessionId: sid, cue: "我又做出了一些优化，请重新检查" });
  ok(!rNoFocus.injected && rNoFocus.skipReason === "below-threshold", "无焦点补全时泛化口语如实落入 below-threshold");

  // 带 focusHint → 通道 A 精准唤醒归档中的 lib/gate.js 历史决策！
  const rWithFocus = evaluatePushRecall({
    store, session: fakeSess, sessionId: sid,
    cue: "我又做出了一些优化，请重新检查",
    focusHint,
  });
  ok(rWithFocus.injected === true && rWithFocus.anchorMode === "focus-augmented"
      && rWithFocus.channel === "fts"
      && rWithFocus.items.some((it) => it.content.includes("tfSampled")),
    `通道 A 焦点复合线索精准唤醒归档历史（channel=${rWithFocus.channel}, anchorMode=${rWithFocus.anchorMode}, hits=${rWithFocus.items.length}）`);

  // 负例铁律：纯寒暄与无关句即使传了 focusHint 也 100% 拒绝注入（FPR = 0%）
  const rGreet = evaluatePushRecall({ store, session: fakeSess, sessionId: sid, cue: "好的，谢谢", focusHint });
  const rUnrel = evaluatePushRecall({ store, session: fakeSess, sessionId: sid, cue: "今天天气怎么样，帮我写一首春天的五言绝句", focusHint });
  ok(!rGreet.injected && !rUnrel.injected, "负例守门：纯寒暄与无关话题在携带 focusHint 下仍 100% 零误召回（FPR=0%）");
}

// =========================================================================
// 4. 12B: 通道 B 轮内工具发现延迟唤醒（step 1 空白 → step 2 读文件唤醒 → step 3 幂等）
// =========================================================================
console.log("\n[4] 12B 轮内工具发现延迟唤醒（通道 B）与每轮幂等");
{
  const sid = "session-iter12-recall";
  const recallMw = createPushRecall({ bridgeDir: bridge, store, sessionFileFn: () => null });
  const fakeSess = { id: sid, surface: { nodes: [] }, eventAt: () => undefined };

  // step 1：用户只发了一句没有线索、也没有历史助手锚点的请求 → 不注入
  const step1Msgs = [
    { role: "user", source: { kind: "user" }, content: "请帮我核对一下刚刚改动的模块逻辑" },
  ];
  const d1 = await recallMw.middleware(
    { agent: { session: fakeSess }, turn: 9, step: 1 },
    async () => ({ kind: "enter", messages: step1Msgs }),
  );
  ok(d1.messages.length === 1, "step=1 信息空白时不盲目注入");

  // step 2：模型调用工具读取了 packages/contextledger/lib/pruner.js → 通道 B 立刻延迟推送 pruner 历史决策！
  const step2Msgs = [
    ...step1Msgs,
    { role: "assistant", content: [{ type: "tool-call", name: "read_file", input: { Path: "packages/contextledger/lib/pruner.js" } }] },
    { role: "tool", content: "export function createIntraTurnPruner(opts) { // packages/contextledger/lib/pruner.js }" },
  ];
  const toolCue = extractToolDiscoveryCue(step2Msgs, 0);
  ok(toolCue.includes("pruner.js"), `extractToolDiscoveryCue 精准抽出工具读写文件锚点（${toolCue}）`);

  const d2 = await recallMw.middleware(
    { agent: { session: fakeSess }, turn: 9, step: 2 },
    async () => ({ kind: "enter", messages: step2Msgs }),
  );
  ok(d2.messages.length === step2Msgs.length + 1
      && d2.messages[d2.messages.length - 1].source?.form === "recall"
      && d2.messages[d2.messages.length - 1].content[0].text.includes("lib/pruner.js"),
    "step=2 读文件后通道 B 精准延迟注入 lib/pruner.js 归档历史决策");

  // step 3：同轮继续跑其他工具 → 严格每轮最多注入 1 次，幂等绝不重复注入！
  const step3Msgs = [
    ...step2Msgs,
    { role: "assistant", content: [{ type: "tool-call", name: "read_file", input: { Path: "packages/contextledger/lib/gate.js" } }] },
    { role: "tool", content: "export function createGate() { // tfSampled }" },
  ];
  const d3 = await recallMw.middleware(
    { agent: { session: fakeSess }, turn: 9, step: 3 },
    async () => ({ kind: "enter", messages: step3Msgs }),
  );
  ok(d3.messages.length === step3Msgs.length, "step=3 同轮严格幂等，不再二次注入（防重复轰炸）");

  ok(extractCodeAnchors("普通中文描述 the and test run file").length === 0, "extractCodeAnchors 彻底屏蔽泛英文词与无锚文本");

  // 顺带验证 undoLastCuration 完整还原 autoProtected / survivalCount / projectKey（关闭 D3 残留）
  const uMem = store.createMemory({
    sessionId: "sess-undo-d3", scope: "project", projectKey: "/tmp/proj-undo", slot: "constraint",
    content: "严禁破坏原子撤销完整性", userLocked: false, origin: "llm",
  });
  const originalProjectKey = uMem.projectKey;
  store.updateMemory(uMem.id, { autoProtected: true, recordLog: false });
  store.updateMemory(uMem.id, { autoProtected: false, scope: "session", projectKey: null });
  const undoRes = store.undoLastCuration("sess-undo-d3");
  const afterUndo = store.getMemory(uMem.id);
  ok(undoRes.ok && afterUndo.autoProtected === true && afterUndo.scope === "project" && afterUndo.projectKey === originalProjectKey,
    "undoLastCuration 原子还原 autoProtected / scope / projectKey 零丢失");

  // 验证驾驶舱客观口径：autoProtected 计入 protectedTotal/protectedRatio，llm-delta 计入 deltaPages/llmP50 与 distillOverheadEst
  store.recordCheckpoint({
    id: "cp-delta-cockpit", sessionId: "sess-undo-d3", triggerSource: "sub-turn",
    distillMode: "llm-delta", status: "applied", beforeTokens: 60000, afterTokens: 1500, durationMs: 6200,
  });
  const ckAna = store.getCockpitAnalytics({ range: "24h" });
  ok(ckAna.memories.autoProtected >= 1 && ckAna.memories.protectedTotal >= 1 && ckAna.memories.protectedRatio > 0,
    `驾驶舱如实统计 autoProtected=${ckAna.memories.autoProtected} / protectedTotal=${ckAna.memories.protectedTotal}`);
  ok(ckAna.checkpoints.deltaPages === 1 && ckAna.checkpoints.distillOverheadEst === 7500
      && ckAna.checkpoints.netAfterDistillTokens === (58500 - 7500) && ckAna.selfObs.llmP50 === 6200,
    `驾驶舱如实核算 llm-delta 延迟(P50=${ckAna.selfObs.llmP50}ms)与扣蒸馏估耗后净释放(${ckAna.checkpoints.netAfterDistillTokens})`);
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nALL PASS (${passed}/${passed} assertions)`);
