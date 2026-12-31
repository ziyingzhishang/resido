/** lib/workset.js — ContextLedger v2 确定性工作集渲染器与降级拼装器（纯内存，零 Python 依赖）。
 *
 * 固定渲染层级（保护优先级由高到低）：
 *   1. 〔未结事项·必保留〕    — superagent-mode 真源（永不裁剪、不经 LLM 改写）
 *   2. 〔人工锁定·永不丢失〕  — user_locked=1 约束与备忘（永不裁剪、不经 LLM 改写）
 *   3. 六大语义槽位           — 当前目标 / 生效约束 / 关键决策 / 已完成进展与文件 / 未决问题与下一步 / 补充备忘
 */
import { MUSTKEEP_HEADER, PEER_MUSTKEEP_HEADER } from "./mustkeep.js";
import { isRealUserEvent } from "./compact.js";
import { estimateTokens } from "./tokens.js";
import { EXECUTION_STATE_HEADER, formatExecutionStateSection } from "./execution.js";

export const LOCKED_HEADER = "〔人工锁定·永不丢失〕";
export const CONTINUITY_ANCHOR_LINE = "  - [续航] 以上已验证进展无需重复核查，直接沿下一步与尾窗原文继续。";

/** 严格 6 槽工作集 Schema v2 单槽硬基数上限（user_locked 与 auto_protected 硬约束天然豁免淘汰）。 */
export const DEFAULT_SLOT_CAPS = Object.freeze({
  goal: 1,
  constraint: 6,
  decision: 5,
  progress: 5,      // canonical Schema v2 key: verified_state
  open_issue: 5,    // canonical Schema v2 key: open_questions
  next_step: 1,     // canonical Schema v2 key: next_action
  note: 3,
});

/** 规范槽位别名归一化映射（兼容 Schema v2 英文规范名与历史内部槽位名）。 */
export const SLOT_ALIAS_MAP = Object.freeze({
  goal: "goal",
  goals: "goal",
  constraint: "constraint",
  constraints: "constraint",
  decision: "decision",
  decisions: "decision",
  progress: "progress",
  verified_state: "progress",
  verified: "progress",
  state: "progress",
  open_issue: "open_issue",
  open_issues: "open_issue",
  open_question: "open_issue",
  open_questions: "open_issue",
  next_step: "next_step",
  next_steps: "next_step",
  next_action: "next_step",
  next_actions: "next_step",
  note: "note",
  notes: "note",
});

/** 将任意槽位输入（含 Schema v2 规范别名）归一化为内部存储槽位名。 */
export function normalizeSlotName(raw, fallback = "note") {
  const k = String(raw || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return SLOT_ALIAS_MAP[k] || fallback;
}

export const SLOT_META = Object.freeze([
  { key: "constraint", schemaKey: "constraints",    label: "生效约束",   header: "〔生效约束〕 constraints:" },
  { key: "goal",       schemaKey: "goal",           label: "当前目标",   header: "〔当前目标〕 goal:" },
  { key: "decision",   schemaKey: "decisions",      label: "关键决策",   header: "〔关键决策〕 decisions:" },
  { key: "progress",   schemaKey: "verified_state", label: "已验证进展", header: "〔已验证进展〕 verified_state:" },
  { key: "open_issue", schemaKey: "open_questions", label: "待确认事项", header: "〔待确认事项〕 open_questions:" },
  { key: "next_step",  schemaKey: "next_action",    label: "下一步",     header: "〔下一步〕 next_action:" },
  { key: "note",       schemaKey: "notes",          label: "补充备忘",   header: "〔补充备忘〕 notes:" },
]);

export function estimateWorksetTokens(text) {
  return estimateTokens(text, { minOne: true });
}

function eventText(ev) {
  if (!ev || !ev.data) return "";
  const d = ev.data;
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("\n");
  }
  return "";
}

export const DEFAULT_WORKSET_MAX_TOKENS = 2500;

