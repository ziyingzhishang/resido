/**
 * smoke_v73_subturn_predistill.mjs — Resido v0.5 Iter 1 验收：
 *   1. sub-turn 70% 预热区后台非阻塞预蒸馏（不加 activeSessions 锁、不阻塞 pruner）
 *   2. 后续追加工具步触达正式 sub-turn 阈值时，精确前缀收敛复用（preDistillHit=true、零二次 LLM、新增步完整留尾窗且配对平衡）
 *   3. 在途预蒸馏合流（inflight coalescing：正式触发命中仍在跑的预蒸馏时等待合流，零重复 LLM 调用）
 *   4. 记忆版本变更失效（空窗期人工改记忆后自动失效重算，绝不套用过期缓存）
 *   5. 修复 distill.js:2010 前置 step<12 短路，确保 step=7 复合 early-storm (span>=35k) 真实触发
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore } from "../lib/store.js";
import { createDistiller, writeTriggerConfig } from "../lib/distill.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

function makeSubTurnSession(sid, stepCount, charsPerToolResult) {
  const evMap = new Map();
  const nodes = [];
  let seq = 1;
  const push = (type, data) => {
    const s = seq++;
    evMap.set(s, { seq: s, type, data });
    nodes.push(s);
    return s;
  };
  push("user/message", { source: { kind: "user" }, content: "请排查复杂长链路任务并修复全部问题" });
  const addStep = (idx, chars = charsPerToolResult) => {
    const cid = `tc-${sid}-${idx}`;
    push("assistant/message", {
      message: {
        role: "assistant",
        content: [
          { type: "text", text: `步骤 ${idx}` },
          { type: "tool-call", id: cid, name: "bash", input: { cmd: `echo step-${idx}` } },
        ],
      },
    });
    push("tool/result", {
      message: {
        role: "tool",
        source: { kind: "tool", callId: cid, toolName: "bash" },
        content: [{ type: "text", text: `LOG_${idx}_` + "x".repeat(chars) }],
      },
    });
  };
  for (let i = 1; i <= stepCount; i++) addStep(i);
  push("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "继续分析下一步" }] } });

  const session = {
    id: sid,
    header: { id: sid, cwd: "/repo/v05-iter1" },
    surface: {
      get nodes() { return nodes; },
    },
    get seq() { return seq; },
    eventAt: (s) => evMap.get(s),
    append(type, data, opts = {}) {
      const s = seq++;
      evMap.set(s, { seq: s, type, data });
      const op = opts && opts.surfaceOp;
      if (op && op.op === "replace") {
        const i1 = nodes.indexOf(op.startSeq);
        const i2 = nodes.indexOf(op.endSeq);
        if (i1 >= 0 && i2 >= i1) {
          nodes.splice(i1, i2 - i1 + 1, s);
          return s;
        }
      }
      if (op === "append" || !op) nodes.push(s);
      return s;
    },
    addStep,
    pushAssistantNote(txt) {
      return push("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: txt }] } });
    },
  };
  return { session, evMap, nodes };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v73-"));
const store = openStore(tmpDir);
writeTriggerConfig(tmpDir, {
  enabled: true,
  mode: "snr",
  preDistillEnabled: true,
  subTurnEnabled: true,
  subTurnMinStep: 12,
  subTurnEarlyStep: 6,
  subTurnEarlySpanTokens: 35000,
  subTurnNoiseTokens: 40000,
  subTurnHardFoldTokens: 55000,
  subTurnRetainSteps: 4,
  subTurnCooldownSec: 0,
});

const auditEvents = [];
let llmCalls = 0;
let llmDelayMs = 15;
let lastShadowSeenByLlm = null;

const fakeLlmDistill = async ({ shadow }) => {
  llmCalls++;
  lastShadowSeenByLlm = { startSeq: shadow.startSeq, endSeq: shadow.endSeq, count: shadow.shadowedSeqs.length };
  if (llmDelayMs > 0) await new Promise((r) => setTimeout(r, llmDelayMs));
  return {
    used: true,
    deltaMode: true,
    provider: "mock",
    model: "mock-flash",
    ms: llmDelayMs,
    parsed: {
      goal: "排查并修复长链路任务",
      constraints: ["保持工具配对完整"],
      decisions: [],
      progress: [`已预蒸馏至 seq=${shadow.endSeq}`],
      openIssues: [],
      ops: { add: [{ slot: "progress", content: `已预蒸馏至 seq=${shadow.endSeq}` }] },
    },
    workingSet: `〔当前目标〕\n- 排查并修复长链路任务\n〔已验证进展〕\n- 已预蒸馏至 seq=${shadow.endSeq}`,
  };
};

const distiller = createDistiller({
  bridgeDir: tmpDir,
  store,
  llm: {},
  config: { distillCheckpoint: true, executionPlanProtect: true },
  gateStateFn: () => "on",
  sessionGateFn: () => ({ allowed: true }),
  sessionFileFn: () => null,
  mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], peerLines: [] }),
  // Wave 18: 0.40 (>= ASYNC_ONLY_PRESSURE_CEILING=0.38) tests the sync/inflight-coalescing pre-distill contract;
  // <0.38 async-only non-blocking & post-snap η deferral are tested in smoke_v90_wave18.mjs.
  pressureFn: () => ({ contextWindow: 200000, pressureTokens: 80000 }),
  llmDistillFn: fakeLlmDistill,
  auditFn: (e) => auditEvents.push(e),
});

try {
  // ==================== 1 & 2. 70% 预热非阻塞 + 后续触线精确前缀秒切 ====================
  console.log("1. sub-turn 70% 预热 + 正式触线精确前缀复用");
  {
    llmCalls = 0;
    llmDelayMs = 10;
    // 14 steps * 14000 ASCII chars ≈ 3500 tok/step; 10 folded steps ≈ 33k noise (> 27.2k preheat, < 40k formal trigger!)
    const { session, nodes } = makeSubTurnSession("sess-subpre-1", 14, 13000);
    const rWarm = distiller.maybeSubTurnRefresh(session, { step: 14 });
    ok(rWarm.triggered === false && rWarm.reason === "subturn-healthy",
      `未达 40k 正式线时不触发正式换页（reason=${rWarm.reason}）`);
    ok(distiller.isSessionDistilling("sess-subpre-1") === false,
      "预热后台预蒸馏不持有 activeSessions 互斥锁（不阻塞工具步与 pruner）");

    await distiller.drain();
    ok(llmCalls === 1, `70% 预热区静默完成 1 次后台预蒸馏（llmCalls=${llmCalls}）`);
    const preEndSeq = lastShadowSeenByLlm.endSeq;

    // 继续追加 4 个高噪声工具步，把噪声推过 40k 正式触发线
    for (let k = 15; k <= 18; k++) session.addStep(k, 13000);
    session.pushAssistantNote("准备下一步");
    const tailSeqsAfterPre = nodes.filter((s) => s > preEndSeq);

    const rFormal = distiller.maybeSubTurnRefresh(session, { step: 18 });
    ok(rFormal.triggered === true, `追加 4 步越过 40k 后正式触发 sub-turn（reason=${rFormal.reason}）`);
    await rFormal.promise;

    const ckEv = auditEvents.filter((e) => e.action === "distill-checkpoint" && e.session === "sess-subpre-1").pop();
    ok(llmCalls === 1 && ckEv && ckEv.distillMode === "llm-predistill" && ckEv.llmDistill && ckEv.llmDistill.preDistillHit === true,
      `正式 sub-turn 直接命中前缀缓存，零二次 LLM 调用（llmCalls=${llmCalls}, mode=${ckEv && ckEv.distillMode}）`);
    ok(tailSeqsAfterPre.every((s) => nodes.includes(s)),
      "preEndSeq 之后新追加的 4 步全部原样保留在活跃尾窗，零信息丢失");
  }

  // ==================== 3. 在途预蒸馏合流（Inflight Coalescing） ====================
  console.log("\n2. 在途 sub-turn 预蒸馏合流（零重复 LLM）");
  {
    llmCalls = 0;
    llmDelayMs = 60;
    const { session } = makeSubTurnSession("sess-subpre-2", 14, 13000);
    const rWarm = distiller.maybeSubTurnRefresh(session, { step: 14 });
    ok(rWarm.triggered === false && llmCalls === 1, "已启动在途预蒸馏（llmCalls=1，尚未完成）");

    // 立刻追加 4 步并在预蒸馏未完成前触发正式 sub-turn
    for (let k = 15; k <= 18; k++) session.addStep(k, 13000);
    session.pushAssistantNote("立即触发");
    const rFormal = distiller.maybeSubTurnRefresh(session, { step: 18 });
    ok(rFormal.triggered === true, "在途期间正式 sub-turn 正常触发");
    await rFormal.promise;

    const ckEv = auditEvents.filter((e) => e.action === "distill-checkpoint" && e.session === "sess-subpre-2").pop();
    ok(llmCalls === 1 && ckEv && ckEv.llmDistill && ckEv.llmDistill.preDistillHit === true,
      `成功等待合流在途预蒸馏，绝不并发重发第二个 LLM 请求（llmCalls=${llmCalls}）`);
  }

  // ==================== 4. 记忆版本变更失效保护 ====================
  console.log("\n3. 空窗期人工改记忆自动失效缓存");
  {
    llmCalls = 0;
    llmDelayMs = 5;
    const { session } = makeSubTurnSession("sess-subpre-3", 14, 13000);
    distiller.maybeSubTurnRefresh(session, { step: 14 });
    await distiller.drain();
    ok(llmCalls === 1, "完成预蒸馏缓存（llmCalls=1）");

    // 模拟用户在工作台新增/修改了一条锁定记忆，推进 memVersion
    store.createMemory({
      sessionId: "sess-subpre-3", scope: "session", projectKey: "/repo/v05-iter1",
      slot: "constraint", content: "空窗期新增红线：严禁修改公共协议", userLocked: true, origin: "user",
    });

    for (let k = 15; k <= 18; k++) session.addStep(k, 13000);
    session.pushAssistantNote("继续");
    const rFormal = distiller.maybeSubTurnRefresh(session, { step: 18 });
    await rFormal.promise;
    const ckEv = auditEvents.filter((e) => e.action === "distill-checkpoint" && e.session === "sess-subpre-3").pop();
    ok(llmCalls === 2 && ckEv && ckEv.llmDistill && ckEv.llmDistill.preDistillHit === false,
      `memVersion 变化后自动作废旧缓存并重算（llmCalls=${llmCalls}, preHit=${ckEv && ckEv.llmDistill && ckEv.llmDistill.preDistillHit}）`);
  }

  // ==================== 5. 修复 step=7 复合 early-storm 短路 ====================
  console.log("\n4. step=7 复合 early-storm 不再被 step<12 短路");
  {
    llmCalls = 0;
    llmDelayMs = 5;
    // 7 steps * 44000 ASCII chars ≈ 11k tok/step; 4 folded steps ≈ 44k > 35k subTurnEarlySpanTokens!
    const { session } = makeSubTurnSession("sess-early-storm", 7, 44000);
    const rEarly = distiller.maybeSubTurnRefresh(session, { step: 7 });
    ok(rEarly.triggered === true && rEarly.reason === "subturn-early-storm",
      `step=7 (<12) 遇到 44k 单轮风暴成功触发 subturn-early-storm（reason=${rEarly.reason}）`);
    if (rEarly.promise) await rEarly.promise;
  }

  // ==================== 6. W7-02: 0.55× 提前预热、冷却尾窗(<=25s)预热与 subTurnPreStats ====================
  console.log("\n5. W7-02: 0.55× 预热门槛、冷却尾窗(<=25s)预热与 subTurnPreStats 遥测");
  {
    // 6a. 0.55× 提前预热（14 steps * 11000 ASCII chars ≈ 2750 tok/step；9~10 folded steps ≈ 24.7k noise，>22k(0.55×) 且 <27.2k(0.68×)）
    llmCalls = 0;
    llmDelayMs = 5;
    const { session: sLow } = makeSubTurnSession("sess-w7-pre055", 14, 11000);
    const rLow = distiller.maybeSubTurnRefresh(sLow, { step: 14 });
    ok(rLow.triggered === false && rLow.reason === "subturn-healthy", "0.55× 预热区不触发正式换页");
    await distiller.drain();
    ok(llmCalls === 1, `W7-02: 0.55× 噪声区成功启动后台预蒸馏（llmCalls=${llmCalls}）`);

    // 6b. 冷却早段（remaining > 25s）仍跳过预热；冷却尾窗（remaining <= 25s）允许无锁预热
    const { session: sCd } = makeSubTurnSession("sess-w7-cd", 18, 13000);
    writeTriggerConfig(tmpDir, { subTurnCooldownSec: 60 });
    const rCdTrigger = distiller.maybeSubTurnRefresh(sCd, { step: 18 });
    ok(rCdTrigger.triggered === true, "冷却测试：首次 sub-turn 正常触发");
    await rCdTrigger.promise;
    for (let k = 19; k <= 34; k++) sCd.addStep(k, 13000);
    sCd.pushAssistantNote("冷却期内继续产生噪声");
    llmCalls = 0;
    const rCdEarly = distiller.maybeSubTurnRefresh(sCd, { step: 34 });
    await distiller.drain();
    ok(rCdEarly.triggered === false && rCdEarly.reason === "subturn-cooldown" && llmCalls === 0,
      `冷却早段（剩余 ~60s > 25s）不启动预蒸馏（reason=${rCdEarly.reason}, llmCalls=${llmCalls}）`);

    writeTriggerConfig(tmpDir, { subTurnCooldownSec: 20 });
    const rCdTail = distiller.maybeSubTurnRefresh(sCd, { step: 34 });
    await distiller.drain();
    ok(rCdTail.triggered === false && rCdTail.reason === "subturn-cooldown" && llmCalls === 1,
      `冷却尾窗（剩余 ~20s <= 25s）允许无锁后台预蒸馏（reason=${rCdTail.reason}, llmCalls=${llmCalls}）`);

    // 6c. distill_status.json 记录 subTurnPreStats
    const statusPath = path.join(tmpDir, "data", "distill_status.json");
    const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    ok(status.subTurnPreStats && status.subTurnPreStats.hits >= 2 && status.subTurnPreStats.misses >= 1 && typeof status.subTurnPreStats.lastMissReason === "string",
      `distill_status.json 记录 subTurnPreStats（${JSON.stringify(status.subTurnPreStats)}）`);
  }
} finally {
  await distiller.drain();
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v73_subturn_predistill: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
