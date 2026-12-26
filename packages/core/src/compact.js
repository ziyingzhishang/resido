/**
 * Resido core compact — host-agnostic compaction interval selection, tool-call pairing
 * invariants, and checkpoint framing helpers (zero external dependencies).
 *
 * Host-specific write transactions (e.g., DSH `session.append` 4-event commit and
 * `deriveOpenTurn`) live in the respective host adapter package (`@resido/dsh/lib/compact.js`).
 */
import crypto from "node:crypto";
import { estimateTokens } from "./tokens.js";
import { inspectEventMedia, eventHasActiveImage, formatEventTextWithMedia } from "./media.js";

/** 帧常量：与 @deepseek-ai/dsh-compaction-basic/summarizer.ts 逐字一致（保证 checkpoint 与原生折叠同形）。 */
export const CHECKPOINT_PREAMBLE =
  "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.";
export const SUMMARY_OPEN_TAG = "<compacted-summary>";
export const SUMMARY_CLOSE_TAG = "</compacted-summary>";

/** 摘要器标识：Resido 规则/结构化蒸馏，走 compaction/summary "unmarked / other summarizer" 分支。 */
export const DISTILL_PROVIDER = "resido";
export const LEGACY_DISTILL_PROVIDER = "contextledger";
export const RESIDO_META_PREFIX = "<!-- resido:meta ";
export const RESIDO_META_SUFFIX = " -->";

export function formatResidoMetaComment(meta) {
  const payload = meta && typeof meta === "object" ? meta : { v: 1, provider: DISTILL_PROVIDER };
  return `${RESIDO_META_PREFIX}${JSON.stringify(payload)}${RESIDO_META_SUFFIX}`;
}

export function parseResidoMetaComment(text) {
  const s = String(text || "");
  const start = s.indexOf(RESIDO_META_PREFIX);
  if (start < 0) return null;
  const end = s.indexOf(RESIDO_META_SUFFIX, start + RESIDO_META_PREFIX.length);
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(s.slice(start + RESIDO_META_PREFIX.length, end).trim());
    return (parsed && typeof parsed === "object") ? parsed : null;
  } catch {
    return null;
  }
}

export function makeCompactionId() {
  return "resido-" + crypto.randomUUID();
}

/** 单事件的 in-progress tool-call 余额变化（复刻 @deepseek-ai/dsh-compaction/tool-pairing 的 eventDelta）。 */
export function eventDelta(ev) {
  if (!ev) return 0;
  if (ev.type === "assistant/message") {
    const c = ev.data && ev.data.message && ev.data.message.content;
    return Array.isArray(c) ? c.filter((b) => b && b.type === "tool-call").length : 0;
  }
  if (ev.type === "tool/result") return -1;
  return 0;
}

/** 该 user/message 是否为折叠 checkpoint（历史折叠产物，非真实回合起点）。 */
export function isCheckpointEvent(ev) {
  return !!(ev && ev.type === "user/message" && ev.data && ev.data.source
    && ev.data.source.kind === "compact-checkpoint");
}

/** 区分 Resido 自产 checkpoint 与宿主官方 compaction-basic checkpoint（优先结构化锚点，向后兼容中文标记）。 */
export function isResidoCheckpointEvent(ev) {
  if (!isCheckpointEvent(ev)) return false;
  const d = ev.data || {};
  const src = d.source || {};
  if (src.residoMeta && typeof src.residoMeta === "object") {
    const p = String(src.residoMeta.provider || "");
    if (!p || p === DISTILL_PROVIDER || p === LEGACY_DISTILL_PROVIDER) return true;
  }
  const cid = String(src.compactionId || "");
  if (cid.startsWith("resido-") || cid.startsWith("cl-")
      || src.provider === DISTILL_PROVIDER || src.provider === LEGACY_DISTILL_PROVIDER) {
    return true;
  }
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  const txt = Array.isArray(c) ? c.map((b) => (b && b.text) || "").join("\n") : String(c || "");
  const meta = parseResidoMetaComment(txt);
  if (meta && (!meta.provider || meta.provider === DISTILL_PROVIDER || meta.provider === LEGACY_DISTILL_PROVIDER)) {
    return true;
  }
  return txt.includes("Resido") || txt.includes("ContextLedger") || txt.includes("〔人工锁定·永不丢失〕")
    || (txt.includes("〔当前目标〕") && txt.includes("〔生效约束〕"));
}

