/**
 * llm_distill_parse.js — Structured 6-slot & delta JSON parsing, seq grounding, and working-set rendering.
 * Split from llm_distill.js (Wave 16A) with zero circular imports.
 */
import { normalizeSlotName, CONTINUITY_ANCHOR_LINE } from "./workset.js";
import { formatExecutionStateSection } from "./execution.js";
import { groundEventTime, normalizeFactKey } from "./memory_graph.js";

export const MUSTKEEP_HEADER = "〔未结事项·必保留〕";

/** 从规则工作集文本中确定性抽取 〔未结事项·必保留〕 段（不经 LLM 改写）。 */
export function extractMustKeepSection(workingSet) {
  const s = String(workingSet || "");
  const idx = s.indexOf(MUSTKEEP_HEADER);
  if (idx < 0) return "";
  const rest = s.slice(idx);
  const lines = rest.split("\n");
  const out = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (/^〔[^〕]+〕/.test(ln.trim())) break;
    out.push(ln);
  }
  while (out.length > 1 && !out[out.length - 1].trim()) out.pop();
  return out.length > 1 ? out.join("\n") : "";
}

/** 从一段记忆正文抽取轻量匹配词元（英文/标识符 + 中文 2-gram），用于零 LLM 成本精确溯源兜底。 */
function extractMatchTerms(text) {
  const s = String(text || "").toLowerCase();
  const terms = new Set();
  for (const m of s.match(/[a-z0-9_./:-]{3,}/g) || []) terms.add(m);
  for (const run of s.match(/[\p{Script=Han}]{2,}/gu) || []) {
    for (let i = 0; i + 1 < run.length; i++) terms.add(run.slice(i, i + 2));
  }
  return terms;
}

/** 零 LLM 成本精确溯源兜底（P0-3）：将单条记忆与 shadow 中各条消息做词元重叠打分，返回最相关的 1~3 条 seq。 */
export function matchItemSeqs(itemText, seqEntries, maxSeqs = 3) {
  if (!itemText || !Array.isArray(seqEntries) || !seqEntries.length) return [];
  const terms = extractMatchTerms(itemText);
  if (!terms.size) return [];
  const scored = [];
  for (const entry of seqEntries) {
    if (!entry || !Number.isFinite(entry.seq) || !entry.text) continue;
    const lower = entry.text.toLowerCase();
    let hit = 0;
    for (const t of terms) if (lower.includes(t)) hit += (t.length >= 4 && /^[a-z0-9_./:-]+$/.test(t) ? 2 : 1);
    if (hit <= 0) continue;
    // 真实用户与助手消息优先于工具日志
    const roleBoost = entry.role === "user" ? 1.25 : (entry.role === "assistant" ? 1.15 : 0.85);
    scored.push({ seq: Number(entry.seq), score: (hit / terms.size) * roleBoost, hit });
  }
  if (!scored.length) return [];
  scored.sort((a, b) => (b.score - a.score) || (b.hit - a.hit) || (b.seq - a.seq));
  const best = scored[0].score;
  return scored
    .filter((x, i) => i === 0 || (x.score >= best * 0.45 && x.hit >= 2))
    .slice(0, maxSeqs)
    .map((x) => x.seq);
}

/** 容错提取首个合法 JSON 对象（兼容尾部附带含花括号的说明文字）。 */
function extractJsonObject(rawText) {
  let s = String(rawText || "").trim();
  if (!s) throw new Error("empty-llm-output");
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) s = fence[1].trim();
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("no-json-object");
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch (firstErr) {
    // 括号配平扫描：跳过字符串内花括号，定位首个完整闭合的顶层 JSON 对象
    let depth = 0, inStr = false, esc = false;
    for (let i = a; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === "\"") inStr = false;
      } else {
        if (ch === "\"") inStr = true;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            return JSON.parse(s.slice(a, i + 1));
          }
        }
      }
    }
    throw firstErr;
  }
}

