#!/usr/bin/env node
/**
 * smoke_core_transcript.mjs — Standalone @resido/core/transcript normalization & cross-core pipeline suite.
 *
 * Verifies OpenAI / Anthropic / MCP message normalization, tool-call pairing balance,
 * usage & checkpoint preservation, and direct zero-DSH piping into @resido/core/snr + @resido/core/pruner.
 */
import assert from "node:assert/strict";
import { normalizeTranscriptMessages, extractEventPlainText } from "../src/transcript.js";
import { evaluateSnrTrigger, measureSurfaceUsage } from "../src/snr.js";
import { selectPrunableToolResults, planPruneBatch } from "../src/pruner.js";
import { selectShadowSpan, eventDelta } from "../src/compact.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

console.log("\n[1] OpenAI tool_calls + usage + checkpoint normalization");
{
  const msgs = [
    { role: "system", content: "You are an engineer." },
    { role: "user", content: "[Working Set Checkpoint]\n- goal: ship v0.5", is_checkpoint: true },
    { role: "user", content: "Inspect build logs" },
    {
      role: "assistant",
      content: "Running bash",
      tool_calls: [{ id: "call_1", function: { name: "bash", arguments: '{"cmd":"cat build.log"}' } }],
      usage: { prompt_tokens: 18000, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 14000 } },
    },
    { role: "tool", tool_call_id: "call_1", name: "bash", content: "build warning line\n".repeat(400) },
    { role: "assistant", content: "Found 400 warnings in build.log." },
  ];
  const norm = normalizeTranscriptMessages(msgs);
  ok(norm.nodes.length === 6 && norm.events.size === 6, `produces 6 balanced nodes (${norm.nodes.length})`);
  ok(norm.eventAt(1)?.type === "system/message", "system role maps to system/message");
  ok(norm.eventAt(2)?.data?.source?.kind === "compact-checkpoint", "is_checkpoint maps to compact-checkpoint");
  ok(norm.eventAt(4)?.data?.message?.content?.[1]?.type === "tool-call"
    && norm.eventAt(4)?.data?.message?.content?.[1]?.input?.cmd === "cat build.log",
    "OpenAI tool_calls JSON arguments parsed into tool-call input");
  ok(norm.eventAt(5)?.type === "tool/result" && norm.eventAt(5)?.data?.callId === "call_1",
    "tool role maps to tool/result preserving callId");

  const uSnap = measureSurfaceUsage(norm.nodes, norm.eventAt);
  ok(uSnap.found && uSnap.cacheReadTokens === 14000 && uSnap.totalTokens > 18000 && Math.abs(uSnap.cacheHitRatio - (14000 / 18000)) < 0.01,
    `measureSurfaceUsage reads normalized OpenAI usage + tail (total=${uSnap.totalTokens}, cached=${uSnap.cacheReadTokens}, hit=${uSnap.cacheHitRatio})`);
}

console.log("\n[2] Anthropic tool_use blocks + unpaired tool role auto-balancing");
{
  const msgs = [
    { role: "user", content: "Check config" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Reading config" },
        { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "config.json" } },
      ],
    },
    { role: "tool", tool_call_id: "tu_1", name: "read_file", content: '{"port":8080}' },
    // Unpaired tool result without a preceding assistant tool_call
    { role: "tool", name: "bash", content: "orphaned stdout payload" },
    { role: "assistant", content: "Config verified." },
  ];
  const norm = normalizeTranscriptMessages(msgs);
  const evList = [...norm.events.values()];
  const toolCalls = evList.filter((e) =>
    e.type === "assistant/message" && Array.isArray(e.data?.message?.content)
      && e.data.message.content.some((b) => b.type === "tool-call")
  );
  const toolResults = evList.filter((e) => e.type === "tool/result");
  ok(toolCalls.length === 2 && toolResults.length === 2,
    `balances Anthropic tool_use + unpaired tool result (${toolCalls.length} calls / ${toolResults.length} results)`);
  ok(extractEventPlainText(norm.eventAt(2)).includes("Reading config"),
    "extractEventPlainText extracts text from structured Anthropic content blocks");
}

console.log("\n[3] Direct zero-DSH piping into @resido/core/snr + @resido/core/pruner");
{
  const msgs = [{ role: "user", content: "Run diagnostics across 6 services" }];
  for (let i = 0; i < 6; i++) {
    msgs.push({
      role: "assistant",
      content: `Checking service ${i}`,
      tool_calls: [{ id: `c_${i}`, name: "bash", input: { cmd: `check_${i}` } }],
    });
    msgs.push({
      role: "tool",
      tool_call_id: `c_${i}`,
      name: "bash",
      content: `service_${i} verbose diagnostic log row details\n`.repeat(350),
    });
  }
  msgs.push({ role: "assistant", content: "All 6 services checked." });

  const { nodes, eventAt, session } = normalizeTranscriptMessages(msgs);
  const snr = evaluateSnrTrigger({ nodes, eventAt, contextWindow: 128000 });
  ok(snr.metrics && snr.metrics.toolNoiseTokens > 10000 && snr.metrics.snr < 0.1,
    `evaluateSnrTrigger measures high tool noise directly on normalized transcript (snr=${snr.metrics.snr})`);

  const sel = selectPrunableToolResults(session, { keepRecentToolResults: 2, thresholdTokens: 500 });
  ok(sel.candidates.length === 4 && sel.reclaimableTokens > 6000,
    `selectPrunableToolResults finds 4 candidates directly on normalized session (${sel.reclaimableTokens} tok)`);

  const plan = planPruneBatch(sel, { triggerNoiseTokens: 3000, kvGateEnabled: false });
  ok(plan.shouldPrune === true && plan.selected.length >= 2,
    `planPruneBatch produces valid prune plan (${plan.selected.length} selected)`);
}

