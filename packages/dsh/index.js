/** Resido DSH 宿主入口（纯 Node 24 + SQLite WAL/FTS5，零 Python 子进程，零测试台耦合）。
 *
 * 挂载闭环（全部 fail-soft，任何 seam 缺失/异常仅降级，绝不影响 DSH web boot）：
 *   1. plugin_gate 治理总开关；
 *   2. session/event(global)  → distiller（SNR + 冷启感知换页 + LLM 结构化蒸馏 + 语义标签）；
 *   3. agent/pre-step(global) → gate（6 判据亚毫秒守门 + 自愈）；
 *   4. agent/pre-step(global) + session/event(global) → pushRecall（自动召回 + 引用闭环）；
 *   5. agent/pre-step(global) → intraPruner（轮内已消费大工具结果批量瘦身，与 distiller 共享在途锁避让）；
 *   6. /api/resido/v2/*（兼容 /api/contextledger/v2/* 别名，10 条纯 SQLite + ctx.sessions 内存 HTTP 路由）。
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot, defaultBridgeDir, auditLogPath, resolveDshHome } from "./core/paths.js";
import { createDistiller, writeStatus, effectiveSwitch } from "./lib/distill.js";
import { createGate } from "./lib/gate.js";
import { effectiveV2Switch, openStore } from "./lib/store.js";
import { registerV2Routes, captureSessionSnapshot, createLivePulseCollector } from "./lib/v2_api.js";
import { createPushRecall } from "./lib/recall.js";
import { createIntraTurnPruner } from "./lib/pruner.js";
import { createSubagentGovernor } from "./lib/subagent.js";
import { resolveSessionCwdFromProjCache, setDefaultMustKeepProvider, getDefaultMustKeepProvider } from "./lib/mustkeep.js";
import { createDshMustKeepProvider } from "./lib/dsh_mustkeep_provider.js";
import { createLiveMemorySync } from "./lib/live_sync.js";
import { isCheckpointEvent, registerDshInternalSessionMatcher } from "./lib/compact.js";
import { createDshTokenMeterPort, createCompatPressureFn } from "./lib/dsh_token_meter.js";
import { registerTools } from "./core/tools.js";

export const name = "resido";
export const inject = ["connection", "sessions"];

const VALID_TOOL_PROFILES = new Set(["full", "core"]);

/** Zero-dependency Standard Schema v1 validator for DSH plugin configuration. */
export const Config = Object.freeze({
  "~standard": Object.freeze({
    version: 1,
    vendor: "resido",
    validate(input) {
      if (input === undefined || input === null) {
        return { value: { distillCheckpoint: true, toolProfile: "full", llmDistill: true, executionPlanProtect: true } };
      }
      if (typeof input !== "object" || Array.isArray(input)) {
        return { issues: [{ message: "Config must be a plain object" }] };
      }
      const issues = [];
      const out = { ...input };
      if (input.bridgeDir !== undefined && (typeof input.bridgeDir !== "string" || !input.bridgeDir.trim())) {
        issues.push({ path: ["bridgeDir"], message: "bridgeDir must be a non-empty string" });
      }
      if (input.sessionsRoot !== undefined && (typeof input.sessionsRoot !== "string" || !input.sessionsRoot.trim())) {
        issues.push({ path: ["sessionsRoot"], message: "sessionsRoot must be a non-empty string" });
      }
      if (input.distillCheckpoint === undefined) {
        out.distillCheckpoint = true;
      } else if (typeof input.distillCheckpoint !== "boolean") {
        issues.push({ path: ["distillCheckpoint"], message: "distillCheckpoint must be a boolean" });
      }
      if (input.toolProfile === undefined) {
        out.toolProfile = "full";
      } else if (typeof input.toolProfile !== "string" || !VALID_TOOL_PROFILES.has(input.toolProfile)) {
        issues.push({ path: ["toolProfile"], message: "toolProfile must be 'full' or 'core'" });
      }
      if (input.llmDistill === undefined) {
        out.llmDistill = true;
      } else if (typeof input.llmDistill !== "boolean") {
        issues.push({ path: ["llmDistill"], message: "llmDistill must be a boolean" });
      }
      if (input.executionPlanProtect === undefined) {
        out.executionPlanProtect = true;
      } else if (typeof input.executionPlanProtect !== "boolean") {
        issues.push({ path: ["executionPlanProtect"], message: "executionPlanProtect must be a boolean" });
      }
      return issues.length ? { issues } : { value: out };
    },
  }),
});

