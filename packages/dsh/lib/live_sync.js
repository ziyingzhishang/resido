/** lib/live_sync.js — Iter 14 人机协作「保存即生效」通道 2（未换页活会话的原生 runtime-context 即时下发）。
 *
 * 与通道 1（已有 Checkpoint 的活会话由 v2_api.js 零 LLM 原地重渲染）形成双通道闭环：
 *   - 通道 1：已有 Checkpoint → 保存/编辑/删除/撤销后 <15ms 原地更新最新 Checkpoint；
 *   - 通道 2：尚未换页（无 Checkpoint）→ 绝不粗暴折叠近轮原文，而是在下一推理步 agent/pre-step
 *     通过 DSH 原生 source: { kind: "runtime-context", form: "memory-live" } 增量下发最新人工修订/锁定记忆；
 *   - 幂等零重复：以内容指纹 hash 去重；同一快照绝不重复注入；一旦进入 Checkpoint 自动退场；
 *     若用户撤销/删除了先前下发的全部条目，自动下发 1 行撤销声明取代旧快照。
 */
import crypto from "node:crypto";
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile } from "./distill.js";
import { isCheckpointEvent, isRealUserEvent, isInternalSystemSession } from "./compact.js";
import { estimateWorksetTokens } from "./workset.js";

export const LIVE_MEMORY_OPEN_TAG = "<resido-live-memory";
export const LIVE_MEMORY_CLOSE_TAG = "</resido-live-memory>";
export const LEGACY_LIVE_MEMORY_OPEN_TAG = "<contextledger-live-memory";
const DEFAULT_MAX_TOKENS = 800;

const SLOT_ZH = Object.freeze({
  constraint: "约束",
  decision: "决策",
  open_issue: "未决",
  goal: "目标",
  progress: "进展",
  next_step: "下一步",
  note: "备忘",
});

const SCOPE_ZH = Object.freeze({
  session: "本会话",
  project: "项目",
  global: "全局",
});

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

function sha1Short(s) {
  return crypto.createHash("sha1").update(String(s || ""), "utf8").digest("hex").slice(0, 12);
}

/** 扫描活会话 surface，定位最新的 ContextLedger/官方 Checkpoint 节点。 */
export function inspectSurfaceCheckpoint(session) {
  if (!session || !session.surface || !Array.isArray(session.surface.nodes) || typeof session.eventAt !== "function") {
    return { hasCheckpoint: false, checkpointSeq: null, checkpointText: "" };
  }
  const nodes = session.surface.nodes;
  for (let i = nodes.length - 1; i >= 0; i--) {
    let ev = null;
    try { ev = session.eventAt(nodes[i]); } catch { ev = null; }
    if (ev && isCheckpointEvent(ev)) {
      return {
        hasCheckpoint: true,
        checkpointSeq: Number(nodes[i]),
        checkpointText: messageText(ev),
      };
    }
  }
  return { hasCheckpoint: false, checkpointSeq: null, checkpointText: "" };
}

/** 从活会话 surface 或出站 messages 尾部读取最近一次下发的 <resido-live-memory hash="..."> 指纹（永久兼容旧 <contextledger-live-memory>）。 */
function findLastLiveMemoryHash(session, messages = null) {
  const re = /<(?:resido|contextledger)-live-memory\s+hash="([^"]+)"/;
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messageText(messages[i]).match(re);
      if (m && m[1]) return m[1];
    }
  }
  if (session && session.surface && Array.isArray(session.surface.nodes) && typeof session.eventAt === "function") {
    const nodes = session.surface.nodes;
    for (let i = nodes.length - 1; i >= 0; i--) {
      let ev = null;
      try { ev = session.eventAt(nodes[i]); } catch { ev = null; }
      if (!ev) continue;
      const m = messageText(ev).match(re);
      if (m && m[1]) return m[1];
    }
  }
  return "";
}

