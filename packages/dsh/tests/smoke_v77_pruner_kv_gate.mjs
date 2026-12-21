/**
 * smoke_v77_pruner_kv_gate.mjs
 *
 * Verifies v0.5 KV-aware Pruner Prefix-Cost Gate & Unified Core KV ROI Model:
 *   1. SSOT evaluateKvMutationRoi: cold cache (<5%) zero rebuild penalty; warm cache (>=50%) convex write/read penalty; null fallback preserves legacy 0.35
 *   2. Pruner defers mid-prefix mutation under warm KV cache + low pressure (reason="kv-prefix-deferred")
 *   3. Pruner immediately applies when Prompt Caching is off (cacheHitRatio=0.02 < 5%)
 *   4. Pruner bypasses KV deferral at high pressure (>=0.40 with >=24k batch) or emergency wall (>=0.75)
 *   5. Warm-KV single-sweep BULK drain clears all eligible BULK logs in one pass while sparing HIGH_SIGNAL/PLAN_ARTIFACT
 *   6. measureSurfaceUsage tracks recentPeakCacheHitRatio across recent 6 assistant steps (prevents 1-step post-prune cache-miss blindness)
 *   7. snr.js coldStart warm-cache guard defers low-pressure warm-cache folds while preserving cacheHitRatio=null zero-regression
 */
import assert from "node:assert/strict";
import { evaluateKvMutationRoi } from "@resido/core/tokens";
import { evaluateSnrTrigger, measureSurfaceUsage } from "@resido/core/snr";
import { pruneConsumedToolResults } from "../lib/pruner.js";