/** 会话标题（只读）：取 DSH 宿主投影缓存 record.rows.title.val（mtime+size 记忆缓存，fail-soft）。 */
const _titleCache = new Map();
const TITLE_MAX_BYTES = 1.5 * 1024 * 1024;
function titleDir() {
  if (process.env.RESIDO_TITLE_DIR || process.env.CL_TITLE_DIR) {
    return process.env.RESIDO_TITLE_DIR || process.env.CL_TITLE_DIR;
  }
  try { return path.join(resolveDshHome(), "storages", "session_projcache", "sessions"); }
  catch { return ""; }
}
function readSessionTitle(sid) {
  const dir = titleDir();
  if (!dir || !sid) return "";
  const sidStr = String(sid).trim();
  if (!sidStr || sidStr.includes("/") || sidStr.includes("\\") || sidStr.includes("..") || sidStr.includes("\0")) {
    return "";
  }
  const baseDir = path.resolve(dir);
  const f = path.resolve(baseDir, sidStr + ".json");
  if (!f.startsWith(baseDir + path.sep)) return "";
  try {
    const st = fs.statSync(f);
    if (st.size > TITLE_MAX_BYTES) return "";
    const hit = _titleCache.get(f);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.title;
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    const val = (((j || {}).record || {}).rows || {}).title;
    const t = String((val && val.val) || "").replace(/\s+/g, " ").trim();
    const title = t.length > 80 ? t.slice(0, 80) + "…" : t;
    if (_titleCache.size >= 512 && !_titleCache.has(f)) {
      const oldest = _titleCache.keys().next().value;
      if (oldest !== undefined) _titleCache.delete(oldest);
    }
    _titleCache.set(f, { mtimeMs: st.mtimeMs, size: st.size, title });
    return title;
  } catch { return ""; }
}

let _activeApplyToken = 0;

