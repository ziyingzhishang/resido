/** lib/recall.js — ContextLedger v2.2 Push 自动召回引擎（Page-In，零 LLM 成本，<5ms）。
 *
 * 宿主协议实证（DSH typert.host.js:3083 & dsh-agent-instructions/src/index.ts:330-356）：
 *   - 接入点：agent/pre-step waterfall（{ global: true }），仅在 step === 1 且 decision.kind === "enter" 时运行；
 *   - 注入形态：DSH 原生一等消息源 source: { kind: "runtime-context", form: "recall" }；
 *     天然具备三大零冲突属性：
 *       1. 绝不伪造用户对话气泡，且满足 DSH 会话日志可重放不变量；
 *       2. isRealUserEvent / gate.isHostInjected 自动识别其为注入上下文，绝不污染 keepRecentTurns / cue；
 *       3. 老化进入 shadow 后，snr.js 自动将其归类为历史注入，随下次换页干净回收。
 *   - 检索池：仅查「当前工作集之外」的当前会话 archived/resolved 历史记忆 + 跨会话 project/global 活跃记忆，
 *     并做严格的在屏去重、短语免打扰过滤与 <=500 tok 预算硬帽。
 *   - 闭环证据：监听后续 assistant/message，自动检测被召回条目是否被模型实际引用并回写 SQLite recall_events。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "./paths.js";
import { SETTINGS_BOUNDS, readConfigSection, writeConfigSection } from "./config.js";
import { isRealUserEvent, isCheckpointEvent, isInternalSystemSession } from "./compact.js";
import { memorySimilarity, redactSecrets } from "./store.js";
import { estimateTokens } from "./tokens.js";
import { detectTemporalIntent, fuseRrfRanks, cosineSimilarity, mergeEmbeddingRecallRrf } from "./memory_graph.js";
export { fuseRrfRanks, cosineSimilarity };

export const RECALL_OPEN_TAG = "<resido-recall>";
export const RECALL_CLOSE_TAG = "</resido-recall>";
export const LEGACY_RECALL_OPEN_TAG = "<contextledger-recall>";

export const DEFAULT_RECALL_CONFIG = Object.freeze({
  enabled: true,
  maxItems: 4,
  maxTokens: 500,
  minScore: 0.32,
  dedupeThreshold: 0.70,
});

const SLOT_WEIGHT = Object.freeze({
  constraint: 1.0,
  decision: 0.92,
  open_issue: 0.85,
  goal: 0.80,
  progress: 0.75,
  next_step: 0.70,
  note: 0.62,
});

const SLOT_ZH = Object.freeze({
  constraint: "约束",
  decision: "决策",
  open_issue: "未决",
  goal: "目标",
  progress: "进展",
  next_step: "下一步",
  note: "备忘",
});

const STOP_BIGRAMS = new Set([
  "什么", "怎么", "如何", "为什么", "一下", "可以", "这个", "那个", "帮我", "请问",
  "现在", "已经", "没有", "不是", "还是", "我们", "需要", "如果", "然后", "继续",
  "批准", "好的", "收到", "确定", "看看", "检查", "一下", "进行", "处理", "问题",
  "之前", "刚才", "以及", "或者", "因为", "所以", "但是", "虽然", "觉得", "应该",
]);

const STOP_IDENTIFIERS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have",
  "has", "had", "not", "but", "can", "will", "just", "yes", "ok", "okay", "sure",
  "please", "help", "check", "run", "test", "fix", "update", "add", "get", "set",
  "true", "false", "null", "undefined", "json", "text", "type", "data", "content",
  "name", "path", "file", "line", "lines", "code", "error", "info", "warn", "debug",
  "status", "result", "output", "input", "message", "messages", "user", "assistant",
  "tool", "call", "return", "const", "function", "export", "import", "async", "await",
]);

const PURE_GREETING_RE = /^(好的?|收到|明白|了解|谢谢|感谢|辛苦了?|没问题|可以的?|行|嗯+|ok|okay|yes|no|thanks?|lgtm|👍|👌)[。！!.,~～\s]*$/i;
const CONTINUATION_CUE_RE = /(继续|推进|复测|重检|重新检查|再检查|检查一下|优化|改造|修复|批准|按方案|下一步|接着|刚才|上面|这个|那个|再看看|怎么解决|展开|走查|验证|排查|复核)/;

/** 判定用户输入是否为「延续/复核类」低信息密度口语（需借用当前任务焦点锚词补全召回，且严格排除纯寒暄与无关话题）。 */
export function isContinuationCue(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s || s.length > 60) return false;
  if (PURE_GREETING_RE.test(s)) return false;
  return CONTINUATION_CUE_RE.test(s);
}

