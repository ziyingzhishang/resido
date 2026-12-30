/** lib/v2_api.js — ContextLedger/Resido v2 HTTP API 统一路由注册器（Wave D 模块化拆分后）。
 * 子模块：v2_api_sessions.js / v2_api_memories.js / v2_api_settings.js / v2_api_cockpit.js。
 */
import { readConfigSection, writeConfigSection } from "@resido/core/config";
import { resolveSessionCwdFromProjCache } from "./mustkeep.js";
import { readMustKeep } from "./mustkeep.js";
import { readHostInstructions } from "./host_instructions.js";
import { formatEventTextWithMedia } from "./media.js";
import {
  getLiveSession,
  isMainSessionHeader,
  captureSessionSnapshot,
  PULSE_GLOBAL_MAX,
  PULSE_SESSION_MAX,
  PULSE_MAX_SESSIONS,
  PULSE_WINDOW_8H_MS,
  createLivePulseCollector,
} from "./v2_pulse.js";
import { createCompatPressureFn } from "./dsh_token_meter.js";
import { registerV2SessionRoutes } from "./v2_api_sessions.js";
import { registerV2MemoryRoutes } from "./v2_api_memories.js";
import { registerV2SettingsRoutes } from "./v2_api_settings.js";
import { registerV2CockpitRoutes } from "./v2_api_cockpit.js";

