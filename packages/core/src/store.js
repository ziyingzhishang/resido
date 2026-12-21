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
import {
  computeKvAwareRoi,
  computeMultiTurnEventRoi,
  summarizeMultiTurnSavings,
} from "./tokens.js";
import { normalizeSlotName } from "./workset.js";
import { DEFAULT_CONTEXT_WINDOW } from "./snr.js";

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

function normKey(s) {
  return String(s || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function cleanContent(s, maxLen = 400) {
  return String(s || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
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

function charBigrams(norm) {
  const set = new Set();
  if (!norm) return set;
  if (norm.length === 1) { set.add(norm); return set; }
  for (let i = 0; i + 1 < norm.length; i++) set.add(norm.slice(i, i + 2));
  return set;
}

/** 计算两条记忆正文的词面演进相似度（用于原地演进合并与防近似克隆污染召回池，零外部依赖，<0.05ms）。 */
export function memorySimilarity(a, b) {
  const na = normKey(a);
  const nb = normKey(b);
  if (!na || !nb) return { jaccard: 0, containment: 0, minSize: 0, nearDup: false };
  if (na === nb) return { jaccard: 1, containment: 1, minSize: Math.max(1, na.length - 1), nearDup: true };
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  if (shorter.length >= 10 && longer.includes(shorter) && (shorter.length / longer.length) >= 0.72) {
    return { jaccard: Number((shorter.length / longer.length).toFixed(4)), containment: 1, minSize: shorter.length - 1, nearDup: true };
  }
  const sa = charBigrams(na);
  const sb = charBigrams(nb);
  const minSize = Math.min(sa.size, sb.size);
  if (!minSize) return { jaccard: 0, containment: 0, minSize: 0, nearDup: false };
  const [small, big] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  let inter = 0;
  for (const g of small) if (big.has(g)) inter += 1;
  const union = sa.size + sb.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const containment = inter / minSize;
  const nearDup = jaccard >= 0.70 || (containment >= 0.85 && minSize >= 8);
  return {
    jaccard: Number(jaccard.toFixed(4)),
    containment: Number(containment.toFixed(4)),
    minSize,
    nearDup,
  };
}

function parseJsonSafe(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  try { return JSON.parse(String(raw)); } catch { return fallback; }
}

export function looksLikeHardConstraint(text) {
  const s = String(text || "");
  if (s.length < 6) return false;
  return /(严禁|禁止|不得|绝不|必须|务必|红线|铁律|不可覆盖|不可绕过|零容忍|MUST NOT|NEVER|FORBIDDEN)/i.test(s);
}

const CONFLICT_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has",
  "had", "not", "but", "can", "will", "just", "all", "any", "use", "uses", "using", "used",
  "must", "should", "always", "never", "instead", "replace", "replaced", "rule", "rules",
  "system", "project", "service", "default", "config", "setting", "settings", "layer",
  "enable", "enabled", "disable", "disabled", "allow", "allowed", "require", "required",
  "avoid", "forbidden", "keep", "only", "new", "old", "per", "for", "into", "over", "under",
  "禁止", "严禁", "不得", "绝不", "必须", "务必", "允许", "不要", "不可", "使用", "采用",
  "改用", "替代", "取代", "支持", "默认", "配置", "所有", "项目", "系统", "进行", "保持",
  "方案", "规则", "约束", "要求", "确保", "避免", "需要", "已经", "不再", "改为", "作为",
]);

const NEG_POLARITY_RE = /(?:严禁|禁止|不得|绝不|不要|不可|不允许|不启用|禁用|放弃|移除|取消|淘汰|不再使用|must\s+not|never|forbidden|do\s+not|don't|disallow|disable(?:d)?|ban\b|deprecated)/i;
const POS_POLARITY_RE = /(?:允许|必须|采用|使用|开启|启用|保留|allow(?:ed)?|must\s+(?!not)|always|enable(?:d)?|require(?:d)?)/i;
const REPLACE_CUE_RE = /(?:instead\s+of|rather\s+than|replaces?|replacing|migrate[sd]?\s+from|switch(?:ed)?\s+(?:from|to)|替代|取代|改用|改为|替换|迁移自|不再使用)/i;
const VALUE_TOKEN_RE = /\b(?:tls\s*v?\d+(?:\.\d+)*|v\d+(?:\.\d+)+|\d+(?:\.\d+)?(?:ms|sec|s|min|m|h|d|kb|mb|gb|tb|rpm|qps|rps|%|k)?)\b/gi;
const DATE_OR_LINE_NOISE_RE = /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[t ]\d{1,2}:\d{2}(?::\d{2})?z?)?\b|\b\d{1,2}:\d{2}(?::\d{2})?\b|(?<=\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|c|cc|cpp|h|hpp|rb|php|sh|zsh|md|mdx|json|ya?ml|toml|sql|css|scss|html|xml|txt|log)):(\d+(?:-\d+)?)\b|\bline\s+\d+\b|\bl\d+(?:-l?\d+)?\b/gi;
const IDENT_TOKEN_RE = /[a-z][a-z0-9_./:-]{2,36}/gi;

function extractConflictFeatures(text) {
  const raw = String(text || "").trim();
  const lower = raw.toLowerCase();

  // Extract explicit numeric/version/port/duration values (excluding dates, timestamps, and file line numbers)
  const valueScanText = lower.replace(DATE_OR_LINE_NOISE_RE, " ");
  const values = new Set();
  for (const m of valueScanText.match(VALUE_TOKEN_RE) || []) {
    const clean = m.replace(/\s+/g, "").trim();
    if (clean && !/^(?:v?0|1)$/.test(clean)) values.add(clean);
  }

  // Extract Latin/code identifiers & split compound words
  const idents = new Set();
  for (const m of lower.match(IDENT_TOKEN_RE) || []) {
    const clean = m.replace(/^[./:-]+|[./:-]+$/g, "");
    if (clean.length < 3 || CONFLICT_STOPWORDS.has(clean) || values.has(clean)) continue;
    idents.add(clean);
    for (const part of clean.split(/[/.:_-]+/)) {
      if (part.length >= 3 && !CONFLICT_STOPWORDS.has(part) && !values.has(part) && !/^\d+$/.test(part)) {
        idents.add(part);
      }
    }
  }

  // Extract meaningful CJK 2-grams (excluding generic stopwords)
  const cjk = new Set();
  const hanRuns = raw.match(/[\p{Script=Han}]{2,}/gu) || [];
  for (const run of hanRuns) {
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (!CONFLICT_STOPWORDS.has(bg)) cjk.add(bg);
    }
  }

  const isNeg = NEG_POLARITY_RE.test(raw);
  const isPos = !isNeg && POS_POLARITY_RE.test(raw);
  const hasReplaceCue = REPLACE_CUE_RE.test(raw);
  return { raw, lower, values, idents, cjk, isNeg, isPos, hasReplaceCue };
}

/**
 * 确定性跨会话项目记忆冲突探测器（零 LLM、零外部依赖、<0.1 ms）。
 * 仅做“识别 + 解释”绝不静默覆盖；用于向 Agent / UI 暴露候选冲突并建议调用 `supersedeMemory` / `resido_evolve`。
 */