/** 向后兼容导出别名。 */
export const isContextLedgerCheckpointEvent = isResidoCheckpointEvent;

/** 宿主以 user 角色注入的系统文本标记（与 gate.js / distill.js 同口径）。 */
const INJECTED_USER_MARKS = ["<system-reminder>", "<available_skills>", "[MNEMON]",
  "MNEMON RUNTIME MEMORY SNAPSHOT", "Time sampled while preparing turn"];

/** 真实用户回合起点判定：排除 checkpoint 与宿主注入的 user/message（skill-catalog /
 * runtime-context / time-context / dsh-mnemon / tool-jobs 等），防止 keepRecentTurns
 * 误把末尾两条宿主注入消息当成"最近 2 轮"而把用户最新真实提问阴影折走。 */
export function isRealUserEvent(ev) {
  if (!ev || ev.type !== "user/message" || isCheckpointEvent(ev)) return false;
  const d = ev.data || {};
  const kind = String((d.source && d.source.kind) || "");
  if (kind) return kind === "user";
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  const txt = Array.isArray(c) ? c.map((b) => (b && b.text) || "").join("") : String(c || "");
  if (!txt && inspectEventMedia(ev).totalImages > 0) return true;
  return !INJECTED_USER_MARKS.some((m) => txt.includes(m));
}

const INTERNAL_SESSION_PREFIXES = ["system-", "internal-", "compaction-"];
const INTERNAL_ORIGINS = new Set(["internal", "system", "background"]);
const _internalSessionMatchers = new Set();

/**
 * Register a host-specific internal/background session matcher.
 * Returns a disposer that removes the matcher cleanly.
 */
export function registerInternalSessionMatcher(fn) {
  if (typeof fn !== "function") {
    throw new TypeError("registerInternalSessionMatcher expects a function");
  }
  _internalSessionMatchers.add(fn);
  return () => {
    _internalSessionMatchers.delete(fn);
  };
}

/**
 * Detect internal/background system sessions that must be skipped by context governance.
 * Matches generic prefixes/origins plus any host-registered matchers via `registerInternalSessionMatcher`.
 */
export function isInternalSystemSession(sessionOrId) {
  if (!sessionOrId) return false;
  for (const matcher of _internalSessionMatchers) {
    try {
      if (matcher(sessionOrId)) return true;
    } catch (_err) {
      void _err;
    }
  }
  if (typeof sessionOrId === "string") {
    const s = sessionOrId.trim().toLowerCase();
    return INTERNAL_SESSION_PREFIXES.some((p) => s.startsWith(p));
  }
  const sid = String(sessionOrId.id || sessionOrId.sessionId || "").trim().toLowerCase();
  if (sid && INTERNAL_SESSION_PREFIXES.some((p) => sid.startsWith(p))) return true;
  const hdr = (sessionOrId.header && typeof sessionOrId.header === "object") ? sessionOrId.header : null;
  const origin = String((hdr && hdr.origin) || sessionOrId.origin || "").trim().toLowerCase();
  if (origin && INTERNAL_ORIGINS.has(origin)) return true;
  return false;
}

/**
 * 选取要折叠（阴影替换）的表面区间：保留最近 keepRecentTurns 个真实回合原文，折叠更旧历史。
 * 两端必须落在 tool-call 配对平衡切口（cum 余额==0），否则收紧边界（区间退化为安全区）。
 * v11.6 宪法段保护（opts.preserveSeqs，只扩展不改旧语义）：被保护 seq **硬排除出阴影区间**——
 *   - 保护区与折叠区间交叠但余量只剩单段连续可折叠（边/角重叠）→ 切开（trim）后照常折叠；
 *   - 保护区把折叠区间切成 ≥2 段（横跨）/ 全覆盖 / 排除后无可折叠余量 → 整段跳过，
 *     返回 {skipped:true, reason, preservedCount, preservedSeqs}（reason ∈
 *     preserve-crosses-shadow | preserve-covers-shadow | no-foldable-after-preserve）；
 *   - preserveSeqs 缺省/为空时行为与旧版逐字一致（返回体只增 preservedCount/preservedSeqs 字段）。
 * @param nodes 表面节点 seq 列表（model-visible 顺序）
 * @param eventAt (seq)=>SessionEvent|undefined
 * @param opts {keepRecentTurns, preserveSeqs:number[]}
 * @returns {startSeq,endSeq,shadowedSeqs,startIdx,endIdx,preservedCount,preservedSeqs}
 *          或 null（无可安全折叠的历史）或 {skipped:true,...}（宪法段保护跳过）
 */
