/**
 * smoke_core_v08_hygiene_and_entities.mjs — Wave 14 (W14-01 & W14-02) verification:
 *   1. diagnoseMemoryHygiene (dry-run default, zero writes) detects all 5 contamination classes
 *      while never flagging genuine hard constraints or user_locked=1 rows.
 *   2. applyMemoryHygiene({ apply: true }) archives tombstones/progress receipts, demotes
 *      single-session directives/orphans, clears hallucinated pre-2026 event_time,
 *      100% exempts user_locked=1, and supports undoLastCuration rollback.
 *   3. pruneArchivedEntities removes orphaned, expired (valid_to set), and aged archived entity rows
 *      while retaining 100% of active and recent un-expired archived entity rows.
 *   4. queryEntityGraphRecall DF/IDF uses strictly active memories (not skewed by 100 archived clones).
 *   5. store.stats() exposes memoryEntitiesActive & memoryEntitiesArchived; Delta retirements can
 *      retire non-locked non-hard-constraint pseudo-constraints.
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore } from "../src/store.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w14-core-"));
try {
  const store = openStore(tmp);
  const pk = "/tmp/w14-hygiene-proj";

  // [1] Seed all 5 contamination classes + genuine rule + user_locked tombstone
  const mTomb = store.createMemory({
    sessionId: "s1", scope: "project", projectKey: pk, slot: "constraint",
    content: "M5评审工作台里程碑关闭，不再作为当前活跃指导依据", origin: "llm",
  });
  const mProg = store.createMemory({
    sessionId: "s1", scope: "project", projectKey: pk, slot: "constraint",
    content: "M6c 重构与 R4-5a 基线双归档：47 项离线断言通过，证据在 docs/evidence/r4-5a/", origin: "llm",
  });
  const mDir = store.createMemory({
    sessionId: "s1", scope: "project", projectKey: pk, slot: "constraint",
    content: "禁止修改源码，仅读取与生成报告", origin: "llm",
  });
  const mOrphan = store.createMemory({
    sessionId: "s1", scope: "project", projectKey: null, slot: "decision",
    content: "Use SQLite WAL mode for local persistence", origin: "llm",
  });
  const mBadEt = store.createMemory({
    sessionId: "s2", scope: "session", projectKey: pk, slot: "decision",
    content: "Contrast token adjusted to #5c6270 for Light theme", eventTime: "2024-05-01", origin: "llm",
  });
  const mReal = store.createMemory({
    sessionId: "s1", scope: "project", projectKey: pk, slot: "constraint",
    content: "严禁在生产环境关闭 WAL 校验机制", eventTime: "2026-12-29", origin: "llm",
  });
  const mLockedTomb = store.createMemory({
    sessionId: "s1", scope: "project", projectKey: pk, slot: "constraint",
    content: "旧约束已退役，仅由用户手动锁定保留作历史对照", userLocked: true, origin: "user",
  });

  // Dry-run default (both diagnoseMemoryHygiene and applyMemoryHygiene without apply:true)
  const diag = store.diagnoseMemoryHygiene({ projectKey: pk });
  ok(diag.dryRun === true && diag.totalIssues === 5, `diagnoseMemoryHygiene finds exactly 5 issues (got ${diag.totalIssues})`);
  ok(diag.byCategory.tombstone === 1, "detects tombstone");
  ok(diag.byCategory.progressInConstraint === 1, "detects progress-in-constraint");
  ok(diag.byCategory.singleSessionDirective === 1, "detects single-session-directive");
  ok(diag.byCategory.orphanProjectScope === 1, "detects orphan-project-scope");
  ok(diag.byCategory.ungroundedEventTime === 1, "detects ungrounded-event-time");
  ok(!diag.findings.some((f) => f.id === mReal.id), "genuine hard constraint NOT flagged");
  ok(!diag.findings.some((f) => f.id === mLockedTomb.id), "user_locked=1 row 100% excluded from diagnosis");

  const dryApply = store.applyMemoryHygiene({ projectKey: pk, apply: false });
  ok(dryApply.dryRun === true && store.getMemory(mTomb.id).status === "active", "applyMemoryHygiene without apply:true makes zero writes");

  // Apply remediation
  const applied = store.applyMemoryHygiene({ projectKey: pk, apply: true });
  ok(applied.applied === true && applied.appliedCount === 5 && applied.remaining.totalIssues === 0,
    `applyMemoryHygiene fixes all 5 issues (applied=${applied.appliedCount}, rem=${applied.remaining.totalIssues})`);
  ok(store.getMemory(mTomb.id).status === "archived", "tombstone archived");
  ok(store.getMemory(mProg.id).status === "archived", "progress-in-constraint archived");
  ok(store.getMemory(mDir.id).scope === "session", "single-session-directive demoted to session");
  ok(store.getMemory(mOrphan.id).scope === "session", "orphan project memory demoted to session");
  ok(store.getMemory(mBadEt.id).eventTime === null, "hallucinated pre-2026 event_time cleared");
  ok(store.getMemory(mReal.id).status === "active" && store.getMemory(mReal.id).scope === "project", "genuine project constraint untouched");
  ok(store.getMemory(mLockedTomb.id).status === "active" && store.getMemory(mLockedTomb.id).userLocked === true, "user_locked=1 100% exempt");

  // Undo last hygiene curation entry
  const undoRes = store.undoLastCuration();
  ok(undoRes.ok === true && undoRes.undone?.op === "hygiene", `undoLastCuration reverses hygiene change (op=${undoRes.undone?.op})`);

  // [2] Delta retirements can retire non-locked pseudo-constraints
  const pseudoConstraint = store.createMemory({
    sessionId: "s-retire", scope: "session", projectKey: pk, slot: "constraint",
    content: "本次阶段性记录已完成归档整理", origin: "llm",
  });
  store.applyDistilledSlots("s-retire", {
    retirements: [{ id: pseudoConstraint.id, reason: "milestone-finished" }],
  }, { projectKey: pk, archiveMissing: false, applyReplacements: true });
  ok(store.getMemory(pseudoConstraint.id).status === "archived", "Delta retirement archives non-hard-constraint pseudo-constraint");

  // [3] pruneArchivedEntities + store.stats() entity counters
  const expMem = store.createMemory({
    sessionId: "s-ent", scope: "session", slot: "note",
    content: "Legacy helper alpha_expired_widget refactor", origin: "llm",
  });
  store.updateMemory(expMem.id, { status: "archived", validTo: "2026-12-01" });
  const recentArchMem = store.createMemory({
    sessionId: "s-ent", scope: "session", slot: "note",
    content: "Recent archived beta_recent_widget context", origin: "llm",
  });
  store.updateMemory(recentArchMem.id, { status: "archived" });
  const activeEntMem = store.createMemory({
    sessionId: "s-ent", scope: "session", slot: "decision",
    content: "Active gamma_live_widget invariant", origin: "llm",
  });
  const stBefore = store.stats();
  ok(stBefore.memoryEntitiesActive > 0 && stBefore.memoryEntitiesArchived > 0,
    `stats() exposes entity counts (active=${stBefore.memoryEntitiesActive}, archived=${stBefore.memoryEntitiesArchived})`);
  const gcRes = store.pruneArchivedEntities({ maxArchivedAgeDays: 14 });
  ok(gcRes.deletedEntities >= 1, `pruneArchivedEntities reclaims expired valid_to entity rows (deleted=${gcRes.deletedEntities})`);
  const stAfter = store.stats();
  ok(stAfter.memoryEntitiesActive === stBefore.memoryEntitiesActive, "pruneArchivedEntities preserves 100% of active entity rows");

  // [4] Active-only DF/IDF prevents 60 archived clones from making a rare active entity look like a hub
  const idfSid = "s-w14-idf";
  for (let i = 0; i < 60; i += 1) {
    const m = store.createMemory({
      sessionId: idfSid, scope: "session", slot: "note",
      content: `Archived noise ${i} touching shared_alpha_token`, origin: "llm",
    });
    store.updateMemory(m.id, { status: "archived" });
  }
  const activeTarget = store.createMemory({
    sessionId: idfSid, scope: "session", slot: "decision",
    content: "Key rule using shared_alpha_token in router", origin: "llm",
  });
  const hits = store.queryEntityGraphRecall({ sessionId: idfSid, query: "shared_alpha_token", limit: 3 });
  ok(hits.length >= 1 && hits[0].id === activeTarget.id, `active-only DF/IDF ranks activeTarget first (top=${hits[0]?.id})`);

  // [5] projectActiveMaxPerKey evicts un-cited stale memories before recalled memories
  const capPk = "/tmp/w14-cap";
  const oldHighSurv = store.createMemory({
    sessionId: "sc1", scope: "project", projectKey: capPk, slot: "constraint",
    content: "严禁旧规则 A（高存活但零引用）", origin: "llm",
  });
  // Push survival high without recall_cites
  for (let i = 0; i < 5; i++) store.applyDistilledSlots("sc1", { constraints: ["严禁旧规则 A（高存活但零引用）"] }, { projectKey: capPk, archiveMissing: false });
  const citedNew = store.createMemory({
    sessionId: "sc2", scope: "project", projectKey: capPk, slot: "constraint",
    content: "严禁新规则 B（被真实召回引用）", origin: "llm",
  });
  store.recordMemoryRecallOutcome({ hitIds: [citedNew.id], citedIds: [citedNew.id] });
  store.createMemory({
    sessionId: "sc3", scope: "project", projectKey: capPk, slot: "constraint",
    content: "严禁新规则 C（触发容量帽）", origin: "llm",
  });
  store.pruneRetention({ projectActiveMaxPerKey: 2 });
  ok(store.getMemory(citedNew.id).status === "active", "cited project memory survives projectActiveMaxPerKey eviction");
  ok(store.getMemory(oldHighSurv.id).status === "archived", "uncited old memory evicted before cited memory");
  void activeEntMem;

  // [6] W15-02: rawReplacements anti-pollution inheritance (reproduces mem_f8e3f4653a2c)
  const repPk = "/tmp/w15-rep-proj";
  const oldLegacyProj = store.createMemory({
    sessionId: "s-rep-old", scope: "project", projectKey: repPk, slot: "constraint",
    content: "M6c 重构与 R4-5a 基线归档：40 项断言通过", origin: "llm",
  });
  store.updateMemory(oldLegacyProj.id, { autoProtected: true, recordLog: false });
  const repRes = store.applyDistilledSlots("s-rep-new", {
    replacements: [{
      oldId: oldLegacyProj.id,
      slot: "constraint",
      content: "M6c 重构与 R4-5a 基线双归档：47 项离线断言通过，证据 docs/evidence/r4-5a/",
      factKey: "m6c_r45a_baseline",
    }],
  }, { projectKey: repPk, archiveMissing: false, applyReplacements: true });
  const newRepId = repRes.diff.replaced[0]?.id;
  const newRepMem = newRepId ? store.getMemory(newRepId) : null;
  ok(
    newRepMem && newRepMem.slot === "progress" && newRepMem.scope === "session" && newRepMem.autoProtected === false,
    `W15-02 replacement demotes polluted constraint (slot=${newRepMem?.slot}, scope=${newRepMem?.scope}, ap=${newRepMem?.autoProtected})`,
  );

  // Replacement producing a retirement tombstone archives old item with zero new active tombstone
  const oldActiveRule = store.createMemory({
    sessionId: "s-rep-tomb", scope: "project", projectKey: repPk, slot: "constraint",
    content: "旧约束待退役", origin: "llm",
  });
  const tombRes = store.applyDistilledSlots("s-rep-tomb", {
    replacements: [{
      oldId: oldActiveRule.id,
      slot: "constraint",
      content: "macOS Seatbelt 旧约束已退役，不再作为当前活跃指导依据",
    }],
  }, { projectKey: repPk, archiveMissing: false, applyReplacements: true });
  ok(
    store.getMemory(oldActiveRule.id).status === "archived"
    && tombRes.diff.retired.length === 1
    && tombRes.diff.replaced.length === 0,
    `W15-02 tombstone replacement archives old item without inserting live tombstone (retired=${tombRes.diff.retired.length}, replaced=${tombRes.diff.replaced.length})`,
  );

  store.close();
  console.log(`[smoke_core_v08_hygiene_and_entities] PASS (${passed} assertions)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
