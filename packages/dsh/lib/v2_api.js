/** lib/v2_api.js — ContextLedger v2 HTTP API（全部直走 SQLite + ctx.sessions 内存，零 Python 子进程，响应 <10ms）。
 *
 * 路由列表（严格遵循 dsh-client-connection exact 精确路径契约，不使用动态 :id 路径段）：
 *   GET  /api/contextledger/v2/sessions       活会话 + 历史会话列表
 *   GET  /api/contextledger/v2/workspace      当前会话工作台全景（健康条 + 6 判据 + 必保留 + 活跃记忆 + 最新换页与 Diff）
 *   POST /api/contextledger/v2/memories       人工新建记忆/硬约束
 *   POST /api/contextledger/v2/memories/act   编辑 / 锁定 / 解锁 / 标记已解决 / 删除 / 恢复 / 改域
 *   POST /api/contextledger/v2/memories/undo  原子撤销最近一次人工修订
 *   GET  /api/contextledger/v2/source         按 seqs 经 ctx.sessions 内存 O(1) 溯源原始对话片段
 *   GET  /api/contextledger/v2/timeline       统一运作时间线（换页 + Diff + 守门告警 + 人工修订）
 *   POST /api/contextledger/v2/actions        人工动作（distill-now / apply-memories / rollback）
 *   GET/POST /api/contextledger/v2/settings   统一策略与模型配置（总开关/守门/节奏/LLM蒸馏/会话范围/双轨开关）
 *   GET  /api/contextledger/v2/cockpit        全局可视化驾驶舱聚合（KPI + 活会话实时 SNR 象限 + 真实时间桶 + 四大机制诊断 + 会话排行）
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "../core/paths.js";
import { gateState, observeMode } from "../core/tools.js";
import { effectiveV2Switch, VALID_SLOTS, VALID_SCOPES, normalizeProjectKey, DEFAULT_RETENTION_CONFIG } from "./store.js";
import { readMustKeep, resolveSessionCwdFromProjCache } from "./mustkeep.js";
import { renderWorkingSet, estimateWorksetTokens } from "./workset.js";
import { readHostInstructions } from "./host_instructions.js";
import { inspectSurfaceCheckpoint, evaluateLiveMemoryPatch } from "./live_sync.js";
import { DEFAULT_LLM_DISTILL_CONFIG, readLlmDistillConfig, writeLlmDistillConfig, listAvailableModels } from "./llm_distill.js";
import {
  DEFAULT_STORAGE_CONFIG,
  readCadenceConfig,
  readStorageConfig,
  writeStorageConfig,
  inspectSnapshotsUsage,
  pruneSnapshotsNative,
} from "./distill.js";
import { formatEventTextWithMedia } from "./media.js";
import { reduceExecutionState, extractExecutionStateFromWorkingSet } from "./execution.js";
import {
  OFFICIAL_HARD_CEILING, DEFAULT_CONTEXT_WINDOW, DEFAULT_SNR_CONFIG,
  readTriggerConfig, writeTriggerConfig, evaluateSnrTrigger,
  classifyContextHealthBand,
} from "./snr.js";
import { DEFAULT_RECALL_CONFIG, readRecallConfig, writeRecallConfig } from "./recall.js";
import { DEFAULT_PRUNER_CONFIG, readPrunerConfig, writePrunerConfig } from "./pruner.js";
import { discoverColdSessions, adoptColdSessionFile, defaultSessionsRoot } from "./cold_sessions.js";
import { isInternalSystemSession } from "./compact.js";
import {
  liveSessionsList,
  getLiveSession,
  inspectLiveSession,
  isMainSessionHeader,
  isMainLiveSession,
  captureSessionSnapshot,
  PULSE_GLOBAL_MAX,
  PULSE_SESSION_MAX,
  PULSE_MAX_SESSIONS,
  PULSE_WINDOW_8H_MS,
  createLivePulseCollector,
} from "./v2_pulse.js";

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
  try {
    const p = path.join(resolveDataRoot(bridgeDir), "sessions.json");
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    return {
      default: (j && j.default === "on") ? "on" : "off",
      sessions: (j && typeof j.sessions === "object" && j.sessions) || {},
    };
  } catch {
    return { default: "off", sessions: {} };
  }
}

function writeSessionsAllowFile(bridgeDir, data) {
  const root = resolveDataRoot(bridgeDir);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "sessions.json"), JSON.stringify(data, null, 2) + "\n");
}

function readGateModeFile(bridgeDir) {
  try {
    const raw = fs.readFileSync(path.join(resolveDataRoot(bridgeDir), "gate_switch"), "utf8").trim();
    if (raw === "off" || raw === "check" || raw === "act") return raw;
  } catch { /* default */ }
  return "act";
}

let _evalBaseCache = { at: 0, dir: "", val: null };
function readEvalBaseline(bridgeDir) {
  const evalPrimary = path.resolve(bridgeDir || ".", "..", "eval", "reports");
  const evalLegacy = path.resolve(bridgeDir || ".", "..", "contextledger-eval", "reports");
  const dir = fs.existsSync(evalPrimary) ? evalPrimary : evalLegacy;
  const now = Date.now();
  if (_evalBaseCache.dir === dir && now - _evalBaseCache.at < 60000) return _evalBaseCache.val;
  let val = null;
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => /^replay_report_.*\.json$/.test(f))
      .sort();
    if (files.length) {
      const j = JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8"));
      const agg = (j && j.aggregate) || {};
      const res = Array.isArray(j && j.results) ? j.results : [];
      const fullTotal = res.reduce((a, r) => a + Number((r && r.full && r.full.netTotalTokens) || 0), 0);
      const rawTotal = Number(agg.rawTotal) || 0;
      const netSavePct = rawTotal > 0 && fullTotal > 0
        ? Number((((rawTotal - fullTotal) / rawTotal) * 100).toFixed(1))
        : (Number.isFinite(Number(agg.aggNetSave)) ? Number((Number(agg.aggNetSave) * 100).toFixed(1)) : null);
      const csrList = res.map((r) => Number(r && r.full && r.full.csr)).filter((x) => Number.isFinite(x));
      const csrPct = csrList.length
        ? Number(((csrList.reduce((a, b) => a + b, 0) / csrList.length) * 100).toFixed(1))
        : null;
      const posTotal = Number(agg.posTotal) || 0;
      const negTotal = Number(agg.negTotal) || 0;
      const recallAt4Pct = posTotal > 0 ? Number((((Number(agg.posHits) || 0) / posTotal) * 100).toFixed(1)) : null;
      const fprPct = negTotal > 0 ? Number((((Number(agg.negFp) || 0) / negTotal) * 100).toFixed(1)) : null;
      if (netSavePct !== null || recallAt4Pct !== null) {
        val = { netSavePct, csrPct, recallAt4Pct, fprPct, generatedAt: j.generatedAt || null };
      }
    }
    // 同步读取最新真实真网问答报告（live_llm_eval_*.json，严格过滤 live-llm 避免把离线 oracle 混成真网）
    const liveFiles = fs.readdirSync(dir).filter((f) => /^live_llm_eval_.*\.json$/.test(f)).sort().reverse();
    for (const lf of liveFiles) {
      const lj = JSON.parse(fs.readFileSync(path.join(dir, lf), "utf8"));
      if (lj && typeof lj.mode === "string" && lj.mode.startsWith("live-llm")) {
        const cl = lj.perArm && lj.perArm["cl-v2-full"];
        const off = lj.perArm && lj.perArm["official-compaction"];
        if (cl) {
          val = val || {};
          val.liveQa = {
            mode: lj.mode,
            clPass: `${cl.passedTasks}/${cl.totalTasks}`,
            clPassPct: Number(((cl.passRate || 0) * 100).toFixed(1)),
            officialPass: off ? `${off.passedTasks}/${off.totalTasks}` : null,
            promptSavePct: Number(((lj.tokenReduction || 0) * 100).toFixed(1)),
            generatedAt: lj.generatedAt || null,
          };
        }
        break;
      }
    }
    // 同步读取最新端到端真网连续蒸馏抗漂移报告（e2e_drift_eval_*.json，仅认 isLive===true）
    const driftFiles = fs.readdirSync(dir).filter((f) => /^e2e_drift_eval_.*\.json$/.test(f)).sort().reverse();
    for (const df of driftFiles) {
      const dj = JSON.parse(fs.readFileSync(path.join(dir, df), "utf8"));
      if (dj && dj.isLive === true && Array.isArray(dj.results)) {
        const delta = dj.results.find((r) => r.arm === "cl-v2-delta");
        const off = dj.results.find((r) => r.arm === "official-live-summary");
        if (delta) {
          val = val || {};
          val.liveDrift = {
            model: dj.model || null,
            deltaPass: `${delta.passedTasks}/${delta.totalTasks}`,
            deltaDriftPct: Number(((delta.driftRate || 0) * 100).toFixed(1)),
            netSaveInclDistillPct: Number(((delta.netSaveVsRaw || 0) * 100).toFixed(1)),
            officialPass: off ? `${off.passedTasks}/${off.totalTasks}` : null,
            generatedAt: dj.generatedAt || null,
          };
        }
        break;
      }
    }
  } catch { /* fail-soft: 无离线评测报告时静默隐藏 */ }
  _evalBaseCache = { at: now, dir, val };
  return val;
}

