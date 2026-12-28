/**
 * @resido/dsh/lib/dsh_mustkeep_provider.js — DSH MustKeepProvider adapter.
 *
 * Encapsulates all DSH-specific `superagent-mode` (workitems + attention) and
 * `session_projcache` cwd lookup logic inside `@resido/dsh`, keeping `@resido/core`
 * completely free of DSH filesystem coupling.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MUSTKEEP_HEADER, PEER_MUSTKEEP_HEADER } from "@resido/core/mustkeep";
import { resolveDshHome } from "../core/paths.js";

const MUSTKEEP_MAX_LINES = 20;
const DEFAULT_PEER_MAX_LINES = 3;
const DEFAULT_PEER_MAX_AGE_DAYS = 14;
const STATUS_RANK = { working: 0, assigned: 1, open: 2 };
const GENERIC_USER_CONTAINERS = new Set(["documents", "desktop", "downloads", "projects", "workspaces", "tmp"]);

const _cache = new Map();
const _CACHE_MAX = 512;
const _cwdCache = new Map();
const _archiveWiCache = new Map();
const ARCHIVE_MAX_FILES = 3;
const ARCHIVE_TIMEBOX_MS = 2;
const _fnIds = new WeakMap();
let _nextFnId = 1;

function setMustKeepCache(cacheKey, sig, value) {
  if (_cache.size >= _CACHE_MAX && !_cache.has(cacheKey)) {
    const oldest = _cache.keys().next().value;
    if (oldest !== undefined) _cache.delete(oldest);
  }
  _cache.set(cacheKey, { sig, value });
}

function fnIdOf(fn) {
  if (typeof fn !== "function") return 0;
  let id = _fnIds.get(fn);
  if (!id) { id = _nextFnId++; _fnIds.set(fn, id); }
  return id;
}

export function resolveSuperagentDir(overrideDir) {
  if (overrideDir) return String(overrideDir);
  if (process.env.SUPERAGENT_MODE_DIR) return String(process.env.SUPERAGENT_MODE_DIR);
  return path.join(resolveDshHome(), "superagent-mode");
}

function defaultProjCacheDir(overrideDir) {
  if (overrideDir) return String(overrideDir);
  if (process.env.RESIDO_TITLE_DIR || process.env.CL_TITLE_DIR) {
    return String(process.env.RESIDO_TITLE_DIR || process.env.CL_TITLE_DIR);
  }
  try { return path.join(resolveDshHome(), "storages", "session_projcache", "sessions"); }
  catch (_err) { void _err; return ""; }
}

function statSig(p) {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch (_err) {
    void _err;
    return "missing";
  }
}

function readJsonSoft(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (_err) {
    void _err;
    return null;
  }
}

function oneLine(s, maxLen = 140) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length <= maxLen ? t : t.slice(0, maxLen - 1) + "…";
}

function parseTsMs(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  const ms = Date.parse(String(v || ""));
  return Number.isFinite(ms) ? ms : 0;
}

function negTs(v) {
  const ms = parseTsMs(v);
  return ms > 0 ? -ms : 0;
}

function normPath(p) {
  if (!p) return "";
  try {
    const resolved = path.resolve(String(p).trim());
    return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
  } catch (_err) {
    void _err;
    return String(p).trim().replace(/\/+$/, "");
  }
}

/** Extract `identity.cwd` from the first 1 KB of a DSH session_projcache record (<0.05 ms). */
export function resolveSessionCwdFromProjCache(sessionId, opts = {}) {
  const sid = String(sessionId || "").trim();
  if (!sid || /[/\\]/.test(sid)) return "";
  const dir = defaultProjCacheDir(opts && opts.projCacheDir);
  if (!dir) return "";
  const cacheKey = `${dir}::${sid}`;
  const hit = _cwdCache.get(cacheKey);
  if (hit) {
    if (hit.cwd || (Date.now() - hit.at) < 30000) return hit.cwd;
    _cwdCache.delete(cacheKey);
  }

  let cwd = "";
  const filePath = path.join(dir, `${sid}.json`);
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > 0) {
      const head = buf.subarray(0, n).toString("utf8");
      const m = head.match(/"identity"\s*:\s*\{[^}]*"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (m && m[1]) {
        try { cwd = normPath(JSON.parse(`"${m[1]}"`)); }
        catch (_err) { void _err; cwd = normPath(m[1]); }
      }
    }
  } catch (_err) {
    void _err;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_err) { void _err; }
    }
  }

  if (_cwdCache.size > 2000) _cwdCache.clear();
  _cwdCache.set(cacheKey, { cwd, at: Date.now() });
  return cwd;
}

