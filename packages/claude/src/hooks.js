/**
 * @resido/claude/hooks — Official Claude Code lifecycle hooks backed by `@resido/core`.
 *
 * Cold-start read/write split (approved Wave 4 contract):
 *   - Read-only hooks (`SessionStart`, `UserPromptSubmit`, `SubagentStart`):
 *     skip silently with zero disk writes when `resido.db` does not exist yet.
 *   - Write hooks (`PreCompact` when constraints/execution plan are extracted from transcript,
 *     and `SubagentStop` when a non-empty summary arrives):
 *     initialize `resido.db` on demand and persist.
 *
 * Every handler is strictly fail-soft and emits factual `hookSpecificOutput.additionalContext`.
 */
import fs from "node:fs";
import path from "node:path";
import {
  openStore,
  normalizeProjectKey,
  memorySimilarity,
  redactSecrets,
} from "@resido/core/store";
import { evaluatePushRecall, evaluatePushRecallAsync, DEFAULT_RECALL_CONFIG } from "@resido/core/recall";
import { readEmbeddingConfig, createHttpEmbeddingPort, createCachedEmbeddingPort } from "@resido/core/embedding-http";
import { renderWorkingSet, DEFAULT_WORKSET_MAX_TOKENS } from "@resido/core/workset";
import {
  extractExecutionStateFromWorkingSet,
  ensureExecutionStateMaterialized,
} from "@resido/core/execution";
import { executeWorkset, executeResult, executeStatus } from "@resido/core/tools";
import { extractEventPlainText } from "@resido/core/transcript";
import { resolveClaudeDbPath } from "./adapter.js";
import { readClaudeMdRules, readAuthorityRuleTexts } from "./authority.js";
import { readClaudeTranscriptTail, extractClaudeTranscriptSnapshot } from "./transcript.js";
import { handleClaudePin, handleClaudeForget, handleClaudeHandoff, handleClaudeStatusline, handleClaudeHygiene, handleClaudeDoctor } from "./cli_commands.js";
import { handleStop } from "./stop_capture.js";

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

function dbExists(dbPath) {
  if (dbPath === ":memory:") return true;
  try {
    return fs.existsSync(dbPath);
  } catch (_err) {
    void _err;
    return false;
  }
}

function openReadOnlyIfExists(dbPath) {
  if (!dbExists(dbPath)) return null;
  const dataRoot = dbPath === ":memory:" ? undefined : path.dirname(path.resolve(dbPath));
  return openStore(null, {
    dataRoot,
    dbPath,
    autoMigrate: false,
    bypassSingleton: true,
    readOnly: true,
  });
}

function openReadWrite(dbPath) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const dataRoot = dbPath === ":memory:" ? undefined : path.dirname(path.resolve(dbPath));
  return openStore(null, {
    dataRoot,
    dbPath,
    autoMigrate: false,
    bypassSingleton: true,
    readOnly: false,
  });
}

function resolveContextMeta(opts, payload) {
  const env = opts.env || process.env;
  const dbPath = resolveClaudeDbPath(opts);
  const rawCwd = opts.projectKey || payload.cwd || env.RESIDO_PROJECT || process.cwd();
  const projectKey = normalizeProjectKey(rawCwd);
  const sessionId = String(opts.sessionId || payload.session_id || payload.sessionId || env.RESIDO_SESSION || "default").trim() || "default";
  const cwd = rawCwd ? String(rawCwd) : "";
  const homeDir = opts.homeDir;
  return { dbPath, projectKey, sessionId, cwd, homeDir };
}

function hookOutput(hookEventName, additionalContext) {
  return {
    hookSpecificOutput: {
      hookEventName,
      additionalContext,
    },
  };
}

