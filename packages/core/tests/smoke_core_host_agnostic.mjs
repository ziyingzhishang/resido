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
import { defaultDataRoot } from "../src/paths.js";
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

console.log("\n[2] Host-agnostic defaultDataRoot() 4-tier resolution (zero ~/.dsh pollution + zero migration)");
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resido-paths-3c-"));
  try {
    // 2a) Clean non-DSH host -> ~/.resido/data
    const hClean = path.join(tmpRoot, "clean");
    fs.mkdirSync(hClean, { recursive: true });
    ok(defaultDataRoot(hClean) === path.join(hClean, ".resido", "data"),
      "clean non-DSH host defaults to ~/.resido/data (no ~/.dsh created)");

    // 2b) Fresh DSH host (~/.dsh exists) -> ~/.dsh/resido/data
    const hDsh = path.join(tmpRoot, "dsh-fresh");
    fs.mkdirSync(path.join(hDsh, ".dsh"), { recursive: true });
    ok(defaultDataRoot(hDsh) === path.join(hDsh, ".dsh", "resido", "data"),
      "fresh DSH host defaults to ~/.dsh/resido/data for single-DB sharing");

    // 2c) Legacy DSH host (~/.dsh/contextledger/data exists) -> zero-migration preserve
    const hLegacy = path.join(tmpRoot, "dsh-legacy");
    fs.mkdirSync(path.join(hLegacy, ".dsh", "contextledger", "data"), { recursive: true });
    ok(defaultDataRoot(hLegacy) === path.join(hLegacy, ".dsh", "contextledger", "data"),
      "legacy ~/.dsh/contextledger/data preserved with zero migration");

    // 2d) Existing ~/.resido/data wins even if ~/.dsh is installed later (prevents split-brain)
    const hBoth = path.join(tmpRoot, "both");
    fs.mkdirSync(path.join(hBoth, ".resido", "data"), { recursive: true });
    fs.mkdirSync(path.join(hBoth, ".dsh", "resido", "data"), { recursive: true });
    ok(defaultDataRoot(hBoth) === path.join(hBoth, ".resido", "data"),
      "existing ~/.resido/data takes priority even if ~/.dsh also exists");

    // 2e) Empty new dirs MUST NOT shadow an existing legacy ~/.dsh/contextledger/data/ledger.db (zero-migration)
    const hLegacyDb = path.join(tmpRoot, "legacy-db-wins");
    fs.mkdirSync(path.join(hLegacyDb, ".resido", "data"), { recursive: true });
    fs.mkdirSync(path.join(hLegacyDb, ".dsh", "resido", "data"), { recursive: true });
    fs.mkdirSync(path.join(hLegacyDb, ".dsh", "contextledger", "data"), { recursive: true });
    fs.writeFileSync(path.join(hLegacyDb, ".dsh", "contextledger", "data", "ledger.db"), "");
    ok(defaultDataRoot(hLegacyDb) === path.join(hLegacyDb, ".dsh", "contextledger", "data"),
      "existing legacy ledger.db takes priority over empty ~/.resido/data or ~/.dsh/resido/data dirs");

    // 2f) Whitespace homeDir falls back cleanly to os.homedir()
    ok(defaultDataRoot("   ") === defaultDataRoot(os.homedir()),
      "whitespace-only homeDir trims and falls back to os.homedir()");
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
