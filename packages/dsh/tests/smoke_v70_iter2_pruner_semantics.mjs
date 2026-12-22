/**
 * smoke_v70_iter2_pruner_semantics.mjs — v0.7 Iter 2 验收：
 *   1. 工具语义 4 分级（EXECUTION_STATE / PLAN_ARTIFACT / HIGH_SIGNAL / BULK）
 *   2. 分语言 Token 化阈值（中英密度公平：~2,400 中文字符 > 1,500 tok 纳入候选；~4,000 ASCII 字符 < 1,500 tok 不误杀）
 *   3. EXECUTION_STATE 最新快照硬保护 + 已覆盖旧快照（superseded）安全回收（保留 callId 与 seq 指针）
 *   4. PLAN_ARTIFACT（plan.md）章节与未完成项纲要压缩（<= 800 tok，不盲目截断）+ 紧急压力降级兜底
 *   5. pruner.json & /v2/settings 双字段无损兼容（老磁盘 thresholdChars 自动折算 thresholdTokens；新 API 写入双写镜像）
 *   6. client.js VM 装载（含 executionPlanProtect 与 Token 模拟器）+ 5 语言 locale 键集齐平
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { openStore } from "../lib/store.js";
import {
  TOOL_CLASS,
  CL_PRUNE_MARKER_PREFIX,
  readPrunerConfig,
  writePrunerConfig,
  classifyToolResult,
  summarizePlanArtifactContent,
  pruneToolContent,
  selectPrunableToolResults,
  pruneConsumedToolResults,
} from "../lib/pruner.js";
import { estimateTokens } from "../lib/tokens.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

// ==================== 1. 工具语义 4 分级与分语言 Token 门槛 ====================
console.log("1. 工具语义 4 分级与分语言 Token 化公平性");
{
  ok(classifyToolResult({ toolName: "todo_write", text: "{}" }) === TOOL_CLASS.EXECUTION_STATE,
    "todo_write 归类为 EXECUTION_STATE");
  ok(classifyToolResult({ toolName: "dsh_team_todo", text: "{\"items\":[]}" }) === TOOL_CLASS.EXECUTION_STATE,
    "dsh_team_todo 归类为 EXECUTION_STATE");
  ok(classifyToolResult({ toolName: "get_todo", text: "{}" }) === TOOL_CLASS.BULK,
    "只读 get_todo 不误判为 EXECUTION_STATE");
  ok(classifyToolResult({ toolName: "read_file", filePath: "/repo/docs/PLAN.md", text: "# Plan" }) === TOOL_CLASS.PLAN_ARTIFACT,
    "read_file 读取 PLAN.md 归类为 PLAN_ARTIFACT");
  ok(classifyToolResult({ toolName: "grep", text: "src/a.js:12: match" }) === TOOL_CLASS.HIGH_SIGNAL,
    "grep 归类为 HIGH_SIGNAL");
  ok(
    ["ask_user_question", "glob", "workitem", "attention", "mode_status", "dsh_team_board_plan_submit", "dsh_team_board_task_status", "dsh_team_approve", "mnemon_recall"]
      .every((tn) => classifyToolResult({ toolName: tn, text: "ok" }) === TOOL_CLASS.HIGH_SIGNAL),
    "跨插件/交互确认/文件发现/记忆召回类工具（ask_user_question/glob/workitem/board_*/recall 等）归类为 HIGH_SIGNAL"
  );
  ok(classifyToolResult({ toolName: "bash", text: "INFO build ok\n".repeat(40) }) === TOOL_CLASS.BULK,
    "普通 bash 构建日志归类为 BULK");

  // 中英字符密度公平验证：
  // 2,400 中文字符 ≈ 2,160 tok (> 1,500 tok，即使 < 3,000 字符也应纳入瘦身候选)
  const zhText = "系统上下文治理引擎在长会话重构中持续追踪注意力预算与信噪比指标，避免无效历史工具日志挤占有效工作集空间。".repeat(46); // ~2,392 chars
  const zhTok = estimateTokens(zhText);
  const zhRes = pruneToolContent([{ type: "text", text: zhText }], 10, { thresholdTokens: 1500 });
  ok(zhText.length < 3000 && zhTok > 1500 && zhRes !== null,
    `中文 ${zhText.length} 字符（${zhTok} tok > 1500 tok）打破旧 3000 字符偏差，准确纳入瘦身`);

  // 4,200 英文单词/代码 ≈ 1,100 tok (< 1,500 tok，即使 > 3,000 字符也不误杀)
  const enText = "const resultValue = computeAttentionBudget(windowTokens, signalTokens);\n".repeat(58); // ~4,176 ASCII chars
  const enTok = estimateTokens(enText);
  const enRes = pruneToolContent([{ type: "text", text: enText }], 11, { thresholdTokens: 1500 });
  ok(enText.length > 3000 && enTok < 1500 && enRes === null,
    `英文 ${enText.length} 字符（${enTok} tok < 1500 tok）打破旧 3000 字符偏差，绝不误截短代码`);
}

