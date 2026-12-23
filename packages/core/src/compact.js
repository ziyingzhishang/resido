/** ContextLedger v11 · 上下文真刷新（MemGPT 式换页）。
 * 设计（用户裁定）：校准结果不再拼进用户消息，而是**直接刷新右会话的上下文本体**——
 * 用 DSH 原生 compaction 协议把右会话"较旧历史"折叠成一个 ContextLedger 工作集 checkpoint，
 * 旧历史在会话表面（surface）被 checkpoint 阴影替换，下一轮只携带[工作集+最近回合]。
 *
 * 官方契约逐字复刻（app.asar 源码 dsh-compaction-basic/region.ts `commitCompactionBody`）：
 *   session.append('compaction/start', {compactionId, turn})
 *   session.append('compaction/summary', {compactionId, summary, shadowedRange, shadowedSeqs,
 *                                         shadowedTokenCount, provider, model})   // "unmarked / other summarizer" 分支
 *   session.append('user/message', checkpointMsg,
 *     { surfaceOp:{op:'replace', startSeq, endSeq}, sourceEventSeqs:[start, summary, ...shadowedSeqs] })
 *   session.append('compaction/end', {compactionId, turn})
 * turn 归属不变量（2026-11-19 修复，SessionFormatError: "compaction/start does not match the open turn"）：
 *   turn 必须**严格等于当前打开的 turn**（仅无 turn 打开时为 null），且 start/end 携带同一 owner——
 *   校验器 `@deepseek-ai/dsh-session-format-v3-to-v4` 的 Relationships.compact() 逐字要求。
 *   本模块通过 deriveOpenTurn(session) 自动推导，调用方不再手填（opts.turn 仅作无法推导时的回退）。
 * 关键依据：
 *   - SurfaceOp 注释："Used by compaction; any surface-replacing producer may use it."（ContextLedger 可合法做替换）
 *   - compaction/summary 类型："unmarked template, remote, or other summarizer"（非 LLM 蒸馏器是合法摘要来源）
 *   - checkpoint 消息 source = compactCheckpointSource(compactionId) = {kind:'compact-checkpoint', compactionId}
 *     帧（CHECKPOINT_PREAMBLE + <compacted-summary>…</compacted-summary>）与原生折叠逐字一致。
 *
 * 纯函数（eventDelta / selectShadowSpan / buildCheckpoint*）可单测；
 * applyContextRefresh 为唯一写入点，且 session.append 契约校验失败=整体抛错、不改 log（事务性），
 * 失败时补记 compaction/end{error} 释放折叠锁，绝不留悬空锁。 */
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

/** v12 turn 归属修复（2026-11-19）：从会话事件流推导"当前打开的 turn"。
 * 校验器不变量：compaction/start.turn 必须严格等于打开中的 turn（无 turn 打开才允许 null），
 * 且 compaction/end 必须携带与 start 相同的 owner（否则抛 "compaction/end changes its owner turn"）。
 * 扫描方式：v4 事件 seq 从 0 稠密，先指数探测+二分定位末条 lastSeq（O(log N)），
 * 再从 lastSeq 向下倒扫，命中首条 turn/start 或 turn/end 即返回——数学上与 0→N 正扫完全等价，
 * 避免长会话（数万事件）每次换页在主线程全量线性扫描。
 * @param session 活 Session（需 eventAt(seq)；stub 无此方法 → 返回 undefined=无法判定，由调用方回退 opts.turn）
 * @returns number|null|undefined  打开中的 turn 号 / 无 / 无法判定
 */
export function deriveOpenTurn(session) {
  if (!session || typeof session.eventAt !== "function") return undefined;
  const MAX_SEQ = 500000;
  const safeAt = (seq) => {
    try { return session.eventAt(seq); } catch { return undefined; }
  };
  let lo = -1;
  // v2 O(1) 快速路径：真实 DSH Session 暴露 session.seq（末条偏移），无需二分探测
  if (Number.isInteger(session.seq) && session.seq > 0 && safeAt(session.seq - 1)) {
    lo = session.seq - 1;
  } else {
    if (!safeAt(0)) return null;
    lo = 0;
    let hi = 1;
    while (hi < MAX_SEQ && safeAt(hi)) {
      lo = hi;
      hi = Math.min(MAX_SEQ, hi * 2);
    }
    if (hi === MAX_SEQ && safeAt(hi)) {
      lo = MAX_SEQ;
    } else {
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (safeAt(mid)) lo = mid;
        else hi = mid;
      }
    }
  }
  for (let seq = lo; seq >= 0; seq--) {
    const ev = safeAt(seq);
    if (!ev) continue;
    if (ev.type === "turn/end") return null;
    if (ev.type === "turn/start") {
      return ev.data && ev.data.turn !== null && ev.data.turn !== undefined ? ev.data.turn : null;
    }
  }
  return null;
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