export function apply(ctx, config) {
  const myApplyToken = ++_activeApplyToken;
  const bridgeDir = config?.bridgeDir ?? defaultBridgeDir();

  const setPluginGate = (state) => {
    try {
      const dataDir = path.join(resolveDataRoot(bridgeDir));
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, "plugin_gate"), state + "\n");
      const auditFile = auditLogPath(bridgeDir);
      fs.mkdirSync(path.dirname(auditFile), { recursive: true });
      fs.appendFileSync(auditFile,
        JSON.stringify({ ts: new Date().toISOString(), action: "plugin_gate", state }) + "\n");
    } catch (e) {
      ctx.logger?.warn?.("resido: gate write failed: %s", e);
    }
  };
  setPluginGate("on");
  ctx.logger?.info?.("resido: 插件开关=开启（v2 纯净引擎，治理总闸 on）");

  const effects = [];
  const disposeMatcher = registerDshInternalSessionMatcher();
  effects.push(() => {
    if (myApplyToken === _activeApplyToken) {
      try { disposeMatcher(); } catch (_err) { void _err; }
    }
  });
  let distillerRef = null;
  let gateRef = null;
  let sharedStore = null;
  let sharedPressureFn = null;
  let sharedTokenMeterPort = null;
  const v2Enabled = effectiveV2Switch(bridgeDir, config || {});

  try {
    // 使用独立连接（bypassSingleton）以免插件热重载时旧实例延迟 dispose 关闭新实例复用的全局单例
    sharedStore = openStore(bridgeDir, { bypassSingleton: true });
  } catch (e) {
    ctx.logger?.warn?.("resido: v2 SQLite store open failed: %s", e);
  }

  /** 链式反查会话真实工作区 cwd（ctx.sessions 内存 → SQLite project_key → 1KB projCache 头部读取）。 */
  const resolveSessionCwd = (targetSid) => {
    const clean = String(targetSid || "").trim();
    if (!clean) return "";
    try {
      const svc = ctx.sessions ?? (ctx.get && ctx.get("sessions"));
      if (svc) {
        const s = typeof svc.get === "function" ? svc.get(clean)
          : (typeof svc.find === "function" ? svc.find(clean) : null);
        const c = (s && s.header && s.header.cwd) || (s && s.cwd) || "";
        if (c) return String(c);
      }
    } catch { /* ignore */ }
    if (sharedStore && typeof sharedStore.getSessionProjectKey === "function") {
      const sc = sharedStore.getSessionProjectKey(clean);
      if (sc) return sc;
    }
    return resolveSessionCwdFromProjCache(clean) || "";
  };

  // Wave D: Register DSH MustKeepProvider into @resido/core/mustkeep
  const dshMustKeepProvider = createDshMustKeepProvider({ resolveSessionCwd });
  setDefaultMustKeepProvider(dshMustKeepProvider);
  effects.push(() => {
    if (getDefaultMustKeepProvider() === dshMustKeepProvider) {
      setDefaultMustKeepProvider(null);
    }
  });

  // ---- 1. 换页与结构化蒸馏引擎（SNR + 冷启感知 + B 路官方增强）----
  try {
    let tokenMeterReachable = false;
    let tokenMeterSvc = null;
    try {
      tokenMeterSvc = ctx.tokenMeter ?? (ctx.get && ctx.get("tokenMeter")) ?? null;
    } catch (_err) {
      void _err;
    }
    const dshTokenMeter = createDshTokenMeterPort({ tokenMeter: tokenMeterSvc });
    tokenMeterReachable = dshTokenMeter.isAvailable();
    const pressureFn = tokenMeterReachable ? createCompatPressureFn(dshTokenMeter) : null;
    sharedTokenMeterPort = dshTokenMeter;
    sharedPressureFn = pressureFn;

    const llmSvc = (() => {
      try { return ctx.llm ?? (ctx.get && ctx.get("llm")) ?? null; }
      catch (_err) { void _err; return null; }
    })();

    const distiller = createDistiller({
      bridgeDir,
      config: config || {},
      tokenMeterPort: dshTokenMeter,
      pressureFn,
      llm: llmSvc,
      store: v2Enabled ? sharedStore : null,
      resolveSessionCwd,
      beforeFoldFlushFn: () => { try { gateRef?.flush?.(); } catch {} },
      log: (m) => ctx.logger?.info?.("resido: " + m),
    });
    distillerRef = distiller;

    let subscribed = null;
    if (typeof ctx.on === "function") {
      subscribed = ctx.on("session/event",
        (session, event) => distiller.onSessionEvent(session, event),
        { global: true });
    }
    effects.push(() => { try { subscribed?.(); } catch {} });

    let compactionReachable = false;
    try {
      compactionReachable = !!(ctx.compaction ?? (ctx.get && ctx.get("compaction")));
    } catch { compactionReachable = false; }

    writeStatus(bridgeDir, {
      registeredAt: new Date().toISOString(),
      engineV2: v2Enabled && !!sharedStore,
      subscribed: subscribed ? "session/event(global)" : null,
      subscribedOk: !!subscribed,
      configDistill: !!config?.distillCheckpoint,
      switchOn: effectiveSwitch(bridgeDir, config || {}),
      compactionReachable,
      tokenMeterReachable,
    });
    ctx.logger?.info?.("resido: 换页接缝已注册（engine=%s，订阅=%s，switch=%s）",
      (v2Enabled && sharedStore) ? "v2-sqlite" : "fallback",
      subscribed ? "session/event(global)" : "失败",
      effectiveSwitch(bridgeDir, config || {}) ? "on" : "off");
  } catch (e) {
    ctx.logger?.warn?.("resido: distill seam failed（回退官方 compaction）: %s", e);
    writeStatus(bridgeDir, {
      registeredAt: new Date().toISOString(),
      subscribed: null,
      subscribedOk: false,
      registerError: String((e && e.message) || e).slice(0, 200),
    });
  }

  // ---- 2. 超长单轮分段换页 + 轮内已消费大工具结果安全瘦身（先于守门执行，避免即将被瘦身的冗余先触发守门假警）----
  if (v2Enabled && sharedStore && typeof ctx.on === "function") {
    try {
      const dSubTurn = ctx.on("agent/pre-step", async (payload, next) => {
        try {
          const session = payload && payload.agent && payload.agent.session;
          if (session && distillerRef && typeof distillerRef.maybeSubTurnRefresh === "function") {
            distillerRef.maybeSubTurnRefresh(session, { step: payload && payload.step });
          }
        } catch { /* fail-soft */ }
        return next();
      }, { global: true });
      effects.push(() => { try { dSubTurn?.(); } catch {} });

      const intraPruner = createIntraTurnPruner({
        bridgeDir,
        store: sharedStore,
        tokenMeterPort: sharedTokenMeterPort,
        pressureFn: sharedPressureFn,
        getLastFoldAtFn: (sid) => (distillerRef && typeof distillerRef.getLastFoldAt === "function" ? distillerRef.getLastFoldAt(sid) : 0),
        isDistillActiveFn: (sid) => !!(distillerRef && distillerRef.isSessionDistilling(sid)),
        log: (m) => ctx.logger?.info?.("resido: " + m),
      });
      const dPruner = ctx.on("agent/pre-step",
        (payload, next) => intraPruner.middleware(payload, next),
        { global: true });
      effects.push(() => { try { dPruner?.(); } catch {} });
      ctx.logger?.info?.("resido: 单轮分段换页与轮内大工具瘦身器已挂载（agent/pre-step + distill 互斥避让）");
    } catch (e) {
      ctx.logger?.warn?.("resido: 轮内治理挂载失败（回退直通）: %s", e);
    }
  }

  // ---- 3. 每轮上下文守门（G1/G2，纯内存 + SQLite，<2ms，在 pruner 清理冗余之后评估）----
  try {
    const gate = createGate({
      bridgeDir,
      config: config || {},
      store: v2Enabled ? sharedStore : null,
      resolveSessionCwd,
      repairFn: distillerRef
        ? (payload, o) => distillerRef.triggerRefresh(payload && payload.agent && payload.agent.session, o)
        : null,
      log: (m) => ctx.logger?.info?.("resido: " + m),
    });
    gateRef = gate;
    const dGate = (typeof ctx.on === "function")
      ? ctx.on("agent/pre-step",
          (payload, next) => gate.middleware(payload, next),
          { global: true })
      : null;
    effects.push(() => { try { dGate?.(); } catch {} });
  } catch (e) {
    ctx.logger?.warn?.("resido: 守门检查器挂载失败（回退直通）: %s", e);
  }

  // ---- 4. Push 自动召回（Page-In，step===1 + step 2..6 工具发现 + assistant/message 引用闭环）与人工修订即时下发 ----
  if (v2Enabled && sharedStore && typeof ctx.on === "function") {
    try {
      const pushRecall = createPushRecall({
        bridgeDir,
        store: sharedStore,
        log: (m) => ctx.logger?.info?.("resido: " + m),
      });
      const dRecallPre = ctx.on("agent/pre-step",
        (payload, next) => pushRecall.middleware(payload, next),
        { global: true });
      const dRecallEvt = ctx.on("session/event",
        (session, event) => pushRecall.onSessionEvent(session, event),
        { global: true });
      effects.push(() => { try { dRecallPre?.(); } catch {} try { dRecallEvt?.(); } catch {} });
      ctx.logger?.info?.("resido: Push 自动召回已挂载（agent/pre-step + citation-tracker）");

      const liveMemSync = createLiveMemorySync({
        bridgeDir,
        store: sharedStore,
        log: (m) => ctx.logger?.info?.("resido: " + m),
      });
      const dLiveSync = ctx.on("agent/pre-step",
        (payload, next) => liveMemSync.middleware(payload, next),
        { global: true });
      effects.push(() => { try { dLiveSync?.(); } catch {} });
      ctx.logger?.info?.("resido: 人工修订记忆即时下发通道已挂载（agent/pre-step memory-live）");
    } catch (e) {
      ctx.logger?.warn?.("resido: Push 自动召回挂载失败（回退直通）: %s", e);
    }
  }

  // ---- 4b. 子代理 Push-First 自动治理（启动自动注入父会话精简工作集 + 结束自动回流结论）----
  if (v2Enabled && sharedStore && typeof ctx.on === "function") {
    try {
      const subGov = createSubagentGovernor({
        bridgeDir,
        store: sharedStore,
        resolveSessionCwd,
        log: (m) => ctx.logger?.info?.("resido: " + m),
      });
      const dSubPre = ctx.on("agent/pre-step",
        (payload, next) => subGov.middleware(payload, next),
        { global: true });
      const dSubEvt = ctx.on("session/event",
        (session, event) => subGov.onSessionEvent(session, event),
        { global: true });
      effects.push(() => { try { dSubPre?.(); } catch {} try { dSubEvt?.(); } catch {} });
      ctx.logger?.info?.("resido: 子代理 Push-First 自动治理已挂载（parent-workset + subagent-settled）");
    } catch (e) {
      ctx.logger?.warn?.("resido: 子代理治理挂载失败（回退直通）: %s", e);
    }
  }

  // ---- 5. ContextLedger v2 工作台 HTTP API（10 条路由，全 SQLite + ctx.sessions + sessionQuery 零 Python）----
  if (sharedStore) {
    try {
      const sessionQuerySvc = (() => {
        try { return ctx.sessionQuery ?? (ctx.get && ctx.get("sessionQuery")) ?? null; }
        catch { return null; }
      })();
      const pulseCollector = createLivePulseCollector({ bridgeDir, tokenMeterPort: sharedTokenMeterPort, pressureFn: sharedPressureFn, store: sharedStore });
      pulseCollector.startTimer(ctx, 3000);
      effects.push(() => { try { pulseCollector.dispose(); } catch (_err) { void _err; } });

      const disposeV2 = registerV2Routes(ctx, {
        bridgeDir,
        config: config || {},
        store: sharedStore,
        distillerRef: () => distillerRef,
        gateRef: () => gateRef,
        tokenMeterPort: sharedTokenMeterPort,
        pressureFn: sharedPressureFn,
        readSessionTitle,
        resolveSessionCwd,
        sessionQuery: sessionQuerySvc,
        pulseCollector,
        enablePulseTimer: false,
      });
      effects.push(() => { try { disposeV2?.(); } catch {} });

      // 后台节流采集活会话压力/SNR 快照落盘（15s/会话，fail-soft，确保 DSH 重启后驾驶舱数据不归零）
      if (typeof ctx.on === "function") {
        const lastSnapAt = new Map();
        const SNAP_MIN_MS = 15000;
        const dSnap = ctx.on("session/event", (session, event) => {
          try {
            if (!session || !event) return;
            const t = event.type;
            const isCk = isCheckpointEvent(event) || t === "compaction/checkpoint";
            if (t !== "turn/end" && t !== "assistant/message" && !isCk && t !== "compaction/prune") return;
            const sid = String(session.id || session.sessionId || "");
            if (!sid) return;
            const nowMs = Date.now();
            let snapHint = null;
            if ((nowMs - (lastSnapAt.get(sid) || 0)) >= SNAP_MIN_MS || isCk || t === "compaction/prune") {
              if (lastSnapAt.size >= 512 && !lastSnapAt.has(sid)) {
                const oldest = lastSnapAt.keys().next().value;
                if (oldest !== undefined) lastSnapAt.delete(oldest);
              }
              lastSnapAt.set(sid, nowMs);
              const cap = captureSessionSnapshot(session, { store: sharedStore, bridgeDir, tokenMeterPort: sharedTokenMeterPort, pressureFn: sharedPressureFn });
              snapHint = cap && cap.snap;
            }
            pulseCollector.recordEvent(session, event, snapHint);
          } catch { /* fail-soft */ }
        }, { global: true });
        effects.push(() => { try { dSnap?.(); } catch {} });
      }
    } catch (e) {
      ctx.logger?.warn?.("resido: v2 API routes failed: %s", e);
    }
  }

  // ---- 6. 零配置自动注册 7 个 resido_* Agent 工具（共享 sharedStore 消除双 SQLite 连接）----
  try {
    const toolCfg = sharedStore ? { ...(config || {}), store: sharedStore } : (config || {});
    const mountTools = (scope) => {
      try {
        const dTools = registerTools(scope, toolCfg);
        if (typeof dTools === "function") effects.push(dTools);
        ctx.logger?.info?.("resido: 已自动注册 resido_* Agent 工具");
      } catch (e) {
        ctx.logger?.warn?.("resido: Agent 工具注册失败（不影响主治理）: %s", e);
      }
    };
    const directTools = (() => {
      try { return ctx.tools ?? (typeof ctx.get === "function" ? ctx.get("tools") : null); }
      catch { return null; }
    })();
    if (directTools && typeof directTools.register === "function") {
      mountTools({ ...ctx, tools: directTools });
    } else if (typeof ctx.inject === "function") {
      const dInj = ctx.inject(["tools"], (scope) => {
        const dTools = registerTools(scope, toolCfg);
        if (typeof dTools === "function") effects.push(dTools);
        ctx.logger?.info?.("resido: 已通过 ctx.inject 自动注册 resido_* Agent 工具");
        return dTools;
      });
      if (typeof dInj === "function") effects.push(dInj);
    }
  } catch (e) {
    ctx.logger?.warn?.("resido: Agent 工具自动挂载跳过: %s", e);
  }

  let disposed = false;
  const disposeAll = () => {
    if (disposed) return;
    disposed = true;
    try { gateRef?.flush?.(); } catch (_err) { void _err; }
    if (myApplyToken === _activeApplyToken) setPluginGate("off");
    for (const d of effects) { try { d(); } catch (_err) { void _err; } }
    effects.length = 0;
    const closeStore = () => {
      try { sharedStore?.walCheckpoint?.("PASSIVE"); } catch (_err) { void _err; }
      try { sharedStore?.close?.(); } catch (_err) { void _err; }
    };
    if (distillerRef && typeof distillerRef.drain === "function"
        && typeof distillerRef.hasInflight === "function" && distillerRef.hasInflight()) {
      let timer = null;
      Promise.race([
        distillerRef.drain(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 3000);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
        closeStore();
      });
    } else {
      closeStore();
    }
    ctx.logger?.info?.("resido: 插件开关=关闭（治理总闸 off）");
  };
  if (typeof ctx.effect === "function") {
    ctx.effect(() => disposeAll, "resido:lifecycle");
  }
  return disposeAll;
}
