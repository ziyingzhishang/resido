/** lib/subagent.js — ContextLedger v2.5 子代理（Subagent）Push-First 自动治理引擎。
 *
 * 宿主协议实证（DSH typert.host.js:1707 & :1775）：
 *   1. 子代理识别：SessionHeader 携带 { origin: 'subagent', parentSession?: SessionId }；
 *   2. 启动自动注入（Push-First Page-In）：挂在 agent/pre-step（{ global: true }），在子代理
 *      step===1 时自动将父会话的精简工作集（Tier 0 必保留 + user_locked + goal/constraint/decision，
 *      硬帽 <=900 tok）经 DSH 原生 source: { kind: 'runtime-context', form: 'recall' } 注入，
 *      彻底告别子代理靠自觉调 ledger_workset 的 pull 模式；
 *   3. 结束自动回流（Auto-Ingest）：监听父会话 session/event 中 source.kind === 'subagent-settled'
 *      事件，去重后自动写入父会话 SQLite memories（slot='progress', origin='subagent'），
 *      携带 source_seqs 原文指针与语义 tags，供父会话后续换页与 Push 召回自动消费。
 */
import crypto from "node:crypto";
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile } from "./distill.js";
import { readMustKeep } from "./mustkeep.js";
import { renderWorkingSet } from "./workset.js";
import { memorySimilarity } from "./store.js";
import { isRealUserEvent } from "./compact.js";

export const SUBAGENT_WORKSET_OPEN = "<resido-parent-workset";
export const SUBAGENT_WORKSET_CLOSE = "</resido-parent-workset>";
export const LEGACY_SUBAGENT_WORKSET_OPEN = "<contextledger-parent-workset";
export const DEFAULT_SUBAGENT_MAX_TOKENS = 900;

function messageText(m) {
  if (!m) return "";
  const d = m.data || m;
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("\n");
  }
  return "";
}

/** 识别子代理会话并提取父会话 ID（兼容 session.header 与扁平测试桩）。 */
export function resolveSubagentMeta(session) {
  if (!session || typeof session !== "object") return { isSubagent: false, parentSessionId: null, sessionId: "" };
  const hdr = (session.header && typeof session.header === "object") ? session.header : {};
  const origin = hdr.origin ?? session.origin ?? null;
  const parentSessionId = hdr.parentSession ?? hdr.parentSessionId ?? session.parentSession ?? session.parentSessionId ?? null;
  const sessionId = String(session.id || session.sessionId || hdr.id || "");
  const isSubagent = origin === "subagent" && !!parentSessionId;
  return {
    isSubagent,
    parentSessionId: parentSessionId ? String(parentSessionId) : null,
    sessionId,
    agentPreset: hdr.agentPreset || null,
  };
}

/** 从父会话 SQLite 组装精简高信噪比工作集块（硬帽 <=900 tok，优先 Tier 0 + 约束 + 决策）。 */
export function buildParentWorksetBlock({ parentSessionId, projectKey = undefined, store, mustKeepFn = readMustKeep, resolveSessionCwd = null, maxTokens = DEFAULT_SUBAGENT_MAX_TOKENS }) {
  if (!parentSessionId || !store || typeof store.listMemories !== "function") return null;
  const memories = store.listMemories({ sessionId: parentSessionId, projectKey, status: "active", includeShared: true, limit: 120 });
  let mk = { status: "no-source", lines: [], markers: [], peerLines: [] };
  // 子代理只继承父会话自身未结必保留项（includePeerProject=false，避免被同项目其他平行会话带偏）
  try {
    mk = (mustKeepFn || readMustKeep)({
      sessionId: parentSessionId,
      cwd: projectKey,
      store,
      resolveSessionCwd,
      includePeerProject: false,
    });
  } catch { /* fail-soft */ }

  // 子代理仅需最高价值槽位（必保留、人工锁定、目标、约束、决策、待确认、下一步），剔除冗余历史进展并施加更紧单槽基数帽
  const focused = memories.filter((m) => m.userLocked || ["goal", "constraint", "decision", "next_step", "open_issue"].includes(m.slot));
  if (!focused.length && !(mk && mk.status === "ok" && mk.lines && mk.lines.length)) return null;

  const rendered = renderWorkingSet({
    mustKeep: mk,
    memories: focused,
    maxTokens,
    slotCaps: { goal: 1, constraint: 5, decision: 4, progress: 0, open_issue: 3, next_step: 1, note: 0 },
  });
  if (!rendered.text) return null;

  const block = [
    `${SUBAGENT_WORKSET_OPEN} parent="${parentSessionId}">`,
    "以下为 Resido 自动从父会话注入的精简工作集（硬约束与关键决策须严格遵守，无需重复确认）：",
    rendered.text,
    SUBAGENT_WORKSET_CLOSE,
  ].join("\n");

  return {
    text: block,
    tokens: rendered.tokens + 35,
    counts: rendered.counts,
    schema: rendered.schema,
  };
}

