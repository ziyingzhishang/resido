/**
 * snr_metrics.js — SNR config SSOT, span signal/noise measurement, provider usage extraction & health band classification.
 * Split from snr.js (Wave 16A) with zero circular imports.
 */
import { SETTINGS_BOUNDS, readConfigSection, writeConfigSection } from "./config.js";
import { isCheckpointEvent, isRealUserEvent } from "./compact.js";
import { estimateTokens } from "./tokens.js";
import { inspectEventMedia } from "./media.js";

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
  return {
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
        // 宿主历史重注入（skill-catalog / runtime-context / 宿主记忆快照 / time-context 等）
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
