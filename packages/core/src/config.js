/**
 * @resido/core/config — Unified Configuration Registry, Bounds SSOT & Hot-Path File Primitives.
 *
 * Centralizes:
 *   1. `SETTINGS_BOUNDS`: single source of truth for all 27 UI/API clamping bounds.
 *   2. Shared hot-path primitives: `statSig`, `atomicWriteFileSync`, `readCachedText`,
 *      `readCachedJson`, `boundMap`, `boundSet`.
 *   3. Unified `settings.json` (`schemaVersion: 1`) read/write with backward-compatible
 *      legacy flat-file bridge.
 *
 * ── Legacy Flat Config File Deprecation & Sunset Policy ─────────────────────────────
 *   Phase 1 (v0.5.x — Completed):
 *     - Dual-read precedence:
 *         env vars > legacy file (ONLY when exists AND mtimeNs > settings.json.mtimeNs)
 *         > settings.json[section] > legacy file > DEFAULT_*_CONFIG
 *     - Write order (unless `RESIDO_LEGACY_CONFIG_MIRROR=0`):
 *         1) atomically write legacy mirror file FIRST (for older external tools/scripts),
 *         2) atomically write `settings.json` LAST so `settings.json.mtimeNs >= legacy.mtimeNs`.
 *   Phase 2 (v0.6.0 — Current, ≥90-day deprecation window):
 *     - Default `RESIDO_LEGACY_CONFIG_MIRROR=0` so writes target `settings.json` only
 *       (explicit `RESIDO_LEGACY_CONFIG_MIRROR=1` re-enables mirroring).
 *     - Surface non-blocking deprecation warning in `resido-mcp inspect` & DSH Settings UI
 *       whenever `detectLegacyConfigFiles(bridgeDir)` is non-empty.
 *     - Provide one-click & CLI `migrateLegacyConfigs(bridgeDir, { archive: true })` moving
 *       legacy files into `<dataRoot>/.legacy-config-backup/`.
 *   Phase 3 (v1.0.0 — Full removal):
 *     - Run one final automatic startup migration into `settings.json` + `.legacy-config-backup/`.
 *     - Remove readers for all 11 legacy policy files listed in `LEGACY_POLICY_FILES`.
 *     - Runtime state/liveness files (`plugin_gate`, `distill_status.json`, `.auto-prune.json`)
 *       are intentionally NOT part of `settings.json` and stay separate.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "./paths.js";

export const SETTINGS_FILE = "settings.json";
export const SETTINGS_SCHEMA_VERSION = 1;

export const LEGACY_POLICY_FILES = Object.freeze([
  "trigger.json",
  "cadence.json",
  "pruner.json",
  "recall.json",
  "llm_distill.json",
  "storage.json",
  "observe.json",
  "sessions.json",
  "gate_switch",
  "distill_switch",
  "llm_distill_switch",
]);

/** Single source of truth for all 27 UI/API parameter clamping bounds `[min, max]`. */
export const SETTINGS_BOUNDS = Object.freeze({
  cadTurns: Object.freeze([1, 50]),
  snrPct: Object.freeze([5, 90]),
  minNoise: Object.freeze([500, 100000]),
  coldNoise: Object.freeze([500, 100000]),
  maxFold: Object.freeze([2000, 200000]),
  capPct: Object.freeze([15, 85]),
  stormNoise: Object.freeze([3000, 150000]),
  minGapSec: Object.freeze([0, 3600]),
  keepRecentTurns: Object.freeze([1, 6]),
  tailTokenBudget: Object.freeze([0, 150000]),
  maxShadowImages: Object.freeze([1, 32]),
  llmTimeout: Object.freeze([5, 120]),
  llmMaxTok: Object.freeze([400, 4096]),
  pruneKeep: Object.freeze([1, 16]),
  pruneNoise: Object.freeze([2000, 80000]),
  pruneThresh: Object.freeze([400, 15000]),
  waterlineBulkPct: Object.freeze([15, 70]),
  waterlineHighPct: Object.freeze([25, 85]),
  imgKeepRecent: Object.freeze([0, 16]),
  imgMinTokens: Object.freeze([500, 50000]),
  imgMinCount: Object.freeze([1, 32]),
  recMaxItems: Object.freeze([1, 10]),
  recMaxTok: Object.freeze([100, 2000]),
  recMinScore: Object.freeze([10, 90]),
  tailMaxMb: Object.freeze([4, 512]),
  tailMaxPerSess: Object.freeze([1, 20]),
  auditMaxMb: Object.freeze([1, 20]),
  embTimeoutMs: Object.freeze([200, 30000]),
  embMaxBatch: Object.freeze([1, 64]),
});

