/** lib/pruner.js — ContextLedger v2.3 轮内已消费大工具结果安全瘦身器（零 LLM 成本，<2ms）。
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
 * 四重安全不变量：
 *   1. 已消费保护：仅瘦身「其后已有至少 1 条 assistant/message」的 tool/result（证明模型已阅读并消化）；
 *   2. 活跃尾窗保护：最近 keepRecentToolResults（默认 4）条 tool/result 永不瘦身；
 *   3. 批量噪声闸（保 KV Cache）：仅当本批可回收净 token >= triggerNoiseTokens（默认 12,000 tok）时才批量执行一次，
 *      避免每步都改前缀击穿 KV Cache；
 *   4. 幂等与 Unicode 安全：已含瘦身标记的节点绝不二次处理；按码点切片绝不截断代理对。
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "../core/paths.js";
import { gateState, sessionGateCheck } from "../core/tools.js";
import { defaultSessionFile } from "./distill.js";
import { isInternalSystemSession } from "./compact.js";
import { estimateTokens } from "./tokens.js";
import { selectOffloadableToolImagesFromEvents, DEFAULT_MEDIA_OFFLOAD_CONFIG } from "./media.js";

export const CL_PRUNE_MARKER_PREFIX = "[Resido 轮内瘦身";
export const RESIDO_PRUNE_MARKER_PREFIX = CL_PRUNE_MARKER_PREFIX;
export const LEGACY_PRUNE_MARKER_PREFIX = "[ContextLedger 轮内瘦身";
const DSH_PRUNE_MARKER = "[... tool result middle pruned ...]";

export const DEFAULT_PRUNER_CONFIG = Object.freeze({
  enabled: true,
  minStep: 4,                      // 至少到本轮第 4 步才检查，绝不打扰前 3 步
  keepRecentToolResults: 4,        // 永远完整保留最近 4 条 tool/result 原文
  thresholdChars: 3000,            // 单条 tool/result 超过 3,000 字符（~1,500 tok）才纳入候选
  headChars: 600,                  // 瘦身后保留头部 600 码点
  tailChars: 400,                  // 瘦身后保留尾部 400 码点
  triggerNoiseTokens: 12000,       // 批量门槛：累计可回收净 token >= 12,000 才动手（保 KV Cache）
  minIntervalMs: 15000,            // 同会话两次轮内批量瘦身最小间隔 15s
  imageOffloadEnabled: DEFAULT_MEDIA_OFFLOAD_CONFIG.imageOffloadEnabled,     // v0.3：轮内旧工具截图批量像素卸载
  keepRecentToolImages: DEFAULT_MEDIA_OFFLOAD_CONFIG.keepRecentToolImages,   // v0.3：工具截图保留最近 2 张活跃帧
  imageOffloadMinTokens: DEFAULT_MEDIA_OFFLOAD_CONFIG.imageOffloadMinTokens, // v0.3：累计可省视觉 token >= 3,000 才批量卸载
  imageOffloadMinCount: DEFAULT_MEDIA_OFFLOAD_CONFIG.imageOffloadMinCount,   // v0.3：或累计旧截图 >= 3 张触发一次批量卸载
});

function clampInt(v, fallback, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

export function readPrunerConfig(bridgeDir) {
  const root = resolveDataRoot(bridgeDir);
  let j = {};
  try {
    j = JSON.parse(fs.readFileSync(path.join(root, "pruner.json"), "utf8")) || {};
  } catch { j = {}; }
  return {
    enabled: j.enabled !== false,
    minStep: clampInt(j.minStep, DEFAULT_PRUNER_CONFIG.minStep, 2, 30),
    keepRecentToolResults: clampInt(j.keepRecentToolResults, DEFAULT_PRUNER_CONFIG.keepRecentToolResults, 1, 16),
    thresholdChars: clampInt(j.thresholdChars, DEFAULT_PRUNER_CONFIG.thresholdChars, 1200, 30000),
    headChars: clampInt(j.headChars, DEFAULT_PRUNER_CONFIG.headChars, 100, 4000),
    tailChars: clampInt(j.tailChars, DEFAULT_PRUNER_CONFIG.tailChars, 100, 4000),
    triggerNoiseTokens: clampInt(j.triggerNoiseTokens, DEFAULT_PRUNER_CONFIG.triggerNoiseTokens, 2000, 80000),
    minIntervalMs: clampInt(j.minIntervalMs, DEFAULT_PRUNER_CONFIG.minIntervalMs, 0, 300000),
    imageOffloadEnabled: j.imageOffloadEnabled !== false,
    keepRecentToolImages: clampInt(j.keepRecentToolImages, DEFAULT_PRUNER_CONFIG.keepRecentToolImages, 0, 16),
    imageOffloadMinTokens: clampInt(j.imageOffloadMinTokens, DEFAULT_PRUNER_CONFIG.imageOffloadMinTokens, 500, 50000),
    imageOffloadMinCount: clampInt(j.imageOffloadMinCount, DEFAULT_PRUNER_CONFIG.imageOffloadMinCount, 1, 32),
  };
}

export function writePrunerConfig(bridgeDir, patch) {
  const cur = readPrunerConfig(bridgeDir);
  const p = (patch && typeof patch === "object") ? patch : {};
  const next = {
    enabled: p.enabled !== undefined ? !!p.enabled : cur.enabled,
    minStep: clampInt(p.minStep !== undefined ? p.minStep : cur.minStep, cur.minStep, 2, 30),
    keepRecentToolResults: clampInt(p.keepRecentToolResults !== undefined ? p.keepRecentToolResults : cur.keepRecentToolResults, cur.keepRecentToolResults, 1, 16),
    thresholdChars: clampInt(p.thresholdChars !== undefined ? p.thresholdChars : cur.thresholdChars, cur.thresholdChars, 1200, 30000),
    headChars: clampInt(p.headChars !== undefined ? p.headChars : cur.headChars, cur.headChars, 100, 4000),
    tailChars: clampInt(p.tailChars !== undefined ? p.tailChars : cur.tailChars, cur.tailChars, 100, 4000),
    triggerNoiseTokens: clampInt(p.triggerNoiseTokens !== undefined ? p.triggerNoiseTokens : cur.triggerNoiseTokens, cur.triggerNoiseTokens, 2000, 80000),
    minIntervalMs: clampInt(p.minIntervalMs !== undefined ? p.minIntervalMs : cur.minIntervalMs, cur.minIntervalMs, 0, 300000),
    imageOffloadEnabled: p.imageOffloadEnabled !== undefined ? !!p.imageOffloadEnabled : cur.imageOffloadEnabled,
    keepRecentToolImages: clampInt(p.keepRecentToolImages !== undefined ? p.keepRecentToolImages : cur.keepRecentToolImages, cur.keepRecentToolImages, 0, 16),
    imageOffloadMinTokens: clampInt(p.imageOffloadMinTokens !== undefined ? p.imageOffloadMinTokens : cur.imageOffloadMinTokens, cur.imageOffloadMinTokens, 500, 50000),
    imageOffloadMinCount: clampInt(p.imageOffloadMinCount !== undefined ? p.imageOffloadMinCount : cur.imageOffloadMinCount, cur.imageOffloadMinCount, 1, 32),
  };
  const root = resolveDataRoot(bridgeDir);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "pruner.json"), JSON.stringify(next, null, 2) + "\n");
  return next;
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

/** 按 Unicode 码点安全切分头尾并插入带原始 seq 指针的瘦身标记。 */
export function pruneToolContent(blocks, seq, cfg = DEFAULT_PRUNER_CONFIG) {
  const threshold = Number(cfg.thresholdChars) || DEFAULT_PRUNER_CONFIG.thresholdChars;
  const headChars = Number(cfg.headChars) || DEFAULT_PRUNER_CONFIG.headChars;
  const tailChars = Number(cfg.tailChars) || DEFAULT_PRUNER_CONFIG.tailChars;
  if (blocksContainMarker(blocks)) return null;

  const totalChars = measureBlocksChars(blocks);
  if (totalChars <= threshold) return null;

  const origTok = measureBlocksTokens(blocks);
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
    return { content: out, charsBefore: totalChars, charsAfter: afterChars, origTok, afterTok: estimateTokens(out) };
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

/**
 * 扫描活会话表面，找出所有满足 4 重安全不变量的候选 tool/result（纯只读探测）。
 */
export function selectPrunableToolResults(session, cfg = DEFAULT_PRUNER_CONFIG) {
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  let nodes = [];
  try { nodes = Array.from((session && session.surface && session.surface.nodes) || []); } catch { return { candidates: [], reclaimableTokens: 0 }; }
  if (!nodes.length) return { candidates: [], reclaimableTokens: 0 };

  const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
  const evs = nodes.map(eventAt);

  // 定位最后一条 assistant/message 的索引：只有索引严格小于它的 tool/result 才算「已被模型消费」
  let lastAsstIdx = -1;
  const toolIndices = [];
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (!e) continue;
    if (e.type === "assistant/message") lastAsstIdx = i;
    else if (e.type === "tool/result") toolIndices.push(i);
  }
  if (lastAsstIdx < 0 || toolIndices.length <= c.keepRecentToolResults) {
    return { candidates: [], reclaimableTokens: 0 };
  }

  // 保护最近 keepRecentToolResults 条 tool/result
  const protectedCutoffIdx = toolIndices[toolIndices.length - c.keepRecentToolResults];
  const candidates = [];
  let reclaimableTokens = 0;

  for (const idx of toolIndices) {
    if (idx >= protectedCutoffIdx) break;
    if (idx >= lastAsstIdx) break; // 未被后续 assistant 消费，严禁瘦身
    const seq = nodes[idx];
    const ev = evs[idx];
    const extracted = extractToolContent(session, ev);
    if (!extracted) continue;
    const pruned = pruneToolContent(extracted.content, seq, c);
    if (!pruned) continue;
    const savedTok = Math.max(0, pruned.origTok - pruned.afterTok);
    if (savedTok <= 0) continue;
    reclaimableTokens += savedTok;
    candidates.push({ seq, ev, extracted, pruned, savedTok });
  }

  return { candidates, reclaimableTokens };
}

