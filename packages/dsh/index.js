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
import { resolveDataRoot, defaultBridgeDir, auditLogPath } from "./core/paths.js";
import { createDistiller, writeStatus, effectiveSwitch } from "./lib/distill.js";
import { createGate } from "./lib/gate.js";
import { effectiveV2Switch, openStore } from "./lib/store.js";
import { registerV2Routes, captureSessionSnapshot, createLivePulseCollector } from "./lib/v2_api.js";
import { createPushRecall } from "./lib/recall.js";
import { createIntraTurnPruner } from "./lib/pruner.js";
import { createSubagentGovernor } from "./lib/subagent.js";
import { setDefaultMustKeepProvider, getDefaultMustKeepProvider } from "./lib/mustkeep.js";
import { createDshMustKeepProvider } from "./lib/dsh_mustkeep_provider.js";
import { createDshSessionContextPort } from "./lib/dsh_session_context.js";
import { registerDshLiveMemoryContext } from "./lib/dsh_system_context.js";
import { createOverflowRecovery } from "./lib/dsh_overflow_recovery.js";
import { registerResidoCommands } from "./lib/dsh_commands.js";
import { registerResidoSessionProjection } from "./lib/dsh_session_projection.js";
import { createDshHostStatePort } from "./lib/dsh_host_state.js";
import { createLiveMemorySync } from "./lib/live_sync.js";
import { isCheckpointEvent, registerDshInternalSessionMatcher } from "./lib/compact.js";
import { createDshTokenMeterPort, createCompatPressureFn } from "./lib/dsh_token_meter.js";
import { createHostAdapter, validateHostAdapter } from "@resido/core/ports";
import { createMemoryStorePort } from "@resido/core/store";
import { registerTools } from "./core/tools.js";
import { readMustKeep } from "./lib/mustkeep.js";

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
        return { value: { distillCheckpoint: true, toolProfile: "core", llmDistill: true, executionPlanProtect: true } };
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
        out.toolProfile = "core";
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

function getOptionalService(ctx, name) {
  try {
    return ctx && (ctx[name] ?? (typeof ctx.get === "function" ? ctx.get(name) : null)) || null;
  } catch (_err) {
    void _err;
    return null;
  }
}

let _activeApplyToken = 0;

