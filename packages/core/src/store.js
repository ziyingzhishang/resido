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
  looksLikeHardConstraint,
  extractConflictFeatures,
  detectMemoryConflict,
} from "./store_conflict.js";
import { createStoreMaintenance } from "./store_maintenance.js";
import { createStoreAnalytics } from "./store_analytics.js";

export { memorySimilarity, looksLikeHardConstraint, detectMemoryConflict };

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
  incrementalVacuumPages: 128,
});

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  scope         TEXT NOT NULL DEFAULT 'session',
  slot          TEXT NOT NULL DEFAULT 'note',
  content       TEXT NOT NULL,
  tags          TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active',
  user_locked   INTEGER NOT NULL DEFAULT 0,
  origin        TEXT NOT NULL DEFAULT 'llm',
  source_seqs   TEXT NOT NULL DEFAULT '[]',
  checkpoint_id TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mem_session_active ON memories(session_id, status, slot);
CREATE INDEX IF NOT EXISTS idx_mem_scope_active   ON memories(scope, status, user_locked);
CREATE INDEX IF NOT EXISTS idx_mem_updated        ON memories(updated_at DESC);

CREATE TABLE IF NOT EXISTS checkpoints (
  id                     TEXT PRIMARY KEY,
  session_id             TEXT NOT NULL,
  official_compaction_id TEXT,
  trigger_source         TEXT NOT NULL,
  trigger_basis          TEXT,
  distill_mode           TEXT NOT NULL,
  provider               TEXT,
  model                  TEXT,
  reasoning_effort       TEXT,
  status                 TEXT NOT NULL,
  skip_reason            TEXT,
  shadow_start_seq       INTEGER,
  shadow_end_seq         INTEGER,
  shadowed_count         INTEGER DEFAULT 0,
  before_tokens          INTEGER DEFAULT 0,
  after_tokens           INTEGER DEFAULT 0,
  working_set            TEXT,
  diff_json              TEXT,
  snapshot_path          TEXT,
  duration_ms            INTEGER DEFAULT 0,
  created_at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ckpt_session_ts ON checkpoints(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ckpt_ts         ON checkpoints(created_at DESC);

CREATE TABLE IF NOT EXISTS gate_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    TEXT NOT NULL,
  turn          INTEGER,
  step          INTEGER,
  verdict       TEXT NOT NULL,
  count         INTEGER NOT NULL DEFAULT 1,
  reasons_json  TEXT NOT NULL DEFAULT '[]',
  criteria_json TEXT NOT NULL DEFAULT '{}',
  readings_json TEXT NOT NULL DEFAULT '{}',
  check_ms      REAL NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gate_session_ts ON gate_events(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gate_ts         ON gate_events(created_at DESC);

CREATE TABLE IF NOT EXISTS curation_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id   TEXT,
  session_id  TEXT,
  op          TEXT NOT NULL,
  before_json TEXT,
  after_json  TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_curation_ts ON curation_log(created_at DESC);

CREATE TABLE IF NOT EXISTS recall_events (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,
  turn            INTEGER,
  cue             TEXT NOT NULL,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  hit_count       INTEGER NOT NULL DEFAULT 0,
  injected_tokens INTEGER NOT NULL DEFAULT 0,
  items_json      TEXT NOT NULL DEFAULT '[]',
  cited           INTEGER NOT NULL DEFAULT 0,
  cited_count     INTEGER NOT NULL DEFAULT 0,
  skip_reason     TEXT,
  check_ms        REAL NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recall_session_ts ON recall_events(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recall_ts         ON recall_events(created_at DESC);

CREATE TABLE IF NOT EXISTS session_snapshots (
  session_id      TEXT PRIMARY KEY,
  model           TEXT,
  turns           INTEGER,
  context_window  INTEGER NOT NULL DEFAULT 128000,
  pressure_tokens INTEGER NOT NULL DEFAULT 0,
  pressure_ratio  REAL,
  snr             REAL,
  should_trigger  INTEGER NOT NULL DEFAULT 0,
  snr_reason      TEXT,
  noise_json      TEXT,
  sampled_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snap_ts ON session_snapshots(sampled_at DESC);
`;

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

function mapLegacyTypeToSlot(typ) {
  const t = String(typ || "").toUpperCase();
  if (t === "CONSTRAINT") return "constraint";
  if (t === "GOAL") return "goal";
  if (t === "DECISION") return "decision";
  if (t === "OPEN") return "open_issue";
  return "note";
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
  } catch { /* ignore */ }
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
    } catch { /* ignore */ }
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA_SQL);
  }

  function inTx(fn) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const res = fn();
      db.exec("COMMIT;");
      return res;
    } catch (e) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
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
  if (!readOnly) (function ensureCheckpointSnrCols() {
    const ckCols = db.prepare("PRAGMA table_info(checkpoints)").all().map((r) => r.name);
    if (!ckCols.includes("snr_before")) {
      db.exec("ALTER TABLE checkpoints ADD COLUMN snr_before REAL;");
    }
    if (!ckCols.includes("pressure_ratio_before")) {
      db.exec("ALTER TABLE checkpoints ADD COLUMN pressure_ratio_before REAL;");
    }
  })();

  // Schema v5 在线无损迁移：为 memories 补齐 tags 列并重建包含 tags 的 FTS5 索引与触发器
  if (!readOnly) (function ensureSchemaV5() {
    const cols = db.prepare("PRAGMA table_info(memories)").all().map((r) => r.name);
    if (!cols.includes("tags")) {
      db.exec("ALTER TABLE memories ADD COLUMN tags TEXT NOT NULL DEFAULT '';");
    }
    const ftsCols = db.prepare("PRAGMA table_info(memories_fts)").all().map((r) => r.name);
    const curVer = Number(getMeta("schema_version") || 0);
    if (curVer < 5 || !ftsCols.includes("tags")) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_memories_ai;
        DROP TRIGGER IF EXISTS trg_memories_ad;
        DROP TRIGGER IF EXISTS trg_memories_au;
        DROP TABLE IF EXISTS memories_fts;
        CREATE VIRTUAL TABLE memories_fts USING fts5(
          content, tags, slot, scope,
          content='memories', content_rowid='rowid',
          tokenize='unicode61'
        );
        CREATE TRIGGER trg_memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, content, tags, slot, scope)
          VALUES (new.rowid, new.content, new.tags, new.slot, new.scope);
        END;
        CREATE TRIGGER trg_memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content, tags, slot, scope)
          VALUES ('delete', old.rowid, old.content, old.tags, old.slot, old.scope);
        END;
        CREATE TRIGGER trg_memories_au AFTER UPDATE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content, tags, slot, scope)
          VALUES ('delete', old.rowid, old.content, old.tags, old.slot, old.scope);
          INSERT INTO memories_fts(rowid, content, tags, slot, scope)
          VALUES (new.rowid, new.content, new.tags, new.slot, new.scope);
        END;
        INSERT INTO memories_fts(memories_fts) VALUES('rebuild');
      `);
      if (curVer < 5) setMeta("schema_version", "5");
    }
  })();

  // Schema v6/v7 在线无损迁移（Iter 9/10A）：仅在 schema_version 严格小于目标版本时单次执行，绝不在重启时重复回填或复活已 unprotect 条目
  if (!readOnly) (function ensureSchemaV6() {
    const cols = db.prepare("PRAGMA table_info(memories)").all().map((r) => r.name);
    if (!cols.includes("auto_protected")) {
      db.exec("ALTER TABLE memories ADD COLUMN auto_protected INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.includes("survival_count")) {
      db.exec("ALTER TABLE memories ADD COLUMN survival_count INTEGER NOT NULL DEFAULT 1;");
    }
    if (Number(getMeta("schema_version") || 0) < 6) {
      // 存量无损回填：仅首次升级到 v6 时执行一次，避免重启复活用户已 unprotect 的条目
      const activeConstraints = db.prepare(
        "SELECT id, content, source_seqs FROM memories WHERE status = 'active' AND slot = 'constraint' AND user_locked = 0 AND auto_protected = 0"
      ).all();
      const upd = db.prepare("UPDATE memories SET auto_protected = 1 WHERE id = ?");
      for (const r of activeConstraints) {
        const seqs = parseJsonSafe(r.source_seqs, []);
        if (looksLikeHardConstraint(r.content) || (Array.isArray(seqs) && seqs.length >= 2)) {
          upd.run(r.id);
        }
      }
      setMeta("schema_version", "6");
    }
    // Iter 10A（Schema v7）：为 memories 增加 project_key（按工作区/cwd 严格隔离 scope='project'，杜绝跨项目串味与 Gate 误报）
    if (Number(getMeta("schema_version") || 0) < 7) {
      const mCols7 = new Set(db.prepare("PRAGMA table_info(memories)").all().map((c) => c.name));
      if (!mCols7.has("project_key")) {
        db.exec("ALTER TABLE memories ADD COLUMN project_key TEXT");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_memories_scope_proj ON memories(scope, project_key, status)");
      setMeta("schema_version", "7");
    }
    // Phase 3（Schema v8）：Delta v2 记忆演化链与冲突消解（supersedes_id 指向被替代的旧记忆 ID）
    if (Number(getMeta("schema_version") || 0) < 8) {
      const mCols8 = new Set(db.prepare("PRAGMA table_info(memories)").all().map((c) => c.name));
      if (!mCols8.has("supersedes_id")) {
        db.exec("ALTER TABLE memories ADD COLUMN supersedes_id TEXT");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_memories_supersedes ON memories(supersedes_id)");
      setMeta("schema_version", "8");
    }
    // Phase 3B（Schema v9）：checkpoints 记录真实 LLM usage（输入/输出/KV 缓存命中）与来源，驱动 KV Cache 感知 ROI 闭环
    if (Number(getMeta("schema_version") || 0) < 9) {
      const ckCols9 = new Set(db.prepare("PRAGMA table_info(checkpoints)").all().map((c) => c.name));
      if (!ckCols9.has("llm_input_tokens")) db.exec("ALTER TABLE checkpoints ADD COLUMN llm_input_tokens INTEGER NOT NULL DEFAULT 0");
      if (!ckCols9.has("llm_output_tokens")) db.exec("ALTER TABLE checkpoints ADD COLUMN llm_output_tokens INTEGER NOT NULL DEFAULT 0");
      if (!ckCols9.has("llm_cached_tokens")) db.exec("ALTER TABLE checkpoints ADD COLUMN llm_cached_tokens INTEGER NOT NULL DEFAULT 0");
      if (!ckCols9.has("usage_source")) db.exec("ALTER TABLE checkpoints ADD COLUMN usage_source TEXT");
      setMeta("schema_version", "9");
    }
    // Phase 3C/3D（Schema v10）：
    //   - memories 增加 recall_hits / recall_cites / last_recalled_at 驱动引用反馈加权召回；
    //   - checkpoints 增加 memories_snapshot_json 驱动可逆换页记忆态原子回滚。
    if (Number(getMeta("schema_version") || 0) < 10) {
      const mCols10 = new Set(db.prepare("PRAGMA table_info(memories)").all().map((c) => c.name));
      if (!mCols10.has("recall_hits")) db.exec("ALTER TABLE memories ADD COLUMN recall_hits INTEGER NOT NULL DEFAULT 0");
      if (!mCols10.has("recall_cites")) db.exec("ALTER TABLE memories ADD COLUMN recall_cites INTEGER NOT NULL DEFAULT 0");
      if (!mCols10.has("last_recalled_at")) db.exec("ALTER TABLE memories ADD COLUMN last_recalled_at INTEGER NOT NULL DEFAULT 0");
      const ckCols10 = new Set(db.prepare("PRAGMA table_info(checkpoints)").all().map((c) => c.name));
      if (!ckCols10.has("memories_snapshot_json")) db.exec("ALTER TABLE checkpoints ADD COLUMN memories_snapshot_json TEXT");
      setMeta("schema_version", "10");
    }
    // v0.3（Schema v11）：checkpoints 增加跨宿主逻辑回滚锚点 pre_fold_seq 与 rollback_kind（支持零拷贝帧级/视图回滚）
    if (Number(getMeta("schema_version") || 0) < 11) {
      const ckCols11 = new Set(db.prepare("PRAGMA table_info(checkpoints)").all().map((c) => c.name));
      if (!ckCols11.has("pre_fold_seq")) db.exec("ALTER TABLE checkpoints ADD COLUMN pre_fold_seq INTEGER");
      if (!ckCols11.has("rollback_kind")) db.exec("ALTER TABLE checkpoints ADD COLUMN rollback_kind TEXT");
      setMeta("schema_version", "11");
    }
    // v0.5（Schema v12）：checkpoints 增加实测后置信噪比 snr_after 与轮内瘦身误杀回读计数 re_read_misses / re_read_targets_json
    if (Number(getMeta("schema_version") || 0) < 12) {
      const ckCols12 = new Set(db.prepare("PRAGMA table_info(checkpoints)").all().map((c) => c.name));
      if (!ckCols12.has("snr_after")) db.exec("ALTER TABLE checkpoints ADD COLUMN snr_after REAL");
      if (!ckCols12.has("re_read_misses")) db.exec("ALTER TABLE checkpoints ADD COLUMN re_read_misses INTEGER NOT NULL DEFAULT 0");
      if (!ckCols12.has("re_read_targets_json")) db.exec("ALTER TABLE checkpoints ADD COLUMN re_read_targets_json TEXT");
      setMeta("schema_version", "12");
    }
    // 幂等补齐性能复合索引（不升 Schema 版本，兼容所有存量库并消除回滚/撤销/清理全表扫描）
    db.exec("CREATE INDEX IF NOT EXISTS idx_memories_checkpoint ON memories(checkpoint_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_curation_session_id ON curation_log(session_id, id DESC)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_gate_verdict_ts ON gate_events(verdict, created_at)");
  })();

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
    if (getMeta("migrated_v1") === "1") return { migrated: 0, skipped: true };
    let migrated = 0;
    try {
      const opsPath = path.join(root, "resident_ops.jsonl");
      const pinned = new Set();
      const locked = new Set();
      const deleted = new Set();
      const editedText = new Map();
      if (fs.existsSync(opsPath)) {
        for (const line of fs.readFileSync(opsPath, "utf8").split("\n")) {
          if (!line.trim()) continue;
          let o;
          try { o = JSON.parse(line); } catch { continue; }
          const op = o && o.op;
          const aid = o && o.atom;
          if (!aid || !op) continue;
          if (op === "pin") { pinned.add(aid); locked.add(aid); }
          else if (op === "unpin") { pinned.delete(aid); }
          else if (op === "lock") { locked.add(aid); }
          else if (op === "unlock") { locked.delete(aid); }
          else if (op === "edit") { locked.add(aid); if (o.value) editedText.set(aid, String(o.value)); }
          else if (op === "delete" || op === "quarantine") { deleted.add(aid); }
          else if (op === "restore") { deleted.delete(aid); }
        }
      }
      const resPath = path.join(root, "resident.json");
      if (fs.existsSync(resPath)) {
        const j = JSON.parse(fs.readFileSync(resPath, "utf8"));
        const atoms = Array.isArray(j && j.atoms) ? j.atoms : Object.values((j && j.atoms) || {});
        const now = Date.now();
        inTx(() => {
          const ins = db.prepare(
            `INSERT OR IGNORE INTO memories
             (id, session_id, scope, slot, content, status, user_locked, origin, source_seqs, checkpoint_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'active', 1, 'migrated', ?, NULL, ?, ?)`
          );
          for (const a of atoms) {
            if (!a || typeof a !== "object") continue;
            const aid = String(a.id || "");
            if (!aid || deleted.has(aid) || a.evicted || a.superseded_by != null) continue;
            const keep = !!(a.pinned || a.user_locked || pinned.has(aid) || locked.has(aid));
            if (!keep) continue;
            const text = cleanContent(editedText.get(aid) || a.text, 400);
            if (!text) continue;
            const scope = VALID_SCOPES.has(a.scope) ? a.scope : "global";
            const slot = mapLegacyTypeToSlot(a.type);
            const sid = String(a.session_id || "global");
            const seqs = Number.isFinite(Number(a.seq)) ? JSON.stringify([Number(a.seq)]) : "[]";
            const tsMs = Number(a.ts) > 1e11 ? Number(a.ts) : (Number(a.ts) > 0 ? Number(a.ts) * 1000 : now);
            ins.run("mig_" + aid, sid, scope, slot, text, seqs, tsMs, now);
            migrated += 1;
          }
          setMeta("migrated_v1", "1");
          setMeta("migrated_v1_count", String(migrated));
        });
      } else {
        setMeta("migrated_v1", "1");
        setMeta("migrated_v1_count", "0");
      }
    } catch {
      /* 迁移异常绝不阻断启动 */
    }
    return { migrated, skipped: false };
  }

  function getMemory(id) {
    const r = db.prepare("SELECT * FROM memories WHERE id = ?").get(String(id || ""));
    return hydrateMemory(r);
  }

  function createMemory(input) {
    const content = redactSecrets(cleanContent(input && input.content, 400));
    if (!content) throw new Error("记忆正文不能为空");
    const rawSlot = normalizeSlotName(input && input.slot, "");
    const slot = VALID_SLOTS.has(rawSlot) ? rawSlot : "constraint";
    const scope = VALID_SCOPES.has(input && input.scope) ? input.scope : "session";
    const sessionId = String((input && input.sessionId) || (scope === "session" ? "unknown" : scope));
    const projectKey = normalizeProjectKey(input && (input.projectKey ?? input.cwd));
    const origin = String((input && input.origin) || "user");
    const tagsStr = serializeTags(input && input.tags);
    const userLocked = input && input.userLocked !== undefined ? (input.userLocked ? 1 : 0) : (origin === "user" ? 1 : 0);
    const sourceSeqs = Array.isArray(input && input.sourceSeqs)
      ? input.sourceSeqs.map((x) => Number(x)).filter((x) => Number.isFinite(x))
      : [];
    const id = (input && input.id) ? String(input.id) : makeId("mem");
    const supersedesId = (input && input.supersedesId) ? String(input.supersedesId) : null;
    const now = Date.now();
    const rec = inTx(() => {
      db.prepare(
        `INSERT INTO memories
         (id, session_id, scope, project_key, slot, content, tags, status, user_locked, origin, source_seqs, checkpoint_id, supersedes_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, sessionId, scope, projectKey, slot, content, tagsStr, userLocked, origin, JSON.stringify(sourceSeqs), (input && input.checkpointId) || null, supersedesId, now, now);
      const created = getMemory(id);
      if (origin === "user") logCuration(id, sessionId, "create", null, created);
      return created;
    });
    return rec;
  }

  /** 原子替代演化：将旧记忆归档并创建带 supersedes_id 血缘指针的新活跃记忆（支持跨轮/人工规则修订）。 */
  function supersedeMemory(oldId, input = {}) {
    const old = getMemory(oldId);
    if (!old) throw new Error("被替代的记忆条目不存在: " + oldId);
    const content = redactSecrets(cleanContent(input && input.content, 400));
    if (!content) throw new Error("新记忆正文不能为空");
    const rawSlot = normalizeSlotName(input && input.slot, "");
    const slot = VALID_SLOTS.has(rawSlot) ? rawSlot : old.slot;
    const scope = VALID_SCOPES.has(input && input.scope) ? input.scope : old.scope;
    const sessionId = String((input && input.sessionId) || old.sessionId);
    const projectKey = normalizeProjectKey((input && (input.projectKey ?? input.cwd)) ?? old.projectKey);
    const origin = String((input && input.origin) || "user");
    const tagsStr = serializeTags(mergeTags(old.tags, input && input.tags));
    const userLocked = input && input.userLocked !== undefined
      ? (input.userLocked ? 1 : 0)
      : (origin === "user" ? (old.userLocked ? 1 : 1) : 0);
    const autoProtected = (old.autoProtected || (slot === "constraint" && looksLikeHardConstraint(content))) ? 1 : 0;
    const survivalCount = Math.max(1, Number(old.survivalCount) || 1);
    const mergedSeqs = [...new Set([
      ...(Array.isArray(old.sourceSeqs) ? old.sourceSeqs : []),
      ...(Array.isArray(input && input.sourceSeqs) ? input.sourceSeqs.map(Number).filter(Number.isFinite) : []),
    ])].slice(-12);
    const newId = (input && input.id) ? String(input.id) : makeId("mem");
    const now = Date.now();
    return inTx(() => {
      db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?").run(now, old.id);
      db.prepare(
        `INSERT INTO memories
         (id, session_id, scope, project_key, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        newId, sessionId, scope, projectKey, slot, content, tagsStr,
        userLocked, autoProtected, survivalCount, origin,
        JSON.stringify(mergedSeqs), (input && input.checkpointId) || old.checkpointId || null,
        old.id, now, now,
      );
      const created = getMemory(newId);
      const superseded = getMemory(old.id);
      logCuration(newId, sessionId, "supersede", old, created);
      return { created, superseded };
    });
  }

  /** 查询记忆演化血缘链（向前回溯 supersedes_id 祖先 + 向后追踪替代后代，带防环保护）。 */
  function getMemoryLineage(id, maxDepth = 16) {
    const cur = getMemory(id);
    if (!cur) return null;
    const cap = Math.max(1, Math.min(64, Number(maxDepth) || 16));
    const visited = new Set([cur.id]);

    const ancestors = [];
    let cursor = cur;
    for (let i = 0; i < cap && cursor && cursor.supersedesId; i++) {
      if (visited.has(cursor.supersedesId)) break;
      const prev = getMemory(cursor.supersedesId);
      if (!prev) break;
      visited.add(prev.id);
      ancestors.push(prev);
      cursor = prev;
    }

    const descendants = [];
    const queue = [cur.id];
    const findNextStmt = db.prepare("SELECT * FROM memories WHERE supersedes_id = ? ORDER BY created_at ASC");
    while (queue.length && descendants.length < cap) {
      const parentId = queue.shift();
      const rows = findNextStmt.all(parentId);
      for (const r of rows) {
        if (!r || visited.has(r.id)) continue;
        visited.add(r.id);
        const m = hydrateMemory(r);
        descendants.push(m);
        queue.push(m.id);
        if (descendants.length >= cap) break;
      }
    }

    return {
      current: cur,
      ancestors,
      descendants,
      chain: [...ancestors.slice().reverse(), cur, ...descendants],
    };
  }

  function updateMemory(id, patch) {
    const cur = getMemory(id);
    if (!cur) throw new Error("记忆条目不存在: " + id);
    const p = patch && typeof patch === "object" ? patch : {};
    const nextContent = p.content !== undefined ? redactSecrets(cleanContent(p.content, 400)) : cur.content;
    if (!nextContent) throw new Error("记忆正文不能为空");
    const nextSlot = p.slot !== undefined && VALID_SLOTS.has(p.slot) ? p.slot : cur.slot;
    const nextScope = p.scope !== undefined && VALID_SCOPES.has(p.scope) ? p.scope : cur.scope;
    const nextProjectKey = (p.projectKey !== undefined || p.cwd !== undefined)
      ? normalizeProjectKey(p.projectKey !== undefined ? p.projectKey : p.cwd)
      : cur.projectKey;
    const nextStatus = p.status !== undefined && VALID_STATUSES.has(p.status) ? p.status : cur.status;
    const nextTags = p.tags !== undefined ? serializeTags(p.tags) : serializeTags(cur.tags);
    // 人工编辑正文自动置 user_locked=1（防止下次 LLM 蒸馏静默覆盖），除非显式传 userLocked:false
    const contentEdited = p.content !== undefined && nextContent !== cur.content;
    const nextLocked = p.userLocked !== undefined
      ? (p.userLocked ? 1 : 0)
      : (contentEdited ? 1 : (cur.userLocked ? 1 : 0));
    const nextAutoProtected = p.autoProtected !== undefined
      ? (p.autoProtected ? 1 : 0)
      : (cur.autoProtected ? 1 : 0);
    const nextSeqs = Array.isArray(p.sourceSeqs)
      ? p.sourceSeqs.map((x) => Number(x)).filter((x) => Number.isFinite(x))
      : cur.sourceSeqs;
    const now = Date.now();
    let op = "edit";
    if (p.status === "deleted" && cur.status !== "deleted") op = "delete";
    else if (p.status === "resolved" && cur.status !== "resolved") op = "resolve";
    else if (p.status === "active" && cur.status !== "active") op = "restore";
    else if (p.scope !== undefined && nextScope !== cur.scope) op = "scope";
    else if (p.userLocked !== undefined && !contentEdited) op = p.userLocked ? "lock" : "unlock";

    return inTx(() => {
      db.prepare(
        `UPDATE memories
         SET content = ?, tags = ?, slot = ?, scope = ?, project_key = ?, status = ?, user_locked = ?, auto_protected = ?, source_seqs = ?, updated_at = ?
         WHERE id = ?`
      ).run(nextContent, nextTags, nextSlot, nextScope, nextProjectKey, nextStatus, nextLocked, nextAutoProtected, JSON.stringify(nextSeqs), now, cur.id);
      const after = getMemory(cur.id);
      if (p.recordLog !== false) logCuration(cur.id, cur.sessionId, op, cur, after);
      return after;
    });
  }

  function undoLastCuration(sessionId = null) {
    // 跳过不可逆的 rollback_restore 审计记录，避免一次换页回滚永久阻塞后续正常人工修订撤销
    const row = sessionId
      ? db.prepare("SELECT * FROM curation_log WHERE session_id = ? AND op != 'rollback_restore' ORDER BY id DESC LIMIT 1").get(String(sessionId))
      : db.prepare("SELECT * FROM curation_log WHERE op != 'rollback_restore' ORDER BY id DESC LIMIT 1").get();
    if (!row) return { ok: false, reason: "nothing-to-undo" };
    const log = hydrateCuration(row);
    return inTx(() => {
      if (log.op === "create" && log.memoryId) {
        db.prepare("DELETE FROM memories WHERE id = ?").run(log.memoryId);
      } else if (log.op === "supersede" && log.before && log.memoryId) {
        const b = log.before;
        db.prepare("DELETE FROM memories WHERE id = ?").run(log.memoryId);
        db.prepare(
          `INSERT INTO memories
           (id, session_id, scope, project_key, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             scope=excluded.scope, project_key=excluded.project_key, slot=excluded.slot, content=excluded.content, tags=excluded.tags,
             status=excluded.status, user_locked=excluded.user_locked, auto_protected=excluded.auto_protected,
             survival_count=excluded.survival_count, source_seqs=excluded.source_seqs, supersedes_id=excluded.supersedes_id, updated_at=excluded.updated_at`
        ).run(
          b.id, b.sessionId, b.scope, normalizeProjectKey(b.projectKey), b.slot, b.content, serializeTags(b.tags), b.status,
          b.userLocked ? 1 : 0, b.autoProtected ? 1 : 0, Number(b.survivalCount) || 1,
          b.origin, JSON.stringify(b.sourceSeqs || []),
          b.checkpointId || null, b.supersedesId || null, b.createdAt || Date.now(), Date.now(),
        );
      } else if (log.before && log.memoryId) {
        const b = log.before;
        db.prepare(
          `INSERT INTO memories
           (id, session_id, scope, project_key, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             scope=excluded.scope, project_key=excluded.project_key, slot=excluded.slot, content=excluded.content, tags=excluded.tags,
             status=excluded.status, user_locked=excluded.user_locked, auto_protected=excluded.auto_protected,
             survival_count=excluded.survival_count, source_seqs=excluded.source_seqs, supersedes_id=excluded.supersedes_id, updated_at=excluded.updated_at`
        ).run(
          b.id, b.sessionId, b.scope, normalizeProjectKey(b.projectKey), b.slot, b.content, serializeTags(b.tags), b.status,
          b.userLocked ? 1 : 0, b.autoProtected ? 1 : 0, Number(b.survivalCount) || 1,
          b.origin, JSON.stringify(b.sourceSeqs || []),
          b.checkpointId || null, b.supersedesId || null, b.createdAt || Date.now(), Date.now(),
        );
      } else {
        return { ok: false, reason: "non-reversible-op", op: log.op };
      }
      db.prepare("DELETE FROM curation_log WHERE id = ?").run(log.id);
      return { ok: true, undone: log };
    });
  }

  /** 查询当前会话生效记忆（含当前会话 + project/global 跨会话活跃条目）。 */
  function listMemories(filter = {}) {
    const conds = [];
    const params = [];
    const status = filter.status === undefined ? "active" : filter.status;
    if (status && status !== "all") {
      conds.push("status = ?");
      params.push(String(status));
    }
    if (filter.sessionId) {
      if (filter.includeShared !== false) {
        const sf = sharedScopeFilter("", filter.projectKey ?? filter.cwd);
        conds.push(`(session_id = ? OR ${sf.sql})`);
        params.push(String(filter.sessionId), ...sf.params);
      } else {
        conds.push("session_id = ?");
        params.push(String(filter.sessionId));
      }
    } else if (filter.projectKey || filter.cwd) {
      const pk = normalizeProjectKey(filter.projectKey ?? filter.cwd);
      if (pk) {
        conds.push("(scope != 'project' OR project_key = ?)");
        params.push(pk);
      }
    }
    if (filter.scope && VALID_SCOPES.has(filter.scope)) {
      conds.push("scope = ?");
      params.push(filter.scope);
    }
    if (filter.slot && VALID_SLOTS.has(filter.slot)) {
      conds.push("slot = ?");
      params.push(filter.slot);
    }
    if (filter.lockedOnly) {
      conds.push("user_locked = 1");
    }
    if (filter.q && String(filter.q).trim()) {
      conds.push("content LIKE ? ESCAPE '\\'");
      params.push("%" + escapeLike(String(filter.q).trim()) + "%");
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(500, Number(filter.limit) || 200));
    const rows = db.prepare(
      `SELECT * FROM memories ${where}
       ORDER BY user_locked DESC,
         CASE scope WHEN 'global' THEN 0 WHEN 'project' THEN 1 ELSE 2 END ASC,
         updated_at DESC
       LIMIT ?`
    ).all(...params, lim);
    return rows.map(hydrateMemory);
  }

  /** FTS5 + CJK 子串双通道搜索（兼顾英文分词 BM25 排序与中文任意子串命中）。 */
  function searchMemories(query, opts = {}) {
    const raw = String(query || "").trim();
    const lim = Math.max(1, Math.min(100, Number(opts.limit) || 20));
    const sid = opts.sessionId ? String(opts.sessionId) : null;
    const pk = normalizeProjectKey(opts.projectKey ?? opts.cwd);
    if (!raw) return listMemories({ sessionId: sid, projectKey: pk, status: "active", limit: lim });

    const seen = new Set();
    const out = [];
    const sf = sharedScopeFilter("m", pk);
    const scopeClause = sid ? `AND (m.session_id = ? OR ${sf.sql})` : (pk ? `AND (m.scope != 'project' OR m.project_key = ?)` : "");
    const scopeParams = sid ? [sid, ...sf.params] : (pk ? [pk] : []);

    // 1) FTS5 词项匹配（英文/标识符/空格分词）
    const tokens = raw.split(/\s+/).map((t) => t.replace(/["'*^():-]/g, "")).filter((t) => t.length >= 2);
    if (tokens.length) {
      const ftsQuery = tokens.map((t) => `"${t}"`).join(" OR ");
      try {
        const sql = `SELECT m.* FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
                     WHERE memories_fts MATCH ? AND m.status = 'active' ${scopeClause}
                     ORDER BY bm25(memories_fts) LIMIT ?`;
        const rows = db.prepare(sql).all(ftsQuery, ...scopeParams, lim);
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          out.push(hydrateMemory(r));
        }
      } catch { /* FTS 语法容错 → 走 LIKE 兜底 */ }
    }

    // 2) CJK/短词 LIKE 兜底（保证中文子串 100% 召回；转义 %/_ 防标识符通配误命中）
    if (out.length < lim) {
      const terms = raw.split(/[\s,，。；;]+/).filter((t) => t.length >= 1).slice(0, 6);
      for (const term of terms) {
        const sql = `SELECT m.* FROM memories m WHERE m.status = 'active' AND m.content LIKE ? ESCAPE '\\' ${scopeClause}
                     ORDER BY m.user_locked DESC, m.updated_at DESC LIMIT ?`;
        const rows = db.prepare(sql).all("%" + escapeLike(term) + "%", ...scopeParams, lim - out.length);
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          out.push(hydrateMemory(r));
          if (out.length >= lim) break;
        }
        if (out.length >= lim) break;
      }
    }
    return out;
  }

  /** Push 自动召回专用候选池检索：仅查「当前工作集之外」的历史归档/已解决记忆 + 跨会话 project/global 活跃记忆。 */
  function searchRecallPool(query, opts = {}) {
    const raw = String(query || "").trim();
    const sid = opts.sessionId ? String(opts.sessionId) : "";
    const pk = normalizeProjectKey(opts.projectKey ?? opts.cwd);
    const lim = Math.max(1, Math.min(120, Number(opts.limit) || 48));
    const terms = Array.isArray(opts.terms) ? opts.terms.filter(Boolean).slice(0, 14) : [];
    const seen = new Set();
    const out = [];

    // 候选池条件：当前会话的 archived/resolved（排除已被活跃新记忆替代的过时规则，防止推翻的旧约束被召回复活），或跨会话 project/global 活跃记忆
    const sf = sharedScopeFilter("m", pk);
    const notSuperseded = "NOT EXISTS (SELECT 1 FROM memories nxt WHERE nxt.supersedes_id = m.id AND nxt.status = 'active')";
    const poolWhere = sid
      ? `((m.session_id = ? AND m.scope = 'session' AND m.status IN ('archived', 'resolved') AND ${notSuperseded}) OR (${sf.sql} AND m.status = 'active'))`
      : `((m.scope = 'session' AND m.status IN ('archived', 'resolved') AND ${notSuperseded}) OR (${sf.sql} AND m.status = 'active'))`;
    const poolParams = sid ? [sid, ...sf.params] : [...sf.params];
    const pushRows = (rows) => {
      for (const r of rows || []) {
        if (!r || seen.has(r.id)) continue;
        seen.add(r.id);
        out.push(hydrateMemory(r));
        if (out.length >= lim) break;
      }
    };

    // 1) FTS5 BM25 词项检索（英文/标识符/长词）
    const ftsTokens = (terms.length ? terms : raw.split(/\s+/))
      .map((t) => String(t || "").replace(/["'*^():\\-]/g, "").trim())
      .filter((t) => t.length >= 2)
      .slice(0, 10);
    if (ftsTokens.length) {
      const ftsQuery = ftsTokens.map((t) => `"${t}"`).join(" OR ");
      try {
        const sql = `SELECT m.* FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
                     WHERE memories_fts MATCH ? AND ${poolWhere}
                     ORDER BY bm25(memories_fts) LIMIT ?`;
        const rows = db.prepare(sql).all(ftsQuery, ...poolParams, lim);
        pushRows(rows);
      } catch { /* FTS 容错 → LIKE 兜底 */ }
    }

    // 2) CJK / 子串 LIKE 检索（拆分 session 与 shared 两分支 UNION ALL，确保命中各自复合索引而非全库扫表）
    const likeTerms = (terms.length ? terms : raw.split(/[\s,，。；;？?!！:：/]+/))
      .map((t) => String(t || "").trim())
      .filter((t) => t.length >= 2)
      .slice(0, 8);
    if (out.length < lim && likeTerms.length) {
      for (const term of likeTerms) {
        const pat = "%" + escapeLike(term) + "%";
        const remain = lim - out.length;
        const sql = sid
          ? `SELECT * FROM (
               SELECT m.* FROM memories m
               WHERE m.session_id = ? AND m.scope = 'session' AND m.status IN ('archived', 'resolved')
                 AND ${notSuperseded} AND (m.content LIKE ? ESCAPE '\\' OR m.tags LIKE ? ESCAPE '\\')
               UNION ALL
               SELECT m.* FROM memories m
               WHERE ${sf.sql} AND m.status = 'active'
                 AND (m.content LIKE ? ESCAPE '\\' OR m.tags LIKE ? ESCAPE '\\')
             ) ORDER BY user_locked DESC, updated_at DESC LIMIT ?`
          : `SELECT m.* FROM memories m
             WHERE ${poolWhere} AND (m.content LIKE ? ESCAPE '\\' OR m.tags LIKE ? ESCAPE '\\')
             ORDER BY m.user_locked DESC, m.updated_at DESC LIMIT ?`;
        const rows = sid
          ? db.prepare(sql).all(sid, pat, pat, ...sf.params, pat, pat, remain)
          : db.prepare(sql).all(...poolParams, pat, pat, remain);
        pushRows(rows);
        if (out.length >= lim) break;
      }
    }

    // 3) 若候选池规模较小且尚未凑满，补充最近归档/共享记忆交由上层细粒度 2-gram 精排
    if (out.length < Math.min(lim, 12)) {
      const cap = Math.min(lim - out.length, 16);
      const sql = sid
        ? `SELECT * FROM (
             SELECT m.* FROM memories m
             WHERE m.session_id = ? AND m.scope = 'session' AND m.status IN ('archived', 'resolved') AND ${notSuperseded}
             UNION ALL
             SELECT m.* FROM memories m
             WHERE ${sf.sql} AND m.status = 'active'
           ) ORDER BY user_locked DESC, updated_at DESC LIMIT ?`
        : `SELECT m.* FROM memories m
           WHERE ${poolWhere}
           ORDER BY m.user_locked DESC, m.updated_at DESC LIMIT ?`;
      const rows = sid
        ? db.prepare(sql).all(sid, ...sf.params, cap)
        : db.prepare(sql).all(...poolParams, cap);
      pushRows(rows);
    }

    return out;
  }

  /** Phase 3C：批量更新单条记忆的召回命中与引用反馈计数（用于贝叶斯平滑反馈加权）。 */
  function recordMemoryRecallOutcome({ hitIds = [], citedIds = [], now = Date.now() } = {}) {
    const hits = Array.isArray(hitIds) ? [...new Set(hitIds.map((x) => String(x || "").trim()).filter(Boolean))] : [];
    const cites = Array.isArray(citedIds) ? [...new Set(citedIds.map((x) => String(x || "").trim()).filter(Boolean))] : [];
    if (!hits.length && !cites.length) return { updatedHits: 0, updatedCites: 0 };
    const ts = Number(now) || Date.now();
    let updatedHits = 0;
    let updatedCites = 0;
    inTx(() => {
      if (hits.length) {
        const stmt = db.prepare("UPDATE memories SET recall_hits = recall_hits + 1, last_recalled_at = ? WHERE id = ?");
        for (const id of hits) {
          const r = stmt.run(ts, id);
          if (r && r.changes) updatedHits += 1;
        }
      }
      if (cites.length) {
        const stmt = db.prepare("UPDATE memories SET recall_cites = recall_cites + 1 WHERE id = ?");
        for (const id of cites) {
          const r = stmt.run(id);
          if (r && r.changes) updatedCites += 1;
        }
      }
    });
    return { updatedHits, updatedCites };
  }

  function recordRecallEvent(ev) {
    const id = String((ev && ev.id) || makeId("rc"));
    const now = Number(ev && ev.createdAt) || Date.now();
    const items = Array.isArray(ev && ev.items) ? ev.items : [];
    db.prepare(
      `INSERT OR REPLACE INTO recall_events
       (id, session_id, turn, cue, candidate_count, hit_count, injected_tokens, items_json, cited, cited_count, skip_reason, check_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      String((ev && ev.sessionId) || "unknown"),
      ev && ev.turn != null ? Number(ev.turn) : null,
      redactSecrets(String((ev && ev.cue) || "")).slice(0, 300),
      Number(ev && ev.candidateCount) || 0,
      Number(ev && ev.hitCount) || 0,
      Number(ev && ev.injectedTokens) || 0,
      JSON.stringify(items),
      ev && ev.cited ? 1 : 0,
      Number(ev && ev.citedCount) || 0,
      (ev && ev.skipReason) || null,
      Number(ev && ev.checkMs) || 0,
      now,
    );
    if ((Number(ev && ev.hitCount) || 0) > 0 && items.length > 0) {
      recordMemoryRecallOutcome({ hitIds: items.map((x) => x && x.id).filter(Boolean), now });
    }
    maybeTickLogMaintenance();
    return hydrateRecallEvent(db.prepare("SELECT * FROM recall_events WHERE id = ?").get(id));
  }

  function markRecallCited(id, citedCount = 1, citedIds = null) {
    const n = Math.max(0, Number(citedCount) || 0);
    db.prepare("UPDATE recall_events SET cited = ?, cited_count = ? WHERE id = ?")
      .run(n > 0 ? 1 : 0, n, String(id || ""));
    if (Array.isArray(citedIds) && citedIds.length > 0) {
      recordMemoryRecallOutcome({ citedIds });
    }
  }

  function listRecallEvents(filter = {}) {
    const conds = [];
    const params = [];
    if (filter.sessionId) { conds.push("session_id = ?"); params.push(String(filter.sessionId)); }
    if (filter.injectedOnly) { conds.push("hit_count > 0"); }
    if (Number.isFinite(Number(filter.sinceMs)) && Number(filter.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(filter.sinceMs)); }
    if (Number.isFinite(Number(filter.untilMs)) && Number(filter.untilMs) > 0) { conds.push("created_at <= ?"); params.push(Number(filter.untilMs)); }
    if (Number.isFinite(Number(filter.beforeTs)) && Number(filter.beforeTs) > 0) {
      conds.push(filter.beforeTsInclusive ? "created_at <= ?" : "created_at < ?");
      params.push(Number(filter.beforeTs));
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(1000, Number(filter.limit) || 50));
    return db.prepare(`SELECT * FROM recall_events ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, lim).map(hydrateRecallEvent);
  }

  function normalizeSidArg(arg) {
    if (arg == null) return null;
    if (typeof arg === "object") {
      const s = String(arg.sessionId || "").trim();
      return s || null;
    }
    const s = String(arg).trim();
    return s || null;
  }

  function getRecallSummary(sessionId = null) {
    const sid = normalizeSidArg(sessionId);
    const where = sid ? "WHERE session_id = ?" : "";
    const params = sid ? [sid] : [];
    const r = db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN hit_count > 0 THEN 1 ELSE 0 END) AS injected,
              SUM(hit_count) AS total_hits,
              SUM(CASE WHEN hit_count > 0 AND cited = 1 THEN 1 ELSE 0 END) AS cited_events,
              SUM(injected_tokens) AS total_tokens,
              AVG(check_ms) AS avg_ms
       FROM recall_events ${where}`
    ).get(...params);
    const injected = Number(r && r.injected) || 0;
    const totalHits = Number(r && r.total_hits) || 0;
    const citedEvents = Number(r && r.cited_events) || 0;
    return {
      totalChecks: Number(r && r.total) || 0,
      injectedCount: injected,
      totalHits,
      citedEvents,
      citationRate: injected > 0 ? Number((citedEvents / injected).toFixed(4)) : null,
      totalInjectedTokens: Number(r && r.total_tokens) || 0,
      avgMs: Math.round((Number(r && r.avg_ms) || 0) * 100) / 100,
    };
  }

  function getLockedMemories(sessionId, opts = {}) {
    return listMemories({
      sessionId,
      projectKey: opts && (opts.projectKey ?? opts.cwd),
      status: "active",
      lockedOnly: true,
      includeShared: true,
      limit: 200,
    });
  }

  /** 返回所有受宪法守门保护的活跃记忆（人工锁定 user_locked=1 ∪ 自动保护 auto_protected=1），支持按 projectKey 严格隔离。 */
  function getProtectedMemories(sessionId, opts = {}) {
    const sid = String(sessionId || "");
    const pk = normalizeProjectKey(opts && (opts.projectKey ?? opts.cwd));
    const sf = sharedScopeFilter("", pk);
    let rows;
    if (sid) {
      rows = db.prepare(
        `SELECT * FROM memories
         WHERE status = 'active' AND (user_locked = 1 OR auto_protected = 1)
           AND (session_id = ? OR ${sf.sql})
         ORDER BY user_locked DESC, auto_protected DESC, updated_at DESC LIMIT 200`
      ).all(sid, ...sf.params);
    } else if (pk) {
      rows = db.prepare(
        `SELECT * FROM memories
         WHERE status = 'active' AND (user_locked = 1 OR auto_protected = 1)
           AND (scope = 'global' OR (scope = 'project' AND project_key = ?))
         ORDER BY user_locked DESC, auto_protected DESC, updated_at DESC LIMIT 200`
      ).all(pk);
    } else {
      rows = db.prepare(
        `SELECT * FROM memories
         WHERE status = 'active' AND (user_locked = 1 OR auto_protected = 1)
         ORDER BY user_locked DESC, auto_protected DESC, updated_at DESC LIMIT 200`
      ).all();
    }
    return rows.map(hydrateMemory);
  }

  /** 返回某会话可见活跃记忆的轻量版本指纹（供 preDistillCache 校验用户在阅读空窗是否编辑/增删过记忆）。 */
  function getMemoryVersion(sessionId, opts = {}) {
    const sid = String(sessionId || "").trim();
    const pk = normalizeProjectKey(opts && (opts.projectKey ?? opts.cwd));
    const sf = sharedScopeFilter("", pk);
    const row = sid
      ? db.prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_u
           FROM memories WHERE status = 'active' AND (session_id = ? OR ${sf.sql})`
        ).get(sid, ...sf.params)
      : db.prepare("SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_u FROM memories WHERE status = 'active'").get();
    const curRow = sid
      ? db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM curation_log WHERE session_id = ? OR session_id IN ('global', 'project')").get(sid)
      : db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM curation_log").get();
    return `${Number(row && row.cnt) || 0}:${Number(row && row.max_u) || 0}:${Number(curRow && curRow.max_id) || 0}`;
  }

  /** Iter 6：低摩擦记忆提升建议——识别跨轮稳定存留的未锁定 constraint/decision，
   *  提示用户在工作台一键「锁定」或「升为项目共享」，打通宪法守门与跨会话自动召回闭环。 */
  function getPromotionSuggestions(sessionId, opts = {}) {
    const sid = String(sessionId || "");
    if (!sid) return [];
    const lim = Math.max(1, Math.min(20, Number(opts.limit) || 6));
    const rows = db.prepare(
      `SELECT * FROM memories
       WHERE session_id = ? AND scope = 'session' AND status = 'active'
         AND user_locked = 0 AND slot IN ('constraint', 'decision')
       ORDER BY updated_at DESC LIMIT 40`
    ).all(sid).map(hydrateMemory);
    const out = [];
    for (const m of rows) {
      const ageMs = Math.max(0, (m.updatedAt || 0) - (m.createdAt || 0));
      const multiEvidence = Array.isArray(m.sourceSeqs) && m.sourceSeqs.length >= 2;
      const longLived = ageMs >= 3 * 60 * 1000;
      if (!multiEvidence && !longLived && !opts.includeAll) continue;
      out.push({
        id: m.id,
        slot: m.slot,
        content: m.content,
        recommendedAction: m.slot === "constraint" ? "lock" : "promote-project",
        reason: m.slot === "constraint"
          ? "跨轮稳态约束：建议锁定，启用宪法级零丢失守门"
          : "跨轮关键决策：建议升为项目共享，供跨会话自动召回",
      });
      if (out.length >= lim) break;
    }
    return out;
  }

  /** 将一次 LLM 结构化蒸馏结果以增量事务写入 memories（永不覆盖 user_locked 条目，
   *  并对同槽位高相似微调条目执行原地演进合并，防止近似克隆污染 archived 召回池），返回精确 diff。 */
  function applyDistilledSlots(sessionId, parsed, opts = {}) {
    const sid = String(sessionId || "unknown");
    const projKey = normalizeProjectKey(opts && (opts.projectKey ?? opts.cwd));
    const checkpointId = opts.checkpointId || null;
    const itemOrigin = String(opts.origin || "llm");
    const defaultSeqs = Array.isArray(opts.sourceSeqs)
      ? opts.sourceSeqs.map((x) => Number(x)).filter((x) => Number.isFinite(x))
      : [];
    const now = Date.now();

    const incoming = [];
    const pushItem = (slot, text, seqs, tags) => {
      const c = redactSecrets(cleanContent(text, 300));
      if (!c) return;
      incoming.push({
        slot,
        content: c,
        key: slot + ":" + normKey(c),
        sourceSeqs: Array.isArray(seqs) && seqs.length ? seqs : defaultSeqs.slice(-6),
        tags: normalizeTags(tags, 8),
      });
    };
    const p = parsed || {};
    const iseq = (p.itemSeqs && typeof p.itemSeqs === "object") ? p.itemSeqs : {};
    const itag = (p.itemTags && typeof p.itemTags === "object") ? p.itemTags : {};
    if (p.goal) pushItem("goal", p.goal, p.goal_seqs || iseq.goal, p.goal_tags || itag.goal);
    const pushList = (slot, field) => {
      const arr = Array.isArray(p[field]) ? p[field] : [];
      const seqArr = Array.isArray(iseq[field]) ? iseq[field] : [];
      const tagArr = Array.isArray(itag[field]) ? itag[field] : [];
      arr.forEach((x, idx) => {
        if (typeof x === "string") pushItem(slot, x, seqArr[idx], tagArr[idx]);
        else if (x && x.text) pushItem(slot, x.text, x.seqs || seqArr[idx], x.tags || tagArr[idx]);
      });
    };
    pushList("constraint", "constraints");
    pushList("decision", "decisions");
    pushList("progress", "verified_state");
    pushList("progress", "progress");
    pushList("open_issue", "open_questions");
    pushList("open_issue", "open_issues");
    pushList("note", "notes");
    const nextActionText = p.next_action || p.next_step;
    if (nextActionText) {
      pushItem("next_step", nextActionText, p.next_action_seqs || p.next_step_seqs || iseq.next_step, p.next_action_tags || p.next_step_tags || itag.next_step);
    }

    return inTx(() => {
      const locked = getLockedMemories(sid, { projectKey: projKey });
      const lockedKeys = new Set(locked.map((m) => normKey(m.content)));
      const sf = sharedScopeFilter("", projKey);
      const sharedActive = db.prepare(
        `SELECT * FROM memories WHERE ${sf.sql} AND status = 'active'`
      ).all(...sf.params).map(hydrateMemory);
      const prevSession = db.prepare(
        "SELECT * FROM memories WHERE session_id = ? AND scope = 'session' AND status = 'active' AND user_locked = 0"
      ).all(sid).map(hydrateMemory);
      const prevByKey = new Map();
      const prevBySlot = new Map();
      for (const m of prevSession) {
        prevByKey.set(m.slot + ":" + normKey(m.content), m);
        if (!prevBySlot.has(m.slot)) prevBySlot.set(m.slot, []);
        prevBySlot.get(m.slot).push(m);
      }

      const keptIds = new Set();
      const autoPromote = opts.autoPromote !== false;
      const bumpSurvival = opts.bumpSurvival !== false;
      const archiveMissing = opts.archiveMissing !== false;
      const applyReplacements = opts.applyReplacements !== undefined ? !!opts.applyReplacements : archiveMissing;
      const diff = {
        added: [],
        updated: [],
        replaced: [],
        retired: [],
        removed: [],
        kept: [],
        promoted: [],
        lockedKept: locked.map((m) => ({ id: m.id, slot: m.slot, content: m.content })),
      };

      const ins = db.prepare(
        `INSERT INTO memories
         (id, session_id, scope, project_key, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const updKeep = db.prepare(
        "UPDATE memories SET tags = ?, scope = ?, project_key = ?, auto_protected = ?, survival_count = ?, checkpoint_id = ?, source_seqs = ?, updated_at = ? WHERE id = ?"
      );
      const updEvolve = db.prepare(
        "UPDATE memories SET content = ?, tags = ?, scope = ?, project_key = ?, auto_protected = ?, survival_count = ?, checkpoint_id = ?, source_seqs = ?, updated_at = ? WHERE id = ?"
      );

      const seenIn = new Set();

      // 0) Phase 3 Delta v2 显式替代演化（replace + supersedes_id）：
      //    支持安全演进非人工锁定的旧记忆（含 auto_protected=1），归档旧项并建立 supersedes_id 血缘链，根治新旧矛盾记忆并存。
      const rawReplacements = applyReplacements && Array.isArray(p.replacements) ? p.replacements : [];
      if (rawReplacements.length) {
        const archReplaced = db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?");
        for (const rep of rawReplacements) {
          if (!rep || !rep.oldId) continue;
          const old = getMemory(rep.oldId);
          if (!old || old.status !== "active" || old.userLocked) continue;
          // 作用域边界护栏：仅允许替代本会话记忆，或同项目 project 记忆（严禁跨项目或篡改 global）
          const sameSession = old.scope === "session" && old.sessionId === sid;
          const sameProject = old.scope === "project" && (!projKey || old.projectKey === projKey);
          if (!sameSession && !sameProject) continue;

          const targetSlot = VALID_SLOTS.has(rep.slot) ? rep.slot : old.slot;
          const newContent = redactSecrets(cleanContent(rep.content ?? rep.text, 400));
          if (!newContent || normKey(newContent) === normKey(old.content)) continue;
          const newKey = targetSlot + ":" + normKey(newContent);
          if (seenIn.has(newKey)) continue;
          if (lockedKeys.has(normKey(newContent)) || locked.some((lm) => memorySimilarity(lm.content, newContent).nearDup)) continue;

          const repSeqs = Array.isArray(rep.sourceSeqs) && rep.sourceSeqs.length
            ? rep.sourceSeqs.map(Number).filter(Number.isFinite)
            : defaultSeqs;
          const mergedSeqs = [...new Set([...(old.sourceSeqs || []), ...repSeqs])].slice(-12);
          const mergedTags = serializeTags(mergeTags(old.tags, rep.tags));
          const nextSurv = bumpSurvival ? ((old.survivalCount || 1) + 1) : (old.survivalCount || 1);
          const nextAutoProt = (old.autoProtected || (targetSlot === "constraint" && looksLikeHardConstraint(newContent))) ? 1 : 0;
          const nextScope = old.scope === "project" ? "project" : "session";
          const nextPk = projKey || old.projectKey || null;
          const newId = makeId("mem");

          archReplaced.run(now, old.id);
          ins.run(
            newId, sid, nextScope, nextPk, targetSlot, newContent, mergedTags,
            nextAutoProt, nextSurv, itemOrigin, JSON.stringify(mergedSeqs),
            checkpointId, old.id, now, now,
          );
          const created = getMemory(newId);
          logCuration(newId, sid, "supersede", old, created);

          keptIds.add(old.id);
          seenIn.add(newKey);
          diff.replaced.push({
            id: newId,
            supersedesId: old.id,
            slot: targetSlot,
            scope: nextScope,
            before: old.content,
            content: newContent,
            autoProtected: !!nextAutoProt,
          });
        }
      }

      // 0b) Schema v2 抗僵尸显式退役（retire）：允许归档已完结里程碑的非人工锁定、非硬约束旧项（含 auto_protected 决策/进展），全量审计入 curation_log
      const rawRetirements = applyReplacements && Array.isArray(p.retirements) ? p.retirements : [];
      if (rawRetirements.length) {
        const archRetired = db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?");
        for (const ret of rawRetirements) {
          if (!ret || !ret.id) continue;
          const old = getMemory(ret.id);
          if (!old || old.status !== "active" || old.userLocked || old.slot === "constraint") continue;
          const sameSession = old.scope === "session" && old.sessionId === sid;
          const sameProject = old.scope === "project" && (!projKey || old.projectKey === projKey);
          if (!sameSession && !sameProject) continue;
          archRetired.run(now, old.id);
          const after = { ...old, status: "archived", updatedAt: now, retireReason: ret.reason || "retired-by-delta" };
          logCuration(old.id, sid, "retire", old, after);
          keptIds.add(old.id);
          diff.retired.push({
            id: old.id,
            slot: old.slot,
            scope: old.scope,
            content: old.content,
            reason: ret.reason || "retired-by-delta",
          });
        }
      }

      for (const it of incoming) {
        if (seenIn.has(it.key)) continue;
        seenIn.add(it.key);
        // 已被人工锁定条目或已提升为同项目 project/global 共享记忆覆盖的项不再重复插入
        const nk = normKey(it.content);
        if (lockedKeys.has(nk) || locked.some((lm) => memorySimilarity(lm.content, it.content).nearDup)) continue;
        if (sharedActive.some((sm) => !keptIds.has(sm.id) && sm.slot === it.slot && memorySimilarity(sm.content, it.content).nearDup)) continue;

        const exist = prevByKey.get(it.key);
        if (exist && !keptIds.has(exist.id)) {
          keptIds.add(exist.id);
          const mergedSeqs = [...new Set([...(exist.sourceSeqs || []), ...it.sourceSeqs])].slice(-12);
          const mergedTags = serializeTags(mergeTags(exist.tags, it.tags));
          const nextSurv = bumpSurvival ? ((exist.survivalCount || 1) + 1) : (exist.survivalCount || 1);
          const nextAutoProt = (exist.autoProtected || (bumpSurvival && (exist.slot === "constraint" || exist.slot === "decision") && nextSurv >= 2)
            || (bumpSurvival && exist.slot === "constraint" && looksLikeHardConstraint(exist.content))) ? 1 : 0;
          const shouldPromote = autoPromote && bumpSurvival && exist.scope === "session" && exist.slot === "constraint" && nextAutoProt === 1 && nextSurv >= 3;
          const nextScope = shouldPromote ? "project" : exist.scope;
          const nextPk = projKey || exist.projectKey || null;
          updKeep.run(mergedTags, nextScope, nextPk, nextAutoProt, nextSurv, checkpointId, JSON.stringify(mergedSeqs), now, exist.id);
          if (shouldPromote) diff.promoted.push({ id: exist.id, slot: exist.slot, scope: nextScope, projectKey: nextPk, content: exist.content });
          diff.kept.push({ id: exist.id, slot: exist.slot, content: exist.content, autoProtected: !!nextAutoProt, survivalCount: nextSurv });
          continue;
        }

        // 同槽位高相似原地演进合并：避免 LLM 微调 1~2 字就制造 archived 克隆
        let bestOld = null;
        let bestScore = 0;
        for (const cand of (prevBySlot.get(it.slot) || [])) {
          if (keptIds.has(cand.id)) continue;
          const sim = memorySimilarity(cand.content, it.content);
          if (!sim.nearDup) continue;
          const rank = Math.max(sim.jaccard, sim.containment * 0.92);
          if (rank > bestScore) { bestScore = rank; bestOld = cand; }
        }
        if (bestOld) {
          keptIds.add(bestOld.id);
          const mergedSeqs = [...new Set([...(bestOld.sourceSeqs || []), ...it.sourceSeqs])].slice(-12);
          const mergedTags = serializeTags(mergeTags(bestOld.tags, it.tags));
          const nextSurv = bumpSurvival ? ((bestOld.survivalCount || 1) + 1) : (bestOld.survivalCount || 1);
          const nextAutoProt = (bestOld.autoProtected || (bumpSurvival && (bestOld.slot === "constraint" || bestOld.slot === "decision") && nextSurv >= 2)
            || (bumpSurvival && bestOld.slot === "constraint" && looksLikeHardConstraint(it.content))) ? 1 : 0;
          const shouldPromote = autoPromote && bumpSurvival && bestOld.scope === "session" && bestOld.slot === "constraint" && nextAutoProt === 1 && nextSurv >= 3;
          const nextScope = shouldPromote ? "project" : bestOld.scope;
          const nextPk = projKey || bestOld.projectKey || null;
          updEvolve.run(it.content, mergedTags, nextScope, nextPk, nextAutoProt, nextSurv, checkpointId, JSON.stringify(mergedSeqs), now, bestOld.id);
          if (shouldPromote) diff.promoted.push({ id: bestOld.id, slot: bestOld.slot, scope: nextScope, projectKey: nextPk, content: it.content });
          diff.updated.push({ id: bestOld.id, slot: bestOld.slot, before: bestOld.content, content: it.content });
          diff.kept.push({ id: bestOld.id, slot: bestOld.slot, content: it.content, evolved: true, autoProtected: !!nextAutoProt, survivalCount: nextSurv });
        } else {
          // 单例槽位（goal / next_step）：新值入库时自动归档同会话旧非锁定单例，防止同毫秒新旧并存
          if (it.slot === "goal" || it.slot === "next_step") {
            const archSingle = db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?");
            for (const oldSingle of (prevBySlot.get(it.slot) || [])) {
              if (!keptIds.has(oldSingle.id) && !oldSingle.userLocked) {
                archSingle.run(now, oldSingle.id);
                keptIds.add(oldSingle.id);
                diff.removed.push({ id: oldSingle.id, slot: oldSingle.slot, content: oldSingle.content });
              }
            }
          }
          const id = makeId("mem");
          const initAutoProt = (it.slot === "constraint" && looksLikeHardConstraint(it.content)) ? 1 : 0;
          ins.run(id, sid, "session", projKey, it.slot, it.content, serializeTags(it.tags), initAutoProt, 1, itemOrigin, JSON.stringify(it.sourceSeqs), checkpointId, null, now, now);
          diff.added.push({ id, slot: it.slot, content: it.content, autoProtected: !!initAutoProt });
        }
      }

      if (archiveMissing) {
        const arch = db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?");
        for (const old of prevSession) {
          if (!keptIds.has(old.id)) {
            // Tier 0b 护栏：auto_protected=1 的自动保护项绝不被 LLM 蒸馏静默归档（仅允许用户显式 unprotect/删除/解决）
            if (old.autoProtected) {
              keptIds.add(old.id);
              diff.kept.push({ id: old.id, slot: old.slot, content: old.content, autoProtected: true, guardRetained: true, survivalCount: old.survivalCount || 1 });
              continue;
            }
            arch.run(now, old.id);
            diff.removed.push({ id: old.id, slot: old.slot, content: old.content });
          }
        }
      }

      // 保护性封顶：限制单项目非人工锁定 scope='project' 活跃记忆上限，防止长期跨会话无限累积（user_locked=1 100% 豁免）
      const projectCap = Math.max(1, Number(opts.projectActiveMaxPerKey) || DEFAULT_RETENTION_CONFIG.projectActiveMaxPerKey);
      if (projKey) {
        db.prepare(
          `UPDATE memories SET status = 'archived', updated_at = ?
           WHERE id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (ORDER BY survival_count DESC, recall_cites DESC, updated_at DESC, id DESC) AS rn
               FROM memories
               WHERE scope = 'project' AND project_key = ? AND status = 'active' AND user_locked = 0
             ) WHERE rn > ?
           )`
        ).run(now, projKey, projectCap);
      }

      const activeMemories = listMemories({ sessionId: sid, projectKey: projKey, status: "active", includeShared: true, limit: 200 });
      return { memories: activeMemories, diff };
    });
  }

  /** 存量去重清理：合并并软删同会话同槽位中与 active 或更新 archived 高度重复的冗余 archived 克隆。 */
  function dedupeArchivedMemories(sessionId = null) {
    const rows = sessionId
      ? db.prepare("SELECT * FROM memories WHERE session_id = ? AND status IN ('active', 'archived') ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END ASC, updated_at DESC").all(String(sessionId)).map(hydrateMemory)
      : db.prepare("SELECT * FROM memories WHERE status IN ('active', 'archived') ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END ASC, updated_at DESC").all().map(hydrateMemory);
    const byGroup = new Map();
    for (const m of rows) {
      const k = m.sessionId + "::" + m.slot;
      if (!byGroup.has(k)) byGroup.set(k, []);
      byGroup.get(k).push(m);
    }
    let merged = 0;
    let deleted = 0;
    const now = Date.now();
    inTx(() => {
      const updSurvivor = db.prepare("UPDATE memories SET source_seqs = ?, tags = ?, updated_at = ? WHERE id = ?");
      const delDup = db.prepare("UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ?");
      for (const items of byGroup.values()) {
        const survivors = [];
        for (const m of items) {
          if (m.status === "active") {
            survivors.push(m);
            continue;
          }
          // m 是 archived：检查是否与已保留的 active 或更新的 archived 近似重复
          const match = survivors.find((s) => memorySimilarity(s.content, m.content).nearDup);
          if (match) {
            const nextSeqs = [...new Set([...(match.sourceSeqs || []), ...(m.sourceSeqs || [])])].slice(-12);
            const nextTags = mergeTags(match.tags, m.tags);
            match.sourceSeqs = nextSeqs;
            match.tags = nextTags;
            updSurvivor.run(JSON.stringify(nextSeqs), serializeTags(nextTags), now, match.id);
            delDup.run(now, m.id);
            merged += 1;
            deleted += 1;
          } else {
            survivors.push(m);
          }
        }
      }
    });
    return { merged, deleted };
  }

  /** Phase 3D：拍摄换页前会话（及同项目共享）活跃记忆轻量快照，供可逆换页原子还原。 */
  function captureSessionMemoriesSnapshot(sessionId, opts = {}) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const pk = normalizeProjectKey(opts && (opts.projectKey ?? opts.cwd));
    const rows = pk
      ? db.prepare(
          `SELECT id, session_id, scope, project_key, slot, content, tags, status, user_locked,
                  auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id,
                  recall_hits, recall_cites, last_recalled_at, created_at, updated_at
           FROM memories
           WHERE status = 'active' AND (session_id = ? OR (scope = 'project' AND project_key = ?))
           ORDER BY updated_at DESC LIMIT 200`
        ).all(sid, pk)
      : db.prepare(
          `SELECT id, session_id, scope, project_key, slot, content, tags, status, user_locked,
                  auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id,
                  recall_hits, recall_cites, last_recalled_at, created_at, updated_at
           FROM memories
           WHERE status = 'active' AND session_id = ?
           ORDER BY updated_at DESC LIMIT 200`
        ).all(sid);
    return JSON.stringify(rows);
  }

  /** Phase 3D：按给定快照 JSON 原子还原记忆态（供 rollbackCheckpoint 与 apply-failed 补偿共用）。 */
  function restoreMemoriesFromSnapshotJson(sessionId, snapshotJson, checkpointId, opts = {}) {
    const snapRows = parseJsonSafe(snapshotJson, null);
    if (!Array.isArray(snapRows)) return { restored: false, reason: "invalid-memory-snapshot" };
    const cpId = String(checkpointId || "").trim();
    const sid = String(sessionId || "").trim();
    const now = Date.now();
    const snapIds = new Set(snapRows.map((r) => r && r.id).filter(Boolean));
    let revertedCreatedCount = 0;
    let restoredCount = 0;
    let skippedUserLocked = 0;

    inTx(() => {
      if (cpId) {
        const createdByCk = db.prepare(
          "SELECT id, user_locked FROM memories WHERE checkpoint_id = ?"
        ).all(cpId);
        const softDel = db.prepare("UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ?");
        for (const m of createdByCk) {
          if (!m || snapIds.has(m.id)) continue;
          if (m.user_locked) { skippedUserLocked += 1; continue; }
          softDel.run(now, m.id);
          revertedCreatedCount += 1;
        }
      }

      const upsert = db.prepare(
        `INSERT INTO memories
         (id, session_id, scope, project_key, slot, content, tags, status, user_locked,
          auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id,
          recall_hits, recall_cites, last_recalled_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           scope=excluded.scope, project_key=excluded.project_key, slot=excluded.slot,
           content=excluded.content, tags=excluded.tags, status=excluded.status,
           auto_protected=excluded.auto_protected, survival_count=excluded.survival_count,
           source_seqs=excluded.source_seqs, checkpoint_id=excluded.checkpoint_id,
           supersedes_id=excluded.supersedes_id, updated_at=excluded.updated_at`
      );
      const checkLock = db.prepare("SELECT user_locked, content, updated_at FROM memories WHERE id = ?");
      for (const s of snapRows) {
        if (!s || !s.id) continue;
        const cur = checkLock.get(s.id);
        // 严格保护换页后人工锁定项（含：换页后新锁定的项，或原本已锁定且在换页后又被人工编辑修改正文的项）
        if (cur && cur.user_locked && (!s.user_locked || cur.content !== s.content)) {
          skippedUserLocked += 1;
          continue;
        }
        upsert.run(
          s.id, s.session_id, s.scope, s.project_key ?? null, s.slot, s.content, s.tags || "",
          s.status || "active", s.user_locked ? 1 : 0, s.auto_protected ? 1 : 0,
          Number(s.survival_count) || 1, s.origin || "llm", s.source_seqs || "[]",
          s.checkpoint_id || null, s.supersedes_id || null,
          Number(s.recall_hits) || 0, Number(s.recall_cites) || 0, Number(s.last_recalled_at) || 0,
          Number(s.created_at) || now, now,
        );
        restoredCount += 1;
      }

      if (opts.recordCuration !== false) {
        logCuration(cpId || null, sid || null, "rollback_restore", null, {
          checkpointId: cpId || null,
          restoredCount,
          revertedCreatedCount,
          skippedUserLocked,
        });
      }
    });

    return { restored: true, checkpointId: cpId || null, restoredCount, revertedCreatedCount, skippedUserLocked };
  }

  /** Phase 3D：原子回滚指定换页写入的记忆态（软删本次换页新建的非锁定记忆，按快照还原旧记忆；绝不覆盖换页后人工锁定项）。 */
  function restoreSessionMemoriesSnapshot(checkpointId) {
    const cpId = String(checkpointId || "").trim();
    if (!cpId) return { restored: false, reason: "missing-checkpoint-id" };
    const row = db.prepare("SELECT id, session_id, memories_snapshot_json FROM checkpoints WHERE id = ?").get(cpId);
    if (!row) return { restored: false, reason: "checkpoint-not-found" };
    if (!row.memories_snapshot_json) return { restored: false, reason: "no-memory-snapshot" };
    return restoreMemoriesFromSnapshotJson(row.session_id, row.memories_snapshot_json, cpId, { recordCuration: true });
  }

  function recordCheckpoint(rec) {
    const id = String((rec && rec.id) || makeId("ck"));
    const now = Number(rec && rec.createdAt) || Date.now();
    const snrBefore = rec && rec.snrBefore != null && Number.isFinite(Number(rec.snrBefore))
      ? Number(Number(rec.snrBefore).toFixed(4)) : null;
    const snrAfter = rec && rec.snrAfter != null && Number.isFinite(Number(rec.snrAfter))
      ? Number(Number(rec.snrAfter).toFixed(4)) : null;
    const pressureRatioBefore = rec && rec.pressureRatioBefore != null && Number.isFinite(Number(rec.pressureRatioBefore))
      ? Number(Number(rec.pressureRatioBefore).toFixed(4)) : null;
    const reReadMisses = Math.max(0, Math.round(Number(rec && rec.reReadMisses) || 0));
    const reReadTargetsJson = Array.isArray(rec && rec.reReadTargets) && rec.reReadTargets.length > 0
      ? JSON.stringify(rec.reReadTargets.slice(0, 64))
      : (rec && typeof rec.reReadTargetsJson === "string" && rec.reReadTargetsJson.length > 0 ? rec.reReadTargetsJson : null);
    const llmInputTokens = Math.max(0, Math.round(Number(rec && rec.llmInputTokens) || 0));
    const llmOutputTokens = Math.max(0, Math.round(Number(rec && rec.llmOutputTokens) || 0));
    const llmCachedTokens = Math.min(llmInputTokens, Math.max(0, Math.round(Number(rec && rec.llmCachedTokens) || 0)));
    const usageSource = (rec && rec.usageSource) ? String(rec.usageSource) : null;
    const memoriesSnapshotJson = (rec && typeof rec.memoriesSnapshotJson === "string" && rec.memoriesSnapshotJson.length > 0)
      ? rec.memoriesSnapshotJson : null;
    const preFoldSeq = (rec && rec.preFoldSeq != null && Number.isFinite(Number(rec.preFoldSeq)))
      ? Math.round(Number(rec.preFoldSeq)) : null;
    const rollbackKind = (rec && rec.rollbackKind) ? String(rec.rollbackKind) : null;
    db.prepare(
      `INSERT OR REPLACE INTO checkpoints
       (id, session_id, official_compaction_id, trigger_source, trigger_basis, distill_mode,
        provider, model, reasoning_effort, status, skip_reason, shadow_start_seq, shadow_end_seq,
        shadowed_count, before_tokens, after_tokens, working_set, diff_json, snapshot_path,
        duration_ms, snr_before, snr_after, pressure_ratio_before, re_read_misses, re_read_targets_json,
        llm_input_tokens, llm_output_tokens, llm_cached_tokens, usage_source, memories_snapshot_json,
        pre_fold_seq, rollback_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      String(rec.sessionId || "unknown"),
      rec.officialCompactionId || null,
      String(rec.triggerSource || "unknown"),
      rec.triggerBasis || null,
      String(rec.distillMode || "rules"),
      rec.provider || null,
      rec.model || null,
      rec.reasoningEffort || null,
      String(rec.status || "applied"),
      rec.skipReason || null,
      rec.shadowStartSeq != null ? Number(rec.shadowStartSeq) : null,
      rec.shadowEndSeq != null ? Number(rec.shadowEndSeq) : null,
      Number(rec.shadowedCount) || 0,
      Number(rec.beforeTokens) || 0,
      Number(rec.afterTokens) || 0,
      rec.workingSet || null,
      rec.diff ? JSON.stringify(rec.diff) : null,
      rec.snapshotPath || null,
      Number(rec.durationMs) || 0,
      snrBefore,
      snrAfter,
      pressureRatioBefore,
      reReadMisses,
      reReadTargetsJson,
      llmInputTokens,
      llmOutputTokens,
      llmCachedTokens,
      usageSource,
      memoriesSnapshotJson,
      preFoldSeq,
      rollbackKind,
      now,
    );
    maybeAutoMaintain();
    return id;
  }

  function recordReReadMiss(checkpointId, delta = 1) {
    const cid = String(checkpointId || "").trim();
    const inc = Math.max(1, Math.round(Number(delta) || 1));
    if (!cid) return null;
    const r = db.prepare("UPDATE checkpoints SET re_read_misses = re_read_misses + ? WHERE id = ?").run(inc, cid);
    if (!r || !r.changes) return null;
    const row = db.prepare("SELECT id, re_read_misses FROM checkpoints WHERE id = ?").get(cid);
    return row ? { id: row.id, reReadMisses: Number(row.re_read_misses) || 0 } : null;
  }

  function getCheckpoint(id) {
    return hydrateCheckpoint(db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(String(id || "")));
  }

  /** 返回会话最新工作集换页记录（Iter 5/8 修复：默认排除 tool-prune 轮内瘦身与 adopt-readonly 只读建基，
   *  防止 gate.js / 会话摘要把工具残留或未改写 surface 的只读建基误读为工作集换页）。 */
  function getLatestCheckpoint(sessionId, status = "applied", opts = {}) {
    const excludePrune = !(opts && opts.includePrune === true);
    const pruneClause = excludePrune ? " AND distill_mode NOT IN ('tool-prune', 'image-offload', 'adopt-readonly')" : "";
    const row = status
      ? db.prepare(`SELECT * FROM checkpoints WHERE session_id = ? AND status = ?${pruneClause} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
          .get(String(sessionId), String(status))
      : db.prepare(`SELECT * FROM checkpoints WHERE session_id = ?${pruneClause} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
          .get(String(sessionId));
    return hydrateCheckpoint(row);
  }

  function listCheckpoints(opts = {}) {
    const conds = [];
    const params = [];
    if (opts.sessionId) { conds.push("session_id = ?"); params.push(String(opts.sessionId)); }
    if (Number.isFinite(Number(opts.sinceMs)) && Number(opts.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(opts.sinceMs)); }
    if (Number.isFinite(Number(opts.untilMs)) && Number(opts.untilMs) > 0) { conds.push("created_at <= ?"); params.push(Number(opts.untilMs)); }
    if (Number.isFinite(Number(opts.beforeTs)) && Number(opts.beforeTs) > 0) {
      conds.push(opts.beforeTsInclusive ? "created_at <= ?" : "created_at < ?");
      params.push(Number(opts.beforeTs));
    }
    if (opts.onlyAnomaly) {
      conds.push("(status = 'rolled_back' OR (status = 'skipped' AND (skip_reason LIKE '%fail%' OR skip_reason LIKE '%error%' OR skip_reason LIKE '%timeout%')))");
    } else if (opts.hideNoise) {
      conds.push("status != 'skipped'");
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(1000, Number(opts.limit) || 50));
    const rows = db.prepare(`SELECT * FROM checkpoints ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, lim);
    return rows.map(hydrateCheckpoint);
  }

  function markCheckpointStatus(id, status) {
    db.prepare("UPDATE checkpoints SET status = ? WHERE id = ?").run(String(status), String(id));
  }

  function recordGateEvent(ev) {
    const now = Number(ev && ev.createdAt) || Date.now();
    db.prepare(
      `INSERT INTO gate_events
       (session_id, turn, step, verdict, count, reasons_json, criteria_json, readings_json, check_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      String((ev && ev.sessionId) || "unknown"),
      ev && ev.turn != null ? Number(ev.turn) : null,
      ev && ev.step != null ? Number(ev.step) : null,
      String((ev && ev.verdict) || "optimal"),
      Number(ev && ev.count) || 1,
      JSON.stringify((ev && ev.reasons) || []),
      JSON.stringify((ev && ev.criteria) || {}),
      JSON.stringify((ev && ev.readings) || {}),
      Number(ev && ev.checkMs) || 0,
      now,
    );
    maybeTickLogMaintenance();
  }

  function listGateEvents(opts = {}) {
    const conds = [];
    const params = [];
    if (opts.sessionId) { conds.push("session_id = ?"); params.push(String(opts.sessionId)); }
    if (Number.isFinite(Number(opts.sinceMs)) && Number(opts.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(opts.sinceMs)); }
    if (Number.isFinite(Number(opts.untilMs)) && Number(opts.untilMs) > 0) { conds.push("created_at <= ?"); params.push(Number(opts.untilMs)); }
    if (Number.isFinite(Number(opts.beforeTs)) && Number(opts.beforeTs) > 0) {
      conds.push(opts.beforeTsInclusive ? "created_at <= ?" : "created_at < ?");
      params.push(Number(opts.beforeTs));
    }
    if (opts.onlyAnomaly || opts.hideNoise) {
      conds.push("verdict NOT IN ('optimal', 'optimal_agg')");
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(1000, Number(opts.limit) || 50));
    const rows = db.prepare(`SELECT * FROM gate_events ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, lim);
    return rows.map(hydrateGateEvent);
  }

  function getGateSummary(sessionId = null) {
    const sid = normalizeSidArg(sessionId);
    const sql = sid
      ? `SELECT verdict, SUM(count) AS total, AVG(check_ms) AS avg_ms, MAX(created_at) AS last_at
         FROM gate_events WHERE session_id = ? GROUP BY verdict`
      : `SELECT verdict, SUM(count) AS total, AVG(check_ms) AS avg_ms, MAX(created_at) AS last_at
         FROM gate_events GROUP BY verdict`;
    const rows = sid ? db.prepare(sql).all(sid) : db.prepare(sql).all();
    const out = { checks: 0, optimal: 0, suboptimal: 0, timeouts: 0, avgMs: 0, lastAt: 0 };
    let weightedMs = 0;
    for (const r of rows) {
      const n = Number(r.total) || 0;
      const ms = Number(r.avg_ms) || 0;
      if (r.verdict === "optimal" || r.verdict === "optimal_agg") {
        out.optimal += n; out.checks += n; weightedMs += n * ms;
      } else if (r.verdict === "suboptimal") {
        out.suboptimal += n; out.checks += n; weightedMs += n * ms;
      } else if (r.verdict === "timeout") {
        out.timeouts += n; out.checks += n; weightedMs += n * ms;
      }
      out.lastAt = Math.max(out.lastAt, Number(r.last_at) || 0);
    }
    out.avgMs = out.checks ? Math.round((weightedMs / out.checks) * 100) / 100 : 0;
    return out;
  }

  function listCurationLog(opts = {}) {
    const conds = [];
    const params = [];
    if (opts.sessionId) { conds.push("session_id = ?"); params.push(String(opts.sessionId)); }
    if (Number.isFinite(Number(opts.sinceMs)) && Number(opts.sinceMs) > 0) { conds.push("created_at >= ?"); params.push(Number(opts.sinceMs)); }
    if (Number.isFinite(Number(opts.untilMs)) && Number(opts.untilMs) > 0) { conds.push("created_at <= ?"); params.push(Number(opts.untilMs)); }
    if (Number.isFinite(Number(opts.beforeTs)) && Number(opts.beforeTs) > 0) {
      conds.push(opts.beforeTsInclusive ? "created_at <= ?" : "created_at < ?");
      params.push(Number(opts.beforeTs));
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(200, Number(opts.limit) || 50));
    const rows = db.prepare(`SELECT * FROM curation_log ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, lim);
    return rows.map(hydrateCuration);
  }

  /** 单会话全周期多轮节约账单游标分页（不截断、不查总条数，与 getCockpitAnalytics ROI 核算口径 1:1 同源）。 */
  function listSessionSavingsEvents(opts = {}) {
    const sid = opts.sessionId ? String(opts.sessionId).trim() : "";
    if (!sid) return { events: [], hasMore: false, nextBeforeTs: null, nextBeforeId: "" };
    const lim = Math.max(1, Math.min(200, Number(opts.limit) || 30));
    const beforeTs = Number(opts.beforeTs) > 0 ? Number(opts.beforeTs) : 0;
    const beforeId = String(opts.beforeId || "").trim();
    const now = Number(opts.now) || Date.now();
    const MIN_MS = 60 * 1000;
    const DAY_MS = 24 * 3600 * 1000;

    const ckRows = db.prepare(
      `SELECT id, trigger_source, distill_mode, before_tokens, after_tokens,
              llm_input_tokens, llm_output_tokens, llm_cached_tokens, created_at
       FROM checkpoints
       WHERE session_id = ? AND status = 'applied'
       ORDER BY created_at ASC, rowid ASC`
    ).all(sid);
    if (!ckRows.length) return { events: [], hasMore: false, nextBeforeTs: null, nextBeforeId: "" };

    const ticks = db.prepare(
      `SELECT count, created_at FROM gate_events WHERE session_id = ? ORDER BY created_at ASC`
    ).all(sid).map((r) => ({ ts: Number(r.created_at) || 0, count: Number(r.count) || 1 }));

    const sumGateStepsInWindow = (startExclusive, endInclusive) => {
      if (!ticks.length || endInclusive <= startExclusive) return 0;
      let lo = 0, hi = ticks.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ticks[mid].ts <= startExclusive) lo = mid + 1;
        else hi = mid;
      }
      let sum = 0;
      for (let i = lo; i < ticks.length && ticks[i].ts <= endInclusive; i++) {
        sum += ticks[i].count;
      }
      return sum;
    };

    const pageTsList = [];
    const evList = ckRows.map((r) => {
      const isPrune = r.trigger_source === "intra-turn-prune" || r.distill_mode === "tool-prune";
      const before = Number(r.before_tokens) || 0;
      const after = Number(r.after_tokens) || 0;
      const saved = Math.max(0, before - after);
      const ts = Number(r.created_at) || 0;
      const recIn = Math.max(0, Number(r.llm_input_tokens) || 0);
      const recOut = Math.max(0, Number(r.llm_output_tokens) || 0);
      const recCached = Math.min(recIn, Math.max(0, Number(r.llm_cached_tokens) || 0));
      const dmStr = String(r.distill_mode || "");
      let rowIn = recIn;
      let rowOut = recOut;
      if (!isPrune && dmStr.startsWith("llm") && recIn === 0 && recOut === 0) {
        rowIn = dmStr === "llm-delta" ? 7000 : (dmStr === "llm-predistill" ? 9000 : 10800);
        rowOut = dmStr === "llm-delta" ? 500 : (dmStr === "llm-predistill" ? 1000 : 1200);
      }
      if (!isPrune) pageTsList.push(ts);
      return {
        id: String(r.id || ""),
        ts,
        isPrune,
        triggerSource: r.trigger_source || "unknown",
        distillMode: r.distill_mode || "unknown",
        before,
        after,
        saved,
        rowIn,
        rowOut,
        recCached,
      };
    });

    let pagePtr = 0;
    const detailed = [];
    for (const ev of evList) {
      while (pagePtr < pageTsList.length && pageTsList[pagePtr] <= ev.ts) pagePtr += 1;
      const nextPageTs = pagePtr < pageTsList.length ? pageTsList[pagePtr] : now;
      const endTs = ev.isPrune ? Math.min(nextPageTs, ev.ts + 30 * MIN_MS) : nextPageTs;
      const observedSteps = sumGateStepsInWindow(ev.ts, endTs);
      const agedFallback = observedSteps === 0 && (now - ev.ts) > DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays * DAY_MS;

      const mt = computeMultiTurnEventRoi({
        savedTokens: ev.saved,
        afterTokens: ev.after,
        llmInputTokens: ev.rowIn,
        llmOutputTokens: ev.rowOut,
        cachedInputTokens: ev.recCached,
        isPrune: ev.isPrune,
        observedSteps,
        agedFallback,
      });
      detailed.push({
        id: ev.id,
        ts: ev.ts,
        isPrune: ev.isPrune,
        triggerSource: ev.triggerSource,
        distillMode: ev.distillMode,
        beforeTokens: ev.before,
        afterTokens: ev.after,
        savedTokens: ev.saved,
        observedSteps: mt.observedSteps,
        effectiveSteps: mt.effectiveSteps,
        wasCapped: mt.wasCapped,
        stepsSource: mt.stepsSource,
        distillRawTokens: mt.distillRawTokens,
        distillWeightedCost: mt.distillWeightedCost,
        kvPenalty: mt.kvPenalty,
        realPromptNetSaved: mt.realPromptNetSaved,
        realKvNetSaved: mt.realKvNetSaved,
        paidBackPrompt: mt.paidBackPrompt,
        paidBackKv: mt.paidBackKv,
        tailUnpaid: mt.tailUnpaid,
        roiMultiple: mt.roiMultiple,
      });
    }

    detailed.sort((a, b) => {
      const dt = (b.ts || 0) - (a.ts || 0);
      if (dt !== 0) return dt;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });

    const afterCursor = beforeTs > 0
      ? detailed.filter((ev) => (ev.ts || 0) < beforeTs || (beforeId && (ev.ts || 0) === beforeTs && ev.id < beforeId))
      : detailed;

    const hasMore = afterCursor.length > lim;
    const page = afterCursor.slice(0, lim);
    const tail = hasMore && page.length ? page[page.length - 1] : null;
    return {
      events: page,
      hasMore,
      nextBeforeTs: tail ? tail.ts : null,
      nextBeforeId: tail ? tail.id : "",
    };
  }

  /** 按会话汇总统计（供工作台顶部会话选择器与全局概览）。 */
  function listSessionSummaries() {
    const map = new Map();
    const touch = (sid) => {
      if (!sid || sid === "global" || sid === "project") return null;
      let s = map.get(sid);
      if (!s) {
        s = {
          sessionId: sid,
          activeMemories: 0,
          lockedMemories: 0,
          appliedCheckpoints: 0,
          skippedCheckpoints: 0,
          lastCheckpointAt: 0,
          lastDistillMode: null,
          lastBeforeTokens: 0,
          lastAfterTokens: 0,
          lastGateVerdict: null,
          lastGateAt: 0,
          lastActivityAt: 0,
        };
        map.set(sid, s);
      }
      return s;
    };
    for (const r of db.prepare(
      `SELECT session_id, COUNT(*) AS cnt, SUM(user_locked) AS locked_cnt, MAX(updated_at) AS last_at
       FROM memories WHERE status = 'active' AND scope = 'session' GROUP BY session_id`
    ).all()) {
      const s = touch(r.session_id);
      if (!s) continue;
      s.activeMemories = Number(r.cnt) || 0;
      s.lockedMemories = Number(r.locked_cnt) || 0;
      s.lastActivityAt = Math.max(s.lastActivityAt, Number(r.last_at) || 0);
    }
    const latestAppliedBySid = new Map();
    for (const r of db.prepare(
      `SELECT session_id, distill_mode, before_tokens, after_tokens
       FROM (
         SELECT session_id, distill_mode, before_tokens, after_tokens,
                ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
         FROM checkpoints
         WHERE status = 'applied' AND distill_mode NOT IN ('tool-prune', 'adopt-readonly')
       ) WHERE rn = 1`
    ).all()) {
      latestAppliedBySid.set(r.session_id, r);
    }
    for (const r of db.prepare(
      `SELECT session_id,
              SUM(CASE WHEN status = 'applied' THEN 1 ELSE 0 END) AS applied_n,
              SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_n,
              MAX(created_at) AS last_at
       FROM checkpoints GROUP BY session_id`
    ).all()) {
      const s = touch(r.session_id);
      if (!s) continue;
      s.appliedCheckpoints = Number(r.applied_n) || 0;
      s.skippedCheckpoints = Number(r.skipped_n) || 0;
      s.lastCheckpointAt = Number(r.last_at) || 0;
      s.lastActivityAt = Math.max(s.lastActivityAt, s.lastCheckpointAt);
      const latest = latestAppliedBySid.get(r.session_id);
      if (latest) {
        s.lastDistillMode = latest.distill_mode || null;
        s.lastBeforeTokens = Number(latest.before_tokens) || 0;
        s.lastAfterTokens = Number(latest.after_tokens) || 0;
      }
    }
    for (const r of db.prepare(
      `SELECT g.session_id, g.verdict, g.created_at
       FROM gate_events g
       INNER JOIN (SELECT session_id, MAX(id) AS max_id FROM gate_events GROUP BY session_id) m
         ON g.id = m.max_id`
    ).all()) {
      const s = touch(r.session_id);
      if (!s) continue;
      s.lastGateVerdict = r.verdict;
      s.lastGateAt = Number(r.created_at) || 0;
      s.lastActivityAt = Math.max(s.lastActivityAt, s.lastGateAt);
    }
    return [...map.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  const {
    maybeTickLogMaintenance,
    walCheckpoint,
    maybeAutoMaintain,
    previewMaintenance,
    pruneNoiseLogs,
    pruneRetention,
    compactDatabase,
  } = createStoreMaintenance({
    db,
    dbPath,
    inTx,
    retentionConfig: DEFAULT_RETENTION_CONFIG,
  });

  const { getCockpitAnalytics } = createStoreAnalytics({
    db,
    retentionConfig: DEFAULT_RETENTION_CONFIG,
    parseJsonSafe,
    normalizeProjectKey,
    getSessionProjectKey,
    sharedScopeFilter,
    stats,
  });

  /**
   * 跨会话项目记忆冲突候选查询（纯只读，绝不静默修改或覆盖任何记忆）。
   * 严格按 project_key 隔离，仅扫描同项目活跃 project 记忆（可选包含同会话 session 记忆）。
   */
  function findProjectMemoryConflicts(candidate = {}, opts = {}) {
    const content = cleanContent(candidate && candidate.content, 400);
    if (!content) return [];
    const slot = normalizeSlotName(candidate && candidate.slot, "constraint");
    const pk = normalizeProjectKey(opts.projectKey ?? candidate.projectKey ?? candidate.cwd);
    const sid = String(opts.sessionId || candidate.sessionId || "").trim();
    const excludeId = String(opts.excludeId || candidate.id || "").trim();
    const includeSession = opts.includeSession === true;
    const lim = Math.max(1, Math.min(20, Number(opts.limit) || 5));

    const pool = [];
    if (pk) {
      const projRows = db.prepare(
        "SELECT * FROM memories WHERE status = 'active' AND scope = 'project' AND project_key = ? ORDER BY user_locked DESC, updated_at DESC LIMIT 120"
      ).all(pk).map(hydrateMemory);
      pool.push(...projRows);
    }
    if (includeSession && sid) {
      const sessRows = db.prepare(
        "SELECT * FROM memories WHERE status = 'active' AND scope = 'session' AND session_id = ? ORDER BY user_locked DESC, updated_at DESC LIMIT 80"
      ).all(sid).map(hydrateMemory);
      pool.push(...sessRows);
    }

    const seen = new Set();
    const hits = [];
    for (const m of pool) {
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      if (excludeId && m.id === excludeId) continue;
      if (m.supersedesId && excludeId && m.supersedesId === excludeId) continue;
      const res = detectMemoryConflict(m.content, content, { slotA: m.slot, slotB: slot });
      if (!res.conflict) continue;
      hits.push({
        id: m.id,
        slot: m.slot,
        scope: m.scope,
        sessionId: m.sessionId,
        projectKey: m.projectKey,
        userLocked: m.userLocked,
        autoProtected: m.autoProtected,
        content: m.content,
        reason: res.reason,
        confidence: res.confidence,
        sharedAnchors: res.sharedAnchors,
        details: res.details,
      });
    }
    hits.sort((x, y) => (y.confidence - x.confidence) || ((y.userLocked ? 1 : 0) - (x.userLocked ? 1 : 0)));
    return hits.slice(0, lim);
  }

  /**
   * 列出当前项目/会话下全部活跃记忆之间的潜在冲突对（纯只读，<1 ms，供工作台与 MCP inspect 展示）。
   */
  function listProjectConflicts(opts = {}) {
    const pk = normalizeProjectKey(opts.projectKey ?? opts.cwd);
    const sid = opts.sessionId ? String(opts.sessionId).trim() : "";
    const lim = Math.max(1, Math.min(30, Number(opts.limit) || 10));

    let rows = [];
    if (sid) {
      const sf = sharedScopeFilter("", pk);
      rows = db.prepare(
        `SELECT rowid AS _rowid, * FROM memories WHERE status = 'active' AND (session_id = ? OR ${sf.sql})
         ORDER BY user_locked DESC, updated_at DESC, rowid DESC LIMIT 120`
      ).all(sid, ...sf.params).map((r) => ({ ...hydrateMemory(r), _rowid: Number(r._rowid) || 0 }));
    } else if (pk) {
      rows = db.prepare(
        `SELECT rowid AS _rowid, * FROM memories WHERE status = 'active' AND scope = 'project' AND project_key = ?
         ORDER BY user_locked DESC, updated_at DESC, rowid DESC LIMIT 120`
      ).all(pk).map((r) => ({ ...hydrateMemory(r), _rowid: Number(r._rowid) || 0 }));
    } else {
      rows = db.prepare(
        `SELECT rowid AS _rowid, * FROM memories WHERE status = 'active' AND scope = 'project'
         ORDER BY updated_at DESC, rowid DESC LIMIT 120`
      ).all().map((r) => ({ ...hydrateMemory(r), _rowid: Number(r._rowid) || 0 }));
    }

    // 预提取每条活跃记忆的冲突特征（N 次而非 N*(N-1) 次，120 条记忆下减少 ~100× 正则计算）
    const feats = rows.map((r) => (r ? extractConflictFeatures(cleanContent(r.content, 400)) : null));
    const pairs = [];
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i];
      if (!a) continue;
      for (let j = i + 1; j < rows.length; j++) {
        const b = rows[j];
        if (!b) continue;
        // 若两项分属不同项目，严禁跨项目配对
        if (a.scope === "project" && b.scope === "project" && a.projectKey && b.projectKey && a.projectKey !== b.projectKey) {
          continue;
        }
        const res = detectMemoryConflict(a.content, b.content, {
          slotA: a.slot,
          slotB: b.slot,
          featA: feats[i],
          featB: feats[j],
        });
        if (!res.conflict) continue;
        const aIsOlder = (a.createdAt < b.createdAt) || (a.createdAt === b.createdAt && a._rowid <= b._rowid);
        const oldM = aIsOlder ? a : b;
        const newM = aIsOlder ? b : a;
        pairs.push({
          reason: res.reason,
          confidence: res.confidence,
          sharedAnchors: res.sharedAnchors,
          details: res.details,
          older: { id: oldM.id, slot: oldM.slot, scope: oldM.scope, sessionId: oldM.sessionId, content: oldM.content, userLocked: oldM.userLocked },
          newer: { id: newM.id, slot: newM.slot, scope: newM.scope, sessionId: newM.sessionId, content: newM.content, userLocked: newM.userLocked },
        });
      }
    }
    pairs.sort((x, y) => y.confidence - x.confidence);
    return pairs.slice(0, lim);
  }

  function stats() {
    const memActive = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get().n;
    const memLocked = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND user_locked = 1").get().n;
    const memAutoProt = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND user_locked = 0 AND auto_protected = 1").get().n;
    const ckTotal = db.prepare("SELECT COUNT(*) AS n FROM checkpoints").get().n;
    const gateTotal = db.prepare("SELECT COUNT(*) AS n FROM gate_events").get().n;
    const recallTotal = db.prepare("SELECT COUNT(*) AS n FROM recall_events").get().n;
    const schemaVersion = Number(getMeta("schema_version") || 0);
    let autoVacuum = 0;
    let freelistCount = 0;
    try {
      autoVacuum = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
      freelistCount = Number(db.prepare("PRAGMA freelist_count;").get()?.freelist_count || 0);
    } catch { /* ignore */ }
    let dbBytes = 0;
    try { if (dbPath !== ":memory:") dbBytes = fs.statSync(dbPath).size; } catch { /* ignore */ }
    return {
      dbPath,
      dbBytes,
      schemaVersion,
      autoVacuum,
      freelistCount,
      activeMemories: Number(memActive) || 0,
      lockedMemories: Number(memLocked) || 0,
      autoProtectedMemories: Number(memAutoProt) || 0,
      checkpoints: Number(ckTotal) || 0,
      gateEvents: Number(gateTotal) || 0,
      recallEvents: Number(recallTotal) || 0,
    };
  }

  /** 持久化单会话最新实测压力/SNR 快照（UPSERT 每会话 1 行，确保 DSH 重启后驾驶舱不归零）。 */
  function upsertSessionSnapshot(snap) {
    if (!snap || !snap.sessionId) return null;
    const sid = String(snap.sessionId).trim();
    if (!sid || sid === "global" || sid === "project") return null;
    const cw = Math.max(1, Number(snap.contextWindow) || DEFAULT_CONTEXT_WINDOW);
    const pt = Math.max(0, Math.round(Number(snap.pressureTokens) || 0));
    const rawPr = Number(snap.pressureRatio);
    const pr = (snap.pressureRatio != null && Number.isFinite(rawPr) && (rawPr > 0 || pt === 0))
      ? Number(rawPr.toFixed(4))
      : Number((pt / cw).toFixed(4));
    const snrVal = (snap.snr != null && Number.isFinite(Number(snap.snr)))
      ? Number(Number(snap.snr).toFixed(4))
      : null;
    const sampledAt = Number(snap.sampledAt) || Date.now();
    const turns = snap.turns != null && Number.isFinite(Number(snap.turns)) ? Math.max(0, Math.round(Number(snap.turns))) : null;
    db.prepare(
      `INSERT INTO session_snapshots(
        session_id, model, turns, context_window, pressure_tokens, pressure_ratio,
        snr, should_trigger, snr_reason, noise_json, sampled_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         model = COALESCE(excluded.model, session_snapshots.model),
         turns = COALESCE(excluded.turns, session_snapshots.turns),
         context_window = excluded.context_window,
         pressure_tokens = excluded.pressure_tokens,
         pressure_ratio = excluded.pressure_ratio,
         snr = COALESCE(excluded.snr, session_snapshots.snr),
         should_trigger = excluded.should_trigger,
         snr_reason = COALESCE(excluded.snr_reason, session_snapshots.snr_reason),
         noise_json = COALESCE(excluded.noise_json, session_snapshots.noise_json),
         sampled_at = excluded.sampled_at`
    ).run(
      sid,
      snap.model ? String(snap.model) : null,
      turns,
      cw,
      pt,
      pr,
      snrVal,
      snap.shouldTrigger ? 1 : 0,
      snap.snrReason ? String(snap.snrReason) : null,
      snap.noiseBreakdown ? JSON.stringify(snap.noiseBreakdown) : null,
      sampledAt,
    );
    return { sessionId: sid, pressureRatio: pr, snr: snrVal, sampledAt };
  }

  /** 读取全部持久化会话快照（按采样时间倒序）。 */
  function listSessionSnapshots(limit = 200) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 200));
    return db.prepare("SELECT * FROM session_snapshots ORDER BY sampled_at DESC LIMIT ?").all(lim).map((r) => ({
      sessionId: r.session_id,
      model: r.model || null,
      turns: r.turns != null ? Number(r.turns) : null,
      contextWindow: Number(r.context_window) || DEFAULT_CONTEXT_WINDOW,
      pressureTokens: Number(r.pressure_tokens) || 0,
      pressureRatio: r.pressure_ratio != null && Number.isFinite(Number(r.pressure_ratio)) ? Number(r.pressure_ratio) : null,
      snr: r.snr != null && Number.isFinite(Number(r.snr)) ? Number(r.snr) : null,
      shouldTrigger: !!r.should_trigger,
      snrReason: r.snr_reason || null,
      noiseBreakdown: parseJsonSafe(r.noise_json, null),
      sampledAt: Number(r.sampled_at) || 0,
    }));
  }

  function getSessionProjectKey(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return "";
    try {
      const row = db.prepare(`
        SELECT project_key FROM memories
        WHERE session_id = ? AND project_key IS NOT NULL AND project_key != ''
        ORDER BY updated_at DESC LIMIT 1
      `).get(sid);
      return row && row.project_key ? String(row.project_key) : "";
    } catch { return ""; }
  }

  function close() {
    try { db.close(); } catch { /* ignore */ }
    if (_stores.get(key) === api) _stores.delete(key);
  }

  const api = {
    dbPath,
    getMeta,
    setMeta,
    migrateFromV1,
    getMemory,
    createMemory,
    supersedeMemory,
    getMemoryLineage,
    findProjectMemoryConflicts,
    listProjectConflicts,
    updateMemory,
    undoLastCuration,
    listMemories,
    searchMemories,
    searchRecallPool,
    getLockedMemories,
    getProtectedMemories,
    getMemoryVersion,
    getPromotionSuggestions,
    getSessionProjectKey,
    applyDistilledSlots,
    dedupeArchivedMemories,
    captureSessionMemoriesSnapshot,
    restoreMemoriesFromSnapshotJson,
    restoreSessionMemoriesSnapshot,
    recordCheckpoint,
    recordReReadMiss,
    getCheckpoint,
    getLatestCheckpoint,
    listCheckpoints,
    markCheckpointStatus,
    recordGateEvent,
    listGateEvents,
    getGateSummary,
    recordRecallEvent,
    recordMemoryRecallOutcome,
    markRecallCited,
    listRecallEvents,
    getRecallSummary,
    listCurationLog,
    listSessionSavingsEvents,
    listSessionSummaries,
    upsertSessionSnapshot,
    listSessionSnapshots,
    getCockpitAnalytics,
    previewMaintenance,
    pruneNoiseLogs,
    pruneRetention,
    compactDatabase,
    walCheckpoint,
    maybeAutoMaintain,
    stats,
    close,
  };

  if (!readOnly && opts.autoMigrate !== false && dbPath !== ":memory:") {
    migrateFromV1();
  }
  if (!bypassSingleton && dbPath !== ":memory:") _stores.set(key, api);
  return api;
}

export function closeAllStores() {
  for (const s of [..._stores.values()]) s.close();
  _stores.clear();
}

export default {
  effectiveV2Switch,
  openStore,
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