/** 1. `SessionStart` (startup | resume | compact) — read-only cold-start safe. */
export function handleSessionStart(opts = {}) {
  try {
    const payload = parseStdinJson(opts.stdinText);
    const { dbPath, projectKey, sessionId, cwd, homeDir } = resolveContextMeta(opts, payload);
    const source = String(payload.source || opts.source || "startup").trim().toLowerCase() || "startup";
    const store = openReadOnlyIfExists(dbPath);
    if (!store) {
      return { ok: true, injected: false, reason: "no-db", source, output: null };
    }
    try {
      const memories = store.listMemories({
        sessionId,
        projectKey,
        includeShared: true,
        status: "active",
        limit: 200,
      });
      let executionState = null;
      const latestCk = store.getLatestCheckpoint(sessionId, "applied") || store.getLatestCheckpoint(sessionId, "pre-compact");
      if (latestCk && latestCk.workingSet) {
        const carried = extractExecutionStateFromWorkingSet(latestCk.workingSet);
        if (carried && carried.shouldRender) executionState = carried;
      }
      const mk = readClaudeMdRules({ cwd, homeDir });
      if (!memories.length && !executionState && mk.status !== "ok") {
        return { ok: true, injected: false, reason: "empty-workset", source, output: null };
      }
      const budget = source === "compact"
        ? Math.min(2400, DEFAULT_WORKSET_MAX_TOKENS)
        : Math.min(1400, DEFAULT_WORKSET_MAX_TOKENS);
      const rendered = renderWorkingSet({
        mustKeep: mk.status === "ok" ? mk : undefined,
        memories,
        executionState,
        maxTokens: budget,
      });
      let text = (rendered && typeof rendered.text === "string") ? rendered.text : "";
      if (executionState && executionState.shouldRender) {
        text = ensureExecutionStateMaterialized(text, executionState);
      }
      if (!text.trim()) {
        return { ok: true, injected: false, reason: "empty-render", source, output: null };
      }
      const block = [
        `<resido-session-context source="${source}">`,
        `Active working-set context restored from local Resido store (session=${sessionId}):`,
        text,
        "</resido-session-context>",
      ].join("\n");
      return {
        ok: true,
        injected: true,
        source,
        memoryCount: memories.length,
        hasExecutionPlan: Boolean(executionState && executionState.shouldRender),
        output: hookOutput("SessionStart", block),
      };
    } finally {
      try { store.close(); } catch (_err) { void _err; }
    }
  } catch (err) {
    return { ok: true, injected: false, reason: "fail-soft-error", error: String((err && err.message) || err), output: null };
  }
}

/** 2. `UserPromptSubmit` — sub-millisecond FTS5 + CJK push recall, read-only cold-start safe. */
export function handleUserPromptSubmit(opts = {}) {
  try {
    const payload = parseStdinJson(opts.stdinText);
    const prompt = String(payload.prompt ?? payload.user_prompt ?? payload.message ?? "").trim();
    if (!prompt) {
      return { ok: true, injected: false, reason: "empty-prompt", output: null };
    }
    const { dbPath, projectKey, sessionId } = resolveContextMeta(opts, payload);
    const store = openReadOnlyIfExists(dbPath);
    if (!store) {
      return { ok: true, injected: false, reason: "no-db", output: null };
    }
    let res = null;
    try {
      const cfg = {
        ...DEFAULT_RECALL_CONFIG,
        enabled: true,
        maxItems: Math.max(1, Math.min(8, Number(opts.maxItems) || DEFAULT_RECALL_CONFIG.maxItems)),
        maxTokens: Math.max(120, Math.min(1200, Number(opts.maxTokens) || DEFAULT_RECALL_CONFIG.maxTokens)),
        minScore: opts.minScore != null && Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : 0.30,
      };
      res = evaluatePushRecall({
        store,
        session: { id: sessionId, header: { cwd: projectKey } },
        sessionId,
        cue: prompt,
        config: cfg,
      });
    } finally {
      try { store.close(); } catch (_err) { void _err; }
    }

    if (!res || !res.injected || !res.recallText) {
      return { ok: true, injected: false, reason: (res && res.skipReason) || "no-hit", output: null };
    }

    try {
      const rw = openReadWrite(dbPath);
      try {
        if (typeof rw.recordRecallEvent === "function") {
          rw.recordRecallEvent({
            sessionId,
            cue: prompt.slice(0, 160),
            candidateCount: Number(res.candidateCount) || 0,
            hitCount: (res.items || []).length,
            items: (res.items || []).map((it) => ({ id: it.id, slot: it.slot, scope: it.scope, score: it.score })),
            injectedTokens: Number(res.injectedTokens) || 0,
            checkMs: Number(res.checkMs) || 0,
            channel: res.channel || "fts",
          });
        }
      } finally {
        try { rw.close(); } catch (_err) { void _err; }
      }
    } catch (_err) {
      void _err;
    }

    return {
      ok: true,
      injected: true,
      channel: res.channel || "fts",
      anchorMode: res.anchorMode || "direct",
      itemCount: (res.items || []).length,
      injectedTokens: Number(res.injectedTokens) || 0,
      output: hookOutput("UserPromptSubmit", res.recallText),
    };
  } catch (err) {
    return { ok: true, injected: false, reason: "fail-soft-error", error: String((err && err.message) || err), output: null };
  }
}

