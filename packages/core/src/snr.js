/** lib/snr.js — ContextLedger v2.1 信噪比（SNR）与冷启触发评估器（零 LLM 成本，O(N) <1ms）。
 *
 * 核心原则：
 *   1. 不按固定轮次（turns=6）触发，而按「可折叠区间 shadow 上的有效信噪比 + 可回收噪声绝对量 + 容量兜底」三维触发；
 *   2. SNR 严格计算在可折叠区间 shadow（selectShadowSpan）内，绝不把受保护的 system 与最近 N 轮原文混入分母；
 *   3. 拆解三类冷启边界：
 *      - 冷启 A（全新短会话）：keepRecentTurns=2 + 最小噪声/体量底线，防止小分母误折；
 *      - 冷启 B（重启加载已有长会话，SQLite 尚无换页基线）：首轮即按 live surface 真实噪声/体量引导建基；
 *      - 冷启 C（前 2 轮工具风暴）：第 1 轮已闭环且噪声 >= earlyTurnStormNoiseTokens 时，允许动态收缩 keepRecentTurns 2→1；
 *        仍在第 1 轮内部（realTurns <= 1）时绝不强切在途轮。
 *   4. 无状态滞回防抖：checkpoint 节点本身归为信号（非噪声），因此换页后新 shadow 内的 noiseTokens 与
 *      newFoldTokens 天然就是「上次换页后的新增量」，重启不漂移。
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "./paths.js";
import { selectShadowSpan, selectSubTurnShadowSpan, isCheckpointEvent, isContextLedgerCheckpointEvent, isRealUserEvent } from "./compact.js";
import { estimateTokens } from "./tokens.js";
import { inspectEventMedia } from "./media.js";

export const TOOL_SIGNAL_CAP_CHARS = 240;
export const TOOL_CALL_ARGS_CAP_CHARS = 200;

export const DEFAULT_SNR_CONFIG = Object.freeze({
  enabled: true,
  mode: "snr",                        // "snr"（默认）| "turns"（旧兼容模式）
  turns: 6,                           // 仅 mode="turns" 时使用
  snrThreshold: 0.35,                 // 主力触发：shadow SNR < 0.35（噪声占比 > 65%）
  minNoiseTokens: 5000,               // 主力触发底线：shadow 可回收噪声 >= 5,000 tok
  coldStartNoiseTokens: 3500,         // 冷启 B：无 SQLite 换页基线且噪声 >= 3,500 tok
  coldStartFoldTokens: 8000,          // 冷启 B：或无基线且总可折叠量 >= 8,000 tok
  maxFoldTokens: 18000,               // 高 SNR 长对话兜底：新增可折叠量 >= 18,000 tok
  pressureRatioCeiling: 0.42,         // 容量墙兜底：窗口占用 >= 42%（抢在官方 50% 前）
  minDeltaNoiseTokens: 3000,          // 防抖闸：已有基线后新增噪声 >= 3,000 tok
  minDeltaFoldTokens: 6000,           // 防抖闸：或新增总可折叠量 >= 6,000 tok
  minIntervalSec: 60,                 // 同会话最小自动换页间隔（秒）
  earlyTurnStormNoiseTokens: 15000,   // 冷启 C：2 轮内第 1 轮噪声 >= 15,000 tok 允许动态收缩 keepRecentTurns 2→1
  keepRecentTurns: 2,                 // 默认硬保最近 2 个真人轮原文
  preDistillEnabled: true,            // Iter 6：助手答复结束后后台预蒸馏下轮可折叠区，消除 10-16s 换页滞后
  subTurnEnabled: true,               // Iter 6：超长单轮（step >= 12）分段换页，压平 234k-867k 单轮峰值
  subTurnMinStep: 12,                 // 单轮分段换页最小步数门槛
  subTurnNoiseTokens: 40000,          // 单轮分段换页可回收噪声门槛
  subTurnHardFoldTokens: 55000,       // 单轮分段换页硬折叠体积门槛（即使高 SNR 也防撞墙）
  subTurnRetainSteps: 6,              // 单轮分段换页尾部原样保留步数
  subTurnCooldownSec: 90,             // 同会话两次单轮分段换页最小间隔（秒，保 KV Cache）
  maxShadowImages: 4,                 // v0.3：可折叠区间内活跃未卸载图片数软帽（达到即触发治理防撞厂商图数上限）
  protectUserTurnImages: true,        // v0.3：超长单轮 sub-turn 换页硬保护当轮含参考图的用户消息
});

function clampNum(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function textOfContent(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((b) => {
      if (!b) return "";
      if (typeof b === "string") return b;
      if (typeof b.text === "string") return b.text;
      if (typeof b.content === "string") return b.content;
      return "";
    }).join("\n");
  }
  return "";
}

function fingerprintText(txt) {
  const raw = typeof txt === "string" ? txt : String(txt || "");
  if (raw.length < 120) return "";
  // O(1) 首尾抽样指纹：避免对超大 tool/result 整串 .trim() 或正则全扫
  const head = raw.slice(0, 180).trim().slice(0, 140).replace(/\s+/g, " ");
  const tail = raw.slice(-120).trim().slice(-80).replace(/\s+/g, " ");
  const bucket = Math.floor(raw.length / 200);
  return `${bucket}:${head}|${tail}`;
}

/**
 * 读取触发策略配置：优先 data/trigger.json；若无则兼容读取 data/cadence.json。
 * - v2 生产默认（defaultMode="snr"）：若仅存在旧 cadence.json 且未显式声明 mode="turns"，自动升格为 mode="snr"（沿用其 enabled）；
 * - v1 兼容路径（defaultMode="turns"）：若存在旧 cadence.json 且无 trigger.json，沿用旧 turns 语义，确保回归测试 100% 兼容。
 */
