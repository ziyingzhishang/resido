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
import { resolveDataRoot } from "../core/paths.js";
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile } from "./distill.js";
import { isRealUserEvent, isCheckpointEvent, isInternalSystemSession } from "./compact.js";
import { memorySimilarity, redactSecrets } from "./store.js";
import { estimateTokens } from "./tokens.js";

export const RECALL_OPEN_TAG = "<contextledger-recall>";
export const RECALL_CLOSE_TAG = "</contextledger-recall>";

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

export function readRecallConfig(bridgeDir) {
  const root = resolveDataRoot(bridgeDir);
  let j = {};
  try {
    j = JSON.parse(fs.readFileSync(path.join(root, "recall.json"), "utf8")) || {};
  } catch { j = {}; }
  return {
    enabled: j.enabled !== false,
    maxItems: Math.round(clampNum(j.maxItems, DEFAULT_RECALL_CONFIG.maxItems, 1, 10)),
    maxTokens: Math.round(clampNum(j.maxTokens, DEFAULT_RECALL_CONFIG.maxTokens, 100, 2000)),
    minScore: clampNum(j.minScore, DEFAULT_RECALL_CONFIG.minScore, 0.10, 0.90),
    dedupeThreshold: clampNum(j.dedupeThreshold, DEFAULT_RECALL_CONFIG.dedupeThreshold, 0.30, 0.98),
  };
}

