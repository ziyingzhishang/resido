/** lib/llm_distill.js — 换页期轻量 LLM 结构化蒸馏 + 确定性护栏（方案 B）。
 *
 * 设计原则：
 *   1. 复用 DSH 宿主注入的 ctx.llm.stream（不污染会话日志、零外部依赖、无需额外 API Key）；
 *   2. 严格输入清洗（仅喂被折叠区间内的前序摘要 + 真人消息 + 助手/工具关键内容，硬帽 24k 字符）；
 *   3. 严格结构化 JSON 输出 + 确定性置顶拼接 〔未结事项·必保留〕（superagent-mode 真源，不交给 LLM 改写）；
 *   4. 官方 compaction（B 路）不重复调第 2 次 LLM：直接提取官方 LLM 摘要 + 置顶拼接 〔未结事项·必保留〕；
 *   5. 100% fail-soft：开关关闭 / ctx.llm 不可达 / 无路由模型 / 超时 / JSON 异常 → 无缝回退规则工作集。
 *
 * 配置文件（data/llm_distill.json）与一键开关（data/llm_distill_switch: on|off）：
 *   支持在插件观测台「规则」页配置：启用开关、模型模式（继承当前会话 / 指定 provider+model）、超时、maxTokens。
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot, auditLogPath } from "./paths.js";
import { SETTINGS_BOUNDS, statMtimeNs, readCachedText, readSectionMtimeNs, readConfigSection, writeConfigSection } from "./config.js";
import { isCheckpointEvent, isRealUserEvent, SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG } from "./compact.js";
import { estimateTokens, extractStreamUsage } from "./tokens.js";
import { formatEventTextWithMedia } from "./media.js";
import { normalizeSlotName } from "./workset.js";
import { formatExecutionToolCallsSummary, formatExecutionStateSection } from "./execution.js";
import { groundEventTime, normalizeFactKey } from "./memory_graph.js";

export const LLM_DISTILL_TAG = "✨llm";
export const OFFICIAL_PRESERVED_TAG = "✨official+mk";
const MUSTKEEP_HEADER = "〔未结事项·必保留〕";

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
const DEFAULT_CFG = DEFAULT_LLM_DISTILL_CONFIG;

/** Iter 12A + Phase 3 + Schema v2 严格六槽增量蒸馏系统提示词（支持 keep/drop/replace/retire/add，严禁散文与僵尸决策）。 */
const DISTILL_DELTA_SYSTEM_PROMPT = [
  "你是 Resido 的严格六槽增量上下文蒸馏器。输入中已给出【当前已有结构化记忆】（编号 M1..Mn）与【待折叠新对话片段】。",
  "禁止自由文本散文摘要，严禁逐字重抄未变化的旧记忆！请只输出一个紧凑合法 JSON 对象：",
  "{",
  '  "mode": "delta",',
  '  "keep": ["M1", "M2"],',
  '  "drop": ["M8"],',
  '  "retire": [{"id": "M4", "reason": "该里程碑已结束，旧状态/临时决策已过时"}],',
  '  "replace": [{"old": "M3", "text": "修订/推翻后的新结论（≤70字，保留路径/符号/精确数值）", "seqs": [48], "tags": ["同义词"], "fact_key": "可选稳定键", "event_time": "可选ISO日期"}],',
  '  "add": [{"slot": "verified_state|decision|constraint|open_questions", "text": "新增关键结论（≤70字，保留路径/符号/精确数值）", "seqs": [42], "tags": ["同义词"], "fact_key": "可选稳定键", "event_time": "可选ISO日期"}],',
  '  "goal": "当前核心任务目标（1句，有变化时更新，无变化可省略但勿清空）",',
  '  "next_action": "紧接最近进展的唯一明确下一步（≤1句，无变化可省略）"',
  "}",
  "严格六槽分类纪律与硬性要求：",
  "1. 槽位边界：constraints 仅放跨轮持久生效的不可违反硬约束/红线（严禁把一次性调研事实或单轮临时阶段指令如「本轮先只做核查/暂不给最终推荐/不凭前文记忆」放进 constraint 或 decision）；decisions 仅放仍在生效的技术方案/裁定（严禁放单轮临时状态）；verified_state（progress）仅放已验证文件路径/实测指标/客观产物；open_questions（open_issue）仅放未决问题/阻塞项；goal 与 next_action 各最多 1 条；",
  "2. 未变化且仍有效的旧记忆直接把编号放入 keep；已解决或过时的普通旧项放入 drop；",
  "3. 若某条旧决策/旧进展（含带 🛡️ 的自动保护项，但不含人工锁定约束）对应的旧里程碑已完结且不再指导后续工作，请写入 retire（提供 id 与简短 reason）退役归档，杜绝僵尸条目；",
  "4. 若新对话推翻或修订了某条已有记忆 M#，必须写入 replace（old:\"M#\" + 新 text），严禁新旧矛盾并存；",
  "5. add 最多 6 条、每条 ≤70 字（极精炼要点，禁止散文）；路径/符号/报错保留英文；含 [图片: ... ref=...] 时提炼关键视觉结论并保留 ref；seqs 仅填新片段真实出现的 1~3 个 [seq=N]；tags 选填 2~3 个简短同义检索词；仅当原文显式出现具体日期时才填 event_time，严禁猜测或编造日期；仅当涉及会随状态/时间变更的事实才选填 fact_key（稳定 snake_case）；",
  "6. 直接输出单个紧凑 JSON 对象，不做长篇推演或反复验算，不要附加解释，不要调用任何工具。",
].join("\n");

