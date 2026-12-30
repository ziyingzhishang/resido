/** smoke_v54_iter9_autoprotect_cold.mjs — Iter 9 全链路验收测试：
 *  1. 9A Schema v6 无损迁移 + 硬约束即时 auto_protected=1 + 跨 2 轮自动保护 + 跨 3 轮自动晋升 scope='project'（且不重复插回 session）
 *  2. 9A workset.js Tier 0b 预算豁免：400 tok 极紧预算帽下，普通进度/证据被裁剪，autoProtected 约束仍 100% 保留
 *  3. 9A gate.js 判据①零干预护栏：换页前不误报；换页后缺失 autoProtected 约束必报 constitution-missing，包含则 optimal
 *  4. 9B cold_sessions.js：零解压发现未接管历史冷会话、排除活跃/已入库会话、只读 dryRun 预览与 apply 导入（原文件一字未改 + 二次去重）
 *  5. 9B v2_api.js：GET /v2/sessions 返回 coldSessions、POST /v2/actions { action: "adopt-cold" } 导入、POST /v2/memories/act { action: "unprotect" }
 *  6. 9C core/tools.js：v2 模式下 ledger_report / ledger_ingest / ledger_workset 100% 纯 Node + SQLite（零 cl.py 依赖）
 *  7. client.js 静检：包含 🛡️ 自动保护、unprotect、adopt-cold 与既有历史冷会话按需导入卡片
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore, closeAllStores, looksLikeHardConstraint } from "../lib/store.js";
import { renderWorkingSet } from "../lib/workset.js";
import { createGate } from "../lib/gate.js";
import { discoverColdSessions, adoptColdSessionFile } from "../lib/cold_sessions.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { registerTools } from "../core/tools.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v54-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "gate_switch"), "check\n");
fs.writeFileSync(path.join(dataDir, "engine_v2"), "on\n");

const store = openStore(bridge);

// =========================================================================
// 1. 9A: Schema v6 + 自动保护 + 跨 3 轮自动晋升 project 域
// =========================================================================
console.log("\n[1] Schema v6 自动保护与跨轮自动晋升 scope=project");
{
  const st = store.stats();
  ok(st.schemaVersion >= 6, `SQLite 已自动升级至 Schema v6+（实测 v${st.schemaVersion}）`);
  ok(looksLikeHardConstraint("严禁在生产环境使用 DROP TABLE 删除数据") === true, "硬约束启发式准确识别「严禁」");
  ok(looksLikeHardConstraint("今天天气不错") === false, "普通陈述不误判为硬约束");

  const sid = "session-iter9-auto";
  const projKey = "/tmp/iter9-proj";
  // 第 1 次蒸馏：1 条硬约束 + 1 条普通决策 + 1 条硬约束决策 + 1 条临时进度
  store.applyDistilledSlots(sid, {
    constraints: ["严禁直接修改用户原始会话日志文件"],
    decisions: [
      "统一采用 WAL 模式并开启自动 checkpoint",
      "架构决策：严禁在生产主线程调用同步 IO",
    ],
    progress: ["完成第一阶段验证"],
  }, { projectKey: projKey });
  let mems = store.listMemories({ sessionId: sid, projectKey: projKey, status: "active", includeShared: true });
  const c1 = mems.find((m) => m.slot === "constraint");
  const d1 = mems.find((m) => m.slot === "decision" && m.content.includes("WAL 模式"));
  const dh1 = mems.find((m) => m.slot === "decision" && m.content.includes("同步 IO"));
  const p1 = mems.find((m) => m.slot === "progress");
  ok(c1 && c1.autoProtected === true && c1.survivalCount === 1 && c1.scope === "session",
    `第 1 轮：硬约束即时获得 autoProtected=true (survival=${c1 && c1.survivalCount}, scope=${c1 && c1.scope})`);
  ok(d1 && d1.autoProtected === false && d1.survivalCount === 1,
    `第 1 轮：普通决策暂未自动保护 (autoProtected=${d1 && d1.autoProtected}, survival=${d1 && d1.survivalCount})`);
  ok(dh1 && dh1.autoProtected === false && dh1.survivalCount === 1,
    `第 1 轮：硬约束决策暂未自动保护 (autoProtected=${dh1 && dh1.autoProtected})`);
  ok(p1 && p1.autoProtected === false, "第 1 轮：临时进度不自动保护");

  // 第 2 次蒸馏：W7-01 收敛——普通决策不再仅凭存活 2 轮就进 Tier-0b；含硬约束语义的决策正常自动保护
  store.applyDistilledSlots(sid, {
    constraints: ["严禁直接修改用户原始会话日志文件"],
    decisions: [
      "统一采用 WAL 模式并开启自动 checkpoint",
      "架构决策：严禁在生产主线程调用同步 IO",
    ],
    progress: ["完成第二阶段测试"],
  }, { projectKey: projKey });
  mems = store.listMemories({ sessionId: sid, projectKey: projKey, status: "active", includeShared: true });
  const c2 = mems.find((m) => m.slot === "constraint");
  const d2 = mems.find((m) => m.slot === "decision" && m.content.includes("WAL 模式"));
  const dh2 = mems.find((m) => m.slot === "decision" && m.content.includes("同步 IO"));
  ok(c2 && c2.survivalCount === 2 && c2.autoProtected === true && c2.scope === "session",
    `第 2 轮：硬约束 survivalCount=2 保持 autoProtected=true`);
  ok(d2 && d2.survivalCount === 2 && d2.autoProtected === false,
    `第 2 轮（W7-01）：普通决策不再膨胀进入 Tier-0b (survival=${d2 && d2.survivalCount}, autoProtected=${d2 && d2.autoProtected})`);
  ok(dh2 && dh2.survivalCount === 2 && dh2.autoProtected === true,
    `第 2 轮（W7-01）：含硬约束语义的决策正常晋升 autoProtected=true`);

  // 第 3 次蒸馏（同一单会话）：选项 A 止血——单会话内即使存活 3 轮也不得自动晋升 scope='project'
  const res3 = store.applyDistilledSlots(sid, {
    constraints: ["严禁直接修改用户原始会话日志文件"],
    decisions: [
      "统一采用 WAL 模式并开启自动 checkpoint",
      "架构决策：严禁在生产主线程调用同步 IO",
    ],
    progress: ["进入第三阶段"],
  }, { projectKey: projKey });
  mems = store.listMemories({ sessionId: sid, projectKey: projKey, status: "active", includeShared: true });
  const c3 = mems.find((m) => m.slot === "constraint");
  ok(c3 && c3.survivalCount === 3 && c3.scope === "session" && c3.autoProtected === true,
    `第 3 轮（选项 A）：单会话硬约束保持 scope='session' 不擅自污染项目域 (survival=${c3 && c3.survivalCount}, scope=${c3 && c3.scope})`);
  ok(Array.isArray(res3.diff && res3.diff.promoted) && res3.diff.promoted.length === 0,
    `第 3 轮（选项 A）：单会话 diff.promoted 为空（count=${res3.diff && res3.diff.promoted && res3.diff.promoted.length}）`);

  // 第 4 次蒸馏（同项目第 2 个独立兄弟会话 sid2）：跨 ≥2 独立会话共现后正常自动晋升 scope='project'
  const sid2 = "session-iter9-sibling";
  const res4 = store.applyDistilledSlots(sid2, {
    constraints: ["严禁直接修改用户原始会话日志文件"],
    progress: ["兄弟会话启动"],
  }, { projectKey: projKey });
  ok(Array.isArray(res4.diff && res4.diff.promoted) && res4.diff.promoted.length === 1,
    `跨会话共现：兄弟会话 diff.promoted 精确记录自动晋升事件（count=${res4.diff && res4.diff.promoted && res4.diff.promoted.length}）`);
  const sid2Constraints = store.listMemories({ sessionId: sid2, projectKey: projKey, status: "active", includeShared: true })
    .filter((m) => m.slot === "constraint");
  ok(sid2Constraints.length === 1 && sid2Constraints[0].scope === "project",
    `兄弟会话跨会话共现自动晋升 scope='project'（count=${sid2Constraints.length}, scope=${sid2Constraints[0] && sid2Constraints[0].scope}）`);

  // 第 5 次蒸馏（同项目第 3 个独立兄弟会话 sid3）：已晋升为 project 域后零重复插入
  const sid3 = "session-iter9-sibling-3";
  store.applyDistilledSlots(sid3, {
    constraints: ["严禁直接修改用户原始会话日志文件"],
    progress: ["第三会话启动"],
  }, { projectKey: projKey });
  const sid3Constraints = store.listMemories({ sessionId: sid3, projectKey: projKey, status: "active", includeShared: true })
    .filter((m) => m.slot === "constraint");
  ok(sid3Constraints.length === 1 && sid3Constraints[0].scope === "project",
    `第三会话自动共享已晋升的 project 约束且零重复插入（count=${sid3Constraints.length}）`);
}

// =========================================================================
// 2. 9A: workset.js Tier 0b 预算豁免（400 tok 紧帽下绝不裁剪 autoProtected）
// =========================================================================
console.log("\n[2] workset.js Tier 0b 预算豁免");
{
  const bigMems = [
    {
      id: "m-auto-1", status: "active", slot: "constraint", scope: "session", userLocked: false, autoProtected: true,
      content: "严禁跳过数据库事务回滚校验（自动保护约束A）", updatedAt: 100,
    },
    {
      id: "m-auto-2", status: "active", slot: "decision", scope: "project", userLocked: false, autoProtected: true,
      content: "核心调度层必须保持无状态纯函数（自动保护决策B）", updatedAt: 101,
    },
  ];
  for (let i = 0; i < 18; i++) {
    bigMems.push({
      id: `m-prog-${i}`, status: "active", slot: "progress", scope: "session", userLocked: false, autoProtected: false,
      content: `普通进度条目_${i}: ` + "测试详述内容".repeat(25), updatedAt: 200 + i,
    });
  }
  const ws = renderWorkingSet({ memories: bigMems, maxTokens: 400 });
  ok(ws.text.includes("严禁跳过数据库事务回滚校验"), "400 tok 紧帽下 autoProtected 约束 A 100% 豁免保留");
  ok(ws.text.includes("核心调度层必须保持无状态纯函数"), "400 tok 紧帽下 autoProtected 决策 B 100% 豁免保留");
  ok(ws.droppedCount > 0, `普通低优进度被正常裁剪以守预算（dropped=${ws.droppedCount}, tok=${ws.tokens}）`);
}

// =========================================================================
// 3. 9A: gate.js 判据①零干预护栏（保护 autoProtected，新会话免误报）
// =========================================================================
console.log("\n[3] gate.js 判据①零干预护栏");
{
  const sidGate = "session-iter9-gate";
  const created = store.createMemory({
    sessionId: sidGate, scope: "session", slot: "constraint",
    content: "绝对禁止在渲染循环中同步读盘", userLocked: false, origin: "llm",
  });
  store.updateMemory(created.id, { autoProtected: true, recordLog: false });

  const gate = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => path.join(tmp, "dummy.jsonl.zstd"),
  });

  // 场景 A：无换页的新会话 → 不误报
  const gNew = gate.runChecks({
    turn: 1, step: 1,
    agent: { session: { id: sidGate, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [{ role: "user", content: [{ type: "text", text: "开始新任务" }] }],
  });
  ok(gNew.verdict === "optimal", `换页前新会话 Gate 判据①免误报（verdict=${gNew.verdict}）`);

  // 场景 B：有换页记录但工作集遗漏了 autoProtected 约束 → 必报 constitution-missing！
  store.recordCheckpoint({
    id: "cp-gate-test", sessionId: sidGate, triggerSource: "snr", distillMode: "llm", status: "applied",
    beforeTokens: 20000, afterTokens: 1200,
  });
  const gMiss = gate.runChecks({
    turn: 4, step: 2,
    agent: { session: { id: sidGate, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [{ role: "user", content: [{ type: "text", text: "<compacted-summary>\n〔当前目标〕\n  - 继续优化\n</compacted-summary>" }] }],
  });
  ok(gMiss.verdict === "suboptimal" && gMiss.reasons.some((r) => String(r).startsWith("constitution-missing")),
    `换页后遗漏 autoProtected 约束被 Gate 判据①精准拦截（reasons=${JSON.stringify(gMiss.reasons)}）`);
  ok(gMiss.readings && gMiss.readings.constitutionAutoProtected >= 1,
    `Gate 读数记录 constitutionAutoProtected=${gMiss.readings && gMiss.readings.constitutionAutoProtected}`);

  // 场景 C：工作集完整携带本会话 + 跨会话 project 共享的 autoProtected 约束 → optimal
  const gHit = gate.runChecks({
    turn: 5, step: 1,
    agent: { session: { id: sidGate, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [{
      role: "user",
      content: [{
        type: "text",
        text: "<compacted-summary>\n〔生效约束〕\n  - 绝对禁止在渲染循环中同步读盘\n  - 严禁直接修改用户原始会话日志文件\n</compacted-summary>",
      }],
    }],
  });
  ok(gHit.verdict === "optimal", `工作集携带本会话与项目共享 autoProtected 约束后 Gate 放行（verdict=${gHit.verdict}, reasons=${JSON.stringify(gHit.reasons)}）`);
}

// =========================================================================
// 4. 9B: cold_sessions.js 零解压发现 + 只读按需精选导入 + 二次去重
// =========================================================================
console.log("\n[4] cold_sessions.js 发现与只读按需导入");
const coldRoot = path.join(tmp, "dsh-sessions");
const coldSid = "session-cold-legacy-01";
const coldSid2 = "session-cold-api-02";
const liveSid = "session-live-exclude";
const coldFile = path.join(coldRoot, "ws-alpha", coldSid, "session.v4.jsonl.zstd");
const coldFile2 = path.join(coldRoot, "ws-alpha", coldSid2, "session.v4.jsonl.zstd");
const liveFile = path.join(coldRoot, "ws-alpha", liveSid, "session.v4.jsonl.zstd");
{
  for (const fp of [coldFile, coldFile2, liveFile]) {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
  }
  const makeJsonl = (sidName) => [
    JSON.stringify({ seq: 1, type: "user/message", data: { source: { kind: "user" }, content: `目标：重构 ${sidName} 模块。请严格遵守：严禁修改对外公共 HTTP 协议字段。` } }),
    JSON.stringify({ seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "收到，决定采用增量兼容迁移方案以保障零停机。" }] } } }),
    JSON.stringify({ seq: 3, type: "user/message", data: { source: { kind: "user" }, content: "另外必须确保所有数据库写操作都在事务内完成，不要落临时文件到源码目录。" } }),
    JSON.stringify({ seq: 4, type: "tool/result", data: { message: { content: [{ type: "text", text: "ok".repeat(200) }] } } }),
    JSON.stringify({ seq: 5, type: "user/message", data: { source: { kind: "compact-checkpoint" }, content: "<compacted-summary>\n〔关键决策〕\n- 采用单库 WAL 架构替代旧多文件快照\n</compacted-summary>" } }),
  ].join("\n") + "\n";

  const makeJsonl2 = () => [
    JSON.stringify({ seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "目标：网关熔断器重构。严禁对健康检查端点 /healthz 施加限流策略。" } }),
    JSON.stringify({ seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "好的，决定使用令牌桶算法配合滑动窗口统计。" }] } } }),
    JSON.stringify({ seq: 3, type: "user/message", data: { source: { kind: "user" }, content: "必须保证外部回调超时阈值不得超过 3000ms。" } }),
    JSON.stringify({ seq: 4, type: "tool/result", data: { message: { content: [{ type: "text", text: "ok".repeat(200) }] } } }),
  ].join("\n") + "\n";

  // 这里用纯 JSONL 写到 .jsonl.zstd（readColdSessionDigest 支持自动识别或用普通 .jsonl，我们用真 .jsonl 测试同时把 zstd 路径也覆盖）
  const plainColdFile = path.join(coldRoot, "ws-alpha", coldSid, "session.v4.jsonl");
  const rawBody = makeJsonl("billing");
  fs.writeFileSync(plainColdFile, rawBody);
  // 对 .zstd 文件写一份大于 256B 的合法 JSONL（readColdSessionDigest 对纯文本先尝试 zstd 再或 .jsonl），
  // 为确保兼容真实 zstd，若有系统 zstd 则真压缩生成！
  const { spawnSync } = await import("node:child_process");
  const zstdBin = fs.existsSync("/opt/homebrew/bin/zstd") ? "/opt/homebrew/bin/zstd" : "zstd";
  const z1 = spawnSync(zstdBin, ["-q", "-f", plainColdFile, "-o", coldFile]);
  if (z1.status === 0) {
    fs.unlinkSync(plainColdFile);
    const plain2 = path.join(coldRoot, "ws-alpha", coldSid2, "session.v4.jsonl");
    fs.writeFileSync(plain2, makeJsonl2());
    spawnSync(zstdBin, ["-q", "-f", plain2, "-o", coldFile2]);
    fs.unlinkSync(plain2);
    const plain3 = path.join(coldRoot, "ws-alpha", liveSid, "session.v4.jsonl");
    fs.writeFileSync(plain3, makeJsonl("live"));
    spawnSync(zstdBin, ["-q", "-f", plain3, "-o", liveFile]);
    fs.unlinkSync(plain3);
  } else {
    // 无 zstd 环境回退（仅作为兼容保护）
    fs.writeFileSync(coldFile, rawBody);
    fs.writeFileSync(coldFile2, makeJsonl2());
    fs.writeFileSync(liveFile, makeJsonl("live"));
  }

  const origBuf = fs.readFileSync(coldFile);
  const discovered = discoverColdSessions({
    sessionsRoot: coldRoot,
    store,
    liveSessionIds: [liveSid],
    readSessionTitle: (id) => (id === coldSid ? "历史账单重构会话" : ""),
    limit: 10,
  });
  ok(discovered.length === 2, `零解压发现 2 个未接管冷会话，自动排除活跃会话 liveSid（found=${discovered.length}）`);
  ok(discovered.some((d) => d.sessionId === coldSid && d.title === "历史账单重构会话"),
    "发现结果携带会话标题与体积元信息");

  // dryRun 预览（不落库）
  const preview = await adoptColdSessionFile({
    filePath: coldFile,
    store,
    bridgeDir: bridge,
    dryRun: true,
  });
  ok(preview.ok && preview.dryRun === true && preview.candidates.length >= 2,
    `dryRun 只读预览成功抽出 ${preview.candidates.length} 条高价值候选（mode=${preview.mode}）`);

  // apply 真正导入（promoteProject=true）
  const res1 = await adoptColdSessionFile({
    filePath: coldFile,
    store,
    bridgeDir: bridge,
    promoteProject: true,
    dryRun: false,
  });
  ok(res1.ok && res1.importedCount >= 2 && res1.scope === "project",
    `冷会话精选导入成功（imported=${res1.importedCount}, scope=${res1.scope}, mode=${res1.mode}）`);
  ok(res1.imported.some((m) => m.slot === "constraint" && m.autoProtected === true),
    "导入的硬约束自动获得 autoProtected=true");
  ok(Buffer.compare(origBuf, fs.readFileSync(coldFile)) === 0, "原始 .jsonl.zstd 会话文件只读一字未改");

  // 二次导入同文件：应全部去重跳过
  const res2 = await adoptColdSessionFile({
    filePath: coldFile,
    store,
    bridgeDir: bridge,
    promoteProject: true,
    dryRun: false,
  });
  ok(res2.ok && res2.importedCount === 0 && res2.skippedDup >= 2,
    `二次重复导入全量去重跳过（imported=${res2.importedCount}, skippedDup=${res2.skippedDup}）`);

  // 再次发现：已导入的 coldSid 应从冷会话列表中自动消失，只剩 coldSid2
  const discoveredAfter = discoverColdSessions({
    sessionsRoot: coldRoot,
    store,
    liveSessionIds: [liveSid],
    limit: 10,
  });
  ok(discoveredAfter.length === 1 && discoveredAfter[0].sessionId === coldSid2,
    `已导入的冷会话自动移出待导入列表，仅剩 ${discoveredAfter.map((d) => d.sessionId).join(",")}`);
}

// =========================================================================
// 5. 9B: v2_api.js 路由测试（coldSessions / adopt-cold / unprotect）
// =========================================================================
console.log("\n[5] v2_api.js 路由端到端");
{
  const routes = new Map();
  const fakeCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } },
    sessions: { list: () => [] },
    llm: null,
  };
  registerV2Routes(fakeCtx, {
    bridgeDir: bridge,
    config: {},
    store,
    sessionsRoot: coldRoot,
  });

  const sessResp = await routes.get("/api/contextledger/v2/sessions").fetch();
  const sessJson = await sessResp.json();
  ok(sessJson.ok && Array.isArray(sessJson.coldSessions) && sessJson.coldSessions.some((c) => c.sessionId === coldSid2),
    `GET /v2/sessions 返回未接管 coldSessions（count=${sessJson.coldSessions && sessJson.coldSessions.length}）`);

  const adoptResp = await routes.get("/api/contextledger/v2/actions").fetch({
    json: async () => ({ action: "adopt-cold", sessionId: coldSid2, promoteProject: true }),
  });
  const adoptJson = await adoptResp.json();
  ok(adoptJson.ok && adoptJson.importedCount >= 1,
    `POST /v2/actions { action: "adopt-cold" } 成功导入 ${adoptJson.importedCount} 条`);

  const targetMem = adoptJson.imported.find((m) => m.autoProtected) || adoptJson.imported[0];
  if (targetMem && !targetMem.autoProtected) {
    store.updateMemory(targetMem.id, { autoProtected: true, recordLog: false });
  }
  const unprotResp = await routes.get("/api/contextledger/v2/memories/act").fetch({
    json: async () => ({ id: targetMem.id, action: "unprotect" }),
  });
  const unprotJson = await unprotResp.json();
  ok(unprotJson.ok && unprotJson.memory && unprotJson.memory.autoProtected === false,
    `POST /v2/memories/act { action: "unprotect" } 成功解除自动保护`);
}

// =========================================================================
// 6. 9C: core/tools.js 纯 SQLite（无 cl.py 存在时全 7 工具零 Python 跑通）
// =========================================================================
console.log("\n[6] core/tools.js 纯 SQLite 零 Python 执行");
{
  assert.ok(!fs.existsSync(path.join(bridge, "cl.py")), "测试沙箱中不存在 cl.py（硬证零 Python 依赖）");
  const registered = new Map();
  const fakeToolCtx = {
    tools: { register: (t) => { registered.set(t.name, t); return () => {}; } },
    llm: null,
  };
  registerTools(fakeToolCtx, { bridgeDir: bridge, sessionsRoot: coldRoot, toolProfile: "full" });

  const rep = await registered.get("resido_report").execute({ session: "session-iter9-auto" });
  ok(rep && typeof rep.text === "string" && rep.text.includes("engine=v2-sqlite") && rep.text.includes("自动保护"),
    "resido_report 在无 cl.py 下纯 SQLite 输出完整报告");

  const ingDry = await registered.get("resido_ingest").execute({ session: coldFile, apply: false });
  ok(ingDry && typeof ingDry.text === "string" && ingDry.text.includes("冷会话预览") && ingDry.text.includes("dry-run"),
    "resido_ingest (dry-run) 在无 cl.py 下纯 Node 预览冷会话");

  const wsTool = await registered.get("resido_workset").execute({ task: "原始会话日志文件", budget: 300 });
  ok(wsTool && typeof wsTool.text === "string" && wsTool.text.includes("严禁直接修改用户原始会话日志文件") && wsTool.text.includes("[🛡️]"),
    "resido_workset 在无 cl.py 下自动携带 [🛡️] autoProtected 约束");
}

// =========================================================================
// 7. client.js UI 静检
// =========================================================================
console.log("\n[7] client.js UI 静检");
{
  const clientCode = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"),
    "utf8",
  );
  ok(clientCode.includes("🛡️ 自动保护"), "client.js 渲染 🛡️ 自动保护徽章");
  ok(clientCode.includes('"unprotect"'), "client.js 支持一键取消自动保护");
  ok(clientCode.includes('"adopt-cold"') && clientCode.includes("既有历史冷会话按需导入"),
    "client.js 集成既有历史冷会话按需导入卡片");
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nALL PASS (${passed}/${passed} assertions)`);