/** 注册 ContextLedger v2 全套 HTTP 路由，返回统一清理函数数组。 */
export function registerV2Routes(ctx, opts) {
  const {
    bridgeDir,
    config = {},
    store,
    distillerRef = () => null,
    gateRef = () => null,
    pressureFn = null,
    readSessionTitle = () => "",
    mustKeepFn = readMustKeep,
    hostInstructionsFn = readHostInstructions,
    resolveSessionCwd = null,
    sessionsRoot = undefined,
    sessionQuery = null,
    pulseCollector = null,
    enablePulseTimer = true,
  } = opts || {};

  const ownsPulse = !pulseCollector;
  const pulse = pulseCollector || createLivePulseCollector({ bridgeDir, pressureFn, store });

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
  async function syncCurationToLiveSessions({ primarySessionId = "", scopes = [], projectKeys = [] } = {}) {
    const targets = new Map();
    const addSess = (s) => {
      if (!s) return;
      const id = String(s.id || s.sessionId || "").trim();
      if (!id || isInternalSystemSession(s)) return;
      if (!targets.has(id)) targets.set(id, s);
    };
    const primarySid = String(primarySessionId || "").trim();
    if (primarySid && primarySid !== "global" && primarySid !== "project" && primarySid !== "unknown") {
      addSess(getLiveSession(ctx, primarySid));
    }
    const scopeSet = new Set((Array.isArray(scopes) ? scopes : [scopes]).filter(Boolean));
    const normPks = new Set((Array.isArray(projectKeys) ? projectKeys : [projectKeys]).map((k) => normalizeProjectKey(k)).filter(Boolean));
    if (scopeSet.has("global") || scopeSet.has("project")) {
      for (const s of liveSessionsList(ctx)) {
        if (scopeSet.has("global")) {
          addSess(s);
          continue;
        }
        const sCwd = normalizeProjectKey((s && s.header && s.header.cwd) || (s && s.cwd) || "");
        if (normPks.size > 0 && sCwd && normPks.has(sCwd)) addSess(s);
      }
    }

    const updatedSessions = [];
    const pendingNextStepSessions = [];
    const failedSessions = [];
    const dist = distillerRef();

    for (const [id, sess] of targets.entries()) {
      const cp = inspectSurfaceCheckpoint(sess);
      if (cp.hasCheckpoint && dist && typeof dist.manualRefresh === "function") {
        try {
          const r = await dist.manualRefresh(sess, { mode: "apply-memories" });
          if (r && r.applied) updatedSessions.push({ sessionId: id, compactionId: r.compactionId || null });
          else failedSessions.push({ sessionId: id, reason: (r && r.reason) || "apply-skipped" });
        } catch (e) {
          failedSessions.push({ sessionId: id, reason: String((e && e.message) || e).slice(0, 120) });
        }
      } else {
        pendingNextStepSessions.push(id);
      }
    }

    let mode = "saved-offline";
    if (failedSessions.length > 0) {
      mode = (updatedSessions.length > 0 || pendingNextStepSessions.length > 0) ? "partial-fallback" : "failed";
    } else if (updatedSessions.length > 0) {
      mode = "checkpoint-updated";
    } else if (pendingNextStepSessions.length > 0) {
      mode = "next-step-live-inject";
    }

    return {
      mode,
      updatedSessions,
      pendingNextStepSessions,
      failedSessions,
    };
  }

  const getSessionQuery = () => {
    if (sessionQuery) return sessionQuery;
    try { return ctx && (ctx.sessionQuery ?? (typeof ctx.get === "function" && ctx.get("sessionQuery"))) || null; }
    catch { return null; }
  };

  /** 查询 DSH 宿主全量主会话目录（与左侧边栏同源，fail-soft 兼容无 sessionQuery 桩环境）。 */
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
    // 兼容历史 /api/contextledger/v2/* 路由别名（零破坏过渡）
    if (spec && typeof spec.path === "string" && spec.path.startsWith("/api/resido/v2/")) {
      registerOne({
        ...spec,
        path: spec.path.replace(/^\/api\/resido\/v2\//, "/api/contextledger/v2/"),
      });
    }
  };

  // 1. GET /api/contextledger/v2/sessions
  reg({
    path: "/api/resido/v2/sessions",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: async () => {
      try {
        const hostDir = await queryHostSessions();
        const dbRows = store.listSessionSummaries();
        const snapMap = new Map();
        if (typeof store.listSessionSnapshots === "function") {
          for (const sn of store.listSessionSnapshots(300)) snapMap.set(sn.sessionId, sn);
        }
        const byId = new Map();
        for (const r of dbRows) {
          if (hostDir.subagentIds.has(r.sessionId) || hostDir.archivedIds.has(r.sessionId)) continue;
          const sn = snapMap.get(r.sessionId) || null;
          byId.set(r.sessionId, {
            ...r,
            title: readSessionTitle(r.sessionId) || "",
            live: false,
            stateKind: sn ? "snapshot" : "unsampled",
            sampledAt: sn ? sn.sampledAt : null,
            liveInfo: null,
          });
        }
        // 合入宿主已知但尚未写入 SQLite 的冷主会话（与侧边栏对齐）
        for (const [id, rec] of hostDir.mainById.entries()) {
          if (byId.has(id)) continue;
          const sn = snapMap.get(id) || null;
          if (rec && rec.blank && !sn) continue;
          const createdTs = rec && rec.header && rec.header.createdAt ? new Date(rec.header.createdAt).getTime() : 0;
          byId.set(id, {
            sessionId: id,
            title: readSessionTitle(id) || "",
            live: false,
            stateKind: sn ? "snapshot" : "unsampled",
            sampledAt: sn ? sn.sampledAt : null,
            liveInfo: null,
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
            lastActivityAt: Math.max(sn ? sn.sampledAt : 0, Number.isFinite(createdTs) ? createdTs : 0),
          });
        }
        const liveList = liveSessionsList(ctx);
        for (const s of liveList) {
          if (!isMainLiveSession(s)) continue;
          const info = inspectLiveSession(s, pressureFn);
          if (!info || !info.sessionId) continue;
          if (hostDir.subagentIds.has(info.sessionId) || hostDir.archivedIds.has(info.sessionId)) continue;
          const prev = byId.get(info.sessionId);
          if (prev) {
            prev.live = true;
            prev.stateKind = "live";
            prev.sampledAt = Date.now();
            prev.liveInfo = info;
            if (!prev.title) prev.title = readSessionTitle(info.sessionId) || "";
          } else {
            if (info.surfaceNodes === 0 && info.pressureTokens === 0) continue;
            byId.set(info.sessionId, {
              sessionId: info.sessionId,
              title: readSessionTitle(info.sessionId) || "",
              live: true,
              stateKind: "live",
              sampledAt: Date.now(),
              liveInfo: info,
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
              lastActivityAt: Date.now(),
            });
          }
        }
        const rankOf = (s) => (s.stateKind === "live" ? 2 : s.stateKind === "snapshot" ? 1 : 0);
        const sessions = [...byId.values()].sort((a, b) => {
          if (rankOf(a) !== rankOf(b)) return rankOf(b) - rankOf(a);
          return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
        });
        const liveIds = sessions.filter((s) => s.live).map((s) => s.sessionId);
        const coldSessions = discoverColdSessions({
          sessionsRoot,
          store,
          liveSessionIds: liveIds,
          readSessionTitle,
          limit: 15,
        });
        return json({
          ok: true,
          engineV2: effectiveV2Switch(bridgeDir, config),
          pluginGate: gateState(bridgeDir),
          sessions,
          coldSessions,
          dbStats: store.stats(),
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 2. GET /api/contextledger/v2/workspace?sessionId=...
  reg({
    path: "/api/resido/v2/workspace",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        let sid = "";
        try { sid = String(new URL(String(request && request.url || ""), "http://local").searchParams.get("sessionId") || "").trim(); } catch {}
        const liveList = liveSessionsList(ctx);
        if (!sid) {
          if (liveList.length) sid = String(liveList[0].id || liveList[0].sessionId || "");
          else {
            const sums = store.listSessionSummaries();
            sid = (sums[0] && sums[0].sessionId) || "";
          }
        }
        const liveSess = sid ? getLiveSession(ctx, sid) : null;
        const liveInfo = liveSess ? inspectLiveSession(liveSess, pressureFn) : null;
        const liveCwd = (liveSess && liveSess.header && liveSess.header.cwd) || (liveSess && liveSess.cwd) || resolveCwdForSid(sid) || undefined;
        const parentSessionId = (liveSess && liveSess.header && (liveSess.header.parentSession || liveSess.header.parentSessionId)) || undefined;
        const mk = mustKeepFn({ sessionId: sid, parentSessionId, cwd: liveCwd, store, resolveSessionCwd: resolveCwdForSid });
        const memories = sid
          ? store.listMemories({ sessionId: sid, projectKey: liveCwd, status: "active", includeShared: true, limit: 200 })
          : store.listMemories({ status: "active", limit: 200 });
        const resolved = sid
          ? store.listMemories({ sessionId: sid, status: "resolved", includeShared: false, limit: 50 })
          : [];
        const latestCheckpoint = sid ? store.getLatestCheckpoint(sid, "applied") : null;
        const recentCheckpoints = sid
          ? store.listCheckpoints({ sessionId: sid, limit: 15 }).filter((c) => c.status === "applied" || c.status === "rolled_back")
          : [];
        const gateObj = gateRef();
        const gateLiveState = gateObj && typeof gateObj.getState === "function" ? gateObj.getState() : null;
        const gateSummary = store.getGateSummary(sid || null);
        const lastGateFromDb = sid ? (store.listGateEvents({ sessionId: sid, limit: 1 })[0] || null) : null;
        const lastGateLive = (gateLiveState && gateLiveState.lastGateCheck
          && (!sid || gateLiveState.lastGateCheck.session === sid))
          ? gateLiveState.lastGateCheck : null;
        const curationLatest = store.listCurationLog({ sessionId: sid || undefined, limit: 1 });
        const canUndo = curationLatest.length > 0;
        let executionState = null;
        try {
          if (liveSess && liveSess.surface) {
            const liveNodes = Array.from(liveSess.surface.nodes || []);
            const liveEventAt = (seq) => { try { return liveSess.eventAt(seq); } catch { return undefined; } };
            const liveDerive = typeof liveSess.deriveEventMessage === "function"
              ? (e) => liveSess.deriveEventMessage(e) : null;
            const prunerCfg = readPrunerConfig(bridgeDir);
            executionState = reduceExecutionState(liveNodes, liveEventAt, {
              deriveMessage: liveDerive,
              toolClassOverrides: prunerCfg && prunerCfg.toolClassOverrides,
            });
          } else if (latestCheckpoint && latestCheckpoint.workingSet) {
            executionState = extractExecutionStateFromWorkingSet(latestCheckpoint.workingSet);
          }
        } catch { executionState = null; }
        const rendered = renderWorkingSet({
          mustKeep: mk,
          memories,
          executionState: (executionState && executionState.shouldRender) ? executionState : null,
        });
        const lastCkAt = latestCheckpoint ? latestCheckpoint.createdAt : 0;
        const surfaceCp = liveSess ? inspectSurfaceCheckpoint(liveSess) : { hasCheckpoint: false };
        const latestCurationAt = curationLatest[0] ? (Number(curationLatest[0].createdAt) || 0) : 0;
        // Iter 14：全操作感知待同步状态（含编辑/删除/已解决/改域/撤销）；仅在已有 Checkpoint 且自动同步未覆盖时亮起兜底重试按钮
        const hasPendingEdits = !!(surfaceCp.hasCheckpoint && (
          latestCurationAt > lastCkAt
          || memories.some((m) => m.userLocked && m.updatedAt > lastCkAt)
        ));
        let liveSyncStatus = { hasCheckpoint: !!surfaceCp.hasCheckpoint, pendingLiveInjectCount: 0, revokedPending: false };
        if (liveSess && sid) {
          try {
            const patchEv = evaluateLiveMemoryPatch({ store, session: liveSess, sessionId: sid });
            liveSyncStatus = {
              hasCheckpoint: !!surfaceCp.hasCheckpoint,
              pendingLiveInjectCount: patchEv.shouldInject ? patchEv.items.length : 0,
              revokedPending: !!(patchEv.shouldInject && patchEv.revoked),
              skipReason: patchEv.skipReason || null,
            };
          } catch { /* fail-soft */ }
        }
        let hostInstructions = null;
        try {
          hostInstructions = (hostInstructionsFn || readHostInstructions)({ session: liveSess, cwd: liveCwd });
        } catch { hostInstructions = null; }

        // 实时计算当前活会话的可折叠区间信噪比（SNR）与冷启触发评估（零 LLM 成本，<1ms）
        let snr = null;
        if (liveSess && liveInfo) {
          try {
            const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
            const nodes = Array.from((liveSess.surface && liveSess.surface.nodes) || []);
            const eventAt = (seq) => { try { return liveSess.eventAt(seq); } catch { return undefined; } };
            const ev = evaluateSnrTrigger({
              nodes,
              eventAt,
              hasPriorCheckpoint: !!latestCheckpoint,
              lastCheckpointAt: lastCkAt,
              pressureTokens: liveInfo.pressureTokens,
              contextWindow: liveInfo.contextWindow,
              cacheHitRatio: liveInfo.cacheHitRatio,
              config: trigCfg,
            });
            const healthBand = classifyContextHealthBand({
              pressureTokens: liveInfo.pressureTokens,
              contextWindow: liveInfo.contextWindow,
              pressureCeiling: trigCfg.pressureRatioCeiling,
              deadzoneSuppressed: !!ev.deadzoneSuppressed,
              kvDeferred: !!ev.kvDeferred,
              shouldTrigger: !!ev.shouldTrigger,
            }).band;
            snr = {
              mode: trigCfg.mode,
              enabled: trigCfg.enabled,
              coldStart: ev.coldStart,
              realTurns: ev.realTurns,
              effectiveKeepTurns: ev.effectiveKeepTurns,
              contractedEarlyTurn: ev.contractedEarlyTurn,
              hasFoldableSpan: ev.hasFoldableSpan,
              shadowRange: ev.shadow ? [ev.shadow.startSeq, ev.shadow.endSeq] : null,
              shouldTrigger: ev.shouldTrigger,
              triggerSource: ev.triggerSource,
              triggerBasis: ev.triggerBasis,
              reason: ev.reason,
              pressureRatio: ev.pressureRatio,
              pressureBasis: liveInfo.pressureBasis || null,
              cacheHitRatio: ev.cacheHitRatio ?? liveInfo.cacheHitRatio ?? null,
              healthBand,
              elasticScale: ev.elasticScale ?? 1,
              deadzoneSuppressed: !!ev.deadzoneSuppressed,
              kvDeferred: !!ev.kvDeferred,
              kvBreakEvenSteps: ev.kvBreakEvenSteps ?? null,
              effectiveThresholds: ev.effectiveThresholds || null,
              metrics: ev.metrics,
              thresholds: ev.thresholds,
            };
          } catch { snr = null; }
        }

        const recallSummary = typeof store.getRecallSummary === "function" ? store.getRecallSummary(sid || null) : null;
        const recentRecalls = typeof store.listRecallEvents === "function"
          ? store.listRecallEvents({ sessionId: sid || undefined, injectedOnly: true, limit: 5 })
          : [];
        const promotionSuggestions = (sid && typeof store.getPromotionSuggestions === "function")
          ? store.getPromotionSuggestions(sid)
          : [];
        const projectConflicts = (typeof store.listProjectConflicts === "function")
          ? store.listProjectConflicts({
              projectKey: liveCwd || (sid ? store.getSessionProjectKey(sid) : null) || undefined,
              sessionId: sid || undefined,
              limit: 10,
            })
          : [];

        // Phase 3：为携带 supersedesId 的活跃记忆附带被替代旧版摘要（零额外 N+1 HTTP 请求）
        const enrichedMemories = (memories || []).map((m) => {
          if (!m || !m.supersedesId) return m;
          const prevMem = store.getMemory(m.supersedesId);
          return prevMem
            ? { ...m, supersededPreview: String(prevMem.content || "").slice(0, 120) }
            : m;
        });

        return json({
          ok: true,
          sessionId: sid,
          title: sid ? (readSessionTitle(sid) || "") : "",
          live: !!liveInfo,
          liveInfo,
          snr,
          recallSummary,
          recentRecalls,
          promotionSuggestions,
          projectConflicts,
          hostInstructions,
          liveSyncStatus,
          mustKeep: mk,
          executionState,
          memories: enrichedMemories,
          resolved,
          latestCheckpoint,
          recentCheckpoints,
          renderedWorkingSet: rendered,
          hasPendingEdits,
          canUndo,
          gate: {
            mode: readGateModeFile(bridgeDir),
            summary: gateSummary,
            lastCheck: lastGateLive || (lastGateFromDb && {
              ts: new Date(lastGateFromDb.createdAt).toISOString(),
              session: lastGateFromDb.sessionId,
              verdict: lastGateFromDb.verdict,
              reasons: lastGateFromDb.reasons,
              criteria: lastGateFromDb.criteria,
              readings: lastGateFromDb.readings,
              checkMs: lastGateFromDb.checkMs,
            }) || null,
          },
          dbStats: store.stats(),
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 3. POST /api/contextledger/v2/memories — 新增人工记忆/硬约束（Iter 14：自动补写 projectKey + 双通道保存即生效）
  reg({
    path: "/api/resido/v2/memories",
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const body = await request.json();
        const content = String((body && body.content) || "").trim();
        if (!content) return json({ ok: false, error: "记忆内容不能为空" }, 400);
        const slot = VALID_SLOTS.has(body && body.slot) ? body.slot : "constraint";
        const scope = VALID_SCOPES.has(body && body.scope) ? body.scope : "session";
        const sessionId = String((body && body.sessionId) || (scope === "session" ? "unknown" : scope));
        const userLocked = body && body.userLocked !== undefined ? !!body.userLocked : true;
        const resolvedCwd = (body && (body.projectKey || body.cwd)) || resolveCwdForSid(sessionId);
        const projectKey = normalizeProjectKey(resolvedCwd);
        const memory = store.createMemory({
          sessionId, slot, scope, projectKey, content, userLocked, origin: "user",
          sourceSeqs: Array.isArray(body && body.sourceSeqs) ? body.sourceSeqs : [],
        });
        const sync = await syncCurationToLiveSessions({
          primarySessionId: sessionId,
          scopes: [scope],
          projectKeys: [projectKey],
        });
        cockpitCache.clear();
        return json({ ok: true, memory, sync });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    },
  });

  // 4. POST /api/contextledger/v2/memories/act — 编辑/锁定/已解决/删除/恢复/改域（Iter 14：自动补写 projectKey + 双通道保存即生效）
  reg({
    path: "/api/resido/v2/memories/act",
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const body = await request.json();
        const id = String((body && body.id) || "").trim();
        const action = String((body && body.action) || "").trim();
        if (!id) return json({ ok: false, error: "id 必填" }, 400);
        const prev = store.getMemory(id);
        const reqSid = String((body && body.sessionId) || (prev && prev.sessionId) || "").trim();
        if (action === "lineage") {
          const lineage = typeof store.getMemoryLineage === "function" ? store.getMemoryLineage(id) : null;
          if (!lineage) return json({ ok: false, error: "记忆条目不存在: " + id }, 404);
          return json({ ok: true, lineage });
        }
        if (action === "supersede") {
          const nextContent = String((body && body.content) || "").trim();
          if (!nextContent) return json({ ok: false, error: "替代记忆内容不能为空" }, 400);
          const pk = normalizeProjectKey((body && (body.projectKey || body.cwd)) || (prev && prev.projectKey) || resolveCwdForSid(reqSid));
          const res = store.supersedeMemory(id, {
            content: nextContent,
            slot: VALID_SLOTS.has(body && body.slot) ? body.slot : undefined,
            scope: VALID_SCOPES.has(body && body.scope) ? body.scope : undefined,
            tags: Array.isArray(body && body.tags) ? body.tags : undefined,
            sessionId: reqSid || (prev && prev.sessionId) || undefined,
            projectKey: pk,
            origin: "user",
          });
          const sync = await syncCurationToLiveSessions({
            primarySessionId: reqSid || (res.created && res.created.sessionId) || "",
            scopes: [prev && prev.scope, res.created && res.created.scope].filter(Boolean),
            projectKeys: [prev && prev.projectKey, res.created && res.created.projectKey].filter(Boolean),
          });
          cockpitCache.clear();
          return json({ ok: true, memory: res.created, superseded: res.superseded, sync });
        }
        let patch = {};
        if (action === "edit") {
          patch = { content: body.content, slot: body.slot, scope: body.scope };
        } else if (action === "lock") {
          patch = { userLocked: true };
        } else if (action === "unlock") {
          patch = { userLocked: false };
        } else if (action === "unprotect") {
          patch = { autoProtected: false };
        } else if (action === "resolve") {
          patch = { status: "resolved" };
        } else if (action === "delete") {
          patch = { status: "deleted" };
        } else if (action === "restore") {
          patch = { status: "active" };
        } else if (action === "scope") {
          if (!VALID_SCOPES.has(body && body.scope)) return json({ ok: false, error: "scope 非法" }, 400);
          patch = { scope: body.scope };
        } else {
          return json({ ok: false, error: "不支持的操作: " + action }, 400);
        }
        const targetScope = (patch.scope && VALID_SCOPES.has(patch.scope)) ? patch.scope : (prev && prev.scope);
        if (targetScope === "project" && !(prev && prev.projectKey)) {
          const pk = normalizeProjectKey((body && (body.projectKey || body.cwd)) || resolveCwdForSid(reqSid) || resolveCwdForSid(prev && prev.sessionId));
          if (pk) patch.projectKey = pk;
        }
        const memory = store.updateMemory(id, patch);
        const sync = await syncCurationToLiveSessions({
          primarySessionId: reqSid || (memory && memory.sessionId) || "",
          scopes: [prev && prev.scope, memory && memory.scope].filter(Boolean),
          projectKeys: [prev && prev.projectKey, memory && memory.projectKey].filter(Boolean),
        });
        cockpitCache.clear();
        return json({ ok: true, memory, sync });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    },
  });

  // 5. POST /api/contextledger/v2/memories/undo — 原子撤销（Iter 14：撤销后同样自动同步活会话）
  reg({
    path: "/api/resido/v2/memories/undo",
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        let body = {};
        try { body = await request.json(); } catch {}
        const sid = body && body.sessionId ? String(body.sessionId) : null;
        const res = store.undoLastCuration(sid);
        if (res && res.ok) {
          const u = res.undone || {};
          const scopes = [u.before && u.before.scope, u.after && u.after.scope].filter(Boolean);
          const pks = [u.before && u.before.projectKey, u.after && u.after.projectKey].filter(Boolean);
          const sync = await syncCurationToLiveSessions({
            primarySessionId: sid || u.sessionId || "",
            scopes,
            projectKeys: pks,
          });
          cockpitCache.clear();
          return json({ ...res, sync });
        }
        return json(res);
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    },
  });

  // 6. GET /api/contextledger/v2/source?sessionId=...&seqs=1,2,3 — 原文溯源（O(1) 内存读取）
  reg({
    path: "/api/resido/v2/source",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        const u = new URL(String((request && request.url) || ""), "http://local");
        const sid = String(u.searchParams.get("sessionId") || "").trim();
        const rawSeqs = String(u.searchParams.get("seqs") || "").trim();
        const seqs = rawSeqs
          ? rawSeqs.split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x)).slice(0, 30)
          : [];
        const sess = getLiveSession(ctx, sid);
        if (!sess) {
          return json({ ok: true, live: false, items: [], note: "该会话当前未在内存中打开，打开该会话后即可直接查看原文片段。" });
        }
        const items = [];
        for (const seq of seqs) {
          let ev;
          try { ev = sess.eventAt(seq); } catch { ev = null; }
          if (!ev) continue;
          const role = ev.type === "user/message" ? "user"
            : ev.type === "assistant/message" ? "assistant"
            : ev.type === "tool/result" ? "tool" : ev.type;
          const txt = eventText(ev);
          items.push({
            seq,
            role,
            time: ev.time || null,
            text: txt.length > 2000 ? txt.slice(0, 1999) + "…" : txt,
            tokens: estimateWorksetTokens(txt),
          });
        }
        return json({ ok: true, live: true, items });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 7. GET /api/contextledger/v2/timeline?sessionId=...&type=all|checkpoint|gate|curation|recall&limit=60&sinceMs=&untilMs=&beforeTs=&hideNoise=1&onlyAnomaly=1&q=
  reg({
    path: "/api/resido/v2/timeline",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        const u = new URL(String((request && request.url) || ""), "http://local");
        const sid = String(u.searchParams.get("sessionId") || "").trim() || undefined;
        const strictSession = u.searchParams.get("strictSession") === "1" || u.searchParams.get("strictSession") === "true";
        if (strictSession && !sid) {
          return json({
            ok: true,
            events: [],
            hasMore: false,
            nextBeforeTs: null,
            nextBeforeKeys: [],
            maintenance: null,
          });
        }
        const typ = String(u.searchParams.get("type") || "all").trim();
        const lim = Math.max(1, Math.min(200, Number(u.searchParams.get("limit")) || 60));
        const sinceMs = Number(u.searchParams.get("sinceMs")) || 0;
        const untilMs = Number(u.searchParams.get("untilMs")) || 0;
        const beforeTs = Number(u.searchParams.get("beforeTs")) || 0;
        const beforeKeysRaw = String(u.searchParams.get("beforeKeys") || "").trim();
        const beforeKeysSet = beforeKeysRaw ? new Set(beforeKeysRaw.split(",").filter(Boolean)) : null;
        const hideNoise = u.searchParams.get("hideNoise") === "1" || u.searchParams.get("hideNoise") === "true";
        const onlyAnomaly = u.searchParams.get("onlyAnomaly") === "1" || u.searchParams.get("onlyAnomaly") === "true";
        const q = String(u.searchParams.get("q") || "").trim().toLowerCase();

        const priorSameCount = beforeKeysSet ? beforeKeysSet.size : 0;
        const fetchLim = Math.min(200, Math.max(q ? Math.max(lim * 2, 120) : lim + 16, lim + 16 + priorSameCount));
        const common = {
          sessionId: sid,
          limit: fetchLim,
          sinceMs: sinceMs > 0 ? sinceMs : undefined,
          untilMs: untilMs > 0 ? untilMs : undefined,
          beforeTs: beforeTs > 0 ? beforeTs : undefined,
          beforeTsInclusive: !!(beforeTs > 0 && beforeKeysSet && beforeKeysSet.size > 0),
        };
        const titleCache = new Map();
        const titleOf = (id) => {
          if (!id) return "";
          if (titleCache.has(id)) return titleCache.get(id);
          const t = readSessionTitle(id) || "";
          titleCache.set(id, t);
          return t;
        };

        const feed = [];
        if (typ === "all" || typ === "checkpoint") {
          for (const c of store.listCheckpoints({ ...common, hideNoise, onlyAnomaly })) {
            feed.push({ kind: "checkpoint", ts: c.createdAt, sessionId: c.sessionId, sessionTitle: titleOf(c.sessionId), data: c });
          }
        }
        if (typ === "all" || typ === "gate") {
          for (const g of store.listGateEvents({ ...common, hideNoise, onlyAnomaly })) {
            feed.push({ kind: "gate", ts: g.createdAt, sessionId: g.sessionId, sessionTitle: titleOf(g.sessionId), data: g });
          }
        }
        if (!onlyAnomaly && (typ === "all" || typ === "curation")) {
          for (const ulog of store.listCurationLog(common)) {
            feed.push({ kind: "curation", ts: ulog.createdAt, sessionId: ulog.sessionId, sessionTitle: titleOf(ulog.sessionId), data: ulog });
          }
        }
        if (!onlyAnomaly && (typ === "all" || typ === "recall") && typeof store.listRecallEvents === "function") {
          for (const rc of store.listRecallEvents({ ...common, injectedOnly: true })) {
            feed.push({ kind: "recall", ts: rc.createdAt, sessionId: rc.sessionId, sessionTitle: titleOf(rc.sessionId), data: rc });
          }
        }

        const scopedFeed = sid
          ? feed.filter((ev) => ev && String(ev.sessionId || "").trim() === sid)
          : feed;

        const filtered = q ? scopedFeed.filter((ev) => {
          const d = ev.data || {};
          const hay = [
            ev.sessionId, ev.sessionTitle, ev.kind,
            d.triggerSource, d.triggerBasis, d.distillMode, d.model, d.skipReason,
            d.cue, d.verdict, Array.isArray(d.reasons) ? d.reasons.join(" ") : "",
            d.op, d.after && d.after.content, d.before && d.before.content,
            Array.isArray(d.items) ? d.items.map((x) => x && x.content).join(" ") : "",
          ].filter(Boolean).join(" ").toLowerCase();
          return hay.includes(q);
        }) : scopedFeed;

        const evKeyOf = (ev) => `${ev.kind}:${(ev.data && ev.data.id) ?? ""}`;
        const afterCursor = (beforeTs > 0 && beforeKeysSet && beforeKeysSet.size > 0)
          ? filtered.filter((ev) => (ev.ts || 0) < beforeTs || !beforeKeysSet.has(evKeyOf(ev)))
          : filtered;

        afterCursor.sort((a, b) => {
          const dt = (b.ts || 0) - (a.ts || 0);
          if (dt !== 0) return dt;
          const ka = String(a.kind || "");
          const kb = String(b.kind || "");
          if (ka !== kb) return ka < kb ? -1 : 1;
          const ia = String((a.data && a.data.id) || "");
          const ib = String((b.data && b.data.id) || "");
          return ia < ib ? 1 : ia > ib ? -1 : 0;
        });
        const hasMore = afterCursor.length > lim;
        const page = afterCursor.slice(0, lim);
        const nextBeforeTs = hasMore && page.length ? page[page.length - 1].ts : null;
        const curSameKeys = nextBeforeTs != null
          ? page.filter((ev) => ev.ts === nextBeforeTs).map(evKeyOf)
          : [];
        const nextBeforeKeys = nextBeforeTs != null
          ? (nextBeforeTs === beforeTs && beforeKeysSet
              ? Array.from(new Set([...beforeKeysSet, ...curSameKeys]))
              : curSameKeys)
          : [];
        return json({
          ok: true,
          events: page,
          hasMore,
          nextBeforeTs,
          nextBeforeKeys,
          maintenance: typeof store.previewMaintenance === "function" ? store.previewMaintenance() : null,
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 7b. GET /api/resido/v2/savings?sessionId=...&limit=30&beforeTs=&beforeId= — 单会话全周期多轮节约账单游标分页
  reg({
    path: "/api/resido/v2/savings",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        const u = new URL(String((request && request.url) || ""), "http://local");
        const sid = String(u.searchParams.get("sessionId") || "").trim();
        const lim = Math.max(1, Math.min(200, Number(u.searchParams.get("limit")) || 30));
        const beforeTs = Number(u.searchParams.get("beforeTs")) || 0;
        const beforeId = String(u.searchParams.get("beforeId") || "").trim();
        if (!sid || typeof store.listSessionSavingsEvents !== "function") {
          return json({ ok: true, events: [], hasMore: false, nextBeforeTs: null, nextBeforeId: "" });
        }
        const res = store.listSessionSavingsEvents({
          sessionId: sid,
          limit: lim,
          beforeTs,
          beforeId,
          now: Date.now(),
        });
        return json({
          ok: true,
          sessionId: sid,
          events: res.events || [],
          hasMore: !!res.hasMore,
          nextBeforeTs: res.nextBeforeTs ?? null,
          nextBeforeId: res.nextBeforeId || "",
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 8. POST /api/contextledger/v2/actions — distill-now / apply-memories / rollback / prune / prune-noise
  reg({
    path: "/api/resido/v2/actions",
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const body = await request.json();
        const action = String((body && body.action) || "").trim();
        const dist = distillerRef();
        if (action === "distill-now" || action === "apply-memories") {
          const sid = String((body && body.sessionId) || "").trim();
          const sess = getLiveSession(ctx, sid);
          if (!sess) return json({ ok: false, error: "该会话当前未在内存中打开，无法直接写入上下文" }, 400);
          if (!dist || typeof dist.manualRefresh !== "function") {
            return json({ ok: false, error: "换页器未就绪" }, 503);
          }
          const r = await dist.manualRefresh(sess, { mode: action === "apply-memories" ? "apply-memories" : "distill" });
          cockpitCache.clear();
          return json({ ok: !!r.applied, ...r });
        }
        if (action === "rollback") {
          const cpId = String((body && body.checkpointId) || "").trim();
          if (!cpId) return json({ ok: false, error: "checkpointId 必填" }, 400);
          if (!dist || typeof dist.rollbackCheckpoint !== "function") {
            return json({ ok: false, error: "回滚器未就绪" }, 503);
          }
          const cp = store.getCheckpoint(cpId);
          const isLive = !!(cp && getLiveSession(ctx, cp.sessionId));
          const res = dist.rollbackCheckpoint(cpId, {
            isLiveSession: isLive,
            force: !!(body && body.force),
            memoriesOnly: !!(body && body.memoriesOnly),
          });
          cockpitCache.clear();
          return json(res, res && res.code === "session-live" ? 409 : 200);
        }
        if (action === "prune") {
          store.pruneRetention();
          cockpitCache.clear();
          return json({
            ok: true,
            maintenance: typeof store.previewMaintenance === "function" ? store.previewMaintenance() : null,
            dbStats: store.stats(),
          });
        }
        if (action === "prune-noise") {
          const res = typeof store.pruneNoiseLogs === "function" ? store.pruneNoiseLogs() : { totalDeleted: 0 };
          cockpitCache.clear();
          return json({
            ok: true,
            ...res,
            maintenance: typeof store.previewMaintenance === "function" ? store.previewMaintenance() : null,
            dbStats: store.stats(),
          });
        }
        if (action === "prune-snapshots") {
          const res = pruneSnapshotsNative(bridgeDir);
          cockpitCache.clear();
          return json({
            ok: true,
            ...res,
            snapshotsSummary: inspectSnapshotsUsage(bridgeDir),
          });
        }
        if (action === "adopt-cold") {
          const sid = String((body && body.sessionId) || "").trim();
          let filePath = String((body && body.filePath) || "").trim();
          const allowedRootRaw = sessionsRoot || defaultSessionsRoot();
          const canonicalPath = (p) => {
            const abs = path.resolve(String(p || ""));
            try { return fs.realpathSync(abs); } catch {}
            const parent = path.dirname(abs);
            if (parent === abs) return abs;
            return path.join(canonicalPath(parent), path.basename(abs));
          };
          const allowedRoot = canonicalPath(allowedRootRaw);
          if (!filePath && sid) {
            const cands = discoverColdSessions({ sessionsRoot, store: null, limit: 200 });
            const hit = cands.find((c) => c.sessionId === sid);
            if (hit) filePath = hit.filePath;
          }
          if (!filePath) {
            return json({ ok: false, error: "未找到指定的历史会话文件: " + (sid || "(空)") }, 404);
          }
          // 路径围栏（先于存在性探测执行，且对不存在路径递归规范化祖先软链，杜绝跨目录探测与 macOS /var→/private/var 误判）
          const resolvedFile = canonicalPath(filePath);
          if (!resolvedFile.startsWith(allowedRoot + path.sep)) {
            return json({ ok: false, error: "会话文件路径越界，拒绝读取" }, 403);
          }
          if (!fs.existsSync(resolvedFile)) {
            return json({ ok: false, error: "未找到指定的历史会话文件: " + (sid || filePath) }, 404);
          }
          const llm = ctx && (ctx.llm ?? (typeof ctx.get === "function" && ctx.get("llm")));
          const res = await adoptColdSessionFile({
            filePath: resolvedFile,
            sessionId: sid || undefined,
            store,
            llm,
            bridgeDir,
            config,
            promoteProject: body && body.promoteProject !== undefined ? !!body.promoteProject : true,
            dryRun: !!(body && body.dryRun),
          });
          cockpitCache.clear();
          return json({
            ...res,
            dbStats: store.stats(),
          });
        }
        return json({ ok: false, error: "不支持的动作: " + action }, 400);
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 9. GET/POST /api/contextledger/v2/settings — 统一策略与模型配置
  reg({
    path: "/api/resido/v2/settings",
    methods: ["GET", "HEAD", "POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const m = (request && request.method) || "GET";
        const root = resolveDataRoot(bridgeDir);
        const llm = ctx && (ctx.llm ?? (typeof ctx.get === "function" && ctx.get("llm")));
        if (m === "GET" || m === "HEAD") {
          const avail = await listAvailableModels(llm);
          return json({
            ok: true,
            pluginGate: gateState(bridgeDir),
            engineV2: effectiveV2Switch(bridgeDir, config),
            gateMode: readGateModeFile(bridgeDir),
            trigger: readTriggerConfig(bridgeDir, { defaultMode: "snr" }),
            recall: readRecallConfig(bridgeDir),
            pruner: readPrunerConfig(bridgeDir),
            storage: readStorageConfig(bridgeDir),
            snapshotsSummary: inspectSnapshotsUsage(bridgeDir),
            cadence: readCadenceConfig(bridgeDir),
            llmDistill: readLlmDistillConfig(bridgeDir, config),
            // 单一真源元数据：后端下发全部默认值与合法钳制边界，消灭前端双写漂移
            defaults: {
              gateMode: "act",
              observeMode: "global",
              trigger: DEFAULT_SNR_CONFIG,
              recall: DEFAULT_RECALL_CONFIG,
              pruner: DEFAULT_PRUNER_CONFIG,
              storage: DEFAULT_STORAGE_CONFIG,
              llmDistill: DEFAULT_LLM_DISTILL_CONFIG,
            },
            bounds: {
              cadTurns: [1, 50],
              snrPct: [5, 90],
              minNoise: [500, 100000],
              coldNoise: [500, 100000],
              maxFold: [2000, 200000],
              capPct: [15, 85],
              stormNoise: [3000, 150000],
              minGapSec: [0, 3600],
              keepRecentTurns: [1, 6],
              tailTokenBudget: [0, 150000],
              maxShadowImages: [1, 32],
              llmTimeout: [5, 120],
              llmMaxTok: [400, 4096],
              pruneKeep: [1, 16],
              pruneNoise: [2000, 80000],
              pruneThresh: [400, 15000],
              waterlineBulkPct: [15, 70],
              waterlineHighPct: [25, 85],
              imgKeepRecent: [0, 16],
              imgMinTokens: [500, 50000],
              imgMinCount: [1, 32],
              recMaxItems: [1, 10],
              recMaxTok: [100, 2000],
              recMinScore: [10, 90],
              tailMaxMb: [4, 512],
              tailMaxPerSess: [1, 20],
              auditMaxMb: [1, 20],
            },
            models: avail.models || [],
            llmAvailable: !!(llm && (typeof llm.stream === "function" || typeof llm.prepareCall === "function")),
            observeMode: observeMode(bridgeDir),
            sessionRules: readSessionsAllowFile(bridgeDir),
            dbStats: store.stats(),
          });
        }
        const body = await request.json();
        fs.mkdirSync(root, { recursive: true });
        if (body.gateMode === "off" || body.gateMode === "check" || body.gateMode === "act") {
          fs.writeFileSync(path.join(root, "gate_switch"), body.gateMode + "\n");
        }
        // Phase 2：v2 SQLite 为唯一生产引擎，不再允许在线写 engine_v2_switch 制造半 v1/半 v2 脑裂
        if (body.trigger && typeof body.trigger === "object") {
          const nextTrig = writeTriggerConfig(bridgeDir, body.trigger);
          if (body.trigger.enabled !== undefined) {
            fs.writeFileSync(path.join(root, "distill_switch"), (nextTrig.enabled ? "on" : "off") + "\n");
          }
        } else if (body.cadence && typeof body.cadence === "object") {
          const cur = readCadenceConfig(bridgeDir);
          const next = {
            enabled: body.cadence.enabled !== undefined ? !!body.cadence.enabled : cur.enabled,
            turns: Number.isInteger(Number(body.cadence.turns)) && Number(body.cadence.turns) >= 1 && Number(body.cadence.turns) <= 50
              ? Number(body.cadence.turns) : cur.turns,
          };
          writeTriggerConfig(bridgeDir, next);
          if (body.cadence.enabled !== undefined) {
            fs.writeFileSync(path.join(root, "distill_switch"), (next.enabled ? "on" : "off") + "\n");
          }
        }
        if (body.recall && typeof body.recall === "object") {
          writeRecallConfig(bridgeDir, body.recall);
        }
        if (body.pruner && typeof body.pruner === "object") {
          writePrunerConfig(bridgeDir, body.pruner);
        }
        if (body.storage && typeof body.storage === "object") {
          writeStorageConfig(bridgeDir, body.storage);
        }
        if (body.llmDistill && typeof body.llmDistill === "object") {
          writeLlmDistillConfig(bridgeDir, body.llmDistill);
        }
        if (body.observeMode === "global" || body.observeMode === "allowlist") {
          fs.writeFileSync(path.join(root, "observe.json"), JSON.stringify({ mode: body.observeMode }, null, 2) + "\n");
        }
        if (body.sessionToggle && body.sessionToggle.id) {
          const cur = readSessionsAllowFile(bridgeDir);
          const id = String(body.sessionToggle.id).trim();
          const act = String(body.sessionToggle.action || "");
          if (id && id !== "__proto__" && id !== "constructor" && id !== "prototype") {
            if (act === "on" || act === "off") cur.sessions[id] = act;
            else if (act === "clear") delete cur.sessions[id];
            writeSessionsAllowFile(bridgeDir, cur);
          }
        }
        cockpitCache.clear();
        return json({
          ok: true,
          engineV2: effectiveV2Switch(bridgeDir, config),
          gateMode: readGateModeFile(bridgeDir),
          trigger: readTriggerConfig(bridgeDir, { defaultMode: "snr" }),
          recall: readRecallConfig(bridgeDir),
          pruner: readPrunerConfig(bridgeDir),
          storage: readStorageConfig(bridgeDir),
          snapshotsSummary: inspectSnapshotsUsage(bridgeDir),
          cadence: readCadenceConfig(bridgeDir),
          llmDistill: readLlmDistillConfig(bridgeDir, config),
          observeMode: observeMode(bridgeDir),
          sessionRules: readSessionsAllowFile(bridgeDir),
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    },
  });

  // 10. GET /api/contextledger/v2/cockpit?range=24h|7d|30d|all&sessionId=&fresh=1
  reg({
    path: "/api/resido/v2/cockpit",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const t0 = performance.now();
        const u = new URL(String((request && request.url) || ""), "http://local");
        const rawRange = String(u.searchParams.get("range") || "24h").trim();
        const range = (rawRange === "24h" || rawRange === "7d" || rawRange === "30d" || rawRange === "all")
          ? rawRange : "24h";
        const granularity = String(u.searchParams.get("granularity") || "").trim().toLowerCase();
        const sid = String(u.searchParams.get("sessionId") || "").trim() || null;
        const fresh = u.searchParams.get("fresh") === "1";
        const cacheKey = `${range}\u0000${granularity}\u0000${sid || ""}`;
        const now = Date.now();
        if (!fresh) {
          const hit = cockpitCache.get(cacheKey);
          if (hit && (now - hit.ts) < 2000) {
            return new Response(hit.text, { status: 200, headers: { "content-type": "application/json" } });
          }
        }

        const hostDir = await queryHostSessions();
        const analytics = store.getCockpitAnalytics({ range, granularity, sessionId: sid, now });
        const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
        const prunerCfg = readPrunerConfig(bridgeDir);
        const recallCfg = readRecallConfig(bridgeDir);
        const gateMode = readGateModeFile(bridgeDir);

        // 读取 SQLite 持久化会话快照（确保 DSH 重启后未加载会话仍保留最后实测压力/SNR，绝不归零）
        const snapMap = new Map();
        if (typeof store.listSessionSnapshots === "function") {
          for (const sn of store.listSessionSnapshots(300)) snapMap.set(sn.sessionId, sn);
        }

        const blankSessionRow = (id, extra = {}) => ({
          sessionId: id,
          title: readSessionTitle(id) || "",
          live: false,
          stateKind: "unsampled",
          sampledAt: null,
          savedPageTokens: 0,
          savedPruneTokens: 0,
          totalSavedTokens: 0,
          avgCompressRatio: null,
          appliedPages: 0,
          prunePasses: 0,
          rolledBack: 0,
          skipped: 0,
          lastModel: null,
          lastCheckpointAt: 0,
          gateChecks: 0,
          gateOptimal: 0,
          gateSuboptimal: 0,
          gateTimeouts: 0,
          gatePassRate: null,
          gateAvgMs: 0,
          recallChecks: 0,
          recallCandidates: 0,
          recallInjected: 0,
          recallCited: 0,
          recallCiteRate: null,
          recallAvgTok: 0,
          activeMemories: 0,
          lockedMemories: 0,
          lastActivityAt: 0,
          model: null,
          turns: null,
          contextWindow: DEFAULT_CONTEXT_WINDOW,
          pressureTokens: null,
          pressureRatio: null,
          snr: null,
          shouldTrigger: false,
          snrReason: null,
          noiseBreakdown: null,
          ...extra,
        });

        // 1) 先合入 SQLite 时间窗内有治理记录的会话（剔除 subagent 与已归档）
        const byId = new Map();
        for (const r of analytics.bySession || []) {
          if (hostDir.subagentIds.has(r.sessionId) || hostDir.archivedIds.has(r.sessionId)) continue;
          byId.set(r.sessionId, blankSessionRow(r.sessionId, {
            ...r,
            title: readSessionTitle(r.sessionId) || "",
            model: r.lastModel || null,
          }));
        }

        // 2) 合入宿主全量主会话目录（与 DSH 左侧边栏主会话对齐；排除 blank 且无快照/历史的空草稿）
        for (const [id, rec] of hostDir.mainById.entries()) {
          if (byId.has(id)) continue;
          const sn = snapMap.get(id) || null;
          if (rec && rec.blank && !sn) continue;
          const createdTs = rec && rec.header && rec.header.createdAt ? new Date(rec.header.createdAt).getTime() : 0;
          byId.set(id, blankSessionRow(id, {
            lastActivityAt: Math.max(sn ? sn.sampledAt : 0, Number.isFinite(createdTs) ? createdTs : 0),
          }));
        }

        // 3) 若某会话有历史持久化快照但不在上述集合（且未被标为 subagent/archived），也合入以便重启无缝延续
        for (const [id, sn] of snapMap.entries()) {
          if (byId.has(id) || hostDir.subagentIds.has(id) || hostDir.archivedIds.has(id)) continue;
          if (hostDir.available && !hostDir.mainById.has(id)) continue;
          byId.set(id, blankSessionRow(id, { lastActivityAt: sn.sampledAt || 0 }));
        }

        // 4) 对尚未在内存加载的会话回填 SQLite 持久化快照（stateKind = "snapshot"）
        for (const row of byId.values()) {
          const sn = snapMap.get(row.sessionId);
          if (!sn) continue;
          row.stateKind = "snapshot";
          row.sampledAt = sn.sampledAt || null;
          row.model = row.model || sn.model || null;
          row.turns = sn.turns;
          row.contextWindow = sn.contextWindow || DEFAULT_CONTEXT_WINDOW;
          row.pressureTokens = sn.pressureTokens;
          row.pressureRatio = sn.pressureRatio;
          row.healthBand = classifyContextHealthBand({
            pressureTokens: sn.pressureTokens,
            contextWindow: sn.contextWindow || DEFAULT_CONTEXT_WINDOW,
            pressureCeiling: trigCfg.pressureRatioCeiling,
            deadzoneSuppressed: sn.snrReason === "low-pressure-deadzone",
            kvDeferred: sn.snrReason === "kv-roi-deferred",
            shouldTrigger: !!sn.shouldTrigger,
          }).band;
          row.snr = sn.snr;
          row.shouldTrigger = !!sn.shouldTrigger;
          row.snrReason = sn.snrReason || null;
          row.noiseBreakdown = sn.noiseBreakdown || null;
          row.lastActivityAt = Math.max(row.lastActivityAt || 0, sn.sampledAt || 0);
        }

        // 5) 合并内存中实时加载的主会话（最高优先级，并顺手刷新 SQLite session_snapshots）
        const liveList = liveSessionsList(ctx);
        for (const s of liveList) {
          if (!isMainLiveSession(s)) continue;
          const sidLive = String((s && (s.id || s.sessionId)) || "");
          if (!sidLive || hostDir.subagentIds.has(sidLive) || hostDir.archivedIds.has(sidLive)) continue;
          const captured = captureSessionSnapshot(s, { store, bridgeDir, pressureFn, trigCfg });
          if (!captured) continue;
          const { snap } = captured;
          const livePatch = {
            title: readSessionTitle(snap.sessionId) || "",
            live: true,
            stateKind: "live",
            sampledAt: snap.sampledAt,
            model: snap.model || null,
            turns: snap.turns,
            contextWindow: snap.contextWindow,
            pressureTokens: snap.pressureTokens,
            pressureRatio: snap.pressureRatio,
            pressureBasis: snap.pressureBasis || null,
            cacheHitRatio: snap.cacheHitRatio ?? null,
            healthBand: snap.healthBand || null,
            snr: snap.snr,
            shouldTrigger: snap.shouldTrigger,
            snrReason: snap.snrReason,
            noiseBreakdown: snap.noiseBreakdown,
          };

          const prev = byId.get(snap.sessionId);
          if (prev) {
            Object.assign(prev, livePatch, {
              title: livePatch.title || prev.title,
              model: livePatch.model || prev.model,
              lastActivityAt: Math.max(prev.lastActivityAt || 0, now),
            });
          } else {
            byId.set(snap.sessionId, blankSessionRow(snap.sessionId, {
              ...livePatch,
              lastModel: livePatch.model,
              lastActivityAt: now,
            }));
          }
        }

        const stateRank = (s) => (s.stateKind === "live" ? 2 : s.stateKind === "snapshot" ? 1 : 0);
        const allSessions = [...byId.values()].sort((a, b) => {
          if (stateRank(a) !== stateRank(b)) return stateRank(b) - stateRank(a);
          return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
        });
        const scopedSessions = sid ? allSessions.filter((s) => s.sessionId === sid) : allSessions;
        const liveScoped = scopedSessions.filter((s) => s.stateKind === "live");
        const snapScoped = scopedSessions.filter((s) => s.stateKind === "snapshot");
        const unsampledScoped = scopedSessions.filter((s) => s.stateKind === "unsampled");
        const observedScoped = scopedSessions.filter((s) => s.stateKind === "live" || s.stateKind === "snapshot");
        const maxPressureRatio = observedScoped.reduce((m, s) => Math.max(m, Number(s.pressureRatio) || 0), 0);
        const isDeferredQuiet = (r) => r === "low-pressure-deadzone" || r === "kv-roi-deferred";
        const warnCount = observedScoped.filter((s) =>
          (Number(s.pressureRatio) || 0) >= (trigCfg.pressureRatioCeiling || DEFAULT_SNR_CONFIG.pressureRatioCeiling)
          || !!s.shouldTrigger
          || (s.stateKind !== "live" && s.snr != null && s.snr < (trigCfg.snrThreshold || DEFAULT_SNR_CONFIG.snrThreshold) && !isDeferredQuiet(s.snrReason))
        ).length;

        const apiLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
        const payload = {
          ok: true,
          range,
          sessionId: sid,
          generatedAt: now,
          apiLatencyMs,
          retentionNote: (range === "30d" || range === "all") ? `守门/召回日志滚动保留 ${DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays} 天` : null,
          engineStatus: {
            pluginGate: gateState(bridgeDir),
            engineV2: effectiveV2Switch(bridgeDir, config),
            gateMode,
            triggerEnabled: !!trigCfg.enabled,
            triggerMode: trigCfg.mode,
            snrThreshold: trigCfg.snrThreshold,
            pressureCeiling: trigCfg.pressureRatioCeiling,
            hardCeiling: OFFICIAL_HARD_CEILING,
            defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
            retentionDays: DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays,
            prunerEnabled: !!prunerCfg.enabled,
            imageOffloadEnabled: !!prunerCfg.imageOffloadEnabled,
            rollbackMode: readStorageConfig(bridgeDir).rollbackMode,
            recallEnabled: !!recallCfg.enabled,
            recallMaxTokens: recallCfg.maxTokens,
          },
          liveSummary: {
            liveCount: liveScoped.length,
            snapCount: snapScoped.length,
            unsampledCount: unsampledScoped.length,
            observedCount: observedScoped.length,
            totalSessions: scopedSessions.length,
            maxPressureRatio,
            warnCount,
          },
          checkpoints: analytics.checkpoints,
          multiTurn: analytics.multiTurn || null,
          ...(analytics.sessionDetail ? { sessionDetail: analytics.sessionDetail } : {}),
          snrBeforeStats: analytics.snrBeforeStats,
          snrAfterStats: analytics.snrAfterStats || null,
          triggerDist: analytics.triggerDist,
          distillModes: analytics.distillModes,
          skipReasons: analytics.skipReasons,
          gate: analytics.gate,
          recall: analytics.recall,
          memories: analytics.memories,
          timeline: {
            unit: analytics.bucketUnit,
            granularity: analytics.bucketGranularity,
            options: analytics.bucketOptions,
            bucketMs: analytics.bucketMs,
            buckets: analytics.buckets,
          },
          sessions: allSessions.slice(0, 200),
          sessionsTotal: allSessions.length,
          selfObs: analytics.selfObs,
          evalBaseline: readEvalBaseline(bridgeDir),
        };
        const text = JSON.stringify(payload);
        cockpitCache.set(cacheKey, { ts: now, text });
        if (cockpitCache.size > 16) cockpitCache.delete(cockpitCache.keys().next().value);
        return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 12. GET /api/resido/v2/live-pulse?sinceTs=&sessionId=&buckets=24h — 轻量实时脉搏 + 可选 24H×10m 细粒度堆叠分桶
  if (enablePulseTimer && ownsPulse) {
    pulse.startTimer(ctx, 3000);
    disposers.push(() => { try { pulse.dispose(); } catch {} });
  }
  const FINE_BUCKET_MS = 10 * 60 * 1000;
  const FINE_BUCKET_COUNT = 144; // 24H / 10m = 144 桶，8H 视口 = 48 桶
  let fineBucketsCache = { at: 0, data: null };
  const buildFine24hBuckets = (nowMs) => {
    if (fineBucketsCache.data && nowMs - fineBucketsCache.at < 2500) {
      return fineBucketsCache.data;
    }
    const endMs = Math.ceil(nowMs / FINE_BUCKET_MS) * FINE_BUCKET_MS;
    const originMs = endMs - FINE_BUCKET_COUNT * FINE_BUCKET_MS;
    const buckets = Array.from({ length: FINE_BUCKET_COUNT }, (_, i) => ({
      startMs: originMs + i * FINE_BUCKET_MS,
      endMs: originMs + (i + 1) * FINE_BUCKET_MS,
      pageTok: 0,
      pruneTok: 0,
      recallTok: 0,
      gateChecks: 0,
      pageEvt: 0,
      pruneEvt: 0,
      maxPressure: 0,
      avgPressure: 0,
      _pSum: 0,
      _pCnt: 0,
    }));
    const idxOf = (ts) => {
      const t = Number(ts) || 0;
      if (t < originMs || t > endMs) return -1;
      const idx = Math.floor((t - originMs) / FINE_BUCKET_MS);
      return idx >= FINE_BUCKET_COUNT ? FINE_BUCKET_COUNT - 1 : idx;
    };
    const pushP = (b, pr) => {
      const n = Number(pr);
      if (!Number.isFinite(n) || n <= 0) return;
      const clamped = Math.min(1, n);
      if (clamped > b.maxPressure) b.maxPressure = clamped;
      b._pSum += clamped;
      b._pCnt += 1;
    };
    try {
      if (store && typeof store.listCheckpoints === "function") {
        for (const c of store.listCheckpoints({ sinceMs: originMs, limit: 1000 })) {
          const bi = idxOf(c && c.createdAt);
          if (bi < 0) continue;
          const b = buckets[bi];
          if (c.status === "applied") {
            const saved = Math.max(0, (Number(c.beforeTokens) || 0) - (Number(c.afterTokens) || 0));
            const isPrune = String(c.distillMode || "").includes("prune");
            if (isPrune) { b.pruneTok += saved; b.pruneEvt += 1; }
            else { b.pageTok += saved; b.pageEvt += 1; }
          }
          pushP(b, c.pressureRatioBefore);
        }
      }
      if (store && typeof store.listRecallEvents === "function") {
        for (const r of store.listRecallEvents({ sinceMs: originMs, limit: 1000 })) {
          const bi = idxOf(r && r.createdAt);
          if (bi < 0) continue;
          buckets[bi].recallTok += Math.max(0, Number(r.injectedTokens) || 0);
        }
      }
      if (store && typeof store.listGateEvents === "function") {
        for (const g of store.listGateEvents({ sinceMs: originMs, limit: 1000 })) {
          const bi = idxOf(g && g.createdAt);
          if (bi < 0) continue;
          const b = buckets[bi];
          b.gateChecks += Math.max(1, Number(g.count) || 1);
          const pr = g && g.readings && (g.readings.pressureRatio ?? g.readings.pressure);
          pushP(b, pr);
        }
      }
      if (store && typeof store.listSessionSnapshots === "function") {
        for (const sn of store.listSessionSnapshots(PULSE_MAX_SESSIONS)) {
          const bi = idxOf(sn && sn.sampledAt);
          if (bi < 0) continue;
          pushP(buckets[bi], sn.pressureRatio);
        }
      }
      const liveQ = pulse.query({ sinceTs: 0, windowMs: 24 * 3600 * 1000, limit: PULSE_GLOBAL_MAX });
      for (const p of (liveQ.globalPoints || [])) {
        const bi = idxOf(p && p.ts);
        if (bi < 0) continue;
        const b = buckets[bi];
        pushP(b, p.maxPressure);
        if ((Number(p.turnEvt) || 0) > 0) b.gateChecks = Math.max(b.gateChecks, Number(p.turnEvt));
      }
    } catch { /* fail-soft */ }

    const clean = buckets.map((b) => ({
      startMs: b.startMs,
      endMs: b.endMs,
      pageTok: Math.round(b.pageTok),
      pruneTok: Math.round(b.pruneTok),
      recallTok: Math.round(b.recallTok),
      gateChecks: Math.round(b.gateChecks),
      pageEvt: b.pageEvt,
      pruneEvt: b.pruneEvt,
      maxPressure: Number(b.maxPressure.toFixed(4)),
      avgPressure: b._pCnt > 0 ? Number((b._pSum / b._pCnt).toFixed(4)) : Number(b.maxPressure.toFixed(4)),
    }));
    fineBucketsCache = { at: nowMs, data: { bucketMs: FINE_BUCKET_MS, originMs, endMs, buckets: clean } };
    return fineBucketsCache.data;
  };

  reg({
    path: "/api/resido/v2/live-pulse",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        const u = new URL(String((request && request.url) || ""), "http://local");
        const sinceTs = Number(u.searchParams.get("sinceTs")) || 0;
        const windowHours = Number(u.searchParams.get("windowHours")) || 8;
        const windowMs = Math.max(1, Math.min(24, windowHours)) * 3600 * 1000;
        const sid = String(u.searchParams.get("sessionId") || "").trim();
        const limit = Number(u.searchParams.get("limit")) || PULSE_GLOBAL_MAX;
        const wantBuckets24h = u.searchParams.get("buckets") === "24h";
        const nowMs = Date.now();
        pulse.seedFromStore(store, nowMs);
        if (sinceTs === 0) pulse.sampleLiveSessions(ctx);
        const res = pulse.query({ sinceTs, sessionId: sid, limit, windowMs });
        if (sid && store && typeof store.listGateEvents === "function") {
          try {
            const latestG = store.listGateEvents({ sessionId: sid, limit: 1 })[0] || null;
            if (latestG) {
              const critObj = (latestG.criteria && typeof latestG.criteria === "object") ? latestG.criteria : {};
              const failedCriteria = Object.entries(critObj)
                .filter(([, okFlag]) => okFlag === false)
                .map(([k]) => k);
              res.sessionGate = {
                id: Number(latestG.id) || 0,
                ts: Number(latestG.createdAt) || 0,
                verdict: String(latestG.verdict || "optimal"),
                failedCriteria,
              };
            }
          } catch { /* fail-soft */ }
        }
        if (wantBuckets24h) {
          res.buckets24h = buildFine24hBuckets(nowMs);
        }
        return json(res);
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  return () => {
    for (const d of disposers) { try { d(); } catch {} }
  };
}

export default { registerV2Routes, createLivePulseCollector };