function isBroadRootDir(p) {
  if (!p || p === "/" || p === path.sep) return true;
  const home = normPath(os.homedir());
  if (home && p === home) return true;
  if (home && p.startsWith(home + path.sep)) {
    const rel = p.slice(home.length + 1).split(path.sep).filter(Boolean);
    if (rel.length === 1 && GENERIC_USER_CONTAINERS.has(rel[0].toLowerCase())) return true;
  }
  const parts = p.split(path.sep).filter(Boolean);
  if (parts.length === 1 && GENERIC_USER_CONTAINERS.has(parts[0].toLowerCase())) return true;
  if (parts.length === 2 && parts[0] === "private" && parts[1] === "tmp") return true;
  return parts.length < 2;
}

function pathsMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (!isBroadRootDir(a) && b.startsWith(a + path.sep)) return true;
  if (!isBroadRootDir(b) && a.startsWith(b + path.sep)) return true;
  return false;
}

function buildRow(kind, x, origin) {
  if (kind === "AT") {
    return {
      kind: "AT",
      id: String(x.id || "?"),
      state: oneLine(x.kind, 32),
      title: oneLine(x.question || x.text),
      scope: x._effectiveScope || "",
      sessionId: x._effectiveSessionId || "",
      updatedAt: x.updatedAt || x.createdAt || x.at || "",
      origin,
    };
  }
  return {
    kind: "WI",
    id: String(x.id || "?"),
    state: oneLine(x.status, 32),
    title: oneLine(x.title),
    scope: x._effectiveScope || "",
    sessionId: x._effectiveSessionId || "",
    updatedAt: x.updatedAt || x.createdAt || "",
    origin,
  };
}

function sortRows(rows) {
  rows.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "AT" ? -1 : 1;
    if (a.kind === "WI") {
      const ra = STATUS_RANK[a.state] ?? 9;
      const rb = STATUS_RANK[b.state] ?? 9;
      if (ra !== rb) return ra - rb;
    }
    return negTs(a.updatedAt) - negTs(b.updatedAt);
  });
  return rows;
}

function emptyResult(status, dir, scopeMode, filtered) {
  return {
    status,
    scopeMode,
    dir,
    header: MUSTKEEP_HEADER,
    lines: [],
    markers: [],
    items: [],
    total: 0,
    shown: 0,
    peerHeader: PEER_MUSTKEEP_HEADER,
    peerLines: [],
    peerItems: [],
    peerTotal: 0,
    peerShown: 0,
    filtered,
  };
}

