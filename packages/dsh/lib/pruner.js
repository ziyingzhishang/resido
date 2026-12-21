/** lib/pruner.js — Resido v0.7 轮内已消费大工具结果语义感知安全瘦身器（零 LLM 成本，<2ms）。
 *
 * 解决离线真实轨迹回放实证的首要瓶颈：
 *   单真人轮平均包含 35~122 个工具步，在进入下一轮前即可将上下文推至 190k~700k tok。
 *
 * 宿主协议实证（@deepseek-ai/dsh-compaction-tool-result-pruner/src/index.ts:157-172）：
 *   逐节点追加相邻双事件（零破坏 tool-call/tool-result 配对，100% 可重放）：
 *     1. session.append('compaction/prune', { shadowedRange:{start:seq,end:seq}, shadowedSeqs:[seq], shadowedTokenCount })
 *     2. session.append('tool/result', { ...event.data, message: { ...orig, content: pruned } },
 *          { surfaceOp:{op:'replace', startSeq:seq, endSeq:seq}, sourceEventSeqs:[seq] })
 *
 * 五重安全不变量（v0.7 升级）：
 *   1. 已消费保护：仅瘦身「其后已有至少 1 条 assistant/message」的 tool/result（证明模型已阅读并消化）；
 *   2. 活跃尾窗保护：最近 keepRecentToolResults（默认 4）条 tool/result 永不瘦身；
 *   3. 工具语义分级保护（executionPlanProtect=true）：
 *      - EXECUTION_STATE（todo_write/update_plan 等）：最新权威快照硬保护，已被同源新快照覆盖的旧快照安全回收；
 *      - PLAN_ARTIFACT（plan.md/spec.md/TASKS.md 等）：按章节标题 + 未完成 checklist 纲要压缩（<=800 tok），不做盲目头尾截断；
 *      - HIGH_SIGNAL / BULK：按分语言 Token 阈值（thresholdTokens）精准判定候选；
 *   4. 批量噪声闸（保 KV Cache）：仅当本批可回收净 token >= triggerNoiseTokens（默认 12,000 tok）时才批量执行一次；
 *   5. 幂等与 Unicode 安全：已含瘦身标记的节点绝不二次处理；按码点切片绝不截断代理对。
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "../core/paths.js";
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile } from "./distill.js";
import { isInternalSystemSession } from "./compact.js";
import { estimateTokens, evaluateKvMutationRoi, KV_WARM_HIT_THRESHOLD } from "./tokens.js";
import { measureSpanSnr, measureSurfaceUsage, computeWindowElasticScale, DEFAULT_CONTEXT_WINDOW } from "./snr.js";
import { selectOffloadableToolImagesFromEvents, DEFAULT_MEDIA_OFFLOAD_CONFIG } from "./media.js";
import {
  isExecutionToolName,
  extractToolCallsFromEvent,
  reduceExecutionState,
  normalizeToolClassOverrides,
  resolveToolClassOverride,
} from "./execution.js";

export const CL_PRUNE_MARKER_PREFIX = "[Resido 轮内瘦身";
export const RESIDO_PRUNE_MARKER_PREFIX = CL_PRUNE_MARKER_PREFIX;
export const LEGACY_PRUNE_MARKER_PREFIX = "[ContextLedger 轮内瘦身";
const DSH_PRUNE_MARKER = "[... tool result middle pruned ...]";

export const TOOL_CLASS = Object.freeze({
  EXECUTION_STATE: "EXECUTION_STATE",
  PLAN_ARTIFACT: "PLAN_ARTIFACT",
  HIGH_SIGNAL: "HIGH_SIGNAL",
  BULK: "BULK",
});

/** v0.7 Iter 4：候选保留效用语义权重 W_sem（数值越低越优先淘汰）。 */
export const PRUNER_SEMANTIC_WEIGHTS = Object.freeze({
  SUPERSEDED_EXECUTION: 0.05,
  BULK: 0.25,
  HIGH_SIGNAL: 0.65,
  PLAN_ARTIFACT: 0.85,
  EXECUTION_STATE: 1.0,
});

/** 计算候选工具结果的二因子保留效用 U(e) = W_sem × W_age(ΔS)，越低越优先瘦身。 */
export function computeCandidateUtility({ toolClass = TOOL_CLASS.BULK, strategy = "", stepAge = 0 } = {}) {
  const isSuperseded = strategy === "superseded-execution";
  const wSem = isSuperseded
    ? PRUNER_SEMANTIC_WEIGHTS.SUPERSEDED_EXECUTION
    : (PRUNER_SEMANTIC_WEIGHTS[toolClass] ?? PRUNER_SEMANTIC_WEIGHTS.BULK);
  const age = Math.max(0, Number(stepAge) || 0);
  const wAge = Math.max(0.15, Math.min(1, Math.exp(-age / 10)));
  const utility = Number((wSem * wAge).toFixed(4));
  return { utility, wSem, wAge: Number(wAge.toFixed(4)) };
}

export const DEFAULT_PRUNER_CONFIG = Object.freeze({
  enabled: true,
  minStep: 4,                      // 至少到本轮第 4 步才检查，绝不打扰前 3 步
  keepRecentToolResults: 4,        // 永远完整保留最近 4 条 tool/result 原文
  thresholdTokens: 1500,           // v0.7：分语言 Token 门槛（默认 1,500 tok，消除中英字符密度偏差）
  thresholdChars: 3000,            // 向后兼容镜像字段（≈ thresholdTokens * 2）
  executionPlanProtect: true,      // v0.7：保护最新执行计划快照 + 计划文档纲要压缩 + 旧快照安全回收
  planArtifactMaxTokens: 800,      // v0.7：PLAN_ARTIFACT 章节纲要压缩硬上限
  headChars: 600,                  // 瘦身后保留头部 600 码点
  tailChars: 400,                  // 瘦身后保留尾部 400 码点
  triggerNoiseTokens: 12000,       // 批量门槛：累计可回收净 token >= 12,000 才动手（保 KV Cache）
  waterlineBulkRatio: 0.35,        // v0.7 Iter 4：普通 BULK 日志滞回水线比例（释放至 <= 35% 触发门槛即止，留 65% 防抖缓冲）
  waterlineHighValueRatio: 0.55,   // v0.7 Iter 4：HIGH_SIGNAL / PLAN_ARTIFACT 保护水线比例（剩余可回收 <= 55% 时停手保高价值项）
  toolClassOverrides: Object.freeze({}), // v0.5 Iter 3：用户自定义工具语义覆盖表（精确名或 prefix* 通配 → EXECUTION_STATE/PLAN_ARTIFACT/HIGH_SIGNAL/BULK）
  minIntervalMs: 15000,            // 同会话两次轮内批量瘦身最小间隔 15s
  imageOffloadEnabled: DEFAULT_MEDIA_OFFLOAD_CONFIG.imageOffloadEnabled,     // v0.3：轮内旧工具截图批量像素卸载
  keepRecentToolImages: DEFAULT_MEDIA_OFFLOAD_CONFIG.keepRecentToolImages,   // v0.3：工具截图保留最近 2 张活跃帧
  imageOffloadMinTokens: DEFAULT_MEDIA_OFFLOAD_CONFIG.imageOffloadMinTokens, // v0.3：累计可省视觉 token >= 3,000 才批量卸载
  imageOffloadMinCount: DEFAULT_MEDIA_OFFLOAD_CONFIG.imageOffloadMinCount,   // v0.3：或累计旧截图 >= 3 张触发一次批量卸载
  kvGateEnabled: true,             // v0.5：轮内 KV 前缀重建成本感知门控（低水位热缓存态下延后小批量改写）
  kvPressureBypassRatio: 0.40,     // v0.5：窗口占用 >= 40% 时无条件穿透 KV 门控，优先防撞墙
  kvMaxBreakEvenSteps: 3,          // v0.5：热缓存态下前缀后缀重建回本步数 > 3 步则延后攒批
  kvBypassNoiseTokens: 36000,      // v0.5：单次可回收净噪声 >= 36,000 tok（按大窗弹性放大）时穿透 KV 延后一次性清仓
  drainBulkOnPrune: true,          // v0.5：热缓存态下既已决定改写前缀，则单次清完低效用 BULK 防 2 步后再次击穿 KV
});

function clampInt(v, fallback, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function clampRatio(v, fallback, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.max(lo, Math.min(hi, n)).toFixed(2));
}