/** 仅抽取高区分度代码/工程强锚点（含路径片段、文件名、驼峰/下划线符号、工单号 WI-xxx），彻底过滤泛英文单词以守住 FPR=0%。 */
export function extractCodeAnchors(text, maxAnchors = 10) {
  const s = String(text || "");
  if (!s) return [];
  const anchors = [];
  const seen = new Set();
  const push = (raw) => {
    const clean = String(raw || "").replace(/^[./:'"`()[\]{},;]+|[./:'"`()[\]{},;]+$/g, "");
    if (clean.length < 4 || clean.length > 48) return;
    const low = clean.toLowerCase();
    if (STOP_IDENTIFIERS.has(low) || seen.has(low)) return;
    if (/^\d+$/.test(low) || /^202\d[-/]\d{2}/.test(low)) return;
    seen.add(low);
    anchors.push(clean);
  };
  // 1) 文件路径 / 扩展名文件名（如 lib/gate.js、pruner.js、ledger.db）
  for (const m of s.match(/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)+\.(?:js|mjs|cjs|ts|tsx|py|json|md|sql|db|sh|yml|yaml)\b/g) || []) {
    push(m);
    const base = m.split("/").pop();
    if (base) push(base);
  }
  for (const m of s.match(/\b[a-zA-Z0-9_-]{3,32}\.(?:js|mjs|cjs|ts|tsx|py|json|md|sql|db)\b/g) || []) {
    push(m);
  }
  // 2) 工单号（如 WI-240、AT-82）
  for (const m of s.match(/\b(?:WI|AT|PR|CVE|BUG)-\d{1,6}\b/gi) || []) push(m);
  // 3) 驼峰 / 下划线代码符号（如 applyDistilledSlots、session_snapshots、tfSampled）
  for (const m of s.match(/\b(?:[a-z]+[A-Z][a-zA-Z0-9]{2,}|[a-z][a-z0-9]*_[a-z0-9_]{3,})\b/g) || []) {
    push(m);
  }
  return anchors.slice(0, maxAnchors);
}

/** 从最近助手回复（优先 decision.messages，真实 DSH 下回落至 session.surface 尾部）与当前活跃 next_step / open_issue 中提取高区分度焦点锚点（通道 A）。 */
export function buildFocusHint({ messages = [], lastUserIdx = -1, activeMems = [], session = null } = {}) {
  const chunks = [];
  let gotAssistant = false;
  if (Array.isArray(messages) && lastUserIdx > 0) {
    for (let i = lastUserIdx - 1; i >= Math.max(0, lastUserIdx - 4); i--) {
      const m = messages[i];
      const role = m && (m.role || (m.type === "assistant/message" ? "assistant" : ""));
      if (role === "assistant") {
        const txt = messageText(m);
        if (txt && txt.trim().length >= 8) {
          chunks.push(txt.slice(-1500));
          gotAssistant = true;
          break;
        }
      }
    }
  }
  // 真实 DSH 契约：step===1 时 decision.messages 仅含本步新认领的用户消息（lastUserIdx===0），
  // 必须从 session.surface 尾部回溯读取上一轮助手回复，才能拿到真机焦点锚词。
  if (!gotAssistant && session && session.surface && Array.isArray(session.surface.nodes) && typeof session.eventAt === "function") {
    const nodes = session.surface.nodes;
    const minIdx = Math.max(0, nodes.length - 16);
    for (let i = nodes.length - 1; i >= minIdx; i--) {
      let ev = null;
      try { ev = session.eventAt(nodes[i]); } catch { ev = null; }
      if (!ev || ev.type !== "assistant/message") continue;
      const txt = messageText(ev);
      if (txt && txt.trim().length >= 8) {
        chunks.push(txt.slice(-1500));
        break;
      }
    }
  }
  for (const m of Array.isArray(activeMems) ? activeMems : []) {
    if (!m || !m.content) continue;
    if (m.slot === "next_step" || m.slot === "open_issue" || m.slot === "goal") {
      chunks.push(m.content);
    }
  }
  const anchors = extractCodeAnchors(chunks.join("\n"), 8);
  return anchors.join(" ");
}

/** 从本轮最新 1~2 步 tool-call / tool/result 中提取被实际读写的代码强锚点（通道 B：轮内工具发现延迟召回）。
 *  同时兼容测试桩（decision.messages 携带完整工具历史）与真实 DSH（工具历史在 session.surface 尾部）。 */
export function extractToolDiscoveryCue(messages = [], afterIdx = -1, session = null) {
  const chunks = [];
  let taken = 0;
  if (Array.isArray(messages) && messages.length > 0 && afterIdx >= 0) {
    const start = Math.max(0, afterIdx + 1);
    const tail = messages.slice(start);
    for (let i = tail.length - 1; i >= 0 && taken < 3; i--) {
      const m = tail[i];
      if (!m) continue;
      const d = m.data || m;
      const role = m.role || (m.type === "tool/result" ? "tool" : (m.type === "assistant/message" ? "assistant" : ""));
      if (role === "tool") {
        const txt = messageText(m);
        if (txt) { chunks.push(txt.slice(0, 900)); taken += 1; }
      } else if (role === "assistant") {
        const blocks = Array.isArray(d.content) ? d.content : (Array.isArray(d.message && d.message.content) ? d.message.content : []);
        for (const b of blocks) {
          if (!b || (b.type !== "tool-call" && b.type !== "tool_use")) continue;
          const args = typeof b.input === "string" ? b.input
            : typeof b.arguments === "string" ? b.arguments
            : JSON.stringify(b.input || b.arguments || "");
          if (args) chunks.push(args.slice(0, 500));
        }
        if (chunks.length) taken += 1;
      }
    }
  }
  // 真实 DSH 契约：step 2..6 时 decision.messages 不再包含本轮早先的 user/assistant/tool 消息，
  // 须从 session.surface 尾部回溯到本轮最新真人 user/message 之后的 tool/result 与 assistant tool-call。
  if (taken === 0 && session && session.surface && Array.isArray(session.surface.nodes) && typeof session.eventAt === "function") {
    const nodes = session.surface.nodes;
    const minIdx = Math.max(0, nodes.length - 20);
    for (let i = nodes.length - 1; i >= minIdx && taken < 3; i--) {
      let ev = null;
      try { ev = session.eventAt(nodes[i]); } catch { ev = null; }
      if (!ev) continue;
      if (isRealUserEvent(ev)) break; // 到达本轮起点，绝不越界读上一轮工具输出
      if (ev.type === "tool/result") {
        const txt = messageText(ev);
        if (txt) { chunks.push(txt.slice(0, 900)); taken += 1; }
      } else if (ev.type === "assistant/message") {
        const d = ev.data || {};
        const blocks = Array.isArray(d.message && d.message.content) ? d.message.content
          : (Array.isArray(d.content) ? d.content : []);
        let gotCall = false;
        for (const b of blocks) {
          if (!b || (b.type !== "tool-call" && b.type !== "tool_use")) continue;
          const args = typeof b.input === "string" ? b.input
            : typeof b.arguments === "string" ? b.arguments
            : JSON.stringify(b.input || b.arguments || "");
          if (args) { chunks.push(args.slice(0, 500)); gotCall = true; }
        }
        if (gotCall) taken += 1;
      }
    }
  }
  if (!chunks.length) return "";
  const anchors = extractCodeAnchors(chunks.join("\n"), 6);
  return anchors.join(" ");
}

function clampNum(v, fallback, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

const RECALL_LEGACY_SPECS = Object.freeze([{ file: "recall.json", kind: "json" }]);

export function readRecallConfig(bridgeDir) {
  const sec = readConfigSection(bridgeDir, "recall", RECALL_LEGACY_SPECS);
  const j = (sec.raw && typeof sec.raw === "object") ? sec.raw : {};
  const B = SETTINGS_BOUNDS;
  return {
    enabled: j.enabled !== false,
    maxItems: Math.round(clampNum(j.maxItems, DEFAULT_RECALL_CONFIG.maxItems, B.recMaxItems[0], B.recMaxItems[1])),
    maxTokens: Math.round(clampNum(j.maxTokens, DEFAULT_RECALL_CONFIG.maxTokens, B.recMaxTok[0], B.recMaxTok[1])),
    minScore: clampNum(j.minScore, DEFAULT_RECALL_CONFIG.minScore, B.recMinScore[0] / 100, B.recMinScore[1] / 100),
    dedupeThreshold: clampNum(j.dedupeThreshold, DEFAULT_RECALL_CONFIG.dedupeThreshold, 0.30, 0.98),
  };
}

export function writeRecallConfig(bridgeDir, patch) {
  const cur = readRecallConfig(bridgeDir);
  const p = (patch && typeof patch === "object") ? patch : {};
  const B = SETTINGS_BOUNDS;
  const next = {
    enabled: p.enabled !== undefined ? !!p.enabled : cur.enabled,
    maxItems: Math.round(clampNum(p.maxItems !== undefined ? p.maxItems : cur.maxItems, cur.maxItems, B.recMaxItems[0], B.recMaxItems[1])),
    maxTokens: Math.round(clampNum(p.maxTokens !== undefined ? p.maxTokens : cur.maxTokens, cur.maxTokens, B.recMaxTok[0], B.recMaxTok[1])),
    minScore: clampNum(p.minScore !== undefined ? p.minScore : cur.minScore, cur.minScore, B.recMinScore[0] / 100, B.recMinScore[1] / 100),
    dedupeThreshold: clampNum(p.dedupeThreshold !== undefined ? p.dedupeThreshold : cur.dedupeThreshold, cur.dedupeThreshold, 0.30, 0.98),
  };
  writeConfigSection(bridgeDir, "recall", next, { legacyFile: "recall.json" });
  return { ...next };
}

/** 抽取有区分度的英文/符号标识符与中文 2-gram（零依赖、亚毫秒）。 */
export function extractCueTokens(text) {
  const s = String(text || "").trim();
  const identifiers = new Set();
  const cjkBigrams = new Set();
  const cjkPhrases = [];

  // 英文词、代码标识符、路径片段、工单号（如 WI-900、execFileSync、gate.js）
  const idMatches = s.match(/[a-zA-Z0-9][a-zA-Z0-9_./:-]{1,48}/g) || [];
  for (const raw of idMatches) {
    const clean = raw.replace(/^[./:-]+|[./:-]+$/g, "").toLowerCase();
    if (clean.length < 3 || STOP_IDENTIFIERS.has(clean)) continue;
    identifiers.add(clean);
    // 拆分点/斜杠/下划线子段（如 lib/gate.js -> gate.js, gate）
    for (const part of clean.split(/[/.:_-]+/)) {
      if (part.length >= 3 && !STOP_IDENTIFIERS.has(part)) identifiers.add(part);
    }
  }

  // 中文连续片段 → 2-gram + 短语词项
  const hanRuns = s.match(/[\p{Script=Han}]{2,}/gu) || [];
  for (const run of hanRuns) {
    if (run.length <= 6 && !STOP_BIGRAMS.has(run)) cjkPhrases.push(run);
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(bg)) cjkBigrams.add(bg);
    }
  }

  const searchTerms = [
    ...[...identifiers].slice(0, 6),
    ...cjkPhrases.slice(0, 4),
    ...[...cjkBigrams].slice(0, 6),
  ].slice(0, 10);

  return { identifiers, cjkBigrams, searchTerms, rawLower: s.toLowerCase() };
}

