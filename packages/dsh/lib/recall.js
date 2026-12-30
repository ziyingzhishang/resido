/** lib/recall.js — DSH Push Auto-Recall Middleware (re-exports pure engine from @resido/core/recall). */
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile } from "./distill.js";
import { isRealUserEvent, isCheckpointEvent, isInternalSystemSession } from "@resido/core/compact";
import { redactSecrets } from "@resido/core/store";
import {
  RECALL_OPEN_TAG,
  RECALL_CLOSE_TAG,
  LEGACY_RECALL_OPEN_TAG,
  DEFAULT_RECALL_CONFIG,
  readRecallConfig,
  writeRecallConfig,
  messageText,
  extractCueTokens,
  isContinuationCue,
  extractCodeAnchors,
  buildFocusHint,
  extractToolDiscoveryCue,
  computeFeedbackMultiplier,
  formatRecallBlock,
  evaluatePushRecall,
  evaluatePushRecallAsync,
  buildRecallUserMessage,
  findCitedItemIds,
  countCitedItems,
} from "@resido/core/recall";
import {
  readEmbeddingConfig,
  createHttpEmbeddingPort,
  createCachedEmbeddingPort,
} from "@resido/core/embedding-http";

export {
  RECALL_OPEN_TAG,
  RECALL_CLOSE_TAG,
  LEGACY_RECALL_OPEN_TAG,
  DEFAULT_RECALL_CONFIG,
  readRecallConfig,
  writeRecallConfig,
  extractCueTokens,
  isContinuationCue,
  extractCodeAnchors,
  buildFocusHint,
  extractToolDiscoveryCue,
  computeFeedbackMultiplier,
  formatRecallBlock,
  evaluatePushRecall,
  buildRecallUserMessage,
  findCitedItemIds,
  countCitedItems,
};

/**
 * 创建 Push 自动召回运行时控制器：
 *   - middleware(payload, next)：挂在 agent/pre-step（{ global: true }），每轮 step===1 自动按线索注入召回块；
 *   - onSessionEvent(session, event)：监听 assistant/message 回写闭环引用率（recall_events.cited）。
 */
