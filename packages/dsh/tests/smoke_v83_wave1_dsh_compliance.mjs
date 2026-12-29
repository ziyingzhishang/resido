#!/usr/bin/env node
/**
 * smoke_v83_wave1_dsh_compliance.mjs — Wave 1 RTM (W1-03, W1-04, W1-05) verification:
 *   1. W1-03: exports `name`, Standard Schema v1 `Config`, minimal `inject`, and `ctx.effect()` idempotent teardown.
 *   2. W1-04: DSH `TokenMeterPort` prefers `measure()` over lagging `contextPressure()`, preserves zero-pressure
 *      fallback safety, and writes `tokenMeter.estimateMessage()` to `compaction/prune.shadowedTokenCount`.
 *   3. W1-05: `package.json` omits `dsh.client.immediately: true` and `dsh-market.json` matches version.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { name, inject, Config, apply } from "../index.js";
import { createDshTokenMeterPort, createCompatPressureFn } from "../lib/dsh_token_meter.js";
import { collectSnapshot } from "../lib/distill.js";
import { inspectLiveSession } from "../lib/v2_pulse.js";
import { pruneConsumedToolResults } from "../lib/pruner.js";
import { isInternalSystemSession } from "../lib/compact.js";
import { getDefaultMustKeepProvider } from "@resido/core/mustkeep";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DSH_PKG_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DSH_PKG_DIR, "..", "..");

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

console.log("\n[1] W1-03: Exports, Standard Schema v1 Config & minimal inject");
{
  ok(name === "resido", `name === "resido" (got ${name})`);
  assert.deepEqual(inject, ["connection", "sessions"]);
  ok(true, 'inject is strictly ["connection", "sessions"]');

  ok(Config && Config["~standard"] && Config["~standard"].version === 1,
    "Config implements Standard Schema v1");

  const defRes = Config["~standard"].validate(undefined);
  ok(!defRes.issues && defRes.value.distillCheckpoint === true && defRes.value.toolProfile === "core",
    "Config defaults missing input cleanly (toolProfile='core')");

  const okRes = Config["~standard"].validate({ bridgeDir: "/tmp/b", toolProfile: "full", distillCheckpoint: false });
  ok(!okRes.issues && okRes.value.toolProfile === "full" && okRes.value.distillCheckpoint === false,
    "Config passes valid overrides through (toolProfile='full')");

  const bad1 = Config["~standard"].validate({ distillCheckpoint: "yes" });
  ok(Array.isArray(bad1.issues) && bad1.issues[0].path[0] === "distillCheckpoint",
    "Config rejects non-boolean distillCheckpoint");

  const bad2 = Config["~standard"].validate({ toolProfile: "invalid" });
  ok(Array.isArray(bad2.issues) && bad2.issues[0].path[0] === "toolProfile",
    "Config rejects invalid toolProfile");

  const bad3 = Config["~standard"].validate("not-an-object");
  ok(Array.isArray(bad3.issues) && bad3.issues.length > 0,
    "Config rejects non-object input");
}

console.log("\n[2] W1-03: ctx.effect() lifecycle & idempotent dispose");
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w1-life-"));
  const bridge = path.join(tmp, "bridge");
  fs.mkdirSync(bridge, { recursive: true });
  const effectDisposers = [];
  const registeredRoutes = [];
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    connection: { fetch: { register: (spec) => { registeredRoutes.push(spec.path); return () => {}; } } },
    sessions: { list: () => [], get: () => null },
    on: () => () => {},
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === "function") effectDisposers.push(cleanup);
      return cleanup;
    },
  };
  try {
    const dispose = apply(ctx, { bridgeDir: bridge, distillCheckpoint: true });
    const gatePath = path.join(bridge, "data", "plugin_gate");
    ok(fs.readFileSync(gatePath, "utf8").trim() === "on", "apply() sets plugin_gate=on");
    ok(effectDisposers.length >= 1, "apply() registers teardown via ctx.effect()");
    ok(getDefaultMustKeepProvider() !== null, "apply() registers DSH MustKeepProvider");
    ok(isInternalSystemSession("mnemon-run-v1-test") === true, "DSH internal matcher recognizes mnemon-run-*");

    // Simulate Cordis unloading via ctx.effect disposer
    for (const d of effectDisposers) d();
    ok(fs.readFileSync(gatePath, "utf8").trim() === "off", "ctx.effect() teardown sets plugin_gate=off");
    ok(getDefaultMustKeepProvider() === null, "ctx.effect() teardown clears default MustKeepProvider");

    // Calling returned dispose() again must be idempotent and never throw
    dispose();
    ok(true, "returned dispose() is idempotent after ctx.effect() teardown");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("\n[3] W1-04: DSH TokenMeterPort (measure() + estimateMessage())");
{
  const events = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "Run tests" }] } }],
    [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "c1", name: "bash" }] } } }],
    [3, { seq: 3, type: "tool/result", data: { callId: "c1", name: "bash", content: "OK line\n".repeat(1200) } }],
    [4, { seq: 4, type: "assistant/message", data: { message: { content: [{ type: "text", text: "Reviewed bash output." }] } } }],
    [5, { seq: 5, type: "tool/result", data: { callId: "c2", name: "read", content: "a" } }],
    [6, { seq: 6, type: "tool/result", data: { callId: "c3", name: "read", content: "b" } }],
    [7, { seq: 7, type: "tool/result", data: { callId: "c4", name: "read", content: "c" } }],
    [8, { seq: 8, type: "tool/result", data: { callId: "c5", name: "read", content: "d" } }],
  ]);
  const appended = [];
  const session = {
    id: "s-tm-1",
    seq: 9,
    surface: { nodes: [1, 2, 3, 4, 5, 6, 7, 8] },
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (ev) => ev?.data?.message || ev?.data || null,
    append: (type, data, meta) => { appended.push({ type, data, meta }); return { seq: 100 + appended.length }; },
  };

  // Case A: measure() returns fresh post-compaction 18,000 while contextPressure() lags at 64,000
  const tmFresh = {
    measure: () => ({ totalTokens: 18000, surfaceTokens: 17500, surfaceDeltaTokens: -46000, nodes: [{ seq: 3, tokens: 9000, heuristicTokens: 8888 }] }),
    contextPressure: () => ({ pressureTokens: 64000, contextWindow: 128000 }),
    estimateMessage: () => 4321,
  };
  const port = createDshTokenMeterPort({ tokenMeter: tmFresh });
  const compatFn = createCompatPressureFn(port);

  const snap = collectSnapshot(session, { seq: null, data: {} }, {}, compatFn);
  ok(snap.pressure.pressureTokens === 18000 && snap.pressure.contextWindow === 128000 && snap.pressure.capacityBasis === "tokenMeter-measure",
    `collectSnapshot prefers measure()=18000 over lagging contextPressure()=64000 (basis=${snap.pressure.capacityBasis})`);

  const live = inspectLiveSession(session, compatFn);
  ok(live.pressureTokens === 18000 && live.contextWindow === 128000 && live.pressureBasis === "tokenMeter-measure",
    `inspectLiveSession prefers measure()=18000 (basis=${live.pressureBasis})`);

  // Case B: measure() returns 0 (network failure) -> must fall back to surface estimate & keep contextWindow
  const tmZero = {
    measure: () => ({ totalTokens: 0, surfaceTokens: 0, surfaceDeltaTokens: 0, nodes: [] }),
    contextPressure: () => ({ pressureTokens: 0, contextWindow: 200000 }),
  };
  const portZero = createDshTokenMeterPort({ tokenMeter: tmZero });
  const snapZero = collectSnapshot(session, { seq: null, data: {} }, {}, createCompatPressureFn(portZero));
  ok(snapZero.pressure.pressureTokens > 0 && snapZero.pressure.contextWindow === 200000 && snapZero.pressure.capacityBasis === "tokenMeter-surface-fallback",
    `measure()=0 safely falls back to surface estimate (${snapZero.pressure.pressureTokens} tok / 200000)`);

  // Case C: compaction/prune uses tokenMeter.estimateMessage() for shadowedTokenCount
  const pruneRes = pruneConsumedToolResults(session, {
    enabled: true,
    keepRecentToolResults: 4,
    thresholdTokens: 100,
    triggerNoiseTokens: 100,
    kvGateEnabled: false,
    tokenMeterPort: port,
  });
  const pruneEv = appended.find((e) => e.type === "compaction/prune");
  ok(pruneRes.pruned === true && pruneEv && pruneEv.data.shadowedTokenCount === 4321,
    `compaction/prune.shadowedTokenCount uses tokenMeter.estimateMessage() (got ${pruneEv?.data?.shadowedTokenCount})`);
}

console.log("\n[4] W1-05: Manifest & dsh-market.json alignment");
{
  const dshPkg = JSON.parse(fs.readFileSync(path.join(DSH_PKG_DIR, "package.json"), "utf8"));
  const market = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "dsh-market.json"), "utf8"));
  ok(dshPkg?.dsh?.client?.immediately !== true, "packages/dsh/package.json omits dsh.client.immediately=true");
  ok(market?.plugins?.[0]?.versions?.[0]?.version === dshPkg.version,
    `dsh-market.json top version (${market?.plugins?.[0]?.versions?.[0]?.version}) === package.json (${dshPkg.version})`);
}

console.log("\n[5] Regression: Reactive ctx.inject() for late-mounted optional host services");
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-reactive-inj-"));
  const bridge = path.join(tmp, "bridge");
  fs.mkdirSync(bridge, { recursive: true });
  const pendingInjects = [];
  const listeners = new Map();
  const activated = { projDef: null, sysCtx: null, cmd: null, storageName: null, storageSpec: null };
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    connection: { fetch: { register: () => () => {} } },
    sessions: { list: () => [], get: () => null },
    on: (eventName, fn) => {
      if (!listeners.has(eventName)) listeners.set(eventName, []);
      listeners.get(eventName).push(fn);
      return () => {
        const arr = listeners.get(eventName);
        if (arr) {
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        }
      };
    },
    effect: (fn) => fn(),
    inject: (deps, cb) => {
      let cleanup = null;
      pendingInjects.push({ deps, cb: (scope) => { cleanup = cb(scope); } });
      return () => { if (typeof cleanup === "function") cleanup(); };
    },
  };
  try {
    const dispose = apply(ctx, { bridgeDir: bridge, distillCheckpoint: true });
    const statusPath = path.join(bridge, "data", "distill_status.json");
    const sBefore = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    ok(sBefore.tokenMeterReachable === false && sBefore.compactionReachable === false && sBefore.compactionScope === "absent",
      "initial distill_status records optional services absent (compactionScope=absent) before late activation");

    // Attach late agentPresets (without root compaction) to verify isolated realm lookup via serviceFor()
    const presetService = {
      serviceFor: (agent, svc) => (agent?.id === "isolated-agent" && svc === "compaction" ? { run: () => {} } : undefined),
    };
    for (const entry of pendingInjects) {
      if (entry.deps.length === 1 && entry.deps[0] === "agentPresets") {
        entry.cb({ agentPresets: presetService });
      }
    }

    // Fire agent/created where agent.ctx.compaction is undefined (real Cordis isolate realm behavior)
    for (const fn of listeners.get("agent/created") || []) {
      fn({ agent: { id: "isolated-agent", ctx: {} } });
    }
    const sPreset = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    ok(sPreset.compactionReachable === true && sPreset.compactionScope === "agent-preset",
      "agent/created resolves isolated compaction via agentPresets.serviceFor(agent, 'compaction')");

    // Simulate DSH activating optional services after apply()
    const lateServices = {
      tokenMeter: { measure: () => ({ totalTokens: 1234, surfaceTokens: 1200 }), contextPressure: () => ({ pressureTokens: 1234, contextWindow: 128000 }) },
      compaction: { run: () => {} },
      sessionProjections: { register: (def) => { activated.projDef = def; return { dispose: () => {} }; } },
      systemPrompt: { context: (spec) => { activated.sysCtx = spec; return () => {}; } },
      commands: { register: (spec) => { activated.cmd = spec; return () => {}; } },
      storageDomain: { open: (spec) => { activated.storageName = spec.name; activated.storageSpec = spec; return { get: () => undefined, set: () => {}, close: () => {} }; } },
    };
    for (const entry of pendingInjects) {
      if (entry.deps.every((d) => Object.hasOwn(lateServices, d))) {
        entry.cb(Object.fromEntries(entry.deps.map((d) => [d, lateServices[d]])));
      }
    }

    const sAfter = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    ok(sAfter.tokenMeterReachable === true, "late tokenMeter flips tokenMeterReachable=true in distill_status.json");
    ok(sAfter.compactionReachable === true && sAfter.compactionScope === "root",
      "late root compaction upgrades compactionScope to root in distill_status.json");
    ok(activated.projDef && activated.projDef.key === "resido-governance" && activated.projDef.wire.summary === false,
      "late sessionProjections registers resido-governance with wire.summary=false");
    ok(activated.sysCtx && activated.sysCtx.name === "resido:live-memory",
      "late systemPrompt registers resido:live-memory");
    ok(activated.cmd && activated.cmd.name === "resido",
      "late commands registers /resido");
    ok(activated.storageName === "resido_runtime"
      && activated.storageSpec?.tables?.state
      && typeof activated.storageSpec.tables.state.valueSchema?.parse === "function",
      "late storageDomain opens resido_runtime with tables.state.valueSchema");
    dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`\nsmoke_v83_wave1_dsh_compliance: ${passed} passed, 0 failed.`);
