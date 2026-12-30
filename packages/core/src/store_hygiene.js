/**
 * store_hygiene.js — Read-only memory hygiene diagnostics (`dry-run` default)
 * and explicit reversible remediation (`apply: true`), strictly exempting `user_locked=1`.
 *
 * Pure Node 24 + built-in node:sqlite, zero external dependencies.
 */
import {
  isEphemeralTurnDirective,
  isRetirementTombstone,
  isProgressOrFocusStatement,
  looksLikeHardConstraint,
} from "./store_conflict.js";

const EXTRA_TOMBSTONE_RE = /(?:已归档[，,、；;]?\s*后续不再作为活跃指导依据|工单已完结[，,、；;]?\s*不再指导|不再影响当前架构|不再作为(?:当前)?活跃指导依据|no\s+longer\s+active\s+guidance)/i;
const EXTRA_PROGRESS_CONSTRAINT_RE = /(?:^(?:v?\d+\.\d+\.\d+\s*审计)|commit\s+[0-9a-f]{7,}.*(?:通过|归档)|类名失配已确认)/i;
const HARD_REDLINE_RE = /(?:严禁|禁止|不得|绝不|红线|铁律|MUST NOT|NEVER|FORBIDDEN)/i;
const SINGLE_SESSION_TASK_RE = /(?:只读复核|不修改受审代码|禁止修改源码[，,、；; ]*仅(?:读取|核查|审计)|仅读取与生成报告|最终报告必须使用\s*(?:Excel|Word|PDF|PPT)|交付物(?:需|必须)使用\s*(?:openpyxl|docx|pptx|python-docx|python-pptx)|中间产物统一写入\s*\/|read-only\s+(?:audit|review)[^.\n]{0,40}do\s+not\s+modify)/i;

/** Detect one-off review/audit/deliverable directives that must stay session-scoped. */
export function isSingleSessionTaskDirective(text) {
  const s = String(text || "").trim();
  if (s.length < 4) return false;
  return isEphemeralTurnDirective(s) || SINGLE_SESSION_TASK_RE.test(s);
}

function emptyByCategory() {
  return {
    tombstone: 0,
    progressInConstraint: 0,
    singleSessionDirective: 0,
    ungroundedEventTime: 0,
    orphanProjectScope: 0,
  };
}

function bumpCategory(byCategory, category) {
  if (category === "tombstone") byCategory.tombstone += 1;
  else if (category === "progress-in-constraint") byCategory.progressInConstraint += 1;
  else if (category === "single-session-directive") byCategory.singleSessionDirective += 1;
  else if (category === "ungrounded-event-time") byCategory.ungroundedEventTime += 1;
  else if (category === "orphan-project-scope") byCategory.orphanProjectScope += 1;
}

function classifyMemoryRow(row) {
  if (!row || row.user_locked === 1 || row.status !== "active") return null;
  const content = String(row.content || "");
  const scope = String(row.scope || "session");
  const slot = String(row.slot || "note");
  const origin = String(row.origin || "llm");
  const pk = row.project_key == null ? "" : String(row.project_key).trim();
  const et = row.event_time == null ? "" : String(row.event_time).trim();

  // 1) Retirement tombstones never belong in active memories
  if (isRetirementTombstone(content) || EXTRA_TOMBSTONE_RE.test(content)) {
    return {
      category: "tombstone",
      recommendedAction: "archive",
      reason: "Declared retired/closed milestone or inactive guidance",
    };
  }
  // 2) Milestone receipts / focus shifts mistakenly promoted to project constraints
  if (scope === "project" && slot === "constraint") {
    const looksProgress = isProgressOrFocusStatement(content)
      || (EXTRA_PROGRESS_CONSTRAINT_RE.test(content) && !HARD_REDLINE_RE.test(content));
    if (looksProgress && !looksLikeHardConstraint(content)) {
      return {
        category: "progress-in-constraint",
        recommendedAction: "archive",
        reason: "Progress receipt or focus shift misclassified as project constraint",
      };
    }
    // 3) One-off task directives mistakenly promoted to project scope
    if (isSingleSessionTaskDirective(content)) {
      return {
        category: "single-session-directive",
        recommendedAction: "demote-session",
        reason: "Single-session audit/deliverable directive should stay session-scoped",
      };
    }
  }
  // 4) Orphan project-scope row without project_key
  if (scope === "project" && !pk) {
    return {
      category: "orphan-project-scope",
      recommendedAction: "demote-session",
      reason: "Project-scoped memory is missing project_key",
    };
  }
  // 5) Ungrounded pre-2026 hallucinated event_time on non-user memories
  if (origin !== "user" && et && et < "2026-01-01") {
    const yr = et.slice(0, 4);
    if (/^\d{4}$/.test(yr) && !content.includes(yr)) {
      return {
        category: "ungrounded-event-time",
        recommendedAction: "clear-event-time",
        reason: `Pre-2026 event_time (${et}) not anchored in memory content`,
      };
    }
  }
  return null;
}

/**
 * Pure read-only memory hygiene diagnosis (`dry-run`).
 * Strictly excludes `user_locked=1` rows at the SQL level.
 */
