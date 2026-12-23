/** core/tools.js — Resido 纯 Node + SQLite Agent 工具集（零 Python 子进程）。
 * 闸门语义：plugin_gate=off 时工具返回"已关闭"；plugin_gate=on 时按 ROOT/data/sessions.json
 * 与 observe.json 预检会话权限，所有读写均严格走 SQLite + project_key 隔离。
 */
import fs from "node:fs";
import path from "node:path";
import { openStore } from "../lib/store.js";
import { readMustKeep, resolveSessionCwdFromProjCache } from "../lib/mustkeep.js";
import { renderWorkingSet } from "../lib/workset.js";
import { readColdSessionDigestAsync, adoptColdSessionFile, defaultSessionsRoot } from "../lib/cold_sessions.js";
import { resolveDataRoot, defaultBridgeDir } from "./paths.js";
import { readCachedText, readConfigSection } from "@resido/core/config";

export function gateState(bridgeDir) {
  const raw = readCachedText(path.join(resolveDataRoot(bridgeDir), "plugin_gate"));
  return raw != null ? raw.trim() : "off";
}

/** 契约 §1：sessionId = 会话文件的父目录名（纯字符串运算，不要求文件存在）。 */
export function sessionIdFromPath(sessionPath) {
  try {
    return path.basename(path.dirname(path.resolve(String(sessionPath || ""))));
  } catch {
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
    return { text: "Resido 插件开关=关闭（A/B 对比的对照侧）" };
  }
  if (sessionPath) {
    const g = sessionGateCheck(bridgeDir, sessionPath);
    if (!g.allowed) return { text: g.reason };
  }
  return null;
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
  const getStore = () => injectedStore || openStore(bridgeDir);
  const canonicalPath = (p) => {
    const abs = path.resolve(String(p || ""));
    try { return fs.realpathSync(abs); } catch {}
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
      parameters: { type: "object", additionalProperties: false, properties: {} },
      output: {
        schema: { type: "object", properties: { text: { type: "string" } } },
        render: (_a, v) => [{ type: "text", text: v?.text ?? "" }],
      },
      execute: async () => {
        const store = getStore();
        const st = store.stats();
        const gs = store.getGateSummary();
        const mk = readMustKeep();
        const lines = [
          `[plugin_gate=${gateState(bridgeDir)}] [engine=v2-sqlite]`,
          `SQLite: ${st.dbPath} (${(st.dbBytes / 1024).toFixed(1)} KB)`,
          `活跃记忆: ${st.activeMemories} 条（人工锁定 ${st.lockedMemories} 条，自动保护 ${st.autoProtectedMemories} 条）`,
          `换页记录: ${st.checkpoints} 次 · 守门判定: ${gs.checks} 次（optimal=${gs.optimal}, suboptimal=${gs.suboptimal}, avg=${gs.avgMs}ms）`,
          `必保留源: ${mk.status}（未结 ${mk.total} 条）`,
        ];
        return { text: lines.join("\n") };
      },
    },
    resido_report: {
      name: "resido_report",
      description: "会话治理报告：Token 节省率、工作集构成与换页统计。",
      parameters: {
        type: "object", additionalProperties: false, required: ["session"],
        properties: { session: { type: "string", description: "会话 ID 或文件路径" } },
      },
      output: {
        schema: { type: "object", properties: { text: { type: "string" } } },
        render: (_a, v) => [{ type: "text", text: v?.text ?? "" }],
      },
      execute: async (a) => {
        const denied = toolGate(bridgeDir, a.session);
        if (denied) return denied;
        const store = getStore();
        const rawSession = String(a.session || "").trim();
        const isPath = rawSession.includes("/") || rawSession.includes("\\");
        const sid = isPath ? sessionIdFromPath(rawSession) : rawSession;
        const sessCwd = (typeof store.getSessionProjectKey === "function" && store.getSessionProjectKey(sid))
          || resolveSessionCwdFromProjCache(sid)
          || undefined;
        const mems = store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 200 });
        const ownMems = mems.filter((m) => m.sessionId === sid);
        const lockedCnt = mems.filter((m) => m.userLocked).length;
        const autoProtCnt = mems.filter((m) => !m.userLocked && m.autoProtected).length;
        const bySlot = {};
        for (const m of mems) bySlot[m.slot] = (bySlot[m.slot] || 0) + 1;
        const mk = readMustKeep({ sessionId: sid, cwd: sessCwd, store });
        const ws = renderWorkingSet({ mustKeep: mk, memories: mems });
        const cks = store.listCheckpoints({ sessionId: sid, limit: 100 });
        const appliedCks = cks.filter((c) => c.status === "applied");
        const savedTok = appliedCks.reduce((acc, c) => acc + Math.max(0, (c.beforeTokens || 0) - (c.afterTokens || 0)), 0);
        const beforeSum = appliedCks.reduce((acc, c) => acc + (c.beforeTokens || 0), 0);
        const savePct = beforeSum > 0 ? ((savedTok / beforeSum) * 100).toFixed(1) : "0.0";
        const gs = store.getGateSummary(sid);
        const rs = store.getRecallSummary(sid);
        const slotStr = Object.entries(bySlot).map(([k, v]) => `${k}=${v}`).join(", ") || "无";
        const lines = [
          `〔Resido 治理报告 · session=${sid || rawSession} · engine=v2-sqlite〕`,
          `工作集常驻：~${ws.tokens} tok（可用记忆 ${mems.length} 条，本会话 ${ownMems.length} 条；🔒锁定 ${lockedCnt}，🛡️自动保护 ${autoProtCnt}）`,
          `槽位分布：${slotStr}`,
          `换页统计：共 ${cks.length} 条记录（实际换页 ${appliedCks.length} 次，累计净省 ${savedTok} tok / ${savePct}%）`,
        ];
        if (appliedCks[0]) {
          const c0 = appliedCks[0];
          lines.push(`最近换页：${c0.distillMode || "distill"} (${c0.beforeTokens || 0} → ${c0.afterTokens || 0} tok，触发：${c0.triggerSource || "-"})`);
        }
        lines.push(`守门判定：${gs.checks} 次（optimal=${gs.optimal}, suboptimal=${gs.suboptimal}, avg=${gs.avgMs}ms）`);
        lines.push(`自动召回：注入 ${rs.injectedCount || 0} 次，命中条目 ${rs.totalHits || 0} 条`);
        if (!cks.length && isPath) {
          const fence = resolveAllowedSessionFile(rawSession);
          if (fence.ok && fs.existsSync(fence.resolvedFile)) {
            const dg = await readColdSessionDigestAsync(fence.resolvedFile, { maxEvents: 12000 });
            if (dg.ok) {
              lines.push(`磁盘冷会话概况：${dg.totalEvents} 条事件 / ${dg.realTurns} 轮真人对话 / ${dg.toolResults} 条工具返回（尚未入库，可用 resido_ingest 导入）`);
            }
          }
        }
        return { text: lines.join("\n") };
      },
    },
    resido_recall: {
      name: "resido_recall",
      description: "按线索检索结构化记忆（FTS5 + 中文子串）。",
      parameters: {
        type: "object", additionalProperties: false, required: ["session", "cue"],
        properties: {
          session: { type: "string", description: "会话 ID 或路径" },
          cue: { type: "string", description: "检索线索" },
        },
      },
      output: {
        schema: { type: "object", properties: { text: { type: "string" } } },
        render: (_a, v) => [{ type: "text", text: v?.text ?? "" }],
      },
      execute: async (a) => {
        const denied = toolGate(bridgeDir, a.session);
        if (denied) return denied;
        const store = getStore();
        const rawSession = String(a.session || "").trim();
        const sid = (rawSession.includes("/") || rawSession.includes("\\")) ? sessionIdFromPath(rawSession) : rawSession;
        const sessCwd = sid
          ? ((typeof store.getSessionProjectKey === "function" && store.getSessionProjectKey(sid))
             || resolveSessionCwdFromProjCache(sid)
             || undefined)
          : undefined;
        const hits = store.searchMemories(a.cue, { sessionId: sid || undefined, projectKey: sessCwd, limit: 15 });
        if (!hits.length) return { text: `（未在 v2 记忆库中命中「${a.cue}」）` };
        const lines = hits.map((m, i) =>
          `${i + 1}. [${m.slot}${m.userLocked ? "|🔒锁定" : ""}|${m.scope}] ${m.content}`
          + (m.sourceSeqs && m.sourceSeqs.length ? ` (seq:${m.sourceSeqs.slice(-4).join(",")})` : "")
        );
        return { text: `〔Resido 召回 · 命中 ${hits.length} 条〕\n` + lines.join("\n") };
      },
    },
    resido_live: {
      name: "resido_live",
      description: "读取会话最小工作集（必保留 + 锁定 + 6 槽）。",
      parameters: {
        type: "object", additionalProperties: false,
        properties: {
          session: { type: "string", description: "会话 ID/路径（可省略）" },
        },
      },
      output: {
        schema: { type: "object", properties: { text: { type: "string" } } },
        render: (_a, v) => [{ type: "text", text: v?.text ?? "" }],
      },
      execute: async (a) => {
        const denied = toolGate(bridgeDir, a.session);
        if (denied) return denied;
        const store = getStore();
        const sid = a.session
          ? ((String(a.session).includes("/") || String(a.session).includes("\\")) ? sessionIdFromPath(a.session) : String(a.session))
          : ((store.listSessionSummaries()[0] || {}).sessionId || undefined);
        const sessCwd = sid
          ? ((typeof store.getSessionProjectKey === "function" && store.getSessionProjectKey(sid))
             || resolveSessionCwdFromProjCache(sid)
             || undefined)
          : undefined;
        const mems = store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 100 });
        const mk = readMustKeep(sid ? { sessionId: sid, cwd: sessCwd, store } : {});
        const ws = renderWorkingSet({ mustKeep: mk, memories: mems });
        return {
          text: `〔Resido 活工作集 · session=${sid || "global"} · ~${ws.tokens} tok · ${ws.counts.total} 条记忆（锁定 ${ws.counts.locked}）〕\n\n`
            + (ws.text || "（当前会话尚无结构化记忆）"),
        };
      },
    },
    resido_ingest: {
      name: "resido_ingest",
      description: "只读预览或导入历史冷会话约束至 SQLite。",
      parameters: {
        type: "object", additionalProperties: false, required: ["session"],
        properties: {
          session: { type: "string", description: "冷会话文件路径" },
          apply: { type: "boolean", description: "落库开关（默认 dry-run）" },
          promoteProject: { type: "boolean", description: "提升为 project 域" },
        },
      },
      output: {
        schema: { type: "object", properties: { text: { type: "string" } } },
        render: (_a, v) => [{ type: "text", text: v?.text ?? "" }],
      },
      execute: async (a) => {
        const denied = toolGate(bridgeDir, a.session);
        if (denied) return denied;
        const fence = resolveAllowedSessionFile(String(a.session || "").trim());
        if (!fence.ok) return { text: `〔resido_ingest 失败〕${fence.error}` };
        const llm = ctx && (ctx.llm ?? (typeof ctx.get === "function" && ctx.get("llm")));
        const res = await adoptColdSessionFile({
          filePath: fence.resolvedFile,
          store: getStore(),
          llm,
          bridgeDir,
          config,
          promoteProject: !!a.promoteProject,
          dryRun: !a.apply,
        });
        if (!res.ok) return { text: `〔resido_ingest 失败〕${res.error || "未知错误"}` };
        if (res.dryRun) {
          const lines = [
            `〔Resido 冷会话预览 · dry-run · session=${res.sessionId} · mode=${res.mode}〕`,
            `扫描：${res.totalEvents} 条事件 / ${res.realTurns} 轮真人对话 / ${res.toolResults} 条工具返回 / ${res.priorSummaries} 份历史摘要（${res.durationMs}ms）`,
            `拟提取高价值记忆 ${res.candidates.length} 条：`,
            ...res.candidates.slice(0, 12).map((c, i) => `  ${i + 1}. [${c.slot}] ${c.content}`),
          ];
          return { text: lines.join("\n") };
        }
        const lines = [
          `〔Resido 冷会话导入完成 · session=${res.sessionId} · mode=${res.mode} · scope=${res.scope}〕`,
          `新导入 ${res.importedCount} 条，去重跳过 ${res.skippedDup} 条，耗时 ${res.durationMs}ms（原会话文件只读未改）`,
          ...(res.imported || []).slice(0, 12).map((m, i) => `  ${i + 1}. [${m.slot}${m.autoProtected ? "|🛡️自动保护" : ""}] ${m.content}`),
        ];
        return { text: lines.join("\n") };
      },
    },
    resido_workset: {
      name: "resido_workset",
      description: "生成子代理精简工作集（锁定约束 + 线索召回）。",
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
      output: {
        schema: { type: "object", properties: { text: { type: "string" } } },
        render: (_a, v) => [{ type: "text", text: v?.text ?? "" }],
      },
      execute: async (a) => {
        const denied = toolGate(bridgeDir, a.session || null);
        if (denied) return denied;
        const store = getStore();
        const budget = Math.max(100, Number(a.budget) || 300);
        const rawSess = String(a.session || "").trim();
        const sid = rawSess ? ((rawSess.includes("/") || rawSess.includes("\\")) ? sessionIdFromPath(rawSess) : rawSess) : undefined;
        const projKey = String(a.cwd || "").trim()
          || (sid && ((typeof store.getSessionProjectKey === "function" && store.getSessionProjectKey(sid)) || resolveSessionCwdFromProjCache(sid)))
          || undefined;
        const protectedMems = typeof store.getProtectedMemories === "function"
          ? store.getProtectedMemories(sid || "", { projectKey: projKey })
          : store.listMemories({ sessionId: sid, projectKey: projKey, status: "active", lockedOnly: true, limit: 30 });
        const hits = store.searchMemories(a.task, { sessionId: sid, projectKey: projKey, limit: 20 });
        const lockedIds = new Set(protectedMems.map((m) => m.id));
        const lines = [];
        if (protectedMems.length) {
          lines.push("〔必须遵守的受保护约束〕");
          for (const m of protectedMems.slice(0, 30)) {
            lines.push("  - " + (m.userLocked ? "[🔒] " : "[🛡️] ") + m.content);
          }
        }
        const cueLines = [];
        let usedTok = 0;
        for (const h of hits) {
          if (lockedIds.has(h.id)) continue;
          const tok = Math.ceil(h.content.length / 2);
          if (usedTok + tok > budget && cueLines.length > 0) break;
          cueLines.push(`  - [${h.slot}] ${h.content}`);
          usedTok += tok;
        }
        if (cueLines.length) {
          lines.push("〔任务相关上下文召回〕", ...cueLines);
        }
        return { text: lines.join("\n") || "（暂无相关工作集记忆）" };
      },
    },
    resido_result: {
      name: "resido_result",
      description: "回流子代理结论至 SQLite 工作记忆。",
      parameters: {
        type: "object", additionalProperties: false, required: ["result"],
        properties: {
          result: { type: "string", description: "结论内容" },
          agent: { type: "string", description: "agent 名" },
          session: { type: "string", description: "目标父会话 ID/路径" },
          cwd: { type: "string", description: "工作区路径" },
        },
      },
      output: {
        schema: { type: "object", properties: { text: { type: "string" } } },
        render: (_a, v) => [{ type: "text", text: v?.text ?? "" }],
      },
      execute: async (a) => {
        const denied = toolGate(bridgeDir, a.session || null);
        if (denied) return denied;
        const agent = String(a.agent || "").trim() || "unattributed";
        const store = getStore();
        const rawSess = String(a.session || "").trim();
        const explicitSid = rawSess ? ((rawSess.includes("/") || rawSess.includes("\\")) ? sessionIdFromPath(rawSess) : rawSess) : "";
        const topSess = explicitSid || (store.listSessionSummaries()[0] || {}).sessionId || "project";
        const projKey = String(a.cwd || "").trim()
          || (topSess !== "project" && ((typeof store.getSessionProjectKey === "function" && store.getSessionProjectKey(topSess)) || resolveSessionCwdFromProjCache(topSess)))
          || undefined;
        const rec = store.createMemory({
          sessionId: topSess,
          scope: topSess === "project" ? "project" : "session",
          projectKey: projKey,
          slot: "progress",
          content: `[${agent}] ${String(a.result || "").trim()}`,
          origin: "subagent",
          userLocked: false,
        });
        return { text: `已回流子代理结论至 v2 记忆库（id=${rec.id}, session=${rec.sessionId}, agent=${agent}）` };
      },
    },
  };

  const toolProfile = (config && config.toolProfile === "core") ? "core" : "full";
  const CORE_TOOL_NAMES = ["resido_status", "resido_recall", "resido_live"];
  const selectedTools = toolProfile === "core"
    ? CORE_TOOL_NAMES.map((n) => tools[n]).filter(Boolean)
    : Object.values(tools);
  const disposers = selectedTools.map((t) => ctx.tools.register(t));
  const dispose = () => {
    const cur = _registeredToolSvcs.get(ctx.tools);
    if (!cur || cur.token !== regToken) return;
    _registeredToolSvcs.delete(ctx.tools);
    disposers.forEach((d) => { try { d(); } catch {} });
  };
  _registeredToolSvcs.set(ctx.tools, { token: regToken, dispose });
  return dispose;
}
