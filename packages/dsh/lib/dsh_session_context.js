/**
 * @resido/dsh/lib/dsh_session_context.js — DSH SessionContextPort adapter.
 *
 * Routes session title, cwd, cold-session discovery, and cold event reads through
 * official DSH host services (`ctx.sessionTitle`, `ctx.workingDirectory`, `ctx.sessionQuery`)
 * with bounded fail-soft fallback to `session_projcache` only when native seams are absent.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDshHome } from "../core/paths.js";
import { resolveSessionCwdFromProjCache } from "./dsh_mustkeep_provider.js";
import { isInternalSystemSession } from "./compact.js";
import { isMainSessionHeader } from "./v2_pulse.js";

const TITLE_CACHE_MAX = 512;
const TITLE_MAX_BYTES = 1.5 * 1024 * 1024;
const TITLE_MAX_LEN = 80;

const _projTitleCache = new Map();
const _nativeTitleCache = new Map();

function boundTitleSet(map, key, val) {
  if (map.size >= TITLE_CACHE_MAX && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

function normalizeTitle(raw) {
  let s = "";
  if (typeof raw === "string") {
    s = raw;
  } else if (raw && typeof raw === "object") {
    s = String(raw.title ?? raw.val ?? raw.text ?? "");
  }
  const clean = s.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > TITLE_MAX_LEN ? clean.slice(0, TITLE_MAX_LEN) + "…" : clean;
}

function isSafeSessionId(sid) {
  const s = String(sid || "").trim();
  if (!s) return false;
  return !(s.includes("/") || s.includes("\\") || s.includes("..") || s.includes("\0"));
}

function titleProjCacheDir() {
  if (process.env.RESIDO_TITLE_DIR || process.env.CL_TITLE_DIR) {
    return process.env.RESIDO_TITLE_DIR || process.env.CL_TITLE_DIR;
  }
  try {
    return path.join(resolveDshHome(), "storages", "session_projcache", "sessions");
  } catch (_err) {
    void _err;
    return "";
  }
}

function readTitleFromProjCache(sid) {
  const dir = titleProjCacheDir();
  if (!dir || !isSafeSessionId(sid)) return "";
  const sidStr = String(sid).trim();
  const baseDir = path.resolve(dir);
  const f = path.resolve(baseDir, sidStr + ".json");
  if (!f.startsWith(baseDir + path.sep)) return "";
  try {
    const st = fs.statSync(f);
    if (st.size > TITLE_MAX_BYTES) return "";
    const hit = _projTitleCache.get(f);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.title;
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    const val = (((j || {}).record || {}).rows || {}).title;
    const title = normalizeTitle(val && val.val);
    boundTitleSet(_projTitleCache, f, { mtimeMs: st.mtimeMs, size: st.size, title });
    return title;
  } catch (_err) {
    void _err;
    return "";
  }
}

function getLiveSessionObj(sessionOrId, sessionsSvc) {
  if (sessionOrId && typeof sessionOrId === "object") return sessionOrId;
  const sid = String(sessionOrId || "").trim();
  if (!sid || !sessionsSvc) return null;
  try {
    if (typeof sessionsSvc.get === "function") return sessionsSvc.get(sid) || null;
    if (typeof sessionsSvc.find === "function") return sessionsSvc.find(sid) || null;
  } catch (_err) {
    void _err;
  }
  return null;
}

function extractSessionId(sessionOrId) {
  if (!sessionOrId) return "";
  if (typeof sessionOrId === "string") return sessionOrId.trim();
  if (typeof sessionOrId === "object") {
    return String(sessionOrId.id || sessionOrId.sessionId || "").trim();
  }
  return "";
}

function defuseThenable(v) {
  if (v && typeof v.then === "function") {
    if (typeof v.catch === "function") v.catch((_err) => { void _err; });
    else v.then(undefined, (_err) => { void _err; });
    return true;
  }
  return false;
}

/** Synchronously resolve session title: ctx.sessionTitle → primed native cache → projCache fallback. */
export function readSessionTitleNative(sessionOrId, deps = {}) {
  const sid = extractSessionId(sessionOrId);
  const liveSess = getLiveSessionObj(sessionOrId, deps.sessions);
  const titleSvc = deps.sessionTitle || null;
  if (titleSvc && typeof titleSvc.get === "function" && liveSess) {
    try {
      const raw = titleSvc.get(liveSess);
      if (!defuseThenable(raw)) {
        const t = normalizeTitle(raw);
        if (t) {
          if (sid) boundTitleSet(_nativeTitleCache, sid, t);
          return t;
        }
      }
    } catch (_err) {
      void _err;
    }
  }
  if (sid && _nativeTitleCache.has(sid)) {
    return _nativeTitleCache.get(sid) || "";
  }
  if (!sid) return "";
  return readTitleFromProjCache(sid);
}

