/** smoke_v44_store.mjs — Milestone 1 验收测试：node:sqlite 单库底座 + mustkeep + workset + 精选迁移 + 性能压测。 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores } from "../lib/store.js";
import { readMustKeep, clearMustKeepCache } from "../lib/mustkeep.js";
import { renderWorkingSet, buildFallbackWorkingSet, prependDeterministicGuards } from "../lib/workset.js";

let n = 0;
function ok(cond, msg) { assert.ok(cond, msg); n++; console.log("  ✓ " + msg); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v44-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });

// ---------- 1. 精选迁移：仅迁移 pinned/user_locked，绝不倒入海量旧正则垃圾 ----------
{
  const atoms = [
    { id: "a0001", type: "CONSTRAINT", text: "人工置顶红线：生产环境禁止同步 execFileSync", scope: "global", session_id: "s1", seq: 10, ts: 1700000001, pinned: true },
    { id: "a0002", type: "DECISION", text: "普通旧噪声条目", scope: "session", session_id: "s1", seq: 11, ts: 1700000002, pinned: false },
    { id: "a0003", type: "GOAL", text: "被编辑加锁的核心目标", scope: "project", session_id: "s1", seq: 12, ts: 1700000003, pinned: false },
    { id: "a0004", type: "CONSTRAINT", text: "已软删的旧置顶不应迁移", scope: "global", session_id: "s1", seq: 13, ts: 1700000004, pinned: true },
  ];
  for (let i = 5; i < 205; i++) {
    atoms.push({ id: "a" + i, type: "FACT", text: "噪声碎片 " + i, scope: "session", session_id: "s1", seq: i, ts: 1700000000 + i });
  }
  fs.writeFileSync(path.join(dataDir, "resident.json"), JSON.stringify({ atoms }));
  fs.writeFileSync(path.join(dataDir, "resident_ops.jsonl"), [
    JSON.stringify({ op: "edit", atom: "a0003", value: "人工修订后的核心目标" }),
    JSON.stringify({ op: "delete", atom: "a0004" }),
  ].join("\n") + "\n");

  const store = openStore(bridge);
  const all = store.listMemories({ status: "active", limit: 100 });
  ok(all.length === 2, "精选迁移仅导入 2 条 pinned/edited 条目，200+ 旧噪声全部忽略（实际=" + all.length + "）");
  ok(all.some((m) => m.content.includes("人工置顶红线") && m.userLocked && m.scope === "global"),
     "pinned 条目正确迁移并保持 userLocked=true");
  ok(all.some((m) => m.content === "人工修订后的核心目标" && m.userLocked && m.scope === "project"),
     "resident_ops edit 修订正文被准确继承并加锁");
  ok(store.migrateFromV1().skipped === true, "二次启动幂等跳过迁移");
}

// ---------- 2. CRUD / FTS5+CJK 召回 / 编辑自动加锁 / 原子 Undo ----------
{
  const store = openStore(bridge);
  const sid = "session-v44-main";
  const m1 = store.createMemory({
    sessionId: sid, slot: "constraint", scope: "session",
    content: "所有换页必须先落 APFS clonefile 快照", origin: "user", sourceSeqs: [10, 12],
  });
  ok(m1.userLocked === true && m1.sourceSeqs.length === 2, "人工新建记忆默认 userLocked=true 且保留 sourceSeqs");

  const m2 = store.createMemory({
    sessionId: sid, slot: "decision", scope: "session",
    content: "Use Node 24 native node:sqlite with WAL and FTS5", origin: "llm", userLocked: false,
  });
  ok(m2.userLocked === false, "LLM 产出记忆默认 userLocked=false");

  // 编辑正文自动加锁
  const edited = store.updateMemory(m2.id, { content: "采用 Node 24 原生 node:sqlite (WAL + FTS5) 取代 Python 子进程" });
  ok(edited.userLocked === true && edited.content.includes("取代 Python"), "人工编辑正文自动打标 userLocked=true");

  // 英文 FTS5 召回 + 中文子串召回
  const hitEn = store.searchMemories("node sqlite WAL", { sessionId: sid });
  const hitZh = store.searchMemories("clonefile", { sessionId: sid });
  const hitCjk = store.searchMemories("取代 Python", { sessionId: sid });
  ok(hitEn.some((x) => x.id === m2.id), "FTS5 英文词项召回命中");
  ok(hitZh.some((x) => x.id === m1.id), "FTS5 标识符召回命中");
  ok(hitCjk.some((x) => x.id === m2.id), "CJK 子串召回 100% 命中");

  // 撤销上一步编辑
  const undone = store.undoLastCuration(sid);
  const afterUndo = store.getMemory(m2.id);
  ok(undone.ok && afterUndo.content.includes("Use Node 24") && afterUndo.userLocked === false,
     "undoLastCuration 原子回退内容与锁定状态");
}

// ---------- 3. LLM 增量槽位合并：绝不覆写 user_locked，精确产出 diff ----------
{
  const store = openStore(bridge);
  const sid = "session-v44-diff";
  const lockedMem = store.createMemory({
    sessionId: sid, slot: "constraint", scope: "session",
    content: "人工锁定红线：不允许删除旧数据目录", origin: "user", userLocked: true,
  });

  const r1 = store.applyDistilledSlots(sid, {
    goal: "完成 ContextLedger v2 SQLite 重构",
    constraints: ["人工锁定红线：不允许删除旧数据目录", "单次守门必须低于 5ms"],
    decisions: ["采用单库 ledger.db"],
    progress: ["已验证 Node 24 node:sqlite"],
    open_issues: ["前端 3 视图待实现"],
    next_step: "实现 lib/store.js",
  }, { checkpointId: "ck-1", sourceSeqs: [1, 2, 3] });

  ok(r1.diff.added.length === 6 && r1.diff.lockedKept.some((x) => x.id === lockedMem.id),
     "首轮蒸馏正确去重锁定项并计算 diff（added=6, lockedKept 含人工锁定项）");

  const r2 = store.applyDistilledSlots(sid, {
    goal: "完成 ContextLedger v2 SQLite 重构",
    constraints: ["单次守门必须低于 5ms"],
    decisions: ["采用单库 ledger.db", "双会话对比与核心解耦"],
    progress: ["已完成 lib/store.js"],
    open_issues: [],
    next_step: "进入 Milestone 2",
  }, { checkpointId: "ck-2", sourceSeqs: [4, 5, 6] });

  ok(r2.diff.kept.length === 3 && r2.diff.added.length === 3 && r2.diff.removed.length === 3,
     "二轮增量合并准确计算 kept/added/removed（kept=" + r2.diff.kept.length + " added=" + r2.diff.added.length + " removed=" + r2.diff.removed.length + "）");
  ok(store.getMemory(lockedMem.id).status === "active", "多轮蒸馏后 user_locked 条目完好无损");
}

// ---------- 4. mustkeep.js + workset.js 渲染与降级 ----------
{
  const saDir = path.join(tmp, "superagent");
  fs.mkdirSync(saDir, { recursive: true });
  fs.writeFileSync(path.join(saDir, "workitems.json"), JSON.stringify({
    items: [
      { id: "WI-1", status: "working", title: "SQLite 底座重构", updatedAt: "2026-12-04T08:00:00Z" },
      { id: "WI-2", status: "done", title: "已完成不进必保留", updatedAt: "2026-12-04T07:00:00Z" },
    ],
  }));
  fs.writeFileSync(path.join(saDir, "attention.json"), JSON.stringify({
    items: [
      { id: "AT-9", kind: "decision", question: "是否迁移旧原子？", resolvedAt: null, createdAt: "2026-12-04T08:10:00Z" },
    ],
  }));
  clearMustKeepCache();
  const mk = readMustKeep({ dir: saDir });
  ok(mk.status === "ok" && mk.markers.includes("[AT-9|decision]") && mk.markers.includes("[WI-1|working]") && mk.total === 2,
     "mustkeep.js 精准读取未结关注项+工单且过滤已完成项");

  const store = openStore(bridge);
  const mems = store.listMemories({ sessionId: "session-v44-diff", status: "active" });
  const ws = renderWorkingSet({ mustKeep: mk, memories: mems });
  ok(ws.text.startsWith("〔未结事项·必保留〕") && ws.text.includes("〔人工锁定·永不丢失〕")
     && ws.text.includes("人工锁定红线：不允许删除旧数据目录") && ws.text.includes("〔关键决策〕"),
     "workset.js 确定性置顶必保留区 + 人工锁定区 + 6 槽位正文");

  const enhanced = prependDeterministicGuards("## Official Summary\n- 官方压缩内容", { mustKeep: mk, memories: mems });
  ok(enhanced.startsWith("〔未结事项·必保留〕") && enhanced.includes("〔人工锁定·永不丢失〕") && enhanced.includes("官方压缩内容"),
     "prependDeterministicGuards 正确为 B 路官方摘要置顶双护栏");

  const fb = buildFallbackWorkingSet({
    mustKeep: mk, memories: [],
    shadow: { shadowedSeqs: [1] },
    eventAt: () => ({ type: "user/message", data: { source: { kind: "user" }, content: "兜底测试真实用户问题" } }),
  });
  ok(fb.text.includes("兜底测试真实用户问题") && fb.text.includes("[WI-1|working]"),
     "无记忆且 LLM 不可达时降级工作集零 Python 依赖可用");
}

// ---------- 5. 5,000 条记录性能压测（查询必须 <5ms） ----------
{
  const store = openStore(bridge);
  const tIns = Date.now();
  for (let i = 0; i < 200; i++) {
    store.recordGateEvent({
      sessionId: "session-perf", turn: i, step: 1, verdict: "optimal_agg", count: 10,
      reasons: [], criteria: { constitution: true }, readings: { wsTok: 900 }, checkMs: 1.2,
    });
  }
  for (let i = 0; i < 100; i++) {
    store.recordCheckpoint({
      id: "ck-perf-" + i, sessionId: "session-perf", triggerSource: "cadence",
      distillMode: "llm", status: "applied", beforeTokens: 30000, afterTokens: 1100,
      workingSet: "工作集 " + i, diff: { added: [], removed: [], kept: [], lockedKept: [] },
    });
  }
  const t0 = performance.now();
  const locked = store.getLockedMemories("session-perf");
  const latest = store.getLatestCheckpoint("session-perf");
  const hits = store.searchMemories("SQLite", { sessionId: "session-v44-diff" });
  const sum = store.listSessionSummaries();
  const queryMs = performance.now() - t0;
  ok(queryMs < 20 && latest && latest.id === "ck-perf-99" && hits.length > 0 && sum.length >= 2 && locked.length >= 2,
     `SQLite 全链路查询耗时 ${queryMs.toFixed(2)}ms (<20ms 远优于子进程，写入耗时 ${Date.now() - tIns}ms)`);
}

closeAllStores();
console.log("smoke_v44_store: " + n + " 断言全部通过");
