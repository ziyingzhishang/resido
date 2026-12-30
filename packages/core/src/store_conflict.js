/** store_conflict.js — Pure deterministic memory similarity & conflict detection (zero I/O, zero deps). */
import { normalizeSlotName } from "./workset.js";

export function normKey(s) {
  return String(s || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function cleanContent(s, maxLen = 400) {
  return String(s || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function charBigrams(norm) {
  const set = new Set();
  if (!norm) return set;
  if (norm.length === 1) { set.add(norm); return set; }
  for (let i = 0; i + 1 < norm.length; i++) set.add(norm.slice(i, i + 2));
  return set;
}

/** 计算两条记忆正文的词面演进相似度（用于原地演进合并与防近似克隆污染召回池，零外部依赖，<0.05ms）。 */
export function memorySimilarity(a, b) {
  const na = normKey(a);
  const nb = normKey(b);
  if (!na || !nb) return { jaccard: 0, containment: 0, minSize: 0, nearDup: false };
  if (na === nb) return { jaccard: 1, containment: 1, minSize: Math.max(1, na.length - 1), nearDup: true };
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  if (shorter.length >= 10 && longer.includes(shorter) && (shorter.length / longer.length) >= 0.72) {
    return { jaccard: Number((shorter.length / longer.length).toFixed(4)), containment: 1, minSize: shorter.length - 1, nearDup: true };
  }
  const sa = charBigrams(na);
  const sb = charBigrams(nb);
  const minSize = Math.min(sa.size, sb.size);
  if (!minSize) return { jaccard: 0, containment: 0, minSize: 0, nearDup: false };
  const [small, big] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  let inter = 0;
  for (const g of small) if (big.has(g)) inter += 1;
  const union = sa.size + sb.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const containment = inter / minSize;
  const nearDup = jaccard >= 0.70 || (containment >= 0.85 && minSize >= 8);
  return {
    jaccard: Number(jaccard.toFixed(4)),
    containment: Number(containment.toFixed(4)),
    minSize,
    nearDup,
  };
}

/** 识别仅限当前单轮生效的临时过程/阶段指令（严禁固化为 auto_protected 永久约束，防止污染后续轮次）。 */
export function isEphemeralTurnDirective(text) {
  const s = String(text || "");
  if (s.length < 4) return false;
  return /(本轮|此轮|当前只做|当前仅做|只读核查[①②③④⑤1-9]?|暂不给最终|暂不输出最终|先不要给最终|先不输出最终|暂不做最终|不凭前文记忆|this turn only|for this round only|do not (?:give|output) (?:the )?final)/i.test(s);
}

/** Detect retirement tombstones declaring an old constraint/milestone closed (never persist as active constraint). */
export function isRetirementTombstone(text) {
  const s = String(text || "");
  if (s.length < 6) return false;
  return /(?:旧约束已退役|里程碑(?:已)?关闭|不再作为(?:当前)?活跃指导依据|临时权限决策不再影响|retired\s+and\s+no\s+longer\s+active|milestone\s+closed.*no\s+longer)/i.test(s);
}

/** Detect transient focus shifts or milestone verification receipts that belong in `progress`, not Tier-0b `constraint`. */
export function isProgressOrFocusStatement(text) {
  const s = String(text || "");
  if (s.length < 6) return false;
  if (/(?:严禁|禁止|不得|绝不|红线|铁律|MUST NOT|NEVER|FORBIDDEN)/i.test(s)) return false;
  return /(?:当前焦点切换为|验收\s*commit\s+[0-9a-f]{6,}|基线(?:双)?归档|离线断言通过|全量门禁通过|终测\s*\d+\/\d+|证据(?:已归档|在)\s*docs\/evidence\/|\d+\s+assertions?\s+pass(?:ed)?|tests?\s+pass(?:ed)?)/i.test(s);
}

export function looksLikeHardConstraint(text) {
  const s = String(text || "");
  if (s.length < 6) return false;
  if (isEphemeralTurnDirective(s) || isRetirementTombstone(s) || isProgressOrFocusStatement(s)) return false;
  return /(严禁|禁止|不得|绝不|必须|务必|红线|铁律|不可覆盖|不可绕过|零容忍|MUST NOT|NEVER|FORBIDDEN)/i.test(s);
}

const CONFLICT_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has",
  "had", "not", "but", "can", "will", "just", "all", "any", "use", "uses", "using", "used",
  "must", "should", "always", "never", "instead", "replace", "replaced", "rule", "rules",
  "system", "project", "service", "default", "config", "setting", "settings", "layer",
  "enable", "enabled", "disable", "disabled", "allow", "allowed", "require", "required",
  "avoid", "forbidden", "keep", "only", "new", "old", "per", "for", "into", "over", "under",
  "禁止", "严禁", "不得", "绝不", "必须", "务必", "允许", "不要", "不可", "使用", "采用",
  "改用", "替代", "取代", "支持", "默认", "配置", "所有", "项目", "系统", "进行", "保持",
  "方案", "规则", "约束", "要求", "确保", "避免", "需要", "已经", "不再", "改为", "作为",
]);

const NEG_POLARITY_RE = /(?:严禁|禁止|不得|绝不|不要|不可|不允许|不启用|禁用|放弃|移除|取消|淘汰|不再使用|must\s+not|never|forbidden|do\s+not|don't|disallow|disable(?:d)?|ban\b|deprecated)/i;
const POS_POLARITY_RE = /(?:允许|必须|采用|使用|开启|启用|保留|allow(?:ed)?|must\s+(?!not)|always|enable(?:d)?|require(?:d)?)/i;
const REPLACE_CUE_RE = /(?:instead\s+of|rather\s+than|replaces?|replacing|migrate[sd]?\s+from|switch(?:ed)?\s+(?:from|to)|替代|取代|改用|改为|替换|迁移自|不再使用)/i;
const VALUE_TOKEN_RE = /\b(?:tls\s*v?\d+(?:\.\d+)*|v\d+(?:\.\d+)+|\d+(?:\.\d+)?(?:ms|sec|s|min|m|h|d|kb|mb|gb|tb|rpm|qps|rps|%|k)?)\b/gi;
const DATE_OR_LINE_NOISE_RE = /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[t ]\d{1,2}:\d{2}(?::\d{2})?z?)?\b|\b\d{1,2}:\d{2}(?::\d{2})?\b|(?<=\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|c|cc|cpp|h|hpp|rb|php|sh|zsh|md|mdx|json|ya?ml|toml|sql|css|scss|html|xml|txt|log)):(\d+(?:-\d+)?)\b|\bline\s+\d+\b|\bl\d+(?:-l?\d+)?\b/gi;
const IDENT_TOKEN_RE = /[a-z][a-z0-9_./:-]{2,36}/gi;

export function extractConflictFeatures(text) {
  const raw = String(text || "").trim();
  const lower = raw.toLowerCase();

  // Extract explicit numeric/version/port/duration values (excluding dates, timestamps, and file line numbers)
  const valueScanText = lower.replace(DATE_OR_LINE_NOISE_RE, " ");
  const values = new Set();
  for (const m of valueScanText.match(VALUE_TOKEN_RE) || []) {
    const clean = m.replace(/\s+/g, "").trim();
    if (clean && !/^(?:v?0|1)$/.test(clean)) values.add(clean);
  }

  // Extract Latin/code identifiers & split compound words
  const idents = new Set();
  for (const m of lower.match(IDENT_TOKEN_RE) || []) {
    const clean = m.replace(/^[./:-]+|[./:-]+$/g, "");
    if (clean.length < 3 || CONFLICT_STOPWORDS.has(clean) || values.has(clean)) continue;
    idents.add(clean);
    for (const part of clean.split(/[/.:_-]+/)) {
      if (part.length >= 3 && !CONFLICT_STOPWORDS.has(part) && !values.has(part) && !/^\d+$/.test(part)) {
        idents.add(part);
      }
    }
  }

  // Extract meaningful CJK 2-grams (excluding generic stopwords)
  const cjk = new Set();
  const hanRuns = raw.match(/[\p{Script=Han}]{2,}/gu) || [];
  for (const run of hanRuns) {
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (!CONFLICT_STOPWORDS.has(bg)) cjk.add(bg);
    }
  }

  const isNeg = NEG_POLARITY_RE.test(raw);
  const isPos = !isNeg && POS_POLARITY_RE.test(raw);
  const hasReplaceCue = REPLACE_CUE_RE.test(raw);
  return { raw, lower, values, idents, cjk, isNeg, isPos, hasReplaceCue };
}