/** Read open workitems & attention items from DSH `superagent-mode` with fail-closed scoping. */
export function readDshMustKeep(opts = {}) {
  const dir = resolveSuperagentDir(opts.dir);
  const wiPath = path.join(dir, "workitems.json");
  const atPath = path.join(dir, "attention.json");

  const reqSid = opts && opts.sessionId ? String(opts.sessionId).trim() : "";
  const parentSid = opts && opts.parentSessionId ? String(opts.parentSessionId).trim() : "";
  const includeGlobal = opts && opts.includeGlobal === true;
  const includePeerProject = !(opts && opts.includePeerProject === false);
  const peerMaxLines = Number.isFinite(Number(opts && opts.peerMaxLines))
    ? Math.max(0, Math.min(10, Math.round(Number(opts.peerMaxLines))))
    : DEFAULT_PEER_MAX_LINES;
  const peerMaxAgeDays = Number.isFinite(Number(opts && opts.peerMaxAgeDays))
    ? Math.max(0, Number(opts.peerMaxAgeDays))
    : DEFAULT_PEER_MAX_AGE_DAYS;
  const projCacheDir = opts && opts.projCacheDir ? String(opts.projCacheDir) : "";
  const customResolver = typeof (opts && opts.resolveSessionCwd) === "function" ? opts.resolveSessionCwd : null;
  const storeObj = opts && opts.store && typeof opts.store.getSessionProjectKey === "function" ? opts.store : null;

  const lookupSessionCwd = (sid) => {
    const clean = String(sid || "").trim();
    if (!clean) return "";
    if (customResolver) {
      try {
        const c = normPath(customResolver(clean));
        if (c) return c;
      } catch (_err) {
        void _err;
      }
    }
    if (storeObj) {
      try {
        const c = normPath(storeObj.getSessionProjectKey(clean));
        if (c) return c;
      } catch (_err) {
        void _err;
      }
    }
    return resolveSessionCwdFromProjCache(clean, { projCacheDir });
  };

  let reqCwd = opts && opts.cwd ? normPath(opts.cwd) : "";
  if (!reqCwd && reqSid) reqCwd = lookupSessionCwd(reqSid);
  if (!reqCwd && parentSid) reqCwd = lookupSessionCwd(parentSid);

  const scoped = !!(reqSid || parentSid || reqCwd);
  const scopeMode = scoped ? "scoped" : "unscoped";
  const hasExplicitNow = opts && Number.isFinite(Number(opts.nowMs));
  const nowMs = hasExplicitNow ? Number(opts.nowMs) : Date.now();
  const peerMaxAgeMs = peerMaxAgeDays > 0 ? peerMaxAgeDays * 24 * 3600 * 1000 : 0;

  const ageBucket = peerMaxAgeMs > 0 ? Math.floor(nowMs / (6 * 3600 * 1000)) : 0;
  const cacheKey = [
    dir, reqSid, parentSid, reqCwd,
    includeGlobal ? "g1" : "g0",
    includePeerProject ? `p${peerMaxLines}:${peerMaxAgeDays}:${ageBucket}` : "p0",
    projCacheDir,
    fnIdOf(customResolver),
    storeObj ? (storeObj.dbPath || "store") : "",
  ].join("|");
  const sig = statSig(wiPath) + "|" + statSig(atPath);
  if (!hasExplicitNow) {
    const hit = _cache.get(cacheKey);
    if (hit && hit.sig === sig) return hit.value;
  }

  const wi = readJsonSoft(wiPath);
  const at = readJsonSoft(atPath);
  const filtered = {
    otherSession: 0,
    otherProject: 0,
    globalOrOrphan: 0,
    stalePeer: 0,
    unscopedTotalOpen: 0,
  };
  if (wi === null && at === null) {
    const val = emptyResult("no-source", dir, scopeMode, filtered);
    if (!hasExplicitNow) setMustKeepCache(cacheKey, sig, val);
    return val;
  }

  const rawWis = Array.isArray(wi && wi.items) ? wi.items : [];
  const wiById = new Map();
  for (const x of rawWis) {
    if (x && typeof x === "object" && x.id) wiById.set(String(x.id), x);
  }

  const allWis = rawWis.filter((x) => x && typeof x === "object" && (x.status === "open" || x.status === "assigned" || x.status === "working"));
  const allAts = (Array.isArray(at && at.items) ? at.items : [])
    .filter((x) => x && typeof x === "object" && (x.resolvedAt === null || x.resolvedAt === undefined));
  filtered.unscopedTotalOpen = allWis.length + allAts.length;

  if (filtered.unscopedTotalOpen === 0) {
    const val = emptyResult("no-open-items", dir, scopeMode, filtered);
    if (!hasExplicitNow) setMustKeepCache(cacheKey, sig, val);
    return val;
  }

  const ownSids = new Set([reqSid, parentSid].filter(Boolean));
  const ownRows = [];
  const peerRows = [];

  let archiveBudgetStart = null;
  let archiveTimedOut = false;
  const lookupArchivedWorkitem = (targetId) => {
    if (!targetId || archiveTimedOut) return null;
    if (archiveBudgetStart === null) archiveBudgetStart = performance.now();
    const archDir = path.join(dir, "archive");
    let files;
    try {
      files = fs.readdirSync(archDir)
        .filter((f) => /^workitems-\d{4}-\d{2}\.json$/.test(f))
        .sort()
        .reverse()
        .slice(0, ARCHIVE_MAX_FILES);
    } catch (_err) {
      void _err;
      return null;
    }
    for (const f of files) {
      if ((performance.now() - archiveBudgetStart) > ARCHIVE_TIMEBOX_MS) {
        archiveTimedOut = true;
        return null;
      }
      const fp = path.join(archDir, f);
      const fsig = statSig(fp);
      let entry = _archiveWiCache.get(fp);
      if (!entry || entry.sig !== fsig) {
        const parsed = readJsonSoft(fp);
        const idx = new Map();
        for (const x of (Array.isArray(parsed && parsed.items) ? parsed.items : [])) {
          if (x && typeof x === "object" && x.id) {
            idx.set(String(x.id), {
              sessionId: x.sessionId || "",
              scope: x.scope || "",
              cwd: x.cwd || "",
              workspace: x.workspace || "",
            });
          }
        }
        if (_archiveWiCache.size > 32) _archiveWiCache.clear();
        entry = { sig: fsig, idx };
        _archiveWiCache.set(fp, entry);
      }
      const hit = entry.idx.get(targetId);
      if (hit) return hit;
    }
    return null;
  };

  const classifyAndPush = (kind, rawItem) => {
    const rawWiId = (kind === "AT" && rawItem.workitemId) ? String(rawItem.workitemId) : "";
    const linkedWi = rawWiId ? (wiById.get(rawWiId) || lookupArchivedWorkitem(rawWiId)) : null;
    const effSid = String(rawItem.sessionId || (linkedWi && linkedWi.sessionId) || "").trim();
    const effScope = String(rawItem.scope || (linkedWi && linkedWi.scope) || "").trim().toLowerCase();
    const explicitCwd = normPath(rawItem.cwd || rawItem.workspace || (linkedWi && (linkedWi.cwd || linkedWi.workspace)) || "");
    const itemCwd = explicitCwd || (effSid ? lookupSessionCwd(effSid) : "");
    const enriched = { ...rawItem, _effectiveSessionId: effSid, _effectiveScope: effScope };

    if (!scoped) {
      ownRows.push(buildRow(kind, enriched, "unscoped"));
      return;
    }
    if (effSid && ownSids.has(effSid)) {
      ownRows.push(buildRow(kind, enriched, "own"));
      return;
    }
    if (effScope === "session") {
      filtered.otherSession += 1;
      return;
    }
    if (effScope === "global") {
      if (includeGlobal) ownRows.push(buildRow(kind, enriched, "global"));
      else filtered.globalOrOrphan += 1;
      return;
    }
    if (effScope === "project" || explicitCwd) {
      if (!reqCwd || !itemCwd || !pathsMatch(reqCwd, itemCwd)) {
        filtered.otherProject += 1;
        return;
      }
      if (!includePeerProject || peerMaxLines <= 0) {
        filtered.otherProject += 1;
        return;
      }
      const tsMs = parseTsMs(rawItem.updatedAt || rawItem.createdAt || rawItem.at);
      if (peerMaxAgeMs > 0 && tsMs > 0 && (nowMs - tsMs) > peerMaxAgeMs) {
        filtered.stalePeer += 1;
        return;
      }
      peerRows.push(buildRow(kind, enriched, "peer"));
      return;
    }
    if (includeGlobal) ownRows.push(buildRow(kind, enriched, "global"));
    else filtered.globalOrOrphan += 1;
  };

  for (const x of allAts) classifyAndPush("AT", x);
  for (const x of allWis) classifyAndPush("WI", x);

  sortRows(ownRows);
  sortRows(peerRows);

  if (ownRows.length === 0 && peerRows.length === 0) {
    const val = emptyResult("out-of-scope", dir, scopeMode, filtered);
    if (!hasExplicitNow) setMustKeepCache(cacheKey, sig, val);
    return val;
  }

  const ownTotal = ownRows.length;
  const ownShown = ownRows.slice(0, MUSTKEEP_MAX_LINES);
  const lines = [];
  const markers = [];
  for (const r of ownShown) {
    const mark = `[${r.id}|${r.state}]`;
    markers.push(mark);
    lines.push(`  - ${mark} ${r.title}`);
  }
  if (ownTotal > ownShown.length) {
    const rem = ownTotal - ownShown.length;
    lines.push(`  - …还有 ${rem} 条未结事项未列出（mode_status / workitem list 查全量）`);
    markers.push(`…还有 ${rem} 条未结事项未列出`);
  }

  const peerTotal = peerRows.length;
  const peerShown = peerRows.slice(0, peerMaxLines);
  const peerLines = [];
  for (const r of peerShown) {
    peerLines.push(`  - [${r.id}|${r.state}|同项目] ${r.title}`);
  }
  if (peerTotal > peerShown.length) {
    peerLines.push(`  - …同项目另有 ${peerTotal - peerShown.length} 条未结项（需处理时请调 workitem list 查看）`);
  }

  const status = ownTotal > 0 ? "ok" : "peer-only";
  const val = {
    status,
    scopeMode,
    dir,
    header: MUSTKEEP_HEADER,
    lines,
    markers,
    items: ownShown,
    total: ownTotal,
    shown: ownShown.length,
    peerHeader: PEER_MUSTKEEP_HEADER,
    peerLines,
    peerItems: peerShown,
    peerTotal,
    peerShown: peerShown.length,
    filtered,
  };
  if (!hasExplicitNow) {
    setMustKeepCache(cacheKey, sig, val);
  }
  return val;
}

