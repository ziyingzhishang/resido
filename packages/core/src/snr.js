/** lib/snr.js — Resido Foldable-Span SNR & cold-start trigger evaluator (zero-LLM, O(N) <1ms). */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "./paths.js";
import { SETTINGS_BOUNDS, readConfigSection, writeConfigSection } from "./config.js";
import { selectShadowSpan, selectSubTurnShadowSpan, isCheckpointEvent, isContextLedgerCheckpointEvent, isRealUserEvent } from "./compact.js";
import { estimateTokens, computeKvRebuildCoef, evaluateKvMutationRoi } from "./tokens.js";
import { inspectEventMedia } from "./media.js";
import { resolveProviderKvProfile, computeTaskChangePoint, detectThrashingLoop, shouldDeferForProviderKv } from "./kv_profile.js";

export const TOOL_SIGNAL_CAP_CHARS = 240;
export const TOOL_CALL_ARGS_CAP_CHARS = 200;
/** 领域规范唯一真源：宿主官方硬压缩墙（50%）、默认回退上下文窗（128K）与甜点区绝对 Token 健康带。 */
export const OFFICIAL_HARD_CEILING = 0.50;
export const DEFAULT_CONTEXT_WINDOW = 128000;
export const HEALTH_BAND_SWEET_MIN = 25000;
export const HEALTH_BAND_ELEVATED_MAX = 160000;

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
  tailTokenBudget: 24000,             // v0.5 Iter 3：跨轮动态尾窗 Token 上限（0=固定轮数；自动防止 80k 巨轮拖死折叠并保留短对话连续性）
  preDistillEnabled: true,            // Iter 6：助手答复结束后后台预蒸馏下轮可折叠区，消除 10-16s 换页滞后
  subTurnEnabled: true,               // Iter 6：超长单轮（step >= 12）分段换页，压平 234k-867k 单轮峰值
  subTurnMinStep: 12,                 // 单轮分段换页最小步数门槛
  subTurnNoiseTokens: 40000,          // 单轮分段换页可回收噪声门槛
  subTurnHardFoldTokens: 55000,       // 单轮分段换页硬折叠体积门槛（即使高 SNR 也防撞墙）
  subTurnRetainSteps: 6,              // 单轮分段换页尾部原样保留步数
  subTurnCooldownSec: 90,             // 同会话两次单轮分段换页最小间隔（秒，保 KV Cache）
  subTurnEarlyStep: 6,                // v0.7：复合 (step × volume) 提前分段步数下限
  subTurnEarlySpanTokens: 35000,      // v0.7：step >= 6 且单轮可折叠区 >= 35k tok 提前止暴
  maxShadowImages: 4,                 // v0.3：可折叠区间内活跃未卸载图片数软帽（达到即触发治理防撞厂商图数上限）
  protectUserTurnImages: true,        // v0.3：超长单轮 sub-turn 换页硬保护当轮含参考图的用户消息
  elasticWindowEnabled: true,         // v0.7：窗口弹性缩放（200k 锚点零回归）+ 超大窗低水位静默 + 软性 KV 回本保护
  elasticAnchorWindow: 200000,        // v0.7：基准锚点窗口（<=200k 保持 scale=1.0 零回归）
  lowPressureDeadzoneRatio: 0.18,     // v0.7：超大窗（>200k）低水位静默区（r < 18% 且噪声 < deadzoneNoiseCapTokens）
  deadzoneNoiseCapTokens: 24000,      // v0.7：低水位静默与 KV 延迟的绝对噪声豁免上限
  kvRoiGateEnabled: true,             // v0.7：大前缀小噪声换页的软性 KV 回本门控
  kvPrefixMinTokens: 24000,           // v0.7：仅当现有前缀 >= 24k tok 时才评估 KV 重建回本
  kvBreakEvenMaxTurns: 4,             // v0.7：预计回本轮数 > 4 轮时延后换页（受绝对噪声与 55% 占用软帽穿透）
});

/** 计算窗口弹性缩放系数（200k 及以下严格为 1.0，超大窗按 sqrt(W/W0) 缓升并封顶 2.2）。 */
export function computeWindowElasticScale(contextWindow, cfg = DEFAULT_SNR_CONFIG) {
  if (cfg && cfg.elasticWindowEnabled === false) return 1;
  const anchor = Math.max(64000, Number(cfg && cfg.elasticAnchorWindow) || DEFAULT_SNR_CONFIG.elasticAnchorWindow);
  const w = Number(contextWindow);
  if (!Number.isFinite(w) || w <= anchor) return 1;
  const raw = Math.sqrt(w / anchor);
  return Number(Math.max(1, Math.min(2.2, raw)).toFixed(3));
}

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

const TRIGGER_LEGACY_SPECS = Object.freeze([
  { file: "trigger.json", kind: "json" },
  { file: "cadence.json", kind: "json" },
]);

/**
 * 读取触发策略配置：经 @resido/core/config 统一读取 settings.json[trigger]（兼容 trigger.json / cadence.json，较新 mtime 优先）。
 * - v2 生产默认（defaultMode="snr"）：若仅存在旧 cadence.json 且未显式声明 mode="turns"，自动升格为 mode="snr"（沿用其 enabled）；
 * - v1 兼容路径（defaultMode="turns"）：若存在旧 cadence.json 且无 trigger.json，沿用旧 turns 语义，确保回归测试 100% 兼容。
 */