/** 宽松解析 LLM 返回的 JSON（支持纯字符串数组与 {text, seqs} 对象数组，并校验 seqs 白名单）。 */
export function parseDistillJson(rawText, validSeqs = null) {
  const obj = extractJsonObject(rawText);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("json-not-object");
  const validSet = Array.isArray(validSeqs) && validSeqs.length ? new Set(validSeqs.map(Number)) : null;
  const cleanStr = (v, cap = 300) => String(v || "").replace(/\s+/g, " ").trim().slice(0, cap);
  const cleanSeqs = (arr) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const x of arr) {
      const n = Number(x);
      if (!Number.isInteger(n) || n < 0 || seen.has(n)) continue;
      if (validSet && !validSet.has(n)) continue;
      seen.add(n);
      out.push(n);
      if (out.length >= 5) break;
    }
    return out;
  };
  const cleanTags = (arr) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const x of arr) {
      const t = cleanStr(x, 28);
      if (!t || t.length < 2) continue;
      const k = t.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
      if (out.length >= 6) break;
    }
    return out;
  };
  const cleanList = (v, maxItems = 8, cap = 240) => {
    if (!Array.isArray(v)) return { texts: [], seqLists: [], tagLists: [] };
    const seen = new Set();
    const texts = [];
    const seqLists = [];
    const tagLists = [];
    for (const x of v) {
      const rawTxt = (x && typeof x === "object") ? (x.text ?? x.content ?? "") : x;
      const t = cleanStr(rawTxt, cap);
      if (!t || seen.has(t)) continue;
      seen.add(t);
      texts.push(t);
      seqLists.push((x && typeof x === "object") ? cleanSeqs(x.seqs) : []);
      tagLists.push((x && typeof x === "object") ? cleanTags(x.tags) : []);
      if (texts.length >= maxItems) break;
    }
    return { texts, seqLists, tagLists };
  };
  const rawProgress = [
    ...(Array.isArray(obj.verified_state) ? obj.verified_state : []),
    ...(Array.isArray(obj.progress) ? obj.progress : []),
  ];
  const rawOpen = [
    ...(Array.isArray(obj.open_questions) ? obj.open_questions : []),
    ...(Array.isArray(obj.open_issues) ? obj.open_issues : []),
  ];
  const rawNext = obj.next_action !== undefined ? obj.next_action : obj.next_step;
  const cList = cleanList(obj.constraints, 8, 240);
  const dList = cleanList(obj.decisions, 6, 240);
  const pList = cleanList(rawProgress, 6, 240);
  const oList = cleanList(rawOpen, 6, 240);
  const goalText = (obj.goal && typeof obj.goal === "object") ? cleanStr(obj.goal.text, 400) : cleanStr(obj.goal, 400);
  const goalSeqs = cleanSeqs((obj.goal && typeof obj.goal === "object" ? obj.goal.seqs : null) || obj.goal_seqs);
  const goalTags = cleanTags((obj.goal && typeof obj.goal === "object" ? obj.goal.tags : null) || obj.goal_tags);
  const nextText = (rawNext && typeof rawNext === "object") ? cleanStr(rawNext.text, 300) : cleanStr(rawNext, 300);
  const nextSeqs = cleanSeqs((rawNext && typeof rawNext === "object" ? rawNext.seqs : null) || obj.next_action_seqs || obj.next_step_seqs);
  const nextTags = cleanTags((rawNext && typeof rawNext === "object" ? rawNext.tags : null) || obj.next_action_tags || obj.next_step_tags);

  const parsed = {
    goal: goalText,
    goal_seqs: goalSeqs,
    goal_tags: goalTags,
    constraints: cList.texts,
    decisions: dList.texts,
    progress: pList.texts,
    open_issues: oList.texts,
    next_step: nextText,
    next_step_seqs: nextSeqs,
    next_step_tags: nextTags,
    itemSeqs: {
      goal: goalSeqs,
      constraints: cList.seqLists,
      decisions: dList.seqLists,
      progress: pList.seqLists,
      open_issues: oList.seqLists,
      next_step: nextSeqs,
    },
    itemTags: {
      goal: goalTags,
      constraints: cList.tagLists,
      decisions: dList.tagLists,
      progress: pList.tagLists,
      open_issues: oList.tagLists,
      next_step: nextTags,
    },
  };
  const totalItems = (parsed.goal ? 1 : 0) + parsed.constraints.length + parsed.decisions.length
    + parsed.progress.length + parsed.open_issues.length + (parsed.next_step ? 1 : 0);
  if (totalItems === 0) throw new Error("empty-structured-fields");
  return parsed;
}