export function messageText(m) {
  if (!m) return "";
  const d = m.data || m;
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("\n");
  }
  return "";
}

function collectSurfaceTexts(session) {
  const out = [];
  if (!session || !session.surface || !Array.isArray(session.surface.nodes)) return out;
  const nodes = session.surface.nodes;
  const start = Math.max(0, nodes.length - 60);
  for (let i = start; i < nodes.length; i++) {
    let ev;
    try { ev = session.eventAt(nodes[i]); } catch { ev = null; }
    if (!ev) continue;
    if (ev.type === "user/message" || ev.type === "assistant/message") {
      const txt = messageText(ev);
      if (txt) out.push(txt.length > 5000 ? txt.slice(0, 5000) : txt);
    }
  }
  return out;
}

/** 判别候选记忆是否已经在当前活会话 surface 的**单条消息**（最新工作集或单条近轮原文）中出现。
 *  Iter 4B 修复：必须按「单条消息内聚覆盖」判定，绝不能把 60 条无关消息的分散 2-gram 并集当成在屏，
 *  否则长会话下 ~32% 的真实已折叠历史会被误判为 already-on-surface 遭吞掉。 */
function isAlreadyOnSurface(memContent, surfaceLowerTexts, dedupeThreshold = 0.70) {
  const clean = String(memContent || "").trim().toLowerCase();
  if (!clean) return true;
  for (const st of surfaceLowerTexts) {
    if (st.includes(clean)) return true;
  }
  const { identifiers, cjkBigrams } = extractCueTokens(clean);
  const total = identifiers.size + cjkBigrams.size;
  if (total === 0) return false;
  for (const st of surfaceLowerTexts) {
    if (!st || st.length < Math.min(clean.length, 24)) continue;
    let hit = 0;
    for (const id of identifiers) if (st.includes(id)) hit += 1;
    for (const bg of cjkBigrams) if (st.includes(bg)) hit += 1;
    if ((hit / total) >= dedupeThreshold) return true;
  }
  return false;
}

