/**
 * Resido 换页编排器：onSessionEvent 观测 + 跨轮 SNR/turns 触发 + B 路改写与单轮分段换页装配。
 * 子模块：distill_rewrite.js / distill_pipeline.js / distill_predistill.js / distill_adopt.js。
 */
import fs from "node:fs";
import path from "node:path";
import {
  applyContextRefresh, selectShadowSpan, selectSubTurnShadowSpan, makeCompactionId,
  isCheckpointEvent, isInternalSystemSession, eventDelta, DISTILL_PROVIDER,
} from "./compact.js";
import { gateState, sessionGateCheck } from "../core/tools.js";
import { resolveDataRoot, auditLogPath, resolveDshHome } from "../core/paths.js";
import {
  atomicWriteFileSync, boundMap, boundSet, readCachedText, readConfigSection,
  readSectionMtimeNs, statMtimeNs,
} from "@resido/core/config";
import {
  effectiveLlmDistillSwitch, readLlmDistillConfig, distillWithLlm,
  LLM_DISTILL_TAG, OFFICIAL_PRESERVED_TAG,
} from "./llm_distill.js";
import { openStore } from "./store.js";
import { readMustKeep, readRecentSettledTasks } from "./mustkeep.js";
import { renderWorkingSet, buildFallbackWorkingSet, prependDeterministicGuards } from "./workset.js";
import { reduceExecutionState, ensureExecutionStateMaterialized, normalizeToolClassOverrides } from "./execution.js";
import { readPrunerConfig } from "@resido/core/pruner";
import {
  readTriggerConfig, writeTriggerConfig, evaluateSnrTrigger, evaluateSubTurnTrigger,
  measureSpanSnr, computeWindowElasticScale, measureSurfaceUsage, resolveEffectiveCacheHitRatio,
} from "./snr.js";
import { estimateTokens as _estimateTokens } from "./tokens.js";
import { rollbackZstdSessionToCompaction, restoreFromTailBackup } from "./zstd_rollback.js";
import {
  DEFAULT_STORAGE_CONFIG, readStorageConfig, writeStorageConfig, isZstdFile, maybeRotateAuditLog,
  snapMinIntervalSec, SNAP_MIN_INTERVAL_ENV, LEGACY_SNAP_MIN_INTERVAL_ENV, snapBeforeMode,
  lastSnapshotTs, inspectSnapshotsUsage, pruneSnapshotsNative, maybeAutoPrune,
  prepareFoldRollbackBackup, snapshotSession, readCompactions,
} from "./distill_storage.js";
import { createDistillRewriter } from "./distill_rewrite.js";
import { createDistillPipeline } from "./distill_pipeline.js";
import { createPreDistiller, resolveSessionModel, recordKvDeferThrottled } from "./distill_predistill.js";
import { createAdoptAndRollback } from "./distill_adopt.js";

import { createCompatPressureFn } from "./dsh_token_meter.js";
export {
  readTriggerConfig, writeTriggerConfig, evaluateSnrTrigger, evaluateSubTurnTrigger,
  measureSpanSnr, restoreFromTailBackup, DEFAULT_STORAGE_CONFIG, readStorageConfig,
  writeStorageConfig, isZstdFile, maybeRotateAuditLog, snapMinIntervalSec,
  SNAP_MIN_INTERVAL_ENV, LEGACY_SNAP_MIN_INTERVAL_ENV, snapBeforeMode,
  inspectSnapshotsUsage, pruneSnapshotsNative, maybeAutoPrune, readCompactions,
};

/** 显式检查 distill_switch / settings.json.trigger.enabled 是否被手动置为 off（较新 mtime 优先）。 */
function isDistillSwitchExplicitlyOff(bridgeDir) {
  const swPath = path.join(resolveDataRoot(bridgeDir), "distill_switch");
  const swMtime = statMtimeNs(swPath);
  const secMtime = readSectionMtimeNs(bridgeDir, "trigger");
  const parseSw = () => {
    const raw = readCachedText(swPath);
    if (raw == null) return false;
    const v = raw.trim().toLowerCase();
    return v === "off" || v === "0" || v === "false";
  };
  if (swMtime > 0n && (secMtime === 0n || swMtime > secMtime)) return parseSw();
  if (secMtime > 0n) {
    const sec = readConfigSection(bridgeDir, "trigger", []);
    if (sec.raw && typeof sec.raw === "object" && typeof sec.raw.enabled === "boolean") {
      return sec.raw.enabled === false;
    }
  }
  return swMtime > 0n ? parseSw() : false;
}

function isExecutionPlanProtectEnabled(bridgeDir, config) {
  if (config && config.executionPlanProtect === false) return false;
  try {
    const pCfg = readPrunerConfig(bridgeDir);
    if (pCfg && pCfg.executionPlanProtect === false) return false;
  } catch { /* 默认开启 */ }
  return true;
}

function readToolClassOverrides(bridgeDir) {
  try {
    const pCfg = readPrunerConfig(bridgeDir);
    const ov = normalizeToolClassOverrides(pCfg && pCfg.toolClassOverrides);
    return Object.keys(ov).length ? ov : null;
  } catch {
    return null;
  }
}

const KEEP_RECENT_TURNS = 2;
const COOLDOWN_MS = 2000;
export const DISTILL_VER = "v133";

/** 粗略 token 估算（审计口径标注 estimated；与 cl.py tokenize 不混用）。 */
export function estimateTokens(text) {
  return _estimateTokens(text, { minOne: true });
}