/**
 * v0.5 Iter 3：跨轮动态 Token 尾窗解析器（纯内存 O(N)，零 LLM）。
 * 在「永远保留最新 minKeepTurns=1 轮」硬不变量下：
 *   1. 若倒数第 2 轮起累加尾窗超过 tailTokenBudget → 自动收缩 keep（如 2→1），防止单轮 80k 巨轮拖死折叠；
 *   2. 若存在 >= keepRecentTurns+2 轮且额外旧轮为轻量对话（<=3,000 tok 且总尾窗 <= tailTokenBudget）→ 适度扩展至 maxKeepTurns（默认 3），维持连续短对话丝滑语境；
 *   3. tailTokenBudget <= 0 时严格退回固定 keepRecentTurns，100% 向后兼容。
 */
export function resolveDynamicKeepTurns(events, turnStarts, opts = {}) {
  const baseKeep = Number.isInteger(opts.keepRecentTurns) && opts.keepRecentTurns > 0
    ? opts.keepRecentTurns : 2;
  const budget = Number(opts.tailTokenBudget) || 0;
  // 少于或等于 baseKeep 轮的新会话交由冷启 A/C（earlyTurnStormNoiseTokens）专职判定，动态尾窗不越权收缩
  if (!Array.isArray(turnStarts) || turnStarts.length <= baseKeep || budget <= 0) {
    return { keepTurns: baseKeep, dynamicApplied: false, tailTokens: 0 };
  }
  const minKeep = Math.max(1, Number(opts.minKeepTurns) || 1);
  const maxExpand = Math.max(baseKeep, Number(opts.maxKeepTurns) || Math.max(baseKeep, 3));
  const turnTokensAt = (turnPos) => {
    const from = turnStarts[turnPos];
    const to = (turnPos + 1 < turnStarts.length) ? turnStarts[turnPos + 1] : events.length;
    let tok = 0;
    for (let i = from; i < to; i++) {
      const ev = events[i];
      if (!ev) continue;
      const txt = formatEventTextWithMedia(ev);
      if (txt) tok += estimateTokens(txt);
    }
    return tok;
  };

  let kept = Math.min(minKeep, turnStarts.length);
  let accTok = 0;
  for (let k = 1; k <= kept; k++) {
    accTok += turnTokensAt(turnStarts.length - k);
  }
  const maxPossible = Math.max(kept, turnStarts.length - 1);
  const upperCap = turnStarts.length >= (baseKeep + 2) ? Math.min(maxExpand, maxPossible) : Math.min(baseKeep, maxPossible);
  while (kept < upperCap) {
    const nextTurnIdx = turnStarts.length - (kept + 1);
    const nextTok = turnTokensAt(nextTurnIdx);
    if (kept >= baseKeep && nextTok > 3000) break;
    if (accTok + nextTok > budget) break;
    accTok += nextTok;
    kept += 1;
  }
  return {
    keepTurns: kept,
    dynamicApplied: kept !== baseKeep,
    tailTokens: accTok,
  };
}

