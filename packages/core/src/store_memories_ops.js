/**
 * store_memories_ops.js — Recall pool retrieval, dedupe, snapshots & project conflict scans.
 * Split from store.js (Wave D) with zero circular imports.
 */
import { normalizeSlotName } from "./workset.js";
import { cleanContent, memorySimilarity, extractConflictFeatures, detectMemoryConflict } from "./store_conflict.js";

export function createStoreMemoryOps(ctx) {
  const {
    db, inTx, hydrateMemory, parseJsonSafe, serializeTags, mergeTags,
    normalizeProjectKey, sharedScopeFilter, escapeLike, logCuration, bumpWriteSeq,
  } = ctx;

  // W7-03: Cache hot recall statements and fetch active superseded_id set once (eliminates 8x serial LIKE + NOT EXISTS scans)
  const stmtSuperseded = db.prepare("SELECT DISTINCT supersedes_id FROM memories WHERE status = 'active' AND supersedes_id IS NOT NULL");
  const stmtPoolSession = db.prepare(
    `SELECT * FROM memories
     WHERE session_id = ? AND scope = 'session' AND status IN ('archived', 'resolved')
       AND (valid_to IS NULL OR valid_to = '')
     ORDER BY updated_at DESC LIMIT 240`
  );
  const stmtPoolAll = db.prepare(
    `SELECT * FROM memories
     WHERE scope = 'session' AND status IN ('archived', 'resolved')
       AND (valid_to IS NULL OR valid_to = '')
     ORDER BY updated_at DESC LIMIT 240`
  );
  // W9: Optional active-session recall pool so active memories dropped by workset slot caps remain recallable when surface dedupe is available
  const stmtPoolSessionWithActive = db.prepare(
    `SELECT * FROM memories
     WHERE session_id = ? AND scope = 'session' AND status IN ('active', 'archived', 'resolved')
       AND (valid_to IS NULL OR valid_to = '')
     ORDER BY updated_at DESC LIMIT 240`
  );
  const stmtPoolAllWithActive = db.prepare(
    `SELECT * FROM memories
     WHERE scope = 'session' AND status IN ('active', 'archived', 'resolved')
       AND (valid_to IS NULL OR valid_to = '')
     ORDER BY updated_at DESC LIMIT 240`
  );

  function searchRecallPool(query, opts = {}) {
    const raw = String(query || "").trim();
    const sid = opts.sessionId ? String(opts.sessionId) : "";
    const pk = normalizeProjectKey(opts.projectKey ?? opts.cwd);
    const lim = Math.max(1, Math.min(120, Number(opts.limit) || 48));
    const includeActiveSession = Boolean(opts.includeActiveSession);
    const sessionStatuses = includeActiveSession
      ? "('active', 'archived', 'resolved')"
      : "('archived', 'resolved')";
    const terms = Array.isArray(opts.terms) ? opts.terms.filter(Boolean).slice(0, 14) : [];
    const seen = new Set();
    const out = [];

    const supRows = stmtSuperseded.all();
    const supersededIds = supRows.length ? new Set(supRows.map((r) => r.supersedes_id)) : null;

    // 候选池条件：当前会话的 archived/resolved（可选含被槽位帽截断的 active，排除已被活跃新记忆替代的过时规则），或跨会话 project/global 活跃记忆
    const sf = sharedScopeFilter("m", pk);
    const poolWhere = sid
      ? `((m.session_id = ? AND m.scope = 'session' AND m.status IN ${sessionStatuses}) OR (${sf.sql} AND m.status = 'active')) AND (m.valid_to IS NULL OR m.valid_to = '')`
      : `((m.scope = 'session' AND m.status IN ${sessionStatuses}) OR (${sf.sql} AND m.status = 'active')) AND (m.valid_to IS NULL OR m.valid_to = '')`;
    const poolParams = sid ? [sid, ...sf.params] : [...sf.params];
    const pushRows = (rows) => {
      for (const r of rows || []) {
        if (!r || seen.has(r.id) || (supersededIds && supersededIds.has(r.id))) continue;
        seen.add(r.id);
        out.push(hydrateMemory(r));
        if (out.length >= lim) break;
      }
    };

    // 1) FTS5 BM25 词项检索（英文/标识符/长词）
    const ftsTokens = (terms.length ? terms : raw.split(/\s+/))
      .map((t) => String(t || "").replace(/["'*^():\\-]/g, "").trim())
      .filter((t) => t.length >= 2)
      .slice(0, 10);
    if (ftsTokens.length) {
      const ftsQuery = ftsTokens.map((t) => `"${t}"`).join(" OR ");
      try {
        const sql = `SELECT m.* FROM memories_fts f CROSS JOIN memories m ON m.rowid = f.rowid
                     WHERE memories_fts MATCH ? AND ${poolWhere}
                     ORDER BY bm25(memories_fts) LIMIT ?`;
        const rows = db.prepare(sql).all(ftsQuery, ...poolParams, lim);
        pushRows(rows);
      } catch (_err) {
        void _err;
      }
    }

    if (out.length >= lim) return out;

    // 2 + 3) 单次有界候选拉取 + 内存单趟子串匹配（替代 8 次串行 LIKE UNION ALL + 相关子查询）
    const likeTerms = (terms.length ? terms : raw.split(/[\s,，。；;？?!！:：/]+/))
      .map((t) => String(t || "").trim().toLowerCase())
      .filter((t) => t.length >= 2)
      .slice(0, 8);

    const sessionRows = sid
      ? (includeActiveSession ? stmtPoolSessionWithActive : stmtPoolSession).all(sid)
      : (includeActiveSession ? stmtPoolAllWithActive : stmtPoolAll).all();
    const sharedRows = db.prepare(
      `SELECT m.* FROM memories m
       WHERE ${sf.sql} AND m.status = 'active'
       ORDER BY m.user_locked DESC, m.updated_at DESC LIMIT 80`
    ).all(...sf.params);

    const poolRows = [];
    for (const r of sharedRows) {
      if (r && !seen.has(r.id) && (!supersededIds || !supersededIds.has(r.id))) poolRows.push(r);
    }
    for (const r of sessionRows) {
      if (r && !seen.has(r.id) && (!supersededIds || !supersededIds.has(r.id))) poolRows.push(r);
    }

    const nonMatching = [];
    if (likeTerms.length) {
      for (const r of poolRows) {
        if (out.length >= lim) break;
        const cLow = String(r.content || "").toLowerCase();
        const tLow = String(r.tags || "").toLowerCase();
        let hit = false;
        for (let i = 0; i < likeTerms.length; i += 1) {
          const term = likeTerms[i];
          if (cLow.includes(term) || (tLow && tLow.includes(term))) {
            hit = true;
            break;
          }
        }
        if (hit) {
          seen.add(r.id);
          out.push(hydrateMemory(r));
        } else if (nonMatching.length < 16) {
          nonMatching.push(r);
        }
      }
    } else {
      for (let i = 0; i < poolRows.length && nonMatching.length < 16; i += 1) {
        nonMatching.push(poolRows[i]);
      }
    }

    const fillCap = Math.min(lim, 12);
    for (let i = 0; i < nonMatching.length && out.length < fillCap; i += 1) {
      const r = nonMatching[i];
      if (!seen.has(r.id)) {
        seen.add(r.id);
        out.push(hydrateMemory(r));
      }
    }

    return out;
  }

  /** Phase 3C：批量更新单条记忆的召回命中与引用反馈计数（用于贝叶斯平滑反馈加权）。 */

  function dedupeArchivedMemories(sessionId = null) {
    const rows = sessionId
      ? db.prepare("SELECT * FROM memories WHERE session_id = ? AND status IN ('active', 'archived') ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END ASC, updated_at DESC").all(String(sessionId)).map(hydrateMemory)
      : db.prepare("SELECT * FROM memories WHERE status IN ('active', 'archived') ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END ASC, updated_at DESC").all().map(hydrateMemory);
    const byGroup = new Map();
    for (const m of rows) {
      const k = m.sessionId + "::" + m.slot;
      if (!byGroup.has(k)) byGroup.set(k, []);
      byGroup.get(k).push(m);
    }
    let merged = 0;
    let deleted = 0;
    const now = Date.now();
    inTx(() => {
      const updSurvivor = db.prepare("UPDATE memories SET source_seqs = ?, tags = ?, updated_at = ? WHERE id = ?");
      const delDup = db.prepare("UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ?");
      for (const items of byGroup.values()) {
        const survivors = [];
        for (const m of items) {
          if (m.status === "active") {
            survivors.push(m);
            continue;
          }
          // m 是 archived：检查是否与已保留的 active 或更新的 archived 近似重复
          const match = survivors.find((s) => memorySimilarity(s.content, m.content).nearDup);
          if (match) {
            const nextSeqs = [...new Set([...(match.sourceSeqs || []), ...(m.sourceSeqs || [])])].slice(-12);
            const nextTags = mergeTags(match.tags, m.tags);
            match.sourceSeqs = nextSeqs;
            match.tags = nextTags;
            updSurvivor.run(JSON.stringify(nextSeqs), serializeTags(nextTags), now, match.id);
            delDup.run(now, m.id);
            merged += 1;
            deleted += 1;
          } else {
            survivors.push(m);
          }
        }
      }
    });
    if ((merged > 0 || deleted > 0) && typeof bumpWriteSeq === "function") bumpWriteSeq();
    return { merged, deleted };
  }

  /** Phase 3D：拍摄换页前会话（及同项目共享）活跃记忆轻量快照，供可逆换页原子还原。 */
  function captureSessionMemoriesSnapshot(sessionId, opts = {}) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const pk = normalizeProjectKey(opts && (opts.projectKey ?? opts.cwd));
    const rows = pk
      ? db.prepare(
          `SELECT id, session_id, scope, project_key, slot, content, tags, status, user_locked,
                  auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id,
                  recall_hits, recall_cites, last_recalled_at, created_at, updated_at
           FROM memories
           WHERE status = 'active' AND (session_id = ? OR (scope = 'project' AND project_key = ?))
           ORDER BY updated_at DESC LIMIT 200`
        ).all(sid, pk)
      : db.prepare(
          `SELECT id, session_id, scope, project_key, slot, content, tags, status, user_locked,
                  auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id,
                  recall_hits, recall_cites, last_recalled_at, created_at, updated_at
           FROM memories
           WHERE status = 'active' AND session_id = ?
           ORDER BY updated_at DESC LIMIT 200`
        ).all(sid);
    return JSON.stringify(rows);
  }

  /** Phase 3D：按给定快照 JSON 原子还原记忆态（供 rollbackCheckpoint 与 apply-failed 补偿共用）。 */
  function restoreMemoriesFromSnapshotJson(sessionId, snapshotJson, checkpointId, opts = {}) {
    const snapRows = parseJsonSafe(snapshotJson, null);
    if (!Array.isArray(snapRows)) return { restored: false, reason: "invalid-memory-snapshot" };
    const cpId = String(checkpointId || "").trim();
    const sid = String(sessionId || "").trim();
    const now = Date.now();
    const snapIds = new Set(snapRows.map((r) => r && r.id).filter(Boolean));
    let revertedCreatedCount = 0;
    let restoredCount = 0;
    let skippedUserLocked = 0;

    inTx(() => {
      if (cpId) {
        const createdByCk = db.prepare(
          "SELECT id, user_locked FROM memories WHERE checkpoint_id = ?"
        ).all(cpId);
        const softDel = db.prepare("UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ?");
        for (const m of createdByCk) {
          if (!m || snapIds.has(m.id)) continue;
          if (m.user_locked) { skippedUserLocked += 1; continue; }
          softDel.run(now, m.id);
          revertedCreatedCount += 1;
        }
      }

      const upsert = db.prepare(
        `INSERT INTO memories
         (id, session_id, scope, project_key, slot, content, tags, status, user_locked,
          auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id,
          recall_hits, recall_cites, last_recalled_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           scope=excluded.scope, project_key=excluded.project_key, slot=excluded.slot,
           content=excluded.content, tags=excluded.tags, status=excluded.status,
           auto_protected=excluded.auto_protected, survival_count=excluded.survival_count,
           source_seqs=excluded.source_seqs, checkpoint_id=excluded.checkpoint_id,
           supersedes_id=excluded.supersedes_id, updated_at=excluded.updated_at`
      );
      const checkLock = db.prepare("SELECT user_locked, content, updated_at FROM memories WHERE id = ?");
      for (const s of snapRows) {
        if (!s || !s.id) continue;
        const cur = checkLock.get(s.id);
        // 严格保护换页后人工锁定项（含：换页后新锁定的项，或原本已锁定且在换页后又被人工编辑修改正文的项）
        if (cur && cur.user_locked && (!s.user_locked || cur.content !== s.content)) {
          skippedUserLocked += 1;
          continue;
        }
        upsert.run(
          s.id, s.session_id, s.scope, s.project_key ?? null, s.slot, s.content, s.tags || "",
          s.status || "active", s.user_locked ? 1 : 0, s.auto_protected ? 1 : 0,
          Number(s.survival_count) || 1, s.origin || "llm", s.source_seqs || "[]",
          s.checkpoint_id || null, s.supersedes_id || null,
          Number(s.recall_hits) || 0, Number(s.recall_cites) || 0, Number(s.last_recalled_at) || 0,
          Number(s.created_at) || now, now,
        );
        restoredCount += 1;
      }

      if (opts.recordCuration !== false) {
        logCuration(cpId || null, sid || null, "rollback_restore", null, {
          checkpointId: cpId || null,
          restoredCount,
          revertedCreatedCount,
          skippedUserLocked,
        });
      }
    });
    if (typeof bumpWriteSeq === "function") bumpWriteSeq();
    return { restored: true, checkpointId: cpId || null, restoredCount, revertedCreatedCount, skippedUserLocked };
  }

  /** Phase 3D：原子回滚指定换页写入的记忆态（软删本次换页新建的非锁定记忆，按快照还原旧记忆；绝不覆盖换页后人工锁定项）。 */
  function restoreSessionMemoriesSnapshot(checkpointId) {
    const cpId = String(checkpointId || "").trim();
    if (!cpId) return { restored: false, reason: "missing-checkpoint-id" };
    const row = db.prepare("SELECT id, session_id, memories_snapshot_json FROM checkpoints WHERE id = ?").get(cpId);
    if (!row) return { restored: false, reason: "checkpoint-not-found" };
    if (!row.memories_snapshot_json) return { restored: false, reason: "no-memory-snapshot" };
    return restoreMemoriesFromSnapshotJson(row.session_id, row.memories_snapshot_json, cpId, { recordCuration: true });
  }


  function findProjectMemoryConflicts(candidate = {}, opts = {}) {
    const content = cleanContent(candidate && candidate.content, 400);
    if (!content) return [];
    const slot = normalizeSlotName(candidate && candidate.slot, "constraint");
    const pk = normalizeProjectKey(opts.projectKey ?? candidate.projectKey ?? candidate.cwd);
    const sid = String(opts.sessionId || candidate.sessionId || "").trim();
    const excludeId = String(opts.excludeId || candidate.id || "").trim();
    const includeSession = opts.includeSession === true;
    const lim = Math.max(1, Math.min(20, Number(opts.limit) || 5));

    const pool = [];
    if (pk) {
      const projRows = db.prepare(
        "SELECT * FROM memories WHERE status = 'active' AND scope = 'project' AND project_key = ? ORDER BY user_locked DESC, updated_at DESC LIMIT 120"
      ).all(pk).map(hydrateMemory);
      pool.push(...projRows);
    }
    if (includeSession && sid) {
      const sessRows = db.prepare(
        "SELECT * FROM memories WHERE status = 'active' AND scope = 'session' AND session_id = ? ORDER BY user_locked DESC, updated_at DESC LIMIT 80"
      ).all(sid).map(hydrateMemory);
      pool.push(...sessRows);
    }

    const seen = new Set();
    const hits = [];
    for (const m of pool) {
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      if (excludeId && m.id === excludeId) continue;
      if (m.supersedesId && excludeId && m.supersedesId === excludeId) continue;
      const res = detectMemoryConflict(m.content, content, { slotA: m.slot, slotB: slot });
      if (!res.conflict) continue;
      hits.push({
        id: m.id,
        slot: m.slot,
        scope: m.scope,
        sessionId: m.sessionId,
        projectKey: m.projectKey,
        userLocked: m.userLocked,
        autoProtected: m.autoProtected,
        content: m.content,
        reason: res.reason,
        confidence: res.confidence,
        sharedAnchors: res.sharedAnchors,
        details: res.details,
      });
    }
    hits.sort((x, y) => (y.confidence - x.confidence) || ((y.userLocked ? 1 : 0) - (x.userLocked ? 1 : 0)));
    return hits.slice(0, lim);
  }

  /**
   * 列出当前项目/会话下全部活跃记忆之间的潜在冲突对（纯只读，<1 ms，供工作台与 MCP inspect 展示）。
   */
  function listProjectConflicts(opts = {}) {
    const pk = normalizeProjectKey(opts.projectKey ?? opts.cwd);
    const sid = opts.sessionId ? String(opts.sessionId).trim() : "";
    const lim = Math.max(1, Math.min(30, Number(opts.limit) || 10));

    let rows = [];
    if (sid) {
      const sf = sharedScopeFilter("", pk);
      rows = db.prepare(
        `SELECT rowid AS _rowid, * FROM memories WHERE status = 'active' AND (session_id = ? OR ${sf.sql})
         ORDER BY user_locked DESC, updated_at DESC, rowid DESC LIMIT 120`
      ).all(sid, ...sf.params).map((r) => ({ ...hydrateMemory(r), _rowid: Number(r._rowid) || 0 }));
    } else if (pk) {
      rows = db.prepare(
        `SELECT rowid AS _rowid, * FROM memories WHERE status = 'active' AND scope = 'project' AND project_key = ?
         ORDER BY user_locked DESC, updated_at DESC, rowid DESC LIMIT 120`
      ).all(pk).map((r) => ({ ...hydrateMemory(r), _rowid: Number(r._rowid) || 0 }));
    } else {
      rows = db.prepare(
        `SELECT rowid AS _rowid, * FROM memories WHERE status = 'active' AND scope = 'project'
         ORDER BY updated_at DESC, rowid DESC LIMIT 120`
      ).all().map((r) => ({ ...hydrateMemory(r), _rowid: Number(r._rowid) || 0 }));
    }

    // 预提取每条活跃记忆的冲突特征（N 次而非 N*(N-1) 次，120 条记忆下减少 ~100× 正则计算）
    const feats = rows.map((r) => (r ? extractConflictFeatures(cleanContent(r.content, 400)) : null));
    const pairs = [];
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i];
      if (!a) continue;
      for (let j = i + 1; j < rows.length; j++) {
        const b = rows[j];
        if (!b) continue;
        // 若两项分属不同项目，严禁跨项目配对
        if (a.scope === "project" && b.scope === "project" && a.projectKey && b.projectKey && a.projectKey !== b.projectKey) {
          continue;
        }
        const res = detectMemoryConflict(a.content, b.content, {
          slotA: a.slot,
          slotB: b.slot,
          featA: feats[i],
          featB: feats[j],
        });
        if (!res.conflict) continue;
        const aIsOlder = (a.createdAt < b.createdAt) || (a.createdAt === b.createdAt && a._rowid <= b._rowid);
        const oldM = aIsOlder ? a : b;
        const newM = aIsOlder ? b : a;
        pairs.push({
          reason: res.reason,
          confidence: res.confidence,
          sharedAnchors: res.sharedAnchors,
          details: res.details,
          older: { id: oldM.id, slot: oldM.slot, scope: oldM.scope, sessionId: oldM.sessionId, content: oldM.content, userLocked: oldM.userLocked },
          newer: { id: newM.id, slot: newM.slot, scope: newM.scope, sessionId: newM.sessionId, content: newM.content, userLocked: newM.userLocked },
        });
      }
    }
    pairs.sort((x, y) => y.confidence - x.confidence);
    return pairs.slice(0, lim);
  }


  function getSessionProjectKey(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return "";
    try {
      const row = db.prepare(`
        SELECT project_key FROM memories
        WHERE session_id = ? AND project_key IS NOT NULL AND project_key != ''
        ORDER BY updated_at DESC LIMIT 1
      `).get(sid);
      return row && row.project_key ? String(row.project_key) : "";
    } catch { return ""; }
  }

  /** 轻量 24H×10m 细粒度脉搏输入投影（仅读数值列，严禁 SELECT working_set/diff_json/memories_snapshot_json/items_json）。 */

  return {
    searchRecallPool,
    dedupeArchivedMemories,
    captureSessionMemoriesSnapshot,
    restoreMemoriesFromSnapshotJson,
    restoreSessionMemoriesSnapshot,
    findProjectMemoryConflicts,
    listProjectConflicts,
    getSessionProjectKey,
  };
}
