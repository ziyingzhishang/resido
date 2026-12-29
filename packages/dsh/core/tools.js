/** core/tools.js — Resido DSH Agent 工具薄适配层（业务内核抽离至 `@resido/core/tools`）。
 * 闸门语义：plugin_gate=off 时工具返回"已关闭"；plugin_gate=on 时按统一配置注册表预检会话权限。
 * 全部 7 个工具提供强结构化 output.schema（兼容 PTC 模式）、output.render、presentCall/presentResult 卡片，
 * 并自动从 `exec.agent.session` 解析当前会话 ID 与工作区 cwd。
 */
import fs from "node:fs";
import path from "node:path";
import { openStore } from "../lib/store.js";
import { readMustKeep, resolveSessionCwdFromProjCache } from "../lib/mustkeep.js";
import { renderWorkingSet } from "../lib/workset.js";
import { readColdSessionDigestAsync, buildDigestFromEvents, adoptColdSessionFile, defaultSessionsRoot } from "../lib/cold_sessions.js";
import { readSessionEventsNative } from "../lib/dsh_session_context.js";
import { resolveDataRoot, defaultBridgeDir } from "./paths.js";
import { readCachedText, readConfigSection } from "@resido/core/config";
import {
  CORE_TOOL_NAMES,
  TOOL_OUTPUT_SCHEMAS,
  executeStatus,
  executeReport,
  executeRecall,
  executeLive,
  executeIngest,
  executeWorkset,
  executeResult,
} from "@resido/core/tools";

export function gateState(bridgeDir) {
  const raw = readCachedText(path.join(resolveDataRoot(bridgeDir), "plugin_gate"));
  return raw != null ? raw.trim() : "off";
}

/** 契约 §1：sessionId = 会话文件的父目录名（纯字符串运算，不要求文件存在）。 */
export function sessionIdFromPath(sessionPath) {
  try {
    return path.basename(path.dirname(path.resolve(String(sessionPath || ""))));
  } catch (_err) {
    void _err;
    return "";
  }
}

/** 契约 §1 白名单匹配顺序：①完整 sessionId 精确匹配 → ②规范化绝对路径后缀匹配 → none。 */
export function matchSessionEntry(sessions, sessionPath) {
  const map = (sessions && typeof sessions === "object") ? sessions : {};
  const id = sessionIdFromPath(sessionPath);
  if (Object.prototype.hasOwnProperty.call(map, id)) {
    return { sessionId: id, matched: "exact", value: map[id] };
  }
  const norm = path.resolve(String(sessionPath || ""));
  for (const key of Object.keys(map)) {
    if (typeof key !== "string" || !key) continue;
    const pathLike = key.includes("/") || key.includes("\\");
    if (!pathLike) continue;
    const normKey = path.resolve(key);
    const bare = key.replace(/^([/\\])+/, "");
    if (normKey === norm || norm.endsWith(key) || norm.endsWith(path.sep + bare)
        || norm.startsWith(normKey + path.sep)
        || path.basename(normKey) === id) {
      return { sessionId: id, matched: "path", value: map[key] };
    }
  }
  return { sessionId: id, matched: "none", value: null };
}

const OBSERVE_LEGACY_SPECS = Object.freeze([{ file: "observe.json", kind: "json" }]);
const SESSIONS_LEGACY_SPECS = Object.freeze([{ file: "sessions.json", kind: "json" }]);

/** 观测模式：经 @resido/core/config 读取 settings.json[observe]（兼容 observe.json）；缺失/坏值=global（全局观测缺省）。 */
export function observeMode(bridgeDir) {
  const sec = readConfigSection(bridgeDir, "observe", OBSERVE_LEGACY_SPECS);
  const raw = sec.raw && typeof sec.raw === "object" ? sec.raw : null;
  if (raw && raw.mode === "allowlist") return "allowlist";
  return "global";
}

