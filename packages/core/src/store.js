/** lib/store.js — ContextLedger v2 单库 SQLite 存储引擎（基于 Node 24 原生 node:sqlite + WAL + FTS5）。
 *
 * 彻底取代 15,700+ 零散文件（resident.json / cold.* / spans/ / archive.jsonl / audit.jsonl）：
 *   - memories      : 结构化工作记忆（6 语义槽位 + 人工锁定 + source_seqs 原文指针）
 *   - memories_fts  : FTS5 全文索引（触发器自动同步，配合 CJK LIKE 兜底，亚毫秒召回）
 *   - checkpoints   : 换页与蒸馏留痕（含工作集正文、diff_json、写前快照路径）
 *   - gate_events   : 守门判定记录（支持 5 分钟聚合 + 7 天/5000 条滚动保留）
 *   - curation_log  : 人机协作修订审计与原子撤销链
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveDataRoot } from "./paths.js";
import { computeMultiTurnEventRoi } from "./tokens.js";
import { normalizeSlotName } from "./workset.js";
import { DEFAULT_CONTEXT_WINDOW } from "./snr.js";
import {
  normKey,
  cleanContent,
  memorySimilarity,
  isEphemeralTurnDirective,
  looksLikeHardConstraint,
  extractConflictFeatures,
  detectMemoryConflict,
} from "./store_conflict.js";
import { createStoreMaintenance, getTableColumns } from "./store_maintenance.js";
import { runStoreDoctor, formatDoctorTerminal } from "./doctor.js";
import {
  isSingleSessionTaskDirective,
  diagnoseMemoryHygiene as _diagnoseMemoryHygiene,
  applyMemoryHygiene as _applyMemoryHygiene,
} from "./store_hygiene.js";
import { createStoreAnalytics } from "./store_analytics.js";
import { createStoreMemories } from "./store_memories.js";
import { createStoreMemoryOps } from "./store_memories_ops.js";
import { queryEntityGraphRecall as _queryEntityGraphRecall, queryBiTemporalRecall as _queryBiTemporalRecall } from "./memory_graph.js";
import { createStoreEvents } from "./store_events.js";
import { SCHEMA_SQL, applyStoreMigrations, runMigrateFromV1 } from "./store_schema.js";

export {
  memorySimilarity,
  isEphemeralTurnDirective,
  looksLikeHardConstraint,
  detectMemoryConflict,
  isSingleSessionTaskDirective,
  _diagnoseMemoryHygiene as diagnoseMemoryHygiene,
  _applyMemoryHygiene as applyMemoryHygiene,
  runStoreDoctor,
  formatDoctorTerminal,
};

export const EPHEMERAL_ENTITY_SLOTS = Object.freeze(["progress", "next_step"]);

export const VALID_SLOTS = new Set(["goal", "constraint", "decision", "progress", "open_issue", "next_step", "note"]);
export const VALID_SCOPES = new Set(["session", "project", "global"]);
export const VALID_STATUSES = new Set(["active", "resolved", "archived", "deleted"]);

/** 有界 SQLite 持久化默认保留策略（防止单调递增无控制增长，同时 100% 豁免 user_locked=1 人工锁定记忆）。 */
export const DEFAULT_RETENTION_CONFIG = Object.freeze({
  gateLogMaxAgeDays: 7,
  gateLogMaxRows: 5000,
  recallLogMaxAgeDays: 7,
  recallLogMaxRows: 2000,
  checkpointMaxPerSession: 50,
  checkpointMaxTotal: 1500,
  skippedCheckpointMaxAgeDays: 3,
  memorySnapshotKeepPerSession: 3,
  memorySnapshotMaxAgeDays: 7,
  checkpointBodyKeepPerSession: 10,
  checkpointBodyMaxAgeDays: 14,
  staleSessionArchiveDays: 30,
  projectActiveMaxPerKey: 30,
  archivedMemoryMaxTotal: 1500,
  archivedMemoryMaxAgeDays: 30,
  curationLogMaxTotal: 1500,
  curationLogMaxAgeDays: 30,
  curationLogMinKeep: 200,
  entityArchivedMaxAgeDays: 14,
  entityEphemeralArchivedMaxAgeDays: 1,
  incrementalVacuumPages: 128,
});

const _stores = new Map();