/**
 * Phase 3C：基于历史召回-引用闭环反馈（Laplace 贝叶斯平滑）与温和时间衰减计算单条记忆的排序乘数。
 * - 样本不足（recallHits < 2）：中性 1.0，零冷启偏差；
 * - 高引用记忆（平滑引用率 > 0.5）：温和加权至最多 +12%；
 * - 反复召回却从未被采纳的噪声记忆：降权至最低 0.78（userLocked / autoProtected 豁免负向降权）；
 * - 普通会话归档记忆超 7 天后极温和衰减（30 天最多 -5%），绝不驱逐受保护或共享约束。
 */
export function computeFeedbackMultiplier(mem, now = Date.now()) {
  if (!mem || typeof mem !== "object") return 1.0;
  const hits = Math.max(0, Number(mem.recallHits) || 0);
  const cites = Math.min(hits, Math.max(0, Number(mem.recallCites) || 0));
  const isProtected = !!(mem.userLocked || mem.autoProtected);

  let factor = 1.0;
  if (hits >= 2) {
    const rate = (cites + 1) / (hits + 2);
    if (rate >= 0.5) {
      factor = Math.min(1.12, 1 + (rate - 0.5) * 0.24);
    } else if (!isProtected) {
      factor = Math.max(0.78, 1 - (0.5 - rate) * 0.60);
    }
  }

  let decay = 1.0;
  const updatedAt = Number(mem.updatedAt) || 0;
  if (!isProtected && mem.scope === "session" && mem.status !== "active" && updatedAt > 0 && now > updatedAt) {
    const ageDays = (now - updatedAt) / (24 * 3600 * 1000);
    if (ageDays > 7) {
      decay = 1 - Math.min(0.05, ((ageDays - 7) / 23) * 0.05);
    }
  }
  return Number((factor * decay).toFixed(4));
}