/** 会话级闸门预检：经 @resido/core/config 读取 settings.json[sessions]（兼容 sessions.json）名单 + observe 模式。 */
export function sessionGateCheck(bridgeDir, sessionPath) {
  const sec = readConfigSection(bridgeDir, "sessions", SESSIONS_LEGACY_SPECS);
  const raw = (sec.raw && typeof sec.raw === "object") ? sec.raw : {};
  const sessions = (raw && typeof raw.sessions === "object") ? raw.sessions : {};
  const def = raw && raw.default === "on" ? "on" : "off";
  const mode = observeMode(bridgeDir);
  const m = matchSessionEntry(sessions, sessionPath);
  const denied = {
    allowed: false, sessionId: m.sessionId, matched: m.matched, default: def, mode,
    reason: "该会话未开放（fail-closed）：会话 " + (m.sessionId || String(sessionPath || ""))
      + " 未在 ROOT/data/sessions.json 白名单开放",
  };
  if (m.matched === "none") {
    return mode === "global"
      ? { allowed: true, sessionId: m.sessionId, matched: "global", default: def, mode, reason: "" }
      : denied;
  }
  if (m.value === "on") {
    return { allowed: true, sessionId: m.sessionId, matched: m.matched, default: def, mode, reason: "" };
  }
  return denied;
}

/** 治理工具统一前置：总闸（plugin_gate）→ 会话白名单预检（有会话参数时）。 */
function toolGate(bridgeDir, sessionPath) {
  if (gateState(bridgeDir) !== "on") {
    return { ok: false, text: "Resido 插件开关=关闭（A/B 对比的对照侧）" };
  }
  if (sessionPath) {
    const g = sessionGateCheck(bridgeDir, sessionPath);
    if (!g.allowed) return { ok: false, text: g.reason };
  }
  return null;
}

function makeOutputSpec(schema) {
  return {
    schema,
    render: (_args, value) => [{
      type: "text",
      text: (value && typeof value.text === "string") ? value.text : JSON.stringify(value ?? {}),
    }],
  };
}

function makeCardPresenters(title, summarizeCall, summarizeResult) {
  return {
    presentCall: (args = {}) => ({
      title,
      summary: summarizeCall(args || {}),
    }),
    presentResult: (args = {}, result = {}) => ({
      title,
      status: result && result.ok === false ? "error" : "ok",
      summary: summarizeResult(args || {}, result || {}),
    }),
  };
}

function resolveExecutionContext(args, exec, deps) {
  const { store, sessionContextPort } = deps;
  const rawSession = String((args && args.session) || "").trim();
  const isPath = rawSession.includes("/") || rawSession.includes("\\");
  const execSess = (exec && exec.agent && exec.agent.session) || null;
  const execSid = String(
    (execSess && (execSess.id || execSess.sessionId))
    || (exec && exec.sessionId)
    || "",
  ).trim();
  const sid = rawSession ? (isPath ? sessionIdFromPath(rawSession) : rawSession) : execSid;
  const explicitCwd = String((args && args.cwd) || "").trim();
  const execCwd = String((execSess && execSess.header && execSess.header.cwd) || (execSess && execSess.cwd) || "").trim();
  let cwd = explicitCwd || execCwd || "";
  if (!cwd && sid && sessionContextPort && typeof sessionContextPort.resolveSessionCwd === "function") {
    try {
      cwd = String(sessionContextPort.resolveSessionCwd(execSess || sid) || "").trim();
    } catch (_err) {
      void _err;
    }
  }
  if (!cwd && sid && store && typeof store.getSessionProjectKey === "function") {
    try {
      cwd = String(store.getSessionProjectKey(sid) || "").trim();
    } catch (_err) {
      void _err;
    }
  }
  if (!cwd && sid) {
    cwd = resolveSessionCwdFromProjCache(sid) || "";
  }
  return {
    rawSession,
    isPath,
    sessionId: sid,
    cwd: cwd || null,
    signal: (exec && exec.signal) || null,
  };
}

const _registeredToolSvcs = new WeakMap();