/** 2b. Async `UserPromptSubmit` — optional HTTP `EmbeddingPort` RRF fusion (fail-soft to sync FTS). */
export async function handleUserPromptSubmitAsync(opts = {}) {
  try {
    const payload = parseStdinJson(opts.stdinText);
    const prompt = String(payload.prompt ?? payload.user_prompt ?? payload.message ?? "").trim();
    if (!prompt) return { ok: true, injected: false, reason: "empty-prompt", output: null };
    const { dbPath, projectKey, sessionId } = resolveContextMeta(opts, payload);
    if (!dbExists(dbPath)) return { ok: true, injected: false, reason: "no-db", output: null };
    const dataRoot = dbPath === ":memory:" ? undefined : path.dirname(path.resolve(dbPath));
    let embCfg = null;
    try { embCfg = readEmbeddingConfig(dataRoot); } catch (_err) { void _err; }
    if (!opts.embeddingPort && (!embCfg || !embCfg.enabled || !embCfg.baseUrl)) {
      return handleUserPromptSubmit(opts);
    }
    const store = openReadOnlyIfExists(dbPath);
    if (!store) return { ok: true, injected: false, reason: "no-db", output: null };
    let res = null;
    try {
      const cfg = {
        ...DEFAULT_RECALL_CONFIG,
        enabled: true,
        maxItems: Math.max(1, Math.min(8, Number(opts.maxItems) || DEFAULT_RECALL_CONFIG.maxItems)),
        maxTokens: Math.max(120, Math.min(1200, Number(opts.maxTokens) || DEFAULT_RECALL_CONFIG.maxTokens)),
        minScore: opts.minScore != null && Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : 0.30,
      };
      let embPort = opts.embeddingPort || null;
      if (!embPort && embCfg && embCfg.enabled && embCfg.baseUrl) {
        const httpPort = createHttpEmbeddingPort(embCfg);
        embPort = embCfg.cacheEnabled ? createCachedEmbeddingPort(httpPort, store) : httpPort;
      }
      res = embPort
        ? await evaluatePushRecallAsync({ store, session: { id: sessionId, header: { cwd: projectKey } }, sessionId, cue: prompt, config: cfg, embeddingPort: embPort })
        : evaluatePushRecall({ store, session: { id: sessionId, header: { cwd: projectKey } }, sessionId, cue: prompt, config: cfg });
    } catch (_err) {
      void _err;
      try { store.close(); } catch (_e) { void _e; }
      return handleUserPromptSubmit(opts);
    } finally {
      try { store.close(); } catch (_err) { void _err; }
    }
    if (!res || !res.injected || !res.recallText) {
      return { ok: true, injected: false, reason: (res && res.skipReason) || "no-hit", output: null };
    }
    try {
      const rw = openReadWrite(dbPath);
      try {
        if (typeof rw.recordRecallEvent === "function") {
          rw.recordRecallEvent({
            sessionId,
            cue: prompt.slice(0, 160),
            candidateCount: Number(res.candidateCount) || 0,
            hitCount: (res.items || []).length,
            items: (res.items || []).map((it) => ({ id: it.id, slot: it.slot, scope: it.scope, score: it.score })),
            injectedTokens: Number(res.injectedTokens) || 0,
            checkMs: Number(res.checkMs) || 0,
            channel: res.channel || "fts",
          });
        }
      } finally {
        try { rw.close(); } catch (_err) { void _err; }
      }
    } catch (_err) { void _err; }
    return {
      ok: true,
      injected: true,
      channel: res.channel || "fts",
      anchorMode: res.anchorMode || "direct",
      itemCount: (res.items || []).length,
      injectedTokens: Number(res.injectedTokens) || 0,
      output: hookOutput("UserPromptSubmit", res.recallText),
    };
  } catch (err) {
    return { ok: true, injected: false, reason: "fail-soft-error", error: String((err && err.message) || err), output: null };
  }
}

