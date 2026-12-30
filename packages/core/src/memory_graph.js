/**
 * @resido/core/memory-graph — Zero-dep SQLite entity graph, bi-temporal recall,
 * and superseded-value echo quarantine (Schema v13).
 *
 * Host-agnostic & strictly read/write safe on node:sqlite DatabaseSync.
 */
import path from "node:path";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "what", "which",
  "when", "where", "how", "who", "does", "did", "can", "will", "should", "have", "has", "had",
  "into", "onto", "after", "before", "about", "across", "during", "our", "your", "their", "its",
  "current", "latest", "value", "setting", "used", "being", "than", "then", "all", "any", "not",
]);

const ECHO_PHRASE_RE = /\b(smoke\s+check|passed\s+with|verified\s+with|confirmed\b.*\bwith|initial\b.*\bwith|baseline\b.*\bwith|tested\s+with)\b/i;

const SALIENT_VALUE_STOPWORDS = new Set([
  "true", "false", "null", "undefined", "none", "initial", "configured", "updated", "switched",
  "changed", "migrated", "moved", "replaced", "superseding", "earlier", "setting", "internal",
  "service", "config", "default", "defaults", "value", "values", "active", "using", "across",
  "enabled", "disabled", "completed", "passed", "failed", "verified", "check", "smoke", "after",
  "before", "latest", "current", "previous", "production", "staging", "local", "system",
]);

/**
 * Parse a YYYY/MM/DD, YYYY-MM-DD, or ISO timestamp string into an integer YYYYMMDD key (0 if invalid).
 */
export function normalizeDateKey(dateStr) {
  const m = String(dateStr || "").match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (!m) return 0;
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
}

/**
 * Normalize a raw event date string or epoch ms into a compact ISO date/timestamp string (or null).
 */
export function normalizeEventTimeIso(val) {
  if (val == null || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    try { return new Date(val).toISOString(); } catch (_err) { void _err; return null; }
  }
  const s = String(val).trim();
  if (!s) return null;
  const slash = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (slash) {
    return `${slash[1]}-${String(slash[2]).padStart(2, "0")}-${String(slash[3]).padStart(2, "0")}`;
  }
  return s;
}

/** Normalize an optional mutable-fact key (trimmed, lowercase, snake_case, capped at 96 chars). */
export function normalizeFactKey(raw) {
  if (raw == null || raw === "") return null;
  const s = String(raw).trim().toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_.:/-]/g, "").slice(0, 96);
  return s || null;
}

/**
 * Validate an LLM-emitted `event_time` against `sourceText` to eliminate hallucinated dates.
 * When `sourceText` is omitted/null, returns the normalized value unchanged (backward compatible).
 */
export function groundEventTime(rawEventTime, sourceText = null) {
  const norm = normalizeEventTimeIso(rawEventTime);
  if (!norm) return null;
  if (sourceText == null) return norm;
  const targetKey = normalizeDateKey(norm);
  if (!targetKey) return null;
  const srcKeys = new Set();
  for (const m of String(sourceText).matchAll(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/g)) {
    const k = Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
    if (k > 0) srcKeys.add(k);
  }
  return srcKeys.has(targetKey) ? norm : null;
}

/**
 * Extract general-purpose normalized entity keys from text:
 *   file paths (+ basename), ticket IDs, snake_case, kebab-case, camelCase, and filenames.
 */
export function extractEntities(text) {
  const out = new Set();
  const s = String(text || "");
  if (!s) return [];
  for (const m of s.matchAll(/\b(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}\b/g)) {
    const full = m[0].toLowerCase();
    out.add(full);
    const base = path.basename(full);
    if (base.length >= 4) out.add(base);
  }
  for (const m of s.matchAll(/\b[A-Z]{2,6}-\d{2,6}\b/g)) {
    out.add(m[0].toLowerCase());
  }
  for (const m of s.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gi)) {
    out.add(m[0].toLowerCase());
  }
  for (const m of s.matchAll(/\b[a-z][a-z0-9]*(?:-[a-z][a-z0-9]+)+\b/gi)) {
    const k = m[0].toLowerCase();
    if (!STOPWORDS.has(k) && k.length >= 5) out.add(k);
  }
  for (const m of s.matchAll(/\b[a-z][a-z0-9]*[A-Z][a-zA-Z0-9]*\b/g)) {
    out.add(m[0].toLowerCase());
  }
  for (const m of s.matchAll(/\b[a-zA-Z0-9_-]+\.(?:js|mjs|ts|json|db|sql|md|yml|yaml|py|go|rs)\b/gi)) {
    out.add(m[0].toLowerCase());
  }
  return [...out].slice(0, 32);
}