function scoreCandidate(mem, cueTok) {
  const contentLower = String(mem.content || "").toLowerCase();
  const tagsArr = Array.isArray(mem.tags) ? mem.tags : [];
  const tagsLower = tagsArr.map((t) => String(t || "").toLowerCase()).filter(Boolean);
  const tagsJoined = tagsLower.join(" ");
  const hay = tagsJoined ? (contentLower + " " + tagsJoined) : contentLower;
  if (!hay.trim()) return { score: 0, idHits: 0, gramHits: 0, tagHits: 0, strongId: false };

  let idHits = 0;
  let strongId = false;
  for (const id of cueTok.identifiers) {
    if (hay.includes(id)) {
      idHits += 1;
      if (id.length >= 4) strongId = true;
    }
  }
  let gramHits = 0;
  for (const bg of cueTok.cjkBigrams) {
    if (hay.includes(bg)) gramHits += 1;
  }
  // 语义检索标签精确/短语命中（支持零词面重叠的语义改写召回）
  let tagHits = 0;
  if (tagsLower.length) {
    const cueLower = String(cueTok.rawLower || "");
    for (const tg of tagsLower) {
      if (tg.length >= 2 && cueLower && cueLower.includes(tg)) {
        tagHits += 1;
        continue;
      }
      if (cueTok.identifiers.has(tg)) {
        tagHits += 1;
        continue;
      }
      // 标签内中文 2-gram 与提问 2-gram 匹配
      const han = tg.match(/[\p{Script=Han}]{2,}/gu) || [];
      let tgHit = false;
      for (const run of han) {
        for (let i = 0; i + 1 < run.length; i++) {
          if (cueTok.cjkBigrams.has(run.slice(i, i + 2))) { tgHit = true; break; }
        }
        if (tgHit) break;
      }
      if (tgHit) tagHits += 1;
    }
  }
  // 严格证据门槛：防止单字/泛词误召回；允许精确语义标签命中触发召回
  const hasEvidence = (strongId && idHits >= 1) || (idHits >= 2) || (idHits >= 1 && gramHits >= 1) || (gramHits >= 2) || (tagHits >= 1 && (gramHits >= 1 || idHits >= 1 || tagHits >= 2));
  if (!hasEvidence) return { score: 0, idHits, gramHits, tagHits, strongId };

  const denom = Math.max(2, Math.min(10, cueTok.identifiers.size * 2 + cueTok.cjkBigrams.size));
  const cueCoverage = Math.min(1, (idHits * 2 + gramHits + tagHits * 2) / denom);
  const exactIdScore = (idHits > 0 || tagHits > 0)
    ? Math.min(1, (idHits + tagHits) / Math.max(1, Math.min(3, (cueTok.identifiers.size || 1) + (tagHits > 0 ? 1 : 0))))
    : 0;
  const slotWeight = SLOT_WEIGHT[mem.slot] || 0.65;
  const scopeBoost = (mem.scope === "global" || mem.scope === "project" ? 0.9 : 0.65) + (mem.userLocked ? 0.1 : 0);

  const baseScore = 0.52 * cueCoverage + 0.26 * exactIdScore + 0.14 * slotWeight + 0.08 * Math.min(1, scopeBoost);
  const feedbackFactor = computeFeedbackMultiplier(mem);
  const score = Number(Math.min(1, baseScore * feedbackFactor).toFixed(4));
  return { score, baseScore: Number(baseScore.toFixed(4)), feedbackFactor, idHits, gramHits, tagHits, strongId };
}

export function formatRecallBlock(items) {
  if (!Array.isArray(items) || !items.length) return "";
  const lines = [
    RECALL_OPEN_TAG,
    "以下为 Resido 按当前提问从已折叠历史/跨会话记忆中自动召回的参考线索（若与当前代码或最新指示冲突，以最新原文为准）：",
  ];
  for (const it of items) {
    const slotTag = SLOT_ZH[it.slot] || it.slot || "记忆";
    const originTag = it.scope === "global" ? "全局共享"
      : it.scope === "project" ? "项目共享"
      : (it.status === "resolved" ? "已解决历史"
        : (it.status === "active" ? "溢出活跃记忆" : "已折叠历史"));
    const seqTag = Array.isArray(it.sourceSeqs) && it.sourceSeqs.length
      ? ("·seq=" + it.sourceSeqs.slice(0, 3).join(",")) : "";
    lines.push(`- [${slotTag}·${originTag}${seqTag}] ${it.content}`);
  }
  lines.push(RECALL_CLOSE_TAG);
  return lines.join("\n");
}