// ==================== 2. PLAN_ARTIFACT 章节纲要压缩 ====================
console.log("2. PLAN_ARTIFACT 计划文档章节与未完成项纲要压缩（<= 800 tok）");
{
  const planLines = [
    "# Resido v0.7 架构实施计划",
    "## 一、执行状态一等公民",
    "- [x] 完成 execution.js 归约器",
    "- [ ] 完成 pruner.js 语义保护",
    "## 二、动态触发与回本门控",
    "- [/] 标定 200k 锚点与弹性缩放公式",
    "- [ ] 补齐驾驶舱低水位静默状态",
    "## 三、详细背景分析与大段说明",
  ];
  for (let i = 1; i <= 140; i++) {
    planLines.push(`背景详述段落 ${i}：阐述长上下文注意力退化与 KV Cache 重建成本的定量分析过程，包含大量中间推导文字用于模拟长计划文档正文。`);
  }
  const bigPlan = planLines.join("\n");
  const out = summarizePlanArtifactContent([{ type: "text", text: bigPlan }], 22, { thresholdTokens: 1500, planArtifactMaxTokens: 800 }, { filePath: "/repo/PLAN.md" });
  ok(out && out.strategy === "plan-outline" && out.afterTok <= 800 && out.afterTok < out.origTok * 0.4,
    `长 plan.md 压缩为结构化纲要（${out.origTok} → ${out.afterTok} tok，严格 <= 800 tok）`);
  const txt = out.content[0].text;
  ok(txt.includes("计划文档纲要 (PLAN.md)") && txt.includes("## 一、执行状态一等公民") && txt.includes("完成 pruner.js 语义保护") && txt.includes("标定 200k 锚点"),
    "纲要完整保留章节标题与未完成 checkbox 项，而非盲目头尾截断");
}