export function readTriggerConfig(bridgeDir, opts = {}) {
  const defaultMode = opts && opts.defaultMode === "turns" ? "turns" : "snr";
  const sec = readConfigSection(bridgeDir, "trigger", TRIGGER_LEGACY_SPECS);
  const raw = (sec.raw && typeof sec.raw === "object") ? sec.raw : null;
  const source = sec.source;
  const j = raw || {};
  let mode = defaultMode;
  if (j.mode === "snr" || j.mode === "turns") {
    mode = j.mode;
  } else if (source === "cadence.json" && defaultMode === "turns") {
    mode = "turns";
  }
  const B = SETTINGS_BOUNDS;
  const val = {
    source,
    enabled: j.enabled !== false,
    mode,
    turns: Math.round(clampNum(j.turns, DEFAULT_SNR_CONFIG.turns, B.cadTurns[0], B.cadTurns[1])),
    snrThreshold: clampNum(j.snrThreshold, DEFAULT_SNR_CONFIG.snrThreshold, B.snrPct[0] / 100, B.snrPct[1] / 100),
    minNoiseTokens: Math.round(clampNum(j.minNoiseTokens, DEFAULT_SNR_CONFIG.minNoiseTokens, B.minNoise[0], B.minNoise[1])),
    coldStartNoiseTokens: Math.round(clampNum(j.coldStartNoiseTokens, DEFAULT_SNR_CONFIG.coldStartNoiseTokens, B.coldNoise[0], B.coldNoise[1])),
    coldStartFoldTokens: Math.round(clampNum(j.coldStartFoldTokens, DEFAULT_SNR_CONFIG.coldStartFoldTokens, 1000, 150000)),
    maxFoldTokens: Math.round(clampNum(j.maxFoldTokens, DEFAULT_SNR_CONFIG.maxFoldTokens, B.maxFold[0], B.maxFold[1])),
    pressureRatioCeiling: clampNum(j.pressureRatioCeiling, DEFAULT_SNR_CONFIG.pressureRatioCeiling, B.capPct[0] / 100, B.capPct[1] / 100),
    minDeltaNoiseTokens: Math.round(clampNum(j.minDeltaNoiseTokens, DEFAULT_SNR_CONFIG.minDeltaNoiseTokens, 500, 100000)),
    minDeltaFoldTokens: Math.round(clampNum(j.minDeltaFoldTokens, DEFAULT_SNR_CONFIG.minDeltaFoldTokens, 1000, 150000)),
    minIntervalSec: Math.round(clampNum(j.minIntervalSec, DEFAULT_SNR_CONFIG.minIntervalSec, B.minGapSec[0], B.minGapSec[1])),
    earlyTurnStormNoiseTokens: Math.round(clampNum(j.earlyTurnStormNoiseTokens, DEFAULT_SNR_CONFIG.earlyTurnStormNoiseTokens, B.stormNoise[0], B.stormNoise[1])),
    keepRecentTurns: Math.round(clampNum(j.keepRecentTurns, DEFAULT_SNR_CONFIG.keepRecentTurns, B.keepRecentTurns[0], B.keepRecentTurns[1])),
    tailTokenBudget: Math.round(clampNum(j.tailTokenBudget, DEFAULT_SNR_CONFIG.tailTokenBudget, B.tailTokenBudget[0], B.tailTokenBudget[1])),
    preDistillEnabled: j.preDistillEnabled !== false,
    subTurnEnabled: j.subTurnEnabled !== false,
    subTurnMinStep: Math.round(clampNum(j.subTurnMinStep, DEFAULT_SNR_CONFIG.subTurnMinStep, 4, 60)),
    subTurnNoiseTokens: Math.round(clampNum(j.subTurnNoiseTokens, DEFAULT_SNR_CONFIG.subTurnNoiseTokens, 8000, 200000)),
    subTurnHardFoldTokens: Math.round(clampNum(j.subTurnHardFoldTokens, DEFAULT_SNR_CONFIG.subTurnHardFoldTokens, 12000, 250000)),
    subTurnRetainSteps: Math.round(clampNum(j.subTurnRetainSteps, DEFAULT_SNR_CONFIG.subTurnRetainSteps, 2, 16)),
    subTurnCooldownSec: Math.round(clampNum(j.subTurnCooldownSec, DEFAULT_SNR_CONFIG.subTurnCooldownSec, 0, 600)),
    subTurnEarlyStep: Math.round(clampNum(j.subTurnEarlyStep, DEFAULT_SNR_CONFIG.subTurnEarlyStep, 3, 20)),
    subTurnEarlySpanTokens: Math.round(clampNum(j.subTurnEarlySpanTokens, DEFAULT_SNR_CONFIG.subTurnEarlySpanTokens, 10000, 150000)),
    maxShadowImages: Math.round(clampNum(j.maxShadowImages, DEFAULT_SNR_CONFIG.maxShadowImages, B.maxShadowImages[0], B.maxShadowImages[1])),
    protectUserTurnImages: j.protectUserTurnImages !== false,
    elasticWindowEnabled: j.elasticWindowEnabled !== false,
    elasticAnchorWindow: Math.round(clampNum(j.elasticAnchorWindow, DEFAULT_SNR_CONFIG.elasticAnchorWindow, 64000, 500000)),
    lowPressureDeadzoneRatio: clampNum(j.lowPressureDeadzoneRatio, DEFAULT_SNR_CONFIG.lowPressureDeadzoneRatio, 0, 0.35),
    deadzoneNoiseCapTokens: Math.round(clampNum(j.deadzoneNoiseCapTokens, DEFAULT_SNR_CONFIG.deadzoneNoiseCapTokens, 6000, 120000)),
    kvRoiGateEnabled: j.kvRoiGateEnabled !== false,
    kvPrefixMinTokens: Math.round(clampNum(j.kvPrefixMinTokens, DEFAULT_SNR_CONFIG.kvPrefixMinTokens, 8000, 200000)),
    kvBreakEvenMaxTurns: clampNum(j.kvBreakEvenMaxTurns, DEFAULT_SNR_CONFIG.kvBreakEvenMaxTurns, 1, 20),
  };
  return val;
}

