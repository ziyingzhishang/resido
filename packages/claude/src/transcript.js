/**
 * @resido/claude/transcript — Bounded tail reader for Claude Code JSONL transcripts.
 *
 * Reads only the tail window (default 512 KB / 400 lines) to keep hook latency low,
 * skips malformed lines fail-softly, and reuses `@resido/core/transcript` +
 * `@resido/core/execution` for canonical normalization and execution-plan recovery.
 */
import fs from "node:fs";
import { normalizeTranscriptMessages, extractEventPlainText } from "@resido/core/transcript";
import { reduceExecutionState } from "@resido/core/execution";
import { isRealUserEvent } from "@resido/core/compact";
import { looksLikeHardConstraint, redactSecrets } from "@resido/core/store";

export const DEFAULT_MAX_TAIL_BYTES = 512 * 1024;
export const DEFAULT_MAX_LINES = 400;
const MAX_EXTRACTED_CONSTRAINTS = 8;
const MAX_CONSTRAINT_LEN = 220;

function toChatMessage(record) {
  if (!record || typeof record !== "object") return null;
  if (record.message && typeof record.message === "object") {
    const role = String(record.message.role || record.type || "").toLowerCase();
    if (role !== "user" && role !== "assistant" && role !== "tool") return null;
    return {
      role,
      content: record.message.content ?? "",
      ...(record.message.usage ? { usage: record.message.usage } : {}),
    };
  }
  const role = String(record.role || "").toLowerCase();
  if (role === "user" || role === "assistant" || role === "tool") {
    return {
      role,
      content: record.content ?? record.text ?? "",
      ...(record.tool_calls ? { tool_calls: record.tool_calls } : {}),
      ...(record.tool_call_id ? { tool_call_id: record.tool_call_id } : {}),
      ...(record.usage ? { usage: record.usage } : {}),
    };
  }
  return null;
}

/**
 * Safely read the tail window of a Claude Code JSONL transcript file.
 */
export function readClaudeTranscriptTail(transcriptPath, opts = {}) {
  const maxBytes = Math.max(4096, Number(opts.maxBytes) || DEFAULT_MAX_TAIL_BYTES);
  const maxLines = Math.max(10, Number(opts.maxLines) || DEFAULT_MAX_LINES);
  const fp = String(transcriptPath || "").trim();
  if (!fp) {
    return { ok: false, reason: "no-path", messages: [], malformedLines: 0, totalLines: 0, truncated: false };
  }

  let raw = "";
  let truncated = false;
  let fd = null;
  try {
    fd = fs.openSync(fp, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0) {
      return { ok: false, reason: "empty-file", messages: [], malformedLines: 0, totalLines: 0, truncated: false };
    }
    const offset = Math.max(0, st.size - maxBytes);
    truncated = offset > 0;
    const len = st.size - offset;
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, offset);
    raw = buf.subarray(0, bytesRead).toString("utf8");
  } catch (_err) {
    void _err;
    return { ok: false, reason: "unreadable", messages: [], malformedLines: 0, totalLines: 0, truncated: false };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_err) { void _err; }
    }
  }

  let lines = raw.split(/\r?\n/);
  if (truncated && lines.length > 0) {
    lines = lines.slice(1);
  }
  lines = lines.filter((l) => l && l.trim());
  const totalLines = lines.length;
  if (lines.length > maxLines) {
    lines = lines.slice(lines.length - maxLines);
    truncated = true;
  }

  const messages = [];
  let malformedLines = 0;
  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_err) {
      void _err;
      malformedLines += 1;
      continue;
    }
    const msg = toChatMessage(rec);
    if (msg) messages.push(msg);
  }

  return {
    ok: messages.length > 0,
    reason: messages.length > 0 ? null : "no-messages",
    messages,
    malformedLines,
    totalLines,
    truncated,
  };
}

function extractConstraintsFromNormalized(norm) {
  const out = [];
  const seen = new Set();
  for (const seq of norm.nodes) {
    const ev = norm.eventAt(seq);
    if (!ev || ev.type !== "user/message" || !isRealUserEvent(ev)) continue;
    const text = extractEventPlainText(ev);
    if (!text) continue;
    for (const seg of text.split(/[。\n；;]+/)) {
      const clean = redactSecrets(String(seg || "").replace(/\s+/g, " ").trim());
      if (clean.length < 10 || !looksLikeHardConstraint(clean)) continue;
      const clipped = clean.length > MAX_CONSTRAINT_LEN ? clean.slice(0, MAX_CONSTRAINT_LEN - 1) + "…" : clean;
      const dk = clipped.toLowerCase();
      if (seen.has(dk)) continue;
      seen.add(dk);
      out.push(clipped);
      if (out.length >= MAX_EXTRACTED_CONSTRAINTS) return out;
    }
  }
  return out;
}

/**
 * Extract normalized execution state and deduplicated hard constraints from a Claude Code JSONL transcript.
 */
export function extractClaudeTranscriptSnapshot(transcriptPath, opts = {}) {
  const t0 = performance.now();
  const tail = readClaudeTranscriptTail(transcriptPath, opts);
  if (!tail.ok) {
    return {
      ok: false,
      reason: tail.reason,
      executionState: null,
      constraints: [],
      realTurns: 0,
      messageCount: 0,
      malformedLines: tail.malformedLines,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const norm = normalizeTranscriptMessages(tail.messages);
  let realTurns = 0;
  for (const seq of norm.nodes) {
    const ev = norm.eventAt(seq);
    if (ev && ev.type === "user/message" && isRealUserEvent(ev)) realTurns += 1;
  }

  let executionState = null;
  try {
    const reduced = reduceExecutionState(norm.nodes, norm.eventAt);
    if (reduced && reduced.shouldRender) executionState = reduced;
  } catch (_err) {
    void _err;
    executionState = null;
  }

  const constraints = extractConstraintsFromNormalized(norm);
  return {
    ok: true,
    reason: null,
    executionState,
    constraints,
    realTurns,
    messageCount: tail.messages.length,
    malformedLines: tail.malformedLines,
    truncated: tail.truncated,
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
}

export default {
  DEFAULT_MAX_TAIL_BYTES,
  DEFAULT_MAX_LINES,
  readClaudeTranscriptTail,
  extractClaudeTranscriptSnapshot,
};