// ==================== 3. 完整单轮语义保护：保最新 todo、清 superseded、纲要化 plan.md ====================
console.log("3. 轮内语义瘦身：硬保最新 todo、回收 superseded 旧 todo、纲要化 plan.md、头尾瘦身大日志");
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

  pushEv({ type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "按 PLAN.md 推进重构" }] } });

  // 1) 旧 todo_write 快照（后面会被第 2 次 todo_write 覆盖 → superseded，且附带大 JSON 回显）
  const oldTodos = Array.from({ length: 18 }, (_, i) => ({
    id: String(i + 1),
    content: `旧版执行计划步骤 ${i + 1}：详细描述旧阶段任务目标与核查事项`,
    status: i < 2 ? "completed" : "pending",
  }));
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-todo-old", name: "todo_write", input: { todos: oldTodos } }] } } });
  const oldTodoRes = pushEv({
    type: "tool/result",
    data: { message: { role: "tool", source: { kind: "tool", callId: "tc-todo-old", toolName: "todo_write" }, content: [{ type: "text", text: JSON.stringify({ ok: true, todos: oldTodos }, null, 2) }] } },
  });
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "已记录初版计划。" }] } } });

  // 2) 读取大号 PLAN.md（PLAN_ARTIFACT → 纲要压缩而非头尾截断）
  const longPlanText = [
    "# 重构主计划",
    "## 阶段 A",
    "- [x] 初始化模块",
    "- [ ] 接入核心路由",
    "## 阶段 B",
    "- [ ] 补充回归测试",
    ...Array.from({ length: 260 }, (_, i) => `详细说明段落 ${i + 1}：分析上下文治理与多工具协作边界条件与历史背景说明文案。`),
  ].join("\n");
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-plan-doc", name: "read_file", input: { Path: "/repo/PLAN.md" } }] } } });
  const planDocRes = pushEv({
    type: "tool/result",
    data: { message: { role: "tool", source: { kind: "tool", callId: "tc-plan-doc", toolName: "read_file" }, content: [{ type: "text", text: longPlanText }] } },
  });
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "已读 PLAN.md。" }] } } });

  // 3) 最新 todo_write 快照（虽然远在活跃 4 条尾窗之前，仍必须硬保护永不截断！）
  const latestTodos = Array.from({ length: 28 }, (_, i) => ({
    id: String(i + 1),
    content: `最新权威计划步骤 ${i + 1}：包含完整实施上下文与关键验收条件`,
    status: i < 5 ? "completed" : (i === 5 ? "in_progress" : "pending"),
  }));
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-todo-new", name: "todo_write", input: { todos: latestTodos } }] } } });
  const latestTodoRes = pushEv({
    type: "tool/result",
    data: { message: { role: "tool", source: { kind: "tool", callId: "tc-todo-new", toolName: "todo_write" }, content: [{ type: "text", text: JSON.stringify({ ok: true, todos: latestTodos }, null, 2) }] } },
  });
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "已更新最新执行计划。" }] } } });

  // 4) 两条巨型 bash 日志（BULK → 头尾摘要）
  const bulkSeqs = [];
  for (let b = 1; b <= 2; b++) {
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-bulk-" + b, name: "bash", input: { cmd: "npm test" } }] } } });
    const tr = pushEv({
      type: "tool/result",
      data: { message: { role: "tool", source: { kind: "tool", callId: "tc-bulk-" + b, toolName: "bash" }, content: [{ type: "text", text: `BUILD_LOG_LINE_${b}_0123456789abcdef\n`.repeat(700) }] } },
    });
    bulkSeqs.push(tr.seq);
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: `已查看日志 ${b}` }] } } });
  }

  // 5) 末尾 4 条受保护活跃尾窗 tool/result（把前面 5 条全部推入尾窗外）
  for (let k = 1; k <= 4; k++) {
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-tail-" + k, name: "read_file", input: { Path: `src/f${k}.js` } }] } } });
    pushEv({
      type: "tool/result",
      data: { message: { role: "tool", source: { kind: "tool", callId: "tc-tail-" + k, toolName: "read_file" }, content: [{ type: "text", text: `export const v${k} = ${k};` }] } },
    });
    if (k < 4) {
      pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: `分析 f${k}` }] } } });
    }
  }

  const session = {
    id: "sess-v70-sem",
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

  const sel = selectPrunableToolResults(session, { keepRecentToolResults: 4, thresholdTokens: 1500, executionPlanProtect: true });
  ok(sel.protectedPlanCount === 1 && sel.supersededCount === 1 && sel.planArtifactCount === 1,
    `语义探测精准：protectedPlan=${sel.protectedPlanCount}, superseded=${sel.supersededCount}, planArtifact=${sel.planArtifactCount}`);

  const res = pruneConsumedToolResults(session, { keepRecentToolResults: 4, thresholdTokens: 1500, triggerNoiseTokens: 8000, executionPlanProtect: true });
  ok(res.pruned && !res.prunedSeqs.includes(latestTodoRes.seq) && nodes.includes(latestTodoRes.seq),
    "位于活跃尾窗之前的最新 todo_write 快照被硬保护，100% 完整留存");
  ok(res.prunedSeqs.includes(oldTodoRes.seq) && res.prunedSeqs.includes(planDocRes.seq) && bulkSeqs.every((s) => res.prunedSeqs.includes(s)),
    "旧 todo 快照被安全回收、PLAN.md 被纲要化、普通大日志被头尾瘦身");

  const replaces = appended.filter((e) => e.type === "tool/result" && e.meta && e.meta.surfaceOp && e.meta.surfaceOp.op === "replace");
  const oldTodoRep = replaces.find((e) => e.meta.surfaceOp.startSeq === oldTodoRes.seq);
  const planRep = replaces.find((e) => e.meta.surfaceOp.startSeq === planDocRes.seq);
  ok(oldTodoRep && oldTodoRep.data.message.content[0].text.includes("已覆盖旧计划快照")
    && oldTodoRep.data.message.source.callId === "tc-todo-old",
  "superseded 旧 todo 替换为紧凑 1 行指针且完整保留 callId 契约");
  ok(planRep && planRep.data.message.content[0].text.includes("计划文档纲要 (PLAN.md)")
    && planRep.data.message.content[0].text.includes("接入核心路由"),
  "PLAN.md 替换后保留章节与未完成项纲要");
}

