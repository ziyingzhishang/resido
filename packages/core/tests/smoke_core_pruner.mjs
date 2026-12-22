#!/usr/bin/env node
/**
 * smoke_core_pruner.mjs — Standalone @resido/core/pruner + Wave 2.1 Core regression suite.
 *
 * Lives in `packages/core/tests/` (zero @resido/dsh dependency) and also verifies
 * multi-package auto-discovery in `scripts/run-tests.mjs`.
 */
import assert from "node:assert/strict";
import {
  TOOL_CLASS,
  classifyToolResult,
  computeCandidateUtility,
  selectPrunableToolResults,
  planPruneBatch,
  summarizePlanArtifactContent,
} from "../src/pruner.js";
import { detectMemoryConflict } from "../src/store.js";
import { extractExecutionStateFromWorkingSet } from "../src/execution.js";
import { extractStreamUsage } from "../src/tokens.js";
import { extractEventUsage } from "../src/snr.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

console.log("\n[1] @resido/core/pruner host-agnostic standalone algorithms");
{
  ok(classifyToolResult({ toolName: "todo_write", text: "ok" }) === TOOL_CLASS.EXECUTION_STATE,
    "classifyToolResult classifies execution tools as EXECUTION_STATE");
  ok(classifyToolResult({ toolName: "read_file", filePath: "docs/plan.md", text: "# Plan\n" }) === TOOL_CLASS.PLAN_ARTIFACT,
    "classifyToolResult classifies plan.md as PLAN_ARTIFACT");
  ok(classifyToolResult({ toolName: "grep_search", text: "matches" }) === TOOL_CLASS.HIGH_SIGNAL,
    "classifyToolResult classifies grep_search as HIGH_SIGNAL");
  ok(classifyToolResult({ toolName: "bash", text: "build ok" }) === TOOL_CLASS.BULK,
    "classifyToolResult classifies ordinary bash output as BULK");

  const uBulk = computeCandidateUtility({ toolClass: TOOL_CLASS.BULK, stepAge: 8 });
  const uHigh = computeCandidateUtility({ toolClass: TOOL_CLASS.HIGH_SIGNAL, stepAge: 2 });
  ok(uBulk.utility < uHigh.utility, `BULK older utility (${uBulk.utility}) < HIGH_SIGNAL newer utility (${uHigh.utility})`);

  // Standalone selectPrunableToolResults + planPruneBatch without @resido/dsh
  const evMap = new Map();
  const nodes = [];
  let seq = 1;
  const add = (ev) => { const s = seq++; nodes.push(s); evMap.set(s, { seq: s, ...ev }); return s; };
  add({ type: "user/message", data: { text: "Inspect logs" } });
  for (let i = 0; i < 6; i++) {
    add({ type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: `c${i}`, name: "bash", input: { cmd: `cat ${i}` } }] } } });
    add({ type: "tool/result", data: { callId: `c${i}`, name: "bash", content: `stdout noise line ${i} detail payload\n`.repeat(350) } });
  }
  add({ type: "assistant/message", data: { text: "Done analyzing logs." } });

  const fakeSession = { surface: { nodes }, eventAt: (s) => evMap.get(s) };
  const sel = selectPrunableToolResults(fakeSession, { keepRecentToolResults: 2, thresholdTokens: 500 });
  ok(sel.candidates.length === 4 && sel.reclaimableTokens > 4000,
    `selectPrunableToolResults finds 4 consumed candidates (reclaimable=${sel.reclaimableTokens} tok)`);

  const plan = planPruneBatch(sel, { triggerNoiseTokens: 3000, kvGateEnabled: false });
  ok(plan.shouldPrune === true && plan.selected.length >= 2,
    `planPruneBatch selects ${plan.selected.length} candidates cleanly without @resido/dsh`);

  const deferredPlan = planPruneBatch(sel, {
    triggerNoiseTokens: 3000,
    kvGateEnabled: true,
    cacheHitRatio: 0.90,
    pressureRatio: 0.15,
    contextWindow: 200000,
  });
  ok(deferredPlan.shouldPrune === false && deferredPlan.reason === "kv-prefix-deferred",
    "planPruneBatch defers low-waterline warm-KV pruning");

  const planDoc = "# Architecture Plan\n## Phase 1\n- [x] Done item\n- [ ] Open item A\n- [ ] Open item B\n" + "Background note line.\n".repeat(400);
  const outlined = summarizePlanArtifactContent(planDoc, 10, { thresholdTokens: 400, planArtifactMaxTokens: 300 }, { filePath: "plan.md" });
  ok(outlined && outlined.strategy === "plan-outline" && outlined.content.includes("Open item A"),
    "summarizePlanArtifactContent preserves unchecked checklist items under token budget");
}