/**
 * Detect explicit temporal reasoning intent inside a natural-language query.
 */
export function detectTemporalIntent(question) {
  const q = String(question || "");
  const asksBefore = /\b(before|earlier|previous|previously|originally|initial|prior\s+to|old)\b/i.test(q);
  const afterMatch = q.match(/\bafter\s+(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/i);
  const afterDate = afterMatch
    ? Number(afterMatch[1]) * 10000 + Number(afterMatch[2]) * 100 + Number(afterMatch[3])
    : 0;
  const beforeMatch = q.match(/\bbefore\s+(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/i);
  const beforeDate = beforeMatch
    ? Number(beforeMatch[1]) * 10000 + Number(beforeMatch[2]) * 100 + Number(beforeMatch[3])
    : 0;
  const asksLatest = /\b(latest|current|currently|now|in_progress)\b/i.test(q);
  return { asksBefore, afterDate, beforeDate, asksLatest };
}

function tokenizeValueCandidates(text) {
  const s = String(text || "").replace(/^\[\d{4}[-/]\d{1,2}[-/]\d{1,2}[^\]]*\]\s*/, "");
  const out = new Set();
  // Paths, URLs, URIs (e.g. s3://legacy-builds, tmp_backups/)
  for (const m of s.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s,.;)]+/gi)) {
    out.add(m[0].toLowerCase());
  }
  for (const m of s.matchAll(/\b[a-zA-Z0-9_.-]+\/(?=[,\s.;)]|$)/g)) {
    if (m[0].length >= 4) out.add(m[0].toLowerCase());
  }
  // Numbers with optional units / version / port / rate / hyphenated tokens
  for (const m of s.matchAll(/\b[a-zA-Z0-9][a-zA-Z0-9._:-]{2,}\b/g)) {
    const raw = m[0];
    const low = raw.toLowerCase();
    if (SALIENT_VALUE_STOPWORDS.has(low) || STOPWORDS.has(low)) continue;
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(low)) continue;
    const isNumericOrPort = /\d/.test(raw);
    const isStructured = /[-_.:/]/.test(raw) || /[a-z][A-Z]/.test(raw) || /^[A-Z][a-z]+[A-Z]/.test(raw);
    if (isNumericOrPort || isStructured) {
      out.add(low);
    }
  }
  return out;
}

/**
 * Extract salient value tokens present ONLY in `oldContent` (absent from `newContent`),
 * used to identify stale echo memories after a `supersedeMemory` transition.
 */
export function extractSupersededValueTokens(oldContent, newContent) {
  const oldToks = tokenizeValueCandidates(oldContent);
  const newToks = tokenizeValueCandidates(newContent);
  const newLower = String(newContent || "").toLowerCase();
  const oldOnly = [];
  for (const tok of oldToks) {
    if (newToks.has(tok) || newLower.includes(tok)) continue;
    if (tok.length >= 3) oldOnly.push(tok);
  }
  return oldOnly;
}

/**
 * Replace entity index rows for a memory ID (idempotent, safe if table missing on legacy DBs).
 */
export function syncMemoryEntities(db, memoryId, content, tags = []) {
  if (!db || !memoryId) return 0;
  try {
    const tagText = Array.isArray(tags) ? tags.join(" ") : String(tags || "");
    const ents = new Set([
      ...extractEntities(content),
      ...extractEntities(tagText),
      ...(Array.isArray(tags) ? tags.map((t) => String(t || "").trim().toLowerCase()).filter((t) => t.length >= 3) : []),
    ]);
    db.prepare("DELETE FROM memory_entities WHERE memory_id = ?").run(String(memoryId));
    if (ents.size === 0) return 0;
    const ins = db.prepare("INSERT INTO memory_entities (memory_id, entity_key) VALUES (?, ?)");
    let n = 0;
    for (const ek of ents) {
      ins.run(String(memoryId), ek);
      n += 1;
      if (n >= 32) break;
    }
    return n;
  } catch (_err) {
    void _err;
    return 0;
  }
}