/** 持久化触发策略到统一 settings.json（v0.5.x 兼容镜像 trigger.json / cadence.json）。 */
export function writeTriggerConfig(bridgeDir, patch) {
  const cur = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
  const p = (patch && typeof patch === "object") ? patch : {};
  const B = SETTINGS_BOUNDS;
  const next = {
    enabled: p.enabled !== undefined ? !!p.enabled : cur.enabled,
    mode: (p.mode === "turns" || p.mode === "snr") ? p.mode : cur.mode,
    turns: Math.round(clampNum(p.turns !== undefined ? p.turns : cur.turns, cur.turns, B.cadTurns[0], B.cadTurns[1])),
    snrThreshold: clampNum(p.snrThreshold !== undefined ? p.snrThreshold : cur.snrThreshold, cur.snrThreshold, B.snrPct[0] / 100, B.snrPct[1] / 100),
    minNoiseTokens: Math.round(clampNum(p.minNoiseTokens !== undefined ? p.minNoiseTokens : cur.minNoiseTokens, cur.minNoiseTokens, B.minNoise[0], B.minNoise[1])),
    coldStartNoiseTokens: Math.round(clampNum(p.coldStartNoiseTokens !== undefined ? p.coldStartNoiseTokens : cur.coldStartNoiseTokens, cur.coldStartNoiseTokens, B.coldNoise[0], B.coldNoise[1])),
    coldStartFoldTokens: Math.round(clampNum(p.coldStartFoldTokens !== undefined ? p.coldStartFoldTokens : cur.coldStartFoldTokens, cur.coldStartFoldTokens, 1000, 150000)),
    maxFoldTokens: Math.round(clampNum(p.maxFoldTokens !== undefined ? p.maxFoldTokens : cur.maxFoldTokens, cur.maxFoldTokens, B.maxFold[0], B.maxFold[1])),
    pressureRatioCeiling: clampNum(p.pressureRatioCeiling !== undefined ? p.pressureRatioCeiling : cur.pressureRatioCeiling, cur.pressureRatioCeiling, B.capPct[0] / 100, B.capPct[1] / 100),
    minDeltaNoiseTokens: Math.round(clampNum(p.minDeltaNoiseTokens !== undefined ? p.minDeltaNoiseTokens : cur.minDeltaNoiseTokens, cur.minDeltaNoiseTokens, 500, 100000)),
    minDeltaFoldTokens: Math.round(clampNum(p.minDeltaFoldTokens !== undefined ? p.minDeltaFoldTokens : cur.minDeltaFoldTokens, cur.minDeltaFoldTokens, 1000, 150000)),
    minIntervalSec: Math.round(clampNum(p.minIntervalSec !== undefined ? p.minIntervalSec : cur.minIntervalSec, cur.minIntervalSec, B.minGapSec[0], B.minGapSec[1])),
    earlyTurnStormNoiseTokens: Math.round(clampNum(p.earlyTurnStormNoiseTokens !== undefined ? p.earlyTurnStormNoiseTokens : cur.earlyTurnStormNoiseTokens, cur.earlyTurnStormNoiseTokens, B.stormNoise[0], B.stormNoise[1])),
    keepRecentTurns: Math.round(clampNum(p.keepRecentTurns !== undefined ? p.keepRecentTurns : cur.keepRecentTurns, cur.keepRecentTurns, B.keepRecentTurns[0], B.keepRecentTurns[1])),
    tailTokenBudget: Math.round(clampNum(p.tailTokenBudget !== undefined ? p.tailTokenBudget : cur.tailTokenBudget, cur.tailTokenBudget, B.tailTokenBudget[0], B.tailTokenBudget[1])),
    preDistillEnabled: p.preDistillEnabled !== undefined ? !!p.preDistillEnabled : cur.preDistillEnabled,
    subTurnEnabled: p.subTurnEnabled !== undefined ? !!p.subTurnEnabled : cur.subTurnEnabled,
    subTurnMinStep: Math.round(clampNum(p.subTurnMinStep !== undefined ? p.subTurnMinStep : cur.subTurnMinStep, cur.subTurnMinStep, 4, 60)),
    subTurnNoiseTokens: Math.round(clampNum(p.subTurnNoiseTokens !== undefined ? p.subTurnNoiseTokens : cur.subTurnNoiseTokens, cur.subTurnNoiseTokens, 8000, 200000)),
    subTurnHardFoldTokens: Math.round(clampNum(p.subTurnHardFoldTokens !== undefined ? p.subTurnHardFoldTokens : cur.subTurnHardFoldTokens, cur.subTurnHardFoldTokens, 12000, 250000)),
    subTurnRetainSteps: Math.round(clampNum(p.subTurnRetainSteps !== undefined ? p.subTurnRetainSteps : cur.subTurnRetainSteps, cur.subTurnRetainSteps, 2, 16)),
    subTurnCooldownSec: Math.round(clampNum(p.subTurnCooldownSec !== undefined ? p.subTurnCooldownSec : cur.subTurnCooldownSec, cur.subTurnCooldownSec, 0, 600)),
    subTurnEarlyStep: Math.round(clampNum(p.subTurnEarlyStep !== undefined ? p.subTurnEarlyStep : cur.subTurnEarlyStep, cur.subTurnEarlyStep, 3, 20)),
    subTurnEarlySpanTokens: Math.round(clampNum(p.subTurnEarlySpanTokens !== undefined ? p.subTurnEarlySpanTokens : cur.subTurnEarlySpanTokens, cur.subTurnEarlySpanTokens, 10000, 150000)),
    maxShadowImages: Math.round(clampNum(p.maxShadowImages !== undefined ? p.maxShadowImages : cur.maxShadowImages, cur.maxShadowImages, B.maxShadowImages[0], B.maxShadowImages[1])),
    protectUserTurnImages: p.protectUserTurnImages !== undefined ? !!p.protectUserTurnImages : cur.protectUserTurnImages,
    elasticWindowEnabled: p.elasticWindowEnabled !== undefined ? !!p.elasticWindowEnabled : cur.elasticWindowEnabled,
    elasticAnchorWindow: Math.round(clampNum(p.elasticAnchorWindow !== undefined ? p.elasticAnchorWindow : cur.elasticAnchorWindow, cur.elasticAnchorWindow, 64000, 500000)),
    lowPressureDeadzoneRatio: clampNum(p.lowPressureDeadzoneRatio !== undefined ? p.lowPressureDeadzoneRatio : cur.lowPressureDeadzoneRatio, cur.lowPressureDeadzoneRatio, 0, 0.35),
    deadzoneNoiseCapTokens: Math.round(clampNum(p.deadzoneNoiseCapTokens !== undefined ? p.deadzoneNoiseCapTokens : cur.deadzoneNoiseCapTokens, cur.deadzoneNoiseCapTokens, 6000, 120000)),
    kvRoiGateEnabled: p.kvRoiGateEnabled !== undefined ? !!p.kvRoiGateEnabled : cur.kvRoiGateEnabled,
    kvPrefixMinTokens: Math.round(clampNum(p.kvPrefixMinTokens !== undefined ? p.kvPrefixMinTokens : cur.kvPrefixMinTokens, cur.kvPrefixMinTokens, 8000, 200000)),
    kvBreakEvenMaxTurns: clampNum(p.kvBreakEvenMaxTurns !== undefined ? p.kvBreakEvenMaxTurns : cur.kvBreakEvenMaxTurns, cur.kvBreakEvenMaxTurns, 1, 20),
  };
  const extraLegacyMirrors = [{
    file: "cadence.json",
    value: { enabled: next.enabled, mode: next.mode, turns: next.turns },
  }];
  if (p.enabled !== undefined) {
    extraLegacyMirrors.push({
      file: "distill_switch",
      kind: "text",
      text: (next.enabled ? "on" : "off") + "\n",
    });
  }
  writeConfigSection(bridgeDir, "trigger", next, {
    legacyFile: "trigger.json",
    extraLegacyMirrors,
  });
  return { source: "settings.json", ...next };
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
 * v0.5 Iter 2：从单条会话事件提取厂商精确返回的 usage（兼容 DSH / DeepSeek / OpenAI / Anthropic 字段形态）。
 * 自动识别 additive（inputTokens=未命中 + cacheReadTokens=命中，如 DSH/Anthropic）与 inclusive（prompt_tokens 含 cached，如 OpenAI）。
 */
export function extractEventUsage(ev) {
  if (!ev || typeof ev !== "object") return null;
  const d = (ev.data && typeof ev.data === "object") ? ev.data : ev;
  const u = d.usage || (d.message && d.message.usage) || (d.response && d.response.usage) || null;
  if (!u || typeof u !== "object") return null;

  const num = (v) => {
    const n = Number(v);
    return (Number.isFinite(n) && n >= 0) ? Math.round(n) : null;
  };
  const inputRaw = num(u.inputTokens ?? u.promptTokens ?? u.prompt_tokens ?? u.input_tokens ?? (u.prompt && u.prompt.tokens));
  const outputRaw = num(u.outputTokens ?? u.completionTokens ?? u.completion_tokens ?? u.output_tokens ?? (u.completion && u.completion.tokens));
  const totalRaw = num(u.totalTokens ?? u.total_tokens);
  const cacheReadRaw = num(
    u.cacheReadTokens ?? u.cachedInputTokens ?? u.cachedTokens ?? u.cacheReadInputTokens
    ?? u.cached_input_tokens ?? u.cache_read_tokens ?? u.cached_tokens ?? u.cache_read_input_tokens
    ?? (u.promptTokensDetails && u.promptTokensDetails.cachedTokens)
    ?? (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens)
    ?? (u.inputTokenDetails && u.inputTokenDetails.cacheReadTokens)
  );
  const cacheWriteRaw = num(
    u.cacheWriteTokens ?? u.cacheCreationTokens ?? u.cacheCreationInputTokens
    ?? u.cache_creation_tokens ?? u.cache_write_tokens ?? u.cache_creation_input_tokens
    ?? (u.inputTokenDetails && u.inputTokenDetails.cacheWriteTokens)
  );

  const inp = inputRaw || 0;
  const out = outputRaw || 0;
  const tot = totalRaw || 0;
  const cRead = cacheReadRaw || 0;
  const cWrite = cacheWriteRaw || 0;
  const hasCacheField = cacheReadRaw !== null || cacheWriteRaw !== null;
  const isAiSdkV6Inclusive = !!(u.inputTokenDetails && typeof u.inputTokenDetails === "object");
  const hasAnthropicExclusiveField = !isAiSdkV6Inclusive && (
    u.cacheReadTokens != null || u.cache_read_tokens != null
    || u.cacheReadInputTokens != null || u.cache_read_input_tokens != null
    || cWrite > 0
  );

  let promptTokens = 0;
  if (tot > 0 && tot >= out) {
    const promptFromTotal = tot - out;
    const additive = inp + cRead + cWrite;
    const tol = Math.max(8, Math.round(promptFromTotal * 0.02));
    if (additive > 0 && Math.abs(additive - promptFromTotal) <= tol) {
      promptTokens = additive;
    } else if (inp > 0 && inp >= cRead && Math.abs(inp - promptFromTotal) <= tol) {
      promptTokens = inp;
    } else {
      promptTokens = Math.max(promptFromTotal, inp, cRead);
    }
  } else if (inp > 0 || cRead > 0 || cWrite > 0) {
    if (hasAnthropicExclusiveField || (cRead > 0 && inp < cRead)) {
      promptTokens = inp + cRead + cWrite;
    } else {
      promptTokens = inp + cWrite;
    }
  }
  if (promptTokens <= 0) return null;
  const cacheHitRatio = hasCacheField
    ? Number(Math.min(1, Math.max(0, cRead / promptTokens)).toFixed(4))
    : null;
  return {
    promptTokens,
    outputTokens: out,
    totalTokens: tot > 0 ? tot : (promptTokens + out),
    cacheReadTokens: cRead,
    cacheWriteTokens: cWrite,
    cacheHitRatio,
  };
}

/**
 * v0.5 Iter 2：反向扫描活 surface 最新一条含厂商精确 usage 的 assistant/message，叠加其后新增事件估算，
 * 输出零成本精确上下文占用（basis="session-usage"）与实时 KV Cache 命中率。
 */
export function measureSurfaceUsage(nodes, eventAt) {
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof eventAt !== "function") {
    return { found: false, seq: null, promptTokens: 0, deltaTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheHitRatio: null, recentPeakCacheHitRatio: null };
  }
  // 找出当前 surface 上最新一次换页 checkpoint 的 seq：
  // 换页保留的旧尾轮 assistant/message 其 seq < latestCheckpointSeq，携带的是换页前旧账，不可误采信为换页后占用。
  let latestCheckpointSeq = -1;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const seq = Number(nodes[i]);
    const ev = eventAt(nodes[i]);
    if (ev && isCheckpointEvent(ev) && Number.isFinite(seq) && seq > latestCheckpointSeq) {
      latestCheckpointSeq = seq;
    }
  }
  let latest = null;
  let recentPeak = null;
  let usageSeen = 0;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const seq = nodes[i];
    if (latestCheckpointSeq >= 0 && Number.isFinite(Number(seq)) && Number(seq) < latestCheckpointSeq) {
      continue;
    }
    const ev = eventAt(seq);
    if (!ev || ev.type !== "assistant/message") continue;
    const u = extractEventUsage(ev);
    if (!u || u.promptTokens <= 0) continue;
    if (u.cacheHitRatio !== null && (recentPeak === null || u.cacheHitRatio > recentPeak)) {
      recentPeak = u.cacheHitRatio;
    }
    if (!latest) {
      const tailSeqs = nodes.slice(i + 1);
      const deltaTokens = tailSeqs.length > 0 ? measureSpanSnr(tailSeqs, eventAt).totalFoldTokens : 0;
      const totalTokens = u.promptTokens + u.outputTokens + deltaTokens;
      latest = {
        found: true,
        seq,
        promptTokens: u.promptTokens,
        outputTokens: u.outputTokens,
        deltaTokens,
        totalTokens,
        cacheReadTokens: u.cacheReadTokens,
        cacheHitRatio: u.cacheHitRatio,
      };
    }
    usageSeen += 1;
    if (usageSeen >= 6) break;
  }
  if (!latest) {
    return { found: false, seq: null, promptTokens: 0, deltaTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheHitRatio: null, recentPeakCacheHitRatio: null };
  }
  return { ...latest, recentPeakCacheHitRatio: recentPeak };
}