function resolveThresholdTokensFromObj(obj, fallbackTok = DEFAULT_PRUNER_CONFIG.thresholdTokens) {
  if (!obj || typeof obj !== "object") return fallbackTok;
  if (obj.thresholdTokens !== undefined && Number.isFinite(Number(obj.thresholdTokens))) {
    return clampInt(obj.thresholdTokens, fallbackTok, 400, 15000);
  }
  if (obj.thresholdChars !== undefined && Number.isFinite(Number(obj.thresholdChars))) {
    return clampInt(Math.round(Number(obj.thresholdChars) / 2), fallbackTok, 400, 15000);
  }
  return fallbackTok;
}

const _prunerCfgCache = new Map();
function statSig(p) {
  try {
    const st = fs.statSync(p, { bigint: true });
    return `${st.mtimeNs}:${st.size}:${st.ino}`;
  } catch {
    return "missing";
  }
}

export function readPrunerConfig(bridgeDir) {
  const root = resolveDataRoot(bridgeDir);
  const cfgPath = path.join(root, "pruner.json");
  const sig = statSig(cfgPath);
  const hit = _prunerCfgCache.get(root);
  if (hit && hit.sig === sig) {
    return { ...hit.val, toolClassOverrides: { ...hit.val.toolClassOverrides } };
  }
  let j = {};
  try {
    j = JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {};
  } catch { j = {}; }
  const thresholdTokens = resolveThresholdTokensFromObj(j, DEFAULT_PRUNER_CONFIG.thresholdTokens);
  const thresholdChars = (j.thresholdChars !== undefined && j.thresholdTokens === undefined)
    ? clampInt(j.thresholdChars, DEFAULT_PRUNER_CONFIG.thresholdChars, 800, 30000)
    : clampInt(thresholdTokens * 2, DEFAULT_PRUNER_CONFIG.thresholdChars, 800, 30000);
  const waterlineBulkRatio = clampRatio(j.waterlineBulkRatio, DEFAULT_PRUNER_CONFIG.waterlineBulkRatio, 0.15, 0.70);
  const waterlineHighValueRatio = Math.max(
    waterlineBulkRatio,
    clampRatio(j.waterlineHighValueRatio, DEFAULT_PRUNER_CONFIG.waterlineHighValueRatio, 0.25, 0.85)
  );
  const val = {
    enabled: j.enabled !== false,
    minStep: clampInt(j.minStep, DEFAULT_PRUNER_CONFIG.minStep, 2, 30),
    keepRecentToolResults: clampInt(j.keepRecentToolResults, DEFAULT_PRUNER_CONFIG.keepRecentToolResults, 1, 16),
    thresholdTokens,
    thresholdChars,
    executionPlanProtect: j.executionPlanProtect !== false,
    planArtifactMaxTokens: clampInt(j.planArtifactMaxTokens, DEFAULT_PRUNER_CONFIG.planArtifactMaxTokens, 200, 2000),
    headChars: clampInt(j.headChars, DEFAULT_PRUNER_CONFIG.headChars, 100, 4000),
    tailChars: clampInt(j.tailChars, DEFAULT_PRUNER_CONFIG.tailChars, 100, 4000),
    triggerNoiseTokens: clampInt(j.triggerNoiseTokens, DEFAULT_PRUNER_CONFIG.triggerNoiseTokens, 2000, 80000),
    waterlineBulkRatio,
    waterlineHighValueRatio,
    toolClassOverrides: normalizeToolClassOverrides(j.toolClassOverrides),
    minIntervalMs: clampInt(j.minIntervalMs, DEFAULT_PRUNER_CONFIG.minIntervalMs, 0, 300000),
    imageOffloadEnabled: j.imageOffloadEnabled !== false,
    keepRecentToolImages: clampInt(j.keepRecentToolImages, DEFAULT_PRUNER_CONFIG.keepRecentToolImages, 0, 16),
    imageOffloadMinTokens: clampInt(j.imageOffloadMinTokens, DEFAULT_PRUNER_CONFIG.imageOffloadMinTokens, 500, 50000),
    imageOffloadMinCount: clampInt(j.imageOffloadMinCount, DEFAULT_PRUNER_CONFIG.imageOffloadMinCount, 1, 32),
    kvGateEnabled: j.kvGateEnabled !== false,
    kvPressureBypassRatio: clampRatio(j.kvPressureBypassRatio, DEFAULT_PRUNER_CONFIG.kvPressureBypassRatio, 0.20, 0.70),
    kvMaxBreakEvenSteps: clampInt(j.kvMaxBreakEvenSteps, DEFAULT_PRUNER_CONFIG.kvMaxBreakEvenSteps, 1, 30),
    kvBypassNoiseTokens: clampInt(j.kvBypassNoiseTokens, DEFAULT_PRUNER_CONFIG.kvBypassNoiseTokens, 12000, 120000),
    drainBulkOnPrune: j.drainBulkOnPrune !== false,
  };
  if (_prunerCfgCache.size >= 64) _prunerCfgCache.clear();
  _prunerCfgCache.set(root, { sig, val });
  return { ...val, toolClassOverrides: { ...val.toolClassOverrides } };
}

export function writePrunerConfig(bridgeDir, patch) {
  const cur = readPrunerConfig(bridgeDir);
  const p = (patch && typeof patch === "object") ? patch : {};
  let thresholdTokens = cur.thresholdTokens;
  let thresholdChars = cur.thresholdChars;
  if (p.thresholdTokens !== undefined && Number.isFinite(Number(p.thresholdTokens))) {
    thresholdTokens = clampInt(p.thresholdTokens, cur.thresholdTokens, 400, 15000);
    thresholdChars = clampInt(thresholdTokens * 2, cur.thresholdChars, 800, 30000);
  } else if (p.thresholdChars !== undefined && Number.isFinite(Number(p.thresholdChars))) {
    thresholdChars = clampInt(p.thresholdChars, cur.thresholdChars, 800, 30000);
    thresholdTokens = clampInt(Math.round(thresholdChars / 2), cur.thresholdTokens, 400, 15000);
  }
  const nextBulkRatio = clampRatio(p.waterlineBulkRatio !== undefined ? p.waterlineBulkRatio : cur.waterlineBulkRatio, cur.waterlineBulkRatio, 0.15, 0.70);
  const nextHighRatio = Math.max(
    nextBulkRatio,
    clampRatio(p.waterlineHighValueRatio !== undefined ? p.waterlineHighValueRatio : cur.waterlineHighValueRatio, cur.waterlineHighValueRatio, 0.25, 0.85)
  );
  const next = {
    enabled: p.enabled !== undefined ? !!p.enabled : cur.enabled,
    minStep: clampInt(p.minStep !== undefined ? p.minStep : cur.minStep, cur.minStep, 2, 30),
    keepRecentToolResults: clampInt(p.keepRecentToolResults !== undefined ? p.keepRecentToolResults : cur.keepRecentToolResults, cur.keepRecentToolResults, 1, 16),
    thresholdTokens,
    thresholdChars,
    executionPlanProtect: p.executionPlanProtect !== undefined ? !!p.executionPlanProtect : cur.executionPlanProtect,
    planArtifactMaxTokens: clampInt(p.planArtifactMaxTokens !== undefined ? p.planArtifactMaxTokens : cur.planArtifactMaxTokens, cur.planArtifactMaxTokens, 200, 2000),
    headChars: clampInt(p.headChars !== undefined ? p.headChars : cur.headChars, cur.headChars, 100, 4000),
    tailChars: clampInt(p.tailChars !== undefined ? p.tailChars : cur.tailChars, cur.tailChars, 100, 4000),
    triggerNoiseTokens: clampInt(p.triggerNoiseTokens !== undefined ? p.triggerNoiseTokens : cur.triggerNoiseTokens, cur.triggerNoiseTokens, 2000, 80000),
    waterlineBulkRatio: nextBulkRatio,
    waterlineHighValueRatio: nextHighRatio,
    toolClassOverrides: p.toolClassOverrides !== undefined ? normalizeToolClassOverrides(p.toolClassOverrides) : cur.toolClassOverrides,
    minIntervalMs: clampInt(p.minIntervalMs !== undefined ? p.minIntervalMs : cur.minIntervalMs, cur.minIntervalMs, 0, 300000),
    imageOffloadEnabled: p.imageOffloadEnabled !== undefined ? !!p.imageOffloadEnabled : cur.imageOffloadEnabled,
    keepRecentToolImages: clampInt(p.keepRecentToolImages !== undefined ? p.keepRecentToolImages : cur.keepRecentToolImages, cur.keepRecentToolImages, 0, 16),
    imageOffloadMinTokens: clampInt(p.imageOffloadMinTokens !== undefined ? p.imageOffloadMinTokens : cur.imageOffloadMinTokens, cur.imageOffloadMinTokens, 500, 50000),
    imageOffloadMinCount: clampInt(p.imageOffloadMinCount !== undefined ? p.imageOffloadMinCount : cur.imageOffloadMinCount, cur.imageOffloadMinCount, 1, 32),
    kvGateEnabled: p.kvGateEnabled !== undefined ? !!p.kvGateEnabled : cur.kvGateEnabled,
    kvPressureBypassRatio: clampRatio(p.kvPressureBypassRatio !== undefined ? p.kvPressureBypassRatio : cur.kvPressureBypassRatio, cur.kvPressureBypassRatio, 0.20, 0.70),
    kvMaxBreakEvenSteps: clampInt(p.kvMaxBreakEvenSteps !== undefined ? p.kvMaxBreakEvenSteps : cur.kvMaxBreakEvenSteps, cur.kvMaxBreakEvenSteps, 1, 30),
    kvBypassNoiseTokens: clampInt(p.kvBypassNoiseTokens !== undefined ? p.kvBypassNoiseTokens : cur.kvBypassNoiseTokens, cur.kvBypassNoiseTokens, 12000, 120000),
    drainBulkOnPrune: p.drainBulkOnPrune !== undefined ? !!p.drainBulkOnPrune : cur.drainBulkOnPrune,
  };
  const root = resolveDataRoot(bridgeDir);
  fs.mkdirSync(root, { recursive: true });
  const cfgPath = path.join(root, "pruner.json");
  fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + "\n");
  _prunerCfgCache.set(root, { sig: statSig(cfgPath), val: next });
  return { ...next, toolClassOverrides: { ...next.toolClassOverrides } };
}

