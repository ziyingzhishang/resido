/** lib/mustkeep.js — Node 原生直读 superagent-mode 未结事项（workitems + attention）。
 * Iter 13 升级：fail-closed 严格作用域隔离 + 同项目强弱分层 + 1KB projCache 链式归属反查。
 *
 * 三层治理口径：
 *   1. 本会话（含父/子代理）的未结 WI/AT → Tier 0 〔未结事项·必保留〕（永不裁剪、受 Gate 判据⑥强校验）；
 *   2. 同项目其他会话的 project 级未结 WI/AT → 末尾轻量参考区 〔同项目其他会话未结·仅供参考，非本会话指派勿主动执行〕
 *      （硬帽 ≤3 条、过滤超 14 天僵尸项、不进 Tier 0、不入 Gate 强校验、预算不足时让位于本会话记忆）；
 *   3. 异项目 / 其他会话 session 级 / 无归属孤儿项 / global 全局项 → 默认 fail-closed 彻底不注入
 *      （全局待办留给 DSH 宿主面板 / mode_status 给「人」看，不污染业务会话 LLM 注意力）。
 *
 * 链路反查（解决 superagent-mode 不落盘 cwd、attention 仅存 workitemId 的现实缺口）：
 *   - AT 先按 workitemId 关联全量 WI（含已 done）继承 sessionId / scope / cwd；
 *   - WI 缺 cwd 时通过 resolveSessionCwd → store.getSessionProjectKey → 1KB projCache 头部读取反查真实 cwd；
 *   - 仍反查不到真实 cwd 时，fail-closed 降级为仅原 sessionId 可见，绝不跨项目广播。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDshHome } from "./paths.js";

export const MUSTKEEP_HEADER = "〔未结事项·必保留〕";
export const PEER_MUSTKEEP_HEADER = "〔同项目其他会话未结·仅供参考，非本会话指派勿主动执行〕";
const MUSTKEEP_MAX_LINES = 20;
const DEFAULT_PEER_MAX_LINES = 3;
const DEFAULT_PEER_MAX_AGE_DAYS = 14;
const STATUS_RANK = { working: 0, assigned: 1, open: 2 };

let _defaultMustKeepProvider = null;
let _mustKeepReentrant = false;

/**
 * Register a host-provided MustKeepProvider so @resido/core stays decoupled from host filesystems.
 * Passing null clears the registered provider.
 */
export function setDefaultMustKeepProvider(provider) {
  _defaultMustKeepProvider = (provider && typeof provider.readMustKeep === "function") ? provider : null;
  return _defaultMustKeepProvider;
}

export function getDefaultMustKeepProvider() {
  return _defaultMustKeepProvider;
}

export function createMustKeepResolver(provider) {
  if (!provider || typeof provider.readMustKeep !== "function") {
    throw new Error("MustKeepProvider must implement readMustKeep(opts)");
  }
  return {
    readMustKeep: (opts = {}) => provider.readMustKeep(opts),
    readRecentSettledTasks: (opts = {}) => (
      typeof provider.readRecentSettledTasks === "function"
        ? provider.readRecentSettledTasks(opts)
        : { lines: [], text: "" }
    ),
    resolveSessionCwd: (sid, opts = {}) => (
      typeof provider.resolveSessionCwd === "function"
        ? provider.resolveSessionCwd(sid, opts)
        : ""
    ),
  };
}

const _cache = new Map();
const _CACHE_MAX = 512;
function setMustKeepCache(cacheKey, sig, value) {
  if (_cache.size >= _CACHE_MAX && !_cache.has(cacheKey)) {
    const oldest = _cache.keys().next().value;
    if (oldest !== undefined) _cache.delete(oldest);
  }
  _cache.set(cacheKey, { sig, value });
}
const _cwdCache = new Map();
const _archiveWiCache = new Map();
const ARCHIVE_MAX_FILES = 3;
const ARCHIVE_TIMEBOX_MS = 2;
const _fnIds = new WeakMap();
let _nextFnId = 1;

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
  catch { return ""; }
}

function statSig(p) {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function readJsonSoft(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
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
  } catch {
    return String(p).trim().replace(/\/+$/, "");
  }
}

/** 从 DSH session_projcache 会话文件前 1KB 零解析提取 identity.cwd（<0.05ms，支持已关闭冷会话）。 */
export function resolveSessionCwdFromProjCache(sessionId, opts = {}) {
  const sid = String(sessionId || "").trim();
  if (!sid || /[/\\]/.test(sid)) return "";
  const dir = defaultProjCacheDir(opts && opts.projCacheDir);
  if (!dir) return "";
  const cacheKey = `${dir}::${sid}`;
  const hit = _cwdCache.get(cacheKey);
  if (hit) {
    // 命中非空路径长期有效；负向缺失缓存仅保留 30s，避免新建会话刚落盘 projCache 却被永久缓存为空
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
        catch { cwd = normPath(m[1]); }
      }
    }
  } catch { /* 文件不存在或不可读，fail-soft */ }
  finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }

  if (_cwdCache.size > 2000) _cwdCache.clear();
  _cwdCache.set(cacheKey, { cwd, at: Date.now() });
  return cwd;
}