export function registerTools(ctx, config) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== "function") {
    return () => {};
  }
  const prevReg = _registeredToolSvcs.get(ctx.tools);
  if (prevReg && typeof prevReg.dispose === "function") {
    prevReg.dispose();
  }
  const regToken = Symbol("resido-tools");

  const bridgeDir = (config && config.bridgeDir) || defaultBridgeDir();
  const injectedStore = (config && config.store) || null;
  const sessionContextPort = (config && config.sessionContextPort) || null;
  const getSessionQuery = () => {
    if (config && config.sessionQuery) return config.sessionQuery;
    try {
      return ctx.sessionQuery ?? (typeof ctx.get === "function" ? ctx.get("sessionQuery") : null) ?? null;
    } catch (_err) {
      void _err;
      return null;
    }
  };
  const getStore = () => injectedStore || openStore(bridgeDir);
  const canonicalPath = (p) => {
    const abs = path.resolve(String(p || ""));
    try { return fs.realpathSync(abs); } catch (_err) { void _err; }
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(canonicalPath(parent), path.basename(abs));
  };
  const resolveAllowedSessionFile = (rawPath) => {
    const allowedRootRaw = (config && config.sessionsRoot) || defaultSessionsRoot();
    const allowedRoot = canonicalPath(allowedRootRaw);
    const resolvedFile = canonicalPath(rawPath);
    if (!resolvedFile.startsWith(allowedRoot + path.sep)) {
      return { ok: false, error: "会话文件路径越界，拒绝读取（仅允许访问 sessionsRoot 目录内会话文件）" };
    }
    return { ok: true, resolvedFile };
  };

  const tools = {
    resido_status: {
      name: "resido_status",
      description: "Resido 状态与 SQLite/守门概况。",
      timeoutMs: 10000,
      parameters: { type: "object", additionalProperties: false, properties: {} },
      output: makeOutputSpec(TOOL_OUTPUT_SCHEMAS.resido_status),
      ...makeCardPresenters(
        "Resido 状态",
        () => "读取治理状态与 SQLite 概况",
        (_a, r) => `记忆 ${r.activeMemories ?? 0} 条 · 换页 ${r.checkpoints ?? 0} 次 · 闸门 ${r.gate ?? "-"}`,
      ),
      execute: async (_a, exec) => executeStatus({
        store: getStore(),
        gateState: gateState(bridgeDir),
        readMustKeep,
        signal: (exec && exec.signal) || null,
      }),
    },
    resido_report: {
      name: "resido_report",
      description: "会话治理报告：Token 节省率、工作集构成与换页统计。",
      timeoutMs: 15000,
      parameters: {
        type: "object", additionalProperties: false,
        properties: { session: { type: "string", description: "会话 ID 或文件路径（省略时自动取当前会话）" } },
      },
      output: makeOutputSpec(TOOL_OUTPUT_SCHEMAS.resido_report),
      ...makeCardPresenters(
        "Resido 治理报告",
        (a) => a.session ? `会话 ${a.session}` : "当前会话",
        (_a, r) => r.ok === false ? (r.text || "失败") : `常驻 ~${r.workingSetTokens ?? 0} tok · 换页 ${r.appliedCheckpoints ?? 0} 次 · 省 ${r.savePct ?? 0}%`,
      ),
      execute: async (a = {}, exec) => {
        const store = getStore();
        const ec = resolveExecutionContext(a, exec, { store, sessionContextPort });
        const denied = toolGate(bridgeDir, ec.rawSession || ec.sessionId || null);
        if (denied) return denied;
        if (!ec.sessionId) return { ok: false, text: "缺少 session 参数且当前无活跃会话" };
        const sq = getSessionQuery();
        const readColdDigest = (ec.isPath || sq)
          ? async () => {
              if (sq) {
                const native = await readSessionEventsNative({ sessionQuery: sq, sessionId: ec.sessionId, maxEvents: 12000 });
                if (native && Array.isArray(native.events)) {
                  return buildDigestFromEvents(native.events, { maxEvents: 12000, cwd: native.cwd || null });
                }
              }
              if (ec.isPath) {
                const fence = resolveAllowedSessionFile(ec.rawSession);
                if (fence.ok && fs.existsSync(fence.resolvedFile)) {
                  return readColdSessionDigestAsync(fence.resolvedFile, { maxEvents: 12000 });
                }
              }
              return null;
            }
          : null;
        return executeReport({
          store,
          args: a,
          sessionId: ec.sessionId,
          cwd: ec.cwd,
          readMustKeep,
          renderWorkingSet,
          readColdDigest,
          signal: ec.signal,
        });
      },
    },
    resido_recall: {
      name: "resido_recall",
      description: "按线索检索结构化记忆（FTS5 + 中文子串）。",
      timeoutMs: 10000,
      parameters: {
        type: "object", additionalProperties: false, required: ["cue"],
        properties: {
          session: { type: "string", description: "会话 ID 或路径（省略时自动取当前会话）" },
          cue: { type: "string", description: "检索线索" },
        },
      },
      output: makeOutputSpec(TOOL_OUTPUT_SCHEMAS.resido_recall),
      ...makeCardPresenters(
        "Resido 记忆召回",
        (a) => `检索「${a.cue || ""}」`,
        (_a, r) => r.ok === false ? (r.text || "失败") : `命中 ${r.count ?? 0} 条`,
      ),
      execute: async (a = {}, exec) => {
        const store = getStore();
        const ec = resolveExecutionContext(a, exec, { store, sessionContextPort });
        const denied = toolGate(bridgeDir, ec.rawSession || ec.sessionId || null);
        if (denied) return denied;
        return executeRecall({
          store,
          args: a,
          sessionId: ec.sessionId,
          cwd: ec.cwd,
          signal: ec.signal,
        });
      },
    },
    resido_live: {
      name: "resido_live",
      description: "读取会话最小工作集（必保留 + 锁定 + 6 槽）。",
      timeoutMs: 10000,
      parameters: {
        type: "object", additionalProperties: false,
        properties: {
          session: { type: "string", description: "会话 ID/路径（可省略，自动取当前会话）" },
        },
      },
      output: makeOutputSpec(TOOL_OUTPUT_SCHEMAS.resido_live),
      ...makeCardPresenters(
        "Resido 活工作集",
        (a) => a.session ? `会话 ${a.session}` : "当前会话",
        (_a, r) => r.ok === false ? (r.text || "失败") : `~${r.tokens ?? 0} tok · ${r.itemsCount ?? 0} 条记忆`,
      ),
      execute: async (a = {}, exec) => {
        const store = getStore();
        const ec = resolveExecutionContext(a, exec, { store, sessionContextPort });
        const denied = toolGate(bridgeDir, ec.rawSession || ec.sessionId || null);
        if (denied) return denied;
        return executeLive({
          store,
          sessionId: ec.sessionId,
          cwd: ec.cwd,
          readMustKeep,
          renderWorkingSet,
          signal: ec.signal,
        });
      },
    },
    resido_ingest: {
      name: "resido_ingest",
      description: "只读预览或导入历史冷会话约束至 SQLite。",
      timeoutMs: 45000,
      parameters: {
        type: "object", additionalProperties: false, required: ["session"],
        properties: {
          session: { type: "string", description: "冷会话 ID 或文件路径" },
          apply: { type: "boolean", description: "落库开关（默认 dry-run）" },
          promoteProject: { type: "boolean", description: "提升为 project 域" },
        },
      },
      output: makeOutputSpec(TOOL_OUTPUT_SCHEMAS.resido_ingest),
      ...makeCardPresenters(
        "Resido 冷会话导入",
        (a) => `${a.apply ? "导入" : "预览"} ${a.session || ""}`,
        (_a, r) => r.ok === false ? (r.error || r.text || "失败") : (r.dryRun ? `预览候选 ${(r.candidates || []).length} 条` : `已导入 ${r.importedCount ?? 0} 条`),
      ),
      execute: async (a = {}, exec) => {
        const denied = toolGate(bridgeDir, a.session);
        if (denied) return denied;
        const rawTarget = String(a.session || "").trim();
        const isPath = rawTarget.includes("/") || rawTarget.includes("\\");
        const sq = getSessionQuery();
        let resolvedFile = "";
        let targetSid = isPath ? sessionIdFromPath(rawTarget) : rawTarget;
        if (isPath) {
          const fence = resolveAllowedSessionFile(rawTarget);
          if (!fence.ok) return { ok: false, error: fence.error, text: `〔resido_ingest 失败〕${fence.error}` };
          resolvedFile = fence.resolvedFile;
        } else if (!sq) {
          return { ok: false, error: "无 sessionQuery 服务时必须提供冷会话文件路径", text: "〔resido_ingest 失败〕无 sessionQuery 服务时必须提供冷会话文件路径" };
        }
        const llm = ctx && (ctx.llm ?? (typeof ctx.get === "function" && ctx.get("llm")));
        return executeIngest({
          args: a,
          signal: (exec && exec.signal) || null,
          adoptColdSession: ({ promoteProject, dryRun }) => adoptColdSessionFile({
            filePath: resolvedFile || undefined,
            sessionId: targetSid || undefined,
            sessionQuery: sq,
            store: getStore(),
            llm,
            bridgeDir,
            config,
            promoteProject,
            dryRun,
          }),
        });
      },
    },
    resido_workset: {
      name: "resido_workset",
      description: "生成子代理精简工作集（锁定约束 + 线索召回）。",
      timeoutMs: 10000,
      parameters: {
        type: "object", additionalProperties: false, required: ["task"],
        properties: {
          task: { type: "string", description: "任务线索" },
          budget: { type: "number", description: "召回预算 tok（默认 300）" },
          agent: { type: "string", description: "agent 名" },
          session: { type: "string", description: "父会话 ID/路径" },
          cwd: { type: "string", description: "工作区路径" },
        },
      },
      output: makeOutputSpec(TOOL_OUTPUT_SCHEMAS.resido_workset),
      ...makeCardPresenters(
        "Resido 子代理工作集",
        (a) => `任务「${String(a.task || "").slice(0, 40)}」`,
        (_a, r) => r.ok === false ? (r.text || "失败") : `受保护 ${r.protectedCount ?? 0} 条 · 召回 ${r.recalledCount ?? 0} 条`,
      ),
      execute: async (a = {}, exec) => {
        const store = getStore();
        const ec = resolveExecutionContext(a, exec, { store, sessionContextPort });
        const denied = toolGate(bridgeDir, ec.rawSession || null);
        if (denied) return denied;
        return executeWorkset({
          store,
          args: a,
          sessionId: ec.sessionId,
          cwd: ec.cwd,
          signal: ec.signal,
        });
      },
    },
    resido_result: {
      name: "resido_result",
      description: "回流子代理结论至 SQLite 工作记忆。",
      timeoutMs: 10000,
      parameters: {
        type: "object", additionalProperties: false, required: ["result"],
        properties: {
          result: { type: "string", description: "结论内容" },
          agent: { type: "string", description: "agent 名" },
          session: { type: "string", description: "目标父会话 ID/路径" },
          cwd: { type: "string", description: "工作区路径" },
        },
      },
      output: makeOutputSpec(TOOL_OUTPUT_SCHEMAS.resido_result),
      ...makeCardPresenters(
        "Resido 结论回流",
        (a) => `[${a.agent || "unattributed"}] ${String(a.result || "").slice(0, 40)}`,
        (_a, r) => r.ok === false ? (r.text || "失败") : `已入库 id=${r.id || "-"}`,
      ),
      execute: async (a = {}, exec) => {
        const store = getStore();
        const ec = resolveExecutionContext(a, exec, { store, sessionContextPort });
        const denied = toolGate(bridgeDir, ec.rawSession || null);
        if (denied) return denied;
        return executeResult({
          store,
          args: a,
          sessionId: ec.sessionId,
          cwd: ec.cwd,
          signal: ec.signal,
        });
      },
    },
  };

  const toolProfile = (config && config.toolProfile === "full") ? "full" : "core";
  const selectedTools = toolProfile === "core"
    ? CORE_TOOL_NAMES.map((n) => tools[n]).filter(Boolean)
    : Object.values(tools);
  const disposers = selectedTools.map((t) => ctx.tools.register(t));
  const dispose = () => {
    const cur = _registeredToolSvcs.get(ctx.tools);
    if (!cur || cur.token !== regToken) return;
    _registeredToolSvcs.delete(ctx.tools);
    disposers.forEach((d) => { try { d(); } catch (_err) { void _err; } });
  };
  _registeredToolSvcs.set(ctx.tools, { token: regToken, dispose });
  return dispose;
}