/** Iter 12A：解析增量 Delta JSON 并与已有记忆基线无损合并为标准 parsed 结构。
 *  - 自动兼容全量 JSON 回退（若模型仍输出全量 constraints/decisions/progress 且无 keep/drop/add）；
 *  - 硬护栏：userLocked 与 autoProtected 永不可被静默丢弃且豁免槽位上限；
 *  - 未展示给 LLM 的溢出基线（deltaHidden）原样透传保留，防止中段截断导致失忆；
 *  - 保留 note 独立槽位，且新 add 优先于槽位满额时的旧普通条目。 */
export function parseDeltaDistillJson(rawText, deltaCatalog = [], validSeqs = null, deltaHidden = [], opts = null) {
  const srcTxt = (opts && typeof opts.sourceText === "string") ? opts.sourceText : null;
  const obj = extractJsonObject(rawText);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("json-not-object");

  const looksFull = !Array.isArray(obj.keep) && !Array.isArray(obj.drop) && !Array.isArray(obj.add)
    && !Array.isArray(obj.replace) && !Array.isArray(obj.retire)
    && (Array.isArray(obj.constraints) || Array.isArray(obj.decisions) || Array.isArray(obj.progress)
      || Array.isArray(obj.verified_state) || Array.isArray(obj.open_issues) || Array.isArray(obj.open_questions));
  if (looksFull) {
    const fullParsed = parseDistillJson(rawText, validSeqs);
    fullParsed._deltaApplied = false;
    return fullParsed;
  }

  const validSet = Array.isArray(validSeqs) && validSeqs.length ? new Set(validSeqs.map(Number)) : null;
  const cleanStr = (v, cap = 300) => String(v || "").replace(/\s+/g, " ").trim().slice(0, cap);
  const cleanSeqs = (arr) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const x of arr) {
      const n = Number(x);
      if (!Number.isInteger(n) || n < 0 || seen.has(n)) continue;
      if (validSet && !validSet.has(n)) continue;
      seen.add(n);
      out.push(n);
      if (out.length >= 5) break;
    }
    return out;
  };
  const cleanTags = (arr) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const x of arr) {
      const t = cleanStr(x, 28);
      if (!t || t.length < 2) continue;
      const k = t.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
      if (out.length >= 6) break;
    }
    return out;
  };
  const normMid = (x) => String(x || "").trim().toUpperCase();

  const keepSet = new Set((Array.isArray(obj.keep) ? obj.keep : []).map(normMid).filter(Boolean));
  const dropSet = new Set((Array.isArray(obj.drop) ? obj.drop : []).map(normMid).filter(Boolean));
  const hasExplicitKeep = keepSet.size > 0;

  const mkBkt = () => ({ texts: [], seqLists: [], tagLists: [], metaLists: [], protFlags: [] });
  const buckets = { constraints: mkBkt(), decisions: mkBkt(), progress: mkBkt(), open_issues: mkBkt(), notes: mkBkt() };
  const seenByBucket = { constraints: new Set(), decisions: new Set(), progress: new Set(), open_issues: new Set(), notes: new Set() };
  const slotToField = {
    constraint: "constraints", constraints: "constraints", decision: "decisions", decisions: "decisions",
    progress: "progress", verified_state: "progress", verified: "progress",
    open_issue: "open_issues", open_issues: "open_issues", open_question: "open_issues", open_questions: "open_issues",
    note: "notes", notes: "notes",
  };
  const caps = { constraints: 8, decisions: 6, progress: 6, open_issues: 6, notes: 4 };

  let goalText = "";
  let goalSeqs = [];
  let goalTags = [];
  let nextText = "";
  let nextSeqs = [];
  let nextTags = [];

  const pushEntry = (field, text, seqs, tags, opts = {}) => {
    const clean = cleanStr(text, 240);
    if (!clean || !buckets[field]) return false;
    if (seenByBucket[field].has(clean)) return false;
    const isProtected = !!opts.protected;
    const preferEvictOld = !!opts.preferEvictOld;
    const b = buckets[field];
    if (!isProtected && b.texts.length >= caps[field]) {
      if (preferEvictOld) {
        // 新 add 命中满额槽位时，淘汰最早的一条非保护旧项，避免新结论被静默丢弃
        const evictIdx = b.protFlags.findIndex((p) => !p);
        if (evictIdx >= 0) {
          seenByBucket[field].delete(b.texts[evictIdx]);
          b.texts.splice(evictIdx, 1); b.seqLists.splice(evictIdx, 1);
          b.tagLists.splice(evictIdx, 1); b.metaLists.splice(evictIdx, 1); b.protFlags.splice(evictIdx, 1);
        } else return false;
      } else return false;
    }
    seenByBucket[field].add(clean);
    b.texts.push(clean);
    b.seqLists.push(Array.isArray(seqs) ? seqs : []);
    b.tagLists.push(Array.isArray(tags) ? tags : []);
    b.metaLists.push(opts.meta || null);
    b.protFlags.push(isProtected);
    return true;
  };

  // 0) Phase 3 Delta v2：解析显式替代演化 replace（支持安全演进非人工锁定的旧记忆，含 auto_protected=1；严禁覆盖 userLocked）
  const catalogByMid = new Map();
  for (const entry of deltaCatalog || []) {
    if (!entry || !entry.mem) continue;
    catalogByMid.set(normMid(entry.mid), entry.mem);
  }
  const canonicalSlotMap = {
    constraint: "constraint",
    constraints: "constraint",
    decision: "decision",
    decisions: "decision",
    progress: "progress",
    open_issue: "open_issue",
    open_issues: "open_issue",
    note: "note",
    notes: "note",
    goal: "goal",
    next_step: "next_step",
  };
  const replacedMids = new Set();
  const replacements = [];
  for (const rep of (Array.isArray(obj.replace) ? obj.replace : [])) {
    if (!rep || typeof rep !== "object") continue;
    const oldMid = normMid(rep.old ?? rep.id ?? rep.target);
    if (!oldMid || replacedMids.has(oldMid)) continue;
    const oldMem = catalogByMid.get(oldMid);
    if (!oldMem || !oldMem.id) continue;
    // 铁律护栏：人工锁定记忆（userLocked）绝不允许被 LLM 自动 replace 覆写
    if (oldMem.userLocked) continue;
    const newText = cleanStr(rep.text ?? rep.content ?? "", 240);
    const oldClean = cleanStr(oldMem.content, 240);
    if (!newText || newText === oldClean) continue;

    const slotRaw = String(rep.slot || oldMem.slot || "decision").trim().toLowerCase();
    const targetSlot = normalizeSlotName(slotRaw, canonicalSlotMap[slotRaw] || oldMem.slot || "decision");
    const repSeqs = cleanSeqs(rep.seqs);
    const oldSeqs = Array.isArray(oldMem.sourceSeqs) ? oldMem.sourceSeqs.slice(-4) : [];
    const mergedSeqs = [...new Set([...oldSeqs, ...repSeqs])].slice(-6);
    const repTags = cleanTags(rep.tags);
    const oldTags = Array.isArray(oldMem.tags) ? oldMem.tags.slice(0, 6) : [];
    const mergedTags = [...new Set([...oldTags, ...repTags])].slice(0, 6);

    const repFk = normalizeFactKey(rep.fact_key ?? rep.factKey ?? oldMem.factKey);
    const repEt = groundEventTime(rep.event_time ?? rep.eventTime, srcTxt);
    const repMeta = (repFk || repEt) ? { factKey: repFk, eventTime: repEt } : null;
    replacedMids.add(oldMid);
    replacements.push({
      oldId: oldMem.id, oldMid, oldSlot: oldMem.slot, oldContent: oldMem.content,
      slot: targetSlot, content: newText, sourceSeqs: mergedSeqs, tags: mergedTags,
      factKey: repFk, eventTime: repEt, inheritAutoProtected: !!oldMem.autoProtected,
    });

    if (targetSlot === "goal") {
      goalText = newText; goalSeqs = mergedSeqs; goalTags = mergedTags;
    } else if (targetSlot === "next_step") {
      nextText = newText; nextSeqs = mergedSeqs; nextTags = mergedTags;
    } else {
      const f = slotToField[targetSlot] || slotToField[oldMem.slot] || "decisions";
      pushEntry(f, newText, mergedSeqs, mergedTags, { protected: !!oldMem.autoProtected, preferEvictOld: true, meta: repMeta });
    }
  }

  // 0b) Schema v2 抗僵尸显式退役 retire（允许退役已完结里程碑的非人工锁定、非硬约束旧项，含 auto_protected 决策/进展；严禁退役 userLocked 或 constraint）
  const retiredMids = new Set();
  const retirements = [];
  for (const ret of (Array.isArray(obj.retire) ? obj.retire : [])) {
    const rawId = typeof ret === "string" ? ret : (ret && typeof ret === "object" ? (ret.id ?? ret.old ?? ret.target) : "");
    const retMid = normMid(rawId);
    if (!retMid || retiredMids.has(retMid) || replacedMids.has(retMid)) continue;
    const oldMem = catalogByMid.get(retMid);
    if (!oldMem || !oldMem.id) continue;
    if (oldMem.userLocked || oldMem.slot === "constraint") continue;
    retiredMids.add(retMid);
    retirements.push({
      id: oldMem.id,
      mid: retMid,
      slot: oldMem.slot,
      content: oldMem.content,
      reason: (ret && typeof ret === "object" && ret.reason) ? cleanStr(ret.reason, 160) : "retired-by-delta",
    });
  }

  // 1) 合并保留的旧记忆（原字保留，零重写漂移！）
  let keptCount = 0;
  const retainMem = (m, isProtected) => {
    keptCount += 1;
    const seqs = Array.isArray(m.sourceSeqs) ? m.sourceSeqs.slice(-4) : [];
    const tags = Array.isArray(m.tags) ? m.tags.slice(0, 6) : [];
    if (m.slot === "goal") {
      if (!goalText) { goalText = cleanStr(m.content, 400); goalSeqs = seqs; goalTags = tags; }
    } else if (m.slot === "next_step") {
      if (!nextText) { nextText = cleanStr(m.content, 300); nextSeqs = seqs; nextTags = tags; }
    } else {
      const f = slotToField[m.slot];
      const mMeta = (m.factKey || m.eventTime) ? { factKey: m.factKey || null, eventTime: m.eventTime || null } : null;
      if (f) pushEntry(f, m.content, seqs, tags, { protected: isProtected, meta: mMeta });
    }
  };
  for (const entry of deltaCatalog || []) {
    if (!entry || !entry.mem) continue;
    const mid = normMid(entry.mid);
    if (replacedMids.has(mid) || retiredMids.has(mid)) continue;
    const m = entry.mem;
    const isDropped = dropSet.has(mid);
    const isProt = !!(m.userLocked || m.autoProtected);
    // 护栏：userLocked 与 autoProtected 永不被静默丢弃；未给 keep 列表时默认保留所有未 drop 项
    const shouldKeep = isProt || (!isDropped && (keepSet.has(mid) || !hasExplicitKeep));
    if (!shouldKeep) continue;
    retainMem(m, isProt);
  }
  // 1b) 因输入预算未展示给 LLM 的溢出基线项默认无损保底保留（LLM 未见过，绝不擅自归档）
  for (const m of (Array.isArray(deltaHidden) ? deltaHidden : [])) {
    if (!m || !m.content) continue;
    retainMem(m, !!(m.userLocked || m.autoProtected));
  }

  // 2) 合并增量新增条目（支持 add 数组以及增量覆盖 goal / next_action / next_step）
  let addedCount = 0;
  for (const item of (Array.isArray(obj.add) ? obj.add : [])) {
    if (!item || typeof item !== "object") continue;
    const slotRaw = normalizeSlotName(item.slot || item.type || "progress", "progress");
    const txt = cleanStr(item.text ?? item.content ?? "", 240);
    if (!txt) continue;
    const seqs = cleanSeqs(item.seqs);
    const tags = cleanTags(item.tags);
    const itemFk = normalizeFactKey(item.fact_key ?? item.factKey);
    const itemEt = groundEventTime(item.event_time ?? item.eventTime, srcTxt);
    const itemMeta = (itemFk || itemEt) ? { factKey: itemFk, eventTime: itemEt } : null;
    if (slotRaw === "goal") {
      goalText = txt; goalSeqs = seqs; goalTags = tags; addedCount += 1;
    } else if (slotRaw === "next_step") {
      nextText = txt; nextSeqs = seqs; nextTags = tags; addedCount += 1;
    } else {
      const f = slotToField[slotRaw] || "progress";
      if (pushEntry(f, txt, seqs, tags, { preferEvictOld: true, meta: itemMeta })) addedCount += 1;
    }
  }
  const newGoal = (obj.goal && typeof obj.goal === "object") ? cleanStr(obj.goal.text, 400) : cleanStr(obj.goal, 400);
  if (newGoal) {
    goalText = newGoal;
    const gs = cleanSeqs((obj.goal && typeof obj.goal === "object" ? obj.goal.seqs : null) || obj.goal_seqs);
    const gt = cleanTags((obj.goal && typeof obj.goal === "object" ? obj.goal.tags : null) || obj.goal_tags);
    if (gs.length) goalSeqs = gs;
    if (gt.length) goalTags = gt;
  } else if (!goalText) {
    // goal 连续性护栏：Delta 省略 goal 字段且未显式 drop/retire 时，自动沿用目录中既有 goal 防止静默丢失
    const fallbackGoalEntry = (deltaCatalog || []).find((e) => {
      if (!e || !e.mem || e.mem.slot !== "goal") return false;
      const mid = normMid(e.mid);
      return !dropSet.has(mid) && !retiredMids.has(mid) && !replacedMids.has(mid);
    });
    if (fallbackGoalEntry && fallbackGoalEntry.mem) {
      goalText = cleanStr(fallbackGoalEntry.mem.content, 400);
      goalSeqs = Array.isArray(fallbackGoalEntry.mem.sourceSeqs) ? fallbackGoalEntry.mem.sourceSeqs.slice(-4) : [];
      goalTags = Array.isArray(fallbackGoalEntry.mem.tags) ? fallbackGoalEntry.mem.tags.slice(0, 6) : [];
    }
  }
  const rawNextObj = obj.next_action !== undefined ? obj.next_action : obj.next_step;
  const newNext = (rawNextObj && typeof rawNextObj === "object") ? cleanStr(rawNextObj.text, 300) : cleanStr(rawNextObj, 300);
  if (newNext) {
    nextText = newNext;
    const ns = cleanSeqs((rawNextObj && typeof rawNextObj === "object" ? rawNextObj.seqs : null) || obj.next_action_seqs || obj.next_step_seqs);
    const nt = cleanTags((rawNextObj && typeof rawNextObj === "object" ? rawNextObj.tags : null) || obj.next_action_tags || obj.next_step_tags);
    if (ns.length) nextSeqs = ns;
    if (nt.length) nextTags = nt;
  }

  const parsed = {
    goal: goalText,
    goal_seqs: goalSeqs,
    goal_tags: goalTags,
    constraints: buckets.constraints.texts,
    decisions: buckets.decisions.texts,
    progress: buckets.progress.texts,
    open_issues: buckets.open_issues.texts,
    notes: buckets.notes.texts,
    next_step: nextText,
    next_step_seqs: nextSeqs,
    next_step_tags: nextTags,
    itemSeqs: {
      goal: goalSeqs,
      constraints: buckets.constraints.seqLists,
      decisions: buckets.decisions.seqLists,
      progress: buckets.progress.seqLists,
      open_issues: buckets.open_issues.seqLists,
      notes: buckets.notes.seqLists,
      next_step: nextSeqs,
    },
    itemTags: {
      goal: goalTags, constraints: buckets.constraints.tagLists, decisions: buckets.decisions.tagLists,
      progress: buckets.progress.tagLists, open_issues: buckets.open_issues.tagLists,
      notes: buckets.notes.tagLists, next_step: nextTags,
    },
    itemMeta: {
      constraints: buckets.constraints.metaLists, decisions: buckets.decisions.metaLists,
      progress: buckets.progress.metaLists, open_issues: buckets.open_issues.metaLists,
      notes: buckets.notes.metaLists,
    },
    replacements,
    retirements,
    _deltaApplied: true,
    _deltaMeta: {
      keptCount,
      addedCount,
      replacedCount: replacements.length,
      retiredCount: retirements.length,
      droppedCount: dropSet.size,
      hiddenRetained: (deltaHidden || []).length,
    },
  };
  const totalItems = (parsed.goal ? 1 : 0) + parsed.constraints.length + parsed.decisions.length
    + parsed.progress.length + parsed.open_issues.length + parsed.notes.length + (parsed.next_step ? 1 : 0);
  if (totalItems === 0) throw new Error("empty-delta-fields");
  return parsed;
}