function measureBlocksChars(blocks) {
  let chars = 0;
  if (typeof blocks === "string") return Array.from(blocks).length;
  if (!Array.isArray(blocks)) return 0;
  for (const b of blocks) {
    if (b && b.type === "text" && typeof b.text === "string") {
      chars += Array.from(b.text).length;
    }
  }
  return chars;
}

function measureBlocksTokens(blocks) {
  if (typeof blocks === "string") return estimateTokens(blocks);
  if (!Array.isArray(blocks)) return 0;
  let tok = 0;
  for (const b of blocks) {
    if (b && b.type === "text" && typeof b.text === "string") {
      tok += estimateTokens(b.text);
    }
  }
  return tok;
}

function blocksToPlainText(blocks) {
  if (typeof blocks === "string") return blocks;
  if (!Array.isArray(blocks)) return "";
  const parts = [];
  for (const b of blocks) {
    if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

function blocksContainMarker(blocks) {
  const hasAny = (s) => s.includes(CL_PRUNE_MARKER_PREFIX)
    || s.includes(LEGACY_PRUNE_MARKER_PREFIX)
    || s.includes(DSH_PRUNE_MARKER);
  if (typeof blocks === "string") {
    return hasAny(blocks);
  }
  if (!Array.isArray(blocks)) return false;
  for (const b of blocks) {
    if (b && b.type === "text" && typeof b.text === "string") {
      if (hasAny(b.text)) return true;
    }
  }
  return false;
}

function replaceTextInBlocks(blocks, nextText) {
  if (typeof blocks === "string") return nextText;
  if (!Array.isArray(blocks)) return [{ type: "text", text: nextText }];
  const out = [];
  let replaced = false;
  for (const b of blocks) {
    if (b && b.type === "text" && typeof b.text === "string") {
      if (!replaced) {
        out.push({ ...b, text: nextText });
        replaced = true;
      }
      continue;
    }
    out.push(b);
  }
  if (!replaced) out.unshift({ type: "text", text: nextText });
  return out;
}

const PLAN_ARTIFACT_BASENAME_RE = /^(?:plan|spec|tasks?|todo|roadmap|design|checklist|implementation[_-]?plan|milestone|architecture|prd|rfc)(?:[._-][a-z0-9_-]+)?\.(?:md|mdx|txt|org|rst)$/i;
const PLAN_ARTIFACT_DIR_RE = /(?:^|\/)(?:\.?plans?|specs?|rfcs?|roadmaps?)\/[^/]+\.(?:md|mdx|txt)$/i;
const HIGH_SIGNAL_TOOL_RE = /(?:grep|ripgrep|\brg\b|find|glob|search|diff|edit|write|patch|test|lint|typecheck|check|diag|ask[_-]?user|question|approve|workitem|attention|mode[_-]?status|board[_-]?plan|board[_-]?task|recall|(?:^|[._:/-])skills?(?:$|[._:/-]))/i;
const HIGH_SIGNAL_TEXT_RE = /(?:TypeError:|ReferenceError:|SyntaxError:|AssertionError|ERR_[A-Z_]+|Traceback \(most recent|^\s*FAIL\s+|FAILED|panic:|Exception:)/m;

function extractFilePathFromCallInput(input) {
  if (!input || typeof input !== "object") return "";
  const cand = input.Path ?? input.path ?? input.file_path ?? input.filePath ?? input.TargetFile ?? input.filename ?? input.file ?? input.uri ?? "";
  return typeof cand === "string" ? cand.trim() : "";
}

const READ_TOOL_NAME_RE = /^(?:read(?:_file)?|view_file(?:_outline)?|view_code_item|open_file|get_file|file_read|cat|read_resource)$/i;
const READ_TOOL_SUFFIX_RE = /(?:^|[_.:/-])(?:read|view)[_.-]?file$/i;

export function normalizeReReadPath(raw) {
  let s = String(raw || "").trim().replace(/\\/g, "/");
  if (!s) return "";
  s = s.replace(/^\.\//, "").replace(/\/+$/, "");
  return s;
}

function isReadFileToolName(name) {
  const n = String(name || "").trim();
  if (!n) return false;
  return READ_TOOL_NAME_RE.test(n) || READ_TOOL_SUFFIX_RE.test(n);
}

/**
 * 在最近 maxWindowSteps（默认 3 步）内扫描会话表面新增的 assistant 读文件调用，
 * 检测是否命中刚刚被轮内瘦身截断的同一文件路径（False-Prune / Re-read Miss 闭环检测）。
 */
export function detectReReadMisses(session, trackedEntries, currentStep, maxWindowSteps = 3) {
  if (!session || !Array.isArray(trackedEntries) || trackedEntries.length === 0) {
    return { hits: [], remaining: [] };
  }
  const stepNum = Number(currentStep);
  let nodes = [];
  try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }
  const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
  const remaining = [];
  const hits = [];

  for (const entry of trackedEntries) {
    if (!entry || !entry.remainingPaths || entry.remainingPaths.size === 0) continue;
    if (Number.isFinite(stepNum) && Number.isFinite(entry.pruneStep)) {
      const stepDelta = stepNum - entry.pruneStep;
      // 跨轮 step 重置（stepDelta < 0）或超出观察窗口（stepDelta > maxWindowSteps）时立即过期，防止把新轮正常读文件误判为上轮误杀
      if (stepDelta < 0 || stepDelta > maxWindowSteps) continue;
    }
    const scanAfter = Number(entry.lastScannedSeq) || Number(entry.pruneMaxSeq) || 0;
    let maxSeen = scanAfter;
    for (const seq of nodes) {
      if (seq <= scanAfter) continue;
      if (seq > maxSeen) maxSeen = seq;
      const ev = eventAt(seq);
      if (!ev || ev.type !== "assistant/message") continue;
      const calls = extractToolCallsFromEvent(ev);
      for (const call of calls) {
        if (!isReadFileToolName(call.name)) continue;
        const norm = normalizeReReadPath(extractFilePathFromCallInput(call.input));
        if (norm && entry.remainingPaths.has(norm)) {
          entry.remainingPaths.delete(norm);
          hits.push({ checkpointId: entry.checkpointId, path: norm, seq, step: stepNum });
        }
      }
    }
    entry.lastScannedSeq = maxSeen;
    if (entry.remainingPaths.size > 0) remaining.push(entry);
  }
  return { hits, remaining };
}

function measureSessionSurfaceSnr(session) {
  try {
    const nodes = Array.from((session && session.surface && session.surface.nodes) || []);
    if (!nodes.length) return null;
    const evAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
    const m = measureSpanSnr(nodes, evAt);
    return (m && Number.isFinite(Number(m.snr))) ? Number(m.snr) : null;
  } catch {
    return null;
  }
}

function looksLikePlanDocumentText(text) {
  const s = String(text || "");
  if (s.length < 300) return false;
  const sample = s.slice(0, 12000);
  const headings = sample.match(/^#{1,3}\s+\S+/gm) || [];
  if (headings.length < 2) return false;
  const checkboxes = sample.match(/^\s*(?:[-*]|\d+\.)\s*\[[ xX/\-~]\]\s+\S+/gm) || [];
  return checkboxes.length >= 3;
}

/**
 * Classify a consumed `tool/result` event into one of 4 semantic tiers:
 *   EXECUTION_STATE | PLAN_ARTIFACT | HIGH_SIGNAL | BULK
 */
export function classifyToolResult({ toolName = "", filePath = "", text = "", overrides = null } = {}) {
  const name = String(toolName || "").trim();
  const fp = String(filePath || "").trim().replace(/\\/g, "/");
  const customClass = resolveToolClassOverride(name, overrides);
  if (customClass) {
    return TOOL_CLASS[customClass] || TOOL_CLASS.BULK;
  }
  if (isExecutionToolName(name)) {
    return TOOL_CLASS.EXECUTION_STATE;
  }
  if (fp) {
    const base = fp.split("/").pop() || "";
    if (PLAN_ARTIFACT_BASENAME_RE.test(base) || PLAN_ARTIFACT_DIR_RE.test(fp)) {
      return TOOL_CLASS.PLAN_ARTIFACT;
    }
  }
  if (looksLikePlanDocumentText(text)) {
    return TOOL_CLASS.PLAN_ARTIFACT;
  }
  if (HIGH_SIGNAL_TOOL_RE.test(name) || HIGH_SIGNAL_TEXT_RE.test(String(text || "").slice(0, 6000))) {
    return TOOL_CLASS.HIGH_SIGNAL;
  }
  return TOOL_CLASS.BULK;
}

/**
 * Compact 1-line replacement for a superseded `EXECUTION_STATE` snapshot (`tool/result`),
 * reclaiming redundant full-plan JSON while preserving callId and provenance seq pointer.
 */
export function pruneSupersededExecutionContent(blocks, seq, opts = {}) {
  if (blocksContainMarker(blocks)) return null;
  const origTok = measureBlocksTokens(blocks);
  const minTok = Math.max(40, Number(opts.minTokens) || 120);
  if (origTok < minTok) return null;
  const totalChars = measureBlocksChars(blocks);
  const latestHint = Number.isFinite(Number(opts.latestSeq)) ? ` → 最新 seq=${opts.latestSeq}` : "";
  const toolHint = opts.toolName ? ` (${opts.toolName})` : "";
  const estSaved = Math.max(1, origTok - 28);
  const marker = `${CL_PRUNE_MARKER_PREFIX} · 已覆盖旧计划快照${toolHint} · 原始 seq=${seq}${latestHint} · 省 ~${estSaved} tok]`;
  const content = replaceTextInBlocks(blocks, marker);
  const afterTok = measureBlocksTokens(content);
  if (afterTok >= origTok) return null;
  return {
    content,
    charsBefore: totalChars,
    charsAfter: measureBlocksChars(content),
    origTok,
    afterTok,
    strategy: "superseded-execution",
  };
}

/**
 * Structure-preserving outline compression for `PLAN_ARTIFACT` documents (`plan.md`, `spec.md`, etc.):
 * preserves `#..###` headings + unchecked `- [ ]`/`- [/]` items + compact header context under `maxTokens` (default 800 tok).
 */
export function summarizePlanArtifactContent(blocks, seq, cfg = DEFAULT_PRUNER_CONFIG, meta = {}) {
  if (blocksContainMarker(blocks)) return null;
  const thresholdTok = resolveThresholdTokensFromObj(cfg, DEFAULT_PRUNER_CONFIG.thresholdTokens);
  const origTok = measureBlocksTokens(blocks);
  if (origTok <= thresholdTok) return null;

  const maxTokens = Math.max(200, Number(cfg.planArtifactMaxTokens) || DEFAULT_PRUNER_CONFIG.planArtifactMaxTokens);
  const totalChars = measureBlocksChars(blocks);
  const plain = blocksToPlainText(blocks);
  const rawLines = plain.split("\n");

  const headings = [];
  const openChecks = [];
  let doneCheckCount = 0;
  for (const ln of rawLines) {
    const trimmed = ln.trim();
    if (!trimmed) continue;
    if (/^#{1,3}\s+\S+/.test(trimmed)) {
      headings.push(trimmed.length > 120 ? trimmed.slice(0, 119) + "…" : trimmed);
      continue;
    }
    const chk = trimmed.match(/^(?:[-*]|\d+\.)\s*\[([ xX/\-~])\]\s+(.+)$/);
    if (chk) {
      if (chk[1] === "x" || chk[1] === "X" || chk[1] === "-" || chk[1] === "~") {
        doneCheckCount += 1;
      } else {
        const item = `- [${chk[1]}] ${chk[2]}`;
        openChecks.push(item.length > 140 ? item.slice(0, 139) + "…" : item);
      }
    }
  }

  const label = meta && meta.filePath ? ` (${meta.filePath.split("/").pop()})` : "";
  const outlineLines = [];
  // Keep opening summary lines (first 2 non-empty lines if not already in headings)
  const leadLines = rawLines.map((l) => l.trim()).filter(Boolean).slice(0, 2);
  if (headings.length) {
    outlineLines.push("【章节结构】");
    for (const h of headings.slice(0, 24)) outlineLines.push("  " + h);
  } else if (leadLines.length) {
    outlineLines.push("【文档首部】");
    for (const l of leadLines) outlineLines.push("  " + (l.length > 140 ? l.slice(0, 139) + "…" : l));
  }
  if (openChecks.length || doneCheckCount > 0) {
    outlineLines.push(`【未完成任务项】（已完成 ${doneCheckCount} 项，待完成 ${openChecks.length} 项）`);
    for (const c of openChecks.slice(0, 24)) outlineLines.push("  " + c);
  }

  // Enforce maxTokens budget strictly
  const headerStub = `${CL_PRUNE_MARKER_PREFIX} · 计划文档纲要${label} · 原始 seq=${seq} · 省 ~${Math.max(1, origTok - maxTokens)} tok · 完整文档可按需重读]`;
  const kept = [headerStub];
  const bodyBudget = Math.max(120, maxTokens);
  for (const ln of outlineLines) {
    const candidate = kept.concat(ln).join("\n");
    if (estimateTokens(candidate) <= bodyBudget) {
      kept.push(ln);
    } else {
      break;
    }
  }
  const preliminary = kept.join("\n");
  const afterTokEst = estimateTokens(preliminary);
  if (afterTokEst >= Math.floor(origTok * 0.78)) return null;

  const actualSaved = Math.max(1, origTok - afterTokEst);
  kept[0] = `${CL_PRUNE_MARKER_PREFIX} · 计划文档纲要${label} · 原始 seq=${seq} · 省 ~${actualSaved} tok · 完整文档可按需重读]`;
  const outText = kept.join("\n");
  const content = replaceTextInBlocks(blocks, outText);
  const afterTok = measureBlocksTokens(content);
  if (afterTok >= origTok) return null;
  return {
    content,
    charsBefore: totalChars,
    charsAfter: measureBlocksChars(content),
    origTok,
    afterTok,
    strategy: "plan-outline",
  };
}

/** 按分语言 Token 门槛判定 + Unicode 码点安全切分头尾并插入带原始 seq 指针的瘦身标记。 */
export function pruneToolContent(blocks, seq, cfg = DEFAULT_PRUNER_CONFIG) {
  const thresholdTok = resolveThresholdTokensFromObj(cfg, DEFAULT_PRUNER_CONFIG.thresholdTokens);
  const headChars = Number(cfg.headChars) || DEFAULT_PRUNER_CONFIG.headChars;
  const tailChars = Number(cfg.tailChars) || DEFAULT_PRUNER_CONFIG.tailChars;
  if (blocksContainMarker(blocks)) return null;

  const totalChars = measureBlocksChars(blocks);
  const origTok = measureBlocksTokens(blocks);
  if (origTok <= thresholdTok) return null;

  const estAfterChars = headChars + tailChars + 64;
  if (estAfterChars >= totalChars * 0.85) return null;
  const estAfterTok = Math.max(1, Math.round(origTok * (estAfterChars / Math.max(1, totalChars))));
  const savedTok = Math.max(1, origTok - estAfterTok);
  const marker = `\n\n${CL_PRUNE_MARKER_PREFIX} · 原始 seq=${seq} · 省 ~${savedTok} tok · 完整日志已留档可按需重读]\n\n`;

  if (typeof blocks === "string") {
    const pts = Array.from(blocks);
    const out = pts.slice(0, headChars).join("") + marker + pts.slice(Math.max(headChars, pts.length - tailChars)).join("");
    const afterChars = Array.from(out).length;
    if (afterChars >= totalChars) return null;
    return { content: out, charsBefore: totalChars, charsAfter: afterChars, origTok, afterTok: estimateTokens(out), strategy: "head-tail" };
  }

  if (!Array.isArray(blocks)) return null;
  const removedStart = headChars;
  const removedEnd = totalChars - tailChars;
  const pruned = [];
  let consumed = 0;
  let markerInserted = false;

  for (const block of blocks) {
    if (!block || block.type !== "text" || typeof block.text !== "string") {
      pruned.push(block);
      continue;
    }
    const pts = Array.from(block.text);
    const bStart = consumed;
    const bEnd = bStart + pts.length;
    const hEnd = Math.min(pts.length, Math.max(0, removedStart - bStart));
    const tStart = Math.min(pts.length, Math.max(0, removedEnd - bStart));
    const intersects = bStart < removedEnd && bEnd > removedStart;
    const insMarker = (intersects && !markerInserted) ? marker : "";
    if (insMarker) markerInserted = true;
    const text = pts.slice(0, hEnd).join("") + insMarker + pts.slice(tStart).join("");
    if (text.length > 0) pruned.push({ ...block, text });
    consumed = bEnd;
  }

  if (!markerInserted) return null;
  const afterChars = measureBlocksChars(pruned);
  if (afterChars >= totalChars) return null;
  return {
    content: pruned,
    charsBefore: totalChars,
    charsAfter: afterChars,
    origTok,
    afterTok: measureBlocksTokens(pruned),
    strategy: "head-tail",
  };
}

function extractToolContent(session, ev) {
  if (session && typeof session.deriveEventMessage === "function") {
    try {
      const msg = session.deriveEventMessage(ev);
      if (msg && msg.content !== undefined) return { kind: "derived", message: msg, content: msg.content };
    } catch { /* fallback */ }
  }
  const d = (ev && ev.data) || {};
  if (d.message && d.message.content !== undefined) {
    return { kind: "data-message", message: d.message, content: d.message.content };
  }
  if (d.content !== undefined) {
    return { kind: "data-content", message: null, content: d.content };
  }
  return null;
}

function getToolResultSourceMeta(ev, extracted) {
  const msg = (extracted && extracted.message) || (ev && ev.data && ev.data.message) || {};
  const src = msg.source || (ev && ev.data && ev.data.source) || {};
  const toolName = String(src.toolName ?? src.name ?? (ev && ev.data && ev.data.toolName) ?? msg.toolName ?? "").trim();
  const callId = String(src.callId ?? src.toolCallId ?? (ev && ev.data && ev.data.callId) ?? msg.callId ?? "").trim();
  return { toolName, callId };
}

/**
 * 扫描活会话表面，找出所有满足 5 重安全不变量的候选 tool/result（纯只读探测）。
 */
export function selectPrunableToolResults(session, cfg = DEFAULT_PRUNER_CONFIG) {
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  const empty = {
    candidates: [],
    reclaimableTokens: 0,
    surfaceTokens: 0,
    suffixFrom: [],
    protectedPlanCount: 0,
    supersededCount: 0,
    planArtifactCount: 0,
  };
  let nodes = [];
  try { nodes = Array.from((session && session.surface && session.surface.nodes) || []); } catch { return empty; }
  if (!nodes.length) return empty;

  const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
  const deriveMessage = (session && typeof session.deriveEventMessage === "function")
    ? (e) => session.deriveEventMessage(e) : null;
  const evs = nodes.map(eventAt);

  const overrides = (c.toolClassOverrides && typeof c.toolClassOverrides === "object") ? c.toolClassOverrides : null;
  // 定位最后一条 assistant/message 的索引，并构建 callId -> tool-call 索引与单趟表面 Token 后缀和（供 KV 前缀击穿计量）
  let lastAsstIdx = -1;
  let hasExecTool = false;
  const toolIndices = [];
  const callById = new Map();
  const nodeTokens = new Array(evs.length).fill(0);
  let surfaceTokens = 0;
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (!e) continue;
    const d = e.data || {};
    const msgC = (d.message && d.message.content) ?? d.content ?? d.text ?? "";
    const nt = measureBlocksTokens(msgC);
    nodeTokens[i] = nt;
    surfaceTokens += nt;
    if (e.type === "assistant/message") {
      lastAsstIdx = i;
      const calls = extractToolCallsFromEvent(e);
      for (const call of calls) {
        if (call.id) callById.set(call.id, { ...call, seq: nodes[i] });
        if (!hasExecTool && isExecutionToolName(call.name, overrides)) hasExecTool = true;
      }
    } else if (e.type === "tool/result") {
      toolIndices.push(i);
      if (!hasExecTool) {
        const src = (e.data && ((e.data.message && e.data.message.source) || e.data.source)) || null;
        if (src && isExecutionToolName(src.toolName || src.name, overrides)) hasExecTool = true;
      }
    }
  }
  const suffixFrom = new Array(evs.length).fill(0);
  let runSuffix = 0;
  for (let i = evs.length - 1; i >= 0; i--) {
    runSuffix += nodeTokens[i];
    suffixFrom[i] = runSuffix;
  }
  if (lastAsstIdx < 0 || toolIndices.length <= c.keepRecentToolResults) {
    return { ...empty, surfaceTokens, suffixFrom };
  }

  const protectPlans = c.executionPlanProtect !== false;
  const emergencyPressure = Number.isFinite(Number(c.pressureRatio)) && Number(c.pressureRatio) >= 0.78;
  // 快路径：仅当表面真实存在执行计划类工具调用时才执行 reduceExecutionState，避免非 todo 巨型会话做冗余全表扫描
  const execState = (protectPlans && hasExecTool)
    ? reduceExecutionState(nodes, eventAt, { deriveMessage, toolClassOverrides: overrides })
    : null;
  const supersededSeqSet = new Set((execState && Array.isArray(execState.supersededSeqs)) ? execState.supersededSeqs : []);
  const supersededCallIds = new Set();
  if (protectPlans && supersededSeqSet.size > 0) {
    for (const [cid, info] of callById.entries()) {
      if (supersededSeqSet.has(info.seq)) supersededCallIds.add(cid);
    }
  }

  // 保护最近 keepRecentToolResults 条 tool/result
  const protectedCutoffIdx = toolIndices[toolIndices.length - c.keepRecentToolResults];
  const candidates = [];
  let reclaimableTokens = 0;
  let protectedPlanCount = 0;
  let supersededCount = 0;
  let planArtifactCount = 0;

  for (let pos = 0; pos < toolIndices.length; pos++) {
    const idx = toolIndices[pos];
    if (idx >= protectedCutoffIdx) break;
    if (idx >= lastAsstIdx) break; // 未被后续 assistant 消费，严禁瘦身
    const seq = nodes[idx];
    const ev = evs[idx];
    const extracted = extractToolContent(session, ev);
    if (!extracted) continue;

    const srcMeta = getToolResultSourceMeta(ev, extracted);
    const callInfo = srcMeta.callId ? callById.get(srcMeta.callId) : null;
    const toolName = srcMeta.toolName || (callInfo && callInfo.name) || "";
    const filePath = callInfo ? extractFilePathFromCallInput(callInfo.input) : "";
    const plainText = blocksToPlainText(extracted.content);
    const toolClass = classifyToolResult({ toolName, filePath, text: plainText, overrides });

    let pruned = null;
    if (protectPlans && toolClass === TOOL_CLASS.EXECUTION_STATE) {
      const isSuperseded = supersededSeqSet.has(seq)
        || (srcMeta.callId && supersededCallIds.has(srcMeta.callId));
      if (!isSuperseded) {
        // 最新权威执行计划快照：硬保护永不截断
        protectedPlanCount += 1;
        continue;
      }
      // 已被同源新快照完整覆盖的旧计划快照：安全回收
      pruned = pruneSupersededExecutionContent(extracted.content, seq, {
        toolName,
        latestSeq: execState && execState.latestSeq,
      });
      if (!pruned) continue;
      supersededCount += 1;
    } else if (protectPlans && !emergencyPressure && toolClass === TOOL_CLASS.PLAN_ARTIFACT) {
      pruned = summarizePlanArtifactContent(extracted.content, seq, c, { filePath });
      if (!pruned) continue;
      planArtifactCount += 1;
    } else {
      pruned = pruneToolContent(extracted.content, seq, c);
      if (!pruned) continue;
    }

    const savedTok = Math.max(0, pruned.origTok - pruned.afterTok);
    if (savedTok <= 0) continue;
    const stepAge = toolIndices.length - 1 - pos;
    const score = computeCandidateUtility({ toolClass, strategy: pruned.strategy, stepAge });
    reclaimableTokens += savedTok;
    candidates.push({
      seq,
      nodeIdx: idx,
      ev,
      extracted,
      pruned,
      savedTok,
      toolClass,
      toolName,
      filePath,
      stepAge,
      utility: score.utility,
      wSem: score.wSem,
      wAge: score.wAge,
    });
  }

  // v0.7 Iter 4：按二因子保留效用 U(e) = W_sem × W_age(ΔS) 升序排列（低效用先瘦身，同分按最老 seq 优先）
  candidates.sort((a, b) => (a.utility - b.utility) || (a.seq - b.seq));

  return {
    candidates,
    reclaimableTokens,
    surfaceTokens,
    suffixFrom,
    protectedPlanCount,
    supersededCount,
    planArtifactCount,
  };
}

/**
 * 执行一次批量轮内 tool/result 瘦身（完全遵循 DSH compaction/prune + tool/result replace 契约）。
 * v0.7 Iter 4：按二因子保留效用升序淘汰，并在触及双档滞回水线时精准止损（保住高价值检索/计划文档）。
 */
export function pruneConsumedToolResults(session, cfg = DEFAULT_PRUNER_CONFIG) {
  const t0 = performance.now();
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  if (!c.enabled) return { pruned: false, reason: "disabled", count: 0, savedTokens: 0, beforeTokens: 0, afterTokens: 0, durationMs: 0 };
  if (!session || typeof session.append !== "function") {
    return { pruned: false, reason: "no-session-append", count: 0, savedTokens: 0, beforeTokens: 0, afterTokens: 0, durationMs: 0 };
  }

  const sel = selectPrunableToolResults(session, c);
  const { candidates, reclaimableTokens, protectedPlanCount } = sel;
  if (!candidates.length) {
    return {
      pruned: false,
      reason: "no-candidates",
      count: 0,
      savedTokens: 0,
      beforeTokens: 0,
      afterTokens: 0,
      protectedPlanCount,
      supersededCount: sel.supersededCount,
      planArtifactCount: sel.planArtifactCount,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
  if (reclaimableTokens < c.triggerNoiseTokens) {
    return {
      pruned: false,
      reason: "below-batch-threshold",
      count: 0,
      candidateCount: candidates.length,
      reclaimableTokens,
      protectedPlanCount,
      supersededCount: sel.supersededCount,
      planArtifactCount: sel.planArtifactCount,
      savedTokens: 0,
      beforeTokens: 0,
      afterTokens: 0,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  // 检测实时热 KV 缓存状态：仅当调用方透传实测 cacheHitRatio >= 0.50 且开启 kvGateEnabled 时启用热缓存单次清仓与重建门控
  const hasCacheHit = c.cacheHitRatio !== null && c.cacheHitRatio !== undefined && Number.isFinite(Number(c.cacheHitRatio));
  const cacheHitRatio = hasCacheHit ? Math.max(0, Math.min(1, Number(c.cacheHitRatio))) : null;
  const warmKvActive = c.kvGateEnabled !== false && cacheHitRatio !== null && cacheHitRatio >= KV_WARM_HIT_THRESHOLD;

  // 双档滞回水线选择：优先清完 superseded 与低效用 BULK；剩余噪声落入保护水线后停止动用 HIGH_SIGNAL / PLAN_ARTIFACT
  // v0.5：热缓存态下既已决定支付一次前缀重建成本，若 drainBulkOnPrune=true 则清空全部 BULK 避免 2 步后复燃再击穿 KV
  const bulkRatio = Math.max(0, Math.min(0.8, Number(c.waterlineBulkRatio ?? DEFAULT_PRUNER_CONFIG.waterlineBulkRatio)));
  const hvRatio = Math.max(bulkRatio, Math.min(0.9, Number(c.waterlineHighValueRatio ?? DEFAULT_PRUNER_CONFIG.waterlineHighValueRatio)));
  const bulkWaterline = (warmKvActive && c.drainBulkOnPrune !== false) ? 0 : Math.round(c.triggerNoiseTokens * bulkRatio);
  const hvWaterline = Math.round(c.triggerNoiseTokens * hvRatio);
  const selected = [];
  let remainingNoise = reclaimableTokens;
  let stoppedAtWaterline = false;
  let activeWaterlineTarget = bulkWaterline;

  for (const item of candidates) {
    const isSuperseded = item.pruned && item.pruned.strategy === "superseded-execution";
    const isHighValue = item.toolClass === TOOL_CLASS.HIGH_SIGNAL || item.toolClass === TOOL_CLASS.PLAN_ARTIFACT;
    const targetLine = isHighValue ? hvWaterline : bulkWaterline;
    if (!isSuperseded && selected.length > 0 && remainingNoise <= targetLine) {
      stoppedAtWaterline = true;
      activeWaterlineTarget = targetLine;
      break;
    }
    selected.push(item);
    remainingNoise = Math.max(0, remainingNoise - item.savedTok);
  }

  // v0.5 轮内 KV 前缀重建成本门控：避免在低水位热缓存态下为小批量噪声击穿大段已热 KV 后缀，并在高压区防连续小批抖动
  if (warmKvActive && selected.length > 0) {
    const pRatio = Number.isFinite(Number(c.pressureRatio)) ? Number(c.pressureRatio) : null;
    const elasticScale = computeWindowElasticScale(c.contextWindow || DEFAULT_CONTEXT_WINDOW);
    const selectedSaved = selected.reduce((acc, it) => acc + it.savedTok, 0);
    const minWarmBatch = Math.round(Math.max(c.triggerNoiseTokens * 2, 24000) * elasticScale);
    const atEmergencyWall = pRatio !== null && pRatio >= 0.75;
    const pressureBypass = pRatio !== null && pRatio >= Number(c.kvPressureBypassRatio ?? DEFAULT_PRUNER_CONFIG.kvPressureBypassRatio)
      && (atEmergencyWall || selectedSaved >= minWarmBatch);
    const effBypassNoise = Math.round(Number(c.kvBypassNoiseTokens ?? DEFAULT_PRUNER_CONFIG.kvBypassNoiseTokens) * elasticScale);
    const noiseBypass = selectedSaved >= effBypassNoise;
    // 在低水位（r < 25%）下，即便 noiseBypass 也不打穿热缓存（除非真逼近压力线或达到 1.5x 巨量噪声）
    const lowWaterlineHold = pRatio !== null && pRatio < 0.25 && selectedSaved < effBypassNoise * 1.5;
    if (!pressureBypass && (!noiseBypass || lowWaterlineHold)) {
      const minNodeIdx = selected.reduce((mn, it) => (Number.isInteger(it.nodeIdx) && it.nodeIdx < mn ? it.nodeIdx : mn), Infinity);
      const suffixAtFirst = (Number.isFinite(minNodeIdx) && Array.isArray(sel.suffixFrom) && minNodeIdx < sel.suffixFrom.length)
        ? sel.suffixFrom[minNodeIdx]
        : sel.surfaceTokens;
      const invalidatedSuffixTokens = Math.max(0, suffixAtFirst - selectedSaved);
      const roi = evaluateKvMutationRoi({
        invalidatedSuffixTokens,
        savedTokens: selectedSaved,
        distillCostTokens: 0,
        cacheHitRatio,
        isPrune: true,
      });
      const maxBe = Math.max(1, Number(c.kvMaxBreakEvenSteps ?? DEFAULT_PRUNER_CONFIG.kvMaxBreakEvenSteps));
      if (roi.breakEvenSteps > maxBe || lowWaterlineHold) {
        return {
          pruned: false,
          reason: "kv-prefix-deferred",
          count: 0,
          candidateCount: candidates.length,
          reclaimableTokens,
          selectedSavedTokens: selectedSaved,
          invalidatedSuffixTokens,
          kvBreakEvenSteps: roi.breakEvenSteps,
          protectedPlanCount,
          supersededCount: sel.supersededCount,
          planArtifactCount: sel.planArtifactCount,
          savedTokens: 0,
          beforeTokens: 0,
          afterTokens: 0,
          durationMs: Number((performance.now() - t0).toFixed(2)),
        };
      }
    }
  }
  const deferredCount = Math.max(0, candidates.length - selected.length);
  const deferredHighValueCount = candidates.slice(selected.length).filter(
    (it) => it.toolClass === TOOL_CLASS.HIGH_SIGNAL || it.toolClass === TOOL_CLASS.PLAN_ARTIFACT
  ).length;

  let count = 0;
  let beforeTokens = 0;
  let afterTokens = 0;
  let appliedSupersededCount = 0;
  let appliedPlanArtifactCount = 0;
  const prunedSeqs = [];
  const prunedPathSet = new Set();

  for (const item of selected) {
    const { seq, ev, extracted, pruned } = item;
    let nextData;
    if (extracted.kind === "derived" || extracted.kind === "data-message") {
      const nextMsg = Object.freeze({ ...extracted.message, content: pruned.content });
      nextData = { ...(ev.data || {}), message: nextMsg };
    } else {
      nextData = { ...(ev.data || {}), content: pruned.content };
    }
    try {
      session.append("compaction/prune", {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: pruned.origTok,
      });
      session.append("tool/result", nextData, {
        surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      });
      count += 1;
      beforeTokens += pruned.origTok;
      afterTokens += pruned.afterTok;
      if (pruned.strategy === "superseded-execution") appliedSupersededCount += 1;
      if (pruned.strategy === "plan-outline") appliedPlanArtifactCount += 1;
      prunedSeqs.push(seq);
      const normFp = normalizeReReadPath(item.filePath);
      if (normFp) prunedPathSet.add(normFp);
    } catch {
      /* 单节点被宿主拒绝时 fail-soft 跳过，已提交节点仍合法一致 */
    }
  }

  const savedTokens = Math.max(0, beforeTokens - afterTokens);
  const utilityRange = selected.length
    ? [selected[0].utility, selected[selected.length - 1].utility]
    : null;
  const prunedPaths = [...prunedPathSet];
  return {
    pruned: count > 0,
    reason: count > 0 ? "applied" : "append-rejected",
    count,
    candidateCount: candidates.length,
    prunedSeqs,
    prunedPaths,
    beforeTokens,
    afterTokens,
    savedTokens,
    protectedPlanCount,
    supersededCount: appliedSupersededCount,
    planArtifactCount: appliedPlanArtifactCount,
    stoppedAtWaterline,
    waterlineTargetTokens: activeWaterlineTarget,
    remainingNoiseAfter: remainingNoise,
    deferredCount,
    deferredHighValueCount,
    utilityRange,
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
}

/**
 * v0.3：扫描活会话表面，识别满足步级卸载条件的已消费旧 tool/result 截图（严禁动 user/message 参考图）。
 */
export function selectOffloadableToolImages(session, cfg = DEFAULT_PRUNER_CONFIG) {
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  let nodes = [];
  try { nodes = Array.from((session && session.surface && session.surface.nodes) || []); } catch { nodes = []; }
  if (!nodes.length) {
    return { targets: [], candidateImageCount: 0, reclaimableVisionTokens: 0, totalActiveToolImages: 0, shouldOffload: false, reason: "empty-surface" };
  }
  const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
  const deriveMessage = (session && typeof session.deriveEventMessage === "function")
    ? (ev) => session.deriveEventMessage(ev)
    : null;
  return selectOffloadableToolImagesFromEvents(nodes, eventAt, { config: c, deriveMessage });
}

/**
 * v0.3：复用 DSH 原生 `image/offload` 投影协议批量卸载旧工具截图像素（零消息重写、原图永久留存附件库）。
 */
export function offloadConsumedToolImages(session, cfg = DEFAULT_PRUNER_CONFIG) {
  const t0 = performance.now();
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  if (!c.imageOffloadEnabled) {
    return { offloaded: false, reason: "disabled", imageCount: 0, targetCount: 0, savedTokens: 0, seqs: [], durationMs: 0 };
  }
  if (!session || typeof session.append !== "function") {
    return { offloaded: false, reason: "no-session-append", imageCount: 0, targetCount: 0, savedTokens: 0, seqs: [], durationMs: 0 };
  }
  const sel = selectOffloadableToolImages(session, c);
  if (!sel.shouldOffload || !sel.targets.length) {
    return {
      offloaded: false,
      reason: sel.reason || "below-batch-threshold",
      imageCount: 0,
      targetCount: 0,
      candidateImageCount: sel.candidateImageCount,
      reclaimableVisionTokens: sel.reclaimableVisionTokens,
      savedTokens: 0,
      seqs: [],
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
  const payloadTargets = sel.targets.map((t) => ({ seq: t.seq, imageIndexes: t.imageIndexes }));
  try {
    session.append("image/offload", { targets: payloadTargets });
  } catch {
    return {
      offloaded: false,
      reason: "append-rejected",
      imageCount: 0,
      targetCount: 0,
      savedTokens: 0,
      seqs: [],
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
  return {
    offloaded: true,
    reason: "applied",
    imageCount: sel.candidateImageCount,
    targetCount: payloadTargets.length,
    savedTokens: sel.reclaimableVisionTokens,
    seqs: payloadTargets.map((t) => t.seq),
    targets: payloadTargets,
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
}

/**
 * 创建轮内工具结果瘦身与多模态截图步级卸载中间件（挂在 agent/pre-step { global: true }，零 LLM 成本，<2ms）。
 */
export function createIntraTurnPruner(opts) {
  const {
    bridgeDir,
    store = null,
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    sessionFileFn = defaultSessionFile,
    isDistillActiveFn = null,
    now = () => Date.now(),
    log = () => {},
  } = opts || {};

  const lastPruneAtBySid = new Map();
  const lastImgOffloadAtBySid = new Map();
  const recentPrunesBySid = new Map();

  async function middleware(payload, next) {
    try {
      const cfg = readPrunerConfig(bridgeDir);
      if (!cfg.enabled && !cfg.imageOffloadEnabled) return next();
      const step = Number(payload && payload.step);
      const session = payload && payload.agent && payload.agent.session;
      const sid = String((session && (session.id || session.sessionId)) || "");
      if (!Number.isFinite(step) || step < cfg.minStep) {
        // 新轮起始（step < minStep）自动清理上轮遗留的 Re-read 追踪项，避免跨轮 step 归零后误判
        if (sid && Number.isFinite(step) && recentPrunesBySid.has(sid)) {
          const prev = recentPrunesBySid.get(sid);
          const kept = prev.filter((e) => e && Number.isFinite(e.pruneStep) && step >= e.pruneStep && (step - e.pruneStep) <= 3);
          if (kept.length > 0) recentPrunesBySid.set(sid, kept);
          else recentPrunesBySid.delete(sid);
        }
        return next();
      }
      if (gateStateFn(bridgeDir) !== "on") return next();
      if (!sid || isInternalSystemSession(session)) return next();
      // v0.5 闭环误杀检测：检查过去 3 步内被瘦身的文件路径是否在本步前被模型重新读取（Re-read Miss）
      const tracked = recentPrunesBySid.get(sid);
      if (tracked && tracked.length > 0) {
        const det = detectReReadMisses(session, tracked, step, 3);
        if (det.remaining.length > 0) recentPrunesBySid.set(sid, det.remaining);
        else recentPrunesBySid.delete(sid);
        if (det.hits.length > 0 && store && typeof store.recordReReadMiss === "function") {
          for (const h of det.hits) {
            try { store.recordReReadMiss(h.checkpointId, 1); } catch { /* ignore */ }
          }
          log(`intra-turn-prune: re-read miss detected sid=${sid.slice(0, 12)} count=${det.hits.length} paths=${det.hits.map((h) => h.path).join(",")}`);
        }
      }
      // Iter 5 串扰防护：若本会话正处于异步蒸馏/换页在途窗口，避让本步以免改写 shadow.shadowedSeqs 触发 surface-changed
      if (typeof isDistillActiveFn === "function" && isDistillActiveFn(sid)) return next();

      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return next();
      }

      const tNow = now();
      const lastAt = lastPruneAtBySid.get(sid) || 0;
      // 采集活会话实测 KV 命中率（取近 6 步峰值防单步大日志/刚换页瞬时低读率误判）与压力占用
      let liveCacheHitRatio = null;
      let livePressureRatio = null;
      let liveContextWindow = 0;
      try {
        const surfNodes = Array.from((session && session.surface && session.surface.nodes) || []);
        if (surfNodes.length > 0) {
          const evAtSurf = (s) => { try { return session.eventAt(s); } catch { return undefined; } };
          const usage = measureSurfaceUsage(surfNodes, evAtSurf);
          if (usage && usage.found) {
            liveCacheHitRatio = (usage.recentPeakCacheHitRatio !== null && usage.cacheHitRatio !== null)
              ? Math.max(usage.cacheHitRatio, usage.recentPeakCacheHitRatio)
              : (usage.cacheHitRatio ?? usage.recentPeakCacheHitRatio);
            liveContextWindow = Number((payload && payload.agent && payload.agent.contextWindow)
              || (session && session.contextWindow)
              || (session && session.header && session.header.contextWindow)
              || 0);
            if (liveContextWindow > 0 && usage.totalTokens > 0) {
              livePressureRatio = usage.totalTokens / liveContextWindow;
            }
          }
        }
      } catch { /* fail-soft */ }

      let prunedThisStep = false;
      if (cfg.enabled && !(cfg.minIntervalMs > 0 && lastAt > 0 && (tNow - lastAt) < cfg.minIntervalMs)) {
        const snrBefore = measureSessionSurfaceSnr(session);
        const effPruneCfg = {
          ...cfg,
          ...(liveCacheHitRatio !== null ? { cacheHitRatio: liveCacheHitRatio } : {}),
          ...(livePressureRatio !== null ? { pressureRatio: livePressureRatio } : {}),
          ...(liveContextWindow > 0 ? { contextWindow: liveContextWindow } : {}),
        };
        const res = pruneConsumedToolResults(session, effPruneCfg);
        if (res.pruned) {
          prunedThisStep = true;
          const snrAfter = measureSessionSurfaceSnr(session);
          if (lastPruneAtBySid.size >= 512 && !lastPruneAtBySid.has(sid)) {
            const oldest = lastPruneAtBySid.keys().next().value;
            if (oldest !== undefined) lastPruneAtBySid.delete(oldest);
          }
          lastPruneAtBySid.set(sid, tNow);
          const ckId = "prune-" + tNow + "-" + Math.random().toString(36).slice(2, 6);
          if (Array.isArray(res.prunedPaths) && res.prunedPaths.length > 0) {
            let maxSeq = 0;
            try {
              const ns = Array.from((session.surface && session.surface.nodes) || []);
              if (ns.length) maxSeq = Math.max(...ns);
            } catch { /* ignore */ }
            if (recentPrunesBySid.size >= 128 && !recentPrunesBySid.has(sid)) {
              const oldestSid = recentPrunesBySid.keys().next().value;
              if (oldestSid !== undefined) recentPrunesBySid.delete(oldestSid);
            }
            const prevArr = recentPrunesBySid.get(sid) || [];
            prevArr.push({
              checkpointId: ckId,
              pruneStep: step,
              pruneMaxSeq: maxSeq,
              lastScannedSeq: maxSeq,
              remainingPaths: new Set(res.prunedPaths),
            });
            recentPrunesBySid.set(sid, prevArr.slice(-6));
          }
          if (store && typeof store.recordCheckpoint === "function") {
            try {
              const semParts = [];
              if (res.protectedPlanCount > 0) semParts.push(`keptPlan=${res.protectedPlanCount}`);
              if (res.planArtifactCount > 0) semParts.push(`outlined=${res.planArtifactCount}`);
              if (res.supersededCount > 0) semParts.push(`superseded=${res.supersededCount}`);
              if (res.stoppedAtWaterline) semParts.push(`waterline=${res.remainingNoiseAfter}/${res.waterlineTargetTokens}`);
              if (res.deferredHighValueCount > 0) semParts.push(`sparedHV=${res.deferredHighValueCount}`);
              const semSuffix = semParts.length ? `,${semParts.join(",")}` : "";
              const wsSuffix = semParts.length ? `（${semParts.join(" · ")}）` : "";
              store.recordCheckpoint({
                id: ckId,
                sessionId: sid,
                triggerSource: "intra-turn-prune",
                triggerBasis: `step=${step || "?"}:pruned=${res.count},saved=${res.savedTokens}${semSuffix}`,
                distillMode: "tool-prune",
                status: "applied",
                shadowStartSeq: res.prunedSeqs[0] ?? null,
                shadowEndSeq: res.prunedSeqs[res.prunedSeqs.length - 1] ?? null,
                shadowedCount: res.count,
                beforeTokens: res.beforeTokens,
                afterTokens: res.afterTokens,
                snrBefore,
                snrAfter,
                reReadTargets: res.prunedPaths,
                workingSet: `轮内批量瘦身 ${res.count} 条已消费工具输出（seq: ${res.prunedSeqs.slice(0, 12).join(", ")}${res.prunedSeqs.length > 12 ? "…" : ""}），净释放 ${res.savedTokens} tok${wsSuffix}`,
                durationMs: Math.round(res.durationMs),
              });
            } catch { /* 留痕失败不阻断 */ }
          }
          log(`intra-turn-prune: sid=${sid.slice(0, 12)} pruned=${res.count} saved=${res.savedTokens} tok (${res.durationMs}ms)`);
        }
      }

      // v0.3/v0.5：轮内已消费旧工具截图批量像素卸载（复用 DSH 原生 image/offload；热缓存低水位下优先搭车本步 Prune 或高图量再动前缀）
      const lastImgAt = lastImgOffloadAtBySid.get(sid) || 0;
      const warmImgWait = cfg.kvGateEnabled !== false
        && !prunedThisStep
        && liveCacheHitRatio !== null
        && liveCacheHitRatio >= KV_WARM_HIT_THRESHOLD
        && (livePressureRatio === null || livePressureRatio < cfg.kvPressureBypassRatio);
      if (cfg.imageOffloadEnabled && !(cfg.minIntervalMs > 0 && lastImgAt > 0 && (tNow - lastImgAt) < cfg.minIntervalMs)) {
        const imgCfg = warmImgWait
          ? { ...cfg, imageOffloadMinCount: Math.max(cfg.imageOffloadMinCount, 4), imageOffloadMinTokens: Math.max(cfg.imageOffloadMinTokens * 2, 6000) }
          : cfg;
        const imgRes = offloadConsumedToolImages(session, imgCfg);
        if (imgRes.offloaded) {
          if (lastImgOffloadAtBySid.size >= 512 && !lastImgOffloadAtBySid.has(sid)) {
            const oldest = lastImgOffloadAtBySid.keys().next().value;
            if (oldest !== undefined) lastImgOffloadAtBySid.delete(oldest);
          }
          lastImgOffloadAtBySid.set(sid, tNow);
          if (store && typeof store.recordCheckpoint === "function") {
            try {
              store.recordCheckpoint({
                id: "imgoff-" + tNow + "-" + Math.random().toString(36).slice(2, 6),
                sessionId: sid,
                triggerSource: "image-offload",
                triggerBasis: `step=${step || "?"}:imgs=${imgRes.imageCount},saved=${imgRes.savedTokens}`,
                distillMode: "image-offload",
                status: "applied",
                shadowStartSeq: imgRes.seqs[0] ?? null,
                shadowEndSeq: imgRes.seqs[imgRes.seqs.length - 1] ?? null,
                shadowedCount: imgRes.imageCount,
                beforeTokens: imgRes.savedTokens + imgRes.imageCount * 24,
                afterTokens: imgRes.imageCount * 24,
                workingSet: `轮内像素卸载 ${imgRes.imageCount} 张已消费旧工具截图（seq: ${imgRes.seqs.slice(0, 12).join(", ")}${imgRes.seqs.length > 12 ? "…" : ""}），净释放 ~${imgRes.savedTokens} vision tok（原图保留在附件库）`,
                durationMs: Math.round(imgRes.durationMs),
              });
            } catch { /* 留痕失败不阻断 */ }
          }
          log(`image-offload: sid=${sid.slice(0, 12)} imgs=${imgRes.imageCount} saved=${imgRes.savedTokens} tok (${imgRes.durationMs}ms)`);
        }
      }
    } catch { /* fail-soft：绝不阻断出站 */ }
    return next();
  }

  return { middleware };
}

export default {
  CL_PRUNE_MARKER_PREFIX,
  TOOL_CLASS,
  PRUNER_SEMANTIC_WEIGHTS,
  DEFAULT_PRUNER_CONFIG,
  computeCandidateUtility,
  readPrunerConfig,
  writePrunerConfig,
  classifyToolResult,
  pruneSupersededExecutionContent,
  summarizePlanArtifactContent,
  normalizeReReadPath,
  detectReReadMisses,
  pruneToolContent,
  selectPrunableToolResults,
  pruneConsumedToolResults,
  selectOffloadableToolImages,
  offloadConsumedToolImages,
  createIntraTurnPruner,
};