const INTERNAL_SESSION_PREFIXES = ["mnemon-run-", "mnemon-", "system-", "internal-", "compaction-"];
const INTERNAL_ORIGINS = new Set(["internal", "system", "mnemon", "background"]);

/** 判定是否为 DSH 内部后台系统会话（如 Mnemon 后台记忆整理任务 `mnemon-run-v1-*`）。
 *  此类会话非用户交互工作流，必须被 ContextLedger 全链路跳过，防止污染状态文件/SQLite/快照。
 *  注意：明确放行普通主会话与 `origin === "subagent"` 的用户委托子代理。 */
export function isInternalSystemSession(sessionOrId) {
  if (!sessionOrId) return false;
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

/**
 * 唯一写入点：按原生 compaction 协议把工作集 checkpoint 阴影替换旧历史（刷新右会话上下文）。
 * session.append 契约校验失败=整体抛错、不改 log；失败补记 compaction/end{error} 释放锁。
 * v11.6：opts.focusId（可空）随 checkpoint 携带；ok 结果增 compactionId（只扩展不改语义）。
 * v12（2026-11-19 turn 归属修复）：turn 自动推导=当前打开的 turn（deriveOpenTurn），
 *   start/end/error-end 三处写入同一 owner；opts.turn 仅在无法推导（stub 无 eventAt）时回退使用。
 * @param session 活 Session（ctx.sessions.get(id) / agent.session）
 * @param opts {compactionId, workingSet, shadow, shadowedTokenCount, provider, model, turn?, msgId, focusId}
 * @returns {ok, compactionId, startSeq, summarySeq, endSeq} 或 {ok:false, error}
 */
export function applyContextRefresh(session, opts) {
  const {
    compactionId, workingSet, shadow, shadowedTokenCount,
    provider = DISTILL_PROVIDER, model = "resido-distill-v2", turn, msgId,
    focusId = null, residoMeta = null,
  } = opts || {};
  if (!session || typeof session.append !== "function") {
    return { ok: false, error: "session.append 不可用" };
  }
  if (!shadow || !Array.isArray(shadow.shadowedSeqs) || shadow.shadowedSeqs.length === 0) {
    return { ok: false, error: "shadow 区间为空" };
  }
  // turn 归属：推导优先（校验器不变量），无法推导才回退 opts.turn（旧行为兼容）
  const derived = deriveOpenTurn(session);
  const ownerTurn = derived !== undefined ? derived : (turn ?? null);
  let startEvent;
  try {
    startEvent = session.append("compaction/start", { compactionId, turn: ownerTurn });
    // 注意：shadow.startSeq / shadow.endSeq 为 surface.nodes 的「表面顺序起止锚点」而非数值单调区间；
    // 二次及以上换页时，首个节点常为上次原地替换追加的新 checkpoint（其 seq 数值可能大于末尾历史节点），
    // DSH 宿主按 nodes.indexOf(startSeq)..nodes.indexOf(endSeq) 定位，绝不可按数值大小重排。
    const summaryEvent = session.append("compaction/summary", {
      compactionId,
      summary: buildSummaryBlocks(workingSet),
      shadowedRange: { start: shadow.startSeq, end: shadow.endSeq },
      shadowedSeqs: [...shadow.shadowedSeqs],
      shadowedTokenCount: shadowedTokenCount | 0,
      provider, model,
    });
    const checkpointMsg = buildCheckpointMessage(
      compactionId,
      workingSet,
      msgId,
      focusId,
      residoMeta && typeof residoMeta === "object" ? { v: 1, provider, ...residoMeta } : { v: 1, provider },
    );
    session.append("user/message", checkpointMsg, {
      surfaceOp: { op: "replace", startSeq: shadow.startSeq, endSeq: shadow.endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadow.shadowedSeqs],
    });
    const endEvent = session.append("compaction/end", { compactionId, turn: ownerTurn });
    return { ok: true, compactionId, startSeq: startEvent.seq, summarySeq: summaryEvent.seq, endSeq: endEvent.seq };
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 200);
    // 释放折叠锁（若 start 已入档）：补记 compaction/end{error}，不留悬空锁
    try {
      if (startEvent && typeof startEvent.seq === "number") {
        session.append("compaction/end", { compactionId, turn: ownerTurn, error: msg });
      }
    } catch { /* 锁释放失败已在 error 中，忽略二次抛错 */ }
    return { ok: false, error: msg };
  }
}
