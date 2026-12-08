/** smoke_v53_iter8_onboarding_observability.mjs — Iter 8 全链路验收测试：
 *  1. buildDistillInput 分层预算 + 首尾锚定：60 条尾部巨型 tool/result 绝不挤掉第 1~3 轮开篇目标与硬约束
 *  2. 区分官方 compaction-basic 与 ContextLedger checkpoint：仅有官方摘要且 SQLite 无基线仍判 coldStart=true + hasOfficialCheckpointOnly=true
 *  3. Day-0 Shadow-First 只读建基（adoptExistingSession）：轻扫历史 compaction/summary + 被官方折走的早期真人提问入 SQLite（origin='adopted'），零改动 session.surface
 *  4. sub-turn LLM 超时防失忆护栏：超时/失败时返回 skip:subturn-llm-failed，绝不用旧 sqlite-fallback 抹掉本轮新步骤
 *  5. Gate 未换页新会话判据⑥记 skip:no-checkpoint-yet（零假阳性）+ mustkeep.js 按 sessionId/cwd 作用域隔离
 *  6. 冷启第 1 轮早轮风暴预蒸馏（realTurns===1）+ lastPreDistill 遥测自证
 *  7. Push 召回非注入 skip_reason 节流落库（打破召回黑盒）
 *  8. SQLite WAL 自动维护（walCheckpoint + maybeAutoMaintain）
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores } from "../lib/store.js";
import { buildDistillInput } from "../lib/llm_distill.js";
import { isContextLedgerCheckpointEvent } from "../lib/compact.js";
import { evaluateSnrTrigger } from "../lib/snr.js";
import { createDistiller } from "../lib/distill.js";
import { createGate } from "../lib/gate.js";
import { readMustKeep, clearMustKeepCache } from "../lib/mustkeep.js";
import { createPushRecall } from "../lib/recall.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v53-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "gate_switch"), "check\n");

const sessPath = path.join(tmp, "sess.jsonl.zstd");
fs.writeFileSync(sessPath, "dummy-zstd-bytes");
const store = openStore(bridge);

// =========================================================================
// 1. buildDistillInput 分层预算 + 首尾锚定（开篇宪法绝不被尾部工具噪声挤掉）
// =========================================================================
console.log("\n[1] buildDistillInput 分层预算 + 首尾锚定");
{
  const evMap = new Map();
  const seqs = [];
  let s = 1;
  const add = (type, data) => {
    const seq = s++;
    evMap.set(seq, { seq, type, data });
    seqs.push(seq);
    return seq;
  };
  add("user/message", { source: { kind: "user" }, content: "第1轮开篇红线：严禁在主线程使用 execFileSync，且全部状态存入 SQLite WAL。" });
  add("assistant/message", { message: { content: [{ type: "text", text: "收到，将严格遵守主线程异步规范。" }] } });
  add("user/message", { source: { kind: "user" }, content: "第2轮约束：接口返回必须包含 ok 字段与耗时 ms。" });
  add("assistant/message", { message: { content: [{ type: "text", text: "已记录接口规范。" }] } });
  // 尾部塞入 60 条巨型工具输出（总计 >180k 字符，旧版倒序截断会 100% 切丢第 1~2 轮！）
  for (let i = 0; i < 60; i++) {
    add("tool/result", { message: { role: "tool", content: [{ type: "text", text: `构建日志_${i}: ` + "L".repeat(3000) }] } });
  }
  add("user/message", { source: { kind: "user" }, content: "第3轮最新问题：请汇总当前进度。" });

  const built = buildDistillInput({ shadowedSeqs: seqs }, (q) => evMap.get(q), 8000, { withSeqs: true });
  ok(built.text.includes("严禁在主线程使用 execFileSync"), "第 1 轮开篇硬约束被首尾锚定 100% 保留");
  ok(built.text.includes("接口返回必须包含 ok 字段与耗时 ms"), "第 2 轮约束完整保留，未被 60 条尾部工具日志挤出");
  ok(built.text.includes("第3轮最新问题：请汇总当前进度"), "最新轮次真人提问同样完整保留");
  ok(built.text.length <= 8500, `总蒸馏输入严守预算帽（chars=${built.text.length}）`);
}

// =========================================================================
// 2. 区分官方 compaction-basic 与 ContextLedger checkpoint
// =========================================================================
console.log("\n[2] 区分官方 checkpoint 与 ContextLedger checkpoint");
{
  const officialCp = {
    seq: 10, type: "user/message",
    data: {
      source: { kind: "compact-checkpoint", compactionId: "off-uuid-123" },
      content: [{ type: "text", text: "<compacted-summary>\n通用官方摘要内容\n</compacted-summary>" }],
    },
  };
  const clCp = {
    seq: 20, type: "user/message",
    data: {
      source: { kind: "compact-checkpoint", compactionId: "cl-uuid-456" },
      content: [{ type: "text", text: "<compacted-summary>\n〔当前目标〕\n  - 目标\n</compacted-summary>" }],
    },
  };
  ok(isContextLedgerCheckpointEvent(officialCp) === false, "官方 compaction-basic checkpoint 不误判为 CL checkpoint");
  ok(isContextLedgerCheckpointEvent(clCp) === true, "ContextLedger 自产 checkpoint 准确识别");

  const map = new Map([
    [10, officialCp],
    [11, { seq: 11, type: "user/message", data: { source: { kind: "user" }, content: "继续推进" } }],
    [12, { seq: 12, type: "assistant/message", data: { message: { content: [{ type: "text", text: "好的" }] } } }],
  ]);
  const ev = evaluateSnrTrigger({
    nodes: [10, 11, 12],
    eventAt: (q) => map.get(q),
    hasPriorCheckpoint: false,
  });
  ok(ev.coldStart === true && ev.hasOfficialCheckpointOnly === true,
    "仅有官方摘要且 SQLite 无基线时：coldStart=true, hasOfficialCheckpointOnly=true");
}

// =========================================================================
// 3. Day-0 Shadow-First 只读建基（adoptExistingSession）
// =========================================================================
console.log("\n[3] Day-0 Shadow-First 只读建基（零改动 surface，扫历史官方摘要与早期真人提问）");
{
  const sid3 = "session-day0-adopt";
  // 完整历史日志：seq 1 为已被官方折走的早期用户硬约束；seq 5 为历史 compaction/summary；surface 只剩 [10, 11, 12]
  const allEvents = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "早期开篇指令：所有配置必须热加载且零重启。" } }],
    [5, { seq: 5, type: "compaction/summary", data: { summary: [{ type: "text", text: "早期官方摘要：项目采用双轨架构并严格保护配置文件。" }] } }],
    [10, { seq: 10, type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "off-99" }, content: [{ type: "text", text: "<compacted-summary>\n最新官方摘要：已完成阶段一验证。\n</compacted-summary>" }] } }],
    [11, { seq: 11, type: "user/message", data: { source: { kind: "user" }, content: "刚接入 ContextLedger，帮我看看现状" } }],
    [12, { seq: 12, type: "assistant/message", data: { message: { content: [{ type: "text", text: "目前运行正常。" }] } } }],
  ]);
  const surfNodes = [10, 11, 12];
  let appendCalls = 0;
  const preSession = {
    id: sid3,
    seq: 13,
    surface: { get nodes() { return surfNodes.slice(); } },
    eventAt: (q) => allEvents.get(q),
    requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-v4-flash" } }),
    append() { appendCalls += 1; throw new Error("只读建基禁止修改 surface"); },
  };

  let receivedPriorSummaries = 0;
  let sawEarlySeq1 = false;
  const mockLlmDistill = async (opts) => {
    receivedPriorSummaries = (opts.priorSummaries || []).length;
    sawEarlySeq1 = (opts.shadow.shadowedSeqs || []).includes(1);
    return {
      used: true,
      provider: "ifoohoo",
      model: "deepseek-v4-flash",
      ms: 42,
      sourceSeqs: [1, 11],
      workingSet: "adopted",
      parsed: {
        goal: "维持热加载并平稳接管既有会话",
        constraints: [{ text: "所有配置必须热加载且零重启", seqs: [1], tags: ["热更新"] }],
        decisions: [{ text: "采用双轨架构保护配置", seqs: [5], tags: ["配置安全"] }],
        progress: [],
        open_issues: [],
        next_step: "",
      },
    };
  };

  const distiller = createDistiller({
    bridgeDir: bridge,
    config: { distillCheckpoint: true },
    store,
    llmDistillFn: mockLlmDistill,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => sessPath,
    defer: (fn) => fn(),
  });

  // 发送 B 类既有会话的新消息 → 噪声低不强折，自动触发后台只读建基
  distiller.onSessionEvent(preSession, allEvents.get(11));
  await distiller.drain();

  ok(appendCalls === 0, "Shadow-First 只读建基全程零改写 session.surface");
  ok(receivedPriorSummaries === 1 && sawEarlySeq1 === true,
    "建基轻扫捕获了被官方折走的早期真人提问(seq=1)与历史 compaction/summary");
  const mems = store.listMemories({ sessionId: sid3, status: "active", includeShared: false });
  ok(mems.length >= 2 && mems.every((m) => m.origin === "adopted"),
    `成功落库 ${mems.length} 条既有记忆且 origin='adopted'`);
  ok(store.getLatestCheckpoint(sid3, "applied") === null,
    "adopt-readonly 记录不冒充 applied 换页基线，防止 gate 误判");
}

// =========================================================================
// 4. sub-turn LLM 超时防失忆护栏（绝不用旧 sqlite-fallback 抹掉本轮新步骤）
// =========================================================================
console.log("\n[4] sub-turn 超时防失忆护栏");
{
  const sid4 = "session-subturn-timeout";
  const surf = new Map();
  let seq = 1;
  const push = (type, data) => { const id = seq++; surf.set(id, { seq: id, type, data }); return id; };
  push("system/message", { message: { content: "sys" } });
  push("user/message", { source: { kind: "user" }, content: "执行 16 步长任务" });
  for (let i = 1; i <= 16; i++) {
    push("assistant/message", { message: { content: [{ type: "text", text: `步骤${i}` }, { type: "tool-call", id: `t${i}`, name: "read", arguments: "{}" }] } });
    push("tool/result", { message: { role: "tool", content: [{ type: "text", text: "Q".repeat(16000) }] } });
  }
  let appendCount = 0;
  const s4 = {
    id: sid4,
    get seq() { return seq; },
    surface: { get nodes() { return [...surf.keys()]; } },
    eventAt: (q) => surf.get(q),
    requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-v4-flash" } }),
    requestContext: () => ({ contextWindow: 128000 }),
    append() { appendCount += 1; return { seq: seq++ }; },
  };
  let seenTimeoutOverride = null;
  const failingLlmDistill = async (opts) => {
    seenTimeoutOverride = opts.timeoutMsOverride;
    return { used: false, reason: "timeout", error: "aborted", ms: 35001 };
  };
  const distiller = createDistiller({
    bridgeDir: bridge,
    config: { distillCheckpoint: true },
    store,
    llmDistillFn: failingLlmDistill,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => sessPath,
    defer: (fn) => fn(),
  });

  const trig = distiller.maybeSubTurnRefresh(s4, { step: 16 });
  ok(trig.triggered === true, "sub-turn 正常触发");
  const res = await trig.promise;
  ok(seenTimeoutOverride === 35000, `sub-turn 自动放宽 LLM 超时至 35s（实测=${seenTimeoutOverride}）`);
  ok(res && res.applied === false && res.reason === "subturn-llm-failed",
    `LLM 超时安全放弃本次 sub-turn（reason=${res && res.reason}），绝不用旧 sqlite-fallback 抹掉本轮新进展`);
  ok(appendCount === 0, "超时放弃后 session.surface 完好无损");
}

// =========================================================================
// 5. Gate 新会话判据⑥ skip:no-checkpoint-yet + mustkeep.js cwd/sessionId 隔离
// =========================================================================
console.log("\n[5] Gate 新会话判据⑥免误报 + mustkeep.js 作用域隔离");
{
  const mkDir = path.join(tmp, "superagent");
  fs.mkdirSync(mkDir, { recursive: true });
  fs.writeFileSync(path.join(mkDir, "workitems.json"), JSON.stringify({
    items: [
      { id: "WI-A", status: "working", title: "项目A任务", scope: "project", cwd: "/proj/alpha" },
      { id: "WI-B", status: "open", title: "会话专属任务", scope: "session", sessionId: "sess-only-b" },
      { id: "WI-G", status: "open", title: "全局任务", scope: "global" },
    ],
  }));
  clearMustKeepCache();
  const mkAlpha = readMustKeep({ dir: mkDir, sessionId: "sess-x", cwd: "/proj/alpha/sub" });
  const mkBeta = readMustKeep({ dir: mkDir, sessionId: "sess-x", cwd: "/proj/beta" });
  const mkOnlyB = readMustKeep({ dir: mkDir, sessionId: "sess-only-b", cwd: "/proj/beta" });
  const mkBetaWithGlobal = readMustKeep({ dir: mkDir, sessionId: "sess-x", cwd: "/proj/beta", includeGlobal: true });
  ok(mkAlpha.status === "peer-only" && mkAlpha.peerItems.some((x) => x.id === "WI-A")
    && !mkAlpha.markers.includes("[WI-A|working]") && !mkAlpha.markers.includes("[WI-B|open]"),
    "cwd=/proj/alpha/sub 将同项目无主/他会话项目任务降级入弱参考区（不进 Tier 0），且隔离其他会话专属任务");
  ok(mkBeta.status === "out-of-scope" && !mkBeta.peerItems.some((x) => x.id === "WI-A") && !mkBeta.markers.includes("[WI-G|open]"),
    "cwd=/proj/beta 彻底隔离项目A任务，且默认 fail-closed 不注入全局任务");
  ok(mkBetaWithGlobal.markers.includes("[WI-G|open]"),
    "显式 includeGlobal=true 时才允许放行全局任务");
  ok(mkOnlyB.status === "ok" && mkOnlyB.markers.includes("[WI-B|open]"), "匹配的 sessionId 精准命中会话专属任务进 Tier 0");

  // 全新未换页会话：Gate 判据⑥必须记 mustkeep:no-checkpoint-yet 而非报 suboptimal
  const gate = createGate({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => mkAlpha,
    sessionFileFn: () => sessPath,
  });
  const gRes = gate.runChecks({
    turn: 1, step: 1,
    agent: { session: { id: "session-brand-new", header: { cwd: "/proj/alpha" }, surface: { nodes: [] }, eventAt: () => undefined } },
    messages: [{ role: "user", content: [{ type: "text", text: "你好，请帮我分析代码结构" }] }],
  });
  ok(gRes.verdict === "optimal" && gRes.skips.includes("mustkeep:no-checkpoint-yet"),
    `全新未换页会话 Gate 判定 optimal 且 skips 包含 mustkeep:no-checkpoint-yet（reasons=${JSON.stringify(gRes.reasons)}）`);
}

// =========================================================================
// 6. 冷启第 1 轮早轮风暴预蒸馏（realTurns===1）+ lastPreDistill 遥测
// =========================================================================
console.log("\n[6] 冷启第 1 轮早轮风暴预蒸馏 + 遥测自证");
{
  const sid6 = "session-turn1-predistill";
  const surf6 = new Map();
  let sq = 1;
  const p6 = (type, data) => { const id = sq++; surf6.set(id, { seq: id, type, data }); return surf6.get(id); };
  p6("user/message", { source: { kind: "user" }, content: "第 1 轮全仓库大扫描" });
  for (let i = 0; i < 4; i++) {
    p6("assistant/message", { message: { content: [{ type: "tool-call", id: `t1_${i}`, name: "scan", arguments: "{}" }] } });
    p6("tool/result", { message: { role: "tool", content: [{ type: "text", text: "S".repeat(20000) }] } });
  }
  const reply1 = p6("assistant/message", { message: { content: [{ type: "text", text: "第 1 轮扫描已完成。" }] } });
  const s6 = {
    id: sid6,
    get seq() { return sq; },
    surface: { get nodes() { return [...surf6.keys()]; } },
    eventAt: (q) => surf6.get(q),
    requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-v4-flash" } }),
    requestContext: () => ({ contextWindow: 128000 }),
    append(type, data, meta) {
      const id = sq++;
      const ev = { type, seq: id, time: Date.now(), data, meta };
      const op = meta && meta.surfaceOp;
      if (op && op.op === "replace") {
        const keys = [...surf6.keys()];
        const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
        if (i >= 0 && j >= i) {
          for (const k of keys.slice(i, j + 1)) surf6.delete(k);
          surf6.set(id, ev);
        }
      }
      return ev;
    },
  };
  let calls = 0;
  const dist6 = createDistiller({
    bridgeDir: bridge,
    config: { distillCheckpoint: true },
    store,
    llmDistillFn: async () => {
      calls += 1;
      return {
        used: true, provider: "ifoohoo", model: "deepseek-v4-flash", ms: 80, sourceSeqs: [1], workingSet: "ws",
        parsed: { goal: "第1轮大扫描", constraints: [], decisions: [{ text: "冷启预热命中", seqs: [1] }], progress: [], open_issues: [], next_step: "" },
      };
    },
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => sessPath,
    defer: (fn) => fn(),
  });

  // 第 1 轮刚答完 → 触发早轮风暴预蒸馏
  dist6.onSessionEvent(s6, reply1);
  await dist6.drain();
  const st1 = JSON.parse(fs.readFileSync(path.join(dataDir, "distill_status.json"), "utf8"));
  ok(calls === 1 && st1.lastPreDistill && st1.lastPreDistill.status === "ready",
    `第 1 轮结束触发早轮风暴预蒸馏且 lastPreDistill.status='ready'（calls=${calls}）`);

  // 第 2 轮真人消息到达 → 直接命中预蒸馏缓存（不二次调 LLM！）
  const turn2 = p6("user/message", { source: { kind: "user" }, content: "第 2 轮：请给出结论" });
  dist6.onSessionEvent(s6, turn2);
  await dist6.drain();
  const st2 = JSON.parse(fs.readFileSync(path.join(dataDir, "distill_status.json"), "utf8"));
  const ck6 = store.getLatestCheckpoint(sid6, "applied");
  ok(calls === 1 && ck6 && ck6.distillMode === "llm-predistill" && st2.lastPreDistill.status === "hit",
    `第 2 轮零等待命中第 1 轮预蒸馏缓存（calls=${calls}, mode=${ck6 && ck6.distillMode}, status=${st2.lastPreDistill.status}）`);
}

// =========================================================================
// 7. Push 召回 skip_reason 节流落库（捅破召回黑盒）
// =========================================================================
console.log("\n[7] Push 召回 skip_reason 可观测性");
{
  const sid7 = "session-recall-skip-log";
  const recall = createPushRecall({ bridgeDir: bridge, store, sessionFileFn: () => null });
  const dec = { kind: "enter", messages: [{ id: "u7", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "帮我查一下刚才的架构约束" }] }] };
  await recall.middleware({ step: 1, turn: 2, agent: { session: { id: sid7, surface: { nodes: [] }, eventAt: () => undefined } } }, async () => dec);
  // 紧接着同一 skipReason 再次触发应被 15s 节流不刷屏
  await recall.middleware({ step: 1, turn: 2, agent: { session: { id: sid7, surface: { nodes: [] }, eventAt: () => undefined } } }, async () => dec);
  const evs = store.listRecallEvents({ sessionId: sid7, limit: 10 });
  ok(evs.length === 1 && evs[0].skipReason === "empty-pool" && evs[0].hitCount === 0,
    `非注入跳过被精确记录且节流去重（count=${evs.length}, skipReason=${evs[0] && evs[0].skipReason}）`);
}

// =========================================================================
// 8. SQLite WAL Checkpoint 与自动维护
// =========================================================================
console.log("\n[8] SQLite WAL 压缩与自动维护");
{
  const mRes = store.maybeAutoMaintain(true);
  ok(mRes.ran === true && mRes.wal && mRes.wal.ok === true, "maybeAutoMaintain(true) 成功执行保留期清理 + WAL TRUNCATE");
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n[smoke_v53_iter8_onboarding_observability] ALL ${passed}/${passed} ASSERTIONS PASSED`);