/** 将 mustKeep、executionState 与 SQLite active memories 确定性渲染为严格 6 槽 Schema v2 工作集正文（带单槽基数帽 + 分层硬预算帽 + 结构化 schema JSON）。
 *  保护层级：
 *    Tier 0（永不裁剪）：〔未结事项·必保留〕 + 〔人工锁定·永不丢失〕
 *    Tier 0.5（独立 600 tok 硬帽）：〔当前执行计划〕（来自 todo_write/update_plan 等结构化执行状态归约）
 *    Tier 1..7（按优先级在单槽基数帽与 maxTokens 内装填）：goal → constraint → next_step → decision → open_issue → progress → note */
export function renderWorkingSet({ mustKeep, memories = [], executionState = null, maxTokens = DEFAULT_WORKSET_MAX_TOKENS, slotCaps = null }) {
  const sections = [];
  const active = (Array.isArray(memories) ? memories : []).filter((m) => m && m.status === "active" && m.content);
  const budgetCap = Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0 ? Math.round(Number(maxTokens)) : 0;
  const effectiveCaps = {
    ...DEFAULT_SLOT_CAPS,
    ...(slotCaps && typeof slotCaps === "object" ? slotCaps : {}),
  };

  if (mustKeep && mustKeep.status === "ok" && Array.isArray(mustKeep.lines) && mustKeep.lines.length) {
    sections.push(MUSTKEEP_HEADER + "\n" + mustKeep.lines.join("\n"));
  }

  const locked = active.filter((m) => m.userLocked);
  const unlocked = active.filter((m) => !m.userLocked);
  const lockedTexts = locked.map((m) => m.content);

  if (locked.length) {
    const scopeTag = (sc) => (sc === "global" ? "[全局]" : sc === "project" ? "[项目]" : "");
    sections.push(LOCKED_HEADER + "\n" + locked.map((m) => {
      const tag = scopeTag(m.scope);
      return `  - ${tag ? tag + " " : ""}${m.content}`;
    }).join("\n"));
  }

  // Tier 0.5：活跃执行计划（独立 <=600 tok 硬帽，不经 LLM 改写，不被 Tier 1..7 预算淘汰）
  const execSection = executionState ? formatExecutionStateSection(executionState) : "";
  const executionItemCount = execSection && executionState && executionState.counts
    ? (executionState.counts.remaining || executionState.counts.total || 0)
    : 0;
  if (execSection) {
    sections.push(execSection);
  }

  const bySlot = (slot) => unlocked
    .filter((m) => normalizeSlotName(m.slot, m.slot) === slot)
    .sort((a, b) => ((b.autoProtected ? 1 : 0) - (a.autoProtected ? 1 : 0)) || ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)));

  const picked = {
    goal: [],
    constraint: [],
    decision: [],
    progress: [],
    open_issue: [],
    next_step: [],
    note: [],
  };

  let usedTokens = sections.length ? estimateWorksetTokens(sections.join("\n\n")) : 0;
  let budgetDroppedCount = 0;
  let cappedCount = 0;
  const headerOverhead = {
    goal: 14,
    constraint: 15,
    decision: 15,
    progress: 17,
    open_issue: 17,
    next_step: 14,
    note: 14,
  };
  const headerCharged = new Set();

  // 按保护优先级依次装填未锁定槽位：
  // - Tier 0b autoProtected=true 豁免预算帽（硬约束同时豁免单槽基数帽）；
  // - 单例槽位（goal / next_step）严格服从 cap=1；
  // - 其余非保护条目服从单槽基数帽（DEFAULT_SLOT_CAPS），防散文化膨胀。
  const priorityOrder = ["goal", "constraint", "next_step", "decision", "open_issue", "progress", "note"];
  for (const slot of priorityOrder) {
    const list = bySlot(slot);
    const rawCap = effectiveCaps[slot];
    const cap = Number.isFinite(Number(rawCap)) ? Math.max(0, Math.round(Number(rawCap))) : Infinity;
    const isSingleton = slot === "goal" || slot === "next_step";
    for (const m of list) {
      const exemptFromCap = !isSingleton && !!m.autoProtected && (slot === "constraint" || cap > 0);
      if (!exemptFromCap && picked[slot].length >= cap) {
        cappedCount += 1;
        continue;
      }
      const prefix = "  - ";
      const itemTok = estimateWorksetTokens(prefix + m.content) + (headerCharged.has(slot) ? 1 : (headerOverhead[slot] || 14));
      if (!m.autoProtected && budgetCap > 0 && (usedTokens + itemTok) > budgetCap) {
        budgetDroppedCount += 1;
        continue;
      }
      headerCharged.add(slot);
      usedTokens += itemTok;
      picked[slot].push(m);
    }
  }
  const droppedCount = budgetDroppedCount + cappedCount;

  const goals = picked.goal;
  const cons = picked.constraint;
  const decs = picked.decision;
  const progs = picked.progress;
  const opens = picked.open_issue;
  const nexts = picked.next_step;
  const notes = picked.note;

  if (goals.length) sections.push("〔当前目标〕 goal:\n" + goals.map((m) => "  - " + m.content).join("\n"));
  if (cons.length) sections.push("〔生效约束〕 constraints:\n" + cons.map((m) => "  - " + m.content).join("\n"));
  if (decs.length) sections.push("〔关键决策〕 decisions:\n" + decs.map((m) => "  - " + m.content).join("\n"));
  if (progs.length) sections.push("〔已验证进展〕 verified_state:\n" + progs.map((m) => "  - " + m.content).join("\n"));
  if (opens.length) sections.push("〔待确认事项〕 open_questions:\n" + opens.map((m) => "  - " + m.content).join("\n"));
  if (nexts.length) {
    const anchor = progs.length && !nexts.some((m) => String(m.content || "").includes("[续航]")) ? `\n${CONTINUITY_ANCHOR_LINE}` : "";
    sections.push("〔下一步〕 next_action:\n" + nexts.map((m) => "  - " + m.content).join("\n") + anchor);
  }
  if (notes.length) sections.push("〔补充备忘〕 notes:\n" + notes.map((m) => "  - " + m.content).join("\n"));

  // Iter 13：同项目其他会话未结项弱参考区（放工作集末尾、不进 Tier 0、不入 Gate 强校验、不抢占本会话核心预算）
  let peerMustKeepShown = 0;
  if (mustKeep && Array.isArray(mustKeep.peerLines) && mustKeep.peerLines.length) {
    const peerHeader = String(mustKeep.peerHeader || PEER_MUSTKEEP_HEADER);
    const peerBlock = peerHeader + "\n" + mustKeep.peerLines.join("\n");
    const peerTok = estimateWorksetTokens(peerBlock);
    if (budgetCap <= 0 || (usedTokens + peerTok) <= budgetCap) {
      sections.push(peerBlock);
      usedTokens += peerTok;
      peerMustKeepShown = Number(mustKeep.peerShown) || mustKeep.peerLines.length;
    }
  }

  if (budgetDroppedCount > 0) {
    sections.push(`〔预算帽提示〕已按 ${budgetCap} tok 上限折叠 ${budgetDroppedCount} 条低优先级记忆，均保留于 SQLite 供按需自动召回。`);
  }

  const lockedBySlot = (s) => locked.filter((m) => normalizeSlotName(m.slot, m.slot) === s).map((m) => m.content);
  const schema = {
    goal: goals[0] ? goals[0].content : (lockedBySlot("goal")[0] || ""),
    constraints: [...lockedBySlot("constraint"), ...cons.map((m) => m.content)],
    decisions: [...lockedBySlot("decision"), ...decs.map((m) => m.content)],
    verified_state: [...lockedBySlot("progress"), ...progs.map((m) => m.content)],
    open_questions: [...lockedBySlot("open_issue"), ...opens.map((m) => m.content)],
    next_action: nexts[0] ? nexts[0].content : (lockedBySlot("next_step")[0] || ""),
    notes: [...lockedBySlot("note"), ...notes.map((m) => m.content)],
  };

  const text = sections.join("\n\n");
  return {
    text,
    tokens: text ? estimateWorksetTokens(text) : 0,
    lockedTexts,
    droppedCount,
    cappedCount,
    budgetCap,
    schema,
    counts: {
      total: active.length,
      rendered: locked.length + goals.length + cons.length + decs.length + progs.length + opens.length + nexts.length + notes.length,
      locked: locked.length,
      goal: goals.length,
      constraint: cons.length,
      decision: decs.length,
      progress: progs.length,
      openIssue: opens.length,
      nextStep: nexts.length,
      note: notes.length,
      peerMustKeep: peerMustKeepShown,
      executionItems: executionItemCount,
    },
  };
}

