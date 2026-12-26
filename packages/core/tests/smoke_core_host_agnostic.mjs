#!/usr/bin/env node
/**
 * smoke_core_host_agnostic.mjs — Wave 3C host-agnostic kernel verification:
 *   1. distillWithLlm() generic `complete` adapter (string + OpenAI/Anthropic usage + Delta + abort timeout)
 *      piped directly from normalizeTranscriptMessages() + selectShadowSpan() with ZERO @resido/dsh dependency.
 *   2. defaultDataRoot() 4-tier host-agnostic resolution (clean ~/.resido/data vs legacy ~/.dsh zero-migration).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeTranscriptMessages } from "../src/transcript.js";
import { selectShadowSpan } from "../src/compact.js";
import { distillWithLlm } from "../src/llm_distill.js";
import { defaultDataRoot, registerDataRootProbe, clearDataRootCache } from "../src/paths.js";
import { openStore } from "../src/store.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

console.log("\n[1] Host-agnostic distillWithLlm({ complete }) — zero DSH / zero bridgeDir");
{
  const msgs = [
    { role: "user", content: "We are migrating payments-api from Redis to SQLite WAL on port 8443." },
    { role: "assistant", content: "Understood. I will keep WAL mode enabled and never bypass TLSv1.3." },
    { role: "user", content: "Run tests on src/payments/store.js and report results." },
    {
      role: "assistant",
      content: "Running payment suite",
      tool_calls: [{ id: "tc1", name: "bash", input: { cmd: "npm test" } }],
    },
    { role: "tool", tool_call_id: "tc1", name: "bash", content: "PASS src/payments/store.test.js (42 tests)\n".repeat(40) },
    { role: "assistant", content: "All 42 payment tests passed." },
    { role: "user", content: "Next: wire Stripe webhook idempotency keys." },
    { role: "assistant", content: "Starting Stripe webhook idempotency implementation." },
  ];
  const { nodes, eventAt } = normalizeTranscriptMessages(msgs);
  const shadow = selectShadowSpan(nodes, eventAt, { keepRecentTurns: 1 });
  ok(shadow && Array.isArray(shadow.shadowedSeqs) && shadow.shadowedSeqs.length >= 4, `selectShadowSpan selected ${shadow?.shadowedSeqs?.length} events`);

  // 1a) String return via top-level `complete` (no session, no bridgeDir, no DSH llm object)
  let seenReq = null;
  const r1 = await distillWithLlm({
    complete: async (req) => {
      seenReq = req;
      return JSON.stringify({
        goal: "Migrate payments-api to SQLite WAL on port 8443",
        constraints: [{ text: "Never bypass TLSv1.3 in payments-api", seqs: [2] }],
        decisions: [{ text: "Use SQLite WAL on port 8443 instead of Redis", seqs: [1] }],
        verified_state: [{ text: "src/payments/store.test.js passed 42 tests", seqs: [5] }],
        open_questions: [],
        next_action: "Implement Stripe webhook idempotency keys",
      });
    },
    provider: "openai",
    model: "gpt-4.1-mini",
    shadow,
    eventAt,
  });
  ok(r1.used === true && r1.provider === "openai" && r1.model === "gpt-4.1-mini" && r1.modelSource === "adapter",
    `distillWithLlm({ complete }) succeeds with string return (provider=${r1.provider}, model=${r1.model})`);
  ok(seenReq && typeof seenReq.system === "string" && typeof seenReq.prompt === "string" && seenReq.signal instanceof AbortSignal,
    "complete adapter receives canonical { system, prompt, messages, maxTokens, signal }");
  ok(r1.usage && r1.usage.source === "estimated" && r1.usage.inputTokens > 0,
    `string return falls back cleanly to estimated usage (in=${r1.usage?.inputTokens})`);
  ok(r1.workingSet.includes("SQLite WAL") && r1.workingSet.includes("TLSv1.3"),
    "rendered workingSet contains structured slots");

  // 1b) Structured return `{ text, usage }` via `llm.complete` with OpenAI usage fields
  const r2 = await distillWithLlm({
    llm: {
      complete: async () => ({
        provider: "anthropic",
        model: "claude-sonnet-4",
        text: JSON.stringify({
          mode: "delta",
          keep: ["M1", "M2"],
          drop: [],
          add: [{ slot: "verified_state", text: "Stripe webhook table created", seqs: [5] }],
          next_action: "Add webhook replay test",
        }),
        usage: { input_tokens: 1200, output_tokens: 180, cache_read_input_tokens: 900 },
      }),
    },
    shadow,
    eventAt,
    existingMemories: [
      { id: "m1", slot: "constraint", content: "Never bypass TLSv1.3" },
      { id: "m2", slot: "decision", content: "Use SQLite WAL on port 8443" },
      { id: "m3", slot: "progress", content: "42 tests passing" },
    ],
  });
  ok(r2.used === true && r2.deltaMode === true && r2.provider === "anthropic" && r2.model === "claude-sonnet-4",
    "llm.complete supports Delta mode and response-level provider/model override");
  ok(r2.usage && r2.usage.source === "provider" && r2.usage.inputTokens === 2100 && r2.usage.cachedInputTokens === 900 && r2.usage.outputTokens === 180,
    `Anthropic additive usage normalized cleanly (in=${r2.usage?.inputTokens}, cached=${r2.usage?.cachedInputTokens}, out=${r2.usage?.outputTokens})`);

  // 1c) Uncooperative callback that ignores AbortSignal still times out cleanly (fail-soft)
  const r3 = await distillWithLlm({
    complete: () => new Promise(() => {}), // intentionally never resolves
    shadow,
    eventAt,
    timeoutMsOverride: 80,
  });
  ok(r3.used === false && r3.reason === "timeout",
    `uncooperative complete callback times out cleanly fail-soft (reason=${r3.reason}, ms=${r3.ms})`);

  // 1d) config: null stays fail-soft (never throws outside try/catch) & explicit provider/model beats session header
  let seenExplicit = null;
  const r4 = await distillWithLlm({
    complete: async (req) => {
      seenExplicit = req;
      return JSON.stringify({ goal: "Test explicit target", constraints: [], decisions: [], verified_state: [], open_questions: [], next_action: "" });
    },
    config: null,
    provider: "openai",
    model: "gpt-4.1-mini",
    session: { requestHeader: () => ({ config: { provider: "anthropic", model: "claude-opus" } }) },
    shadow,
    eventAt,
  });
  ok(r4.used === true && seenExplicit?.provider === "openai" && seenExplicit?.model === "gpt-4.1-mini",
    "config:null stays fail-soft and explicit provider/model overrides session.requestHeader()");
}

console.log("\n[2] Host-agnostic defaultDataRoot() + registerDataRootProbe()");
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resido-paths-3c-"));
  try {
    // 2a) Clean non-DSH host -> ~/.resido/data (core has zero hardcoded .dsh probing)
    const hClean = path.join(tmpRoot, "clean");
    fs.mkdirSync(hClean, { recursive: true });
    ok(defaultDataRoot(hClean) === path.join(hClean, ".resido", "data"),
      "clean non-DSH host defaults to ~/.resido/data (no ~/.dsh created)");

    // 2b) Even if ~/.dsh exists, bare @resido/core stays host-agnostic until a probe is registered
    const hHostDir = path.join(tmpRoot, "host-only");
    fs.mkdirSync(path.join(hHostDir, ".dsh"), { recursive: true });
    ok(defaultDataRoot(hHostDir) === path.join(hHostDir, ".resido", "data"),
      "bare @resido/core ignores ~/.dsh when no host probe is registered");

    // 2c) With a registered probe, DB-first + dir fallback + fallbackDir semantics work cleanly
    const disposeProbe = registerDataRootProbe((homeDir) => {
      const altRoot = path.join(homeDir, ".alt-host");
      const altResido = path.join(altRoot, "resido", "data");
      const altLegacy = path.join(altRoot, "legacy", "data");
      return {
        cacheKey: `test-alt:${altRoot}`,
        dbFiles: [
          { dir: altResido, dbFile: "resido.db" },
          { dir: altLegacy, dbFile: "ledger.db" },
        ],
        dirs: [altResido, altLegacy],
        fallbackDir: fs.existsSync(altRoot) ? altResido : null,
      };
    });
    try {
      const hAlt = path.join(tmpRoot, "alt-fresh");
      fs.mkdirSync(path.join(hAlt, ".alt-host"), { recursive: true });
      ok(defaultDataRoot(hAlt) === path.join(hAlt, ".alt-host", "resido", "data"),
        "registered host probe selects fallbackDir for fresh host install");

      const hLegacy = path.join(tmpRoot, "alt-legacy");
      fs.mkdirSync(path.join(hLegacy, ".alt-host", "legacy", "data"), { recursive: true });
      ok(defaultDataRoot(hLegacy) === path.join(hLegacy, ".alt-host", "legacy", "data"),
        "registered host probe preserves existing legacy directory");

      const hBoth = path.join(tmpRoot, "both");
      fs.mkdirSync(path.join(hBoth, ".resido", "data"), { recursive: true });
      fs.mkdirSync(path.join(hBoth, ".alt-host", "resido", "data"), { recursive: true });
      ok(defaultDataRoot(hBoth) === path.join(hBoth, ".resido", "data"),
        "existing ~/.resido/data takes priority over host probe dirs");

      const hLegacyDb = path.join(tmpRoot, "legacy-db-wins");
      fs.mkdirSync(path.join(hLegacyDb, ".resido", "data"), { recursive: true });
      fs.mkdirSync(path.join(hLegacyDb, ".alt-host", "resido", "data"), { recursive: true });
      fs.mkdirSync(path.join(hLegacyDb, ".alt-host", "legacy", "data"), { recursive: true });
      fs.writeFileSync(path.join(hLegacyDb, ".alt-host", "legacy", "data", "ledger.db"), "");
      ok(defaultDataRoot(hLegacyDb) === path.join(hLegacyDb, ".alt-host", "legacy", "data"),
        "existing legacy DB file takes priority over empty ~/.resido/data dir");

      ok(defaultDataRoot("   ") === defaultDataRoot(os.homedir()),
        "whitespace-only homeDir trims and falls back to os.homedir()");
    } finally {
      disposeProbe();
      clearDataRootCache();
    }
    ok(defaultDataRoot(hHostDir) === path.join(hHostDir, ".resido", "data"),
      "disposing probe restores pure standalone ~/.resido/data default");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log("\n[3] store.getSessionSnapshot() single-row lookup");
{
  const st = openStore(null, { dbPath: ":memory:" });
  try {
    ok(st.getSessionSnapshot("missing-sid") === null, "getSessionSnapshot returns null for unknown session");
    st.upsertSessionSnapshot({
      sessionId: "s-snap-1",
      model: "gpt-4.1",
      turns: 5,
      contextWindow: 200000,
      pressureTokens: 42000,
      pressureRatio: 0.21,
      snr: 0.42,
      noiseBreakdown: { tool: 12000, host: 1000, dup: 0, media: 0 },
    });
    const got = st.getSessionSnapshot("s-snap-1");
    ok(got && got.sessionId === "s-snap-1" && got.snr === 0.42 && got.noiseBreakdown?.tool === 12000,
      `getSessionSnapshot hydrates persisted snapshot cleanly (snr=${got?.snr}, tool=${got?.noiseBreakdown?.tool})`);
  } finally {
    st.close();
  }
}

console.log(`\nsmoke_core_host_agnostic: ${passed} passed, 0 failed.`);