/**
 * Quarantine same-session echo/verification memories that still carry a superseded old value
 * (without carrying the new value). Quarantined rows are archived with `valid_to` set so they
 * never pollute normal/entity-graph recall, while remaining queryable via bi-temporal `asksBefore`.
 */
export function quarantineSupersededEchoes(db, {
  sessionId,
  oldId,
  oldContent,
  newContent,
  newId = null,
  factKey = null,
  validTo = null,
} = {}) {
  if (!db || !sessionId || !oldContent || !newContent) return 0;
  const oldOnly = extractSupersededValueTokens(oldContent, newContent);
  const newOnly = extractSupersededValueTokens(newContent, oldContent);
  if (oldOnly.length === 0 && !factKey) return 0;
  const effValidTo = normalizeEventTimeIso(validTo) || new Date().toISOString();
  try {
    const rows = db.prepare(
      `SELECT id, content, fact_key, status, user_locked
       FROM memories
       WHERE session_id = ? AND status IN ('active', 'archived')
         AND user_locked = 0 AND (valid_to IS NULL OR valid_to = '')
         AND id != ? AND (? IS NULL OR id != ?)`
    ).all(String(sessionId), String(oldId || ""), newId ? String(newId) : null, newId ? String(newId) : null);

    const upd = db.prepare(
      "UPDATE memories SET status = 'archived', valid_to = ?, supersedes_id = COALESCE(supersedes_id, ?), updated_at = ? WHERE id = ?"
    );
    const now = Date.now();
    let count = 0;
    for (const r of rows) {
      const low = String(r.content || "").toLowerCase();
      const sameFactKey = !!(factKey && r.fact_key && String(r.fact_key).toLowerCase() === String(factKey).toLowerCase());
      const hasOldVal = oldOnly.some((tok) => low.includes(tok));
      const hasNewVal = newOnly.some((tok) => low.includes(tok));
      if (hasNewVal) continue;
      if (sameFactKey || (hasOldVal && ECHO_PHRASE_RE.test(r.content || ""))) {
        upd.run(effValidTo, newId ? String(newId) : null, now, r.id);
        count += 1;
      }
    }
    return count;
  } catch (_err) {
    void _err;
    return 0;
  }
}

function buildScopeFilter(sessionId, projectKey) {
  const sid = String(sessionId || "");
  const pk = String(projectKey || "");
  if (pk) {
    return {
      sql: "(m.session_id = ? OR (m.scope = 'project' AND m.project_key = ?) OR m.scope = 'global')",
      params: [sid, pk],
    };
  }
  return {
    sql: "(m.session_id = ? OR m.scope = 'global')",
    params: [sid],
  };
}

/**
 * 1-hop entity-cooccurrence graph recall on SQLite `memory_entities`.
 * Excludes superseded / expired rows (`valid_to` set or `status='deleted'`).
 */