/** Asynchronously resolve session title via native services, populating the sync cache. */
export async function readSessionTitleNativeAsync(sessionOrId, deps = {}) {
  const syncHit = readSessionTitleNative(sessionOrId, deps);
  const sid = extractSessionId(sessionOrId);
  const sq = deps.sessionQuery || null;
  if (sid && sq && typeof sq.readTitleSnapshot === "function" && !_nativeTitleCache.has(sid)) {
    try {
      const snap = await sq.readTitleSnapshot(sid);
      const t = normalizeTitle(snap);
      if (t) {
        boundTitleSet(_nativeTitleCache, sid, t);
        return t;
      }
    } catch (_err) {
      void _err;
    }
  }
  return syncHit;
}

/** Batch-populate native title cache via `ctx.sessionQuery.readTitleSnapshots`. */
export async function primeTitleSnapshots(sessionIds, deps = {}) {
  const sq = deps.sessionQuery || null;
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
  if (!ids.length || !sq) return 0;
  let loaded = 0;
  try {
    if (typeof sq.readTitleSnapshots === "function") {
      try {
        const res = await sq.readTitleSnapshots(ids);
        if (Array.isArray(res)) {
          for (const entry of res) {
            if (!entry || typeof entry !== "object") continue;
            const id = String(
              (entry.session && entry.session.id)
              || (entry.header && entry.header.id)
              || entry.sessionId
              || entry.id
              || "",
            ).trim();
            const t = normalizeTitle(entry.title);
            if (id && t) {
              boundTitleSet(_nativeTitleCache, id, t);
              loaded += 1;
            }
          }
          return loaded;
        }
        if (res instanceof Map) {
          for (const [k, v] of res.entries()) {
            const t = normalizeTitle(v);
            if (k && t) {
              boundTitleSet(_nativeTitleCache, String(k), t);
              loaded += 1;
            }
          }
          return loaded;
        }
        if (res && typeof res === "object") {
          for (const [k, v] of Object.entries(res)) {
            const t = normalizeTitle(v);
            if (k && t) {
              boundTitleSet(_nativeTitleCache, String(k), t);
              loaded += 1;
            }
          }
          return loaded;
        }
      } catch (_err) {
        void _err;
      }
    }
    if (typeof sq.readTitleSnapshot === "function") {
      for (const id of ids.slice(0, 60)) {
        try {
          const t = normalizeTitle(await sq.readTitleSnapshot(id));
          boundTitleSet(_nativeTitleCache, id, t || "");
          if (t) loaded += 1;
        } catch (_err) {
          void _err;
          boundTitleSet(_nativeTitleCache, id, "");
        }
      }
    }
  } catch (_err) {
    void _err;
  }
  return loaded;
}

function readWorkingDirectorySvc(wdSvc, liveSess, sid) {
  if (!wdSvc) return "";
  try {
    if (typeof wdSvc.get === "function") {
      if (liveSess) {
        const v = wdSvc.get(liveSess);
        if (!defuseThenable(v)) {
          if (typeof v === "string" && v.trim()) return v.trim();
          if (v && typeof v === "object" && typeof v.cwd === "string" && v.cwd.trim()) return v.cwd.trim();
        }
      }
      if (sid) {
        const v = wdSvc.get(sid);
        if (!defuseThenable(v)) {
          if (typeof v === "string" && v.trim()) return v.trim();
          if (v && typeof v === "object" && typeof v.cwd === "string" && v.cwd.trim()) return v.cwd.trim();
        }
      }
    }
    if (typeof wdSvc.resolve === "function" && sid) {
      const v = wdSvc.resolve(sid);
      if (!defuseThenable(v) && typeof v === "string" && v.trim()) return v.trim();
    }
    if (typeof wdSvc.cwd === "string" && wdSvc.cwd.trim()) return wdSvc.cwd.trim();
    if (typeof wdSvc.current === "string" && wdSvc.current.trim()) return wdSvc.current.trim();
  } catch (_err) {
    void _err;
  }
  return "";
}