export function readTriggerConfig(bridgeDir, opts = {}) {
  const defaultMode = opts && opts.defaultMode === "turns" ? "turns" : "snr";
  const root = resolveDataRoot(bridgeDir);
  let raw = null;
  let source = "default";
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, "trigger.json"), "utf8"));
    source = "trigger.json";
  } catch {
    try {
      raw = JSON.parse(fs.readFileSync(path.join(root, "cadence.json"), "utf8"));
      source = "cadence.json";
    } catch {
      raw = null;
    }
  }
  const j = (raw && typeof raw === "object") ? raw : {};
  let mode = defaultMode;
  if (j.mode === "snr" || j.mode === "turns") {
    mode = j.mode;
  } else if (source === "cadence.json" && defaultMode === "turns") {
    mode = "turns";
  }
  return {
    source,
    enabled: j.enabled !== false,
    mode,
    turns: Math.round(clampNum(j.turns, DEFAULT_SNR_CONFIG.turns, 1, 50)),
    snrThreshold: clampNum(j.snrThreshold, DEFAULT_SNR_CONFIG.snrThreshold, 0.05, 0.90),
    minNoiseTokens: Math.round(clampNum(j.minNoiseTokens, DEFAULT_SNR_CONFIG.minNoiseTokens, 500, 100000)),
    coldStartNoiseTokens: Math.round(clampNum(j.coldStartNoiseTokens, DEFAULT_SNR_CONFIG.coldStartNoiseTokens, 500, 100000)),
    coldStartFoldTokens: Math.round(clampNum(j.coldStartFoldTokens, DEFAULT_SNR_CONFIG.coldStartFoldTokens, 1000, 150000)),
    maxFoldTokens: Math.round(clampNum(j.maxFoldTokens, DEFAULT_SNR_CONFIG.maxFoldTokens, 2000, 200000)),
    pressureRatioCeiling: clampNum(j.pressureRatioCeiling, DEFAULT_SNR_CONFIG.pressureRatioCeiling, 0.15, 0.85),
    minDeltaNoiseTokens: Math.round(clampNum(j.minDeltaNoiseTokens, DEFAULT_SNR_CONFIG.minDeltaNoiseTokens, 500, 100000)),
    minDeltaFoldTokens: Math.round(clampNum(j.minDeltaFoldTokens, DEFAULT_SNR_CONFIG.minDeltaFoldTokens, 1000, 150000)),
    minIntervalSec: Math.round(clampNum(j.minIntervalSec, DEFAULT_SNR_CONFIG.minIntervalSec, 0, 3600)),
    earlyTurnStormNoiseTokens: Math.round(clampNum(j.earlyTurnStormNoiseTokens, DEFAULT_SNR_CONFIG.earlyTurnStormNoiseTokens, 3000, 150000)),
    keepRecentTurns: Math.round(clampNum(j.keepRecentTurns, DEFAULT_SNR_CONFIG.keepRecentTurns, 1, 6)),
    preDistillEnabled: j.preDistillEnabled !== false,
    subTurnEnabled: j.subTurnEnabled !== false,
    subTurnMinStep: Math.round(clampNum(j.subTurnMinStep, DEFAULT_SNR_CONFIG.subTurnMinStep, 4, 60)),
    subTurnNoiseTokens: Math.round(clampNum(j.subTurnNoiseTokens, DEFAULT_SNR_CONFIG.subTurnNoiseTokens, 8000, 200000)),
    subTurnHardFoldTokens: Math.round(clampNum(j.subTurnHardFoldTokens, DEFAULT_SNR_CONFIG.subTurnHardFoldTokens, 12000, 250000)),
    subTurnRetainSteps: Math.round(clampNum(j.subTurnRetainSteps, DEFAULT_SNR_CONFIG.subTurnRetainSteps, 2, 16)),
    subTurnCooldownSec: Math.round(clampNum(j.subTurnCooldownSec, DEFAULT_SNR_CONFIG.subTurnCooldownSec, 0, 600)),
    maxShadowImages: Math.round(clampNum(j.maxShadowImages, DEFAULT_SNR_CONFIG.maxShadowImages, 1, 32)),
    protectUserTurnImages: j.protectUserTurnImages !== false,
  };
}

