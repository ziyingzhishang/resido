/**
 * v07_helpers.mjs — Schema v13 entity-graph & bi-temporal recall helpers for @resido/mcp.
 * Extracted from handlers.mjs to keep handlers.mjs well under the G7 line ceiling.
 */
import {
  queryEntityGraphRecall,
  queryBiTemporalRecall,
  detectTemporalIntent,
} from "@resido/core/memory-graph";

/** Append Schema v13 bi-temporal fields onto a summarized memory payload. */
export function summarizeMemoryV07(baseSummary, mem) {
  if (!baseSummary || !mem) return baseSummary;
  return {
    ...baseSummary,
    eventTime: mem.eventTime || null,
    validFrom: mem.validFrom || null,
    validTo: mem.validTo || null,
    factKey: mem.factKey || null,
  };
}

/** Safely count indexed rows in `memory_entities` (fail-soft `0`). */
export function countMemoryEntities(store) {
  if (store && typeof store.countMemoryEntities === "function") {
    return store.countMemoryEntities();
  }
  const db = store && store.db;
  if (!db || typeof db.prepare !== "function") return 0;
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM memory_entities").get();
    return Number((row && row.n) || 0);
  } catch (_err) {
    void _err;
    return 0;
  }
}

/**
 * Run SQLite 1-hop entity-graph + bi-temporal recall for MCP `resido_recall`.
 * Strictly enforces tenant/session/project scope via `isMemoryInScope`.
 */
export function runMcpGraphAndTemporalRecall({
  store,
  query,
  sessionId,
  projectKey,
  limit = 8,
  supersededIds = new Set(),
  isMemoryInScope = () => true,
}) {
  if (!store || !query) {
    return { bitemporalHits: [], entityHits: [], isTemporalQuery: false };
  }
  const hasStoreMethods = typeof store.queryBiTemporalRecall === "function" && typeof store.queryEntityGraphRecall === "function";
  const db = store.db;
  if (!hasStoreMethods && !db) {
    return { bitemporalHits: [], entityHits: [], isTemporalQuery: false };
  }
  const lim = Math.max(1, Math.min(20, Number(limit) || 8));
  const intent = detectTemporalIntent(query);
  const asksHistorical = Boolean(intent && (intent.asksBefore || intent.beforeDate > 0));

  const normalizeRow = (r, channel) => {
    if (!r || !r.id) return null;
    const mem = (typeof store.getMemory === "function" && !r.slot) ? store.getMemory(r.id) : r;
    if (!mem) return null;
    if (!isMemoryInScope(mem, { sessionId, projectKey })) return null;
    if (!asksHistorical && supersededIds.has(mem.id)) return null;
    if (!asksHistorical && mem.validTo && String(mem.validTo).trim()) return null;
    return { mem, channel };
  };

  let bitemporalHits = [];
  try {
    const bt = hasStoreMethods
      ? store.queryBiTemporalRecall({ sessionId, projectKey, query, limit: lim })
      : queryBiTemporalRecall(db, { sessionId, projectKey, query, limit: lim });
    const rows = (bt && bt.matched) ? (Array.isArray(bt.items) ? bt.items : bt.rows) : null;
    if (Array.isArray(rows)) {
      bitemporalHits = rows.map((r) => normalizeRow(r, "bitemporal")).filter(Boolean);
    }
  } catch (_err) {
    void _err;
  }

  let entityHits = [];
  try {
    const er = hasStoreMethods
      ? store.queryEntityGraphRecall({ sessionId, projectKey, query, limit: lim })
      : queryEntityGraphRecall(db, { sessionId, projectKey, query, limit: lim });
    if (Array.isArray(er)) {
      entityHits = er.map((r) => normalizeRow(r, "entity-graph")).filter(Boolean);
    }
  } catch (_err) {
    void _err;
  }

  return { bitemporalHits, entityHits, isTemporalQuery: asksHistorical };
}

export default {
  summarizeMemoryV07,
  countMemoryEntities,
  runMcpGraphAndTemporalRecall,
};