/** Resolve session cwd: ctx.workingDirectory → live session header → SQLite project_key → projCache fallback. */
export function resolveSessionCwdNative(sessionOrId, deps = {}) {
  const sid = extractSessionId(sessionOrId);
  const liveSess = getLiveSessionObj(sessionOrId, deps.sessions);

  const wdHit = readWorkingDirectorySvc(deps.workingDirectory, liveSess, sid);
  if (wdHit) return wdHit;

  const liveCwd = (liveSess && liveSess.header && liveSess.header.cwd) || (liveSess && liveSess.cwd) || "";
  if (liveCwd && String(liveCwd).trim()) return String(liveCwd).trim();

  if (sid && deps.store && typeof deps.store.getSessionProjectKey === "function") {
    try {
      const sc = deps.store.getSessionProjectKey(sid);
      if (sc && String(sc).trim()) return String(sc).trim();
    } catch (_err) {
      void _err;
    }
  }

  if (!sid) return "";
  return resolveSessionCwdFromProjCache(sid, { projCacheDir: deps.projCacheDir }) || "";
}

function parseTimestampMs(val) {
  if (!val) return 0;
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const ms = new Date(val).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Discover cold sessions via `ctx.sessionQuery.listSessions()` (zero filesystem scan / zero zstd).
 * Returns `null` when `sessionQuery.listSessions` is unavailable so callers can fall back cleanly.
 */
export async function listColdSessionsNative({
  sessionQuery = null,
  knownSessionIds = [],
  limit = 20,
  isInternalSession = isInternalSystemSession,
} = {}) {
  if (!sessionQuery || typeof sessionQuery.listSessions !== "function") return null;
  let records;
  try {
    records = await sessionQuery.listSessions();
  } catch (_err) {
    void _err;
    return null;
  }
  if (!Array.isArray(records)) return null;

  const known = new Set((Array.isArray(knownSessionIds) ? knownSessionIds : []).map((x) => String(x || "")).filter(Boolean));
  const candidates = [];
  for (const rec of records) {
    const hdr = rec && rec.header ? rec.header : rec;
    const sid = String((hdr && (hdr.id || hdr.sessionId)) || (rec && (rec.id || rec.sessionId)) || "").trim();
    if (!sid || known.has(sid)) continue;
    if (hdr && hdr.archived === true) continue;
    if (hdr && !isMainSessionHeader(hdr)) continue;
    if (isInternalSession(sid) || isInternalSession(rec)) continue;
    const mtimeMs = Math.max(
      parseTimestampMs(rec && (rec.updatedAt || rec.mtimeMs)),
      parseTimestampMs(hdr && (hdr.updatedAt || hdr.createdAt)),
    );
    const sizeBytes = Number((rec && (rec.sizeBytes || rec.bytes)) || 0);
    candidates.push({
      sessionId: sid,
      workspaceDir: String((hdr && hdr.cwd) || (rec && rec.workspaceDir) || ""),
      filePath: String((rec && rec.filePath) || ""),
      sizeKb: sizeBytes > 0 ? Math.max(1, Math.round(sizeBytes / 1024)) : 0,
      mtimeMs: Math.round(mtimeMs),
      title: normalizeTitle(rec && rec.title),
      fromSessionQuery: true,
    });
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const top = candidates.slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
  const missingTitleIds = top.filter((item) => !item.title).map((item) => item.sessionId);
  if (missingTitleIds.length > 0) {
    await primeTitleSnapshots(missingTitleIds, { sessionQuery });
    for (const item of top) {
      if (!item.title && _nativeTitleCache.has(item.sessionId)) {
        item.title = _nativeTitleCache.get(item.sessionId) || "";
      }
    }
  }
  return top;
}

async function callReadEvent(sessionQuery, sessionId, seq) {
  if (!sessionQuery || typeof sessionQuery.readEvent !== "function") return null;
  const unwrap = (r) => (r && typeof r === "object" && r.target && typeof r.target === "object" ? r.target : r);
  try {
    const res = await sessionQuery.readEvent({ sessionId, seq });
    if (res) return unwrap(res);
  } catch (_err) {
    void _err;
    try {
      const res2 = await sessionQuery.readEvent(sessionId, seq);
      if (res2) return unwrap(res2);
    } catch (_err2) {
      void _err2;
    }
  }
  return null;
}

/**
 * Read cold session events through `ctx.sessionQuery` without spawning `zstd`.
 * - When `seqs` is an array: uses `readEvent` per seq (falling back to `readSession` filtering).
 * - Otherwise: uses `readSession` / `readSurface` to return `{ events, header, cwd }`.
 * Returns `null` when `sessionQuery` is unavailable.
 */
export async function readSessionEventsNative({
  sessionQuery = null,
  sessionId = "",
  seqs = null,
  maxEvents = 40000,
} = {}) {
  const sid = String(sessionId || "").trim();
  if (!sessionQuery || !sid) return null;

  if (Array.isArray(seqs)) {
    const targetSeqs = seqs.map((x) => Number(x)).filter((x) => Number.isFinite(x));
    if (typeof sessionQuery.readEvent === "function") {
      const found = [];
      for (const seq of targetSeqs) {
        const ev = await callReadEvent(sessionQuery, sid, seq);
        if (ev) found.push(ev);
      }
      return found;
    }
    if (typeof sessionQuery.readSession === "function") {
      const sess = await readSessionEventsNative({ sessionQuery, sessionId: sid, seqs: null, maxEvents });
      if (!sess || !Array.isArray(sess.events)) return null;
      const wanted = new Set(targetSeqs);
      return sess.events.filter((ev) => ev && wanted.has(Number(ev.seq)));
    }
    return null;
  }

  const reader = typeof sessionQuery.readSession === "function"
    ? (id) => sessionQuery.readSession(id)
    : (typeof sessionQuery.readSurface === "function" ? (id) => sessionQuery.readSurface(id) : null);
  if (!reader) return null;

  let raw;
  try {
    raw = await reader(sid);
  } catch (_err) {
    void _err;
    return null;
  }
  if (!raw) return null;
  const events = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw.events) ? raw.events : (Array.isArray(raw.nodes) ? raw.nodes : null));
  if (!Array.isArray(events)) return null;
  const header = (!Array.isArray(raw) && raw.session && typeof raw.session === "object")
    ? raw.session
    : ((!Array.isArray(raw) && raw.header && typeof raw.header === "object") ? raw.header : null);
  const cwd = (header && header.cwd) || (!Array.isArray(raw) && raw.cwd) || null;
  return {
    events: events.slice(0, Math.max(1, Number(maxEvents) || 40000)),
    header,
    cwd: typeof cwd === "string" && cwd.trim() ? cwd.trim() : null,
  };
}