/**
 * v0.5 Iter 2：按「绝对 Token 甜点区（25k–160k）+ 相对占比红线」综合判定会话健康水位，
 * 消除 1M 超大窗上 5%～15%（50k–150k tok）被误读为异常的百分比错觉。
 */
export function classifyContextHealthBand({
  pressureTokens = null,
  contextWindow = null,
  pressureCeiling = DEFAULT_SNR_CONFIG.pressureRatioCeiling,
  deadzoneSuppressed = false,
  kvDeferred = false,
  shouldTrigger = false,
} = {}) {
  const tok = Number(pressureTokens);
  if (!Number.isFinite(tok) || tok <= 0) {
    return { band: "unknown", ratio: null };
  }
  const cw = Number(contextWindow) > 0 ? Number(contextWindow) : DEFAULT_CONTEXT_WINDOW;
  const ratio = Number((tok / cw).toFixed(4));
  const ceil = Number(pressureCeiling) > 0 ? Number(pressureCeiling) : DEFAULT_SNR_CONFIG.pressureRatioCeiling;
  if (ratio >= OFFICIAL_HARD_CEILING) return { band: "critical", ratio };
  if (ratio >= ceil || shouldTrigger) return { band: "elevated", ratio };
  if (deadzoneSuppressed || kvDeferred) return { band: "sweet-spot", ratio };
  if (tok > HEALTH_BAND_ELEVATED_MAX) return { band: "elevated", ratio };
  if (tok >= HEALTH_BAND_SWEET_MIN) return { band: "sweet-spot", ratio };
  return { band: "light", ratio };
}

/**
 * Resolve effective prompt-cache hit ratio from `measureSurfaceUsage()` output,
 * preserving `recentPeakCacheHitRatio` across transient cache misses.
 */
export function resolveEffectiveCacheHitRatio(usageSnap) {
  if (!usageSnap || !usageSnap.found) return null;
  if (usageSnap.recentPeakCacheHitRatio !== null && usageSnap.cacheHitRatio !== null) {
    return Math.max(usageSnap.cacheHitRatio, usageSnap.recentPeakCacheHitRatio);
  }
  return usageSnap.cacheHitRatio ?? usageSnap.recentPeakCacheHitRatio ?? null;
}

/**
 * Exclude untouched static system+tools prefix (~15k-45k tok) from KV suffix invalidation penalty
 * while preserving synthetic unit tests where `pressureTokens` >> stub event sizes.
 */
function estimateInvalidatedTailTokens(arr, shadow, eventAt, prefixTok, totalFoldTokens) {
  const rawSuffixTok = Math.max(0, prefixTok - totalFoldTokens);
  if (!shadow || !Number.isInteger(shadow.endIdx) || !Array.isArray(arr) || shadow.endIdx + 1 >= arr.length) return rawSuffixTok;
  const tailSeqs = arr.slice(shadow.endIdx + 1);
  if (!tailSeqs.length) return 0;
  const measuredTailTok = Math.max(0, Number(measureSpanSnr(tailSeqs, eventAt)?.totalFoldTokens) || 0);
  const residualPrefixTok = rawSuffixTok - measuredTailTok;
  return (residualPrefixTok >= 0 && residualPrefixTok <= 45000 && measuredTailTok > 0) ? measuredTailTok : rawSuffixTok;
}

/**
 * 评估一个活会话当前是否应由 SNR + 冷启 + 容量兜底机制触发主动换页。
 * 纯读取、无副作用，同时供 distill.js（在线判定）与 v2_api.js（工作台实时遥测）复用。
 */