/** 持久化触发策略到 data/trigger.json（并同步 enabled/turns 到 data/cadence.json 以维持兼容读口径）。 */
export function writeTriggerConfig(bridgeDir, patch) {
  const cur = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
  const p = (patch && typeof patch === "object") ? patch : {};
  const next = {
    enabled: p.enabled !== undefined ? !!p.enabled : cur.enabled,
    mode: (p.mode === "turns" || p.mode === "snr") ? p.mode : cur.mode,
    turns: Math.round(clampNum(p.turns !== undefined ? p.turns : cur.turns, cur.turns, 1, 50)),
    snrThreshold: clampNum(p.snrThreshold !== undefined ? p.snrThreshold : cur.snrThreshold, cur.snrThreshold, 0.05, 0.90),
    minNoiseTokens: Math.round(clampNum(p.minNoiseTokens !== undefined ? p.minNoiseTokens : cur.minNoiseTokens, cur.minNoiseTokens, 500, 100000)),
    coldStartNoiseTokens: Math.round(clampNum(p.coldStartNoiseTokens !== undefined ? p.coldStartNoiseTokens : cur.coldStartNoiseTokens, cur.coldStartNoiseTokens, 500, 100000)),
    coldStartFoldTokens: Math.round(clampNum(p.coldStartFoldTokens !== undefined ? p.coldStartFoldTokens : cur.coldStartFoldTokens, cur.coldStartFoldTokens, 1000, 150000)),
    maxFoldTokens: Math.round(clampNum(p.maxFoldTokens !== undefined ? p.maxFoldTokens : cur.maxFoldTokens, cur.maxFoldTokens, 2000, 200000)),
    pressureRatioCeiling: clampNum(p.pressureRatioCeiling !== undefined ? p.pressureRatioCeiling : cur.pressureRatioCeiling, cur.pressureRatioCeiling, 0.15, 0.85),
    minDeltaNoiseTokens: Math.round(clampNum(p.minDeltaNoiseTokens !== undefined ? p.minDeltaNoiseTokens : cur.minDeltaNoiseTokens, cur.minDeltaNoiseTokens, 500, 100000)),
    minDeltaFoldTokens: Math.round(clampNum(p.minDeltaFoldTokens !== undefined ? p.minDeltaFoldTokens : cur.minDeltaFoldTokens, cur.minDeltaFoldTokens, 1000, 150000)),
    minIntervalSec: Math.round(clampNum(p.minIntervalSec !== undefined ? p.minIntervalSec : cur.minIntervalSec, cur.minIntervalSec, 0, 3600)),
    earlyTurnStormNoiseTokens: Math.round(clampNum(p.earlyTurnStormNoiseTokens !== undefined ? p.earlyTurnStormNoiseTokens : cur.earlyTurnStormNoiseTokens, cur.earlyTurnStormNoiseTokens, 3000, 150000)),
    keepRecentTurns: Math.round(clampNum(p.keepRecentTurns !== undefined ? p.keepRecentTurns : cur.keepRecentTurns, cur.keepRecentTurns, 1, 6)),
    preDistillEnabled: p.preDistillEnabled !== undefined ? !!p.preDistillEnabled : cur.preDistillEnabled,
    subTurnEnabled: p.subTurnEnabled !== undefined ? !!p.subTurnEnabled : cur.subTurnEnabled,
    subTurnMinStep: Math.round(clampNum(p.subTurnMinStep !== undefined ? p.subTurnMinStep : cur.subTurnMinStep, cur.subTurnMinStep, 4, 60)),
    subTurnNoiseTokens: Math.round(clampNum(p.subTurnNoiseTokens !== undefined ? p.subTurnNoiseTokens : cur.subTurnNoiseTokens, cur.subTurnNoiseTokens, 8000, 200000)),
    subTurnHardFoldTokens: Math.round(clampNum(p.subTurnHardFoldTokens !== undefined ? p.subTurnHardFoldTokens : cur.subTurnHardFoldTokens, cur.subTurnHardFoldTokens, 12000, 250000)),
    subTurnRetainSteps: Math.round(clampNum(p.subTurnRetainSteps !== undefined ? p.subTurnRetainSteps : cur.subTurnRetainSteps, cur.subTurnRetainSteps, 2, 16)),
    subTurnCooldownSec: Math.round(clampNum(p.subTurnCooldownSec !== undefined ? p.subTurnCooldownSec : cur.subTurnCooldownSec, cur.subTurnCooldownSec, 0, 600)),
    maxShadowImages: Math.round(clampNum(p.maxShadowImages !== undefined ? p.maxShadowImages : cur.maxShadowImages, cur.maxShadowImages, 1, 32)),
    protectUserTurnImages: p.protectUserTurnImages !== undefined ? !!p.protectUserTurnImages : cur.protectUserTurnImages,
  };
  const root = resolveDataRoot(bridgeDir);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "trigger.json"), JSON.stringify(next, null, 2) + "\n");
  // 同步写 cadence.json，保证旧监控读口一致
  fs.writeFileSync(path.join(root, "cadence.json"), JSON.stringify({
    enabled: next.enabled,
    mode: next.mode,
    turns: next.turns,
  }, null, 2) + "\n");
  return { source: "trigger.json", ...next };
}