/**
 * 确定性跨会话项目记忆冲突探测器（零 LLM、零外部依赖、<0.1 ms）。
 * 仅做“识别 + 解释”绝不静默覆盖；用于向 Agent / UI 暴露候选冲突并建议调用 `supersedeMemory` / `resido_evolve`。
 */
export function detectMemoryConflict(textA, textB, opts = {}) {
  const noHit = { conflict: false, confidence: 0, reason: null, sharedAnchors: [], details: "" };
  const a = cleanContent(textA, 400);
  const b = cleanContent(textB, 400);
  if (!a || !b) return noHit;
  const na = normKey(a);
  const nb = normKey(b);
  if (!na || !nb || na === nb) return noHit;

  const slotA = opts.slotA ? normalizeSlotName(opts.slotA, opts.slotA) : "";
  const slotB = opts.slotB ? normalizeSlotName(opts.slotB, opts.slotB) : "";
  const sameSlot = !slotA || !slotB || slotA === slotB;
  const crossConstraintDecision = (slotA === "constraint" && slotB === "decision") || (slotA === "decision" && slotB === "constraint");
  if (!sameSlot && !crossConstraintDecision) return noHit;

  const fa = (opts && opts.featA) || extractConflictFeatures(a);
  const fb = (opts && opts.featB) || extractConflictFeatures(b);

  const sharedIdents = [...fa.idents].filter((x) => fb.idents.has(x));
  const sharedCjk = [...fa.cjk].filter((x) => fb.cjk.has(x));
  const sharedAnchors = [...sharedIdents, ...sharedCjk].slice(0, 8);

  const totalA = fa.idents.size + fa.cjk.size;
  const totalB = fb.idents.size + fb.cjk.size;
  const minSubj = Math.min(totalA, totalB);
  if (minSubj === 0 || sharedAnchors.length === 0) return noHit;

  const subjContainment = (sharedIdents.length + sharedCjk.length) / Math.max(1, minSubj);
  const subjUnion = (totalA + totalB) - (sharedIdents.length + sharedCjk.length);
  const subjJaccard = subjUnion > 0 ? (sharedIdents.length + sharedCjk.length) / subjUnion : 0;
  const hasStrongSubject = (sharedIdents.length >= 2 || sharedCjk.length >= 2 || (sharedIdents.length >= 1 && sharedCjk.length >= 1))
    && (subjContainment >= 0.34 || subjJaccard >= 0.22);

  // 1) 数值 / 端口 / 版本 / 时长分歧（例如 9090 vs 8443、TLSv1.2 vs TLSv1.3、5000ms vs 2500ms）
  if (fa.values.size > 0 && fb.values.size > 0 && (hasStrongSubject || (sharedAnchors.length >= 2 && subjContainment >= 0.30))) {
    const onlyA = [...fa.values].filter((v) => !fb.values.has(v));
    const onlyB = [...fb.values].filter((v) => !fa.values.has(v));
    if (onlyA.length > 0 && onlyB.length > 0) {
      const conf = Number(Math.min(0.96, 0.68 + subjContainment * 0.28).toFixed(2));
      return {
        conflict: true,
        confidence: conf,
        reason: "value-mismatch",
        sharedAnchors,
        details: `values differ (${onlyA.slice(0, 2).join(",")} vs ${onlyB.slice(0, 2).join(",")})`,
      };
    }
  }

  // 2) 肯定/否定极性反转（例如 允许 vs 严禁）
  const oppositePolarity = (fa.isNeg && fb.isPos) || (fa.isPos && fb.isNeg);
  if (oppositePolarity && (hasStrongSubject || (sharedIdents.length >= 1 && subjContainment >= 0.35))) {
    const conf = Number(Math.min(0.95, 0.70 + subjContainment * 0.25).toFixed(2));
    return {
      conflict: true,
      confidence: conf,
      reason: "polarity-mismatch",
      sharedAnchors,
      details: "opposite allow/prohibit polarity on shared subject",
    };
  }

  // 3) 显式替代声明（例如 "SQLite WAL instead of Redis" / "改用 NATS 替代 RabbitMQ"）
  if ((fa.hasReplaceCue || fb.hasReplaceCue) && (hasStrongSubject || (sharedIdents.length >= 1 && subjContainment >= 0.28))) {
    const distinctA = [...fa.idents].filter((x) => !fb.idents.has(x));
    const distinctB = [...fb.idents].filter((x) => !fa.idents.has(x));
    if (distinctA.length > 0 || distinctB.length > 0) {
      const conf = Number(Math.min(0.92, 0.66 + subjContainment * 0.25).toFixed(2));
      return {
        conflict: true,
        confidence: conf,
        reason: "explicit-replacement",
        sharedAnchors,
        details: "explicit supersession phrasing overlaps existing active rule",
      };
    }
  }

  // 4) 同槽位高主题重合 + 双方各自引入独立技术栈/实体（例如 Redis vs SQLite、RabbitMQ vs NATS）
  if (sameSlot && hasStrongSubject) {
    const sim = memorySimilarity(a, b);
    if (!sim.nearDup && subjContainment >= 0.42) {
      const distinctA = [...fa.idents].filter((x) => !fb.idents.has(x) && x.length >= 4);
      const distinctB = [...fb.idents].filter((x) => !fa.idents.has(x) && x.length >= 4);
      if (distinctA.length >= 1 && distinctB.length >= 1) {
        const conf = Number(Math.min(0.84, 0.55 + subjContainment * 0.25).toFixed(2));
        return {
          conflict: true,
          confidence: conf,
          reason: "subject-divergence",
          sharedAnchors,
          details: `divergent entities (${distinctA.slice(0, 2).join(",")} vs ${distinctB.slice(0, 2).join(",")})`,
        };
      }
    }
  }

  return noHit;
}