/**
 * 执行一次批量轮内 tool/result 瘦身（完全遵循 DSH compaction/prune + tool/result replace 契约）。
 */
export function pruneConsumedToolResults(session, cfg = DEFAULT_PRUNER_CONFIG) {
  const t0 = performance.now();
  const c = { ...DEFAULT_PRUNER_CONFIG, ...(cfg || {}) };
  if (!c.enabled) return { pruned: false, reason: "disabled", count: 0, savedTokens: 0, beforeTokens: 0, afterTokens: 0, durationMs: 0 };
  if (!session || typeof session.append !== "function") {
    return { pruned: false, reason: "no-session-append", count: 0, savedTokens: 0, beforeTokens: 0, afterTokens: 0, durationMs: 0 };
  }

  const { candidates, reclaimableTokens } = selectPrunableToolResults(session, c);
  if (!candidates.length) {
    return { pruned: false, reason: "no-candidates", count: 0, savedTokens: 0, beforeTokens: 0, afterTokens: 0, durationMs: Number((performance.now() - t0).toFixed(2)) };
  }
  if (reclaimableTokens < c.triggerNoiseTokens) {
    return {
      pruned: false,
      reason: "below-batch-threshold",
      count: 0,
      candidateCount: candidates.length,
      reclaimableTokens,
      savedTokens: 0,
      beforeTokens: 0,
      afterTokens: 0,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  let count = 0;
  let beforeTokens = 0;
  let afterTokens = 0;
  const prunedSeqs = [];

  for (const item of candidates) {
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
      prunedSeqs.push(seq);
    } catch {
      /* 单节点被宿主拒绝时 fail-soft 跳过，已提交节点仍合法一致 */
    }
  }

  const savedTokens = Math.max(0, beforeTokens - afterTokens);
  return {
    pruned: count > 0,
    reason: count > 0 ? "applied" : "append-rejected",
    count,
    prunedSeqs,
    beforeTokens,
    afterTokens,
    savedTokens,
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

  async function middleware(payload, next) {
    try {
      const cfg = readPrunerConfig(bridgeDir);
      if (!cfg.enabled && !cfg.imageOffloadEnabled) return next();
      const step = Number(payload && payload.step);
      if (!Number.isFinite(step) || step < cfg.minStep) return next();
      if (gateStateFn(bridgeDir) !== "on") return next();

      const session = payload && payload.agent && payload.agent.session;
      const sid = String((session && (session.id || session.sessionId)) || "");
      if (!sid || isInternalSystemSession(session)) return next();
      // Iter 5 串扰防护：若本会话正处于异步蒸馏/换页在途窗口，避让本步以免改写 shadow.shadowedSeqs 触发 surface-changed
      if (typeof isDistillActiveFn === "function" && isDistillActiveFn(sid)) return next();

      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return next();
      }

      const tNow = now();
      const lastAt = lastPruneAtBySid.get(sid) || 0;
      if (cfg.enabled && !(cfg.minIntervalMs > 0 && lastAt > 0 && (tNow - lastAt) < cfg.minIntervalMs)) {
        const res = pruneConsumedToolResults(session, cfg);
        if (res.pruned) {
          if (lastPruneAtBySid.size >= 512 && !lastPruneAtBySid.has(sid)) {
            const oldest = lastPruneAtBySid.keys().next().value;
            if (oldest !== undefined) lastPruneAtBySid.delete(oldest);
          }
          lastPruneAtBySid.set(sid, tNow);
          if (store && typeof store.recordCheckpoint === "function") {
            try {
              store.recordCheckpoint({
                id: "prune-" + tNow + "-" + Math.random().toString(36).slice(2, 6),
                sessionId: sid,
                triggerSource: "intra-turn-prune",
                triggerBasis: `step=${step || "?"}:pruned=${res.count},saved=${res.savedTokens}`,
                distillMode: "tool-prune",
                status: "applied",
                shadowStartSeq: res.prunedSeqs[0] ?? null,
                shadowEndSeq: res.prunedSeqs[res.prunedSeqs.length - 1] ?? null,
                shadowedCount: res.count,
                beforeTokens: res.beforeTokens,
                afterTokens: res.afterTokens,
                workingSet: `轮内批量瘦身 ${res.count} 条已消费工具输出（seq: ${res.prunedSeqs.slice(0, 12).join(", ")}${res.prunedSeqs.length > 12 ? "…" : ""}），净释放 ${res.savedTokens} tok`,
                durationMs: Math.round(res.durationMs),
              });
            } catch { /* 留痕失败不阻断 */ }
          }
          log(`intra-turn-prune: sid=${sid.slice(0, 12)} pruned=${res.count} saved=${res.savedTokens} tok (${res.durationMs}ms)`);
        }
      }

      // v0.3：轮内已消费旧工具截图批量像素卸载（复用 DSH 原生 image/offload，保近 2 帧、不动用户参考图）
      const lastImgAt = lastImgOffloadAtBySid.get(sid) || 0;
      if (cfg.imageOffloadEnabled && !(cfg.minIntervalMs > 0 && lastImgAt > 0 && (tNow - lastImgAt) < cfg.minIntervalMs)) {
        const imgRes = offloadConsumedToolImages(session, cfg);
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
  DEFAULT_PRUNER_CONFIG,
  readPrunerConfig,
  writePrunerConfig,
  pruneToolContent,
  selectPrunableToolResults,
  pruneConsumedToolResults,
  selectOffloadableToolImages,
  offloadConsumedToolImages,
  createIntraTurnPruner,
};
