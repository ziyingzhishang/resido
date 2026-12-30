#!/usr/bin/env node
/**
 * smoke_v86_wave11_v07.mjs — Wave 11 DSH adapter & UX regression tests:
 *   1. Default toolProfile="core" (3 tools) vs explicit toolProfile="full" (7 tools)
 *   2. /resido pin [project], forget, undo, why, handoff commands (+ error paths)
 *   3. Provider-aware pruner & image/offload warm-cache guard (Anthropic vs DeepSeek)
 *   4. SettingsPresetHero & AdvancedSettingsDrawer present in built client.js + 5-locale parity
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore } from "@resido/core/store";
import { registerTools } from "../core/tools.js";
import { registerResidoCommands } from "../lib/dsh_commands.js";
import { createIntraTurnPruner } from "../lib/pruner.js";
import { resolveSessionModel } from "../lib/distill_predistill.js";
import { evaluateSnrTrigger } from "@resido/core/snr";
import { createPushRecall } from "../lib/recall.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DSH_ROOT = path.resolve(__dirname, "..");

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v86-w11-"));
try {
  const bridgeDir = path.join(tmp, "bridge");
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.writeFileSync(path.join(bridgeDir, "plugin_gate"), "on", "utf8");
  const store = openStore(path.join(tmp, "data"), { dbPath: path.join(tmp, "data", "resido.db"), autoMigrate: false });

  // [1] toolProfile default = "core" (3 tools) vs explicit "full" (7 tools)
  const coreNames = [];
  const fullNames = [];
  registerTools({ tools: { register: (t) => { coreNames.push(t.name); return () => {}; } } }, { bridgeDir, store });
  registerTools({ tools: { register: (t) => { fullNames.push(t.name); return () => {}; } } }, { bridgeDir, store, toolProfile: "full" });
  ok(coreNames.length === 3, `default toolProfile='core' registers 3 tools (got ${coreNames.join(",")})`);
  ok(fullNames.length === 7, `explicit toolProfile='full' registers 7 tools (got ${fullNames.join(",")})`);

  // [2] /resido pin, forget, undo, why, handoff
  let cmdDef = null;
  const disposeCmd = registerResidoCommands(
    { commands: { register: (d) => { cmdDef = d; return () => {}; } } },
    { bridgeDir, store, gateStateFn: () => "on" },
  );
  ok(cmdDef && cmdDef.name === "resido", "/resido registered");
  const pinEmpty = await cmdDef.handler({ rawInput: "pin", sessionId: "ses-cmd" });
  ok(pinEmpty.kind === "error", "/resido pin without text returns error");
  const pinOk = await cmdDef.handler({ rawInput: "pin project Never push directly to main", sessionId: "ses-cmd", session: { id: "ses-cmd", header: { cwd: "/repo/app" } } });
  ok(pinOk.kind === "success" && pinOk.text.includes("scope=project"), "/resido pin project creates project-scoped locked rule");
  const forgetOk = await cmdDef.handler({ rawInput: "forget Never push directly", sessionId: "ses-cmd", session: { id: "ses-cmd", header: { cwd: "/repo/app" } } });
  ok(forgetOk.kind === "success" && forgetOk.text.includes("/resido undo"), "/resido forget archives rule and hints undo");
  const forgetMiss = await cmdDef.handler({ rawInput: "forget non-existent-xyz-999", sessionId: "ses-cmd" });
  ok(forgetMiss.kind === "error", "/resido forget missing item returns error");
  const undoOk = await cmdDef.handler({ rawInput: "undo", sessionId: "ses-cmd" });
  ok(undoOk.kind === "success", "/resido undo restores last curated memory");
  const handoffOk = await cmdDef.handler({ rawInput: "handoff", sessionId: "ses-cmd", session: { id: "ses-cmd", header: { cwd: "/repo/app" } } });
  ok(handoffOk.kind === "success" && handoffOk.text.includes("Resido"), "/resido handoff emits Markdown handoff brief");
  fs.writeFileSync(path.join(bridgeDir, "distill_status.json"), JSON.stringify({ lastSnrEval: { reason: "kv-changepoint-deferred", snr: 0.21, noiseTokens: 15000, kvProfile: "anthropic", changePointScore: 0.14, thrashingDetected: false } }), "utf8");
  const whyOk = await cmdDef.handler({ rawInput: "why", sessionId: "ses-cmd" });
  ok(whyOk.kind === "success" && whyOk.text.includes("kv-changepoint-deferred") && whyOk.text.includes("kvProfile=anthropic") && whyOk.text.includes("cp=0.14"), "/resido why explains latest SNR/KV profile & changePoint decision");
  disposeCmd();

  // [3] Provider-aware pruner middleware warm-cache guard
  const makeBigLogSession = (id) => {
    const big = Array.from({ length: 800 }, (_, i) => `2026-12-29T00:00:${String(i % 60).padStart(2, "0")}Z INFO build step ${i} ok`).join("\n");
    const evs = new Map();
    let seq = 1;
    const nodes = [];
    const push = (type, data) => { const s = seq++; evs.set(s, { seq: s, type, data }); nodes.push(s); return s; };
    push("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "Run builds" }] });
    for (let k = 0; k < 4; k += 1) {
      push("assistant/message", { message: { role: "assistant", usage: { inputTokens: 80000, cachedInputTokens: 72000, outputTokens: 200 }, content: [{ type: "tool-call", id: `c${k}`, name: "bash", input: { cmd: `build-${k}` } }] } });
      push("tool/result", { message: { role: "tool", source: { kind: "tool", callId: `c${k}`, toolName: "bash" }, content: [{ type: "text", text: big }] } });
    }
    push("assistant/message", { message: { role: "assistant", usage: { inputTokens: 90000, cachedInputTokens: 82000, outputTokens: 200 }, content: [{ type: "text", text: "Done." }] } });
    return {
      id,
      header: { cwd: "/repo/app" },
      surface: { nodes },
      eventAt: (s) => evs.get(s),
      append(type, data, opts) {
        const s = seq++; evs.set(s, { seq: s, type, data });
        if (opts?.surfaceOp?.op === "replace") {
          const i = nodes.indexOf(opts.surfaceOp.startSeq);
          if (i >= 0) nodes.splice(i, 1, s);
        }
        return s;
      },
    };
  };
  const pruner = createIntraTurnPruner({ bridgeDir, store, gateStateFn: () => "on", sessionFileFn: () => null, now: () => Date.now() });
  const claudeSess = makeBigLogSession("ses-claude-warm");
  let nextCalled = false;
  await pruner.middleware({ agent: { session: claudeSess, model: { id: "claude-sonnet-4" }, contextWindow: 1000000 }, step: 5 }, () => { nextCalled = true; });
  ok(nextCalled && store.listCheckpoints({ sessionId: "ses-claude-warm", limit: 5 }).length === 0, "Anthropic warm low-pressure skips mid-stream prune");
  ok(store.getKvDeferSummary({ sessionId: "ses-claude-warm" }).pruner >= 1 && store.getCockpitAnalytics({ range: "24h" }).kvDeferred.total >= 1, "KV deferral recorded in kv_defer_events and surfaced in cockpit analytics");

  // [4] client.js contains SettingsPresetHero & AdvancedSettingsDrawer + scrollable .clst-scroll + 5-locale parity
  const clientSrc = fs.readFileSync(path.join(DSH_ROOT, "client.js"), "utf8");
  ok(clientSrc.includes("SettingsPresetHero") && clientSrc.includes("AdvancedSettingsDrawer"), "client.js bundles SettingsPresetHero & AdvancedSettingsDrawer");
  ok(clientSrc.includes("clst-scroll") && clientSrc.includes("overflow-y: auto"), "client.js includes scrollable .clst-scroll wrapper for Settings modal");
  ok(clientSrc.includes("ck3.kvGuard"), "client.js includes ck3.kvGuard telemetry display");
  const locDir = path.join(DSH_ROOT, "src", "client", "locales");
  const locNames = ["zh-CN.json", "en.json", "zh-HK.json", "zh-TW.json", "ja.json"];
  const keyCounts = locNames.map((n) => Object.keys(JSON.parse(fs.readFileSync(path.join(locDir, n), "utf8"))).length);
  ok(keyCounts.every((c) => c === keyCounts[0] && c >= 1378), `all 5 locales in parity (${keyCounts.join("/")})`);

  // [5] Wave 12: resolveSessionModel -> distinct provider kvProfile routing + PushRecall async embedding hook
  const mAnth = resolveSessionModel({ requestContext: () => ({ model: "claude-sonnet-4" }) });
  const mDeep = resolveSessionModel({ requestHeader: () => ({ config: { model: "deepseek-chat" } }) });
  const mOai = resolveSessionModel({ header: { model: "gpt-4.1" } });
  const mObj = resolveSessionModel({}, null, { model: { id: "claude-sonnet-4" } });
  ok(mAnth === "claude-sonnet-4" && mDeep === "deepseek-chat" && mOai === "gpt-4.1" && mObj === "claude-sonnet-4", "resolveSessionModel resolves strings and DSH model objects (never [object Object])");
  const evAnth = evaluateSnrTrigger({ nodes: [], eventAt: () => null, model: mAnth });
  const evDeep = evaluateSnrTrigger({ nodes: [], eventAt: () => null, model: mDeep });
  const evOai = evaluateSnrTrigger({ nodes: [], eventAt: () => null, model: mOai });
  ok(evAnth.kvProfile?.id === "anthropic" && evDeep.kvProfile?.id === "deepseek" && evOai.kvProfile?.id === "openai", "evaluateSnrTrigger exposes distinct kvProfile per provider model");
  // Wave 13.5: non-Anthropic sessions still emit changePoint & thrashing telemetry
  const evDeepCp = evaluateSnrTrigger({ nodes: claudeSess.surface.nodes, eventAt: claudeSess.eventAt, model: "deepseek-v4-flash" });
  const cpNodes = Array.from({ length: 8 }, (_, i) => i + 1);
  const cpEvs = (s) => ({ seq: s, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", name: "bash", input: { cmd: `step-${s}` } }] } } });
  const evDeepTool = evaluateSnrTrigger({ nodes: cpNodes, eventAt: cpEvs, model: "deepseek-v4-flash" });
  ok(evDeepCp.kvProfile?.id === "deepseek" && evDeepTool.changePoint && typeof evDeepTool.changePoint.score === "number" && evDeepTool.thrashing && typeof evDeepTool.thrashing.detected === "boolean", "DeepSeek emits real changePoint & thrashing telemetry");

  let embCalls = 0;
  const mockEmbPort = {
    isAvailable: () => true,
    modelId: "mock-w12",
    embed: async (inputs) => {
      embCalls += 1;
      return inputs.map(() => [1, 0, 0]);
    },
  };
  const recallDisabled = createPushRecall({ bridgeDir, store, gateStateFn: () => "on", sessionFileFn: () => null, embeddingPort: { isAvailable: () => false, embed: async () => { embCalls += 100; return []; } } });
  const recallEnabled = createPushRecall({ bridgeDir, store, gateStateFn: () => "on", sessionFileFn: () => null, embeddingPort: mockEmbPort });
  store.createMemory({ sessionId: "ses-rec-w12", scope: "session", slot: "decision", content: "Use WAL mode for concurrent reads", userLocked: true, origin: "user" });
  const payloadW12 = { step: 1, turn: 1, agent: { session: { id: "ses-rec-w12", header: { cwd: "/repo/app" }, surface: { nodes: [] }, eventAt: () => null } } };
  const nextDecision = () => ({ kind: "enter", messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Check concurrent read settings" }] }] });
  await recallDisabled.middleware(payloadW12, nextDecision);
  ok(embCalls === 0, "disabled embeddingPort is never invoked (0 overhead)");
  await recallEnabled.middleware(payloadW12, nextDecision);
  ok(embCalls >= 1, "enabled embeddingPort executes async RRF recall path");

  store.close();
  console.log(`[smoke_v86_wave11_v07] PASS (${passed} assertions)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