function makeSession(id) {
  const events = new Map();
  let nextSeq = 1;
  const surface = { nodes: [] };
  return {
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
}

function buildMixedNoiseSession(id, bulkCount = 3, bulkRepeats = 420) {
  const s = makeSession(id);
  s.append("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "Debug auth build" }] });

  // Early high-signal grep (~2.5k tok)
  const grepText = "TypeError: src/auth.js:42 race condition in refreshToken()\n".repeat(160);
  s.append("assistant/message", {
    message: { role: "assistant", content: [{ type: "tool-call", id: "c-grep", name: "grep", input: { Path: "src/auth.js" } }] },
  });
  const grepSeq = s.append("tool/result", {
    message: { role: "tool", source: { kind: "tool", callId: "c-grep", toolName: "grep" }, content: [{ type: "text", text: grepText }] },
  });
  s.append("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "Saw grep." }] } });

  // BULK bash logs
  const bulkText = "2026-12-20T10:00:00Z INFO [build] chunk=0123456789abcdef bytes=16384 status=ok\n".repeat(bulkRepeats);
  const bulkSeqs = [];
  for (let i = 0; i < bulkCount; i++) {
    const cid = `c-bulk-${i}`;
    s.append("assistant/message", {
      message: { role: "assistant", content: [{ type: "tool-call", id: cid, name: "bash", input: { cmd: `build_${i}` } }] },
    });
    const seq = s.append("tool/result", {
      message: { role: "tool", source: { kind: "tool", callId: cid, toolName: "bash" }, content: [{ type: "text", text: bulkText }] },
    });
    bulkSeqs.push(seq);
    s.append("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: `Done ${i}.` }] } });
  }

  // Protected recent 4 tool results (large warm suffix behind early candidates)
  const tailText = "export const keptTailContext = 'warm_cached_suffix_segment_0123456789';\n".repeat(380);
  for (let k = 0; k < 4; k++) {
    const cid = `c-tail-${k}`;
    s.append("assistant/message", {
      message: { role: "assistant", content: [{ type: "tool-call", id: cid, name: "read_file", input: { Path: `src/tail_${k}.js` } }] },
    });
    s.append("tool/result", {
      message: { role: "tool", source: { kind: "tool", callId: cid, toolName: "read_file" }, content: [{ type: "text", text: tailText }] },
    });
    s.append("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: `Tail ${k}.` }] } });
  }
  return { session: s, grepSeq, bulkSeqs };
}

// 1) Unified SSOT evaluateKvMutationRoi checks
{
  const cold = evaluateKvMutationRoi({ invalidatedSuffixTokens: 60000, savedTokens: 12000, cacheHitRatio: 0.02, isPrune: true });
  assert.equal(cold.rebuildPenalty, 0, "Cold cache (<5%) must have zero rebuild penalty");
  assert.equal(cold.warmCache, false);

  const warm = evaluateKvMutationRoi({ invalidatedSuffixTokens: 60000, savedTokens: 12000, cacheHitRatio: 0.85, isPrune: true });
  assert.equal(warm.warmCache, true);
  assert.ok(warm.breakEvenSteps > 10, `Warm cache high-suffix breakEvenSteps (${warm.breakEvenSteps}) should exceed 10 steps`);

  const legacy = evaluateKvMutationRoi({ invalidatedSuffixTokens: 60000, savedTokens: 12000, cacheHitRatio: null, isPrune: false });
  assert.equal(legacy.effectiveCoef, 0.35, "null cacheHitRatio must preserve legacy 0.35 fallback");
}

// 2) Warm KV + low pressure defers small mid-prefix prune
{
  const { session } = buildMixedNoiseSession("kv-defer", 2, 360);
  const res = pruneConsumedToolResults(session, {
    cacheHitRatio: 0.88,
    pressureRatio: 0.18,
    contextWindow: 200000,
    kvGateEnabled: true,
  });
  assert.equal(res.pruned, false, "Warm KV at 18% pressure must defer mid-prefix prune");
  assert.equal(res.reason, "kv-prefix-deferred");
  assert.ok(res.kvBreakEvenSteps > 3);
}

// 3) Cold cache (<5%) immediately prunes identical session
{
  const { session } = buildMixedNoiseSession("kv-cold", 2, 360);
  const res = pruneConsumedToolResults(session, {
    cacheHitRatio: 0.01,
    pressureRatio: 0.18,
    contextWindow: 200000,
    kvGateEnabled: true,
  });
  assert.equal(res.pruned, true, "When Prompt Caching is off (<5%), pruner must apply immediately");
}

// 4) High pressure (>=0.40) + >=24k batch bypasses KV gate and drains ALL BULK in single sweep while sparing HIGH_SIGNAL
{
  const { session, grepSeq, bulkSeqs } = buildMixedNoiseSession("kv-high-drain", 4, 420);
  const res = pruneConsumedToolResults(session, {
    cacheHitRatio: 0.90,
    pressureRatio: 0.44,
    contextWindow: 200000,
    kvGateEnabled: true,
  });
  assert.equal(res.pruned, true, "High pressure with >=24k batch must bypass KV deferral");
  assert.ok(bulkSeqs.every((seq) => !session.surface.nodes.includes(seq)), "Single-sweep warm-KV drain must clear ALL eligible BULK logs");
  assert.ok(session.surface.nodes.includes(grepSeq), "HIGH_SIGNAL grep must still be spared at hvWaterline");
}

// 5) measureSurfaceUsage tracks recentPeakCacheHitRatio across 6 recent assistant turns
{
  const s = makeSession("peak-kv");
  s.append("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "Hi" }] });
  s.append("assistant/message", {
    message: { role: "assistant", content: [{ type: "text", text: "Turn 1" }] },
    usage: { inputTokens: 20000, cachedInputTokens: 17000, outputTokens: 200 },
  });
  // Simulate immediate post-prune cache-miss step (cacheHitRatio = 0.02)
  s.append("assistant/message", {
    message: { role: "assistant", content: [{ type: "text", text: "Turn 2" }] },
    usage: { inputTokens: 15000, cachedInputTokens: 300, outputTokens: 200 },
  });
  const u = measureSurfaceUsage(s.surface.nodes, (seq) => s.eventAt(seq));
  assert.equal(u.found, true);
  assert.ok(u.cacheHitRatio < 0.05, "Latest step had a post-prune dip");
  assert.ok(u.recentPeakCacheHitRatio >= 0.80, `recentPeakCacheHitRatio (${u.recentPeakCacheHitRatio}) must remember warm session cache`);
}

// 6) snr.js coldStart warm-cache guard defers low-pressure warm-cache fold, while null cacheHitRatio keeps legacy behavior
{
  const s = makeSession("cold-warm");
  const noise = "LOG_LINE_0123456789abcdef\n".repeat(900);
  s.append("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "Turn 1" }] });
  s.append("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "t1", name: "bash", input: {} }] } });
  s.append("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "t1", toolName: "bash" }, content: [{ type: "text", text: noise }] } });
  s.append("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "Done 1" }] } });
  s.append("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "Turn 2" }] });
  s.append("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "Done 2" }] } });
  s.append("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "Turn 3" }] });

  const evWarm = evaluateSnrTrigger({
    nodes: s.surface.nodes,
    eventAt: (seq) => s.eventAt(seq),
    hasPriorCheckpoint: false,
    pressureTokens: 28000, // 14% of 200K
    contextWindow: 200000,
    cacheHitRatio: 0.85,
  });
  assert.equal(evWarm.shouldTrigger, false, "Warm-cache low-pressure coldStart must defer");
  assert.equal(evWarm.reason, "kv-roi-deferred");

  const evLegacy = evaluateSnrTrigger({
    nodes: s.surface.nodes,
    eventAt: (seq) => s.eventAt(seq),
    hasPriorCheckpoint: false,
    pressureTokens: 28000,
    contextWindow: 200000,
    cacheHitRatio: null,
  });
  assert.equal(evLegacy.shouldTrigger, true, "Legacy null cacheHitRatio must preserve cold-start bootstrap");
  assert.equal(evLegacy.triggerSource, "snr-coldstart");
}

console.log("PASS smoke_v77_pruner_kv_gate");
