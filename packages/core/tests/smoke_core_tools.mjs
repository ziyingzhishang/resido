/**
 * smoke_core_tools.mjs — Unit tests for @resido/core/tools structured executors & schemas.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore } from "../src/store.js";
import { renderWorkingSet } from "../src/workset.js";
import {
  CORE_TOOL_NAMES,
  ALL_TOOL_NAMES,
  TOOL_OUTPUT_SCHEMAS,
  executeStatus,
  executeReport,
  executeRecall,
  executeLive,
  executeIngest,
  executeWorkset,
  executeResult,
} from "../src/tools.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resido-core-tools-"));
const store = openStore(tmpRoot, { dataRoot: tmpRoot, bypassSingleton: true });

try {
  // 1. Schemas cover all 7 tools with structured fields beyond `text`
  assert.deepEqual([...CORE_TOOL_NAMES], ["resido_status", "resido_recall", "resido_live"]);
  assert.equal(ALL_TOOL_NAMES.length, 7);
  for (const name of ALL_TOOL_NAMES) {
    const schema = TOOL_OUTPUT_SCHEMAS[name];
    assert.ok(schema && schema.type === "object", `${name} schema must be object`);
    const keys = Object.keys(schema.properties || {});
    assert.ok(keys.includes("text"), `${name} schema must retain text`);
    assert.ok(keys.length >= 4, `${name} schema must expose structured fields (got ${keys.join(",")})`);
  }

  // Seed memory & checkpoint
  store.createMemory({
    sessionId: "sess-a",
    scope: "session",
    projectKey: "/proj/demo",
    slot: "constraint",
    content: "禁止使用外部运行时依赖",
    userLocked: true,
    origin: "user",
  });
  store.createMemory({
    sessionId: "sess-a",
    scope: "project",
    projectKey: "/proj/demo",
    slot: "decision",
    content: "统一通过 @resido/core/tools 输出结构化结果",
    origin: "distill",
  });
  store.recordCheckpoint({
    id: "cp-1",
    sessionId: "sess-a",
    triggerSource: "snr",
    distillMode: "llm",
    status: "applied",
    beforeTokens: 2000,
    afterTokens: 500,
    durationMs: 120,
  });

  // 2. executeStatus
  const st = executeStatus({
    store,
    gateState: "on",
    readMustKeep: () => ({ status: "ok", total: 2, lines: [], markers: [], items: [] }),
  });
  assert.equal(st.ok, true);
  assert.equal(st.gate, "on");
  assert.equal(st.activeMemories, 2);
  assert.equal(st.lockedMemories, 1);
  assert.equal(st.mustKeepStatus, "ok");
  assert.equal(st.mustKeepTotal, 2);
  assert.match(st.text, /plugin_gate=on/);

  // 3. executeReport
  const rp = await executeReport({
    store,
    sessionId: "sess-a",
    cwd: "/proj/demo",
    renderWorkingSet,
  });
  assert.equal(rp.ok, true);
  assert.equal(rp.sessionId, "sess-a");
  assert.equal(rp.appliedCheckpoints, 1);
  assert.equal(rp.savedTokens, 1500);
  assert.equal(rp.savePct, 75);
  assert.equal(rp.lockedCount, 1);
  assert.match(rp.text, /75\.0%/);

  // 4. executeRecall
  const rc = executeRecall({
    store,
    sessionId: "sess-a",
    cwd: "/proj/demo",
    args: { cue: "结构化" },
  });
  assert.equal(rc.ok, true);
  assert.ok(rc.count >= 1);
  assert.ok(Array.isArray(rc.hits));
  assert.ok(rc.hits[0].id);
  assert.match(rc.text, /命中/);

  // 5. executeLive
  const lv = executeLive({
    store,
    sessionId: "sess-a",
    cwd: "/proj/demo",
    renderWorkingSet,
  });
  assert.equal(lv.ok, true);
  assert.equal(lv.sessionId, "sess-a");
  assert.ok(lv.tokens > 0);
  assert.equal(lv.itemsCount, 2);
  assert.match(lv.text, /活工作集/);

  // 6. executeIngest (dry-run & apply)
  const igDry = await executeIngest({
    args: { apply: false, promoteProject: true },
    adoptColdSession: async ({ dryRun }) => ({
      ok: true,
      dryRun,
      sessionId: "cold-1",
      mode: "rules",
      scope: "project",
      totalEvents: 10,
      realTurns: 3,
      toolResults: 4,
      priorSummaries: 1,
      candidates: [{ slot: "constraint", content: "必须先跑测试" }],
      durationMs: 5,
    }),
  });
  assert.equal(igDry.ok, true);
  assert.equal(igDry.dryRun, true);
  assert.equal(igDry.candidates.length, 1);
  assert.match(igDry.text, /dry-run/);

  const igApply = await executeIngest({
    args: { apply: true, promoteProject: true },
    adoptColdSession: async ({ dryRun }) => ({
      ok: true,
      dryRun,
      sessionId: "cold-1",
      mode: "rules",
      scope: "project",
      totalEvents: 10,
      realTurns: 3,
      importedCount: 1,
      skippedDup: 0,
      imported: [{ slot: "constraint", content: "必须先跑测试", autoProtected: true }],
      durationMs: 8,
    }),
  });
  assert.equal(igApply.ok, true);
  assert.equal(igApply.dryRun, false);
  assert.equal(igApply.importedCount, 1);
  assert.match(igApply.text, /导入完成/);

  // 7. executeWorkset
  const ws = executeWorkset({
    store,
    sessionId: "sess-a",
    cwd: "/proj/demo",
    args: { task: "结构化", budget: 300 },
  });
  assert.equal(ws.ok, true);
  assert.ok(ws.protectedCount >= 1);
  assert.ok(ws.recalledCount >= 1);
  assert.match(ws.text, /受保护约束/);

  // 8. executeResult
  const rs = executeResult({
    store,
    sessionId: "sess-a",
    cwd: "/proj/demo",
    args: { agent: "reviewer", result: "全量单测已通过" },
  });
  assert.equal(rs.ok, true);
  assert.equal(rs.agent, "reviewer");
  assert.equal(rs.sessionId, "sess-a");
  assert.equal(rs.slot, "progress");
  assert.match(rs.text, /已回流/);

  // 9. AbortSignal handling
  const ac = new AbortController();
  ac.abort();
  const abRes = executeStatus({ store, signal: ac.signal });
  assert.equal(abRes.ok, false);
  assert.equal(abRes.aborted, true);

  console.log("smoke_core_tools: PASS");
} finally {
  try { store.close(); } catch (_err) { void _err; }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
