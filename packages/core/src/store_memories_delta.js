/**
 * store_memories_delta.js — Transactional `applyDistilledSlots` evolution engine.
 * Split from `store_memories.js` (W15-02) with `rawReplacements` anti-pollution guards.
 */
import {
  memorySimilarity,
  isEphemeralTurnDirective,
  isRetirementTombstone,
  isProgressOrFocusStatement,
  looksLikeHardConstraint,
} from "./store_conflict.js";
import { isSingleSessionTaskDirective } from "./store_hygiene.js";
import {
  normalizeEventTimeIso,
  normalizeFactKey,
  syncMemoryEntities,
  quarantineSupersededEchoes,
} from "./memory_graph.js";

export function createStoreMemoriesDelta(deps) {
  const {
    db, inTx, makeId, hydrateMemory, normalizeTags, redactSecrets, cleanContent, normKey,
    serializeTags, mergeTags, normalizeProjectKey, sharedScopeFilter,
    logCuration, bumpWriteSeq, VALID_SLOTS, DEFAULT_RETENTION_CONFIG,
    MAX_SESSION_AUTOPROTECTED, getMemory, getLockedMemories, listMemories,
  } = deps;

  /**
   * 将一次 LLM 结构化蒸馏结果以增量事务写入 memories（永不覆盖 user_locked 条目，
   * 并对同槽位高相似微调条目执行原地演进合并，防止近似克隆污染 archived 召回池），返回精确 diff。
   */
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
        const peers = db.prepare(
          "SELECT content FROM memories WHERE project_key = ? AND session_id != ? AND slot = 'constraint' AND auto_protected = 1 AND survival_count >= 2 AND status IN ('active', 'archived') ORDER BY updated_at DESC LIMIT 40"
        ).all(pk, sid);
        return peers.some((r) => memorySimilarity(r.content, content).nearDup);
      };

      // 0) Phase 3 Delta v2 显式替代演化（replace + supersedes_id）+ W15-02 防污染继承护栏
      const rawReplacements = applyReplacements && Array.isArray(p.replacements) ? p.replacements : [];
      if (rawReplacements.length) {
        const archReplaced = db.prepare("UPDATE memories SET status = 'archived', valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?");
        const archTombstone = db.prepare("UPDATE memories SET status = 'archived', auto_protected = 0, valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?");
        for (const rep of rawReplacements) {
          if (!rep || !rep.oldId) continue;
          const old = getMemory(rep.oldId);
          if (!old || old.status !== "active" || old.userLocked) continue;
          const sameSession = old.scope === "session" && old.sessionId === sid;
          const sameProject = old.scope === "project" && (!projKey || old.projectKey === projKey);
          if (!sameSession && !sameProject) continue;

          const targetSlot = VALID_SLOTS.has(rep.slot) ? rep.slot : old.slot;
          const newContent = redactSecrets(cleanContent(rep.content ?? rep.text, 400));
          if (!newContent || normKey(newContent) === normKey(old.content)) continue;
          const repExplicitEt = normalizeEventTimeIso(rep.eventTime ?? rep.event_time) || null;
          const repValidFrom = repExplicitEt || new Date(now).toISOString();
          const repFk = normalizeFactKey(rep.factKey ?? rep.fact_key ?? old.factKey);

          // W15-02: Non-user replacement producing a retirement tombstone archives `old` without inserting a live tombstone
          if (itemOrigin !== "user" && isRetirementTombstone(newContent)) {
            archTombstone.run(repValidFrom, now, old.id);
            const after = { ...old, status: "archived", autoProtected: false, updatedAt: now, retireReason: "replacement-tombstone" };
            logCuration(old.id, sid, "retire", old, after);
            keptIds.add(old.id);
            if (repFk) replacedFactKeys.add(repFk);
            if (old.factKey) replacedFactKeys.add(old.factKey);
            replacedOldKeys.add(normKey(old.content));
            diff.retired.push({ id: old.id, slot: old.slot, scope: old.scope, content: old.content, reason: "replacement-tombstone" });
            continue;
          }

          // W15-02: Non-user replacement misclassifying progress/focus/one-off directive as `constraint`
          // must NOT inherit legacy `project` scope or `auto_protected=1`
          const demotePolluted = itemOrigin !== "user"
            && targetSlot === "constraint"
            && (isProgressOrFocusStatement(newContent) || isSingleSessionTaskDirective(newContent));
          const effSlot = demotePolluted ? "progress" : targetSlot;
          const newKey = effSlot + ":" + normKey(newContent);
          if (seenIn.has(newKey)) continue;
          if (lockedKeys.has(normKey(newContent)) || locked.some((lm) => memorySimilarity(lm.content, newContent).nearDup)) continue;

          const repSeqs = Array.isArray(rep.sourceSeqs) && rep.sourceSeqs.length
            ? rep.sourceSeqs.map(Number).filter(Number.isFinite)
            : defaultSeqs;
          const mergedSeqs = [...new Set([...(old.sourceSeqs || []), ...repSeqs])].slice(-12);
          const mergedTags = serializeTags(mergeTags(old.tags, rep.tags));
          const nextSurv = bumpSurvival ? ((old.survivalCount || 1) + 1) : (old.survivalCount || 1);
          const nextAutoProt = demotePolluted
            ? 0
            : ((old.autoProtected || (effSlot === "constraint" && looksLikeHardConstraint(newContent))) ? 1 : 0);
          const nextScope = demotePolluted ? "session" : (old.scope === "project" ? "project" : "session");
          const nextPk = projKey || old.projectKey || null;
          const newId = makeId("mem");

          archReplaced.run(repValidFrom, now, old.id);
          ins.run(
            newId, sid, nextScope, nextPk, effSlot, newContent, mergedTags,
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
          diff.replaced.push({ id: newId, supersedesId: old.id, slot: effSlot, scope: nextScope, before: old.content, content: newContent, autoProtected: !!nextAutoProt });
        }
      }

      // 0b) Schema v2 抗僵尸显式退役（retire）：允许归档已完结里程碑的非人工锁定、非硬约束旧项（含伪约束）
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

  return { applyDistilledSlots };
}

export default { createStoreMemoriesDelta };