export function evaluateSnrTrigger(opts) {
  const {
    nodes = [], eventAt = () => undefined, preserveSeqs = [], hasPriorCheckpoint = false, lastCheckpointAt = 0,
    pressureTokens = null, contextWindow = null, cacheHitRatio = null, model = null, provider = null,
    changePointScore = null, now = Date.now(), config = DEFAULT_SNR_CONFIG,
  } = opts || {};
  const provKv = resolveProviderKvProfile(model || provider);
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
  const elasticScale = computeWindowElasticScale(contextWindow, cfg);
  const isLargeWindow = cfg.elasticWindowEnabled !== false
    && Number(contextWindow) > Math.max(64000, Number(cfg.elasticAnchorWindow) || DEFAULT_SNR_CONFIG.elasticAnchorWindow);
  const effectiveThresholds = {
    minNoiseTokens: Math.round(cfg.minNoiseTokens * elasticScale),
    coldStartNoiseTokens: Math.round(cfg.coldStartNoiseTokens * elasticScale),
    coldStartFoldTokens: Math.round(cfg.coldStartFoldTokens * elasticScale),
    maxFoldTokens: Math.round(cfg.maxFoldTokens * elasticScale),
    minDeltaNoiseTokens: Math.round(cfg.minDeltaNoiseTokens * elasticScale),
    minDeltaFoldTokens: Math.round(cfg.minDeltaFoldTokens * elasticScale),
    earlyTurnStormNoiseTokens: Math.round(cfg.earlyTurnStormNoiseTokens * elasticScale),
    lowPressureDeadzoneRatio: isLargeWindow ? cfg.lowPressureDeadzoneRatio : 0,
    deadzoneNoiseCapTokens: cfg.deadzoneNoiseCapTokens,
    tailTokenBudget: cfg.tailTokenBudget > 0 ? Math.round(cfg.tailTokenBudget * elasticScale) : 0,
  };

  let effectiveKeepTurns = cfg.keepRecentTurns;
  let contractedEarlyTurn = false;
  let dynamicTailApplied = false;
  let shadow = selectShadowSpan(arr, eventAt, {
    keepRecentTurns: effectiveKeepTurns,
    preserveSeqs,
    tailTokenBudget: effectiveThresholds.tailTokenBudget,
  });
  if (shadow && !shadow.skipped && Number.isInteger(shadow.effectiveKeepTurns)) {
    effectiveKeepTurns = shadow.effectiveKeepTurns;
    dynamicTailApplied = !!shadow.dynamicTailApplied;
  }

  // 冷启 C 动态保底收缩：仅当 keepRecentTurns>1 无可折叠区、且已进入第 2 轮（realTurns >= 2，绝不切在途第 1 轮），
  // 且已结束的第 1 轮噪声 >= effectiveThresholds.earlyTurnStormNoiseTokens 时，允许临时收缩到 keepRecentTurns=1 折叠第 1 轮。
  if ((!shadow || shadow.skipped) && effectiveKeepTurns > 1 && realTurns >= 2) {
    const probe = selectShadowSpan(arr, eventAt, { keepRecentTurns: 1, preserveSeqs });
    if (probe && !probe.skipped) {
      const m1 = measureSpanSnr(probe.shadowedSeqs, eventAt);
      if (m1.noiseTokens >= effectiveThresholds.earlyTurnStormNoiseTokens) {
        shadow = probe;
        effectiveKeepTurns = 1;
        contractedEarlyTurn = true;
      }
    }
  }

    const explicitHit = (cacheHitRatio !== null && cacheHitRatio !== undefined && Number.isFinite(Number(cacheHitRatio)))
    ? Math.min(1, Math.max(0, Number(cacheHitRatio)))
    : null;
  const detectedUsage = explicitHit === null ? measureSurfaceUsage(arr, eventAt) : null;
  // 若最近 6 步内曾观测到高缓存命中（说明当前模型已开启 Prompt Caching），不因单步刚追加大日志或刚换页后的瞬时低读率误判为“无缓存”
  const detectedHit = resolveEffectiveCacheHitRatio(detectedUsage);
  const effectiveCacheHitRatio = explicitHit !== null ? explicitHit : detectedHit;

  const obsSample = (arr.length >= 6 && typeof eventAt === "function") ? arr.slice(-30).map((s) => eventAt(s)).filter(Boolean) : null;
  const obsCp = changePointScore != null ? Number(changePointScore) : (obsSample && obsSample.length >= 6 ? computeTaskChangePoint(obsSample) : null);
  const obsThrash = (obsSample && obsSample.length >= 6) ? detectThrashingLoop(obsSample) : null;
  const base = {
    coldStart, hasOfficialCheckpointOnly, realTurns, checkpointsOnSurface, clCheckpointsOnSurface,
    officialCheckpointsOnSurface, effectiveKeepTurns, dynamicTailApplied, contractedEarlyTurn,
    pressureTokens: Number(pressureTokens) || null, contextWindow: Number(contextWindow) || null,
    pressureRatio, cacheHitRatio: effectiveCacheHitRatio, elasticScale, deadzoneSuppressed: false,
    kvDeferred: false, kvBreakEvenSteps: null, kvProfile: provKv,
    changePoint: obsCp != null ? { score: obsCp } : null,
    thrashing: obsThrash ? { detected: !!obsThrash.thrashing } : null, effectiveThresholds,
    hasFoldableSpan: !!(shadow && !shadow.skipped),
    shadow: (shadow && !shadow.skipped) ? shadow : null,
    thresholds: {
      snrThreshold: cfg.snrThreshold, minNoiseTokens: cfg.minNoiseTokens,
      coldStartNoiseTokens: cfg.coldStartNoiseTokens, coldStartFoldTokens: cfg.coldStartFoldTokens,
      maxFoldTokens: cfg.maxFoldTokens, pressureRatioCeiling: cfg.pressureRatioCeiling,
      minDeltaNoiseTokens: cfg.minDeltaNoiseTokens, minDeltaFoldTokens: cfg.minDeltaFoldTokens,
      minIntervalSec: cfg.minIntervalSec, earlyTurnStormNoiseTokens: cfg.earlyTurnStormNoiseTokens,
      keepRecentTurns: cfg.keepRecentTurns, maxShadowImages: cfg.maxShadowImages,
      protectUserTurnImages: cfg.protectUserTurnImages, elasticWindowEnabled: cfg.elasticWindowEnabled !== false,
      lowPressureDeadzoneRatio: effectiveThresholds.lowPressureDeadzoneRatio,
      deadzoneNoiseCapTokens: cfg.deadzoneNoiseCapTokens,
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
    + (elasticScale > 1 ? `,scale=${elasticScale}x` : "")
    + (pressureRatio !== null ? `,cap=${Math.round(pressureRatio * 100)}%` : "");
  const hitImageCap = cfg.maxShadowImages > 0 && metrics.activeImageCount >= cfg.maxShadowImages;
  const hitCeilingCap = pressureRatio !== null && pressureRatio >= cfg.pressureRatioCeiling;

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

  // v0.7 有界低水位静默区（仅对超大窗 W > 200k 启用；绝对噪声 >= deadzoneNoiseCapTokens、高体量、图数软帽、容量红线均穿透）
  const hitDeadzone = isLargeWindow
    && effectiveThresholds.lowPressureDeadzoneRatio > 0
    && pressureRatio !== null
    && pressureRatio < effectiveThresholds.lowPressureDeadzoneRatio
    && !hitCeilingCap
    && !hitImageCap
    && metrics.noiseTokens < effectiveThresholds.deadzoneNoiseCapTokens
    && metrics.newFoldTokens < effectiveThresholds.maxFoldTokens;

  // 软性 KV Cache 回本门控（v0.5 升级：统一调用 tokens.js evaluateKvMutationRoi 单一真源，并纳入蒸馏成本与热缓存冷启保护）
  const evalKvDeferral = (optsKv = {}) => {
    const allowColdStart = !!(optsKv && optsKv.allowColdStart);
    if (cfg.kvRoiGateEnabled === false) return null;
    if ((!allowColdStart && coldStart) || hitCeilingCap || hitImageCap) return null;
    // 若实测厂商明确未启用 Prompt Cache（cacheHitRatio < 5%），不存在缓存重建损失，不延后换页
    if (effectiveCacheHitRatio !== null && effectiveCacheHitRatio < 0.05) {
      return { breakEvenSteps: 0, defer: false, cacheHitRatio: effectiveCacheHitRatio };
    }
    const prefixTok = Number(pressureTokens) || 0;
    const minPrefix = Math.max(8000, Number(cfg.kvPrefixMinTokens) || DEFAULT_SNR_CONFIG.kvPrefixMinTokens);
    const maxBreakEven = Math.max(1, Number(cfg.kvBreakEvenMaxTurns) || DEFAULT_SNR_CONFIG.kvBreakEvenMaxTurns);
    // 超大窗低水位热缓存护栏：已实测热缓存（>= 50%）且处于低水位（r < 25%）时，按窗口比例抬高硬穿透门槛（默认 20% 窗口），
    // 防止 1M 窗口仅 15% 占用（如读十几份文档产生 70k 工具噪声）直接击穿 KV 回本门控导致血亏冷重建。
    const isWarmLowLargeWindow = isLargeWindow
      && effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50
      && pressureRatio !== null && pressureRatio < 0.25;
    const windowScaledNoiseBypass = isWarmLowLargeWindow
      ? Math.round(Number(contextWindow) * 0.20)
      : 0;
    // 冷启热缓存护栏：显式观测到热缓存（>= 50%）且处于低水位（r < 25%）时，保护热缓存不被小/中噪声击穿
    if (allowColdStart && coldStart) {
      const isWarmCold = effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50;
      if (!isWarmCold) return null;
      const hardBypassCold = Math.max(
        effectiveThresholds.minNoiseTokens * 2,
        Math.round(effectiveThresholds.deadzoneNoiseCapTokens * elasticScale),
        windowScaledNoiseBypass,
      );
      if (metrics.noiseTokens >= hardBypassCold) return null;
      if (pressureRatio !== null && pressureRatio < 0.25) {
        const cpEstCold = Math.min(2000, Math.max(400, Math.round(metrics.signalTokens * 0.6)));
        const distillEstCold = Math.min(16000, Math.round(metrics.totalFoldTokens * 0.65)) + cpEstCold * 3;
        const retainedTailCold = estimateInvalidatedTailTokens(arr, shadow, eventAt, prefixTok, metrics.totalFoldTokens);
        const roiCold = evaluateKvMutationRoi({
          invalidatedSuffixTokens: retainedTailCold + cpEstCold, savedTokens: Math.max(1, metrics.totalFoldTokens - cpEstCold),
          distillCostTokens: distillEstCold, cacheHitRatio: effectiveCacheHitRatio, cacheWriteMultiplier: provKv.cacheWriteMult, isPrune: false,
        });
        return {
          breakEvenSteps: roiCold.breakEvenSteps,
          rebuildPenalty: roiCold.rebuildPenalty,
          perTurnSavings: Math.max(1, metrics.totalFoldTokens - cpEstCold),
          cacheHitRatio: effectiveCacheHitRatio,
          defer: roiCold.breakEvenSteps > Math.min(1.5, maxBreakEven),
        };
      }
    }
    if (prefixTok < minPrefix) return null;
    if (pressureRatio !== null && pressureRatio >= 0.55) return null;
    const hardNoiseBypass = Math.max(
      effectiveThresholds.minNoiseTokens * 2,
      Math.round(effectiveThresholds.deadzoneNoiseCapTokens * elasticScale),
      windowScaledNoiseBypass,
    );
    if (metrics.noiseTokens >= hardNoiseBypass) return null;

    const cpEst = Math.min(2000, Math.max(400, Math.round(metrics.signalTokens * 0.6)));
    const retainedTailTok = estimateInvalidatedTailTokens(arr, shadow, eventAt, prefixTok, metrics.totalFoldTokens);
    const perTurnSavings = Math.max(1, metrics.totalFoldTokens - cpEst);
    // 仅在实测到热缓存（>= 50%）时把蒸馏开销一并计入回本步数；无实测 cacheHitRatio 时保持旧口径零回归
    const distillCostTokens = (effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50)
      ? (Math.min(16000, Math.round(metrics.totalFoldTokens * 0.65)) + cpEst * 3)
      : 0;
    const roi = evaluateKvMutationRoi({
      invalidatedSuffixTokens: retainedTailTok + cpEst, savedTokens: perTurnSavings,
      distillCostTokens, cacheHitRatio: effectiveCacheHitRatio, cacheWriteMultiplier: provKv.cacheWriteMult, isPrune: false,
    });
    const maxH = Math.max(1, Number(cfg.kvBreakEvenMaxTurns) || DEFAULT_SNR_CONFIG.kvBreakEvenMaxTurns);
    if (provKv.highWritePenalty && effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50) {
      const cp = obsCp != null ? obsCp : 0;
      const isThr = Boolean(obsThrash && obsThrash.thrashing);
      if (shouldDeferForProviderKv({ profile: provKv, cacheHitRatio: effectiveCacheHitRatio, pressureRatio: pressureRatio ?? 0, changePointScore: cp, isThrashing: isThr, hardCeiling: OFFICIAL_HARD_CEILING })) {
        return { breakEvenSteps: roi.breakEvenSteps, rebuildPenalty: roi.rebuildPenalty, perTurnSavings, cacheHitRatio: effectiveCacheHitRatio, defer: true, changePointScore: cp };
      }
    }
    if (roi.breakEvenSteps > maxH) {
      return {
        breakEvenSteps: roi.breakEvenSteps,
        rebuildPenalty: roi.rebuildPenalty,
        perTurnSavings,
        cacheHitRatio: effectiveCacheHitRatio,
        defer: true,
      };
    }
    return { breakEvenSteps: roi.breakEvenSteps, defer: false, cacheHitRatio: effectiveCacheHitRatio };
  };

  const checkProvCpDefer = () => {
    if (!provKv.highWritePenalty || hitCeilingCap || effectiveCacheHitRatio === null || effectiveCacheHitRatio < 0.50) return null;
    if (pressureRatio !== null && pressureRatio >= OFFICIAL_HARD_CEILING) return null;
    const cp = obsCp != null ? obsCp : 0;
    const isThr = Boolean(obsThrash && obsThrash.thrashing);
    if (shouldDeferForProviderKv({ profile: provKv, cacheHitRatio: effectiveCacheHitRatio, pressureRatio: pressureRatio ?? 0, changePointScore: cp, isThrashing: isThr, hardCeiling: OFFICIAL_HARD_CEILING })) {
      return { ...base, kvDeferred: true, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: `cp-defer(cp=${cp}):` + basisTag, reason: "kv-changepoint-deferred" };
    }
    return null;
  };
  // 臂 2（冷启 B 引导）：无 SQLite 换页基线且无表面 checkpoint，基于 live surface 实际噪声/体量/多图软帽立即建基
  if (coldStart) {
    if (metrics.noiseTokens >= effectiveThresholds.coldStartNoiseTokens || metrics.totalFoldTokens >= effectiveThresholds.coldStartFoldTokens
        || hitImageCap
        || hitCeilingCap) {
      if (hitDeadzone) {
        return {
          ...base,
          deadzoneSuppressed: true,
          metrics,
          shouldTrigger: false,
          triggerSource: null,
          triggerBasis: "deadzone:" + basisTag,
          reason: "low-pressure-deadzone",
        };
      }
      const coldKv = evalKvDeferral({ allowColdStart: true });
      if (coldKv && coldKv.defer === true) {
        return {
          ...base,
          kvDeferred: true,
          kvBreakEvenSteps: coldKv.breakEvenSteps,
          metrics,
          shouldTrigger: false,
          triggerSource: null,
          triggerBasis: `kv-defer-cold(H=${coldKv.breakEvenSteps}):` + basisTag,
          reason: "kv-roi-deferred",
        };
      }
      const cpCold = checkProvCpDefer();
      if (cpCold) return cpCold;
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
  if (!hitCeilingCap && !hitImageCap && metrics.noiseTokens < effectiveThresholds.minDeltaNoiseTokens && metrics.newFoldTokens < effectiveThresholds.minDeltaFoldTokens) {
    return { ...base, metrics, shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, reason: "below-delta-floor" };
  }

  // 臂 1（主力）：可折叠区间信噪比劣化 + 达到弹性可回收噪声底线，或活跃图片张数达软帽
  const hitPrimarySnr = (metrics.snr < cfg.snrThreshold && metrics.noiseTokens >= effectiveThresholds.minNoiseTokens) || hitImageCap;
  if (hitPrimarySnr) {
    if (hitDeadzone) {
      return {
        ...base,
        deadzoneSuppressed: true,
        metrics,
        shouldTrigger: false,
        triggerSource: null,
        triggerBasis: "deadzone:" + basisTag,
        reason: "low-pressure-deadzone",
      };
    }
    const kvCheck = evalKvDeferral();
    if (kvCheck && kvCheck.defer !== false) {
      return {
        ...base,
        kvDeferred: true,
        kvBreakEvenSteps: kvCheck.breakEvenSteps,
        metrics,
        shouldTrigger: false,
        triggerSource: null,
        triggerBasis: `kv-defer(H=${kvCheck.breakEvenSteps}):` + basisTag,
        reason: "kv-roi-deferred",
      };
    }
    const cpHit = checkProvCpDefer();
    if (cpHit) return cpHit;
    return {
      ...base,
      kvBreakEvenSteps: kvCheck ? kvCheck.breakEvenSteps : null,
      metrics,
      shouldTrigger: true,
      triggerSource: "snr-degraded",
      triggerBasis: (hitImageCap ? "media:" : "snr:") + basisTag,
      reason: hitImageCap ? "snr-media-image-cap" : (contractedEarlyTurn ? "snr-degraded-early-storm" : "snr-degraded"),
    };
  }

  // 臂 3（高信噪比容量兜底）：纯高质量长对话或窗口占用逼近官方 50% 压缩线
  if (metrics.newFoldTokens >= effectiveThresholds.maxFoldTokens || hitCeilingCap) {
    // v0.5：若未逼近容量红线（!hitCeilingCap）、处于热缓存低水位（r < 25%）且未达大窗/2x 巨量折叠体量，走 KV 回本门控避免大窗低水位误折
    const warmVolBypassCap = Math.max(
      effectiveThresholds.maxFoldTokens * 2,
      isLargeWindow ? Math.round(Number(contextWindow) * 0.22) : 0,
    );
    if (!hitCeilingCap
      && effectiveCacheHitRatio !== null && effectiveCacheHitRatio >= 0.50
      && pressureRatio !== null && pressureRatio < 0.25
      && metrics.newFoldTokens < warmVolBypassCap) {
      const kvCeil = evalKvDeferral();
      if (kvCeil && kvCeil.defer !== false) {
        return {
          ...base,
          kvDeferred: true,
          kvBreakEvenSteps: kvCeil.breakEvenSteps,
          metrics,
          shouldTrigger: false,
          triggerSource: null,
          triggerBasis: `kv-defer-vol(H=${kvCeil.breakEvenSteps}):` + basisTag,
          reason: "kv-roi-deferred",
        };
      }
    }
    const cpCeil = checkProvCpDefer();
    if (cpCeil) return cpCeil;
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
 * Iter 6 + v0.7 Iter 3：超长单轮分段换页（Sub-Turn Compaction）触发评估器。
 * - 常规路径：step >= subTurnMinStep (12) 且前半段噪声/折叠量/占用越线；
 * - v0.7 复合路径：step >= subTurnEarlyStep (6) 且单轮可折叠区已爆发至 >= subTurnEarlySpanTokens (35k) 或逼近占用红线时提前止暴；
 * 严格保护尾部活跃步与 tool-call 配对完整性。
 */
export function evaluateSubTurnTrigger(opts) {
  const {
    nodes, eventAt, step = 0, config = DEFAULT_SNR_CONFIG, contextWindow = null, pressureTokens = null,
    cacheHitRatio = null, model = null, provider = null, changePointScore = null,
    lastSubTurnAt = 0, preserveSeqs = null, now = Date.now(),
  } = opts || {};
  const provKv = resolveProviderKvProfile(model || provider);
  const cfg = { ...DEFAULT_SNR_CONFIG, ...(config || {}) };
  if (!cfg.enabled || !cfg.subTurnEnabled) {
    return { shouldTrigger: false, reason: "subturn-disabled", shadow: null, metrics: null };
  }
  const curStep = Number(step);
  const earlyStep = Math.max(3, Math.min(cfg.subTurnMinStep, Number(cfg.subTurnEarlyStep) || DEFAULT_SNR_CONFIG.subTurnEarlyStep));
  if (!Number.isFinite(curStep) || curStep < earlyStep) {
    return { shouldTrigger: false, reason: "below-min-step", shadow: null, metrics: null };
  }
  const isEarlyProbe = curStep < cfg.subTurnMinStep;
  if (cfg.subTurnCooldownSec > 0 && lastSubTurnAt > 0 && ((now - lastSubTurnAt) / 1000) < cfg.subTurnCooldownSec) {
    return { shouldTrigger: false, reason: "subturn-cooldown", shadow: null, metrics: null };
  }
  const arr = Array.isArray(nodes) ? nodes : [];
  const elasticScale = computeWindowElasticScale(contextWindow, cfg);
  const shadow = selectSubTurnShadowSpan(arr, eventAt, {
    retainTailSteps: isEarlyProbe ? Math.min(cfg.subTurnRetainSteps, 3) : cfg.subTurnRetainSteps,
    minFoldSteps: isEarlyProbe ? 3 : Math.max(4, Math.min(6, cfg.subTurnRetainSteps)),
    protectUserTurnImages: cfg.protectUserTurnImages !== false,
    preserveSeqs,
  });
  if (!shadow) {
    return { shouldTrigger: false, reason: isEarlyProbe ? "below-min-step" : "no-subturn-span", shadow: null, metrics: null };
  }
  const metrics = { ...measureSpanSnr(shadow.shadowedSeqs, eventAt), scope: "subturn-shadow" };
  const pressureRatio = (Number(contextWindow) > 0 && Number(pressureTokens) > 0)
    ? (Number(pressureTokens) / Number(contextWindow)) : null;
  const hitCeiling = pressureRatio !== null && pressureRatio >= cfg.pressureRatioCeiling;
  let effectiveCacheHitRatio = (cacheHitRatio !== null && cacheHitRatio !== undefined && Number.isFinite(Number(cacheHitRatio)))
    ? Math.max(0, Math.min(1, Number(cacheHitRatio)))
    : null;
  if (effectiveCacheHitRatio === null && arr.length > 0 && typeof eventAt === "function") {
    effectiveCacheHitRatio = resolveEffectiveCacheHitRatio(measureSurfaceUsage(arr, eventAt));
  }
  const basisTag = `subturn:step=${curStep},foldSteps=${shadow.foldedSteps},snr=${metrics.snr.toFixed(2)},noise=${metrics.noiseTokens},fold=${metrics.newFoldTokens}`
    + (elasticScale > 1 ? `,scale=${elasticScale}x` : "")
    + (pressureRatio !== null ? `,cap=${Math.round(pressureRatio * 100)}%` : "");

  const stObsSample = (arr.length >= 6 && typeof eventAt === "function") ? arr.slice(-30).map((s) => eventAt(s)).filter(Boolean) : null;
  const stCp = changePointScore != null ? Number(changePointScore) : (stObsSample && stObsSample.length >= 6 ? computeTaskChangePoint(stObsSample) : null);
  const stThrash = (stObsSample && stObsSample.length >= 6) ? detectThrashingLoop(stObsSample) : null;
  const stMeta = { kvProfile: provKv, changePoint: stCp != null ? { score: stCp } : null, thrashing: stThrash ? { detected: !!stThrash.thrashing } : null };
  // Wave A：热缓存低水位 sub-turn KV-ROI 保护（仅实测 cacheHitRatio >= 0.50 且未逼近压力天花板时介入）
  const maybeDeferSubTurnKv = () => {
    if (hitCeiling || cfg.kvRoiGateEnabled === false) return null;
    if (effectiveCacheHitRatio === null || effectiveCacheHitRatio < 0.50) return null;
    const isLargeWindow = elasticScale > 1 && Number(contextWindow) > 0;
    const lowLargeWin = isLargeWindow
      && pressureRatio !== null && pressureRatio < 0.28
      && metrics.noiseTokens < Math.round(Number(contextWindow) * 0.20);
    const lowNormalWin = pressureRatio !== null && pressureRatio < 0.25
      && metrics.noiseTokens < Math.round(cfg.subTurnNoiseTokens * elasticScale * 2);
    if (!lowLargeWin && !lowNormalWin) return null;
    const retainedTailTok = estimateInvalidatedTailTokens(arr, shadow, eventAt, Number(pressureTokens) || 0, metrics.totalFoldTokens);
    const cpEst = Math.min(2000, Math.max(400, Math.round(metrics.signalTokens * 0.6)));
    const distillCostTokens = Math.min(16000, Math.round(metrics.totalFoldTokens * 0.65)) + cpEst * 3;
    const roi = evaluateKvMutationRoi({
      invalidatedSuffixTokens: retainedTailTok + cpEst, savedTokens: Math.max(1, metrics.totalFoldTokens - cpEst),
      distillCostTokens, cacheHitRatio: effectiveCacheHitRatio, cacheWriteMultiplier: provKv.cacheWriteMult, isPrune: false,
    });
    const maxH = Math.max(1, Number(cfg.kvBreakEvenMaxTurns) || DEFAULT_SNR_CONFIG.kvBreakEvenMaxTurns);
    const cpDef = (provKv.highWritePenalty && effectiveCacheHitRatio >= 0.50) ? shouldDeferForProviderKv({
      profile: provKv, cacheHitRatio: effectiveCacheHitRatio, pressureRatio: pressureRatio ?? 0,
      changePointScore: stCp != null ? stCp : 0, isThrashing: Boolean(stThrash && stThrash.thrashing), hardCeiling: OFFICIAL_HARD_CEILING,
    }) : false;
    if (cpDef || roi.breakEvenSteps > maxH) {
      return {
        shouldTrigger: false, triggerSource: null, kvDeferred: true, kvBreakEvenSteps: roi.breakEvenSteps, ...stMeta,
        triggerBasis: `kv-defer-subturn(H=${roi.breakEvenSteps}):` + basisTag, reason: "subturn-kv-roi-deferred",
        shadow: null, metrics, pressureRatio, elasticScale,
      };
    }
    return null;
  };

  if (isEarlyProbe) {
    const effEarlySpan = Math.round((Number(cfg.subTurnEarlySpanTokens) || DEFAULT_SNR_CONFIG.subTurnEarlySpanTokens) * elasticScale);
    const largeWinLowPressure = elasticScale > 1 && pressureRatio !== null && pressureRatio < 0.22;
    const earlyStormHit = metrics.newFoldTokens >= effEarlySpan && !largeWinLowPressure;
    if (earlyStormHit || hitCeiling) {
      const deferred = maybeDeferSubTurnKv();
      if (deferred) return deferred;
      return {
        shouldTrigger: true, triggerSource: "sub-turn", triggerBasis: basisTag, ...stMeta,
        reason: hitCeiling ? "subturn-capacity-ceiling" : "subturn-early-storm",
        shadow, metrics, pressureRatio, elasticScale,
      };
    }
    return {
      shouldTrigger: false,
      triggerSource: null,
      triggerBasis: basisTag,
      reason: "below-min-step",
      shadow: null,
      metrics,
      pressureRatio,
      elasticScale,
    };
  }

  const effSubNoise = Math.round(cfg.subTurnNoiseTokens * elasticScale);
  const effSubHardFold = Math.round(cfg.subTurnHardFoldTokens * elasticScale);
  const noiseHit = metrics.snr < Math.max(cfg.snrThreshold, 0.45) && metrics.noiseTokens >= effSubNoise;
  const volumeHit = metrics.newFoldTokens >= effSubHardFold;
  if (noiseHit || volumeHit || hitCeiling) {
    const deferred = maybeDeferSubTurnKv();
    if (deferred) return deferred;
    return {
      shouldTrigger: true, triggerSource: "sub-turn", triggerBasis: basisTag, ...stMeta,
      reason: hitCeiling ? "subturn-capacity-ceiling" : (noiseHit ? "subturn-noise" : "subturn-volume"),
      shadow, metrics, pressureRatio, elasticScale,
    };
  }
  return {
    shouldTrigger: false, triggerSource: null, triggerBasis: basisTag, ...stMeta,
    reason: "subturn-healthy", shadow, metrics, pressureRatio, elasticScale,
  };
}

export default {
  OFFICIAL_HARD_CEILING,
  DEFAULT_CONTEXT_WINDOW,
  HEALTH_BAND_SWEET_MIN,
  HEALTH_BAND_ELEVATED_MAX,
  DEFAULT_SNR_CONFIG,
  computeWindowElasticScale,
  readTriggerConfig,
  writeTriggerConfig,
  measureSpanSnr,
  extractEventUsage,
  measureSurfaceUsage,
  resolveEffectiveCacheHitRatio,
  classifyContextHealthBand,
  evaluateSnrTrigger,
  evaluateSubTurnTrigger,
};