/** 对给定的可折叠区间 shadowedSeqs 逐节点做确定性信号/噪声拆解（O(N)，零 LLM）。 */
export function measureSpanSnr(shadowedSeqs, eventAt) {
  let signalTokens = 0;
  let userSignalTokens = 0;
  let assistantSignalTokens = 0;
  let checkpointTokens = 0;
  let hostNoiseTokens = 0;
  let toolNoiseTokens = 0;
  let duplicateNoiseTokens = 0;
  let mediaNoiseTokens = 0;
  let activeImageCount = 0;
  let offloadedImageCount = 0;
  let userImageCount = 0;
  let toolImageCount = 0;
  let nodeCount = 0;
  let toolNodes = 0;
  let hostNodes = 0;
  let checkpointNodes = 0;
  const seenFingerprints = new Set();

  for (const seq of shadowedSeqs || []) {
    const ev = eventAt(seq);
    if (!ev) continue;
    nodeCount += 1;
    const d = ev.data || {};
    // v0.3 多模态计量：进入可折叠区间的活跃未卸载图片计为可回收视觉噪声；已卸载图片仅计 24 tok 占位元数据
    const media = inspectEventMedia(ev);
    if (media.totalImages > 0) {
      activeImageCount += media.activeImages;
      offloadedImageCount += media.offloadedImages;
      mediaNoiseTokens += media.activeVisionTokens;
      signalTokens += media.offloadedTokens;
      if (ev.type === "user/message") userImageCount += media.activeImages;
      else if (ev.type === "tool/result") toolImageCount += media.activeImages;
    }

    if (ev.type === "user/message") {
      const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
      const txt = textOfContent(c);
      const tok = estimateTokens(txt);
      if (isCheckpointEvent(ev)) {
        // 既有工作集摘要本身是高密度信号，绝不误判为噪声
        checkpointNodes += 1;
        checkpointTokens += tok;
        signalTokens += tok;
      } else if (isRealUserEvent(ev)) {
        const fp = fingerprintText(txt);
        if (fp && seenFingerprints.has(fp)) {
          duplicateNoiseTokens += tok;
        } else {
          if (fp) seenFingerprints.add(fp);
          userSignalTokens += tok;
          signalTokens += tok;
        }
      } else {
        // 宿主历史重注入（skill-catalog / runtime-context / dsh-mnemon / time-context 等）
        hostNodes += 1;
        hostNoiseTokens += tok;
      }
      continue;
    }

    if (ev.type === "tool/result") {
      toolNodes += 1;
      const c = d.content ?? (d.message && d.message.content) ?? (d.result && d.result.content) ?? d.output ?? d.text ?? "";
      const txt = typeof c === "string" ? c : (Array.isArray(c) ? textOfContent(c) : JSON.stringify(c || ""));
      const tok = estimateTokens(txt);
      const fp = fingerprintText(txt);
      if (fp && seenFingerprints.has(fp)) {
        duplicateNoiseTokens += tok;
      } else {
        if (fp) seenFingerprints.add(fp);
        const sigTok = Math.min(tok, estimateTokens(txt.slice(0, TOOL_SIGNAL_CAP_CHARS)));
        const excessTok = Math.max(0, tok - sigTok);
        signalTokens += sigTok;
        toolNoiseTokens += excessTok;
      }
      continue;
    }

    if (ev.type === "assistant/message") {
      const c = (d.message && d.message.content) ?? d.content ?? d.text ?? "";
      if (Array.isArray(c)) {
        for (const blk of c) {
          if (!blk) continue;
          const btype = String(blk.type || "");
          if (btype === "thinking" || btype === "reasoning") {
            toolNoiseTokens += estimateTokens(blk.thinking || blk.text || blk.reasoning || "");
          } else if (btype === "tool-call" || btype === "tool_use") {
            toolNodes += 1;
            const argsStr = typeof blk.input === "string" ? blk.input
              : typeof blk.arguments === "string" ? blk.arguments
              : JSON.stringify(blk.input || blk.arguments || "");
            const rawStr = String(blk.name || "") + " " + String(argsStr || "");
            const tok = estimateTokens(rawStr);
            const sigTok = Math.min(tok, estimateTokens(rawStr.slice(0, TOOL_CALL_ARGS_CAP_CHARS)));
            signalTokens += sigTok;
            toolNoiseTokens += Math.max(0, tok - sigTok);
          } else {
            const txt = typeof blk.text === "string" ? blk.text : (typeof blk.content === "string" ? blk.content : "");
            const tok = estimateTokens(txt);
            const fp = fingerprintText(txt);
            if (fp && seenFingerprints.has(fp)) {
              duplicateNoiseTokens += tok;
            } else {
              if (fp) seenFingerprints.add(fp);
              assistantSignalTokens += tok;
              signalTokens += tok;
            }
          }
        }
      } else {
        const txt = textOfContent(c);
        const tok = estimateTokens(txt);
        const fp = fingerprintText(txt);
        if (fp && seenFingerprints.has(fp)) {
          duplicateNoiseTokens += tok;
        } else {
          if (fp) seenFingerprints.add(fp);
          assistantSignalTokens += tok;
          signalTokens += tok;
        }
      }
      continue;
    }

    // 其他系统类事件
    const fallbackTxt = textOfContent(d.content ?? d.text ?? "");
    if (fallbackTxt) hostNoiseTokens += estimateTokens(fallbackTxt);
  }

  const noiseTokens = hostNoiseTokens + toolNoiseTokens + duplicateNoiseTokens + mediaNoiseTokens;
  const totalFoldTokens = signalTokens + noiseTokens;
  const newFoldTokens = Math.max(0, totalFoldTokens - checkpointTokens);
  const snr = totalFoldTokens > 0 ? Number((signalTokens / totalFoldTokens).toFixed(4)) : 1;
  const noiseRatio = Number((1 - snr).toFixed(4));

  return {
    nodeCount,
    toolNodes,
    hostNodes,
    checkpointNodes,
    signalTokens,
    userSignalTokens,
    assistantSignalTokens,
    checkpointTokens,
    noiseTokens,
    hostNoiseTokens,
    toolNoiseTokens,
    duplicateNoiseTokens,
    mediaNoiseTokens,
    activeImageCount,
    offloadedImageCount,
    userImageCount,
    toolImageCount,
    totalFoldTokens,
    newFoldTokens,
    snr,
    noiseRatio,
  };
}

