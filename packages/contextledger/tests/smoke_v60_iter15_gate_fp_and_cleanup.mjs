/** smoke_v60_iter15_gate_fp_and_cleanup.mjs — Iter 15 守门三大假阳性根治 + 旧超时清理验收。
 *
 * 覆盖：
 *   1. 判据⑥ mustKeep：本轮中途刚建工单（工具返回已出现 WI-242 原文 ID）免误报；真丢失工单（WI-999）仍严格拦截；
 *   2. 判据① constitution + live_sync：同项目他会话在本会话换页后新晋升的 auto_protected 约束，
 *      由 live_sync 下轮自动补发且 Gate 记 cross-project-sync-pending（零刷屏）；本会话或换页前旧保护约束丢失仍严格拦截；
 *   3. 判据③ focus（v2 口径）：短口语追问软跳过（focus:short-cue）；0.30~0.44 正常重合不误报；真完全跑题（<0.20）仍报 focus-mismatch；
 *   4. store.js 维护清理：previewMaintenance / pruneNoiseLogs 安全回收 3 天前历史 timeout，保留近期 timeout 与 suboptimal。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, closeAllStores } from "../lib/store.js";
import { createGate } from "../lib/gate.js";
import { createLiveMemorySync } from "../lib/live_sync.js";

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  PASS: ${msg}`); }
  else { failed++; console.error(`  FAIL: ${msg}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v60-"));
const bridge = path.join(tmp, "bridge");
fs.mkdirSync(path.join(bridge, "data"), { recursive: true });
fs.writeFileSync(path.join(bridge, "data", "plugin_gate"), "on\n");

const PROJ = "/work/proj-gate-iter15";

function makeSession(id, cwd, evList) {
  const events = new Map();
  const nodes = [];
  let seq = 1;
  for (const e of evList) {
    const s = seq++;
    events.set(s, { seq: s, time: Date.now(), ...e });
    nodes.push(s);
  }
  return {
    id,
    cwd,
    header: { id, cwd },
    surface: { nodes },
    eventAt: (s) => events.get(s),
    requestContext: () => ({ contextWindow: 128000, maxTokens: 4096 }),
  };
}

try {
  const store = openStore(bridge);

  // =========================================================================
  // 1. 判据⑥：本轮新建工单 WI-242 在近轮 tool/result 中出现 → 零误报；WI-999 真丢失 → 严格拦截
  // =========================================================================
  console.log("\n[1] 判据⑥ mustKeep：本轮新建工单免误报 vs 真丢失严格拦截");
  const sid1 = "sess-v60-mk";
  store.recordCheckpoint({
    sessionId: sid1, status: "applied", distillMode: "llm-delta",
    beforeTokens: 20000, afterTokens: 900,
    workingSet: "〔当前目标〕\n  - 完成收益量化分析",
  });
  const sessInTurnWi = makeSession(sid1, PROJ, [
    {
      type: "user/message",
      data: {
        source: { kind: "compact-checkpoint", compactionId: "cp-1" },
        content: [{ type: "text", text: "<compacted-summary>\n〔当前目标〕\n  - 完成收益量化分析\n</compacted-summary>" }],
      },
    },
    {
      type: "user/message",
      data: { source: { kind: "user" }, content: [{ type: "text", text: "请建一个工单记录这次分析任务" }] },
    },
    {
      type: "tool/result",
      data: { source: { kind: "tool" }, message: { role: "tool", content: [{ type: "text", text: "{\"ok\":true,\"id\":\"WI-242\",\"status\":\"open\"}" }] } },
    },
  ]);

  const gateInTurn = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({
      status: "ok",
      header: "〔未结事项·必保留〕",
      markers: ["[WI-242|open]"],
      lines: ["  - [WI-242|open] 收益量化分析"],
      items: [{ id: "WI-242", state: "open", title: "收益量化分析" }],
      peerLines: [],
    }),
    sessionFileFn: () => null,
  });
  const rInTurn = gateInTurn.runChecks({
    turn: 2, step: 24,
    agent: { session: sessInTurnWi },
    messages: [],
  });
  ok(rInTurn.criteria.mustKeep === true && rInTurn.readings.mustKeepInTurn === 1,
    `本轮刚新建工单 WI-242 已在近轮工具结果中 → 判据⑥通过且不报假警（reasons=${JSON.stringify(rInTurn.reasons)}）`);

  const gateLostWi = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({
      status: "ok",
      header: "〔未结事项·必保留〕",
      markers: ["[WI-999|working]"],
      lines: ["  - [WI-999|working] 遗漏的老工单"],
      items: [{ id: "WI-999", state: "working", title: "遗漏的老工单" }],
      peerLines: [],
    }),
    sessionFileFn: () => null,
  });
  const rLostWi = gateLostWi.runChecks({
    turn: 2, step: 25,
    agent: { session: sessInTurnWi },
    messages: [],
  });
  ok(rLostWi.criteria.mustKeep === false && rLostWi.reasons.some((x) => x.includes("[WI-999|working]")),
    "真正丢失且不在本轮原文中的工单 WI-999 仍被判据⑥严格拦截");

  // =========================================================================
  // 2. 判据① + live_sync：跨会话新晋升 auto_protected 项目约束自动补发且零刷屏
  // =========================================================================
  console.log("\n[2] 判据① + live_sync：跨会话新晋升项目约束自动补发与零假警");
  const sidA = "sess-v60-alpha-a";
  const sidB = "sess-v60-alpha-b";
  // 先记录 A 的换页 Checkpoint（时间戳早于 B 新晋升的约束）
  const ckA = store.recordCheckpoint({
    sessionId: sidA, status: "applied", distillMode: "llm-delta",
    beforeTokens: 18000, afterTokens: 800,
    workingSet: "〔当前目标〕\n  - A会话任务",
  });
  // 等待 5ms 确保 B 新晋升的项目约束 updated_at > ckA.createdAt
  await new Promise((r) => setTimeout(r, 10));
  const mCross = store.createMemory({
    sessionId: sidB, scope: "project", projectKey: PROJ, slot: "constraint",
    content: "冷会话导入须默认 dry-run 且全程只读会话文件", origin: "llm", userLocked: false,
  });
  store.updateMemory(mCross.id, { autoProtected: true });

  const sessA = makeSession(sidA, PROJ, [
    {
      type: "user/message",
      data: {
        source: { kind: "compact-checkpoint", compactionId: "cp-a" },
        content: [{ type: "text", text: "<compacted-summary>\n〔当前目标〕\n  - A会话任务\n</compacted-summary>" }],
      },
    },
    {
      type: "user/message",
      data: { source: { kind: "user" }, content: [{ type: "text", text: "继续推进 A 会话任务" }] },
    },
  ]);

  const gateCross = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [] }),
    sessionFileFn: () => null,
  });
  const rCross = gateCross.runChecks({ turn: 3, step: 1, agent: { session: sessA }, messages: [] });
  ok(rCross.criteria.constitution === true && rCross.skips.includes("constitution:cross-project-sync-pending"),
    `跨会话晚于上次换页才晋升的 auto_protected 项目约束记 cross-project-sync-pending，不刷屏红警（skips=${JSON.stringify(rCross.skips)}）`);

  const liveSync = createLiveMemorySync({ bridgeDir: bridge, store, sessionFileFn: () => null });
  const dSync = await liveSync.middleware(
    { step: 1, agent: { session: sessA } },
    async () => ({
      kind: "enter",
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "继续推进" }] }],
    }),
  );
  const inj = dSync.messages.find((m) => m.source && m.source.form === "memory-live");
  ok(!!inj && inj.content[0].text.includes("冷会话导入须默认 dry-run") && inj.content[0].text.includes("🛡️"),
    "live_sync.js 自动把同项目新晋升的 auto_protected 约束通过原生 runtime-context 补发给 A 会话");

  // 反向控制：A 自己的 auto_protected 约束若在 Checkpoint 中缺失，仍必须严格报 constitution-missing！
  const mOwnAuto = store.createMemory({
    sessionId: sidA, scope: "session", projectKey: PROJ, slot: "constraint",
    content: "A会话自身不可丢失的硬约束红线", origin: "llm", userLocked: false,
  });
  store.updateMemory(mOwnAuto.id, { autoProtected: true });
  const rOwnMiss = gateCross.runChecks({ turn: 3, step: 2, agent: { session: sessA }, messages: [] });
  ok(rOwnMiss.criteria.constitution === false && rOwnMiss.reasons.some((x) => x.includes("A会话自身不可丢失")),
    "本会话自身受保护约束缺失时，判据①仍严格拦截 constitution-missing");

  // =========================================================================
  // 3. 判据③ focus（v2 口径）：短口语跳过 + 0.30~0.44 不误报 + 真完全跑题仍拦截
  // =========================================================================
  console.log("\n[3] 判据③ focus（v2 口径）：短口语软跳过 + 正常追问免误报 + 真跑题仍拦截");
  const sidFocus = "sess-v60-focus";
  store.recordCheckpoint({
    sessionId: sidFocus, status: "applied", distillMode: "llm-delta",
    beforeTokens: 15000, afterTokens: 700,
    workingSet: "〔当前目标〕\n  - SQLite WAL 模式 FTS5 索引优化与 gate.js 延迟压测",
  });
  const gateFocus = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [] }),
    sessionFileFn: () => null,
  });

  // 3a. 短口语追问 → focus:short-cue
  const sessShortCue = makeSession(sidFocus, PROJ, [
    { type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "cp-f" }, content: [{ type: "text", text: "<compacted-summary>\n〔当前目标〕\n  - SQLite WAL 模式 FTS5 索引优化与 gate.js 延迟压测\n</compacted-summary>" }] } },
    { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "再跑一下看看" }] } },
  ]);
  const rShort = gateFocus.runChecks({ turn: 2, step: 1, agent: { session: sessShortCue }, messages: [] });
  ok(rShort.criteria.focus === true && rShort.skips.includes("focus:short-cue"),
    `短口语追问记 focus:short-cue（skips=${JSON.stringify(rShort.skips)}）`);

  // 3b. 中等重合度的新追问（重合度落在 0.20~0.44 区间，旧 0.45 阈值会误报，新 0.20 阈值正常通过）
  const sessPartialCue = makeSession(sidFocus, PROJ, [
    { type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "cp-f2" }, content: [{ type: "text", text: "<compacted-summary>\n〔当前目标〕\n  - SQLite WAL 模式 FTS5 索引优化与 gate.js 延迟压测\n</compacted-summary>" }] } },
    { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "SQLite WAL 模式 FTS5 索引优化与 gate.js 延迟压测，下一步风险如何系统性收敛并补充回归验证" }] } },
  ]);
  const rPartial = gateFocus.runChecks({ turn: 2, step: 1, agent: { session: sessPartialCue }, messages: [] });
  ok(rPartial.criteria.focus === true && rPartial.focusScore >= 0.20 && rPartial.focusScore < 0.45,
    `中等重合度追问（score=${(rPartial.focusScore || 0).toFixed(2)}）不再误报 focus-mismatch`);

  // 3c. 彻底无关的长新话题（score < 0.20）→ 仍报 focus-mismatch
  const sessOffTopic = makeSession(sidFocus, PROJ, [
    { type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "cp-f3" }, content: [{ type: "text", text: "<compacted-summary>\n〔当前目标〕\n  - SQLite WAL 模式 FTS5 索引优化与 gate.js 延迟压测\n</compacted-summary>" }] } },
    { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "请帮我规划一份下周去北海道滑雪的五日自由行攻略，包含机票酒店和温泉推荐" }] } },
  ]);
  const rOff = gateFocus.runChecks({ turn: 2, step: 1, agent: { session: sessOffTopic }, messages: [] });
  ok(rOff.criteria.focus === false && rOff.reasons.some((x) => x.startsWith("focus-mismatch:")),
    `彻底无关的长新话题（score=${(rOff.focusScore || 0).toFixed(2)}<0.20）仍精准检出 focus-mismatch`);

  // =========================================================================
  // 4. store.js 历史旧版 timeout 安全清理验证
  // =========================================================================
  console.log("\n[4] store.js 维护清理：回收 3 天前旧版 timeout，保留近期异常");
  store.recordGateEvent({ sessionId: sid1, turn: 1, step: 1, verdict: "timeout", checkMs: 25, reasons: [] }); // 刚发生的近期 timeout
  store.recordGateEvent({ sessionId: sid1, turn: 1, step: 2, verdict: "suboptimal", checkMs: 2, reasons: ["budget-high:5000>4000"] });
  // 直接插入一条 5 天前的旧 timeout 模拟历史遗留
  const oldTs = Date.now() - 5 * 24 * 3600 * 1000;
  const rawDb = new DatabaseSync(store.dbPath);
  rawDb.prepare("INSERT INTO gate_events (session_id, turn, step, verdict, count, reasons_json, criteria_json, readings_json, check_ms, created_at) VALUES (?, 1, 9, 'timeout', 1, '[]', '{}', '{}', 22, ?)").run(sid1, oldTs);
  rawDb.close();

  const prevM = store.previewMaintenance();
  ok(prevM.noiseLegacyTimeout === 1 && prevM.noiseTotal >= 1,
    `previewMaintenance 精准统计 3 天前历史 timeout（noiseLegacyTimeout=${prevM.noiseLegacyTimeout}）`);
  const pruned = store.pruneNoiseLogs();
  ok(pruned.deletedLegacyTimeout === 1, "pruneNoiseLogs 回收了 1 条 3 天前历史 timeout");
  const leftGate = store.listGateEvents({ sessionId: sid1, limit: 20 });
  ok(leftGate.some((g) => g.verdict === "timeout") && leftGate.some((g) => g.verdict === "suboptimal"),
    "近期（<3 天）的 timeout 与 suboptimal 记录均完整保留未误删");
} finally {
  closeAllStores();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\nsmoke_v60_iter15_gate_fp_and_cleanup: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
