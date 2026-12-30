/**
 * @resido/claude/stop_capture — Zero-LLM Claude Code `Stop` lifecycle hook.
 *
 * Performs two fail-soft, cold-start-safe tasks without injecting noisy context:
 *   1. Recall citation closure: when the DB already exists and a recent (<10m)
 *      uncited `recall_events` row matches the assistant reply, marks `cited=1`.
 *   2. Lightweight constraint capture: extracts new hard constraints from the
 *      latest transcript tail (deduplicated against `CLAUDE.md`/`AGENTS.md` and
 *      existing active memories). Zero disk writes when DB is absent and no new
 *      constraint exists.
 */
import { memorySimilarity } from "@resido/core/store";
import { findCitedItemIds } from "@resido/core/recall";
import { extractEventPlainText } from "@resido/core/transcript";
import { readAuthorityRuleTexts } from "./authority.js";
import { readClaudeTranscriptTail, extractClaudeTranscriptSnapshot } from "./transcript.js";

const RECALL_CITE_WINDOW_MS = 10 * 60 * 1000;

function parseStdinJson(stdinText) {
  const raw = String(stdinText || "").trim();
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return (obj && typeof obj === "object" && !Array.isArray(obj)) ? obj : {};
  } catch (_err) {
    void _err;
    return {};
  }
}

function resolveAssistantReply(payload, transcriptPath) {
  const direct = String(payload.last_assistant_message || payload.assistant_message || payload.message || "").trim();
  if (direct) return direct;
  if (!transcriptPath) return "";
  const tail = readClaudeTranscriptTail(transcriptPath, { maxBytes: 128 * 1024, maxLines: 80 });
  if (!tail.ok) return "";
  for (let i = tail.messages.length - 1; i >= 0; i -= 1) {
    if (tail.messages[i].role === "assistant") {
      const t = extractEventPlainText(tail.messages[i]).trim();
      if (t) return t;
    }
  }
  return "";
}

/**
 * Handle Claude Code `Stop` event (strictly fail-soft, zero stdout output).
 */
export function handleStop(opts = {}, deps = {}) {
  const { resolveContextMeta, dbExists, openReadOnlyIfExists, openReadWrite } = deps;
  try {
    const payload = parseStdinJson(opts.stdinText);
    const { dbPath, projectKey, sessionId, cwd, homeDir } = resolveContextMeta(opts, payload);
    const transcriptPath = String(payload.transcript_path || payload.transcriptPath || opts.transcriptPath || "").trim();
    const assistantText = resolveAssistantReply(payload, transcriptPath);
    const hasDb = Boolean(dbExists(dbPath));

    // Extract candidate constraints from bounded transcript tail (zero-LLM, read-only)
    const snap = transcriptPath
      ? extractClaudeTranscriptSnapshot(transcriptPath, { maxBytes: 128 * 1024, maxLines: 120 })
      : null;
    const rawConstraints = (snap && snap.ok && Array.isArray(snap.constraints)) ? snap.constraints : [];
    const authorityRules = rawConstraints.length > 0 ? readAuthorityRuleTexts({ cwd, homeDir }) : [];
    const filteredConstraints = rawConstraints.filter(
      (c) => !authorityRules.some((r) => memorySimilarity(r, c).nearDup),
    );
    const skippedAuthorityDupes = rawConstraints.length - filteredConstraints.length;

    if (!hasDb && filteredConstraints.length === 0) {
      return {
        ok: true,
        injected: false,
        persistedConstraints: 0,
        citedCount: 0,
        skippedAuthorityDupes,
        reason: "no-db",
        output: null,
      };
    }

    // Check read-only first to see whether we actually need a write handle
    let pendingRecall = null;
    let pendingRecallItems = [];
    let existingActive = [];
    let newConstraints = filteredConstraints;
    if (hasDb) {
      const ro = openReadOnlyIfExists(dbPath);
      if (ro) {
        try {
          if (filteredConstraints.length > 0 && typeof ro.listMemories === "function") {
            existingActive = ro.listMemories({
              sessionId,
              projectKey,
              includeShared: true,
              status: "active",
              limit: 200,
            });
            newConstraints = filteredConstraints.filter(
              (c) => !existingActive.some((m) => m.slot === "constraint" && memorySimilarity(m.content, c).nearDup),
            );
          }
          if (assistantText.length >= 8 && typeof ro.listRecallEvents === "function") {
            const now = Date.now();
            const recent = ro.listRecallEvents({ sessionId, injectedOnly: true, sinceMs: now - RECALL_CITE_WINDOW_MS, limit: 3 });
            const uncited = (recent || []).find((ev) => ev && !ev.cited && Array.isArray(ev.items) && ev.items.length > 0);
            if (uncited) {
              pendingRecall = uncited;
              pendingRecallItems = uncited.items.map((it) => {
                if (!it) return null;
                if (typeof it.content === "string" && it.content.trim()) return it;
                if (it.id && typeof ro.getMemory === "function") {
                  const m = ro.getMemory(it.id);
                  if (m && m.content) return { ...it, content: m.content };
                }
                return null;
              }).filter(Boolean);
            }
          }
        } finally {
          try { ro.close(); } catch (_err) { void _err; }
        }
      }
    }

    const citedIds = (pendingRecall && pendingRecallItems.length > 0 && assistantText.length >= 8)
      ? findCitedItemIds(assistantText, pendingRecallItems)
      : [];

    if (newConstraints.length === 0 && citedIds.length === 0) {
      return {
        ok: true,
        injected: false,
        persistedConstraints: 0,
        citedCount: 0,
        skippedAuthorityDupes,
        reason: "no-op",
        output: null,
      };
    }

    let persistedConstraints = 0;
    let citedCount = 0;
    const rw = openReadWrite(dbPath);
    try {
      if (citedIds.length > 0 && pendingRecall && typeof rw.markRecallCited === "function") {
        rw.markRecallCited(pendingRecall.id, citedIds.length, citedIds.filter(Boolean));
        citedCount = citedIds.length;
      }
      if (newConstraints.length > 0 && typeof rw.createMemory === "function") {
        const seenInBatch = [];
        for (const content of newConstraints) {
          if (seenInBatch.some((prev) => memorySimilarity(prev, content).nearDup)) continue;
          rw.createMemory({
            sessionId,
            scope: "session",
            projectKey,
            slot: "constraint",
            content,
            origin: "claude-stop",
            userLocked: false,
            autoProtected: true,
          });
          seenInBatch.push(content);
          persistedConstraints += 1;
        }
      }
    } finally {
      try { rw.close(); } catch (_err) { void _err; }
    }

    return {
      ok: true,
      injected: false,
      persistedConstraints,
      citedCount,
      skippedAuthorityDupes,
      output: null,
    };
  } catch (err) {
    return {
      ok: true,
      injected: false,
      persistedConstraints: 0,
      citedCount: 0,
      reason: "fail-soft-error",
      error: String((err && err.message) || err),
      output: null,
    };
  }
}

export default { handleStop };