const DISTILL_DELTA_USER_DIRECTIVE = [
  "【严格六槽增量蒸馏指令】只输出单个紧凑 JSON（零散文、不重抄未变旧项、不调工具）：",
  '{"mode":"delta","keep":["M1","M2"],"drop":["M8"],"retire":[{"id":"M4","reason":"已完成"}],"replace":[{"old":"M3","text":"...","seqs":[48],"tags":["同义词"]}],"add":[{"slot":"verified_state","text":"...","seqs":[42],"tags":["同义词"]}],"goal":"","next_action":"..."}',
  "要求：未变项进 keep；过时普通项进 drop；已完成里程碑的过时决策/进展进 retire；被推翻/修订项进 replace；纯新增项进 add（最多 6 条，≤70 字；调研事实归 verified_state 勿入 constraint）。",
].join("\n");

const DISTILL_SYSTEM_PROMPT = [
  "你是 Resido 的严格六槽结构化上下文蒸馏器。严禁输出自由文本散文摘要，请将待折叠对话强制提炼为固定 6 槽高信噪比 JSON：",
  "必须且只能输出一个合法 JSON 对象，不要包含额外说明文字，字段如下：",
  "{",
  '  "goal": "当前唯一核心任务目标（1句，≤80字，不可遗漏）",',
  '  "goal_seqs": [12],',
  '  "goal_tags": ["同义检索词", "核心概念"],',
  '  "constraints": [{"text": "跨轮持久生效的不可违反硬约束、规范与工程红线（≤6条；严禁混入一次性调研事实、旧吐槽或单轮临时指令如「本轮暂不给最终推荐/先只做核查」）", "seqs": [12, 15], "tags": ["同义词"]}],',
  '  "decisions": [{"text": "仍在生效的关键技术方案、取舍与裁定（≤5条，严禁放单轮临时阶段指令）", "seqs": [18], "tags": ["同义词"]}],',
  '  "verified_state": [{"text": "已验证的文件路径、修改产物、实测指标与客观结论（≤5条）", "seqs": [20, 21], "tags": ["模块名"]}],',
  '  "open_questions": [{"text": "当前待确认事项、未决风险或阻塞点（≤5条）", "seqs": [24], "tags": ["风险点"]}],',
  '  "next_action": "紧接最近进展的唯一明确下一步（1句，≤80字，无则空串）",',
  '  "next_action_seqs": [25],',
  '  "next_action_tags": ["行动词"]',
  "}",
  "硬性要求：",
  "1. 简洁中文要点（禁止散文段落），专业术语/路径/符号/报错原文保留英文；",
  "2. 若输入已有前序工作集或已有记忆，保留仍有效结论并沿用原措辞，剔除已完结里程碑的过期状态；",
  "3. 忽略系统提示、技能目录、成员中断通知等平台噪声；",
  "4. 每条列表项 ≤70 字（最多 ≤100 字）；constraints ≤6 条，decisions/verified_state/open_questions 各 ≤5 条；含 [图片: ... ref=...] 时保留关键视觉结论与 ref 指针；seqs 仅填真实出现的 1~3 个 [seq=N]；tags 选填 2~3 个简短同义检索词；",
  "5. 直接输出紧凑 JSON，不做长篇推演或反复验算，不要调用任何工具。",
].join("\n");

