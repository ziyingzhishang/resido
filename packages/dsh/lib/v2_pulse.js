/** lib/v2_pulse.js — Live session inspection, snapshot capture, and bounded in-memory pulse collector. */
import { resolveContextWindow, shadowPriceTokens } from "./distill.js";
import {
  DEFAULT_CONTEXT_WINDOW,
  readTriggerConfig,
  evaluateSnrTrigger,
  measureSurfaceUsage,
  classifyContextHealthBand,
} from "./snr.js";
import { isRealUserEvent, isCheckpointEvent, isInternalSystemSession } from "./compact.js";
import { createCompatPressureFn } from "./dsh_token_meter.js";

export function liveSessionsList(ctx) {
  try {
    const svc = ctx && (ctx.sessions ?? (typeof ctx.get === "function" && ctx.get("sessions")));
    if (!svc || typeof svc.list !== "function") return [];
    const list = svc.list();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function getLiveSession(ctx, sid) {
  if (!sid) return null;
  try {
    const svc = ctx && (ctx.sessions ?? (typeof ctx.get === "function" && ctx.get("sessions")));
    if (!svc) return null;
    if (typeof svc.get === "function") {
      const s = svc.get(sid);
      if (s) return s;
    }
    if (typeof svc.list === "function") {
      return (svc.list() || []).find((s) => s && String(s.id || s.sessionId) === String(sid)) || null;
    }
  } catch (_err) { /* 会话服务不可用回退 null */ void _err; }
  return null;
}

export function inspectLiveSession(session, pressureFn) {
  if (!session) return null;
  const sid = String(session.id || session.sessionId || "");
  let nodes = [];
  try { nodes = Array.from((session.surface && session.surface.nodes) || []); } catch { nodes = []; }
  const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
  let realUsers = 0, checkpointsOnSurface = 0;
  for (const seq of nodes) {
    const ev = eventAt(seq);
    if (!ev) continue;
    if (isCheckpointEvent(ev)) checkpointsOnSurface += 1;
    else if (isRealUserEvent(ev)) realUsers += 1;
  }
  const usageSnap = nodes.length > 0 ? measureSurfaceUsage(nodes, eventAt) : { found: false };
  let pressureTokens = usageSnap.found && usageSnap.totalTokens > 0
    ? usageSnap.totalTokens
    : (nodes.length > 0 ? shadowPriceTokens(eventAt, nodes) : 0);
  let pressureBasis = usageSnap.found && usageSnap.totalTokens > 0
    ? "session-usage"
    : (nodes.length > 0 ? "surface-est" : "empty");
  const cacheHitRatio = usageSnap.found
    ? ((usageSnap.recentPeakCacheHitRatio !== null && usageSnap.cacheHitRatio !== null)
        ? Math.max(usageSnap.cacheHitRatio, usageSnap.recentPeakCacheHitRatio)
        : (usageSnap.cacheHitRatio ?? usageSnap.recentPeakCacheHitRatio))
    : null;
  const cacheReadTokens = usageSnap.found ? usageSnap.cacheReadTokens : null;
  let contextWindow = resolveContextWindow(session, pressureFn).contextWindow;
  let provider = null, model = null;
  try {
    const rc = typeof session.requestContext === "function" ? session.requestContext() : null;
    if (rc) {
      provider = rc.provider || null;
      model = rc.model || null;
    }
  } catch (_err) { /* 可选 requestContext 读取 */ void _err; }
  try {
    const hdr = typeof session.requestHeader === "function" ? session.requestHeader() : null;
    const cfg = hdr && hdr.config;
    if (cfg) {
      if (!provider) provider = cfg.provider || null;
      if (!model) model = cfg.model || null;
    }
  } catch (_err) { /* 可选 requestHeader 读取 */ void _err; }
  if (typeof pressureFn === "function") {
    try {
      const p = pressureFn(session) || {};
      if (Number(p.pressureTokens) > 0) {
        pressureTokens = Number(p.pressureTokens);
        pressureBasis = typeof p.basis === "string" && p.basis ? p.basis : "tokenMeter";
      }
      if (Number(p.contextWindow) > 0) contextWindow = Number(p.contextWindow);
    } catch (_err) { /* 可选 pressureFn 探测 */ void _err; }
  }
  return {
    sessionId: sid,
    live: true,
    surfaceNodes: nodes.length,
    surfaceTurns: realUsers,
    checkpointsOnSurface,
    pressureTokens,
    pressureBasis,
    cacheHitRatio,
    cacheReadTokens,
    contextWindow,
    provider,
    model,
    logSeq: Number.isInteger(session.seq) ? session.seq : nodes.length,
  };
}

/** 主会话判定（严格对齐 DSH 左侧边栏与 superagent-mode 契约：排除 subagent 与嵌套子会话）。 */
export function isMainSessionHeader(header) {
  if (!header) return true;
  if (header.origin === "subagent") return false;
  if (Number(header.delegationDepth) > 0) return false;
  if (header.archived === true) return false;
  return true;
}

export function isMainLiveSession(session) {
  if (!session || isInternalSystemSession(session)) return false;
  const hdr = session.header || (typeof session.requestHeader === "function" ? (() => { try { return session.requestHeader(); } catch { return null; } })() : null);
  return isMainSessionHeader(hdr);
}

/** 采集单个内存活会话的压力/SNR 快照并 UPSERT 进 SQLite session_snapshots（fail-soft）。 */
export function captureSessionSnapshot(session, opts = {}) {
  const { store, bridgeDir, tokenMeterPort = null, pressureFn: _rawPressureFn = null, trigCfg = null } = opts || {};
  const pressureFn = _rawPressureFn || (tokenMeterPort?.isAvailable?.() ? createCompatPressureFn(tokenMeterPort) : null);
  if (!session || !isMainLiveSession(session)) return null;
  const info = inspectLiveSession(session, pressureFn);
  if (!info || !info.sessionId) return null;
  // 跳过全新空白会话（零节点且零 token）
  if (info.surfaceNodes === 0 && info.pressureTokens === 0) return null;

  const cfg = trigCfg || (bridgeDir ? readTriggerConfig(bridgeDir, { defaultMode: "snr" }) : {});
  let snrEval = null;
  try {
    const latestCk = store && typeof store.getLatestCheckpointMeta === "function"
      ? store.getLatestCheckpointMeta(info.sessionId, "applied") : null;
    const nodes = Array.from((session.surface && session.surface.nodes) || []);
    const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
    snrEval = evaluateSnrTrigger({
      nodes,
      eventAt,
      hasPriorCheckpoint: !!latestCk,
      lastCheckpointAt: latestCk ? latestCk.createdAt : 0,
      pressureTokens: info.pressureTokens,
      contextWindow: info.contextWindow,
      cacheHitRatio: info.cacheHitRatio,
      model: info.model || undefined,
      config: cfg,
    });
  } catch { snrEval = null; }

  const metrics = snrEval && snrEval.metrics;
  const cw = Number(info.contextWindow) > 0 ? Number(info.contextWindow) : DEFAULT_CONTEXT_WINDOW;
  const ratio = Number((info.pressureTokens / cw).toFixed(4));
  const healthBand = classifyContextHealthBand({
    pressureTokens: info.pressureTokens,
    contextWindow: cw,
    pressureCeiling: cfg.pressureRatioCeiling,
    deadzoneSuppressed: !!(snrEval && snrEval.deadzoneSuppressed),
    kvDeferred: !!(snrEval && snrEval.kvDeferred),
    shouldTrigger: !!(snrEval && snrEval.shouldTrigger),
  }).band;
  const now = Date.now();
  const snap = {
    sessionId: info.sessionId,
    model: info.model || null,
    turns: info.surfaceTurns,
    contextWindow: cw,
    pressureTokens: info.pressureTokens,
    pressureRatio: ratio,
    pressureBasis: info.pressureBasis || null,
    cacheHitRatio: info.cacheHitRatio ?? null,
    healthBand,
    snr: metrics && Number.isFinite(Number(metrics.snr)) ? Number(Number(metrics.snr).toFixed(4)) : null,
    shouldTrigger: !!(snrEval && snrEval.shouldTrigger),
    snrReason: (snrEval && snrEval.reason) || null,
    noiseBreakdown: metrics ? {
      tool: Number(metrics.toolNoiseTokens) || 0,
      host: Number(metrics.hostNoiseTokens) || 0,
      dup: Number(metrics.duplicateNoiseTokens) || 0,
      media: Number(metrics.mediaNoiseTokens) || 0,
    } : null,
    sampledAt: now,
  };
  if (store && typeof store.upsertSessionSnapshot === "function") {
    try { store.upsertSessionSnapshot(snap); } catch (e) { (opts.log || (() => {}))("snapshot-upsert-failed: " + String((e && e.message) || e).slice(0, 100)); }
  }
  return { info, snap };
}

export const PULSE_GLOBAL_MAX = 288;
export const PULSE_SESSION_MAX = 480;
export const PULSE_MAX_SESSIONS = 64;
export const PULSE_WINDOW_8H_MS = 8 * 3600 * 1000;

/**
 * 进程内有界实时脉搏采集器（零 SQLite 轮询热路径、<1ms 切片、内存严格封顶）：
 *   - 全局缓冲：最多 288 点（~30KB），驱动全局 24H 股票级实时图
 *   - 活会话缓冲：最多 64 会话 × 480 点（支持 10m / 30m / 8H 实时窗），驱动单会话实时锯齿削峰图
 */
export function createLivePulseCollector(opts = {}) {
  const bridgeDir = opts.bridgeDir || "";
  const pressureFn = opts.pressureFn || (opts.tokenMeterPort?.isAvailable?.() ? createCompatPressureFn(opts.tokenMeterPort) : null);
  let storeRef = opts.store || null;
  const globalPoints = [];
  const sessionMap = new Map();
  let seeded = false;
  let lastCumSaved = 0;
  let lastActiveMeta = { activeCount: 0, maxPressure: 0, avgPressure: 0 };
  let lastSampleAt = 0;
  let lastErrLogAt = 0;
  let pulseSeq = 0;
  let timer = null;
  const logWarn = typeof opts.log === "function" ? opts.log : (() => {});

  /** 轻量提取活会话真实 SNR 与噪声 Token（仅在压力变动/事件落点时评估，fail-soft 回退 SQLite 快照或前序读数）。 */
  const evalLiveSignal = (session, info, prevPt = null) => {
    let snr = null;
    let noiseTokens = null;
    try {
      const nodes = session && session.surface && session.surface.nodes
        ? Array.from(session.surface.nodes) : null;
      if (nodes && nodes.length > 0 && typeof session.eventAt === "function") {
        const cfg = bridgeDir ? readTriggerConfig(bridgeDir, { defaultMode: "snr" }) : {};
        const latestCk = storeRef && info && info.sessionId && typeof storeRef.getLatestCheckpointMeta === "function"
          ? storeRef.getLatestCheckpointMeta(info.sessionId, "applied") : null;
        const eventAt = (seq) => { try { return session.eventAt(seq); } catch { return undefined; } };
        const snrEval = evaluateSnrTrigger({
          nodes,
          eventAt,
          hasPriorCheckpoint: !!latestCk,
          lastCheckpointAt: latestCk ? latestCk.createdAt : 0,
          pressureTokens: info.pressureTokens,
          contextWindow: info.contextWindow,
          cacheHitRatio: info.cacheHitRatio,
          model: info.model || undefined,
          config: cfg,
        });
        const m = snrEval && snrEval.metrics;
        if (m) {
          if (Number.isFinite(Number(m.snr))) snr = Number(Number(m.snr).toFixed(4));
          const nt = (Number(m.toolNoiseTokens) || 0)
            + (Number(m.hostNoiseTokens) || 0)
            + (Number(m.duplicateNoiseTokens) || 0)
            + (Number(m.mediaNoiseTokens) || 0);
          if (Number.isFinite(nt) && nt >= 0) noiseTokens = Math.round(nt);
        }
      }
    } catch (_err) { /* 活体 SNR 可选评估回退快照 */ void _err; }
    if (snr == null && storeRef && typeof storeRef.getSessionSnapshot === "function" && info && info.sessionId) {
      try {
        const sn = storeRef.getSessionSnapshot(info.sessionId);
        if (sn) {
          if (sn.snr != null && Number.isFinite(Number(sn.snr))) snr = Number(Number(sn.snr).toFixed(4));
          if (noiseTokens == null && sn.noiseBreakdown && typeof sn.noiseBreakdown === "object") {
            const nb = sn.noiseBreakdown;
            noiseTokens = Math.max(0, Math.round((Number(nb.tool) || 0) + (Number(nb.host) || 0) + (Number(nb.dup) || 0) + (Number(nb.media) || 0)));
          }
        }
      } catch (_err) { /* SQLite 快照可选回退 */ void _err; }
    }
    if (snr == null && prevPt && prevPt.snr != null) snr = prevPt.snr;
    if (noiseTokens == null && prevPt && prevPt.noiseTokens != null) noiseTokens = prevPt.noiseTokens;
    return { snr, noiseTokens };
  };

  const pushGlobal = (pt) => {
    if (!pt || !Number.isFinite(Number(pt.ts))) return;
    const norm = {
      ts: Number(pt.ts),
      cumSaved: Math.round(Number(pt.cumSaved) || 0),
      deltaSaved: Math.round(Number(pt.deltaSaved) || 0),
      maxPressure: Number((Number(pt.maxPressure) || 0).toFixed(4)),
      avgPressure: Number((Number(pt.avgPressure) || 0).toFixed(4)),
      activeCount: Math.max(0, Math.round(Number(pt.activeCount) || 0)),
      pageEvt: Math.max(0, Math.round(Number(pt.pageEvt) || 0)),
      pruneEvt: Math.max(0, Math.round(Number(pt.pruneEvt) || 0)),
      turnEvt: Math.max(0, Math.round(Number(pt.turnEvt) || 0)),
    };
    const last = globalPoints.length ? globalPoints[globalPoints.length - 1] : null;
    if (last && norm.ts <= last.ts) {
      last.cumSaved = Math.max(last.cumSaved, norm.cumSaved);
      last.deltaSaved += norm.deltaSaved;
      last.maxPressure = Math.max(last.maxPressure, norm.maxPressure);
      last.avgPressure = norm.avgPressure;
      last.activeCount = norm.activeCount;
      last.pageEvt += norm.pageEvt;
      last.pruneEvt += norm.pruneEvt;
      last.turnEvt = (Number(last.turnEvt) || 0) + norm.turnEvt;
    } else {
      globalPoints.push(norm);
      if (globalPoints.length > PULSE_GLOBAL_MAX) {
        globalPoints.splice(0, globalPoints.length - PULSE_GLOBAL_MAX);
      }
    }
    lastCumSaved = Math.max(lastCumSaved, norm.cumSaved);
    pulseSeq += 1;
    lastActiveMeta = {
      activeCount: norm.activeCount,
      maxPressure: norm.maxPressure,
      avgPressure: norm.avgPressure,
    };
  };

  const pushSession = (sid, pt) => {
    const clean = String(sid || "").trim();
    if (!clean || !pt || !Number.isFinite(Number(pt.ts))) return;
    let buf = sessionMap.get(clean);
    if (!buf) {
      if (sessionMap.size >= PULSE_MAX_SESSIONS) {
        const oldestKey = sessionMap.keys().next().value;
        if (oldestKey !== undefined) sessionMap.delete(oldestKey);
      }
      buf = [];
      sessionMap.set(clean, buf);
    } else {
      // LRU refresh
      sessionMap.delete(clean);
      sessionMap.set(clean, buf);
    }
    const norm = {
      ts: Number(pt.ts),
      pressure: pt.pressure != null && Number.isFinite(Number(pt.pressure)) ? Number(Number(pt.pressure).toFixed(4)) : 0,
      snr: pt.snr != null && Number.isFinite(Number(pt.snr)) ? Number(Number(pt.snr).toFixed(4)) : null,
      noiseTokens: pt.noiseTokens != null && Number.isFinite(Number(pt.noiseTokens)) ? Math.max(0, Math.round(Number(pt.noiseTokens))) : null,
      tokens: Math.max(0, Math.round(Number(pt.tokens) || 0)),
      maxTokens: Math.max(1000, Math.round(Number(pt.maxTokens) || DEFAULT_CONTEXT_WINDOW)),
      event: pt.event ? String(pt.event) : null,
      deltaTokens: Math.round(Number(pt.deltaTokens) || 0),
    };
    const last = buf.length ? buf[buf.length - 1] : null;
    if (last && norm.ts <= last.ts && !norm.event) {
      last.pressure = norm.pressure;
      last.snr = norm.snr != null ? norm.snr : last.snr;
      last.noiseTokens = norm.noiseTokens != null ? norm.noiseTokens : last.noiseTokens;
      last.tokens = norm.tokens;
      last.maxTokens = norm.maxTokens;
    } else {
      buf.push(norm);
      if (buf.length > PULSE_SESSION_MAX) {
        buf.splice(0, buf.length - PULSE_SESSION_MAX);
      }
    }
    pulseSeq += 1;
  };

  const sampleLiveSessions = (ctx, extra = {}) => {
    const now = Number(extra.now) || Date.now();
    const minInterval = Number(extra.minIntervalMs) || 0;
    if (minInterval > 0 && lastSampleAt > 0 && (now - lastSampleAt) < minInterval) {
      return lastActiveMeta.activeCount || 0;
    }
    const live = liveSessionsList(ctx).filter((s) => isMainLiveSession(s));
    lastSampleAt = now;
    if (!live.length) {
      lastActiveMeta = { activeCount: 0, maxPressure: 0, avgPressure: 0 };
      return 0;
    }
    let maxP = 0;
    let sumP = 0;
    let cnt = 0;
    for (const s of live) {
      try {
        const info = inspectLiveSession(s, pressureFn);
        if (!info || !info.sessionId) continue;
        const cw = Number(info.contextWindow) > 0 ? Number(info.contextWindow) : DEFAULT_CONTEXT_WINDOW;
        const p = Number((info.pressureTokens / cw).toFixed(4));
        maxP = Math.max(maxP, p);
        sumP += p;
        cnt += 1;
        const prevBuf = sessionMap.get(info.sessionId);
        const prevS = prevBuf && prevBuf.length ? prevBuf[prevBuf.length - 1] : null;
        const sessChanged = !prevS
          || Math.abs(p - (Number(prevS.pressure) || 0)) >= 0.002
          || Math.abs(info.pressureTokens - (Number(prevS.tokens) || 0)) >= 100
          || (now - (Number(prevS.ts) || 0)) >= 60_000;
        if (sessChanged) {
          const sig = evalLiveSignal(s, info, prevS);
          pushSession(info.sessionId, {
            ts: now,
            pressure: p,
            snr: sig.snr,
            noiseTokens: sig.noiseTokens,
            tokens: info.pressureTokens,
            maxTokens: cw,
            event: null,
            deltaTokens: 0,
          });
        }
      } catch (e) { if (Date.now() - lastErrLogAt >= 60000) { lastErrLogAt = Date.now(); logWarn("sample-live-failed: " + String((e && e.message) || e).slice(0, 100)); } }
    }
    if (cnt > 0) {
      const avgP = Number((sumP / cnt).toFixed(4));
      const prevG = globalPoints.length ? globalPoints[globalPoints.length - 1] : null;
      // 变化感知采样：压力变化 >=0.2%、活跃数变化或净节约变动立即落点；空闲态 120s 一次心跳，避免 3s 空采 14 分钟冲刷清空 8H 历史
      const globalChanged = !prevG
        || Math.abs(maxP - (Number(prevG.maxPressure) || 0)) >= 0.002
        || Math.abs(avgP - (Number(prevG.avgPressure) || 0)) >= 0.002
        || cnt !== (Number(prevG.activeCount) || 0)
        || lastCumSaved !== (Number(prevG.cumSaved) || 0)
        || (now - (Number(prevG.ts) || 0)) >= 120_000;
      if (globalChanged) {
        pushGlobal({
          ts: now,
          cumSaved: lastCumSaved,
          deltaSaved: 0,
          maxPressure: maxP,
          avgPressure: avgP,
          activeCount: cnt,
          pageEvt: 0,
          pruneEvt: 0,
          turnEvt: 0,
        });
      } else {
        lastActiveMeta = { activeCount: cnt, maxPressure: maxP, avgPressure: avgP };
      }
    }
    return cnt;
  };

  const recordEvent = (session, event, snapHint) => {
    try {
      if (!session || !isMainLiveSession(session)) return;
      const sid = String(session.id || session.sessionId || "").trim();
      if (!sid) return;
      const now = Date.now();
      const evType = String((event && event.type) || "");
      const isPage = isCheckpointEvent(event) || evType === "compaction/checkpoint";
      const isPrune = evType === "compaction/prune";
      const evKind = isPage ? "page" : isPrune ? "prune" : (evType === "turn/end" || evType === "assistant/message") ? "step" : null;
      if (!evKind) return;

      const snap = snapHint || (() => {
        const info = inspectLiveSession(session, pressureFn);
        if (!info) return null;
        const cw = Number(info.contextWindow) > 0 ? Number(info.contextWindow) : DEFAULT_CONTEXT_WINDOW;
        const prevBuf = sessionMap.get(sid);
        const prevS = prevBuf && prevBuf.length ? prevBuf[prevBuf.length - 1] : null;
        // 节流保护：普通 step 事件（snapHint=null）复用前序 SNR/噪声，避免每步重复全表面 O(N) 扫描
        const sig = (evKind === "step" && prevS)
          ? { snr: prevS.snr ?? null, noiseTokens: prevS.noiseTokens ?? null }
          : evalLiveSignal(session, info, prevS);
        return {
          pressureTokens: info.pressureTokens,
          contextWindow: cw,
          pressureRatio: Number((info.pressureTokens / cw).toFixed(4)),
          snr: sig.snr,
          noiseTokens: sig.noiseTokens,
        };
      })();
      if (!snap) return;

      const deltaTokens = Math.max(0, Math.round(Number(
        (event && event.data && event.data.shadowedTokenCount)
        ?? (event && (event.savedTokens ?? event.deltaTokens))
        ?? 0
      )));
      const nb = snap.noiseBreakdown && typeof snap.noiseBreakdown === "object" ? snap.noiseBreakdown : null;
      const snapNoise = snap.noiseTokens != null
        ? snap.noiseTokens
        : (nb ? Math.max(0, Math.round((Number(nb.tool) || 0) + (Number(nb.host) || 0) + (Number(nb.dup) || 0) + (Number(nb.media) || 0))) : null);
      pushSession(sid, {
        ts: now,
        pressure: snap.pressureRatio,
        snr: snap.snr,
        noiseTokens: snapNoise,
        tokens: snap.pressureTokens,
        maxTokens: snap.contextWindow || DEFAULT_CONTEXT_WINDOW,
        event: evKind,
        deltaTokens,
      });

      const nextCum = lastCumSaved + deltaTokens;
      pushGlobal({
        ts: now,
        cumSaved: nextCum,
        deltaSaved: deltaTokens,
        maxPressure: Math.max(lastActiveMeta.maxPressure || 0, Number(snap.pressureRatio) || 0),
        avgPressure: Number(snap.pressureRatio) || 0,
        activeCount: Math.max(1, lastActiveMeta.activeCount || 1),
        pageEvt: isPage ? 1 : 0,
        pruneEvt: isPrune ? 1 : 0,
        turnEvt: evKind === "step" ? 1 : 0,
      });
    } catch (e) { if (Date.now() - lastErrLogAt >= 60000) { lastErrLogAt = Date.now(); logWarn("record-event-failed: " + String((e && e.message) || e).slice(0, 100)); } }
  };

  const seedFromStore = (store, now = Date.now()) => {
    if (store && !storeRef) storeRef = store;
    if (seeded || !store || typeof store.getCockpitAnalytics !== "function") return;
    seeded = true;
    try {
      const winStart = now - PULSE_WINDOW_8H_MS;
      const a = store.getCockpitAnalytics({ range: "24h", granularity: "15m", now });
      const allBuckets = Array.isArray(a && a.buckets) ? a.buckets : [];
      const buckets = allBuckets.filter((b) => (Number(b.endMs) || 0) >= winStart);
      const mt = (a && a.multiTurn) || (a && a.checkpoints && a.checkpoints.multiTurn) || null;
      const totalSaved = mt ? (Number(mt.realPromptNetSaved) || 0) : Number((a && a.checkpoints && a.checkpoints.totalSavedTokens) || 0);
      const rawTotal = allBuckets.reduce((acc, b) => acc + (Number(b.pageTok) || 0) + (Number(b.pruneTok) || 0), 0);
      const scale = rawTotal > 0 && totalSaved !== 0 ? (totalSaved / rawTotal) : 1;

      // 从近 8H checkpoints（含换页前/后压力回落锯齿）与持久化快照回填真实压力波形
      const pressureEvents = [];
      const sessSeedCheckpoints = [];
      if (typeof store.listRecentCheckpointSummaries === "function") {
        for (const c of store.listRecentCheckpointSummaries({ sinceMs: winStart, limit: 120 })) {
          const ts = Number(c && c.createdAt) || 0;
          if (!ts || ts < winStart) continue;
          const dm = String((c && c.distillMode) || "");
          if (dm === "adopt-readonly") continue;
          const pr = Number(c && c.pressureRatioBefore);
          const beforeT = Number(c && c.beforeTokens) || 0;
          const afterT = Number(c && c.afterTokens) || 0;
          const retainedTail = Math.max(0, Number(c && c.retainedTailTokens) || 0);
          const isPrune = dm === "tool-prune" || dm === "image-offload" || c.triggerSource === "intra-turn-prune";
          const savedRaw = Math.max(0, beforeT - afterT);
          if (Number.isFinite(pr) && pr > 0) {
            pressureEvents.push({ ts: Math.max(winStart, ts - 1000), p: pr, kind: "before", savedRaw: 0, isPrune: false });
            const surfBefore = beforeT + retainedTail;
            const surfAfter = afterT + retainedTail;
            const estCw = surfBefore > 0 ? Math.max(1000, Math.round(surfBefore / pr)) : DEFAULT_CONTEXT_WINDOW;
            const snrBefore = c.snrBefore != null && Number.isFinite(Number(c.snrBefore)) ? Number(c.snrBefore) : null;
            if (c.sessionId) {
              sessSeedCheckpoints.push({
                sid: c.sessionId,
                ts: Math.max(winStart, ts - 1000),
                pressure: pr,
                snr: snrBefore,
                noiseTokens: null,
                tokens: surfBefore,
                maxTokens: estCw,
                event: isPrune ? "prune_before" : "page_before",
                deltaTokens: 0,
              });
            }
            if (c.status === "applied" && surfBefore > 0 && surfAfter >= 0 && surfAfter <= surfBefore) {
              const pAfter = Math.max(0.01, Number((pr * (surfAfter / surfBefore)).toFixed(4)));
              pressureEvents.push({ ts, p: pAfter, kind: "after", savedRaw, isPrune });
              if (c.sessionId) {
                sessSeedCheckpoints.push({
                  sid: c.sessionId,
                  ts,
                  pressure: pAfter,
                  snr: null,
                  noiseTokens: null,
                  tokens: surfAfter,
                  maxTokens: estCw,
                  event: isPrune ? "prune_after" : "page_after",
                  deltaTokens: savedRaw,
                });
              }
            }
          }
        }
      }
      sessSeedCheckpoints.sort((x, y) => x.ts - y.ts);
      for (const sp of sessSeedCheckpoints) {
        pushSession(sp.sid, sp);
      }
      let snapMaxP = 0;
      let snapSumP = 0;
      let snapCntP = 0;
      if (typeof store.listSessionSnapshots === "function") {
        for (const sn of store.listSessionSnapshots(PULSE_MAX_SESSIONS)) {
          if (!sn || !sn.sessionId) continue;
          const pr = Number(sn.pressureRatio);
          if (Number.isFinite(pr) && pr > 0) {
            snapMaxP = Math.max(snapMaxP, pr);
            snapSumP += pr;
            snapCntP += 1;
            if ((Number(sn.sampledAt) || 0) >= winStart) {
              pressureEvents.push({ ts: Number(sn.sampledAt) || now, p: pr, kind: "snap", savedRaw: 0, isPrune: false });
            }
          }
          const nb = sn.noiseBreakdown && typeof sn.noiseBreakdown === "object" ? sn.noiseBreakdown : null;
          const snNoise = nb ? Math.max(0, Math.round((Number(nb.tool) || 0) + (Number(nb.host) || 0) + (Number(nb.dup) || 0) + (Number(nb.media) || 0))) : null;
          pushSession(sn.sessionId, {
            ts: Number(sn.sampledAt) || now,
            pressure: sn.pressureRatio,
            snr: sn.snr,
            noiseTokens: snNoise,
            tokens: sn.pressureTokens,
            maxTokens: sn.contextWindow || DEFAULT_CONTEXT_WINDOW,
            event: "snapshot",
            deltaTokens: 0,
          });
        }
      }
      pressureEvents.sort((x, y) => x.ts - y.ts);
      const snapAvgP = snapCntP > 0 ? Number((snapSumP / snapCntP).toFixed(4)) : snapMaxP;

      // 计算 8H 窗口起点之前的累计节约基数，保持 24H 口径连贯
      let running = 0;
      for (const b of allBuckets) {
        if ((Number(b.endMs) || 0) < winStart) {
          const dRaw = (Number(b.pageTok) || 0) + (Number(b.pruneTok) || 0);
          running += Math.round(dRaw * scale);
        }
      }
      let carryP = pressureEvents.length ? pressureEvents[0].p : snapMaxP;
      let carryAvgP = snapAvgP > 0 ? Math.min(carryP, snapAvgP) : carryP;
      let pIdx = 0;
      for (const b of buckets) {
        const endTs = Number(b.endMs) || now;
        const startTs = Number(b.startMs) || (endTs - 15 * 60 * 1000);
        const dRaw = (Number(b.pageTok) || 0) + (Number(b.pruneTok) || 0);
        const dScaled = Math.round(dRaw * scale);
        const bucketStartRunning = running;

        // 先按精确时间戳注入该桶内的真实换页前后锯齿转折点
        let emittedInBucket = 0;
        let inBucketRunning = bucketStartRunning;
        while (pIdx < pressureEvents.length && pressureEvents[pIdx].ts <= endTs) {
          const ev = pressureEvents[pIdx++];
          carryP = ev.p;
          carryAvgP = snapAvgP > 0 ? Number(((carryP + snapAvgP) * 0.5).toFixed(4)) : carryP;
          if (ev.ts >= startTs) {
            const evDelta = ev.kind === "after" && ev.savedRaw > 0 ? Math.round(ev.savedRaw * scale) : 0;
            inBucketRunning += evDelta;
            pushGlobal({
              ts: ev.ts,
              cumSaved: inBucketRunning,
              deltaSaved: evDelta,
              maxPressure: carryP,
              avgPressure: carryAvgP,
              activeCount: Math.max(1, Array.isArray(b.sids) ? b.sids.length : snapCntP),
              pageEvt: ev.kind === "after" && !ev.isPrune ? 1 : 0,
              pruneEvt: ev.kind === "after" && ev.isPrune ? 1 : 0,
              turnEvt: 0,
            });
            emittedInBucket += 1;
          }
        }

        running = Math.max(inBucketRunning, bucketStartRunning + dScaled);
        const remDelta = Math.max(0, running - inBucketRunning);
        pushGlobal({
          ts: endTs,
          cumSaved: running,
          deltaSaved: remDelta,
          maxPressure: carryP,
          avgPressure: carryAvgP,
          activeCount: Array.isArray(b.sids) && b.sids.length ? b.sids.length : snapCntP,
          pageEvt: emittedInBucket === 0 && (Number(b.pageTok) || 0) > 0 ? Math.max(1, Number(b.ops) || 1) : 0,
          pruneEvt: emittedInBucket === 0 && (Number(b.pruneTok) || 0) > 0 ? 1 : 0,
          turnEvt: (Number(b.gateChecks) || 0) + (Number(b.recallInj) || 0),
        });
      }
    } catch (e) { logWarn("seed-from-store-failed: " + String((e && e.message) || e).slice(0, 100)); }
  };

  const startTimer = (ctx, intervalMs = 3000) => {
    if (timer) return;
    timer = setInterval(() => {
      try { sampleLiveSessions(ctx); } catch (e) { if (Date.now() - lastErrLogAt >= 60000) { lastErrLogAt = Date.now(); logWarn("pulse-timer-failed: " + String((e && e.message) || e).slice(0, 100)); } }
    }, Math.max(1000, Number(intervalMs) || 3000));
    if (timer && typeof timer.unref === "function") timer.unref();
  };

  const query = (q = {}) => {
    const sinceTs = Number(q.sinceTs) || 0;
    const windowMs = Number(q.windowMs) > 0 ? Number(q.windowMs) : 0;
    const now = Date.now();
    const minTs = windowMs > 0 ? (now - windowMs) : 0;
    const sid = q.sessionId ? String(q.sessionId).trim() : "";
    const limit = Math.max(1, Math.min(PULSE_GLOBAL_MAX, Number(q.limit) || PULSE_GLOBAL_MAX));
    const gBase = minTs > 0 ? globalPoints.filter((p) => p.ts >= minTs) : globalPoints;
    const gFiltered = sinceTs > 0
      ? gBase.filter((p) => p.ts > sinceTs)
      : gBase.slice(-limit);
    const sRaw = sid ? (sessionMap.get(sid) || []) : null;
    const sFiltered = sRaw
      ? (sinceTs > 0 ? sRaw.filter((p) => p.ts > sinceTs) : sRaw.slice(-PULSE_SESSION_MAX))
      : null;
    const latestTs = Math.max(
      gFiltered.length ? gFiltered[gFiltered.length - 1].ts : 0,
      sFiltered && sFiltered.length ? sFiltered[sFiltered.length - 1].ts : 0,
      globalPoints.length ? globalPoints[globalPoints.length - 1].ts : 0,
    );
    return {
      ok: true,
      now,
      latestTs,
      windowMs: windowMs || PULSE_WINDOW_8H_MS,
      globalPoints: gFiltered,
      ...(sid ? { sessionId: sid, sessionPoints: sFiltered || [] } : {}),
      liveMeta: {
        ...lastActiveMeta,
        trackedSessions: sessionMap.size,
        globalBufferLen: globalPoints.length,
      },
    };
  };

  const dispose = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    globalPoints.length = 0;
    sessionMap.clear();
  };

  return {
    pushGlobal,
    pushSession,
    sampleLiveSessions,
    recordEvent,
    seedFromStore,
    startTimer,
    query,
    getPulseSeq: () => pulseSeq,
    dispose,
    _meta: { bridgeDir },
  };
}
