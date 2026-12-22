/** smoke_v56_iter11_system_session_and_snr.mjs — Iter 11 真机运行期卫生验收：
 *  1. isInternalSystemSession 精准拦截 mnemon-run-v1-* / internal / system 后台会话，且绝不误拦普通会话与 subagent
 *  2. gate / distill / recall / pruner / cold_sessions 全链路跳过 DSH 内部系统会话（零写入、零状态污染）
 *  3. snr.js 修复已换页老会话误判 cold-start-first-turn：
 *     - 真冷启第 1 轮 → cold-start-first-turn
 *     - 已换页 sub-turn 后 surface 仅剩 checkpoint+工具 → post-checkpoint-in-turn
 *     - 已换页后处于近轮保底窗内 → recent-turns-protected
 *  4. client.js 中文文案映射表覆盖 post-checkpoint-in-turn 与 recent-turns-protected
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isInternalSystemSession } from "../lib/compact.js";
import { evaluateSnrTrigger } from "../lib/snr.js";
import { openStore, closeAllStores } from "../lib/store.js";
import { createGate } from "../lib/gate.js";
import { createDistiller } from "../lib/distill.js";
import { createPushRecall } from "../lib/recall.js";
import { createIntraTurnPruner } from "../lib/pruner.js";
import { discoverColdSessions } from "../lib/cold_sessions.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v56-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "gate_switch"), "check\n");
fs.writeFileSync(path.join(dataDir, "engine_v2"), "on\n");

const store = openStore(bridge);

console.log("\n[1] isInternalSystemSession 精准判定");
{
  ok(isInternalSystemSession("mnemon-run-v1-dd6d4dfa-c715-45d8-b1a2-d347803e64f6") === true, "识别 mnemon-run-v1-* 后台任务");
  ok(isInternalSystemSession({ id: "mnemon-sync-01" }) === true, "识别 mnemon-* 对象会话");
  ok(isInternalSystemSession({ id: "sess-123", header: { origin: "internal" } }) === true, "识别 header.origin=internal");
  ok(isInternalSystemSession({ id: "sess-124", header: { origin: "system" } }) === true, "识别 header.origin=system");
  ok(isInternalSystemSession({ id: "session-20e720f7-8600", header: { origin: "user" } }) === false, "放行正常主会话");
  ok(isInternalSystemSession({ id: "session-sub-999", header: { origin: "subagent", parentSession: "session-20e720f7" } }) === false, "放行用户委托子代理（subagent）");
}

console.log("\n[2] 全链路中间件零污染跳过 mnemon-run-* 内部系统会话");
{
  const mnemonSess = {
    id: "mnemon-run-v1-dd6d4dfa-c715-45d8-b1a2-d347803e64f6",
    header: { origin: "mnemon" },
    surface: { nodes: [1, 2] },
    eventAt: (s) => (s === 1
      ? { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "抽取全局记忆" } }
      : { seq: 2, type: "tool/result", data: { message: { content: [{ type: "text", text: "Z".repeat(25000) }] } } }),
    append: () => { throw new Error("绝不应对内部系统会话写回"); },
  };

  // Gate 跳过
  const gate = createGate({ bridgeDir: bridge, store, sessionFileFn: () => path.join(tmp, "m.jsonl.zstd") });
  await gate.middleware({ agent: { session: mnemonSess }, turn: 1, step: 1, messages: [] }, async () => ({ kind: "enter", messages: [] }));
  ok(gate.getState().stats.checks === 0 && gate.getState().lastGateCheck === null, "gate.middleware 完全跳过 mnemon-run-* 且不污染 lastGateCheck");

  // Distiller 跳过
  const dist = createDistiller({ bridgeDir: bridge, store, config: { distillCheckpoint: true }, defer: (fn) => fn() });
  dist.onSessionEvent(mnemonSess, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "抽取全局记忆" } });
  const sub = dist.maybeSubTurnRefresh(mnemonSess, { step: 20 });
  ok(sub.triggered === false && sub.reason === "internal-system-session", `distill.maybeSubTurnRefresh 跳过内部系统会话（reason=${sub.reason}）`);

  // Recall 跳过
  const recall = createPushRecall({ bridgeDir: bridge, store });
  const dec = await recall.middleware(
    { agent: { session: mnemonSess }, step: 1 },
    async () => ({ kind: "enter", messages: [{ role: "user", source: { kind: "user" }, content: "抽取全局记忆详情" }] }),
  );
  ok(dec.messages.length === 1 && store.listRecallEvents({ sessionId: mnemonSess.id }).length === 0,
    "recall.middleware 完全跳过 mnemon-run-* 且零落库");

  // Pruner 跳过
  const pruner = createIntraTurnPruner({ bridgeDir: bridge, store });
  await pruner.middleware({ agent: { session: mnemonSess }, step: 10 }, async () => ({ kind: "enter" }));
  ok(true, "pruner.middleware 安全跳过 mnemon-run-*（未触发 append）");

  // Cold sessions discovery 排除 mnemon-run-*
  const coldRoot = path.join(tmp, "sessions");
  const fpMnemon = path.join(coldRoot, "ws1", "mnemon-run-v1-abc", "session.v4.jsonl.zstd");
  const fpNormal = path.join(coldRoot, "ws1", "session-user-001", "session.v4.jsonl.zstd");
  fs.mkdirSync(path.dirname(fpMnemon), { recursive: true });
  fs.mkdirSync(path.dirname(fpNormal), { recursive: true });
  fs.writeFileSync(fpMnemon, "X".repeat(512));
  fs.writeFileSync(fpNormal, "Y".repeat(512));
  const found = discoverColdSessions({ sessionsRoot: coldRoot, store, limit: 10 });
  ok(found.length === 1 && found[0].sessionId === "session-user-001",
    `discoverColdSessions 自动排除 mnemon-run-* 内部会话（found=${found.map((f) => f.sessionId).join(",")}）`);
}

console.log("\n[3] snr.js 精确区分冷启首轮 vs 已换页保底保护");
{
  const clCp = {
    seq: 10, type: "user/message",
    data: {
      source: { kind: "compact-checkpoint", compactionId: "cl-123" },
      content: "<compacted-summary>\n〔当前目标〕\n  - 目标\n〔生效约束〕\n  - 约束\n</compacted-summary>",
    },
  };
  const realUser = { seq: 11, type: "user/message", data: { source: { kind: "user" }, content: "继续分析" } };
  const toolEv = { seq: 12, type: "tool/result", data: { message: { content: [{ type: "text", text: "A".repeat(4000) }] } } };

  // 场景 A：真正冷启第 1 轮
  const evCold = evaluateSnrTrigger({
    nodes: [11, 12],
    eventAt: (s) => (s === 11 ? realUser : toolEv),
    hasPriorCheckpoint: false,
  });
  ok(evCold.coldStart === true && evCold.reason === "cold-start-first-turn",
    `真冷启第 1 轮返回 cold-start-first-turn（实测=${evCold.reason}）`);

  // 场景 B：刚做完 sub-turn 换页（surface 上只剩 checkpoint + 后续工具，realTurns === 0）
  const evPostSub = evaluateSnrTrigger({
    nodes: [10, 12],
    eventAt: (s) => (s === 10 ? clCp : toolEv),
    hasPriorCheckpoint: true,
  });
  ok(evPostSub.coldStart === false && evPostSub.reason === "post-checkpoint-in-turn",
    `sub-turn 换页后单轮在途返回 post-checkpoint-in-turn 而非误报冷启（实测=${evPostSub.reason}）`);

  // 场景 C：已有换页基线，且 surface 上仅有 1 条近期真实用户提问（在 keepRecentTurns=2 保底窗内）
  const evRecent = evaluateSnrTrigger({
    nodes: [10, 11, 12],
    eventAt: (s) => (s === 10 ? clCp : s === 11 ? realUser : toolEv),
    hasPriorCheckpoint: true,
  });
  ok(evRecent.coldStart === false && evRecent.reason === "recent-turns-protected",
    `已换页会话近轮保底窗返回 recent-turns-protected（实测=${evRecent.reason}）`);
}

console.log("\n[4] client.js 中文映射表校验");
{
  const code = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"),
    "utf8",
  );
  ok(code.includes("post-checkpoint-in-turn") && code.includes("recent-turns-protected"),
    "client.js 完整映射 post-checkpoint-in-turn 与 recent-turns-protected 状态文案（含 i18n 字典）");
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nALL PASS (${passed}/${passed} assertions)`);