const _textCache = new Map();
const _jsonCache = new Map();

export function boundMap(map, key, val, cap = 512) {
  if (map.size >= cap && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
  return val;
}

export function boundSet(set, val, cap = 512) {
  if (set.size >= cap && !set.has(val)) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(val);
  return val;
}

function cloneValue(val) {
  if (val === null || typeof val !== "object") return val;
  if (typeof structuredClone === "function") return structuredClone(val);
  return JSON.parse(JSON.stringify(val));
}

function statEntry(p) {
  try {
    const st = fs.statSync(p, { bigint: true });
    return {
      sig: `${st.mtimeNs}:${st.size}:${st.ino}`,
      mtimeNs: BigInt(st.mtimeNs),
    };
  } catch {
    return { sig: "missing", mtimeNs: 0n };
  }
}

export function statSig(p) {
  return statEntry(p).sig;
}

export function statMtimeNs(p) {
  return statEntry(p).mtimeNs;
}

export function atomicWriteFileSync(targetPath, text) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, text, "utf8");
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* cleanup best-effort */ }
    fs.writeFileSync(targetPath, text, "utf8");
    if (!fs.existsSync(targetPath)) throw err;
  }
}

export function readCachedText(p, maxEntries = 128) {
  const { sig } = statEntry(p);
  const hit = _textCache.get(p);
  if (hit && hit.sig === sig) return hit.val;
  let val = null;
  if (sig !== "missing") {
    try { val = fs.readFileSync(p, "utf8"); } catch { val = null; }
  }
  boundMap(_textCache, p, { sig, val }, maxEntries);
  return val;
}

export function readCachedJson(p, maxEntries = 128) {
  const { sig } = statEntry(p);
  const hit = _jsonCache.get(p);
  if (hit && hit.sig === sig) return cloneValue(hit.val);
  let val = null;
  if (sig !== "missing") {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      val = (parsed && typeof parsed === "object") ? parsed : null;
    } catch {
      val = null;
    }
  }
  boundMap(_jsonCache, p, { sig, val }, maxEntries);
  return cloneValue(val);
}

export function clearConfigCaches() {
  _textCache.clear();
  _jsonCache.clear();
}

function resolveConfigRoot(bridgeDir, opts) {
  if (opts && typeof opts.dataRoot === "string" && opts.dataRoot.trim()) {
    return path.resolve(opts.dataRoot.trim());
  }
  if (bridgeDir && typeof bridgeDir === "object" && typeof bridgeDir.dataRoot === "string" && bridgeDir.dataRoot.trim()) {
    return path.resolve(bridgeDir.dataRoot.trim());
  }
  return resolveDataRoot(bridgeDir);
}

export function settingsFilePath(bridgeDir, opts) {
  return path.join(resolveConfigRoot(bridgeDir, opts), SETTINGS_FILE);
}

