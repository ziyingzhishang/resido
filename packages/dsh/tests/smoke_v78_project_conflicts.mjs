/**
 * smoke_v78_project_conflicts.mjs — Stage 3.1 Regression Suite:
 * Cross-session project-level memory conflict detection (strictly read-only hints, zero silent overwrites).
 *
 * Verifies:
 *   1. Value/port/version conflicts (9090 vs 8443, TLSv1.2 vs TLSv1.3, 5000ms vs 2500ms)
 *   2. Polarity conflicts (allow vs prohibit on shared subject)
 *   3. Explicit replacement & tech-stack divergence (Redis vs SQLite WAL, RabbitMQ vs NATS)
 *   4. Strict anti-false-positive guardrails (unrelated parallel constraints & exact duplicates => 0 false alarms)
 *   5. Strict project_key workspace isolation (0% cross-project conflict leakage)
 *   6. Non-destructive invariant (neither findProjectMemoryConflicts nor listProjectConflicts mutates DB)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, detectMemoryConflict } from "../../core/src/store.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

console.log("\n[1] Pure detectMemoryConflict unit checks (value, polarity, replacement, divergence, FPR=0%)");
{
  const cPort = detectMemoryConflict(
    "Internal metrics listener port is 9090",
    "Internal metrics listener port is 8443",
    { slotA: "decision", slotB: "decision" },
  );
  ok(cPort.conflict && cPort.reason === "value-mismatch" && cPort.confidence >= 0.75,
    `port value mismatch detected (${cPort.reason}, conf=${cPort.confidence})`);

  const cTls = detectMemoryConflict(
    "Minimum TLS version for ingress is TLSv1.2",
    "Minimum TLS version for ingress is TLSv1.3",
    { slotA: "constraint", slotB: "constraint" },
  );
  ok(cTls.conflict && cTls.reason === "value-mismatch",
    `TLS version mismatch detected (${cTls.details})`);

  const cPol = detectMemoryConflict(
    "生产主线程允许调用 execFileSync 同步脚本",
    "生产主线程严禁调用 execFileSync 同步脚本",
    { slotA: "constraint", slotB: "constraint" },
  );
  ok(cPol.conflict && cPol.reason === "polarity-mismatch",
    `opposite polarity detected (${cPol.reason}, conf=${cPol.confidence})`);

  const cRep = detectMemoryConflict(
    "Cache layer uses Redis cluster on port 6379 for session storage",
    "Cache layer uses SQLite WAL instead of Redis for session storage",
    { slotA: "decision", slotB: "decision" },
  );
  ok(cRep.conflict && (cRep.reason === "explicit-replacement" || cRep.reason === "subject-divergence"),
    `explicit replacement detected (${cRep.reason}, conf=${cRep.confidence})`);

  const cDiv = detectMemoryConflict(
    "Background job queue broker uses RabbitMQ for async workers",
    "Background job queue broker uses NATS JetStream for async workers",
    { slotA: "decision", slotB: "decision" },
  );
  ok(cDiv.conflict && cDiv.reason === "subject-divergence",
    `tech-stack divergence detected (${cDiv.reason}, ${cDiv.details})`);

  // Anti-false-positive checks
  const fpUnrelated = detectMemoryConflict(
    "All HTTP retries must cap exponential backoff at 2500ms with idempotency keys",
    "Never commit .env secret credentials to public git repositories",
    { slotA: "constraint", slotB: "constraint" },
  );
  ok(fpUnrelated.conflict === false, "unrelated parallel constraints produce 0 false conflict");

  const fpExact = detectMemoryConflict(
    "Production main thread must never call execFileSync",
    "Production main thread must never call execFileSync",
    { slotA: "constraint", slotB: "constraint" },
  );
  ok(fpExact.conflict === false, "exact duplicate text is not flagged as conflict");

  const fpDifferentSlots = detectMemoryConflict(
    "Upgrade metrics port from 9090 to 8443",
    "Verified metrics port 8443 responds on staging",
    { slotA: "goal", slotB: "progress" },
  );
  ok(fpDifferentSlots.conflict === false, "different non-conflicting slots (goal vs progress) produce 0 false conflict");
}

console.log("\n[2] Store-level cross-session project isolation & non-destructive conflict discovery");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v78-"));
try {
  const store = openStore(tmpDir, { dbPath: path.join(tmpDir, "resido.db"), autoMigrate: false });
  const projAlpha = path.join(tmpDir, "alpha");
  const projBeta = path.join(tmpDir, "beta");

  const mAlphaOld = store.createMemory({
    sessionId: "ses-alpha-1",
    scope: "project",
    projectKey: projAlpha,
    slot: "decision",
    content: "Cache layer uses Redis cluster on port 6379 for session storage",
  });
  const mBeta = store.createMemory({
    sessionId: "ses-beta-1",
    scope: "project",
    projectKey: projBeta,
    slot: "decision",
    content: "Cache layer uses Redis cluster on port 6379 for session storage",
  });
  const mAlphaNew = store.createMemory({
    sessionId: "ses-alpha-2",
    scope: "project",
    projectKey: projAlpha,
    slot: "decision",
    content: "Cache layer uses SQLite WAL instead of Redis for session storage",
  });

  const alphaHits = store.findProjectMemoryConflicts(mAlphaNew, { projectKey: projAlpha, excludeId: mAlphaNew.id });
  ok(alphaHits.length === 1 && alphaHits[0].id === mAlphaOld.id,
    `findProjectMemoryConflicts locates cross-session conflict in Project Alpha (${alphaHits[0]?.reason})`);

  const betaHits = store.findProjectMemoryConflicts(
    { slot: "decision", content: "Cache layer uses Memcached instead of Redis" },
    { projectKey: projBeta },
  );
  ok(betaHits.length === 1 && betaHits[0].id === mBeta.id && !betaHits.some((h) => h.id === mAlphaOld.id),
    "strict project_key isolation: Project Beta sees only Project Beta memories (0% cross-project leakage)");

  const listAlpha = store.listProjectConflicts({ projectKey: projAlpha });
  ok(listAlpha.length === 1 && listAlpha[0].older.id === mAlphaOld.id && listAlpha[0].newer.id === mAlphaNew.id,
    "listProjectConflicts reports active cross-session conflict pair with older/newer ordering");

  // Non-destructive invariant: both memories remain untouched & active until explicit supersedeMemory
  ok(store.getMemory(mAlphaOld.id).status === "active" && store.getMemory(mAlphaNew.id).status === "active",
    "non-destructive invariant: conflict detection never silently archives or overwrites existing memories");

  // Once explicitly superseded, conflict disappears cleanly
  store.supersedeMemory(mAlphaOld.id, {
    sessionId: "ses-alpha-2",
    projectKey: projAlpha,
    slot: "decision",
    content: "Cache layer uses SQLite WAL instead of Redis for session storage (superseded)",
  });
  store.updateMemory(mAlphaNew.id, { status: "archived" });
  const afterResolve = store.listProjectConflicts({ projectKey: projAlpha });
  ok(afterResolve.length === 0, "after explicit supersession, projectConflicts clears to 0");

  store.close();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v78_project_conflicts: ${passed} passed, 0 failed`);
