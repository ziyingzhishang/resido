/**
 * store_memories.js — Memory CRUD, lineage, FTS5/CJK search & applyDistilledSlots.
 * Split from store.js (Wave D) with zero circular imports.
 */
import { normalizeSlotName } from "./workset.js";
import { memorySimilarity, looksLikeHardConstraint } from "./store_conflict.js";
import { normalizeEventTimeIso, normalizeFactKey, syncMemoryEntities, quarantineSupersededEchoes } from "./memory_graph.js";
import { createStoreMemoriesDelta } from "./store_memories_delta.js";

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

  const { applyDistilledSlots } = createStoreMemoriesDelta({
    db, inTx, makeId, hydrateMemory, normalizeTags, redactSecrets, cleanContent, normKey,
    serializeTags, mergeTags, normalizeProjectKey, sharedScopeFilter,
    logCuration, bumpWriteSeq, VALID_SLOTS, DEFAULT_RETENTION_CONFIG,
    MAX_SESSION_AUTOPROTECTED, getMemory, getLockedMemories, listMemories,
  });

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