/**
 * 纯评估函数：根据当前 cue、SQLite 候选池与活会话表面，计算本次是否应注入 Push 召回块。
 * Iter 12B 支持三通道：
 *   - direct          : 用户显式提问直接召回（默认主通道）；
 *   - focus-augmented : 用户发延续/复核口语（如「我又优化了，重新检查」）且主通道未命中时，自动借用焦点强代码锚词补全（降权+严门槛）；
 *   - tool-discovery  : 本轮 step 2..6 首次读到具体文件/函数时触发延迟召回（硬要求强代码标识符精确命中 + 严门槛，每轮最多 1 次）。
 */
export function evaluatePushRecall({ store, session, sessionId, cue, config, focusHint = "", anchorMode = "direct" }) {
  const t0 = performance.now();
  const cfg = { ...DEFAULT_RECALL_CONFIG, ...(config || {}) };
  const sid = String(sessionId || (session && (session.id || session.sessionId)) || "");
  const cleanCueRaw = String(cue || "").replace(/\s+/g, " ").trim();
  const cleanCue = redactSecrets(cleanCueRaw);
  const cleanFocus = redactSecrets(String(focusHint || "").replace(/\s+/g, " ").trim());

  // 纯密钥/令牌粘贴消息直接跳过召回，既不查库也不触发伪相关命中
  if (cleanCue !== cleanCueRaw) {
    const nonSecret = cleanCue.replace(/\[REDACTED\]/g, "").replace(/\bBearer\b/gi, "").replace(/[\s:=,'"`]+/g, "");
    if (nonSecret.length < 4) {
      return { injected: false, channel: null, anchorMode, skipReason: "trivial-cue", candidateCount: 0, items: [], recallText: "", injectedTokens: 0, checkMs: 0 };
    }
  }

  if (!cfg.enabled) {
    return { injected: false, channel: null, anchorMode, skipReason: "recall-disabled", candidateCount: 0, items: [], recallText: "", injectedTokens: 0, checkMs: 0 };
  }
  if (!store || typeof store.searchRecallPool !== "function") {
    return { injected: false, channel: null, anchorMode, skipReason: "no-store", candidateCount: 0, items: [], recallText: "", injectedTokens: 0, checkMs: 0 };
  }

  const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
  let surfaceLowerCache = null;
  let activeTextsCache = null;
  const getSurfaceLower = () => {
    if (!surfaceLowerCache) surfaceLowerCache = collectSurfaceTexts(session).map((t) => t.toLowerCase());
    return surfaceLowerCache;
  };
  const getActiveTexts = () => {
    if (!activeTextsCache) {
      activeTextsCache = (sid && typeof store.listMemories === "function")
        ? store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 120 }).map((m) => m && m.content).filter(Boolean)
        : [];
    }
    return activeTextsCache;
  };

  const hasSurface = Boolean(
    session && session.surface && Array.isArray(session.surface.nodes)
    && session.surface.nodes.length > 0 && typeof session.eventAt === "function"
  );

  const runPass = (passCue, passMode) => {
    // Bi-temporal shortcut for explicit historical/chronological queries (`before`, `after YYYY-MM-DD`, `previous`)
    if (passMode === "direct" && typeof store.queryBiTemporalRecall === "function") {
      const ti = detectTemporalIntent(passCue);
      if (ti.asksBefore || ti.afterDate > 0 || ti.beforeDate > 0) {
        const bt = store.queryBiTemporalRecall({ sessionId: sid, projectKey: sessCwd, query: passCue, limit: cfg.maxItems });
        if (bt && bt.matched && Array.isArray(bt.items) && bt.items.length > 0) {
          const picked = bt.items.slice(0, cfg.maxItems).map((m) => ({
            id: m.id, slot: m.slot, scope: m.scope, status: m.status, content: m.content,
            tags: m.tags || [], sourceSeqs: m.sourceSeqs || [], userLocked: !!m.userLocked,
            score: 1.0, feedbackFactor: 1, recallHits: Number(m.recallHits) || 0, recallCites: Number(m.recallCites) || 0,
            idHits: 0, gramHits: 0, tagHits: 0,
          }));
          const recallText = formatRecallBlock(picked);
          return { injected: true, channel: "bitemporal", anchorMode: passMode, skipReason: null, candidateCount: picked.length, items: picked, recallText, injectedTokens: estimateTokens(recallText), suppressFactKeys: bt.suppressFactKeys || [] };
        }
      }
    }
    const passTok = extractCueTokens(passCue);
    const minLen = passMode === "direct" ? 6 : 4;
    if (passCue.length < minLen || (passTok.identifiers.size === 0 && passTok.cjkBigrams.size < 2)) {
      return { injected: false, channel: null, anchorMode: passMode, skipReason: "trivial-cue", candidateCount: 0, items: [], recallText: "", injectedTokens: 0 };
    }
    if (passMode !== "direct" && passTok.identifiers.size === 0) {
      return { injected: false, channel: null, anchorMode: passMode, skipReason: "no-strong-anchor", candidateCount: 0, items: [], recallText: "", injectedTokens: 0 };
    }
    const candidates = store.searchRecallPool(passCue, {
      sessionId: sid,
      projectKey: sessCwd,
      terms: passTok.searchTerms,
      includeActiveSession: hasSurface,
      limit: 64,
    });
    const ftsSet = new Set(candidates.map((c) => c && c.id).filter(Boolean));
    // Merge 1-hop entity-graph recall candidates via RRF when available (direct channel)
    let graphRows = [];
    if (passMode === "direct" && typeof store.queryEntityGraphRecall === "function") {
      graphRows = store.queryEntityGraphRecall({ sessionId: sid, projectKey: sessCwd, query: passCue, limit: 8 }) || [];
      const seenCand = new Set(candidates.map((c) => c.id));
      for (const gm of graphRows) {
        if (gm && !seenCand.has(gm.id)) { candidates.push(gm); seenCand.add(gm.id); }
      }
    }
    if (!candidates.length) {
      return { injected: false, channel: null, anchorMode: passMode, skipReason: "empty-pool", candidateCount: 0, items: [], recallText: "", injectedTokens: 0 };
    }

    const minScore = passMode === "tool-discovery"
      ? Math.max(cfg.minScore + 0.10, 0.42)
      : (passMode === "focus-augmented" ? Math.max(cfg.minScore + 0.06, 0.38) : cfg.minScore);
    const maxItems = passMode === "tool-discovery" ? Math.min(cfg.maxItems, 2)
      : (passMode === "focus-augmented" ? Math.min(cfg.maxItems, 3) : cfg.maxItems);
    const maxTok = passMode === "tool-discovery" ? Math.min(cfg.maxTokens, 280)
      : (passMode === "focus-augmented" ? Math.min(cfg.maxTokens, 360) : cfg.maxTokens);
    const scoreScale = passMode === "focus-augmented" ? 0.90 : 1.0;

    // W7-03: 先纯评分过滤与排序，仅对进入 Top 候选延迟执行表面扫描与相似度去重
    const scoredRaw = [];
    const graphSet = new Set(graphRows.map((g) => g.id));
    for (const m of candidates) {
      const sc = scoreCandidate(m, passTok);
      // 辅助/工具发现通道硬要求强标识符精确命中（严守 FPR=0%）
      if (passMode !== "direct" && (!sc.strongId || sc.idHits < 1)) continue;
      const gBoost = graphSet.has(m.id) ? 0.14 : 0;
      const finalScore = Number((sc.score * scoreScale + gBoost).toFixed(4));
      if (finalScore < minScore) continue;
      scoredRaw.push({ m, sc, finalScore });
    }

    if (!scoredRaw.length) {
      return {
        injected: false,
        channel: null,
        anchorMode: passMode,
        skipReason: "below-threshold",
        candidateCount: candidates.length,
        items: [],
        recallText: "",
        injectedTokens: 0,
      };
    }

    scoredRaw.sort((a, b) => (b.finalScore - a.finalScore) || ((b.m.userLocked ? 1 : 0) - (a.m.userLocked ? 1 : 0)));

    const surfaceLower = getSurfaceLower();
    const activeTexts = getActiveTexts();
    const inspectLimit = Math.min(scoredRaw.length, Math.max(maxItems * 4, 16));
    const headerTok = 45;
    const picked = [];
    let usedTok = headerTok;
    let deduped = 0;

    for (let i = 0; i < inspectLimit && picked.length < maxItems; i += 1) {
      const { m, sc, finalScore } = scoredRaw[i];
      if (m.scope === "session" && m.status === "active" && !surfaceLower.length) {
        deduped += 1;
        continue;
      }
      if (m.status !== "active" && activeTexts.some((at) => memorySimilarity(at, m.content).nearDup)) {
        deduped += 1;
        continue;
      }
      if (surfaceLower.length && isAlreadyOnSurface(m.content, surfaceLower, cfg.dedupeThreshold)) {
        deduped += 1;
        continue;
      }
      const tok = estimateTokens(m.content) + 12;
      if (picked.length > 0 && usedTok + tok > maxTok) continue;
      picked.push({
        id: m.id,
        slot: m.slot,
        scope: m.scope,
        status: m.status,
        content: m.content,
        tags: m.tags || [],
        sourceSeqs: m.sourceSeqs || [],
        userLocked: !!m.userLocked,
        score: finalScore,
        feedbackFactor: sc.feedbackFactor ?? 1,
        recallHits: Number(m.recallHits) || 0,
        recallCites: Number(m.recallCites) || 0,
        idHits: sc.idHits,
        gramHits: sc.gramHits,
        tagHits: sc.tagHits || 0,
      });
      usedTok += tok;
    }

    if (!picked.length) {
      return {
        injected: false,
        channel: null,
        anchorMode: passMode,
        skipReason: deduped > 0 ? "all-on-surface" : "budget-exhausted",
        candidateCount: candidates.length,
        items: [],
        recallText: "",
        injectedTokens: 0,
      };
    }

    const hasFts = picked.some((it) => ftsSet.has(it.id));
    const hasGraph = picked.some((it) => graphSet.has(it.id));
    const resolvedChannel = (hasGraph && hasFts)
      ? "fts+entity-graph"
      : (hasGraph ? "entity-graph" : "fts");
    const recallText = formatRecallBlock(picked);
    const injectedTokens = estimateTokens(recallText);
    return {
      injected: true,
      channel: resolvedChannel,
      anchorMode: passMode,
      skipReason: null,
      candidateCount: candidates.length,
      items: picked,
      recallText,
      injectedTokens,
    };
  };

  // 主通道执行（direct 或显式 tool-discovery）
  if (anchorMode === "tool-discovery") {
    const r = runPass(cleanCue, "tool-discovery");
    return { ...r, checkMs: Number((performance.now() - t0).toFixed(2)) };
  }

  const primary = runPass(cleanCue, "direct");
  if (primary.injected) {
    return { ...primary, checkMs: Number((performance.now() - t0).toFixed(2)) };
  }

  // 通道 A（焦点复合线索兜底）：仅当用户发延续/复核口语（非纯寒暄、非无关句）且主通道未命中、且焦点含强代码锚点时补全
  if (cleanFocus && isContinuationCue(cleanCue) && (primary.skipReason === "trivial-cue" || primary.skipReason === "below-threshold")) {
    const focusRes = runPass(cleanFocus, "focus-augmented");
    if (focusRes.injected) {
      return { ...focusRes, checkMs: Number((performance.now() - t0).toFixed(2)) };
    }
  }

  return { ...primary, checkMs: Number((performance.now() - t0).toFixed(2)) };
}