/** v2 SQLite 已为唯一生产存储引擎（保留导出函数签名供调用方与 UI 兼容）。 */
export function effectiveV2Switch() {
  return true;
}

export function normalizeTags(tags, maxCount = 8) {
  const arr = Array.isArray(tags)
    ? tags
    : (typeof tags === "string" ? tags.split(/[\s,，、;；|]+/) : []);
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const t = String(raw || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 28);
    if (!t || t.length < 2) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= maxCount) break;
  }
  return out;
}

function serializeTags(tags) {
  return normalizeTags(tags, 10).join(" ");
}

function mergeTags(a, b) {
  return normalizeTags([...normalizeTags(a, 10), ...normalizeTags(b, 10)], 10);
}

function parseJsonSafe(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  try { return JSON.parse(String(raw)); } catch { return fallback; }
}

/** 高置信度密钥/访问令牌脱敏（防止用户粘贴的 npm/GitHub/OpenAI/GCP/AWS/Slack/Bearer 凭证落库明文）。 */
const SECRET_TOKEN_RE = /\b(?:npm_[A-Za-z0-9]{16,}|gh[pou]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-|live-|test-|ant-api\d+-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi;

export function redactSecrets(text) {
  const s = String(text || "");
  if (!s) return "";
  return s
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]")
    .replace(SECRET_TOKEN_RE, "[REDACTED]");
}

/** 规整项目工作目录为统一 project_key（确保 scope='project' 严格按项目/工作区隔离，避免跨项目串味）。 */
export function normalizeProjectKey(cwd) {
  if (cwd == null) return null;
  const raw = String(cwd).trim();
  if (!raw) return null;
  try {
    const resolved = path.resolve(raw).replace(/\/+$/, "");
    return resolved || "/";
  } catch {
    return raw.replace(/\/+$/, "") || null;
  }
}

function hydrateMemory(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    scope: row.scope,
    projectKey: row.project_key || null,
    slot: row.slot,
    content: row.content,
    tags: normalizeTags(row.tags || "", 10),
    status: row.status,
    userLocked: !!row.user_locked,
    autoProtected: !!row.auto_protected,
    survivalCount: Number(row.survival_count) || 1,
    origin: row.origin,
    sourceSeqs: parseJsonSafe(row.source_seqs, []),
    checkpointId: row.checkpoint_id || null,
    supersedesId: row.supersedes_id || null,
    eventTime: row.event_time || null,
    validFrom: row.valid_from || null,
    validTo: row.valid_to || null,
    factKey: row.fact_key || null,
    recallHits: Number(row.recall_hits) || 0,
    recallCites: Number(row.recall_cites) || 0,
    lastRecalledAt: Number(row.last_recalled_at) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function hydrateCheckpoint(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    officialCompactionId: row.official_compaction_id || null,
    triggerSource: row.trigger_source,
    triggerBasis: row.trigger_basis || null,
    distillMode: row.distill_mode,
    provider: row.provider || null,
    model: row.model || null,
    reasoningEffort: row.reasoning_effort || null,
    status: row.status,
    skipReason: row.skip_reason || null,
    shadowStartSeq: row.shadow_start_seq != null ? Number(row.shadow_start_seq) : null,
    shadowEndSeq: row.shadow_end_seq != null ? Number(row.shadow_end_seq) : null,
    shadowedCount: Number(row.shadowed_count) || 0,
    beforeTokens: Number(row.before_tokens) || 0,
    afterTokens: Number(row.after_tokens) || 0,
    retainedTailTokens: Math.max(0, Number(row.retained_tail_tokens) || 0),
    workingSet: row.working_set || "",
    diff: parseJsonSafe(row.diff_json, null),
    snapshotPath: row.snapshot_path || null,
    durationMs: Number(row.duration_ms) || 0,
    snrBefore: row.snr_before != null && Number.isFinite(Number(row.snr_before)) ? Number(row.snr_before) : null,
    snrAfter: row.snr_after != null && Number.isFinite(Number(row.snr_after)) ? Number(row.snr_after) : null,
    pressureRatioBefore: row.pressure_ratio_before != null && Number.isFinite(Number(row.pressure_ratio_before)) ? Number(row.pressure_ratio_before) : null,
    reReadMisses: Math.max(0, Number(row.re_read_misses) || 0),
    reReadTargets: parseJsonSafe(row.re_read_targets_json, []),
    llmInputTokens: Number(row.llm_input_tokens) || 0,
    llmOutputTokens: Number(row.llm_output_tokens) || 0,
    llmCachedTokens: Number(row.llm_cached_tokens) || 0,
    usageSource: row.usage_source || null,
    hasMemoriesSnapshot: !!(row.memories_snapshot_json && String(row.memories_snapshot_json).length > 2),
    preFoldSeq: row.pre_fold_seq != null && Number.isFinite(Number(row.pre_fold_seq)) ? Number(row.pre_fold_seq) : null,
    rollbackKind: row.rollback_kind || null,
    createdAt: Number(row.created_at) || 0,
  };
}