/** Read recently settled tasks from DSH `superagent-mode` as read-only hints for LLM distillation. */
export function readDshRecentSettledTasks(opts = {}) {
  const dir = resolveSuperagentDir(opts.dir);
  const reqSid = opts && opts.sessionId ? String(opts.sessionId).trim() : "";
  const parentSid = opts && opts.parentSessionId ? String(opts.parentSessionId).trim() : "";
  const ownSids = new Set([reqSid, parentSid].filter(Boolean));
  if (!ownSids.size) return { lines: [], text: "" };

  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const windowHours = Number.isFinite(Number(opts.windowHours)) ? Math.max(1, Number(opts.windowHours)) : 24;
  const windowMs = windowHours * 3600 * 1000;
  const maxItems = Number.isFinite(Number(opts.maxItems)) ? Math.max(1, Math.min(12, Math.round(Number(opts.maxItems)))) : 6;
  const maxChars = Number.isFinite(Number(opts.maxChars)) ? Math.max(120, Math.round(Number(opts.maxChars))) : 420;

  const wi = readJsonSoft(path.join(dir, "workitems.json"));
  const at = readJsonSoft(path.join(dir, "attention.json"));
  if (wi === null && at === null) return { lines: [], text: "" };

  const rawWis = Array.isArray(wi && wi.items) ? wi.items : [];
  const wiById = new Map();
  for (const x of rawWis) {
    if (x && typeof x === "object" && x.id) wiById.set(String(x.id), x);
  }

  const hits = [];
  for (const x of rawWis) {
    if (!x || typeof x !== "object") continue;
    if (x.status !== "done" && x.status !== "failed") continue;
    const sid = String(x.sessionId || "").trim();
    if (!sid || !ownSids.has(sid)) continue;
    const ts = parseTsMs(x.updatedAt || x.createdAt);
    if (!ts || (nowMs - ts) > windowMs || (ts - nowMs) > 60_000) continue;
    const suffix = x.result ? ` → ${oneLine(x.result, 70)}` : "";
    hits.push({ ts, line: `- [${x.id}|${x.status}] ${oneLine(x.title, 60)}${suffix}` });
  }
  for (const a of (Array.isArray(at && at.items) ? at.items : [])) {
    if (!a || typeof a !== "object" || a.resolvedAt == null) continue;
    const linked = a.workitemId ? (wiById.get(String(a.workitemId)) || null) : null;
    const sid = String(a.sessionId || (a.source && a.source.id) || (linked && linked.sessionId) || "").trim();
    if (!sid || !ownSids.has(sid)) continue;
    const ts = parseTsMs(a.resolvedAt);
    if (!ts || (nowMs - ts) > windowMs || (ts - nowMs) > 60_000) continue;
    const note = a.resolution && a.resolution.note ? ` → ${oneLine(a.resolution.note, 50)}` : "";
    hits.push({ ts, line: `- [${a.id}|cleared] ${oneLine(a.question, 60)}${note}` });
  }

  hits.sort((a, b) => b.ts - a.ts);
  const lines = [];
  let used = 0;
  for (const h of hits) {
    if (lines.length >= maxItems) break;
    if (lines.length > 0 && (used + h.line.length + 1) > maxChars) break;
    lines.push(h.line);
    used += h.line.length + 1;
  }
  return { lines, text: lines.join("\n") };
}

