/**
 * smoke_v76_closed_loop_telemetry.mjs
 *
 * Verifies v0.5 closed-loop real telemetry:
 *   1. Schema v12 idempotent migration (snr_after, re_read_misses, re_read_targets_json)
 *   2. recordCheckpoint / getCheckpoint / recordReReadMiss atomic persistence
 *   3. Truthful sawtoothHistory: unmeasured checkpoints keep snr=null; measured snrAfter plots real values
 *   4. getCockpitAnalytics exposes snrAfterStats, reReadMisses, prunedItems, reReadMissRate
 *   5. pruner.js createIntraTurnPruner measures real snrBefore/snrAfter, extracts prunedPaths,
 *      detects Re-read Misses within 3 steps (ignoring edit tools & expired >3-step windows)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore } from "@resido/core/store";
import {
  createIntraTurnPruner,
  pruneConsumedToolResults,
  normalizeReReadPath,
  detectReReadMisses,
} from "../lib/pruner.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "resido-v76-"));
}

function makeMockSession(id) {
  const events = new Map();
  let nextSeq = 1;
  const surface = { nodes: [] };
  const session = {
    id,
    surface,
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (ev) => (ev && ev.data && ev.data.message) || null,
    append(type, data, opts = {}) {
      const seq = nextSeq++;
      const ev = { seq, time: Date.now(), type, data };
      events.set(seq, ev);
      const op = opts && opts.surfaceOp;
      if (op && op.op === "replace") {
        const next = [];
        let inserted = false;
        for (const n of surface.nodes) {
          if (n >= op.startSeq && n <= op.endSeq) {
            if (!inserted) { next.push(seq); inserted = true; }
            continue;
          }
          next.push(n);
        }
        if (!inserted) next.push(seq);
        surface.nodes = next;
        return seq;
      }
      if (type === "user/message" || type === "assistant/message" || type === "tool/result") {
        surface.nodes.push(seq);
      }
      return seq;
    },
  };
  return session;
}

const tmp = makeTempDir();
try {
  // 1) Schema v12 migration & idempotency
  const dbPath = path.join(tmp, "ledger.db");
  const store1 = openStore(tmp, { dbPath, autoMigrate: false });
  assert.ok(Number(store1.getMeta("schema_version")) >= 12, "Schema should upgrade to v12+");

  const sid = "sess-v76-telemetry";
  const now = Date.now();

  // 2) Record legacy checkpoint WITHOUT snrAfter -> must keep snr=null on sawtoothHistory *_after
  const ckLegacy = store1.recordCheckpoint({
    id: "ck-legacy",
    sessionId: sid,
    triggerSource: "snr",
    distillMode: "llm-delta",
    status: "applied",
    beforeTokens: 40000,
    afterTokens: 8000,
    snrBefore: 0.22,
    pressureRatioBefore: 0.31,
    createdAt: now - 60000,
  });
  const gotLegacy = store1.getCheckpoint(ckLegacy);
  assert.equal(gotLegacy.snrAfter, null, "Unmeasured checkpoint must keep snrAfter=null");
  assert.equal(gotLegacy.reReadMisses, 0);

  // 3) Record measured checkpoint WITH snrAfter + reReadTargets
  const ckPrune = store1.recordCheckpoint({
    id: "ck-prune-1",
    sessionId: sid,
    triggerSource: "intra-turn-prune",
    distillMode: "tool-prune",
    status: "applied",
    shadowedCount: 4,
    beforeTokens: 24000,
    afterTokens: 2000,
    snrBefore: 0.18,
    snrAfter: 0.56,
    reReadTargets: ["src/auth.js", "src/cache.js"],
    createdAt: now - 30000,
  });
  const gotPrune = store1.getCheckpoint(ckPrune);
  assert.equal(gotPrune.snrAfter, 0.56);
  assert.deepEqual(gotPrune.reReadTargets, ["src/auth.js", "src/cache.js"]);

  // Increment reReadMiss atomically
  const upd = store1.recordReReadMiss(ckPrune, 1);
  assert.equal(upd.reReadMisses, 1);
  assert.equal(store1.recordReReadMiss("non-existent-id", 1), null, "Missing checkpoint must fail-soft");

  // 4) Cockpit analytics verification
  const analytics = store1.getCockpitAnalytics({ range: "24h", sessionId: sid });
  assert.equal(analytics.checkpoints.prunedItems, 4);
  assert.equal(analytics.checkpoints.reReadMisses, 1);
  assert.equal(analytics.checkpoints.reReadMissRate, 0.25);
  assert.equal(analytics.snrAfterStats.count, 1);
  assert.equal(analytics.snrAfterStats.avg, 0.56);
  assert.equal(analytics.snrAfterStats.avgDelta, 0.38);

  const saw = analytics.sessionDetail.sawtoothHistory;
  const pageAfter = saw.find((p) => p.event === "page_after");
  const pruneAfter = saw.find((p) => p.event === "prune_after");
  assert.equal(pageAfter.snr, null, "Unmeasured page_after must never fabricate SNR");
  assert.equal(pruneAfter.snr, 0.56, "Measured prune_after must emit real snrAfter");
  assert.equal(analytics.sessionDetail.runtimeStages.prune.reReadMisses, 1);
  assert.equal(analytics.sessionDetail.runtimeStages.prune.reReadMissRate, 0.25);

  store1.close();

  // Re-open same DB to verify Schema v12 idempotency
  const store2 = openStore(tmp, { dbPath, autoMigrate: false });
  assert.ok(Number(store2.getMeta("schema_version")) >= 12);
  assert.equal(store2.getCheckpoint(ckPrune).reReadMisses, 1);

  // 5) Live pruner middleware test: real snrBefore/snrAfter + 3-step Re-read Miss detection
  const liveSid = "sess-v76-live-pruner";
  const sess = makeMockSession(liveSid);
  sess.append("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "Debug auth build failure" }] });

  // Add 6 consumed tool calls: first 2 are huge read_file logs (eligible to be pruned outside keepRecentToolResults=4)
  const bigNoise = "2026-12-20 INFO verbose build log output line 0123456789abcdef\n".repeat(420);
  const files = ["./src/heavy_dump_a.log", "src/heavy_dump_b.log", "src/c.js", "src/d.js", "src/e.js", "src/f.js"];
  for (let i = 0; i < files.length; i++) {
    const cid = `call-${i}`;
    sess.append("assistant/message", {
      message: {
        role: "assistant",
        content: [{ type: "tool-call", id: cid, name: "read_file", input: { Path: files[i] } }],
      },
    });
    sess.append("tool/result", {
      message: {
        role: "tool",
        source: { kind: "tool", callId: cid, toolName: "read_file" },
        content: [{ type: "text", text: i < 2 ? bigNoise : "short ok" }],
      },
    });
  }
  sess.append("assistant/message", {
    message: { role: "assistant", content: [{ type: "text", text: "Consumed all outputs." }] },
  });

  // Verify normalizeReReadPath
  assert.equal(normalizeReReadPath(".\\src\\heavy_dump_a.log/"), "src/heavy_dump_a.log");

  const bridgeDir = path.join(tmp, "bridge");
  fs.mkdirSync(bridgeDir, { recursive: true });
  let clock = now;
  const pruner = createIntraTurnPruner({
    bridgeDir,
    store: store2,
    gateStateFn: () => "on",
    sessionGateFn: () => ({ allowed: true }),
    sessionFileFn: () => "",
    now: () => clock,
  });

  // Step 5: middleware prunes first 2 huge tool outputs and records real snrBefore/snrAfter + prunedPaths
  await pruner.middleware({ step: 5, agent: { session: sess } }, async () => {});
  const cks = store2.listCheckpoints({ sessionId: liveSid });
  assert.equal(cks.length, 1, "Pruner middleware should record 1 checkpoint");
  const pCk = cks[0];
  assert.equal(pCk.distillMode, "tool-prune");
  assert.ok(pCk.snrBefore !== null && pCk.snrAfter !== null, "Pruner must record both snrBefore and snrAfter");
  assert.ok(pCk.snrAfter > pCk.snrBefore, `Expected snrAfter (${pCk.snrAfter}) > snrBefore (${pCk.snrBefore})`);
  assert.ok(pCk.reReadTargets.includes("src/heavy_dump_a.log"), "Pruned path should be normalized and persisted");
  assert.equal(pCk.reReadMisses, 0);

  // Step 6 (within 3-step window): model edits heavy_dump_b.log (NOT a read!) and re-reads heavy_dump_a.log (IS a re-read miss!)
  sess.append("assistant/message", {
    message: {
      role: "assistant",
      content: [
        { type: "tool-call", id: "edit-1", name: "edit_file", input: { Path: "src/heavy_dump_b.log" } },
        { type: "tool-call", id: "reread-1", name: "read_file", input: { Path: "src/heavy_dump_a.log" } },
      ],
    },
  });
  clock += 5000;
  await pruner.middleware({ step: 6, agent: { session: sess } }, async () => {});
  assert.equal(store2.getCheckpoint(pCk.id).reReadMisses, 1, "Re-reading pruned file within 3 steps must increment re_read_misses to 1");

  // Step 7: re-reading same already-counted path must NOT double-count
  sess.append("assistant/message", {
    message: {
      role: "assistant",
      content: [{ type: "tool-call", id: "reread-dup", name: "view_file", input: { Path: "src/heavy_dump_a.log" } }],
    },
  });
  clock += 5000;
  await pruner.middleware({ step: 7, agent: { session: sess } }, async () => {});
  assert.equal(store2.getCheckpoint(pCk.id).reReadMisses, 1, "Same pruned path must not be double-counted");

  // Step 10 (> 3 steps after step 5): reading heavy_dump_b.log is expired -> must NOT count as miss
  sess.append("assistant/message", {
    message: {
      role: "assistant",
      content: [{ type: "tool-call", id: "late-read", name: "read_file", input: { Path: "src/heavy_dump_b.log" } }],
    },
  });
  clock += 5000;
  await pruner.middleware({ step: 10, agent: { session: sess } }, async () => {});
  assert.equal(store2.getCheckpoint(pCk.id).reReadMisses, 1, "Read after >3-step window must not count as miss");

  // Direct unit check on detectReReadMisses pure helper
  const emptyDet = detectReReadMisses(sess, [], 10, 3);
  assert.deepEqual(emptyDet, { hits: [], remaining: [] });

  // Verify pruneConsumedToolResults returns prunedPaths directly
  const directSess = makeMockSession("direct-prune");
  directSess.append("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "Hi" }] });
  for (let i = 0; i < 6; i++) {
    const cid = `d-${i}`;
    directSess.append("assistant/message", {
      message: { role: "assistant", content: [{ type: "tool-call", id: cid, name: "read_file", input: { path: `dir/f_${i}.txt` } }] },
    });
    directSess.append("tool/result", {
      message: { role: "tool", source: { kind: "tool", callId: cid, toolName: "read_file" }, content: [{ type: "text", text: i < 2 ? bigNoise : "ok" }] },
    });
  }
  directSess.append("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
  const directRes = pruneConsumedToolResults(directSess);
  assert.equal(directRes.pruned, true);
  assert.deepEqual(directRes.prunedPaths, ["dir/f_0.txt", "dir/f_1.txt"]);

  store2.close();
  console.log("PASS smoke_v76_closed_loop_telemetry");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