export function writeRecallConfig(bridgeDir, patch) {
  const cur = readRecallConfig(bridgeDir);
  const p = (patch && typeof patch === "object") ? patch : {};
  const next = {
    enabled: p.enabled !== undefined ? !!p.enabled : cur.enabled,
    maxItems: Math.round(clampNum(p.maxItems !== undefined ? p.maxItems : cur.maxItems, cur.maxItems, 1, 10)),
    maxTokens: Math.round(clampNum(p.maxTokens !== undefined ? p.maxTokens : cur.maxTokens, cur.maxTokens, 100, 2000)),
    minScore: clampNum(p.minScore !== undefined ? p.minScore : cur.minScore, cur.minScore, 0.10, 0.90),
    dedupeThreshold: clampNum(p.dedupeThreshold !== undefined ? p.dedupeThreshold : cur.dedupeThreshold, cur.dedupeThreshold, 0.30, 0.98),
  };
  const root = resolveDataRoot(bridgeDir);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "recall.json"), JSON.stringify(next, null, 2) + "\n");
  return next;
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
    "以下为 ContextLedger 按当前提问从已折叠历史/跨会话记忆中自动召回的参考线索（若与当前代码或最新指示冲突，以最新原文为准）：",
  ];
  for (const it of items) {
    const slotTag = SLOT_ZH[it.slot] || it.slot || "记忆";
    const originTag = it.scope === "global" ? "全局共享"
      : it.scope === "project" ? "项目共享"
      : (it.status === "resolved" ? "已解决历史" : "已折叠历史");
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
      return { injected: false, channel: anchorMode, skipReason: "trivial-cue", candidateCount: 0, items: [], recallText: "", injectedTokens: 0, checkMs: 0 };
    }
  }

  if (!cfg.enabled) {
    return { injected: false, channel: anchorMode, skipReason: "recall-disabled", candidateCount: 0, items: [], recallText: "", injectedTokens: 0, checkMs: 0 };
  }
  if (!store || typeof store.searchRecallPool !== "function") {
    return { injected: false, channel: anchorMode, skipReason: "no-store", candidateCount: 0, items: [], recallText: "", injectedTokens: 0, checkMs: 0 };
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

  const runPass = (passCue, passMode) => {
    const passTok = extractCueTokens(passCue);
    const minLen = passMode === "direct" ? 6 : 4;
    if (passCue.length < minLen || (passTok.identifiers.size === 0 && passTok.cjkBigrams.size < 2)) {
      return { injected: false, channel: passMode, skipReason: "trivial-cue", candidateCount: 0, items: [], recallText: "", injectedTokens: 0 };
    }
    if (passMode !== "direct" && passTok.identifiers.size === 0) {
      return { injected: false, channel: passMode, skipReason: "no-strong-anchor", candidateCount: 0, items: [], recallText: "", injectedTokens: 0 };
    }
    const candidates = store.searchRecallPool(passCue, { sessionId: sid, projectKey: sessCwd, terms: passTok.searchTerms, limit: 64 });
    if (!candidates.length) {
      return { injected: false, channel: passMode, skipReason: "empty-pool", candidateCount: 0, items: [], recallText: "", injectedTokens: 0 };
    }

    const surfaceLower = getSurfaceLower();
    const activeTexts = getActiveTexts();
    const minScore = passMode === "tool-discovery"
      ? Math.max(cfg.minScore + 0.10, 0.42)
      : (passMode === "focus-augmented" ? Math.max(cfg.minScore + 0.06, 0.38) : cfg.minScore);
    const maxItems = passMode === "tool-discovery" ? Math.min(cfg.maxItems, 2)
      : (passMode === "focus-augmented" ? Math.min(cfg.maxItems, 3) : cfg.maxItems);
    const maxTok = passMode === "tool-discovery" ? Math.min(cfg.maxTokens, 280)
      : (passMode === "focus-augmented" ? Math.min(cfg.maxTokens, 360) : cfg.maxTokens);
    const scoreScale = passMode === "focus-augmented" ? 0.90 : 1.0;

    const scored = [];
    let deduped = 0;
    for (const m of candidates) {
      const sc = scoreCandidate(m, passTok);
      // 辅助/工具发现通道硬要求强标识符精确命中（严守 FPR=0%）
      if (passMode !== "direct" && (!sc.strongId || sc.idHits < 1)) continue;
      const finalScore = Number((sc.score * scoreScale).toFixed(4));
      if (finalScore < minScore) continue;
      if (m.status !== "active" && activeTexts.some((at) => memorySimilarity(at, m.content).nearDup)) {
        deduped += 1;
        continue;
      }
      if (surfaceLower.length && isAlreadyOnSurface(m.content, surfaceLower, cfg.dedupeThreshold)) {
        deduped += 1;
        continue;
      }
      scored.push({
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
    }

    if (!scored.length) {
      return {
        injected: false,
        channel: passMode,
        skipReason: deduped > 0 ? "all-on-surface" : "below-threshold",
        candidateCount: candidates.length,
        items: [],
        recallText: "",
        injectedTokens: 0,
      };
    }

    scored.sort((a, b) => (b.score - a.score) || ((b.userLocked ? 1 : 0) - (a.userLocked ? 1 : 0)));

    const headerTok = 45;
    const picked = [];
    let usedTok = headerTok;
    for (const it of scored) {
      if (picked.length >= maxItems) break;
      const tok = estimateTokens(it.content) + 12;
      if (picked.length > 0 && usedTok + tok > maxTok) continue;
      picked.push(it);
      usedTok += tok;
    }

    const recallText = formatRecallBlock(picked);
    const injectedTokens = estimateTokens(recallText);
    return {
      injected: picked.length > 0,
      channel: passMode,
      skipReason: picked.length > 0 ? null : "budget-exhausted",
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

/**
 * 创建 Push 自动召回运行时控制器：
 *   - middleware(payload, next)：挂在 agent/pre-step（{ global: true }），每轮 step===1 自动按线索注入召回块；
 *   - onSessionEvent(session, event)：监听 assistant/message 回写闭环引用率（recall_events.cited）。
 */
export function createPushRecall(opts) {
  const {
    bridgeDir,
    store,
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    sessionFileFn = defaultSessionFile,
    log = () => {},
  } = opts || {};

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
      if (txt.includes(RECALL_OPEN_TAG)) return true;
      const src = (m && (m.source || (m.data && m.data.source))) || {};
      // 显式排除 subagent 父工作集（其亦复用 DSH form:'recall'），避免阻断子代理首步独立召回
      if (src.form === "recall" && !txt.includes("<contextledger-parent-workset")) return true;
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
        res = evaluatePushRecall({ store, session, sessionId: sid, cue: userCue, focusHint, config: cfg });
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
      });
      setBounded(pendingCitations, sid, { recallId: rec.id, items: res.items, createdAt: Date.now() }, 512);
      log(`push-recall[${res.channel || "direct"}] injected: ${res.items.length} items (~${res.injectedTokens} tok, ${res.checkMs}ms)`);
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