/** 自证文件：data/distill_status.json（订阅挂没挂上/开关值/候选计数一眼可判）。 */
export function writeStatus(bridgeDir, patch) {
  try {
    const p = path.join(resolveDataRoot(bridgeDir), "distill_status.json");
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(p, "utf8")); } catch { /* 首次 */ }
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    atomicWriteFileSync(p, JSON.stringify(next, null, 1));
    return next;
  } catch { return null; }
}

/** 有效 B 路开关：在真实存在的 distill_switch 与 settings.json.trigger.enabled 间按 mtimeNs 取最新，兜底 config.distillCheckpoint。 */
function resolveDistillSwitch(bridgeDir, config) {
  const swPath = path.join(resolveDataRoot(bridgeDir), "distill_switch");
  const swMtime = statMtimeNs(swPath);
  const secMtime = readSectionMtimeNs(bridgeDir, "trigger");
  let swVal = null;
  if (swMtime > 0n) {
    const raw = readCachedText(swPath);
    if (raw != null) {
      const v = raw.trim().toLowerCase();
      if (v === "on") swVal = true;
      else if (v === "off") swVal = false;
    }
  }
  if (swVal !== null && (secMtime === 0n || swMtime > secMtime)) {
    return { enabled: swVal, source: "file:" + (swVal ? "on" : "off") };
  }
  if (secMtime > 0n) {
    const sec = readConfigSection(bridgeDir, "trigger", []);
    if (sec.raw && typeof sec.raw === "object" && typeof sec.raw.enabled === "boolean") {
      return { enabled: sec.raw.enabled, source: "settings:" + (sec.raw.enabled ? "on" : "off") };
    }
  }
  if (swVal !== null) {
    return { enabled: swVal, source: "file:" + (swVal ? "on" : "off") };
  }
  const fb = !!config?.distillCheckpoint;
  return { enabled: fb, source: fb ? "config:on" : "config:off" };
}

export function effectiveSwitch(bridgeDir, config) {
  return resolveDistillSwitch(bridgeDir, config).enabled;
}

/** 会话 id → 会话文件路径（<DSH_HOME>/sessions/<ws>/<id>/session.v4.jsonl.zstd）；找不到=null。
 * 进程内正/负命中缓存（按 DSH_HOME 隔离键；正命中封顶 512，负命中 TTL 3s 封顶 256）。 */
const _sessionFileCache = new Map();
const _sessionFileNegCache = new Map();
const SESSION_FILE_NEG_TTL_MS = 3000;
export function defaultSessionFile(id) {
  const key = String(id || "");
  if (!key) return null;
  const dshHome = resolveDshHome();
  const cacheKey = `${dshHome}::${key}`;
  const hit = _sessionFileCache.get(cacheKey);
  if (hit) {
    try {
      if (fs.existsSync(hit)) return hit;
    } catch { /* 失效重扫 */ }
    _sessionFileCache.delete(cacheKey);
  }
  const negAt = _sessionFileNegCache.get(cacheKey);
  if (negAt && (Date.now() - negAt) < SESSION_FILE_NEG_TTL_MS) {
    return null;
  }
  const root = path.join(dshHome, "sessions");
  const bare = key.replace(/^session-/, "");
  try {
    for (const d of fs.readdirSync(root)) {
      for (const cand of [key, "session-" + bare, bare]) {
        if (!cand) continue;
        const p = path.join(root, d, cand, "session.v4.jsonl.zstd");
        if (fs.existsSync(p)) {
          _sessionFileNegCache.delete(cacheKey);
          if (_sessionFileCache.size >= 512) {
            const oldest = _sessionFileCache.keys().next().value;
            if (oldest !== undefined) _sessionFileCache.delete(oldest);
          }
          _sessionFileCache.set(cacheKey, p);
          return p;
        }
      }
    }
  } catch { /* 视为不存在 */ }
  if (_sessionFileNegCache.size >= 256) {
    const oldest = _sessionFileNegCache.keys().next().value;
    if (oldest !== undefined) _sessionFileNegCache.delete(oldest);
  }
  _sessionFileNegCache.set(cacheKey, Date.now());
  return null;
}

/** 宿主以 user 角色注入的系统文本标记（与 gate.js WI-189 同口径）。 */
const INJECTED_USER_MARKS = ["<system-reminder>", "<available_skills>", "[MNEMON]",
  "MNEMON RUNTIME MEMORY SNAPSHOT", "Time sampled while preparing turn"];

/** 真实用户输入事件判定：有 source.kind 时仅 kind==="user" 算真实轮起点；
 * 老会话/测试桩无 source.kind 时排除宿主注入标记，避免系统重注入误推 cadence 轮计数。 */
function isRealUserTurnEvent(event) {
  if (!event || event.type !== "user/message") return false;
  const d = event.data || {};
  const kind = String((d.source && d.source.kind) || "");
  if (kind) return kind === "user";
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  const txt = Array.isArray(c) ? c.map((b) => (b && b.text) || "").join("") : String(c || "");
  return !INJECTED_USER_MARKS.some((m) => txt.includes(m));
}

function sessionIdOf(session) {
  return String((session && (session.id || session.sessionId)) || "");
}

export function parseCheckpointJson(out) {
  const lines = String(out || "").trim().split("\n").filter(Boolean);
  return JSON.parse(lines[lines.length - 1] || "null");
}

/** 开关来源标注（自证用）：distill_switch / settings.json.trigger.enabled > config.distillCheckpoint。 */
function readSwitchSource(bridgeDir, config) {
  return resolveDistillSwitch(bridgeDir, config).source;
}