export function shouldMirrorLegacyConfig(env = process.env) {
  const v = String((env && env.RESIDO_LEGACY_CONFIG_MIRROR) ?? "0").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function readUnifiedSettings(bridgeDir, opts) {
  const p = settingsFilePath(bridgeDir, opts);
  const raw = readCachedJson(p);
  return (raw && typeof raw === "object") ? raw : {};
}

const SECTION_META_KEY = "_sectionMtimeNs";
const RESERVED_SETTINGS_KEYS = new Set(["schemaVersion", "updatedAt", SECTION_META_KEY]);

function readUnifiedWithStat(bridgeDir, opts) {
  const p = settingsFilePath(bridgeDir, opts);
  const entry = statEntry(p);
  if (entry.mtimeNs === 0n) return { path: p, mtimeNs: 0n, data: {} };
  const hit = _jsonCache.get(p);
  if (hit && hit.sig === entry.sig) {
    return { path: p, mtimeNs: entry.mtimeNs, data: (hit.val && typeof hit.val === "object") ? cloneValue(hit.val) : {} };
  }
  let val = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    val = (parsed && typeof parsed === "object") ? parsed : null;
  } catch {
    val = null;
  }
  boundMap(_jsonCache, p, { sig: entry.sig, val }, 128);
  return { path: p, mtimeNs: entry.mtimeNs, data: val ? cloneValue(val) : {} };
}

function parseSectionMtimeBigInt(raw) {
  if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "bigint") return 0n;
  try {
    const n = BigInt(raw);
    return n > 0n ? n : 0n;
  } catch {
    return 0n;
  }
}

/** Return the effective last-write mtimeNs for a specific section in `settings.json` (0n if absent). */
export function readSectionMtimeNs(bridgeDir, section, opts) {
  const { mtimeNs, data } = readUnifiedWithStat(bridgeDir, opts);
  if (mtimeNs === 0n) return 0n;
  if (!Object.prototype.hasOwnProperty.call(data, section) || data[section] === undefined) return 0n;
  const meta = data[SECTION_META_KEY] && typeof data[SECTION_META_KEY] === "object" ? data[SECTION_META_KEY] : null;
  if (meta && Object.prototype.hasOwnProperty.call(meta, section)) {
    const secNs = parseSectionMtimeBigInt(meta[section]);
    if (secNs > 0n) return secNs;
  }
  return mtimeNs;
}

export function writeUnifiedSettings(bridgeDir, patch = {}, opts) {
  const { path: p, mtimeNs: prevMtimeNs, data: cur } = readUnifiedWithStat(bridgeDir, opts);
  const patchObj = (patch && typeof patch === "object") ? cloneValue(patch) : {};
  const prevMeta = (cur[SECTION_META_KEY] && typeof cur[SECTION_META_KEY] === "object")
    ? { ...cur[SECTION_META_KEY] }
    : {};
  const nextMeta = {};
  const patchedKeys = new Set(Object.keys(patchObj));

  // Freeze untouched existing sections at their prior mtimeNs so updating one section
  // never hides a newer external edit to an unrelated legacy flat file.
  for (const k of Object.keys(cur)) {
    if (RESERVED_SETTINGS_KEYS.has(k)) continue;
    if (patchedKeys.has(k)) continue;
    if (Object.prototype.hasOwnProperty.call(prevMeta, k)) {
      const existing = parseSectionMtimeBigInt(prevMeta[k]);
      if (existing > 0n) nextMeta[k] = String(existing);
    } else if (prevMtimeNs > 0n) {
      nextMeta[k] = String(prevMtimeNs);
    }
  }
  // Patched keys omit an explicit entry so they track the new settings.json real mtimeNs.
  const next = {
    ...cur,
    ...patchObj,
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
  };
  if (Object.keys(nextMeta).length > 0) next[SECTION_META_KEY] = nextMeta;
  else delete next[SECTION_META_KEY];

  atomicWriteFileSync(p, JSON.stringify(next, null, 2) + "\n");
  const writtenSig = statEntry(p).sig;
  boundMap(_jsonCache, p, { sig: writtenSig, val: cloneValue(next) }, 128);
  return cloneValue(next);
}