function hydrateGateEvent(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    sessionId: row.session_id,
    turn: row.turn != null ? Number(row.turn) : null,
    step: row.step != null ? Number(row.step) : null,
    verdict: row.verdict,
    count: Number(row.count) || 1,
    reasons: parseJsonSafe(row.reasons_json, []),
    criteria: parseJsonSafe(row.criteria_json, {}),
    readings: parseJsonSafe(row.readings_json, {}),
    checkMs: Number(row.check_ms) || 0,
    createdAt: Number(row.created_at) || 0,
  };
}

function hydrateCuration(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    memoryId: row.memory_id || null,
    sessionId: row.session_id || null,
    op: row.op,
    before: parseJsonSafe(row.before_json, null),
    after: parseJsonSafe(row.after_json, null),
    createdAt: Number(row.created_at) || 0,
  };
}

function hydrateRecallEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    turn: row.turn != null ? Number(row.turn) : null,
    cue: row.cue || "",
    candidateCount: Number(row.candidate_count) || 0,
    hitCount: Number(row.hit_count) || 0,
    injectedTokens: Number(row.injected_tokens) || 0,
    items: parseJsonSafe(row.items_json, []),
    cited: !!row.cited,
    citedCount: Number(row.cited_count) || 0,
    skipReason: row.skip_reason || null,
    checkMs: Number(row.check_ms) || 0,
    createdAt: Number(row.created_at) || 0,
  };
}