/** 官方 compaction/summary 原文快照（checkpoint 邻近反查，供归因；长列表截断）。 */
function findOfficialSummary(eventAt, cpSeq, compactionId) {
  if (cpSeq === null || !Number.isFinite(cpSeq)) return null;
  for (let s = cpSeq - 1; s >= cpSeq - 6 && s >= 0; s--) {
    const e = eventAt(s);
    if (e && e.type === "compaction/summary" && (!compactionId
        || (e.data && e.data.compactionId === compactionId))) {
      const d = e.data || {};
      const seqs = Array.isArray(d.shadowedSeqs) ? d.shadowedSeqs : [];
      return { seq: s, shadowedRange: d.shadowedRange || null,
               shadowedSeqsCount: seqs.length,
               shadowedSeqsHead: seqs.slice(0, 20),
               shadowedTokenCount: d.shadowedTokenCount ?? null };
    }
  }
  return null;
}

/** 官方 compaction/start 反查（触发源判定依据：sourceCommandId 有=手动 /compact，无=auto 压力）。 */
function findCompactionStart(eventAt, cpSeq, compactionId) {
  if (cpSeq === null || !Number.isFinite(cpSeq)) return null;
  for (let s = cpSeq - 1; s >= cpSeq - 8 && s >= 0; s--) {
    const e = eventAt(s);
    if (e && e.type === "compaction/start" && (!compactionId
        || (e.data && e.data.compactionId === compactionId))) {
      return { seq: s, sourceCommandId: (e.data && e.data.sourceCommandId) ?? null };
    }
  }
  return null;
}

/** 统一上下文窗口上限解析（P0-4）：严禁把单次最大输出 maxTokens 错当上下文窗口。
 *  优先级：tokenMeter.contextWindow → session.requestContext().contextWindow → requestHeader().config.contextWindow → null。 */
export function resolveContextWindow(session, pressureFn) {
  if (typeof pressureFn === "function") {
    try {
      const p = pressureFn(session) || {};
      if (Number(p.contextWindow) > 0) {
        return { contextWindow: Number(p.contextWindow), source: "tokenMeter" };
      }
    } catch { /* ignore */ }
  }
  try {
    const rc = session && typeof session.requestContext === "function" ? session.requestContext() : null;
    if (rc && Number(rc.contextWindow) > 0) {
      return { contextWindow: Number(rc.contextWindow), source: "requestContext.contextWindow" };
    }
  } catch { /* ignore */ }
  try {
    const hdr = session && typeof session.requestHeader === "function" ? session.requestHeader() : null;
    const cfg = hdr && hdr.config;
    if (cfg && Number(cfg.contextWindow) > 0) {
      return { contextWindow: Number(cfg.contextWindow), source: "requestHeader.contextWindow" };
    }
  } catch { /* ignore */ }
  return { contextWindow: null, source: "unavailable" };
}

/** 触发源判定 + 压力快照（WI-138 + P0-2/P0-4 统一口径；屏蔽宿主断网失败回传 pressureTokens=0 污染）。 */
export function collectSnapshot(session, event, official, pressureFn) {
  const cpSeq = Number.isFinite(event && event.seq) ? Number(event.seq) : null;
  const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
  const start = official ? findCompactionStart(eventAt, cpSeq, official.compactionId) : null;
  const triggerSource = !start ? "unknown" : (start.sourceCommandId ? "manual" : "auto");
  const triggerBasis = !start ? "compaction/start 未找到"
    : "compaction/start.sourceCommandId=" + (start.sourceCommandId || "absent");
  let surfaceNodes = null, surfaceTurns = null, nodesArr = [];
  try {
    nodesArr = Array.from((session.surface && session.surface.nodes) || []);
    surfaceNodes = nodesArr.length;
    surfaceTurns = nodesArr.filter((n) => {
      const e = eventAt(n);
      return e && e.type === "user/message" && !isCheckpointEvent(e);
    }).length;
  } catch { /* 表面不可读 */ }
  // 压力口径三级兜底链（v0.5 Iter 2：tokenMeter → assistant/message.data.usage 厂商精确计量 → 表面估算）
  let pressureTokens = null, contextWindow = null, basis = "unavailable", note = null;
  const usageSnap = nodesArr.length > 0 ? measureSurfaceUsage(nodesArr, eventAt) : { found: false };
  const cacheHitRatio = resolveEffectiveCacheHitRatio(usageSnap);
  const cacheReadTokens = usageSnap.found ? usageSnap.cacheReadTokens : null;
  if (typeof pressureFn === "function") {
    try {
      const p = pressureFn(session) || {};
      const tmPressure = Number(p.pressureTokens);
      const tmWindow = Number(p.contextWindow);
      if (tmPressure > 0 || tmWindow > 0) {
        contextWindow = tmWindow > 0 ? tmWindow : null;
        if (tmPressure > 0) {
          pressureTokens = tmPressure;
          basis = p.basis === "tokenMeter-measure" ? "tokenMeter-measure" : "tokenMeter";
        } else if (usageSnap.found && usageSnap.totalTokens > 0) {
          pressureTokens = usageSnap.totalTokens;
          basis = "session-usage";
          note = `tokenMeter.pressureTokens<=0，已切用厂商精确 usage (${usageSnap.promptTokens}+${usageSnap.deltaTokens}增量)`;
        } else if (nodesArr.length > 0) {
          // 宿主 dsh-token-meter 在 LLM 断网失败（assistant/attempt 全零 usage）时会短暂将 pressureTokens 置 0；
          // 与 v2_api.js 对齐：拒绝采信 0，自动回退表面节点估算并保留 tokenMeter.contextWindow。
          pressureTokens = shadowPriceTokens(eventAt, nodesArr);
          basis = "tokenMeter-surface-fallback";
          note = "tokenMeter.pressureTokens<=0（如 LLM 断网失败清零），已回退表面节点估算值并保留 tokenMeter.contextWindow";
        } else {
          pressureTokens = 0;
          basis = "tokenMeter";
        }
      }
    } catch { /* tokenMeter 异常 → 走兜底 */ }
  }
  if (basis === "unavailable") {
    const win = resolveContextWindow(session, null);
    contextWindow = win.contextWindow;
    if (usageSnap.found && usageSnap.totalTokens > 0) {
      pressureTokens = usageSnap.totalTokens;
      basis = "session-usage";
      const hitStr = cacheHitRatio !== null ? ` · cacheHit=${Math.round(cacheHitRatio * 100)}%` : "";
      note = `厂商精确 usage (${usageSnap.promptTokens}+${usageSnap.deltaTokens}增量${hitStr})；contextWindow=${contextWindow !== null ? win.source : "unavailable"}`;
    } else {
      if (nodesArr.length > 0) {
        pressureTokens = shadowPriceTokens(eventAt, nodesArr);   // 表面节点全量准确 token 估算
      }
      basis = contextWindow !== null ? win.source : "estimated-surface";
      note = "ctx.tokenMeter 不可达；pressureTokens="
        + (pressureTokens !== null ? "表面节点估算值" : "不可得（表面为空）")
        + "；contextWindow=" + (contextWindow !== null ? win.source
          : "不可得（会话无 contextWindow 容量字段，仅走绝对体量兜底）");
    }
  }
  if (contextWindow === null) {
    const win = resolveContextWindow(session, null);
    if (win.contextWindow !== null) contextWindow = win.contextWindow;
  }
  const pressure = {
    surfaceNodes, surfaceTurns, pressureTokens, contextWindow,
    cacheHitRatio, cacheReadTokens,
    capacityBasis: basis, capacityNote: note,
  };
  return { triggerSource, triggerBasis, pressure };
}

