/** store_schema.js — SQLite DDL, idempotent Schema v1→v13 migrations, and legacy v1 resident migration. */
import fs from "node:fs";
import path from "node:path";
import { syncMemoryEntities } from "./memory_graph.js";

export const SCHEMA_SQL = `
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
  event_time    TEXT,
  valid_from    TEXT,
  valid_to      TEXT,
  fact_key      TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_entities (
  memory_id  TEXT NOT NULL,
  entity_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_entities_key ON memory_entities(entity_key);
CREATE INDEX IF NOT EXISTS idx_memory_entities_mem ON memory_entities(memory_id);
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

export function mapLegacyTypeToSlot(typ) {
  const t = String(typ || "").toUpperCase();
  if (t === "CONSTRAINT") return "constraint";
  if (t === "GOAL") return "goal";
  if (t === "DECISION") return "decision";
  if (t === "OPEN") return "open_issue";
  return "note";
}

/** 在线无损迁移（Schema v5→v12 + 复合性能索引，仅由可写 openStore 调用）。 */
export function applyStoreMigrations({ db, getMeta, setMeta, parseJsonSafe, looksLikeHardConstraint }) {
  // 补齐 checkpoints 的 snr_before / pressure_ratio_before
  const ckCols = db.prepare("PRAGMA table_info(checkpoints)").all().map((r) => r.name);
  if (!ckCols.includes("snr_before")) {
    db.exec("ALTER TABLE checkpoints ADD COLUMN snr_before REAL;");
  }
  if (!ckCols.includes("pressure_ratio_before")) {
    db.exec("ALTER TABLE checkpoints ADD COLUMN pressure_ratio_before REAL;");
  }

  // Schema v5 在线无损迁移：为 memories 补齐 tags 列并重建包含 tags 的 FTS5 索引与触发器
  const colsV5 = db.prepare("PRAGMA table_info(memories)").all().map((r) => r.name);
  if (!colsV5.includes("tags")) {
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

  // Schema v6/v7..v12 在线无损迁移：仅在 schema_version 严格小于目标版本时单次执行
  const colsV6 = db.prepare("PRAGMA table_info(memories)").all().map((r) => r.name);
  if (!colsV6.includes("auto_protected")) {
    db.exec("ALTER TABLE memories ADD COLUMN auto_protected INTEGER NOT NULL DEFAULT 0;");
  }
  if (!colsV6.includes("survival_count")) {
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
  // v0.7（Schema v13）：memories 增加双时间线列 event_time / valid_from / valid_to / fact_key 与 memory_entities 实体图索引表
  if (Number(getMeta("schema_version") || 0) < 13) {
    const mCols13 = new Set(db.prepare("PRAGMA table_info(memories)").all().map((c) => c.name));
    if (!mCols13.has("event_time")) db.exec("ALTER TABLE memories ADD COLUMN event_time TEXT");
    if (!mCols13.has("valid_from")) db.exec("ALTER TABLE memories ADD COLUMN valid_from TEXT");
    if (!mCols13.has("valid_to")) db.exec("ALTER TABLE memories ADD COLUMN valid_to TEXT");
    if (!mCols13.has("fact_key")) db.exec("ALTER TABLE memories ADD COLUMN fact_key TEXT");
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_entities (
        memory_id  TEXT NOT NULL,
        entity_key TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_entities_key ON memory_entities(entity_key);
      CREATE INDEX IF NOT EXISTS idx_memory_entities_mem ON memory_entities(memory_id);
      CREATE INDEX IF NOT EXISTS idx_memories_fact_key ON memories(session_id, fact_key, status);
    `);
    if (getMeta("backfilled_v13_entities") !== "1") {
      try {
        const rows = db.prepare("SELECT id, content, tags FROM memories WHERE status != 'deleted'").all();
        for (const r of rows) {
          syncMemoryEntities(db, r.id, r.content, r.tags || "");
        }
        setMeta("backfilled_v13_entities", "1");
      } catch (_err) {
        void _err;
      }
    }
    setMeta("schema_version", "13");
  }
  // 幂等补齐 checkpoints.retained_tail_tokens（换页后未折叠保留尾窗 Token 数，用于精确核算 KV 重建折损与真实表面锯齿）
  const ckColsTail = new Set(db.prepare("PRAGMA table_info(checkpoints)").all().map((c) => c.name));
  if (!ckColsTail.has("retained_tail_tokens")) {
    db.exec("ALTER TABLE checkpoints ADD COLUMN retained_tail_tokens INTEGER NOT NULL DEFAULT 0");
  }
  // 幂等补齐 checkpoints.observed_steps（删除 gate_events 前固化观测步数，防止清理噪声自毁多轮 ROI 真源）
  if (!ckColsTail.has("observed_steps")) {
    db.exec("ALTER TABLE checkpoints ADD COLUMN observed_steps INTEGER NOT NULL DEFAULT 0");
  }
  // 幂等补齐性能复合索引（不升 Schema 版本，兼容所有存量库并消除回滚/撤销/清理全表扫描）
  db.exec("CREATE INDEX IF NOT EXISTS idx_memories_checkpoint ON memories(checkpoint_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_curation_session_id ON curation_log(session_id, id DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_gate_verdict_ts ON gate_events(verdict, created_at)");
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_memories_supersedes ON memories(supersedes_id, status)");
  } catch (_err) {
    void _err;
  }
}

/** 一次性精选迁移：仅迁移旧 resident.json + resident_ops.jsonl 中人工 pinned/user_locked 的高价值条目。 */
export function runMigrateFromV1({ db, root, inTx, getMeta, setMeta, cleanContent, validScopes }) {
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
          const scope = validScopes.has(a.scope) ? a.scope : "global";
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