function readLegacySpec(dataRoot, spec) {
  const fp = path.join(dataRoot, spec.file);
  const entry = statEntry(fp);
  if (entry.mtimeNs === 0n) return null;
  if (spec.kind === "text") {
    let rawText = null;
    const hit = _textCache.get(fp);
    if (hit && hit.sig === entry.sig) rawText = hit.val;
    else {
      try { rawText = fs.readFileSync(fp, "utf8"); } catch { rawText = null; }
      boundMap(_textCache, fp, { sig: entry.sig, val: rawText }, 128);
    }
    if (rawText == null) return null;
    const mapped = typeof spec.mapText === "function" ? spec.mapText(rawText.trim()) : rawText.trim();
    if (mapped === undefined || mapped === null) return null;
    return { raw: mapped, source: spec.file, mtimeNs: entry.mtimeNs, fromLegacy: true };
  }
  let parsed = null;
  const hit = _jsonCache.get(fp);
  if (hit && hit.sig === entry.sig) parsed = cloneValue(hit.val);
  else {
    try {
      const j = JSON.parse(fs.readFileSync(fp, "utf8"));
      parsed = (j && typeof j === "object") ? j : null;
    } catch {
      parsed = null;
    }
    boundMap(_jsonCache, fp, { sig: entry.sig, val: cloneValue(parsed) }, 128);
  }
  if (!parsed || typeof parsed !== "object") return null;
  return { raw: parsed, source: spec.file, mtimeNs: entry.mtimeNs, fromLegacy: true };
}

/**
 * Read a policy config section with backward-compatible legacy flat-file bridge.
 *
 * Precedence:
 *   1. Legacy file exists AND `legacy.mtimeNs > sectionMtimeNs` (handles direct test/script edits)
 *   2. `settings.json[section]` when present
 *   3. First existing legacy file in `legacySpecs` order
 *   4. `{ raw: null, source: "default", fromLegacy: false }`
 */
export function readConfigSection(bridgeDir, section, legacySpecs = [], opts) {
  const root = resolveConfigRoot(bridgeDir, opts);
  const { mtimeNs: fileMtimeNs, data: unified } = readUnifiedWithStat(bridgeDir, opts);
  const hasUnifiedSection = fileMtimeNs > 0n
    && Object.prototype.hasOwnProperty.call(unified, section)
    && unified[section] !== undefined;
  let sectionMtimeNs = 0n;
  if (hasUnifiedSection) {
    const meta = unified[SECTION_META_KEY] && typeof unified[SECTION_META_KEY] === "object"
      ? unified[SECTION_META_KEY]
      : null;
    sectionMtimeNs = (meta && Object.prototype.hasOwnProperty.call(meta, section))
      ? (parseSectionMtimeBigInt(meta[section]) || fileMtimeNs)
      : fileMtimeNs;
  }

  let newestNewerLegacy = null;
  let firstLegacy = null;
  for (const spec of legacySpecs) {
    if (!spec || !spec.file) continue;
    const hit = readLegacySpec(root, spec);
    if (!hit) continue;
    if (!firstLegacy) firstLegacy = hit;
    if (sectionMtimeNs > 0n && hit.mtimeNs > sectionMtimeNs) {
      if (!newestNewerLegacy || hit.mtimeNs > newestNewerLegacy.mtimeNs) {
        newestNewerLegacy = hit;
      }
    }
  }

  if (newestNewerLegacy) {
    return { raw: newestNewerLegacy.raw, source: newestNewerLegacy.source, fromLegacy: true };
  }
  if (hasUnifiedSection) {
    return { raw: unified[section], source: SETTINGS_FILE, fromLegacy: false };
  }
  if (firstLegacy) {
    return { raw: firstLegacy.raw, source: firstLegacy.source, fromLegacy: true };
  }
  return { raw: null, source: "default", fromLegacy: false };
}

/**
 * Write a policy config section into unified `settings.json`, optionally mirroring
 * to the legacy flat file FIRST (so `settings.json.mtimeNs >= legacy.mtimeNs`).
 */
