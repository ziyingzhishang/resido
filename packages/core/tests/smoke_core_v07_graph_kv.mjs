#!/usr/bin/env node
/**
 * smoke_core_v07_graph_kv.mjs — Wave 11 (v0.7) Core regression tests:
 *   1. Schema v12 -> v13 idempotent migration & memory_entities backfill
 *   2. 1-hop / 2-hop cross-session entity graph recall
 *   3. quarantineSupersededEchoes prevents stale echo leaks while preserving bi-temporal history
 *   4. parseInlineTextPlan integration with reduceExecutionState
 *   5. EmbeddingPort contract + evaluatePushRecallAsync RRF + fail-soft fallback
 *   6. Provider-aware kv_profile + paired change-point deferral + thrashing detection
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openStore } from "../src/store.js";
import { evaluatePushRecall, evaluatePushRecallAsync, fuseRrfRanks, cosineSimilarity } from "../src/recall.js";
import { reduceExecutionState } from "../src/execution.js";
import { parseInlineTextPlan } from "../src/plan_parser.js";
import { createHostAdapter, createNoopEmbeddingPort } from "../src/ports.js";
import {
  resolveProviderKvProfile,
  computeTaskChangePoint,
  detectThrashingLoop,
  shouldDeferForProviderKv,
  shouldDeferWarmImageOffload,
} from "../src/kv_profile.js";
import { evaluateKvMutationRoi } from "../src/tokens.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v07-core-"));
try {
  // [1] Schema v12 -> v13 idempotent migration & backfill
  const legacyDbPath = path.join(tmp, "legacy_v12.db");
  const raw = new DatabaseSync(legacyDbPath);
  raw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE memories (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'session',
      slot TEXT NOT NULL DEFAULT 'note', content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active', user_locked INTEGER NOT NULL DEFAULT 0,
      origin TEXT NOT NULL DEFAULT 'llm', source_seqs TEXT NOT NULL DEFAULT '[]',
      checkpoint_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      auto_protected INTEGER NOT NULL DEFAULT 0, survival_count INTEGER NOT NULL DEFAULT 1,
      project_key TEXT, supersedes_id TEXT, recall_hits INTEGER NOT NULL DEFAULT 0,
      recall_cites INTEGER NOT NULL DEFAULT 0, last_recalled_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE memories_fts USING fts5(content, tags, slot, scope, content='memories', content_rowid='rowid', tokenize='unicode61');
    CREATE TABLE checkpoints (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, official_compaction_id TEXT, trigger_source TEXT NOT NULL, trigger_basis TEXT, distill_mode TEXT NOT NULL, provider TEXT, model TEXT, reasoning_effort TEXT, status TEXT NOT NULL, skip_reason TEXT, shadow_start_seq INTEGER, shadow_end_seq INTEGER, shadowed_count INTEGER DEFAULT 0, before_tokens INTEGER DEFAULT 0, after_tokens INTEGER DEFAULT 0, working_set TEXT, diff_json TEXT, duration_ms INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE gate_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, verdict TEXT, count INTEGER DEFAULT 1, reasons_json TEXT, criteria_json TEXT, focus_score REAL, check_ms REAL, created_at INTEGER NOT NULL);
    CREATE TABLE curation_log (id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT, session_id TEXT, op TEXT, before_json TEXT, after_json TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE recall_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, cue TEXT, channel TEXT, candidate_count INTEGER DEFAULT 0, hit_count INTEGER DEFAULT 0, injected_tokens INTEGER DEFAULT 0, cited INTEGER DEFAULT 0, cited_count INTEGER DEFAULT 0, skip_reason TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE session_snapshots (session_id TEXT PRIMARY KEY, title TEXT, cwd TEXT, model TEXT, context_window INTEGER DEFAULT 128000, pressure_tokens INTEGER DEFAULT 0, pressure_ratio REAL, snr REAL, should_trigger INTEGER DEFAULT 0, snr_reason TEXT, noise_json TEXT, sampled_at INTEGER NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '12');
    INSERT INTO memories (id, session_id, scope, slot, content, tags, status, user_locked, origin, created_at, updated_at)
      VALUES ('m-legacy-1', 'ses-mig', 'session', 'decision', 'Configured packages/pay/settlement_loop.js SLA 18ms p99', 'billing-gateway', 'archived', 0, 'llm', 1000, 1000);
  `);
  raw.close();

  const migStore = openStore(tmp, { dbPath: legacyDbPath, autoMigrate: false });
  ok(Number(migStore.getMeta("schema_version")) >= 13, "v12 DB migrated cleanly to Schema v13");
  const graphHitMig = migStore.queryEntityGraphRecall({ sessionId: "ses-mig", query: "billing-gateway SLA", limit: 5 });
  ok(graphHitMig.some((m) => m.id === "m-legacy-1"), "backfilled memory_entities serves migrated row");
  migStore.close();

  // Re-open to verify idempotency
  const migStore2 = openStore(tmp, { dbPath: legacyDbPath, autoMigrate: false });
  ok(Number(migStore2.getMeta("schema_version")) >= 13, "v13 migration is idempotent on reopen");
  migStore2.close();

  // [2] 2-hop cross-session entity graph recall
  const store = openStore(tmp, { dbPath: ":memory:", autoMigrate: false });
  const sid = "ses-graph";
  store.createMemory({
    sessionId: sid, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "Component billing-gateway is implemented in packages/pay/settlement_loop.js.",
    eventTime: "2026-11-01",
  });
  const m2 = store.createMemory({
    sessionId: sid, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "Benchmarked packages/pay/settlement_loop.js and enforced SLA ceiling of 18ms p99.",
    eventTime: "2026-11-20",
  });
  store.updateMemory(m2.id, { status: "archived", recordLog: false });
  const gHits = store.queryEntityGraphRecall({ sessionId: sid, query: "What latency SLA applies to billing-gateway?", limit: 6 });
  ok(gHits.some((h) => h.content.includes("18ms p99")), "1-hop entity expansion resolves billing-gateway -> settlement_loop.js -> 18ms p99");

  // [3] Superseded echo quarantine + bi-temporal recall
  const sidKu = "ses-ku";
  const oldPort = store.createMemory({
    sessionId: sidKu, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "[2026/11/02] Configured initial metrics_port to 9090.",
    eventTime: "2026-11-02", factKey: "metrics_port",
  });
  const echoPort = store.createMemory({
    sessionId: sidKu, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "[2026/11/03] Initial smoke check passed with 9090.",
    eventTime: "2026-11-03",
  });
  store.updateMemory(echoPort.id, { status: "archived", recordLog: false });
  store.supersedeMemory(oldPort.id, {
    sessionId: sidKu, scope: "session", slot: "decision", userLocked: false, origin: "llm",
    content: "[2026/12/09] Updated metrics_port to 8443, superseding the earlier setting.",
    eventTime: "2026-12-09", factKey: "metrics_port",
  });
  const echoAfter = store.getMemory(echoPort.id);
  ok(Boolean(echoAfter.validTo), "stale echo row receives valid_to quarantine on supersedeMemory");
  const poolAfter = store.searchRecallPool("metrics_port 9090", { sessionId: sidKu, includeActiveSession: false, limit: 20 });
  ok(!poolAfter.some((r) => r.content.includes("9090")), "searchRecallPool excludes quarantined stale echo & superseded row");
  const btBefore = store.queryBiTemporalRecall({ sessionId: sidKu, query: "Which metrics_port was used BEFORE the latest update?", limit: 3 });
  ok(btBefore.matched && btBefore.items.some((r) => r.content.includes("9090")), "bi-temporal asksBefore still recovers superseded history");
  const pushBefore = evaluatePushRecall({ store, sessionId: sidKu, cue: "Which metrics_port was used BEFORE the latest update?", config: { enabled: true } });
  ok(pushBefore.injected && pushBefore.channel === "bitemporal" && pushBefore.recallText.includes("9090"), "evaluatePushRecall routes asksBefore to bitemporal channel");

  // [4] parseInlineTextPlan + reduceExecutionState
  const inlinePlan = parseInlineTextPlan("Updated execution plan: 1) Audit JWT [completed]; 2) Refactor cache [in_progress]; 3) Stress test [pending].");
  ok(Array.isArray(inlinePlan) && inlinePlan.length === 3 && inlinePlan[1].status === "in_progress", "parseInlineTextPlan extracts inline bracketed plan");
  const evs = [{ seq: 1, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "Updated execution plan: 1) Audit JWT [completed]; 2) Refactor cache [in_progress]; 3) Stress test [pending]." }] } } }];
  const reduced = reduceExecutionState([1], (s) => evs[s - 1]);
  ok(reduced.hasPlan && reduced.counts.inProgress === 1 && reduced.counts.completed === 1, "reduceExecutionState reduces inline plain-text plan");

  // [5] EmbeddingPort + RRF hybrid recall + fail-soft
  const noopEmb = createNoopEmbeddingPort();
  const adapter = createHostAdapter({ host: "test", embedding: noopEmb });
  ok(adapter.embedding === noopEmb && noopEmb.isAvailable() === false, "HostAdapter accepts optional EmbeddingPort");
  const sidEmb = "ses-emb";
  store.createMemory({ sessionId: sidEmb, scope: "session", slot: "decision", userLocked: false, origin: "llm", content: "KV prefix TTL is 5 minutes across gateway nodes." });
  const mockEmb = {
    isAvailable: () => true,
    dimensions: 3,
    modelId: "mock-3d",
    embed: async (texts) => texts.map((t) => /warm|stay|ttl|cache/i.test(t) ? [1, 0, 0] : [0, 1, 0]),
  };
  const embRes = await evaluatePushRecallAsync({
    store, sessionId: sidEmb, cue: "how long does the prompt cache stay warm?", embeddingPort: mockEmb, config: { enabled: true, maxItems: 3 },
  });
  ok(embRes.injected && embRes.recallText.includes("5 minutes"), "evaluatePushRecallAsync resolves zero-lexical-overlap paraphrase via EmbeddingPort RRF");
  ok(cosineSimilarity([1, 0], [1, 0]) === 1 && fuseRrfRanks([[{ id: "a" }], [{ id: "a" }]]).get("a") > 0.03, "cosineSimilarity and fuseRrfRanks work");
  const failRes = await evaluatePushRecallAsync({
    store, sessionId: sidEmb, cue: "metrics_port", embeddingPort: { isAvailable: () => true, embed: async () => { throw new Error("boom"); } }, config: { enabled: true },
  });
  ok(failRes !== null && typeof failRes === "object", "evaluatePushRecallAsync fails soft when EmbeddingPort throws");
  store.close();

  // [6] kv_profile + change-point + thrashing + cacheWriteMultiplier
  const ant = resolveProviderKvProfile("claude-sonnet-4");
  const ds = resolveProviderKvProfile("deepseek-chat");
  ok(ant.highWritePenalty === true && ant.cacheWriteMult === 1.25 && ds.highWritePenalty === false, "resolveProviderKvProfile classifies Anthropic vs DeepSeek");
  const samePhase = Array.from({ length: 8 }, (_, i) => ({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", name: "bash", input: { cmd: `pnpm test --filter mod${i}` } }] } } }));
  ok(computeTaskChangePoint(samePhase) < 0.55, `same-phase bash steps have low change-point (${computeTaskChangePoint(samePhase)})`);
  ok(shouldDeferForProviderKv({ profile: ant, cacheHitRatio: 0.9, pressureRatio: 0.2, changePointScore: 0.2, isThrashing: false }) === true, "high-write-penalty warm mid-phase defers");
  ok(shouldDeferForProviderKv({ profile: ds, cacheHitRatio: 0.9, pressureRatio: 0.2, changePointScore: 0.2, isThrashing: false }) === false, "low-write-penalty DeepSeek never defers for change-point");
  ok(shouldDeferWarmImageOffload({ profile: ant, cacheHitRatio: 0.9, pressureRatio: 0.2, activeImageCount: 4 }) === true, "Anthropic warm low-pressure defers image/offload");
  const thrashEvs = Array.from({ length: 4 }, () => ({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", name: "edit_file", input: { Path: "src/loop.js" } }] } } }));
  ok(detectThrashingLoop(thrashEvs).thrashing === true, "detectThrashingLoop flags >=3 repeated identical tool:path calls");
  const roiBase = evaluateKvMutationRoi({ invalidatedSuffixTokens: 50000, savedTokens: 10000, cacheHitRatio: 0.9, cacheWriteMultiplier: 1.0, isPrune: true });
  const roiWrite = evaluateKvMutationRoi({ invalidatedSuffixTokens: 50000, savedTokens: 10000, cacheHitRatio: 0.9, cacheWriteMultiplier: 1.25, isPrune: true });
  ok(roiWrite.rebuildPenalty > roiBase.rebuildPenalty, "cacheWriteMultiplier=1.25 increases rebuildPenalty cleanly");

  console.log(`[smoke_core_v07_graph_kv] PASS (${passed} assertions)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