export function queryEntityGraphRecall(db, { sessionId, projectKey = "", query = "", limit = 8 } = {}) {
  if (!db || !query) return [];
  const lim = Math.max(1, Math.min(20, Number(limit) || 8));
  try {
    const seedEnts = new Set(extractEntities(query));
    const qWords = String(query).toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
    const scope = buildScopeFilter(sessionId, projectKey);

    for (const w of qWords.slice(0, 6)) {
      const rows = db.prepare(
        `SELECT DISTINCT me.entity_key
         FROM memory_entities me
         JOIN memories m ON m.id = me.memory_id
         WHERE ${scope.sql} AND me.entity_key LIKE ? LIMIT 10`
      ).all(...scope.params, `%${w}%`);
      for (const r of rows) seedEnts.add(r.entity_key);
    }
    if (seedEnts.size === 0) return [];

    const seedArr = [...seedEnts].slice(0, 24);
    const sp = seedArr.map(() => "?").join(",");
    // W14-02: Prefer strictly active memories for DF/IDF so archived clones never skew mega-hub thresholds;
    // fall back to active + non-superseded archived when a store has zero active entity rows (e.g. cold recall).
    const activeTotRow = db.prepare(
      "SELECT COUNT(DISTINCT me.memory_id) AS n FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE m.status = 'active'"
    ).get();
    const activeTotal = Number((activeTotRow && activeTotRow.n) || 0);
    const dfWhere = activeTotal > 0
      ? "m.status = 'active'"
      : "m.status IN ('active', 'archived') AND (m.valid_to IS NULL OR m.valid_to = '')";
    const totalMems = activeTotal > 0
      ? activeTotal
      : Math.max(1, Number((db.prepare(
        `SELECT COUNT(DISTINCT me.memory_id) AS n FROM memory_entities me JOIN memories m ON m.id = me.memory_id WHERE ${dfWhere}`
      ).get() || {}).n || 1));
    const hubCap = Math.max(25, Math.floor(totalMems * 0.05));
    const seedDfRows = db.prepare(
      `SELECT me.entity_key, COUNT(DISTINCT me.memory_id) AS df
       FROM memory_entities me JOIN memories m ON m.id = me.memory_id
       WHERE ${dfWhere} AND me.entity_key IN (${sp})
       GROUP BY me.entity_key`
    ).all(...seedArr);
    const seedDf = new Map(seedDfRows.map((r) => [r.entity_key, Number(r.df) || 1]));
    const nonHubSeeds = seedArr.filter((k) => (seedDf.get(k) || 1) <= hubCap);
    const bridgeSeeds = nonHubSeeds.length > 0 ? nonHubSeeds : seedArr;
    const bp = bridgeSeeds.map(() => "?").join(",");
    const hop0 = db.prepare(
      `SELECT DISTINCT me.memory_id
       FROM memory_entities me
       JOIN memories m ON m.id = me.memory_id
       WHERE ${scope.sql} AND me.entity_key IN (${bp})
         AND m.status IN ('active', 'archived') AND (m.valid_to IS NULL OR m.valid_to = '')
       LIMIT 24`
    ).all(...scope.params, ...bridgeSeeds);

    const neighborEnts = new Set(seedArr);
    if (hop0.length > 0) {
      const hIds = hop0.map((r) => r.memory_id);
      const hp = hIds.map(() => "?").join(",");
      const nb = db.prepare(
        `SELECT DISTINCT entity_key FROM memory_entities WHERE memory_id IN (${hp}) LIMIT 48`
      ).all(...hIds);
      for (const r of nb) neighborEnts.add(r.entity_key);
    }

    const nbArr = [...neighborEnts].slice(0, 64);
    const np = nbArr.map(() => "?").join(",");
    const dfRows = db.prepare(
      `SELECT me.entity_key, COUNT(DISTINCT me.memory_id) AS df
       FROM memory_entities me JOIN memories m ON m.id = me.memory_id
       WHERE ${dfWhere} AND me.entity_key IN (${np})
       GROUP BY me.entity_key`
    ).all(...nbArr);
    const idfMap = new Map(dfRows.map((r) => [r.entity_key, 1 / (1 + Math.log(1 + (Number(r.df) || 1)))]));
    const matchedRows = db.prepare(
      `SELECT m.*, me.entity_key
       FROM memory_entities me
       JOIN memories m ON m.id = me.memory_id
       WHERE ${scope.sql} AND me.entity_key IN (${np})
         AND m.status IN ('active', 'archived') AND (m.valid_to IS NULL OR m.valid_to = '')
       LIMIT 400`
    ).all(...scope.params, ...nbArr);
    const byId = new Map();
    for (const r of matchedRows) {
      const w = idfMap.get(r.entity_key) || 0.2;
      let cur = byId.get(r.id);
      if (!cur) {
        cur = { row: r, score: 0, hits: 0 };
        byId.set(r.id, cur);
      }
      cur.score += w;
      cur.hits += 1;
    }
    return [...byId.values()]
      .sort((a, b) => (b.score - a.score)
        || ((b.row.status === "active" ? 1 : 0) - (a.row.status === "active" ? 1 : 0))
        || String(b.row.event_time || "").localeCompare(String(a.row.event_time || ""))
        || ((Number(b.row.updated_at) || 0) - (Number(a.row.updated_at) || 0)))
      .slice(0, lim)
      .map((x) => ({ ...x.row, entity_overlap: x.hits, idf_score: Number(x.score.toFixed(4)) }));
  } catch (_err) {
    void _err;
    return [];
  }
}