const GENERIC_USER_CONTAINERS = new Set(["documents", "desktop", "downloads", "projects", "workspaces", "tmp"]);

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

/** 严格工作区路径归属匹配：防止 / 或用户主目录 ~ 误匹配其下全部无关项目。 */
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

/**
 * 读取当前未结事项（fail-closed 作用域隔离 + 同项目强弱分层 + 链式 cwd 反查 + mtime 缓存，纯只读，fail-soft）。
 * @deprecated Direct DSH superagent-mode file reading inside @resido/core is deprecated; inject a MustKeepProvider via `opts.provider` or `setDefaultMustKeepProvider()`.
 */
export function readMustKeep(opts = {}) {
  const provider = (opts && opts.provider && typeof opts.provider.readMustKeep === "function")
    ? opts.provider
    : (!opts || !opts.dir ? _defaultMustKeepProvider : null);
  if (provider && typeof provider.readMustKeep === "function" && !(opts && opts._skipProvider) && !_mustKeepReentrant) {
    _mustKeepReentrant = true;
    try { return provider.readMustKeep(opts); } finally { _mustKeepReentrant = false; }
  }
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
      } catch { /* ignore */ }
    }
    if (storeObj) {
      try {
        const c = normPath(storeObj.getSessionProjectKey(clean));
        if (c) return c;
      } catch { /* ignore */ }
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

  // 建立全量 WI 索引（含 done），确保未销账 AT 能通过 workitemId 准确继承 sessionId / scope / cwd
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

  // M1：仅在活跃 AT 关联的 workitemId 于活跃 workitems.json 未命中时，按倒序最多查最近 3 个月档（带 mtime:size 轻量索引缓存 + 2ms 时间盒，超时 fail-closed）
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
    } catch {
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

    // 0) 未指定会话与目录的全局概览查询（如 ledger_status）保持向后兼容全量统计
    if (!scoped) {
      ownRows.push(buildRow(kind, enriched, "unscoped"));
      return;
    }

    // 1) 本会话（含父/子代理）创建的未结项 → Tier 0 强必保留
    if (effSid && ownSids.has(effSid)) {
      ownRows.push(buildRow(kind, enriched, "own"));
      return;
    }

    // 2) 显式会话级工单但归属其他会话 → 严格隔离
    if (effScope === "session") {
      filtered.otherSession += 1;
      return;
    }

    // 3) 显式全局级工单 → 默认 fail-closed 不注入业务会话（仅显式 includeGlobal=true 时放行）
    if (effScope === "global") {
      if (includeGlobal) ownRows.push(buildRow(kind, enriched, "global"));
      else filtered.globalOrOrphan += 1;
      return;
    }

    // 4) 项目级工单（或带显式 cwd 的跨会话未结项）：fail-closed 校验真实工作区匹配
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

    // 5) 既无 sessionId 又无 cwd 又无 project/session scope 的孤儿项（如无 workitemId 的全局 AT）→ fail-closed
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

  // 渲染 Tier 0（本会话必保留）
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

  // 渲染同项目其他会话弱参考区（硬帽 ≤3 条，不进 markers，不入 Gate 强校验）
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

/** M2：只读抽取最近 windowHours（默认 24h）内本会话已完结的外部工单与已销账关注项摘要，
 *  仅在 LLM 蒸馏前作为只读提示喂入 buildDistillInput，交由蒸馏模型在锁与事务内安全决定是否 retire；
 *  零旁路写库、零 memVersion 扰动、零 Gate 热路径开销。
 * @deprecated Direct DSH superagent-mode file reading inside @resido/core is deprecated; inject a MustKeepProvider via `opts.provider` or `setDefaultMustKeepProvider()`.
 */
export function readRecentSettledTasks(opts = {}) {
  const explicitProvider = (opts && opts.provider && typeof opts.provider === "object") ? opts.provider : null;
  const provider = explicitProvider || (!opts || !opts.dir ? _defaultMustKeepProvider : null);
  if (provider && !(opts && opts._skipProvider) && !_mustKeepReentrant) {
    if (typeof provider.readRecentSettledTasks !== "function") {
      return { lines: [], text: "" };
    }
    _mustKeepReentrant = true;
    try { return provider.readRecentSettledTasks(opts); } finally { _mustKeepReentrant = false; }
  }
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

export default {
  MUSTKEEP_HEADER,
  PEER_MUSTKEEP_HEADER,
  resolveSuperagentDir,
  resolveSessionCwdFromProjCache,
  setDefaultMustKeepProvider,
  getDefaultMustKeepProvider,
  createMustKeepResolver,
  readMustKeep,
  readRecentSettledTasks,
  clearMustKeepCache,
};
