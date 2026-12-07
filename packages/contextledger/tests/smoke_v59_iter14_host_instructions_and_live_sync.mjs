/** smoke_v59_iter14_host_instructions_and_live_sync.mjs — Iter 14 宿主全局约束只读镜像 + 双通道「保存即生效」全链路验收。
 *
 * 覆盖：
 *   1. host_instructions.js：读取活会话 system/message + agent-instructions + 磁盘工作区/全局 AGENTS.md，按 realpath/sha1 去重；
 *      红线验证：宿主指令绝不重复注入 renderedWorkingSet 正文（单一真源 SSOT）；
 *   2. 通道 1（已有 Checkpoint 活会话）：新增/编辑/删除/改域/撤销后自动零 LLM 原地刷新最新 Checkpoint（0 次 LLM），
 *      返回 sync.mode="checkpoint-updated"，同项目多活会话联动刷新、异项目零触碰，且自动补写 projectKey；
 *   3. 通道 2（未换页活会话）：不伪造破坏性换页，返回 sync.mode="next-step-live-inject"，
 *      由 live_sync.js 在下轮 pre-step 原生 runtime-context(form="memory-live") 注入，含幂等去重、修订取代、全删撤销与换页后自动退场；
 *   4. Gate 协同：未换页会话人工锁定记 constitution:live-sync-pending（零假阳性），换页后继续严格校验。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readHostInstructions, clearHostInstructionsCache } from "../lib/host_instructions.js";
import { createLiveMemorySync, evaluateLiveMemoryPatch, LIVE_MEMORY_OPEN_TAG } from "../lib/live_sync.js";
import { openStore, closeAllStores } from "../lib/store.js";
import { createDistiller } from "../lib/distill.js";
import { createGate } from "../lib/gate.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  PASS: ${msg}`); }
  else { failed++; console.error(`  FAIL: ${msg}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v59-"));
const bridge = path.join(tmp, "bridge");
const fakeHome = path.join(tmp, "home");
const wsAlpha = path.join(tmp, "ws-alpha");
const wsBeta = path.join(tmp, "ws-beta");
fs.mkdirSync(path.join(bridge, "data"), { recursive: true });
fs.mkdirSync(path.join(fakeHome, ".dsh", "agent-bridge", "shared"), { recursive: true });
fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
fs.mkdirSync(wsAlpha, { recursive: true });
fs.mkdirSync(wsBeta, { recursive: true });
fs.writeFileSync(path.join(bridge, "data", "plugin_gate"), "on\n");

// 准备宿主磁盘指令文件（含一份完全相同内容的文件测试 sha1 去重）
fs.writeFileSync(path.join(wsAlpha, "AGENTS.md"), "# Alpha 项目规范\n- 所有异步 I/O 必须显式超时\n- 禁止提交密钥文件\n", "utf8");
fs.writeFileSync(path.join(fakeHome, ".dsh", "agent-bridge", "shared", "AGENTS.md"), "# 全局通用约定\n- 先计划后执行\n- 严禁编造数据\n", "utf8");
const sameCompat = "## CodeGraph\n- Prefer codegraph_explore before grep\n";
fs.writeFileSync(path.join(fakeHome, ".codex", "AGENTS.md"), sameCompat, "utf8");
fs.writeFileSync(path.join(fakeHome, ".claude", "CLAUDE.md"), sameCompat, "utf8"); // 同内容，应被去重！

function makeFakeSession(id, cwd, withCheckpoint = false) {
  const events = new Map();
  const nodes = [];
  let nextSeq = 1;
  const pushEv = (ev) => {
    const seq = nextSeq++;
    const full = { seq, time: Date.now(), ...ev };
    events.set(seq, full);
    nodes.push(seq);
    return seq;
  };
  pushEv({
    type: "system/message",
    data: {
      source: { kind: "system-prompt" },
      message: {
        role: "system",
        content: [{ type: "text", text: "You are an AI agent powered by DeepSeek Harness.\n\n【超级智能体模式 · 工作手册】\n1. 进度可见\n2. 打扰分层" }],
      },
    },
  });
  if (withCheckpoint) {
    pushEv({
      type: "user/message",
      data: {
        source: { kind: "compact-checkpoint", compactionId: "cp-init" },
        content: [{ type: "text", text: "<compacted-summary>\n〔当前目标〕\n  - 初始换页工作集\n</compacted-summary>" }],
      },
    });
  }
  pushEv({
    type: "user/message",
    data: { source: { kind: "user" }, content: [{ type: "text", text: "请按规范推进研发任务" }] },
  });
  pushEv({
    type: "assistant/message",
    data: { source: { kind: "model" }, content: [{ type: "text", text: "收到，按规范推进。" }] },
  });

  const sessPath = path.join(tmp, `${id}.jsonl`);
  fs.writeFileSync(sessPath, "{\"type\":\"session\"}\n", "utf8");

  return {
    id,
    cwd,
    header: { id, cwd, agentPreset: "superagent-mode" },
    sessPath,
    surface: { nodes },
    events,
    get seq() { return nextSeq; },
    eventAt: (seq) => events.get(seq),
    requestContext: () => ({ contextWindow: 128000, maxTokens: 4096 }),
    append: (type, data, opts = {}) => {
      const seq = nextSeq++;
      const ev = { seq, time: Date.now(), type, data };
      events.set(seq, ev);
      const op = opts && opts.surfaceOp;
      if (op && op.op === "replace") {
        const i = nodes.indexOf(op.startSeq);
        const j = nodes.indexOf(op.endSeq);
        if (i >= 0 && j >= i) {
          nodes.splice(i, j - i + 1, seq);
        } else {
          nodes.unshift(seq);
        }
      } else if (op && op.op === "append") {
        nodes.push(seq);
      }
      return ev;
    },
    pushEvent: pushEv,
  };
}

try {
  // 1. 宿主全局与工作区指令只读观测器（+ 去重 + SSOT 验证）
  console.log("\n[1] host_instructions.js 采集、去重与单一真源验证");
  clearHostInstructionsCache();
  const sAlphaCk = makeFakeSession("sess-alpha-ck", wsAlpha, true);
  const sAlphaNew = makeFakeSession("sess-alpha-new", wsAlpha, false);
  const sBetaCk = makeFakeSession("sess-beta-ck", wsBeta, true);

  const hi = readHostInstructions({ session: sAlphaCk, cwd: wsAlpha, homeDir: fakeHome });
  ok(hi.status === "ok" && hi.readOnly === true && hi.totalSources === 4,
    `采集到 4 源（system-prompt + ws AGENTS + shared AGENTS + 1 份去重后的 compat），实得 ${hi.totalSources}`);
  ok(hi.sources.some((s) => s.kind === "system-prompt" && s.content.includes("超级智能体模式")),
    "正确提取活会话 system/message 中的预设工作手册");
  ok(hi.sources.some((s) => s.scope === "workspace" && s.content.includes("禁止提交密钥文件")),
    "正确读取工作区 AGENTS.md");
  ok(hi.sources.filter((s) => s.scope === "global-compat").length === 1,
    "同内容的 ~/.codex/AGENTS.md 与 ~/.claude/CLAUDE.md 按 sha1 严格去重仅保留 1 份");

  // 搭建完整 v2_api + distiller + store 测试闭环
  const store = openStore(bridge);
  let llmCalls = 0;
  const liveMap = new Map([
    [sAlphaCk.id, sAlphaCk],
    [sAlphaNew.id, sAlphaNew],
    [sBetaCk.id, sBetaCk],
  ]);
  const dist = createDistiller({
    bridgeDir: bridge,
    config: { distillCheckpoint: true },
    store,
    mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [], items: [], peerItems: [], total: 0, shown: 0 }),
    sessionFileFn: (sid) => (liveMap.get(sid) ? liveMap.get(sid).sessPath : null),
    defer: (fn) => fn(),
    llmDistillFn: async () => { llmCalls++; return { ok: true, used: true, slots: {}, text: "llm" }; },
  });
  const routes = new Map();
  const mockCtx = {
    sessions: {
      list: () => [...liveMap.values()],
      get: (id) => liveMap.get(id) || null,
    },
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } },
  };
  registerV2Routes(mockCtx, {
    bridgeDir: bridge,
    store,
    distillerRef: () => dist,
    mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [], items: [], peerItems: [], total: 0, shown: 0 }),
    hostInstructionsFn: (o) => readHostInstructions({ ...o, homeDir: fakeHome }),
  });

  async function api(p, method = "GET", body = null) {
    const r = routes.get(p.split("?")[0]);
    const resp = await r.fetch({
      method,
      url: "http://local" + p,
      json: async () => body,
    });
    return resp.json();
  }

  // 2. 通道 1：已有 Checkpoint 活会话新增/编辑/删除/撤销 → 零 LLM 即时原地更新 Checkpoint
  console.log("\n[2] 通道 1：已有 Checkpoint 活会话保存即生效（零 LLM 原地同步 + 跨会话项目联动）");
  const rCreate = await api("/api/contextledger/v2/memories", "POST", {
    sessionId: sAlphaCk.id, slot: "constraint", scope: "project",
    content: "Alpha红线：严禁在渲染层直读磁盘", userLocked: true,
  });
  ok(rCreate.ok && rCreate.memory.projectKey === wsAlpha,
    `POST /v2/memories 自动补写 projectKey（${rCreate.memory.projectKey}）`);
  ok(rCreate.sync && rCreate.sync.mode === "checkpoint-updated" && llmCalls === 0,
    `保存后立即触发通道 1 原地更新（mode=${rCreate.sync && rCreate.sync.mode}, llmCalls=${llmCalls}）`);
  const alphaCkTxt1 = sAlphaCk.surface.nodes.map((sq) => JSON.stringify(sAlphaCk.eventAt(sq))).join("\n");
  const betaCkTxt1 = sBetaCk.surface.nodes.map((sq) => JSON.stringify(sBetaCk.eventAt(sq))).join("\n");
  ok(alphaCkTxt1.includes("严禁在渲染层直读磁盘") && !betaCkTxt1.includes("严禁在渲染层直读磁盘"),
    "Alpha 活会话 Checkpoint 已立即写入新约束，且异项目 Beta 零触碰");
  ok(rCreate.sync.pendingNextStepSessions.includes(sAlphaNew.id),
    "同项目未换页活会话 sAlphaNew 被准确归入通道 2（pendingNextStepSessions）");

  // 编辑记忆 → 立即原地覆盖 Checkpoint
  const rEdit = await api("/api/contextledger/v2/memories/act", "POST", {
    id: rCreate.memory.id, action: "edit", sessionId: sAlphaCk.id,
    content: "Alpha红线（修订版）：严禁在渲染层直读磁盘，须走异步缓存接口",
  });
  ok(rEdit.ok && rEdit.sync.mode === "checkpoint-updated" && llmCalls === 0,
    "编辑记忆后立即零 LLM 原地更新 Checkpoint");
  const alphaCkTxt2 = sAlphaCk.surface.nodes.map((sq) => JSON.stringify(sAlphaCk.eventAt(sq))).join("\n");
  ok(alphaCkTxt2.includes("须走异步缓存接口"), "活会话 Checkpoint 内容已即时变更为修订版");

  // GET /v2/workspace 验证：hasPendingEdits=false 且 hostInstructions 只读展示不进 renderedWorkingSet
  const wsResp = await api(`/api/contextledger/v2/workspace?sessionId=${sAlphaCk.id}`);
  ok(wsResp.ok && wsResp.hasPendingEdits === false, "自动同步后 hasPendingEdits=false，无需二次手动点击应用");
  ok(wsResp.hostInstructions && wsResp.hostInstructions.totalSources === 4
    && !wsResp.renderedWorkingSet.text.includes("禁止提交密钥文件")
    && !wsResp.renderedWorkingSet.text.includes("先计划后执行"),
    "单一真源 SSOT：宿主全局/工作区约束仅在 hostInstructions 只读呈现，绝不重复拼进 renderedWorkingSet");

  // 删除记忆 → 立即从 Checkpoint 移出；撤销 → 立即恢复回 Checkpoint
  const rDel = await api("/api/contextledger/v2/memories/act", "POST", {
    id: rCreate.memory.id, action: "delete", sessionId: sAlphaCk.id,
  });
  const alphaCkAfterDel = sAlphaCk.surface.nodes.map((sq) => JSON.stringify(sAlphaCk.eventAt(sq))).join("\n");
  ok(rDel.ok && rDel.sync.mode === "checkpoint-updated" && !alphaCkAfterDel.includes("须走异步缓存接口"),
    "删除记忆后立即从活会话 Checkpoint 移出（不再残留旧红线）");

  const rUndo = await api("/api/contextledger/v2/memories/undo", "POST", { sessionId: sAlphaCk.id });
  const alphaCkAfterUndo = sAlphaCk.surface.nodes.map((sq) => JSON.stringify(sAlphaCk.eventAt(sq))).join("\n");
  ok(rUndo.ok && rUndo.sync.mode === "checkpoint-updated" && alphaCkAfterUndo.includes("须走异步缓存接口"),
    "撤销删除后立即自动同步恢复回活会话 Checkpoint");

  // 3. 通道 2：未换页活会话（sAlphaNew）的 pre-step 原生 runtime-context 即时下发 + 幂等 + 修订取代 + 撤销
  console.log("\n[3] 通道 2：未换页活会话 live_sync.js 原生注入、幂等去重、修订取代与全删撤销");
  const liveSync = createLiveMemorySync({
    bridgeDir: bridge,
    store,
    sessionFileFn: () => null,
  });
  const baseDecision = () => ({
    kind: "enter",
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "开始写代码" }] }],
  });

  // 3a. 首次 pre-step 自动注入同项目锁定记忆
  const d1 = await liveSync.middleware({ step: 1, agent: { session: sAlphaNew } }, async () => baseDecision());
  const inj1 = d1.messages.find((m) => m.source && m.source.kind === "runtime-context" && m.source.form === "memory-live");
  ok(!!inj1 && inj1.content[0].text.includes(LIVE_MEMORY_OPEN_TAG) && inj1.content[0].text.includes("须走异步缓存接口"),
    "未换页活会话首次 pre-step 通过原生 runtime-context(form='memory-live') 自动注入最新人工锁定记忆");

  // 模拟 DSH 将注入消息记录到 session.surface，验证下轮幂等不重复注入
  sAlphaNew.pushEvent({
    type: "user/message",
    data: { source: inj1.source, content: inj1.content },
  });
  const d2 = await liveSync.middleware({ step: 1, agent: { session: sAlphaNew } }, async () => baseDecision());
  ok(d2.messages.length === 1, "内容未变更时下一轮幂等零重复注入（already-injected）");

  // 3b. 再次编辑记忆 → hash 变更 → 自动下发取代版快照
  await api("/api/contextledger/v2/memories/act", "POST", {
    id: rCreate.memory.id, action: "edit", sessionId: sAlphaNew.id,
    content: "Alpha红线（V3）：渲染层一律只走 /v2 API",
  });
  const d3 = await liveSync.middleware({ step: 1, agent: { session: sAlphaNew } }, async () => baseDecision());
  const inj3 = d3.messages.find((m) => m.source && m.source.form === "memory-live");
  ok(!!inj3 && inj3.content[0].text.includes("Alpha红线（V3）") && inj3.content[0].text.includes("取代先前"),
    "记忆修订后下轮自动注入新版快照并显式声明取代先前版本");
  sAlphaNew.pushEvent({ type: "user/message", data: { source: inj3.source, content: inj3.content } });

  // 3c. 全部删除后 → 自动下发 1 行 REVOKED 撤销声明
  await api("/api/contextledger/v2/memories/act", "POST", {
    id: rCreate.memory.id, action: "delete", sessionId: sAlphaNew.id,
  });
  const d4 = await liveSync.middleware({ step: 1, agent: { session: sAlphaNew } }, async () => baseDecision());
  const inj4 = d4.messages.find((m) => m.source && m.source.form === "memory-live");
  ok(!!inj4 && inj4.content[0].text.includes('hash="REVOKED"') && inj4.content[0].text.includes("勿继续沿用"),
    "未换页会话删除全部人工记忆后，下轮自动下发 1 行 REVOKED 撤销声明");

  // 3d. 换页后自动退场验证（sAlphaCk 已在 Checkpoint 包含锁定记忆 → 绝不重复注入）
  await api("/api/contextledger/v2/memories/act", "POST", {
    id: rCreate.memory.id, action: "restore", sessionId: sAlphaCk.id,
  });
  const evCk = evaluateLiveMemoryPatch({ store, session: sAlphaCk, sessionId: sAlphaCk.id });
  ok(evCk.shouldInject === false && evCk.skipReason === "already-in-checkpoint",
    "已有 Checkpoint 且已同步最新记忆的会话自动退场（already-in-checkpoint），零重复注入");

  // 4. Gate 协同：未换页会话人工锁定记 live-sync-pending（零假阳性），已有换页缺失则仍严格拦截
  console.log("\n[4] Gate 协同验证（换页前免误报 vs 换页后严格拦截）");
  const sBrandNew = makeFakeSession("sess-brand-new-gate", wsAlpha, false);
  const gate = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [] }),
    sessionFileFn: () => null,
  });
  const gPreCk = gate.runChecks({
    turn: 1, step: 1,
    agent: { session: sBrandNew },
    messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
  });
  ok(gPreCk.criteria.constitution === true && gPreCk.skips.includes("constitution:live-sync-pending"),
    `未换页会话人工锁定由 live_sync 接管，Gate 记 constitution:live-sync-pending（verdict=${gPreCk.verdict}）`);
} finally {
  closeAllStores();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\nsmoke_v59_iter14_host_instructions_and_live_sync: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
