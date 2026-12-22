/**
 * smoke_v75_dynamic_tail_and_overrides.mjs — Resido v0.5 Iter 3 验收：
 *   1. 跨轮动态 Token 尾窗：倒数第 2 轮为 40k 巨轮时自动收缩 keep 2→1；连续短对话（4+ 轮）自动扩展 keep 2→3；budget=0 严格退回固定轮数
 *   2. skill 工具默认归类为 HIGH_SIGNAL（避免超长 SKILL.md 落入 BULK 优先截断）
 *   3. 自定义工具语义覆盖表（精确名 + 通配符）同时生效于 pruner 分类与 Tier 0.5 reduceExecutionState 提取（支持升级与降级）
 *   4. pruner.json & /v2/settings 持久化 waterlineBulkRatio / waterlineHighValueRatio / toolClassOverrides / trigger.tailTokenBudget
 *   5. client.js VM 装载与 5 语言 locale 键集 100% 齐平
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { openStore } from "../lib/store.js";
import { selectShadowSpan } from "../lib/compact.js";
import { evaluateSnrTrigger, readTriggerConfig, writeTriggerConfig } from "../lib/snr.js";
import { reduceExecutionState, normalizeToolClassOverrides } from "../lib/execution.js";
import {
  TOOL_CLASS,
  classifyToolResult,
  readPrunerConfig,
  writePrunerConfig,
} from "../lib/pruner.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

function makeTurns(turnSpecs) {
  const evMap = new Map();
  const nodes = [];
  let seq = 1;
  const push = (type, data) => { const s = seq++; evMap.set(s, { seq: s, type, data }); nodes.push(s); return s; };
  for (let i = 0; i < turnSpecs.length; i++) {
    const spec = turnSpecs[i];
    push("user/message", { source: { kind: "user" }, content: spec.user || `第 ${i + 1} 轮提问` });
    if (spec.toolChars > 0) {
      const cid = `tc-${i}`;
      push("assistant/message", {
        message: { role: "assistant", content: [{ type: "tool-call", id: cid, name: "bash", input: { cmd: "run" } }] },
      });
      push("tool/result", {
        message: { role: "tool", source: { kind: "tool", callId: cid }, content: [{ type: "text", text: "x".repeat(spec.toolChars) }] },
      });
    }
    push("assistant/message", {
      message: { role: "assistant", content: [{ type: "text", text: spec.asst || `第 ${i + 1} 轮回复完毕` }] },
    });
  }
  return { nodes, eventAt: (s) => evMap.get(s) };
}

// ==================== 1. 跨轮动态 Token 尾窗 ====================
console.log("1. 跨轮动态 Token 尾窗（巨轮收缩 2→1 + 短轮扩展 2→3 + budget=0 固定回退）");
{
  // 1a) 3 轮：Turn 2 自身有 ~40k tok 工具输出，超出 24k 尾窗预算 → 自动收缩 keep=1
  const heavyT2 = makeTurns([
    { user: "第1轮", toolChars: 24000, asst: "完成1" },
    { user: "第2轮大排查", toolChars: 160000, asst: "完成2" },
    { user: "第3轮当前问题", toolChars: 0, asst: "正在回答3" },
  ]);
  const sContract = selectShadowSpan(heavyT2.nodes, heavyT2.eventAt, { keepRecentTurns: 2, tailTokenBudget: 24000 });
  ok(sContract && sContract.effectiveKeepTurns === 1 && sContract.dynamicTailApplied === true,
    `倒数第 2 轮 ~40k 超出 24k 预算时自动收缩 keep=1（actual=${sContract && sContract.effectiveKeepTurns}）`);

  const evContract = evaluateSnrTrigger({
    nodes: heavyT2.nodes,
    eventAt: heavyT2.eventAt,
    hasPriorCheckpoint: true,
    pressureTokens: 65000,
    contextWindow: 200000,
    config: { keepRecentTurns: 2, tailTokenBudget: 24000 },
  });
  ok(evContract.effectiveKeepTurns === 1 && evContract.dynamicTailApplied === true && evContract.shouldTrigger === true,
    `evaluateSnrTrigger 自动收缩尾窗并触发折叠（keep=${evContract.effectiveKeepTurns}, reason=${evContract.reason}）`);

  // 1b) 4 轮：Turn 1 有噪声，Turn 2/3/4 都是短对话 → 自动扩展 keep=3（只折 Turn 1，保留近 3 轮短对话）
  const shortTail = makeTurns([
    { user: "第1轮长任务", toolChars: 36000, asst: "完成1" },
    { user: "第2轮确认细节", toolChars: 0, asst: "好的，已确认" },
    { user: "第3轮追问", toolChars: 0, asst: "明白了" },
    { user: "第4轮继续", toolChars: 0, asst: "继续推进" },
  ]);
  const sExpand = selectShadowSpan(shortTail.nodes, shortTail.eventAt, { keepRecentTurns: 2, tailTokenBudget: 24000 });
  ok(sExpand && sExpand.effectiveKeepTurns === 3 && sExpand.dynamicTailApplied === true,
    `连续 3 轮轻量对话在预算内自动扩展 keep=3（actual=${sExpand && sExpand.effectiveKeepTurns}）`);

  // 1c) tailTokenBudget = 0 → 严格退回固定 keepRecentTurns = 2
  const sFixed = selectShadowSpan(heavyT2.nodes, heavyT2.eventAt, { keepRecentTurns: 2, tailTokenBudget: 0 });
  ok(sFixed && sFixed.effectiveKeepTurns === 2 && sFixed.dynamicTailApplied === false,
    "tailTokenBudget=0 时严格退回固定 keepRecentTurns=2");
}

// ==================== 2. skill 默认保护 & 自定义工具语义覆盖 ====================
console.log("\n2. skill 默认保护与自定义工具语义覆盖（Pruner + Tier 0.5 贯通）");
{
  ok(classifyToolResult({ toolName: "skill", text: "# SKILL\nlong doc" }) === TOOL_CLASS.HIGH_SIGNAL,
    "skill 工具默认归类为 HIGH_SIGNAL");
  ok(classifyToolResult({ toolName: "load_skill", text: "doc" }) === TOOL_CLASS.HIGH_SIGNAL,
    "load_skill 变体默认归类为 HIGH_SIGNAL");
  ok(classifyToolResult({ toolName: "bash", text: "ok" }) === TOOL_CLASS.BULK,
    "普通 bash 仍保持 BULK");

  const overrides = normalizeToolClassOverrides("my_sprint_*=EXECUTION_STATE, grep=BULK, custom_ref=PLAN_ARTIFACT");
  ok(classifyToolResult({ toolName: "my_sprint_tracker", text: "{}", overrides }) === TOOL_CLASS.EXECUTION_STATE,
    "通配符覆盖 my_sprint_* 将 my_sprint_tracker 升级为 EXECUTION_STATE");
  ok(classifyToolResult({ toolName: "grep", text: "src/a.js:1", overrides }) === TOOL_CLASS.BULK,
    "显式覆盖支持将内置 HIGH_SIGNAL（grep）降级为 BULK");
  ok(classifyToolResult({ toolName: "custom_ref", text: "plain", overrides }) === TOOL_CLASS.PLAN_ARTIFACT,
    "精确覆盖将 custom_ref 映射为 PLAN_ARTIFACT");

  // 验证自定义 EXECUTION_STATE 工具同步被 Tier 0.5 reduceExecutionState 识别
  const evMap = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "开始迭代" } }],
    [2, {
      seq: 2, type: "assistant/message",
      data: {
        message: {
          role: "assistant",
          content: [{
            type: "tool-call",
            id: "c-sprint",
            name: "my_sprint_tracker",
            input: {
              items: [
                { id: "1", title: "补全自定义工具覆盖", status: "completed" },
                { id: "2", title: "验收 Tier 0.5 透传", status: "in_progress" },
              ],
            },
          }],
        },
      },
    }],
  ]);
  const noOv = reduceExecutionState([1, 2], (s) => evMap.get(s));
  const withOv = reduceExecutionState([1, 2], (s) => evMap.get(s), { toolClassOverrides: overrides });
  ok(!noOv.hasPlan && withOv.hasPlan && withOv.counts.inProgress === 1 && withOv.source.toolName === "my_sprint_tracker",
    "自定义 EXECUTION_STATE 工具自动贯通 Tier 0.5 reduceExecutionState 提取");
}

// ==================== 3. 配置持久化 & /v2/settings API & client.js ====================
console.log("\n3. 持久化、/v2/settings API、client.js 与 5 语言校验");
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v75-"));
  const store = openStore(tmpDir);

  writePrunerConfig(tmpDir, {
    waterlineBulkRatio: 0.4,
    waterlineHighValueRatio: 0.65,
    toolClassOverrides: "my_plan*=EXECUTION_STATE, noisy_dump=BULK, bad_tool=INVALID",
  });
  const prRead = readPrunerConfig(tmpDir);
  ok(prRead.waterlineBulkRatio === 0.4 && prRead.waterlineHighValueRatio === 0.65
    && prRead.toolClassOverrides["my_plan*"] === "EXECUTION_STATE"
    && prRead.toolClassOverrides.noisy_dump === "BULK"
    && !("bad_tool" in prRead.toolClassOverrides),
    "pruner.json 持久化双档水线与合法过滤后的 toolClassOverrides");

  writeTriggerConfig(tmpDir, { tailTokenBudget: 32000 });
  const trRead = readTriggerConfig(tmpDir);
  ok(trRead.tailTokenBudget === 32000, "trigger.json 持久化 tailTokenBudget=32000");

  const routes = new Map();
  const mockCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
    sessions: { list: () => [], get: () => null },
    llm: {},
  };
  registerV2Routes(mockCtx, { bridgeDir: tmpDir, store, mustKeepFn: () => ({ status: "empty", lines: [], items: [], total: 0 }) });

  const postRes = await (await routes.get("/api/resido/v2/settings")({
    method: "POST",
    json: async () => ({
      trigger: { tailTokenBudget: 28000 },
      pruner: {
        waterlineBulkRatio: 0.30,
        waterlineHighValueRatio: 0.60,
        toolClassOverrides: "team_board=HIGH_SIGNAL, custom_todo=EXECUTION_STATE",
      },
    }),
  })).json();
  ok(postRes.ok
    && postRes.trigger.tailTokenBudget === 28000
    && postRes.pruner.waterlineBulkRatio === 0.3
    && postRes.pruner.waterlineHighValueRatio === 0.6
    && postRes.pruner.toolClassOverrides.custom_todo === "EXECUTION_STATE",
    "/v2/settings POST 准确写入并返回 tailTokenBudget / 双档水线 / toolClassOverrides");

  const clientCode = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"), "utf8");
  let loadedMod = null;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(m) { loadedMod = m; } } }, console });
  ok(loadedMod && clientCode.includes("tailTokenBudget") && clientCode.includes("waterlineBulkPct") && clientCode.includes("toolClassOverridesText"),
    "client.js 语法装载通过且包含动态尾窗、双档水线与自定义工具覆盖控件");

  const localesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/client/locales");
  const langFiles = ["zh-CN.json", "en.json", "ja.json", "zh-HK.json", "zh-TW.json"];
  const keySets = langFiles.map((f) => Object.keys(JSON.parse(fs.readFileSync(path.join(localesDir, f), "utf8"))).sort().join(","));
  ok(keySets.every((ks) => ks === keySets[0]), "5 语言 locale 文件键集 100% 齐平");

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v75_dynamic_tail_and_overrides: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