/** 3. `PreCompact` — extracts transcript constraints & execution plan, auto-initializes DB when writing. */
export function handlePreCompact(opts = {}) {
  try {
    const payload = parseStdinJson(opts.stdinText);
    const { dbPath, projectKey, sessionId, cwd, homeDir } = resolveContextMeta(opts, payload);
    const transcriptPath = String(payload.transcript_path || payload.transcriptPath || opts.transcriptPath || "").trim();
    const snap = transcriptPath ? extractClaudeTranscriptSnapshot(transcriptPath) : null;
    const hasTranscriptWrites = Boolean(
      snap && snap.ok && ((snap.constraints && snap.constraints.length > 0) || (snap.executionState && snap.executionState.shouldRender)),
    );

    if (!hasTranscriptWrites && !dbExists(dbPath)) {
      return { ok: true, injected: false, reason: "no-db", output: null };
    }

    const store = hasTranscriptWrites ? openReadWrite(dbPath) : openReadOnlyIfExists(dbPath);
    if (!store) {
      return { ok: true, injected: false, reason: "no-db", output: null };
    }

    let persistedConstraints = 0;
    let skippedAuthorityDupes = 0;
    const authorityRules = readAuthorityRuleTexts({ cwd, homeDir });
    try {
      const existing = store.listMemories({
        sessionId,
        projectKey,
        includeShared: true,
        status: "active",
        limit: 200,
      });

      if (hasTranscriptWrites && snap.constraints.length > 0) {
        for (const content of snap.constraints) {
          if (authorityRules.some((r) => memorySimilarity(r, content).nearDup)) {
            skippedAuthorityDupes += 1;
            continue;
          }
          if (existing.some((m) => m.slot === "constraint" && memorySimilarity(m.content, content).nearDup)) {
            continue;
          }
          const created = store.createMemory({
            sessionId,
            scope: "session",
            projectKey,
            slot: "constraint",
            content,
            origin: "claude-precompact",
            userLocked: false,
            autoProtected: true,
          });
          existing.push(created);
          persistedConstraints += 1;
        }
      }

      let executionState = (snap && snap.executionState && snap.executionState.shouldRender)
        ? snap.executionState
        : null;
      if (!executionState) {
        const latestCk = store.getLatestCheckpoint(sessionId, "applied") || store.getLatestCheckpoint(sessionId, "pre-compact");
        if (latestCk && latestCk.workingSet) {
          const carried = extractExecutionStateFromWorkingSet(latestCk.workingSet);
          if (carried && carried.shouldRender) executionState = carried;
        }
      }

      const mk = readClaudeMdRules({ cwd, homeDir });
      if (!existing.length && !executionState && mk.status !== "ok") {
        return { ok: true, injected: false, reason: "empty-workset", persistedConstraints, output: null };
      }

      const maxTokens = Math.min(1800, DEFAULT_WORKSET_MAX_TOKENS);
      const rendered = renderWorkingSet({
        mustKeep: mk.status === "ok" ? mk : undefined,
        memories: existing,
        executionState,
        maxTokens,
      });
      let text = (rendered && typeof rendered.text === "string") ? rendered.text : "";
      if (executionState && executionState.shouldRender) {
        text = ensureExecutionStateMaterialized(text, executionState);
      }

      if (hasTranscriptWrites && typeof store.recordCheckpoint === "function") {
        store.recordCheckpoint({
          id: `claude-pc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          sessionId,
          triggerSource: "claude-precompact",
          distillMode: "pre-compact",
          status: "pre-compact",
          workingSet: text,
          beforeTokens: 0,
          afterTokens: Number((rendered && rendered.tokens) || 0),
          durationMs: Number((snap && snap.durationMs) || 0),
        });
      }

      if (!text.trim()) {
        return { ok: true, injected: false, reason: "empty-render", persistedConstraints, output: null };
      }

      const guardrail = [
        "<resido-precompact-guardrail>",
        "Tier-0 locked/auto-protected invariants and Tier-0.5 active execution plan recorded for preservation across compaction:",
        text,
        "</resido-precompact-guardrail>",
      ].join("\n");

      return {
        ok: true,
        injected: true,
        persistedConstraints,
        skippedAuthorityDupes,
        hasExecutionPlan: Boolean(executionState && executionState.shouldRender),
        output: hookOutput("PreCompact", guardrail),
      };
    } finally {
      try { store.close(); } catch (_err) { void _err; }
    }
  } catch (err) {
    return { ok: true, injected: false, reason: "fail-soft-error", error: String((err && err.message) || err), output: null };
  }
}

/** 4. `SubagentStart` — push parent protected constraints + task recall, read-only cold-start safe. */
export function handleSubagentStart(opts = {}) {
  try {
    const payload = parseStdinJson(opts.stdinText);
    const { dbPath, projectKey, sessionId } = resolveContextMeta(opts, payload);
    const store = openReadOnlyIfExists(dbPath);
    if (!store) {
      return { ok: true, injected: false, reason: "no-db", output: null };
    }
    try {
      const task = String(payload.prompt || payload.task || payload.description || payload.agent_type || "").trim();
      const ws = executeWorkset({
        store,
        args: { task, budget: Number(opts.budget) || 400 },
        sessionId,
        cwd: projectKey,
      });
      if (!ws.protectedCount && !ws.recalledCount) {
        return { ok: true, injected: false, reason: "empty-workset", output: null };
      }
      const block = [
        "<resido-subagent-workset>",
        ws.text,
        "</resido-subagent-workset>",
      ].join("\n");
      return {
        ok: true,
        injected: true,
        protectedCount: ws.protectedCount,
        recalledCount: ws.recalledCount,
        output: hookOutput("SubagentStart", block),
      };
    } finally {
      try { store.close(); } catch (_err) { void _err; }
    }
  } catch (err) {
    return { ok: true, injected: false, reason: "fail-soft-error", error: String((err && err.message) || err), output: null };
  }
}

function resolveSubagentSummary(payload) {
  const direct = String(payload.last_assistant_message || payload.result || payload.summary || "").trim();
  if (direct) return direct;
  const tp = String(payload.transcript_path || payload.transcriptPath || "").trim();
  if (!tp) return "";
  const tail = readClaudeTranscriptTail(tp, { maxBytes: 128 * 1024, maxLines: 60 });
  if (!tail.ok) return "";
  for (let i = tail.messages.length - 1; i >= 0; i--) {
    if (tail.messages[i].role === "assistant") {
      const t = extractEventPlainText(tail.messages[i]).trim();
      if (t) return t;
    }
  }
  return "";
}

/** 5. `SubagentStop` — persist redacted subagent summary (auto-initializes DB when non-empty). */
export function handleSubagentStop(opts = {}) {
  try {
    const payload = parseStdinJson(opts.stdinText);
    const rawSummary = resolveSubagentSummary(payload);
    const summary = redactSecrets(rawSummary.replace(/\s+/g, " ").trim()).slice(0, 600);
    if (summary.length < 12) {
      return { ok: true, injected: false, persisted: false, reason: "empty-subagent-result", output: null };
    }
    const { dbPath, projectKey, sessionId } = resolveContextMeta(opts, payload);
    const agent = String(payload.agent_name || payload.agent_type || "claude-subagent").trim() || "claude-subagent";
    const store = openReadWrite(dbPath);
    try {
      const existing = store.listMemories({ sessionId, projectKey, status: "active", limit: 60 });
      if (existing.some((m) => m.origin === "subagent" && memorySimilarity(m.content, `[${agent}] ${summary}`).nearDup)) {
        return { ok: true, injected: false, persisted: false, reason: "duplicate", output: null };
      }
      const res = executeResult({
        store,
        args: { agent, result: summary },
        sessionId,
        cwd: projectKey,
      });
      return { ok: true, injected: false, persisted: true, memoryId: res.id, agent, output: null };
    } finally {
      try { store.close(); } catch (_err) { void _err; }
    }
  } catch (err) {
    return { ok: true, injected: false, persisted: false, reason: "fail-soft-error", error: String((err && err.message) || err), output: null };
  }
}

/** Status summary helper for `resido-claude-hook status`. */
export function handleStatus(opts = {}) {
  const payload = parseStdinJson(opts.stdinText);
  const { dbPath, cwd, homeDir } = resolveContextMeta(opts, payload);
  const mk = readClaudeMdRules({ cwd, homeDir });
  const store = openReadOnlyIfExists(dbPath);
  if (!store) {
    return {
      ok: true,
      dbExists: false,
      dbPath,
      mustKeepStatus: mk.status,
      mustKeepTotal: mk.total,
      text: `[resido-claude] db=${dbPath} (not initialized yet) · CLAUDE.md=${mk.status} (${mk.total} rules)`,
    };
  }
  try {
    const res = executeStatus({ store, gateState: "on", readMustKeep: () => mk });
    const text = res && typeof res.text === "string" && !res.text.includes(dbPath)
      ? `${res.text} · db=${dbPath}`
      : (res && res.text);
    return { ...res, text, dbExists: true, dbPath };
  } finally {
    try { store.close(); } catch (_err) { void _err; }
  }
}

/** Route CLI slugs and official PascalCase Claude Code hook event names. */
export function dispatchClaudeHook(eventName, opts = {}) {
  const key = String(eventName || "").trim().toLowerCase().replace(/[_\s]+/g, "-");
  switch (key) {
    case "session-start":
    case "sessionstart":
      return handleSessionStart(opts);
    case "user-prompt":
    case "user-prompt-submit":
    case "userpromptsubmit":
      return handleUserPromptSubmit(opts);
    case "pre-compact":
    case "precompact":
      return handlePreCompact(opts);
    case "subagent-start":
    case "subagentstart":
      return handleSubagentStart(opts);
    case "subagent-stop":
    case "subagentstop":
      return handleSubagentStop(opts);
    case "stop":
      return handleStop(opts, { resolveContextMeta, dbExists, openReadOnlyIfExists, openReadWrite });
    case "status":
      return handleStatus(opts);
    case "pin":
    case "lock":
      return handleClaudePin(opts, { resolveContextMeta, openReadWrite });
    case "forget":
      return handleClaudeForget(opts, { resolveContextMeta, openReadOnlyIfExists, openReadWrite });
    case "handoff":
      return handleClaudeHandoff(opts, { resolveContextMeta, openReadOnlyIfExists });
    case "statusline":
      return handleClaudeStatusline(opts, { resolveContextMeta, openReadOnlyIfExists });
    case "hygiene":
      return handleClaudeHygiene(opts, { resolveContextMeta, openReadOnlyIfExists, openReadWrite });
    case "doctor":
      return handleClaudeDoctor(opts, { resolveContextMeta, openReadOnlyIfExists });
    default:
      return { ok: true, injected: false, reason: `unknown-event:${key}`, output: null };
  }
}

/** Async dispatcher enabling optional HTTP `EmbeddingPort` RRF on `UserPromptSubmit`. */
export async function dispatchClaudeHookAsync(eventName, opts = {}) {
  const key = String(eventName || "").trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (key === "user-prompt" || key === "user-prompt-submit" || key === "userpromptsubmit") {
    return handleUserPromptSubmitAsync(opts);
  }
  return dispatchClaudeHook(eventName, opts);
}

export default {
  handleSessionStart,
  handleUserPromptSubmit,
  handleUserPromptSubmitAsync,
  handlePreCompact,
  handleSubagentStart,
  handleSubagentStop,
  handleStatus,
  dispatchClaudeHook,
  dispatchClaudeHookAsync,
};