export function createPushRecall(opts) {
  const {
    bridgeDir,
    store,
    embeddingPort = null,
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    sessionFileFn = defaultSessionFile,
    log = () => {},
  } = opts || {};

  let resolvedEmbPort = embeddingPort;
  let embResolvedAt = 0;
  function getActiveEmbeddingPort() {
    if (embeddingPort) return embeddingPort.isAvailable?.() ? embeddingPort : null;
    const now = Date.now();
    if (now - embResolvedAt > 30000) {
      embResolvedAt = now;
      try {
        const eCfg = readEmbeddingConfig(bridgeDir);
        if (eCfg.enabled && eCfg.baseUrl) {
          const httpPort = createHttpEmbeddingPort(eCfg);
          resolvedEmbPort = eCfg.cacheEnabled ? createCachedEmbeddingPort(httpPort, store) : httpPort;
        } else {
          resolvedEmbPort = null;
        }
      } catch (_err) {
        void _err;
        resolvedEmbPort = null;
      }
    }
    return (resolvedEmbPort && typeof resolvedEmbPort.isAvailable === "function" && resolvedEmbPort.isAvailable())
      ? resolvedEmbPort
      : null;
  }

  // sid -> { recallId, items, createdAt }（等待本轮后续 assistant/message 核验引用）
  const pendingCitations = new Map();
  // Iter 12B：同会话每轮最多注入 1 次召回（step 1 或 step 2..6 工具发现二选一，绝不重复轰炸）
  const injectedTurnBySid = new Map();
  // Iter 8 可观测性：节流记录非注入的 skip_reason，彻底打开召回漏斗黑盒
  const lastSkipLogAt = new Map();
  const SKIP_LOG_THROTTLE_MS = 15000;

  function isRealClaimedUserMsg(m) {
    if (!m) return false;
    const role = m.role || (m.type === "user/message" ? "user" : "");
    if (role !== "user") return false;
    const src = m.source || (m.data && m.data.source) || {};
    if (src.kind) return src.kind === "user";
    return isRealUserEvent({ type: "user/message", data: m.data || m });
  }

  function hasExistingRecall(msgs) {
    for (const m of msgs || []) {
      const txt = messageText(m);
      if (txt.includes(RECALL_OPEN_TAG) || txt.includes(LEGACY_RECALL_OPEN_TAG)) return true;
      const src = (m && (m.source || (m.data && m.data.source))) || {};
      // 显式排除 subagent 父工作集（其亦复用 DSH form:'recall'），避免阻断子代理首步独立召回
      if (src.form === "recall"
          && !txt.includes("<resido-parent-workset")
          && !txt.includes("<contextledger-parent-workset")) return true;
    }
    return false;
  }

  function findLatestRealUserTextOnSurface(session) {
    if (!session || !session.surface || !Array.isArray(session.surface.nodes) || typeof session.eventAt !== "function") {
      return "";
    }
    const nodes = session.surface.nodes;
    for (let i = nodes.length - 1; i >= Math.max(0, nodes.length - 40); i--) {
      let ev = null;
      try { ev = session.eventAt(nodes[i]); } catch { ev = null; }
      if (ev && isRealUserEvent(ev)) return messageText(ev);
    }
    return "";
  }

  function setBounded(map, key, val, cap = 512) {
    if (map.size >= cap && !map.has(key)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, val);
  }

  async function middleware(payload, next) {
    const decision = await next();
    try {
      if (!decision || decision.kind !== "enter") return decision;
      if (!Array.isArray(decision.messages)) return decision;
      const stepNum = (payload && payload.step !== undefined) ? Number(payload.step) : 1;
      // 仅允许 step === 1（直召/焦点补全）或 step 2..6（本轮首步未命中时的工具发现延迟唤醒）
      if (stepNum < 1 || stepNum > 6) return decision;
      if (stepNum === 1 && decision.messages.length === 0) return decision;
      if (hasExistingRecall(decision.messages)) return decision;
      if (!store) return decision;
      if (gateStateFn(bridgeDir) !== "on") return decision;

      const session = payload && payload.agent && payload.agent.session;
      const sid = String((session && (session.id || session.sessionId)) || "");
      if (!sid || isInternalSystemSession(session)) return decision;
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return decision;
      }

      // 定位本批次最后一条真实用户消息（step===1 必须存在；step 2..6 真实 DSH 允许本步无新用户消息，回溯 surface 获取本轮提示）
      let lastUserIdx = -1;
      for (let i = decision.messages.length - 1; i >= 0; i--) {
        if (isRealClaimedUserMsg(decision.messages[i])) { lastUserIdx = i; break; }
      }
      if (stepNum === 1 && lastUserIdx < 0) return decision;
      const userCue = lastUserIdx >= 0
        ? messageText(decision.messages[lastUserIdx])
        : findLatestRealUserTextOnSurface(session);
      const turnKey = (payload && payload.turn != null)
        ? `t:${payload.turn}`
        : `u:${lastUserIdx}:${String(userCue || "").slice(0, 40)}`;
      if (injectedTurnBySid.get(sid) === turnKey) return decision;

      const cfg = readRecallConfig(bridgeDir);
      let res;
      let loggedCue = userCue;
      let insertAt = lastUserIdx >= 0 ? (lastUserIdx + 1) : decision.messages.length;

      if (stepNum === 1) {
        let focusHint = "";
        if (isContinuationCue(userCue)) {
          const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
          const activeMems = typeof store.listMemories === "function"
            ? store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 40 })
            : [];
          focusHint = buildFocusHint({ messages: decision.messages, lastUserIdx, activeMems, session });
        }
        const activeEmb = getActiveEmbeddingPort();
        res = activeEmb
          ? await evaluatePushRecallAsync({ store, session, sessionId: sid, cue: userCue, focusHint, config: cfg, embeddingPort: activeEmb })
          : evaluatePushRecall({ store, session, sessionId: sid, cue: userCue, focusHint, config: cfg });
      } else {
        // 通道 B（step 2..6）：首步未命中时，利用本轮已读写的强代码锚点尝试一次延迟发现召回（兼容 decision.messages 与真实 session.surface）
        const toolCue = extractToolDiscoveryCue(decision.messages, lastUserIdx, session);
        if (!toolCue) return decision;
        loggedCue = `[tool:${toolCue}] ${userCue}`;
        insertAt = decision.messages.length;
        res = evaluatePushRecall({ store, session, sessionId: sid, cue: toolCue, config: cfg, anchorMode: "tool-discovery" });
        if (!res.injected) return decision; // 延迟通道未命中不刷 skip_reason，保持漏斗干净
      }

      if (!res.injected) {
        // Iter 8：节流记录 skip_reason 到 recall_events，让驾驶舱四级漏斗如实反映真机召回卡点
        if (res.skipReason && res.skipReason !== "recall-disabled" && res.skipReason !== "no-store"
            && typeof store.recordRecallEvent === "function") {
          const sk = sid + ":" + res.skipReason;
          const nowMs = Date.now();
          if ((nowMs - (lastSkipLogAt.get(sk) || 0)) >= SKIP_LOG_THROTTLE_MS) {
            setBounded(lastSkipLogAt, sk, nowMs, 512);
            try {
              store.recordRecallEvent({
                sessionId: sid,
                turn: (payload && payload.turn != null) ? Number(payload.turn) : null,
                cue: redactSecrets(String(loggedCue || "")).slice(0, 200),
                candidateCount: res.candidateCount || 0,
                hitCount: 0,
                injectedTokens: 0,
                items: [],
                skipReason: res.skipReason,
                checkMs: res.checkMs || 0,
              });
            } catch { /* 留痕失败不阻断 */ }
          }
        }
        return decision;
      }

      const recallMsg = buildRecallUserMessage(res.recallText);
      const entered = decision.messages.slice();
      entered.splice(insertAt, 0, recallMsg);
      setBounded(injectedTurnBySid, sid, turnKey, 512);

      const rec = store.recordRecallEvent({
        sessionId: sid,
        turn: (payload && payload.turn != null) ? Number(payload.turn) : null,
        cue: redactSecrets(String(loggedCue || "")).slice(0, 200),
        candidateCount: res.candidateCount,
        hitCount: res.items.length,
        injectedTokens: res.injectedTokens,
        items: res.items.map((it) => ({
          id: it.id, slot: it.slot, scope: it.scope, status: it.status,
          score: it.score, sourceSeqs: it.sourceSeqs, content: it.content,
        })),
        checkMs: res.checkMs,
        channel: res.channel || "fts",
      });
      setBounded(pendingCitations, sid, { recallId: rec.id, items: res.items, createdAt: Date.now() }, 512);
      log(`push-recall[${res.channel || "fts"}/${res.anchorMode || "direct"}] injected: ${res.items.length} items (~${res.injectedTokens} tok, ${res.checkMs}ms)`);
      return { ...decision, messages: entered };
    } catch {
      /* fail-soft：召回异常绝不阻断出站 */
      return decision;
    }
  }

  /** 监听 assistant/message：闭环回写本轮召回条目是否被模型回复引用。 */
  function onSessionEvent(session, event) {
    try {
      if (!event || event.type !== "assistant/message" || !store) return;
      const sid = String((session && (session.id || session.sessionId)) || "");
      const pend = pendingCitations.get(sid);
      if (!pend) return;
      // 超过 10 分钟视为过期未引用
      if (Date.now() - pend.createdAt > 10 * 60 * 1000) {
        pendingCitations.delete(sid);
        return;
      }
      const txt = messageText(event);
      if (!txt || txt.trim().length < 8) return; // 纯 tool-call 步不结算，等真正有文本回答的步
      const citedIds = findCitedItemIds(txt, pend.items);
      if (citedIds.length > 0) {
        store.markRecallCited(pend.recallId, citedIds.length, citedIds.filter(Boolean));
        pendingCitations.delete(sid);
      }
    } catch { /* fail-soft */ }
  }

  return { middleware, onSessionEvent, pendingCitations };
}

export default {
  DEFAULT_RECALL_CONFIG,
  RECALL_OPEN_TAG,
  RECALL_CLOSE_TAG,
  readRecallConfig,
  writeRecallConfig,
  extractCueTokens,
  isContinuationCue,
  extractCodeAnchors,
  buildFocusHint,
  extractToolDiscoveryCue,
  evaluatePushRecall,
  computeFeedbackMultiplier,
  buildRecallUserMessage,
  findCitedItemIds,
  countCitedItems,
  createPushRecall,
};