export function selectShadowSpan(nodes, eventAt, opts = {}) {
  const baseKeep = Number.isInteger(opts.keepRecentTurns) && opts.keepRecentTurns > 0
    ? opts.keepRecentTurns : 2;
  const rawPreserve = Array.isArray(opts.preserveSeqs)
    ? opts.preserveSeqs
    : (opts.preserveSeqs && typeof opts.preserveSeqs[Symbol.iterator] === "function" ? [...opts.preserveSeqs] : []);
  const preserve = new Set(
    rawPreserve.map((s) => Number(s)).filter((s) => Number.isFinite(s)));
  if (!Array.isArray(nodes) || nodes.length === 0) return null;

  const events = nodes.map((s) => eventAt(s));
  const types = events.map((e) => (e ? e.type : null));
  const isConv = (t) => t === "user/message" || t === "assistant/message" || t === "tool/result";

  // 第一个可折叠节点（跳过开头的 system/developer，保持不动）
  const firstEligible = types.findIndex(isConv);
  if (firstEligible < 0) return null;

  // 真实回合起点 = 真实用户发起的 user/message（排除 checkpoint 与宿主注入消息）
  const turnStarts = [];
  events.forEach((e, i) => {
    if (isRealUserEvent(e)) turnStarts.push(i);
  });
  const dyn = resolveDynamicKeepTurns(events, turnStarts, {
    keepRecentTurns: baseKeep,
    tailTokenBudget: opts.tailTokenBudget,
    minKeepTurns: opts.minKeepTurns,
    maxKeepTurns: opts.maxKeepTurns,
  });
  const keepRecentTurns = dyn.keepTurns;
  if (turnStarts.length <= keepRecentTurns) return null; // 历史不足，无须折叠

  const recentStart = turnStarts[turnStarts.length - keepRecentTurns];
  let startIdx = firstEligible;
  let endIdx = recentStart - 1;
  if (endIdx < startIdx) return null;

  // tool-call 配对平衡：切口在节点 i 之前平衡 ⟺ cum[i-1]==0（cum[-1]=0）；切口在节点 i 之后 ⟺ cum[i]==0
  const cum = [];
  let bal = 0;
  for (const e of events) { bal += eventDelta(e); cum.push(bal); }
  const cutBefore = (i) => (i === 0 ? 0 : cum[i - 1]);

  while (startIdx <= endIdx && cutBefore(startIdx) !== 0) startIdx++;
  while (endIdx >= startIdx && cum[endIdx] !== 0) endIdx--;
  if (endIdx < startIdx) return null;
  if (cutBefore(startIdx) !== 0 || cum[endIdx] !== 0) return null;

  // ---- v11.6 宪法段保护：被保护 seq 硬排除出阴影区间 ----
  let preservedCount = 0;
  let preservedSeqs = [];
  if (preserve.size > 0) {
    const prot = [];
    for (let i = startIdx; i <= endIdx; i++) if (preserve.has(nodes[i])) prot.push(i);
    if (prot.length > 0) {
      preservedCount = prot.length;
      preservedSeqs = prot.map((i) => nodes[i]);
      // 保护段切开后的连续可折叠余量（runs）
      const runs = [];
      let run = null;
      for (let i = startIdx; i <= endIdx; i++) {
        if (preserve.has(nodes[i])) { run = null; continue; }
        if (!run) { run = { s: i, e: i }; runs.push(run); } else run.e = i;
      }
      if (runs.length !== 1) {
        return {
          skipped: true,
          reason: runs.length === 0 ? "preserve-covers-shadow" : "preserve-crosses-shadow",
          preservedCount,
          preservedSeqs,
        };
      }
      startIdx = runs[0].s;
      endIdx = runs[0].e;
      // 排除保护段后可能切开 tool-call 配对 → 再收紧一次边界
      while (startIdx <= endIdx && cutBefore(startIdx) !== 0) startIdx++;
      while (endIdx >= startIdx && cum[endIdx] !== 0) endIdx--;
      if (endIdx < startIdx) {
        return {
          skipped: true,
          reason: "no-foldable-after-preserve",
          preservedCount,
          preservedSeqs,
        };
      }
    }
  }

  const shadowedSeqs = nodes.slice(startIdx, endIdx + 1).map((s) => s);
  return {
    startSeq: nodes[startIdx],
    endSeq: nodes[endIdx],
    shadowedSeqs,
    startIdx,
    endIdx,
    preservedCount,
    preservedSeqs,
    effectiveKeepTurns: keepRecentTurns,
    dynamicTailApplied: dyn.dynamicApplied,
  };
}

function quickEventTokens(ev) {
  if (!ev || !ev.data) return 0;
  const d = ev.data;
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  let n = 0;
  if (typeof c === "string") {
    n = estimateTokens(c);
  } else if (Array.isArray(c)) {
    for (const b of c) {
      if (!b) continue;
      if (typeof b.text === "string") n += estimateTokens(b.text);
      else if (typeof b.thinking === "string") n += estimateTokens(b.thinking);
      else if (typeof b.arguments === "string") n += estimateTokens(b.arguments);
      else if (b.input && typeof b.input === "object") {
        try { n += estimateTokens(JSON.stringify(b.input)); } catch { /* ignore */ }
      }
    }
    const media = inspectEventMedia(ev);
    if (media.totalImages > 0) {
      n += media.activeVisionTokens + media.offloadedTokens;
    }
  }
  return n;
}

function quickEventText(ev) {
  if (!ev || !ev.data) return "";
  return formatEventTextWithMedia(ev).trim();
}