export function apply(ctx, config) {
  const myApplyToken = ++_activeApplyToken;
  const bridgeDir = config?.bridgeDir ?? defaultBridgeDir();

  const effects = [];
  const hostStatePort = createDshHostStatePort({
    ctx,
    bridgeDir,
    log: (m) => ctx.logger?.info?.("resido: " + m),
  });
  effects.push(() => {
    try { hostStatePort.close(); } catch (_err) { void _err; }
  });

  const setPluginGate = (state) => {
    try {
      hostStatePort.set("plugin_gate", state);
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

  const sessionProjection = registerResidoSessionProjection(ctx, {
    log: (m) => ctx.logger?.info?.("resido: " + m),
  });
  effects.push(() => {
    try { sessionProjection.dispose(); } catch (_err) { void _err; }
  });

  const disposeMatcher = registerDshInternalSessionMatcher();
  effects.push(() => {
    if (myApplyToken === _activeApplyToken) {
      try { disposeMatcher(); } catch (_err) { void _err; }
    }
  });
  let distillerRef = null;
  let prunerRef = null;
  let gateRef = null;
  let sharedStore = null;
  let sharedPressureFn = null;
  let sharedTokenMeterPort = null;
  const v2Enabled = effectiveV2Switch(bridgeDir, config || {});

  const injectedStore = (config && (config.memoryStore || config.store)) || null;
  let ownedStore = false;
  if (injectedStore && typeof injectedStore.listMemories === "function" && typeof injectedStore.createMemory === "function") {
    sharedStore = injectedStore;
  } else {
    try {
      // 使用独立连接（bypassSingleton）以免插件热重载时旧实例延迟 dispose 关闭新实例复用的全局单例
      sharedStore = openStore(bridgeDir, { bypassSingleton: true });
      ownedStore = Boolean(sharedStore);
    } catch (e) {
      ctx.logger?.warn?.("resido: v2 SQLite store open failed: %s", e);
    }
  }

  const hostServices = {
    tokenMeter: getOptionalService(ctx, "tokenMeter"),
    compaction: getOptionalService(ctx, "compaction"),
    llm: getOptionalService(ctx, "llm"),
    sessionQuery: getOptionalService(ctx, "sessionQuery"),
    sessionTitle: getOptionalService(ctx, "sessionTitle"),
    workingDirectory: getOptionalService(ctx, "workingDirectory"),
    goals: getOptionalService(ctx, "goals") ?? getOptionalService(ctx, "goal"),
    planMode: getOptionalService(ctx, "planMode"),
    agentPresets: getOptionalService(ctx, "agentPresets"),
    agents: getOptionalService(ctx, "agents"),
  };
  const attachOptional = (serviceName, onAttach, onDetach) => {
    if (hostServices[serviceName] || typeof ctx.inject !== "function") return;
    try {
      const d = ctx.inject([serviceName], (scope) => {
        const svc = (scope && scope[serviceName]) ?? getOptionalService(scope, serviceName);
        if (!svc) return;
        hostServices[serviceName] = svc;
        if (typeof onAttach === "function") onAttach(svc);
        return () => {
          if (hostServices[serviceName] === svc) hostServices[serviceName] = null;
          if (typeof onDetach === "function") onDetach();
        };
      });
      if (typeof d === "function") effects.push(d);
    } catch (_err) {
      void _err;
    }
  };
  const liveLlmProxy = new Proxy({}, {
    get(_t, prop) {
      const target = hostServices.llm;
      if (!target) return undefined;
      const val = target[prop];
      return typeof val === "function" ? val.bind(target) : val;
    },
    has(_t, prop) {
      return !!(hostServices.llm && prop in hostServices.llm);
    },
  });

  const sessionsSvc = getOptionalService(ctx, "sessions");
  const sessionContextPort = createDshSessionContextPort({
    sessions: sessionsSvc,
    get sessionQuery() { return hostServices.sessionQuery; },
    get sessionTitle() { return hostServices.sessionTitle; },
    get workingDirectory() { return hostServices.workingDirectory; },
    store: sharedStore,
  });
  const readSessionTitle = (sid) => sessionContextPort.getTitle(sid);
  const resolveSessionCwd = (targetSid) => sessionContextPort.resolveSessionCwd(targetSid);

  // Wave D + Wave 2 + Wave 6: Register DSH MustKeepProvider (Tier 0 ctx.goals / ctx.planMode + superagent-mode)
  const dshMustKeepProvider = createDshMustKeepProvider({
    resolveSessionCwd,
    getWorkingDirectorySvc: () => hostServices.workingDirectory,
    getGoalsSvc: () => hostServices.goals,
    getPlanModeSvc: () => hostServices.planMode,
    getAgentsSvc: () => hostServices.agents,
    getAgentPresetsSvc: () => hostServices.agentPresets,
    sessionsSvc,
  });
  setDefaultMustKeepProvider(dshMustKeepProvider);
  effects.push(() => {
    if (getDefaultMustKeepProvider() === dshMustKeepProvider) {
      setDefaultMustKeepProvider(null);
    }
  });

  // ---- 1. 换页与结构化蒸馏引擎（SNR + 冷启感知 + B 路官方增强）----
  try {
    const dshTokenMeter = createDshTokenMeterPort({ getTokenMeter: () => hostServices.tokenMeter });
    const tokenMeterReachable = dshTokenMeter.isAvailable();
    const pressureFn = createCompatPressureFn(dshTokenMeter);
    sharedTokenMeterPort = dshTokenMeter;
    sharedPressureFn = pressureFn;

    const distiller = createDistiller({
      bridgeDir,
      config: config || {},
      tokenMeterPort: dshTokenMeter,
      pressureFn,
      llm: liveLlmProxy,
      store: v2Enabled ? sharedStore : null,
      resolveSessionCwd,
      beforeFoldFlushFn: () => { try { gateRef?.flush?.(); } catch (_err) { void _err; } },
      getLastPruneAtFn: (sid) => (prunerRef && typeof prunerRef.getLastPruneAt === "function" ? prunerRef.getLastPruneAt(sid) : 0),
      log: (m) => ctx.logger?.info?.("resido: " + m),
    });
    distillerRef = distiller;

    let subscribed = null;
    if (typeof ctx.on === "function") {
      subscribed = ctx.on("session/event",
        (session, event) => distiller.onSessionEvent(session, event),
        { global: true });
    }
    effects.push(() => { try { subscribed?.(); } catch (_err) { void _err; } });

    let agentCompactionSeen = false;
    let compactionScope = hostServices.compaction ? "root" : "absent";

    const probeAgentCompaction = (agent) => {
      if (!agent || agentCompactionSeen) return;
      let found = null;
      try {
        if (hostServices.agentPresets && typeof hostServices.agentPresets.serviceFor === "function") {
          found = hostServices.agentPresets.serviceFor(agent, "compaction") || null;
        }
      } catch (_err) {
        void _err;
      }
      if (!found) {
        try {
          const actx = agent.ctx;
          found = (actx && (actx.compaction ?? (typeof actx.get === "function" ? actx.get("compaction") : null))) || null;
        } catch (_err) {
          void _err;
        }
      }
      if (found && !agentCompactionSeen) {
        agentCompactionSeen = true;
        if (!hostServices.compaction) {
          compactionScope = "agent-preset";
          writeStatus(bridgeDir, { compactionReachable: true, compactionScope: "agent-preset" });
        }
      }
    };

    const probeLiveAgentsCompaction = () => {
      if (agentCompactionSeen || hostServices.compaction) return;
      let list = [];
      try {
        if (hostServices.agents && typeof hostServices.agents.list === "function") {
          list = hostServices.agents.list() || [];
        }
      } catch (_err) {
        void _err;
      }
      for (const a of list) {
        if (agentCompactionSeen) break;
        probeAgentCompaction(a);
      }
    };

    writeStatus(bridgeDir, {
      registeredAt: new Date().toISOString(),
      engineV2: v2Enabled && !!sharedStore,
      subscribed: subscribed ? "session/event(global)" : null,
      subscribedOk: !!subscribed,
      configDistill: !!config?.distillCheckpoint,
      switchOn: effectiveSwitch(bridgeDir, config || {}),
      compactionReachable: Boolean(hostServices.compaction || agentCompactionSeen),
      compactionScope,
      tokenMeterReachable,
    });
    probeLiveAgentsCompaction();
    attachOptional("tokenMeter",
      () => { writeStatus(bridgeDir, { tokenMeterReachable: dshTokenMeter.isAvailable() }); },
      () => { writeStatus(bridgeDir, { tokenMeterReachable: dshTokenMeter.isAvailable() }); });
    attachOptional("compaction",
      () => {
        compactionScope = "root";
        writeStatus(bridgeDir, { compactionReachable: true, compactionScope: "root" });
      },
      () => {
        if (agentCompactionSeen) {
          compactionScope = "agent-preset";
          writeStatus(bridgeDir, { compactionReachable: true, compactionScope: "agent-preset" });
        } else {
          compactionScope = "absent";
          writeStatus(bridgeDir, { compactionReachable: false, compactionScope: "absent" });
        }
      });
    attachOptional("agentPresets", () => { probeLiveAgentsCompaction(); });
    attachOptional("agents", () => { probeLiveAgentsCompaction(); });
    if (typeof ctx.on === "function") {
      const dCompProbe = ctx.on("agent/created", ({ agent } = {}) => {
        probeAgentCompaction(agent);
      }, { global: true });
      effects.push(() => { try { dCompProbe?.(); } catch (_err) { void _err; } });
    }
    attachOptional("llm");
    attachOptional("sessionQuery");
    attachOptional("sessionTitle");
    attachOptional("workingDirectory");
    attachOptional("goals");
    if (!hostServices.goals && typeof ctx.inject === "function") {
      try {
        const dGoalCompat = ctx.inject(["goal"], (scope) => {
          const svc = (scope && scope.goal) ?? getOptionalService(scope, "goal");
          if (!svc || hostServices.goals) return;
          hostServices.goals = svc;
          return () => {
            if (hostServices.goals === svc) hostServices.goals = null;
          };
        });
        if (typeof dGoalCompat === "function") effects.push(dGoalCompat);
      } catch (_err) {
        void _err;
      }
    }
    attachOptional("planMode");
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

  // Assemble & validate the canonical frozen DSH HostAdapter contract (W6-04).
  try {
    const dshHostAdapter = createHostAdapter({
      host: "dsh",
      capabilities: {
        surfaceReplace: true,
        intraTurnPrune: true,
        imageOffload: true,
        liveSystemContext: true,
        pushRecall: true,
        subagentLifecycle: true,
        overflowRecovery: true,
        nativeCommands: true,
        nativeProjections: true,
      },
      storagePath: { resolveDataRoot: () => resolveDataRoot(bridgeDir) },
      sessionContext: sessionContextPort,
      authoritySource: dshMustKeepProvider,
      tokenMeter: sharedTokenMeterPort || undefined,
      hostState: hostStatePort,
      memoryStore: sharedStore ? createMemoryStorePort(sharedStore) : null,
    });
    validateHostAdapter(dshHostAdapter);
  } catch (e) {
    ctx.logger?.warn?.("resido: HostAdapter validation failed: %s", e);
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
        } catch (e) { ctx.logger?.warn?.("resido: sub-turn pre-step skipped: %s", String((e && e.message) || e).slice(0, 100)); }
        return next();
      }, { global: true });
      effects.push(() => { try { dSubTurn?.(); } catch (_err) { /* dispose 清理 */ void _err; } });

      const intraPruner = createIntraTurnPruner({
        bridgeDir,
        store: sharedStore,
        tokenMeterPort: sharedTokenMeterPort,
        pressureFn: sharedPressureFn,
        getLastFoldAtFn: (sid) => (distillerRef && typeof distillerRef.getLastFoldAt === "function" ? distillerRef.getLastFoldAt(sid) : 0),
        isDistillActiveFn: (sid) => !!(distillerRef && distillerRef.isSessionDistilling(sid)),
        log: (m) => ctx.logger?.info?.("resido: " + m),
      });
      prunerRef = intraPruner;
      const dPruner = ctx.on("agent/pre-step",
        (payload, next) => intraPruner.middleware(payload, next),
        { global: true });
      effects.push(() => { try { dPruner?.(); } catch (_err) { /* dispose 清理 */ void _err; } });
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
    effects.push(() => { try { dGate?.(); } catch (_err) { /* dispose 清理 */ void _err; } });
  } catch (e) {
    ctx.logger?.warn?.("resido: 守门检查器挂载失败（回退直通）: %s", e);
  }

  // ---- 4. Push 自动召回（Page-In）与缓存安全动态记忆上下文（systemPrompt.context 主通道，pre-step 兜底）----
  let sysCtxReg = null;
  const getLiveSyncChannel = () => (sysCtxReg ? sysCtxReg.channel : "pre-step");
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
      effects.push(() => { try { dRecallPre?.(); } catch (_err) { void _err; } try { dRecallEvt?.(); } catch (_err) { void _err; } });
      ctx.logger?.info?.("resido: Push 自动召回已挂载（agent/pre-step + citation-tracker）");

      sysCtxReg = registerDshLiveMemoryContext(ctx, {
        bridgeDir,
        store: sharedStore,
        log: (m) => ctx.logger?.info?.("resido: " + m),
      });
      effects.push(sysCtxReg.dispose);
      if (sysCtxReg.active) {
        ctx.logger?.info?.("resido: 人工修订记忆已挂载官方缓存安全通道（ctx.systemPrompt.context）");
      } else {
        const liveMemSync = createLiveMemorySync({
          bridgeDir,
          store: sharedStore,
          log: (m) => ctx.logger?.info?.("resido: " + m),
        });
        const dLiveSync = ctx.on("agent/pre-step",
          (payload, next) => (sysCtxReg && sysCtxReg.active ? next() : liveMemSync.middleware(payload, next)),
          { global: true });
        effects.push(() => { try { dLiveSync?.(); } catch (_err) { void _err; } });
        ctx.logger?.info?.("resido: 人工修订记忆即时下发通道已挂接兜底 pre-step（待 systemPrompt 激活后自动让位）");
      }
    } catch (e) {
      ctx.logger?.warn?.("resido: Push 自动召回挂载失败（回退直通）: %s", e);
    }
  }

  // ---- 4a. 官方 agent/request-finish 上下文溢出与 IMAGE_OFFLOAD_REQUIRED 自愈接缝 ----
  if (v2Enabled && typeof ctx.on === "function") {
    try {
      const overflowRecovery = createOverflowRecovery({
        bridgeDir,
        distillerRef: () => distillerRef,
        log: (m) => ctx.logger?.info?.("resido: " + m),
      });
      const dOverflow = ctx.on("agent/request-finish",
        (payload, next) => overflowRecovery.middleware(payload, next),
        { global: true });
      effects.push(() => { try { dOverflow?.(); } catch (_err) { void _err; } });
      ctx.logger?.info?.("resido: 上下文溢出与大图卸载自愈接缝已挂载（agent/request-finish）");
    } catch (e) {
      ctx.logger?.warn?.("resido: agent/request-finish 自愈挂载失败（跳过）: %s", e);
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
      effects.push(() => { try { dSubPre?.(); } catch (_err) { /* dispose 清理 */ void _err; } try { dSubEvt?.(); } catch (_err) { /* dispose 清理 */ void _err; } });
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
        sessionContextPort,
        sessionProjection,
        liveSyncChannel: getLiveSyncChannel,
        sessionQuery: sessionQuerySvc,
        getSessionQuery: () => hostServices.sessionQuery,
        getLlm: () => hostServices.llm,
        pulseCollector,
        enablePulseTimer: false,
      });
      effects.push(() => { try { disposeV2?.(); } catch (_err) { /* dispose 清理 */ void _err; } });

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
          } catch (e) { ctx.logger?.warn?.("resido: snapshot event skipped: %s", String((e && e.message) || e).slice(0, 100)); }
        }, { global: true });
        effects.push(() => { try { dSnap?.(); } catch (_err) { /* dispose 清理 */ void _err; } });
      }
    } catch (e) {
      ctx.logger?.warn?.("resido: v2 API routes failed: %s", e);
    }
  }

  // ---- 6. 零配置自动注册 7 个 resido_* Agent 工具 + 原生 /resido 命令 ----
  try {
    const toolCfg = {
      ...(config || {}),
      ...(sharedStore ? { store: sharedStore } : {}),
      sessionContextPort,
      get sessionQuery() { return hostServices.sessionQuery; },
    };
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

  try {
    const dCmd = registerResidoCommands(ctx, {
      bridgeDir,
      store: sharedStore,
      distillerRef: () => distillerRef,
      sessionContextPort,
      readMustKeep,
      sessionsSvc,
      log: (m) => ctx.logger?.info?.("resido: " + m),
    });
    if (typeof dCmd === "function") effects.push(dCmd);
  } catch (e) {
    ctx.logger?.warn?.("resido: /resido 命令注册跳过: %s", e);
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
      if (!ownedStore) return;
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
