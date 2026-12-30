/**
 * @resido/core/doctor — Unified read-only health diagnostic across Core / MCP / Claude Code.
 *
 * Cold-start contract: NEVER creates or writes to a missing SQLite database.
 * Never exposes API key secrets (only presence boolean + env variable name).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectLegacyConfigFiles, readConfigSection } from "./config.js";
import { DEFAULT_EMBEDDING_CONFIG } from "./embedding_http.js";

function fileSizeSafe(p) {
  try {
    return fs.existsSync(p) ? (Number(fs.statSync(p).size) || 0) : 0;
  } catch (_err) {
    void _err;
    return 0;
  }
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Run a read-only doctor check against a SQLite store (or dbPath).
 * Pass `opts.store` (already opened read-only) or `opts.openStoreFn` + `opts.dbPath`.
 */
export function runStoreDoctor(opts = {}) {
  const dbPath = String(opts.dbPath || (opts.store && opts.store.dbPath) || "");
  const isMemory = dbPath === ":memory:";
  const dataRoot = opts.dataRoot
    ? String(opts.dataRoot)
    : (dbPath && !isMemory ? path.dirname(path.resolve(dbPath)) : os.tmpdir());
  const projectKey = opts.projectKey ? String(opts.projectKey).trim() : null;
  const legacyConfigFiles = detectLegacyConfigFiles(null, { dataRoot });

  let embRaw = null;
  try {
    const sec = readConfigSection(null, "embedding", [], { dataRoot });
    const raw = (sec && sec.raw && typeof sec.raw === "object") ? sec.raw : {};
    embRaw = { ...DEFAULT_EMBEDDING_CONFIG, ...raw };
  } catch (_err) {
    void _err;
    embRaw = { ...DEFAULT_EMBEDDING_CONFIG };
  }
  const envName = String((embRaw && embRaw.apiKeyEnv) || "RESIDO_EMBEDDING_API_KEY");
  const embedding = {
    enabled: Boolean(embRaw && embRaw.enabled),
    baseUrl: String((embRaw && embRaw.baseUrl) || ""),
    model: String((embRaw && embRaw.model) || ""),
    apiKeyEnv: envName,
    apiKeyPresent: Boolean(typeof process !== "undefined" && process.env && process.env[envName]),
    timeoutMs: Number((embRaw && embRaw.timeoutMs) || 2500),
    cacheEnabled: embRaw ? embRaw.cacheEnabled !== false : true,
  };

  if (!opts.store && !isMemory && (!dbPath || !fs.existsSync(dbPath))) {
    return {
      ok: true,
      exists: false,
      status: "not-initialized",
      dbPath,
      dataRoot,
      integrity: { ok: true, result: "no-database" },
      storage: { dbBytes: 0, walBytes: 0, walRatio: 0, schemaVersion: 0, autoVacuum: 0, freelistCount: 0 },
      entities: { active: 0, archived: 0, reclaimable: 0, total: 0, archivedRatio: 0 },
      hygiene: { totalIssues: 0, byCategory: {} },
      legacyConfigs: { count: legacyConfigFiles.length, files: legacyConfigFiles },
      embedding,
      recallChannels: [],
      warnings: legacyConfigFiles.length > 0 ? [`${legacyConfigFiles.length} legacy config file(s) detected`] : [],
      summary: `No Resido database found at ${dbPath || "(unset)"}.`,
    };
  }

  let ownStore = null;
  const store = opts.store || (typeof opts.openStoreFn === "function"
    ? (ownStore = opts.openStoreFn(dbPath, dataRoot))
    : null);
  if (!store) {
    return {
      ok: false,
      exists: false,
      status: "error",
      dbPath,
      dataRoot,
      warnings: ["No store opener provided"],
      summary: "Unable to open Resido store in read-only mode.",
    };
  }

  try {
    const dbStats = typeof store.stats === "function" ? store.stats() : {};
    const dbBytes = isMemory ? 0 : (Number(dbStats.dbBytes) || fileSizeSafe(dbPath));
    const walBytes = isMemory ? 0 : fileSizeSafe(`${dbPath}-wal`);
    const walRatio = dbBytes > 0 ? Number((walBytes / dbBytes).toFixed(4)) : 0;

    let integrity = { ok: true, result: "skipped" };
    if (typeof store.quickCheck === "function") {
      integrity = store.quickCheck();
    }

    const activeEnt = Number(dbStats.memoryEntitiesActive) || 0;
    const archivedEnt = Number(dbStats.memoryEntitiesArchived) || 0;
    const reclaimableEnt = Number(dbStats.memoryEntitiesReclaimable) || 0;
    const totalEnt = activeEnt + archivedEnt;
    const archivedRatio = totalEnt > 0 ? Number((archivedEnt / totalEnt).toFixed(4)) : 0;

    const hygieneDiag = typeof store.diagnoseMemoryHygiene === "function"
      ? store.diagnoseMemoryHygiene({ projectKey, summaryOnly: true })
      : { totalIssues: 0, byCategory: {} };

    const recallChannels = typeof store.getRecallChannelSummary === "function"
      ? store.getRecallChannelSummary({ sinceMs: Date.now() - 7 * 24 * 3600 * 1000 })
      : [];

    const warnings = [];
    if (!integrity.ok) warnings.push(`SQLite integrity check failed: ${integrity.result}`);
    if (walBytes > 2 * 1024 * 1024 && walRatio > 0.5) warnings.push(`WAL size is elevated (${fmtBytes(walBytes)}, ${(walRatio * 100).toFixed(1)}% of DB)`);
    if ((totalEnt >= 100 && archivedRatio > 0.7 && reclaimableEnt >= Math.max(50, Math.round(archivedEnt * 0.15))) || reclaimableEnt >= 500) {
      warnings.push(`Archived entity index ratio is high (${(archivedRatio * 100).toFixed(1)}%, ${reclaimableEnt} reclaimable) — run retention/entity GC`);
    }
    if ((Number(hygieneDiag.totalIssues) || 0) > 0) warnings.push(`${hygieneDiag.totalIssues} memory hygiene issue(s) pending — run 'hygiene' to preview`);
    if (legacyConfigFiles.length > 0) warnings.push(`${legacyConfigFiles.length} legacy config file(s) detected — run 'migrate-config --apply'`);
    if (embedding.enabled && !embedding.baseUrl) warnings.push("Embedding is enabled but baseUrl is empty");

    const status = !integrity.ok ? "error" : (warnings.length > 0 ? "warn" : "healthy");
    return {
      ok: integrity.ok,
      exists: true,
      status,
      dbPath,
      dataRoot,
      integrity,
      storage: {
        dbBytes,
        walBytes,
        walRatio,
        schemaVersion: Number(dbStats.schemaVersion) || 0,
        autoVacuum: Number(dbStats.autoVacuum) || 0,
        freelistCount: Number(dbStats.freelistCount) || 0,
      },
      entities: { active: activeEnt, archived: archivedEnt, reclaimable: reclaimableEnt, total: totalEnt, archivedRatio },
      hygiene: {
        totalIssues: Number(hygieneDiag.totalIssues) || 0,
        byCategory: hygieneDiag.byCategory || {},
      },
      legacyConfigs: { count: legacyConfigFiles.length, files: legacyConfigFiles },
      embedding,
      recallChannels,
      warnings,
      summary: `Resido doctor: ${status} (schema v${Number(dbStats.schemaVersion) || 0}, integrity=${integrity.result}, warnings=${warnings.length})`,
    };
  } finally {
    if (ownStore) {
      try { ownStore.close(); } catch (_err) { void _err; }
    }
  }
}