export function clearMustKeepCache() {
  _cache.clear();
  _cwdCache.clear();
  _archiveWiCache.clear();
}

function defuseThenable(v) {
  if (v && typeof v.then === "function") {
    if (typeof v.catch === "function") v.catch((_err) => { void _err; });
    else v.then(undefined, (_err) => { void _err; });
    return true;
  }
  return false;
}

function readWorkingDirectoryFromSvc(wdSvc, session, sessionId) {
  if (!wdSvc) return "";
  try {
    if (typeof wdSvc.get === "function") {
      if (session) {
        const v = wdSvc.get(session);
        if (!defuseThenable(v)) {
          if (typeof v === "string" && v.trim()) return v.trim();
          if (v && typeof v === "object" && typeof v.cwd === "string" && v.cwd.trim()) return v.cwd.trim();
        }
      }
      if (sessionId) {
        const v = wdSvc.get(sessionId);
        if (!defuseThenable(v)) {
          if (typeof v === "string" && v.trim()) return v.trim();
          if (v && typeof v === "object" && typeof v.cwd === "string" && v.cwd.trim()) return v.cwd.trim();
        }
      }
    }
    if (typeof wdSvc.resolve === "function" && sessionId) {
      const v = wdSvc.resolve(sessionId);
      if (!defuseThenable(v) && typeof v === "string" && v.trim()) return v.trim();
    }
    if (typeof wdSvc.cwd === "string" && wdSvc.cwd.trim()) return wdSvc.cwd.trim();
    if (typeof wdSvc.current === "string" && wdSvc.current.trim()) return wdSvc.current.trim();
  } catch (_err) {
    void _err;
  }
  return "";
}

