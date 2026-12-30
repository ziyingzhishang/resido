/**
 * smoke_v87_wave14_predistill_rolling.mjs — Wave 14 (W14-01 & W14-03) verification:
 *   1. Sub-turn rolling pre-distill refresh replaces stale low-coverage cache (<65%)
 *      so later sub-turn hits preDistillHit instead of falling back to sync LLM.
 *   2. Pre-LLM race guard skips stale snr-degraded requests at 0ms (0 LLM calls) when
 *      surface changed or active turn progressed before calling LLM.
 *   3. DSH HTTP API: GET /api/resido/v2/hygiene & POST /api/resido/v2/actions { action: "run-hygiene" }
 *      respect dry-run default and apply:true with user_locked=1 exemption.
 *   4. @resido/mcp `hygiene` CLI helper & @resido/claude `hygiene` subcommand (cold-start read-only safe).
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore } from "../lib/store.js";
import { createPreDistiller } from "../lib/distill_predistill.js";
import { createDistillPipeline } from "../lib/distill_pipeline.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { runHygieneCommand } from "../../mcp/lib/inspect.mjs";
import { dispatchClaudeHook } from "../../claude/src/hooks.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w14-dsh-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "engine_v2"), "on\n");

function buildToolLoopEvents(pairCount, charsPerResult = 3600) {
  const events = new Map();
  const nodes = [];
  let seq = 1;
  events.set(seq, { seq, type: "user/message", data: { source: { kind: "user" }, content: "Start deep repo audit" } });
  nodes.push(seq++);
  for (let i = 0; i < pairCount; i += 1) {
    const cid = `call-${i}`;
    events.set(seq, {
      seq,
      type: "assistant/message",
      data: { message: { role: "assistant", content: [{ type: "tool-call", id: cid, name: "read_file", input: `{"path":"src/f${i}.js"}` }] } },
    });
    nodes.push(seq++);
    events.set(seq, {
      seq,
      type: "tool/result",
      data: { message: { role: "tool", source: { kind: "tool", callId: cid }, content: [{ type: "text", text: `file_${i}_` + "x".repeat(charsPerResult) }] } },
    });
    nodes.push(seq++);
  }
  return { events, nodes };
}

try {
  const store = openStore(bridge);

  // [1] Sub-turn rolling pre-distill refresh
  const sid = "ses-w14-rolling";
  const subTurnPreCache = new Map();
  const subTurnPreInflight = new Map();
  const lastSubTurnAtBySid = new Map();
  const preDistillCache = new Map();
  const preDistillInflight = new Map();
  let rollingCount = 0;
  let preDistillCalls = 0;

  const { nodes: nLarge, events: eLarge } = buildToolLoopEvents(32, 12000);
  const sess = {
    id: sid,
    header: { id: sid, cwd: tmp },
    surface: { nodes: nLarge },
    eventAt: (sq) => eLarge.get(sq),
  };

  // Seed a stale cached prefix covering only first 6 nodes (<< 65% of ~40 foldable nodes)
  subTurnPreCache.set(sid, {
    startSeq: 1,
    endSeq: 9,
    seqCount: 9,
    noiseTokens: 3000,
    memVersion: store.getMemoryVersion(sid, { projectKey: tmp }),
    dr: { used: true, workingSet: "stale pre", parsed: { progress: ["step 1"] }, ms: 10 },
    createdAt: Date.now() - 25000,
  });

  const pre = createPreDistiller({
    bridgeDir: bridge,
    config: {},
    gateStateFn: () => "on",
    sessionGateFn: () => ({ allowed: true }),
    sessionFileFn: () => path.join(tmp, "dummy.zstd"),
    pressureFn: () => ({ pressureTokens: 90000, contextWindow: 128000, cacheHitRatio: 0.1 }),
    llm: null,
    llmDistillFn: async ({ shadow }) => {
      preDistillCalls += 1;
      return { used: true, workingSet: "fresh rolling pre", parsed: { progress: ["refreshed"] }, span: [shadow.startSeq, shadow.endSeq], ms: 5 };
    },
    isV2Mode: () => true,
    getV2Store: () => store,
    isDistillSwitchExplicitlyOff: () => false,
    isInComp: () => false,
    activeSessions: new Set(),
    inflight: new Set(),
    preDistillCache,
    preDistillInflight,
    subTurnPreCache,
    subTurnPreInflight,
    lastSubTurnAtBySid,
    PRE_DISTILL_TTL_MS: 600000,
    SUBTURN_PRE_TTL_MS: 300000,
    sessionIdOf: (s) => s.id,
    collectSnapshot: () => ({ pressure: { pressureTokens: 90000, contextWindow: 128000, cacheHitRatio: 0.1 } }),
    isExecutionPlanProtectEnabled: () => false,
    readToolClassOverrides: () => ({}),
    writeStatus: () => {},
    getRefreshPipeline: () => async () => ({ applied: false }),
    onSubTurnRollingRefresh: () => { rollingCount += 1; },
    log: () => {},
  });

  const rollRes = pre.maybeSubTurnPreDistill(sess, {
    step: 26,
    nodes: nLarge,
    eventAt: (sq) => eLarge.get(sq),
    snap0: { pressure: { pressureTokens: 90000, contextWindow: 128000, cacheHitRatio: 0.1 } },
    rollingRefreshMinAgeMs: 15000,
  });
  ok(rollRes.started === true && rollRes.rollingRefresh === true, `rolling refresh triggered when cache coverage < 65% (${JSON.stringify({ started: rollRes.started, rollingRefresh: rollRes.rollingRefresh, reason: rollRes.reason })})`);
  await rollRes.promise;
  ok(rollingCount === 1 && preDistillCalls === 1, `rolling refresh counter incremented (rolling=${rollingCount}, calls=${preDistillCalls})`);
  const refreshed = subTurnPreCache.get(sid);
  ok(refreshed && refreshed.seqCount > 8 && refreshed.dr.workingSet === "fresh rolling pre",
    `stale cache replaced with fresh high-coverage prefix (seqCount=${refreshed?.seqCount})`);

  // Calling again immediately stays cached (no storm)
  const skipRes = pre.maybeSubTurnPreDistill(sess, {
    step: 26,
    nodes: nLarge,
    eventAt: (sq) => eLarge.get(sq),
    snap0: { pressure: { pressureTokens: 90000, contextWindow: 128000, cacheHitRatio: 0.1 } },
    rollingRefreshMinAgeMs: 15000,
  });
  ok(skipRes.started === false && skipRes.reason === "already-cached", `fresh cache skips redundant refresh (${skipRes.reason})`);

  // [2] Pre-LLM race guard skips stale snr-degraded requests with 0 LLM calls
  let llmCalls = 0;
  const raceSid = "ses-w14-race";
  const raceEvents = new Map([
    [1, { seq: 1, type: "user/message", content: [{ type: "text", text: "Turn 1" }] }],
    [2, { seq: 2, type: "assistant/message", content: [{ type: "text", text: "Reply 1" }] }],
    [3, { seq: 3, type: "user/message", content: [{ type: "text", text: "Turn 2" }] }],
    [4, { seq: 4, type: "assistant/message", content: [{ type: "text", text: "Reply 2 (already progressing!)" }] }],
  ]);
  const raceSess = {
    id: raceSid,
    header: { id: raceSid, cwd: tmp },
    surface: { nodes: [1, 2, 3, 4] },
    eventAt: (sq) => raceEvents.get(sq),
  };
  const { refreshPipeline } = createDistillPipeline({
    bridgeDir: bridge,
    config: {},
    gateStateFn: () => "on",
    sessionGateFn: () => ({ allowed: true }),
    sessionFileFn: () => path.join(tmp, "dummy.zstd"),
    llm: null,
    llmDistillFn: async () => { llmCalls += 1; return { used: true, workingSet: "should-not-run", parsed: {} }; },
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "" }),
    resolveSessionCwd: () => tmp,
    beforeFoldFlushFn: () => {},
    isV2Mode: () => true,
    getV2Store: () => store,
    isInComp: () => false,
    activeSessions: new Set(),
    mine: new Set(),
    preDistillCache: new Map(),
    preDistillInflight: new Map(),
    subTurnPreCache: new Map(),
    subTurnPreInflight: new Map(),
    lastSubTurnAtBySid: new Map(),
    lastFoldAtBySid: new Map(),
    PRE_DISTILL_TTL_MS: 600000,
    KEEP_RECENT_TURNS: 1,
    DISTILL_VER: "test",
    spanMatchesPre: () => false,
    matchSubTurnPre: () => null,
    sessionIdOf: (s) => s.id,
    isRealUserTurnEvent: (e) => e && e.type === "user/message",
    isExecutionPlanProtectEnabled: () => false,
    readToolClassOverrides: () => ({}),
    shadowPriceTokens: () => ({ total: 10000 }),
    estimateTokens: (s) => Math.ceil(String(s || "").length / 3),
    watermarkLine: () => "",
    writeStatus: () => {},
    audit: () => {},
    scheduleDeferred: () => {},
    log: () => {},
  });
  const raceRes = await refreshPipeline(
    raceSess,
    { triggerSource: "snr-degraded", triggerBasis: "test", pressure: { pressureTokens: 80000, contextWindow: 128000 } },
    "test",
    null,
    null,
    { bypassMinInterval: true, originTurnSeq: 3, keepRecentTurns: 1 },
  );
  ok(raceRes.applied === false && raceRes.reason === "turn-progressed-pre-llm" && llmCalls === 0,
    `pre-LLM guard skips stale snr-degraded with 0 LLM calls (reason=${raceRes.reason}, calls=${llmCalls})`);

  // [3] DSH HTTP hygiene routes (GET /v2/hygiene & POST /v2/actions run-hygiene)
  store.createMemory({
    sessionId: "s-api", scope: "project", projectKey: tmp, slot: "constraint",
    content: "M5评审工作台里程碑关闭，不再作为当前活跃指导依据", origin: "llm",
  });
  const lockedRule = store.createMemory({
    sessionId: "s-api", scope: "project", projectKey: tmp, slot: "constraint",
    content: "旧约束已退役（用户锁定保留）", userLocked: true, origin: "user",
  });
  const routes = new Map();
  registerV2Routes(
    { connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } } },
    { bridgeDir: bridge, store, enablePulseTimer: false, resolveSessionCwd: () => tmp },
  );
  const getHyg = await routes.get("/api/resido/v2/hygiene").fetch(new Request(`http://127.0.0.1/api/resido/v2/hygiene?projectKey=${encodeURIComponent(tmp)}`));
  const hygJson = await getHyg.json();
  ok(hygJson.dryRun === true && hygJson.totalIssues === 1, `GET /api/resido/v2/hygiene reports 1 issue read-only (got ${hygJson.totalIssues})`);

  const postDry = await routes.get("/api/resido/v2/actions").fetch(new Request("http://127.0.0.1/api/resido/v2/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "run-hygiene", projectKey: tmp }),
  }));
  const dryJson = await postDry.json();
  ok(dryJson.dryRun === true && dryJson.applied === false && dryJson.totalIssues === 1, "POST run-hygiene defaults to dry-run");

  const postApply = await routes.get("/api/resido/v2/actions").fetch(new Request("http://127.0.0.1/api/resido/v2/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "run-hygiene", projectKey: tmp, apply: true }),
  }));
  const applyJson = await postApply.json();
  ok(applyJson.applied === true && applyJson.appliedCount === 1 && store.getMemory(lockedRule.id).status === "active",
    "POST run-hygiene apply:true cleans issue and exempts user_locked=1");

  // [4] @resido/mcp & @resido/claude hygiene CLI (including cold-start read-only check)
  const missingDb = path.join(tmp, "never-created.db");
  const claudeCold = dispatchClaudeHook("hygiene", { dbPath: missingDb, projectKey: tmp });
  ok(claudeCold.dbExists === false && !fs.existsSync(missingDb), "@resido/claude hygiene cold-start never creates missing DB");

  const mcpDry = runHygieneCommand({ dbPath: store.dbPath, projectKey: tmp, apply: false });
  ok(mcpDry.dryRun === true && mcpDry.totalIssues === 0, "resido-mcp hygiene dry-run sees 0 remaining issues");

  store.close();
  console.log(`[smoke_v87_wave14_predistill_rolling] PASS (${passed} assertions)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