/**
 * Iter 6：超长单轮分段换页区间选择器（100% 遵循 DSH dsh-compaction-basic/region.ts selectCompactableRange 协议）。
 * 当单一活跃轮次跑了 12~120 步导致常规按 user/message 切分无法折叠时，保留尾部最近 retainTailSteps 步
 * （且不拆散任何 tool-call/tool-result 配对），将前半段已完成步骤连同更早历史安全折叠为一个工作集 checkpoint；
 * 同时提取被折叠的当前轮真实用户输入（activeTurnUserText），确保模型绝不遗忘当前轮原始指令。
 *
 * @param nodes 表面节点 seq 列表
 * @param eventAt (seq)=>SessionEvent|undefined
 * @param opts { retainTailSteps=6, retainTailTokens=16000, minFoldSteps=6 }
 * @returns { startSeq, endSeq, shadowedSeqs, startIdx, endIdx, subTurn:true, foldedSteps, retainedSteps, activeTurnUserText } | null
 */
export function selectSubTurnShadowSpan(nodes, eventAt, opts = {}) {
  const retainTailSteps = Math.max(2, Number(opts.retainTailSteps) || 6);
  const retainTailTokens = Math.max(2000, Number(opts.retainTailTokens) || 16000);
  const minFoldSteps = Math.max(2, Number(opts.minFoldSteps) || 6);
  const protectUserTurnImages = opts.protectUserTurnImages !== false;
  const rawPreserve = Array.isArray(opts.preserveSeqs)
    ? opts.preserveSeqs
    : (opts.preserveSeqs && typeof opts.preserveSeqs[Symbol.iterator] === "function" ? [...opts.preserveSeqs] : []);
  const preserve = new Set(
    rawPreserve.map((s) => Number(s)).filter((s) => Number.isFinite(s)));
  if (!Array.isArray(nodes) || nodes.length < 6) return null;

  const events = nodes.map((s) => eventAt(s));
  const types = events.map((e) => (e ? e.type : null));
  const isConv = (t) => t === "user/message" || t === "assistant/message" || t === "tool/result";

  const firstEligible = types.findIndex(isConv);
  if (firstEligible < 0) return null;

  // tool-call 配对余额前缀和：cutBefore(i)===0 表示在 i 处切开不会拆散任何调用对
  const cum = [];
  let bal = 0;
  for (const e of events) { bal += eventDelta(e); cum.push(bal); }
  const cutBefore = (i) => (i === 0 ? 0 : cum[i - 1]);

  // 从末尾倒扫，保留至少 retainTailSteps 个助手步（且若体积仍不足 retainTailTokens 且步数未翻倍可适度保留）
  let keepFromIdx = nodes.length;
  let retainedSteps = 0;
  let retainedTokens = 0;
  for (let i = nodes.length - 1; i >= firstEligible; i--) {
    keepFromIdx = i;
    retainedTokens += quickEventTokens(events[i]);
    if (types[i] === "assistant/message") retainedSteps += 1;
    if (retainedSteps >= retainTailSteps && (retainedTokens >= retainTailTokens || retainedSteps >= retainTailSteps + 2)) {
      break;
    }
  }
  if (keepFromIdx <= firstEligible) return null;

  // 严格对齐平衡切口，且绝不让保留尾部以孤立 tool/result 开头
  while (keepFromIdx > firstEligible && (cutBefore(keepFromIdx) !== 0 || types[keepFromIdx] === "tool/result")) {
    keepFromIdx -= 1;
  }
  if (keepFromIdx <= firstEligible) return null;

  let startIdx = firstEligible;
  let endIdx = keepFromIdx - 1;
  while (startIdx <= endIdx && cutBefore(startIdx) !== 0) startIdx += 1;
  while (endIdx >= startIdx && cum[endIdx] !== 0) endIdx -= 1;
  if (endIdx < startIdx) return null;
  if (cutBefore(startIdx) !== 0 || cum[endIdx] !== 0) return null;

  // v0.3 多模态当轮硬保护：若当前活跃轮开篇真实用户消息携带未卸载参考图且落入 sub-turn 折叠区间，
  // 将其硬保护排除出折叠区间（推后 startIdx 保留该图原样可见），避免当轮改图/排障中途失去视觉参考。
  let protectedUserImageSeq = null;
  if (protectUserTurnImages) {
    let lastRealUserIdx = -1;
    for (let i = nodes.length - 1; i >= firstEligible; i--) {
      if (isRealUserEvent(events[i])) { lastRealUserIdx = i; break; }
    }
    if (lastRealUserIdx >= startIdx && lastRealUserIdx <= endIdx && eventHasActiveImage(events[lastRealUserIdx])) {
      protectedUserImageSeq = nodes[lastRealUserIdx];
      // 若该带图用户消息位于折叠区间起点，直接将其后移保留；若位于中段，优先仅折叠其后的工具风暴段
      startIdx = lastRealUserIdx + 1;
      while (startIdx <= endIdx && cutBefore(startIdx) !== 0) startIdx += 1;
      while (endIdx >= startIdx && cum[endIdx] !== 0) endIdx -= 1;
      if (endIdx < startIdx || cutBefore(startIdx) !== 0 || cum[endIdx] !== 0) return null;
    }
  }

  // Phase 2：宪法段保护对齐 selectShadowSpan（若保护 seq 落入分段区间则修剪为单连续段，否则安全跳过）
  let preservedCount = 0;
  let preservedSeqs = [];
  if (preserve.size > 0) {
    const prot = [];
    for (let i = startIdx; i <= endIdx; i++) if (preserve.has(nodes[i])) prot.push(i);
    if (prot.length > 0) {
      preservedCount = prot.length;
      preservedSeqs = prot.map((i) => nodes[i]);
      const runs = [];
      let run = null;
      for (let i = startIdx; i <= endIdx; i++) {
        if (preserve.has(nodes[i])) { run = null; continue; }
        if (!run) { run = { s: i, e: i }; runs.push(run); } else run.e = i;
      }
      if (runs.length !== 1) return null;
      startIdx = runs[0].s;
      endIdx = runs[0].e;
      while (startIdx <= endIdx && cutBefore(startIdx) !== 0) startIdx += 1;
      while (endIdx >= startIdx && cum[endIdx] !== 0) endIdx -= 1;
      if (endIdx < startIdx || cutBefore(startIdx) !== 0 || cum[endIdx] !== 0) return null;
    }
  }

  // 统计被折叠段内已完成的助手步骤数，避免对短区间做无意义折叠
  let foldedSteps = 0;
  let activeTurnUserText = "";
  for (let i = startIdx; i <= endIdx; i++) {
    if (types[i] === "assistant/message") foldedSteps += 1;
    if (isRealUserEvent(events[i])) {
      const txt = quickEventText(events[i]);
      if (txt) activeTurnUserText = txt.slice(0, 1200);
    }
  }
  if (foldedSteps < minFoldSteps) return null;

  // 若保留尾部已包含最新的真实用户输入，则说明本轮指令未被折走，无需重复置顶
  for (let i = endIdx + 1; i < nodes.length; i++) {
    if (isRealUserEvent(events[i])) {
      activeTurnUserText = "";
      break;
    }
  }

  let actualRetainedSteps = 0;
  for (let i = endIdx + 1; i < nodes.length; i++) {
    if (types[i] === "assistant/message") actualRetainedSteps += 1;
  }

  return {
    startSeq: nodes[startIdx],
    endSeq: nodes[endIdx],
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
    startIdx,
    endIdx,
    preservedCount,
    preservedSeqs,
    protectedUserImageSeq,
    subTurn: true,
    foldedSteps,
    retainedSteps: actualRetainedSteps,
    activeTurnUserText,
  };
}

