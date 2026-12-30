/**
 * smoke_arch_invariants.mjs — Automated architectural & SSOT invariants gate (Wave D).
 * Verifies:
 *   1. SETTINGS_BOUNDS SSOT parity across @resido/core/config and v2_api GET /settings.
 *   2. Unified settings.json roundtrip, legacy flat-file mtimeNs override, detection & migration.
 *   3. KV mutation ROI gate wiring in both snr.js and pruner.js.
 *   4. Structured protocol anchors (resido:meta / resido:exec / source.residoMeta) + legacy regex fallback.
 *   5. MustKeepProvider inversion overriding default DSH filesystem reader cleanly.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SETTINGS_BOUNDS,
  SETTINGS_FILE,
  clearConfigCaches,
  readConfigSection,
  writeConfigSection,
  readCachedJson,
  detectLegacyConfigFiles,
  migrateLegacyConfigs,
} from "../src/config.js";
import { readLlmDistillConfig } from "../src/llm_distill.js";
import { readTriggerConfig, writeTriggerConfig } from "../src/snr.js";
import { readPrunerConfig, writePrunerConfig } from "../src/pruner.js";
import { readRecallConfig, writeRecallConfig, evaluatePushRecall } from "../src/recall.js";
import { renderWorkingSet } from "../src/workset.js";
import { openStore } from "../src/store.js";
import {
  DISTILL_PROVIDER,
  buildCheckpointMessage,
  formatResidoMetaComment,
  parseResidoMetaComment,
  isResidoCheckpointEvent,
} from "../src/compact.js";
import {
  EXECUTION_STATE_HEADER,
  formatExecutionStateSection,
  parseExecutionStateFromCheckpointText,
  formatExecutionMetaComment,
  parseExecutionMetaComment,
} from "../src/execution.js";
import {
  readMustKeep,
  setDefaultMustKeepProvider,
  getDefaultMustKeepProvider,
  createMustKeepResolver,
} from "../src/mustkeep.js";

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-arch-inv-"));
try {
  // 1. SETTINGS_BOUNDS sanity + key completeness
  check("SETTINGS_BOUNDS has all 27 canonical keys with valid [min, max]", () => {
    const expectedKeys = [
      "cadTurns", "snrPct", "minNoise", "coldNoise", "maxFold", "capPct", "stormNoise",
      "minGapSec", "keepRecentTurns", "tailTokenBudget", "maxShadowImages", "llmTimeout",
      "llmMaxTok", "pruneKeep", "pruneNoise", "pruneThresh", "waterlineBulkPct",
      "waterlineHighPct", "imgKeepRecent", "imgMinTokens", "imgMinCount", "recMaxItems",
      "recMaxTok", "recMinScore", "tailMaxMb", "tailMaxPerSess", "auditMaxMb",
    ];
    for (const k of expectedKeys) {
      assert.ok(Array.isArray(SETTINGS_BOUNDS[k]), `Missing bound key: ${k}`);
      const [lo, hi] = SETTINGS_BOUNDS[k];
      assert.ok(Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi, `Invalid range for ${k}: [${lo}, ${hi}]`);
    }
    assert.equal(SETTINGS_BOUNDS.maxShadowImages[1], 32);
    const v2SettingsSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../../dsh/lib/v2_api_settings.js"), "utf8");
    assert.ok(v2SettingsSrc.includes("SETTINGS_BOUNDS"), "v2_api_settings.js must consume SETTINGS_BOUNDS directly");
    assert.ok(v2SettingsSrc.includes("bounds: SETTINGS_BOUNDS"), "GET /settings must emit SETTINGS_BOUNDS directly");
    const uiSettingsSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../../dsh/src/client/06b-settings-controls.js"), "utf8");
    assert.ok(uiSettingsSrc.includes("maxShadowImages: 4"), "06b-settings-controls.js offline default must match DEFAULT_SNR_CONFIG");
  });

  // 2. Unified settings.json write/read + legacy mtimeNs override + migration
  check("Unified settings.json roundtrip & mirroring", () => {
    clearConfigCaches();
    writeTriggerConfig(tmpDir, { minNoiseTokens: 7777, maxShadowImages: 9 });
    writePrunerConfig(tmpDir, { thresholdTokens: 1800, waterlineBulkRatio: 0.30, waterlineHighValueRatio: 0.60 });
    writeRecallConfig(tmpDir, { maxItems: 6, maxTokens: 700 });

    const sPath = path.join(tmpDir, "data", SETTINGS_FILE);
    assert.ok(fs.existsSync(sPath), "settings.json must be created");
    const unified = JSON.parse(fs.readFileSync(sPath, "utf8"));
    assert.equal(unified.schemaVersion, 1);
    assert.equal(unified.trigger.minNoiseTokens, 7777);
    assert.equal(unified.pruner.thresholdTokens, 1800);
    assert.equal(unified.recall.maxItems, 6);

    const trig = readTriggerConfig(tmpDir);
    assert.equal(trig.source, "settings.json");
    assert.equal(trig.minNoiseTokens, 7777);
    assert.equal(trig.maxShadowImages, 9);
    assert.equal(readPrunerConfig(tmpDir).thresholdTokens, 1800);
    assert.equal(readRecallConfig(tmpDir).maxTokens, 700);
  });

  check("Newer legacy flat file overrides older settings.json (test/script compat)", () => {
    const dataDir = path.join(tmpDir, "data");
    const legacyTrig = path.join(dataDir, "trigger.json");
    const futureDate = new Date(Date.now() + 5000);
    fs.writeFileSync(legacyTrig, JSON.stringify({ minNoiseTokens: 12345, mode: "snr" }, null, 2));
    fs.utimesSync(legacyTrig, futureDate, futureDate);
    clearConfigCaches();
    const trig = readTriggerConfig(tmpDir);
    assert.equal(trig.source, "trigger.json");
    assert.equal(trig.minNoiseTokens, 12345);
  });

  check("detectLegacyConfigFiles & migrateLegacyConfigs({ archive: true })", () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "resido-mig-"));
    try {
      const data2 = path.join(dir2, "data");
      fs.mkdirSync(data2, { recursive: true });
      fs.writeFileSync(path.join(data2, "pruner.json"), JSON.stringify({ thresholdTokens: 2100 }));
      fs.writeFileSync(path.join(data2, "gate_switch"), "check\n");
      fs.writeFileSync(path.join(data2, "llm_distill_switch"), "off\n");
      clearConfigCaches();
      const found = detectLegacyConfigFiles(dir2);
      assert.ok(found.includes("pruner.json") && found.includes("gate_switch") && found.includes("llm_distill_switch"));
      const res = migrateLegacyConfigs(dir2, { archive: true });
      assert.equal(res.ok, true);
      assert.equal(detectLegacyConfigFiles(dir2).length, 0);
      assert.ok(fs.existsSync(path.join(data2, ".legacy-config-backup", "pruner.json")));
      assert.equal(readPrunerConfig(dir2).thresholdTokens, 2100);
      assert.equal(readConfigSection(dir2, "gateMode", [{ file: "gate_switch", kind: "text" }]).raw, "check");
      assert.equal(readLlmDistillConfig(dir2).enabled, false, "llm_distill_switch=off must migrate to llmDistill.enabled=false");
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  check("readCachedJson returns isolated clones & cross-section mtimeNs isolation", () => {
    const dirIso = fs.mkdtempSync(path.join(os.tmpdir(), "resido-iso-"));
    const prev = process.env.RESIDO_LEGACY_CONFIG_MIRROR;
    try {
      process.env.RESIDO_LEGACY_CONFIG_MIRROR = "1";
      clearConfigCaches();
      writePrunerConfig(dirIso, { thresholdTokens: 1500 });
      const fp = path.join(dirIso, "data", "pruner.json");
      const first = readCachedJson(fp);
      first.thresholdTokens = 999999;
      assert.equal(readCachedJson(fp).thresholdTokens, 1500, "mutating cached object must not corrupt cache");

      // Simulate external edit to pruner.json AFTER settings.json was written
      const future = new Date(Date.now() + 5000);
      fs.writeFileSync(fp, JSON.stringify({ thresholdTokens: 4321 }, null, 2));
      fs.utimesSync(fp, future, future);
      // Save an UNRELATED section (recall) right now; must NOT clobber newer external pruner.json!
      writeRecallConfig(dirIso, { maxItems: 4 });
      clearConfigCaches();
      assert.equal(readPrunerConfig(dirIso).thresholdTokens, 4321, "unrelated section write must not hide newer legacy file");

      // migrateLegacyConfigs must never overwrite newer settings.json sections with older legacy files
      const oldTime = new Date(Date.now() - 60_000);
      const recFp = path.join(dirIso, "data", "recall.json");
      fs.writeFileSync(recFp, JSON.stringify({ maxItems: 1 }, null, 2));
      fs.utimesSync(recFp, oldTime, oldTime);
      migrateLegacyConfigs(dirIso);
      assert.equal(readRecallConfig(dirIso).maxItems, 4, "stale legacy file must not overwrite newer settings.json");
    } finally {
      if (prev === undefined) delete process.env.RESIDO_LEGACY_CONFIG_MIRROR;
      else process.env.RESIDO_LEGACY_CONFIG_MIRROR = prev;
      fs.rmSync(dirIso, { recursive: true, force: true });
    }
  });

  check("Phase 2: default writes settings.json only, RESIDO_LEGACY_CONFIG_MIRROR=1 mirrors, direct { dataRoot } works", () => {
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), "resido-nomirror-"));
    const flatRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resido-flatroot-"));
    const prev = process.env.RESIDO_LEGACY_CONFIG_MIRROR;
    try {
      delete process.env.RESIDO_LEGACY_CONFIG_MIRROR;
      writeConfigSection(dir3, "recall", { maxItems: 3 }, { legacyFile: "recall.json" });
      assert.ok(fs.existsSync(path.join(dir3, "data", "settings.json")), "settings.json must be written by default");
      assert.ok(!fs.existsSync(path.join(dir3, "data", "recall.json")), "legacy recall.json must NOT be mirrored by default in Phase 2");

      process.env.RESIDO_LEGACY_CONFIG_MIRROR = "1";
      writeConfigSection(dir3, "recall", { maxItems: 5 }, { legacyFile: "recall.json" });
      assert.ok(fs.existsSync(path.join(dir3, "data", "recall.json")), "RESIDO_LEGACY_CONFIG_MIRROR=1 must still mirror recall.json");

      delete process.env.RESIDO_LEGACY_CONFIG_MIRROR;
      fs.writeFileSync(path.join(flatRoot, "trigger.json"), JSON.stringify({ minNoiseTokens: 7777 }));
      const found = detectLegacyConfigFiles(null, { dataRoot: flatRoot });
      assert.deepEqual(found, ["trigger.json"]);
      const mig = migrateLegacyConfigs(null, { dataRoot: flatRoot, archive: true });
      assert.equal(mig.ok, true);
      assert.equal(mig.settingsPath, path.join(flatRoot, "settings.json"));
      assert.ok(!fs.existsSync(path.join(flatRoot, "data", "settings.json")), "must not double-nest data/data");
      assert.ok(fs.existsSync(path.join(flatRoot, ".legacy-config-backup", "trigger.json")));
      assert.equal(detectLegacyConfigFiles(null, { dataRoot: flatRoot }).length, 0);
    } finally {
      if (prev === undefined) delete process.env.RESIDO_LEGACY_CONFIG_MIRROR;
      else process.env.RESIDO_LEGACY_CONFIG_MIRROR = prev;
      fs.rmSync(dir3, { recursive: true, force: true });
      fs.rmSync(flatRoot, { recursive: true, force: true });
    }
  });

  // 3. KV mutation ROI gate wired in both snr.js and pruner.js
  check("evaluateKvMutationRoi wired in both snr.js and pruner.js", () => {
    const snrSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/snr.js"), "utf8");
    const prunerSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/pruner.js"), "utf8");
    assert.ok(snrSrc.includes("evaluateKvMutationRoi("), "snr.js must call evaluateKvMutationRoi");
    assert.ok(prunerSrc.includes("evaluateKvMutationRoi("), "pruner.js must call evaluateKvMutationRoi");
  });

  // 4. Structured protocol anchors + legacy fallback
  check("Structured resido:meta comment & source.residoMeta roundtrip + legacy fallback", () => {
    const comment = formatResidoMetaComment({ v: 1, provider: DISTILL_PROVIDER, mode: "delta" });
    const parsed = parseResidoMetaComment(`hello\n${comment}\nworld`);
    assert.equal(parsed.provider, DISTILL_PROVIDER);
    assert.equal(parsed.mode, "delta");

    const msg = buildCheckpointMessage("custom-123", "plain body without Chinese tags", "m1", null, { v: 1, provider: DISTILL_PROVIDER });
    assert.equal(msg.source.residoMeta.provider, DISTILL_PROVIDER);
    assert.equal(isResidoCheckpointEvent({ type: "user/message", data: msg }), true);

    const legacyEv = {
      type: "user/message",
      data: {
        source: { kind: "compact-checkpoint", compactionId: "opaque-99" },
        content: [{ type: "text", text: "〔人工锁定·永不丢失〕\n- keep rule" }],
      },
    };
    assert.equal(isResidoCheckpointEvent(legacyEv), true);
  });

  check("Structured resido:exec comment roundtrip + legacy Chinese regex fallback", () => {
    const execComment = formatExecutionMetaComment({ v: 1, all: 0, done: 3, total: 8, ip: 1, blk: 1, pend: 3, folded: 2, src: "todo_write" });
    const meta = parseExecutionMetaComment(`${EXECUTION_STATE_HEADER}\n${execComment}`);
    assert.equal(meta.done, 3);
    assert.equal(meta.total, 8);
    assert.equal(meta.folded, 2);

    const rendered = formatExecutionStateSection({
      hasPlan: true,
      active: true,
      allCompleted: false,
      staleCompleted: false,
      shouldRender: true,
      source: { toolName: "update_plan", seq: 42 },
      counts: { total: 4, completed: 1, inProgress: 1, blocked: 0, pending: 2, cancelled: 0, remaining: 3 },
      items: [
        { id: "1", title: "Step active", status: "in_progress" },
        { id: "2", title: "Step next", status: "pending" },
        { id: "3", title: "Step later", status: "pending" },
      ],
    });
    assert.ok(rendered.includes("<!-- resido:exec "), "Rendered execution section must emit structured anchor");
    const parsedStruct = parseExecutionStateFromCheckpointText(rendered);
    assert.equal(parsedStruct.completedSummaryCount, 1);
    assert.equal(parsedStruct.totalHint, 4);
    assert.equal(parsedStruct.toolName, "update_plan");

    // Legacy Chinese-only checkpoint without structured comment must still parse cleanly
    const legacyText = `${EXECUTION_STATE_HEADER}\n  进度：已完成 2/5 · 进行中 1 · 阻塞 0 · 待办 2（来源: todo_write, seq=9）\n  - [进行中] Finish migration\n  - …（另有 1 项未完成任务已按 600 tok 预算折叠）`;
    const parsedLegacy = parseExecutionStateFromCheckpointText(legacyText);
    assert.equal(parsedLegacy.completedSummaryCount, 2);
    assert.equal(parsedLegacy.totalHint, 5);
    assert.equal(parsedLegacy.foldedRemainingHint, 1);

    // Active task title containing literal "[all-completed]" must NOT wipe the entire plan
    const trickyRendered = formatExecutionStateSection({
      hasPlan: true,
      active: true,
      allCompleted: false,
      staleCompleted: false,
      shouldRender: true,
      source: { toolName: "todo_write", seq: 77 },
      counts: { total: 2, completed: 0, inProgress: 1, blocked: 0, pending: 1, cancelled: 0, remaining: 2 },
      items: [
        { id: "1", title: "Fix [all-completed] substring false positive", status: "in_progress" },
        { id: "2", title: "Run tests", status: "pending" },
      ],
    }, { maxTokens: 160 });
    assert.ok(trickyRendered.includes("<!-- resido:exec "), "Tight budget must still preserve <!-- resido:exec --> anchor");
    const parsedTricky = parseExecutionStateFromCheckpointText(trickyRendered);
    assert.equal(parsedTricky.allCompletedReceipt, false, "Active task containing [all-completed] must NOT retire plan");
    assert.ok(parsedTricky.items.length >= 1, "Active items must survive parsing");
  });

  // 5. MustKeepProvider inversion
  check("MustKeepProvider injection overrides default reader and restores cleanly", () => {
    const prev = getDefaultMustKeepProvider();
    try {
      const mockProvider = {
        readMustKeep: (opts) => ({
          status: "ok",
          scopeMode: "scoped",
          dir: "mock://provider",
          header: "〔未结事项·必保留〕",
          lines: [`  - [MOCK-1|open] from ${opts.sessionId || "none"}`],
          markers: ["[MOCK-1|open]"],
          items: [{ id: "MOCK-1", state: "open" }],
          total: 1,
          shown: 1,
          peerHeader: "",
          peerLines: [],
          peerItems: [],
          peerTotal: 0,
          peerShown: 0,
          filtered: {},
        }),
        readRecentSettledTasks: () => ({ lines: ["- [MOCK-1|done]"], text: "- [MOCK-1|done]" }),
      };
      setDefaultMustKeepProvider(mockProvider);
      const res = readMustKeep({ sessionId: "sess-xyz" });
      assert.equal(res.dir, "mock://provider");
      assert.ok(res.lines[0].includes("sess-xyz"));

      const resolver = createMustKeepResolver(mockProvider);
      assert.equal(resolver.readRecentSettledTasks({ sessionId: "sess-xyz" }).text, "- [MOCK-1|done]");
    } finally {
      setDefaultMustKeepProvider(prev);
    }
  });

  // 6. W7-01: Tier-0b auto_protected convergence, soft cap (8), and explicit retire on legacy decision
  check("W7-01: ordinary decisions stay unprotected; hard constraints auto-protect; soft cap=8; retire works", () => {
    const w7Dir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w701-"));
    const st = openStore(w7Dir, { dataRoot: w7Dir, bypassSingleton: true });
    try {
      const sid = "sess-w701";
      // Ordinary decision survives 2 rounds -> stays autoProtected=false
      st.applyDistilledSlots(sid, { decisions: ["采用模块化目录拆分方案"] });
      st.applyDistilledSlots(sid, { decisions: ["采用模块化目录拆分方案"] });
      const dOrd = st.listMemories({ sessionId: sid, status: "active" }).find((m) => m.slot === "decision");
      assert.equal(dOrd.survivalCount, 2);
      assert.equal(dOrd.autoProtected, false, "ordinary decision must NOT auto-promote after 2 rounds");

      // Hard-constraint decision survives 2 rounds -> autoProtected=true
      st.applyDistilledSlots(sid, {
        decisions: ["采用模块化目录拆分方案", "核心原则：严禁跳过 schema 校验"],
      });
      st.applyDistilledSlots(sid, {
        decisions: ["采用模块化目录拆分方案", "核心原则：严禁跳过 schema 校验"],
      });
      const dHard = st.listMemories({ sessionId: sid, status: "active" }).find((m) => m.content.includes("严禁跳过 schema"));
      assert.equal(dHard.autoProtected, true, "hard-constraint decision must auto-promote after 2 rounds");

      // Explicit retire removes legacy autoProtected decision, while constraint & user_locked stay safe
      const lockedC = st.createMemory({
        sessionId: sid, scope: "session", slot: "constraint", content: "必须保留用户锁定红线", userLocked: true, origin: "user",
      });
      st.applyDistilledSlots(sid, {
        decisions: [],
        retirements: [{ id: dHard.id, reason: "superseded" }, { id: lockedC.id, reason: "should-ignore" }],
      }, { archiveMissing: false, applyReplacements: true });
      assert.equal(st.getMemory(dHard.id).status, "archived", "legacy autoProtected decision must be retirable");
      assert.equal(st.getMemory(lockedC.id).status, "active", "user_locked must never be retired");

      // Soft cap = 8 non-locked autoProtected items per session (constraints prioritized, overflow demoted not deleted)
      const capSid = "sess-w701-cap";
      const capLocked = st.createMemory({
        sessionId: capSid, scope: "session", slot: "constraint", content: "永久锁定测试项", userLocked: true, origin: "user",
      });
      const cList = Array.from({ length: 6 }, (_, i) => `约束_${i}：严禁违反红线规则编号${i}`);
      const dList = Array.from({ length: 5 }, (_, i) => `决策_${i}：严禁绕过网关校验编号${i}`);
      st.applyDistilledSlots(capSid, { constraints: cList, decisions: dList });
      st.applyDistilledSlots(capSid, { constraints: cList, decisions: dList });
      const activeCap = st.listMemories({ sessionId: capSid, status: "active", includeShared: false });
      const nonLockedAp = activeCap.filter((m) => !m.userLocked && m.autoProtected);
      assert.equal(nonLockedAp.length, 8, `expected soft cap=8 non-locked autoProtected, got ${nonLockedAp.length}`);
      assert.equal(nonLockedAp.filter((m) => m.slot === "constraint").length, 6, "all 6 constraints must beat decisions");
      assert.equal(activeCap.length, 12, "demoted items must stay status=active (never deleted)");
      assert.equal(st.getMemory(capLocked.id).userLocked, true);
    } finally {
      try { st.close(); } catch (_err) { void _err; }
      fs.rmSync(w7Dir, { recursive: true, force: true });
    }
  });

  // 7. W7-03: 10,000-row recall scale, superseded suppression & latency check
  check("W7-03: 10,000-row recall pool stays fast and suppresses superseded memories", () => {
    const w7Dir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w703-"));
    const st = openStore(w7Dir, { dataRoot: w7Dir, bypassSingleton: true });
    try {
      const targetSid = "sess-scale-target";
      const oldMem = st.createMemory({
        sessionId: targetSid, scope: "session", slot: "constraint", content: "旧规则：使用 legacy_token_alpha 连接缓存服务", origin: "llm",
      });
      st.supersedeMemory(oldMem.id, { content: "新规则：使用 modern_token_beta 连接缓存服务", sessionId: targetSid });
      st.updateMemory(oldMem.id, { status: "archived" });
      const hitMem = st.createMemory({
        sessionId: targetSid, scope: "session", slot: "decision", content: "生产部署统一启用 zero_downtime_canary 灰度发布策略", origin: "llm",
      });
      st.updateMemory(hitMem.id, { status: "archived" });

      // Bulk-insert 9,000 archived + 1,000 active noise rows via a direct SQLite handle
      const rawDb = new DatabaseSync(st.dbPath);
      try {
        rawDb.exec("BEGIN");
        const ins = rawDb.prepare(
          `INSERT INTO memories (id, session_id, scope, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, created_at, updated_at)
           VALUES (?, ?, 'session', 'progress', ?, '', ?, 0, 0, 1, 'llm', '[]', ?, ?)`
        );
        const baseTs = Date.now() - 1000000;
        for (let i = 0; i < 10000; i += 1) {
          const status = i < 9000 ? "archived" : "active";
          ins.run(`noise_${i}`, i % 20 === 0 ? targetSid : `sess_other_${i % 50}`, `背景扫描条目 #${i} 记录模块状态完成`, status, baseTs + i, baseTs + i);
        }
        rawDb.exec("COMMIT");
      } finally {
        rawDb.close();
      }

      // Warm once
      evaluatePushRecall({ store: st, sessionId: targetSid, cue: "请问生产部署 zero_downtime_canary 策略是什么？" });
      const t0 = performance.now();
      const res = evaluatePushRecall({ store: st, sessionId: targetSid, cue: "请问生产部署 zero_downtime_canary 策略是什么？" });
      const dtMs = Number((performance.now() - t0).toFixed(2));
      assert.equal(res.injected, true, "must recall target archived memory out of 10k rows");
      assert.ok(res.items.some((it) => it.content.includes("zero_downtime_canary")));
      assert.ok(dtMs < 15, `10k-row recall too slow: ${dtMs}ms`);

      const supPool = st.searchRecallPool("legacy_token_alpha", { sessionId: targetSid, terms: ["legacy_token_alpha"] });
      assert.equal(supPool.some((m) => m.id === oldMem.id), false, "superseded memory must stay suppressed");
      console.log(`    (10k-row warm recall: ${dtMs}ms)`);
    } finally {
      try { st.close(); } catch (_err) { void _err; }
      fs.rmSync(w7Dir, { recursive: true, force: true });
    }
  });

  // 8. W9: Active-session overflow decisions remain recallable when surface dedupe is available
  check("W9: active overflow decisions dropped by workset cap are recallable only when surface is present", () => {
    const w9Dir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w9-overflow-"));
    const st = openStore(w9Dir, { dataRoot: w9Dir, bypassSingleton: true });
    try {
      const sid = "sess-w9-overflow";
      const baseTs = Date.now() - 10000;
      const oldDrop = st.createMemory({
        sessionId: sid, scope: "session", slot: "decision",
        content: "Phase 2 overflow_policy_alpha defaults RESIDO_LEGACY_CONFIG_MIRROR=0 and archives to .legacy-config-backup/.",
        origin: "llm",
      });
      // Force oldest updated_at so renderWorkingSet (DEFAULT_SLOT_CAPS.decision = 5) drops it
      const rawDb = new DatabaseSync(st.dbPath);
      try {
        rawDb.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(baseTs - 5000, oldDrop.id);
      } finally {
        rawDb.close();
      }
      for (let i = 1; i <= 7; i += 1) {
        const m = st.createMemory({
          sessionId: sid, scope: "session", slot: "decision",
          content: `Recent decision #${i}: service_knob_${i} stays configured at value_${i}00.`,
          origin: "llm",
        });
        const rdb = new DatabaseSync(st.dbPath);
        try {
          rdb.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(baseTs + i * 100, m.id);
        } finally {
          rdb.close();
        }
      }
      const active = st.listMemories({ sessionId: sid, status: "active", limit: 50 });
      const wsText = renderWorkingSet({ memories: active }).text;
      assert.equal(wsText.includes("overflow_policy_alpha"), false, "oldest decision beyond cap=5 must be omitted from workset");
      assert.equal(wsText.includes("service_knob_7"), true, "newest decision must stay in workset");

      const withSurface = {
        id: sid,
        surface: { nodes: [1] },
        eventAt: () => ({ type: "user/message", data: { content: wsText } }),
      };
      const hitDropped = evaluatePushRecall({
        store: st, session: withSurface, sessionId: sid,
        cue: "What does overflow_policy_alpha set RESIDO_LEGACY_CONFIG_MIRROR to?",
      });
      assert.equal(hitDropped.injected, true, "dropped active decision must be recalled when surface is present");
      assert.ok(hitDropped.items.some((it) => it.id === oldDrop.id));

      const skipRendered = evaluatePushRecall({
        store: st, session: withSurface, sessionId: sid,
        cue: "What is service_knob_7 configured to?",
      });
      assert.equal(skipRendered.injected, false, "already-rendered active decision must NOT be re-injected");

      const noSurface = evaluatePushRecall({
        store: st, session: { id: sid }, sessionId: sid,
        cue: "What does overflow_policy_alpha set RESIDO_LEGACY_CONFIG_MIRROR to?",
      });
      assert.equal(noSurface.injected, false, "no-surface hosts (e.g. Claude hooks) must not recall active session rows");
    } finally {
      try { st.close(); } catch (_err) { void _err; }
      fs.rmSync(w9Dir, { recursive: true, force: true });
    }
  });

  console.log(`\nsmoke_arch_invariants: ${passed}/${passed} PASSED.`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