function readNativeGoalAndPlanRows({ goalSvc, planModeSvc, agentPresetsSvc, session, sessionId, agent } = {}) {
  const rows = [];
  const callSync = (svc, method, arg) => {
    if (!arg || typeof svc[method] !== "function") return null;
    try { const v = svc[method](arg); return defuseThenable(v) ? null : v; }
    catch (_err) { void _err; return null; }
  };
  const pickSvc = (name, fallback) => {
    try { return (agent && agentPresetsSvc?.serviceFor?.(agent, name)) || fallback || null; }
    catch (_err) { void _err; return fallback || null; }
  };
  const querySvc = (svc, methods) => {
    if (!svc) return null;
    for (const m of methods) {
      const hit = callSync(svc, m, agent) || callSync(svc, m, session) || callSync(svc, m, sessionId);
      if (hit && typeof hit === "object") return hit;
    }
    return null;
  };
  const goal = querySvc(pickSvc("goals", goalSvc), ["get", "getState", "current"]);
  if (goal) {
    const phase = String(goal.phase || goal.status || "active").trim().toLowerCase();
    const objective = oneLine(goal.objective || goal.title || goal.text || "", 140);
    const closed = phase === "complete" || phase === "completed" || phase === "done" || phase === "cancelled" || phase === "canceled";
    if (objective && !closed) {
      const rawBr = goal.blockedReason;
      const brText = typeof rawBr === "string" ? rawBr : (rawBr && typeof rawBr === "object" ? (rawBr.message || rawBr.code || "") : "");
      rows.push({
        kind: "GOAL", id: "goal", state: phase || "active",
        title: `${objective}${brText ? ` [受阻: ${oneLine(brText, 60)}]` : ""}`,
        source: "dsh:goals", scope: "own", priority: -2,
      });
    }
  }
  const pm = querySvc(pickSvc("planMode", planModeSvc), ["get", "getState"]);
  if (pm && (pm.active || pm.pending)) {
    const title = pm.summary
      ? oneLine(pm.summary, 140)
      : (pm.active ? "当前处于 Plan Mode（仅规划、未获批前不改代码）" : "存在待审批计划（Plan Mode pending）");
    rows.push({
      kind: "PLAN", id: "plan-mode", state: pm.active ? "active" : "pending",
      title, source: "dsh:planMode", scope: "own", priority: -1,
    });
  }
  return rows;
}

function mergeNativeTier0Rows(base, nativeRows) {
  if (!Array.isArray(nativeRows) || nativeRows.length === 0) return base;
  const existingMarkers = new Set((base && Array.isArray(base.markers)) ? base.markers : []);
  const freshRows = [], freshLines = [], freshMarkers = [];
  for (const r of nativeRows) {
    const mark = `[${r.id}|${r.state}]`;
    if (existingMarkers.has(mark)) continue;
    freshRows.push(r); freshMarkers.push(mark); freshLines.push(`  - ${mark} ${r.title}`);
  }
  if (!freshRows.length) return base;
  const nextTotal = (Number(base && base.total) || 0) + freshRows.length;
  return {
    ...(base || emptyResult("ok", "", "none")),
    status: "ok", header: (base && base.header) || MUSTKEEP_HEADER,
    lines: [...freshLines, ...((base && base.lines) || [])],
    markers: [...freshMarkers, ...((base && base.markers) || [])],
    items: [...freshRows, ...((base && base.items) || [])],
    total: nextTotal, shown: Math.min(nextTotal, (Number(base && base.shown) || 0) + freshRows.length),
  };
}