export function detectMemoryConflict(textA, textB, opts = {}) {
  const noHit = { conflict: false, confidence: 0, reason: null, sharedAnchors: [], details: "" };
  const a = cleanContent(textA, 400);
  const b = cleanContent(textB, 400);
  if (!a || !b) return noHit;
  const na = normKey(a);
  const nb = normKey(b);
  if (!na || !nb || na === nb) return noHit;

  const slotA = opts.slotA ? normalizeSlotName(opts.slotA, opts.slotA) : "";
  const slotB = opts.slotB ? normalizeSlotName(opts.slotB, opts.slotB) : "";
  const sameSlot = !slotA || !slotB || slotA === slotB;
  const crossConstraintDecision = (slotA === "constraint" && slotB === "decision") || (slotA === "decision" && slotB === "constraint");
  if (!sameSlot && !crossConstraintDecision) return noHit;

  const fa = (opts && opts.featA) || extractConflictFeatures(a);
  const fb = (opts && opts.featB) || extractConflictFeatures(b);

  const sharedIdents = [...fa.idents].filter((x) => fb.idents.has(x));
  const sharedCjk = [...fa.cjk].filter((x) => fb.cjk.has(x));
  const sharedAnchors = [...sharedIdents, ...sharedCjk].slice(0, 8);

  const totalA = fa.idents.size + fa.cjk.size;
  const totalB = fb.idents.size + fb.cjk.size;
  const minSubj = Math.min(totalA, totalB);
  if (minSubj === 0 || sharedAnchors.length === 0) return noHit;

  const subjContainment = (sharedIdents.length + sharedCjk.length) / Math.max(1, minSubj);
  const subjUnion = (totalA + totalB) - (sharedIdents.length + sharedCjk.length);
  const subjJaccard = subjUnion > 0 ? (sharedIdents.length + sharedCjk.length) / subjUnion : 0;
  const hasStrongSubject = (sharedIdents.length >= 2 || sharedCjk.length >= 2 || (sharedIdents.length >= 1 && sharedCjk.length >= 1))
    && (subjContainment >= 0.34 || subjJaccard >= 0.22);

  // 1) 数值 / 端口 / 版本 / 时长分歧（例如 9090 vs 8443、TLSv1.2 vs TLSv1.3、5000ms vs 2500ms）
  if (fa.values.size > 0 && fb.values.size > 0 && (hasStrongSubject || (sharedAnchors.length >= 2 && subjContainment >= 0.30))) {
    const onlyA = [...fa.values].filter((v) => !fb.values.has(v));
    const onlyB = [...fb.values].filter((v) => !fa.values.has(v));
    if (onlyA.length > 0 && onlyB.length > 0) {
      const conf = Number(Math.min(0.96, 0.68 + subjContainment * 0.28).toFixed(2));
      return {
        conflict: true,
        confidence: conf,
        reason: "value-mismatch",
        sharedAnchors,
        details: `values differ (${onlyA.slice(0, 2).join(",")} vs ${onlyB.slice(0, 2).join(",")})`,
      };
    }
  }

  // 2) 肯定/否定极性反转（例如 允许 vs 严禁）
  const oppositePolarity = (fa.isNeg && fb.isPos) || (fa.isPos && fb.isNeg);
  if (oppositePolarity && (hasStrongSubject || (sharedIdents.length >= 1 && subjContainment >= 0.35))) {
    const conf = Number(Math.min(0.95, 0.70 + subjContainment * 0.25).toFixed(2));
    return {
      conflict: true,
      confidence: conf,
      reason: "polarity-mismatch",
      sharedAnchors,
      details: "opposite allow/prohibit polarity on shared subject",
    };
  }

  // 3) 显式替代声明（例如 "SQLite WAL instead of Redis" / "改用 NATS 替代 RabbitMQ"）
  if ((fa.hasReplaceCue || fb.hasReplaceCue) && (hasStrongSubject || (sharedIdents.length >= 1 && subjContainment >= 0.28))) {
    const distinctA = [...fa.idents].filter((x) => !fb.idents.has(x));
    const distinctB = [...fb.idents].filter((x) => !fa.idents.has(x));
    if (distinctA.length > 0 || distinctB.length > 0) {
      const conf = Number(Math.min(0.92, 0.66 + subjContainment * 0.25).toFixed(2));
      return {
        conflict: true,
        confidence: conf,
        reason: "explicit-replacement",
        sharedAnchors,
        details: "explicit supersession phrasing overlaps existing active rule",
      };
    }
  }

  // 4) 同槽位高主题重合 + 双方各自引入独立技术栈/实体（例如 Redis vs SQLite、RabbitMQ vs NATS）
  if (sameSlot && hasStrongSubject) {
    const sim = memorySimilarity(a, b);
    if (!sim.nearDup && subjContainment >= 0.42) {
      const distinctA = [...fa.idents].filter((x) => !fb.idents.has(x) && x.length >= 4);
      const distinctB = [...fb.idents].filter((x) => !fa.idents.has(x) && x.length >= 4);
      if (distinctA.length >= 1 && distinctB.length >= 1) {
        const conf = Number(Math.min(0.84, 0.55 + subjContainment * 0.25).toFixed(2));
        return {
          conflict: true,
          confidence: conf,
          reason: "subject-divergence",
          sharedAnchors,
          details: `divergent entities (${distinctA.slice(0, 2).join(",")} vs ${distinctB.slice(0, 2).join(",")})`,
        };
      }
    }
  }

  return noHit;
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

  let _writeCounter = 0;
  let _logEventCounter = 0;
  let _lastMaintainAt = Date.now();
  const AUTO_MAINTAIN_WRITES = 150;
  const AUTO_MAINTAIN_LOG_EVENTS = 500;
  const AUTO_MAINTAIN_MS = 30 * 60 * 1000;

  /** 非换页高频事件（gate_events / recall_events）低频触发维护检查，防止永不换页的长会话日志无界膨胀。 */
  function maybeTickLogMaintenance() {
    _logEventCounter += 1;
    if (_logEventCounter >= AUTO_MAINTAIN_LOG_EVENTS) {
      _logEventCounter = 0;
      maybeAutoMaintain(false);
    }
  }

  /** 主动压缩 WAL 到主库文件（防止长驻进程下 ledger.db-wal 持续膨胀至主库数十倍）。 */
  function walCheckpoint(mode = "TRUNCATE") {
    if (dbPath === ":memory:") return { ok: true, skipped: "memory" };
    const safeMode = ["PASSIVE", "FULL", "RESTART", "TRUNCATE"].includes(String(mode).toUpperCase())
      ? String(mode).toUpperCase() : "TRUNCATE";
    try {
      const row = db.prepare(`PRAGMA wal_checkpoint(${safeMode});`).get();
      return { ok: true, mode: safeMode, result: row || null };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  }

  /** 周期性自动维护（每 150 次写入或每 30 分钟执行一次保留期清理 + WAL 截断，fail-soft）。 */
  function maybeAutoMaintain(force = false) {
    _writeCounter += 1;
    const now = Date.now();
    if (!force && _writeCounter < AUTO_MAINTAIN_WRITES && (now - _lastMaintainAt) < AUTO_MAINTAIN_MS) {
      return { ran: false };
    }
    _writeCounter = 0;
    _lastMaintainAt = now;
    try {
      pruneRetention();
      const wal = walCheckpoint("TRUNCATE");
      return { ran: true, wal };
    } catch {
      return { ran: false };
    }
  }

  /** 预览两类安全清理的可回收条数（只读，绝不触碰活跃记忆、有效换页基线或撤销链）。 */
  function previewMaintenance() {
    const DAY = 24 * 3600 * 1000;
    const cutoffGate = Date.now() - DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays * DAY;
    const cutoffRecall = Date.now() - DEFAULT_RETENTION_CONFIG.recallLogMaxAgeDays * DAY;
    const cutoff3d = Date.now() - DEFAULT_RETENTION_CONFIG.skippedCheckpointMaxAgeDays * DAY;
    const expGate = Number(db.prepare("SELECT COUNT(*) AS n FROM gate_events WHERE created_at < ?").get(cutoffGate).n) || 0;
    const expRecall = Number(db.prepare("SELECT COUNT(*) AS n FROM recall_events WHERE created_at < ?").get(cutoffRecall).n) || 0;
    const noiseGateOptimal = Number(db.prepare("SELECT COUNT(*) AS n FROM gate_events WHERE verdict IN ('optimal', 'optimal_agg')").get().n) || 0;
    const noiseLegacyTimeout = Number(db.prepare("SELECT COUNT(*) AS n FROM gate_events WHERE verdict = 'timeout' AND created_at < ?").get(cutoff3d).n) || 0;
    const noiseGate = noiseGateOptimal + noiseLegacyTimeout;
    const noiseSkipCk = Number(db.prepare("SELECT COUNT(*) AS n FROM checkpoints WHERE status = 'skipped'").get().n) || 0;
    return {
      expiredTotal: expGate + expRecall,
      expiredGate: expGate,
      expiredRecall: expRecall,
      noiseTotal: noiseGate + noiseSkipCk,
      noiseGate,
      noiseLegacyTimeout,
      noiseSkippedCheckpoints: noiseSkipCk,
    };
  }

  /** 安全清理冗余观测噪声（删守门正常心跳、3 天前旧版超时记录与换页纯跳过记录，绝不动活跃记忆/有效换页快照/撤销链）。 */
  function pruneNoiseLogs() {
    const cutoff3d = Date.now() - DEFAULT_RETENTION_CONFIG.skippedCheckpointMaxAgeDays * 24 * 3600 * 1000;
    let deletedGate = 0;
    let deletedLegacyTimeout = 0;
    let deletedSkippedCk = 0;
    inTx(() => {
      const r1 = db.prepare("DELETE FROM gate_events WHERE verdict IN ('optimal', 'optimal_agg')").run();
      const rTo = db.prepare("DELETE FROM gate_events WHERE verdict = 'timeout' AND created_at < ?").run(cutoff3d);
      const r2 = db.prepare("DELETE FROM checkpoints WHERE status = 'skipped'").run();
      deletedLegacyTimeout = Number(rTo && rTo.changes) || 0;
      deletedGate = (Number(r1 && r1.changes) || 0) + deletedLegacyTimeout;
      deletedSkippedCk = Number(r2 && r2.changes) || 0;
    });
    return { deletedGate, deletedLegacyTimeout, deletedSkippedCk, totalDeleted: deletedGate + deletedSkippedCk };
  }

  /** 四层有界滚动保留清理（防止 SQLite 单调递增无控制增长；100% 豁免 user_locked=1 人工锁定记忆）。 */
  function pruneRetention(opts = {}) {
    const cfg = { ...DEFAULT_RETENTION_CONFIG, ...(opts && typeof opts === "object" ? opts : {}) };
    const now = Number(opts && opts.now) || Date.now();
    const DAY = 24 * 3600 * 1000;
    const cutoffGate = now - Math.max(1, Number(cfg.gateLogMaxAgeDays) || DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays) * DAY;
    const cutoffRecall = now - Math.max(1, Number(cfg.recallLogMaxAgeDays) || DEFAULT_RETENTION_CONFIG.recallLogMaxAgeDays) * DAY;
    const gateMaxRows = Math.max(100, Math.round(Number(cfg.gateLogMaxRows) || DEFAULT_RETENTION_CONFIG.gateLogMaxRows));
    const recallMaxRows = Math.max(100, Math.round(Number(cfg.recallLogMaxRows) || DEFAULT_RETENTION_CONFIG.recallLogMaxRows));
    const cutoffSkipped = now - Math.max(1, Number(cfg.skippedCheckpointMaxAgeDays) || 3) * DAY;
    const cutoffMemSnap = now - Math.max(1, Number(cfg.memorySnapshotMaxAgeDays) || 7) * DAY;
    const cutoffCkBody = now - Math.max(1, Number(cfg.checkpointBodyMaxAgeDays) || 14) * DAY;
    const cutoffStale = now - Math.max(1, Number(cfg.staleSessionArchiveDays) || 30) * DAY;
    const cutoffArch = now - Math.max(1, Number(cfg.archivedMemoryMaxAgeDays) || 30) * DAY;
    const cutoffCur = now - Math.max(1, Number(cfg.curationLogMaxAgeDays) || 30) * DAY;
    const cutoff30d = now - 30 * DAY;

    const ckPerSes = Math.max(1, Math.round(Number(cfg.checkpointMaxPerSession) || 50));
    const ckTotal = Math.max(1, Math.round(Number(cfg.checkpointMaxTotal) || 1500));
    const memSnapKeep = Math.max(1, Math.round(Number(cfg.memorySnapshotKeepPerSession) || 3));
    const ckBodyKeep = Math.max(1, Math.round(Number(cfg.checkpointBodyKeepPerSession) || 10));
    const projCap = Math.max(1, Math.round(Number(cfg.projectActiveMaxPerKey) || 30));
    const archCap = Math.max(1, Math.round(Number(cfg.archivedMemoryMaxTotal) || 1500));
    const curCap = Math.max(1, Math.round(Number(cfg.curationLogMaxTotal) || 1500));
    const curMinKeep = Math.max(0, Math.round(Number(cfg.curationLogMinKeep) || 200));
    const incPages = Math.max(0, Math.round(Number(cfg.incrementalVacuumPages) || 128));

    const summary = {
      deletedSkippedCheckpoints: 0,
      deletedOverflowCheckpoints: 0,
      nulledMemorySnapshots: 0,
      nulledCheckpointBodies: 0,
      archivedStaleSessionMemories: 0,
      archivedOverflowProjectMemories: 0,
      deletedMemories: 0,
      deletedCurationLog: 0,
      incrementalVacuumRan: false,
    };

    inTx(() => {
      db.prepare("DELETE FROM gate_events WHERE created_at < ?").run(cutoffGate);
      db.prepare("DELETE FROM gate_events WHERE id NOT IN (SELECT id FROM gate_events ORDER BY id DESC LIMIT ?)").run(gateMaxRows);
      db.prepare("DELETE FROM recall_events WHERE created_at < ?").run(cutoffRecall);
      db.prepare("DELETE FROM recall_events WHERE rowid NOT IN (SELECT rowid FROM recall_events ORDER BY created_at DESC LIMIT ?)").run(recallMaxRows);

      // 1) curation_log 30 天衰减 + 1,500 条全局上限（保底留存最新 200 条用于撤销栈）
      const rCur = db.prepare(
        `DELETE FROM curation_log
         WHERE (created_at < ? OR id NOT IN (SELECT id FROM curation_log ORDER BY id DESC LIMIT ?))
           AND id NOT IN (SELECT id FROM curation_log ORDER BY id DESC LIMIT ?)`
      ).run(cutoffCur, curCap, curMinKeep);
      summary.deletedCurationLog = Number(rCur && rCur.changes) || 0;

      // 2) checkpoints 分级清理：skipped 3 天清理 + 单会话 50 条 + 全局 1,500 条封顶
      const rSkip = db.prepare("DELETE FROM checkpoints WHERE status = 'skipped' AND created_at < ?").run(cutoffSkipped);
      summary.deletedSkippedCheckpoints = Number(rSkip && rSkip.changes) || 0;
      const rCkSes = db.prepare(
        `DELETE FROM checkpoints WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
             FROM checkpoints
           ) WHERE rn > ?
         )`
      ).run(ckPerSes);
      const rCkGlob = db.prepare(
        `DELETE FROM checkpoints WHERE id NOT IN (
           SELECT id FROM checkpoints ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`
      ).run(ckTotal);
      summary.deletedOverflowCheckpoints = (Number(rCkSes && rCkSes.changes) || 0) + (Number(rCkGlob && rCkGlob.changes) || 0);

      // 3) checkpoints 大载荷分级置空（保留轻量 KPI 元数据）：
      //    memories_snapshot_json 仅留每会话最新 3 条且 ≤7 天；working_set/diff_json 仅留每会话最新 10 条且 ≤14 天
      const rMemSnap = db.prepare(
        `UPDATE checkpoints SET memories_snapshot_json = NULL
         WHERE memories_snapshot_json IS NOT NULL
           AND (created_at < ? OR id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
               FROM checkpoints WHERE memories_snapshot_json IS NOT NULL
             ) WHERE rn > ?
           ))`
      ).run(cutoffMemSnap, memSnapKeep);
      summary.nulledMemorySnapshots = Number(rMemSnap && rMemSnap.changes) || 0;

      const rCkBody = db.prepare(
        `UPDATE checkpoints SET working_set = NULL, diff_json = NULL
         WHERE (working_set IS NOT NULL OR diff_json IS NOT NULL)
           AND (created_at < ? OR id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
               FROM checkpoints WHERE working_set IS NOT NULL OR diff_json IS NOT NULL
             ) WHERE rn > ?
           ))`
      ).run(cutoffCkBody, ckBodyKeep);
      summary.nulledCheckpointBodies = Number(rCkBody && rCkBody.changes) || 0;

      // 4) 僵死会话非锁定 active 记忆自动转 archived（保留冷召回与 getMemory 可查性，绝不误删）
      const rStale = db.prepare(
        `UPDATE memories SET status = 'archived', updated_at = ?
         WHERE scope = 'session' AND status = 'active' AND user_locked = 0 AND updated_at < ?
           AND session_id NOT IN (
             SELECT session_id FROM memories WHERE updated_at >= ?
             UNION SELECT session_id FROM checkpoints WHERE created_at >= ?
             UNION SELECT session_id FROM session_snapshots WHERE sampled_at >= ?
           )`
      ).run(now, cutoffStale, cutoffStale, cutoffStale, cutoffStale);
      summary.archivedStaleSessionMemories = Number(rStale && rStale.changes) || 0;

      // 5) 单项目 scope='project' 非锁定活跃记忆封顶（默认 30/project_key，user_locked=1 100% 豁免）
      const rProj = db.prepare(
        `UPDATE memories SET status = 'archived', updated_at = ?
         WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (
               PARTITION BY COALESCE(project_key, '')
               ORDER BY survival_count DESC, recall_cites DESC, updated_at DESC, id DESC
             ) AS rn
             FROM memories
             WHERE scope = 'project' AND status = 'active' AND user_locked = 0
           ) WHERE rn > ?
         )`
      ).run(now, projCap);
      summary.archivedOverflowProjectMemories = Number(rProj && rProj.changes) || 0;

      // 6) 清理超 30 天已软删记忆（已显式删除）与超期溢出的非锁定归档记忆（绝不触碰活跃/归档的 user_locked=1）
      const rDel1 = db.prepare("DELETE FROM memories WHERE status = 'deleted' AND updated_at < ?").run(cutoff30d);
      const rDel2 = db.prepare(
        `DELETE FROM memories WHERE status = 'archived' AND user_locked = 0 AND updated_at < ?
         AND id NOT IN (SELECT id FROM memories WHERE status = 'archived' ORDER BY updated_at DESC LIMIT ?)`
      ).run(cutoffArch, archCap);
      summary.deletedMemories = (Number(rDel1 && rDel1.changes) || 0) + (Number(rDel2 && rDel2.changes) || 0);

      // 7) 清理超 30 天且超出 500 行的陈旧会话压力快照
      db.prepare(
        `DELETE FROM session_snapshots WHERE sampled_at < ?
         AND session_id NOT IN (SELECT session_id FROM session_snapshots ORDER BY sampled_at DESC LIMIT 500)`
      ).run(cutoff30d);
    });

    // 8) 非阻塞增量物理页回收（仅在 auto_vacuum = INCREMENTAL (2) 时生效，零卡顿）
    if (incPages > 0) {
      try {
        const av = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
        if (av === 2) {
          db.exec(`PRAGMA incremental_vacuum(${incPages});`);
          summary.incrementalVacuumRan = true;
        }
      } catch { /* ignore */ }
    }
    return summary;
  }

  /** 将存量旧库一次性升级为 auto_vacuum=INCREMENTAL 并紧缩物理磁盘页 + 截断 WAL（用于人工维护或冷启紧缩）。 */
  function compactDatabase() {
    if (dbPath === ":memory:") return { ok: true, skipped: "memory", autoVacuum: 2, beforeBytes: 0, afterBytes: 0 };
    let beforeBytes = 0;
    try { beforeBytes = fs.statSync(dbPath).size; } catch { /* ignore */ }
    try {
      const avBefore = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
      if (avBefore !== 2) {
        db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
        db.exec("VACUUM;");
      } else {
        db.exec("PRAGMA incremental_vacuum;");
      }
      const wal = walCheckpoint("TRUNCATE");
      const avAfter = Number(db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum || 0);
      let afterBytes = 0;
      try { afterBytes = fs.statSync(dbPath).size; } catch { /* ignore */ }
      return { ok: true, beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes), autoVacuum: avAfter, wal };
    } catch (e) {
      return { ok: false, beforeBytes, error: String((e && e.message) || e).slice(0, 160) };
    }
  }

  function percentileSorted(arr, p) {
    if (!arr || !arr.length) return 0;
    const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * p) - 1));
    return Math.round(arr[idx] * 100) / 100;
  }

  /**
   * 全局驾驶舱聚合分析（纯 SQLite 轻量读，不读取 working_set / diff_json / items_json 大文本）。
   * 返回：KPI 汇总、真实等距时间桶（保留空桶）、触发/蒸馏/跳过归因、守门 6 判据与延迟分位、
   * Push 召回四级漏斗、结构化记忆 6 槽位与作用域构成、会话级聚合表、以及存储水位。
   */
  function getCockpitAnalytics(opts = {}) {
    const now = Number(opts.now) || Date.now();
    const range = String(opts.range || "24h");
    const rawGran = String(opts.granularity || "").trim().toLowerCase();
    const sid = opts.sessionId ? String(opts.sessionId).trim() : null;

    const MIN_MS = 60 * 1000;
    const HOUR_MS = 3600 * 1000;
    const DAY_MS = 24 * HOUR_MS;

    const GRAN_PRESETS = {
      "24h": {
        defaultId: "30m",
        options: [
          { id: "15m", label: "15m", bucketMs: 15 * MIN_MS, bucketCount: 96, unit: "15m 桶" },
          { id: "30m", label: "30m", bucketMs: 30 * MIN_MS, bucketCount: 48, unit: "30m 桶" },
          { id: "1h",  label: "1h",  bucketMs: HOUR_MS,     bucketCount: 24, unit: "1h 桶" },
        ],
      },
      "7d": {
        defaultId: "2h",
        options: [
          { id: "2h", label: "2h", bucketMs: 2 * HOUR_MS, bucketCount: 84, unit: "2h 桶" },
          { id: "6h", label: "6h", bucketMs: 6 * HOUR_MS, bucketCount: 28, unit: "6h 桶" },
        ],
      },
      "30d": {
        defaultId: "6h",
        options: [
          { id: "6h", label: "6h", bucketMs: 6 * HOUR_MS, bucketCount: 120, unit: "6h 桶" },
          { id: "1d", label: "1d", bucketMs: DAY_MS,      bucketCount: 30,  unit: "1d 桶" },
        ],
      },
      "all": {
        defaultId: "1d",
        options: [
          { id: "1d", label: "1d", bucketMs: DAY_MS,     bucketCount: 90, unit: "1d 桶" },
          { id: "1w", label: "周", bucketMs: 7 * DAY_MS, bucketCount: 14, unit: "周桶" },
        ],
      },
    };

    const preset = GRAN_PRESETS[range] || GRAN_PRESETS["24h"];
    const granSpec = preset.options.find((o) => o.id === rawGran)
      || preset.options.find((o) => o.id === preset.defaultId)
      || preset.options[0];
    const bucketOptions = preset.options.map((o) => ({ id: o.id, label: o.label }));
    const granularity = granSpec.id;

    let bucketMs = granSpec.bucketMs;
    let bucketCount = granSpec.bucketCount;
    let unit = granSpec.unit;
    let sinceMs = range === "7d" ? (now - 7 * DAY_MS)
      : range === "30d" ? (now - 30 * DAY_MS)
      : range === "all" ? 0
      : (now - DAY_MS);

    if (range === "all") {
      const minCk = db.prepare("SELECT MIN(created_at) AS m FROM checkpoints").get();
      const minGt = db.prepare("SELECT MIN(created_at) AS m FROM gate_events").get();
      const minRc = db.prepare("SELECT MIN(created_at) AS m FROM recall_events").get();
      const mins = [minCk && minCk.m, minGt && minGt.m, minRc && minRc.m]
        .map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
      const earliest = mins.length ? Math.min(...mins) : (now - 14 * DAY_MS);
      const span = Math.max(14 * DAY_MS, now - earliest);
      if (granularity === "1d") {
        const spanDays = Math.ceil(span / DAY_MS);
        bucketCount = Math.max(14, Math.min(90, spanDays));
        bucketMs = spanDays > 90 ? Math.ceil(span / bucketCount) : DAY_MS;
        unit = bucketMs > DAY_MS ? "多日桶" : "1d 桶";
      } else {
        bucketCount = 14;
        bucketMs = Math.max(DAY_MS, Math.ceil(span / bucketCount));
        unit = bucketMs >= 6 * DAY_MS ? "周桶" : "多日桶";
      }
    }
    const bucketOrigin = now - bucketCount * bucketMs;
    const bucketIdxOf = (ts) => {
      const t = Number(ts) || 0;
      if (t < bucketOrigin) return -1;
      const idx = Math.floor((t - bucketOrigin) / bucketMs);
      return idx >= bucketCount ? bucketCount - 1 : idx;
    };

    // 预先构建完整等距时间桶（空桶保留，绝不跳空）
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({
      startMs: bucketOrigin + i * bucketMs,
      endMs: bucketOrigin + (i + 1) * bucketMs,
      pageTok: 0,
      pruneTok: 0,
      ops: 0,
      rollbacks: 0,
      gateChecks: 0,
      gateOptimal: 0,
      gateRate: null,
      recallInj: 0,
      recallCited: 0,
    }));
    const bucketSidSets = Array.from({ length: bucketCount }, () => new Set());

    const sidCond = sid ? " AND session_id = ?" : "";
    const baseParams = sid ? [sinceMs, sid] : [sinceMs];

    // 会话级统计容器（供排行榜使用：始终按时间窗聚合全量会话，不受单会话过滤隐藏排行对比）
    const sessMap = new Map();
    const touchSess = (s) => {
      if (!s || s === "global" || s === "project") return null;
      let o = sessMap.get(s);
      if (!o) {
        o = {
          sessionId: s,
          savedPageTokens: 0,
          savedPruneTokens: 0,
          beforeTokens: 0,
          afterTokens: 0,
          appliedPages: 0,
          prunePasses: 0,
          prunedItems: 0,
          reReadMisses: 0,
          rolledBack: 0,
          skipped: 0,
          lastModel: null,
          lastCheckpointAt: 0,
          gateChecks: 0,
          gateOptimal: 0,
          gateSuboptimal: 0,
          gateTimeouts: 0,
          gateMsWeighted: 0,
          recallChecks: 0,
          recallCandidates: 0,
          recallInjected: 0,
          recallCited: 0,
          recallTokens: 0,
          activeMemories: 0,
          lockedMemories: 0,
          autoProtectedMemories: 0,
          byTrigger: {},
          criteriaFail: {},
          slotCounts: {},
          lastActivityAt: 0,
        };
        sessMap.set(s, o);
      }
      return o;
    };

    // 1) checkpoints 聚合（严禁 SELECT working_set / diff_json）
    const ckRowsAll = db.prepare(
      `SELECT session_id, trigger_source, trigger_basis, distill_mode, model, status, skip_reason,
              shadowed_count, before_tokens, after_tokens, duration_ms, snr_before, snr_after,
              pressure_ratio_before, re_read_misses,
              llm_input_tokens, llm_output_tokens, llm_cached_tokens, usage_source, created_at
       FROM checkpoints WHERE created_at >= ? ORDER BY created_at ASC`
    ).all(sinceMs);

    const parseSnrFromBasis = (basis) => {
      const s = String(basis || "");
      const mPct = s.match(/snr\s*[:=]\s*(\d+(?:\.\d+)?)\s*%/i);
      if (mPct) return Math.max(0, Math.min(1, Number(mPct[1]) / 100));
      const mDec = s.match(/snr\s*[:=]\s*(0?\.\d+|1(?:\.0+)?)/i);
      if (mDec) return Math.max(0, Math.min(1, Number(mDec[1])));
      return null;
    };

    const kpiCk = {
      savedPageTokens: 0,
      savedPruneTokens: 0,
      totalSavedTokens: 0,
      distillOverheadEst: 0,
      distillWeightedCost: 0,
      kvCachePenaltyEst: 0,
      netAfterDistillTokens: 0,
      netSaved3Steps: 0,
      avgBreakEvenSteps: null,
      llmInputTokens: 0,
      llmOutputTokens: 0,
      llmCachedTokens: 0,
      llmPages: 0,
      realUsagePages: 0,
      usageCoveragePct: null,
      totalBeforeTokens: 0,
      totalAfterTokens: 0,
      avgCompressRatio: null,
      appliedPages: 0,
      deltaPages: 0,
      prunePasses: 0,
      prunedItems: 0,
      reReadMisses: 0,
      reReadMissRate: null,
      rolledBack: 0,
      skipped: 0,
    };
    const trigMap = new Map();
    const modeMap = new Map();
    const skipMap = new Map();
    const llmDurs = [];
    const snrBeforeVals = [];
    const snrAfterVals = [];
    const snrDeltaVals = [];
    const snrBuckets = [
      { key: "lt20", label: "<20%", count: 0 },
      { key: "20_35", label: "20-35%", count: 0 },
      { key: "35_50", label: "35-50%", count: 0 },
      { key: "ge50", label: "≥50%", count: 0 },
    ];
    let pruneDurSum = 0, pruneDurCnt = 0;

    const sessAppliedEvents = new Map();
    const sessGateTicks = new Map();

    for (const r of ckRowsAll) {
      const isPrune = r.trigger_source === "intra-turn-prune" || r.distill_mode === "tool-prune";
      const before = Number(r.before_tokens) || 0;
      const after = Number(r.after_tokens) || 0;
      const saved = Math.max(0, before - after);
      const dur = Number(r.duration_ms) || 0;
      const ts = Number(r.created_at) || 0;

      const recIn = Math.max(0, Number(r.llm_input_tokens) || 0);
      const recOut = Math.max(0, Number(r.llm_output_tokens) || 0);
      const recCached = Math.min(recIn, Math.max(0, Number(r.llm_cached_tokens) || 0));
      const dmStr = String(r.distill_mode || "");
      let rowIn = recIn;
      let rowOut = recOut;
      if (r.status === "applied" && !isPrune && dmStr.startsWith("llm") && recIn === 0 && recOut === 0) {
        // 仅对 Schema v9 之前的历史无 usage 记录使用保守兜底估算（保持 7500 / 10000 / 12000 历史口径连续性）
        rowIn = dmStr === "llm-delta" ? 7000 : (dmStr === "llm-predistill" ? 9000 : 10800);
        rowOut = dmStr === "llm-delta" ? 500 : (dmStr === "llm-predistill" ? 1000 : 1200);
      }

      const so = touchSess(r.session_id);
      if (so) {
        so.lastActivityAt = Math.max(so.lastActivityAt, ts);
        if (r.model) so.lastModel = r.model;
        if (r.status === "applied") {
          so.lastCheckpointAt = Math.max(so.lastCheckpointAt, ts);
          so.beforeTokens += before;
          so.afterTokens += after;
          if (isPrune) {
            so.savedPruneTokens += saved;
            so.prunePasses += 1;
            so.prunedItems += Math.max(0, Number(r.shadowed_count) || 0);
            so.reReadMisses += Math.max(0, Number(r.re_read_misses) || 0);
          } else {
            so.savedPageTokens += saved;
            so.appliedPages += 1;
          }
          const tkS = r.trigger_source || "unknown";
          if (!so.byTrigger[tkS]) so.byTrigger[tkS] = { count: 0, savedTokens: 0 };
          so.byTrigger[tkS].count += 1;
          so.byTrigger[tkS].savedTokens += saved;
          let arr = sessAppliedEvents.get(r.session_id);
          if (!arr) { arr = []; sessAppliedEvents.set(r.session_id, arr); }
          arr.push({
            ts,
            before,
            after,
            saved,
            isPrune,
            rowIn,
            rowOut,
            recCached,
            triggerSource: tkS,
            distillMode: dmStr || "rules",
            snrBefore: (r.snr_before != null && Number.isFinite(Number(r.snr_before)))
              ? Number(r.snr_before)
              : parseSnrFromBasis(r.trigger_basis),
            snrAfter: (r.snr_after != null && Number.isFinite(Number(r.snr_after)))
              ? Number(r.snr_after)
              : null,
            pressureRatioBefore: (r.pressure_ratio_before != null && Number.isFinite(Number(r.pressure_ratio_before)))
              ? Number(r.pressure_ratio_before)
              : null,
          });
        } else if (r.status === "rolled_back") {
          so.rolledBack += 1;
        } else if (r.status === "skipped") {
          so.skipped += 1;
        }
      }

      if (sid && r.session_id !== sid) continue;

      const bi = bucketIdxOf(ts);
      if (r.status === "applied") {
        kpiCk.totalBeforeTokens += before;
        kpiCk.totalAfterTokens += after;
        if (isPrune) {
          kpiCk.savedPruneTokens += saved;
          kpiCk.prunePasses += 1;
          kpiCk.prunedItems += Math.max(0, Number(r.shadowed_count) || 0);
          kpiCk.reReadMisses += Math.max(0, Number(r.re_read_misses) || 0);
          pruneDurSum += dur;
          pruneDurCnt += 1;
          const pSnrBefore = (r.snr_before != null && Number.isFinite(Number(r.snr_before))) ? Number(r.snr_before) : null;
          const pSnrAfter = (r.snr_after != null && Number.isFinite(Number(r.snr_after))) ? Number(r.snr_after) : null;
          if (pSnrAfter != null) snrAfterVals.push(pSnrAfter);
          if (pSnrBefore != null && pSnrAfter != null) snrDeltaVals.push(pSnrAfter - pSnrBefore);
        } else {
          kpiCk.savedPageTokens += saved;
          kpiCk.appliedPages += 1;
          if (dmStr === "llm-delta") kpiCk.deltaPages += 1;
          if (dmStr.startsWith("llm")) {
            kpiCk.llmPages += 1;
            if (dur > 0) llmDurs.push(dur);
            if ((recIn > 0 || recOut > 0) && r.usage_source === "provider") {
              kpiCk.realUsagePages += 1;
            }
          }
          const snrVal = (r.snr_before != null && Number.isFinite(Number(r.snr_before)))
            ? Number(r.snr_before)
            : parseSnrFromBasis(r.trigger_basis);
          const snrAfterVal = (r.snr_after != null && Number.isFinite(Number(r.snr_after)))
            ? Number(r.snr_after)
            : null;
          if (snrVal != null && Number.isFinite(snrVal)) {
            snrBeforeVals.push(snrVal);
            if (snrVal < 0.20) snrBuckets[0].count += 1;
            else if (snrVal < 0.35) snrBuckets[1].count += 1;
            else if (snrVal < 0.50) snrBuckets[2].count += 1;
            else snrBuckets[3].count += 1;
          }
          if (snrAfterVal != null) {
            snrAfterVals.push(snrAfterVal);
            if (snrVal != null && Number.isFinite(snrVal)) {
              snrDeltaVals.push(snrAfterVal - snrVal);
            }
          }
        }
        const roi = computeKvAwareRoi({
          savedTokens: saved,
          afterTokens: after,
          llmInputTokens: rowIn,
          llmOutputTokens: rowOut,
          cachedInputTokens: recCached,
          isPrune,
          horizonSteps: 3,
        });
        kpiCk.llmInputTokens += rowIn;
        kpiCk.llmOutputTokens += rowOut;
        kpiCk.llmCachedTokens += recCached;
        kpiCk.distillOverheadEst += roi.distillRawTokens;
        kpiCk.distillWeightedCost += roi.distillWeightedCost;
        kpiCk.kvCachePenaltyEst += roi.kvPenalty;
        const tk = r.trigger_source || "unknown";
        const te = trigMap.get(tk) || { key: tk, count: 0, savedTokens: 0 };
        te.count += 1;
        te.savedTokens += saved;
        trigMap.set(tk, te);

        const mk = r.distill_mode || "rules";
        modeMap.set(mk, (modeMap.get(mk) || 0) + 1);

        if (bi >= 0) {
          if (isPrune) buckets[bi].pruneTok += saved;
          else buckets[bi].pageTok += saved;
          buckets[bi].ops += 1;
          if (r.session_id) bucketSidSets[bi].add(r.session_id);
        }
      } else if (r.status === "rolled_back") {
        kpiCk.rolledBack += 1;
        if (bi >= 0) {
          buckets[bi].rollbacks += 1;
          if (r.session_id) bucketSidSets[bi].add(r.session_id);
        }
      } else if (r.status === "skipped") {
        kpiCk.skipped += 1;
        const sk = String(r.skip_reason || "unknown").split(":")[0];
        skipMap.set(sk, (skipMap.get(sk) || 0) + 1);
      }
    }
    kpiCk.totalSavedTokens = kpiCk.savedPageTokens + kpiCk.savedPruneTokens;
    kpiCk.netAfterDistillTokens = Math.max(0, kpiCk.totalSavedTokens - kpiCk.distillOverheadEst);
    const totalDirectCost = kpiCk.distillWeightedCost + kpiCk.kvCachePenaltyEst;
    kpiCk.netSaved3Steps = kpiCk.totalSavedTokens * 3 - totalDirectCost;
    kpiCk.avgBreakEvenSteps = kpiCk.totalSavedTokens > 0
      ? Number((totalDirectCost / kpiCk.totalSavedTokens).toFixed(2))
      : null;
    kpiCk.usageCoveragePct = kpiCk.llmPages > 0
      ? Number((kpiCk.realUsagePages / kpiCk.llmPages).toFixed(4))
      : null;
    if (kpiCk.totalBeforeTokens > 0) {
      kpiCk.avgCompressRatio = Number((kpiCk.totalSavedTokens / kpiCk.totalBeforeTokens).toFixed(4));
    }
    kpiCk.reReadMissRate = kpiCk.prunedItems > 0
      ? Number((kpiCk.reReadMisses / kpiCk.prunedItems).toFixed(4))
      : null;
    llmDurs.sort((a, b) => a - b);
    snrBeforeVals.sort((a, b) => a - b);
    snrAfterVals.sort((a, b) => a - b);
    const snrBeforeStats = {
      count: snrBeforeVals.length,
      avg: snrBeforeVals.length
        ? Number((snrBeforeVals.reduce((a, b) => a + b, 0) / snrBeforeVals.length).toFixed(4))
        : null,
      p50: snrBeforeVals.length ? percentileSorted(snrBeforeVals, 0.5) : null,
      highSnrFolds: snrBuckets[3].count,
      buckets: snrBuckets,
    };
    const snrAfterStats = {
      count: snrAfterVals.length,
      avg: snrAfterVals.length
        ? Number((snrAfterVals.reduce((a, b) => a + b, 0) / snrAfterVals.length).toFixed(4))
        : null,
      p50: snrAfterVals.length ? percentileSorted(snrAfterVals, 0.5) : null,
      avgDelta: snrDeltaVals.length
        ? Number((snrDeltaVals.reduce((a, b) => a + b, 0) / snrDeltaVals.length).toFixed(4))
        : null,
    };

    // 2) gate_events 聚合
    const gateRowsAll = db.prepare(
      `SELECT session_id, verdict, count, criteria_json, check_ms, created_at
       FROM gate_events WHERE created_at >= ? ORDER BY created_at ASC`
    ).all(sinceMs);

    const gateSum = { checks: 0, optimal: 0, suboptimal: 0, timeouts: 0, passRate: null, avgMs: 0 };
    const criteriaFail = { constitution: 0, mustKeep: 0, budget: 0, focus: 0, redundancy: 0, recent: 0 };
    const gateMsArr = [];
    let gateWeightedMs = 0;

    for (const r of gateRowsAll) {
      const cnt = Math.max(1, Number(r.count) || 1);
      const ms = Number(r.check_ms) || 0;
      const ts = Number(r.created_at) || 0;
      const isOpt = r.verdict === "optimal" || r.verdict === "optimal_agg";
      const isSub = r.verdict === "suboptimal";
      const isTo = r.verdict === "timeout";

      const so = touchSess(r.session_id);
      const critParsed = isSub ? parseJsonSafe(r.criteria_json, {}) : null;
      if (so) {
        let gArr = sessGateTicks.get(r.session_id);
        if (!gArr) { gArr = []; sessGateTicks.set(r.session_id, gArr); }
        gArr.push({ ts, count: cnt });
        so.lastActivityAt = Math.max(so.lastActivityAt, ts);
        so.gateChecks += cnt;
        so.gateMsWeighted += cnt * ms;
        if (isOpt) so.gateOptimal += cnt;
        else if (isSub) {
          so.gateSuboptimal += cnt;
          for (const ck of Object.keys(criteriaFail)) {
            const val = critParsed[ck];
            if (val === false || (val && typeof val === "object" && val.ok === false)) {
              so.criteriaFail[ck] = (so.criteriaFail[ck] || 0) + cnt;
            }
          }
        } else if (isTo) so.gateTimeouts += cnt;
      }

      if (sid && r.session_id !== sid) continue;

      gateSum.checks += cnt;
      gateWeightedMs += cnt * ms;
      if (ms >= 0) gateMsArr.push(ms);
      if (isOpt) gateSum.optimal += cnt;
      else if (isSub) {
        gateSum.suboptimal += cnt;
        for (const ck of Object.keys(criteriaFail)) {
          const val = critParsed[ck];
          if (val === false || (val && typeof val === "object" && val.ok === false)) {
            criteriaFail[ck] += cnt;
          }
        }
      } else if (isTo) {
        gateSum.timeouts += cnt;
      }

      const bi = bucketIdxOf(ts);
      if (bi >= 0) {
        buckets[bi].gateChecks += cnt;
        if (isOpt) buckets[bi].gateOptimal += cnt;
      }
    }
    gateSum.passRate = gateSum.checks > 0 ? Number((gateSum.optimal / gateSum.checks).toFixed(4)) : null;
    gateSum.avgMs = gateSum.checks > 0 ? Math.round((gateWeightedMs / gateSum.checks) * 100) / 100 : 0;
    gateMsArr.sort((a, b) => a - b);
    const gateLatency = {
      p50: percentileSorted(gateMsArr, 0.5),
      p95: percentileSorted(gateMsArr, 0.95),
      max: gateMsArr.length ? Math.round(gateMsArr[gateMsArr.length - 1] * 100) / 100 : 0,
      budget: 50,
      timeouts: gateSum.timeouts,
    };

    // 2b) 多轮真实节约核算（零额外 SQL：基于同会话后续 gate_events 实际观测步数 S_i，O(N log G)）
    const sumGateStepsInWindow = (ticks, startExclusive, endInclusive) => {
      if (!ticks || !ticks.length || endInclusive <= startExclusive) return 0;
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

    const scopedMultiTurnEvents = [];
    let sidSavingsEvents = null;
    let sidSawtoothHistory = null;

    for (const [sId, evList] of sessAppliedEvents.entries()) {
      const ticks = sessGateTicks.get(sId) || [];
      const pageTsList = [];
      for (const ev of evList) {
        if (!ev.isPrune) pageTsList.push(ev.ts);
      }
      let pagePtr = 0;
      const computed = [];
      const detailed = (sid && sId === sid) ? [] : null;
      const sawPts = (sid && sId === sid) ? [] : null;

      for (const ev of evList) {
        while (pagePtr < pageTsList.length && pageTsList[pagePtr] <= ev.ts) pagePtr += 1;
        const nextPageTs = pagePtr < pageTsList.length ? pageTsList[pagePtr] : now;
        const endTs = ev.isPrune ? Math.min(nextPageTs, ev.ts + 30 * MIN_MS) : nextPageTs;
        const observedSteps = sumGateStepsInWindow(ticks, ev.ts, endTs);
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
        computed.push(mt);
        if (!sid || sId === sid) scopedMultiTurnEvents.push(mt);
        if (detailed) {
          detailed.push({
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
        if (sawPts) {
          const pBefore = ev.pressureRatioBefore != null ? ev.pressureRatioBefore : null;
          const pAfter = (pBefore != null && ev.before > 0)
            ? Number(Math.max(0, pBefore * (ev.after / ev.before)).toFixed(4))
            : null;
          sawPts.push({
            ts: ev.ts,
            tokens: ev.before,
            pressureRatio: pBefore,
            snr: ev.snrBefore,
            event: ev.isPrune ? "prune_before" : "page_before",
            deltaTokens: ev.saved,
          });
          sawPts.push({
            ts: ev.ts + 1,
            tokens: ev.after,
            pressureRatio: pAfter,
            // 仅在实测到 snrAfter 时填写真实值；未实测历史记录如实置 null，绝不编造
            snr: ev.snrAfter != null ? ev.snrAfter : null,
            event: ev.isPrune ? "prune_after" : "page_after",
            deltaTokens: ev.saved,
          });
        }
      }

      const so = sessMap.get(sId);
      if (so && computed.length > 0) {
        const sMt = summarizeMultiTurnSavings(computed);
        so.multiTurn = {
          promptNet: sMt.realPromptNetSaved,
          kvNet: sMt.realKvNetSaved,
          avgSteps: sMt.observedAvgSteps,
          paidBack: sMt.paidBackCount,
          pages: sMt.totalAppliedPages,
          tailUnpaid: sMt.tailUnpaidCount,
          roiX: sMt.effectiveRoiMultiple,
        };
      }
      if (detailed) sidSavingsEvents = detailed.slice(-30).reverse();
      if (sawPts) sidSawtoothHistory = sawPts.slice(-60);
    }

    const globalMultiTurn = summarizeMultiTurnSavings(scopedMultiTurnEvents);
    kpiCk.multiTurn = globalMultiTurn;

    // 3) recall_events 聚合（严禁 SELECT items_json）
    const recRowsAll = db.prepare(
      `SELECT session_id, candidate_count, hit_count, injected_tokens, cited, skip_reason, check_ms, created_at
       FROM recall_events WHERE created_at >= ? ORDER BY created_at ASC`
    ).all(sinceMs);

    const recallFunnel = {
      checks: 0, candidates: 0, injected: 0, cited: 0,
      citationRate: null, injectionRate: null, avgInjectedTokens: 0, totalInjectedTokens: 0, avgMs: 0,
    };
    const recSkipMap = new Map();
    let recMsSum = 0;

    for (const r of recRowsAll) {
      const cand = Number(r.candidate_count) || 0;
      const hits = Number(r.hit_count) || 0;
      const tok = Number(r.injected_tokens) || 0;
      const cited = !!r.cited;
      const ms = Number(r.check_ms) || 0;
      const ts = Number(r.created_at) || 0;

      const so = touchSess(r.session_id);
      if (so) {
        so.lastActivityAt = Math.max(so.lastActivityAt, ts);
        so.recallChecks += 1;
        if (cand > 0) so.recallCandidates += 1;
        if (hits > 0) {
          so.recallInjected += 1;
          so.recallTokens += tok;
          if (cited) so.recallCited += 1;
        }
      }

      if (sid && r.session_id !== sid) continue;

      recallFunnel.checks += 1;
      recMsSum += ms;
      if (cand > 0) recallFunnel.candidates += 1;
      if (hits > 0) {
        recallFunnel.injected += 1;
        recallFunnel.totalInjectedTokens += tok;
        if (cited) recallFunnel.cited += 1;
      } else {
        const sr = String(r.skip_reason || "below-threshold");
        recSkipMap.set(sr, (recSkipMap.get(sr) || 0) + 1);
      }

      const bi = bucketIdxOf(ts);
      if (bi >= 0 && hits > 0) {
        buckets[bi].recallInj += 1;
        if (cited) buckets[bi].recallCited += 1;
      }
    }
    recallFunnel.citationRate = recallFunnel.injected > 0 ? Number((recallFunnel.cited / recallFunnel.injected).toFixed(4)) : null;
    recallFunnel.injectionRate = recallFunnel.checks > 0 ? Number((recallFunnel.injected / recallFunnel.checks).toFixed(4)) : null;
    recallFunnel.avgInjectedTokens = recallFunnel.injected > 0 ? Math.round(recallFunnel.totalInjectedTokens / recallFunnel.injected) : 0;
    recallFunnel.avgMs = recallFunnel.checks > 0 ? Math.round((recMsSum / recallFunnel.checks) * 100) / 100 : 0;

    // 4) memories 活跃槽位 & 作用域构成（含 user_locked 与 auto_protected 真实保护口径 + 每会话槽位归因）
    for (const r of db.prepare(
      `SELECT session_id, slot, COUNT(*) AS cnt,
              SUM(user_locked) AS locked_cnt,
              SUM(CASE WHEN user_locked = 0 AND auto_protected = 1 THEN 1 ELSE 0 END) AS auto_prot_cnt,
              MAX(updated_at) AS last_at
       FROM memories WHERE status = 'active' GROUP BY session_id, slot`
    ).all()) {
      const so = touchSess(r.session_id);
      if (!so) continue;
      const cnt = Number(r.cnt) || 0;
      const locked = Number(r.locked_cnt) || 0;
      const autoProt = Number(r.auto_prot_cnt) || 0;
      so.activeMemories += cnt;
      so.lockedMemories += locked;
      so.autoProtectedMemories += autoProt;
      if (r.slot && cnt > 0) {
        so.slotCounts[r.slot] = { total: cnt, locked, autoProtected: autoProt };
      }
      so.lastActivityAt = Math.max(so.lastActivityAt, Number(r.last_at) || 0);
    }

    let memWhere = "WHERE status = 'active'";
    let memParams = [];
    if (sid) {
      const sidPk = normalizeProjectKey(opts.projectKey || getSessionProjectKey(sid));
      const sfMem = sharedScopeFilter("", sidPk);
      memWhere = `WHERE status = 'active' AND (session_id = ? OR ${sfMem.sql})`;
      memParams = [sid, ...sfMem.params];
    }
    const slotRows = db.prepare(
      `SELECT slot,
              SUM(CASE WHEN user_locked = 1 THEN 1 ELSE 0 END) AS locked_n,
              SUM(CASE WHEN user_locked = 0 AND auto_protected = 1 THEN 1 ELSE 0 END) AS auto_prot_n,
              SUM(CASE WHEN user_locked = 0 AND origin = 'llm' THEN 1 ELSE 0 END) AS llm_n,
              SUM(CASE WHEN user_locked = 0 AND origin != 'llm' THEN 1 ELSE 0 END) AS other_n
       FROM memories ${memWhere} GROUP BY slot`
    ).all(...memParams);
    const slotOrder = ["constraint", "decision", "goal", "progress", "open_issue", "next_step", "note"];
    const slotByMap = new Map(slotRows.map((r) => [r.slot, r]));
    const memorySlots = slotOrder.map((k) => {
      const r = slotByMap.get(k);
      return {
        key: k,
        locked: Number(r && r.locked_n) || 0,
        autoProtected: Number(r && r.auto_prot_n) || 0,
        llm: Number(r && r.llm_n) || 0,
        other: Number(r && r.other_n) || 0,
      };
    }).filter((x) => (x.locked + x.llm + x.other) > 0);

    const scopeRows = db.prepare(
      `SELECT scope, COUNT(*) AS cnt FROM memories ${memWhere} GROUP BY scope`
    ).all(...memParams);
    const memoryScopes = { session: 0, project: 0, global: 0 };
    for (const r of scopeRows) {
      if (r.scope in memoryScopes) memoryScopes[r.scope] = Number(r.cnt) || 0;
    }
    const activeMemories = memorySlots.reduce((a, s) => a + s.locked + s.llm + s.other, 0);
    const lockedMemories = memorySlots.reduce((a, s) => a + s.locked, 0);
    const autoProtectedMemories = memorySlots.reduce((a, s) => a + s.autoProtected, 0);
    const protectedTotal = lockedMemories + autoProtectedMemories;

    // 5) curation_log 修订活力
    const curRows = db.prepare(
      `SELECT op, COUNT(*) AS cnt FROM curation_log WHERE created_at >= ?${sidCond} GROUP BY op`
    ).all(...baseParams);
    const curationOps = { create: 0, edit: 0, lock: 0, resolve: 0, undo: 0, other: 0 };
    let curationTotal = 0;
    for (const r of curRows) {
      const n = Number(r.cnt) || 0;
      curationTotal += n;
      const op = String(r.op || "").toLowerCase();
      if (op.includes("create")) curationOps.create += n;
      else if (op.includes("undo")) curationOps.undo += n;
      else if (op.includes("lock")) curationOps.lock += n;
      else if (op.includes("resolve")) curationOps.resolve += n;
      else if (op.includes("edit") || op.includes("update")) curationOps.edit += n;
      else curationOps.other += n;
    }

    // 计算时间桶守门率，并仅对有事件的桶挂载去重 sessionIds（空桶零额外字节）
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      b.gateRate = b.gateChecks > 0 ? Number((b.gateOptimal / b.gateChecks).toFixed(4)) : null;
      if (bucketSidSets[i].size > 0) {
        b.sids = [...bucketSidSets[i]];
      }
    }

    const dbSt = stats();
    const curCountRow = db.prepare("SELECT COUNT(*) AS n FROM curation_log").get();
    const bySession = [...sessMap.values()].map((s) => {
      const row = {
        sessionId: s.sessionId,
        savedPageTokens: s.savedPageTokens,
        savedPruneTokens: s.savedPruneTokens,
        totalSavedTokens: s.savedPageTokens + s.savedPruneTokens,
        avgCompressRatio: s.beforeTokens > 0 ? Number(((s.savedPageTokens + s.savedPruneTokens) / s.beforeTokens).toFixed(4)) : null,
        appliedPages: s.appliedPages,
        prunePasses: s.prunePasses,
        prunedItems: s.prunedItems,
        reReadMisses: s.reReadMisses,
        reReadMissRate: s.prunedItems > 0 ? Number((s.reReadMisses / s.prunedItems).toFixed(4)) : null,
        rolledBack: s.rolledBack,
        skipped: s.skipped,
        lastModel: s.lastModel,
        lastCheckpointAt: s.lastCheckpointAt,
        gateChecks: s.gateChecks,
        gateOptimal: s.gateOptimal,
        gateSuboptimal: s.gateSuboptimal,
        gateTimeouts: s.gateTimeouts,
        gatePassRate: s.gateChecks > 0 ? Number((s.gateOptimal / s.gateChecks).toFixed(4)) : null,
        gateAvgMs: s.gateChecks > 0 ? Math.round((s.gateMsWeighted / s.gateChecks) * 100) / 100 : 0,
        recallChecks: s.recallChecks,
        recallCandidates: s.recallCandidates,
        recallInjected: s.recallInjected,
        recallCited: s.recallCited,
        recallCiteRate: s.recallInjected > 0 ? Number((s.recallCited / s.recallInjected).toFixed(4)) : null,
        recallAvgTok: s.recallInjected > 0 ? Math.round(s.recallTokens / s.recallInjected) : 0,
        activeMemories: s.activeMemories,
        lockedMemories: s.lockedMemories,
        autoProtectedMemories: s.autoProtectedMemories || 0,
        lastActivityAt: s.lastActivityAt,
      };
      if (Object.keys(s.byTrigger).length > 0) row.byTrigger = s.byTrigger;
      if (Object.keys(s.criteriaFail).length > 0) row.criteriaFail = s.criteriaFail;
      if (Object.keys(s.slotCounts).length > 0) row.slotCounts = s.slotCounts;
      if (s.multiTurn) row.multiTurn = s.multiTurn;
      return row;
    });

    const sessionDetail = sid ? {
      sessionId: sid,
      savingsEvents: sidSavingsEvents || [],
      sawtoothHistory: sidSawtoothHistory || [],
      runtimeStages: {
        gate: {
          checks: gateSum.checks,
          optimal: gateSum.optimal,
          suboptimal: gateSum.suboptimal,
          timeouts: gateSum.timeouts,
          passRate: gateSum.passRate,
          avgMs: gateSum.avgMs,
          criteriaFail,
        },
        recall: {
          checks: recallFunnel.checks,
          injected: recallFunnel.injected,
          cited: recallFunnel.cited,
          citationRate: recallFunnel.citationRate,
          avgInjectedTokens: recallFunnel.avgInjectedTokens,
        },
        prune: {
          passes: kpiCk.prunePasses,
          prunedItems: kpiCk.prunedItems,
          savedTokens: kpiCk.savedPruneTokens,
          reReadMisses: kpiCk.reReadMisses,
          reReadMissRate: kpiCk.reReadMissRate,
          avgMs: pruneDurCnt > 0 ? Math.round((pruneDurSum / pruneDurCnt) * 100) / 100 : 0,
        },
        pages: {
          applied: kpiCk.appliedPages,
          rolledBack: kpiCk.rolledBack,
          skipped: kpiCk.skipped,
          savedTokens: kpiCk.savedPageTokens,
        },
      },
    } : null;

    const result = {
      range,
      sinceMs,
      now,
      bucketUnit: unit,
      bucketGranularity: granularity,
      bucketOptions,
      bucketMs,
      checkpoints: kpiCk,
      multiTurn: globalMultiTurn,
      snrBeforeStats,
      snrAfterStats,
      triggerDist: [...trigMap.values()].sort((a, b) => b.savedTokens - a.savedTokens || b.count - a.count),
      distillModes: [...modeMap.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count),
      skipReasons: [...skipMap.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count).slice(0, 6),
      gate: { summary: gateSum, criteriaFail, latency: gateLatency },
      recall: {
        funnel: recallFunnel,
        skipReasons: [...recSkipMap.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count).slice(0, 6),
      },
      memories: {
        active: activeMemories,
        locked: lockedMemories,
        autoProtected: autoProtectedMemories,
        protectedTotal,
        protectedRatio: activeMemories > 0 ? Number((protectedTotal / activeMemories).toFixed(4)) : 0,
        shared: memoryScopes.project + memoryScopes.global,
        lockRatio: activeMemories > 0 ? Number((lockedMemories / activeMemories).toFixed(4)) : 0,
        slots: memorySlots,
        scopes: memoryScopes,
        curationTotal,
        curationOps,
      },
      buckets,
      bySession,
      selfObs: {
        llmP50: percentileSorted(llmDurs, 0.5),
        llmP95: percentileSorted(llmDurs, 0.95),
        pruneAvgMs: pruneDurCnt > 0 ? Math.round((pruneDurSum / pruneDurCnt) * 100) / 100 : 0,
        recallAvgMs: recallFunnel.avgMs,
        gateAvgMs: gateSum.avgMs,
        dbBytes: dbSt.dbBytes,
        gateRows: dbSt.gateEvents,
        gateCap: DEFAULT_RETENTION_CONFIG.gateLogMaxRows,
        recallRows: dbSt.recallEvents,
        recallCap: DEFAULT_RETENTION_CONFIG.recallLogMaxRows,
        curationRows: Number(curCountRow && curCountRow.n) || 0,
        curationCap: DEFAULT_RETENTION_CONFIG.curationLogMaxTotal,
      },
      dbStats: {
        ...dbSt,
        curationLog: Number(curCountRow && curCountRow.n) || 0,
      },
    };
    if (sessionDetail) result.sessionDetail = sessionDetail;
    return result;
  }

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