/** 被阴影内容的准确 token 价（P0-2：与 snr.js measureSpanSnr 同源，覆盖 assistant/message 与 tool/result）。 */
export function shadowPriceTokens(eventAt, shadowedSeqs) {
  return measureSpanSnr(shadowedSeqs, eventAt).totalFoldTokens;
}

/** 可见性水印（WI-139）：工作集 checkpoint 正文首行元信息（<compacted-summary> 框架内）。
 * 例：〔ContextLedger 换页 · 37,736→1,982 tok · ⏱cadence · 14:50 · cl-xxxx〕 */
export function watermarkLine(opts) {
  const { triggerSource, beforeTokens, afterTokens, compactionId, ts = new Date(), tag = "" } = opts || {};
  const icon = (triggerSource === "manual" || triggerSource === "panel") ? "👆"
    : triggerSource === "snr-degraded" ? "📉"
    : triggerSource === "snr-coldstart" ? "🚀"
    : triggerSource === "capacity-ceiling" ? "🧱"
    : triggerSource === "cadence" ? "⏱"
    : triggerSource === "gate" ? "🛡"
    : triggerSource === "auto" ? "⚙" : "❔";
  const label = triggerSource === "manual" ? "manual"
    : triggerSource === "panel" ? "panel"
    : triggerSource === "snr-degraded" ? "snr"
    : triggerSource === "snr-coldstart" ? "coldstart"
    : triggerSource === "capacity-ceiling" ? "ceiling"
    : triggerSource === "cadence" ? "cadence"
    : triggerSource === "gate" ? "gate"
    : triggerSource === "auto" ? "auto" : "unknown";
  const fmt = (n) => Number(n || 0).toLocaleString("en-US");
  const hhmm = (() => {
    try { return new Date(ts).toTimeString().slice(0, 5); } catch { return "--:--"; }
  })();
  const extra = tag ? " · " + tag : "";
  return "〔ContextLedger 换页 · " + fmt(beforeTokens) + "→" + fmt(afterTokens)
    + " tok · " + icon + label + extra + " · " + hhmm + " · " + (compactionId || "-") + "〕";
}

/** 节奏换页配置：经 @resido/core/config 读取 settings.json[trigger]（兼容 cadence.json / trigger.json）。 */
export function readCadenceConfig(bridgeDir) {
  const t = readTriggerConfig(bridgeDir, { defaultMode: "turns" });
  return {
    enabled: t.enabled !== false,
    turns: Number.isInteger(t.turns) && t.turns > 0 ? t.turns : 6,
  };
}