/** 确定性降级工作集（当 LLM 不可达/超时/关闭时零 Python 依赖生成干净工作集）。 */
export function buildFallbackWorkingSet({ mustKeep, memories = [], executionState = null, shadow = null, eventAt = null }) {
  const rendered = renderWorkingSet({ mustKeep, memories, executionState });
  if (rendered.counts.total > 0) {
    return rendered;
  }
  // 尚无结构化记忆时，从被折叠区间抽取最近 5 条真实用户诉求作为保底摘要
  const seqs = (shadow && Array.isArray(shadow.shadowedSeqs)) ? shadow.shadowedSeqs : [];
  const snippets = [];
  if (typeof eventAt === "function") {
    for (let i = seqs.length - 1; i >= 0 && snippets.length < 5; i--) {
      const ev = eventAt(seqs[i]);
      if (!isRealUserEvent(ev)) continue;
      const t = eventText(ev).replace(/\s+/g, " ").trim();
      if (!t) continue;
      snippets.push(t.length > 220 ? t.slice(0, 219) + "…" : t);
    }
  }
  snippets.reverse();
  const parts = [];
  if (rendered.text) parts.push(rendered.text);
  if (snippets.length) {
    parts.push("〔近期对话要点（降级保底）〕\n" + snippets.map((s) => "  - " + s).join("\n"));
  }
  const text = parts.join("\n\n") || "〔当前工作集〕\n  - （暂无可提炼历史，保留最近原文回合继续执行）";
  return {
    text,
    tokens: estimateWorksetTokens(text),
    lockedTexts: rendered.lockedTexts,
    droppedCount: rendered.droppedCount || 0,
    cappedCount: rendered.cappedCount || 0,
    schema: rendered.schema,
    counts: rendered.counts,
  };
}