/**
 * Bi-temporal recall for explicit historical/chronological queries (`before`, `after YYYY-MM-DD`, `previous`).
 */
export function queryBiTemporalRecall(db, { sessionId, projectKey = "", query = "", limit = 4 } = {}) {
  const intent = detectTemporalIntent(query);
  if (!db || (!intent.asksBefore && !(intent.afterDate > 0) && !(intent.beforeDate > 0))) {
    return { intent, matched: false, rows: [], suppressFactKeys: [] };
  }
  const lim = Math.max(1, Math.min(10, Number(limit) || 4));
  try {
    const scope = buildScopeFilter(sessionId, projectKey);
    const allRows = db.prepare(
      `SELECT m.* FROM memories m
       WHERE ${scope.sql} AND m.status IN ('active', 'archived')
       ORDER BY COALESCE(m.event_time, '') DESC, m.updated_at DESC
       LIMIT 200`
    ).all(...scope.params);

    const rowDateKey = (r) => normalizeDateKey(r.event_time || r.valid_from || r.content || "")
      || normalizeDateKey(r.created_at ? new Date(Number(r.created_at)).toISOString() : "");

    const filtered = allRows.filter((r) => {
      const dNum = rowDateKey(r);
      const isSuperseded = !!(r.valid_to && String(r.valid_to).trim()) || !!r.supersedes_id;
      if (intent.afterDate > 0) return dNum > intent.afterDate;
      if (intent.beforeDate > 0) return dNum > 0 && dNum < intent.beforeDate;
      if (intent.asksBefore) return isSuperseded;
      return true;
    });
    if (filtered.length === 0) {
      return { intent, matched: false, rows: [], suppressFactKeys: [] };
    }

    const qEnts = new Set(extractEntities(query));
    const qWords = String(query).toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOPWORDS.has(w));

    const scored = filtered.map((r) => {
      const low = String(r.content || "").toLowerCase();
      let score = 0;
      if (r.fact_key && qEnts.has(String(r.fact_key).toLowerCase())) score += 6;
      for (const e of qEnts) if (low.includes(e)) score += 3;
      for (const w of qWords) if (low.includes(w)) score += 1;
      if (intent.asksBefore && r.valid_to) score += 2;
      if (intent.afterDate > 0 && r.status === "active") score += 2;
      return { row: r, score, dNum: rowDateKey(r) };
    }).filter((x) => x.score > 0).sort((a, b) => (
      (b.score - a.score) || (intent.asksBefore ? a.dNum - b.dNum : b.dNum - a.dNum)
    ));

    const picked = scored.slice(0, lim).map((x) => x.row);
    const suppressFactKeys = [...new Set(picked.map((r) => r.fact_key).filter(Boolean))];
    return { intent, matched: picked.length > 0, rows: picked, suppressFactKeys };
  } catch (_err) {
    void _err;
    return { intent, matched: false, rows: [], suppressFactKeys: [] };
  }
}

/** Reciprocal Rank Fusion across ranked arrays of `{ id, weight? }`. */
export function fuseRrfRanks(rankLists, k = 60) {
  const scores = new Map();
  for (const list of rankLists || []) {
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i += 1) {
      const id = list[i] && (list[i].id || list[i].memory_id);
      if (!id) continue;
      const w = Number.isFinite(Number(list[i].weight)) ? Number(list[i].weight) : 1;
      scores.set(String(id), (scores.get(String(id)) || 0) + w / (k + i + 1));
    }
  }
  return scores;
}