export function writeConfigSection(bridgeDir, section, value, opts = {}) {
  const root = resolveConfigRoot(bridgeDir, opts);
  fs.mkdirSync(root, { recursive: true });
  const mirror = opts.mirror !== undefined ? !!opts.mirror : shouldMirrorLegacyConfig();

  if (mirror && opts.legacyFile) {
    const legacyPath = path.join(root, opts.legacyFile);
    const text = opts.legacyText !== undefined
      ? String(opts.legacyText)
      : (JSON.stringify(value, null, 2) + "\n");
    atomicWriteFileSync(legacyPath, text);
    if (opts.legacyKind === "text") {
      boundMap(_textCache, legacyPath, { sig: statEntry(legacyPath).sig, val: text }, 128);
    } else if (value && typeof value === "object") {
      boundMap(_jsonCache, legacyPath, { sig: statEntry(legacyPath).sig, val: cloneValue(value) }, 128);
    }
  }
  if (mirror && Array.isArray(opts.extraLegacyMirrors)) {
    for (const m of opts.extraLegacyMirrors) {
      if (!m || !m.file) continue;
      const fp = path.join(root, m.file);
      const txt = m.text !== undefined ? String(m.text) : (JSON.stringify(m.value, null, 2) + "\n");
      atomicWriteFileSync(fp, txt);
      if (m.kind === "text") boundMap(_textCache, fp, { sig: statEntry(fp).sig, val: txt }, 128);
      else if (m.value && typeof m.value === "object") boundMap(_jsonCache, fp, { sig: statEntry(fp).sig, val: cloneValue(m.value) }, 128);
    }
  }

  return writeUnifiedSettings(bridgeDir, { [section]: value }, { dataRoot: root });
}

/** List legacy flat policy files currently present under `resolveConfigRoot(bridgeDir, opts)`. */
export function detectLegacyConfigFiles(bridgeDir, opts) {
  const root = resolveConfigRoot(bridgeDir, opts);
  const found = [];
  for (const name of LEGACY_POLICY_FILES) {
    if (statMtimeNs(path.join(root, name)) > 0n) found.push(name);
  }
  return found;
}

/**
 * Migrate all detected legacy flat policy files into unified `settings.json`.
 * Never overwrites a section in `settings.json` whose effective mtime is newer than the legacy file.
 * When `opts.archive === true`, moves migrated files into `<dataRoot>/.legacy-config-backup/`.
 */
