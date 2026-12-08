/** smoke_v50_iter5_stability_dedup.mjs — Iter 5 全链路验收测试：
 *  1. 真机 12:26 事故复现与根治：pruner × distill 在途互斥避让（零自造 surface-changed）
 *  2. 真机 12:26 事故复现与根治：getLatestCheckpoint 过滤 tool-prune，消除 gate 假阳性 budget-high
 *  3. applyDistilledSlots 同槽位高相似原地演进合并 + user_locked 近似保护（杜绝 archived 克隆膨胀）
 *  4. dedupeArchivedMemories 存量冗余归档去重合并（保留 source_seqs 与 tags）
 *  5. 零额外 LLM 语义 tags 端到端闭环：parseDistillJson → SQLite/FTS5 → 零词面重叠语义改写 Push 召回
 *  6. recall.js 自动拦截与当前 active 记忆近似重复的 archived 候选
 *  7. renderWorkingSet 分层硬预算帽（mustKeep + user_locked 永不截断，低优槽位按预算裁剪）
 *  8. 纯 Node 原生 pruneSnapshotsNative（零 Python 子进程）
 *  9. index.js 纯 v2 启动验收（仅注册 9 条 /v2/* 路由，零 /twin/* /compare/* /panel/* 耦合）
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores, memorySimilarity } from "../lib/store.js";
import { createDistiller, pruneSnapshotsNative, maybeAutoPrune } from "../lib/distill.js";
import { createIntraTurnPruner } from "../lib/pruner.js";
import { createGate } from "../lib/gate.js";
import { parseDistillJson } from "../lib/llm_distill.js";
import { evaluatePushRecall } from "../lib/recall.js";
import { renderWorkingSet } from "../lib/workset.js";
import { apply as applyPlugin } from "../index.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v50-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "gate_switch"), "check\n");

const sid = "session-iter5-test";
const sessPath = path.join(tmp, sid, "session.v4.jsonl.zstd");
fs.mkdirSync(path.dirname(sessPath), { recursive: true });
fs.writeFileSync(sessPath, "dummy-zstd-snapshot-bytes");

const store = openStore(bridge);

// =========================================================================
// 1. 复现 12:26 事故 #1：distill 异步在途期间，pruner 必须避让，绝不自造 surface-changed
// =========================================================================
console.log("\n[1] pruner × distill 在途互斥避让（零自造 surface-changed）");
{
  const surf = new Map();
  let seq = 1;
  const pushEv = (type, data) => {
    const id = seq++;
    surf.set(id, { seq: id, time: Date.now() + id, type, data });
    return id;
  };
  // 构造 3 轮对话，其中第 1 轮含 6 条超长 tool/result（总计 >30k tok，足够触发 pruner）
  pushEv("user/message", { source: { kind: "user" }, content: "第 1 轮：请扫描全部模块并输出详细审计结果" });
  for (let i = 0; i < 6; i++) {
    pushEv("tool/result", { message: { role: "tool", content: [{ type: "text", text: `模块_${i} 审计日志：\n` + "A".repeat(12000) }] } });
  }
  pushEv("assistant/message", { message: { content: [{ type: "text", text: "第 1 轮审计完成，已记录所有模块发现。" }] } });
  pushEv("user/message", { source: { kind: "user" }, content: "第 2 轮：请整理优先修复清单" });
  pushEv("assistant/message", { message: { content: [{ type: "text", text: "第 2 轮已整理优先修复清单。" }] } });
  pushEv("user/message", { source: { kind: "user" }, content: "第 3 轮：现在开始落地修复" });

  let nextSeq = 100;
  const fakeSession = {
    id: sid,
    get seq() { return nextSeq; },
    requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-v4-flash" } }),
    requestContext: () => ({ contextWindow: 256000 }),
    surface: { get nodes() { return [...surf.keys()]; } },
    eventAt: (s) => surf.get(s),
    append(type, data, meta) {
      const id = nextSeq++;
      const ev = { type, seq: id, time: Date.now(), data, meta };
      const op = meta && meta.surfaceOp;
      if (op && op.op === "replace") {
        const keys = [...surf.keys()];
        const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
        if (i >= 0 && j >= i) {
          for (const k of keys.slice(i, j + 1)) surf.delete(k);
          surf.set(id, ev);
        }
      }
      return ev;
    },
  };

  let releaseLlm;
  let llmStarted;
  const llmStartedP = new Promise((r) => { llmStarted = r; });
  const slowLlm = {
    async prepareCall(proposed, _sig, configure) {
      return {
        config: configure(proposed, { reasoning: { efforts: [{ id: "off" }] } }),
        async *stream() {
          llmStarted();
          await new Promise((r) => { releaseLlm = r; });
          yield {
            type: "text-delta",
            text: JSON.stringify({
              goal: "完成 Iter 5 串扰修复、记忆原地演进去重与纯 Node 化改造",
              constraints: [{ text: "界面须遵循 DSH 插件设计规范：不得穿透顶部工具栏、预留返回主会话导航、字体与背景色可读。", seqs: [1], tags: ["UI规范", "样式约束"] }],
              decisions: [{ text: "pruner 与 distiller 共享同会话在途互斥锁，避免异步蒸馏期间改写 surface 节点。", seqs: [8], tags: ["并发防护", "避让机制"] }],
              progress: [
                { text: "已升级 store.js schema v5，为 memories 与 memories_fts 增加语义 tags 列并支持原地去重。", seqs: [8] },
                { text: "已为 renderWorkingSet 引入分层硬预算帽，确保 Tier 0 必保留与人工锁定永不截断。", seqs: [8] },
              ],
              open_issues: [],
              next_step: "执行全量回归测试并重启 DSH 实机验证",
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
  const pruner = createIntraTurnPruner({
    bridgeDir: bridge,
    store,
    sessionFileFn: () => sessPath,
    isDistillActiveFn: (s) => distiller.isSessionDistilling(s),
  });

  // 启动异步蒸馏（挂起在 slowLlm 中）
  const distP = distiller.manualRefresh(fakeSession, { withLlm: true });
  await llmStartedP;
  ok(distiller.isSessionDistilling(sid) === true, "异步蒸馏进行中：isSessionDistilling(sid) === true");

  // 模拟 step=4 轮内 pruner 在蒸馏完成前 1 秒介入
  const nodesBeforePruner = fakeSession.surface.nodes.slice();
  await pruner.middleware({ step: 4, agent: { session: fakeSession } }, async () => ({ kind: "enter", messages: [] }));
  assert.deepStrictEqual(fakeSession.surface.nodes, nodesBeforePruner);
  ok(true, "distill 在途期间 pruner 自动避让，surface 节点零变动");

  // 放行 LLM 蒸馏完成 → 换页必须顺利 applied（绝不出现 surface-changed）
  releaseLlm();
  const distRes = await distP;
  ok(distRes && distRes.applied === true, `distill 顺利完成 applied（未发生 surface-changed，mode=${distRes && distRes.distillMode}）`);
  ok(distiller.isSessionDistilling(sid) === false, "蒸馏结束后 isSessionDistilling(sid) 自动释放为 false");
}

// =========================================================================
// 2. 复现 12:26 事故 #2：tool-prune 记录不得污染 getLatestCheckpoint / gate budget-high
// =========================================================================
console.log("\n[2] getLatestCheckpoint 过滤 tool-prune + gate 零假阳性 budget-high");
{
  const wsCkBefore = store.getLatestCheckpoint(sid, "applied");
  ok(wsCkBefore && wsCkBefore.distillMode === "llm" && wsCkBefore.afterTokens < 1000,
    `当前最新工作集 checkpoint 正常（afterTokens=${wsCkBefore && wsCkBefore.afterTokens}）`);

  // 写入一条模拟 12:26 现场的 tool-prune 记录（afterTokens=6942 > 4000！）
  store.recordCheckpoint({
    id: "prune-sim-6942",
    sessionId: sid,
    triggerSource: "intra-turn-prune",
    triggerBasis: "step=4:pruned=13,saved=29047",
    distillMode: "tool-prune",
    status: "applied",
    shadowedCount: 13,
    beforeTokens: 35989,
    afterTokens: 6942,
    workingSet: "轮内批量瘦身 13 条工具输出",
    durationMs: 8,
  });

  const wsCkAfter = store.getLatestCheckpoint(sid, "applied");
  ok(wsCkAfter && wsCkAfter.id === wsCkBefore.id && wsCkAfter.distillMode !== "tool-prune",
    "getLatestCheckpoint 默认自动跳过 tool-prune，仍返回真实工作集 checkpoint");
  const rawLatest = store.getLatestCheckpoint(sid, "applied", { includePrune: true });
  ok(rawLatest && rawLatest.id === "prune-sim-6942",
    "显式 includePrune:true 时仍可查询到最新 tool-prune 留痕");

  const gate = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => sessPath,
  });
  const res = gate.runChecks({
    turn: 114,
    step: 5,
    agent: { session: { id: sid, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [{ role: "user", content: [{ type: "text", text: "验证 gate 不再误报 budget-high" }] }],
  });
  ok(res.criteria.budget === true && !res.reasons.some((r) => r.startsWith("budget-high")),
    `gate 检查通过：criteria.budget=${res.criteria.budget}, wsTok=${res.readings.wsTok}（彻底消除 6942>4000 假阳性）`);
}

// =========================================================================
// 3. applyDistilledSlots 同槽位高相似原地演进合并 + user_locked 近似保护
// =========================================================================
console.log("\n[3] 记忆高相似原地演进合并 + 人工锁定近似保护");
{
  const s3 = "session-dedup-evolve";
  const lockedMem = store.createMemory({
    sessionId: s3,
    scope: "session",
    slot: "constraint",
    content: "严禁绕过 mnemon 写操作审批，激活记忆空间不能自行规避。",
    userLocked: true,
    origin: "user",
  });

  // 首次蒸馏写入
  store.applyDistilledSlots(s3, {
    goal: "重构 ContextLedger v2",
    constraints: [{ text: "界面须遵循 DSH 插件设计规范：不得穿透顶部工具栏、字体与背景色可读。", seqs: [10], tags: ["界面规范"] }],
    decisions: [{ text: "采用 SQLite WAL 单库替代零散文件", seqs: [12], tags: ["存储引擎"] }],
    progress: [],
    open_issues: [],
    next_step: "",
  }, { checkpointId: "ck-e1" });

  const beforeMems = store.listMemories({ sessionId: s3, status: "active", includeShared: false });
  const cBefore = beforeMems.find((m) => m.slot === "constraint" && !m.userLocked);
  ok(!!cBefore, "首次蒸馏写入未锁定约束成功");

  // 第二次蒸馏：LLM 微调了 1~2 个字（"可读"→"需可读"，"单库"→"单库存储"）+ 重复输出了已锁定约束的微调版
  const r2 = store.applyDistilledSlots(s3, {
    goal: "重构 ContextLedger v2",
    constraints: [
      { text: "界面须遵循 DSH 插件设计规范：不得穿透顶部工具栏、字体与背景色需可读。", seqs: [20], tags: ["样式规范"] },
      { text: "严禁绕过 mnemon 写操作审批，激活记忆空间一事不能自行规避。", seqs: [21] },
    ],
    decisions: [{ text: "采用 SQLite WAL 单库存储替代零散文件", seqs: [22], tags: ["持久化"] }],
    progress: [],
    open_issues: [],
    next_step: "",
  }, { checkpointId: "ck-e2" });

  const archived = store.listMemories({ sessionId: s3, status: "archived", includeShared: false });
  const active = store.listMemories({ sessionId: s3, status: "active", includeShared: false });
  const cAfter = active.find((m) => m.id === cBefore.id);

  ok(archived.length === 0, `微调措辞零克隆：archived 数量 = ${archived.length}（期望 0）`);
  ok(r2.diff.updated && r2.diff.updated.length === 2, `diff.updated 精确记录 ${r2.diff.updated.length} 条原地演进`);
  ok(cAfter && cAfter.content.includes("需可读") && cAfter.sourceSeqs.includes(10) && cAfter.sourceSeqs.includes(20),
    "原地演进保留原 id 并合并 source_seqs=[10,20]");
  ok(cAfter.tags.includes("界面规范") && cAfter.tags.includes("样式规范"),
    `原地演进自动合并 tags=${JSON.stringify(cAfter.tags)}`);
  ok(active.filter((m) => m.content.includes("mnemon")).length === 1 && active.some((m) => m.id === lockedMem.id),
    "与 user_locked 高度相似的 LLM 输出被自动拦截，不产生解锁副本");
}

// =========================================================================
// 4. dedupeArchivedMemories 存量去重清理
// =========================================================================
console.log("\n[4] dedupeArchivedMemories 存量冗余归档去重");
{
  const s4 = "session-legacy-dups";
  const a1 = store.createMemory({
    sessionId: s4, scope: "session", slot: "constraint", userLocked: false, origin: "llm",
    content: "评估不能只测单文件，须预测数据增长后性能是否仍符合预期。",
    sourceSeqs: [31], tags: ["性能评估"],
  });
  const dup = store.createMemory({
    sessionId: s4, scope: "session", slot: "constraint", userLocked: false, origin: "llm",
    content: "评估不能只测单文件，须预测数据增长后性能是否仍然符合预期。",
    sourceSeqs: [11], tags: ["压测"],
  });
  store.updateMemory(dup.id, { status: "archived", recordLog: false });

  const cleanRes = store.dedupeArchivedMemories(s4);
  const surv = store.getMemory(a1.id);
  const dupAfter = store.getMemory(dup.id);
  ok(cleanRes.deleted === 1 && cleanRes.merged === 1, `存量去重合并 ${cleanRes.merged} 条、软删 ${cleanRes.deleted} 条`);
  ok(surv.sourceSeqs.includes(11) && surv.sourceSeqs.includes(31) && surv.tags.includes("压测"),
    "幸存条目吸收了被去重克隆的 source_seqs 与 tags");
  ok(dupAfter.status === "deleted", "冗余克隆被标记为 deleted，彻底退出召回池");
}

// =========================================================================
// 5 & 6. 零额外 LLM 语义 tags 召回 + 拦截 active 近似重复
// =========================================================================
console.log("\n[5 & 6] 语义 tags 零词面重叠召回 & 拦截 active 近似重复");
{
  const parsed = parseDistillJson(JSON.stringify({
    goal: "提升响应速度",
    goal_seqs: [1],
    goal_tags: ["低延迟", "流畅度"],
    decisions: [
      { text: "将同步 execFileSync 改为异步流式读写并引入内存 LRU", seqs: [5], tags: ["消除卡顿", "防主线程阻塞", "性能优化"] },
    ],
    constraints: [],
    progress: [],
    open_issues: [],
    next_step: "",
  }), [1, 5]);
  ok(parsed.itemTags.decisions[0].includes("消除卡顿") && parsed.goal_tags.includes("低延迟"),
    "parseDistillJson 正确解析 goal_tags 与逐项 itemTags");

  const s5 = "session-semantic-recall";
  // 写入一条带语义 tags 的已归档历史决策（正文完全不含「卡顿」「性能」二字！）
  const memSem = store.createMemory({
    sessionId: s5, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "将同步 execFileSync 改为异步流式读写并引入内存 LRU",
    tags: ["消除卡顿", "性能优化", "主线程阻塞"],
    sourceSeqs: [5],
  });
  store.updateMemory(memSem.id, { status: "archived", recordLog: false });

  // 写入一条与 active 高度相似的 archived 克隆（验证 recall.js 主动屏蔽）
  store.createMemory({
    sessionId: s5, scope: "session", slot: "constraint", userLocked: false, origin: "llm",
    content: "所有数据库迁移必须支持幂等在线升级，不可丢历史数据。",
    sourceSeqs: [8],
  });
  const dupArch = store.createMemory({
    sessionId: s5, scope: "session", slot: "constraint", userLocked: false, origin: "llm",
    content: "所有数据库迁移必须支持幂等在线升级，不可丢失历史数据。",
    sourceSeqs: [4],
  });
  store.updateMemory(dupArch.id, { status: "archived", recordLog: false });

  const emptySess = { id: s5, surface: { nodes: [] }, eventAt: () => undefined };
  // 提问与 memSem.content 零词面重叠，但命中 tags["消除卡顿", "性能优化"]
  const rSem = evaluatePushRecall({
    store,
    session: emptySess,
    sessionId: s5,
    cue: "之前我们讨论的消除卡顿和性能优化方案具体是什么？",
  });
  ok(rSem.injected === true && rSem.items.some((x) => x.id === memSem.id),
    `语义标签召回命中零词面重叠提问（score=${rSem.items[0] && rSem.items[0].score}, tagHits=${rSem.items[0] && rSem.items[0].tagHits}）`);

  // 提问命中已有 active 记忆的近似归档克隆 → 必须被拦截不召回
  const rDup = evaluatePushRecall({
    store,
    session: emptySess,
    sessionId: s5,
    cue: "关于数据库迁移幂等在线升级有什么历史约束？",
  });
  ok(!rDup.items.some((x) => x.id === dupArch.id),
    "recall.js 成功拦截与当前 active 记忆近似重复的 archived 克隆");
}

// =========================================================================
// 7. renderWorkingSet 分层硬预算帽（Tier 0 永不截断，低优按预算裁剪）
// =========================================================================
console.log("\n[7] renderWorkingSet 分层硬预算帽");
{
  const mk = {
    status: "ok",
    lines: ["  - [WI-901|working] 核心不变量必须保留"],
    markers: ["[WI-901|working]"],
  };
  const bigMems = [
    { id: "m-lock", status: "active", userLocked: true, scope: "global", slot: "constraint", content: "宪法级锁定红线：绝不丢失本条内容。", updatedAt: 10 },
    { id: "m-goal", status: "active", userLocked: false, scope: "session", slot: "goal", content: "当前核心目标：维持低噪声高信噪比。", updatedAt: 20 },
  ];
  for (let i = 0; i < 30; i++) {
    bigMems.push({
      id: "m-prog-" + i,
      status: "active",
      userLocked: false,
      scope: "session",
      slot: "progress",
      content: `历史进展条目 #${i}：` + "详细修改记录与验证参数说明".repeat(8),
      updatedAt: 100 + i,
    });
  }
  const capped = renderWorkingSet({ mustKeep: mk, memories: bigMems, maxTokens: 600 });
  ok(capped.tokens <= 660, `工作集被严格控制在预算帽附近（tokens=${capped.tokens}, cap=600）`);
  ok(capped.droppedCount > 15, `成功裁剪 ${capped.droppedCount} 条低优先级 progress 记忆`);
  ok(capped.text.includes("[WI-901|working]") && capped.text.includes("宪法级锁定红线：绝不丢失本条内容。"),
    "Tier 0（mustKeep + user_locked）在强压预算下 100% 完整保留");
  ok(capped.text.includes("当前核心目标：维持低噪声高信噪比。"), "Tier 1（goal）优先于 progress 完整保留");
}

// =========================================================================
// 8. 纯 Node 原生快照剪枝 pruneSnapshotsNative（零 Python 子进程）
// =========================================================================
console.log("\n[8] 纯 Node 原生快照剪枝（零 Python 子进程）");
{
  const snapDir = path.join(dataDir, "cl_snapshots");
  fs.mkdirSync(snapDir, { recursive: true });
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(path.join(snapDir, `session-abc-${1700000000000 + i * 1000}.jsonl.zstd`), "X".repeat(1024));
  }
  const pRes = maybeAutoPrune(bridge, { force: true, maxPerSession: 2, maxTotalFiles: 5 });
  const left = fs.readdirSync(snapDir).filter((f) => f.startsWith("session-abc-") && f.endsWith(".jsonl.zstd")).sort();
  ok(pRes.ok === true && pRes.native === true && pRes.deleted === 4,
    `原生剪枝删除 4 份旧快照（native=true, 零 Python 子进程）`);
  ok(left.length === 2 && left[1].includes("1700000006000"),
    `session-abc 仅保留最新的 2 份快照：${left.join(", ")}`);
}

// =========================================================================
// 9. index.js 纯 v2 启动验收（零 /twin/* /compare/* /panel/* 耦合）
// =========================================================================
console.log("\n[9] index.js 纯 v2 启动与零耦合验证");
{
  const registeredPaths = [];
  const hookEvents = [];
  const fakeCtx = {
    logger: { info: () => {}, warn: () => {} },
    connection: {
      fetch: {
        register: (spec) => {
          registeredPaths.push(spec.path);
          return () => {};
        },
      },
    },
    on: (ev) => {
      hookEvents.push(ev);
      return () => {};
    },
    sessions: { list: () => [], get: () => null },
  };
  const dispose = applyPlugin(fakeCtx, { bridgeDir: bridge, distillCheckpoint: true });
  const primaryPaths = registeredPaths.filter((p) => p.startsWith("/api/resido/v2/"));
  const legacyPaths = registeredPaths.filter((p) => p.startsWith("/api/contextledger/v2/"));
  ok(primaryPaths.length === 10 && legacyPaths.length === 10 && registeredPaths.length === 20,
    `仅注册纯净 v2 HTTP 路由（主路由=${primaryPaths.length}, 兼容别名=${legacyPaths.length}）`);
  ok(registeredPaths.every((p) => p.startsWith("/api/resido/v2/") || p.startsWith("/api/contextledger/v2/")),
    "全部路由均属于 /api/resido/v2/* 或兼容别名 /api/contextledger/v2/*（零 /twin /compare /panel 残留）");
  ok(hookEvents.includes("session/event") && hookEvents.includes("agent/pre-step"),
    "核心钩子 session/event 与 agent/pre-step 全部挂载完成");
  dispose();
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n[smoke_v50_iter5_stability_dedup] ALL ${passed}/${passed} ASSERTIONS PASSED`);