/** 为 parsed 中缺失精确 seqs 的条目补齐零 LLM 成本词元匹配兜底 seqs。 */
export function enrichParsedSeqs(parsed, seqEntries) {
  if (!parsed || !Array.isArray(seqEntries) || !seqEntries.length) return parsed;
  const iseq = parsed.itemSeqs || {
    goal: parsed.goal_seqs || [],
    constraints: [],
    decisions: [],
    progress: [],
    open_issues: [],
    next_step: parsed.next_step_seqs || [],
  };
  if (parsed.goal && (!iseq.goal || !iseq.goal.length)) {
    iseq.goal = matchItemSeqs(parsed.goal, seqEntries, 3);
    parsed.goal_seqs = iseq.goal;
  }
  if (parsed.next_step && (!iseq.next_step || !iseq.next_step.length)) {
    iseq.next_step = matchItemSeqs(parsed.next_step, seqEntries, 3);
    parsed.next_step_seqs = iseq.next_step;
  }
  for (const field of ["constraints", "decisions", "progress", "open_issues", "notes"]) {
    const arr = parsed[field] || [];
    const seqsArr = Array.isArray(iseq[field]) ? iseq[field] : [];
    iseq[field] = arr.map((txt, idx) => {
      const cur = Array.isArray(seqsArr[idx]) ? seqsArr[idx] : [];
      return cur.length ? cur : matchItemSeqs(txt, seqEntries, 3);
    });
  }
  if (Array.isArray(parsed.replacements)) {
    for (const rep of parsed.replacements) {
      if (!rep || !rep.content) continue;
      if (!Array.isArray(rep.sourceSeqs) || rep.sourceSeqs.length === 0) {
        rep.sourceSeqs = matchItemSeqs(rep.content, seqEntries, 3);
      }
    }
  }
  parsed.itemSeqs = iseq;
  return parsed;
}

