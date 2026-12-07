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

export const LOCKED_HEADER = "〔人工锁定·永不丢失〕";

export const SLOT_META = Object.freeze([
  { key: "constraint", label: "生效约束", header: "〔生效约束〕" },
  { key: "goal",       label: "当前目标", header: "〔当前目标〕" },
  { key: "decision",   label: "关键决策", header: "〔关键决策〕" },
  { key: "progress",   label: "已完成进展与文件", header: "〔已完成进展与文件〕" },
  { key: "open_issue", label: "未决问题", header: "〔未决问题与下一步〕" },
  { key: "next_step",  label: "下一步",   header: "〔未决问题与下一步〕" },
  { key: "note",       label: "补充备忘", header: "〔补充备忘〕" },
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

/** 将 mustKeep 与 SQLite active memories 确定性渲染为最终工作集正文（带分层硬预算帽）。
 *  保护层级：
 *    Tier 0（永不裁剪）：〔未结事项·必保留〕 + 〔人工锁定·永不丢失〕
 *    Tier 1..7（按优先级在 maxTokens 内装填）：goal → constraint → next_step → decision → open_issue → progress → note */
export function renderWorkingSet({ mustKeep, memories = [], maxTokens = DEFAULT_WORKSET_MAX_TOKENS }) {
  const sections = [];
  const active = (Array.isArray(memories) ? memories : []).filter((m) => m && m.status === "active" && m.content);
  const budgetCap = Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0 ? Math.round(Number(maxTokens)) : 0;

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

  const bySlot = (slot) => unlocked
    .filter((m) => m.slot === slot)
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
  let droppedCount = 0;
  const headerOverhead = {
    goal: 12,
    constraint: 12,
    decision: 12,
    progress: 14,
    open_issue: 16,
    next_step: 16,
    note: 12,
  };
  const headerCharged = new Set();

  // 按保护优先级依次装填未锁定槽位（Tier 0b autoProtected=true 受预算帽豁免，永不裁剪）
  const priorityOrder = ["goal", "constraint", "next_step", "decision", "open_issue", "progress", "note"];
  for (const slot of priorityOrder) {
    const list = bySlot(slot);
    const groupKey = (slot === "open_issue" || slot === "next_step") ? "open_next" : slot;
    for (const m of list) {
      const prefix = slot === "open_issue" ? "  - [未决] " : (slot === "next_step" ? "  - [下一步] " : "  - ");
      const itemTok = estimateWorksetTokens(prefix + m.content) + (headerCharged.has(groupKey) ? 1 : (headerOverhead[slot] || 12));
      if (!m.autoProtected && budgetCap > 0 && (usedTokens + itemTok) > budgetCap) {
        droppedCount += 1;
        continue;
      }
      headerCharged.add(groupKey);
      usedTokens += itemTok;
      picked[slot].push(m);
    }
  }

  const goals = picked.goal;
  const cons = picked.constraint;
  const decs = picked.decision;
  const progs = picked.progress;
  const opens = picked.open_issue;
  const nexts = picked.next_step;
  const notes = picked.note;

  if (goals.length) sections.push("〔当前目标〕\n" + goals.map((m) => "  - " + m.content).join("\n"));
  if (cons.length) sections.push("〔生效约束〕\n" + cons.map((m) => "  - " + m.content).join("\n"));
  if (decs.length) sections.push("〔关键决策〕\n" + decs.map((m) => "  - " + m.content).join("\n"));
  if (progs.length) sections.push("〔已完成进展与文件〕\n" + progs.map((m) => "  - " + m.content).join("\n"));
  if (opens.length || nexts.length) {
    const lines = [
      ...opens.map((m) => "  - [未决] " + m.content),
      ...nexts.map((m) => "  - [下一步] " + m.content),
    ];
    sections.push("〔未决问题与下一步〕\n" + lines.join("\n"));
  }
  if (notes.length) sections.push("〔补充备忘〕\n" + notes.map((m) => "  - " + m.content).join("\n"));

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

  if (droppedCount > 0) {
    sections.push(`〔预算帽提示〕已按 ${budgetCap} tok 上限折叠 ${droppedCount} 条低优先级记忆，均保留于 SQLite 供按需自动召回。`);
  }

  const text = sections.join("\n\n");
  return {
    text,
    tokens: text ? estimateWorksetTokens(text) : 0,
    lockedTexts,
    droppedCount,
    budgetCap,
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
    },
  };
}

/** 确定性降级工作集（当 LLM 不可达/超时/关闭时零 Python 依赖生成干净工作集）。 */
export function buildFallbackWorkingSet({ mustKeep, memories = [], shadow = null, eventAt = null }) {
  const rendered = renderWorkingSet({ mustKeep, memories });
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
    counts: rendered.counts,
  };
}

/** B 路官方 compaction 增强：确定性置顶 〔未结事项·必保留〕 + 〔人工锁定·永不丢失〕 到官方摘要之前。 */
export function prependDeterministicGuards(officialBody, { mustKeep, memories = [] }) {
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
  SLOT_META,
  estimateWorksetTokens,
  renderWorkingSet,
  buildFallbackWorkingSet,
  prependDeterministicGuards,
};