/** 构造 DSH 原生协议的 Push 召回消息（source: { kind: "runtime-context", form: "recall" }）。 */
export function buildRecallUserMessage(recallText) {
  return {
    id: crypto.randomUUID(),
    role: "user",
    source: { kind: "runtime-context", form: "recall" },
    content: [{ type: "text", text: String(recallText || "") }],
  };
}

/** 检测助手回复文本实际引用了哪些被召回记忆条目，返回被引用记忆的 ID 列表（闭环效用与反馈加权真源）。 */
export function findCitedItemIds(assistantText, recalledItems) {
  const lower = String(assistantText || "").toLowerCase();
  if (!lower || !Array.isArray(recalledItems) || !recalledItems.length) return [];
  const citedIds = [];
  for (const it of recalledItems) {
    if (!it) continue;
    const tok = extractCueTokens(it.content || "");
    let matched = false;
    for (const id of tok.identifiers) {
      if (id.length >= 4 && lower.includes(id)) { matched = true; break; }
    }
    if (!matched && tok.cjkBigrams.size > 0) {
      let gHit = 0;
      for (const bg of tok.cjkBigrams) if (lower.includes(bg)) gHit += 1;
      if (gHit >= 2 && (gHit / tok.cjkBigrams.size) >= 0.28) matched = true;
    }
    if (matched) citedIds.push(it.id ? String(it.id) : "");
  }
  return citedIds;
}

/** 检测助手回复文本是否实际引用了先前召回的记忆条目（闭环效用证据）。 */
export function countCitedItems(assistantText, recalledItems) {
  return findCitedItemIds(assistantText, recalledItems).length;
}

/** Async Push Recall with optional pluggable EmbeddingPort RRF fusion (fail-soft to sync path). */
export async function evaluatePushRecallAsync(opts = {}) {
  const base = evaluatePushRecall(opts);
  const config = { ...DEFAULT_RECALL_CONFIG, ...(opts.config || {}) };
  return mergeEmbeddingRecallRrf({
    baseResult: base, store: opts.store, session: opts.session, sessionId: opts.sessionId,
    cue: opts.cue, config, embeddingPort: opts.embeddingPort, signal: opts.signal,
    formatRecallBlock, estimateTokensFn: estimateTokens,
  });
}

export default {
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
  fuseRrfRanks,
  cosineSimilarity,
  formatRecallBlock,
  evaluatePushRecall,
  evaluatePushRecallAsync,
  buildRecallUserMessage,
  findCitedItemIds,
  countCitedItems,
};
