/**
 * llm_distill_input.js — Distill prompt input assembly (tiered budget + head/tail anchoring) & official summary merge.
 * Split from llm_distill.js (Wave 16A) with zero circular imports.
 */
import { isCheckpointEvent, isRealUserEvent, SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG } from "./compact.js";
import { formatEventTextWithMedia } from "./media.js";
import { formatExecutionToolCallsSummary, formatExecutionStateSection } from "./execution.js";
import { MUSTKEEP_HEADER, extractMustKeepSection } from "./llm_distill_parse.js";

export const DEFAULT_LLM_DISTILL_CONFIG = Object.freeze({
  enabled: true,
  mode: "inherit",            // "inherit"（继承当前会话模型） | "custom"（指定 provider+model）
  provider: "",
  model: "",
  timeoutMs: 25000,
  maxTokens: 2400,
  maxInputChars: 24000,
  officialMode: "structured-schema", // "structured-schema"（默认，优先用严格 6 槽工作集替代宿主散文） | "preserve-official"
});

function eventText(ev) {
  if (!ev || !ev.data) return "";
  return formatEventTextWithMedia(ev);
}

function clipText(text, maxLen) {
  const s = String(text || "").trim();
  if (s.length <= maxLen) return s;
  const head = Math.floor(maxLen * 0.7);
  const tail = maxLen - head - 18;
  return s.slice(0, head) + "\n…（中间省略）…\n" + s.slice(s.length - Math.max(0, tail));
}

/** 决断 #1（B 路官方 compaction）：不重复调第 2 次 LLM，提取官方 <compacted-summary> 主体
 * 并确定性置顶拼接 〔未结事项·必保留〕。缺失合法 <compacted-summary> 帧或正文过短时返回 null
 * （安全回退规则工作集）。 */
export function buildOfficialEnhancedWorkingSet(officialEvent, ckWorkingSet) {
  const raw = eventText(officialEvent);
  if (!raw) return null;
  const i1 = raw.indexOf(SUMMARY_OPEN_TAG);
  const i2 = raw.lastIndexOf(SUMMARY_CLOSE_TAG);
  if (i1 < 0 || i2 <= i1) return null;
  const body = raw.slice(i1 + SUMMARY_OPEN_TAG.length, i2).trim();
  if (!body || body.length < 20) return null;
  const mk = extractMustKeepSection(ckWorkingSet);
  if (!mk) return body;
  if (body.includes(MUSTKEEP_HEADER)) return body;
  return mk + "\n\n" + body;
}

/** 从被折叠区间提取清洗后的对话文本（Iter 8 分层预算 + 首尾锚定）：
 *  - 绝不让末尾工具日志挤出真实用户提问与开篇硬约束；
 *  - 首次无基线接管（无 existingMemories 且无 priorCheckpoint）时，强制锚定前 3 条真人消息（开篇目标/约束）+ 末尾近轮；
 *  - 预算分配：Tier 1 锁定/已有记忆/前序摘要 → Tier 2 真人消息（最高优先） → Tier 3 助手结论 → Tier 4 工具结果（仅吃余量）。 */
