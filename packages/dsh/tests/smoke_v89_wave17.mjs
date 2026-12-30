#!/usr/bin/env node
/**
 * smoke_v89_wave17.mjs — Comprehensive regression suite for Wave 17 (W17-01 ~ W17-04):
 *   - W17-01: Ephemeral vs durable archived entity GC + user_locked exemption + doctor warn->healthy alignment
 *   - W17-02: Recall channel decoupled from anchorMode + legacy 'direct'/NULL normalization + dirty kv_defer_events cleanup
 *   - W17-03: Bidirectional prune->sub-turn 30s cooldown (with >=85% bypass), large-window 1.5x cooldown,
 *             anti-zero-fold ceiling guard (<2K), and warm 45s prune interval + getLastPruneAt()
 *   - W17-04: Claude Code Stop cold-start zero-write, recall citation closure, claude-stop deduplicated capture,
 *             and async UserPromptSubmit EmbeddingPort RRF fail-soft fallback
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openStore, EPHEMERAL_ENTITY_SLOTS, DEFAULT_RETENTION_CONFIG, runStoreDoctor } from "@resido/core/store";
import { evaluatePushRecall, evaluatePushRecallAsync } from "@resido/core/recall";
import { PRUNE_TO_SUBTURN_COOLDOWN_MS, PROVIDER_KV_PROFILES } from "@resido/core/kv-profile";
import { evaluateSnrTrigger, evaluateSubTurnTrigger, DEFAULT_SNR_CONFIG } from "@resido/core/snr";
import { createIntraTurnPruner } from "../lib/pruner.js";
import { dispatchClaudeHook, handleUserPromptSubmitAsync } from "../../claude/src/hooks.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log(`  PASS  ${msg}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w17-"));
const dbPath = path.join(tmpDir, "resido.db");

try {
  // ── W17-01: Ephemeral vs durable entity GC & doctor SSOT alignment ──
  console.log("\n[1] W17-01 Entity-Graph GC & doctor warn→healthy alignment");
  ok(EPHEMERAL_ENTITY_SLOTS.includes("progress") && EPHEMERAL_ENTITY_SLOTS.includes("next_step"), "EPHEMERAL_ENTITY_SLOTS exported");
  ok(DEFAULT_RETENTION_CONFIG.entityEphemeralArchivedMaxAgeDays === 1, "entityEphemeralArchivedMaxAgeDays=1 SSOT");

  const store = openStore(tmpDir, { dbPath, autoMigrate: false, bypassSingleton: true });
  const now = Date.now();
  const DAY = 24 * 3600 * 1000;
  const sid = "w17-sess-1";

  // Seed 1 active durable memory with entities (kept)
  store.createMemory({ sessionId: sid, scope: "session", slot: "decision", content: "activeGateway uses HTTP2KeepAlive timeoutMs=3000 on prodCluster" });
  // Seed 1 archived user-locked progress memory aged 20d (must be exempt!)
  const lockedEph = store.createMemory({
    sessionId: sid, scope: "session", slot: "progress", userLocked: true,
    content: "lockedMilestone preservedAlpha preservedBeta preservedGamma preservedDelta",
  });
  store.updateMemory(lockedEph.id, { status: "archived", recordLog: false });
  // Seed 1 archived durable decision aged 3d (must be kept!)
  const recentDur = store.createMemory({
    sessionId: sid, scope: "session", slot: "decision", userLocked: false,
    content: "recentDecision keepTokenOne keepTokenTwo keepTokenThree keepTokenFour",
  });
  store.updateMemory(recentDur.id, { status: "archived", recordLog: false });
  // Seed 25 archived ephemeral progress/next_step memories aged 2d (reclaimable!)
  for (let i = 0; i < 25; i++) {
    const m = store.createMemory({
      sessionId: sid,
      scope: "session",
      slot: i % 2 === 0 ? "progress" : "next_step",
      userLocked: false,
      content: `ephemeralStep${i} fileMod${i}.js symName${i}Func taskTag${i} workerNode${i} queueBuf${i}`,
    });
    store.updateMemory(m.id, { status: "archived", recordLog: false });
  }

  // Backdate updated_at directly for deterministic GC testing
  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(now - 20 * DAY, lockedEph.id);
  rawDb.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(now - 3 * DAY, recentDur.id);
  rawDb.prepare("UPDATE memories SET updated_at = ? WHERE status = 'archived' AND user_locked = 0 AND slot IN ('progress', 'next_step')").run(now - 2 * DAY);
  // Also insert dirty legacy recall/kv_defer rows for W17-02 testing
  rawDb.exec("CREATE TABLE IF NOT EXISTS kv_defer_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, model TEXT, saved_est INTEGER DEFAULT 0, created_at INTEGER NOT NULL);");
  rawDb.prepare("INSERT INTO kv_defer_events (session_id, kind, reason, model, saved_est, created_at) VALUES (?, 'pruner', 'kv-prefix-deferred', '[object Object]', 5000, ?)").run(sid, now);
  rawDb.close();

  const preStats = store.stats();
  ok(Number(preStats.memoryEntitiesReclaimable) >= 50, `stats reports reclaimable=${preStats.memoryEntitiesReclaimable}`);
  const docBefore = runStoreDoctor({ store, dataRoot: tmpDir, dbPath });
  ok(docBefore.status === "warn" && docBefore.warnings.some((w) => w.includes("reclaimable")), `doctor warns with reclaimable count (${docBefore.warnings.join("; ")})`);

  const gcRes = store.pruneArchivedEntities({ now });
  store.walCheckpoint("TRUNCATE");
  ok(gcRes.deletedEphemeral >= 50 && gcRes.deletedOld === 0, `pruneArchivedEntities removed ephemeral=${gcRes.deletedEphemeral}, preserved durable`);

  const postStats = store.stats();
  ok(Number(postStats.memoryEntitiesReclaimable) === 0, `reclaimable dropped to 0 after GC (got ${postStats.memoryEntitiesReclaimable})`);
  const docAfter = runStoreDoctor({ store, dataRoot: tmpDir, dbPath });
  ok(docAfter.status === "healthy" && docAfter.warnings.length === 0, `doctor recovered to healthy after GC (${docAfter.summary})`);

  // Verify user_locked archived & recent durable archived entities are preserved
  const rawCheck = new DatabaseSync(dbPath, { readOnly: true });
  const lockedCnt = Number(rawCheck.prepare("SELECT COUNT(*) AS n FROM memory_entities WHERE memory_id = ?").get(lockedEph.id)?.n || 0);
  const durCnt = Number(rawCheck.prepare("SELECT COUNT(*) AS n FROM memory_entities WHERE memory_id = ?").get(recentDur.id)?.n || 0);
  rawCheck.close();
  ok(lockedCnt > 0 && durCnt > 0, `user_locked archived (${lockedCnt}) and recent durable archived (${durCnt}) entities preserved`);

  // ── W17-02: Recall channel attribution & legacy dirty telemetry cleanup ──
  console.log("\n[2] W17-02 Recall channel separation & telemetry cleanup");
  const archMem = store.createMemory({
    sessionId: sid, scope: "session", slot: "decision",
    content: "ledgerWorker.js uses ringBufferCap=1024 and batchFlushMs=250 for WAL safety.",
    tags: ["ledgerWorker", "ringBufferCap"],
  });
  store.updateMemory(archMem.id, { status: "archived", recordLog: false });
  const fakeSess = { id: sid, surface: { nodes: [] }, eventAt: () => undefined };
  const rDirect = evaluatePushRecall({ store, session: fakeSess, sessionId: sid, cue: "What ringBufferCap does ledgerWorker.js use?" });
  ok(rDirect.injected === true && rDirect.anchorMode === "direct" && ["fts", "entity-graph", "fts+entity-graph"].includes(rDirect.channel),
    `recall separates anchorMode=${rDirect.anchorMode} vs channel=${rDirect.channel}`);

  // Pure graph hit simulation via stub store
  const graphOnlyStore = {
    searchRecallPool: () => [],
    queryEntityGraphRecall: () => [{ id: "g1", slot: "decision", scope: "session", status: "archived", content: "graphBridge.js connects alphaNode to betaNode with retryLimit=5", tags: [], userLocked: false }],
    listMemories: () => [],
  };
  const rGraph = evaluatePushRecall({ store: graphOnlyStore, session: fakeSess, sessionId: sid, cue: "graphBridge.js retryLimit betaNode", config: { enabled: true, minScore: 0.25 } });
  ok(rGraph.injected === true && rGraph.channel === "entity-graph" && rGraph.anchorMode === "direct",
    `entity-graph-only recall emits channel=${rGraph.channel}, anchorMode=${rGraph.anchorMode}`);

  // Mixed FTS + entity-graph hit simulation
  const mixedStore = {
    searchRecallPool: () => [{ id: "f1", slot: "decision", scope: "session", status: "archived", content: "graphBridge.js retryLimit=5 alphaNode config", tags: [], userLocked: false }],
    queryEntityGraphRecall: () => [{ id: "g2", slot: "decision", scope: "session", status: "archived", content: "graphBridge.js betaNode timeoutMs=900", tags: [], userLocked: false }],
    listMemories: () => [],
  };
  const rMix = evaluatePushRecall({ store: mixedStore, session: fakeSess, sessionId: sid, cue: "graphBridge.js retryLimit betaNode", config: { enabled: true, minScore: 0.25 } });
  ok(rMix.injected === true && rMix.channel === "fts+entity-graph" && rMix.anchorMode === "direct",
    `mixed recall emits channel=${rMix.channel}, anchorMode=${rMix.anchorMode}`);

  // Legacy 'direct' and NULL normalized to 'fts'
  store.recordRecallEvent({ sessionId: sid, cue: "legacy direct", candidateCount: 2, hitCount: 1, items: [{ id: archMem.id }], channel: "direct" });
  store.recordRecallEvent({ sessionId: sid, cue: "legacy null", candidateCount: 2, hitCount: 1, items: [{ id: archMem.id }] });
  const chSum = store.getRecallChannelSummary({ sinceMs: 0, sessionId: sid });
  ok(!chSum.some((c) => c.key === "direct") && chSum.some((c) => c.key === "fts" && c.count === 2),
    `getRecallChannelSummary normalizes legacy direct/NULL to fts (${JSON.stringify(chSum)})`);

  // pruneNoiseLogs sanitizes '[object Object]' model without deleting row count
  const noiseRes = store.pruneNoiseLogs();
  ok(noiseRes.sanitizedKvDeferModels === 1, `pruneNoiseLogs sanitized dirty kv_defer_events model (${noiseRes.sanitizedKvDeferModels})`);
  ok(store.getKvDeferSummary({ sinceMs: 0, sessionId: sid }).total === 1, "dirty row count preserved after model sanitization");

  // ── W17-03: Bidirectional KV cooldown, anti-zero-fold guard, warm interval ──
  console.log("\n[3] W17-03 Bidirectional KV cooldown & anti-zero-fold guard");
  ok(PRUNE_TO_SUBTURN_COOLDOWN_MS === 30000, "PRUNE_TO_SUBTURN_COOLDOWN_MS=30000 SSOT");
  ok(PROVIDER_KV_PROFILES.anthropic.warmPruneMinIntervalMs === 45000 && PROVIDER_KV_PROFILES.deepseek.warmPruneMinIntervalMs === 45000,
    "warmPruneMinIntervalMs=45000 across provider profiles");

  const stBlocked = evaluateSubTurnTrigger({
    nodes: [1, 2, 3, 4], eventAt: () => undefined, step: 16,
    contextWindow: 128000, pressureTokens: 80000, lastPruneAt: now - 5000, now,
  });
  ok(!stBlocked.shouldTrigger && stBlocked.kvDeferred === true && stBlocked.reason === "subturn-post-prune-cooldown",
    `prune->sub-turn 30s cooldown blocks 5s double-cut (${stBlocked.reason})`);

  const stBypass = evaluateSubTurnTrigger({
    nodes: [1, 2, 3, 4], eventAt: () => undefined, step: 16,
    contextWindow: 128000, pressureTokens: 115000, lastPruneAt: now - 5000, now,
  });
  ok(stBypass.reason !== "subturn-post-prune-cooldown", `emergency >=85% pressure bypasses post-prune cooldown (${stBypass.reason})`);

  // Large window low-pressure 1.5x sub-turn cooldown (90s -> 135s)
  const stLargeCd = evaluateSubTurnTrigger({
    nodes: [1, 2, 3, 4], eventAt: () => undefined, step: 16,
    contextWindow: 1000000, pressureTokens: 150000, lastSubTurnAt: now - 110000, now,
    config: { ...DEFAULT_SNR_CONFIG, subTurnCooldownSec: 90 },
  });
  ok(!stLargeCd.shouldTrigger && stLargeCd.reason === "subturn-cooldown",
    `1M window low-pressure extends sub-turn cooldown 90s->135s (blocked at 110s)`);

  // Anti-zero-fold ceiling guard (<2K foldable tokens)
  const tinyEvs = new Map([
    [1, { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "short prompt one" }] } }],
    [2, { type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "short reply one" }] } } }],
    [3, { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "short prompt two" }] } }],
    [4, { type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "short reply two" }] } } }],
    [5, { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "short prompt three" }] } }],
  ]);
  const zeroFold = evaluateSnrTrigger({
    nodes: [1, 2, 3, 4, 5], eventAt: (s) => tinyEvs.get(s), hasPriorCheckpoint: true,
    pressureTokens: 80000, contextWindow: 128000, now,
  });
  ok(!zeroFold.shouldTrigger && zeroFold.reason === "below-ceiling-min-fold",
    `anti-zero-fold ceiling guard rejects <2K empty fold (${zeroFold.reason})`);

  const prunerInst = createIntraTurnPruner({ bridgeDir: tmpDir, store });
  ok(typeof prunerInst.getLastPruneAt === "function" && prunerInst.getLastPruneAt("none") === 0,
    "createIntraTurnPruner exposes getLastPruneAt()");

  // ── W17-04: Claude Stop & Async UserPromptSubmit EmbeddingPort fail-soft ──
  console.log("\n[4] W17-04 Claude Stop closed-loop & async EmbeddingPort fail-soft");
  const coldDb = path.join(tmpDir, "never-created", "resido.db");
  const coldStop = dispatchClaudeHook("stop", {
    dbPath: coldDb, projectKey: tmpDir, sessionId: "cold-s",
    stdinText: JSON.stringify({ session_id: "cold-s", cwd: tmpDir, last_assistant_message: "Done." }),
  });
  ok(coldStop.ok && !fs.existsSync(coldDb), "Claude Stop cold-start is zero-write");

  const failEmbPort = { isAvailable: () => true, embed: async () => { throw new Error("simulated timeout"); } };
  const asyncRes = await handleUserPromptSubmitAsync({
    dbPath, projectKey: tmpDir, sessionId: sid, embeddingPort: failEmbPort,
    stdinText: JSON.stringify({ session_id: sid, cwd: tmpDir, prompt: "What ringBufferCap does ledgerWorker.js use?" }),
  });
  ok(asyncRes.ok && asyncRes.injected && ["fts", "entity-graph", "fts+entity-graph"].includes(asyncRes.channel),
    `async UserPromptSubmit fails soft to sync recall (channel=${asyncRes.channel})`);

  const stopRes = dispatchClaudeHook("stop", {
    dbPath, projectKey: tmpDir, sessionId: sid,
    stdinText: JSON.stringify({
      session_id: sid, cwd: tmpDir,
      last_assistant_message: "ledgerWorker.js uses ringBufferCap=1024 and batchFlushMs=250.",
    }),
  });
  ok(stopRes.ok && stopRes.citedCount >= 1, `Claude Stop closes citation loop (citedCount=${stopRes.citedCount})`);

  // evaluatePushRecallAsync fail-soft sanity
  const rAsyncCore = await evaluatePushRecallAsync({
    store, session: fakeSess, sessionId: sid, cue: "What ringBufferCap does ledgerWorker.js use?", embeddingPort: failEmbPort,
  });
  ok(rAsyncCore.injected === true && ["fts", "entity-graph", "fts+entity-graph"].includes(rAsyncCore.channel),
    `evaluatePushRecallAsync preserves real channel on fail-soft (${rAsyncCore.channel})`);

  store.close();
  console.log(`\nsmoke_v89_wave17: ${passed} checks passed.`);
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_err) { void _err; }
}