console.log("\n[2] Wave 2.1 Core fixes (port conflicts, execution folded counts, AI SDK v6 inclusive usage)");
{
  // IPv4 / FQDN / version :port must NOT be stripped as line numbers
  const ipConf = detectMemoryConflict(
    "Metrics listener binds on 127.0.0.1:8080",
    "Metrics listener binds on 127.0.0.1:9090",
    { slotA: "decision", slotB: "decision" },
  );
  ok(ipConf.conflict === true && ipConf.reason === "value-mismatch",
    "detectMemoryConflict detects IPv4 :port conflict (127.0.0.1:8080 vs :9090)");

  const fqdnConf = detectMemoryConflict(
    "Redis cluster endpoint is redis.internal.svc:6379",
    "Redis cluster endpoint is redis.internal.svc:6380",
    { slotA: "decision", slotB: "decision" },
  );
  ok(fqdnConf.conflict === true && fqdnConf.reason === "value-mismatch",
    "detectMemoryConflict detects FQDN :port conflict (redis.internal.svc:6379 vs :6380)");

  const lineNoConf = detectMemoryConflict(
    "Checked retry logic in packages/core/src/store.js:120 on 2026-12-20",
    "Checked retry logic in packages/core/src/store.js:145 on 2026-12-21",
    { slotA: "decision", slotB: "decision" },
  );
  ok(lineNoConf.conflict === false,
    "detectMemoryConflict still ignores .js:line and ISO dates");

  // Execution state folded in_progress/blocked must NOT double-count into pending
  const wsFolded = [
    "〔当前执行计划〕",
    "- 进度：已完成 2/8 项（进行中 3 / 阻塞 2 / 待办 1 · 来源: todo_write）",
    "- [进行中] Task A",
    "- [进行中] Task B",
    "- [阻塞] Task C",
    "- … 另有 3 项未完成（详见原会话计划记录）",
  ].join("\n");
  const st = extractExecutionStateFromWorkingSet(wsFolded);
  ok(st.counts.total === 8 && st.counts.inProgress === 3 && st.counts.blocked === 2
     && st.counts.pending === 1 && st.counts.completed === 2 && st.counts.remaining === 6,
    `execution.js does not double-count folded in_progress/blocked into pending (${JSON.stringify(st.counts)})`);

  // Vercel AI SDK v6 inputTokenDetails (inclusive) must NOT be double-counted when totalTokens is omitted
  const v6Usage = {
    inputTokens: 10000,
    outputTokens: 200,
    inputTokenDetails: { noCacheTokens: 3000, cacheReadTokens: 7000, cacheWriteTokens: 0 },
  };
  const su = extractStreamUsage({ usage: v6Usage });
  const eu = extractEventUsage({ type: "assistant/message", data: { usage: v6Usage } });
  ok(su && su.inputTokens === 10000 && su.cachedInputTokens === 7000,
    `extractStreamUsage preserves Vercel AI SDK v6 inclusive inputTokens=${su?.inputTokens}`);
  ok(eu && eu.promptTokens === 10000 && eu.cacheHitRatio === 0.7,
    `extractEventUsage preserves Vercel AI SDK v6 inclusive promptTokens=${eu?.promptTokens}, hit=${eu?.cacheHitRatio}`);

  // Wave 3.1: pressureRatio: null MUST NOT be coerced to 0 (<25% low-waterline hold)
  const bigSel = {
    candidates: [
      { seq: 2, nodeIdx: 1, toolClass: TOOL_CLASS.BULK, savedTok: 22000, stepAge: 6, pruned: { strategy: "head-tail" } },
      { seq: 4, nodeIdx: 3, toolClass: TOOL_CLASS.BULK, savedTok: 22000, stepAge: 4, pruned: { strategy: "head-tail" } },
    ],
    reclaimableTokens: 44000,
    surfaceTokens: 50000,
    suffixFrom: [50000, 48000, 26000, 24000],
    protectedPlanCount: 0,
    supersededCount: 0,
    planArtifactCount: 0,
  };
  const nullPrPlan = planPruneBatch(bigSel, { cacheHitRatio: 0.85, pressureRatio: null, contextWindow: 128000 });
  ok(nullPrPlan.shouldPrune === true && nullPrPlan.selected.length === 2,
    `planPruneBatch does not misread pressureRatio:null as 0% low-waterline (shouldPrune=${nullPrPlan.shouldPrune}, reason=${nullPrPlan.reason})`);

  // Wave 3.1: Windows backslash path in summarizePlanArtifactContent + NaN keepRecentToolResults guard
  const winPlan = summarizePlanArtifactContent(
    "# Plan\n- [ ] Ship v0.5\n" + "Background line.\n".repeat(350),
    12,
    { thresholdTokens: 400, planArtifactMaxTokens: 300 },
    { filePath: "C:\\Users\\dev\\repo\\docs\\plan.md" },
  );
  ok(winPlan && winPlan.content.includes("(plan.md)") && !winPlan.content.includes("C:\\Users"),
    "summarizePlanArtifactContent normalizes Windows backslash paths to basename");
  const nanKeepSel = selectPrunableToolResults({ surface: { nodes: [] }, eventAt: () => undefined }, { keepRecentToolResults: Number.NaN });
  ok(Array.isArray(nanKeepSel.candidates) && nanKeepSel.candidates.length === 0,
    "selectPrunableToolResults handles NaN keepRecentToolResults safely");
}

console.log(`\nsmoke_core_pruner: ${passed} passed, 0 failed`);