/** Format a `runStoreDoctor` report as concise terminal text. */
export function formatDoctorTerminal(report) {
  if (!report) return "[resido doctor] Empty report\n";
  if (!report.exists) {
    const lines = [`=== Resido Doctor (${report.status}) ===`, report.summary];
    for (const w of (report.warnings || [])) lines.push(`  ! ${w}`);
    return lines.join("\n") + "\n";
  }
  const { storage, entities, hygiene, legacyConfigs, embedding, recallChannels, warnings } = report;
  const chText = Array.isArray(recallChannels) && recallChannels.length
    ? recallChannels.map((c) => `${c.key}:${c.count}`).join(", ")
    : "(none in 7d)";
  const lines = [
    `=== Resido Doctor (${report.status.toUpperCase()}) ===`,
    `DB:        ${report.dbPath} (${fmtBytes(storage.dbBytes)}, WAL=${fmtBytes(storage.walBytes)} / ${(storage.walRatio * 100).toFixed(1)}%, Schema v${storage.schemaVersion})`,
    `Integrity: ${report.integrity && report.integrity.result} (auto_vacuum=${storage.autoVacuum}, freelist=${storage.freelistCount})`,
    `Entities:  active=${entities.active} | archived=${entities.archived} (${(entities.archivedRatio * 100).toFixed(1)}% archived)`,
    `Hygiene:   ${hygiene.totalIssues} issue(s) pending`,
    `Legacy:    ${legacyConfigs.count} flat config file(s)`,
    `Embedding: ${embedding.enabled ? `enabled (${embedding.model} @ ${embedding.baseUrl || "unset"}, keyEnv=${embedding.apiKeyEnv}:${embedding.apiKeyPresent ? "set" : "missing"})` : "disabled"}`,
    `Recall 7d: ${chText}`,
  ];
  if (Array.isArray(warnings) && warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of warnings) lines.push(`  - ${w}`);
  }
  return lines.join("\n") + "\n";
}

export default {
  runStoreDoctor,
  formatDoctorTerminal,
};