/** 清洗子代理结算摘要（剥离多余标签与空白，压至 <=260 字）。 */
export function extractSubagentSettlementSummary(event) {
  if (!event || event.type !== "user/message") return null;
  const d = event.data || {};
  const src = d.source || {};
  if (src.kind !== "subagent-settled") return null;
  const senderSessionId = String(src.senderSessionId || "").trim();
  const rawSummary = String(src.summary || "").trim() || messageText(event).trim();
  const cleaned = rawSummary
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length < 6) return null;
  const body = cleaned.length > 240 ? cleaned.slice(0, 239) + "…" : cleaned;
  const shortId = senderSessionId ? senderSessionId.replace(/^session-/, "").slice(0, 8) : "sub";
  return {
    senderSessionId,
    shortId,
    content: `[子代理 ${shortId}] ${body}`,
    tags: ["子代理", shortId].filter(Boolean),
  };
}

/**
 * 创建子代理 Push-First 治理器：
 *   - middleware(payload, next)：子代理首次推理自动注入父会话精简工作集；
 *   - onSessionEvent(session, event)：父会话收到 subagent-settled 时自动去重回流为结构化 progress 记忆。
 */
export function createSubagentGovernor(opts) {
  const {
    bridgeDir,
    store,
    mustKeepFn = readMustKeep,
    resolveSessionCwd = null,
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    sessionFileFn = defaultSessionFile,
    maxTokens = DEFAULT_SUBAGENT_MAX_TOKENS,
    log = () => {},
  } = opts || {};

  const injectedSubagents = new Set();
  const stats = { injectedCount: 0, ingestedCount: 0 };

  function hasParentWorkset(msgs, session) {
    const hasTag = (t) => t.includes(SUBAGENT_WORKSET_OPEN) || t.includes(LEGACY_SUBAGENT_WORKSET_OPEN);
    for (const m of msgs || []) {
      if (hasTag(messageText(m))) return true;
    }
    try {
      const nodes = Array.from((session && session.surface && session.surface.nodes) || []);
      for (const sq of nodes.slice(0, 20)) {
        const ev = session.eventAt(sq);
        if (ev && hasTag(messageText(ev))) return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  async function middleware(payload, next) {
    const decision = await next();
    try {
      if (!decision || decision.kind !== "enter") return decision;
      if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision;
      if (payload && payload.step !== undefined && Number(payload.step) !== 1) return decision;
      if (!store || gateStateFn(bridgeDir) !== "on") return decision;

      const session = payload && payload.agent && payload.agent.session;
      const meta = resolveSubagentMeta(session);
      if (!meta.isSubagent || !meta.parentSessionId || !meta.sessionId) return decision;
      if (injectedSubagents.has(meta.sessionId) || hasParentWorkset(decision.messages, session)) return decision;

      // 白名单检查沿用父会话权限（父会话开放则其子代理自动继承治理）
      const parentPath = sessionFileFn(meta.parentSessionId);
      if (parentPath) {
        const g = sessionGateFn(bridgeDir, parentPath);
        if (!g || !g.allowed) return decision;
      }

      const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const built = buildParentWorksetBlock({
        parentSessionId: meta.parentSessionId,
        projectKey: sessCwd,
        store,
        mustKeepFn,
        resolveSessionCwd,
        maxTokens,
      });
      if (!built || !built.text) return decision;

      let insertIdx = decision.messages.length;
      for (let i = decision.messages.length - 1; i >= 0; i--) {
        const m = decision.messages[i];
        const src = (m && (m.source || (m.data && m.data.source))) || {};
        if (src.kind === "user" || isRealUserEvent({ type: "user/message", data: (m && m.data) || m })) {
          insertIdx = i + 1;
          break;
        }
      }

      const injectMsg = {
        id: crypto.randomUUID(),
        role: "user",
        source: { kind: "runtime-context", form: "recall" },
        content: [{ type: "text", text: built.text }],
      };
      const nextMessages = decision.messages.slice();
      nextMessages.splice(insertIdx, 0, injectMsg);
      if (injectedSubagents.size >= 512) {
        const oldest = injectedSubagents.values().next().value;
        if (oldest !== undefined) injectedSubagents.delete(oldest);
      }
      injectedSubagents.add(meta.sessionId);
      stats.injectedCount += 1;
      log(`subagent-push injected: child=${meta.sessionId.slice(0, 12)} ← parent=${meta.parentSessionId.slice(0, 12)} (~${built.tokens} tok)`);
      return { ...decision, messages: nextMessages };
    } catch {
      /* fail-soft：绝不阻断子代理启动 */
      return decision;
    }
  }

  function onSessionEvent(session, event) {
    try {
      if (!store || !event || event.type !== "user/message") return { ingested: false, reason: "not-target" };
      if (gateStateFn(bridgeDir) !== "on") return { ingested: false, reason: "gate-off" };
      const parsed = extractSubagentSettlementSummary(event);
      if (!parsed) return { ingested: false, reason: "not-settlement" };

      const parentSid = String((session && (session.id || session.sessionId)) || "");
      if (!parentSid) return { ingested: false, reason: "no-parent-sid" };

      const sp = sessionFileFn(parentSid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return { ingested: false, reason: "whitelist-miss" };
      }

      // 与父会话已有活跃 progress 记忆做近似去重，防止重复回流
      const existing = store.listMemories({ sessionId: parentSid, status: "active", slot: "progress", includeShared: false, limit: 60 });
      if (existing.some((m) => memorySimilarity(m.content, parsed.content).nearDup)) {
        return { ingested: false, reason: "duplicate" };
      }

      const parentCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
      const rec = store.createMemory({
        sessionId: parentSid,
        scope: "session",
        projectKey: parentCwd,
        slot: "progress",
        content: parsed.content,
        tags: parsed.tags,
        origin: "subagent",
        userLocked: false,
        sourceSeqs: Number.isFinite(event.seq) ? [Number(event.seq)] : [],
      });
      stats.ingestedCount += 1;
      log(`subagent-settled ingested: parent=${parentSid.slice(0, 12)} ← child=${parsed.shortId} (mem=${rec.id})`);
      return { ingested: true, memoryId: rec.id };
    } catch {
      return { ingested: false, reason: "error" };
    }
  }

  return { middleware, onSessionEvent, getStats: () => ({ ...stats }) };
}

export default {
  SUBAGENT_WORKSET_OPEN,
  SUBAGENT_WORKSET_CLOSE,
  DEFAULT_SUBAGENT_MAX_TOKENS,
  resolveSubagentMeta,
  buildParentWorksetBlock,
  extractSubagentSettlementSummary,
  createSubagentGovernor,
};