function makeId(prefix = "mem") {
  return prefix + "_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

/** 解析数据根下的默认 SQLite 路径：优先已有 resido.db；若仅存在历史 ledger.db 则自动沿用（零数据丢失）；全新安装创建 resido.db。 */
export function resolveDefaultDbPath(root) {
  const primary = path.join(root, "resido.db");
  const legacy = path.join(root, "ledger.db");
  try {
    if (fs.existsSync(primary)) return primary;
    if (fs.existsSync(legacy)) return legacy;
  } catch (_err) { /* 文件系统探查失败回退主库路径 */ void _err; }
  return primary;
}

/** 打开或复用单库 SQLite 实例（每个数据根单一连接，WAL 模式）。 */
export function openStore(bridgeDir, opts = {}) {
  const root = opts.dataRoot || resolveDataRoot(bridgeDir);
  const dbPath = opts.dbPath || resolveDefaultDbPath(root);
  const readOnly = opts.readOnly === true;
  const bypassSingleton = readOnly || opts.bypassSingleton === true;
  const key = dbPath === ":memory:" ? (":memory:" + crypto.randomUUID()) : path.resolve(dbPath);
  if (!bypassSingleton && dbPath !== ":memory:" && _stores.has(key)) return _stores.get(key);

  if (!readOnly && dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = readOnly
    ? new DatabaseSync(dbPath, { readOnly: true })
    : new DatabaseSync(dbPath);
  // 必须在任何可能争锁的 PRAGMA（尤其是 journal_mode=WAL）与 DDL 之前第一时间设置 busy_timeout
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA temp_store = MEMORY;");
  if (!readOnly) {
    // 对全新空库默认开启 INCREMENTAL auto_vacuum（须在首页创建前执行），后续由 pruneRetention 非阻塞逐页回收磁盘空间
    try {
      const pcRow = db.prepare("PRAGMA page_count;").get();
      if (Number(pcRow && pcRow.page_count) === 0) {
        db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      }
    } catch (_err) { /* 空库 PRAGMA 探查可选 */ void _err; }
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA_SQL);
  }

  let _closed = false;
  let _writeSeq = 0;
  const bumpWriteSeq = () => { _writeSeq += 1; };
  const getWriteSeq = () => _writeSeq;

  function inTx(fn) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const res = fn();
      db.exec("COMMIT;");
      return res;
    } catch (e) {
      try { db.exec("ROLLBACK;"); } catch (_err) { /* 回滚善后 */ void _err; }
      throw e;
    }
  }

  function getMeta(k) {
    const r = db.prepare("SELECT value FROM meta WHERE key = ?").get(String(k));
    return r ? r.value : null;
  }
  function setMeta(k, v) {
    db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(k), String(v));
  }

  // 在线无损迁移（readOnly 模式严格跳过任何 DDL/写入）
  if (!readOnly) {
    applyStoreMigrations({ db, getMeta, setMeta, parseJsonSafe, looksLikeHardConstraint });
  }

  function escapeLike(s) {
    return String(s || "").replace(/[\\%_]/g, (ch) => "\\" + ch);
  }

  /** 构造共享域（global + 按 project_key 严格隔离的 project）SQL 子句。
   *  - 若调用方提供 projectKey：仅匹配 global 与同 project_key 的 project 记忆（严禁 project_key=NULL 穿透到有项目归属的会话）；
   *  - 若未提供 projectKey：向下兼容无 cwd 场景返回 project/global。 */
  function sharedScopeFilter(alias, projectKey) {
    const a = alias ? (alias + ".") : "";
    const pk = normalizeProjectKey(projectKey);
    if (!pk) {
      return { sql: `${a}scope IN ('global', 'project')`, params: [] };
    }
    return {
      sql: `(${a}scope = 'global' OR (${a}scope = 'project' AND ${a}project_key = ?))`,
      params: [pk],
    };
  }

  function logCuration(memoryId, sessionId, op, before, after) {
    db.prepare(
      "INSERT INTO curation_log(memory_id, session_id, op, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      memoryId || null,
      sessionId || null,
      String(op),
      before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null,
      Date.now(),
    );
  }

  /** 一次性精选迁移：仅迁移旧 resident.json + resident_ops.jsonl 中人工 pinned/user_locked 的高价值条目。 */
  function migrateFromV1() {
    return runMigrateFromV1({
      db,
      root,
      inTx,
      getMeta,
      setMeta,
      cleanContent,
      validScopes: VALID_SCOPES,
    });
  }


  const {
    maybeTickLogMaintenance,
    walCheckpoint,
    maybeAutoMaintain,
    previewMaintenance,
    pruneNoiseLogs,
    pruneRetention,
    pruneArchivedEntities,
    compactDatabase,
  } = createStoreMaintenance({
    db,
    dbPath,
    inTx,
    retentionConfig: DEFAULT_RETENTION_CONFIG,
    isClosed: () => _closed,
    onMutate: bumpWriteSeq,
  });

  const memApi = createStoreMemories({
    db, inTx, makeId, hydrateMemory, hydrateCuration, normalizeTags, redactSecrets, cleanContent, normKey,
    serializeTags, mergeTags, normalizeProjectKey, sharedScopeFilter, escapeLike,
    logCuration, bumpWriteSeq, VALID_SLOTS, VALID_SCOPES, VALID_STATUSES, DEFAULT_RETENTION_CONFIG,
  });

  const memOpsApi = createStoreMemoryOps({
    db, inTx, hydrateMemory, parseJsonSafe, serializeTags, mergeTags,
    normalizeProjectKey, sharedScopeFilter, escapeLike, logCuration, bumpWriteSeq,
  });

  const eventsApi = createStoreEvents({
    db, dbPath, inTx, makeId, getMeta, redactSecrets, parseJsonSafe,
    hydrateCheckpoint, hydrateGateEvent, hydrateCuration, hydrateRecallEvent,
    bumpWriteSeq, maybeAutoMaintain, maybeTickLogMaintenance,
    DEFAULT_RETENTION_CONFIG,
  });

  const getKvDeferSummary = ({ sinceMs = 0, sessionId = null } = {}) => {
    const out = { total: 0, pruner: 0, imageOffload: 0, snr: 0, subTurn: 0, savedEst: 0 };
    try {
      const sql = sessionId
        ? "SELECT kind, COUNT(*) AS n, COALESCE(SUM(saved_est), 0) AS saved FROM kv_defer_events WHERE created_at >= ? AND session_id = ? GROUP BY kind"
        : "SELECT kind, COUNT(*) AS n, COALESCE(SUM(saved_est), 0) AS saved FROM kv_defer_events WHERE created_at >= ? GROUP BY kind";
      const rows = sessionId ? db.prepare(sql).all(Number(sinceMs) || 0, String(sessionId)) : db.prepare(sql).all(Number(sinceMs) || 0);
      for (const r of rows) {
        const n = Number(r && r.n) || 0;
        out.total += n;
        out.savedEst += Number(r && r.saved) || 0;
        if (r.kind === "pruner") out.pruner += n;
        else if (r.kind === "image-offload") out.imageOffload += n;
        else if (r.kind === "snr") out.snr += n;
        else if (r.kind === "sub-turn") out.subTurn += n;
      }
    } catch (_err) { void _err; }
    return out;
  };
  const recordKvDeferral = ({ sessionId, kind, reason, model = null, savedEst = 0, now = Date.now() } = {}) => {
    if (!sessionId || !kind) return false;
    try {
      let cleanModel = null;
      if (typeof model === "string") {
        const s = model.trim();
        cleanModel = (s && s !== "[object Object]") ? s : null;
      } else if (model && typeof model === "object") {
        const m = model.id || model.model || model.modelId || model.name;
        if (typeof m === "string" && m.trim() && m.trim() !== "[object Object]") cleanModel = m.trim();
      }
      db.exec("CREATE TABLE IF NOT EXISTS kv_defer_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, model TEXT, saved_est INTEGER DEFAULT 0, created_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS idx_kv_defer_ts ON kv_defer_events(created_at DESC);");
      const info = db.prepare("INSERT INTO kv_defer_events (session_id, kind, reason, model, saved_est, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(String(sessionId), String(kind), String(reason || "kv-deferred"), cleanModel, Math.max(0, Math.round(Number(savedEst) || 0)), Number(now) || Date.now());
      const lid = Number(info && info.lastInsertRowid) || 0;
      if (lid > 0 && lid % 200 === 0) {
        db.prepare("DELETE FROM kv_defer_events WHERE id NOT IN (SELECT id FROM kv_defer_events ORDER BY id DESC LIMIT 5000)").run();
      }
      return true;
    } catch (_err) { void _err; return false; }
  };

  let _recallHasChannelCol = null;
  const ensureRecallChannelColumn = () => {
    if (_recallHasChannelCol === true) return true;
    try {
      const cols = getTableColumns(db, "recall_events");
      if (cols.has("channel")) { _recallHasChannelCol = true; return true; }
      if (readOnly) { _recallHasChannelCol = false; return false; }
      db.exec("ALTER TABLE recall_events ADD COLUMN channel TEXT");
      _recallHasChannelCol = true;
      return true;
    } catch (_err) { void _err; return false; }
  };
  const getRecallChannelSummary = ({ sinceMs = 0, sessionId = null } = {}) => {
    try {
      const hasCol = getTableColumns(db, "recall_events").has("channel");
      if (!hasCol) {
        const r = sessionId
          ? db.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN cited=1 THEN 1 ELSE 0 END) AS c FROM recall_events WHERE created_at >= ? AND hit_count > 0 AND session_id = ?").get(Number(sinceMs) || 0, String(sessionId))
          : db.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN cited=1 THEN 1 ELSE 0 END) AS c FROM recall_events WHERE created_at >= ? AND hit_count > 0").get(Number(sinceMs) || 0);
        const n = Number(r && r.n) || 0;
        return n > 0 ? [{ key: "fts", count: n, cited: Number(r && r.c) || 0 }] : [];
      }
      const sql = sessionId
        ? "SELECT CASE WHEN TRIM(COALESCE(channel, '')) IN ('', 'direct') THEN 'fts' ELSE TRIM(channel) END AS ch, COUNT(*) AS n, SUM(CASE WHEN cited=1 THEN 1 ELSE 0 END) AS c FROM recall_events WHERE created_at >= ? AND hit_count > 0 AND session_id = ? GROUP BY ch ORDER BY n DESC"
        : "SELECT CASE WHEN TRIM(COALESCE(channel, '')) IN ('', 'direct') THEN 'fts' ELSE TRIM(channel) END AS ch, COUNT(*) AS n, SUM(CASE WHEN cited=1 THEN 1 ELSE 0 END) AS c FROM recall_events WHERE created_at >= ? AND hit_count > 0 GROUP BY ch ORDER BY n DESC";
      const rows = sessionId ? db.prepare(sql).all(Number(sinceMs) || 0, String(sessionId)) : db.prepare(sql).all(Number(sinceMs) || 0);
      return rows.map((r) => ({ key: String(r.ch || "fts"), count: Number(r.n) || 0, cited: Number(r.c) || 0 }));
    } catch (_err) { void _err; return []; }
  };

  const { getCockpitAnalytics } = createStoreAnalytics({
    db,
    retentionConfig: DEFAULT_RETENTION_CONFIG,
    parseJsonSafe,
    normalizeProjectKey,
    getSessionProjectKey: memOpsApi.getSessionProjectKey,
    sharedScopeFilter,
    stats: eventsApi.stats,
    getKvDeferSummary,
    getRecallChannelSummary,
  });

  function close() {
    _closed = true;
    try { db.close(); } catch (_err) { /* 关闭句柄善后 */ void _err; }
    if (_stores.get(key) === api) _stores.delete(key);
  }

  const api = {
    dbPath,
    getWriteSeq,
    getMeta,
    setMeta,
    migrateFromV1,
    ...memApi,
    ...memOpsApi,
    ...eventsApi,
    getCockpitAnalytics,
    recordKvDeferral,
    getKvDeferSummary,
    getRecallChannelSummary,
    recordRecallEvent: (ev) => {
      const rec = eventsApi.recordRecallEvent(ev);
      const ch = ev && ev.channel ? String(ev.channel).trim().slice(0, 32) : "";
      if (rec && rec.id && ch && !readOnly && ensureRecallChannelColumn()) {
        try { db.prepare("UPDATE recall_events SET channel = ? WHERE id = ?").run(ch, rec.id); }
        catch (_err) { void _err; }
        return { ...rec, channel: ch };
      }
      return rec;
    },
    quickCheck: () => {
      try {
        const rows = db.prepare("PRAGMA quick_check;").all();
        const res = rows.map((r) => String(Object.values(r || {})[0] || "")).filter(Boolean).join("; ");
        return { ok: res.toLowerCase() === "ok", result: res || "unknown" };
      } catch (e) {
        return { ok: false, result: String((e && e.message) || e).slice(0, 160) };
      }
    },
    queryEntityGraphRecall: (opts = {}) => {
      const pk = normalizeProjectKey(opts.projectKey ?? opts.cwd) || "";
      return _queryEntityGraphRecall(db, { sessionId: opts.sessionId, projectKey: pk, query: opts.query, limit: opts.limit }).map(hydrateMemory);
    },
    queryBiTemporalRecall: (opts = {}) => {
      const pk = normalizeProjectKey(opts.projectKey ?? opts.cwd) || "";
      const res = _queryBiTemporalRecall(db, { sessionId: opts.sessionId, projectKey: pk, query: opts.query, limit: opts.limit });
      return { ...res, items: (res.rows || []).map(hydrateMemory) };
    },
    countMemoryEntities: () => {
      try {
        const r = db.prepare("SELECT COUNT(*) AS n FROM memory_entities").get();
        return Number((r && r.n) || 0);
      } catch (_err) { void _err; return 0; }
    },
    getCachedEmbedding: (modelId, contentHash) => {
      try {
        const row = db.prepare("SELECT vec_json FROM memory_embeddings WHERE model_id = ? AND content_hash = ? LIMIT 1").get(String(modelId || ""), String(contentHash || ""));
        if (!row || !row.vec_json) return null;
        const parsed = JSON.parse(row.vec_json);
        return Array.isArray(parsed) ? parsed : null;
      } catch (_err) { void _err; return null; }
    },
    putCachedEmbedding: (cacheKey, modelId, contentHash, vec) => {
      if (!Array.isArray(vec) || !vec.length) return false;
      try {
        db.exec("CREATE TABLE IF NOT EXISTS memory_embeddings (memory_id TEXT NOT NULL, model_id TEXT NOT NULL, content_hash TEXT NOT NULL, vec_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (memory_id, model_id))");
        db.prepare(
          `INSERT INTO memory_embeddings (memory_id, model_id, content_hash, vec_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(memory_id, model_id) DO UPDATE SET content_hash = excluded.content_hash, vec_json = excluded.vec_json, updated_at = excluded.updated_at`
        ).run(String(cacheKey || ""), String(modelId || ""), String(contentHash || ""), JSON.stringify(vec), Date.now());
        return true;
      } catch (_err) { void _err; return false; }
    },
    previewMaintenance,
    pruneNoiseLogs,
    pruneRetention,
    pruneArchivedEntities,
    compactDatabase,
    walCheckpoint,
    maybeAutoMaintain,
    stats: () => {
      const base = eventsApi.stats();
      let memoryEntitiesActive = 0;
      let memoryEntitiesArchived = 0;
      let memoryEntitiesReclaimable = 0;
      try {
        memoryEntitiesActive = Number(db.prepare(
          "SELECT COUNT(*) AS n FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE m.status = 'active'"
        ).get()?.n || 0);
        memoryEntitiesArchived = Number(db.prepare(
          "SELECT COUNT(*) AS n FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE m.status = 'archived'"
        ).get()?.n || 0);
        const nowMs = Date.now();
        const DAY = 24 * 3600 * 1000;
        const cutEphemeral = nowMs - (Number(DEFAULT_RETENTION_CONFIG.entityEphemeralArchivedMaxAgeDays) || 1) * DAY;
        const cutOld = nowMs - (Number(DEFAULT_RETENTION_CONFIG.entityArchivedMaxAgeDays) || 14) * DAY;
        const slotsSql = EPHEMERAL_ENTITY_SLOTS.map((s) => `'${s}'`).join(", ");
        memoryEntitiesReclaimable = Number(db.prepare(
          `SELECT COUNT(*) AS n FROM memory_entities me
           LEFT JOIN memories m ON m.id = me.memory_id
           WHERE m.id IS NULL OR m.status = 'deleted'
              OR (m.status = 'archived' AND (
                    (m.valid_to IS NOT NULL AND TRIM(m.valid_to) != '')
                 OR (m.user_locked = 0 AND m.slot IN (${slotsSql}) AND m.updated_at < ?)
                 OR (m.user_locked = 0 AND m.updated_at < ?)
              ))`
        ).get(cutEphemeral, cutOld)?.n || 0);
      } catch (_err) { void _err; }
      return { ...base, memoryEntitiesActive, memoryEntitiesArchived, memoryEntitiesReclaimable };
    },
    diagnoseMemoryHygiene: (o = {}) => _diagnoseMemoryHygiene(db, {
      ...o,
      projectKey: o && o.projectKey !== undefined ? normalizeProjectKey(o.projectKey) : undefined,
    }),
    applyMemoryHygiene: (o = {}) => _applyMemoryHygiene(db, {
      ...o,
      projectKey: o && o.projectKey !== undefined ? normalizeProjectKey(o.projectKey) : undefined,
    }, { inTx, getMemory: memApi.getMemory, logCuration, bumpWriteSeq }),
    close,
  };

  if (!readOnly && opts.autoMigrate !== false && dbPath !== ":memory:") {
    migrateFromV1();
  }
  if (!bypassSingleton && dbPath !== ":memory:") _stores.set(key, api);
  return api;
}