console.log("\n[4] Wave 3.1 regressions: Anthropic user tool_result, interrupted tool_calls & content:null");
{
  // 4a) Anthropic native protocol: tool_use in assistant + tool_result in role:"user"
  const anthMsgs = [
    { role: "user", content: "Inspect server logs" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Reading logs" },
        { type: "tool_use", id: "tu_anth_1", name: "bash", input: { cmd: "cat server.log" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tu_anth_1", content: [{ type: "text", text: "server log noise payload line\n".repeat(450) }] },
      ],
    },
    { role: "assistant", content: "Checked server.log." },
    { role: "user", content: "Now check metrics." },
    { role: "assistant", content: "Metrics look healthy." },
    { role: "user", content: "Deploy build." },
    { role: "assistant", content: "Deployed." },
  ];
  const anthNorm = normalizeTranscriptMessages(anthMsgs);
  const anthCum = anthNorm.nodes.reduce((acc, s) => acc + eventDelta(anthNorm.eventAt(s)), 0);
  const anthShadow = selectShadowSpan(anthNorm.nodes, anthNorm.eventAt, { keepRecentTurns: 1 });
  const anthSnr = evaluateSnrTrigger({ nodes: anthNorm.nodes, eventAt: anthNorm.eventAt, contextWindow: 128000 });
  const anthPrune = selectPrunableToolResults(anthNorm.session, { keepRecentToolResults: 0, thresholdTokens: 500 });
  ok(anthCum === 0, `Anthropic tool_use + user tool_result balances cum === 0 (cum=${anthCum})`);
  ok(anthShadow && anthShadow.shadowedSeqs.length >= 4, `Anthropic shadow span folds tool turn (${anthShadow?.shadowedSeqs?.length} seqs)`);
  ok(anthSnr.metrics && anthSnr.metrics.toolNoiseTokens > 2500, `Anthropic tool_result counted as toolNoiseTokens (${anthSnr.metrics?.toolNoiseTokens})`);
  ok(anthPrune.candidates.length === 1 && anthPrune.candidates[0].toolName === "bash",
    `Anthropic tool_result visible to pruner with resolved toolName (${anthPrune.candidates[0]?.toolName})`);
  ok(extractEventPlainText({ content: [{ type: "tool_result", content: [{ type: "text", text: "nested-ok" }] }] }).includes("nested-ok"),
    "extractEventPlainText recursively extracts nested array blk.content");

  // 4b) Interrupted OpenAI multi-tool call (2 calls, only 1 tool result) must auto-balance
  const partialMsgs = [
    { role: "user", content: "Run two checks" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", function: { name: "bash", arguments: '{"cmd":"a"}' } },
        { id: "c2", function: { name: "bash", arguments: '{"cmd":"b"}' } },
      ],
    },
    { role: "tool", tool_call_id: "c1", name: "bash", content: "output a" },
    { role: "user", content: "Stop, switch task." },
    { role: "assistant", content: "Switched." },
    { role: "user", content: "Continue new task." },
    { role: "assistant", content: "Continuing." },
  ];
  const pNorm = normalizeTranscriptMessages(partialMsgs);
  const pCum = pNorm.nodes.reduce((acc, s) => acc + eventDelta(pNorm.eventAt(s)), 0);
  const pShadow = selectShadowSpan(pNorm.nodes, pNorm.eventAt, { keepRecentTurns: 1 });
  ok(pCum === 0 && pShadow && pShadow.shadowedSeqs.length >= 4,
    `interrupted tool_calls auto-balanced (cum=${pCum}, shadowed=${pShadow?.shadowedSeqs?.length})`);
  ok(pNorm.eventAt(2)?.data?.content === undefined && Array.isArray(pNorm.eventAt(2)?.data?.message?.content),
    "OpenAI content:null + tool_calls omits empty string content so quickEventTokens inspects blocks");

  // 4c) Object content serializes cleanly as JSON (never [object Object])
  const objNorm = normalizeTranscriptMessages([{ role: "user", content: { ok: true, count: 3 } }]);
  ok(objNorm.eventAt(1)?.data?.content === '{"ok":true,"count":3}',
    "object message content serializes via JSON.stringify");
}

console.log(`\nsmoke_core_transcript: ${passed} passed, 0 failed.`);
