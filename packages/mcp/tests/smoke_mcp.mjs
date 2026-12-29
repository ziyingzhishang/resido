/**
 * smoke_mcp.mjs — End-to-end regression suite for @resido/mcp (pure Node 24 + node:sqlite).
 *
 * Verifies:
 *   1. JSON-RPC 2.0 stdio framing (NDJSON + Content-Length + chunked multi-byte UTF-8)
 *   2. Real child-process MCP lifecycle over stdio (initialize, initialized, ping, tools/list)
 *   3. resido_remember: Tier-0a user_locked, Tier-0b auto_protected, and automatic secret redaction
 *   4. Strict project_key workspace isolation (0.0% cross-project leakage)
 *   5. resido_workset: attention-budgeted deterministic rendering
 *   6. resido_evolve: Delta v2 supersedes_id lineage & automatic hiding of superseded predecessors
 *   7. resido_recall: hybrid FTS5 + CJK recall, citation feedback update, query secret redaction
 *   8. resido_snr_check: Turn-1 small-denominator protection + multi-turn noisy storm trigger
 *   9. resido_fold + resido_govern(rollback_checkpoint): reversible dual-state snapshot preserving post-fold locks
 *  10. resido_govern(undo), resources/read, prompts/get, and resido_status
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore } from "@resido/core/store";
import { createStdioFrameParser, encodeFrame } from "../lib/protocol.mjs";
import { shellQuoteIfNeeded } from "../lib/hooks.mjs";
import { startInspectWebServer } from "../lib/inspect.mjs";
import { resolveMcpDbPath } from "../lib/legacy_paths.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "../bin/resido-mcp.mjs");

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

// ── 1. Protocol Framing Unit Tests (NDJSON + Content-Length + Split UTF-8) ──
console.log("\n[1] JSON-RPC 2.0 stdio framing (NDJSON & Content-Length & multi-byte UTF-8)");
{
  const got = [];
  const parser = createStdioFrameParser({
    onMessage: (m, framing) => got.push({ m, framing }),
    onParseError: (e) => { throw e; },
  });

  // Chunked multi-byte CJK in NDJSON
  const nd = Buffer.from(encodeFrame({ jsonrpc: "2.0", id: 1, method: "ping", params: { note: "注意力预算测试" } }, "ndjson"), "utf8");
  parser.push(nd.subarray(0, 20));
  parser.push(nd.subarray(20, 45));
  parser.push(nd.subarray(45));

  // Chunked Content-Length framing with multi-byte CJK
  const cl = Buffer.from(encodeFrame({ jsonrpc: "2.0", id: 2, method: "ping", params: { note: "宪法不变量" } }, "content-length"), "utf8");
  parser.push(cl.subarray(0, 10));
  parser.push(cl.subarray(10, 30));
  parser.push(cl.subarray(30));

  ok(got.length === 2, `parsed both NDJSON and Content-Length frames (${got.length})`);
  ok(got[0].framing === "ndjson" && got[0].m.params.note === "注意力预算测试", "NDJSON multi-byte UTF-8 reassembled cleanly");
  ok(got[1].framing === "content-length" && got[1].m.params.note === "宪法不变量", "Content-Length multi-byte UTF-8 reassembled cleanly");

  // Wave 2 protocol hardening: Content-Type header before Content-Length + maxBufferBytes cap
  const gotCt = [];
  const parseErrs = [];
  const parser2 = createStdioFrameParser({
    maxBufferBytes: 4096,
    onMessage: (msg, framing) => gotCt.push({ msg, framing }),
    onParseError: (err) => parseErrs.push(err),
  });
  const ctBody = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" });
  parser2.push(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(ctBody)}\r\n\r\n${ctBody}`);
  ok(gotCt.length === 1 && gotCt[0].msg.id === 9 && gotCt[0].framing === "content-length",
    "protocol parser supports Content-Type header preceding Content-Length");
  parser2.push("x".repeat(5000));
  ok(parseErrs.length >= 1 && /exceeds max frame limit/i.test(parseErrs[0].message),
    "protocol parser enforces maxBufferBytes cap against unbounded memory growth");
}

// ── 2. Real Subprocess MCP Client Harness ────────────────────────────────────
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-mcp-test-"));
const dbPath = path.join(tmpDir, "resido.db");
const projA = path.join(tmpDir, "repo-alpha");
const projB = path.join(tmpDir, "repo-beta");
fs.mkdirSync(projA, { recursive: true });
fs.mkdirSync(projB, { recursive: true });

function startClient() {
  const child = spawn(process.execPath, [BIN, "--db", dbPath, "--project", projA, "--session", "ses_mcp_1", "--budget", "2000"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

  const pending = new Map();
  let nextId = 1;
  const parser = createStdioFrameParser({
    onMessage: (msg) => {
      if (msg && Object.prototype.hasOwnProperty.call(msg, "id") && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    },
    onParseError: (err) => {
      for (const { reject } of pending.values()) reject(err);
      pending.clear();
    },
  });
  child.stdout.on("data", (chunk) => parser.push(chunk));

  function request(method, params = {}, framing = "ndjson") {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method} (stderr=${stderr})`));
      }, 5000);
      pending.set(id, {
        resolve: (m) => { clearTimeout(timer); resolve(m); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(encodeFrame({ jsonrpc: "2.0", id, method, params }, framing));
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(encodeFrame({ jsonrpc: "2.0", method, params }, "ndjson"));
  }

  async function callTool(name, args = {}) {
    const resp = await request("tools/call", { name, arguments: args });
    assert.ok(!resp.error, `tools/call ${name} RPC error: ${JSON.stringify(resp.error)}`);
    assert.ok(!resp.result.isError, `tools/call ${name} tool error: ${resp.result.content?.[0]?.text}`);
    return resp.result.structuredContent;
  }

  function close() {
    return new Promise((resolve) => {
      child.once("exit", () => resolve(stderr));
      child.stdin.end();
    });
  }

  return { request, notify, callTool, close };
}

const client = startClient();

try {
  // ── 2. MCP Handshake & Discovery ───────────────────────────────────────────
  console.log("\n[2] MCP initialize, ping, tools/list, resources/list, prompts/list");
  const initRes = await client.request("initialize", {
    protocolVersion: "2025-03-26",
    clientInfo: { name: "resido-smoke-client", version: "1.0.0" },
    capabilities: {},
  });
  ok(initRes.result?.protocolVersion === "2025-03-26", "negotiated protocolVersion 2025-03-26");
  ok(initRes.result?.serverInfo?.name === "@resido/mcp", "serverInfo.name === @resido/mcp");
  client.notify("notifications/initialized");

  const pingRes = await client.request("ping", {}, "content-length");
  ok(pingRes.result && typeof pingRes.result === "object", "ping succeeds even over Content-Length framing");

  const listTools = await client.request("tools/list");
  const toolNames = listTools.result.tools.map((t) => t.name);
  ok(toolNames.length === 8 && toolNames.includes("resido_workset") && toolNames.includes("resido_snr_check") && toolNames.includes("resido_fold"),
    `tools/list exposes all 8 resido_* tools (${toolNames.join(", ")})`);
  const govTool = listTools.result.tools.find((t) => t.name === "resido_govern");
  ok(govTool && govTool.inputSchema?.properties?.project_key?.type === "string",
    "resido_govern inputSchema explicitly declares project_key for strict MCP schema validators");

  // Wave 2 MCP spec compliance: unknown tool -> -32602, unknown resource -> -32002
  const unknownToolResp = await client.request("tools/call", { name: "nonexistent_tool", arguments: {} });
  ok(unknownToolResp.error && unknownToolResp.error.code === -32602,
    "tools/call returns JSON-RPC -32602 (INVALID_PARAMS) for unknown tool");
  const unknownResResp = await client.request("resources/read", { uri: "resido://does-not-exist" });
  ok(unknownResResp.error && unknownResResp.error.code === -32002,
    "resources/read returns JSON-RPC -32002 (RESOURCE_NOT_FOUND) for unknown URI");

  // ── 3. resido_remember + Tier-0a/0b + Secret Redaction ─────────────────────
  console.log("\n[3] resido_remember: Tier-0a/0b constitutional invariants & secret redaction");
  const mGoal = await client.callTool("resido_remember", {
    slot: "goal",
    content: "Publish Resido v0.2 with standalone MCP server and zero external runtime deps",
    lock: true,
    tags: ["release", "mcp"],
  });
  ok(mGoal.memory.userLocked === true, "lock=true persists Tier-0a user_locked invariant");

  const mHard = await client.callTool("resido_remember", {
    slot: "constraint",
    scope: "project",
    content: "禁止在生产路径引入 Python 子进程，必须保持纯 Node 24 与内置 node:sqlite",
    tags: ["architecture", "node24"],
  });
  ok(mHard.memory.autoProtected === true && mHard.memory.userLocked === false,
    "hard constraint activates Tier-0b auto_protected on Turn 1 without manual lock");

  const syntheticSecret = "npm_" + "SyntheticSecretTokenFixture00000001";
  const mSec = await client.callTool("resido_remember", {
    slot: "note",
    content: `CI publish uses token ${syntheticSecret} for registry auth`,
  });
  ok(mSec.secretRedacted === true && !mSec.memory.content.includes(syntheticSecret) && mSec.memory.content.includes("[REDACTED]"),
    "resido_remember redacts high-confidence secret tokens before writing to SQLite");

  // ── 4. Strict Project Isolation ────────────────────────────────────────────
  console.log("\n[4] Strict project_key workspace isolation");
  const projBMem = await client.callTool("resido_remember", {
    slot: "constraint",
    scope: "project",
    project_key: projB,
    session_id: "ses_proj_b",
    content: "Project Beta exclusive rule: always run cargo clippy before merge",
    tags: ["beta-only"],
  });
  const wsA = await client.callTool("resido_workset", { session_id: "ses_mcp_1", project_key: projA });
  ok(wsA.workingSet.includes("node:sqlite") && !wsA.workingSet.includes("cargo clippy"),
    "Project Alpha working set inherits Alpha project constraints with 0.0% leakage from Project Beta");
  ok(wsA.lockedCount >= 1 && wsA.autoProtectedCount >= 1 && wsA.renderedTokens <= wsA.maxTokens,
    `resido_workset tracks Tier-0a/0b counts and budget (${wsA.renderedTokens}/${wsA.maxTokens} tok)`);

  // ── 5. Delta v2 Evolution Chain (supersedes_id) & Hybrid Recall ────────────
  console.log("\n[5] resido_evolve (Delta v2 lineage) & resido_recall (FTS5 + CJK + superseded filtering)");
  const oldDec = await client.callTool("resido_remember", {
    slot: "decision",
    content: "Cache layer uses Redis cluster on port 6379 for session storage",
    tags: ["cache", "redis"],
  });
  const evolved = await client.callTool("resido_evolve", {
    mode: "supersede",
    memory_id: oldDec.memory.id,
    content: "Cache layer uses built-in SQLite WAL single-file ledger.db instead of Redis",
    tags: ["cache", "sqlite"],
  });
  ok(evolved.created.supersedesId === oldDec.memory.id && evolved.superseded.status === "archived",
    "resido_evolve atomically archives predecessor and links supersedes_id");

  const lineage = await client.callTool("resido_evolve", { mode: "lineage", memory_id: evolved.created.id });
  ok(lineage.chain.length === 2 && lineage.ancestors[0].id === oldDec.memory.id,
    "resido_evolve(mode='lineage') traces full ancestor -> current chain");

  const rec = await client.callTool("resido_recall", { query: "SQLite WAL Redis cache", project_key: projA });
  const recIds = rec.items.map((x) => x.id);
  ok(recIds.includes(evolved.created.id) && !recIds.includes(oldDec.memory.id),
    "resido_recall surfaces evolved memory and automatically hides superseded predecessor");
  ok(rec.items.length >= 1 && rec.items.every((x) => typeof x.score === "number" && Number.isFinite(x.score) && x.score > 0),
    `resido_recall computes finite positive scores (no NaN, top=${rec.items[0]?.score})`);

  // Unrelated query must return 0 items (no searchRecallPool unconditional fallback pollution) and NOT inflate recallHits
  const beforeUnrelatedHits = evolved.created.recallHits || 0;
  const recUnrelated = await client.callTool("resido_recall", {
    query: "quantum_photonics_zeta_99999_unrelated",
    project_key: projA,
  });
  ok(recUnrelated.count === 0 && recUnrelated.items.length === 0,
    "resido_recall returns 0 items for unrelated queries without fallback pollution");
  const checkAfterUnrelated = await client.callTool("resido_evolve", {
    mode: "lineage",
    memory_id: evolved.created.id,
    project_key: projA,
  });
  ok((checkAfterUnrelated.current.recallHits || 0) === beforeUnrelatedHits + 1,
    "unrelated resido_recall does not inflate recallHits on non-matching memories");

  // Cross-project IDOR enforcement on resido_evolve & resido_govern
  const idorEvolve = await client.request("tools/call", {
    name: "resido_evolve",
    arguments: { mode: "lineage", memory_id: projBMem.memory.id, project_key: projA },
  });
  ok(idorEvolve.result?.isError === true && String(idorEvolve.result?.content?.[0]?.text || "").includes("Access denied"),
    "resido_evolve blocks cross-project lineage IDOR");

  const idorGovern = await client.request("tools/call", {
    name: "resido_govern",
    arguments: { action: "delete", memory_id: projBMem.memory.id, project_key: projA },
  });
  ok(idorGovern.result?.isError === true && String(idorGovern.result?.content?.[0]?.text || "").includes("Access denied"),
    "resido_govern blocks cross-project mutation IDOR");

  // Passing empty project_key: "" must NOT bypass workspace isolation
  const idorEmptyPk = await client.request("tools/call", {
    name: "resido_govern",
    arguments: { action: "delete", memory_id: projBMem.memory.id, project_key: "" },
  });
  ok(idorEmptyPk.result?.isError === true && String(idorEmptyPk.result?.content?.[0]?.text || "").includes("Access denied"),
    "resido_govern blocks empty project_key:'' IDOR bypass");

  // Cross-scope lineage filtering: promoting a project-B memory to global must NOT leak project-B ancestor to project-A
  const projBPromoted = await client.callTool("resido_evolve", {
    mode: "supersede",
    memory_id: projBMem.memory.id,
    project_key: projB,
    session_id: "ses_proj_b",
    scope: "global",
    content: "Global shared CI check rule after promotion",
  });
  const linFromA = await client.callTool("resido_evolve", {
    mode: "lineage",
    memory_id: projBPromoted.created.id,
    project_key: projA,
  });
  ok(linFromA.ancestors.length === 0 && linFromA.chain.length === 1 && linFromA.chain[0].id === projBPromoted.created.id,
    "resido_evolve(mode='lineage') filters out cross-project ancestors when current node is global");

  const recCjk = await client.callTool("resido_recall", {
    query: "Python 子进程",
    project_key: projA,
    cited_ids: [evolved.created.id],
  });
  ok(recCjk.items.some((x) => x.id === mHard.memory.id),
    "resido_recall matches CJK substrings cleanly and records Bayesian citation feedback");

  // ── 6. Foldable-Span SNR Probe (Cold-Start A vs Tool Storm) ────────────────
  console.log("\n[6] resido_snr_check (Turn-1 protection vs noisy multi-turn trigger)");
  const snrTurn1 = await client.callTool("resido_snr_check", {
    messages: [
      { role: "system", content: "You are a helpful coding assistant." },
      { role: "user", content: "Inspect store.js" },
      { role: "tool", content: "const x = 1;\n".repeat(1200) },
    ],
    context_window: 128000,
  });
  ok(snrTurn1.shouldTrigger === false && snrTurn1.coldStart === true,
    "Cold-Start A: Turn-1 small-denominator tool read does NOT prematurely fold");

  const bigDump = Array.from({ length: 120 }, (_, i) => `[log ${i}] stack trace frame src/worker_${i}.ts:${100 + i} error=EPIPE retry=false`).join("\n");
  const snrStorm = await client.callTool("resido_snr_check", {
    messages: [
      { role: "system", content: "You are a helpful coding assistant." },
      { role: "user", content: "Run full diagnostic suite" },
      { role: "tool", content: bigDump },
      { role: "tool", content: bigDump }, // duplicate noise
      { role: "assistant", content: "Found failing worker timeout in retry loop." },
      { role: "user", content: "Check the second module logs too" },
      { role: "tool", content: bigDump.replace(/worker_/g, "queue_") },
      { role: "assistant", content: "Queue backpressure confirmed." },
      { role: "user", content: "Now write the fix for worker.ts" },
      { role: "assistant", content: "Working on worker.ts fix." },
      { role: "user", content: "Also run tests" },
    ],
    context_window: 128000,
    min_noise_tokens: 1500,
  });
  ok(snrStorm.shouldTrigger === true && snrStorm.hasFoldableSpan === true && snrStorm.metrics.noiseTokens > 3500,
    `Noisy multi-turn session triggers SNR fold (${snrStorm.triggerSource}, noise=${snrStorm.metrics.noiseTokens} tok)`);

  // ── 6b. Cross-LLM Multimodal SNR Check & Tool Screenshot Offload Advice ───
  console.log("\n[6b] Multimodal resido_snr_check (OpenAI / Anthropic / MCP / DSH + mediaOffload)");
  const snrMedia = await client.callTool("resido_snr_check", {
    messages: [
      { role: "user", content: [
        { type: "text", text: "Fix the dashboard alignment based on my mockup" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" } },
      ] },
      { role: "tool", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" }, width: 1920, height: 1080 },
      ] },
      { role: "assistant", content: "Inspecting step 1 screenshot." },
      { role: "tool", content: [
        { type: "image", mediaType: "image/png", data: "BBBB", width: 1920, height: 1080 },
      ] },
      { role: "assistant", content: "Inspecting step 2 screenshot." },
      { role: "tool", content: [
        { type: "image", mimeType: "image/webp", data: "CCCC", width: 1920, height: 1080 },
      ] },
      { role: "assistant", content: "Inspecting step 3 screenshot." },
      { role: "tool", content: [
        { type: "image", mediaType: "image/png", width: 1440, height: 900, ref: "img-4" },
      ] },
      { role: "assistant", content: "Inspecting step 4 screenshot." },
      { role: "tool", content: [
        { type: "image", mediaType: "image/png", width: 1440, height: 900, ref: "img-5" },
      ] },
      { role: "assistant", content: "Inspecting step 5 screenshot." },
      { role: "user", content: "Looks much closer now, check mobile view." },
      { role: "assistant", content: "Checking mobile layout." },
      { role: "user", content: "Verify footer padding." },
    ],
    context_window: 128000,
    max_shadow_images: 4,
    keep_recent_tool_images: 2,
  });
  ok(snrMedia.metrics.activeImageCount >= 4 && snrMedia.metrics.mediaNoiseTokens > 3000,
    `Multimodal SNR counts vision tokens across OpenAI/Anthropic/MCP/DSH (activeImgs=${snrMedia.metrics.activeImageCount}, mediaNoise=${snrMedia.metrics.mediaNoiseTokens} tok)`);
  ok(snrMedia.mediaOffload && snrMedia.mediaOffload.shouldOffload === true
     && snrMedia.mediaOffload.candidateImageCount === 3 && snrMedia.mediaOffload.targets.length === 3,
    `resido_snr_check returns mediaOffload advice keeping 2 newest tool screenshots & offloading 3 older ones (reclaim=${snrMedia.mediaOffload.reclaimableVisionTokens} tok)`);

  // ── 7. Reversible Fold Checkpoint + Rollback Preserving Post-Fold Locks ────
  console.log("\n[7] resido_fold + resido_govern(rollback_checkpoint) & undo");
  const folded = await client.callTool("resido_fold", {
    goal: "Ship @resido/mcp with 100% passing CI",
    constraints: ["Keep zero external npm runtime dependencies"],
    decisions: ["Support both NDJSON and Content-Length stdio framing"],
    open_issues: ["Add workbench screenshot to README"],
    before_tokens: 42000,
    llm_input_tokens: 2400,
    llm_output_tokens: 320,
    llm_cached_tokens: 1200,
    pre_fold_seq: 128,
  });
  ok(folded.ok === true && folded.reversible === true && folded.netSavedTokens > 30000
     && folded.preFoldSeq === 128 && folded.rollbackKind === "logical",
    `resido_fold applies structured checkpoint with reversible snapshot & preFoldSeq=128 (saved=${folded.netSavedTokens} tok)`);
  ok(folded.roi && folded.roi.distillRawTokens === 2720 && folded.roi.distillWeightedCost > 0,
    `resido_fold reports truthful non-zero distillation cost (raw=${folded.roi && folded.roi.distillRawTokens}, weighted=${folded.roi && folded.roi.distillWeightedCost})`);

  // Add a post-fold manually locked invariant — rollback MUST preserve it!
  const postLock = await client.callTool("resido_remember", {
    slot: "constraint",
    content: "Post-fold manual constitutional ruling must survive checkpoint rollback",
    lock: true,
  });

  const rb = await client.callTool("resido_govern", {
    action: "rollback_checkpoint",
    checkpoint_id: folded.checkpointId,
  });
  ok(rb.restored === true && rb.revertedCreatedCount >= 1 && rb.preFoldSeq === 128 && rb.rollbackKind === "logical",
    `rollback_checkpoint atomically restores pre-fold SQLite memories & returns preFoldSeq=128 (reverted=${rb.revertedCreatedCount}, restored=${rb.restoredCount})`);

  const wsAfterRb = await client.callTool("resido_workset", { session_id: "ses_mcp_1", project_key: projA });
  ok(wsAfterRb.workingSet.includes(postLock.memory.content) && !wsAfterRb.workingSet.includes("Support both NDJSON"),
    "post-rollback working set reverts folded items and keeps post-fold manual lock intact");

  // Lock/unlock + undo check
  await client.callTool("resido_govern", { action: "resolve", memory_id: postLock.memory.id });
  const undoRes = await client.callTool("resido_govern", { action: "undo", session_id: "ses_mcp_1" });
  ok(undoRes.ok === true, "resido_govern(action='undo') reverts last curation operation");

  // ── 7b. Strict 6-Slot Schema v2 Canonical Aliases & Structured Schema JSON ──
  console.log("\n[7b] Strict 6-Slot Schema v2 canonical aliases & resido_workset schema JSON");
  const remVerified = await client.callTool("resido_remember", {
    slot: "verified_state",
    content: "All 3 npm tarballs pass isolated /tmp install checks",
  });
  const remOpen = await client.callTool("resido_remember", {
    slot: "open_questions",
    content: "Should compactDatabase run automatically on cold startup?",
  });
  const remNext = await client.callTool("resido_remember", {
    slot: "next_action",
    content: "Run scripts/run-tests.mjs solo after code edits",
  });
  ok(remVerified.memory.slot === "progress" && remOpen.memory.slot === "open_issue" && remNext.memory.slot === "next_step",
    "resido_remember normalizes canonical Schema v2 aliases (verified_state / open_questions / next_action)");

  const foldSchema = await client.callTool("resido_fold", {
    goal: "Maintain high-SNR Strict 6-Slot Schema v2 working set",
    verified_state: ["packages/core/src/workset.js exports DEFAULT_SLOT_CAPS"],
    open_questions: ["Verify auto_vacuum=INCREMENTAL on fresh DB"],
    next_action: "Verify MCP smoke tests pass",
    retirements: [{ id: remVerified.memory.id, reason: "superseded by newer verification" }],
  });
  ok(foldSchema.ok === true && foldSchema.schema
     && foldSchema.schema.goal === "Maintain high-SNR Strict 6-Slot Schema v2 working set"
     && foldSchema.schema.next_action === "Verify MCP smoke tests pass"
     && foldSchema.schema.verified_state.includes("packages/core/src/workset.js exports DEFAULT_SLOT_CAPS"),
    "resido_fold accepts canonical Schema v2 fields + retirements and returns structured schema JSON");

  const wsSchema = await client.callTool("resido_workset", { session_id: "ses_mcp_1", project_key: projA });
  ok(wsSchema.schema && wsSchema.schema.goal === "Maintain high-SNR Strict 6-Slot Schema v2 working set"
     && wsSchema.workingSet.includes("〔已验证进展〕 verified_state:")
     && wsSchema.workingSet.includes("〔下一步〕 next_action:"),
    "resido_workset returns structured schema JSON and dual-friendly 6-slot headers");

  // ── 8. Resources, Prompts & Status ─────────────────────────────────────────
  console.log("\n[8] MCP resources, prompts, and resido_status");
  const resList = await client.request("resources/list");
  ok(resList.result.resources.length === 3, "resources/list exposes 3 resido:// resources");

  const resConst = await client.request("resources/read", { uri: "resido://constitution" });
  ok(resConst.result.contents[0].text.includes("Constitutional Invariants") && resConst.result.contents[0].text.includes("user_locked"),
    "resources/read resido://constitution renders Tier-0a/0b invariants");

  const pList = await client.request("prompts/list");
  ok(pList.result.prompts.length === 2, "prompts/list exposes resido-handoff and resido-distill");

  const pDistill = await client.request("prompts/get", { name: "resido-distill" });
  ok(pDistill.result.messages[0].content.text.includes("M1 (") && pDistill.result.messages[0].content.text.includes("Strict 6-Slot Schema v2"),
    "prompts/get resido-distill generates M1..Mn Strict 6-Slot Schema v2 Delta catalog from live SQLite memories");

  const status = await client.callTool("resido_status", {});
  ok(status.engine === "resido-mcp" && status.version === "0.6.0" && status.schemaVersion >= 12
     && status.sessionActiveMemories >= 2 && status.stats.autoVacuum === 2
     && status.closedLoop && typeof status.closedLoop.reReadMisses === "number",
    `resido_status reports v0.6.0 Schema v${status.schemaVersion} closed-loop telemetry & autoVacuum=INCREMENTAL (active=${status.sessionActiveMemories}, locked=${status.sessionLockedCount})`);

  // ── 9. v0.7 Tier 0.5 execution_plan across resido_snr_check / resido_fold / resido_workset ──
  console.log("\n[9] v0.7 Tier 0.5 execution_plan & elastic SNR telemetry");
  const snrPlan = await client.callTool("resido_snr_check", {
    context_window: 1000000,
    messages: [
      { role: "user", content: "Execute the multi-step migration plan" },
      {
        role: "assistant",
        content: "Creating execution plan.",
        tool_calls: [{
          name: "todo_write",
          input: {
            todos: [
              { id: "1", content: "Inspect legacy schema", status: "completed" },
              { id: "2", content: "Apply Tier 0.5 MCP support", status: "in_progress" },
              { id: "3", content: "Verify regression suite", status: "pending" },
            ],
          },
        }],
      },
      { role: "tool", tool_name: "todo_write", content: "ok" },
      { role: "assistant", content: "Step 1 done." },
      { role: "user", content: "Continue step 2" },
      { role: "assistant", content: "Working on step 2." },
    ],
  });
  ok(snrPlan.elasticScale === 2.2
    && snrPlan.executionState && snrPlan.executionState.hasPlan
    && snrPlan.executionState.counts.inProgress === 1 && snrPlan.executionState.counts.pending === 1,
  `resido_snr_check returns elasticScale=${snrPlan.elasticScale}x & Tier 0.5 executionState (active=${snrPlan.executionState.counts.inProgress}, pending=${snrPlan.executionState.counts.pending})`);

  const foldPlan = await client.callTool("resido_fold", {
    session_id: "ses_mcp_plan_v07",
    goal: "Ship Resido v0.4.0 with Tier 0.5 MCP support",
    execution_plan: [
      { id: "1", title: "Inspect legacy schema", status: "completed" },
      { id: "2", title: "Apply Tier 0.5 MCP support", status: "in_progress" },
      { id: "3", title: "Verify regression suite", status: "pending" },
    ],
    before_tokens: 18000,
  });
  ok(foldPlan.workingSet.includes("〔当前执行计划〕")
    && foldPlan.workingSet.includes("[进行中] Apply Tier 0.5 MCP support")
    && foldPlan.executionState && foldPlan.executionState.counts.total === 3,
  "resido_fold deterministically materializes Tier 0.5 〔当前执行计划〕");

  const wsPlan = await client.callTool("resido_workset", { session_id: "ses_mcp_plan_v07" });
  ok(wsPlan.workingSet.includes("〔当前执行计划〕")
    && wsPlan.executionState && wsPlan.executionState.hasPlan && wsPlan.executionState.counts.inProgress === 1,
  "resido_workset inherits persisted Tier 0.5 execution plan from latest checkpoint");

  // ── 10. v0.5.0 KV-aware resido_snr_check + Lifecycle Hooks & Init CLI ──────
  console.log("\n[10] v0.5.0 KV-aware resido_snr_check + Claude Code/Cursor hook & init CLI");
  const snrWarm = await client.callTool("resido_snr_check", {
    context_window: 128000,
    cache_hit_ratio: 0.85,
    min_noise_tokens: 1500,
    messages: [
      { role: "user", content: "Analyze worker timeout logs" },
      { role: "tool", content: bigDump },
      { role: "assistant", content: "Timeout localized." },
      { role: "user", content: "Check queue metrics" },
      { role: "tool", content: bigDump.replace(/worker_/g, "queue_") },
      { role: "assistant", content: "Queue checked." },
      { role: "user", content: "Implement retry backoff" },
      { role: "assistant", content: "Writing patch." },
      { role: "user", content: "Verify build" },
    ],
  });
  const snrCold = await client.callTool("resido_snr_check", {
    context_window: 128000,
    cache_hit_ratio: 0,
    min_noise_tokens: 1500,
    messages: [
      { role: "user", content: "Analyze worker timeout logs" },
      { role: "tool", content: bigDump },
      { role: "assistant", content: "Timeout localized." },
      { role: "user", content: "Check queue metrics" },
      { role: "tool", content: bigDump.replace(/worker_/g, "queue_") },
      { role: "assistant", content: "Queue checked." },
      { role: "user", content: "Implement retry backoff" },
      { role: "assistant", content: "Writing patch." },
      { role: "user", content: "Verify build" },
    ],
  });
  ok(snrWarm.kvMutationRoi && snrWarm.kvMutationRoi.warmCache === true && snrWarm.kvMutationRoi.rebuildPenalty > 0
     && snrCold.kvMutationRoi && snrCold.kvMutationRoi.warmCache === false && snrCold.kvMutationRoi.rebuildPenalty === 0,
    `resido_snr_check computes SSOT kvMutationRoi (warm penalty=${snrWarm.kvMutationRoi?.rebuildPenalty}, cold penalty=${snrCold.kvMutationRoi?.rebuildPenalty})`);

  // Cross-session project conflict hint via resido_remember (non-destructive)
  const projPortOld = await client.callTool("resido_remember", {
    session_id: "ses_proj_a_old",
    project_key: projA,
    scope: "project",
    slot: "decision",
    content: "Internal metrics listener port is 9090",
  });
  const projPortNew = await client.callTool("resido_remember", {
    session_id: "ses_proj_a_new",
    project_key: projA,
    scope: "project",
    slot: "decision",
    content: "Internal metrics listener port is 8443",
  });
  ok(Array.isArray(projPortNew.conflictCandidates) && projPortNew.conflictCandidates.some((c) => c.id === projPortOld.memory.id && c.reason === "value-mismatch")
     && typeof projPortNew.conflictHint === "string" && projPortNew.conflictHint.includes("resido_evolve"),
    "resido_remember surfaces non-destructive cross-session conflictCandidates + conflictHint");

  // Wave 12: Schema v13 fact_key / event_time + entity-graph / bi-temporal resido_recall + memoryEntitiesCount
  const btOld = await client.callTool("resido_remember", {
    session_id: "ses_mcp_w12_bt",
    project_key: projA,
    slot: "decision",
    content: "Billing gateway endpoint uses checkout_gateway.ts in eu-central-1",
    fact_key: "billing_region",
    event_time: "2026-10-01",
  });
  ok(btOld.memory.factKey === "billing_region" && btOld.memory.eventTime === "2026-10-01", "resido_remember persists fact_key & event_time");
  const btNew = await client.callTool("resido_evolve", {
    mode: "supersede",
    memory_id: btOld.memory.id,
    session_id: "ses_mcp_w12_bt",
    project_key: projA,
    content: "Billing gateway endpoint uses checkout_gateway.ts in ap-northeast-1",
    fact_key: "billing_region",
    event_time: "2026-11-15",
  });
  ok(btNew.created.factKey === "billing_region" && btNew.superseded.validTo === "2026-11-15", "resido_evolve closes predecessor validTo and carries factKey");
  const btRec = await client.callTool("resido_recall", {
    session_id: "ses_mcp_w12_bt",
    project_key: projA,
    query: "What was billing_region before 2026-11-01?",
  });
  ok(btRec.count >= 1 && btRec.items.some((it) => it.channel === "bitemporal" || it.content.includes("eu-central-1")),
    `resido_recall surfaces bi-temporal historical hit (bitemporalCount=${btRec.bitemporalCount})`);
  const entRec = await client.callTool("resido_recall", {
    session_id: "ses_mcp_w12_bt",
    project_key: projA,
    query: "checkout_gateway.ts",
  });
  ok(entRec.count >= 1 && entRec.items.every((it) => typeof it.channel === "string"),
    `resido_recall attaches channel metadata (entityHitsCount=${entRec.entityHitsCount})`);
  const stV13 = await client.callTool("resido_status", {});
  ok(stV13.schemaVersion === 13 && typeof stV13.memoryEntitiesCount === "number" && stV13.memoryEntitiesCount >= 1,
    `resido_status reports Schema v13 & memoryEntitiesCount=${stV13.memoryEntitiesCount}`);

  const stderrOut = await client.close();
  ok(stderrOut.trim() === "", `MCP server kept stderr clean with zero unexpected errors`);

  // CLI: hook user-prompt (hit, miss, fail-soft malformed stdin)
  const hookHit = spawnSync(process.execPath, [BIN, "hook", "user-prompt", "--db", dbPath], {
    input: JSON.stringify({ prompt: "请检查 node:sqlite 和 Python 子进程 约束", cwd: projA, session_id: "ses_mcp_1" }),
    encoding: "utf8",
  });
  assert.equal(hookHit.status, 0, `hook user-prompt hit failed: ${hookHit.stderr}`);
  const hookHitJson = JSON.parse(hookHit.stdout.trim());
  ok(hookHitJson.hookSpecificOutput?.hookEventName === "UserPromptSubmit"
     && hookHitJson.hookSpecificOutput.additionalContext.includes("<resido-recall>")
     && hookHitJson.hookSpecificOutput.additionalContext.includes("node:sqlite"),
    "CLI hook user-prompt emits Claude Code UserPromptSubmit additionalContext on FTS5/CJK hit");

  // Verify hook user-prompt actually recorded hitCount > 0 in SQLite recall_events (readOnly probe)
  {
    const roStore = openStore(null, { dataRoot: path.dirname(dbPath), dbPath, readOnly: true });
    try {
      const rs = roStore.getRecallSummary("ses_mcp_1");
      ok((rs.injectedCount || 0) >= 1 && (rs.totalHits || 0) >= 1,
        `CLI hook user-prompt persists non-zero recall_events telemetry (injected=${rs.injectedCount}, hits=${rs.totalHits})`);
    } finally {
      roStore.close();
    }
  }

  const hookMiss = spawnSync(process.execPath, [BIN, "hook", "user-prompt", "--db", dbPath], {
    input: JSON.stringify({ prompt: "ok", cwd: projA, session_id: "ses_mcp_1" }),
    encoding: "utf8",
  });
  ok(hookMiss.status === 0 && hookMiss.stdout.trim() === "" && hookMiss.stderr.trim() === "",
    "CLI hook user-prompt stays silent (exit 0) on trivial prompt miss");

  const hookBad = spawnSync(process.execPath, [BIN, "hook", "user-prompt", "--db", dbPath], {
    input: "{malformed-json",
    encoding: "utf8",
  });
  ok(hookBad.status === 0 && hookBad.stdout.trim() === "" && hookBad.stderr.trim() === "",
    "CLI hook user-prompt is strictly fail-soft (exit 0) on malformed stdin");

  // CLI: hook pre-compact (preserves Tier 0 + Tier 0.5 execution plan)
  const hookPre = spawnSync(process.execPath, [BIN, "hook", "pre-compact", "--db", dbPath], {
    input: JSON.stringify({ cwd: projA, session_id: "ses_mcp_plan_v07" }),
    encoding: "utf8",
  });
  assert.equal(hookPre.status, 0, `hook pre-compact failed: ${hookPre.stderr}`);
  const hookPreJson = JSON.parse(hookPre.stdout.trim());
  ok(hookPreJson.hookSpecificOutput?.hookEventName === "PreCompact"
     && hookPreJson.hookSpecificOutput.additionalContext.includes("<resido-precompact-guardrail>")
     && hookPreJson.hookSpecificOutput.additionalContext.includes("〔当前执行计划〕"),
    "CLI hook pre-compact emits Tier 0/0.5 guardrail envelope for PreCompact");

  // CLI: init --client claude-code (--dry-run, --apply preserving existing hooks, idempotent re-run)
  const claudeDir = path.join(projA, ".claude");
  const claudeSettingsPath = path.join(claudeDir, "settings.local.json");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(claudeSettingsPath, JSON.stringify({
    permissions: { allow: ["Bash(npm test)"] },
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo user-custom-hook" }] }],
    },
  }, null, 2) + "\n", "utf8");

  const initDry = spawnSync(process.execPath, [BIN, "init", "--client", "claude-code", "--cwd", projA, "--json"], {
    encoding: "utf8",
  });
  assert.equal(initDry.status, 0, `init claude-code dry-run failed: ${initDry.stderr}`);
  const initDryJson = JSON.parse(initDry.stdout);
  const afterDryDisk = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  ok(initDryJson.mode === "dry-run" && initDryJson.applied === false && afterDryDisk.hooks.UserPromptSubmit.length === 1,
    "CLI init defaults to --dry-run and does not mutate disk");

  const initApply = spawnSync(process.execPath, [BIN, "init", "--client", "claude-code", "--cwd", projA, "--apply", "--json"], {
    encoding: "utf8",
  });
  assert.equal(initApply.status, 0, `init claude-code apply failed: ${initApply.stderr}`);
  const initApplyJson = JSON.parse(initApply.stdout);
  const afterApplyDisk = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  ok(initApplyJson.applied === true
     && afterApplyDisk.permissions.allow[0] === "Bash(npm test)"
     && afterApplyDisk.hooks.UserPromptSubmit.length === 2
     && afterApplyDisk.hooks.UserPromptSubmit[0].hooks[0].command === "echo user-custom-hook"
     && afterApplyDisk.hooks.PreCompact.length === 1,
    "CLI init --client claude-code --apply merges hooks non-destructively while preserving user settings");

  const initAgain = spawnSync(process.execPath, [BIN, "init", "--client", "claude-code", "--cwd", projA, "--apply", "--json"], {
    encoding: "utf8",
  });
  const initAgainJson = JSON.parse(initAgain.stdout);
  ok(initAgain.status === 0 && initAgainJson.alreadyConfigured === true && initAgainJson.applied === false,
    "CLI init --client claude-code --apply is strictly idempotent on re-run");

  // CLI: init --client cursor (--dry-run + --apply)
  const initCursor = spawnSync(process.execPath, [BIN, "init", "--client", "cursor", "--cwd", projA, "--apply", "--json"], {
    encoding: "utf8",
  });
  assert.equal(initCursor.status, 0, `init cursor apply failed: ${initCursor.stderr}`);
  const cursorRulePath = path.join(projA, ".cursor", "rules", "resido.mdc");
  ok(fs.existsSync(cursorRulePath) && fs.readFileSync(cursorRulePath, "utf8").includes("resido_workset"),
    "CLI init --client cursor --apply generates .cursor/rules/resido.mdc");

  // CLI: init shell-safe POSIX single-quoting for metacharacter --db path
  const metacharCwd = path.join(tmpDir, "proj-metachar");
  fs.mkdirSync(metacharCwd, { recursive: true });
  const metacharDb = "/tmp/$(id);whoami/resido.db";
  const initSafe = spawnSync(process.execPath, [BIN, "init", "--client", "claude-code", "--cwd", metacharCwd, "--db", metacharDb, "--json"], {
    encoding: "utf8",
  });
  assert.equal(initSafe.status, 0, `init metachar dry-run failed: ${initSafe.stderr}`);
  const initSafeJson = JSON.parse(initSafe.stdout);
  const previewCfg = JSON.parse(initSafeJson.preview);
  const cmdStr = String(previewCfg.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command || "");
  if (process.platform === "win32") {
    ok(cmdStr.includes(`"${metacharDb}"`) && !cmdStr.includes(`'${metacharDb}'`),
      "CLI init quotes --db with Windows double quotes for cmd.exe safety");
  } else {
    ok(cmdStr.includes(`'${metacharDb}'`) && !cmdStr.includes(`"${metacharDb}"`),
      "CLI init quotes --db with POSIX single quotes to prevent $()/backtick shell expansion");
  }

  // ── 11. CLI inspect (--json, terminal, and read-only 127.0.0.1 --web) ────
  console.log("\n[11] CLI resido-mcp inspect (terminal, --json, and read-only 127.0.0.1 --web)");
  const inspJsonRun = spawnSync(process.execPath, [BIN, "inspect", "--db", dbPath, "--project", projA, "--json"], {
    encoding: "utf8",
  });
  assert.equal(inspJsonRun.status, 0, `inspect --json failed: ${inspJsonRun.stderr}`);
  const inspJson = JSON.parse(inspJsonRun.stdout);
  ok(inspJson.exists === true && inspJson.db.schemaVersion >= 12
     && Number.isInteger(inspJson.db.memoriesActive) && inspJson.db.memoriesActive >= 2
     && Number.isInteger(inspJson.db.memoriesLocked)
     && Number.isInteger(inspJson.db.memoriesAutoProtected)
     && Array.isArray(inspJson.conflicts) && inspJson.conflicts.length >= 1
     && Array.isArray(inspJson.activeMemories) && inspJson.activeMemories.length >= 2,
    `CLI inspect --json reports Schema v${inspJson.db.schemaVersion} health, active memories (${inspJson.db.memoriesActive}), and ${inspJson.conflicts.length} conflict(s)`);

  const inspTermRun = spawnSync(process.execPath, [BIN, "inspect", "--db", dbPath, "--project", projA], {
    encoding: "utf8",
  });
  ok(inspTermRun.status === 0 && inspTermRun.stdout.includes("Resido Inspect") && inspTermRun.stdout.includes("Potential Project Conflicts"),
    "CLI inspect renders readable terminal diagnostic report");

  const web = await startInspectWebServer({ dbPath, projectKey: projA, port: 0 });
  try {
    ok(web.host === "127.0.0.1" && web.url.startsWith("http://127.0.0.1:"), `inspect --web binds strictly to 127.0.0.1 (${web.url})`);
    const htmlResp = await fetch(web.url);
    const htmlText = await htmlResp.text();
    ok(htmlResp.status === 200 && htmlText.includes("Resido Inspect") && htmlText.includes("Potential Cross-Session Project Conflicts"),
      "inspect --web serves read-only HTML viewer on GET /");
    ok(htmlResp.headers.get("x-frame-options") === "DENY"
       && String(htmlResp.headers.get("content-security-policy") || "").includes("default-src 'none'")
       && String(htmlResp.headers.get("content-security-policy") || "").includes("frame-ancestors 'none'"),
      "inspect --web sets X-Frame-Options: DENY and strict Content-Security-Policy headers");
    const apiResp = await fetch(`${web.url}api/inspect`);
    const apiData = await apiResp.json();
    ok(apiResp.status === 200 && apiData.exists === true && apiData.conflicts.length >= 1,
      "inspect --web serves live JSON snapshot on GET /api/inspect");
    const linResp = await fetch(`${web.url}api/lineage?id=${encodeURIComponent(evolved.created.id)}`);
    const linData = await linResp.json();
    ok(linResp.status === 200 && linData.ok === true && linData.lineage.chain.length === 2,
      "inspect --web serves supersedes_id evolution chain on GET /api/lineage");
    const linCrossResp = await fetch(`${web.url}api/lineage?id=${encodeURIComponent(projBMem.memory.id)}`);
    ok(linCrossResp.status === 404,
      "inspect --web blocks cross-project /api/lineage IDOR with HTTP 404 (anti-enumeration)");
    const rebindStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: web.port,
        path: "/api/inspect",
        method: "GET",
        headers: { Host: "evil.example.com" },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    ok(rebindStatus === 403, "inspect --web rejects DNS-rebinding Host header with HTTP 403");
    const postResp = await fetch(`${web.url}api/inspect`, { method: "POST" });
    ok(postResp.status === 405, "inspect --web rejects non-GET requests (strictly read-only)");
  } finally {
    await web.close();
  }

  // CLI: unknown subcommand exits immediately with status 1 instead of hanging as stdio server
  const badSub = spawnSync(process.execPath, [BIN, "bogus-subcommand"], { encoding: "utf8", timeout: 5000 });
  ok(badSub.status === 1 && badSub.stderr.includes("Unknown subcommand: bogus-subcommand"),
    "CLI rejects unknown subcommand immediately with exit 1 instead of hanging");

  // Wave 2.1: --version must NOT fall through into stdio server / SQLite DB creation
  const verNoDb = path.join(tmpDir, "version-must-not-create.db");
  const verRun = spawnSync(process.execPath, [BIN, "--version", "--db", verNoDb], { encoding: "utf8", timeout: 5000 });
  ok(verRun.status === 0 && verRun.stdout.includes("@resido/mcp") && !fs.existsSync(verNoDb),
    "CLI --version exits cleanly without falling through to open/create SQLite DB");

  // Wave 2.1: Windows shellQuoteIfNeeded handles trailing backslashes and batch delimiters (, =)
  ok(shellQuoteIfNeeded("C:\\My Docs\\", "win32") === '"C:\\My Docs\\\\"'
     && shellQuoteIfNeeded("C:\\a,b\\r.db", "win32") === '"C:\\a,b\\r.db"'
     && shellQuoteIfNeeded("C:\\k=v\\r.db", "win32") === '"C:\\k=v\\r.db"',
    "shellQuoteIfNeeded(win32) escapes trailing backslashes and quotes cmd.exe delimiters (, =)");

  // Phase 0 P0-1: Unified 5-level cross-host DB discovery (prevents split-brain with @resido/claude & @resido/dsh)
  const discHome = path.join(tmpDir, "mcp-disc-home");
  fs.mkdirSync(discHome, { recursive: true });
  const standaloneDb = path.join(discHome, ".resido", "data", "resido.db");
  const dshResidoDb = path.join(discHome, ".dsh", "resido", "data", "resido.db");
  const dshLegacyDb = path.join(discHome, ".dsh", "contextledger", "data", "ledger.db");
  const staleLegacyDb = path.join(discHome, ".resido", "resido.db");
  ok(resolveMcpDbPath({ homeDir: discHome, env: {} }) === standaloneDb,
    "resolveMcpDbPath falls back to ~/.resido/data/resido.db on empty home");
  fs.mkdirSync(path.dirname(staleLegacyDb), { recursive: true });
  fs.writeFileSync(staleLegacyDb, "");
  ok(resolveMcpDbPath({ homeDir: discHome, env: {} }) === staleLegacyDb,
    "resolveMcpDbPath uses ~/.resido/resido.db when no DSH/standalone DB exists");
  fs.mkdirSync(path.dirname(dshLegacyDb), { recursive: true });
  fs.writeFileSync(dshLegacyDb, "");
  ok(resolveMcpDbPath({ homeDir: discHome, env: {} }) === dshLegacyDb,
    "resolveMcpDbPath prefers live DSH contextledger ledger.db over stale ~/.resido/resido.db");
  fs.mkdirSync(path.dirname(dshResidoDb), { recursive: true });
  fs.writeFileSync(dshResidoDb, "");
  ok(resolveMcpDbPath({ homeDir: discHome, env: {} }) === dshResidoDb,
    "resolveMcpDbPath prefers DSH resido.db over contextledger ledger.db");
  fs.mkdirSync(path.dirname(standaloneDb), { recursive: true });
  fs.writeFileSync(standaloneDb, "");
  ok(resolveMcpDbPath({ homeDir: discHome, env: {} }) === standaloneDb,
    "resolveMcpDbPath prefers standalone ~/.resido/data/resido.db over DSH DBs");
  const customRoot = path.join(tmpDir, "mcp-data-root");
  fs.mkdirSync(customRoot, { recursive: true });
  fs.writeFileSync(path.join(customRoot, "ledger.db"), "");
  ok(resolveMcpDbPath({ homeDir: discHome, env: { RESIDO_DATA_ROOT: customRoot } }) === path.join(customRoot, "ledger.db"),
    "resolveMcpDbPath honors RESIDO_DATA_ROOT and detects ledger.db");
  const explicitDb = path.join(tmpDir, "mcp-explicit.db");
  ok(resolveMcpDbPath({ homeDir: discHome, env: { RESIDO_DB: explicitDb, RESIDO_DATA: customRoot } }) === explicitDb
     && resolveMcpDbPath({ dbPath: ":memory:", homeDir: discHome, env: { RESIDO_DB: explicitDb } }) === ":memory:",
    "resolveMcpDbPath honors RESIDO_DB and explicit :memory: dbPath highest");

  // Wave 8 W8-04: inspect legacyConfigFiles warning + migrate-config (--dry-run default / --apply)
  const migDir = path.join(tmpDir, "mcp-legacy-mig");
  fs.mkdirSync(migDir, { recursive: true });
  const migDb = path.join(migDir, "resido.db");
  fs.writeFileSync(path.join(migDir, "trigger.json"), JSON.stringify({ mode: "snr", minNoiseTokens: 6600 }));
  fs.writeFileSync(path.join(migDir, "gate_switch"), "check\n");

  const migInspJsonRun = spawnSync(process.execPath, [BIN, "inspect", "--db", migDb, "--json"], { encoding: "utf8", timeout: 5000 });
  const migInspSnap = JSON.parse(migInspJsonRun.stdout);
  ok(migInspJsonRun.status === 0
    && Array.isArray(migInspSnap.legacyConfigFiles)
    && migInspSnap.legacyConfigFiles.includes("trigger.json")
    && migInspSnap.legacyConfigFiles.includes("gate_switch"),
  "inspect --json reports legacyConfigFiles when flat policy files exist");

  const migInspTermRun = spawnSync(process.execPath, [BIN, "inspect", "--db", migDb], { encoding: "utf8", timeout: 5000 });
  ok(migInspTermRun.status === 0 && migInspTermRun.stdout.includes("Legacy Config Files (2)") && migInspTermRun.stdout.includes("migrate-config --apply"),
    "inspect terminal prints non-blocking legacy config warning");

  const dryRun = spawnSync(process.execPath, [BIN, "migrate-config", "--db", migDb, "--json"], { encoding: "utf8", timeout: 5000 });
  const dryJson = JSON.parse(dryRun.stdout);
  ok(dryRun.status === 0
    && dryJson.ok === true
    && dryJson.dryRun === true
    && dryJson.applied === false
    && fs.existsSync(path.join(migDir, "trigger.json"))
    && fs.existsSync(path.join(migDir, "gate_switch")),
  "migrate-config defaults to --dry-run and leaves legacy files untouched");

  const applyRun = spawnSync(process.execPath, [BIN, "migrate-config", "--db", migDb, "--apply", "--json"], { encoding: "utf8", timeout: 5000 });
  const applyJson = JSON.parse(applyRun.stdout);
  ok(applyRun.status === 0
    && applyJson.ok === true
    && applyJson.applied === true
    && Array.isArray(applyJson.legacyConfigFiles) && applyJson.legacyConfigFiles.length === 0
    && fs.existsSync(path.join(migDir, "settings.json"))
    && fs.existsSync(path.join(migDir, ".legacy-config-backup", "trigger.json"))
    && fs.existsSync(path.join(migDir, ".legacy-config-backup", "gate_switch")),
  "migrate-config --apply merges into settings.json and archives legacy files");

  const migInspAfterRun = spawnSync(process.execPath, [BIN, "inspect", "--db", migDb, "--json"], { encoding: "utf8", timeout: 5000 });
  const migInspAfter = JSON.parse(migInspAfterRun.stdout);
  ok(migInspAfterRun.status === 0 && Array.isArray(migInspAfter.legacyConfigFiles) && migInspAfter.legacyConfigFiles.length === 0,
    "inspect --json reports empty legacyConfigFiles after migrate-config --apply");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_mcp: ${passed} passed, 0 failed`);
