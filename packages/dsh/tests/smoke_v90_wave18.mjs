/**
 * smoke_v90_wave18.mjs — Wave 18 (W18-01 ~ W18-04) regression suite:
 *   1. evaluatePostSnapYield & shouldDeferAsyncOnly pure L2 invariants
 *   2. W18-01 diagnoseSubTurnPreMatch dual-gate (||) + backward compat when targetNoiseTokens=0
 *   3. W18-01 maybeSubTurnPreDistill rolling refresh dual-gate (no && cache-deadlock)
 *   4. W18-02 maybeSubTurnRefresh async-only <38%: zero skipped checkpoint spam, kv_defer_events logged, hit on 2nd pass
 *   5. W18-03 maybeSubTurnRefresh post-snap low yield (<50%) defers + forces rolling refresh; >=38% bypasses
 *   6. Circuit breaker: 2 consecutive pre-distill failures stop async-only deferral
 *   7. W18-04 renderWorkingSet / renderDistilledWorkingSet compact continuity anchor + gate compatibility
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  evaluatePostSnapYield,
  shouldDeferAsyncOnly,
  ASYNC_ONLY_PRESSURE_CEILING,
  POST_SNAP_MIN_YIELD_ETA,
  SUBTURN_PRE_MIN_NOISE_RATIO,
} from "@resido/core/kv-profile";
import { renderWorkingSet, CONTINUITY_ANCHOR_LINE } from "@resido/core/workset";
import { renderDistilledWorkingSet } from "@resido/core/llm-distill";
import { openStore } from "../lib/store.js";
import { createDistiller, writeTriggerConfig } from "../lib/distill.js";
import { createPreDistiller } from "../lib/distill_predistill.js";
import { selectSubTurnShadowSpan } from "../lib/compact.js";
import { measureSpanSnr } from "../lib/snr.js";
import { estimateTokens } from "../lib/tokens.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed += 1; console.log("  ✓", msg); }
  else { failed += 1; console.error("  ✗", msg); }
}

function makeSession(sid, stepCount, charsPerTool, opts = {}) {
  const evMap = new Map();
  const nodes = [];
  let seq = 1;
  const push = (type, data) => {
    const s = seq++;
    evMap.set(s, { seq: s, type, data });
    nodes.push(s);
    return s;
  };
  push("user/message", { source: { kind: "user" }, content: "Execute Wave 18 multi-step refactor" });
  const addStep = (idx, chars = charsPerTool) => {
    const cid = `tc-${sid}-${idx}`;
    push("assistant/message", {
      message: {
        role: "assistant",
        content: [
          { type: "text", text: `Step ${idx}` },
          { type: "tool-call", id: cid, name: "bash", input: { cmd: `echo step-${idx}` } },
        ],
      },
    });
    push("tool/result", {
      message: {
        role: "tool",
        source: { kind: "tool", callId: cid, toolName: "bash" },
        content: [{ type: "text", text: `OUT_${idx}_` + "z".repeat(chars) }],
      },
    });
  };
  for (let i = 1; i <= stepCount; i += 1) addStep(i);
  push("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "continuing" }] } });

  const session = {
    id: sid,
    header: { id: sid, cwd: "/repo/w18" },
    surface: { get nodes() { return nodes; } },
    get seq() { return seq; },
    eventAt: (s) => evMap.get(s),
    append(type, data, aopts = {}) {
      const s = seq++;
      evMap.set(s, { seq: s, type, data });
      const op = aopts && aopts.surfaceOp;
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
    ...opts,
  };
  return { session, evMap, nodes };
}

console.log("1. Pure L2 invariants (evaluatePostSnapYield / shouldDeferAsyncOnly)");
{
  ok(ASYNC_ONLY_PRESSURE_CEILING === 0.38 && POST_SNAP_MIN_YIELD_ETA === 0.50,
    "L2 constants exported with canonical values (0.38 / 0.50)");
  const rLow = evaluatePostSnapYield({ savedTokens: 10000, retainedTailTokens: 20000, pressureRatio: 0.25 });
  ok(rLow.ok === false && rLow.bypassed === false && rLow.eta < 0.50,
    `low eta rejected below 38% (eta=${rLow.eta})`);
  const rOk = evaluatePostSnapYield({ savedTokens: 15000, retainedTailTokens: 10000, pressureRatio: 0.25 });
  ok(rOk.ok === true && rOk.eta >= 0.50, `eta >= 0.50 accepted (eta=${rOk.eta})`);
  const rBypass = evaluatePostSnapYield({ savedTokens: 5000, retainedTailTokens: 30000, pressureRatio: 0.40 });
  ok(rBypass.ok === true && rBypass.bypassed === true, "pressureRatio >= 0.38 bypasses eta gate");

  ok(shouldDeferAsyncOnly({ triggerSource: "sub-turn", pressureRatio: 0.22 }) === true,
    "shouldDeferAsyncOnly true for sub-turn < 0.38");
  ok(shouldDeferAsyncOnly({ triggerSource: "snr-degraded", pressureRatio: 0.30 }) === true,
    "shouldDeferAsyncOnly true for snr-degraded < 0.38");
  ok(shouldDeferAsyncOnly({ triggerSource: "capacity-ceiling", pressureRatio: 0.22 }) === false,
    "shouldDeferAsyncOnly false for capacity-ceiling");
  ok(shouldDeferAsyncOnly({ triggerSource: "panel", pressureRatio: 0.22 }) === false,
    "shouldDeferAsyncOnly false for manual panel");
  ok(shouldDeferAsyncOnly({ triggerSource: "snr-coldstart", pressureRatio: 0.22 }) === false,
    "shouldDeferAsyncOnly false for snr-coldstart");
  ok(shouldDeferAsyncOnly({ triggerSource: "sub-turn", pressureRatio: null }) === false,
    "shouldDeferAsyncOnly fail-safe false when pressureRatio is null");
  ok(shouldDeferAsyncOnly({ triggerSource: "sub-turn", pressureRatio: 0.38 }) === false,
    "shouldDeferAsyncOnly false at pressureRatio >= 0.38");
  ok(shouldDeferAsyncOnly({ triggerSource: "sub-turn", pressureRatio: 0.22, consecutiveFails: 2 }) === false,
    "shouldDeferAsyncOnly false when circuit breaker trips (>= 2 fails)");
  ok(shouldDeferAsyncOnly({ triggerSource: "sub-turn", pressureRatio: 0.22, preDistillEnabled: false }) === false,
    "shouldDeferAsyncOnly false when preDistillEnabled=false");
  ok(shouldDeferAsyncOnly({ triggerSource: "sub-turn", pressureRatio: 0.22, llmDistillEnabled: false }) === false,
    "shouldDeferAsyncOnly false when llmDistillEnabled=false");
}

console.log("\n2. W18-01 diagnoseSubTurnPreMatch dual-gate (||) & rolling refresh");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v90-"));
const store = openStore(tmpDir);
writeTriggerConfig(tmpDir, {
  enabled: true,
  mode: "snr",
  preDistillEnabled: true,
  subTurnEnabled: true,
  subTurnMinStep: 10,
  subTurnEarlyStep: 6,
  subTurnEarlySpanTokens: 35000,
  subTurnNoiseTokens: 15000,
  subTurnHardFoldTokens: 25000,
  subTurnRetainSteps: 4,
  subTurnCooldownSec: 0,
  kvRoiGateEnabled: false,
});

try {
  {
    const { session, nodes } = makeSession("ses-w18-match", 16, 12000);
    const eventAt = (q) => session.eventAt(q);
    const shadow = selectSubTurnShadowSpan(nodes, eventAt, { retainTailSteps: 4, minFoldSteps: 4 });
    const subTurnPreCache = new Map();
    let rollingRefreshes = 0;
    let preCalls = 0;

    const pre = createPreDistiller({
      bridgeDir: tmpDir,
      config: {},
      gateStateFn: () => "on",
      sessionGateFn: () => ({ allowed: true }),
      sessionFileFn: () => path.join(tmpDir, "dummy.zstd"),
      pressureFn: () => ({ pressureTokens: 80000, contextWindow: 400000, cacheHitRatio: 0.1 }),
      llm: null,
      llmDistillFn: async ({ shadow: sh }) => {
        preCalls += 1;
        return { used: true, workingSet: "fresh w18", parsed: { progress: ["ok"], next_step: "next" }, span: [sh.startSeq, sh.endSeq], ms: 4 };
      },
      getV2Store: () => store,
      isDistillSwitchExplicitlyOff: () => false,
      isInComp: () => false,
      activeSessions: new Set(),
      inflight: new Set(),
      preDistillCache: new Map(),
      preDistillInflight: new Map(),
      subTurnPreCache,
      subTurnPreInflight: new Map(),
      lastSubTurnAtBySid: new Map(),
      PRE_DISTILL_TTL_MS: 600000,
      SUBTURN_PRE_TTL_MS: 300000,
      sessionIdOf: (s) => s.id,
      collectSnapshot: () => ({ pressure: { pressureTokens: 80000, contextWindow: 400000, cacheHitRatio: 0.1 } }),
      isExecutionPlanProtectEnabled: () => false,
      readToolClassOverrides: () => ({}),
      writeStatus: () => {},
      getRefreshPipeline: () => async () => ({ applied: false }),
      onSubTurnRollingRefresh: () => { rollingRefreshes += 1; },
      log: () => {},
    });

    // seqRatio ~ 0.75 (>0.50), noiseRatio = 0.35 (<0.60) -> MUST reject!
    const snapEndIdx = Math.floor(shadow.shadowedSeqs.length * 0.75) - 1;
    let endSeqBalanced = shadow.shadowedSeqs[snapEndIdx];
    for (let i = snapEndIdx; i < shadow.shadowedSeqs.length; i += 1) {
      if (eventAt(shadow.shadowedSeqs[i]).type === "tool/result") { endSeqBalanced = shadow.shadowedSeqs[i]; break; }
    }
    const targetNoise = measureSpanSnr(shadow.shadowedSeqs, eventAt).noiseTokens;
    const staleRec = {
      startSeq: shadow.startSeq,
      endSeq: endSeqBalanced,
      seqCount: shadow.shadowedSeqs.indexOf(endSeqBalanced) + 1,
      noiseTokens: Math.round(targetNoise * 0.35),
      memVersion: null,
      dr: { used: true, workingSet: "stale" },
      createdAt: Date.now() - 25000,
    };
    const mLowNoise = pre.diagnoseSubTurnPreMatch(staleRec, shadow, eventAt, null, targetNoise);
    ok(mLowNoise.matched === null && mLowNoise.reason === "low-noise-coverage",
      `high seqRatio + low noiseRatio rejected with low-noise-coverage (got=${mLowNoise.reason}, min=${SUBTURN_PRE_MIN_NOISE_RATIO})`);

    const mGood = pre.diagnoseSubTurnPreMatch({ ...staleRec, noiseTokens: Math.round(targetNoise * 0.70) }, shadow, eventAt, null, targetNoise);
    ok(Boolean(mGood.matched), "high seqRatio + high noiseRatio accepted");

    const mCompat = pre.diagnoseSubTurnPreMatch(staleRec, shadow, eventAt, null, 0);
    ok(Boolean(mCompat.matched), "targetNoiseTokens=0 stays backward-compatible");

    // Rolling refresh MUST trigger when cachedSeqRatio >= 0.65 && cachedNoiseRatio = 0.40 (< 0.65)
    subTurnPreCache.set("ses-w18-match", { ...staleRec, noiseTokens: Math.round(targetNoise * 0.40) });
    const rr = pre.maybeSubTurnPreDistill(session, { step: 16, nodes, eventAt, rollingRefreshMinAgeMs: 15000 });
    ok(rr.started === true && rr.rollingRefresh === true,
      `rolling refresh breaks && deadlock (started=${rr.started}, rolling=${rr.rollingRefresh}, reason=${rr.reason})`);
    await rr.promise;
    ok(rollingRefreshes === 1 && preCalls === 1, "rolling refresh completed once and updated cache");
  }

  console.log("\n3. W18-02 async-only <38% (zero skipped checkpoint spam, hit on 2nd pass)");
  {
    let curPressure = 80000;
    const curWin = 400000; // 20% < 38%
    let llmCalls = 0;
    let shouldFail = false;
    const dist = createDistiller({
      bridgeDir: tmpDir,
      config: { distillCheckpoint: true, llmDistill: true },
      store,
      gateStateFn: () => "on",
      sessionGateFn: () => ({ allowed: true }),
      pressureFn: () => ({ pressureTokens: curPressure, contextWindow: curWin, cacheHitRatio: 0.1 }),
      sessionFileFn: () => path.join(tmpDir, "dummy.zstd"),
      llmDistillFn: async ({ shadow }) => {
        llmCalls += 1;
        if (shouldFail) return { used: false, reason: "timeout", ms: 5 };
        return {
          used: true,
          workingSet: "async-pre-w18",
          parsed: {
            goal: "Wave 18 goal",
            constraints: [],
            decisions: ["keep async-only"],
            progress: ["step 1..12 done"],
            open_issues: [],
            next_step: "run gates",
          },
          span: [shadow.startSeq, shadow.endSeq],
          ms: 3,
        };
      },
      defer: (fn) => fn(),
    });

    const { session } = makeSession("ses-w18-async", 16, 16000);
    const t0 = Date.now();
    const r1 = dist.maybeSubTurnRefresh(session, { step: 16 });
    const elapsed = Date.now() - t0;
    ok(r1.triggered === false && r1.reason === "async-only-awaiting-predistill" && elapsed < 150,
      `cold <38% returns async-only-awaiting-predistill non-blocking (${elapsed}ms)`);
    await dist.drain();
    ok(llmCalls === 1, "background pre-distill ran once");
    const skippedRows = store.listCheckpoints({ sessionId: "ses-w18-async", limit: 20 }).filter((c) => c.status === "skipped");
    ok(skippedRows.length === 0, `zero skipped checkpoint spam in SQLite (got=${skippedRows.length})`);
    const deferSummary = store.getCockpitAnalytics({ range: "24h" }).kvDeferred || {};
    ok((Number(deferSummary.total) || 0) >= 1, `kv_defer_events recorded deferral (total=${deferSummary.total})`);

    // 2nd call hits warm pre-distill cache and applies cleanly
    const r2 = dist.maybeSubTurnRefresh(session, { step: 16 });
    ok(r2.triggered === true, `2nd pass hits warm cache and triggers (reason=${r2.reason})`);
    const res2 = await r2.promise;
    ok(res2 && res2.applied === true && res2.preDistillHit === true && llmCalls === 1,
      `2nd pass applied with preDistillHit=true and zero extra LLM call (applied=${res2?.applied}, hit=${res2?.preDistillHit})`);

    console.log("\n4. W18-03 post-snap low-yield (<50%) defers below 38% and bypasses >=38%");
    const { session: sEta } = makeSession("ses-w18-eta", 16, 16000);
    curPressure = 200000; // tail >> folded -> low eta while ratio = 200/600 = 33% < 38%
    const winEta = 600000;
    const distEta = createDistiller({
      bridgeDir: tmpDir,
      config: { distillCheckpoint: true, llmDistill: true },
      store,
      gateStateFn: () => "on",
      sessionGateFn: () => ({ allowed: true }),
      pressureFn: () => ({ pressureTokens: curPressure, contextWindow: winEta, cacheHitRatio: 0.1 }),
      sessionFileFn: () => path.join(tmpDir, "dummy.zstd"),
      llmDistillFn: async ({ shadow }) => ({
        used: true,
        workingSet: "eta-pre",
        parsed: { progress: ["ok"], next_step: "continue" },
        span: [shadow.startSeq, shadow.endSeq],
        ms: 2,
      }),
      defer: (fn) => fn(),
    });
    const e1 = distEta.maybeSubTurnRefresh(sEta, { step: 16 });
    ok(e1.triggered === false && e1.reason === "async-only-awaiting-predistill", "eta test warms cache first");
    await distEta.drain();
    const e2 = distEta.maybeSubTurnRefresh(sEta, { step: 16 });
    ok(e2.triggered === false && e2.reason === "post-snap-low-yield",
      `post-snap low yield defers below 38% (reason=${e2.reason}, eta=${e2.eta})`);
    const skippedEta = store.listCheckpoints({ sessionId: "ses-w18-eta", limit: 20 }).filter((c) => c.status === "skipped");
    ok(skippedEta.length === 0, "post-snap low-yield deferral writes zero skipped checkpoints");
    // Now raise pressure >= 38% -> bypasses eta gate and applies!
    curPressure = 240000; // 240/600 = 40% >= 38%
    const e3 = distEta.maybeSubTurnRefresh(sEta, { step: 16 });
    ok(e3.triggered === true, "pressureRatio >= 38% bypasses post-snap eta gate");
    const e3Res = await e3.promise;
    ok(e3Res && e3Res.applied === true && typeof e3Res.postSnapEta === "number",
      `applied with postSnapEta telemetry (eta=${e3Res?.postSnapEta})`);

    console.log("\n5. Circuit breaker opens after 2 consecutive pre-distill failures");
    shouldFail = true;
    curPressure = 80000;
    const { session: sCb } = makeSession("ses-w18-cb", 16, 16000);
    const f1 = dist.maybeSubTurnRefresh(sCb, { step: 16 });
    await dist.drain();
    const f2 = dist.maybeSubTurnRefresh(sCb, { step: 16 });
    await dist.drain();
    const f3 = dist.maybeSubTurnRefresh(sCb, { step: 16 });
    if (f3.promise) await f3.promise;
    ok(f1.reason === "async-only-awaiting-predistill" && f2.reason === "async-only-awaiting-predistill" && f3.triggered === true,
      `circuit breaker trips after 2 fails and allows sync fallback (f1=${f1.reason}, f2=${f2.reason}, f3=${f3.triggered})`);
  }

  console.log("\n6. W18-04 compact continuity anchor");
  {
    const base = renderWorkingSet({
      memories: [
        { id: "m1", status: "active", slot: "progress", content: "Updated kv_profile.js" },
        { id: "m2", status: "active", slot: "next_step", content: "Run check-all.mjs" },
      ],
    });
    const noProg = renderWorkingSet({
      memories: [
        { id: "m2", status: "active", slot: "next_step", content: "Run check-all.mjs" },
      ],
    });
    ok(base.text.includes(CONTINUITY_ANCHOR_LINE), "renderWorkingSet appends continuity anchor when progress + next_step exist");
    ok(!noProg.text.includes("[续航]"), "renderWorkingSet omits continuity anchor when progress is empty");
    const deltaTok = estimateTokens(CONTINUITY_ANCHOR_LINE);
    ok(deltaTok > 0 && deltaTok <= 30, `continuity anchor stays compact (${deltaTok} tok <= 30 tok)`);
    const distilled = renderDistilledWorkingSet({
      goal: "Ship W18",
      constraints: [],
      decisions: [],
      progress: ["Updated kv_profile.js"],
      open_issues: [],
      next_step: "Run check-all.mjs",
    }, "");
    ok(distilled.includes(CONTINUITY_ANCHOR_LINE), "renderDistilledWorkingSet mirrors continuity anchor");
  }
} finally {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nWave 18 smoke: ${passed} passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