/** Cosine similarity between two equal-length numeric vectors (0 on mismatch/zero norm). */
export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length === 0 || vecA.length !== vecB.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b; na += a * a; nb += b * b;
  }
  return (na > 0 && nb > 0) ? (dot / (Math.sqrt(na) * Math.sqrt(nb))) : 0;
}

/**
 * Optional EmbeddingPort + RRF hybrid recall helper (fail-soft to `baseResult`).
 */
export async function mergeEmbeddingRecallRrf({
  baseResult, store, session, sessionId, cue, config, embeddingPort, signal, formatRecallBlock, estimateTokensFn,
}) {
  if (!embeddingPort || typeof embeddingPort.embed !== "function" || (typeof embeddingPort.isAvailable === "function" && embeddingPort.isAvailable() === false)) {
    return baseResult;
  }
  const t0 = performance.now();
  if (!config?.enabled || !store || typeof store.searchRecallPool !== "function") return baseResult;
  const sid = String(sessionId || (session && (session.id || session.sessionId)) || "");
  const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
  try {
    const pool = (typeof store.listMemories === "function" && sid)
      ? store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 32 })
        .concat(store.searchRecallPool(cue, { sessionId: sid, projectKey: sessCwd, includeActiveSession: false, limit: 32 }))
      : store.searchRecallPool(cue, { sessionId: sid, projectKey: sessCwd, includeActiveSession: true, limit: 48 });
    const uniq = []; const seen = new Set();
    for (const m of pool) {
      if (!m || !m.id || seen.has(m.id) || (m.validTo && String(m.validTo).trim())) continue;
      seen.add(m.id); uniq.push(m);
      if (uniq.length >= 40) break;
    }
    if (!uniq.length) return baseResult;
    const vecs = await embeddingPort.embed([String(cue || ""), ...uniq.map((m) => String(m.content || ""))], { signal });
    if (!Array.isArray(vecs) || vecs.length !== uniq.length + 1) return baseResult;
    const qVec = vecs[0];
    const minSim = Number(config.embeddingMinSim) || 0.25;
    const embRank = uniq.map((m, i) => ({ id: m.id, sim: cosineSimilarity(qVec, vecs[i + 1]) }))
      .filter((x) => x.sim >= minSim).sort((a, b) => b.sim - a.sim).slice(0, 8)
      .map((x) => ({ id: x.id, weight: 1.25 }));
    if (!embRank.length) return baseResult;
    const byId = new Map(uniq.map((m) => [m.id, m]));
    for (const it of (baseResult.items || [])) if (it && !byId.has(it.id)) byId.set(it.id, it);
    const rrf = fuseRrfRanks([(baseResult.items || []).map((x) => ({ id: x.id, weight: 1.0 })), embRank], 60);
    const ranked = [...rrf.entries()].sort((a, b) => b[1] - a[1]).slice(0, config.maxItems || 4)
      .map(([id, score]) => ({ ...byId.get(id), score: Number(score.toFixed(4)) })).filter((x) => x && x.content);
    const recallText = formatRecallBlock(ranked);
    return {
      injected: ranked.length > 0, channel: baseResult.injected ? "rrf-hybrid" : "embedding",
      anchorMode: baseResult.anchorMode || "direct",
      skipReason: ranked.length > 0 ? null : baseResult.skipReason, candidateCount: uniq.length,
      items: ranked, recallText, injectedTokens: estimateTokensFn(recallText),
      checkMs: Number((performance.now() - t0).toFixed(2)),
    };
  } catch (_err) {
    void _err;
    return baseResult;
  }
}

export default {
  normalizeDateKey,
  normalizeEventTimeIso,
  normalizeFactKey,
  groundEventTime,
  extractEntities,
  detectTemporalIntent,
  extractSupersededValueTokens,
  syncMemoryEntities,
  quarantineSupersededEchoes,
  queryEntityGraphRecall,
  queryBiTemporalRecall,
  fuseRrfRanks,
  cosineSimilarity,
  mergeEmbeddingRecallRrf,
};
