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
import { estimateTokens, extractStreamUsage } from "./tokens.js";
import {
  extractMustKeepSection,
  matchItemSeqs,
  parseDistillJson,
  parseDeltaDistillJson,
  enrichParsedSeqs,
  renderDistilledWorkingSet,
} from "./llm_distill_parse.js";
import {
  DEFAULT_LLM_DISTILL_CONFIG,
  buildOfficialEnhancedWorkingSet,
  buildDistillInput,
} from "./llm_distill_input.js";

export {
  DEFAULT_LLM_DISTILL_CONFIG,
  extractMustKeepSection,
  buildOfficialEnhancedWorkingSet,
  buildDistillInput,
  matchItemSeqs,
  parseDistillJson,
  parseDeltaDistillJson,
  enrichParsedSeqs,
  renderDistilledWorkingSet,
};

export const LLM_DISTILL_TAG = "✨llm";
export const OFFICIAL_PRESERVED_TAG = "✨official+mk";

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
  '  "next_action": "紧接最近进展的唯一具体下一步（≤1句、≤80字，点明目标文件/命令/动作；勿重复核查 verified_state 已有结论；无变化可省略）"',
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
  '  "next_action": "紧接最近进展的唯一具体下一步（1句、≤80字，点明目标文件/命令/动作；勿重复核查 verified_state 已有结论；无则空串）",',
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
  } catch (_err) { /* 审计失败不阻断保存（core 禁刷 stdout/MCP 管道） */ void _err; }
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
  } catch (_err) { /* 无 header */ void _err; }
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
    } catch (_err) { /* 模型列表可选探测 */ void _err; }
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
  const timer = setTimeout(() => { try { ac.abort(); } catch (_err) { /* abort 善后 */ void _err; } }, timeoutMs);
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