export function diagnoseMemoryHygiene(db, opts = {}) {
  const projectKey = opts && opts.projectKey ? String(opts.projectKey).trim() : "";
  const summaryOnly = Boolean(opts && opts.summaryOnly);
  const limit = Math.max(1, Math.min(500, Number(opts && opts.limit) || 100));
  const byCategory = emptyByCategory();
  if (!db) {
    return { ok: true, dryRun: true, totalIssues: 0, byCategory, findings: [] };
  }

  let rows = [];
  if (projectKey) {
    rows = db.prepare(
      `SELECT id, session_id, scope, project_key, slot, origin, status, user_locked,
              auto_protected, survival_count, event_time, valid_from, content, created_at, updated_at
       FROM memories
       WHERE status = 'active' AND user_locked = 0
         AND (project_key = ? OR (scope = 'project' AND (project_key IS NULL OR TRIM(project_key) = '')))
       ORDER BY scope = 'project' DESC, survival_count DESC, updated_at DESC, id DESC`
    ).all(projectKey);
  } else {
    rows = db.prepare(
      `SELECT id, session_id, scope, project_key, slot, origin, status, user_locked,
              auto_protected, survival_count, event_time, valid_from, content, created_at, updated_at
       FROM memories
       WHERE status = 'active' AND user_locked = 0
       ORDER BY scope = 'project' DESC, survival_count DESC, updated_at DESC, id DESC`
    ).all();
  }

  const findings = [];
  let totalIssues = 0;
  for (const row of rows) {
    const hit = classifyMemoryRow(row);
    if (!hit) continue;
    totalIssues += 1;
    bumpCategory(byCategory, hit.category);
    if (!summaryOnly && findings.length < limit) {
      findings.push({
        id: row.id,
        category: hit.category,
        recommendedAction: hit.recommendedAction,
        scope: row.scope,
        slot: row.slot,
        projectKey: row.project_key || null,
        eventTime: row.event_time || null,
        survivalCount: Number(row.survival_count) || 1,
        contentPreview: String(row.content || "").slice(0, 140),
        reason: hit.reason,
      });
    }
  }

  return {
    ok: true,
    dryRun: true,
    totalIssues,
    byCategory,
    findings: summaryOnly ? [] : findings,
  };
}

/**
 * Remediate hygiene findings in one transaction.
 * Defaults to read-only `diagnoseMemoryHygiene` unless `opts.apply === true`.
 * Always skips `user_locked=1` and records every change in `curation_log` for undo.
 */
export function applyMemoryHygiene(db, opts = {}, hooks = {}) {
  if (!opts || opts.apply !== true) {
    return diagnoseMemoryHygiene(db, opts);
  }
  const { inTx, getMemory, logCuration, bumpWriteSeq } = hooks;
  const diag = diagnoseMemoryHygiene(db, { ...opts, summaryOnly: false, limit: Math.max(100, Number(opts.limit) || 500) });
  if (!diag.findings.length) {
    return {
      ok: true,
      dryRun: false,
      applied: true,
      appliedCount: 0,
      byCategory: emptyByCategory(),
      changes: [],
      remaining: diagnoseMemoryHygiene(db, { projectKey: opts.projectKey, summaryOnly: true }),
    };
  }

  const now = Number(opts.now) || Date.now();
  const nowIso = new Date(now).toISOString();
  const runTx = typeof inTx === "function" ? inTx : (fn) => fn();
  const appliedByCategory = emptyByCategory();
  const changes = [];

  runTx(() => {
    const stmtArchive = db.prepare(
      "UPDATE memories SET status = 'archived', auto_protected = 0, valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ? AND user_locked = 0"
    );
    const stmtDemote = db.prepare(
      "UPDATE memories SET scope = 'session', auto_protected = 0, updated_at = ? WHERE id = ? AND user_locked = 0"
    );
    const stmtClearEt = db.prepare(
      "UPDATE memories SET event_time = NULL, valid_from = ?, updated_at = ? WHERE id = ? AND user_locked = 0"
    );

    for (const f of diag.findings) {
      const cur = typeof getMemory === "function" ? getMemory(f.id) : null;
      if (!cur || cur.status !== "active" || cur.userLocked) continue;

      let changed = 0;
      if (f.recommendedAction === "archive") {
        changed = Number(stmtArchive.run(nowIso, now, cur.id).changes) || 0;
      } else if (f.recommendedAction === "demote-session") {
        changed = Number(stmtDemote.run(now, cur.id).changes) || 0;
      } else if (f.recommendedAction === "clear-event-time") {
        const nextValidFrom = (cur.validFrom && cur.eventTime && cur.validFrom === cur.eventTime)
          ? new Date(cur.createdAt || now).toISOString()
          : (cur.validFrom || null);
        changed = Number(stmtClearEt.run(nextValidFrom, now, cur.id).changes) || 0;
      }
      if (!changed) continue;

      const after = typeof getMemory === "function" ? getMemory(cur.id) : { ...cur, updatedAt: now };
      if (typeof logCuration === "function") {
        logCuration(cur.id, cur.sessionId, "hygiene", cur, after);
      }
      bumpCategory(appliedByCategory, f.category);
      changes.push({
        id: cur.id,
        category: f.category,
        action: f.recommendedAction,
        contentPreview: f.contentPreview,
      });
    }
    if (changes.length > 0 && typeof bumpWriteSeq === "function") bumpWriteSeq();
  });

  return {
    ok: true,
    dryRun: false,
    applied: true,
    appliedCount: changes.length,
    byCategory: appliedByCategory,
    changes,
    remaining: diagnoseMemoryHygiene(db, { projectKey: opts.projectKey, summaryOnly: true }),
  };
}

export default {
  isSingleSessionTaskDirective,
  diagnoseMemoryHygiene,
  applyMemoryHygiene,
};