/** Wrap a store instance into the explicit `MemoryStorePort` surface (zero behavior change). */
export function createMemoryStorePort(store) {
  if (!store || typeof store !== "object") {
    throw new TypeError("createMemoryStorePort requires a valid store instance");
  }
  return Object.freeze({
    listMemories: (...a) => store.listMemories(...a),
    createMemory: (...a) => store.createMemory(...a),
    updateMemory: (...a) => store.updateMemory(...a),
    getMemory: (...a) => store.getMemory(...a),
    searchMemories: (...a) => store.searchMemories(...a),
    listCheckpoints: (...a) => store.listCheckpoints(...a),
    recordCheckpoint: (...a) => store.recordCheckpoint(...a),
    stats: (...a) => store.stats(...a),
    close: () => store.close(),
  });
}

export function closeAllStores() {
  for (const s of [..._stores.values()]) s.close();
  _stores.clear();
}

export default {
  effectiveV2Switch,
  openStore,
  createMemoryStorePort,
  closeAllStores,
  normalizeTags,
  normalizeProjectKey,
  looksLikeHardConstraint,
  redactSecrets,
  memorySimilarity,
  detectMemoryConflict,
  VALID_SLOTS,
  VALID_SCOPES,
  VALID_STATUSES,
  DEFAULT_RETENTION_CONFIG,
};