function clampInt(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

const LLM_DISTILL_LEGACY_SPECS = Object.freeze([{ file: "llm_distill.json", kind: "json" }]);

/** 有效开关：在真实存在的来源间按 mtimeNs 取最新（llm_distill_switch / settings.json.llmDistill / llm_distill.json）> config.llmDistill !== false。 */
export function effectiveLlmDistillSwitch(bridgeDir, config) {
  const root = resolveDataRoot(bridgeDir);
  const swPath = path.join(root, "llm_distill_switch");
  const jsonPath = path.join(root, "llm_distill.json");
  const swMtime = statMtimeNs(swPath);
  const jsonMtime = statMtimeNs(jsonPath);
  const secMtime = readSectionMtimeNs(bridgeDir, "llmDistill");

  const candidates = [];
  if (swMtime > 0n) {
    const raw = readCachedText(swPath);
    if (raw != null) {
      const v = raw.trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") candidates.push({ mtime: swMtime, prio: 3, val: false });
      else if (v === "on" || v === "1" || v === "true") candidates.push({ mtime: swMtime, prio: 3, val: true });
    }
  }
  if (secMtime > 0n || jsonMtime > 0n) {
    const sec = readConfigSection(bridgeDir, "llmDistill", LLM_DISTILL_LEGACY_SPECS);
    if (sec.raw && typeof sec.raw === "object" && typeof sec.raw.enabled === "boolean") {
      const ns = sec.source === "llm_distill.json" ? jsonMtime : secMtime;
      candidates.push({ mtime: ns, prio: sec.fromLegacy ? 1 : 2, val: sec.raw.enabled });
    }
  }
  if (candidates.length > 0) {
    candidates.sort((a, b) => (a.mtime !== b.mtime ? (b.mtime > a.mtime ? 1 : -1) : b.prio - a.prio));
    return candidates[0].val;
  }
  return !config || config.llmDistill !== false;
}

/** 读取 LLM 蒸馏配置（经 @resido/core/config 统一读取，带安全默认值与边界钳制）。 */
export function readLlmDistillConfig(bridgeDir, config) {
  const sec = readConfigSection(bridgeDir, "llmDistill", LLM_DISTILL_LEGACY_SPECS);
  const raw = (sec.raw && typeof sec.raw === "object") ? sec.raw : {};
  const B = SETTINGS_BOUNDS;
  const mode = raw.mode === "custom" ? "custom" : "inherit";
  return {
    enabled: effectiveLlmDistillSwitch(bridgeDir, config),
    mode,
    provider: String(raw.provider || "").trim().slice(0, 120),
    model: String(raw.model || "").trim().slice(0, 160),
    timeoutMs: clampInt(raw.timeoutMs, B.llmTimeout[0] * 1000, B.llmTimeout[1] * 1000, DEFAULT_CFG.timeoutMs),
    maxTokens: clampInt(raw.maxTokens, B.llmMaxTok[0], B.llmMaxTok[1], DEFAULT_CFG.maxTokens),
    maxInputChars: clampInt(raw.maxInputChars, 4000, 60000, DEFAULT_CFG.maxInputChars),
    officialMode: raw.officialMode === "preserve-official" ? "preserve-official" : DEFAULT_CFG.officialMode,
  };
}

/** 写入 LLM 蒸馏配置（统一写入 settings.json，v0.5.x 兼容镜像 llm_distill.json / llm_distill_switch，并留审计）。 */
export function writeLlmDistillConfig(bridgeDir, patch) {
  const cur = readLlmDistillConfig(bridgeDir);
  const p = patch && typeof patch === "object" ? patch : {};
  const B = SETTINGS_BOUNDS;
  const mode = p.mode === "custom" ? "custom" : (p.mode === "inherit" ? "inherit" : cur.mode);
  const provider = p.provider !== undefined ? String(p.provider || "").trim().slice(0, 120) : cur.provider;
  const model = p.model !== undefined ? String(p.model || "").trim().slice(0, 160) : cur.model;
  if (mode === "custom" && (!provider || !model)) {
    throw new Error("指定模型模式必须同时填写 provider 和 model");
  }
  const officialMode = p.officialMode === "preserve-official"
    ? "preserve-official"
    : (p.officialMode === "structured-schema" ? "structured-schema" : cur.officialMode);
  const next = {
    enabled: p.enabled !== undefined ? !!p.enabled : cur.enabled,
    mode,
    provider,
    model,
    timeoutMs: p.timeoutMs !== undefined ? clampInt(p.timeoutMs, B.llmTimeout[0] * 1000, B.llmTimeout[1] * 1000, cur.timeoutMs) : cur.timeoutMs,
    maxTokens: p.maxTokens !== undefined ? clampInt(p.maxTokens, B.llmMaxTok[0], B.llmMaxTok[1], cur.maxTokens) : cur.maxTokens,
    maxInputChars: p.maxInputChars !== undefined
      ? clampInt(p.maxInputChars, 4000, 60000, cur.maxInputChars) : cur.maxInputChars,
    officialMode,
    updatedAt: new Date().toISOString(),
  };
  writeConfigSection(bridgeDir, "llmDistill", next, {
    legacyFile: "llm_distill.json",
    extraLegacyMirrors: [{
      file: "llm_distill_switch",
      kind: "text",
      text: (next.enabled ? "on" : "off") + "\n",
    }],
  });
  try {
    fs.appendFileSync(auditLogPath(bridgeDir),
      JSON.stringify({
        ts: new Date().toISOString(),
        action: "llm-distill-config",
        enabled: next.enabled,
        mode: next.mode,
        provider: next.provider,
        model: next.model,
        timeoutMs: next.timeoutMs,
        maxTokens: next.maxTokens,
      }) + "\n");
  } catch { /* 审计失败不阻断保存 */ }
  return next;
}

const _withTO = (p, ms, fb) => {
  let tm = null;
  const tp = new Promise((r) => { tm = setTimeout(() => r({ to: true, v: fb }), ms); });
  return Promise.race([Promise.resolve(p).then((v) => ({ to: false, v }), () => ({ to: false, v: fb })), tp]).finally(() => { if (tm !== null) clearTimeout(tm); });
};
/** 枚举 DSH 可用模型（并行有界超时，防单个 provider 挂起阻塞 /settings）。 */
export async function listAvailableModels(llm, opts = {}) {
  if (!llm || typeof llm.listProviders !== "function") return { ok: false, models: [], error: "ctx.llm 不可用" };
  const ms = Math.max(300, Math.min(10000, Number(opts?.timeoutMs) || 2500));
  try {
    const pr = await _withTO(Promise.resolve().then(() => llm.listProviders()), ms, null);
    if (pr.to || !Array.isArray(pr.v)) return { ok: false, models: [], error: pr.to ? "listProviders timeout" : "listProviders unavailable" };
    const lists = await Promise.all(pr.v.filter((p) => p && p.id).map(async (p) => {
      const mr = await _withTO(Promise.resolve().then(() => llm.listModels(p.id)), ms, []);
      return Array.isArray(mr.v) ? mr.v.filter((m) => m && m.id).map((m) => ({ provider: String(p.id), model: String(m.id), label: (m.name || m.id) + " · " + p.id })) : [];
    }));
    return { ok: true, models: lists.flat() };
  } catch (e) { return { ok: false, models: [], error: String((e && e.message) || e).slice(0, 120) }; }
}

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

function eventText(ev) {
  if (!ev || !ev.data) return "";
  return formatEventTextWithMedia(ev);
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

function clipText(text, maxLen) {
  const s = String(text || "").trim();
  if (s.length <= maxLen) return s;
  const head = Math.floor(maxLen * 0.7);
  const tail = maxLen - head - 18;
  return s.slice(0, head) + "\n…（中间省略）…\n" + s.slice(s.length - Math.max(0, tail));
}

/** 从被折叠区间提取清洗后的对话文本（Iter 8 分层预算 + 首尾锚定）：
 *  - 绝不让末尾工具日志挤出真实用户提问与开篇硬约束；
 *  - 首次无基线接管（无 existingMemories 且无 priorCheckpoint）时，强制锚定前 3 条真人消息（开篇目标/约束）+ 末尾近轮；
 *  - 预算分配：Tier 1 锁定/已有记忆/前序摘要 → Tier 2 真人消息（最高优先） → Tier 3 助手结论 → Tier 4 工具结果（仅吃余量）。 */
export function buildDistillInput(shadow, eventAt, maxInputChars = DEFAULT_CFG.maxInputChars, extra = null) {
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
  const totalBudget = Math.max(2000, Number(maxInputChars) || DEFAULT_CFG.maxInputChars);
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
    sections.push("〔下一步〕 next_action:\n  - " + parsed.next_step);
  }
  if (Array.isArray(parsed.notes) && parsed.notes.length) {
    sections.push("〔补充备忘〕 notes:\n" + parsed.notes.map((x) => "  - " + x).join("\n"));
  }
  return sections.join("\n\n");
}

function resolveTargetModel(cfg, session) {
  if (cfg.mode === "custom" && cfg.provider && cfg.model) {
    return { provider: cfg.provider, model: cfg.model, source: "config" };
  }
  try {
    const hdr = session && typeof session.requestHeader === "function" ? session.requestHeader() : null;
    const hc = hdr && hdr.config;
    if (hc && hc.provider && hc.model) {
      return { provider: String(hc.provider), model: String(hc.model), source: "session" };
    }
  } catch { /* 无 header */ }
  return null;
}

/** 面向 user 消息首部的精简指令头（与 system 双通道保底：兼容忽略 role="developer" 的第三方 OpenAI 兼容网关）。 */
const DISTILL_USER_DIRECTIVE = [
  "【严格六槽蒸馏任务指令】严禁散文摘要，请将待折叠对话提炼为单个合法 JSON 对象（不要输出额外说明，不要调用工具），严格包含字段：",
  '{"goal":"...","goal_seqs":[12],"goal_tags":["同义词"],"constraints":[{"text":"...","seqs":[12],"tags":["同义词"]}],"decisions":[{"text":"...","seqs":[15],"tags":["同义词"]}],"verified_state":[{"text":"...","seqs":[18],"tags":["模块名"]}],"open_questions":[{"text":"...","seqs":[20],"tags":["风险点"]}],"next_action":"...","next_action_seqs":[21],"next_action_tags":["行动词"]}',
  "要求：简洁中文（路径/符号/报错保留英文）；合并前序记忆时尽量沿用未变条目的原措辞并剔除过期项；忽略系统提示与平台噪声；每类最多 8 条且每条≤120 字；seqs 填对应输入片段中真实出现的 1~3 个 [seq=N] 序号；tags 选填 2~4 个简短同义检索词。",
].join("\n");

/** 根据模型能力为蒸馏调用选择最安全的生成控制参数：
 *  - 支持推理且含 "off" 档位 → 显式关闭推理（防思考链吃光 maxTokens），不强传 temperature；
 *  - 强制推理（无 "off" 档位）→ 选最低推理档位并抬高 maxTokens 下限至 4096，不强传 temperature；
 *  - 普通非推理模型 → temperature=0 以获得稳定结构化 JSON。 */
export function selectDistillControls(controls, modelInfo, defaultMaxTokens = DEFAULT_CFG.maxTokens) {
  const base = { ...(controls || {}) };
  const baseMax = Number(base.maxTokens) > 0 ? Number(base.maxTokens) : defaultMaxTokens;
  const rawEfforts = modelInfo && modelInfo.reasoning && Array.isArray(modelInfo.reasoning.efforts)
    ? modelInfo.reasoning.efforts.map((e) => (typeof e === "string" ? e : (e && e.id))).filter(Boolean)
    : [];
  if (rawEfforts.length > 0) {
    if (rawEfforts.includes("off")) {
      const next = { ...base, maxTokens: baseMax, reasoningEffort: "off" };
      if (next.thinking && typeof next.thinking === "object") {
        next.thinking = { ...next.thinking, type: "disabled" };
      }
      if (next.reasoning && typeof next.reasoning === "object") {
        next.reasoning = { ...next.reasoning, enabled: false, effort: "off" };
      }
      return next;
    }
    const lowest = rawEfforts.includes("minimal") ? "minimal"
      : (rawEfforts.includes("low") ? "low" : rawEfforts[0]);
    return { ...base, maxTokens: Math.max(baseMax, 4096), reasoningEffort: lowest };
  }
  return { ...base, maxTokens: baseMax, temperature: 0 };
}

/** 消费 ctx.llm.stream 的 text-delta、usage 与 finish 块（零外部依赖；显式拦截 max-tokens 截断并捕获真实 token usage）。 */
async function readLlmStream(stream) {
  let text = "";
  let reasoningChars = 0;
  let finished = false;
  let finishReason = null;
  let usage = null;
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== "object") continue;
    const u = extractStreamUsage(chunk);
    if (u) {
      const nextIn = Math.max(u.inputTokens || 0, usage ? usage.inputTokens : 0);
      const nextOut = Math.max(u.outputTokens || 0, usage ? usage.outputTokens : 0);
      const nextCached = Math.min(nextIn, Math.max(u.cachedInputTokens || 0, usage ? usage.cachedInputTokens : 0));
      usage = {
        inputTokens: nextIn,
        outputTokens: nextOut,
        cachedInputTokens: nextCached,
      };
    }
    if (chunk.type === "text-delta" && typeof chunk.text === "string") {
      text += chunk.text;
    } else if (
      chunk.type === "reasoning-delta" || chunk.type === "thinking-delta" || chunk.type === "reasoning"
    ) {
      const rTxt = typeof chunk.text === "string"
        ? chunk.text
        : (typeof chunk.delta === "string" ? chunk.delta : (typeof chunk.reasoning === "string" ? chunk.reasoning : ""));
      reasoningChars += rTxt.length;
    } else if (chunk.type === "finish") {
      finished = true;
      finishReason = chunk.reason || null;
      if (finishReason && (finishReason.kind === "error" || finishReason.kind === "aborted")) {
        const f = finishReason.failure || {};
        throw new Error(`${finishReason.kind}:${f.code || ""}:${f.message || "stream-failed"}`);
      }
      if (finishReason && finishReason.kind === "max-tokens") {
        throw new Error("max-tokens:distill-output-truncated");
      }
    }
  }
  if (!finished && !text.trim()) throw new Error("stream-incomplete");
  return { text, usage, reasoningChars };
}

