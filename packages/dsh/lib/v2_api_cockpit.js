/**
 * v2_api_cockpit.js — /cockpit, /timeline, /savings & /live-pulse HTTP routes.
 * Split from v2_api.js (Wave D) with zero circular imports.
 */
import fs from "node:fs";
import path from "node:path";
import { gateState } from "../core/tools.js";
import { effectiveV2Switch, DEFAULT_RETENTION_CONFIG } from "./store.js";
import { readStorageConfig } from "./distill.js";
import { OFFICIAL_HARD_CEILING, DEFAULT_CONTEXT_WINDOW, DEFAULT_SNR_CONFIG, readTriggerConfig, classifyContextHealthBand } from "./snr.js";
import { readRecallConfig } from "./recall.js";
import { readPrunerConfig } from "./pruner.js";
import { liveSessionsList, isMainLiveSession, captureSessionSnapshot, PULSE_GLOBAL_MAX, PULSE_MAX_SESSIONS } from "./v2_pulse.js";

let _evalBaseCache = { at: 0, dir: "", val: null };
function readEvalBaseline(bridgeDir) {
  const evalPrimary = path.resolve(bridgeDir || ".", "..", "eval", "reports");
  const evalLegacy = path.resolve(bridgeDir || ".", "..", "contextledger-eval", "reports");
  const dir = fs.existsSync(evalPrimary) ? evalPrimary : evalLegacy;
  const now = Date.now();
  if (_evalBaseCache.dir === dir && now - _evalBaseCache.at < 60000) return _evalBaseCache.val;
  let val = null;
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => /^replay_report_.*\.json$/.test(f))
      .sort();
    if (files.length) {
      const j = JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8"));
      const agg = (j && j.aggregate) || {};
      const res = Array.isArray(j && j.results) ? j.results : [];
      const fullTotal = res.reduce((a, r) => a + Number((r && r.full && r.full.netTotalTokens) || 0), 0);
      const rawTotal = Number(agg.rawTotal) || 0;
      const netSavePct = rawTotal > 0 && fullTotal > 0
        ? Number((((rawTotal - fullTotal) / rawTotal) * 100).toFixed(1))
        : (Number.isFinite(Number(agg.aggNetSave)) ? Number((Number(agg.aggNetSave) * 100).toFixed(1)) : null);
      const csrList = res.map((r) => Number(r && r.full && r.full.csr)).filter((x) => Number.isFinite(x));
      const csrPct = csrList.length
        ? Number(((csrList.reduce((a, b) => a + b, 0) / csrList.length) * 100).toFixed(1))
        : null;
      const posTotal = Number(agg.posTotal) || 0;
      const negTotal = Number(agg.negTotal) || 0;
      const recallAt4Pct = posTotal > 0 ? Number((((Number(agg.posHits) || 0) / posTotal) * 100).toFixed(1)) : null;
      const fprPct = negTotal > 0 ? Number((((Number(agg.negFp) || 0) / negTotal) * 100).toFixed(1)) : null;
      if (netSavePct !== null || recallAt4Pct !== null) {
        val = { netSavePct, csrPct, recallAt4Pct, fprPct, generatedAt: j.generatedAt || null };
      }
    }
    // 同步读取最新真实真网问答报告（live_llm_eval_*.json，严格过滤 live-llm 避免把离线 oracle 混成真网）
    const liveFiles = fs.readdirSync(dir).filter((f) => /^live_llm_eval_.*\.json$/.test(f)).sort().reverse();
    for (const lf of liveFiles) {
      const lj = JSON.parse(fs.readFileSync(path.join(dir, lf), "utf8"));
      if (lj && typeof lj.mode === "string" && lj.mode.startsWith("live-llm")) {
        const cl = lj.perArm && lj.perArm["cl-v2-full"];
        const off = lj.perArm && lj.perArm["official-compaction"];
        if (cl) {
          val = val || {};
          val.liveQa = {
            mode: lj.mode,
            clPass: `${cl.passedTasks}/${cl.totalTasks}`,
            clPassPct: Number(((cl.passRate || 0) * 100).toFixed(1)),
            officialPass: off ? `${off.passedTasks}/${off.totalTasks}` : null,
            promptSavePct: Number(((lj.tokenReduction || 0) * 100).toFixed(1)),
            generatedAt: lj.generatedAt || null,
          };
        }
        break;
      }
    }
    // 同步读取最新端到端真网连续蒸馏抗漂移报告（e2e_drift_eval_*.json，仅认 isLive===true）
    const driftFiles = fs.readdirSync(dir).filter((f) => /^e2e_drift_eval_.*\.json$/.test(f)).sort().reverse();
    for (const df of driftFiles) {
      const dj = JSON.parse(fs.readFileSync(path.join(dir, df), "utf8"));
      if (dj && dj.isLive === true && Array.isArray(dj.results)) {
        const delta = dj.results.find((r) => r.arm === "cl-v2-delta");
        const off = dj.results.find((r) => r.arm === "official-live-summary");
        if (delta) {
          val = val || {};
          val.liveDrift = {
            model: dj.model || null,
            deltaPass: `${delta.passedTasks}/${delta.totalTasks}`,
            deltaDriftPct: Number(((delta.driftRate || 0) * 100).toFixed(1)),
            netSaveInclDistillPct: Number(((delta.netSaveVsRaw || 0) * 100).toFixed(1)),
            officialPass: off ? `${off.passedTasks}/${off.totalTasks}` : null,
            generatedAt: dj.generatedAt || null,
          };
        }
        break;
      }
    }
  } catch { /* fail-soft: 无离线评测报告时静默隐藏 */ }
  _evalBaseCache = { at: now, dir, val };
  return val;
}