/** 创建 B 路改写器。opts 全部可注入（测试桩），缺省=真实实现。 */
export function createDistiller(opts) {
  const {
    bridgeDir,
    config = {},
    gateStateFn = gateState,
    sessionGateFn = sessionGateCheck,
    defer = (fn) => setTimeout(fn, 0),
    sessionFileFn = defaultSessionFile,
    pressureFn: _rawPressureFn = null,
    tokenMeterPort = null,
    llm = null,                   // DSH ctx.llm，供主动换页与预蒸馏做结构化 LLM 蒸馏
    llmDistillFn = null,          // 测试可注入替身（缺省走 llm_distill.distillWithLlm）
    store = null,                 // v2 SQLite 存储实例（唯一生产引擎，零 Python 子进程）
    mustKeepFn = null,            // 测试可注入替身（缺省走 lib/mustkeep.readMustKeep）
    resolveSessionCwd = null,     // 链式反查会话 cwd（供 mustkeep.js 严格隔离同/异项目未结项）
    beforeFoldFlushFn = null,     // 换页提交前回调（供 index.js 触发 gate.flush 消除换页前步数时间戳漂移）
    auditFn = null,
    log = () => {},
  } = opts || {};
  const pressureFn = _rawPressureFn || (tokenMeterPort?.isAvailable?.() ? createCompatPressureFn(tokenMeterPort) : null);

  let _lazyStore = null;
  const isV2Mode = () => true;
  const getV2Store = () => {
    if (store) return store;
    if (!_lazyStore) _lazyStore = openStore(bridgeDir);
    return _lazyStore;
  };

  const mine = new Set();        // 本机制产出的 compactionId（防递归）
  const lastRun = new Map();     // 会话 → 上次处理时刻（冷却）
  const inflight = new Set();    // 在途改写（drain() 供测试/收尾等待）
  const counters = { candidates: 0, lastCandidateTs: null, lastDecision: null };
  const turnCounts = new Map();   // 会话 → 节奏轮计数（turns 兼容模式）
  const inComp = new Map();       // compaction/start→end 进行中的会话 sid → startTs（带 180s TTL 防官方异常永久死锁）
  const IN_COMP_TTL_MS = 180 * 1000;
  const isInComp = (sid) => {
    const ts = inComp.get(sid);
    if (!ts) return false;
    if ((Date.now() - ts) > IN_COMP_TTL_MS) {
      inComp.delete(sid);
      return false;
    }
    return true;
  };
  const activeSessions = new Set(); // 同会话在途换页互斥锁（防 25s LLM 蒸馏窗口内与 B 路/G2/pruner 撞车）
  const preDistillCache = new Map();       // Iter 6：跨轮后台预蒸馏缓存 sid → { startSeq, endSeq, seqCount, memVersion, dr, createdAt }
  const preDistillInflight = new Map();    // Iter 6：跨轮在途后台预蒸馏合并 sid → { startSeq, endSeq, seqCount, promise }
  const subTurnPreCache = new Map();       // v0.5 Iter 1：超长单轮 sub-turn 精确前缀预蒸馏缓存
  const subTurnPreInflight = new Map();    // v0.5 Iter 1：超长单轮 sub-turn 在途预蒸馏合并
  const lastSubTurnAtBySid = new Map();    // Iter 6：同会话单轮分段换页冷却时间戳
  const lastFoldAtBySid = new Map();       // Wave A：任意换页提交时间戳（供 pruner 联动冷却，消除换页后 2s 二次劈砍共振）
  const adoptedSessions = new Set();       // Iter 8：已完成/在途只读建基的既有会话（防重复触发）
  const freshSessions = new Set();         // 本进程内从早期轮次（<=2 轮且无官方摘要）自然起跑的全新会话，豁免 day0-adopt 防误触发与记忆污染
  const PRE_DISTILL_TTL_MS = 30 * 60 * 1000;
  const SUBTURN_PRE_TTL_MS = 5 * 60 * 1000;
  let _refreshPipelineRef = null;
  let _noteRollingRefreshRef = null;
  const getRefreshPipeline = () => _refreshPipelineRef;

  const { spanMatchesPre, matchSubTurnPre, maybePreDistill, maybeSubTurnPreDistill, maybeSubTurnRefresh } = createPreDistiller({
    bridgeDir, config, gateStateFn, sessionGateFn, sessionFileFn, pressureFn,
    llm, llmDistillFn, isV2Mode, getV2Store, isDistillSwitchExplicitlyOff,
    isInComp, activeSessions, inflight, preDistillCache, preDistillInflight,
    subTurnPreCache, subTurnPreInflight, lastSubTurnAtBySid,
    PRE_DISTILL_TTL_MS, SUBTURN_PRE_TTL_MS,
    sessionIdOf, collectSnapshot, isExecutionPlanProtectEnabled, readToolClassOverrides,
    writeStatus, getRefreshPipeline, onSubTurnRollingRefresh: () => _noteRollingRefreshRef?.(), log,
  });

  // 节奏自证（WI-150 断点定位）：双信号计数——轮起点(user/message)已实证送达；
  // turn/end 在真实环境未观测送达订阅面（零痕迹），仅计数观察不驱动触发。
  const cadenceSelf = { turnSignal: "user-message-turn-start",
                        turnEndSeen: 0, userTurnSeen: 0, lastTriggerTs: null };

  function cadenceState() {
    return {
      subscribed: "session/event(global)", turnSignal: cadenceSelf.turnSignal,
      turnCount: turnCounts.size ? [...turnCounts.values()] : [0],
      turnEndSeen: cadenceSelf.turnEndSeen, userTurnSeen: cadenceSelf.userTurnSeen,
      lastTriggerTs: cadenceSelf.lastTriggerTs,
      config: readCadenceConfig(bridgeDir),
    };
  }

  function audit(entry) {
    try {
      (auditFn || ((e) => {
        const p = auditLogPath(bridgeDir);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.appendFileSync(p, JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n");
        maybeRotateAuditLog(bridgeDir);
      }))({ action: "distill-checkpoint", ...entry });
    } catch { /* 审计失败不影响主流程（官方产出已保留） */ }
  }


  const { rewrite } = createDistillRewriter({
    bridgeDir, config, gateStateFn, sessionGateFn, sessionFileFn, sessionIdOf,
    mustKeepFn, resolveSessionCwd, beforeFoldFlushFn, isV2Mode, getV2Store,
    activeSessions, lastFoldAtBySid, mine, writeStatus, findOfficialSummary, shadowPriceTokens,
    isExecutionPlanProtectEnabled, readToolClassOverrides, estimateTokens,
    watermarkLine, audit, log,
  });

  function scheduleDeferred(taskFn) {
    let done;
    const p = new Promise((resolve) => { done = resolve; });
    inflight.add(p);
    p.finally(() => inflight.delete(p));
    defer(() => {
      Promise.resolve()
        .then(taskFn)
        .catch(() => {})
        .finally(() => done());
    });
    return p;
  }

  /** Iter 6：助手答复完成（无未决 tool-call）后，利用用户阅读空窗在后台只读预蒸馏下一轮的可折叠区间，
   *  不改动 session.surface（零 KV Cache 扰动、零并发冲突），待下轮真人输入到达时实现 <15ms 零等待换页。 */

  const { refreshPipeline, noteSubTurnRollingRefresh } = createDistillPipeline({
    bridgeDir, config, gateStateFn, sessionGateFn, sessionFileFn, llm, llmDistillFn,
    mustKeepFn, resolveSessionCwd, beforeFoldFlushFn, isV2Mode, getV2Store,
    isInComp, activeSessions, mine, preDistillCache, preDistillInflight,
    subTurnPreCache, subTurnPreInflight, lastSubTurnAtBySid, lastFoldAtBySid,
    PRE_DISTILL_TTL_MS, KEEP_RECENT_TURNS, DISTILL_VER,
    spanMatchesPre, matchSubTurnPre, sessionIdOf, isRealUserTurnEvent,
    isExecutionPlanProtectEnabled, readToolClassOverrides, shadowPriceTokens,
    estimateTokens, watermarkLine, writeStatus, audit, scheduleDeferred, log,
  });
  _refreshPipelineRef = refreshPipeline;
  _noteRollingRefreshRef = noteSubTurnRollingRefresh;

  function trackInflight(promise) {
    inflight.add(promise);
    promise.finally(() => inflight.delete(promise));
    return promise;
  }

  /** G2 执行臂入口（gate 有据 suboptimal → 换页重排；deadline=2s 硬预算）。
   *  Phase 1 防失忆：若为 constitution/mustKeep 丢失且表面已有 Checkpoint，走 <15ms 零 LLM 原地重渲染（forceApplyMemories）；
   *  否则不盲折未蒸馏新对话，由 refreshPipeline 延后异步走完整 LLM 蒸馏。 */
  function triggerRefresh(session, opts) {
    const triggerSource = (opts && opts.triggerSource) || "gate";
    const triggerBasis = (opts && opts.triggerBasis) || "suboptimal";
    const crit = (opts && opts.criteria) || null;
    const isGuardRepair = !!(crit && (crit.constitution === false || crit.mustKeep === false)
      && crit.redundancy !== false && crit.focus !== false);
    const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
    const snap = { triggerSource, triggerBasis, pressure: snap0.pressure };
    return trackInflight(refreshPipeline(
      session, snap, triggerBasis,
      (opts && opts.deadline) || null,
      (opts && opts.abortSignal) || null,
      isGuardRepair ? { forceApplyMemories: true } : {},
    ));
  }

  /** 面板人工触发入口：mode="distill"（立即 LLM 蒸馏换页）| mode="apply-memories"（立刻将已编辑记忆应用到当前会话）。 */
  function manualRefresh(session, opts = {}) {
    const mode = opts && opts.mode === "apply-memories" ? "apply-memories" : "distill";
    const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
    const snap = { triggerSource: "panel", triggerBasis: mode, pressure: snap0.pressure };
    return trackInflight(refreshPipeline(session, snap, mode, null, null, {
      forceApplyMemories: mode === "apply-memories",
      bypassMinInterval: true,
    }));
  }

  /** 按 checkpointId 回滚至该次换页前状态：
   *  - 优先兼容已有整文件写前快照（snapshotPath 存在时）；
   *  - 默认零拷贝模式（无整文件快照）：在纯 Node 24 中对多帧 Zstd 日志执行精准帧截断并备份极小 `.tail.zstd` 差分尾段，
   *    随后原子还原 SQLite 换页前记忆态（保留换页后人工锁定项）。
   *  Phase 1 活会话护栏：若目标会话正处于内存打开态（opts.isLiveSession=true）且未传 opts.force=true，
   *  拒绝裸覆写磁盘文件以免与内存态互相覆盖损坏日志。 */

  const { adoptExistingSession, rollbackCheckpoint } = createAdoptAndRollback({
    bridgeDir, config, gateStateFn, sessionGateFn, sessionFileFn, llm, llmDistillFn,
    isV2Mode, getV2Store, isDistillSwitchExplicitlyOff, isInComp, activeSessions,
    adoptedSessions, sessionIdOf, isRealUserTurnEvent, writeStatus, audit, log,
  });

  function onSessionEvent(session, event) {
    try {
      if (!event || !event.type) return;
      if (isInternalSystemSession(session)) return;
      const sid = sessionIdOf(session) || "unknown";
      // ---- compaction 事务跟踪（节奏防撞车，带 TTL 防官方异常永久死锁） ----
      if (event.type === "compaction/start") { boundMap(inComp, sid, Date.now(), 256); return; }
      if (event.type === "compaction/end") { inComp.delete(sid); return; }
      // ---- Iter 6 后台预蒸馏触发点：助手刚完成一轮最终回复（无未决 tool-call）进入用户阅读空窗 ----
      if (event.type === "assistant/message") {
        if (eventDelta(event) === 0 && isV2Mode()) {
          scheduleDeferred(() => maybePreDistill(session));
        }
        return;
      }
      // ---- turn/end 仅自证计数（真实环境未观测送达订阅面；触发不依赖它） ----
      if (event.type === "turn/end") {
        cadenceSelf.turnEndSeen += 1;
        writeStatus(bridgeDir, { cadence: cadenceState() });
        return;
      }
      if (event.type !== "user/message") return;
      if (!isCheckpointEvent(event)) {
        // 排除宿主注入的 user/message（skill-catalog / runtime-context / dsh-mnemon 等），
        // 避免每次系统注入都同步读写状态文件并误推触发评估。
        if (!isRealUserTurnEvent(event)) return;
        cadenceSelf.userTurnSeen += 1;
        const v2 = isV2Mode();
        const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: v2 ? "snr" : "turns" });
        if (!trigCfg.enabled || isDistillSwitchExplicitlyOff(bridgeDir)) {
          const c = (turnCounts.get(sid) || 0) + 1;
          boundMap(turnCounts, sid, c, 512);
          writeStatus(bridgeDir, { cadence: cadenceState(), triggerMode: trigCfg.mode });
          return;
        }
        // ---- 分支 A（默认生产路径）：信噪比（SNR）+ 噪声底线 + 冷启引导 + 容量兜底 ----
        if (trigCfg.mode === "snr") {
          let nodes = [];
          try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }
          const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
          const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
          let hasPriorCheckpoint = false;
          let lastCkAt = lastSnapshotTs(bridgeDir, sid);
          if (v2) {
            try {
              const prevCk = getV2Store().getLatestCheckpoint(sid, "applied");
              if (prevCk) {
                hasPriorCheckpoint = true;
                if (prevCk.createdAt > lastCkAt) lastCkAt = prevCk.createdAt;
              }
            } catch { /* 查库异常按冷启处理 */ }
          } else {
            hasPriorCheckpoint = lastCkAt > 0;
          }
          // 兼容 RESIDO_SNAP_MIN_INTERVAL_SEC / CL_SNAP_MIN_INTERVAL_SEC 环境变量（如测试中置 0）
          const envMinRaw = process.env && (process.env[SNAP_MIN_INTERVAL_ENV] ?? process.env[LEGACY_SNAP_MIN_INTERVAL_ENV]);
          const effectiveMinInterval = (envMinRaw !== undefined && envMinRaw !== "")
            ? snapMinIntervalSec() : trigCfg.minIntervalSec;
          const sessModel = resolveSessionModel(session, snap0);
          const ev = evaluateSnrTrigger({
            nodes, eventAt, hasPriorCheckpoint, lastCheckpointAt: lastCkAt, model: sessModel,
            pressureTokens: snap0.pressure && snap0.pressure.pressureTokens,
            contextWindow: snap0.pressure && snap0.pressure.contextWindow,
            cacheHitRatio: snap0.pressure && snap0.pressure.cacheHitRatio,
            config: { ...trigCfg, minIntervalSec: effectiveMinInterval },
          });
          if (ev.kvDeferred && v2) recordKvDeferThrottled(getV2Store(), sid, "snr", ev.reason || "kv-roi-deferred", sessModel, (ev.metrics && ev.metrics.totalFoldTokens) || 0);
          writeStatus(bridgeDir, {
            triggerMode: "snr",
            lastSnrEval: {
              at: new Date().toISOString(), session: sid, coldStart: ev.coldStart, realTurns: ev.realTurns,
              effectiveKeepTurns: ev.effectiveKeepTurns, shouldTrigger: ev.shouldTrigger,
              triggerSource: ev.triggerSource, reason: ev.reason, model: sessModel || null,
              kvProfile: (ev.kvProfile && (ev.kvProfile.id || ev.kvProfile.provider)) || null,
              changePointScore: (ev.changePoint && ev.changePoint.score != null) ? ev.changePoint.score : null,
              thrashingDetected: Boolean(ev.thrashing && ev.thrashing.detected),
              snr: ev.metrics && ev.metrics.snr, noiseTokens: ev.metrics && ev.metrics.noiseTokens,
              mediaNoiseTokens: ev.metrics && ev.metrics.mediaNoiseTokens,
              activeImageCount: ev.metrics && ev.metrics.activeImageCount,
              signalTokens: ev.metrics && ev.metrics.signalTokens, totalFoldTokens: ev.metrics && ev.metrics.totalFoldTokens,
            },
            cadence: cadenceState(),
          });
          // 记录本进程内从早期轮次（<=2 轮且无官方摘要）自然起跑的全新会话：
          // 全新会话的所有历史均仍在活 surface 上，绝不该在第 3 轮误触发 day0-adopt（白烧 LLM 且把单轮临时指令固化成记忆）。
          if (ev.coldStart && !ev.hasOfficialCheckpointOnly && ev.realTurns <= 2) {
            boundSet(freshSessions, sid, 512);
          }
          if (!ev.shouldTrigger) {
            // Iter 8 Day-0 Shadow-First 只读建基：
            // 仅针对真正既有历史会话（已被官方压缩过的 B 类，或重启首次接管时即已有 >=3 轮历史的非全新会话）后台只读建基。
            if (v2 && ev.coldStart && !adoptedSessions.has(sid) && !freshSessions.has(sid)
                && (ev.hasOfficialCheckpointOnly || ev.realTurns >= 3)) {
              scheduleDeferred(() => adoptExistingSession(session));
            }
            return;
          }
          const snap = {
            triggerSource: ev.triggerSource,
            triggerBasis: ev.triggerBasis,
            pressure: snap0.pressure,
            snr: ev.metrics,
            coldStart: ev.coldStart,
            effectiveKeepTurns: ev.effectiveKeepTurns,
          };
          scheduleDeferred(() => refreshPipeline(session, snap, snap.triggerBasis, null, null, {
            keepRecentTurns: ev.effectiveKeepTurns,
            bypassMinInterval: ev.coldStart || effectiveMinInterval === 0,
            originTurnSeq: Number.isFinite(event && event.seq) ? Number(event.seq) : null,
          }).then((r) => {
            cadenceSelf.lastTriggerTs = new Date().toISOString();
            writeStatus(bridgeDir, {
              lastCadence: {
                at: cadenceSelf.lastTriggerTs,
                mode: "snr",
                triggerSource: ev.triggerSource,
                triggerBasis: ev.triggerBasis,
                decision: r.applied ? "applied" : "skip:" + r.reason,
              },
              cadence: cadenceState(),
            });
            return r;
          }));
          return;
        }
        // ---- 分支 B（旧兼容路径 mode="turns"）：按真实轮计数触发 ----
        const cad = readCadenceConfig(bridgeDir);
        const c = (turnCounts.get(sid) || 0) + 1;
        if (c < cad.turns) {
          boundMap(turnCounts, sid, c, 512);
          writeStatus(bridgeDir, { cadence: cadenceState(), triggerMode: "turns" });
          return;
        }
        boundMap(turnCounts, sid, 0, 512);                     // 先清零防同窗重入；若因瞬态阻断跳过则在回调里回退 1 轮重试
        writeStatus(bridgeDir, { cadence: cadenceState(), triggerMode: "turns" });
        const snap0 = collectSnapshot(session, { seq: null, data: {} }, {}, pressureFn);
        const snap = { triggerSource: "cadence",
                       triggerBasis: "turns=" + cad.turns, pressure: snap0.pressure };
        scheduleDeferred(() => refreshPipeline(session, snap, snap.triggerBasis, null, null, {
          originTurnSeq: Number.isFinite(event && event.seq) ? Number(event.seq) : null,
        })
          .then((r) => {
            if (r && !r.applied && (r.reason === "compaction-in-progress"
                || r.reason === "min-interval" || r.reason === "refresh-in-progress"
                || r.reason === "surface-changed")) {
              // 瞬态阻断：保留到 turns-1，使下一轮真人消息可立即重试，而非再白等完整 N 轮
              if ((turnCounts.get(sid) || 0) === 0) {
                turnCounts.set(sid, Math.max(0, cad.turns - 1));
              }
            }
            cadenceSelf.lastTriggerTs = new Date().toISOString();
            writeStatus(bridgeDir, { lastCadence: {
              at: cadenceSelf.lastTriggerTs,
              decision: r.applied ? "applied" : "skip:" + r.reason,
              turns: cad.turns,
            }, cadence: cadenceState() });
            return r;
          }));
        return;
      }
      const src = (event.data && event.data.source) || {};
      if (src.compactionId && mine.has(src.compactionId)) return;   // 自产 checkpoint 防递归
      // ---- 自证：候选计数 + 触发源/压力快照（开关关也留痕，判定"订阅挂没挂上/闸门卡在哪"） ----
      counters.candidates += 1;
      counters.lastCandidateTs = new Date().toISOString();
      const snap = collectSnapshot(session, event, src, pressureFn);
      const sw = effectiveSwitch(bridgeDir, config);
      writeStatus(bridgeDir, {
        subscribed: "session/event(global)", candidates: counters.candidates,
        lastCandidateTs: counters.lastCandidateTs,
        switchOn: sw, switchSource: readSwitchSource(bridgeDir, config),
        triggerSource: snap.triggerSource, pressure: snap.pressure,
      });
      if (!sw) {
        counters.lastDecision = "switch-off";
        writeStatus(bridgeDir, { lastDecision: "switch-off" });
        return;                 // B 路开关关（缺省 OFF=纯官方）
      }
      const key = sessionIdOf(session) || "unknown";
      const now = Date.now();
      if (lastRun.has(key) && now - lastRun.get(key) < COOLDOWN_MS) return;
      boundMap(lastRun, key, now, 512);
      // 真正延后到 defer（默认 setTimeout(0)）执行：绝不夹在官方 compaction 4 事件事务中间
      scheduleDeferred(() => rewrite(session, event, snap).then((r) => {
        writeStatus(bridgeDir, { lastDecision: (r.applied ? "applied" : "skip:" + r.reason),
                                 lastDecisionTs: new Date().toISOString() });
        return r;
      }));
    } catch { /* fail-soft */ }
  }

  /** 等待全部在途改写落定（测试/收尾）。 */
  async function drain() {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
  }

  /** 查询指定会话是否正在执行异步蒸馏/换页（供 pruner.js 避让，杜绝自造 surface-changed）。 */
  function isSessionDistilling(sid) {
    return activeSessions.has(String(sid || ""));
  }

  /** 查询是否存在任意在途异步改写（供插件 dispose 判断同步还是延后关闭 SQLite）。 */
  function hasInflight() {
    return inflight.size > 0 || activeSessions.size > 0;
  }

  /** 查询指定会话最近一次换页成功提交的时间戳（供 pruner.js 联动冷却，避免换页后 2s 二次劈砍前缀）。 */
  function getLastFoldAt(sid) {
    return lastFoldAtBySid.get(String(sid || "")) || 0;
  }

  return {
    onSessionEvent, rewrite, drain, hasInflight, mine,
    isSessionDistilling, getLastFoldAt, maybePreDistill, maybeSubTurnPreDistill, maybeSubTurnRefresh, adoptExistingSession,
    triggerRefresh, manualRefresh, rollbackCheckpoint,
  };
}

export default createDistiller;