/**
 * 评估一个活会话当前是否应由 SNR + 冷启 + 容量兜底机制触发主动换页。
 * 纯读取、无副作用，同时供 distill.js（在线判定）与 v2_api.js（工作台实时遥测）复用。
 */
export function evaluateSnrTrigger(opts) {
  const {
    nodes = [],
    eventAt = () => undefined,
    preserveSeqs = [],
    hasPriorCheckpoint = false,
    lastCheckpointAt = 0,
    pressureTokens = null,
    contextWindow = null,
    now = Date.now(),
    config = DEFAULT_SNR_CONFIG,
  } = opts || {};

  const cfg = { ...DEFAULT_SNR_CONFIG, ...(config || {}) };
  const arr = Array.isArray(nodes) ? nodes : [];
  let realTurns = 0;
  let checkpointsOnSurface = 0;
  let clCheckpointsOnSurface = 0;
  let officialCheckpointsOnSurface = 0;
  for (const seq of arr) {
    const ev = eventAt(seq);
    if (!ev) continue;
    if (isCheckpointEvent(ev)) {
      checkpointsOnSurface += 1;
      if (isContextLedgerCheckpointEvent(ev)) clCheckpointsOnSurface += 1;
      else officialCheckpointsOnSurface += 1;
    } else if (isRealUserEvent(ev)) {
      realTurns += 1;
    }
  }

  // Iter 8 Day-0 修复：只有 ContextLedger 自身存在基线（SQLite 有换页记录或表面存在 CL 自产 checkpoint）才算非冷启；
  // 既有会话仅有宿主官方 compaction-basic 摘要时，仍视为 coldStart，需要建基入库而非空转。
  const coldStart = !hasPriorCheckpoint && clCheckpointsOnSurface === 0;
  const hasOfficialCheckpointOnly = !hasPriorCheckpoint && clCheckpointsOnSurface === 0 && officialCheckpointsOnSurface > 0;
  const pressureRatio = (Number(contextWindow) > 0 && Number(pressureTokens) > 0)
    ? Number((Number(pressureTokens) / Number(contextWindow)).toFixed(4))
    : null;

  let effectiveKeepTurns = cfg.keepRecentTurns;
  let contractedEarlyTurn = false;
  let shadow = selectShadowSpan(arr, eventAt, { keepRecentTurns: effectiveKeepTurns, preserveSeqs });

  // 冷启 C 动态保底收缩：仅当 keepRecentTurns>1 无可折叠区、且已进入第 2 轮（realTurns >= 2，绝不切在途第 1 轮），
  // 且已结束的第 1 轮噪声 >= earlyTurnStormNoiseTokens 时，允许临时收缩到 keepRecentTurns=1 折叠第 1 轮。
  if ((!shadow || shadow.skipped) && effectiveKeepTurns > 1 && realTurns >= 2) {
    const probe = selectShadowSpan(arr, eventAt, { keepRecentTurns: 1, preserveSeqs });
    if (probe && !probe.skipped) {
      const m1 = measureSpanSnr(probe.shadowedSeqs, eventAt);
      if (m1.noiseTokens >= cfg.earlyTurnStormNoiseTokens) {
        shadow = probe;
        effectiveKeepTurns = 1;
        contractedEarlyTurn = true;
      }
    }
  }

  const base = {
    coldStart,
    hasOfficialCheckpointOnly,
    realTurns,
    checkpointsOnSurface,
    clCheckpointsOnSurface,
    officialCheckpointsOnSurface,
    effectiveKeepTurns,
    contractedEarlyTurn,
    pressureTokens: Number(pressureTokens) || null,
    contextWindow: Number(contextWindow) || null,
    pressureRatio,
    hasFoldableSpan: !!(shadow && !shadow.skipped),
    shadow: (shadow && !shadow.skipped) ? shadow : null,
    thresholds: {
      snrThreshold: cfg.snrThreshold,
      minNoiseTokens: cfg.minNoiseTokens,
      coldStartNoiseTokens: cfg.coldStartNoiseTokens,
      coldStartFoldTokens: cfg.coldStartFoldTokens,
      maxFoldTokens: cfg.maxFoldTokens,
      pressureRatioCeiling: cfg.pressureRatioCeiling,
      minDeltaNoiseTokens: cfg.minDeltaNoiseTokens,
      minDeltaFoldTokens: cfg.minDeltaFoldTokens,
      minIntervalSec: cfg.minIntervalSec,
      earlyTurnStormNoiseTokens: cfg.earlyTurnStormNoiseTokens,
      keepRecentTurns: cfg.keepRecentTurns,
      maxShadowImages: cfg.maxShadowImages,
      protectUserTurnImages: cfg.protectUserTurnImages,
    },
  };

  if (!shadow || shadow.skipped) {
    // 仍对整个非最新轮表面做观测指标估算（供工作台展示，不可折叠时不触发）
    const surfaceMetrics = measureSpanSnr(arr, eventAt);
    return {
      ...base,
      metrics: { ...surfaceMetrics, scope: "surface-preview" },
      shouldTrigger: false,
      triggerSource: null,
      triggerBasis: null,
      reason: shadow && shadow.skipped ? shadow.reason
        : (coldStart
            ? (realTurns <= 1 ? "cold-start-first-turn" : "cold-start-too-short")
            : (realTurns === 0 ? "post-checkpoint-in-turn" : "recent-turns-protected")),
    };
  }

  const metrics = { ...measureSpanSnr(shadow.shadowedSeqs, eventAt), scope: "shadow" };
  const basisTag = `snr=${metrics.snr.toFixed(2)},noise=${metrics.noiseTokens},fold=${metrics.totalFoldTokens}`
    + (metrics.activeImageCount > 0 ? `,imgs=${metrics.activeImageCount}` : "")
    + (contractedEarlyTurn ? ",keep=1" : "")
    + (pressureRatio !== null ? `,cap=${Math.round(pressureRatio * 100)}%` : "");
  const hitImageCap = cfg.maxShadowImages > 0 && metrics.activeImageCount >= cfg.maxShadowImages;

  if (!cfg.enabled) {
    return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "trigger-disabled" };
  }

  // 防抖时间闸（已有换页基线时生效；冷启 B 无基线不受时间闸阻断）
  if (!coldStart && cfg.minIntervalSec > 0 && lastCheckpointAt > 0) {
    const gapSec = (now - lastCheckpointAt) / 1000;
    if (gapSec >= 0 && gapSec < cfg.minIntervalSec) {
      return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "min-interval" };
    }
  }

  // 臂 2（冷启 B 引导）：无 SQLite 换页基线且无表面 checkpoint，基于 live surface 实际噪声/体量/多图软帽立即建基
  if (coldStart) {
    if (metrics.noiseTokens >= cfg.coldStartNoiseTokens || metrics.totalFoldTokens >= cfg.coldStartFoldTokens
        || hitImageCap
        || (pressureRatio !== null && pressureRatio >= cfg.pressureRatioCeiling)) {
      return {
        ...base, metrics,
        shouldTrigger: true,
        triggerSource: "snr-coldstart",
        triggerBasis: "coldstart:" + basisTag,
        reason: hitImageCap ? "cold-start-image-cap" : (contractedEarlyTurn ? "cold-start-early-turn-storm" : "cold-start-bootstrap"),
      };
    }
    return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "below-coldstart-floor" };
  }

  // 已有换页基线：防抖增量闸（避免刚换完页又因微弱新增重复震荡；但窗口占用逼近天花板或活跃图片越上限时允许穿透）
  const hitCeilingCap = pressureRatio !== null && pressureRatio >= cfg.pressureRatioCeiling;
  if (!hitCeilingCap && !hitImageCap && metrics.noiseTokens < cfg.minDeltaNoiseTokens && metrics.newFoldTokens < cfg.minDeltaFoldTokens) {
    return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "below-delta-floor" };
  }

  // 臂 1（主力）：可折叠区间信噪比劣化 + 达到最小可回收噪声底线，或活跃图片张数达软帽
  if ((metrics.snr < cfg.snrThreshold && metrics.noiseTokens >= cfg.minNoiseTokens) || hitImageCap) {
    return {
      ...base, metrics,
      shouldTrigger: true,
      triggerSource: "snr-degraded",
      triggerBasis: (hitImageCap ? "media:" : "snr:") + basisTag,
      reason: hitImageCap ? "snr-media-image-cap" : (contractedEarlyTurn ? "snr-degraded-early-storm" : "snr-degraded"),
    };
  }

  // 臂 3（高信噪比容量兜底）：纯高质量长对话或窗口占用逼近官方 50% 压缩线
  if (metrics.newFoldTokens >= cfg.maxFoldTokens || hitCeilingCap) {
    return {
      ...base, metrics,
      shouldTrigger: true,
      triggerSource: "capacity-ceiling",
      triggerBasis: "ceiling:" + basisTag,
      reason: hitCeilingCap ? "pressure-ratio-ceiling" : "fold-volume-ceiling",
    };
  }

  return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "healthy-snr" };
}

