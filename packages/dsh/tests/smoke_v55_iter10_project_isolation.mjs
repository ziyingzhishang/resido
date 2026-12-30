/** smoke_v55_iter10_project_isolation.mjs — Iter 10A 全链路验收测试：
 *  1. Schema v7 在线无损升级 + normalizeProjectKey 规范化
 *  2. 项目 A 会话跨 3 轮自动晋升 scope='project' 时精确绑定 projectKey=/proj/alpha
 *  3. 项目 A 的兄弟会话自动继承该约束；项目 B（/proj/beta）彻底隔离不串味
 *  4. scope='global' 记忆在项目 A / 项目 B 均全局可见
 *  5. Gate 判据①：项目 B 已换页会话绝不因缺少项目 A 的 project 约束而误报 constitution-missing；同项目 A 兄弟会话遗漏则精准拦截
 *  6. Push 自动召回（evaluatePushRecall）：项目 B 提问不召回项目 A 的 project 记忆，同项目 A 兄弟会话精准召回
 *  7. cold_sessions.js 自动解析会话 header.cwd 并在 promoteProject=true 时绑定 projectKey
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores, normalizeProjectKey } from "../lib/store.js";
import { createGate } from "../lib/gate.js";
import { evaluatePushRecall } from "../lib/recall.js";
import { adoptColdSessionFile } from "../lib/cold_sessions.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v55-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "gate_switch"), "check\n");
fs.writeFileSync(path.join(dataDir, "engine_v2"), "on\n");

const store = openStore(bridge);
const PROJ_A = path.resolve("/tmp/workspace-alpha");
const PROJ_B = path.resolve("/tmp/workspace-beta");
const PROJ_GAMMA = path.resolve("/tmp/workspace-gamma");

console.log("\n[1] Schema v7 与 normalizeProjectKey");
{
  const st = store.stats();
  ok(st.schemaVersion >= 7, `SQLite 自动升级至 Schema >= v7（实测 v${st.schemaVersion}）`);
  const nativeAlpha = path.join(os.tmpdir(), "workspace-alpha");
  ok(normalizeProjectKey(nativeAlpha + path.sep + path.sep) === nativeAlpha, "normalizeProjectKey 规范化尾部斜杠");
  ok(normalizeProjectKey("") === null && normalizeProjectKey(null) === null, "空路径返回 null");
}

console.log("\n[2] 跨 >=2 独立会话共现晋升绑定 projectKey + 跨项目彻底隔离");
{
  const sidA1 = "session-alpha-1";
  const sidA1b = "session-alpha-1b";
  const sidA2 = "session-alpha-2";
  const sidB1 = "session-beta-1";

  // 单会话内 2 轮存活仅获得 session 级自动保护，不自动晋升 project
  for (let i = 0; i < 2; i++) {
    store.applyDistilledSlots(sidA1, {
      constraints: ["严禁绕过 Alpha 项目的 billing_guard 校验网关"],
    }, { projectKey: PROJ_A });
  }
  const singleOnly = store.listMemories({ sessionId: sidA1, projectKey: PROJ_A, status: "active", includeShared: false })
    .find((m) => m.content.includes("billing_guard"));
  ok(singleOnly && singleOnly.scope === "session" && singleOnly.autoProtected === true && singleOnly.survivalCount === 2,
    `选项 A：单会话 A1 存活 2 轮保持 scope='session' (scope=${singleOnly && singleOnly.scope}, surv=${singleOnly && singleOnly.survivalCount})`);

  // 同项目第 2 个独立会话 A1b 共现该硬约束后，正式晋升为 scope='project'
  store.applyDistilledSlots(sidA1b, {
    constraints: ["严禁绕过 Alpha 项目的 billing_guard 校验网关"],
  }, { projectKey: PROJ_A });
  const memsA1 = store.listMemories({ sessionId: sidA1b, projectKey: PROJ_A, status: "active", includeShared: true });
  const promoted = memsA1.find((m) => m.content.includes("billing_guard"));
  ok(promoted && promoted.scope === "project" && promoted.projectKey === PROJ_A,
    `项目 A 硬约束跨 2 独立会话共现晋升为 scope='project' 且绑定 projectKey=${promoted && promoted.projectKey}`);

  // 插入一条 global 记忆验证全局穿透
  store.createMemory({
    sessionId: "global", scope: "global", slot: "constraint",
    content: "严禁把任何 API 私钥提交到 Git 仓库", userLocked: true,
  });

  // 同项目兄弟会话 A2：可见 Alpha project 约束 + global 约束
  const memsA2 = store.listMemories({ sessionId: sidA2, projectKey: PROJ_A, status: "active", includeShared: true });
  ok(memsA2.some((m) => m.content.includes("billing_guard")), "同项目兄弟会话 A2 自动继承 Alpha project 约束");
  ok(memsA2.some((m) => m.content.includes("API 私钥")), "同项目兄弟会话 A2 正常继承 global 约束");

  // 异项目会话 B1：彻底隔离 Alpha project 约束，但保留 global 约束
  const memsB1 = store.listMemories({ sessionId: sidB1, projectKey: PROJ_B, status: "active", includeShared: true });
  ok(!memsB1.some((m) => m.content.includes("billing_guard")), "异项目会话 B1 彻底隔离 Alpha project 约束（零串味）");
  ok(memsB1.some((m) => m.content.includes("API 私钥")), "异项目会话 B1 正常继承 global 约束");

  // searchMemories 也按 projectKey 隔离
  const hitsB = store.searchMemories("billing_guard", { sessionId: sidB1, projectKey: PROJ_B });
  const hitsA = store.searchMemories("billing_guard", { sessionId: sidA2, projectKey: PROJ_A });
  ok(hitsB.length === 0 && hitsA.length === 1, `searchMemories 严格项目隔离（alphaHits=${hitsA.length}, betaHits=${hitsB.length}）`);
}

console.log("\n[3] Gate 判据①按 projectKey 精准守门（异项目零误报）");
{
  const sidA2 = "session-alpha-2";
  const sidB1 = "session-beta-1";
  store.recordCheckpoint({ id: "cp-a2", sessionId: sidA2, triggerSource: "snr", distillMode: "llm", status: "applied", beforeTokens: 10000, afterTokens: 1000 });
  store.recordCheckpoint({ id: "cp-b1", sessionId: sidB1, triggerSource: "snr", distillMode: "llm", status: "applied", beforeTokens: 10000, afterTokens: 1000 });

  const gate = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => path.join(tmp, "dummy.jsonl.zstd"),
  });

  // 异项目 B1 只带 global 约束，不带 Alpha 约束 → 必须 optimal！
  const gBeta = gate.runChecks({
    turn: 3, step: 1,
    agent: { session: { id: sidB1, header: { cwd: PROJ_B }, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [{ role: "user", content: [{ type: "text", text: "<compacted-summary>\n〔人工锁定·永不丢失〕\n  - [全局] 严禁把任何 API 私钥提交到 Git 仓库\n</compacted-summary>" }] }],
  });
  ok(gBeta.verdict === "optimal", `异项目 B1 缺少 Alpha 约束时 Gate 判据①零误报（verdict=${gBeta.verdict}, reasons=${JSON.stringify(gBeta.reasons)}）`);

  // 同项目 A2 漏掉 Alpha 约束 → 精准拦截 constitution-missing！
  const gAlphaMiss = gate.runChecks({
    turn: 3, step: 1,
    agent: { session: { id: sidA2, header: { cwd: PROJ_A }, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [{ role: "user", content: [{ type: "text", text: "<compacted-summary>\n〔人工锁定·永不丢失〕\n  - [全局] 严禁把任何 API 私钥提交到 Git 仓库\n</compacted-summary>" }] }],
  });
  ok(gAlphaMiss.verdict === "suboptimal" && gAlphaMiss.reasons.some((r) => String(r).includes("billing_guard")),
    `同项目 A2 漏掉 Alpha 自动保护约束时 Gate 精准拦截（reasons=${JSON.stringify(gAlphaMiss.reasons)}）`);
}

console.log("\n[4] Push 自动召回按 projectKey 隔离");
{
  const sidA3 = "session-alpha-3";
  const sidB2 = "session-beta-2";
  const cue = "请检查 billing_guard 校验网关的拦截规则";

  const recBeta = evaluatePushRecall({
    store,
    session: { id: sidB2, header: { cwd: PROJ_B }, surface: { nodes: [] }, eventAt: () => undefined },
    sessionId: sidB2,
    cue,
  });
  ok(!recBeta.injected && !recBeta.items.some((x) => x.content && x.content.includes("billing_guard")),
    `异项目 B2 Push 召回零串味（injected=${recBeta.injected}, skip=${recBeta.skipReason}）`);

  const recAlpha = evaluatePushRecall({
    store,
    session: { id: sidA3, header: { cwd: PROJ_A }, surface: { nodes: [] }, eventAt: () => undefined },
    sessionId: sidA3,
    cue,
  });
  ok(recAlpha.injected && recAlpha.items.some((x) => x.content && x.content.includes("billing_guard")),
    `同项目 A3 Push 召回精准命中 Alpha 跨会话约束（hits=${recAlpha.items.length}）`);
}

console.log("\n[5] cold_sessions.js 自动提取会话 header.cwd 并绑定 projectKey");
{
  const coldFile = path.join(tmp, "session-cold-gamma", "session.v4.jsonl");
  fs.mkdirSync(path.dirname(coldFile), { recursive: true });
  fs.writeFileSync(coldFile, [
    JSON.stringify({ seq: 0, type: "session/header", data: { cwd: PROJ_GAMMA } }),
    JSON.stringify({ seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "严禁在 Gamma 渲染器中直接修改全局 DOM 样式表。" } }),
    JSON.stringify({ seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "收到，决定采用 Shadow DOM 封装全部组件样式。" }] } } }),
  ].join("\n") + "\n");

  const res = await adoptColdSessionFile({
    filePath: coldFile,
    store,
    bridgeDir: bridge,
    promoteProject: true,
    dryRun: false,
  });
  ok(res.ok && res.importedCount >= 1 && res.imported.every((m) => m.projectKey === PROJ_GAMMA),
    `冷会话导入自动绑定项目 projectKey=${PROJ_GAMMA}（imported=${res.importedCount}）`);
  const betaCheck = store.listMemories({ sessionId: "session-beta-x", projectKey: PROJ_B, status: "active", includeShared: true });
  ok(!betaCheck.some((m) => m.content.includes("Shadow DOM") || m.content.includes("Gamma 渲染器")),
    "冷会话导入的 Gamma 项目约束对异项目 Beta 不可见");
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nALL PASS (${passed}/${passed} assertions)`);