/** 将结构化蒸馏结果与确定性 〔未结事项·必保留〕 / Tier 0.5 〔当前执行计划〕 渲染为严格 6 槽 Schema v2 工作集正文。 */
export function renderDistilledWorkingSet(parsed, ckWorkingSet, extra = null) {
  const sections = [];
  const mk = extractMustKeepSection(ckWorkingSet);
  if (mk) sections.push(mk);
  const execSection = extra && extra.executionState ? formatExecutionStateSection(extra.executionState) : "";
  if (execSection) sections.push(execSection);
  if (parsed.goal) {
    sections.push("〔当前目标〕 goal:\n  - " + parsed.goal);
  }
  if (parsed.constraints.length) {
    sections.push("〔生效约束〕 constraints:\n" + parsed.constraints.map((x) => "  - " + x).join("\n"));
  }
  if (parsed.decisions.length) {
    sections.push("〔关键决策〕 decisions:\n" + parsed.decisions.map((x) => "  - " + x).join("\n"));
  }
  if (parsed.progress.length) {
    sections.push("〔已验证进展〕 verified_state:\n" + parsed.progress.map((x) => "  - " + x).join("\n"));
  }
  if (parsed.open_issues.length) {
    sections.push("〔待确认事项〕 open_questions:\n" + parsed.open_issues.map((x) => "  - " + x).join("\n"));
  }
  if (parsed.next_step) {
    const anchor = parsed.progress.length && !String(parsed.next_step).includes("[续航]") ? `\n${CONTINUITY_ANCHOR_LINE}` : "";
    sections.push("〔下一步〕 next_action:\n  - " + parsed.next_step + anchor);
  }
  if (Array.isArray(parsed.notes) && parsed.notes.length) {
    sections.push("〔补充备忘〕 notes:\n" + parsed.notes.map((x) => "  - " + x).join("\n"));
  }
  return sections.join("\n\n");
}