export function migrateLegacyConfigs(bridgeDir, opts = {}) {
  const root = resolveConfigRoot(bridgeDir, opts);
  const rootOpts = { dataRoot: root };
  const found = detectLegacyConfigFiles(null, rootOpts);
  if (!found.length) {
    return { ok: true, migrated: [], archived: [], settingsPath: settingsFilePath(null, rootOpts) };
  }

  const unified = readUnifiedSettings(null, rootOpts);
  const force = Boolean(opts && opts.force);
  const secMtime = (sec) => (force ? 0n : readSectionMtimeNs(null, sec, rootOpts));
  const has = (f) => found.includes(f);
  const patch = {};
  const migrated = [];

  const pickNewestJson = (section, files) => {
    const baseNs = secMtime(section);
    let winner = null;
    for (const file of files) {
      if (!has(file)) continue;
      const fp = path.join(root, file);
      const ns = statEntry(fp).mtimeNs;
      if (ns === 0n || ns <= baseNs) continue;
      const j = readCachedJson(fp);
      if (!j || typeof j !== "object") continue;
      if (!winner || ns > winner.mtimeNs) winner = { file, mtimeNs: ns, data: cloneValue(j) };
    }
    if (winner) {
      patch[section] = winner.data;
      migrated.push(winner.file);
    }
    return winner;
  };

  // Single-file JSON sections
  pickNewestJson("pruner", ["pruner.json"]);
  pickNewestJson("recall", ["recall.json"]);
  pickNewestJson("storage", ["storage.json"]);
  pickNewestJson("observe", ["observe.json"]);
  pickNewestJson("sessions", ["sessions.json"]);

  // Multi-file trigger section: trigger.json / cadence.json / distill_switch
  const trigWinner = pickNewestJson("trigger", ["trigger.json", "cadence.json"]);
  if (has("distill_switch")) {
    const swPath = path.join(root, "distill_switch");
    const swNs = statEntry(swPath).mtimeNs;
    const baseTrigNs = trigWinner ? trigWinner.mtimeNs : secMtime("trigger");
    if (swNs > 0n && swNs >= baseTrigNs) {
      const d = (readCachedText(swPath) || "").trim().toLowerCase();
      if (d === "on" || d === "off") {
        const base = patch.trigger
          ? cloneValue(patch.trigger)
          : (unified.trigger && typeof unified.trigger === "object" ? cloneValue(unified.trigger) : {});
        base.enabled = d === "on";
        patch.trigger = base;
        migrated.push("distill_switch");
      }
    }
  }

  // Multi-file llmDistill section: llm_distill.json / llm_distill_switch
  const llmWinner = pickNewestJson("llmDistill", ["llm_distill.json"]);
  if (has("llm_distill_switch")) {
    const swPath = path.join(root, "llm_distill_switch");
    const swNs = statEntry(swPath).mtimeNs;
    const baseLlmNs = llmWinner ? llmWinner.mtimeNs : secMtime("llmDistill");
    if (swNs > 0n && swNs >= baseLlmNs) {
      const sw = (readCachedText(swPath) || "").trim().toLowerCase();
      if (sw === "off" || sw === "0" || sw === "false" || sw === "on" || sw === "1" || sw === "true") {
        const base = patch.llmDistill
          ? cloneValue(patch.llmDistill)
          : (unified.llmDistill && typeof unified.llmDistill === "object" ? cloneValue(unified.llmDistill) : {});
        base.enabled = (sw === "on" || sw === "1" || sw === "true");
        patch.llmDistill = base;
        migrated.push("llm_distill_switch");
      }
    }
  }

  // gate_switch
  if (has("gate_switch")) {
    const gPath = path.join(root, "gate_switch");
    const gNs = statEntry(gPath).mtimeNs;
    if (gNs > 0n && gNs > secMtime("gateMode")) {
      const g = (readCachedText(gPath) || "").trim();
      if (g === "off" || g === "check" || g === "act") {
        patch.gateMode = g;
        migrated.push("gate_switch");
      }
    }
  }

  if (Object.keys(patch).length > 0) {
    writeUnifiedSettings(null, patch, rootOpts);
  }

  const archived = [];
  if (opts && opts.archive === true) {
    const backupDir = path.join(root, ".legacy-config-backup");
    fs.mkdirSync(backupDir, { recursive: true });
    for (const name of found) {
      const src = path.join(root, name);
      const dst = path.join(backupDir, name);
      try {
        fs.renameSync(src, dst);
        archived.push(name);
      } catch {
        try {
          fs.copyFileSync(src, dst);
          fs.unlinkSync(src);
          archived.push(name);
        } catch { /* leave untouched on failure */ }
      }
    }
    clearConfigCaches();
  }

  return { ok: true, migrated, archived, settingsPath: settingsFilePath(null, rootOpts) };
}

export default {
  SETTINGS_FILE,
  SETTINGS_SCHEMA_VERSION,
  LEGACY_POLICY_FILES,
  SETTINGS_BOUNDS,
  boundMap,
  boundSet,
  statSig,
  statMtimeNs,
  atomicWriteFileSync,
  readCachedText,
  readCachedJson,
  clearConfigCaches,
  settingsFilePath,
  shouldMirrorLegacyConfig,
  readUnifiedSettings,
  readSectionMtimeNs,
  writeUnifiedSettings,
  readConfigSection,
  writeConfigSection,
  detectLegacyConfigFiles,
  migrateLegacyConfigs,
};
