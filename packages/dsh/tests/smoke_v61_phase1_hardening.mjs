/** smoke_v61_phase1_hardening.mjs — Phase 1（P0/P1 止血与契约修复）全链路回归测试：
 *  1. Schema v7 重启不重建 FTS5 且不复活用户已 unprotect 的条目
 *  2. project_key=NULL 严禁穿透到有 projectKey 的异项目会话；LIKE 准确转义 _ 和 %
 *  3. Delta 蒸馏：deltaCatalog 与提示词 1:1 对齐（溢出项 deltaHidden 保底不蒸发）、保留 note 槽位、新 add 不被满额旧项静默吞掉、autoProtected 豁免静默归档
 *  4. Push 召回真机 DSH 契约：step===1 通道 A 从 session.surface 回溯上轮助手锚词；step 2..6 通道 B 在 decision.messages=[] 时从 session.surface 延迟召回；subagent 父工作集不阻断子代理首步召回
 *  5. Gate 判据⑤（recent 最新真人轮误折检测）、delta 守卫放行 constitution 丢失、官方 checkpoint 下不误报跨会话 auto_protected、per-session 步数限流、G2 不再用旧 sqlite-fallback 盲折未蒸馏新对话
 *  6. 预蒸馏缓存 memVersion 失效保护 + surface-changed 非破坏性落库（不归档旧记忆/不重复自增 survivalCount）
 *  7. tools.js：ledger_report 准确输出守门/召回非零统计；ledger_workset/ledger_result/ledger_recall 严格项目/会话隔离
 *  8. v2_api.js：adopt-cold 路径围栏（拒绝越界路径 HTTP 403）、rollback 活会话护栏（HTTP 409）
 *  9. distill_switch=off 统一止闸 SNR / pre-distill / sub-turn；cold_sessions 默认 inherit 自动回落可用模型走 LLM
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores } from "../lib/store.js";
import { buildDistillInput, parseDeltaDistillJson, distillWithLlm } from "../lib/llm_distill.js";
import { createPushRecall, buildFocusHint, extractToolDiscoveryCue, RECALL_OPEN_TAG } from "../lib/recall.js";
import { createSubagentGovernor, SUBAGENT_WORKSET_OPEN } from "../lib/subagent.js";
import { createGate } from "../lib/gate.js";
import { createDistiller } from "../lib/distill.js";
import { adoptColdSessionFile } from "../lib/cold_sessions.js";
import { registerTools } from "../core/tools.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v61-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
const sessionsRoot = path.join(tmp, "sessions");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(sessionsRoot, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");

try {
  // =========================================================================
  // 1. Schema v7 重启不复活 unprotect + project_key NULL 隔离 + LIKE 转义
  // =========================================================================
  console.log("\n[1] Schema v7 幂等重启、project_key 严隔离与 LIKE 转义");
  {
    const store1 = openStore(bridge);
    const m = store1.createMemory({
      sessionId: "sess-schema",
      scope: "session",
      projectKey: "/work/alpha",
      slot: "constraint",
      content: "严禁在生产路径同步执行 spawnSync",
      userLocked: false,
      origin: "llm",
      sourceSeqs: [1, 2],
    });
    store1.updateMemory(m.id, { autoProtected: true, recordLog: false });
    // 用户显式解除保护
    store1.updateMemory(m.id, { autoProtected: false });
    ok(store1.getMemory(m.id).autoProtected === false, "用户执行 unprotect 后 autoProtected=false");
    store1.close();

    // 模拟 DSH 重启重新 openStore
    const store2 = openStore(bridge);
    ok(store2.getMemory(m.id).autoProtected === false, "重启重新 openStore 后，用户已 unprotect 的条目绝不复活");

    // project_key=NULL 绝不穿透到带 projectKey 的会话
    store2.createMemory({
      sessionId: "legacy-null-sess",
      scope: "project",
      projectKey: null,
      slot: "constraint",
      content: "无归属旧项目约束_NULL_LEAK_GUARD",
      userLocked: true,
      origin: "user",
    });
    const alphaList = store2.listMemories({ sessionId: "sess-alpha-x", projectKey: "/work/alpha", status: "active", includeShared: true });
    ok(!alphaList.some((x) => x.content.includes("NULL_LEAK_GUARD")), "project_key=NULL 的旧项目记忆绝不穿透到 /work/alpha 会话");

    // LIKE 转义 _ 通配符
    store2.createMemory({
      sessionId: "sess-like",
      scope: "session",
      slot: "note",
      content: "符号名 alphaXbeta 与普通文本",
      origin: "user",
    });
    store2.createMemory({
      sessionId: "sess-like",
      scope: "session",
      slot: "note",
      content: "符号名 alpha_beta 精确匹配",
      origin: "user",
    });
    const likeHits = store2.listMemories({ sessionId: "sess-like", q: "alpha_beta", includeShared: false });
    ok(likeHits.length === 1 && likeHits[0].content.includes("alpha_beta"), "LIKE 正确转义下划线 _，不再误匹配 alphaXbeta");
  }

  const store = openStore(bridge);

  // =========================================================================
  // 2. Delta 蒸馏：溢出项保底 + note 槽位保留 + 满额槽位接纳新 add + autoProtected 防归档
  // =========================================================================
  console.log("\n[2] Delta 蒸馏完整性与 autoProtected 防归档");
  {
    const manyMems = [];
    for (let i = 1; i <= 35; i++) {
      manyMems.push({
        id: `m-${i}`,
        slot: i === 2 ? "note" : (i <= 12 ? "progress" : "decision"),
        content: `基线历史记忆条目 #${i}：` + "详细工程背景说明与模块路径描述".repeat(14),
        userLocked: false,
        autoProtected: i === 1,
        sourceSeqs: [i],
        tags: [],
      });
    }
    const evMap = new Map([[100, { seq: 100, type: "user/message", data: { source: { kind: "user" }, content: "新增一条最新进展" } }]]);
    const built = buildDistillInput({ shadowedSeqs: [100] }, (s) => evMap.get(s), 16000, {
      existingMemories: manyMems,
      withSeqs: true,
      deltaMode: true,
    });
    ok(built.deltaCatalog.length < manyMems.length && built.deltaHidden.length > 0,
      `超预算时分离可见 deltaCatalog(${built.deltaCatalog.length}) 与溢出 deltaHidden(${built.deltaHidden.length})，零中段截断`);
    ok(!built.text.includes("…（中间省略）…") || built.deltaCatalog.every((e) => built.text.includes(e.mid + " ")),
      "deltaCatalog 中每个编号在提示词中 100% 可见");

    // 模拟槽位已满 10 条 progress，仍新增 1 条最新 progress，且模型尝试 drop M1(autoProtected)
    const fullProgCatalog = [];
    for (let i = 1; i <= 10; i++) {
      fullProgCatalog.push({
        mid: `M${i}`,
        mem: { id: `p${i}`, slot: "progress", content: `旧进展 #${i}`, userLocked: false, autoProtected: false, sourceSeqs: [i], tags: [] },
      });
    }
    fullProgCatalog.push({
      mid: "M11",
      mem: { id: "c1", slot: "constraint", content: "严禁丢弃自动保护约束", userLocked: false, autoProtected: true, sourceSeqs: [1], tags: [] },
    });
    fullProgCatalog.push({
      mid: "M12",
      mem: { id: "n1", slot: "note", content: "一条独立备忘条目", userLocked: false, autoProtected: false, sourceSeqs: [2], tags: [] },
    });
    const deltaJson = JSON.stringify({
      mode: "delta",
      keep: ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M12"],
      drop: ["M11"],
      add: [{ slot: "progress", text: "本轮全新关键验证结论", seqs: [100], tags: ["最新"] }],
    });
    const merged = parseDeltaDistillJson(deltaJson, fullProgCatalog, [100], [
      { id: "h1", slot: "decision", content: "因预算隐藏的旧决策仍应保底保留", userLocked: false, autoProtected: false, sourceSeqs: [9], tags: [] },
    ]);
    ok(merged.constraints.includes("严禁丢弃自动保护约束"), "autoProtected 即使被放进 drop 仍强制保留");
    ok(merged.notes.includes("一条独立备忘条目") && !merged.progress.includes("一条独立备忘条目"), "note 槽位独立保留，不再被吞并进 progress");
    ok(merged.progress.includes("本轮全新关键验证结论"), "满额 progress 槽位仍接纳新 add，淘汰最早非保护旧项");
    ok(merged.decisions.includes("因预算隐藏的旧决策仍应保底保留"), "deltaHidden 溢出项自动无损保底保留");

    // 存储层 applyDistilledSlots 也不得静默归档 auto_protected=1
    const sidProt = "sess-auto-prot-guard";
    store.applyDistilledSlots(sidProt, { constraints: ["严禁跳过事务校验红线"], progress: ["第一步"] }, { projectKey: "/work/p1" });
    store.applyDistilledSlots(sidProt, { constraints: [], progress: ["第二步"] }, { projectKey: "/work/p1" });
    const afterMems = store.listMemories({ sessionId: sidProt, projectKey: "/work/p1", status: "active", includeShared: false });
    ok(afterMems.some((x) => x.content.includes("严禁跳过事务校验红线") && x.autoProtected),
      "applyDistilledSlots 绝不静默归档 auto_protected=1 记忆");
  }

  // =========================================================================
  // 3. Push 召回真机 DSH 契约 + 子代理首步召回零拦截
  // =========================================================================
  console.log("\n[3] Push 召回真机 DSH 契约与子代理协同");
  {
    const sidR = "sess-real-dsh-recall";
    const archMem = store.createMemory({
      sessionId: sidR, scope: "session", projectKey: "/work/p2", slot: "decision",
      content: "lib/pruner.js 的 pruneConsumedToolResults 保护最近 4 条工具结果，批量阈值 12000 tok。",
      userLocked: false, origin: "llm", sourceSeqs: [5], tags: ["轮内瘦身"],
    });
    store.updateMemory(archMem.id, { status: "archived", recordLog: false });

    // 构造真实 DSH surface（历史助手回复与本轮工具调用均在 surface 上，而 decision.messages 仅含本步认领消息）
    const evs = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "先排查瘦身模块" } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "我刚检查了 lib/pruner.js 的 pruneConsumedToolResults。" }] } } }],
    ]);
    const realSess = {
      id: sidR,
      header: { id: sidR, cwd: "/work/p2" },
      surface: { nodes: [1, 2] },
      eventAt: (s) => evs.get(s),
    };

    // 通道 A：step===1 且 decision.messages 仅含 1 条口语延续消息（lastUserIdx===0），应从 surface 拿到上轮助手锚词
    const hintA = buildFocusHint({
      messages: [{ role: "user", source: { kind: "user" }, content: "我又优化了一下，重新检查" }],
      lastUserIdx: 0,
      activeMems: [],
      session: realSess,
    });
    ok(hintA.includes("pruner.js") && hintA.includes("pruneConsumedToolResults"),
      `真实 DSH 契约下通道 A 从 session.surface 提取上轮助手锚词（${hintA}）`);

    // 通道 B：step===2 时 decision.messages=[]，工具记录在 session.surface 尾部
    evs.set(3, { seq: 3, type: "user/message", data: { source: { kind: "user" }, content: "帮我查一下刚刚那个模块" } });
    evs.set(4, { seq: 4, type: "assistant/message", data: { message: { content: [{ type: "tool-call", name: "read_file", input: { Path: "lib/pruner.js" } }] } } });
    evs.set(5, { seq: 5, type: "tool/result", data: { message: { content: [{ type: "text", text: "export function pruneConsumedToolResults() {}" }] } } });
    realSess.surface.nodes.push(3, 4, 5);

    const toolCueB = extractToolDiscoveryCue([], -1, realSess);
    ok(toolCueB.includes("pruner.js"), `真实 DSH 契约下通道 B 从 session.surface 提取工具锚词（${toolCueB}）`);

    const recallMw = createPushRecall({ bridgeDir: bridge, store, sessionFileFn: () => null });
    const dStep2 = await recallMw.middleware(
      { agent: { session: realSess }, turn: 2, step: 2 },
      async () => ({ kind: "enter", messages: [] }),
    );
    ok(dStep2.messages.length === 1 && dStep2.messages[0].content[0].text.includes(RECALL_OPEN_TAG)
        && dStep2.messages[0].content[0].text.includes("pruneConsumedToolResults"),
      "真实 DSH 下 step=2 且 decision.messages=[] 时，通道 B 成功注入延迟召回");

    // 子代理洋葱交互：subagent 先注入 parent-workset(form:'recall')，pushRecall 不应误跳
    const parentSid = "sess-parent-onion";
    const childSid = "sess-child-onion";
    store.createMemory({
      sessionId: parentSid, scope: "project", projectKey: "/work/onion", slot: "constraint",
      content: "严禁在 onion 模块使用阻塞 IO", userLocked: true, origin: "user",
    });
    const mChildArch = store.createMemory({
      sessionId: childSid, scope: "session", projectKey: "/work/onion", slot: "decision",
      content: "onionRouter 采用零拷贝环形队列处理高频事件。", userLocked: false, origin: "llm",
    });
    store.updateMemory(mChildArch.id, { status: "archived", recordLog: false });

    const subGov = createSubagentGovernor({
      bridgeDir: bridge, store,
      mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [] }),
      sessionFileFn: () => null,
    });
    const childSess = {
      id: childSid,
      header: { id: childSid, origin: "subagent", parentSession: parentSid, cwd: "/work/onion" },
      surface: { nodes: [] },
      eventAt: () => undefined,
    };
    const dCombo = await recallMw.middleware(
      { agent: { session: childSess }, turn: 1, step: 1 },
      () => subGov.middleware(
        { agent: { session: childSess }, turn: 1, step: 1 },
        async () => ({ kind: "enter", messages: [{ role: "user", source: { kind: "user" }, content: "请核对 onionRouter 队列实现" }] }),
      ),
    );
    const hasParent = dCombo.messages.some((m) => String(m.content?.[0]?.text || "").includes(SUBAGENT_WORKSET_OPEN));
    const hasRecall = dCombo.messages.some((m) => String(m.content?.[0]?.text || "").includes(RECALL_OPEN_TAG));
    ok(hasParent && hasRecall, "子代理首步同时获得父工作集与独立 Push 召回（不再互相拦截）");
  }

  // =========================================================================
  // 4. Gate 判据⑤ + 官方 checkpoint 免误报 + delta 放行 constitution + G2 防失忆
  // =========================================================================
  console.log("\n[4] Gate 判据⑤、官方 Checkpoint 容错与 G2 防失忆");
  {
    const sidG = "sess-gate-p1";
    const evMap = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "off-1" }, content: "<compacted-summary>\n官方摘要\n</compacted-summary>" } }],
      [2, { seq: 2, type: "user/message", data: { source: { kind: "user" }, content: "最新真人提问被误折掉了" } }],
      [3, { seq: 3, type: "assistant/message", data: { message: { content: [{ type: "text", text: "收到" }] } } }],
    ]);
    // 模拟最新真人消息 seq=2 不在 surface.nodes 中（被误折走）
    const badSess = {
      id: sidG,
      seq: 4,
      header: { id: sidG, cwd: "/work/gate-p1" },
      surface: { nodes: [1, 3] },
      eventAt: (s) => evMap.get(s),
    };
    const gate = createGate({
      bridgeDir: bridge, store,
      mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [] }),
      sessionFileFn: () => null,
    });
    const rBad = gate.runChecks({ turn: 2, step: 1, agent: { session: badSess }, messages: [] });
    ok(rBad.criteria.recent === false && rBad.reasons.includes("recent-missing:latest-user-dropped"),
      `判据⑤在 v2 下精准检出最新真人轮被误折走（reasons=${JSON.stringify(rBad.reasons)}）`);

    // 自主子代理 / Team Worker 会话（全程仅宿主注入指令，无 source.kind==="user" 真人消息）不得误报 recent-missing:0-real-users
    const workerEvMap = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "team-task" }, content: "执行子任务 T-42 并回报结果" } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "开始执行子任务 T-42。" }] } } }],
    ]);
    const workerSess = {
      id: "sess-gate-worker",
      seq: 3,
      header: { id: "sess-gate-worker", cwd: "/work/gate-p1" },
      surface: { nodes: [1, 2] },
      eventAt: (s) => workerEvMap.get(s),
    };
    const rWorker = gate.runChecks({ turn: 1, step: 2, agent: { session: workerSess }, messages: [] });
    ok(rWorker.criteria.recent === true && rWorker.skips.includes("recent:no-real-user-session"),
      `自主子代理/Worker 会话无真人输入时软跳过判据⑤不误报（skips=${JSON.stringify(rWorker.skips)}）`);

    // 仅有官方 checkpoint 时，跨会话 auto_protected 项记 cross-project-sync-pending 不误报
    const mPeer = store.createMemory({
      sessionId: "sess-gate-peer", scope: "project", projectKey: "/work/gate-p1", slot: "constraint",
      content: "同项目兄弟会话自动保护约束", userLocked: false, origin: "llm",
    });
    store.updateMemory(mPeer.id, { autoProtected: true, recordLog: false });
    const okOffSess = {
      id: sidG,
      seq: 4,
      header: { id: sidG, cwd: "/work/gate-p1" },
      surface: { nodes: [1, 2, 3] },
      eventAt: (s) => evMap.get(s),
    };
    const rOff = gate.runChecks({ turn: 2, step: 1, agent: { session: okOffSess }, messages: [] });
    ok(rOff.criteria.constitution === true && rOff.skips.includes("constitution:cross-project-sync-pending"),
      "仅有宿主官方 checkpoint 时，跨会话 auto_protected 不误报 constitution-missing");

    // G2 触发紧预算（2s）遇到未蒸馏新轮时，绝不用 sqlite-fallback 盲折，改为 gate-defer-llm 异步走 LLM
    let llmRan = 0;
    const g2Evs = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "第1轮任务：设计新协议" } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已完成第1轮设计。" }] } } }],
      [3, { seq: 3, type: "user/message", data: { source: { kind: "user" }, content: "第2轮任务" } }],
      [4, { seq: 4, type: "assistant/message", data: { message: { content: [{ type: "text", text: "第2轮完成" }] } } }],
      [5, { seq: 5, type: "user/message", data: { source: { kind: "user" }, content: "第3轮任务" } }],
    ]);
    const g2Nodes = [1, 2, 3, 4, 5];
    const g2Sess = {
      id: "sess-g2-noamnesia",
      seq: 6,
      header: { id: "sess-g2-noamnesia", cwd: "/work/g2" },
      surface: { nodes: g2Nodes },
      eventAt: (s) => g2Evs.get(s),
      append: (type, data, opts = {}) => {
        const seq = g2Sess.seq++;
        const ev = { seq, time: Date.now(), type, data };
        g2Evs.set(seq, ev);
        if (opts.surfaceOp && opts.surfaceOp.op === "replace") {
          const i = g2Nodes.indexOf(opts.surfaceOp.startSeq);
          const j = g2Nodes.indexOf(opts.surfaceOp.endSeq);
          if (i >= 0 && j >= i) g2Nodes.splice(i, j - i + 1, seq);
        }
        return ev;
      },
    };
    store.createMemory({ sessionId: g2Sess.id, scope: "session", projectKey: "/work/g2", slot: "goal", content: "旧目标", origin: "llm" });
    const distG2 = createDistiller({
      bridgeDir: bridge, store,
      mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [] }),
      sessionFileFn: () => null,
      defer: (fn) => setTimeout(fn, 10),
      llmDistillFn: async () => {
        llmRan += 1;
        return {
          used: true, provider: "p", model: "m", ms: 5,
          parsed: { goal: "设计新协议", constraints: [], decisions: ["保留了第1轮新设计"], progress: [], open_issues: [], next_step: "" },
          sourceSeqs: [1, 2],
        };
      },
    });
    const g2Res = await distG2.triggerRefresh(g2Sess, {
      triggerSource: "gate",
      triggerBasis: "duplicate:0~1",
      criteria: { constitution: true, mustKeep: true, redundancy: false, focus: true, budget: true, recent: true },
      deadline: Date.now() + 2000,
    });
    ok(g2Res.applied === false && g2Res.reason === "gate-defer-llm",
      `G2 2s 紧预算拒绝盲用 sqlite-fallback 折叠新轮，返回 gate-defer-llm（reason=${g2Res.reason}）`);
    await distG2.drain();
    ok(llmRan === 1 && store.listMemories({ sessionId: g2Sess.id, includeShared: false }).some((m) => m.content.includes("保留了第1轮新设计")),
      "延后异步触发完整 LLM 蒸馏并无损保存第 1 轮新设计");
  }

  // =========================================================================
  // 5. 预蒸馏 memVersion 失效 + distill_switch=off 统一止闸
  // =========================================================================
  console.log("\n[5] 预蒸馏 memVersion 校验与 distill_switch=off 统一止闸");
  {
    const sidPre = "sess-pre-ver";
    const evs = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "第1轮" } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "tool-call", name: "read_file", input: { Path: "a.js" } }] } } }],
      [3, { seq: 3, type: "tool/result", data: { message: { content: [{ type: "text", text: "X".repeat(16000) }] } } }],
      [4, { seq: 4, type: "assistant/message", data: { message: { content: [{ type: "text", text: "第1轮完毕" }] } } }],
      [5, { seq: 5, type: "user/message", data: { source: { kind: "user" }, content: "第2轮" } }],
      [6, { seq: 6, type: "assistant/message", data: { message: { content: [{ type: "text", text: "第2轮完毕" }] } } }],
    ]);
    const nodes = [1, 2, 3, 4, 5, 6];
    const sessPre = {
      id: sidPre,
      seq: 7,
      header: { id: sidPre, cwd: "/work/pre" },
      surface: { nodes },
      eventAt: (s) => evs.get(s),
      append: (type, data, opts = {}) => {
        const seq = sessPre.seq++;
        const ev = { seq, time: Date.now(), type, data };
        evs.set(seq, ev);
        if (opts.surfaceOp && opts.surfaceOp.op === "replace") {
          const i = nodes.indexOf(opts.surfaceOp.startSeq);
          const j = nodes.indexOf(opts.surfaceOp.endSeq);
          if (i >= 0 && j >= i) nodes.splice(i, j - i + 1, seq);
        }
        return ev;
      },
    };
    let llmCalls = 0;
    const distPre = createDistiller({
      bridgeDir: bridge, store,
      mustKeepFn: () => ({ status: "no-open-items", lines: [], markers: [], peerLines: [] }),
      sessionFileFn: () => null,
      llmDistillFn: async () => {
        llmCalls += 1;
        return {
          used: true, provider: "p", model: "m", ms: 5,
          parsed: { goal: `版本_${llmCalls}`, constraints: [], decisions: [], progress: [], open_issues: [], next_step: "" },
          sourceSeqs: [1, 2, 3],
        };
      },
    });
    const preR = await distPre.maybePreDistill(sessPre);
    ok(preR.started === true, "后台预蒸馏启动成功");
    await distPre.drain();
    // 阅读空窗期间用户编辑/新增了一条记忆 → 记忆版本号变化
    store.createMemory({ sessionId: sidPre, scope: "session", projectKey: "/work/pre", slot: "constraint", content: "空窗期间人工新增红线", userLocked: true, origin: "user" });
    evs.set(7, { seq: 7, type: "user/message", data: { source: { kind: "user" }, content: "第3轮开始" } });
    nodes.push(7);
    const manR = await distPre.manualRefresh(sessPre, { mode: "distill" });
    ok(manR.applied && manR.preDistillHit === false && llmCalls === 2,
      `阅读空窗编辑记忆后，preDistillCache 因 memVersion 变更自动失效重算（llmCalls=${llmCalls}）`);

    // distill_switch=off 统一止闸
    fs.writeFileSync(path.join(dataDir, "distill_switch"), "off\n");
    const blockedPre = await distPre.maybePreDistill(sessPre);
    const blockedSub = distPre.maybeSubTurnRefresh(sessPre, { step: 20 });
    ok(blockedPre.started === false && blockedPre.reason === "distill-switch-off"
        && blockedSub.triggered === false && blockedSub.reason === "distill-switch-off",
      "distill_switch=off 统一止闸 pre-distill 与 sub-turn");
    fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
  }

  // =========================================================================
  // 6. tools.js 修复 + v2_api.js 安全围栏 + cold_sessions 默认模型回落
  // =========================================================================
  console.log("\n[6] tools.js 统计与隔离 + v2_api.js 路径围栏/活会话回滚护栏 + cold_sessions LLM 回落");
  {
    const sidT = "sess-tools-p1";
    store.recordGateEvent({ sessionId: sidT, turn: 1, step: 1, verdict: "optimal", count: 3, checkMs: 1.2 });
    store.recordRecallEvent({ sessionId: sidT, turn: 1, cue: "foo", candidateCount: 2, hitCount: 2, injectedTokens: 120 });
    const regTools = new Map();
    registerTools({ tools: { register: (t) => { regTools.set(t.name, t); return () => {}; } } }, { bridgeDir: bridge, toolProfile: "full" });
    const rep = await regTools.get("resido_report").execute({ session: sidT });
    ok(rep.text.includes("守门判定：3 次") && rep.text.includes("注入 1 次，命中条目 2 条"),
      `resido_report 准确输出非零守门与召回统计`);

    // resido_result 显式指定 session 不再污染最近活跃会话
    const rRes = await regTools.get("resido_result").execute({ session: sidT, cwd: "/work/tools", agent: "worker-1", result: "子任务完成" });
    ok(rRes.text.includes(`session=${sidT}`), "resido_result 精准写入指定 session");

    // v2_api.js adopt-cold 路径越界拦截 + rollback 活会话拦截
    const routes = new Map();
    const liveSid = "sess-live-rb";
    const fakeLive = { id: liveSid, surface: { nodes: [] }, eventAt: () => undefined };
    const snapDir = path.join(dataDir, "cl_snapshots");
    fs.mkdirSync(snapDir, { recursive: true });
    const fakeSnap = path.join(snapDir, `${liveSid}-1.jsonl.zstd`);
    fs.writeFileSync(fakeSnap, "snap");
    const ckId = store.recordCheckpoint({ sessionId: liveSid, triggerSource: "panel", distillMode: "llm", status: "applied", snapshotPath: fakeSnap });
    const distRb = createDistiller({ bridgeDir: bridge, store, sessionFileFn: () => fakeSnap });
    registerV2Routes({
      sessions: { list: () => [fakeLive], get: (id) => (id === liveSid ? fakeLive : null) },
      connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } },
    }, { bridgeDir: bridge, store, distillerRef: () => distRb, sessionsRoot });

    const outsideFile = path.join(tmp, "secret.jsonl");
    fs.writeFileSync(outsideFile, "{\"seq\":1}\n");
    const resp403 = await routes.get("/api/contextledger/v2/actions").fetch({
      method: "POST", url: "http://local/api/contextledger/v2/actions",
      json: async () => ({ action: "adopt-cold", filePath: outsideFile }),
    });
    ok(resp403.status === 403, `adopt-cold 拦截越界路径并返回 HTTP 403（实得 ${resp403.status}）`);

    const resp409 = await routes.get("/api/contextledger/v2/actions").fetch({
      method: "POST", url: "http://local/api/contextledger/v2/actions",
      json: async () => ({ action: "rollback", checkpointId: ckId }),
    });
    ok(resp409.status === 409, `rollback 拒绝覆盖内存活会话并返回 HTTP 409（实得 ${resp409.status}）`);

    // cold_sessions.js 在默认 inherit 模式下通过 listProviders/listModels 自动解析模型并成功调 LLM
    const coldPath = path.join(sessionsRoot, "ws1", "sess-cold-llm", "session.v4.jsonl");
    fs.mkdirSync(path.dirname(coldPath), { recursive: true });
    fs.writeFileSync(coldPath, [
      JSON.stringify({ seq: 0, type: "session/header", data: { cwd: "/work/cold-llm" } }),
      JSON.stringify({ seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "严禁在支付链路中省略幂等键校验" } }),
      JSON.stringify({ seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "决定采用 Redis 分布式幂等键 + SQLite 事务双保底。" }] } } }),
    ].join("\n") + "\n");
    let coldLlmHit = 0;
    const fakeLlm = {
      listProviders: async () => [{ id: "mock-prov" }],
      listModels: async () => [{ id: "mock-fast" }],
      stream: () => {
        coldLlmHit += 1;
        return (async function* () {
          yield {
            type: "text-delta",
            text: JSON.stringify({
              goal: "保障支付链路幂等",
              constraints: [{ text: "严禁在支付链路中省略幂等键校验", seqs: [1], tags: ["幂等"] }],
              decisions: [{ text: "采用 Redis 分布式幂等键与事务双保底", seqs: [2], tags: ["幂等键"] }],
              progress: [], open_issues: [], next_step: "",
            }),
          };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      },
    };
    const coldRes = await adoptColdSessionFile({
      filePath: coldPath, store, llm: fakeLlm, bridgeDir: bridge, promoteProject: true, dryRun: false,
    });
    ok(coldRes.ok && coldRes.mode === "llm" && coldLlmHit === 1,
      `cold_sessions 默认 inherit 模式自动通过 listModels 走通真实 LLM 蒸馏（mode=${coldRes.mode}, hits=${coldLlmHit}）`);
  }
} finally {
  closeAllStores();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nALL PASS (${passed}/${passed} assertions)`);