/** 消费通用宿主无关 complete 回调（兼容纯字符串或 { text, usage, provider, model }，带强超时竞态保护）。 */
async function invokeCompleteAdapter(completeFn, req, signal) {
  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    if (signal && signal.aborted) {
      reject(new Error("aborted:timeout"));
      return;
    }
    onAbort = () => reject(new Error("aborted:timeout"));
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    const res = await Promise.race([
      Promise.resolve().then(() => completeFn(req)),
      abortPromise,
    ]);
    if (typeof res === "string") {
      return { text: res, usage: null, provider: null, model: null };
    }
    if (res && typeof res === "object") {
      const text = typeof res.text === "string"
        ? res.text
        : (typeof res.content === "string" ? res.content : "");
      const usage = res.usage && typeof res.usage === "object"
        ? extractStreamUsage({ usage: res.usage })
        : null;
      return {
        text,
        usage,
        provider: typeof res.provider === "string" && res.provider.trim() ? res.provider.trim() : null,
        model: typeof res.model === "string" && res.model.trim() ? res.model.trim() : null,
      };
    }
    throw new Error("invalid-complete-result");
  } finally {
    if (signal && onAbort && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** 执行一次 LLM 结构化蒸馏（支持 DSH llm.prepareCall/stream 或任意宿主无关 complete 回调；全异常 fail-soft）。 */
export async function distillWithLlm(opts) {
  const {
    llm, complete = null, session, shadow, eventAt, ck, bridgeDir, config = {}, deadline = null,
    existingMemories = null, lockedMemories = null, priorSummaries = null, timeoutMsOverride = null,
    settledTasksText = "",
    executionState = null,
    deltaMode = undefined,
    provider: optProvider = "",
    model: optModel = "",
  } = opts || {};
  const t0 = Date.now();
  const rawCfg = (config && typeof config === "object") ? config : {};
  const hasStreamAdapter = !!(llm && (typeof llm.prepareCall === "function" || typeof llm.stream === "function"));
  const completeFn = !hasStreamAdapter
    ? (typeof complete === "function" ? complete : (llm && typeof llm.complete === "function" ? llm.complete : null))
    : null;
  const explicitProvider = String(optProvider || rawCfg.provider || "").trim().slice(0, 120);
  const explicitModel = String(optModel || rawCfg.model || "").trim().slice(0, 160);
  const cfg = (completeFn && !bridgeDir)
    ? {
        ...DEFAULT_CFG,
        enabled: rawCfg.enabled !== false && rawCfg.llmDistill !== false,
        mode: (explicitProvider || explicitModel) ? "custom" : "inherit",
        provider: explicitProvider,
        model: explicitModel,
        timeoutMs: clampInt(rawCfg.timeoutMs, 500, 120000, DEFAULT_CFG.timeoutMs),
        maxTokens: clampInt(rawCfg.maxTokens, 400, 4096, DEFAULT_CFG.maxTokens),
        maxInputChars: clampInt(rawCfg.maxInputChars, 4000, 60000, DEFAULT_CFG.maxInputChars),
      }
    : readLlmDistillConfig(bridgeDir, rawCfg);
  if (!cfg.enabled) return { used: false, reason: "switch-off", ms: 0 };
  if (!hasStreamAdapter && !completeFn) {
    return { used: false, reason: "llm-unavailable", ms: 0 };
  }
  if (deadline && (deadline - Date.now()) < 5000) {
    return { used: false, reason: "deadline-tight", ms: 0 };
  }
  let target = (completeFn && (explicitProvider || explicitModel))
    ? {
        provider: explicitProvider || cfg.provider || "custom",
        model: explicitModel || cfg.model || "custom",
        source: "adapter",
      }
    : resolveTargetModel(cfg, session);
  if (!target && cfg.mode === "inherit" && llm && typeof llm.listProviders === "function") {
    try {
      const avail = await listAvailableModels(llm);
      if (avail && avail.ok && Array.isArray(avail.models) && avail.models.length > 0) {
        const first = avail.models[0];
        target = { provider: first.provider, model: first.model, source: "host-default" };
      }
    } catch { /* ignore */ }
  }
  if (!target && completeFn) {
    target = {
      provider: explicitProvider || cfg.provider || "custom",
      model: explicitModel || cfg.model || "custom",
      source: "adapter",
    };
  }
  if (!target) return { used: false, reason: "no-model", ms: 0 };

  const existingList = Array.isArray(existingMemories) ? existingMemories : [];
  // Iter 12A：已有 >=3 条活跃基线记忆时自动启用增量 Delta 模式（严禁重抄未变条目），大幅压降输出体积与耗时
  const useDelta = deltaMode !== undefined ? (!!deltaMode && existingList.length > 0) : (existingList.length >= 3);
  const effectiveMaxInputChars = (shadow && shadow.subTurn)
    ? Math.min(cfg.maxInputChars, 16000)
    : cfg.maxInputChars;

  const built = buildDistillInput(shadow, eventAt, effectiveMaxInputChars, {
    existingMemories: existingList, lockedMemories, priorSummaries, settledTasksText, executionState, withSeqs: true, deltaMode: useDelta,
  });
  const input = built.text;
  const sourceSeqs = built.sourceSeqs;
  if (!input || input.length < 30) return { used: false, reason: "empty-input", ms: Date.now() - t0 };

  const sysPrompt = useDelta ? DISTILL_DELTA_SYSTEM_PROMPT : DISTILL_SYSTEM_PROMPT;
  const userDirective = useDelta ? DISTILL_DELTA_USER_DIRECTIVE : DISTILL_USER_DIRECTIVE;
  const userPrompt = userDirective + "\n\n" + input;
  const callMaxTokens = useDelta ? Math.max(1200, Math.min(cfg.maxTokens, 1600)) : Math.max(cfg.maxTokens, 2000);
  const sessionId = (session && (session.id || session.sessionId)) || undefined;
  const ac = new AbortController();
  const baseTimeout = (Number(timeoutMsOverride) > 0)
    ? (completeFn ? Number(timeoutMsOverride) : Math.max(cfg.timeoutMs, Number(timeoutMsOverride)))
    : cfg.timeoutMs;
  const timeoutMs = deadline ? Math.min(baseTimeout, Math.max(3000, deadline - Date.now() - 500)) : baseTimeout;
  const timer = setTimeout(() => { try { ac.abort(); } catch {} }, timeoutMs);
  if (!completeFn) timer.unref?.();
  try {
    let raw = "";
    let providerUsage = null;
    let appliedEffort = null;
    let reasoningChars = 0;
    if (completeFn) {
      const res = await invokeCompleteAdapter(completeFn, {
        provider: target.provider,
        model: target.model,
        system: sysPrompt,
        prompt: userPrompt,
        messages: [{ role: "user", content: userPrompt }],
        maxTokens: callMaxTokens,
        temperature: 0,
        sessionId,
        purpose: "compaction",
        signal: ac.signal,
      }, ac.signal);
      raw = res.text;
      providerUsage = res.usage;
      if (res.provider) target = { ...target, provider: res.provider };
      if (res.model) target = { ...target, model: res.model };
    } else {
      let stream;
      if (typeof llm.prepareCall === "function") {
        const call = await llm.prepareCall(
          { provider: target.provider, model: target.model, maxTokens: callMaxTokens },
          ac.signal,
          (controls, modelInfo) => selectDistillControls(controls, modelInfo, callMaxTokens),
        );
        appliedEffort = (call && call.config && call.config.reasoningEffort) ?? null;
        stream = call.stream({
          ...call.config,
          system: sysPrompt,
          messages: [{ role: "user", content: [{ type: "text", text: userPrompt }] }],
          sessionId,
          purpose: "compaction",
          signal: ac.signal,
        });
      } else {
        stream = llm.stream({
          provider: target.provider,
          model: target.model,
          system: sysPrompt,
          messages: [{ role: "user", content: [{ type: "text", text: userPrompt }] }],
          maxTokens: callMaxTokens,
          sessionId,
          purpose: "compaction",
          signal: ac.signal,
        });
      }
      const streamRes = await readLlmStream(stream);
      raw = streamRes.text;
      providerUsage = streamRes.usage;
      reasoningChars = streamRes.reasoningChars || 0;
    }
    const estIn = estimateTokens(sysPrompt + "\n" + userPrompt);
    const estOut = estimateTokens(raw);
    let usage;
    if (providerUsage) {
      const provIn = providerUsage.inputTokens || 0;
      const provCached = providerUsage.cachedInputTokens || 0;
      // 异常下限保护：当上游仅回传未命中缓存的极小增量（如 72 tok）且未上报 cacheRead 字段时，避免拉歪成本台账
      const suspiciousLowIn = provIn > 0 && estIn >= 1000 && provIn < Math.floor(estIn * 0.15) && provCached === 0;
      const finalIn = (provIn > 0 && !suspiciousLowIn) ? provIn : estIn;
      usage = {
        inputTokens: finalIn,
        outputTokens: providerUsage.outputTokens > 0 ? providerUsage.outputTokens : estOut,
        cachedInputTokens: Math.min(finalIn, provCached),
        source: suspiciousLowIn ? "estimated-floor" : "provider",
      };
    } else {
      usage = {
        inputTokens: estIn,
        outputTokens: estOut,
        cachedInputTokens: 0,
        source: "estimated",
      };
    }
    const rawParsed = useDelta
      ? parseDeltaDistillJson(raw, built.deltaCatalog, sourceSeqs, built.deltaHidden, { sourceText: input })
      : parseDistillJson(raw, sourceSeqs);
    const parsed = enrichParsedSeqs(rawParsed, built.seqEntries);
    const workingSet = renderDistilledWorkingSet(parsed, ck && ck.workingSet, { executionState });
    const reasoningIgnoredOff = appliedEffort === "off"
      && (reasoningChars > 0 || (usage.outputTokens > Math.max(1200, estOut * 3)));
    return {
      used: true,
      deltaMode: !!parsed._deltaApplied,
      deltaMeta: parsed._deltaMeta || null,
      workingSet,
      parsed,
      sourceSeqs,
      provider: target.provider,
      model: target.model,
      modelSource: target.source,
      reasoningEffort: appliedEffort,
      reasoningChars,
      reasoningIgnoredOff,
      usage,
      ms: Date.now() - t0,
      inChars: input.length,
      rawOutChars: raw.length,
      outChars: workingSet.length,
      counts: {
        constraints: parsed.constraints.length,
        decisions: parsed.decisions.length,
        progress: parsed.progress.length,
        openIssues: parsed.open_issues.length,
      },
    };
  } catch (e) {
    return {
      used: false,
      reason: ac.signal.aborted ? "timeout" : "llm-error",
      error: String((e && e.message) || e).slice(0, 160),
      provider: target.provider,
      model: target.model,
      ms: Date.now() - t0,
    };
  } finally {
    clearTimeout(timer);
  }
}

export default {
  DEFAULT_LLM_DISTILL_CONFIG,
  effectiveLlmDistillSwitch,
  readLlmDistillConfig,
  writeLlmDistillConfig,
  listAvailableModels,
  extractMustKeepSection,
  buildOfficialEnhancedWorkingSet,
  buildDistillInput,
  matchItemSeqs,
  enrichParsedSeqs,
  parseDistillJson,
  parseDeltaDistillJson,
  renderDistilledWorkingSet,
  selectDistillControls,
  distillWithLlm,
};
