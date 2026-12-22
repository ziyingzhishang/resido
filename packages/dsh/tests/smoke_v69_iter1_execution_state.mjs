/**
 * smoke_v69_iter1_execution_state.mjs — v0.7 Iter 1 验收：
 *   1. @resido/core/execution Channel A 多宿主工具协议识别 + 幂等归约 + supersededSeqs 检测
 *   2. Channel B 高置信度 markdown checklist 兜底 + Channel A 优先级压制 + 普通列表零误判
 *   3. 跨多轮折叠传递性（Checkpoint 反向解析）+ 全部完成后 1 个折叠周期自动退役
 *   4. Tier 0.5 硬预算帽（<= 600 tok）+ 优先级保序（in_progress > blocked > pending > completed 计数）
 *   5. renderWorkingSet / buildFallbackWorkingSet / prependDeterministicGuards / buildDistillInput
 *      + distill.js refreshPipeline “先物化、后清理”硬不变量（及在尾窗时零重复）
 *   6. /api/resido/v2/workspace 返回 executionState（活会话 + 冷会话 Checkpoint 兜底）
 *      + client.js 装载 + 5 语言 locale 键集 100% 齐平校验
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  EXECUTION_STATE_HEADER,
  EXECUTION_ALL_DONE_TAG,
  DEFAULT_EXECUTION_STATE_MAX_TOKENS,
  isExecutionToolName,
  reduceExecutionState,
  extractExecutionStateFromWorkingSet,
  formatExecutionStateSection,
  ensureExecutionStateMaterialized,
} from "../lib/execution.js";
import { estimateTokens } from "../lib/tokens.js";
import { renderWorkingSet, buildFallbackWorkingSet, prependDeterministicGuards } from "../lib/workset.js";
import { buildDistillInput } from "../lib/llm_distill.js";
import { SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG } from "../lib/compact.js";
import { openStore } from "../lib/store.js";
import { createDistiller } from "../lib/distill.js";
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
function assistantToolCall(seq, name, input, id = "tc-" + seq, text = "") {
  const content = [];
  if (text) content.push({ type: "text", text });
  content.push({ type: "tool-call", id, name, input });
  return { seq, type: "assistant/message", data: { message: { role: "assistant", content } } };
}
function toolResult(seq, toolName, text, callId = "tc-" + (seq - 1)) {
  return {
    seq,
    type: "tool/result",
    data: {
      message: {
        role: "tool",
        source: { kind: "tool", callId, toolName },
        content: [{ type: "text", text }],
      },
    },
  };
}
function checkpointEv(seq, body) {
  return {
    seq,
    type: "user/message",
    data: {
      source: { kind: "compact-checkpoint", compactionId: "cp-" + seq },
      content: [{ type: "text", text: `${SUMMARY_OPEN_TAG}\n${body}\n${SUMMARY_CLOSE_TAG}` }],
    },
  };
}

// ==================== 1. Channel A 多宿主工具识别与幂等归约 ====================
console.log("1. Channel A 多宿主工具协议识别、幂等归约与 supersededSeqs");
{
  ok(isExecutionToolName("todo_write")
    && isExecutionToolName("TodoWrite")
    && isExecutionToolName("update_plan")
    && isExecutionToolName("update_steps")
    && isExecutionToolName("mcp__planner__write_todos")
    && !isExecutionToolName("read_file")
    && !isExecutionToolName("bash"),
  "工具名白名单精准覆盖 todo_write / TodoWrite / update_plan / update_steps 且零误伤普通工具");

  const surf = makeSurface([
    realUser(1, "按计划重构鉴权模块并补齐单测"),
    assistantToolCall(2, "todo_write", {
      todos: [
        { id: "1", content: "梳理现有 JWT 校验路径", status: "in_progress" },
        { id: "2", content: "修复 refresh token 并发竞态", status: "pending" },
        { id: "3", content: "补充回归测试", status: "pending" },
      ],
    }, "tc-todo-1"),
    toolResult(3, "todo_write", "ok", "tc-todo-1"),
    assistantToolCall(4, "read_file", { path: "src/auth.js" }, "tc-read-4"),
    toolResult(5, "read_file", "export function verify() {}", "tc-read-4"),
    assistantToolCall(6, "TodoWrite", {
      todos: [
        { id: "1", content: "梳理现有 JWT 校验路径", status: "completed" },
        { id: "2", content: "修复 refresh token 并发竞态", status: "in_progress" },
        { id: "3", content: "补充回归测试", status: "pending" },
      ],
    }, "tc-todo-2"),
    toolResult(7, "TodoWrite", "ok", "tc-todo-2"),
  ]);

  const st = reduceExecutionState(surf.nodes, surf.eventAt, { shadowedSeqs: [1, 2, 3, 4, 5, 6, 7] });
  ok(st.hasPlan && st.active && !st.allCompleted && st.shouldRender && !st.inTail,
    "成功归约多轮 todo 快照为最新权威态且准确识别位于待折叠区（inTail=false）");
  ok(st.counts.total === 3 && st.counts.completed === 1 && st.counts.inProgress === 1 && st.counts.pending === 1,
    `计数精准（total=${st.counts.total}, done=${st.counts.completed}, active=${st.counts.inProgress}, pending=${st.counts.pending}）`);
  ok(st.supersededSeqs.includes(2) && !st.supersededSeqs.includes(6),
    `旧快照 seq=2 正确标记为 superseded，最新快照 seq=6 完好保留（superseded=${JSON.stringify(st.supersededSeqs)}）`);

  // Codex update_plan schema + tool/result JSON echo
  const surfCodex = makeSurface([
    realUser(1, "执行数据库迁移"),
    assistantToolCall(2, "update_plan", {
      explanation: "start migration",
      plan: [
        { step: "备份 schema", status: "completed" },
        { step: "执行 DDL 迁移", status: "in_progress" },
      ],
    }),
  ]);
  const stCodex = reduceExecutionState(surfCodex.nodes, surfCodex.eventAt);
  ok(stCodex.hasPlan && stCodex.counts.total === 2 && stCodex.counts.inProgress === 1 && stCodex.items[1].title === "执行 DDL 迁移",
    "兼容 Codex update_plan({ plan: [{ step, status }] }) 协议");
}

// ==================== 2. Channel B 兜底与防误判 ====================
console.log("2. Channel B markdown checklist 兜底与 Channel A 压制");
{
  const surfNormal = makeSurface([
    realUser(1, "帮我看下几个点"),
    assistantText(2, "需要注意：\n- 第一点是超时\n- 第二点是缓存\n- 第三点是日志"),
  ]);
  const stNormal = reduceExecutionState(surfNormal.nodes, surfNormal.eventAt);
  ok(!stNormal.hasPlan, "普通无序列表绝不被误判为执行计划");

  const surfChecklist = makeSurface([
    realUser(1, "给我列个执行计划"),
    assistantText(2, "### 执行计划\n- [x] 读取配置文件\n- [/] 修改解析器\n- [ ] 跑全量单测"),
  ]);
  const stB = reduceExecutionState(surfChecklist.nodes, surfChecklist.eventAt);
  ok(stB.hasPlan && stB.source.kind === "checklist" && stB.counts.completed === 1 && stB.counts.inProgress === 1 && stB.counts.pending === 1,
    "明确计划标题 + checkbox 列表由 Channel B 精准提取");

  // Channel A 存在后，后续普通 Channel B 不得覆盖权威 Channel A
  const surfMixed = makeSurface([
    realUser(1, "开始执行"),
    assistantToolCall(2, "todo_write", {
      todos: [
        { id: "A1", content: "权威工具任务 1", status: "in_progress" },
        { id: "A2", content: "权威工具任务 2", status: "pending" },
      ],
    }),
    assistantText(3, "### 执行计划\n- [ ] 聊天里的草稿项 1\n- [ ] 聊天里的草稿项 2"),
  ]);
  const stMixed = reduceExecutionState(surfMixed.nodes, surfMixed.eventAt);
  ok(stMixed.source.kind === "tool" && stMixed.items[0].title === "权威工具任务 1",
    "Channel A 工具状态始终压制后续 Channel B 文本草稿");
}

// ==================== 3. 跨折叠传递性与全完成 1 周期退役 ====================
console.log("3. 跨多轮折叠传递性与全完成自动退役");
{
  const surf1 = makeSurface([
    realUser(1, "做任务"),
    assistantToolCall(2, "todo_write", {
      todos: [
        { id: "1", content: "步骤一", status: "completed" },
        { id: "2", content: "步骤二", status: "in_progress" },
        { id: "3", content: "步骤三", status: "pending" },
      ],
    }),
  ]);
  const st1 = reduceExecutionState(surf1.nodes, surf1.eventAt, { shadowedSeqs: [1, 2] });
  const cp1Text = formatExecutionStateSection(st1);
  ok(cp1Text.includes(EXECUTION_STATE_HEADER) && cp1Text.includes("[进行中] 步骤二") && cp1Text.includes("[待办] 步骤三"),
    "Fold #1 正确物化 Tier 0.5 〔当前执行计划〕");

  // Fold #2：原始 todo_write 已不在 surface，仅剩 Fold #1 checkpoint
  const surf2 = makeSurface([
    checkpointEv(10, cp1Text + "\n\n〔当前目标〕 goal:\n  - 完成重构"),
    realUser(11, "继续推进步骤二"),
    assistantText(12, "正在排查边界条件。"),
  ]);
  const st2 = reduceExecutionState(surf2.nodes, surf2.eventAt, { shadowedSeqs: [10, 11, 12] });
  ok(st2.hasPlan && st2.active && st2.materializedInCheckpoint
    && st2.counts.completed === 1 && st2.counts.total === 3 && st2.counts.inProgress === 1,
  "Fold #2 从前序 Checkpoint 无损承接执行计划与已完成计数（跨多轮传递性）");

  // 全完成后：第 1 次折叠产出 [all-completed] 回执，第 2 次折叠自动退役
  const surfDone1 = makeSurface([
    realUser(1, "收尾"),
    assistantToolCall(2, "todo_write", {
      todos: [
        { id: "1", content: "步骤一", status: "completed" },
        { id: "2", content: "步骤二", status: "completed" },
      ],
    }),
  ]);
  const stDone1 = reduceExecutionState(surfDone1.nodes, surfDone1.eventAt, { shadowedSeqs: [1, 2] });
  const doneSec = formatExecutionStateSection(stDone1);
  ok(stDone1.allCompleted && stDone1.shouldRender && doneSec.includes(EXECUTION_ALL_DONE_TAG),
    "全部完成后首次折叠产出紧凑 [all-completed] 完成回执");

  const surfDone2 = makeSurface([
    checkpointEv(20, doneSec),
    realUser(21, "开个新话题"),
    assistantText(22, "好的。"),
  ]);
  const stDone2 = reduceExecutionState(surfDone2.nodes, surfDone2.eventAt, { shadowedSeqs: [20, 21, 22] });
  ok(stDone2.staleCompleted && !stDone2.shouldRender && formatExecutionStateSection(stDone2) === "",
    "全完成回执历经 1 个折叠周期后自动退役，杜绝僵尸计划滞留");
}

// ==================== 4. 600 tok 硬预算帽与优先级排序 ====================
console.log("4. Tier 0.5 硬预算帽（<= 600 tok）与优先级裁剪");
{
  const manyTodos = [];
  for (let i = 1; i <= 5; i++) {
    manyTodos.push({ id: `c${i}`, content: `已完成任务 ${i}：` + "详细完成记录 ".repeat(12), status: "completed" });
  }
  manyTodos.push({ id: "ip1", content: "当前核心进行中任务：修复分布式事务锁", status: "in_progress" });
  manyTodos.push({ id: "blk1", content: "关键阻塞项：等待 DBA 审批索引变更", status: "blocked" });
  for (let i = 1; i <= 40; i++) {
    manyTodos.push({ id: `p${i}`, content: `待办任务 #${i}：重构模块 packages/core/src/mod_${i}.js 并补充边界单元测试用例与文档`, status: "pending" });
  }
  const surfBig = makeSurface([assistantToolCall(2, "todo_write", { todos: manyTodos })]);
  const stBig = reduceExecutionState(surfBig.nodes, surfBig.eventAt, { shadowedSeqs: [2] });
  const sec = formatExecutionStateSection(stBig);
  const tok = estimateTokens(sec);
  ok(tok <= DEFAULT_EXECUTION_STATE_MAX_TOKENS,
    `超大 47 项计划严格受控于 ${DEFAULT_EXECUTION_STATE_MAX_TOKENS} tok 硬帽内（实测 ${tok} tok）`);
  ok(sec.includes("[进行中] 当前核心进行中任务：修复分布式事务锁") && sec.includes("[阻塞] 关键阻塞项：等待 DBA 审批索引变更"),
    "超限时优先保活 in_progress 与 blocked，折叠尾部待办项");
}

// ==================== 5. 渲染器、buildDistillInput 与 distill.js 先物化后清理 ====================
console.log("5. 工作集渲染、蒸馏输入可见性与 distill.js 先物化后清理硬不变量");
{
  const surf = makeSurface([
    realUser(1, "开始执行重构计划"),
    assistantToolCall(2, "todo_write", {
      todos: [
        { id: "1", content: "拆分执行状态归约器", status: "completed" },
        { id: "2", content: "接入 distill 管线", status: "in_progress" },
        { id: "3", content: "补充 UI 只读视图", status: "pending" },
      ],
    }),
    toolResult(3, "todo_write", "saved"),
    assistantText(4, "第一步已完成，开始接入 distill。"),
    realUser(5, "继续第二步"),
    assistantText(6, "正在修改 distill.js。"),
    realUser(7, "顺便检查一下边界条件"),
    assistantText(8, "检查完成。"),
  ]);

  // 无 text 块的纯 tool-call 消息也能被 buildDistillInput 感知
  const inputBuilt = buildDistillInput({ shadowedSeqs: [1, 2, 3, 4] }, surf.eventAt, 12000, { withSeqs: true });
  ok(inputBuilt.text.includes("[执行计划更新:todo_write]") && inputBuilt.text.includes("接入 distill 管线"),
    "buildDistillInput 对无纯文本的 todo_write tool-call 生成紧凑执行计划摘要");

  const stShadow = reduceExecutionState(surf.nodes, surf.eventAt, { shadowedSeqs: [1, 2, 3, 4] });
  const wsRendered = renderWorkingSet({
    mustKeep: { status: "ok", lines: ["  - [WI-1|open] 护栏测试"] },
    memories: [{ id: "m1", slot: "constraint", status: "active", userLocked: true, content: "严禁破坏旧配置" }],
    executionState: stShadow,
  });
  const iMk = wsRendered.text.indexOf("〔未结事项·必保留〕");
  const iLk = wsRendered.text.indexOf("〔人工锁定·永不丢失〕");
  const iEx = wsRendered.text.indexOf(EXECUTION_STATE_HEADER);
  ok(iMk >= 0 && iLk > iMk && iEx > iLk && wsRendered.counts.executionItems === 2,
    "renderWorkingSet 严格按 Tier 0a → Tier 0b → Tier 0.5 顺序渲染");

  const guarded = prependDeterministicGuards("官方摘要正文内容", { mustKeep: null, memories: [], executionState: stShadow });
  ok(guarded.startsWith(EXECUTION_STATE_HEADER), "prependDeterministicGuards 对官方 compaction B 路同步置顶 Tier 0.5");

  // 端到端 distill.js refreshPipeline 验证“先物化、后清理”
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v69-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
  fs.writeFileSync(path.join(dataDir, "engine_v2_switch"), "on\n");
  fs.writeFileSync(path.join(dataDir, "observe.json"), JSON.stringify({ mode: "global" }));

  const store = openStore(tmpDir);
  let liveNodes = [...surf.nodes];
  const liveMap = new Map(surf.map);
  let nextSeq = 9;
  const mockSession = {
    id: "sess-v69-e2e",
    header: { cwd: tmpDir },
    get seq() { return nextSeq; },
    surface: { get nodes() { return liveNodes; } },
    eventAt: (s) => liveMap.get(s),
    append(type, data, meta) {
      const seq = nextSeq++;
      const ev = { seq, type, data, meta, time: Date.now() };
      liveMap.set(seq, ev);
      if (meta && meta.surfaceOp && meta.surfaceOp.op === "replace") {
        const sIdx = liveNodes.indexOf(meta.surfaceOp.startSeq);
        const eIdx = liveNodes.indexOf(meta.surfaceOp.endSeq);
        if (sIdx >= 0 && eIdx >= sIdx) {
          liveNodes = [...liveNodes.slice(0, sIdx), seq, ...liveNodes.slice(eIdx + 1)];
        }
      }
      return ev;
    },
  };

  // 即使 mock LLM 完全忽略了执行计划，distill.js 仍确定性在 Checkpoint 中物化 Tier 0.5！
  const distiller = createDistiller({
    bridgeDir: tmpDir,
    config: { distillCheckpoint: true, minIntervalSec: 0 },
    store,
    sessionFileFn: () => null,
    mustKeepFn: () => ({ status: "empty", lines: [], items: [], total: 0 }),
    llmDistillFn: async () => ({
      used: true,
      parsed: {
        goal: "完成重构任务",
        constraints: ["零回归"],
        decisions: [],
        progress: ["已拆分执行状态归约器"],
        open_issues: [],
        next_step: "接入 distill 管线",
      },
      workingSet: "〔当前目标〕 goal:\n  - 完成重构任务",
      sourceSeqs: [1, 4],
      ms: 12,
    }),
  });

  const r1 = await distiller.manualRefresh(mockSession, { bypassMinInterval: true });
  const cp1 = store.getLatestCheckpoint("sess-v69-e2e", "applied");
  ok(r1.applied && cp1 && cp1.workingSet.includes(EXECUTION_STATE_HEADER) && cp1.workingSet.includes("[进行中] 接入 distill 管线"),
    "refreshPipeline 折叠包含 todo_write 的区间时，强制先物化 Tier 0.5 〔当前执行计划〕再清理原节点");

  // 若最新 todo_write 就在未折叠尾窗内，则不重复写入 Checkpoint（零重复、零冲突）
  const tailTodo = assistantToolCall(nextSeq++, "todo_write", {
    todos: [
      { id: "1", content: "拆分执行状态归约器", status: "completed" },
      { id: "2", content: "接入 distill 管线", status: "completed" },
      { id: "3", content: "补充 UI 只读视图", status: "in_progress" },
    ],
  });
  liveMap.set(tailTodo.seq, tailTodo);
  liveNodes.push(tailTodo.seq);
  const trTail = toolResult(nextSeq++, "todo_write", "ok", "tc-" + tailTodo.seq);
  liveMap.set(trTail.seq, trTail);
  liveNodes.push(trTail.seq);
  const uNew = realUser(nextSeq++, "确认下尾窗新计划");
  liveMap.set(uNew.seq, uNew);
  liveNodes.push(uNew.seq);
  const aNew = assistantText(nextSeq++, "正在做 UI 只读视图。");
  liveMap.set(aNew.seq, aNew);
  liveNodes.push(aNew.seq);

  const r2 = await distiller.manualRefresh(mockSession, { bypassMinInterval: true, forceApplyMemories: true });
  const cp2 = store.getLatestCheckpoint("sess-v69-e2e", "applied");
  ok(r2.applied && cp2 && !cp2.workingSet.includes(EXECUTION_STATE_HEADER),
    "当最新 todo_write 位于未折叠尾窗时，Checkpoint 零重复注入（避免与尾窗新态冲突）");

  // ==================== 6. /v2/workspace API + client.js + 5 语言齐平 ====================
  console.log("6. /api/resido/v2/workspace 返回 executionState + client.js 装载 + 5 语言齐平");
  const routes = new Map();
  const mockCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
    sessions: {
      list: () => [mockSession],
      get: (id) => (id === mockSession.id ? mockSession : null),
    },
    llm: {},
  };
  registerV2Routes(mockCtx, {
    bridgeDir: tmpDir,
    store,
    mustKeepFn: () => ({ status: "empty", lines: [], items: [], total: 0 }),
  });
  const wsRes = await (await routes.get("/api/resido/v2/workspace")({
    url: `http://local/api/resido/v2/workspace?sessionId=${mockSession.id}`,
  })).json();
  ok(wsRes.ok && wsRes.executionState && wsRes.executionState.hasPlan
    && wsRes.executionState.inTail === true && wsRes.executionState.counts.inProgress === 1
    && wsRes.executionState.items.some((it) => it.title === "补充 UI 只读视图"),
  "/api/resido/v2/workspace 活会话实时返回 executionState（含 inTail=true 与实时进度）");

  // 冷会话（不在内存）也能从 latestCheckpoint.workingSet 恢复 Tier 0.5 只读计划
  store.recordCheckpoint({
    id: "cp-cold-v69",
    sessionId: "sess-cold-v69",
    triggerSource: "snr-degraded",
    distillMode: "llm",
    status: "applied",
    workingSet: cp1.workingSet,
    beforeTokens: 9000,
    afterTokens: 400,
  });
  const wsCold = await (await routes.get("/api/resido/v2/workspace")({
    url: "http://local/api/resido/v2/workspace?sessionId=sess-cold-v69",
  })).json();
  ok(wsCold.ok && wsCold.executionState && wsCold.executionState.hasPlan
    && wsCold.executionState.materializedInCheckpoint === true && wsCold.executionState.inTail === false,
  "/api/resido/v2/workspace 冷会话从最新 Checkpoint 自动恢复 Tier 0.5 只读视图");

  // client.js VM 装载 + 5 语言 locale 键集一致校验
  const clientCode = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"), "utf8");
  let loadedMod = null;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(m) { loadedMod = m; } } }, console });
  ok(loadedMod && clientCode.includes("wm2.execTitle") && clientCode.includes("wm2.tier0StripWithPlan"),
    "重新编译后的 client.js 语法装载通过且包含 Tier 0.5 UI 渲染逻辑");

  const localesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/client/locales");
  const langFiles = ["zh-CN.json", "en.json", "ja.json", "zh-HK.json", "zh-TW.json"];
  const keySets = langFiles.map((f) => Object.keys(JSON.parse(fs.readFileSync(path.join(localesDir, f), "utf8"))).sort().join(","));
  ok(keySets.every((ks) => ks === keySets[0]), "5 语言 locale 文件（zh-CN/en/ja/zh-HK/zh-TW）键集 100% 齐平");

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v69_iter1_execution_state: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