// ==================== 4. 配置双字段无损迁移 + /v2/settings + client.js + 5 语言齐平 ====================
console.log("4. pruner.json 双字段兼容迁移、/v2/settings API、client.js 与 5 语言齐平");
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v70-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
  fs.writeFileSync(path.join(dataDir, "engine_v2_switch"), "on\n");

  // 4a) 模拟老用户磁盘仅存 legacy thresholdChars=4000
  fs.writeFileSync(path.join(dataDir, "pruner.json"), JSON.stringify({ enabled: true, keepRecentToolResults: 4, thresholdChars: 4000 }));
  const migrated = readPrunerConfig(tmpDir);
  ok(migrated.thresholdTokens === 2000 && migrated.thresholdChars === 4000 && migrated.executionPlanProtect === true,
    `老磁盘 thresholdChars=4000 无损折算为 thresholdTokens=${migrated.thresholdTokens} 且默认开启 executionPlanProtect`);

  // 4b) 通过 /v2/settings 写入新字段 thresholdTokens + executionPlanProtect
  const store = openStore(tmpDir);
  const routes = new Map();
  const mockCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
    sessions: { list: () => [], get: () => null },
    llm: {},
  };
  registerV2Routes(mockCtx, { bridgeDir: tmpDir, store, mustKeepFn: () => ({ status: "empty", lines: [], items: [], total: 0 }) });

  const rNew = await (await routes.get("/api/resido/v2/settings")({
    method: "POST",
    json: async () => ({ pruner: { enabled: true, keepRecentToolResults: 5, triggerNoiseTokens: 14000, thresholdTokens: 1800, executionPlanProtect: false } }),
  })).json();
  ok(rNew.ok && rNew.pruner.thresholdTokens === 1800 && rNew.pruner.thresholdChars === 3600 && rNew.pruner.executionPlanProtect === false,
    "/v2/settings 写入 thresholdTokens=1800 同步镜像 thresholdChars=3600 并持久化 executionPlanProtect=false");

  // 4c) 兼容老客户端仍只 POST thresholdChars=5000
  const rLegacy = await (await routes.get("/api/resido/v2/settings")({
    method: "POST",
    json: async () => ({ pruner: { thresholdChars: 5000 } }),
  })).json();
  ok(rLegacy.ok && rLegacy.pruner.thresholdTokens === 2500 && rLegacy.pruner.thresholdChars === 5000,
    "/v2/settings 兼容旧客户端仅传 thresholdChars=5000 自动同步 thresholdTokens=2500");

  // 4d) client.js VM 装载 + 5 语言键集一致
  const clientCode = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"), "utf8");
  let loadedMod = null;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(m) { loadedMod = m; } } }, console });
  ok(loadedMod && clientCode.includes("executionPlanProtect") && clientCode.includes("st.prune.slotOutline") && clientCode.includes("thresholdTokens"),
    "client.js 语法装载通过且同步升级 Token 阈值、语义保护开关与交互模拟器");

  const localesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/client/locales");
  const langFiles = ["zh-CN.json", "en.json", "ja.json", "zh-HK.json", "zh-TW.json"];
  const keySets = langFiles.map((f) => Object.keys(JSON.parse(fs.readFileSync(path.join(localesDir, f), "utf8"))).sort().join(","));
  ok(keySets.every((ks) => ks === keySets[0]), "5 语言 locale 文件键集 100% 齐平");

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v70_iter2_pruner_semantics: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