/** 注册 ContextLedger v2 全套 HTTP 路由，返回统一清理函数数组。 */

export function registerV2CockpitRoutes(deps) {
  const {
    ctx, reg, json, bridgeDir, config, store, pressureFn, readSessionTitle,
    queryHostSessions, readGateModeFile, cockpitCache, getFineBucketsCache,
    setFineBucketsCache, pulse, enablePulseTimer, ownsPulse, disposers,
  } = deps;

  // 7. GET /api/contextledger/v2/timeline?sessionId=...&type=all|checkpoint|gate|curation|recall&limit=60&sinceMs=&untilMs=&beforeTs=&hideNoise=1&onlyAnomaly=1&q=
  reg({
    path: "/api/resido/v2/timeline",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        const u = new URL(String((request && request.url) || ""), "http://local");
        const sid = String(u.searchParams.get("sessionId") || "").trim() || undefined;
        const strictSession = u.searchParams.get("strictSession") === "1" || u.searchParams.get("strictSession") === "true";
        if (strictSession && !sid) {
          return json({
            ok: true,
            events: [],
            hasMore: false,
            nextBeforeTs: null,
            nextBeforeKeys: [],
            maintenance: null,
          });
        }
        const typ = String(u.searchParams.get("type") || "all").trim();
        const lim = Math.max(1, Math.min(200, Number(u.searchParams.get("limit")) || 60));
        const sinceMs = Number(u.searchParams.get("sinceMs")) || 0;
        const untilMs = Number(u.searchParams.get("untilMs")) || 0;
        const beforeTs = Number(u.searchParams.get("beforeTs")) || 0;
        const beforeKeysRaw = String(u.searchParams.get("beforeKeys") || "").trim();
        const beforeKeysSet = beforeKeysRaw ? new Set(beforeKeysRaw.split(",").filter(Boolean)) : null;
        const hideNoise = u.searchParams.get("hideNoise") === "1" || u.searchParams.get("hideNoise") === "true";
        const onlyAnomaly = u.searchParams.get("onlyAnomaly") === "1" || u.searchParams.get("onlyAnomaly") === "true";
        const q = String(u.searchParams.get("q") || "").trim().toLowerCase();

        const priorSameCount = beforeKeysSet ? beforeKeysSet.size : 0;
        const fetchLim = Math.min(200, Math.max(q ? Math.max(lim * 2, 120) : lim + 16, lim + 16 + priorSameCount));
        const common = {
          sessionId: sid,
          limit: fetchLim,
          sinceMs: sinceMs > 0 ? sinceMs : undefined,
          untilMs: untilMs > 0 ? untilMs : undefined,
          beforeTs: beforeTs > 0 ? beforeTs : undefined,
          beforeTsInclusive: !!(beforeTs > 0 && beforeKeysSet && beforeKeysSet.size > 0),
        };
        const titleCache = new Map();
        const titleOf = (id) => {
          if (!id) return "";
          if (titleCache.has(id)) return titleCache.get(id);
          const t = readSessionTitle(id) || "";
          titleCache.set(id, t);
          return t;
        };

        const feed = [];
        if (typ === "all" || typ === "checkpoint") {
          for (const c of store.listCheckpoints({ ...common, hideNoise, onlyAnomaly })) {
            feed.push({ kind: "checkpoint", ts: c.createdAt, sessionId: c.sessionId, sessionTitle: titleOf(c.sessionId), data: c });
          }
        }
        if (typ === "all" || typ === "gate") {
          for (const g of store.listGateEvents({ ...common, hideNoise, onlyAnomaly })) {
            feed.push({ kind: "gate", ts: g.createdAt, sessionId: g.sessionId, sessionTitle: titleOf(g.sessionId), data: g });
          }
        }
        if (!onlyAnomaly && (typ === "all" || typ === "curation")) {
          for (const ulog of store.listCurationLog(common)) {
            feed.push({ kind: "curation", ts: ulog.createdAt, sessionId: ulog.sessionId, sessionTitle: titleOf(ulog.sessionId), data: ulog });
          }
        }
        if (!onlyAnomaly && (typ === "all" || typ === "recall") && typeof store.listRecallEvents === "function") {
          for (const rc of store.listRecallEvents({ ...common, injectedOnly: true })) {
            feed.push({ kind: "recall", ts: rc.createdAt, sessionId: rc.sessionId, sessionTitle: titleOf(rc.sessionId), data: rc });
          }
        }

        const scopedFeed = sid
          ? feed.filter((ev) => ev && String(ev.sessionId || "").trim() === sid)
          : feed;

        const filtered = q ? scopedFeed.filter((ev) => {
          const d = ev.data || {};
          const hay = [
            ev.sessionId, ev.sessionTitle, ev.kind,
            d.triggerSource, d.triggerBasis, d.distillMode, d.model, d.skipReason,
            d.cue, d.verdict, Array.isArray(d.reasons) ? d.reasons.join(" ") : "",
            d.op, d.after && d.after.content, d.before && d.before.content,
            Array.isArray(d.items) ? d.items.map((x) => x && x.content).join(" ") : "",
          ].filter(Boolean).join(" ").toLowerCase();
          return hay.includes(q);
        }) : scopedFeed;

        const evKeyOf = (ev) => `${ev.kind}:${(ev.data && ev.data.id) ?? ""}`;
        const afterCursor = (beforeTs > 0 && beforeKeysSet && beforeKeysSet.size > 0)
          ? filtered.filter((ev) => (ev.ts || 0) < beforeTs || !beforeKeysSet.has(evKeyOf(ev)))
          : filtered;

        afterCursor.sort((a, b) => {
          const dt = (b.ts || 0) - (a.ts || 0);
          if (dt !== 0) return dt;
          const ka = String(a.kind || "");
          const kb = String(b.kind || "");
          if (ka !== kb) return ka < kb ? -1 : 1;
          const ia = String((a.data && a.data.id) || "");
          const ib = String((b.data && b.data.id) || "");
          return ia < ib ? 1 : ia > ib ? -1 : 0;
        });
        const hasMore = afterCursor.length > lim;
        const page = afterCursor.slice(0, lim);
        const nextBeforeTs = hasMore && page.length ? page[page.length - 1].ts : null;
        const curSameKeys = nextBeforeTs != null
          ? page.filter((ev) => ev.ts === nextBeforeTs).map(evKeyOf)
          : [];
        const nextBeforeKeys = nextBeforeTs != null
          ? (nextBeforeTs === beforeTs && beforeKeysSet
              ? Array.from(new Set([...beforeKeysSet, ...curSameKeys]))
              : curSameKeys)
          : [];
        return json({
          ok: true,
          events: page,
          hasMore,
          nextBeforeTs,
          nextBeforeKeys,
          maintenance: typeof store.previewMaintenance === "function" ? store.previewMaintenance() : null,
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 7b. GET /api/resido/v2/savings?sessionId=...&limit=30&beforeTs=&beforeId= — 单会话全周期多轮节约账单游标分页
  reg({
    path: "/api/resido/v2/savings",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        const u = new URL(String((request && request.url) || ""), "http://local");
        const sid = String(u.searchParams.get("sessionId") || "").trim();
        const lim = Math.max(1, Math.min(200, Number(u.searchParams.get("limit")) || 30));
        const beforeTs = Number(u.searchParams.get("beforeTs")) || 0;
        const beforeId = String(u.searchParams.get("beforeId") || "").trim();
        if (!sid || typeof store.listSessionSavingsEvents !== "function") {
          return json({ ok: true, events: [], hasMore: false, nextBeforeTs: null, nextBeforeId: "" });
        }
        const res = store.listSessionSavingsEvents({
          sessionId: sid,
          limit: lim,
          beforeTs,
          beforeId,
          now: Date.now(),
        });
        return json({
          ok: true,
          sessionId: sid,
          events: res.events || [],
          hasMore: !!res.hasMore,
          nextBeforeTs: res.nextBeforeTs ?? null,
          nextBeforeId: res.nextBeforeId || "",
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });


  // 10. GET /api/contextledger/v2/cockpit?range=24h|7d|30d|all&sessionId=&fresh=1
  reg({
    path: "/api/resido/v2/cockpit",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const t0 = performance.now();
        const u = new URL(String((request && request.url) || ""), "http://local");
        const rawRange = String(u.searchParams.get("range") || "24h").trim();
        const range = (rawRange === "24h" || rawRange === "7d" || rawRange === "30d" || rawRange === "all")
          ? rawRange : "24h";
        const granularity = String(u.searchParams.get("granularity") || "").trim().toLowerCase();
        const sid = String(u.searchParams.get("sessionId") || "").trim() || null;
        const fresh = u.searchParams.get("fresh") === "1";
        const cacheKey = `${range}\u0000${granularity}\u0000${sid || ""}`;
        const now = Date.now();
        if (!fresh) {
          const hit = cockpitCache.get(cacheKey);
          if (hit && (now - hit.ts) < 2000) {
            return new Response(hit.text, { status: 200, headers: { "content-type": "application/json" } });
          }
        }

        const hostDir = await queryHostSessions();
        const analytics = store.getCockpitAnalytics({ range, granularity, sessionId: sid, now });
        const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
        const prunerCfg = readPrunerConfig(bridgeDir);
        const recallCfg = readRecallConfig(bridgeDir);
        const gateMode = readGateModeFile(bridgeDir);

        // 读取 SQLite 持久化会话快照（确保 DSH 重启后未加载会话仍保留最后实测压力/SNR，绝不归零）
        const snapMap = new Map();
        if (typeof store.listSessionSnapshots === "function") {
          for (const sn of store.listSessionSnapshots(300)) snapMap.set(sn.sessionId, sn);
        }

        const blankSessionRow = (id, extra = {}) => ({
          sessionId: id,
          title: readSessionTitle(id) || "",
          live: false,
          stateKind: "unsampled",
          sampledAt: null,
          savedPageTokens: 0,
          savedPruneTokens: 0,
          totalSavedTokens: 0,
          avgCompressRatio: null,
          appliedPages: 0,
          prunePasses: 0,
          rolledBack: 0,
          skipped: 0,
          lastModel: null,
          lastCheckpointAt: 0,
          gateChecks: 0,
          gateOptimal: 0,
          gateSuboptimal: 0,
          gateTimeouts: 0,
          gatePassRate: null,
          gateAvgMs: 0,
          recallChecks: 0,
          recallCandidates: 0,
          recallInjected: 0,
          recallCited: 0,
          recallCiteRate: null,
          recallAvgTok: 0,
          activeMemories: 0,
          lockedMemories: 0,
          lastActivityAt: 0,
          model: null,
          turns: null,
          contextWindow: DEFAULT_CONTEXT_WINDOW,
          pressureTokens: null,
          pressureRatio: null,
          snr: null,
          shouldTrigger: false,
          snrReason: null,
          noiseBreakdown: null,
          ...extra,
        });

        // 1) 先合入 SQLite 时间窗内有治理记录的会话（剔除 subagent 与已归档）
        const byId = new Map();
        for (const r of analytics.bySession || []) {
          if (hostDir.subagentIds.has(r.sessionId) || hostDir.archivedIds.has(r.sessionId)) continue;
          byId.set(r.sessionId, blankSessionRow(r.sessionId, {
            ...r,
            title: readSessionTitle(r.sessionId) || "",
            model: r.lastModel || null,
          }));
        }

        // 2) 合入宿主全量主会话目录（与 DSH 左侧边栏主会话对齐；排除 blank 且无快照/历史的空草稿）
        for (const [id, rec] of hostDir.mainById.entries()) {
          if (byId.has(id)) continue;
          const sn = snapMap.get(id) || null;
          if (rec && rec.blank && !sn) continue;
          const createdTs = rec && rec.header && rec.header.createdAt ? new Date(rec.header.createdAt).getTime() : 0;
          byId.set(id, blankSessionRow(id, {
            lastActivityAt: Math.max(sn ? sn.sampledAt : 0, Number.isFinite(createdTs) ? createdTs : 0),
          }));
        }

        // 3) 若某会话有历史持久化快照但不在上述集合（且未被标为 subagent/archived），也合入以便重启无缝延续
        for (const [id, sn] of snapMap.entries()) {
          if (byId.has(id) || hostDir.subagentIds.has(id) || hostDir.archivedIds.has(id)) continue;
          if (hostDir.available && !hostDir.mainById.has(id)) continue;
          byId.set(id, blankSessionRow(id, { lastActivityAt: sn.sampledAt || 0 }));
        }

        // 4) 对尚未在内存加载的会话回填 SQLite 持久化快照（stateKind = "snapshot"）
        for (const row of byId.values()) {
          const sn = snapMap.get(row.sessionId);
          if (!sn) continue;
          row.stateKind = "snapshot";
          row.sampledAt = sn.sampledAt || null;
          row.model = row.model || sn.model || null;
          row.turns = sn.turns;
          row.contextWindow = sn.contextWindow || DEFAULT_CONTEXT_WINDOW;
          row.pressureTokens = sn.pressureTokens;
          row.pressureRatio = sn.pressureRatio;
          row.healthBand = classifyContextHealthBand({
            pressureTokens: sn.pressureTokens,
            contextWindow: sn.contextWindow || DEFAULT_CONTEXT_WINDOW,
            pressureCeiling: trigCfg.pressureRatioCeiling,
            deadzoneSuppressed: sn.snrReason === "low-pressure-deadzone",
            kvDeferred: sn.snrReason === "kv-roi-deferred",
            shouldTrigger: !!sn.shouldTrigger,
          }).band;
          row.snr = sn.snr;
          row.shouldTrigger = !!sn.shouldTrigger;
          row.snrReason = sn.snrReason || null;
          row.noiseBreakdown = sn.noiseBreakdown || null;
          row.lastActivityAt = Math.max(row.lastActivityAt || 0, sn.sampledAt || 0);
        }

        // 5) 合并内存中实时加载的主会话（最高优先级，并顺手刷新 SQLite session_snapshots）
        const liveList = liveSessionsList(ctx);
        for (const s of liveList) {
          if (!isMainLiveSession(s)) continue;
          const sidLive = String((s && (s.id || s.sessionId)) || "");
          if (!sidLive || hostDir.subagentIds.has(sidLive) || hostDir.archivedIds.has(sidLive)) continue;
          const captured = captureSessionSnapshot(s, { store, bridgeDir, pressureFn, trigCfg });
          if (!captured) continue;
          const { snap } = captured;
          const livePatch = {
            title: readSessionTitle(snap.sessionId) || "",
            live: true,
            stateKind: "live",
            sampledAt: snap.sampledAt,
            model: snap.model || null,
            turns: snap.turns,
            contextWindow: snap.contextWindow,
            pressureTokens: snap.pressureTokens,
            pressureRatio: snap.pressureRatio,
            pressureBasis: snap.pressureBasis || null,
            cacheHitRatio: snap.cacheHitRatio ?? null,
            healthBand: snap.healthBand || null,
            snr: snap.snr,
            shouldTrigger: snap.shouldTrigger,
            snrReason: snap.snrReason,
            noiseBreakdown: snap.noiseBreakdown,
          };

          const prev = byId.get(snap.sessionId);
          if (prev) {
            Object.assign(prev, livePatch, {
              title: livePatch.title || prev.title,
              model: livePatch.model || prev.model,
              lastActivityAt: Math.max(prev.lastActivityAt || 0, now),
            });
          } else {
            byId.set(snap.sessionId, blankSessionRow(snap.sessionId, {
              ...livePatch,
              lastModel: livePatch.model,
              lastActivityAt: now,
            }));
          }
        }

        const stateRank = (s) => (s.stateKind === "live" ? 2 : s.stateKind === "snapshot" ? 1 : 0);
        const allSessions = [...byId.values()].sort((a, b) => {
          if (stateRank(a) !== stateRank(b)) return stateRank(b) - stateRank(a);
          return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
        });
        const scopedSessions = sid ? allSessions.filter((s) => s.sessionId === sid) : allSessions;
        const liveScoped = scopedSessions.filter((s) => s.stateKind === "live");
        const snapScoped = scopedSessions.filter((s) => s.stateKind === "snapshot");
        const unsampledScoped = scopedSessions.filter((s) => s.stateKind === "unsampled");
        const observedScoped = scopedSessions.filter((s) => s.stateKind === "live" || s.stateKind === "snapshot");
        const maxPressureRatio = observedScoped.reduce((m, s) => Math.max(m, Number(s.pressureRatio) || 0), 0);
        const isDeferredQuiet = (r) => r === "low-pressure-deadzone" || r === "kv-roi-deferred";
        const warnCount = observedScoped.filter((s) =>
          (Number(s.pressureRatio) || 0) >= (trigCfg.pressureRatioCeiling || DEFAULT_SNR_CONFIG.pressureRatioCeiling)
          || !!s.shouldTrigger
          || (s.stateKind !== "live" && s.snr != null && s.snr < (trigCfg.snrThreshold || DEFAULT_SNR_CONFIG.snrThreshold) && !isDeferredQuiet(s.snrReason))
        ).length;

        const apiLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
        const payload = {
          ok: true,
          range,
          sessionId: sid,
          generatedAt: now,
          apiLatencyMs,
          retentionNote: (range === "30d" || range === "all") ? `守门/召回日志滚动保留 ${DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays} 天` : null,
          engineStatus: {
            pluginGate: gateState(bridgeDir),
            engineV2: effectiveV2Switch(bridgeDir, config),
            gateMode,
            triggerEnabled: !!trigCfg.enabled,
            triggerMode: trigCfg.mode,
            snrThreshold: trigCfg.snrThreshold,
            pressureCeiling: trigCfg.pressureRatioCeiling,
            hardCeiling: OFFICIAL_HARD_CEILING,
            defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
            retentionDays: DEFAULT_RETENTION_CONFIG.gateLogMaxAgeDays,
            prunerEnabled: !!prunerCfg.enabled,
            imageOffloadEnabled: !!prunerCfg.imageOffloadEnabled,
            rollbackMode: readStorageConfig(bridgeDir).rollbackMode,
            recallEnabled: !!recallCfg.enabled,
            recallMaxTokens: recallCfg.maxTokens,
          },
          liveSummary: {
            liveCount: liveScoped.length,
            snapCount: snapScoped.length,
            unsampledCount: unsampledScoped.length,
            observedCount: observedScoped.length,
            totalSessions: scopedSessions.length,
            maxPressureRatio,
            warnCount,
          },
          checkpoints: analytics.checkpoints,
          multiTurn: analytics.multiTurn || null,
          ...(analytics.sessionDetail ? { sessionDetail: analytics.sessionDetail } : {}),
          snrBeforeStats: analytics.snrBeforeStats,
          snrAfterStats: analytics.snrAfterStats || null,
          triggerDist: analytics.triggerDist,
          distillModes: analytics.distillModes,
          skipReasons: analytics.skipReasons,
          gate: analytics.gate,
          recall: analytics.recall,
          memories: analytics.memories,
          timeline: {
            unit: analytics.bucketUnit,
            granularity: analytics.bucketGranularity,
            options: analytics.bucketOptions,
            bucketMs: analytics.bucketMs,
            buckets: analytics.buckets,
          },
          sessions: allSessions.slice(0, 200),
          sessionsTotal: allSessions.length,
          selfObs: analytics.selfObs,
          evalBaseline: readEvalBaseline(bridgeDir),
        };
        const text = JSON.stringify(payload);
        cockpitCache.set(cacheKey, { ts: now, text });
        if (cockpitCache.size > 16) cockpitCache.delete(cockpitCache.keys().next().value);
        return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 12. GET /api/resido/v2/live-pulse?sinceTs=&sessionId=&buckets=24h — 轻量实时脉搏 + 可选 24H×10m 细粒度堆叠分桶
  if (enablePulseTimer && ownsPulse) {
    pulse.startTimer(ctx, 3000);
    disposers.push(() => { try { pulse.dispose(); } catch {} });
  }
  const FINE_BUCKET_MS = 10 * 60 * 1000;
  const FINE_BUCKET_COUNT = 144; // 24H / 10m = 144 桶，8H 视口 = 48 桶
  const FINE_CACHE_TTL_MS = 15000;
  const buildFine24hBuckets = (nowMs) => {
    const endMs = Math.ceil(nowMs / FINE_BUCKET_MS) * FINE_BUCKET_MS;
    const curWriteSeq = (store && typeof store.getWriteSeq === "function") ? store.getWriteSeq() : -1;
    const curPulseSeq = (pulse && typeof pulse.getPulseSeq === "function") ? pulse.getPulseSeq() : -1;
    const cache = getFineBucketsCache();
    if (
      cache.data
      && cache.endMs === endMs
      && (curWriteSeq < 0 || cache.writeSeq === curWriteSeq)
      && (curPulseSeq < 0 || cache.pulseSeq === curPulseSeq)
      && (nowMs - cache.at) < FINE_CACHE_TTL_MS
    ) {
      return cache.data;
    }
    const originMs = endMs - FINE_BUCKET_COUNT * FINE_BUCKET_MS;
    const buckets = Array.from({ length: FINE_BUCKET_COUNT }, (_, i) => ({
      startMs: originMs + i * FINE_BUCKET_MS,
      endMs: originMs + (i + 1) * FINE_BUCKET_MS,
      pageTok: 0,
      pruneTok: 0,
      recallTok: 0,
      gateChecks: 0,
      pageEvt: 0,
      pruneEvt: 0,
      maxPressure: 0,
      avgPressure: 0,
      _pSum: 0,
      _pCnt: 0,
    }));
    const idxOf = (ts) => {
      const t = Number(ts) || 0;
      if (t < originMs || t > endMs) return -1;
      const idx = Math.floor((t - originMs) / FINE_BUCKET_MS);
      return idx >= FINE_BUCKET_COUNT ? FINE_BUCKET_COUNT - 1 : idx;
    };
    const pushP = (b, pr) => {
      const n = Number(pr);
      if (!Number.isFinite(n) || n <= 0) return;
      const clamped = Math.min(1, n);
      if (clamped > b.maxPressure) b.maxPressure = clamped;
      b._pSum += clamped;
      b._pCnt += 1;
    };
    try {
      if (store && typeof store.listFinePulseInputs === "function") {
        const inp = store.listFinePulseInputs({ sinceMs: originMs, limit: 1000 });
        for (const c of (inp.checkpoints || [])) {
          const bi = idxOf(c && c.created_at);
          if (bi < 0) continue;
          const b = buckets[bi];
          const dm = String(c.distill_mode || "");
          if (dm === "adopt-readonly") continue;
          if (c.status === "applied") {
            const saved = Math.max(0, (Number(c.before_tokens) || 0) - (Number(c.after_tokens) || 0));
            const isPrune = dm === "tool-prune" || dm === "image-offload" || c.trigger_source === "intra-turn-prune";
            if (isPrune) { b.pruneTok += saved; b.pruneEvt += 1; }
            else { b.pageTok += saved; b.pageEvt += 1; }
          }
          pushP(b, c.pressure_ratio_before);
        }
        for (const r of (inp.recalls || [])) {
          const bi = idxOf(r && r.created_at);
          if (bi < 0) continue;
          buckets[bi].recallTok += Math.max(0, Number(r.injected_tokens) || 0);
        }
        for (const g of (inp.gates || [])) {
          const bi = idxOf(g && g.created_at);
          if (bi < 0) continue;
          buckets[bi].gateChecks += Math.max(1, Number(g.count) || 1);
        }
        for (const sn of (inp.snapshots || [])) {
          const bi = idxOf(sn && sn.sampled_at);
          if (bi < 0) continue;
          pushP(buckets[bi], sn.pressure_ratio);
        }
      } else {
        if (store && typeof store.listCheckpoints === "function") {
          for (const c of store.listCheckpoints({ sinceMs: originMs, limit: 1000 })) {
            const bi = idxOf(c && c.createdAt);
            if (bi < 0) continue;
            const b = buckets[bi];
            const dm = String(c.distillMode || "");
            if (dm === "adopt-readonly") continue;
            if (c.status === "applied") {
              const saved = Math.max(0, (Number(c.beforeTokens) || 0) - (Number(c.afterTokens) || 0));
              const isPrune = dm === "tool-prune" || dm === "image-offload" || c.triggerSource === "intra-turn-prune";
              if (isPrune) { b.pruneTok += saved; b.pruneEvt += 1; }
              else { b.pageTok += saved; b.pageEvt += 1; }
            }
            pushP(b, c.pressureRatioBefore);
          }
        }
        if (store && typeof store.listRecallEvents === "function") {
          for (const r of store.listRecallEvents({ sinceMs: originMs, limit: 1000 })) {
            const bi = idxOf(r && r.createdAt);
            if (bi < 0) continue;
            buckets[bi].recallTok += Math.max(0, Number(r.injectedTokens) || 0);
          }
        }
        if (store && typeof store.listGateEvents === "function") {
          for (const g of store.listGateEvents({ sinceMs: originMs, limit: 1000 })) {
            const bi = idxOf(g && g.createdAt);
            if (bi < 0) continue;
            const b = buckets[bi];
            b.gateChecks += Math.max(1, Number(g.count) || 1);
            const pr = g && g.readings && (g.readings.pressureRatio ?? g.readings.pressure);
            pushP(b, pr);
          }
        }
        if (store && typeof store.listSessionSnapshots === "function") {
          for (const sn of store.listSessionSnapshots(PULSE_MAX_SESSIONS)) {
            const bi = idxOf(sn && sn.sampledAt);
            if (bi < 0) continue;
            pushP(buckets[bi], sn.pressureRatio);
          }
        }
      }
      const liveQ = pulse.query({ sinceTs: 0, windowMs: 24 * 3600 * 1000, limit: PULSE_GLOBAL_MAX });
      for (const p of (liveQ.globalPoints || [])) {
        const bi = idxOf(p && p.ts);
        if (bi < 0) continue;
        const b = buckets[bi];
        pushP(b, p.maxPressure);
        if ((Number(p.turnEvt) || 0) > 0) b.gateChecks = Math.max(b.gateChecks, Number(p.turnEvt));
      }
    } catch { /* fail-soft */ }

    const clean = buckets.map((b) => ({
      startMs: b.startMs,
      endMs: b.endMs,
      pageTok: Math.round(b.pageTok),
      pruneTok: Math.round(b.pruneTok),
      recallTok: Math.round(b.recallTok),
      gateChecks: Math.round(b.gateChecks),
      pageEvt: b.pageEvt,
      pruneEvt: b.pruneEvt,
      maxPressure: Number(b.maxPressure.toFixed(4)),
      avgPressure: b._pCnt > 0 ? Number((b._pSum / b._pCnt).toFixed(4)) : Number(b.maxPressure.toFixed(4)),
    }));
    setFineBucketsCache({
      at: nowMs,
      endMs,
      writeSeq: curWriteSeq,
      pulseSeq: curPulseSeq,
      data: { bucketMs: FINE_BUCKET_MS, originMs, endMs, buckets: clean },
    });
    return getFineBucketsCache().data;
  };

  reg({
    path: "/api/resido/v2/live-pulse",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        const u = new URL(String((request && request.url) || ""), "http://local");
        const sinceTs = Number(u.searchParams.get("sinceTs")) || 0;
        const windowHours = Number(u.searchParams.get("windowHours")) || 8;
        const windowMs = Math.max(1, Math.min(24, windowHours)) * 3600 * 1000;
        const sid = String(u.searchParams.get("sessionId") || "").trim();
        const limit = Number(u.searchParams.get("limit")) || PULSE_GLOBAL_MAX;
        const wantBuckets24h = u.searchParams.get("buckets") === "24h";
        const nowMs = Date.now();
        pulse.seedFromStore(store, nowMs);
        if (sinceTs === 0) pulse.sampleLiveSessions(ctx, { now: nowMs, minIntervalMs: 2500 });
        const res = pulse.query({ sinceTs, sessionId: sid, limit, windowMs });
        if (!res.serverTs) res.serverTs = nowMs;
        if (sid && store && typeof store.listGateEvents === "function") {
          try {
            const latestG = store.listGateEvents({ sessionId: sid, limit: 1 })[0] || null;
            if (latestG) {
              const critObj = (latestG.criteria && typeof latestG.criteria === "object") ? latestG.criteria : {};
              const failedCriteria = Object.entries(critObj)
                .filter(([, okFlag]) => okFlag === false)
                .map(([k]) => k);
              res.sessionGate = {
                id: Number(latestG.id) || 0,
                ts: Number(latestG.createdAt) || 0,
                verdict: String(latestG.verdict || "optimal"),
                failedCriteria,
              };
            }
          } catch { /* fail-soft */ }
        }
        if (wantBuckets24h) {
          res.buckets24h = buildFine24hBuckets(nowMs);
        }
        return json(res);
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

}
