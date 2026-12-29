/**
 * v2_api_sessions.js — /sessions, /workspace & /source HTTP routes.
 * Split from v2_api.js (Wave D) with zero circular imports.
 */
import { gateState } from "../core/tools.js";
import { effectiveV2Switch } from "./store.js";
import { renderWorkingSet, estimateWorksetTokens } from "./workset.js";
import { inspectSurfaceCheckpoint, evaluateLiveMemoryPatch } from "./live_sync.js";
import { readHostInstructions } from "./host_instructions.js";
import { reduceExecutionState, extractExecutionStateFromWorkingSet } from "./execution.js";
import { readTriggerConfig, evaluateSnrTrigger, classifyContextHealthBand } from "./snr.js";
import { readPrunerConfig } from "./pruner.js";
import { discoverColdSessionsAsync } from "./cold_sessions.js";
import { readSessionEventsNative } from "./dsh_session_context.js";
import { liveSessionsList, getLiveSession, inspectLiveSession, isMainLiveSession } from "./v2_pulse.js";
import { resolveSessionModel } from "./distill_predistill.js";

export function registerV2SessionRoutes(deps) {
  const {
    ctx, reg, json, eventText, bridgeDir, config, store, gateRef, pressureFn,
    readSessionTitle, mustKeepFn, hostInstructionsFn, resolveCwdForSid,
    sessionsRoot, queryHostSessions, getSessionQuery = () => null,
    sessionContextPort = null, sessionProjection = null, liveSyncChannel = "pre-step", readGateModeFile,
  } = deps;

  // 1. GET /api/contextledger/v2/sessions
  reg({
    path: "/api/resido/v2/sessions",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: async () => {
      try {
        const hostDir = await queryHostSessions();
        const dbRows = store.listSessionSummaries();
        const snapMap = new Map();
        if (typeof store.listSessionSnapshots === "function") {
          for (const sn of store.listSessionSnapshots(300)) snapMap.set(sn.sessionId, sn);
        }
        const byId = new Map();
        for (const r of dbRows) {
          if (hostDir.subagentIds.has(r.sessionId) || hostDir.archivedIds.has(r.sessionId)) continue;
          const sn = snapMap.get(r.sessionId) || null;
          byId.set(r.sessionId, {
            ...r,
            title: readSessionTitle(r.sessionId) || "",
            live: false,
            stateKind: sn ? "snapshot" : "unsampled",
            sampledAt: sn ? sn.sampledAt : null,
            liveInfo: null,
          });
        }
        // 合入宿主已知但尚未写入 SQLite 的冷主会话（与侧边栏对齐）
        for (const [id, rec] of hostDir.mainById.entries()) {
          if (byId.has(id)) continue;
          const sn = snapMap.get(id) || null;
          if (rec && rec.blank && !sn) continue;
          const createdTs = rec && rec.header && rec.header.createdAt ? new Date(rec.header.createdAt).getTime() : 0;
          byId.set(id, {
            sessionId: id,
            title: readSessionTitle(id) || "",
            live: false,
            stateKind: sn ? "snapshot" : "unsampled",
            sampledAt: sn ? sn.sampledAt : null,
            liveInfo: null,
            activeMemories: 0,
            lockedMemories: 0,
            appliedCheckpoints: 0,
            skippedCheckpoints: 0,
            lastCheckpointAt: 0,
            lastDistillMode: null,
            lastBeforeTokens: 0,
            lastAfterTokens: 0,
            lastGateVerdict: null,
            lastGateAt: 0,
            lastActivityAt: Math.max(sn ? sn.sampledAt : 0, Number.isFinite(createdTs) ? createdTs : 0),
          });
        }
        const liveList = liveSessionsList(ctx);
        for (const s of liveList) {
          if (!isMainLiveSession(s)) continue;
          const info = inspectLiveSession(s, pressureFn);
          if (!info || !info.sessionId) continue;
          if (hostDir.subagentIds.has(info.sessionId) || hostDir.archivedIds.has(info.sessionId)) continue;
          const prev = byId.get(info.sessionId);
          if (prev) {
            prev.live = true;
            prev.stateKind = "live";
            prev.sampledAt = Date.now();
            prev.liveInfo = info;
            if (!prev.title) prev.title = readSessionTitle(info.sessionId) || "";
          } else {
            if (info.surfaceNodes === 0 && info.pressureTokens === 0) continue;
            byId.set(info.sessionId, {
              sessionId: info.sessionId,
              title: readSessionTitle(info.sessionId) || "",
              live: true,
              stateKind: "live",
              sampledAt: Date.now(),
              liveInfo: info,
              activeMemories: 0,
              lockedMemories: 0,
              appliedCheckpoints: 0,
              skippedCheckpoints: 0,
              lastCheckpointAt: 0,
              lastDistillMode: null,
              lastBeforeTokens: 0,
              lastAfterTokens: 0,
              lastGateVerdict: null,
              lastGateAt: 0,
              lastActivityAt: Date.now(),
            });
          }
        }
        const rankOf = (s) => (s.stateKind === "live" ? 2 : s.stateKind === "snapshot" ? 1 : 0);
        const sessions = [...byId.values()].sort((a, b) => {
          if (rankOf(a) !== rankOf(b)) return rankOf(b) - rankOf(a);
          return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
        });
        if (sessionContextPort && typeof sessionContextPort.primeTitles === "function") {
          const untitledIds = sessions.filter((s) => !s.title).map((s) => s.sessionId);
          if (untitledIds.length > 0) {
            await sessionContextPort.primeTitles(untitledIds);
            for (const s of sessions) {
              if (!s.title) s.title = readSessionTitle(s.sessionId) || "";
            }
          }
        }
        const liveIds = sessions.filter((s) => s.live).map((s) => s.sessionId);
        const coldSessions = await discoverColdSessionsAsync({
          sessionQuery: getSessionQuery(),
          sessionsRoot,
          knownSessionIds: [...byId.keys(), ...liveIds],
          readSessionTitle,
          limit: 15,
        });
        return json({
          ok: true,
          engineV2: effectiveV2Switch(bridgeDir, config),
          pluginGate: gateState(bridgeDir),
          sessions,
          coldSessions,
          dbStats: store.stats(),
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 2. GET /api/contextledger/v2/workspace?sessionId=...
  reg({
    path: "/api/resido/v2/workspace",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: (request) => {
      try {
        let sid = "";
        try { sid = String(new URL(String(request && request.url || ""), "http://local").searchParams.get("sessionId") || "").trim(); } catch {}
        const liveList = liveSessionsList(ctx);
        if (!sid) {
          if (liveList.length) sid = String(liveList[0].id || liveList[0].sessionId || "");
          else {
            const sums = store.listSessionSummaries();
            sid = (sums[0] && sums[0].sessionId) || "";
          }
        }
        const liveSess = sid ? getLiveSession(ctx, sid) : null;
        const liveInfo = liveSess ? inspectLiveSession(liveSess, pressureFn) : null;
        const liveCwd = (liveSess && liveSess.header && liveSess.header.cwd) || (liveSess && liveSess.cwd) || resolveCwdForSid(sid) || undefined;
        const parentSessionId = (liveSess && liveSess.header && (liveSess.header.parentSession || liveSess.header.parentSessionId)) || undefined;
        const mk = mustKeepFn({ sessionId: sid, parentSessionId, cwd: liveCwd, store, resolveSessionCwd: resolveCwdForSid });
        const memories = sid
          ? store.listMemories({ sessionId: sid, projectKey: liveCwd, status: "active", includeShared: true, limit: 200 })
          : store.listMemories({ status: "active", limit: 200 });
        const resolved = sid
          ? store.listMemories({ sessionId: sid, status: "resolved", includeShared: false, limit: 50 })
          : [];
        const latestCheckpoint = sid ? store.getLatestCheckpoint(sid, "applied") : null;
        const recentCheckpoints = sid
          ? store.listCheckpoints({ sessionId: sid, limit: 15 }).filter((c) => c.status === "applied" || c.status === "rolled_back")
          : [];
        const gateObj = gateRef();
        const gateLiveState = gateObj && typeof gateObj.getState === "function" ? gateObj.getState() : null;
        const gateSummary = store.getGateSummary(sid || null);
        const lastGateFromDb = sid ? (store.listGateEvents({ sessionId: sid, limit: 1 })[0] || null) : null;
        const lastGateLive = (gateLiveState && gateLiveState.lastGateCheck
          && (!sid || gateLiveState.lastGateCheck.session === sid))
          ? gateLiveState.lastGateCheck : null;
        const curationLatest = store.listCurationLog({ sessionId: sid || undefined, limit: 1 });
        const canUndo = curationLatest.length > 0;
        let executionState = null;
        try {
          if (liveSess && liveSess.surface) {
            const liveNodes = Array.from(liveSess.surface.nodes || []);
            const liveEventAt = (seq) => { try { return liveSess.eventAt(seq); } catch { return undefined; } };
            const liveDerive = typeof liveSess.deriveEventMessage === "function"
              ? (e) => liveSess.deriveEventMessage(e) : null;
            const prunerCfg = readPrunerConfig(bridgeDir);
            executionState = reduceExecutionState(liveNodes, liveEventAt, {
              deriveMessage: liveDerive,
              toolClassOverrides: prunerCfg && prunerCfg.toolClassOverrides,
            });
          } else if (latestCheckpoint && latestCheckpoint.workingSet) {
            executionState = extractExecutionStateFromWorkingSet(latestCheckpoint.workingSet);
          }
        } catch { executionState = null; }
        const rendered = renderWorkingSet({
          mustKeep: mk,
          memories,
          executionState: (executionState && executionState.shouldRender) ? executionState : null,
        });
        const lastCkAt = latestCheckpoint ? latestCheckpoint.createdAt : 0;
        const surfaceCp = liveSess ? inspectSurfaceCheckpoint(liveSess) : { hasCheckpoint: false };
        const latestCurationAt = curationLatest[0] ? (Number(curationLatest[0].createdAt) || 0) : 0;
        // Iter 14：全操作感知待同步状态（含编辑/删除/已解决/改域/撤销）；仅在已有 Checkpoint 且自动同步未覆盖时亮起兜底重试按钮
        const hasPendingEdits = !!(surfaceCp.hasCheckpoint && (
          latestCurationAt > lastCkAt
          || memories.some((m) => m.userLocked && m.updatedAt > lastCkAt)
        ));
        const resolveLiveSyncChannel = () => (typeof liveSyncChannel === "function" ? liveSyncChannel() : liveSyncChannel) || "pre-step";
        let liveSyncStatus = {
          hasCheckpoint: !!surfaceCp.hasCheckpoint,
          channel: resolveLiveSyncChannel(),
          pendingLiveInjectCount: 0,
          revokedPending: false,
        };
        if (liveSess && sid) {
          try {
            const patchEv = evaluateLiveMemoryPatch({ store, session: liveSess, sessionId: sid });
            liveSyncStatus = {
              hasCheckpoint: !!surfaceCp.hasCheckpoint,
              channel: resolveLiveSyncChannel(),
              pendingLiveInjectCount: patchEv.shouldInject ? patchEv.items.length : 0,
              revokedPending: !!(patchEv.shouldInject && patchEv.revoked),
              skipReason: patchEv.skipReason || null,
            };
          } catch (_err) { void _err; /* fail-soft */ }
        }
        let hostInstructions = null;
        try {
          hostInstructions = (hostInstructionsFn || readHostInstructions)({ session: liveSess, cwd: liveCwd });
        } catch { hostInstructions = null; }

        // 实时计算当前活会话的可折叠区间信噪比（SNR）与冷启触发评估（零 LLM 成本，<1ms）
        let snr = null;
        if (liveSess && liveInfo) {
          try {
            const trigCfg = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
            const nodes = Array.from((liveSess.surface && liveSess.surface.nodes) || []);
            const eventAt = (seq) => { try { return liveSess.eventAt(seq); } catch { return undefined; } };
            const sessModel = liveInfo.model || resolveSessionModel(liveSess) || undefined;
            const ev = evaluateSnrTrigger({
              nodes,
              eventAt,
              hasPriorCheckpoint: !!latestCheckpoint,
              lastCheckpointAt: lastCkAt,
              pressureTokens: liveInfo.pressureTokens,
              contextWindow: liveInfo.contextWindow,
              cacheHitRatio: liveInfo.cacheHitRatio,
              model: sessModel,
              config: trigCfg,
            });
            const healthBand = classifyContextHealthBand({
              pressureTokens: liveInfo.pressureTokens,
              contextWindow: liveInfo.contextWindow,
              pressureCeiling: trigCfg.pressureRatioCeiling,
              deadzoneSuppressed: !!ev.deadzoneSuppressed,
              kvDeferred: !!ev.kvDeferred,
              shouldTrigger: !!ev.shouldTrigger,
            }).band;
            snr = {
              mode: trigCfg.mode,
              enabled: trigCfg.enabled,
              coldStart: ev.coldStart,
              realTurns: ev.realTurns,
              effectiveKeepTurns: ev.effectiveKeepTurns,
              contractedEarlyTurn: ev.contractedEarlyTurn,
              hasFoldableSpan: ev.hasFoldableSpan,
              shadowRange: ev.shadow ? [ev.shadow.startSeq, ev.shadow.endSeq] : null,
              shouldTrigger: ev.shouldTrigger,
              triggerSource: ev.triggerSource,
              triggerBasis: ev.triggerBasis,
              reason: ev.reason,
              pressureRatio: ev.pressureRatio,
              pressureBasis: liveInfo.pressureBasis || null,
              cacheHitRatio: ev.cacheHitRatio ?? liveInfo.cacheHitRatio ?? null,
              model: sessModel || null,
              kvProfile: (ev.kvProfile && (ev.kvProfile.id || ev.kvProfile.provider)) || null,
              changePointScore: (ev.changePoint && ev.changePoint.score != null) ? ev.changePoint.score : null,
              thrashingDetected: Boolean(ev.thrashing && ev.thrashing.detected),
              healthBand,
              elasticScale: ev.elasticScale ?? 1,
              deadzoneSuppressed: !!ev.deadzoneSuppressed,
              kvDeferred: !!ev.kvDeferred,
              kvBreakEvenSteps: ev.kvBreakEvenSteps ?? null,
              effectiveThresholds: ev.effectiveThresholds || null,
              metrics: ev.metrics,
              thresholds: ev.thresholds,
            };
          } catch { snr = null; }
        }

        const recallSummary = typeof store.getRecallSummary === "function" ? store.getRecallSummary(sid || null) : null;
        const recentRecalls = typeof store.listRecallEvents === "function"
          ? store.listRecallEvents({ sessionId: sid || undefined, injectedOnly: true, limit: 5 })
          : [];
        const promotionSuggestions = (sid && typeof store.getPromotionSuggestions === "function")
          ? store.getPromotionSuggestions(sid)
          : [];
        const projectConflicts = (typeof store.listProjectConflicts === "function")
          ? store.listProjectConflicts({
              projectKey: liveCwd || (sid ? store.getSessionProjectKey(sid) : null) || undefined,
              sessionId: sid || undefined,
              limit: 10,
            })
          : [];

        // Phase 3：为携带 supersedesId 的活跃记忆附带被替代旧版摘要（零额外 N+1 HTTP 请求）
        const enrichedMemories = (memories || []).map((m) => {
          if (!m || !m.supersedesId) return m;
          const prevMem = store.getMemory(m.supersedesId);
          return prevMem
            ? { ...m, supersededPreview: String(prevMem.content || "").slice(0, 120) }
            : m;
        });

        let projection = null;
        if (liveSess && sessionProjection && typeof sessionProjection.stateOf === "function") {
          try {
            projection = sessionProjection.stateOf(liveSess);
          } catch (_err) {
            void _err;
            projection = null;
          }
        }

        return json({
          ok: true,
          sessionId: sid,
          title: sid ? (readSessionTitle(sid) || "") : "",
          live: !!liveInfo,
          liveInfo,
          projection,
          snr,
          recallSummary,
          recentRecalls,
          promotionSuggestions,
          projectConflicts,
          hostInstructions,
          liveSyncStatus,
          mustKeep: mk,
          executionState,
          memories: enrichedMemories,
          resolved,
          latestCheckpoint,
          recentCheckpoints,
          renderedWorkingSet: rendered,
          hasPendingEdits,
          canUndo,
          gate: {
            mode: readGateModeFile(bridgeDir),
            summary: gateSummary,
            lastCheck: lastGateLive || (lastGateFromDb && {
              ts: new Date(lastGateFromDb.createdAt).toISOString(),
              session: lastGateFromDb.sessionId,
              verdict: lastGateFromDb.verdict,
              reasons: lastGateFromDb.reasons,
              criteria: lastGateFromDb.criteria,
              readings: lastGateFromDb.readings,
              checkMs: lastGateFromDb.checkMs,
            }) || null,
          },
          dbStats: store.stats(),
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });


  // 6. GET /api/resido/v2/source?sessionId=...&seqs=1,2,3 — 原文溯源（内存优先，冷会话经 sessionQuery.readEvent）
  reg({
    path: "/api/resido/v2/source",
    methods: ["GET", "HEAD"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const u = new URL(String((request && request.url) || ""), "http://local");
        const sid = String(u.searchParams.get("sessionId") || "").trim();
        const rawSeqs = String(u.searchParams.get("seqs") || "").trim();
        const seqs = rawSeqs
          ? rawSeqs.split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x)).slice(0, 30)
          : [];
        const sess = getLiveSession(ctx, sid);
        const formatEventItem = (seq, ev) => {
          const role = ev.type === "user/message" ? "user"
            : ev.type === "assistant/message" ? "assistant"
            : ev.type === "tool/result" ? "tool" : ev.type;
          const txt = eventText(ev);
          return {
            seq,
            role,
            time: ev.time || null,
            text: txt.length > 2000 ? txt.slice(0, 1999) + "…" : txt,
            tokens: estimateWorksetTokens(txt),
          };
        };
        if (!sess) {
          const sq = getSessionQuery();
          if (sq && sid && seqs.length > 0) {
            const coldEvents = await readSessionEventsNative({ sessionQuery: sq, sessionId: sid, seqs });
            if (Array.isArray(coldEvents) && coldEvents.length > 0) {
              const items = coldEvents.map((ev) => formatEventItem(Number(ev.seq ?? 0), ev));
              return json({ ok: true, live: false, fromSessionQuery: true, items });
            }
          }
          return json({ ok: true, live: false, items: [], note: "该会话当前未在内存中打开，打开该会话后即可直接查看原文片段。" });
        }
        const items = [];
        for (const seq of seqs) {
          let ev;
          try { ev = sess.eventAt(seq); } catch (_err) { void _err; ev = null; }
          if (!ev) continue;
          items.push(formatEventItem(seq, ev));
        }
        return json({ ok: true, live: true, items });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

}
