/** smoke_v58_iter13_mustkeep_isolation.mjs — Iter 13 未结事项 fail-closed 严格隔离 + 同项目强弱分层 + 1KB projCache 链式反查。
 *
 * 覆盖：
 *   1. 真实 superagent-mode 数据形态（WI 无 cwd 仅 sessionId；AT 仅 workitemId 且关联 WI 已 done）链式反查 cwd；
 *   2. 本会话未结（含父/子代理）→ Tier 0 必保留（status="ok"，入 markers，受 Gate 判据⑥强校验）；
 *   3. 同项目其他会话 project 级未结 → 底部弱参考区（硬帽 ≤3 条、过滤超 14 天陈旧项、status="peer-only"、Gate 判据⑥免误报）；
 *   4. 异项目 / 其他会话 session 级 / 无归属孤儿 / global 全局项 → 默认 fail-closed 彻底屏蔽；
 *   5. 宽目录防穿透（~ 或 / 不得误匹配其下任意子项目）；
 *   6. workset.js 渲染分层 + 紧凑预算下弱参考区绝不抢占本会话记忆；
 *   7. 子代理 buildParentWorksetBlock 仅继承父会话自身未结项（includePeerProject=false）；
 *   8. /v2/workspace API 返回 items / peerItems / filtered 且支持已关闭会话 cwd 反查。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readMustKeep,
  clearMustKeepCache,
  resolveSessionCwdFromProjCache,
  MUSTKEEP_HEADER,
  PEER_MUSTKEEP_HEADER,
} from "../lib/mustkeep.js";
import { renderWorkingSet, prependDeterministicGuards } from "../lib/workset.js";
import { openStore, closeAllStores } from "../lib/store.js";
import { createGate } from "../lib/gate.js";
import { buildParentWorksetBlock } from "../lib/subagent.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  PASS: ${msg}`); }
  else { failed++; console.error(`  FAIL: ${msg}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v58-"));
const bridge = path.join(tmp, "bridge");
const saDir = path.join(tmp, "superagent");
const projCacheDir = path.join(tmp, "projcache");
fs.mkdirSync(path.join(bridge, "data"), { recursive: true });
fs.mkdirSync(saDir, { recursive: true });
fs.mkdirSync(projCacheDir, { recursive: true });

function writeProjCache(sid, cwd) {
  const payload = JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: 1794704582133, cwd, isSeeded: false },
      rows: { title: { val: `title-${sid}` } },
    },
  });
  fs.writeFileSync(path.join(projCacheDir, `${sid}.json`), payload, "utf8");
}

const NOW_MS = Date.parse("2026-12-05T10:00:00.000Z");
const FRESH_TS = "2026-12-04T10:00:00.000Z";
const STALE_TS = "2026-11-10T10:00:00.000Z"; // > 14 days before NOW_MS

writeProjCache("sess-alpha-1", "/work/projects/alpha");
writeProjCache("sess-alpha-2", "/work/projects/alpha");
writeProjCache("sess-beta-1", "/work/projects/beta");
writeProjCache("sess-home-1", os.homedir());

// 真实 superagent-mode 形态：WI 无 cwd，AT 无 sessionId/scope/cwd（仅 workitemId，且关联 WI 可能已 done）
fs.writeFileSync(path.join(saDir, "workitems.json"), JSON.stringify({
  seq: 300,
  items: [
    // 已 done 的 WI，但有未销账 AT 指向它
    { id: "WI-DONE-A1", title: "Alpha已完成单", scope: "project", sessionId: "sess-alpha-1", status: "done", updatedAt: FRESH_TS },
    { id: "WI-DONE-B1", title: "Beta已完成单", scope: "project", sessionId: "sess-beta-1", status: "done", updatedAt: FRESH_TS },
    // Alpha-1 的 4 条 fresh project WI（测 peer 硬帽 ≤3）+ 1 条超 14 天 stale WI + 1 条 session 专属 WI
    { id: "WI-A1-1", title: "Alpha1核心工单1", scope: "project", sessionId: "sess-alpha-1", status: "working", updatedAt: "2026-12-05T09:00:00.000Z" },
    { id: "WI-A1-2", title: "Alpha1核心工单2", scope: "project", sessionId: "sess-alpha-1", status: "assigned", updatedAt: "2026-12-05T08:00:00.000Z" },
    { id: "WI-A1-3", title: "Alpha1核心工单3", scope: "project", sessionId: "sess-alpha-1", status: "open", updatedAt: "2026-12-05T07:00:00.000Z" },
    { id: "WI-A1-4", title: "Alpha1核心工单4", scope: "project", sessionId: "sess-alpha-1", status: "open", updatedAt: "2026-12-05T06:00:00.000Z" },
    { id: "WI-A1-STALE", title: "Alpha1陈旧僵尸单", scope: "project", sessionId: "sess-alpha-1", status: "working", updatedAt: STALE_TS },
    { id: "WI-A1-SESS", title: "Alpha1纯会话私有单", scope: "session", sessionId: "sess-alpha-1", status: "working", updatedAt: FRESH_TS },
    // Alpha-2 自己的 1 条 WI
    { id: "WI-A2-OWN", title: "Alpha2本会话任务", scope: "project", sessionId: "sess-alpha-2", status: "working", updatedAt: FRESH_TS },
    // Beta-1 的 WI（无 cwd，需靠 projCache 反查）
    { id: "WI-B1-1", title: "Beta项目工单", scope: "project", sessionId: "sess-beta-1", status: "working", updatedAt: FRESH_TS },
    // 找不到 cwd 的孤儿 project WI（fail-closed：仅原会话可见，不得污染任何其他会话）
    { id: "WI-ORPHAN", title: "未知路径老会话工单", scope: "project", sessionId: "sess-unknown-old", status: "working", updatedAt: FRESH_TS },
    // Home 目录会话工单（防宽目录穿透到 /work/projects/...）
    { id: "WI-HOME", title: "Home目录宽路径工单", scope: "project", sessionId: "sess-home-1", status: "working", updatedAt: FRESH_TS },
    // Global 全局工单（默认不注入）
    { id: "WI-GLOBAL", title: "全局系统升级待办", scope: "global", sessionId: "sess-alpha-1", status: "open", updatedAt: FRESH_TS },
  ],
}, null, 2));

fs.writeFileSync(path.join(saDir, "attention.json"), JSON.stringify({
  seq: 90,
  items: [
    // 指向已 done 的 WI-DONE-A1（无 sessionId/scope/cwd）
    { id: "AT-A1", kind: "decision", workitemId: "WI-DONE-A1", question: "Alpha1待裁决事项", createdAt: FRESH_TS, resolvedAt: null },
    // 指向已 done 的 WI-DONE-B1
    { id: "AT-B1", kind: "help", workitemId: "WI-DONE-B1", question: "Beta1待协助事项", createdAt: FRESH_TS, resolvedAt: null },
    // 无 workitemId 的孤立全局 AT
    { id: "AT-ORPHAN", kind: "help", workitemId: null, question: "无归属全局提醒", createdAt: FRESH_TS, resolvedAt: null },
  ],
}, null, 2));

try {
  // 1. 1KB projCache 头部反查测试
  console.log("\n[1] 1KB projCache 零解析 cwd 反查");
  clearMustKeepCache();
  ok(resolveSessionCwdFromProjCache("sess-alpha-1", { projCacheDir }) === "/work/projects/alpha",
    "精确提取 sess-alpha-1 的 identity.cwd");
  ok(resolveSessionCwdFromProjCache("sess-beta-1", { projCacheDir }) === "/work/projects/beta",
    "精确提取 sess-beta-1 的 identity.cwd");
  ok(resolveSessionCwdFromProjCache("sess-nonexistent", { projCacheDir }) === "",
    "不存在的会话 fail-soft 返回空串");

  // 2. Beta 项目新会话（无自身 WI，且与 Alpha / Home / Orphan / Global 完全隔离）
  console.log("\n[2] 异项目会话 fail-closed 零污染隔离");
  const mkBetaNew = readMustKeep({
    dir: saDir, sessionId: "sess-beta-new", cwd: "/work/projects/beta",
    projCacheDir, nowMs: NOW_MS,
  });
  ok(mkBetaNew.status === "peer-only" && mkBetaNew.items.length === 0 && mkBetaNew.markers.length === 0,
    "Beta 新会话无本会话 Tier 0 项，status=peer-only 且 markers=[]");
  const betaPeerIds = mkBetaNew.peerItems.map((x) => x.id);
  ok(betaPeerIds.includes("WI-B1-1") && betaPeerIds.includes("AT-B1"),
    "Beta 新会话通过链式反查（含 AT→done WI→projCache）精准看到同项目 Beta 弱参考项");
  ok(!betaPeerIds.some((id) => id.startsWith("WI-A") || id === "AT-A1" || id === "WI-ORPHAN" || id === "WI-HOME" || id === "WI-GLOBAL" || id === "AT-ORPHAN"),
    "Beta 新会话彻底隔离 Alpha / 孤儿 / Home / Global / 无归属 AT（零污染）");
  ok(mkBetaNew.filtered.otherProject >= 6 && mkBetaNew.filtered.otherSession >= 1 && mkBetaNew.filtered.globalOrOrphan >= 2,
    `filtered 审计计数客观准确 (${JSON.stringify(mkBetaNew.filtered)})`);

  // 3. 完全无关的新项目 Gamma（应彻底 out-of-scope）
  console.log("\n[3] 独立项目 Gamma 彻底 out-of-scope（零注入）");
  const mkGamma = readMustKeep({
    dir: saDir, sessionId: "sess-gamma-1", cwd: "/work/projects/gamma",
    projCacheDir, nowMs: NOW_MS,
  });
  ok(mkGamma.status === "out-of-scope" && mkGamma.lines.length === 0 && mkGamma.peerLines.length === 0,
    "独立项目 Gamma status=out-of-scope，lines=0 且 peerLines=0");

  // 4. Alpha-2 同项目并行会话：自己 WI 进 Tier 0，Alpha-1 同项目 WI/AT 降级为 ≤3 条弱参考，超 14 天僵尸单与 session 私有单被过滤
  console.log("\n[4] 同项目强弱分层 + 硬帽 ≤3 条 + 14 天陈旧过滤");
  const mkAlpha2 = readMustKeep({
    dir: saDir, sessionId: "sess-alpha-2", cwd: "/work/projects/alpha",
    projCacheDir, nowMs: NOW_MS,
  });
  ok(mkAlpha2.status === "ok" && mkAlpha2.items.length === 1 && mkAlpha2.items[0].id === "WI-A2-OWN",
    "Alpha-2 Tier 0 仅含本会话 WI-A2-OWN");
  ok(mkAlpha2.markers.length === 1 && mkAlpha2.markers[0] === "[WI-A2-OWN|working]",
    "Gate 校验 markers 仅包含本会话 Tier 0，不含同项目他会话项");
  ok(mkAlpha2.peerShown === 3 && mkAlpha2.peerTotal === 5,
    `同项目弱参考区硬帽 3 条（shown=${mkAlpha2.peerShown}, total=${mkAlpha2.peerTotal}）`);
  ok(!mkAlpha2.peerItems.some((x) => x.id === "WI-A1-STALE" || x.id === "WI-A1-SESS"),
    "同项目弱参考区已过滤超 14 天僵尸单（WI-A1-STALE）与他会话 session 私有单（WI-A1-SESS）");
  ok(mkAlpha2.filtered.stalePeer === 1, "filtered.stalePeer 精准记录 1 条超 14 天旧项");
  ok(mkAlpha2.peerLines.some((l) => l.includes("同项目另有 2 条未结项")),
    "超过 3 条时附带紧凑折叠提示行");

  // 5. 孤儿项对自己原会话仍可见，且子代理通过 parentSessionId 继承父会话 Tier 0
  console.log("\n[5] 孤儿项原会话可见 + 子代理继承父会话 Tier 0");
  const mkOrphanSelf = readMustKeep({
    dir: saDir, sessionId: "sess-unknown-old", cwd: "/some/new/dir",
    projCacheDir, nowMs: NOW_MS,
  });
  ok(mkOrphanSelf.status === "ok" && mkOrphanSelf.markers.includes("[WI-ORPHAN|working]"),
    "缺少 cwd 的历史工单对其原 sessionId 仍可见");
  const mkSubOfA2 = readMustKeep({
    dir: saDir, sessionId: "sess-sub-child", parentSessionId: "sess-alpha-2", cwd: "/work/projects/alpha",
    projCacheDir, nowMs: NOW_MS, includePeerProject: false,
  });
  ok(mkSubOfA2.status === "ok" && mkSubOfA2.markers.includes("[WI-A2-OWN|working]") && mkSubOfA2.peerLines.length === 0,
    "子代理通过 parentSessionId 继承父会话 Tier 0，且 includePeerProject=false 不夹带同项目他会话项");

  // 6. Home 目录下的子目录项目防穿透验证
  console.log("\n[6] 宽目录（os.homedir()）防穿透保护");
  const homeChildDir = path.join(os.homedir(), "sub-proj-xyz");
  const mkHomeChild = readMustKeep({
    dir: saDir, sessionId: "sess-home-child", cwd: homeChildDir,
    projCacheDir, nowMs: NOW_MS,
  });
  ok(!mkHomeChild.peerItems.some((x) => x.id === "WI-HOME"),
    "在 ~ 创建的工单绝不穿透污染 ~/sub-proj-xyz 工作区");

  // 7. workset.js 渲染分层 + 紧预算护栏 + prependDeterministicGuards
  console.log("\n[7] workset.js 强弱分层渲染与预算不抢占护栏");
  const sampleMems = [
    { id: "m1", status: "active", slot: "constraint", scope: "session", content: "生产主线程严禁 execFileSync", userLocked: true, autoProtected: true, updatedAt: NOW_MS },
    { id: "m2", status: "active", slot: "goal", scope: "session", content: "完成 Alpha-2 核心改造任务", userLocked: false, autoProtected: false, updatedAt: NOW_MS },
  ];
  const wsNormal = renderWorkingSet({ mustKeep: mkAlpha2, memories: sampleMems, maxTokens: 2500 });
  const idxTier0 = wsNormal.text.indexOf(MUSTKEEP_HEADER);
  const idxGoal = wsNormal.text.indexOf("〔当前目标〕");
  const idxPeer = wsNormal.text.indexOf(PEER_MUSTKEEP_HEADER);
  ok(idxTier0 === 0 && idxGoal > idxTier0 && idxPeer > idxGoal,
    "工作集顺序严格为：Tier 0 必保留置顶 → 本会话核心记忆 → 末尾同项目弱参考区");
  ok(wsNormal.counts.peerMustKeep === 3, "counts.peerMustKeep 记录准确");

  const wsTight = renderWorkingSet({ mustKeep: mkAlpha2, memories: sampleMems, maxTokens: 90 });
  ok(wsTight.text.includes("WI-A2-OWN") && !wsTight.text.includes(PEER_MUSTKEEP_HEADER),
    "极紧预算（90 tok）下保留本会话 Tier 0，弱参考区主动让位不抢占核心记忆");

  const guarded = prependDeterministicGuards("官方压缩正文内容", { mustKeep: mkAlpha2, memories: sampleMems });
  ok(guarded.startsWith(MUSTKEEP_HEADER) && guarded.includes(PEER_MUSTKEEP_HEADER)
    && guarded.indexOf(PEER_MUSTKEEP_HEADER) > guarded.indexOf("官方压缩正文内容"),
    "prependDeterministicGuards 置顶 Tier 0 必保留、末尾附带同项目弱参考区");

  // 8. Gate 判据⑥对 peer-only 会话零误报，对本会话缺失 Tier 0 依然强拦截
  console.log("\n[8] Gate 判据⑥精确边界（peer-only 软跳过 vs 本会话必保留强拦截）");
  const store = openStore(bridge);
  store.recordCheckpoint({
    sessionId: "sess-beta-new", status: "applied", distillMode: "llm-delta",
    beforeTokens: 20000, afterTokens: 500, workingSet: "〔当前目标〕\n  - Beta 新任务",
  });
  const gatePeerOnly = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => mkBetaNew,
    sessionFileFn: () => null,
  });
  const gPeer = gatePeerOnly.runChecks({
    turn: 2, step: 1,
    agent: { session: { id: "sess-beta-new", header: { cwd: "/work/projects/beta" }, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [
      { role: "user", content: [{ type: "text", text: "<compacted-summary>〔当前目标〕\n  - Beta 新任务</compacted-summary>" }] },
      { role: "user", content: [{ type: "text", text: "继续完成 Beta 路由" }] },
    ],
  });
  ok(gPeer.criteria.mustKeep === true && gPeer.skips.includes("mustkeep:peer-only"),
    `peer-only 会话 Gate 判据⑥通过且记 skip:mustkeep:peer-only（skips=${JSON.stringify(gPeer.skips)}）`);

  store.recordCheckpoint({
    sessionId: "sess-alpha-2", status: "applied", distillMode: "llm-delta",
    beforeTokens: 20000, afterTokens: 500, workingSet: "〔当前目标〕\n  - 漏了必保留",
  });
  const gateOwnMissing = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => mkAlpha2,
    sessionFileFn: () => null,
  });
  const gOwn = gateOwnMissing.runChecks({
    turn: 2, step: 1,
    agent: { session: { id: "sess-alpha-2", header: { cwd: "/work/projects/alpha" }, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [
      { role: "user", content: [{ type: "text", text: "<compacted-summary>〔当前目标〕\n  - 漏了必保留</compacted-summary>" }] },
      { role: "user", content: [{ type: "text", text: "继续 Alpha-2" }] },
    ],
  });
  ok(gOwn.criteria.mustKeep === false && gOwn.reasons.some((r) => r.includes("[WI-A2-OWN|working]")),
    "本会话 Tier 0 缺失时 Gate 判据⑥依然确定性拦截（mustkeep-missing）");

  // 9. subagent.js buildParentWorksetBlock 不注入同项目他会话项
  console.log("\n[9] 子代理父工作集隔离验证");
  store.createMemory({ sessionId: "sess-alpha-2", slot: "constraint", scope: "session", content: "Alpha2子代理必守约束", projectKey: "/work/projects/alpha" });
  const subBlock = buildParentWorksetBlock({
    parentSessionId: "sess-alpha-2",
    projectKey: "/work/projects/alpha",
    store,
    mustKeepFn: (o) => readMustKeep({ ...o, dir: saDir, projCacheDir, nowMs: NOW_MS }),
  });
  ok(subBlock && subBlock.text.includes("WI-A2-OWN") && !subBlock.text.includes(PEER_MUSTKEEP_HEADER),
    "子代理自动继承父会话 WI-A2-OWN，且彻底不夹带同项目他会话弱参考项");

  // 10. v2_api /workspace 端到端闭环（已关闭会话自动反查 cwd + 返回 items/peerItems/filtered）
  console.log("\n[10] /v2/workspace API 返回隔离明细并支持已关闭会话反查 cwd");
  const routes = new Map();
  const mockCtx = {
    sessions: { list: () => [], get: () => null },
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } },
  };
  registerV2Routes(mockCtx, {
    bridgeDir: bridge,
    store,
    mustKeepFn: (o) => readMustKeep({ ...o, dir: saDir, projCacheDir, nowMs: NOW_MS }),
    resolveSessionCwd: (sid) => resolveSessionCwdFromProjCache(sid, { projCacheDir }),
  });
  const wsRoute = routes.get("/api/contextledger/v2/workspace");
  const resp = await wsRoute.fetch({ url: "http://local/api/contextledger/v2/workspace?sessionId=sess-alpha-2" });
  const body = await resp.json();
  ok(body.ok === true && body.mustKeep && body.mustKeep.status === "ok"
    && body.mustKeep.items.length === 1 && body.mustKeep.items[0].id === "WI-A2-OWN"
    && body.mustKeep.peerItems.length === 3 && body.mustKeep.filtered.otherProject >= 3,
    "/v2/workspace 对已关闭会话自动反查 cwd 并精准返回 items=1 / peerItems=3 / filtered");
} finally {
  closeAllStores();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\nsmoke_v58_iter13_mustkeep_isolation: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
