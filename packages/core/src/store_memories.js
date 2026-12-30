/**
 * store_memories.js — Memory CRUD, lineage, FTS5/CJK search & applyDistilledSlots.
 * Split from store.js (Wave D) with zero circular imports.
 */
import { normalizeSlotName } from "./workset.js";
import { memorySimilarity, isEphemeralTurnDirective, isRetirementTombstone, isProgressOrFocusStatement, looksLikeHardConstraint } from "./store_conflict.js";
import { normalizeEventTimeIso, normalizeFactKey, syncMemoryEntities, quarantineSupersededEchoes } from "./memory_graph.js";

export function createStoreMemories(ctx) {
  const {
    db, inTx, makeId, hydrateMemory, hydrateCuration, normalizeTags, redactSecrets, cleanContent, normKey,
    serializeTags, mergeTags, normalizeProjectKey, sharedScopeFilter, escapeLike,
    logCuration, bumpWriteSeq, VALID_SLOTS, VALID_SCOPES, VALID_STATUSES, DEFAULT_RETENTION_CONFIG,
  } = ctx;

  const MAX_SESSION_AUTOPROTECTED = 8;

  function getMemory(id) {
    const r = db.prepare("SELECT * FROM memories WHERE id = ?").get(String(id || ""));
    return hydrateMemory(r);
  }

  function createMemory(input) {
    const content = redactSecrets(cleanContent(input && input.content, 400));
    if (!content) throw new Error("记忆正文不能为空");
    const rawSlot = normalizeSlotName(input && input.slot, "");
    const slot = VALID_SLOTS.has(rawSlot) ? rawSlot : "constraint";
    const scope = VALID_SCOPES.has(input && input.scope) ? input.scope : "session";
    const sessionId = String((input && input.sessionId) || (scope === "session" ? "unknown" : scope));
    const projectKey = normalizeProjectKey(input && (input.projectKey ?? input.cwd));
    const origin = String((input && input.origin) || "user");
    const tagsStr = serializeTags(input && input.tags);
    const userLocked = input && input.userLocked !== undefined ? (input.userLocked ? 1 : 0) : (origin === "user" ? 1 : 0);
    const sourceSeqs = Array.isArray(input && input.sourceSeqs)
      ? input.sourceSeqs.map((x) => Number(x)).filter((x) => Number.isFinite(x))
      : [];
    const id = (input && input.id) ? String(input.id) : makeId("mem");
    const supersedesId = (input && input.supersedesId) ? String(input.supersedesId) : null;
    const eventTime = normalizeEventTimeIso(input && (input.eventTime ?? input.event_time));
    const validFrom = normalizeEventTimeIso(input && (input.validFrom ?? input.valid_from)) || eventTime;
    const validTo = normalizeEventTimeIso(input && (input.validTo ?? input.valid_to));
    const factKey = (input && (input.factKey ?? input.fact_key)) ? String(input.factKey ?? input.fact_key).trim().slice(0, 96) : null;
    const now = Date.now();
    const rec = inTx(() => {
      db.prepare(
        `INSERT INTO memories
         (id, session_id, scope, project_key, slot, content, tags, status, user_locked, origin, source_seqs, checkpoint_id, supersedes_id, event_time, valid_from, valid_to, fact_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, sessionId, scope, projectKey, slot, content, tagsStr, userLocked, origin, JSON.stringify(sourceSeqs), (input && input.checkpointId) || null, supersedesId, eventTime, validFrom, validTo, factKey, now, now);
      syncMemoryEntities(db, id, content, tagsStr);
      const created = getMemory(id);
      if (origin === "user") logCuration(id, sessionId, "create", null, created);
      return created;
    });
    if (typeof bumpWriteSeq === "function") bumpWriteSeq();
    return rec;
  }

  /** 原子替代演化：将旧记忆归档并创建带 supersedes_id 血缘指针的新活跃记忆（支持跨轮/人工规则修订）。 */
  function supersedeMemory(oldId, input = {}) {
    const old = getMemory(oldId);
    if (!old) throw new Error("被替代的记忆条目不存在: " + oldId);
    const content = redactSecrets(cleanContent(input && input.content, 400));
    if (!content) throw new Error("新记忆正文不能为空");
    const rawSlot = normalizeSlotName(input && input.slot, "");
    const slot = VALID_SLOTS.has(rawSlot) ? rawSlot : old.slot;
    const scope = VALID_SCOPES.has(input && input.scope) ? input.scope : old.scope;
    const sessionId = String((input && input.sessionId) || old.sessionId);
    const projectKey = normalizeProjectKey((input && (input.projectKey ?? input.cwd)) ?? old.projectKey);
    const origin = String((input && input.origin) || "user");
    const tagsStr = serializeTags(mergeTags(old.tags, input && input.tags));
    const userLocked = input && input.userLocked !== undefined
      ? (input.userLocked ? 1 : 0)
      : (origin === "user" ? (old.userLocked ? 1 : 1) : 0);
    const autoProtected = (old.autoProtected || (slot === "constraint" && looksLikeHardConstraint(content))) ? 1 : 0;
    const survivalCount = Math.max(1, Number(old.survivalCount) || 1);
    const mergedSeqs = [...new Set([
      ...(Array.isArray(old.sourceSeqs) ? old.sourceSeqs : []),
      ...(Array.isArray(input && input.sourceSeqs) ? input.sourceSeqs.map(Number).filter(Number.isFinite) : []),
    ])].slice(-12);
    const newId = (input && input.id) ? String(input.id) : makeId("mem");
    const now = Date.now();
    const eventTime = normalizeEventTimeIso(input && (input.eventTime ?? input.event_time)) || new Date(now).toISOString();
    const validFrom = normalizeEventTimeIso(input && (input.validFrom ?? input.valid_from)) || eventTime;
    const factKey = (input && (input.factKey ?? input.fact_key))
      ? String(input.factKey ?? input.fact_key).trim().slice(0, 96)
      : (old.factKey || null);
    return inTx(() => {
      db.prepare("UPDATE memories SET status = 'archived', valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?").run(validFrom, now, old.id);
      db.prepare(
        `INSERT INTO memories
         (id, session_id, scope, project_key, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id, event_time, valid_from, fact_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        newId, sessionId, scope, projectKey, slot, content, tagsStr,
        userLocked, autoProtected, survivalCount, origin,
        JSON.stringify(mergedSeqs), (input && input.checkpointId) || old.checkpointId || null,
        old.id, eventTime, validFrom, factKey, now, now,
      );
      syncMemoryEntities(db, newId, content, tagsStr);
      quarantineSupersededEchoes(db, {
        sessionId,
        oldId: old.id,
        oldContent: old.content,
        newContent: content,
        newId,
        factKey,
        validTo: validFrom,
      });
      const created = getMemory(newId);
      const superseded = getMemory(old.id);
      logCuration(newId, sessionId, "supersede", old, created);
      if (typeof bumpWriteSeq === "function") bumpWriteSeq();
      return { created, superseded };
    });
  }

  /** 查询记忆演化血缘链（向前回溯 supersedes_id 祖先 + 向后追踪替代后代，带防环保护）。 */
  function getMemoryLineage(id, maxDepth = 16) {
    const cur = getMemory(id);
    if (!cur) return null;
    const cap = Math.max(1, Math.min(64, Number(maxDepth) || 16));
    const visited = new Set([cur.id]);

    const ancestors = [];
    let cursor = cur;
    for (let i = 0; i < cap && cursor && cursor.supersedesId; i++) {
      if (visited.has(cursor.supersedesId)) break;
      const prev = getMemory(cursor.supersedesId);
      if (!prev) break;
      visited.add(prev.id);
      ancestors.push(prev);
      cursor = prev;
    }

    const descendants = [];
    const queue = [cur.id];
    const findNextStmt = db.prepare("SELECT * FROM memories WHERE supersedes_id = ? ORDER BY created_at ASC");
    while (queue.length && descendants.length < cap) {
      const parentId = queue.shift();
      const rows = findNextStmt.all(parentId);
      for (const r of rows) {
        if (!r || visited.has(r.id)) continue;
        visited.add(r.id);
        const m = hydrateMemory(r);
        descendants.push(m);
        queue.push(m.id);
        if (descendants.length >= cap) break;
      }
    }

    return {
      current: cur,
      ancestors,
      descendants,
      chain: [...ancestors.slice().reverse(), cur, ...descendants],
    };
  }

  function updateMemory(id, patch) {
    const cur = getMemory(id);
    if (!cur) throw new Error("记忆条目不存在: " + id);
    const p = patch && typeof patch === "object" ? patch : {};
    const nextContent = p.content !== undefined ? redactSecrets(cleanContent(p.content, 400)) : cur.content;
    if (!nextContent) throw new Error("记忆正文不能为空");
    const nextSlot = p.slot !== undefined && VALID_SLOTS.has(p.slot) ? p.slot : cur.slot;
    const nextScope = p.scope !== undefined && VALID_SCOPES.has(p.scope) ? p.scope : cur.scope;
    const nextProjectKey = (p.projectKey !== undefined || p.cwd !== undefined)
      ? normalizeProjectKey(p.projectKey !== undefined ? p.projectKey : p.cwd)
      : cur.projectKey;
    const nextStatus = p.status !== undefined && VALID_STATUSES.has(p.status) ? p.status : cur.status;
    const nextTags = p.tags !== undefined ? serializeTags(p.tags) : serializeTags(cur.tags);
    // 人工编辑正文自动置 user_locked=1（防止下次 LLM 蒸馏静默覆盖），除非显式传 userLocked:false
    const contentEdited = p.content !== undefined && nextContent !== cur.content;
    const nextLocked = p.userLocked !== undefined
      ? (p.userLocked ? 1 : 0)
      : (contentEdited ? 1 : (cur.userLocked ? 1 : 0));
    const nextAutoProtected = p.autoProtected !== undefined
      ? (p.autoProtected ? 1 : 0)
      : (cur.autoProtected ? 1 : 0);
    const nextSeqs = Array.isArray(p.sourceSeqs)
      ? p.sourceSeqs.map((x) => Number(x)).filter((x) => Number.isFinite(x))
      : cur.sourceSeqs;
    const now = Date.now();
    let op = "edit";
    if (p.status === "deleted" && cur.status !== "deleted") op = "delete";
    else if (p.status === "resolved" && cur.status !== "resolved") op = "resolve";
    else if (p.status === "active" && cur.status !== "active") op = "restore";
    else if (p.scope !== undefined && nextScope !== cur.scope) op = "scope";
    else if (p.userLocked !== undefined && !contentEdited) op = p.userLocked ? "lock" : "unlock";

    const nextEventTime = (p.eventTime !== undefined || p.event_time !== undefined)
      ? normalizeEventTimeIso(p.eventTime !== undefined ? p.eventTime : p.event_time)
      : (cur.eventTime || null);
    const nextValidFrom = (p.validFrom !== undefined || p.valid_from !== undefined)
      ? normalizeEventTimeIso(p.validFrom !== undefined ? p.validFrom : p.valid_from)
      : (cur.validFrom || null);
    const nextValidTo = (p.validTo !== undefined || p.valid_to !== undefined)
      ? normalizeEventTimeIso(p.validTo !== undefined ? p.validTo : p.valid_to)
      : (cur.validTo || null);
    const nextFactKey = (p.factKey !== undefined || p.fact_key !== undefined)
      ? ((p.factKey ?? p.fact_key) ? String(p.factKey ?? p.fact_key).trim().slice(0, 96) : null)
      : (cur.factKey || null);
    return inTx(() => {
      db.prepare(
        `UPDATE memories
         SET content = ?, tags = ?, slot = ?, scope = ?, project_key = ?, status = ?, user_locked = ?, auto_protected = ?, source_seqs = ?, event_time = ?, valid_from = ?, valid_to = ?, fact_key = ?, updated_at = ?
         WHERE id = ?`
      ).run(nextContent, nextTags, nextSlot, nextScope, nextProjectKey, nextStatus, nextLocked, nextAutoProtected, JSON.stringify(nextSeqs), nextEventTime, nextValidFrom, nextValidTo, nextFactKey, now, cur.id);
      if (contentEdited || p.tags !== undefined) syncMemoryEntities(db, cur.id, nextContent, nextTags);
      const after = getMemory(cur.id);
      if (p.recordLog !== false) logCuration(cur.id, cur.sessionId, op, cur, after);
      if (typeof bumpWriteSeq === "function") bumpWriteSeq();
      return after;
    });
  }

  function undoLastCuration(sessionId = null) {
    // 跳过不可逆的 rollback_restore 审计记录，避免一次换页回滚永久阻塞后续正常人工修订撤销
    const row = sessionId
      ? db.prepare("SELECT * FROM curation_log WHERE session_id = ? AND op != 'rollback_restore' ORDER BY id DESC LIMIT 1").get(String(sessionId))
      : db.prepare("SELECT * FROM curation_log WHERE op != 'rollback_restore' ORDER BY id DESC LIMIT 1").get();
    if (!row) return { ok: false, reason: "nothing-to-undo" };
    const log = hydrateCuration(row);
    return inTx(() => {
      if (log.op === "create" && log.memoryId) {
        db.prepare("DELETE FROM memories WHERE id = ?").run(log.memoryId);
      } else if (log.op === "supersede" && log.before && log.memoryId) {
        const b = log.before;
        db.prepare("DELETE FROM memories WHERE id = ?").run(log.memoryId);
        db.prepare(
          `INSERT INTO memories
           (id, session_id, scope, project_key, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             scope=excluded.scope, project_key=excluded.project_key, slot=excluded.slot, content=excluded.content, tags=excluded.tags,
             status=excluded.status, user_locked=excluded.user_locked, auto_protected=excluded.auto_protected,
             survival_count=excluded.survival_count, source_seqs=excluded.source_seqs, supersedes_id=excluded.supersedes_id, updated_at=excluded.updated_at`
        ).run(
          b.id, b.sessionId, b.scope, normalizeProjectKey(b.projectKey), b.slot, b.content, serializeTags(b.tags), b.status,
          b.userLocked ? 1 : 0, b.autoProtected ? 1 : 0, Number(b.survivalCount) || 1,
          b.origin, JSON.stringify(b.sourceSeqs || []),
          b.checkpointId || null, b.supersedesId || null, b.createdAt || Date.now(), Date.now(),
        );
      } else if (log.before && log.memoryId) {
        const b = log.before;
        db.prepare(
          `INSERT INTO memories
           (id, session_id, scope, project_key, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             scope=excluded.scope, project_key=excluded.project_key, slot=excluded.slot, content=excluded.content, tags=excluded.tags,
             status=excluded.status, user_locked=excluded.user_locked, auto_protected=excluded.auto_protected,
             survival_count=excluded.survival_count, source_seqs=excluded.source_seqs, supersedes_id=excluded.supersedes_id, updated_at=excluded.updated_at`
        ).run(
          b.id, b.sessionId, b.scope, normalizeProjectKey(b.projectKey), b.slot, b.content, serializeTags(b.tags), b.status,
          b.userLocked ? 1 : 0, b.autoProtected ? 1 : 0, Number(b.survivalCount) || 1,
          b.origin, JSON.stringify(b.sourceSeqs || []),
          b.checkpointId || null, b.supersedesId || null, b.createdAt || Date.now(), Date.now(),
        );
      } else {
        return { ok: false, reason: "non-reversible-op", op: log.op };
      }
      db.prepare("DELETE FROM curation_log WHERE id = ?").run(log.id);
      if (typeof bumpWriteSeq === "function") bumpWriteSeq();
      return { ok: true, undone: log };
    });
  }

  /** 查询当前会话生效记忆（含当前会话 + project/global 跨会话活跃条目）。 */
  function listMemories(filter = {}) {
    const conds = [];
    const params = [];
    const status = filter.status === undefined ? "active" : filter.status;
    if (status && status !== "all") {
      conds.push("status = ?");
      params.push(String(status));
    }
    if (filter.sessionId) {
      if (filter.includeShared !== false) {
        const sf = sharedScopeFilter("", filter.projectKey ?? filter.cwd);
        conds.push(`(session_id = ? OR ${sf.sql})`);
        params.push(String(filter.sessionId), ...sf.params);
      } else {
        conds.push("session_id = ?");
        params.push(String(filter.sessionId));
      }
    } else if (filter.projectKey || filter.cwd) {
      const pk = normalizeProjectKey(filter.projectKey ?? filter.cwd);
      if (pk) {
        conds.push("(scope != 'project' OR project_key = ?)");
        params.push(pk);
      }
    }
    if (filter.scope && VALID_SCOPES.has(filter.scope)) {
      conds.push("scope = ?");
      params.push(filter.scope);
    }
    if (filter.slot && VALID_SLOTS.has(filter.slot)) {
      conds.push("slot = ?");
      params.push(filter.slot);
    }
    if (filter.lockedOnly) {
      conds.push("user_locked = 1");
    }
    if (filter.q && String(filter.q).trim()) {
      conds.push("content LIKE ? ESCAPE '\\'");
      params.push("%" + escapeLike(String(filter.q).trim()) + "%");
    }
    const where = conds.length ? ("WHERE " + conds.join(" AND ")) : "";
    const lim = Math.max(1, Math.min(500, Number(filter.limit) || 200));
    const rows = db.prepare(
      `SELECT * FROM memories ${where}
       ORDER BY user_locked DESC,
         CASE scope WHEN 'global' THEN 0 WHEN 'project' THEN 1 ELSE 2 END ASC,
         updated_at DESC
       LIMIT ?`
    ).all(...params, lim);
    return rows.map(hydrateMemory);
  }

  /** FTS5 + CJK 子串双通道搜索（兼顾英文分词 BM25 排序与中文任意子串命中）。 */
  function searchMemories(query, opts = {}) {
    const raw = String(query || "").trim();
    const lim = Math.max(1, Math.min(100, Number(opts.limit) || 20));
    const sid = opts.sessionId ? String(opts.sessionId) : null;
    const pk = normalizeProjectKey(opts.projectKey ?? opts.cwd);
    if (!raw) return listMemories({ sessionId: sid, projectKey: pk, status: "active", limit: lim });

    const seen = new Set();
    const out = [];
    const sf = sharedScopeFilter("m", pk);
    const scopeClause = sid ? `AND (m.session_id = ? OR ${sf.sql})` : (pk ? `AND (m.scope != 'project' OR m.project_key = ?)` : "");
    const scopeParams = sid ? [sid, ...sf.params] : (pk ? [pk] : []);

    // 1) FTS5 词项匹配（英文/标识符/空格分词）
    const tokens = raw.split(/\s+/).map((t) => t.replace(/["'*^():-]/g, "")).filter((t) => t.length >= 2);
    if (tokens.length) {
      const ftsQuery = tokens.map((t) => `"${t}"`).join(" OR ");
      try {
        const sql = `SELECT m.* FROM memories_fts f CROSS JOIN memories m ON m.rowid = f.rowid
                     WHERE memories_fts MATCH ? AND m.status = 'active' ${scopeClause}
                     ORDER BY bm25(memories_fts) LIMIT ?`;
        const rows = db.prepare(sql).all(ftsQuery, ...scopeParams, lim);
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          out.push(hydrateMemory(r));
        }
      } catch { /* FTS 语法容错 → 走 LIKE 兜底 */ }
    }

    // 2) CJK/短词 LIKE 兜底（保证中文子串 100% 召回；转义 %/_ 防标识符通配误命中）
    if (out.length < lim) {
      const terms = raw.split(/[\s,，。；;]+/).filter((t) => t.length >= 1).slice(0, 6);
      for (const term of terms) {
        const sql = `SELECT m.* FROM memories m WHERE m.status = 'active' AND m.content LIKE ? ESCAPE '\\' ${scopeClause}
                     ORDER BY m.user_locked DESC, m.updated_at DESC LIMIT ?`;
        const rows = db.prepare(sql).all("%" + escapeLike(term) + "%", ...scopeParams, lim - out.length);
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          out.push(hydrateMemory(r));
          if (out.length >= lim) break;
        }
        if (out.length >= lim) break;
      }
    }
    return out;
  }

  /** Push 自动召回专用候选池检索：仅查「当前工作集之外」的历史归档/已解决记忆 + 跨会话 project/global 活跃记忆。 */

  function getLockedMemories(sessionId, opts = {}) {
    return listMemories({
      sessionId,
      projectKey: opts && (opts.projectKey ?? opts.cwd),
      status: "active",
      lockedOnly: true,
      includeShared: true,
      limit: 200,
    });
  }

  /** 返回所有受宪法守门保护的活跃记忆（人工锁定 user_locked=1 ∪ 自动保护 auto_protected=1），支持按 projectKey 严格隔离。 */
  function getProtectedMemories(sessionId, opts = {}) {
    const sid = String(sessionId || "");
    const pk = normalizeProjectKey(opts && (opts.projectKey ?? opts.cwd));
    const sf = sharedScopeFilter("", pk);
    let rows;
    if (sid) {
      rows = db.prepare(
        `SELECT * FROM memories
         WHERE status = 'active' AND (user_locked = 1 OR auto_protected = 1)
           AND (session_id = ? OR ${sf.sql})
         ORDER BY user_locked DESC, auto_protected DESC, updated_at DESC LIMIT 200`
      ).all(sid, ...sf.params);
    } else if (pk) {
      rows = db.prepare(
        `SELECT * FROM memories
         WHERE status = 'active' AND (user_locked = 1 OR auto_protected = 1)
           AND (scope = 'global' OR (scope = 'project' AND project_key = ?))
         ORDER BY user_locked DESC, auto_protected DESC, updated_at DESC LIMIT 200`
      ).all(pk);
    } else {
      rows = db.prepare(
        `SELECT * FROM memories
         WHERE status = 'active' AND (user_locked = 1 OR auto_protected = 1)
         ORDER BY user_locked DESC, auto_protected DESC, updated_at DESC LIMIT 200`
      ).all();
    }
    return rows.map(hydrateMemory);
  }

  /** 返回某会话可见活跃记忆的轻量版本指纹（供 preDistillCache 校验用户在阅读空窗是否编辑/增删过记忆）。 */
  function getMemoryVersion(sessionId, opts = {}) {
    const sid = String(sessionId || "").trim();
    const pk = normalizeProjectKey(opts && (opts.projectKey ?? opts.cwd));
    const sf = sharedScopeFilter("", pk);
    const row = sid
      ? db.prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_u
           FROM memories WHERE status = 'active' AND (session_id = ? OR ${sf.sql})`
        ).get(sid, ...sf.params)
      : db.prepare("SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_u FROM memories WHERE status = 'active'").get();
    const curRow = sid
      ? db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM curation_log WHERE session_id = ? OR session_id IN ('global', 'project')").get(sid)
      : db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM curation_log").get();
    return `${Number(row && row.cnt) || 0}:${Number(row && row.max_u) || 0}:${Number(curRow && curRow.max_id) || 0}`;
  }

  /** Iter 6：低摩擦记忆提升建议——识别跨轮稳定存留的未锁定 constraint/decision，
   *  提示用户在工作台一键「锁定」或「升为项目共享」，打通宪法守门与跨会话自动召回闭环。 */
  function getPromotionSuggestions(sessionId, opts = {}) {
    const sid = String(sessionId || "");
    if (!sid) return [];
    const lim = Math.max(1, Math.min(20, Number(opts.limit) || 6));
    const rows = db.prepare(
      `SELECT * FROM memories
       WHERE session_id = ? AND scope = 'session' AND status = 'active'
         AND user_locked = 0 AND slot IN ('constraint', 'decision')
       ORDER BY updated_at DESC LIMIT 40`
    ).all(sid).map(hydrateMemory);
    const out = [];
    for (const m of rows) {
      const ageMs = Math.max(0, (m.updatedAt || 0) - (m.createdAt || 0));
      const multiEvidence = Array.isArray(m.sourceSeqs) && m.sourceSeqs.length >= 2;
      const longLived = ageMs >= 3 * 60 * 1000;
      if (!multiEvidence && !longLived && !opts.includeAll) continue;
      out.push({
        id: m.id,
        slot: m.slot,
        content: m.content,
        recommendedAction: m.slot === "constraint" ? "lock" : "promote-project",
        reason: m.slot === "constraint"
          ? "跨轮稳态约束：建议锁定，启用宪法级零丢失守门"
          : "跨轮关键决策：建议升为项目共享，供跨会话自动召回",
      });
      if (out.length >= lim) break;
    }
    return out;
  }

  /** 将一次 LLM 结构化蒸馏结果以增量事务写入 memories（永不覆盖 user_locked 条目，
   *  并对同槽位高相似微调条目执行原地演进合并，防止近似克隆污染 archived 召回池），返回精确 diff。 */
  function applyDistilledSlots(sessionId, parsed, opts = {}) {
    const sid = String(sessionId || "unknown");
    const projKey = normalizeProjectKey(opts && (opts.projectKey ?? opts.cwd));
    const checkpointId = opts.checkpointId || null;
    const itemOrigin = String(opts.origin || "llm");
    const defaultSeqs = Array.isArray(opts.sourceSeqs)
      ? opts.sourceSeqs.map((x) => Number(x)).filter((x) => Number.isFinite(x))
      : [];
    const now = Date.now();

    const incoming = [];
    const pushItem = (slot, text, seqs, tags, meta) => {
      const c = redactSecrets(cleanContent(text, 300));
      if (!c) return;
      if (itemOrigin !== "user" && isRetirementTombstone(c)) return;
      const effSlot = (itemOrigin !== "user" && slot === "constraint" && isProgressOrFocusStatement(c)) ? "progress" : slot;
      incoming.push({
        slot: effSlot, content: c, key: effSlot + ":" + normKey(c),
        sourceSeqs: Array.isArray(seqs) && seqs.length ? seqs : defaultSeqs.slice(-6),
        tags: normalizeTags(tags, 8),
        factKey: normalizeFactKey(meta && (meta.factKey ?? meta.fact_key)),
        eventTime: normalizeEventTimeIso(meta && (meta.eventTime ?? meta.event_time)),
      });
    };
    const p = parsed || {};
    const iseq = (p.itemSeqs && typeof p.itemSeqs === "object") ? p.itemSeqs : {};
    const itag = (p.itemTags && typeof p.itemTags === "object") ? p.itemTags : {};
    const imeta = (p.itemMeta && typeof p.itemMeta === "object") ? p.itemMeta : {};
    if (p.goal) pushItem("goal", p.goal, p.goal_seqs || iseq.goal, p.goal_tags || itag.goal, imeta.goal);
    const pushList = (slot, field) => {
      const arr = Array.isArray(p[field]) ? p[field] : [];
      const seqArr = Array.isArray(iseq[field]) ? iseq[field] : [];
      const tagArr = Array.isArray(itag[field]) ? itag[field] : [];
      const metaArr = Array.isArray(imeta[field]) ? imeta[field] : [];
      arr.forEach((x, idx) => {
        if (typeof x === "string") pushItem(slot, x, seqArr[idx], tagArr[idx], metaArr[idx]);
        else if (x && x.text) pushItem(slot, x.text, x.seqs || seqArr[idx], x.tags || tagArr[idx], x);
      });
    };
    pushList("constraint", "constraints");
    pushList("decision", "decisions");
    pushList("progress", "verified_state");
    pushList("progress", "progress");
    pushList("open_issue", "open_questions");
    pushList("open_issue", "open_issues");
    pushList("note", "notes");
    const nextActionText = p.next_action || p.next_step;
    if (nextActionText) {
      pushItem("next_step", nextActionText, p.next_action_seqs || p.next_step_seqs || iseq.next_step, p.next_action_tags || p.next_step_tags || itag.next_step);
    }

    return inTx(() => {
      const locked = getLockedMemories(sid, { projectKey: projKey });
      const lockedKeys = new Set(locked.map((m) => normKey(m.content)));
      const sf = sharedScopeFilter("", projKey);
      const sharedActive = db.prepare(
        `SELECT * FROM memories WHERE ${sf.sql} AND status = 'active'`
      ).all(...sf.params).map(hydrateMemory);
      const prevSession = db.prepare(
        "SELECT * FROM memories WHERE session_id = ? AND scope = 'session' AND status = 'active' AND user_locked = 0"
      ).all(sid).map(hydrateMemory);
      const prevByKey = new Map();
      const prevBySlot = new Map();
      for (const m of prevSession) {
        prevByKey.set(m.slot + ":" + normKey(m.content), m);
        if (!prevBySlot.has(m.slot)) prevBySlot.set(m.slot, []);
        prevBySlot.get(m.slot).push(m);
      }

      const keptIds = new Set();
      const autoPromote = opts.autoPromote !== false;
      const bumpSurvival = opts.bumpSurvival !== false;
      const archiveMissing = opts.archiveMissing !== false;
      const applyReplacements = opts.applyReplacements !== undefined ? !!opts.applyReplacements : archiveMissing;
  const diff = { added: [], updated: [], replaced: [], retired: [], removed: [], kept: [], promoted: [], lockedKept: locked.map((m) => ({ id: m.id, slot: m.slot, content: m.content })) };

      const ins = db.prepare(
        `INSERT INTO memories
         (id, session_id, scope, project_key, slot, content, tags, status, user_locked, auto_protected, survival_count, origin, source_seqs, checkpoint_id, supersedes_id, event_time, valid_from, valid_to, fact_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      );
      const updKeep = db.prepare(
        "UPDATE memories SET tags = ?, scope = ?, project_key = ?, auto_protected = ?, survival_count = ?, checkpoint_id = ?, source_seqs = ?, updated_at = ? WHERE id = ?"
      );
      const updEvolve = db.prepare(
        "UPDATE memories SET content = ?, tags = ?, scope = ?, project_key = ?, auto_protected = ?, survival_count = ?, checkpoint_id = ?, source_seqs = ?, updated_at = ? WHERE id = ?"
      );

      const seenIn = new Set();
      const replacedFactKeys = new Set();
      const replacedOldKeys = new Set();
      const canCrossSessionPromote = (content, pk) => {
        if (!autoPromote || !bumpSurvival || !pk || !looksLikeHardConstraint(content)) return false;
        const peers = db.prepare("SELECT content FROM memories WHERE project_key = ? AND session_id != ? AND slot = 'constraint' AND auto_protected = 1 AND survival_count >= 2 AND status IN ('active', 'archived') ORDER BY updated_at DESC LIMIT 40").all(pk, sid);
        return peers.some((r) => memorySimilarity(r.content, content).nearDup);
      };

      // 0) Phase 3 Delta v2 显式替代演化（replace + supersedes_id）：
      //    支持安全演进非人工锁定的旧记忆（含 auto_protected=1），归档旧项并建立 supersedes_id 血缘链，根治新旧矛盾记忆并存。
      const rawReplacements = applyReplacements && Array.isArray(p.replacements) ? p.replacements : [];
      if (rawReplacements.length) {
        const archReplaced = db.prepare("UPDATE memories SET status = 'archived', valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?");
        for (const rep of rawReplacements) {
          if (!rep || !rep.oldId) continue;
          const old = getMemory(rep.oldId);
          if (!old || old.status !== "active" || old.userLocked) continue;
          // 作用域边界护栏：仅允许替代本会话记忆，或同项目 project 记忆（严禁跨项目或篡改 global）
          const sameSession = old.scope === "session" && old.sessionId === sid;
          const sameProject = old.scope === "project" && (!projKey || old.projectKey === projKey);
          if (!sameSession && !sameProject) continue;

          const targetSlot = VALID_SLOTS.has(rep.slot) ? rep.slot : old.slot;
          const newContent = redactSecrets(cleanContent(rep.content ?? rep.text, 400));
          if (!newContent || normKey(newContent) === normKey(old.content)) continue;
          const newKey = targetSlot + ":" + normKey(newContent);
          if (seenIn.has(newKey)) continue;
          if (lockedKeys.has(normKey(newContent)) || locked.some((lm) => memorySimilarity(lm.content, newContent).nearDup)) continue;

          const repSeqs = Array.isArray(rep.sourceSeqs) && rep.sourceSeqs.length
            ? rep.sourceSeqs.map(Number).filter(Number.isFinite)
            : defaultSeqs;
          const mergedSeqs = [...new Set([...(old.sourceSeqs || []), ...repSeqs])].slice(-12);
          const mergedTags = serializeTags(mergeTags(old.tags, rep.tags));
          const nextSurv = bumpSurvival ? ((old.survivalCount || 1) + 1) : (old.survivalCount || 1);
          const nextAutoProt = (old.autoProtected || (targetSlot === "constraint" && looksLikeHardConstraint(newContent))) ? 1 : 0;
          const nextScope = old.scope === "project" ? "project" : "session";
          const nextPk = projKey || old.projectKey || null;
          const repExplicitEt = normalizeEventTimeIso(rep.eventTime ?? rep.event_time) || null;
          const repValidFrom = repExplicitEt || new Date(now).toISOString();
          const repFk = normalizeFactKey(rep.factKey ?? rep.fact_key ?? old.factKey);
          const newId = makeId("mem");

          archReplaced.run(repValidFrom, now, old.id);
          ins.run(
            newId, sid, nextScope, nextPk, targetSlot, newContent, mergedTags,
            nextAutoProt, nextSurv, itemOrigin, JSON.stringify(mergedSeqs),
            checkpointId, old.id, repExplicitEt, repValidFrom, repFk, now, now,
          );
          syncMemoryEntities(db, newId, newContent, mergedTags);
          quarantineSupersededEchoes(db, { sessionId: sid, oldId: old.id, oldContent: old.content, newContent, newId, factKey: repFk, validTo: repValidFrom });
          const created = getMemory(newId);
          logCuration(newId, sid, "supersede", old, created);

          keptIds.add(old.id);
          seenIn.add(newKey);
          if (repFk) replacedFactKeys.add(repFk);
          if (old.factKey) replacedFactKeys.add(old.factKey);
          replacedOldKeys.add(normKey(old.content));
          diff.replaced.push({ id: newId, supersedesId: old.id, slot: targetSlot, scope: nextScope, before: old.content, content: newContent, autoProtected: !!nextAutoProt });
        }
      }

      // 0b) Schema v2 抗僵尸显式退役（retire）：允许归档已完结里程碑的非人工锁定、非硬约束旧项（含 auto_protected 决策/进展），全量审计入 curation_log
      const rawRetirements = applyReplacements && Array.isArray(p.retirements) ? p.retirements : [];
      if (rawRetirements.length) {
        const archRetired = db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?");
        for (const ret of rawRetirements) {
          if (!ret || !ret.id) continue;
          const old = getMemory(ret.id);
          if (!old || old.status !== "active" || old.userLocked || (old.slot === "constraint" && looksLikeHardConstraint(old.content))) continue;
          const sameSession = old.scope === "session" && old.sessionId === sid;
          const sameProject = old.scope === "project" && (!projKey || old.projectKey === projKey);
          if (!sameSession && !sameProject) continue;
          archRetired.run(now, old.id);
          const after = { ...old, status: "archived", updatedAt: now, retireReason: ret.reason || "retired-by-delta" };
          logCuration(old.id, sid, "retire", old, after);
          keptIds.add(old.id);
          diff.retired.push({ id: old.id, slot: old.slot, scope: old.scope, content: old.content, reason: ret.reason || "retired-by-delta" });
        }
      }

      for (const it of incoming) {
        if (seenIn.has(it.key)) continue;
        seenIn.add(it.key);
        // 已被人工锁定条目、本事务已替换旧事实/同 factKey，或已提升为同项目 project/global 共享记忆覆盖的项不再重复插入
        const nk = normKey(it.content);
        if (replacedOldKeys.has(nk) || (it.factKey && replacedFactKeys.has(it.factKey))) continue;
        if (lockedKeys.has(nk) || locked.some((lm) => memorySimilarity(lm.content, it.content).nearDup)) continue;
        if (sharedActive.some((sm) => !keptIds.has(sm.id) && (sm.slot === it.slot || (sm.slot === "constraint" && it.slot === "progress")) && memorySimilarity(sm.content, it.content).nearDup)) continue;

        const exist = prevByKey.get(it.key);
        if (exist && !keptIds.has(exist.id)) {
          keptIds.add(exist.id);
          const mergedSeqs = [...new Set([...(exist.sourceSeqs || []), ...it.sourceSeqs])].slice(-12);
          const mergedTags = serializeTags(mergeTags(exist.tags, it.tags));
          const nextSurv = bumpSurvival ? ((exist.survivalCount || 1) + 1) : (exist.survivalCount || 1);
          const canAutoProt = !isEphemeralTurnDirective(exist.content);
          const nextAutoProt = (exist.autoProtected
            || (canAutoProt && bumpSurvival && exist.slot === "constraint" && (nextSurv >= 2 || looksLikeHardConstraint(exist.content)))
            || (canAutoProt && bumpSurvival && exist.slot === "decision" && nextSurv >= 2 && looksLikeHardConstraint(exist.content))) ? 1 : 0;
          const nextPk = projKey || exist.projectKey || null;
          const shouldPromote = exist.scope === "session" && exist.slot === "constraint" && nextAutoProt === 1 && canCrossSessionPromote(exist.content, nextPk);
          const nextScope = shouldPromote ? "project" : exist.scope;
          updKeep.run(mergedTags, nextScope, nextPk, nextAutoProt, nextSurv, checkpointId, JSON.stringify(mergedSeqs), now, exist.id);
          if (shouldPromote) diff.promoted.push({ id: exist.id, slot: exist.slot, scope: nextScope, projectKey: nextPk, content: exist.content });
          diff.kept.push({ id: exist.id, slot: exist.slot, content: exist.content, autoProtected: !!nextAutoProt, survivalCount: nextSurv });
          continue;
        }

        // 同槽位高相似原地演进合并：避免 LLM 微调 1~2 字就制造 archived 克隆
        let bestOld = null;
        let bestScore = 0;
        for (const cand of (prevBySlot.get(it.slot) || [])) {
          if (keptIds.has(cand.id)) continue;
          const sim = memorySimilarity(cand.content, it.content);
          if (!sim.nearDup) continue;
          const rank = Math.max(sim.jaccard, sim.containment * 0.92);
          if (rank > bestScore) { bestScore = rank; bestOld = cand; }
        }
        if (bestOld) {
          keptIds.add(bestOld.id);
          const mergedSeqs = [...new Set([...(bestOld.sourceSeqs || []), ...it.sourceSeqs])].slice(-12);
          const mergedTags = serializeTags(mergeTags(bestOld.tags, it.tags));
          const nextSurv = bumpSurvival ? ((bestOld.survivalCount || 1) + 1) : (bestOld.survivalCount || 1);
          const canAutoProt = !isEphemeralTurnDirective(it.content);
          const nextAutoProt = (bestOld.autoProtected
            || (canAutoProt && bumpSurvival && bestOld.slot === "constraint" && (nextSurv >= 2 || looksLikeHardConstraint(it.content)))
            || (canAutoProt && bumpSurvival && bestOld.slot === "decision" && nextSurv >= 2 && looksLikeHardConstraint(it.content))) ? 1 : 0;
          const nextPk = projKey || bestOld.projectKey || null;
          const shouldPromote = bestOld.scope === "session" && bestOld.slot === "constraint" && nextAutoProt === 1 && canCrossSessionPromote(it.content, nextPk);
          const nextScope = shouldPromote ? "project" : bestOld.scope;
          updEvolve.run(it.content, mergedTags, nextScope, nextPk, nextAutoProt, nextSurv, checkpointId, JSON.stringify(mergedSeqs), now, bestOld.id);
          if (shouldPromote) diff.promoted.push({ id: bestOld.id, slot: bestOld.slot, scope: nextScope, projectKey: nextPk, content: it.content });
          diff.updated.push({ id: bestOld.id, slot: bestOld.slot, before: bestOld.content, content: it.content });
          diff.kept.push({ id: bestOld.id, slot: bestOld.slot, content: it.content, evolved: true, autoProtected: !!nextAutoProt, survivalCount: nextSurv });
        } else {
          // 单例槽位（goal / next_step）：新值入库时自动归档同会话旧非锁定单例，防止同毫秒新旧并存
          if (it.slot === "goal" || it.slot === "next_step") {
            const archSingle = db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?");
            for (const oldSingle of (prevBySlot.get(it.slot) || [])) {
              if (!keptIds.has(oldSingle.id) && !oldSingle.userLocked) {
                archSingle.run(now, oldSingle.id);
                keptIds.add(oldSingle.id);
                diff.removed.push({ id: oldSingle.id, slot: oldSingle.slot, content: oldSingle.content });
              }
            }
          }
          const id = makeId("mem");
          const itEt = it.eventTime || new Date(now).toISOString();
          let fkSupersededId = null;
          if (it.factKey) {
            const fkOld = prevSession.find((m) => !keptIds.has(m.id) && m.factKey === it.factKey && normKey(m.content) !== nk);
            if (fkOld) {
              db.prepare("UPDATE memories SET status = 'archived', valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?").run(itEt, now, fkOld.id);
              keptIds.add(fkOld.id); fkSupersededId = fkOld.id;
              quarantineSupersededEchoes(db, { sessionId: sid, oldId: fkOld.id, oldContent: fkOld.content, newContent: it.content, newId: id, factKey: it.factKey, validTo: itEt });
              diff.replaced.push({ id, supersedesId: fkOld.id, slot: it.slot, scope: "session", before: fkOld.content, content: it.content, factKey: it.factKey });
            }
          }
          const initAutoProt = (it.slot === "constraint" && looksLikeHardConstraint(it.content)) ? 1 : 0;
          const initPromote = initAutoProt === 1 && it.slot === "constraint" && canCrossSessionPromote(it.content, projKey);
          const initScope = initPromote ? "project" : "session";
          const tagsStr = serializeTags(it.tags);
          ins.run(id, sid, initScope, projKey, it.slot, it.content, tagsStr, initAutoProt, 1, itemOrigin, JSON.stringify(it.sourceSeqs), checkpointId, fkSupersededId, it.eventTime || null, itEt, it.factKey || null, now, now);
          syncMemoryEntities(db, id, it.content, tagsStr);
          if (initPromote) diff.promoted.push({ id, slot: it.slot, scope: initScope, projectKey: projKey, content: it.content });
          diff.added.push({ id, slot: it.slot, content: it.content, autoProtected: !!initAutoProt });
        }
      }

      if (archiveMissing) {
        const arch = db.prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?");
        for (const old of prevSession) {
          if (!keptIds.has(old.id)) {
            // Tier 0b 护栏：auto_protected=1 的自动保护项绝不被 LLM 蒸馏静默归档（仅允许用户显式 unprotect/删除/解决）
            if (old.autoProtected) {
              keptIds.add(old.id);
              diff.kept.push({ id: old.id, slot: old.slot, content: old.content, autoProtected: true, guardRetained: true, survivalCount: old.survivalCount || 1 });
              continue;
            }
            arch.run(now, old.id);
            diff.removed.push({ id: old.id, slot: old.slot, content: old.content });
          }
        }
      }

      // 单会话 Tier-0b 软帽：超帽时优先保留 constraint 与高存活项，将溢出非锁定项降级为常规活跃记忆（绝不删除或触碰 user_locked）
      const autoProtCap = Math.max(1, Number(opts.maxSessionAutoProtected) || MAX_SESSION_AUTOPROTECTED);
      db.prepare(
        `UPDATE memories SET auto_protected = 0, updated_at = ?
         WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (
               ORDER BY CASE slot WHEN 'constraint' THEN 0 ELSE 1 END ASC,
                        survival_count DESC, updated_at DESC, id DESC
             ) AS rn
             FROM memories
             WHERE session_id = ? AND scope = 'session' AND status = 'active'
               AND user_locked = 0 AND auto_protected = 1
           ) WHERE rn > ?
         )`
      ).run(now, sid, autoProtCap);

      // 保护性封顶：限制单项目非人工锁定 scope='project' 活跃记忆上限，防止长期跨会话无限累积（user_locked=1 100% 豁免）
      const projectCap = Math.max(1, Number(opts.projectActiveMaxPerKey) || DEFAULT_RETENTION_CONFIG.projectActiveMaxPerKey);
      if (projKey) {
        db.prepare(
          `UPDATE memories SET status = 'archived', updated_at = ?
           WHERE id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (ORDER BY recall_cites DESC, updated_at DESC, survival_count DESC, id DESC) AS rn
               FROM memories
               WHERE scope = 'project' AND project_key = ? AND status = 'active' AND user_locked = 0
             ) WHERE rn > ?
           )`
        ).run(now, projKey, projectCap);
      }

      const activeMemories = listMemories({ sessionId: sid, projectKey: projKey, status: "active", includeShared: true, limit: 200 });
      if (typeof bumpWriteSeq === "function") bumpWriteSeq();
      return { memories: activeMemories, diff };
    });
  }

  /** 存量去重清理：合并并软删同会话同槽位中与 active 或更新 archived 高度重复的冗余 archived 克隆。 */

  return {
    getMemory,
    createMemory,
    supersedeMemory,
    getMemoryLineage,
    updateMemory,
    undoLastCuration,
    listMemories,
    searchMemories,
    getLockedMemories,
    getProtectedMemories,
    getMemoryVersion,
    getPromotionSuggestions,
    applyDistilledSlots,
  };
}