/** B 路官方 compaction 增强：确定性置顶 〔未结事项·必保留〕 + 〔人工锁定·永不丢失〕 + Tier 0.5 〔当前执行计划〕 到官方摘要之前。 */
export function prependDeterministicGuards(officialBody, { mustKeep, memories = [], executionState = null }) {
  const body = String(officialBody || "").trim();
  if (!body) return "";
  const guards = [];
  if (mustKeep && mustKeep.status === "ok" && mustKeep.lines.length && !body.includes(MUSTKEEP_HEADER)) {
    guards.push(MUSTKEEP_HEADER + "\n" + mustKeep.lines.join("\n"));
  }
  const locked = (Array.isArray(memories) ? memories : []).filter((m) => m && m.status === "active" && m.userLocked && m.content);
  const missingLocked = locked.filter((m) => !body.includes(m.content));
  if (missingLocked.length) {
    guards.push(LOCKED_HEADER + "\n" + missingLocked.map((m) => "  - " + m.content).join("\n"));
  }
  if (executionState && !body.includes(EXECUTION_STATE_HEADER)) {
    const execSection = formatExecutionStateSection(executionState);
    if (execSection) guards.push(execSection);
  }
  let out = guards.length ? (guards.join("\n\n") + "\n\n" + body) : body;
  if (mustKeep && Array.isArray(mustKeep.peerLines) && mustKeep.peerLines.length) {
    const peerHeader = String(mustKeep.peerHeader || PEER_MUSTKEEP_HEADER);
    if (!out.includes(peerHeader)) {
      out = out + "\n\n" + peerHeader + "\n" + mustKeep.peerLines.join("\n");
    }
  }
  return out;
}

export default {
  LOCKED_HEADER,
  DEFAULT_SLOT_CAPS,
  SLOT_ALIAS_MAP,
  SLOT_META,
  normalizeSlotName,
  estimateWorksetTokens,
  renderWorkingSet,
  buildFallbackWorkingSet,
  prependDeterministicGuards,
};