export function buildDistillInput(shadow, eventAt, maxInputChars = DEFAULT_LLM_DISTILL_CONFIG.maxInputChars, extra = null) {
  const seqs = (shadow && Array.isArray(shadow.shadowedSeqs)) ? shadow.shadowedSeqs : [];
  let priorCheckpoint = "";
  const userItems = [];
  const assistantItems = [];
  const toolItems = [];
  const usedSeqs = [];
  const seqEntries = [];

  for (let idx = 0; idx < seqs.length; idx++) {
    const seq = seqs[idx];
    const ev = eventAt(seq);
    if (!ev || !ev.type) continue;
    if (isCheckpointEvent(ev)) {
      const txt = eventText(ev);
      const i1 = txt.indexOf(SUMMARY_OPEN_TAG);
      const i2 = txt.lastIndexOf(SUMMARY_CLOSE_TAG);
      const body = (i1 >= 0 && i2 > i1) ? txt.slice(i1 + SUMMARY_OPEN_TAG.length, i2).trim() : txt.trim();
      if (body) priorCheckpoint = clipText(body, 6000);
      continue;
    }
    if (ev.type === "user/message") {
      if (!isRealUserEvent(ev)) continue;
      const txt = clipText(eventText(ev), 1800);
      if (txt) {
        const entry = { order: idx, seq: Number(seq), role: "user", text: txt, formatted: `[用户 seq=${seq}]\n${txt}` };
        userItems.push(entry);
        usedSeqs.push(Number(seq));
        seqEntries.push({ seq: Number(seq), role: "user", text: txt });
      }
    } else if (ev.type === "assistant/message") {
      const rawTxt = eventText(ev);
      const execCallSummary = formatExecutionToolCallsSummary(ev);
      const combined = [rawTxt, execCallSummary].filter(Boolean).join("\n");
      const txt = clipText(combined, 1400);
      if (txt) {
        const entry = { order: idx, seq: Number(seq), role: "assistant", text: txt, formatted: `[助手 seq=${seq}]\n${txt}` };
        assistantItems.push(entry);
        usedSeqs.push(Number(seq));
        seqEntries.push({ seq: Number(seq), role: "assistant", text: txt });
      }
    } else if (ev.type === "tool/result") {
      const txt = clipText(eventText(ev), 320);
      if (txt) {
        const entry = { order: idx, seq: Number(seq), role: "tool", text: txt, formatted: `[工具结果 seq=${seq}]\n${txt}` };
        toolItems.push(entry);
        usedSeqs.push(Number(seq));
        seqEntries.push({ seq: Number(seq), role: "tool", text: txt });
      }
    }
  }

  const parts = [];
  const totalBudget = Math.max(2000, Number(maxInputChars) || DEFAULT_LLM_DISTILL_CONFIG.maxInputChars);
  let budget = totalBudget;
  const lockedMems = extra && Array.isArray(extra.lockedMemories) ? extra.lockedMemories : [];
  const existingMems = extra && Array.isArray(extra.existingMemories) ? extra.existingMemories : [];
  const priorSummaries = extra && Array.isArray(extra.priorSummaries) ? extra.priorSummaries.filter(Boolean) : [];
  const settledTasksText = (extra && typeof extra.settledTasksText === "string") ? extra.settledTasksText.trim() : "";
  const executionStateText = (extra && extra.executionState)
    ? formatExecutionStateSection(extra.executionState)
    : ((extra && typeof extra.executionStateText === "string") ? extra.executionStateText.trim() : "");
  const isBootstrap = lockedMems.length === 0 && existingMems.length === 0 && !priorCheckpoint;

  if (lockedMems.length) {
    const block = "【已人工锁定的硬约束（系统确定性保留，无需重复输出，严禁违背或改写）】\n"
      + lockedMems.slice(0, 20).map((m) => "- [" + m.slot + "] " + m.content).join("\n");
    parts.push(block);
    budget -= block.length + 2;
  }
  const useDelta = !!(extra && extra.deltaMode && existingMems.length > 0);
  const deltaCatalog = [];
  const deltaHidden = [];
  if (existingMems.length) {
    const header = useDelta
      ? "【当前已有结构化记忆（仅用编号 M1..Mn 引用，严禁重抄未变正文；带 🛡️ 为自动保护项）】\n"
      : "【当前已有结构化记忆（请与新对话合并、淘汰已过时项）】\n";
    const memBudget = Math.min(4800, Math.max(900, Math.floor(budget * 0.34)));
    // 优先展示锁定/自动保护项，确保每条进入 deltaCatalog 的记忆都在提示词里 1:1 可见，绝不做中段 clipText 截断
    const ordered = existingMems.slice(0, 40).sort((a, b) =>
      ((b.userLocked ? 2 : b.autoProtected ? 1 : 0) - (a.userLocked ? 2 : a.autoProtected ? 1 : 0))
    );
    const lines = [];
    let usedLen = header.length;
    for (const m of ordered) {
      const mid = "M" + (deltaCatalog.length + 1);
      const shield = m.autoProtected ? "|🛡️" : "";
      const line = useDelta
        ? `${mid} [${m.slot}${shield}] ${m.content}`
        : `- [${m.slot}] ${m.content}`;
      if (lines.length > 0 && (usedLen + line.length + 1) > memBudget) {
        deltaHidden.push(m);
        continue;
      }
      lines.push(line);
      usedLen += line.length + 1;
      deltaCatalog.push({ mid, mem: m });
    }
    const block = header + lines.join("\n");
    parts.push(block);
    budget -= block.length + 2;
  } else if (priorCheckpoint) {
    const block = `【前序工作集摘要（请合并仍有效内容、剔除已过期条目）】\n${priorCheckpoint}`;
    parts.push(block);
    budget -= block.length + 2;
  }
  if (priorSummaries.length && budget > 1000) {
    const joined = priorSummaries.map((s, i) => `--- 历史官方摘要 #${i + 1} ---\n${s}`).join("\n");
    const block = "【既有会话历次历史摘要（请合并其中仍有效的目标/约束/决策）】\n"
      + clipText(joined, Math.min(5000, Math.floor(budget * 0.35)));
    parts.push(block);
    budget -= block.length + 2;
  }
  if (settledTasksText && budget > 600) {
    const block = "【近期已完结外部工单/已销账关注项（只读参考：若上方已有记忆中存在仅对应这些已结项的过时未决问题或旧待办，可用 retire/drop 退役；严禁误退仍被依赖的约束或人工锁定项）】\n"
      + clipText(settledTasksText, 420);
    parts.push(block);
    budget -= block.length + 2;
  }
  if (executionStateText && budget > 600) {
    const block = "【当前活跃执行计划（系统将自动以 Tier 0.5 确定性保留，无需将每个待办项重复抄入普通槽位，仅需保持 next_action 与其一致）】\n"
      + clipText(executionStateText, 1200);
    parts.push(block);
    budget -= block.length + 2;
  }

  // 分层预算装填：Tier A 真人消息（首尾锚定） → Tier B 助手结论 → Tier C 工具结果（仅吃余量）
  const selected = [];
  const selectedOrders = new Set();
  const tryTake = (entry, limitBudget) => {
    if (!entry || selectedOrders.has(entry.order)) return 0;
    const cost = entry.formatted.length + 2;
    if (cost <= limitBudget) {
      selected.push(entry);
      selectedOrders.add(entry.order);
      return cost;
    }
    if (selected.length === 0 && limitBudget > 120) {
      const clipped = clipText(entry.formatted, limitBudget);
      selected.push({ ...entry, formatted: clipped });
      selectedOrders.add(entry.order);
      return clipped.length + 2;
    }
    return 0;
  };

  // Tier A1：首尾锚定——首次无基线接管优先锁死前 3 条真人消息（开篇目标与硬约束绝不丢失！）
  let userCap = Math.max(1200, Math.floor(budget * (isBootstrap ? 0.55 : 0.45)));
  const headAnchorCount = isBootstrap ? Math.min(3, userItems.length) : Math.min(1, userItems.length);
  for (let i = 0; i < headAnchorCount && userCap > 120 && budget > 120; i++) {
    const used = tryTake(userItems[i], Math.min(userCap, budget));
    if (used > 0) { userCap -= used; budget -= used; }
  }
  // Tier A2：其余真人消息从新到旧装入
  for (let i = userItems.length - 1; i >= headAnchorCount && userCap > 120 && budget > 120; i--) {
    const used = tryTake(userItems[i], Math.min(userCap, budget));
    if (used > 0) { userCap -= used; budget -= used; }
  }

  // Tier B：助手关键结论从新到旧装入（首条助手答复在 Bootstrap 下也优先保留）
  let asstCap = Math.max(800, Math.floor(budget * 0.72));
  if (isBootstrap && assistantItems.length > 0 && asstCap > 120 && budget > 120) {
    const used = tryTake(assistantItems[0], Math.min(asstCap, budget));
    if (used > 0) { asstCap -= used; budget -= used; }
  }
  for (let i = assistantItems.length - 1; i >= 0 && asstCap > 120 && budget > 120; i--) {
    const used = tryTake(assistantItems[i], Math.min(asstCap, budget));
    if (used > 0) { asstCap -= used; budget -= used; }
  }

  // Tier C：工具结果仅消费剩余预算（从新到旧，绝不挤占真人与助手槽位）
  for (let i = toolItems.length - 1; i >= 0 && budget > 120; i--) {
    const used = tryTake(toolItems[i], budget);
    if (used > 0) budget -= used;
    else break;
  }

  selected.sort((a, b) => a.order - b.order);
  if (selected.length) {
    parts.push("【待折叠对话片段】\n" + selected.map((x) => x.formatted).join("\n\n"));
  }
  const text = parts.join("\n\n");
  if (extra && extra.withSeqs) return { text, sourceSeqs: usedSeqs, seqEntries, deltaCatalog, deltaHidden };
  return text;
}
