/**
 * smoke_v67_multimodal_and_zerocopy.mjs — v0.3 Cross-LLM Multimodal Image Governance,
 * Zero-Copy Zstd Frame-Level Rollback, Schema v11, Storage Maintenance & 5-Language Settings UI.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  inspectMediaBlock,
  inspectEventMedia,
  formatImagePlaceholder,
  formatEventTextWithMedia,
  selectOffloadableToolImagesFromEvents,
} from "../lib/media.js";
import { isRealUserEvent, selectSubTurnShadowSpan } from "../lib/compact.js";
import { measureSpanSnr, evaluateSnrTrigger, readTriggerConfig, writeTriggerConfig } from "../lib/snr.js";
import {
  buildDistillInput,
  parseDistillJson,
  parseDeltaDistillJson,
  readLlmDistillConfig,
  writeLlmDistillConfig,
} from "../lib/llm_distill.js";
import {
  renderWorkingSet,
  normalizeSlotName,
  DEFAULT_SLOT_CAPS,
} from "../lib/workset.js";
import { createIntraTurnPruner, readPrunerConfig, writePrunerConfig } from "../lib/pruner.js";
import {
  scanZstdFrames,
  locateCompactionFrame,
  rollbackZstdSessionToCompaction,
  restoreFromTailBackup,
  ZSTD_MAGIC,
} from "../lib/zstd_rollback.js";
import {
  createDistiller,
  collectSnapshot,
  readStorageConfig,
  writeStorageConfig,
  inspectSnapshotsUsage,
  pruneSnapshotsNative,
  maybeRotateAuditLog,
} from "../lib/distill.js";
import { openStore, closeAllStores } from "../lib/store.js";
import { readMustKeep, readRecentSettledTasks, clearMustKeepCache } from "../lib/mustkeep.js";
import { createGate } from "../lib/gate.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { auditLogPath } from "../core/paths.js";
import { buildClientSource, loadAndValidateLocales } from "../scripts/build-client.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(HERE, "..");

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

function zstdFrame(events) {
  const payload = Buffer.from(events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const flag = zlib.constants && zlib.constants.ZSTD_c_checksumFlag;
  return flag != null
    ? zlib.zstdCompressSync(payload, { params: { [flag]: 1 } })
    : zlib.zstdCompressSync(payload);
}

function readAllZstdEvents(filePath) {
  const buf = fs.readFileSync(filePath);
  const scan = scanZstdFrames(buf);
  assert.ok(scan.ok, `valid zstd stream: ${scan.error || "ok"}`);
  const out = [];
  for (const f of scan.frames) {
    const raw = zlib.zstdDecompressSync(buf.subarray(f.start, f.end)).toString("utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v67-"));
const bridgeDir = path.join(tmp, "bridge");
const dataDir = path.join(bridgeDir, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "gate_switch"), "act\n");
fs.writeFileSync(path.join(dataDir, "observe.json"), JSON.stringify({ mode: "global" }) + "\n");

try {
  // ── 1. Cross-LLM Media Normalizer (@resido/core/media) ────────────────────
  console.log("\n[1] Cross-LLM multimodal media normalizer (DSH / Anthropic / OpenAI / MCP)");
  {
    const dshImg = inspectMediaBlock({
      type: "image",
      attachment: { attachmentId: "blob:1", mediaType: "image/png", width: 1920, height: 1080, name: "ui-err.png" },
    });
    const dshOff = inspectMediaBlock({
      type: "image",
      attachment: { attachmentId: "blob:1", mediaType: "image/png", width: 1920, height: 1080 },
      offloaded: true,
    });
    const anthImg = inspectMediaBlock({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" }, width: 1280, height: 720 });
    const oaiLow = inspectMediaBlock({ type: "image_url", image_url: { url: "https://example.com/a.png", detail: "low" } });
    const oaiHigh = inspectMediaBlock({ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0=", detail: "high" }, width: 1920, height: 1080 });
    const mcpImg = inspectMediaBlock({ type: "image", mimeType: "image/webp", data: "BBBB" });

    const dshPh = formatImagePlaceholder(dshImg);
    ok(dshImg.isImage && dshImg.format === "dsh" && !dshImg.offloaded && dshImg.estimatedTokens > 1000 && dshPh.includes("ui-err.png") && dshPh.includes("ref=blob:1"),
      `DSH image parsed with tile vision tokens & ref placeholder (${dshImg.estimatedTokens} tok)`);
    ok(dshOff.isImage && dshOff.offloaded && dshOff.estimatedTokens <= 40,
      `Offloaded image carries 0 active vision cost (placeholder=${dshOff.estimatedTokens} tok)`);
    ok(anthImg.isImage && anthImg.format === "anthropic" && anthImg.mediaType === "image/jpeg" && anthImg.estimatedTokens >= 700,
      `Anthropic base64 image normalized (${anthImg.estimatedTokens} tok)`);
    ok(oaiLow.isImage && oaiLow.format === "openai" && oaiLow.estimatedTokens === 85 && oaiHigh.isImage && oaiHigh.estimatedTokens >= 1000,
      `OpenAI image_url detail low (${oaiLow.estimatedTokens} tok) vs high (${oaiHigh.estimatedTokens} tok)`);
    ok(mcpImg.isImage && mcpImg.format === "mcp" && mcpImg.mediaType === "image/webp" && mcpImg.estimatedTokens === 512,
      `MCP mimeType small image normalized (${mcpImg.estimatedTokens} tok)`);

    const imgOnlyUserEv = {
      seq: 1,
      type: "user/message",
      data: {
        source: { kind: "user" },
        content: [{ type: "image", mediaType: "image/png", width: 1440, height: 900, name: "mockup.png", ref: "u1" }],
      },
    };
    ok(isRealUserEvent(imgOnlyUserEv) === true, "isRealUserEvent recognizes image-only user/message as real user turn");
    const fmtText = formatEventTextWithMedia(imgOnlyUserEv);
    ok(fmtText.includes("mockup.png") && fmtText.includes("ref=u1"),
      `formatEventTextWithMedia produces structured placeholder for image-only turn: ${fmtText}`);
    const evMedia = inspectEventMedia(imgOnlyUserEv);
    ok(evMedia.activeImages === 1 && evMedia.activeVisionTokens > 1000,
      `inspectEventMedia counts activeImages=1, tokens=${evMedia.activeVisionTokens}`);
  }

  // ── 2. SNR Multimodal Vision Accounting + Active-Turn User Image Hard Guard ─
  console.log("\n[2] SNR vision accounting, maxShadowImages cap & active-turn user image protection");
  {
    const evs = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [
        { type: "text", text: "Turn 1: fix styling" },
        { type: "image", mediaType: "image/png", width: 1920, height: 1080, name: "t1.png" },
      ] } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { content: [
        { type: "tool-call", id: "tc-img-1", name: "shot" },
        { type: "tool-call", id: "tc-img-2", name: "shot" },
        { type: "tool-call", id: "tc-img-3", name: "shot" },
      ] } } }],
      [3, { seq: 3, type: "tool/result", data: { toolCallId: "tc-img-1", content: [{ type: "image", mediaType: "image/png", width: 1920, height: 1080, name: "s1.png" }] } }],
      [4, { seq: 4, type: "tool/result", data: { toolCallId: "tc-img-2", content: [{ type: "image", mediaType: "image/png", width: 1920, height: 1080, name: "s2.png" }] } }],
      [5, { seq: 5, type: "tool/result", data: { toolCallId: "tc-img-3", content: [{ type: "image", mediaType: "image/png", width: 1920, height: 1080, name: "s3.png" }] } }],
      [6, { seq: 6, type: "assistant/message", data: { message: { content: [{ type: "text", text: "Done turn 1." }] } } }],
      [7, { seq: 7, type: "user/message", data: { source: { kind: "user" }, content: "Turn 2" } }],
      [8, { seq: 8, type: "assistant/message", data: { message: { content: [{ type: "text", text: "Done turn 2." }] } } }],
      [9, { seq: 9, type: "user/message", data: { source: { kind: "user" }, content: "Turn 3" } }],
    ]);
    const nodes = [...evs.keys()];
    const eventAt = (s) => evs.get(s);

    const m = measureSpanSnr([1, 2, 3, 4, 5, 6], eventAt);
    ok(m.activeImageCount === 4 && m.userImageCount === 1 && m.toolImageCount === 3 && m.mediaNoiseTokens > 4000,
      `measureSpanSnr counts activeImageCount=4 (user=1, tool=3) & mediaNoiseTokens=${m.mediaNoiseTokens}`);

    const evTrig = evaluateSnrTrigger({
      nodes,
      eventAt,
      hasPriorCheckpoint: true,
      lastCheckpointAt: 0,
      pressureTokens: 12000,
      contextWindow: 128000,
      config: { maxShadowImages: 4, minNoiseTokens: 999999, snrThreshold: 0.01 },
    });
    ok(evTrig.shouldTrigger === true && evTrig.triggerBasis.includes("imgs=4"),
      `evaluateSnrTrigger fires on maxShadowImages cap (${evTrig.triggerBasis})`);

    // Sub-turn hard protection of active turn's opening user reference image
    const subMap = new Map([
      [10, { seq: 10, type: "user/message", data: { source: { kind: "user" }, content: [
        { type: "text", text: "Recreate this exact UI mockup" },
        { type: "image", mediaType: "image/png", width: 1920, height: 1080, name: "user-mockup.png", ref: "u-ref" },
      ] } }],
    ]);
    for (let i = 1; i <= 8; i++) {
      const aSeq = 10 + i * 2 - 1;
      const tSeq = 10 + i * 2;
      subMap.set(aSeq, { seq: aSeq, type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: `tc-${i}`, name: "browser" }] } } });
      subMap.set(tSeq, { seq: tSeq, type: "tool/result", data: { toolCallId: `tc-${i}`, content: "step log ".repeat(200) } });
    }
    const subNodes = [...subMap.keys()];
    const subProtected = selectSubTurnShadowSpan(subNodes, (s) => subMap.get(s), {
      retainTailSteps: 2,
      minFoldSteps: 3,
      retainTailTokens: 2000,
      protectUserTurnImages: true,
    });
    ok(subProtected && subProtected.protectedUserImageSeq === 10 && !subProtected.shadowedSeqs.includes(10),
      `selectSubTurnShadowSpan hard-protects active turn's user image (seq=10 excluded, startSeq=${subProtected && subProtected.startSeq})`);

    const subUnprotected = selectSubTurnShadowSpan(subNodes, (s) => subMap.get(s), {
      retainTailSteps: 2,
      minFoldSteps: 3,
      retainTailTokens: 2000,
      protectUserTurnImages: false,
    });
    ok(subUnprotected && subUnprotected.shadowedSeqs.includes(10),
      "selectSubTurnShadowSpan allows folding seq=10 only when protectUserTurnImages=false");

    // LLM distillation preserves image-only turns & placeholders
    const distIn = buildDistillInput({ startSeq: 1, endSeq: 6, shadowedSeqs: [1, 2, 3, 4, 5, 6] }, eventAt, 12000, { withSeqs: true });
    ok(distIn.text.includes("t1.png") && distIn.text.includes("s1.png") && distIn.sourceSeqs.includes(1) && distIn.sourceSeqs.includes(3),
      "buildDistillInput preserves image placeholders and sourceSeqs for LLM distillation");
  }

  // ── 3. Intra-Turn Batched Tool Screenshot Pixel Offload (pruner.js) ───────
  console.log("\n[3] Intra-turn batched native image/offload (keeps 2 recent tool imgs, never touches user img)");
  {
    const store = openStore(bridgeDir);
    const sid = "ses-img-offload";
    const surf = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [
        { type: "text", text: "Fix button color per screenshot" },
        { type: "image", mediaType: "image/png", width: 1920, height: 1080, name: "user-ref.png" },
      ] } }],
    ]);
    const toolSeqs = [];
    let sIdx = 2;
    for (let i = 1; i <= 5; i++) {
      const tSeq = sIdx++;
      toolSeqs.push(tSeq);
      surf.set(tSeq, {
        seq: tSeq,
        type: "tool/result",
        data: {
          toolCallId: `shot-${i}`,
          content: [
            { type: "text", text: `screenshot ${i}` },
            { type: "image", mediaType: "image/png", width: 1920, height: 1080, name: `tool-shot-${i}.png` },
          ],
        },
      });
      const aSeq = sIdx++;
      surf.set(aSeq, {
        seq: aSeq,
        type: "assistant/message",
        data: { message: { content: [{ type: "text", text: `Reviewed screenshot ${i}.` }] } },
      });
    }
    const appended = [];
    let nextSeq = 20;
    const sess = {
      id: sid,
      get seq() { return nextSeq; },
      surface: { get nodes() { return [...surf.keys()]; } },
      eventAt: (s) => surf.get(s),
      append(type, data) {
        const ev = { seq: nextSeq++, type, data };
        appended.push(ev);
        if (type === "image/offload" && data && Array.isArray(data.targets)) {
          // Simulate DSH MessageProjection setting offloaded=true on targeted 0-based image blocks
          for (const t of data.targets) {
            const targetEv = surf.get(t.seq);
            const blocks = targetEv && targetEv.data && targetEv.data.content;
            if (Array.isArray(blocks)) {
              const imgBlocks = blocks.filter((b) => b && (b.type === "image" || b.type === "image_url" || b.type === "input_image"));
              for (const idx of t.imageIndexes) {
                if (imgBlocks[idx]) imgBlocks[idx].offloaded = true;
              }
            }
          }
        }
        return ev;
      },
    };

    const pruner = createIntraTurnPruner({ bridgeDir, store, sessionFileFn: () => null });
    await pruner.middleware({ step: 4, agent: { session: sess } }, async () => ({ kind: "enter", messages: [] }));

    const offEvs = appended.filter((e) => e.type === "image/offload");
    ok(offEvs.length === 1, `emitted 1 batched image/offload event (got ${offEvs.length})`);
    const targetSeqs = offEvs[0].data.targets.map((t) => t.seq);
    ok(JSON.stringify(targetSeqs) === JSON.stringify(toolSeqs.slice(0, 3)),
      `offloaded 3 oldest tool screenshots ${JSON.stringify(toolSeqs.slice(0, 3))}, kept 2 newest ${JSON.stringify(toolSeqs.slice(3))} & untouched user seq=1 (got ${JSON.stringify(targetSeqs)})`);
    ok(!surf.get(1).data.content[1].offloaded, "user/message reference image was NEVER offloaded");
    ok(!surf.get(toolSeqs[3]).data.content[1].offloaded && !surf.get(toolSeqs[4]).data.content[1].offloaded, "2 newest tool screenshots retained raw pixels");

    // Re-running middleware must be 100% idempotent
    await pruner.middleware({ step: 5, agent: { session: sess } }, async () => ({ kind: "enter", messages: [] }));
    ok(appended.filter((e) => e.type === "image/offload").length === 1, "idempotent: already-offloaded images are skipped on next step");

    // SQLite checkpoint telemetry excludes image-offload from getLatestCheckpoint by default
    const rawCk = store.getLatestCheckpoint(sid, "applied", { includePrune: true });
    const pageCk = store.getLatestCheckpoint(sid, "applied");
    ok(rawCk && rawCk.distillMode === "image-offload" && pageCk === null,
      "image-offload checkpoint recorded in SQLite & skipped by default getLatestCheckpoint()");
  }

  // ── 4. Pure Node 24 Zero-Copy Zstd Frame Rollback (Pure & 200ms Mixed Frame) ─
  console.log("\n[4] Pure Node 24 Zstd frame-level rollback (pure frame k=0, 200ms mixed frame k>0, fail-closed)");
  {
    const tailDir = path.join(tmp, "tails");

    // 4a. Pure frame (k === 0)
    const purePath = path.join(tmp, "pure.jsonl.zstd");
    const f1 = zstdFrame([{ seq: 1, type: "user/message", data: { content: "hello" } }]);
    const f2 = zstdFrame([{ seq: 2, type: "assistant/message", data: { content: "world" } }]);
    const f3 = zstdFrame([
      { seq: 3, type: "compaction/start", data: { compactionId: "resido-pure-1" } },
      { seq: 4, type: "compaction/summary", data: { compactionId: "resido-pure-1" } },
      { seq: 5, type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "resido-pure-1" } } },
      { seq: 6, type: "compaction/end", data: { compactionId: "resido-pure-1" } },
    ]);
    const f4 = zstdFrame([{ seq: 7, type: "user/message", data: { content: "after fold" } }]);
    const origPure = Buffer.concat([f1, f2, f3, f4]);
    fs.writeFileSync(purePath, origPure);

    const rbPure = rollbackZstdSessionToCompaction({
      filePath: purePath,
      compactionId: "resido-pure-1",
      tailBackupDir: tailDir,
      sessionId: "ses-pure",
    });
    ok(rbPure.ok && rbPure.splitMixedFrame === false && rbPure.truncateOffset === f1.length + f2.length,
      `pure frame rollback truncated cleanly at byte ${rbPure.truncateOffset} (removed ${rbPure.removedFrames} frames, tail=${rbPure.removedTailBytes}B)`);
    const pureEvsAfter = readAllZstdEvents(purePath);
    ok(pureEvsAfter.length === 2 && pureEvsAfter[1].seq === 2, "truncated pure Zstd log parses cleanly to exact pre-fold events [1,2]");

    const undoPure = restoreFromTailBackup({ filePath: purePath, tailBackupPath: rbPure.tailBackupPath, truncateOffset: rbPure.truncateOffset });
    ok(undoPure.ok && fs.readFileSync(purePath).equals(origPure),
      "restoreFromTailBackup restores pure Zstd file byte-for-byte identically");

    // 4b. 200ms coalesced mixed frame (k > 0: pre-fold events + compaction/start in SAME Zstd frame!)
    const mixedPath = path.join(tmp, "mixed.jsonl.zstd");
    const mf1 = zstdFrame([{ seq: 1, type: "user/message", data: { content: "turn 1" } }]);
    const mf2 = zstdFrame([
      { seq: 2, type: "assistant/message", data: { content: "pre-fold event A (coalesced within 200ms)" } },
      { seq: 3, type: "user/message", data: { content: "pre-fold event B (coalesced within 200ms)" } },
      { seq: 4, type: "compaction/start", data: { compactionId: "resido-mixed-1" } },
      { seq: 5, type: "compaction/summary", data: { compactionId: "resido-mixed-1" } },
      { seq: 6, type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "resido-mixed-1" } } },
      { seq: 7, type: "compaction/end", data: { compactionId: "resido-mixed-1" } },
    ]);
    const mf3 = zstdFrame([{ seq: 8, type: "assistant/message", data: { content: "post-fold reply" } }]);
    const origMixed = Buffer.concat([mf1, mf2, mf3]);
    fs.writeFileSync(mixedPath, origMixed);

    const rbMixed = rollbackZstdSessionToCompaction({
      filePath: mixedPath,
      compactionId: "resido-mixed-1",
      tailBackupDir: tailDir,
      sessionId: "ses-mixed",
    });
    ok(rbMixed.ok && rbMixed.splitMixedFrame === true && rbMixed.preservedPrefixEvents === 2 && rbMixed.removedEventsInFrame === 4,
      `200ms coalesced mixed frame surgically split (preserved 2 prefix events, removed 4 compaction events)`);
    const mixedEvsAfter = readAllZstdEvents(mixedPath);
    ok(mixedEvsAfter.length === 3 && mixedEvsAfter.map((e) => e.seq).join(",") === "1,2,3",
      `mixed-frame rollback preserved exact pre-fold events [1,2,3] without data loss`);

    const undoMixed = restoreFromTailBackup({ filePath: mixedPath, tailBackupPath: rbMixed.tailBackupPath, truncateOffset: rbMixed.truncateOffset });
    ok(undoMixed.ok && fs.readFileSync(mixedPath).equals(origMixed),
      "restoreFromTailBackup restores coalesced mixed Zstd file byte-for-byte identically");

    // 4c. Fail-closed checks
    const notZstdPath = path.join(tmp, "plain.txt");
    fs.writeFileSync(notZstdPath, "not-a-zstd-file");
    const rBadMagic = rollbackZstdSessionToCompaction({ filePath: notZstdPath, compactionId: "resido-x", tailBackupDir: tailDir });
    ok(!rBadMagic.ok && rBadMagic.code === "not-zstd" && fs.readFileSync(notZstdPath, "utf8") === "not-a-zstd-file",
      "fail-closed: non-Zstd file rejected untouched");

    const rMissing = rollbackZstdSessionToCompaction({ filePath: purePath, compactionId: "resido-nonexistent", tailBackupDir: tailDir });
    ok(!rMissing.ok && rMissing.code === "compaction-not-found" && fs.readFileSync(purePath).equals(origPure),
      "fail-closed: missing compactionId rejected with original Zstd file untouched");
  }

  // ── 5. E2E distill.js Zero-Copy Fold + Reversible Dual-State Rollback + Maintenance ─
  console.log("\n[5] E2E distill.js zero-copy fold, dual-state Zstd rollback, orphan cleanup & audit rotation");
  {
    const store = openStore(bridgeDir);
    const sid = "ses-zerocopy-e2e";
    const proj = path.join(tmp, "proj-zc");
    fs.mkdirSync(proj, { recursive: true });
    const sessZstd = path.join(tmp, sid, "session.v4.jsonl.zstd");
    fs.mkdirSync(path.dirname(sessZstd), { recursive: true });

    const preMem = store.createMemory({
      sessionId: sid, projectKey: proj, scope: "session", slot: "decision",
      content: "Keep zero-copy Zstd frame rollback as default", userLocked: false, origin: "llm",
    });

    const surf = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "Turn 1: analyze storage" } }],
      [2, { seq: 2, type: "tool/result", data: { content: "LONG_OUTPUT_LINE\n".repeat(700) } }],
      [3, { seq: 3, type: "assistant/message", data: { message: { content: [{ type: "text", text: "Analyzed." }] } } }],
      [4, { seq: 4, type: "user/message", data: { source: { kind: "user" }, content: "Turn 2: proceed" } }],
      [5, { seq: 5, type: "assistant/message", data: { message: { content: [{ type: "text", text: "Proceeding." }] } } }],
      [6, { seq: 6, type: "user/message", data: { source: { kind: "user" }, content: "Turn 3: verify" } }],
    ]);
    // Write real concatenated Zstd frames for pre-fold events
    fs.writeFileSync(sessZstd, Buffer.concat([...surf.values()].map((e) => zstdFrame([e]))));
    const preFoldZstdBytes = fs.readFileSync(sessZstd);

    let nextSeq = 20;
    const sess = {
      id: sid,
      cwd: proj,
      get seq() { return nextSeq; },
      requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat" } }),
      requestContext: () => ({ contextWindow: 128000 }),
      surface: { get nodes() { return [...surf.keys()]; } },
      eventAt: (s) => surf.get(s),
      append(type, data, meta) {
        const seq = nextSeq++;
        const ev = { seq, time: Date.now(), type, data, meta };
        const op = meta && meta.surfaceOp;
        if (op && op.op === "replace") {
          const keys = [...surf.keys()];
          const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
          if (i >= 0 && j >= i) {
            for (const k of keys.slice(i, j + 1)) surf.delete(k);
            surf.set(seq, ev);
          }
        }
        // Persist real Zstd frame like DSH storage.ts
        fs.appendFileSync(sessZstd, zstdFrame([ev]));
        return ev;
      },
    };

    const fakeLlm = {
      async *stream() {
        yield {
          type: "text-delta",
          text: JSON.stringify({
            goal: "Verify zero-copy rollback",
            constraints: [],
            decisions: ["Accidental bad decision replacing old one"],
            progress: [],
            open_issues: [],
            next_step: "rollback test",
          }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const distiller = createDistiller({
      bridgeDir,
      config: { distillCheckpoint: true },
      store,
      llm: fakeLlm,
      mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
      sessionFileFn: (id) => (id === sid ? sessZstd : null),
      defer: (fn) => fn(),
    });

    const snapDir = path.join(dataDir, "cl_snapshots");
    const res = await distiller.manualRefresh(sess, { mode: "distill" });
    ok(res && res.applied === true, `zero-copy fold applied (id=${res.compactionId})`);

    const fullSnaps = fs.existsSync(snapDir)
      ? fs.readdirSync(snapDir).filter((f) => f.endsWith(".jsonl.zstd") || f.startsWith("latest-"))
      : [];
    ok(fullSnaps.length === 0, "ZERO full-file snapshots & ZERO latest-*.json written on real Zstd fold hot path!");

    const ck = store.getLatestCheckpoint(sid, "applied");
    ok(ck && ck.snapshotPath === null && ck.rollbackKind === "zstd-tail" && ck.preFoldSeq === 19,
      `SQLite Schema v11 recorded snapshotPath=null, rollbackKind=zstd-tail, preFoldSeq=${ck.preFoldSeq}`);

    // Add post-fold user_locked invariant — rollback MUST preserve it
    const postLocked = store.createMemory({
      sessionId: sid, projectKey: proj, scope: "session", slot: "constraint",
      content: "Post-fold locked invariant survives zero-copy rollback", userLocked: true, origin: "user",
    });

    const rb = distiller.rollbackCheckpoint(ck.id, { isLiveSession: false });
    ok(rb.ok && rb.method === "zstd-frame-truncate" && rb.memoryRollback && rb.memoryRollback.restored,
      `rollbackCheckpoint executed zstd-frame-truncate + SQLite memory restore (tail=${rb.removedTailBytes}B)`);
    ok(fs.readFileSync(sessZstd).equals(preFoldZstdBytes),
      "real Zstd session file restored byte-for-byte to exact pre-fold state");
    ok(store.getMemory(preMem.id).status === "active" && store.getMemory(postLocked.id).status === "active",
      "pre-fold memory restored & post-fold user_locked memory preserved");
    ok(rb.tailBackupPath && fs.existsSync(rb.tailBackupPath),
      `small .tail.zstd delta backup saved for rollback reversibility (${path.basename(rb.tailBackupPath)})`);

    // Orphan latest-*.json + legacy resident-merge-*.json + tail cap pruning
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(snapDir, "latest-orphan-ses.json"), JSON.stringify({ id: "orphan", backup: path.join(snapDir, "missing.jsonl.zstd") }));
    fs.writeFileSync(path.join(dataDir, "resident-merge-legacy-1.json"), JSON.stringify({ v1: true }));
    const usageBefore = inspectSnapshotsUsage(bridgeDir);
    ok(usageBefore.orphanMetaCount === 1 && usageBefore.legacyFilesCount === 1 && usageBefore.tailBackups.count === 1,
      "inspectSnapshotsUsage detects orphan latest-*.json, legacy resident-merge-*.json & .tail.zstd");

    const prRes = pruneSnapshotsNative(bridgeDir);
    ok(prRes.ok && prRes.orphansDeleted === 1 && prRes.legacyDeleted === 1,
      `pruneSnapshotsNative removed orphan latest-*.json & legacy v1 resident-merge-*.json`);

    // Legacy full-file snapshot TTL pruning (>7 days auto-expired even below 20-file / 512MB cap, cascading orphan latest-*.json)
    const oldSnap = path.join(snapDir, "ses-legacy-old-1796000000000.jsonl.zstd");
    const freshSnap = path.join(snapDir, "ses-legacy-fresh-1797000000000.jsonl.zstd");
    fs.writeFileSync(oldSnap, "OLD_ZSTD_PLACEHOLDER".repeat(200));
    fs.writeFileSync(freshSnap, "FRESH_ZSTD_PLACEHOLDER".repeat(200));
    const nowSec = Date.now() / 1000;
    fs.utimesSync(oldSnap, nowSec - 9 * 86400, nowSec - 9 * 86400);
    fs.utimesSync(freshSnap, nowSec - 2 * 86400, nowSec - 2 * 86400);
    const oldLatest = path.join(snapDir, "latest-ses-legacy-old.json");
    const freshLatest = path.join(snapDir, "latest-ses-legacy-fresh.json");
    fs.writeFileSync(oldLatest, JSON.stringify({ id: "old", backup: oldSnap }));
    fs.writeFileSync(freshLatest, JSON.stringify({ id: "fresh", backup: freshSnap }));
    const ttlRes = pruneSnapshotsNative(bridgeDir);
    ok(ttlRes.ok && ttlRes.legacyExpiredDeleted === 1 && ttlRes.orphansDeleted === 1
       && !fs.existsSync(oldSnap) && !fs.existsSync(oldLatest)
       && fs.existsSync(freshSnap) && fs.existsSync(freshLatest),
      "pruneSnapshotsNative expires >7d legacy .jsonl.zstd & cascades its orphan latest-*.json while keeping <7d snapshot");
    fs.rmSync(freshSnap, { force: true });
    fs.rmSync(freshLatest, { force: true });

    // Audit log rotation (>2MB → <=512KB newline-aligned valid JSONL)
    const ap = auditLogPath(bridgeDir);
    const bigLine = JSON.stringify({ ts: "2026-12-08T00:00:00.000Z", action: "distill-checkpoint", pad: "X".repeat(200) }) + "\n";
    fs.writeFileSync(ap, bigLine.repeat(Math.ceil((2.3 * 1024 * 1024) / bigLine.length)), "utf8");
    const rot = maybeRotateAuditLog(bridgeDir);
    ok(rot.ok && rot.rotated === true && rot.beforeBytes > 2 * 1024 * 1024 && rot.afterBytes <= 512 * 1024,
      `maybeRotateAuditLog trimmed ${(rot.beforeBytes / 1024).toFixed(0)}KB → ${(rot.afterBytes / 1024).toFixed(0)}KB`);
    const rotLines = fs.readFileSync(ap, "utf8").trim().split("\n");
    ok(rotLines.length > 100 && rotLines.every((l) => { JSON.parse(l); return true; }),
      `rotated audit.jsonl stays 100% newline-aligned valid JSONL (${rotLines.length} lines)`);
  }

  // ── 6. /api/resido/v2/settings & /actions + 5-Language i18n Integrity ─────
  console.log("\n[6] Settings API round-trip, prune-snapshots action & 5-language client i18n integrity");
  {
    const store = openStore(bridgeDir);
    const routes = new Map();
    const fakeCtx = {
      llm: null,
      sessions: { list: () => [], get: () => undefined },
      connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => routes.delete(spec.path); } } },
    };
    registerV2Routes(fakeCtx, { bridgeDir, store });

    const settingsSpec = routes.get("/api/resido/v2/settings");
    const actionsSpec = routes.get("/api/resido/v2/actions");

    const getRes1 = await (await settingsSpec.fetch(new Request("http://localhost/api/resido/v2/settings"))).json();
    ok(getRes1.ok && getRes1.storage.rollbackMode === "zero-copy"
       && getRes1.storage.legacySnapshotMaxAgeDays === 7
       && getRes1.pruner.imageOffloadEnabled === true && getRes1.pruner.keepRecentToolImages === 2
       && getRes1.trigger.maxShadowImages === 4 && getRes1.trigger.protectUserTurnImages === true
       && getRes1.snapshotsSummary && typeof getRes1.snapshotsSummary.totalBytes === "number",
      "GET /api/resido/v2/settings returns all default multimodal & zero-copy storage settings");

    const postRes = await (await settingsSpec.fetch(new Request("http://localhost/api/resido/v2/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        trigger: { maxShadowImages: 6, protectUserTurnImages: false },
        pruner: { imageOffloadEnabled: true, keepRecentToolImages: 3, imageOffloadMinTokens: 4500, imageOffloadMinCount: 4 },
        storage: { rollbackMode: "cow-snapshot", legacySnapshotMaxAgeDays: 14, tailBackupMaxTotalMb: 64, tailBackupMaxPerSession: 8, auditMaxBytes: 4 * 1024 * 1024 },
      }),
    }))).json();
    ok(postRes.ok
       && postRes.trigger.maxShadowImages === 6 && postRes.trigger.protectUserTurnImages === false
       && postRes.pruner.keepRecentToolImages === 3 && postRes.pruner.imageOffloadMinTokens === 4500 && postRes.pruner.imageOffloadMinCount === 4
       && postRes.storage.rollbackMode === "cow-snapshot" && postRes.storage.legacySnapshotMaxAgeDays === 14
       && postRes.storage.tailBackupMaxTotalMb === 64
       && postRes.storage.tailBackupMaxPerSession === 8 && postRes.storage.auditMaxBytes === 4 * 1024 * 1024,
      "POST /api/resido/v2/settings persists and round-trips all multimodal & storage fields");

    // Reset back to defaults and test prune-snapshots action
    writeStorageConfig(bridgeDir, { rollbackMode: "zero-copy" });
    writeTriggerConfig(bridgeDir, { maxShadowImages: 4, protectUserTurnImages: true });
    writePrunerConfig(bridgeDir, { keepRecentToolImages: 2, imageOffloadMinTokens: 3000, imageOffloadMinCount: 3 });

    const pruneAct = await (await actionsSpec.fetch(new Request("http://localhost/api/resido/v2/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "prune-snapshots" }),
    }))).json();
    ok(pruneAct.ok === true && pruneAct.snapshotsSummary && typeof pruneAct.snapshotsSummary.totalFiles === "number",
      "POST /api/resido/v2/actions (prune-snapshots) executes native maintenance & returns snapshotsSummary");

    // Verify all 5 locale files + every static t("...") key across src/client/*.js
    const srcClientDir = path.join(PKG_DIR, "src", "client");
    const { locales, keyCount } = loadAndValidateLocales(srcClientDir);
    const zhDict = locales["zh-CN"];
    const missingUiKeys = [];
    for (const f of fs.readdirSync(srcClientDir).filter((x) => x.endsWith(".js"))) {
      const code = fs.readFileSync(path.join(srcClientDir, f), "utf8");
      const re = /\bt\(\s*"([a-zA-Z0-9_.-]+)"\s*[,)]/g;
      let m;
      while ((m = re.exec(code)) !== null) {
        const k = m[1];
        if (!(k in zhDict)) missingUiKeys.push(`${f}:${k}`);
      }
    }
    ok(missingUiKeys.length === 0,
      `all static t("...") keys across src/client/*.js exist in all 5 locales (${keyCount} keys/locale; missing=${missingUiKeys.join(",") || "none"})`);

    const built = buildClientSource(srcClientDir);
    const diskClient = fs.readFileSync(path.join(PKG_DIR, "client.js"), "utf8");
    ok(built.code === diskClient && diskClient.includes("imgOffloadEnabled") && diskClient.includes("rollbackMode") && diskClient.includes("protectUserTurnImages"),
      "client.js bundle is byte-synced and exposes all new multimodal & zero-copy storage UI controls");
  }

  // ── 7. Gate Criterion ④ Active-Turn Tool Re-Read Immunity & Duplicate-Pair Cooldown ──
  console.log("\n[7] Gate Criterion ④ active-turn tool/result re-read immunity & duplicate-pair cooldown");
  {
    const store = openStore(bridgeDir);
    let repairCalls = 0;
    const gate = createGate({
      bridgeDir,
      store,
      rateMinMs: 0,
      rateMinSteps: 0,
      mustKeepFn: () => ({ status: "ok", header: "", markers: [], items: [], total: 0 }),
      repairFn: async () => {
        repairCalls += 1;
        return { applied: false, reason: "no-foldable" };
      },
    });
    const repeatedToolPayload = "WORKITEM_JSON_PAYLOAD_".repeat(120);
    // Case A: same active turn (within keepRecentTurns=2) re-reading identical tool/result must NOT trigger false suboptimal
    const activeTurnMap = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "检查 WI-280 侧栏错位修复状态" } }],
      [2, { seq: 2, type: "tool/result", data: { content: repeatedToolPayload } }],
      [3, { seq: 3, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已检查 WI-280 侧栏错位修复状态，正在二次核对工单内容。" }] } } }],
      [4, { seq: 4, type: "tool/result", data: { content: repeatedToolPayload } }],
    ]);
    const activeTurnSess = { id: "ses-gate-reread-active", seq: 5, surface: { nodes: [1, 2, 3, 4] }, eventAt: (s) => activeTurnMap.get(s) };
    const rActive = gate.runChecks({ agent: { session: activeTurnSess }, messages: [], turn: 1, step: 4 });
    ok(rActive.criteria.redundancy === true && rActive.verdict === "optimal",
      `active-turn tool/result re-read inside keepRecentTurns does NOT false-trigger duplicate suboptimal (verdict=${rActive.verdict}, reasons=${JSON.stringify(rActive.reasons)})`);

    // Case B: duplicate tool/result outside keepRecentTurns (Turn 1 when 3 turns exist) STILL caught, and duplicate-pair cooldown stops repeated no-foldable loops
    const oldDupMap = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "第一轮先读 WI-280 工单" } }],
      [2, { seq: 2, type: "tool/result", data: { content: repeatedToolPayload } }],
      [3, { seq: 3, type: "tool/result", data: { content: repeatedToolPayload } }],
      [4, { seq: 4, type: "user/message", data: { source: { kind: "user" }, content: "第二轮继续推进测试修复" } }],
      [5, { seq: 5, type: "assistant/message", data: { message: { content: [{ type: "text", text: "测试修复已完成，准备核验最终状态。" }] } } }],
      [6, { seq: 6, type: "user/message", data: { source: { kind: "user" }, content: "核验最终状态" } }],
    ]);
    const oldDupSess = { id: "ses-gate-reread-old", seq: 7, surface: { nodes: [1, 2, 3, 4, 5, 6] }, eventAt: (s) => oldDupMap.get(s) };
    const rOld = gate.runChecks({ agent: { session: oldDupSess }, messages: [], turn: 3, step: 1 });
    ok(rOld.criteria.redundancy === false && rOld.readings.duplicatePair === "2:3",
      `foldable-zone duplicate tool/result still detected with pairKey=${rOld.readings.duplicatePair}`);
    const act1 = await gate.attemptAct({ agent: { session: oldDupSess } }, rOld);
    const act2 = await gate.attemptAct({ agent: { session: oldDupSess } }, rOld);
    ok(act1.reason === "observe-only-soft-criteria" && act2.reason === "observe-only-soft-criteria" && repairCalls === 0,
      `pure duplicate is observe-only in G2 and never bypasses SNR/KV-ROI to trigger full compaction (repairCalls=${repairCalls}, act1=${act1.reason})`);

    // Host tokenMeter pressureTokens=0 (LLM network failure) must fall back to shadowPriceTokens while preserving contextWindow
    const zeroSnap = collectSnapshot(
      oldDupSess,
      { seq: 6 },
      null,
      () => ({ pressureTokens: 0, contextWindow: 1000000 }),
    );
    ok(zeroSnap.pressure.pressureTokens > 500
       && zeroSnap.pressure.contextWindow === 1000000
       && zeroSnap.pressure.capacityBasis === "tokenMeter-surface-fallback",
      `collectSnapshot rejects host tokenMeter pressureTokens=0 and falls back to surface estimate (${zeroSnap.pressure.pressureTokens} tok / ${zeroSnap.pressure.contextWindow})`);
  }

  // ── 8. Strict 6-Slot Schema v2 (caps, canonical aliases, retire, goal continuity, officialMode) ──
  console.log("\n[8] Strict 6-Slot Schema v2 (cardinality caps, retire anti-zombie, goal continuity & officialMode)");
  {
    ok(normalizeSlotName("verified_state") === "progress"
       && normalizeSlotName("open_questions") === "open_issue"
       && normalizeSlotName("next_action") === "next_step"
       && DEFAULT_SLOT_CAPS.goal === 1 && DEFAULT_SLOT_CAPS.progress === 5 && DEFAULT_SLOT_CAPS.next_step === 1,
      "normalizeSlotName maps Schema v2 canonical aliases & DEFAULT_SLOT_CAPS enforces strict per-slot limits");

    const now = Date.now();
    const synthMems = [
      { id: "g1", status: "active", slot: "goal", content: "Old goal", updatedAt: now - 5000 },
      { id: "g2", status: "active", slot: "goal", content: "Latest active goal", updatedAt: now },
      { id: "c_lock", status: "active", slot: "constraint", userLocked: true, content: "Locked invariant rule", updatedAt: now - 1000 },
      { id: "c_auto", status: "active", slot: "constraint", autoProtected: true, content: "Auto-protected hard constraint", updatedAt: now - 1000 },
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `p${i}`, status: "active", slot: "progress", content: `Verified artifact #${i}`, updatedAt: now - (8 - i) * 100,
      })),
      { id: "o1", status: "active", slot: "open_issue", content: "Pending API confirmation", updatedAt: now },
      { id: "n1", status: "active", slot: "next_step", content: "Old next step", updatedAt: now - 5000 },
      { id: "n2", status: "active", slot: "next_step", content: "Run final verification gate", updatedAt: now },
    ];
    const ws = renderWorkingSet({ memories: synthMems, maxTokens: 4000 });
    ok(ws.text.includes("〔当前目标〕 goal:") && ws.text.includes("〔已验证进展〕 verified_state:")
       && ws.text.includes("〔待确认事项〕 open_questions:") && ws.text.includes("〔下一步〕 next_action:")
       && ws.counts.goal === 1 && ws.counts.progress === 5 && ws.counts.nextStep === 1 && ws.cappedCount === 5,
      `renderWorkingSet enforces strict per-slot caps & split 6-slot headers (capped=${ws.cappedCount}, progress=${ws.counts.progress})`);
    ok(ws.schema && ws.schema.goal === "Latest active goal"
       && ws.schema.next_action === "Run final verification gate"
       && ws.schema.verified_state.length === 5 && ws.schema.constraints.includes("Locked invariant rule")
       && ws.schema.open_questions[0] === "Pending API confirmation",
      "renderWorkingSet returns complete machine-readable Schema v2 JSON object");

    // Full JSON parser accepts canonical verified_state / open_questions / next_action
    const fullParsed = parseDistillJson(JSON.stringify({
      goal: "Ship Schema v2 cleanly",
      constraints: [{ text: "Never drop user_locked items", seqs: [1] }],
      decisions: [{ text: "Use 6 fixed slots", seqs: [2] }],
      verified_state: [{ text: "workset.js updated", seqs: [3] }],
      open_questions: [{ text: "Check legacy DB compact path", seqs: [4] }],
      next_action: "Run full CI gates",
    }));
    ok(fullParsed.progress[0] === "workset.js updated"
       && fullParsed.open_issues[0] === "Check legacy DB compact path"
       && fullParsed.next_step === "Run full CI gates",
      "parseDistillJson accepts canonical Schema v2 keys (verified_state / open_questions / next_action)");

    // Delta v2 retire: retires auto_protected zombie decision, blocks user_locked & constraint, preserves omitted goal
    const s2 = openStore(bridgeDir);
    const sid = "ses-schema-v2-delta";
    const mGoal = s2.createMemory({ sessionId: sid, slot: "goal", content: "Deliver Resido Schema v2", userLocked: false, origin: "llm" });
    const mZombie = s2.createMemory({ sessionId: sid, slot: "decision", content: "v0.7.0 dev branch had 2 failing tests", userLocked: false, origin: "llm" });
    s2.updateMemory(mZombie.id, { autoProtected: true, recordLog: false });
    const mHardCon = s2.createMemory({ sessionId: sid, slot: "constraint", content: "严禁绕过沙箱修改宿主代码", userLocked: false, origin: "llm" });
    s2.updateMemory(mHardCon.id, { autoProtected: true, recordLog: false });
    const mLocked = s2.createMemory({ sessionId: sid, slot: "decision", content: "Locked architectural choice", userLocked: true, origin: "user" });

    const deltaParsed = parseDeltaDistillJson(JSON.stringify({
      mode: "delta",
      keep: ["M3"],
      retire: [
        { id: "M2", reason: "v0.7.0 milestone finished" },
        { id: "M3", reason: "must be blocked because constraint" },
        { id: "M4", reason: "must be blocked because user_locked" },
      ],
      add: [{ slot: "verified_state", text: "All v0.8.4 tests passing", seqs: [10] }],
      next_action: "Push verified commit",
    }), [
      { mid: "M1", mem: s2.getMemory(mGoal.id) },
      { mid: "M2", mem: s2.getMemory(mZombie.id) },
      { mid: "M3", mem: s2.getMemory(mHardCon.id) },
      { mid: "M4", mem: s2.getMemory(mLocked.id) },
    ]);
    ok(deltaParsed.goal === "Deliver Resido Schema v2"
       && deltaParsed.retirements.length === 1 && deltaParsed.retirements[0].id === mZombie.id
       && deltaParsed.progress.includes("All v0.8.4 tests passing")
       && deltaParsed.next_step === "Push verified commit",
      "parseDeltaDistillJson preserves omitted goal, allows retiring zombie decision, and blocks retiring constraint/user_locked");

    const applied = s2.applyDistilledSlots(sid, deltaParsed, { archiveMissing: true });
    ok(s2.getMemory(mZombie.id).status === "archived"
       && s2.getMemory(mHardCon.id).status === "active"
       && s2.getMemory(mLocked.id).status === "active"
       && applied.diff.retired.length === 1,
      "applyDistilledSlots archives retired autoProtected decision while keeping constraint & user_locked active");

    // Default officialMode is "structured-schema", still allowing explicit "preserve-official"
    const defLlm = readLlmDistillConfig(bridgeDir);
    ok(defLlm.officialMode === "structured-schema", `default llm_distill officialMode is "${defLlm.officialMode}"`);
    writeLlmDistillConfig(bridgeDir, { officialMode: "preserve-official" });
    ok(readLlmDistillConfig(bridgeDir).officialMode === "preserve-official", "writeLlmDistillConfig supports explicit preserve-official override");
    writeLlmDistillConfig(bridgeDir, { officialMode: "structured-schema" });
  }

  // ── 9. Bounded SQLite Persistence (auto_vacuum, tiered checkpoints, stale archival, project cap, curation TTL) ──
  console.log("\n[9] Bounded SQLite persistence (auto_vacuum=INCREMENTAL, tiered checkpoints, stale archival & project cap)");
  {
    const boundedDir = path.join(tmp, "bounded-db");
    fs.mkdirSync(boundedDir, { recursive: true });
    const bStore = openStore(boundedDir);
    const st0 = bStore.stats();
    ok(st0.autoVacuum === 2, `new SQLite database enables PRAGMA auto_vacuum = INCREMENTAL (autoVacuum=${st0.autoVacuum})`);

    const now = Date.now();
    const DAY = 24 * 3600 * 1000;
    const sesCk = "ses-bounded-ck";
    // Insert 12 applied checkpoints + 2 old skipped checkpoints
    for (let i = 0; i < 12; i++) {
      bStore.recordCheckpoint({
        id: `ck_b_${i}`,
        sessionId: sesCk,
        triggerSource: "snr-degraded",
        distillMode: "llm-delta",
        status: "applied",
        beforeTokens: 20000,
        afterTokens: 1500,
        workingSet: "W".repeat(400),
        diff: { added: [i] },
        memoriesSnapshotJson: JSON.stringify([{ id: `m_${i}` }]),
        createdAt: now - (12 - i) * 60_000,
      });
    }
    bStore.recordCheckpoint({
      id: "ck_skip_old",
      sessionId: sesCk,
      triggerSource: "snr-degraded",
      distillMode: "llm-delta",
      status: "skipped",
      skipReason: "cooldown",
      createdAt: now - 5 * DAY,
    });
    bStore.recordCheckpoint({
      id: "ck_skip_fresh",
      sessionId: sesCk,
      triggerSource: "snr-degraded",
      distillMode: "llm-delta",
      status: "skipped",
      skipReason: "cooldown",
      createdAt: now - 10_000,
    });

    // Stale session active memory (>35d old) vs locked memory (>35d old)
    const mStale = bStore.createMemory({ sessionId: "ses-dead-35d", slot: "decision", content: "Old inactive session decision", userLocked: false, origin: "llm" });
    const mStaleLocked = bStore.createMemory({ sessionId: "ses-dead-35d", slot: "constraint", content: "Old inactive session locked rule", userLocked: true, origin: "user" });

    // Per-project active cap: 35 non-locked project memories + 2 locked project memories
    const projCapKey = "/tmp/resido-bounded-proj";
    for (let i = 0; i < 35; i++) {
      bStore.createMemory({
        sessionId: "ses-proj-cap",
        projectKey: projCapKey,
        scope: "project",
        slot: "constraint",
        content: `Project rule #${i}`,
        userLocked: false,
        origin: "llm",
      });
    }
    const mProjLocked = bStore.createMemory({
      sessionId: "ses-proj-cap",
      projectKey: projCapKey,
      scope: "project",
      slot: "constraint",
      content: "Locked project invariant never evicted",
      userLocked: true,
      origin: "user",
    });

    // Backdate stale session memories + insert old curation_log rows
    const rawDb = new DatabaseSync(bStore.dbPath);
    rawDb.prepare("UPDATE memories SET updated_at = ? WHERE id IN (?, ?)").run(now - 35 * DAY, mStale.id, mStaleLocked.id);
    for (let i = 0; i < 15; i++) {
      rawDb.prepare("INSERT INTO curation_log(memory_id, session_id, op, before_json, after_json, created_at) VALUES (?, ?, 'edit', NULL, NULL, ?)")
        .run(`old_cur_${i}`, "ses-cur", now - 45 * DAY + i);
    }
    rawDb.close();

    const pRes = bStore.pruneRetention({
      now,
      checkpointMaxPerSession: 10,
      memorySnapshotKeepPerSession: 3,
      checkpointBodyKeepPerSession: 6,
      curationLogMinKeep: 5,
    });

    const cksAfter = bStore.listCheckpoints({ sessionId: sesCk, limit: 50 });
    const snapNonNull = cksAfter.filter((c) => !!c.hasMemoriesSnapshot).length;
    const bodyNonNull = cksAfter.filter((c) => !!c.workingSet || !!c.diff).length;
    ok(pRes.deletedSkippedCheckpoints === 1
       && bStore.getCheckpoint("ck_skip_old") === null
       && bStore.getCheckpoint("ck_skip_fresh") !== null
       && cksAfter.length === 10
       && snapNonNull === 3 && bodyNonNull === 6,
      `pruneRetention enforces skipped 3d TTL, per-session cap (10), snapshot cap (3) & body cap (6)`);

    const staleAfter = bStore.getMemory(mStale.id);
    const staleLockedAfter = bStore.getMemory(mStaleLocked.id);
    ok(staleAfter !== null && staleAfter.status === "archived"
       && staleLockedAfter !== null && staleLockedAfter.status === "active",
      "stale >30d session active memory transitions to archived (getMemory intact) while user_locked stays active");

    const projActive = bStore.listMemories({ sessionId: "ses-proj-cap", projectKey: projCapKey, status: "active", includeShared: true, limit: 100 })
      .filter((m) => m.scope === "project");
    const projUnlockedActive = projActive.filter((m) => !m.userLocked);
    ok(projUnlockedActive.length === 30 && bStore.getMemory(mProjLocked.id).status === "active",
      `per-project non-locked active cap enforced at 30 while user_locked remains 100% exempt (unlocked=${projUnlockedActive.length})`);

    ok(pRes.deletedCurationLog >= 10 && pRes.incrementalVacuumRan === true,
      `curation_log >30d TTL pruned (${pRes.deletedCurationLog}) & non-blocking incremental_vacuum ran`);

    const cmp = bStore.compactDatabase();
    ok(cmp.ok === true && cmp.autoVacuum === 2, `compactDatabase succeeds with autoVacuum=${cmp.autoVacuum}`);
    bStore.close();
  }

  // ── 10. M1 Bounded Archive Lookup & M2 Read-Only Settled Tasks Hint ───────
  console.log("\n[10] M1 bounded AT→archive/workitems lookup & M2 read-only settled task hints for distillation");
  {
    const samDir = path.join(tmp, "sam-m1-m2");
    const archDir = path.join(samDir, "archive");
    fs.mkdirSync(archDir, { recursive: true });
    clearMustKeepCache();

    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 2 * 3600 * 1000).toISOString();
    const oldIso = new Date(nowMs - 48 * 3600 * 1000).toISOString();

    // Active workitems.json has 1 recent done WI for ses-m1, 1 old done WI (>24h), 1 other-session done WI; WI-10 was archived!
    fs.writeFileSync(path.join(samDir, "workitems.json"), JSON.stringify({
      seq: 20,
      items: [
        { id: "WI-12", title: "Phase 1 store archival", status: "done", sessionId: "ses-m1", cwd: "/tmp/proj-m1", result: "archived 49 old workitems", updatedAt: recentIso, createdAt: recentIso },
        { id: "WI-13", title: "Old done workitem >24h", status: "done", sessionId: "ses-m1", cwd: "/tmp/proj-m1", result: "old result", updatedAt: oldIso, createdAt: oldIso },
        { id: "WI-14", title: "Other session workitem", status: "done", sessionId: "ses-other", cwd: "/tmp/proj-other", result: "other result", updatedAt: recentIso, createdAt: recentIso },
      ],
    }, null, 2));

    // Create 4 monthly archive files: WI-10 in newest (within 3-file cap), WI-01 in 4th oldest (outside 3-file cap)
    fs.writeFileSync(path.join(archDir, "workitems-2026-12.json"), JSON.stringify({
      items: [{ id: "WI-10", title: "Archived parent WI", status: "done", scope: "project", sessionId: "ses-m1", cwd: "/tmp/proj-m1", updatedAt: oldIso }],
    }));
    fs.writeFileSync(path.join(archDir, "workitems-2026-11.json"), JSON.stringify({ items: [] }));
    fs.writeFileSync(path.join(archDir, "workitems-2026-10.json"), JSON.stringify({ items: [] }));
    fs.writeFileSync(path.join(archDir, "workitems-2026-09.json"), JSON.stringify({
      items: [{ id: "WI-01", title: "Ancient 4th-month archived WI", status: "done", scope: "project", sessionId: "ses-m1", cwd: "/tmp/proj-m1", updatedAt: oldIso }],
    }));

    // Active attention.json: AT-99 links to archived WI-10 (no own sessionId); AT-98 links to 4th-month WI-01; AT-97 recently cleared for ses-m1
    fs.writeFileSync(path.join(samDir, "attention.json"), JSON.stringify({
      seq: 99,
      items: [
        { id: "AT-99", kind: "review", workitemId: "WI-10", question: "Review archived WI-10 follow-up", resolvedAt: null, createdAt: recentIso },
        { id: "AT-98", kind: "review", workitemId: "WI-01", question: "Beyond 3-archive cap", resolvedAt: null, createdAt: recentIso },
        { id: "AT-97", kind: "decision", workitemId: "WI-12", question: "Confirm Phase 1 archival?", resolvedAt: recentIso, resolution: { note: "approved" }, createdAt: recentIso },
      ],
    }, null, 2));

    const mk = readMustKeep({ dir: samDir, sessionId: "ses-m1", cwd: "/tmp/proj-m1", nowMs });
    ok(mk.status === "ok"
       && mk.items.some((x) => x.id === "AT-99")
       && !mk.items.some((x) => x.id === "AT-98")
       && mk.filtered.globalOrOrphan === 1,
      "M1 readMustKeep inherits sessionId/cwd from recent archive/workitems-*.json (≤3 files) and fails closed beyond 3-file cap");

    const settled = readRecentSettledTasks({ dir: samDir, sessionId: "ses-m1", nowMs });
    ok(settled.lines.length === 2
       && settled.text.includes("[WI-12|done]")
       && settled.text.includes("[AT-97|cleared]")
       && !settled.text.includes("WI-13")
       && !settled.text.includes("WI-14")
       && settled.text.length <= 420,
      `M2 readRecentSettledTasks returns strictly own-session 24h settled digest (${settled.lines.length} lines, ${settled.text.length} chars)`);

    const evMap = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "继续推进 Phase 2 M1+M2" } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已完成只读归档回查与蒸馏提示注入。" }] } } }],
    ]);
    const built = buildDistillInput(
      { shadowedSeqs: [1, 2] },
      (s) => evMap.get(s),
      8000,
      { settledTasksText: settled.text, withSeqs: true },
    );
    ok(built.text.includes("近期已完结外部工单/已销账关注项") && built.text.includes("[WI-12|done]") && built.text.includes("[AT-97|cleared]"),
      "M2 buildDistillInput injects read-only settled tasks hint cleanly for LLM retire decisions");
  }
} finally {
  closeAllStores();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n✅ smoke_v67_multimodal_and_zerocopy 全部通过 (${passed} 项断言)`);