/** 纯评估函数：判断当前活会话是否需要通过原生 runtime-context 下发人工修订/锁定记忆补丁。 */
export function evaluateLiveMemoryPatch({
  store,
  session,
  sessionId,
  messages = null,
  maxTokens = DEFAULT_MAX_TOKENS,
} = {}) {
  const sid = String(sessionId || (session && (session.id || session.sessionId)) || "").trim();
  if (!store || typeof store.listMemories !== "function" || !sid) {
    return { shouldInject: false, skipReason: "no-store-or-session", items: [], text: "", hash: "", tokens: 0 };
  }
  const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
  const active = store.listMemories({
    sessionId: sid,
    projectKey: sessCwd,
    status: "active",
    includeShared: true,
    limit: 120,
  });
  // Iter 14 + Iter 15：覆盖三类须即时到达本会话的受保护记忆：
  //   1) 人工锁定（userLocked）或人工录入（origin='user'）；
  //   2) 同项目/全局其他会话新自动晋升的 auto_protected 约束/决策（避免本会话旧 Checkpoint 缺失导致守门连续误报）。
  const locked = active.filter((m) => m && m.content && (
    m.userLocked
    || m.origin === "user"
    || (m.autoProtected && (m.scope === "project" || m.scope === "global") && m.sessionId !== sid)
  ));
  const cp = inspectSurfaceCheckpoint(session);

  // 已在最新 Checkpoint 中逐字体现的受保护记忆不再重复下发
  const pending = [];
  let usedTok = 36;
  for (const m of locked) {
    if (cp.hasCheckpoint && cp.checkpointText && cp.checkpointText.includes(m.content)) {
      continue;
    }
    const badge = m.userLocked ? "🔒" : "🛡️";
    const line = `- [${SLOT_ZH[m.slot] || m.slot}·${SCOPE_ZH[m.scope] || m.scope}·${badge}] ${m.content}`;
    const t = estimateWorksetTokens(line);
    if (pending.length > 0 && maxTokens > 0 && (usedTok + t) > maxTokens) break;
    pending.push({ ...m, _line: line });
    usedTok += t;
  }

  const prevHash = findLastLiveMemoryHash(session, messages);

  if (pending.length === 0) {
    // 若先前在未换页态下发过补丁，如今用户已全部删除/解决/撤销，且尚未有 Checkpoint 接管 → 发 1 行撤销声明
    if (prevHash && prevHash !== "REVOKED" && !cp.hasCheckpoint) {
      const text = [
        `<resido-live-memory hash="REVOKED">`,
        "用户已在 Resido 工作台移除或解决了先前下发的人工修订记忆，请勿继续沿用此前 <resido-live-memory> 快照中的旧条目。",
        LIVE_MEMORY_CLOSE_TAG,
      ].join("\n");
      return {
        shouldInject: true,
        revoked: true,
        skipReason: null,
        items: [],
        text,
        hash: "REVOKED",
        tokens: estimateWorksetTokens(text),
      };
    }
    return {
      shouldInject: false,
      skipReason: cp.hasCheckpoint ? "already-in-checkpoint" : "no-pending-locked",
      items: [],
      text: "",
      hash: "",
      tokens: 0,
    };
  }

  const sigPayload = pending.map((m) => `${m.id}|${m.slot}|${m.scope}|${m.content}`).join("\n");
  const nextHash = sha1Short(sigPayload);
  if (prevHash && prevHash === nextHash) {
    return {
      shouldInject: false,
      skipReason: "already-injected",
      items: pending,
      text: "",
      hash: nextHash,
      tokens: 0,
    };
  }

  const lead = (prevHash && prevHash !== "REVOKED")
    ? "以下为用户在 Resido 工作台刚刚保存的最新人工锁定记忆（取代先前 <resido-live-memory> 快照，须严格遵守）："
    : "以下为用户在 Resido 工作台保存并锁定的人工记忆/约束（立即生效，须严格遵守）：";
  const text = [
    `<resido-live-memory hash="${nextHash}">`,
    lead,
    ...pending.map((m) => m._line),
    LIVE_MEMORY_CLOSE_TAG,
  ].join("\n");

  return {
    shouldInject: true,
    revoked: false,
    skipReason: null,
    items: pending.map(({ _line, ...rest }) => rest),
    text,
    hash: nextHash,
    tokens: estimateWorksetTokens(text),
  };
}

export function buildLiveMemoryUserMessage(text) {
  return {
    id: crypto.randomUUID(),
    role: "user",
    source: { kind: "runtime-context", form: "memory-live" },
    content: [{ type: "text", text: String(text || "") }],
  };
}

/** 创建 agent/pre-step 中间件：在未换页活会话的首步自动增量下发人工修订/锁定记忆补丁。 */
export function createLiveMemorySync(opts) {
  const {
    bridgeDir,
    store,
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    sessionFileFn = defaultSessionFile,
    maxTokens = DEFAULT_MAX_TOKENS,
    log = () => {},
  } = opts || {};

  function isRealClaimedUserMsg(m) {
    if (!m) return false;
    const role = m.role || (m.type === "user/message" ? "user" : "");
    if (role !== "user") return false;
    const src = m.source || (m.data && m.data.source) || {};
    if (src.kind) return src.kind === "user";
    return isRealUserEvent({ type: "user/message", data: m.data || m });
  }

  function hasLiveMemInBatch(msgs) {
    for (const m of msgs || []) {
      const src = (m && (m.source || (m.data && m.data.source))) || {};
      if (src.form === "memory-live") return true;
      const txt = messageText(m);
      if (txt.includes(LIVE_MEMORY_OPEN_TAG) || txt.includes(LEGACY_LIVE_MEMORY_OPEN_TAG)) return true;
    }
    return false;
  }

  async function middleware(payload, next) {
    const decision = await next();
    try {
      if (!decision || decision.kind !== "enter") return decision;
      if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision;
      const stepNum = (payload && payload.step !== undefined) ? Number(payload.step) : 1;
      if (stepNum !== 1) return decision;
      if (hasLiveMemInBatch(decision.messages)) return decision;
      if (!store || gateStateFn(bridgeDir) !== "on") return decision;

      const session = payload && payload.agent && payload.agent.session;
      const sid = String((session && (session.id || session.sessionId)) || "");
      if (!sid || isInternalSystemSession(session)) return decision;
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return decision;
      }

      const ev = evaluateLiveMemoryPatch({
        store,
        session,
        sessionId: sid,
        messages: decision.messages,
        maxTokens,
      });
      if (!ev.shouldInject || !ev.text) return decision;

      let insertIdx = decision.messages.length;
      for (let i = decision.messages.length - 1; i >= 0; i--) {
        if (isRealClaimedUserMsg(decision.messages[i])) {
          insertIdx = i + 1;
          break;
        }
      }
      const nextMsgs = decision.messages.slice();
      nextMsgs.splice(insertIdx, 0, buildLiveMemoryUserMessage(ev.text));
      log(`live-sync injected session=${sid} hash=${ev.hash} items=${ev.items.length} revoked=${!!ev.revoked} tok=${ev.tokens}`);
      return { ...decision, messages: nextMsgs };
    } catch {
      return decision;
    }
  }

  return { middleware };
}

export default {
  LIVE_MEMORY_OPEN_TAG,
  LIVE_MEMORY_CLOSE_TAG,
  inspectSurfaceCheckpoint,
  evaluateLiveMemoryPatch,
  buildLiveMemoryUserMessage,
  createLiveMemorySync,
};
