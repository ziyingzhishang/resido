/**
 * @resido/core/embedding-http — Zero-dependency optional OpenAI-compatible HTTP EmbeddingPort
 * with lazy idempotent SQLite vector cache (`memory_embeddings`, no schema bump past v13).
 *
 * Strictly opt-in (default `enabled: false`): zero network, zero table creation, and zero
 * overhead when disabled. Always fail-soft and never leaks API keys into config or logs.
 */
import crypto from "node:crypto";
import { readConfigSection, writeConfigSection } from "./config.js";

export const DEFAULT_EMBEDDING_CONFIG = Object.freeze({
  enabled: false,
  baseUrl: "",
  model: "text-embedding-3-small",
  apiKeyEnv: "RESIDO_EMBEDDING_API_KEY",
  timeoutMs: 2500,
  maxBatch: 16,
  cacheEnabled: true,
});

const CACHE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  vec_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, model_id)
)`;

function clampInt(val, lo, hi, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function hashText(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex").slice(0, 32);
}

function normalizeEndpoint(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  return /\/embeddings$/i.test(clean) ? clean : `${clean}/embeddings`;
}

function parseBoolEnv(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = String(raw).trim().toLowerCase();
  if (s === "1" || s === "true" || s === "on" || s === "yes") return true;
  if (s === "0" || s === "false" || s === "off" || s === "no") return false;
  return null;
}

/**
 * Read optional Embedding configuration from `settings.json.embedding` + env vars.
 * Never returns raw API key secrets in the returned object.
 */
export function readEmbeddingConfig(bridgeDir) {
  const sec = readConfigSection(bridgeDir, "embedding", []);
  const raw = (sec.raw && typeof sec.raw === "object") ? sec.raw : {};
  const env = (typeof process !== "undefined" && process.env) ? process.env : {};
  const envUrl = String(env.RESIDO_EMBEDDING_URL || "").trim();
  const envModel = String(env.RESIDO_EMBEDDING_MODEL || "").trim();
  const envKeyName = String(env.RESIDO_EMBEDDING_API_KEY_ENV || "").trim();
  const envEnabled = parseBoolEnv(env.RESIDO_EMBEDDING_ENABLED);
  const envTimeout = env.RESIDO_EMBEDDING_TIMEOUT_MS !== undefined ? Number(env.RESIDO_EMBEDDING_TIMEOUT_MS) : NaN;

  const baseUrl = (envUrl || String(raw.baseUrl || "").trim()).slice(0, 512);
  const model = (envModel || String(raw.model || DEFAULT_EMBEDDING_CONFIG.model).trim()).slice(0, 160);
  const apiKeyEnv = (envKeyName || String(raw.apiKeyEnv || DEFAULT_EMBEDDING_CONFIG.apiKeyEnv).trim()).slice(0, 96);
  const enabled = envEnabled !== null
    ? envEnabled
    : (typeof raw.enabled === "boolean" ? raw.enabled : Boolean(envUrl));
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0
    ? clampInt(envTimeout, 200, 30000, DEFAULT_EMBEDDING_CONFIG.timeoutMs)
    : clampInt(raw.timeoutMs, 200, 30000, DEFAULT_EMBEDDING_CONFIG.timeoutMs);
  const maxBatch = clampInt(raw.maxBatch, 1, 64, DEFAULT_EMBEDDING_CONFIG.maxBatch);
  const cacheEnabled = raw.cacheEnabled !== false;

  return { enabled, baseUrl, model, apiKeyEnv, timeoutMs, maxBatch, cacheEnabled };
}

/**
 * Persist sanitized Embedding configuration to `settings.json.embedding`.
 * Explicitly strips any raw `apiKey` field so secrets are never written to disk.
 */
export function writeEmbeddingConfig(bridgeDir, patch = {}) {
  const cur = readEmbeddingConfig(bridgeDir);
  const p = (patch && typeof patch === "object") ? patch : {};
  const next = {
    enabled: p.enabled !== undefined ? Boolean(p.enabled) : cur.enabled,
    baseUrl: p.baseUrl !== undefined ? String(p.baseUrl || "").trim().slice(0, 512) : cur.baseUrl,
    model: p.model !== undefined ? String(p.model || "").trim().slice(0, 160) : cur.model,
    apiKeyEnv: p.apiKeyEnv !== undefined ? String(p.apiKeyEnv || "").trim().slice(0, 96) : cur.apiKeyEnv,
    timeoutMs: p.timeoutMs !== undefined ? clampInt(p.timeoutMs, 200, 30000, cur.timeoutMs) : cur.timeoutMs,
    maxBatch: p.maxBatch !== undefined ? clampInt(p.maxBatch, 1, 64, cur.maxBatch) : cur.maxBatch,
    cacheEnabled: p.cacheEnabled !== undefined ? Boolean(p.cacheEnabled) : cur.cacheEnabled,
    updatedAt: new Date().toISOString(),
  };
  writeConfigSection(bridgeDir, "embedding", next, { mirrorLegacy: false });
  return next;
}

/** Ensure the lazy `memory_embeddings` cache table exists on the provided SQLite handle. */
export function ensureEmbeddingCacheTable(db) {
  if (!db || typeof db.exec !== "function") return false;
  try {
    db.exec(CACHE_TABLE_SQL);
    return true;
  } catch (_err) {
    void _err;
    return false;
  }
}

/**
 * Create a zero-dep OpenAI-compatible HTTP EmbeddingPort using Node 24 built-in `fetch`.
 * Supports both `embed(string) -> number[] | null` and `embed(string[]) -> (number[] | null)[]`.
 */
export function createHttpEmbeddingPort(options = {}) {
  const opts = (options && typeof options === "object") ? options : {};
  const enabled = opts.enabled !== false && Boolean(opts.baseUrl);
  const baseUrl = String(opts.baseUrl || "").trim();
  const endpoint = normalizeEndpoint(baseUrl);
  const model = String(opts.model || DEFAULT_EMBEDDING_CONFIG.model).trim();
  const apiKeyEnv = String(opts.apiKeyEnv || DEFAULT_EMBEDDING_CONFIG.apiKeyEnv).trim();
  const timeoutMs = clampInt(opts.timeoutMs, 200, 30000, DEFAULT_EMBEDDING_CONFIG.timeoutMs);
  const maxBatch = clampInt(opts.maxBatch, 1, 64, DEFAULT_EMBEDDING_CONFIG.maxBatch);
  const fetchFn = typeof opts.fetchFn === "function" ? opts.fetchFn : globalThis.fetch;
  let lastDims = Number(opts.dimensions) || 0;

  function resolveApiKey() {
    if (typeof opts.apiKey === "string" && opts.apiKey.trim()) return opts.apiKey.trim();
    const env = (typeof process !== "undefined" && process.env) ? process.env : {};
    const v = (apiKeyEnv && env[apiKeyEnv]) || env.RESIDO_EMBEDDING_API_KEY || "";
    return String(v || "").trim();
  }

  function isAvailable() {
    return Boolean(enabled && /^https?:\/\//i.test(endpoint) && model && typeof fetchFn === "function");
  }

  async function requestChunk(inputs, callOpts = {}) {
    if (!isAvailable() || !inputs.length) return inputs.map(() => null);
    const headers = { "content-type": "application/json" };
    const key = resolveApiKey();
    if (key) headers.authorization = `Bearer ${key}`;
    const timeoutSig = (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function")
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const signal = (callOpts && callOpts.signal && typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function" && timeoutSig)
      ? AbortSignal.any([callOpts.signal, timeoutSig])
      : ((callOpts && callOpts.signal) || timeoutSig);
    try {
      const resp = await fetchFn(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, input: inputs }),
        signal,
      });
      if (!resp || !resp.ok) return inputs.map(() => null);
      const data = await resp.json();
      const rows = data && Array.isArray(data.data) ? data.data : null;
      if (!rows) return inputs.map(() => null);
      const out = inputs.map(() => null);
      for (const row of rows) {
        if (!row || !Array.isArray(row.embedding)) continue;
        const idx = Number.isInteger(row.index) ? row.index : -1;
        if (idx >= 0 && idx < out.length) {
          out[idx] = row.embedding.map(Number);
          if (!lastDims && out[idx].length > 0) lastDims = out[idx].length;
        }
      }
      return out;
    } catch (_err) {
      void _err;
      return inputs.map(() => null);
    }
  }

  async function embedBatch(texts, callOpts = {}) {
    const arr = Array.isArray(texts) ? texts.map((t) => String(t || "")) : [];
    if (!arr.length) return [];
    if (!isAvailable()) return arr.map(() => null);
    const out = [];
    for (let i = 0; i < arr.length; i += maxBatch) {
      const chunk = arr.slice(i, i + maxBatch);
      const vecs = await requestChunk(chunk, callOpts);
      out.push(...vecs);
    }
    return out;
  }

  async function embed(input, callOpts = {}) {
    if (Array.isArray(input)) return embedBatch(input, callOpts);
    const [vec] = await embedBatch([String(input || "")], callOpts);
    return vec || null;
  }

  return {
    provider: "http-openai-compat",
    modelId: model,
    model,
    get dimensions() { return lastDims; },
    get dims() { return lastDims; },
    isAvailable,
    embed,
    embedBatch,
  };
}

/**
 * Wrap an EmbeddingPort with lazy SQLite `memory_embeddings` caching keyed by content hash.
 * When `innerPort` is unavailable, returns it untouched (zero table creation, zero overhead).
 */
export function createCachedEmbeddingPort(innerPort, store, opts = {}) {
  if (!innerPort || typeof innerPort.isAvailable !== "function" || !innerPort.isAvailable()) {
    return innerPort;
  }
  const hasStoreMethods = Boolean(store && typeof store.getCachedEmbedding === "function" && typeof store.putCachedEmbedding === "function");
  const db = (!hasStoreMethods && ((store && store.db) || (opts && opts.db))) || null;
  if (!hasStoreMethods && !db) return innerPort;
  const modelId = String(innerPort.modelId || innerPort.model || DEFAULT_EMBEDDING_CONFIG.model);
  let tableReady = false;

  function ensureTable() {
    if (hasStoreMethods) return true;
    if (!tableReady) tableReady = ensureEmbeddingCacheTable(db);
    return tableReady;
  }

  function readCachedByHash(contentHash) {
    if (hasStoreMethods) return store.getCachedEmbedding(modelId, contentHash);
    if (!ensureTable()) return null;
    try {
      const row = db.prepare(
        "SELECT vec_json FROM memory_embeddings WHERE model_id = ? AND content_hash = ? LIMIT 1"
      ).get(modelId, contentHash);
      if (!row || !row.vec_json) return null;
      const parsed = JSON.parse(row.vec_json);
      return Array.isArray(parsed) ? parsed : null;
    } catch (_err) {
      void _err;
      return null;
    }
  }

  function writeCached(cacheKey, contentHash, vec) {
    if (!Array.isArray(vec) || !vec.length) return;
    if (hasStoreMethods) { store.putCachedEmbedding(cacheKey, modelId, contentHash, vec); return; }
    if (!ensureTable()) return;
    try {
      db.prepare(
        `INSERT INTO memory_embeddings (memory_id, model_id, content_hash, vec_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(memory_id, model_id) DO UPDATE SET
           content_hash = excluded.content_hash, vec_json = excluded.vec_json, updated_at = excluded.updated_at`
      ).run(cacheKey, modelId, contentHash, JSON.stringify(vec), Date.now());
    } catch (_err) {
      void _err;
    }
  }

  async function embedBatch(texts, callOpts = {}) {
    const arr = Array.isArray(texts) ? texts.map((t) => String(t || "")) : [];
    if (!arr.length) return [];
    const results = new Array(arr.length).fill(null);
    const missIdx = [];
    const missTexts = [];
    const hashes = arr.map(hashText);
    for (let i = 0; i < arr.length; i += 1) {
      const hit = readCachedByHash(hashes[i]);
      if (hit) results[i] = hit;
      else { missIdx.push(i); missTexts.push(arr[i]); }
    }
    if (missTexts.length > 0) {
      const fetched = typeof innerPort.embedBatch === "function"
        ? await innerPort.embedBatch(missTexts, callOpts)
        : await innerPort.embed(missTexts, callOpts);
      for (let k = 0; k < missIdx.length; k += 1) {
        const idx = missIdx[k];
        const vec = Array.isArray(fetched) ? fetched[k] : null;
        if (Array.isArray(vec) && vec.length > 0) {
          results[idx] = vec;
          writeCached(`hash:${hashes[idx]}`, hashes[idx], vec);
        }
      }
    }
    return results;
  }

  async function embed(input, callOpts = {}) {
    if (Array.isArray(input)) return embedBatch(input, callOpts);
    const [vec] = await embedBatch([String(input || "")], callOpts);
    return vec || null;
  }

  return {
    provider: innerPort.provider || "http-openai-compat",
    modelId,
    model: modelId,
    get dimensions() { return innerPort.dimensions || 0; },
    get dims() { return innerPort.dims || 0; },
    isAvailable: () => innerPort.isAvailable(),
    embed,
    embedBatch,
  };
}

export default {
  DEFAULT_EMBEDDING_CONFIG,
  readEmbeddingConfig,
  writeEmbeddingConfig,
  ensureEmbeddingCacheTable,
  createHttpEmbeddingPort,
  createCachedEmbeddingPort,
};
