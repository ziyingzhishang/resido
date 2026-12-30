/**
 * v2_api_memories.js — Memory CRUD, live curation sync & /actions HTTP routes.
 * Split from v2_api.js (Wave D) with zero circular imports.
 */
import fs from "node:fs";
import path from "node:path";
import { VALID_SLOTS, VALID_SCOPES, normalizeProjectKey } from "./store.js";
import { inspectSurfaceCheckpoint } from "./live_sync.js";
import { inspectSnapshotsUsage, pruneSnapshotsNative } from "./distill.js";
import { discoverColdSessions, adoptColdSessionFile, defaultSessionsRoot } from "./cold_sessions.js";
import { isInternalSystemSession } from "./compact.js";
import { liveSessionsList, getLiveSession } from "./v2_pulse.js";

export function registerV2MemoryRoutes(deps) {
  const {
    ctx, reg, json, bridgeDir, config, store, distillerRef, resolveCwdForSid,
    sessionsRoot, getSessionQuery = () => null, cockpitCache,
  } = deps;

  async function syncCurationToLiveSessions({ primarySessionId = "", scopes = [], projectKeys = [] } = {}) {
    const targets = new Map();
    const addSess = (s) => {
      if (!s) return;
      const id = String(s.id || s.sessionId || "").trim();
      if (!id || isInternalSystemSession(s)) return;
      if (!targets.has(id)) targets.set(id, s);
    };
    const primarySid = String(primarySessionId || "").trim();
    if (primarySid && primarySid !== "global" && primarySid !== "project" && primarySid !== "unknown") {
      addSess(getLiveSession(ctx, primarySid));
    }
    const scopeSet = new Set((Array.isArray(scopes) ? scopes : [scopes]).filter(Boolean));
    const normPks = new Set((Array.isArray(projectKeys) ? projectKeys : [projectKeys]).map((k) => normalizeProjectKey(k)).filter(Boolean));
    if (scopeSet.has("global") || scopeSet.has("project")) {
      for (const s of liveSessionsList(ctx)) {
        if (scopeSet.has("global")) {
          addSess(s);
          continue;
        }
        const sCwd = normalizeProjectKey((s && s.header && s.header.cwd) || (s && s.cwd) || "");
        if (normPks.size > 0 && sCwd && normPks.has(sCwd)) addSess(s);
      }
    }

    const updatedSessions = [];
    const pendingNextStepSessions = [];
    const failedSessions = [];
    const dist = distillerRef();

    for (const [id, sess] of targets.entries()) {
      const cp = inspectSurfaceCheckpoint(sess);
      if (cp.hasCheckpoint && dist && typeof dist.manualRefresh === "function") {
        try {
          const r = await dist.manualRefresh(sess, { mode: "apply-memories" });
          if (r && r.applied) updatedSessions.push({ sessionId: id, compactionId: r.compactionId || null });
          else failedSessions.push({ sessionId: id, reason: (r && r.reason) || "apply-skipped" });
        } catch (e) {
          failedSessions.push({ sessionId: id, reason: String((e && e.message) || e).slice(0, 120) });
        }
      } else {
        pendingNextStepSessions.push(id);
      }
    }

    let mode = "saved-offline";
    if (failedSessions.length > 0) {
      mode = (updatedSessions.length > 0 || pendingNextStepSessions.length > 0) ? "partial-fallback" : "failed";
    } else if (updatedSessions.length > 0) {
      mode = "checkpoint-updated";
    } else if (pendingNextStepSessions.length > 0) {
      mode = "next-step-live-inject";
    }

    return {
      mode,
      updatedSessions,
      pendingNextStepSessions,
      failedSessions,
    };
  }

  /** 查询 DSH 宿主全量主会话目录（与左侧边栏同源，fail-soft 兼容无 sessionQuery 桩环境）。 */

  // 3. POST /api/contextledger/v2/memories — 新增人工记忆/硬约束（Iter 14：自动补写 projectKey + 双通道保存即生效）
  reg({
    path: "/api/resido/v2/memories",
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const body = await request.json();
        const content = String((body && body.content) || "").trim();
        if (!content) return json({ ok: false, error: "记忆内容不能为空" }, 400);
        const slot = VALID_SLOTS.has(body && body.slot) ? body.slot : "constraint";
        const scope = VALID_SCOPES.has(body && body.scope) ? body.scope : "session";
        const sessionId = String((body && body.sessionId) || (scope === "session" ? "unknown" : scope));
        const userLocked = body && body.userLocked !== undefined ? !!body.userLocked : true;
        const resolvedCwd = (body && (body.projectKey || body.cwd)) || resolveCwdForSid(sessionId);
        const projectKey = normalizeProjectKey(resolvedCwd);
        const memory = store.createMemory({
          sessionId, slot, scope, projectKey, content, userLocked, origin: "user",
          sourceSeqs: Array.isArray(body && body.sourceSeqs) ? body.sourceSeqs : [],
        });
        const sync = await syncCurationToLiveSessions({
          primarySessionId: sessionId,
          scopes: [scope],
          projectKeys: [projectKey],
        });
        cockpitCache.clear();
        return json({ ok: true, memory, sync });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    },
  });

  // 4. POST /api/contextledger/v2/memories/act — 编辑/锁定/已解决/删除/恢复/改域（Iter 14：自动补写 projectKey + 双通道保存即生效）
  reg({
    path: "/api/resido/v2/memories/act",
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const body = await request.json();
        const id = String((body && body.id) || "").trim();
        const action = String((body && body.action) || "").trim();
        if (!id) return json({ ok: false, error: "id 必填" }, 400);
        const prev = store.getMemory(id);
        const reqSid = String((body && body.sessionId) || (prev && prev.sessionId) || "").trim();
        if (action === "lineage") {
          const lineage = typeof store.getMemoryLineage === "function" ? store.getMemoryLineage(id) : null;
          if (!lineage) return json({ ok: false, error: "记忆条目不存在: " + id }, 404);
          return json({ ok: true, lineage });
        }
        if (action === "supersede") {
          const nextContent = String((body && body.content) || "").trim();
          if (!nextContent) return json({ ok: false, error: "替代记忆内容不能为空" }, 400);
          const pk = normalizeProjectKey((body && (body.projectKey || body.cwd)) || (prev && prev.projectKey) || resolveCwdForSid(reqSid));
          const res = store.supersedeMemory(id, {
            content: nextContent,
            slot: VALID_SLOTS.has(body && body.slot) ? body.slot : undefined,
            scope: VALID_SCOPES.has(body && body.scope) ? body.scope : undefined,
            tags: Array.isArray(body && body.tags) ? body.tags : undefined,
            sessionId: reqSid || (prev && prev.sessionId) || undefined,
            projectKey: pk,
            origin: "user",
          });
          const sync = await syncCurationToLiveSessions({
            primarySessionId: reqSid || (res.created && res.created.sessionId) || "",
            scopes: [prev && prev.scope, res.created && res.created.scope].filter(Boolean),
            projectKeys: [prev && prev.projectKey, res.created && res.created.projectKey].filter(Boolean),
          });
          cockpitCache.clear();
          return json({ ok: true, memory: res.created, superseded: res.superseded, sync });
        }
        let patch = {};
        if (action === "edit") {
          patch = { content: body.content, slot: body.slot, scope: body.scope };
        } else if (action === "lock") {
          patch = { userLocked: true };
        } else if (action === "unlock") {
          patch = { userLocked: false };
        } else if (action === "unprotect") {
          patch = { autoProtected: false };
        } else if (action === "resolve") {
          patch = { status: "resolved" };
        } else if (action === "delete") {
          patch = { status: "deleted" };
        } else if (action === "restore") {
          patch = { status: "active" };
        } else if (action === "scope") {
          if (!VALID_SCOPES.has(body && body.scope)) return json({ ok: false, error: "scope 非法" }, 400);
          patch = { scope: body.scope };
        } else {
          return json({ ok: false, error: "不支持的操作: " + action }, 400);
        }
        const targetScope = (patch.scope && VALID_SCOPES.has(patch.scope)) ? patch.scope : (prev && prev.scope);
        if (targetScope === "project" && !(prev && prev.projectKey)) {
          const pk = normalizeProjectKey((body && (body.projectKey || body.cwd)) || resolveCwdForSid(reqSid) || resolveCwdForSid(prev && prev.sessionId));
          if (pk) patch.projectKey = pk;
        }
        const memory = store.updateMemory(id, patch);
        const sync = await syncCurationToLiveSessions({
          primarySessionId: reqSid || (memory && memory.sessionId) || "",
          scopes: [prev && prev.scope, memory && memory.scope].filter(Boolean),
          projectKeys: [prev && prev.projectKey, memory && memory.projectKey].filter(Boolean),
        });
        cockpitCache.clear();
        return json({ ok: true, memory, sync });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    },
  });

  // 5. POST /api/contextledger/v2/memories/undo — 原子撤销（Iter 14：撤销后同样自动同步活会话）
  reg({
    path: "/api/resido/v2/memories/undo",
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        let body = {};
        try { body = await request.json(); } catch {}
        const sid = body && body.sessionId ? String(body.sessionId) : null;
        const res = store.undoLastCuration(sid);
        if (res && res.ok) {
          const u = res.undone || {};
          const scopes = [u.before && u.before.scope, u.after && u.after.scope].filter(Boolean);
          const pks = [u.before && u.before.projectKey, u.after && u.after.projectKey].filter(Boolean);
          const sync = await syncCurationToLiveSessions({
            primarySessionId: sid || u.sessionId || "",
            scopes,
            projectKeys: pks,
          });
          cockpitCache.clear();
          return json({ ...res, sync });
        }
        return json(res);
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    },
  });


  // 7b. GET /api/resido/v2/hygiene — pure read-only memory hygiene diagnostics (dry-run)
  reg({
    path: "/api/resido/v2/hygiene",
    methods: ["GET", "HEAD"],
    fetch: async (request) => {
      try {
        const u = new URL(request.url, "http://127.0.0.1");
        const projectKey = u.searchParams.get("projectKey") || undefined;
        const limit = Math.max(1, Math.min(200, Number(u.searchParams.get("limit")) || 80));
        const res = typeof store.diagnoseMemoryHygiene === "function"
          ? store.diagnoseMemoryHygiene({ projectKey, limit })
          : { ok: true, dryRun: true, totalIssues: 0, byCategory: {}, findings: [] };
        return json(res);
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });

  // 8. POST /api/contextledger/v2/actions — distill-now / apply-memories / rollback / prune / prune-noise / run-hygiene
  reg({
    path: "/api/resido/v2/actions",
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const body = await request.json();
        const action = String((body && body.action) || "").trim();
        const dist = distillerRef();
        if (action === "distill-now" || action === "apply-memories") {
          const sid = String((body && body.sessionId) || "").trim();
          const sess = getLiveSession(ctx, sid);
          if (!sess) return json({ ok: false, error: "该会话当前未在内存中打开，无法直接写入上下文" }, 400);
          if (!dist || typeof dist.manualRefresh !== "function") {
            return json({ ok: false, error: "换页器未就绪" }, 503);
          }
          const r = await dist.manualRefresh(sess, { mode: action === "apply-memories" ? "apply-memories" : "distill" });
          cockpitCache.clear();
          return json({ ok: !!r.applied, ...r });
        }
        if (action === "rollback") {
          const cpId = String((body && body.checkpointId) || "").trim();
          if (!cpId) return json({ ok: false, error: "checkpointId 必填" }, 400);
          if (!dist || typeof dist.rollbackCheckpoint !== "function") {
            return json({ ok: false, error: "回滚器未就绪" }, 503);
          }
          const cp = store.getCheckpoint(cpId);
          const isLive = !!(cp && getLiveSession(ctx, cp.sessionId));
          const res = dist.rollbackCheckpoint(cpId, {
            isLiveSession: isLive,
            force: !!(body && body.force),
            memoriesOnly: !!(body && body.memoriesOnly),
          });
          cockpitCache.clear();
          return json(res, res && res.code === "session-live" ? 409 : 200);
        }
        if (action === "prune") {
          store.pruneRetention();
          cockpitCache.clear();
          return json({
            ok: true,
            maintenance: typeof store.previewMaintenance === "function" ? store.previewMaintenance() : null,
            dbStats: store.stats(),
          });
        }
        if (action === "prune-noise") {
          const res = typeof store.pruneNoiseLogs === "function" ? store.pruneNoiseLogs() : { totalDeleted: 0 };
          cockpitCache.clear();
          return json({
            ok: true,
            ...res,
            maintenance: typeof store.previewMaintenance === "function" ? store.previewMaintenance() : null,
            dbStats: store.stats(),
          });
        }
        if (action === "run-hygiene") {
          const projectKey = body && body.projectKey ? String(body.projectKey).trim() : undefined;
          const wantApply = Boolean(body && body.apply === true);
          if (!wantApply) {
            const diag = typeof store.diagnoseMemoryHygiene === "function"
              ? store.diagnoseMemoryHygiene({ projectKey, limit: 100 })
              : { ok: true, dryRun: true, totalIssues: 0, byCategory: {}, findings: [] };
            return json({ ...diag, applied: false, dbStats: store.stats() });
          }
          const res = typeof store.applyMemoryHygiene === "function"
            ? store.applyMemoryHygiene({ projectKey, apply: true, limit: 500 })
            : { ok: true, dryRun: false, applied: true, appliedCount: 0, byCategory: {}, changes: [], remaining: { totalIssues: 0 } };
          cockpitCache.clear();
          return json({ ...res, dbStats: store.stats() });
        }
        if (action === "prune-snapshots") {
          const res = pruneSnapshotsNative(bridgeDir);
          cockpitCache.clear();
          return json({
            ok: true,
            ...res,
            snapshotsSummary: inspectSnapshotsUsage(bridgeDir),
          });
        }
        if (action === "adopt-cold") {
          const sid = String((body && body.sessionId) || "").trim();
          let filePath = String((body && body.filePath) || "").trim();
          const allowedRootRaw = sessionsRoot || defaultSessionsRoot();
          const canonicalPath = (p) => {
            const abs = path.resolve(String(p || ""));
            try { return fs.realpathSync(abs); } catch {}
            const parent = path.dirname(abs);
            if (parent === abs) return abs;
            return path.join(canonicalPath(parent), path.basename(abs));
          };
          const allowedRoot = canonicalPath(allowedRootRaw);
          const sq = getSessionQuery();
          let resolvedFile = "";
          if (!filePath && sid && sq && typeof sq.readSession === "function") {
            const llm = ctx && (ctx.llm ?? (typeof ctx.get === "function" && ctx.get("llm")));
            const res = await adoptColdSessionFile({
              filePath: undefined,
              sessionId: sid,
              sessionQuery: sq,
              store,
              llm,
              bridgeDir,
              config,
              promoteProject: body && body.promoteProject !== undefined ? !!body.promoteProject : true,
              dryRun: !!(body && body.dryRun),
            });
            cockpitCache.clear();
            return json({
              ...res,
              dbStats: store.stats(),
            });
          }
          if (!filePath && sid) {
            const cands = discoverColdSessions({ sessionsRoot, store: null, limit: 200 });
            const hit = cands.find((c) => c.sessionId === sid);
            if (hit) filePath = hit.filePath;
          }
          if (!filePath) {
            return json({ ok: false, error: "未找到指定的历史会话文件: " + (sid || "(空)") }, 404);
          }
          // 路径围栏（先于存在性探测执行，且对不存在路径递归规范化祖先软链，杜绝跨目录探测与 macOS /var→/private/var 误判）
          resolvedFile = canonicalPath(filePath);
          if (!resolvedFile.startsWith(allowedRoot + path.sep)) {
            return json({ ok: false, error: "会话文件路径越界，拒绝读取" }, 403);
          }
          if (!fs.existsSync(resolvedFile)) {
            return json({ ok: false, error: "未找到指定的历史会话文件: " + (sid || filePath) }, 404);
          }
          const llm = ctx && (ctx.llm ?? (typeof ctx.get === "function" && ctx.get("llm")));
          const res = await adoptColdSessionFile({
            filePath: resolvedFile,
            sessionId: sid || undefined,
            sessionQuery: sq,
            store,
            llm,
            bridgeDir,
            config,
            promoteProject: body && body.promoteProject !== undefined ? !!body.promoteProject : true,
            dryRun: !!(body && body.dryRun),
          });
          cockpitCache.clear();
          return json({
            ...res,
            dbStats: store.stats(),
          });
        }
        return json({ ok: false, error: "不支持的动作: " + action }, 400);
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    },
  });


  return { syncCurationToLiveSessions };
}
