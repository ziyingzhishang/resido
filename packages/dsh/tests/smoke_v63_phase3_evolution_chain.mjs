/**
 * smoke_v63_phase3_evolution_chain.mjs — Phase 3 Delta v2 记忆演化链与冲突消解（replace + supersedes_id）验收：
 *   1. Schema v8 单调迁移与幂等重启（supersedes_id 列 + 索引）
 *   2. Delta v2 协议解析：replace 安全演化 auto_protected/普通项；userLocked 铁律不可被 LLM 覆写；Delta v1 向下兼容
 *   3. store.applyDistilledSlots 原子替代：归档旧项、新建带 supersedes_id 后继、继承 autoProtected/scope、零新旧矛盾并存
 *   4. searchRecallPool 防复活：被活跃新记忆替代的旧 archived 规则绝不回流召回；普通 archived 仍正常召回
 *   5. 跨项目安全边界：异项目会话严禁替代他人 project 记忆；同项目可合法演进并保持 project 域
 *   6. 多代血缘链 getMemoryLineage + 人工 supersede + 原子 undo（撤回子项并恢复父项，零双活冲突）
 *   7. surface-changed 非破坏性保存（archiveMissing=false）不误归档旧记忆
 *   8. v2_api（/workspace supersededPreview + /memories/act supersede & lineage + 10 路由不变）与 client.js 静检
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore, closeAllStores } from "../lib/store.js";
import { parseDeltaDistillJson } from "../lib/llm_distill.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { createDistiller } from "../lib/distill.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v63-"));
const dataDir = path.join(tmpDir, "data");
fs.mkdirSync(dataDir, { recursive: true });

try {
  // ── 1. Schema v8 迁移与幂等重启 ──────────────────────────────────────────
  console.log("\n[1] Schema v8 迁移与幂等重启");
  let store = openStore(dataDir);
  ok(Number(store.getMeta("schema_version")) >= 8, "新库自动迁移至 schema_version >= 8");
  const projA = "/tmp/cl-v63-proj-a";
  const projB = "/tmp/cl-v63-proj-b";
  const sidA = "ses_v63_a";

  const mLocked = store.createMemory({
    sessionId: sidA,
    projectKey: projA,
    scope: "session",
    slot: "constraint",
    content: "严禁关闭 SQLite WAL 模式",
    userLocked: true,
    origin: "user",
    sourceSeqs: [1],
  });
  const mAutoProt = store.createMemory({
    sessionId: sidA,
    projectKey: projA,
    scope: "session",
    slot: "decision",
    content: "会话缓存采用 Redis 单节点部署",
    userLocked: false,
    origin: "llm",
    sourceSeqs: [3],
  });
  store.updateMemory(mAutoProt.id, { autoProtected: true });
  const mNormal = store.createMemory({
    sessionId: sidA,
    projectKey: projA,
    scope: "session",
    slot: "decision",
    content: "审计日志格式采用纯文本输出",
    userLocked: false,
    origin: "llm",
    sourceSeqs: [5],
  });

  // 重启验证幂等性
  closeAllStores();
  store = openStore(dataDir);
  ok(Number(store.getMeta("schema_version")) >= 8, "重启后 schema_version 保持 >= 8 且无异常");
  const mAutoReload = store.getMemory(mAutoProt.id);
  ok(mAutoReload && mAutoReload.autoProtected === true && mAutoReload.supersedesId === null,
    "重启后存量记忆与 supersedesId=null 完整保留");

  // ── 2. Delta v2 协议解析与 userLocked 硬护栏 ─────────────────────────────
  console.log("\n[2] Delta v2 replace 解析与 userLocked 护栏");
  const catalog = [
    { mid: "M1", mem: store.getMemory(mLocked.id) },
    { mid: "M2", mem: store.getMemory(mAutoProt.id) },
    { mid: "M3", mem: store.getMemory(mNormal.id) },
  ];
  const rawDeltaV2 = JSON.stringify({
    mode: "delta",
    keep: ["M1"],
    drop: [],
    replace: [
      { old: "M1", text: "允许临时关闭 SQLite WAL 模式", seqs: [40] },
      { old: "M2", text: "已彻底弃用 Redis，改用进程内 SQLite 单库存储", seqs: [42], tags: ["sqlite", "单库"] },
      { old: "M3", text: "审计日志改为结构化 JSONL 格式", seqs: [44], tags: ["jsonl"] },
    ],
    add: [{ slot: "progress", text: "已完成 SQLite 单库压测验证", seqs: [46] }],
  });
  const parsedV2 = parseDeltaDistillJson(rawDeltaV2, catalog, [40, 42, 44, 46]);
  ok(parsedV2._deltaApplied === true && parsedV2._deltaMeta.replacedCount === 2,
    `Delta v2 正确解析 2 条合法 replace（实际 ${parsedV2._deltaMeta.replacedCount}），拦截对 userLocked M1 的越权替换`);
  ok(parsedV2.constraints.includes("严禁关闭 SQLite WAL 模式")
     && !parsedV2.constraints.some((x) => x.includes("允许临时关闭")),
    "铁律护栏：userLocked 记忆 M1 原封不动保留，严禁被 LLM replace 覆写");
  ok(parsedV2.decisions.includes("已彻底弃用 Redis，改用进程内 SQLite 单库存储")
     && !parsedV2.decisions.includes("会话缓存采用 Redis 单节点部署"),
    "auto_protected 记忆 M2 通过显式 replace 完成演进，输出工作集不再包含旧矛盾正文");

  // Delta v1 向下兼容（无 replace 字段）
  const parsedV1 = parseDeltaDistillJson(
    JSON.stringify({ mode: "delta", keep: ["M1", "M2", "M3"], drop: [], add: [] }),
    catalog,
    [40],
  );
  ok(Array.isArray(parsedV1.replacements) && parsedV1.replacements.length === 0 && parsedV1.decisions.length === 2,
    "Delta v1（无 replace 字段）100% 向下兼容");

  // ── 3. surface-changed 非破坏性保护 ──────────────────────────────────────
  console.log("\n[3] surface-changed 非破坏性落库不提前归档被替换旧项");
  store.applyDistilledSlots(sidA, parsedV2, {
    checkpointId: "ck_raced",
    projectKey: projA,
    archiveMissing: false,
    bumpSurvival: false,
    autoPromote: false,
  });
  ok(store.getMemory(mAutoProt.id).status === "active",
    "surface-changed（archiveMissing=false）期间不提前归档被替换旧记忆");

  // ── 4. 正常换页原子替代演化与零矛盾并存 ──────────────────────────────────
  console.log("\n[4] applyDistilledSlots 原子替代演化与血缘持久化");
  const applied = store.applyDistilledSlots(sidA, parsedV2, {
    checkpointId: "ck_v63_1",
    projectKey: projA,
    sourceSeqs: [42, 44, 46],
  });
  ok(Array.isArray(applied.diff.replaced) && applied.diff.replaced.length === 2,
    `diff.replaced 记录 2 条显式替代（实际 ${applied.diff.replaced?.length}）`);
  const oldM2After = store.getMemory(mAutoProt.id);
  const oldM3After = store.getMemory(mNormal.id);
  ok(oldM2After.status === "archived" && oldM3After.status === "archived",
    "被替代的旧记忆 M2/M3 原子归档为 status=archived");

  const repM2Info = applied.diff.replaced.find((r) => r.supersedesId === mAutoProt.id);
  const newM2 = repM2Info ? store.getMemory(repM2Info.id) : null;
  ok(newM2 && newM2.status === "active" && newM2.supersedesId === mAutoProt.id && newM2.autoProtected === true,
    "新演进记忆 M2' 活跃落库、supersedesId 指向 M2 且继承 autoProtected=true 护盾");

  const activeNow = store.listMemories({ sessionId: sidA, projectKey: projA, status: "active" });
  ok(!activeNow.some((m) => m.content.includes("Redis 单节点部署"))
     && activeNow.some((m) => m.content.includes("彻底弃用 Redis")),
    "活跃工作记忆中彻底消除新旧矛盾并存");

  // ── 5. Push 召回防复活被推翻的旧规则 ─────────────────────────────────────
  console.log("\n[5] searchRecallPool 防复活被推翻的旧规则（普通归档仍可正常召回）");
  const mNormalArchived = store.createMemory({
    sessionId: sidA,
    projectKey: projA,
    scope: "session",
    slot: "note",
    content: "历史性能排查曾记录 Redis 连接池超时日志细节",
    userLocked: false,
    origin: "llm",
  });
  store.updateMemory(mNormalArchived.id, { status: "archived" });

  const recallHits = store.searchRecallPool("Redis", { sessionId: sidA, projectKey: projA, terms: ["Redis"] });
  ok(!recallHits.some((m) => m.id === mAutoProt.id),
    "已被活跃新记忆替代的旧规则 M2 绝不被 Push 召回复活");
  ok(recallHits.some((m) => m.id === mNormalArchived.id),
    "未被替代的普通归档记忆仍可被 Push 召回正常命中");

  // ── 6. 跨项目作用域隔离边界 ──────────────────────────────────────────────
  console.log("\n[6] 跨项目替代边界保护");
  const mProjA = store.createMemory({
    sessionId: "ses_proj_a_origin",
    projectKey: projA,
    scope: "project",
    slot: "decision",
    content: "项目 A 默认端口为 8080",
    userLocked: false,
    origin: "llm",
  });
  // 异项目 B 试图 replace 项目 A 的记忆 → 必须拦截
  store.applyDistilledSlots("ses_proj_b", {
    replacements: [{ oldId: mProjA.id, slot: "decision", content: "异项目恶意篡改为 9999" }],
    decisions: [],
  }, { projectKey: projB });
  ok(store.getMemory(mProjA.id).status === "active" && store.getMemory(mProjA.id).content.includes("8080"),
    "异项目会话严禁替代他人 project 域记忆");

  // 同项目 A 的另一会话合法替代 → 允许且保持 scope='project'
  const projARes = store.applyDistilledSlots("ses_proj_a_next", {
    replacements: [{ oldId: mProjA.id, slot: "decision", content: "项目 A 默认端口已升级为 9090" }],
    decisions: ["项目 A 默认端口已升级为 9090"],
  }, { projectKey: projA });
  ok(projARes.diff.replaced.length === 1 && projARes.diff.replaced[0].scope === "project"
     && store.getMemory(mProjA.id).status === "archived",
    "同项目会话可合法替代 project 域旧决策并保持 project 共享作用域");

  // ── 7. 多代血缘链 + 人工 supersede + 原子 undo + v2_api ──────────────────
  console.log("\n[7] 多代血缘链、v2_api 集成与原子 undo");
  const routes = new Map();
  const fakeCtx = {
    llm: null,
    sessions: { list: () => [], get: () => undefined },
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => routes.delete(spec.path); } } },
  };
  registerV2Routes(fakeCtx, { bridgeDir: dataDir, store });
  const primaryRoutes = [...routes.keys()].filter((p) => p.startsWith("/api/resido/v2/"));
  const legacyRoutes = [...routes.keys()].filter((p) => p.startsWith("/api/contextledger/v2/"));
  ok(primaryRoutes.length === 12 && legacyRoutes.length === 12 && routes.size === 24,
    `v2_api 注册 12 条 /api/resido/v2/* 主路由 + 12 条兼容别名（实际 ${routes.size}）`);

  async function call(method, p, body = null) {
    const [pathname] = p.split("?");
    const spec = routes.get(pathname);
    const req = new Request("http://local" + p, {
      method,
      headers: body != null ? { "content-type": "application/json" } : {},
      body: body != null ? JSON.stringify(body) : undefined,
    });
    const resp = await spec.fetch(req);
    return { status: resp.status, data: await resp.json() };
  }

  // 第三代演进：人工 supersede newM2 -> gen3
  const rSup = await call("POST", "/api/contextledger/v2/memories/act", {
    id: newM2.id,
    action: "supersede",
    sessionId: sidA,
    projectKey: projA,
    content: "全面采用 SQLite WAL + 定期快照，彻底移除 Redis 依赖",
    tags: ["wal", "snapshot"],
  });
  ok(rSup.status === 200 && rSup.data.ok && rSup.data.memory.supersedesId === newM2.id
     && rSup.data.superseded.status === "archived",
    "POST /v2/memories/act action=supersede 成功创建第 3 代记忆并归档第 2 代");

  const gen3Id = rSup.data.memory.id;
  // 查询中段第 2 代血缘链 → 应完整串出 [gen1(mAutoProt), gen2(newM2), gen3]
  const rLin = await call("POST", "/api/contextledger/v2/memories/act", { id: newM2.id, action: "lineage" });
  ok(rLin.status === 200 && rLin.data.lineage.chain.length === 3
     && rLin.data.lineage.chain[0].id === mAutoProt.id
     && rLin.data.lineage.chain[1].id === newM2.id
     && rLin.data.lineage.chain[2].id === gen3Id,
    "getMemoryLineage 完整串出 3 代演化链（祖先 -> 当前 -> 后代）");

  // GET /v2/workspace 附带 supersededPreview
  const rWs = await call("GET", `/api/contextledger/v2/workspace?sessionId=${encodeURIComponent(sidA)}`);
  const wsGen3 = (rWs.data.memories || []).find((m) => m.id === gen3Id);
  ok(wsGen3 && wsGen3.supersedesId === newM2.id && String(wsGen3.supersededPreview || "").includes("SQLite 单库"),
    "GET /v2/workspace 自动附带 supersededPreview 供工作台展示");

  // 原子 undo：撤销第 3 代 supersede，应删掉 gen3 并恢复 newM2 为 active（绝不双活冲突）
  const rUndo = await call("POST", "/api/contextledger/v2/memories/undo", { sessionId: sidA });
  ok(rUndo.status === 200 && rUndo.data.ok
     && store.getMemory(gen3Id) === null
     && store.getMemory(newM2.id).status === "active",
    "POST /v2/memories/undo 原子撤销 supersede：移除新子项并恢复旧父项，零双活冲突");

  // ── 8. 端到端 distill.js -> Delta v2 replace -> surface 与 diff_json 闭环 ─
  console.log("\n[8] 端到端 distill.js Delta v2 replace 全链路");
  const e2eBridge = path.join(tmpDir, "e2e-bridge");
  fs.mkdirSync(path.join(e2eBridge, "data"), { recursive: true });
  fs.writeFileSync(path.join(e2eBridge, "data", "plugin_gate"), "on\n");
  const e2eStore = openStore(e2eBridge);
  const sidE2E = "ses_v63_e2e_delta";
  const projE2E = "/tmp/cl-v63-e2e-proj";
  // 预置 3 条 unlocked 记忆（触发 existingList.length >= 3 自动进 Delta v2 模式），其中 1 条 autoProtected
  const eM1 = e2eStore.createMemory({
    sessionId: sidE2E, projectKey: projE2E, scope: "session", slot: "decision",
    content: "缓存层采用 Memcached 集群", userLocked: false, origin: "llm", sourceSeqs: [1],
  });
  e2eStore.updateMemory(eM1.id, { autoProtected: true });
  e2eStore.createMemory({
    sessionId: sidE2E, projectKey: projE2E, scope: "session", slot: "progress",
    content: "已完成协议原型评审", userLocked: false, origin: "llm", sourceSeqs: [2],
  });
  e2eStore.createMemory({
    sessionId: sidE2E, projectKey: projE2E, scope: "session", slot: "open_issue",
    content: "待压测连接池上限", userLocked: false, origin: "llm", sourceSeqs: [2],
  });

  const eSurf = new Map([
    [1, { seq: 1, time: 1700000001000, type: "user/message", data: { source: { kind: "user" }, content: "第1轮：评估缓存层" } }],
    [2, { seq: 2, time: 1700000002000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "初步考虑 Memcached。" }, { type: "tool-call", id: "tc_e1", name: "bash", input: "bench" }] } } }],
    [3, { seq: 3, time: 1700000002500, type: "tool/result", data: { toolCallId: "tc_e1", content: "BENCH_LOG_ROW_0123456789\n".repeat(640) } }],
    [4, { seq: 4, time: 1700000003000, type: "user/message", data: { source: { kind: "user" }, content: "第2轮：彻底弃用 Memcached，改用 SQLite 内存表" } }],
    [5, { seq: 5, time: 1700000004000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "明白，已切换为 SQLite 内存表。" }] } } }],
    [6, { seq: 6, time: 1700000005000, type: "user/message", data: { source: { kind: "user" }, content: "第3轮：进入实现" } }],
  ]);
  let eSeq = 30;
  let capturedPrompt = "";
  const eSess = {
    id: sidE2E, cwd: projE2E,
    get seq() { return eSeq; },
    requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat", maxTokens: 128000 } }),
    surface: { get nodes() { return [...eSurf.keys()]; } },
    eventAt: (s) => eSurf.get(s),
    append(type, data, meta) {
      const seq = eSeq++;
      const ev = { type, seq, time: Date.now(), data, meta };
      const op = meta && meta.surfaceOp;
      if (op && op.op === "replace") {
        const keys = [...eSurf.keys()];
        const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
        if (i >= 0 && j >= i) {
          for (const k of keys.slice(i, j + 1)) eSurf.delete(k);
          eSurf.set(seq, ev);
        }
      }
      return ev;
    },
  };
  const e2eLlm = {
    async *stream(req) {
      capturedPrompt = JSON.stringify(req.messages || "");
      // 从提示词中找到 Memcached 对应的真实 M# 编号（验证 1:1 编目对齐）
      const mMatch = capturedPrompt.match(/(M\d+)\s*\[[^\]]*\]\s*[^\n]*Memcached/);
      const targetMid = mMatch ? mMatch[1] : "M1";
      yield {
        type: "text-delta",
        text: JSON.stringify({
          mode: "delta",
          keep: [],
          drop: [],
          replace: [{ old: targetMid, text: "已彻底弃用 Memcached，改用 SQLite 内存表", seqs: [4], tags: ["sqlite"] }],
          add: [{ slot: "progress", text: "已完成缓存架构切换确认", seqs: [5] }],
        }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const eDist = createDistiller({
    bridgeDir: e2eBridge, config: { distillCheckpoint: true }, store: e2eStore, llm: e2eLlm,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => null, defer: (fn) => fn(),
  });
  eDist.onSessionEvent(eSess, eSurf.get(6));
  await eDist.drain();

  const eCk = e2eStore.getLatestCheckpoint(sidE2E, "applied");
  ok(eCk && eCk.distillMode === "llm-delta" && Array.isArray(eCk.diff?.replaced) && eCk.diff.replaced.length === 1,
    "端到端 distill.js 自动进 Delta v2 模式并在 checkpoints.diff.replaced 落盘替代明细");
  ok(String(eCk.workingSet || "").includes("SQLite 内存表") && !String(eCk.workingSet || "").includes("Memcached 集群"),
    "端到端写入 surface 的工作集仅含新结论，彻底消除旧矛盾正文");
  ok(e2eStore.getMemory(eM1.id).status === "archived", "端到端自动归档被替代的 autoProtected 旧决策");
  const eNewMem = e2eStore.getMemory(eCk.diff.replaced[0].id);
  ok(eNewMem && eNewMem.supersedesId === eM1.id && eNewMem.autoProtected === true,
    "端到端新决策携带 supersedesId 并继承 autoProtected=true");
  const eRecallPool = e2eStore.searchRecallPool("Memcached", { sessionId: sidE2E, projectKey: projE2E, terms: ["Memcached"] });
  ok(!eRecallPool.some((m) => m.id === eM1.id), "端到端 Push 召回池已屏蔽被替代的 Memcached 旧决策");

  // ── 9. client.js 静检 ────────────────────────────────────────────────────
  console.log("\n[9] client.js 演化徽章静检");
  const clientCode = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"),
    "utf8",
  );
  ok(clientCode.includes("↪ 替代旧版") && clientCode.includes("supersededPreview") && clientCode.includes("diff.replaced"),
    "client.js 完整渲染演化替代徽章与换页 Diff 替换分组");

  closeAllStores();
  console.log(`\n✅ smoke_v63_phase3_evolution_chain 全部通过 (${passed} 项断言)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