/** checkpoint 替换消息的 content（与原生 frameSummary 逐字同形）。 */
export function buildCheckpointContent(workingSet) {
  return [
    { type: "text", text: CHECKPOINT_PREAMBLE + "\n\n" + SUMMARY_OPEN_TAG },
    { type: "text", text: String(workingSet || "") },
    { type: "text", text: SUMMARY_CLOSE_TAG },
  ];
}

/** compaction/summary 的 summary 块（纯文本，安全投影）。 */
export function buildSummaryBlocks(workingSet) {
  return [{ type: "text", text: String(workingSet || "") }];
}

/** checkpoint user/message 全形状（role/id/source/content）；id 可注入以便单测稳定。
 * v11.6：source 增 focusId（调用方传入，可空=null）——只扩展不改语义。
 * Wave D：source 增 residoMeta（结构化协议锚点）。 */
export function buildCheckpointMessage(compactionId, workingSet, msgId, focusId = null, residoMeta = null) {
  return {
    role: "user",
    id: msgId || crypto.randomUUID(),
    source: {
      kind: "compact-checkpoint",
      compactionId,
      focusId: focusId ?? null,
      residoMeta: (residoMeta && typeof residoMeta === "object")
        ? residoMeta
        : { v: 1, provider: DISTILL_PROVIDER },
    },
    content: buildCheckpointContent(workingSet),
  };
}