/**
 * Iter 6：超长单轮分段换页（Sub-Turn Compaction）触发评估器。
 * 仅在单一活跃轮次推进到高步数（step >= subTurnMinStep）且前半段可回收噪声/总折叠量越线
 * 或窗口占用逼近官方 50% 强压墙时触发，严格保护最近 subTurnRetainSteps 步与 tool-call 配对完整性。
 */
export function evaluateSubTurnTrigger(opts) {
  const {
    nodes,
    eventAt,
    step = 0,
    config = DEFAULT_SNR_CONFIG,
    contextWindow = null,
    pressureTokens = null,
    lastSubTurnAt = 0,
    now = Date.now(),
  } = opts || {};
  const cfg = { ...DEFAULT_SNR_CONFIG, ...(config || {}) };
  if (!cfg.enabled || !cfg.subTurnEnabled) {
    return { shouldTrigger: false, reason: "subturn-disabled", shadow: null, metrics: null };
  }
  const curStep = Number(step);
  if (!Number.isFinite(curStep) || curStep < cfg.subTurnMinStep) {
    return { shouldTrigger: false, reason: "below-min-step", shadow: null, metrics: null };
  }
  if (cfg.subTurnCooldownSec > 0 && lastSubTurnAt > 0 && ((now - lastSubTurnAt) / 1000) < cfg.subTurnCooldownSec) {
    return { shouldTrigger: false, reason: "subturn-cooldown", shadow: null, metrics: null };
  }
  const arr = Array.isArray(nodes) ? nodes : [];
  const shadow = selectSubTurnShadowSpan(arr, eventAt, {
    retainTailSteps: cfg.subTurnRetainSteps,
    minFoldSteps: Math.max(4, Math.min(6, cfg.subTurnRetainSteps)),
    protectUserTurnImages: cfg.protectUserTurnImages !== false,
  });
  if (!shadow) {
    return { shouldTrigger: false, reason: "no-subturn-span", shadow: null, metrics: null };
  }
  const metrics = { ...measureSpanSnr(shadow.shadowedSeqs, eventAt), scope: "subturn-shadow" };
  const pressureRatio = (Number(contextWindow) > 0 && Number(pressureTokens) > 0)
    ? (Number(pressureTokens) / Number(contextWindow)) : null;
  const hitCeiling = pressureRatio !== null && pressureRatio >= cfg.pressureRatioCeiling;
  const basisTag = `subturn:step=${curStep},foldSteps=${shadow.foldedSteps},snr=${metrics.snr.toFixed(2)},noise=${metrics.noiseTokens},fold=${metrics.newFoldTokens}`
    + (pressureRatio !== null ? `,cap=${Math.round(pressureRatio * 100)}%` : "");

  const noiseHit = metrics.snr < Math.max(cfg.snrThreshold, 0.45) && metrics.noiseTokens >= cfg.subTurnNoiseTokens;
  const volumeHit = metrics.newFoldTokens >= cfg.subTurnHardFoldTokens;
  if (noiseHit || volumeHit || hitCeiling) {
    return {
      shouldTrigger: true,
      triggerSource: "sub-turn",
      triggerBasis: basisTag,
      reason: hitCeiling ? "subturn-capacity-ceiling" : (noiseHit ? "subturn-noise" : "subturn-volume"),
      shadow,
      metrics,
      pressureRatio,
    };
  }
  return {
    shouldTrigger: false,
    triggerSource: null,
    triggerBasis: basisTag,
    reason: "subturn-healthy",
    shadow,
    metrics,
    pressureRatio,
  };
}

export default {
  DEFAULT_SNR_CONFIG,
  readTriggerConfig,
  writeTriggerConfig,
  measureSpanSnr,
  evaluateSnrTrigger,
  evaluateSubTurnTrigger,
};