/** Build a SessionContextPort-compatible adapter backed by official DSH services. */
export function createDshSessionContextPort(deps = {}) {
  return Object.freeze({
    getSessionId: (sessionOrId) => extractSessionId(sessionOrId),
    getCwd: (sessionOrId) => resolveSessionCwdNative(sessionOrId, deps),
    getTitle: (sessionOrId) => readSessionTitleNative(sessionOrId, deps),
    getTitleAsync: (sessionOrId) => readSessionTitleNativeAsync(sessionOrId, deps),
    primeTitles: (sessionIds) => primeTitleSnapshots(sessionIds, deps),
    resolveSessionCwd: (sessionOrId) => resolveSessionCwdNative(sessionOrId, deps),
    listColdSessions: (opts = {}) => listColdSessionsNative({ sessionQuery: deps.sessionQuery, ...opts }),
    readSessionEvents: (opts = {}) => readSessionEventsNative({ sessionQuery: deps.sessionQuery, ...opts }),
    isNativeQueryAvailable: () => !!(deps.sessionQuery && typeof deps.sessionQuery.listSessions === "function"),
  });
}

export function clearSessionContextCaches() {
  _projTitleCache.clear();
  _nativeTitleCache.clear();
}

export default {
  readSessionTitleNative,
  readSessionTitleNativeAsync,
  primeTitleSnapshots,
  resolveSessionCwdNative,
  listColdSessionsNative,
  readSessionEventsNative,
  createDshSessionContextPort,
  clearSessionContextCaches,
};