export function createDshMustKeepProvider({
  superagentDir, projCacheDir, resolveSessionCwd,
  workingDirectorySvc = null, getWorkingDirectorySvc = null,
  goalsSvc = null, getGoalsSvc = null, goalSvc = null, getGoalSvc = null,
  planModeSvc = null, getPlanModeSvc = null,
  agentsSvc = null, getAgentsSvc = null,
  agentPresetsSvc = null, getAgentPresetsSvc = null,
  sessionsSvc = null, getSessionsSvc = null,
} = {}) {
  const baseDir = superagentDir || resolveSuperagentDir();
  const resolveSvc = (explicit, getter, fallback) => explicit || (typeof getter === "function" ? getter() : null) || fallback || null;
  const resolveLiveSession = (sessionOrId) => {
    if (sessionOrId && typeof sessionOrId === "object") return sessionOrId;
    const sid = String(sessionOrId || "").trim();
    const svc = resolveSvc(null, getSessionsSvc, sessionsSvc);
    if (!sid || !svc) return null;
    try { return (typeof svc.get === "function" ? svc.get(sid) : (typeof svc.find === "function" ? svc.find(sid) : null)) || null; }
    catch (_err) { void _err; return null; }
  };
  const resolveLiveAgent = (explicitAgent, sid) => {
    if (explicitAgent && typeof explicitAgent === "object") return explicitAgent;
    const svc = resolveSvc(null, getAgentsSvc, agentsSvc);
    if (!sid || !svc || typeof svc.get !== "function") return null;
    try { return svc.get(sid) || null; }
    catch (_err) { void _err; return null; }
  };
  return {
    readMustKeep(opts = {}) {
      const base = readDshMustKeep({
        ...opts, dir: opts.dir || baseDir,
        projCacheDir: opts.projCacheDir || projCacheDir,
        resolveSessionCwd: opts.resolveSessionCwd || resolveSessionCwd,
        _skipProvider: true,
      });
      const sess = opts.session || resolveLiveSession(opts.sessionId);
      const sid = opts.sessionId || (sess && (sess.id || sess.sessionId)) || "";
      const agent = resolveLiveAgent(opts.agent, sid);
      const nativeRows = readNativeGoalAndPlanRows({
        goalSvc: resolveSvc(opts.goalsSvc || opts.goalSvc, getGoalsSvc || getGoalSvc, goalsSvc || goalSvc),
        planModeSvc: resolveSvc(opts.planModeSvc, getPlanModeSvc, planModeSvc),
        agentPresetsSvc: resolveSvc(opts.agentPresetsSvc, getAgentPresetsSvc, agentPresetsSvc),
        session: sess || (agent && agent.session) || null, sessionId: sid, agent,
      });
      return mergeNativeTier0Rows(base, nativeRows);
    },
    readRecentSettledTasks(opts = {}) {
      return readDshRecentSettledTasks({
        ...opts,
        dir: opts.dir || baseDir,
        _skipProvider: true,
      });
    },
    resolveSessionCwd(sessionId, opts = {}) {
      const wdHit = readWorkingDirectoryFromSvc(
        resolveSvc(opts.workingDirectorySvc, getWorkingDirectorySvc, workingDirectorySvc),
        resolveLiveSession(sessionId),
        typeof sessionId === "string" ? sessionId : String((sessionId && (sessionId.id || sessionId.sessionId)) || ""),
      );
      if (wdHit) return wdHit;
      if (typeof resolveSessionCwd === "function") {
        try {
          const hit = resolveSessionCwd(sessionId);
          if (hit) return String(hit);
        } catch (_err) {
          void _err;
        }
      }
      return resolveSessionCwdFromProjCache(sessionId, { projCacheDir: opts.projCacheDir || projCacheDir });
    },
    clearCache() {
      clearMustKeepCache();
    },
  };
}

export default {
  resolveSuperagentDir,
  resolveSessionCwdFromProjCache,
  readDshMustKeep,
  readDshRecentSettledTasks,
  clearMustKeepCache,
  createDshMustKeepProvider,
};