export {
  isMainSessionHeader,
  captureSessionSnapshot,
  PULSE_GLOBAL_MAX,
  PULSE_SESSION_MAX,
  PULSE_MAX_SESSIONS,
  PULSE_WINDOW_8H_MS,
  createLivePulseCollector,
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function eventText(ev) {
  return formatEventTextWithMedia(ev);
}

function readSessionsAllowFile(bridgeDir) {
  const sec = readConfigSection(bridgeDir, "sessions", [{ file: "sessions.json", kind: "json" }]);
  const j = sec.raw && typeof sec.raw === "object" ? sec.raw : null;
  return {
    default: (j && j.default === "on") ? "on" : "off",
    sessions: (j && typeof j.sessions === "object" && j.sessions) || {},
  };
}

function writeSessionsAllowFile(bridgeDir, data) {
  writeConfigSection(bridgeDir, "sessions", data, { legacyFile: "sessions.json" });
}

function readGateModeFile(bridgeDir) {
  const sec = readConfigSection(bridgeDir, "gateMode", [{ file: "gate_switch", kind: "text" }]);
  const raw = typeof sec.raw === "string" ? sec.raw.trim() : "";
  if (raw === "off" || raw === "check" || raw === "act") return raw;
  return "act";
}

export const V2_ROUTE_MANIFEST = Object.freeze([
  Object.freeze({ path: "/api/resido/v2/sessions", legacyPath: "/api/contextledger/v2/sessions", methods: Object.freeze(["GET", "HEAD"]) }),
  Object.freeze({ path: "/api/resido/v2/workspace", legacyPath: "/api/contextledger/v2/workspace", methods: Object.freeze(["GET", "HEAD"]) }),
  Object.freeze({ path: "/api/resido/v2/source", legacyPath: "/api/contextledger/v2/source", methods: Object.freeze(["GET", "HEAD"]) }),
  Object.freeze({ path: "/api/resido/v2/timeline", legacyPath: "/api/contextledger/v2/timeline", methods: Object.freeze(["GET", "HEAD"]) }),
  Object.freeze({ path: "/api/resido/v2/savings", legacyPath: "/api/contextledger/v2/savings", methods: Object.freeze(["GET", "HEAD"]) }),
  Object.freeze({ path: "/api/resido/v2/cockpit", legacyPath: "/api/contextledger/v2/cockpit", methods: Object.freeze(["GET", "HEAD"]) }),
  Object.freeze({ path: "/api/resido/v2/live-pulse", legacyPath: "/api/contextledger/v2/live-pulse", methods: Object.freeze(["GET", "HEAD"]) }),
  Object.freeze({ path: "/api/resido/v2/settings", legacyPath: "/api/contextledger/v2/settings", methods: Object.freeze(["GET", "POST"]) }),
  Object.freeze({ path: "/api/resido/v2/memories", legacyPath: "/api/contextledger/v2/memories", methods: Object.freeze(["POST"]) }),
  Object.freeze({ path: "/api/resido/v2/memories/act", legacyPath: "/api/contextledger/v2/memories/act", methods: Object.freeze(["POST"]) }),
  Object.freeze({ path: "/api/resido/v2/memories/undo", legacyPath: "/api/contextledger/v2/memories/undo", methods: Object.freeze(["POST"]) }),
  Object.freeze({ path: "/api/resido/v2/hygiene", legacyPath: "/api/contextledger/v2/hygiene", methods: Object.freeze(["GET", "HEAD"]) }),
  Object.freeze({ path: "/api/resido/v2/actions", legacyPath: "/api/contextledger/v2/actions", methods: Object.freeze(["POST"]) }),
]);

function withDeprecationHeaders(resOrPromise, canonicalPath) {
  const apply = (res) => {
    if (!res || typeof res !== "object") return res;
    try {
      if (res.headers && typeof res.headers.set === "function") {
        res.headers.set("Deprecation", "true");
        res.headers.set("X-Resido-Canonical-Path", canonicalPath);
        return res;
      }
      const nextHeaders = new Headers(res.headers || undefined);
      nextHeaders.set("Deprecation", "true");
      nextHeaders.set("X-Resido-Canonical-Path", canonicalPath);
      return new Response(res.body, {
        status: res.status || 200,
        statusText: res.statusText || "",
        headers: nextHeaders,
      });
    } catch (_err) {
      void _err;
      return res;
    }
  };
  if (resOrPromise && typeof resOrPromise.then === "function") {
    return resOrPromise.then(apply);
  }
  return apply(resOrPromise);
}

export function registerV2Routes(ctx, opts) {
  const {
    bridgeDir,
    config = {},
    store,
    distillerRef = () => null,
    gateRef = () => null,
    tokenMeterPort = null,
    pressureFn: _rawPressureFn = null,
    readSessionTitle = () => "",
    mustKeepFn = readMustKeep,
    hostInstructionsFn = readHostInstructions,
    resolveSessionCwd = null,
    sessionContextPort = null,
    sessionProjection = null,
    liveSyncChannel = "pre-step",
    sessionsRoot = undefined,
    sessionQuery = null,
    getSessionQuery: _getSessionQuery = null,
    getLlm = null,
    pulseCollector = null,
    enablePulseTimer = true,
  } = opts || {};

  const pressureFn = _rawPressureFn || (tokenMeterPort?.isAvailable?.() ? createCompatPressureFn(tokenMeterPort) : null);
  const ownsPulse = !pulseCollector;
  const pulse = pulseCollector || createLivePulseCollector({ bridgeDir, tokenMeterPort, pressureFn, store });

  const resolveCwdForSid = (targetSid) => {
    const clean = String(targetSid || "").trim();
    if (!clean) return "";
    if (typeof resolveSessionCwd === "function") {
      try {
        const c = resolveSessionCwd(clean);
        if (c) return String(c);
      } catch { /* ignore */ }
    }
    const ls = getLiveSession(ctx, clean);
    const lc = (ls && ls.header && ls.header.cwd) || (ls && ls.cwd) || "";
    if (lc) return String(lc);
    if (store && typeof store.getSessionProjectKey === "function") {
      const sc = store.getSessionProjectKey(clean);
      if (sc) return sc;
    }
    return resolveSessionCwdFromProjCache(clean) || "";
  };

  /** Iter 14 双通道「保存即生效」同步器：
   *  - 通道 1：已有 Checkpoint 的在线活会话 → 零 LLM 原地重渲染最新 Checkpoint（<15ms，不折近轮原文）；
   *  - 通道 2：尚未换页的在线活会话 → 标记 next-step-live-inject，由 live_sync.js 在下一推理步原生注入；
   *  - 跨会话作用域（project / global）变动时，顺带刷新同域全部在线活会话。 */
  const getSessionQuery = () => {
    if (typeof _getSessionQuery === "function") {
      const s = _getSessionQuery();
      if (s) return s;
    }
    if (sessionQuery) return sessionQuery;
    try { return ctx && (ctx.sessionQuery ?? (typeof ctx.get === "function" && ctx.get("sessionQuery"))) || null; }
    catch (_err) { void _err; return null; }
  };

  async function queryHostSessions() {
    const sq = getSessionQuery();
    const out = { available: false, mainById: new Map(), subagentIds: new Set(), archivedIds: new Set() };
    if (!sq || typeof sq.listSessions !== "function") return out;
    try {
      const records = await sq.listSessions();
      if (!Array.isArray(records)) return out;
      out.available = true;
      for (const rec of records) {
        const hdr = rec && rec.header;
        const id = hdr && hdr.id ? String(hdr.id) : "";
        if (!id) continue;
        if (hdr.archived === true) { out.archivedIds.add(id); continue; }
        if (!isMainSessionHeader(hdr)) { out.subagentIds.add(id); continue; }
        out.mainById.set(id, rec);
      }
    } catch { /* fail-soft */ }
    return out;
  }

  /** 轻量跨站写请求守卫（仅拒显式外网 http(s) 跨站 Origin 与 Sec-Fetch-Site: cross-site，放行内部 IPC、本地环回与 Electron 协议）。 */
  function isCrossSitePostBlocked(request) {
    if (!request) return false;
    const method = String(request.method || "GET").toUpperCase();
    if (method !== "POST") return false;
    const getHdr = (name) => {
      const h = request.headers;
      if (!h) return "";
      if (typeof h.get === "function") return String(h.get(name) || "").trim();
      return String(h[name] ?? h[name.toLowerCase()] ?? "").trim();
    };
    const fetchSite = getHdr("sec-fetch-site").toLowerCase();
    if (fetchSite === "cross-site") return true;
    const origin = getHdr("origin");
    if (origin && /^https?:\/\//i.test(origin)) {
      try {
        const host = new URL(origin).hostname.toLowerCase();
        if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  }

  const cockpitCache = new Map(); // key -> { ts, text }（所有写接口即刻失效，避免 2s 内读到旧聚合态）
  let fineBucketsCache = { at: 0, endMs: 0, writeSeq: -1, pulseSeq: -1, data: null };
  const origCockpitClear = cockpitCache.clear.bind(cockpitCache);
  cockpitCache.clear = () => {
    origCockpitClear();
    fineBucketsCache = { at: 0, endMs: 0, writeSeq: -1, pulseSeq: -1, data: null };
  };
  const disposers = [];
  const registerOne = (spec) => {
    const origFetch = spec && spec.fetch;
    const wrapped = (typeof origFetch === "function" && Array.isArray(spec.methods) && spec.methods.includes("POST"))
      ? {
          ...spec,
          fetch: (request, ...rest) => {
            if (isCrossSitePostBlocked(request)) {
              return json({ ok: false, code: "csrf-blocked", error: "拒绝跨站写请求（CSRF 保护）" }, 403);
            }
            return origFetch(request, ...rest);
          },
        }
      : spec;
    const d = ctx.connection.fetch.register(wrapped);
    if (typeof d === "function") disposers.push(d);
  };
  const reg = (spec) => {
    registerOne(spec);
    // 兼容历史 /api/contextledger/v2/* 路由别名（附标准 Deprecation 与 X-Resido-Canonical-Path 响应头，零破坏过渡）
    if (spec && typeof spec.path === "string" && spec.path.startsWith("/api/resido/v2/")) {
      const canonicalPath = spec.path;
      const origFetch = spec.fetch;
      registerOne({
        ...spec,
        path: canonicalPath.replace(/^\/api\/resido\/v2\//, "/api/contextledger/v2/"),
        fetch: typeof origFetch === "function"
          ? (request, ...rest) => withDeprecationHeaders(origFetch(request, ...rest), canonicalPath)
          : origFetch,
      });
    }
  };


  registerV2SessionRoutes({
    ctx, reg, json, eventText, bridgeDir, config, store, gateRef, pressureFn,
    readSessionTitle, mustKeepFn, hostInstructionsFn, resolveCwdForSid,
    sessionsRoot, queryHostSessions, getSessionQuery, sessionContextPort,
    sessionProjection, liveSyncChannel, readGateModeFile,
  });
  registerV2MemoryRoutes({
    ctx, reg, json, bridgeDir, config, store, distillerRef, resolveCwdForSid,
    sessionsRoot, getSessionQuery, cockpitCache,
  });
  registerV2SettingsRoutes({
    ctx, reg, json, bridgeDir, config, store, cockpitCache, gateRef, getLlm,
    readSessionsAllowFile, writeSessionsAllowFile, readGateModeFile,
  });
  registerV2CockpitRoutes({
    ctx, reg, json, bridgeDir, config, store, pressureFn, readSessionTitle,
    queryHostSessions, readGateModeFile, cockpitCache,
    getFineBucketsCache: () => fineBucketsCache,
    setFineBucketsCache: (v) => { fineBucketsCache = v; },
    pulse, enablePulseTimer, ownsPulse, disposers,
  });

  return () => {
    for (const d of disposers) { try { d(); } catch {} }
  };
}

export default { registerV2Routes, createLivePulseCollector, V2_ROUTE_MANIFEST };
