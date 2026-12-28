/**
 * Zero-dependency lifecycle hooks & client setup helpers for @resido/mcp.
 *
 * Bridges host-side deterministic hooks (Claude Code `UserPromptSubmit` / `PreCompact`
 * and Cursor `.cursor/rules/resido.mdc`) directly to `@resido/core`'s pure Node 24
 * SQLite WAL + FTS5 engine:
 *   - `runUserPromptHook`: <3 ms FTS5 + CJK Push Recall on user prompts (strictly fail-soft).
 *   - `runPreCompactHook`: Tier 0/0.5 constitutional & execution-plan guardrail before host compaction.
 *   - `runInitCommand`:    Non-destructive `--dry-run` (default) / `--apply` client configuration helper.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore, normalizeProjectKey } from "@resido/core/store";
import { evaluatePushRecall, DEFAULT_RECALL_CONFIG } from "@resido/core/recall";
import { renderWorkingSet, DEFAULT_WORKSET_MAX_TOKENS } from "@resido/core/workset";
import {
  extractExecutionStateFromWorkingSet,
  ensureExecutionStateMaterialized,
} from "@resido/core/execution";
import { resolveMcpDbPath } from "./legacy_paths.mjs";

function parseHookStdin(stdinText) {
  const raw = String(stdinText || "").trim();
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    return (obj && typeof obj === "object" && !Array.isArray(obj)) ? obj : null;
  } catch {
    return null;
  }
}

function resolveHookDbPath(opts = {}) {
  return resolveMcpDbPath({ dbPath: opts.dbPath, dataRoot: opts.dataRoot });
}

function openHookStore(dbPath, opts = {}) {
  const dataRoot = dbPath === ":memory:" ? os.tmpdir() : path.dirname(path.resolve(dbPath));
  return openStore(null, {
    dataRoot,
    dbPath,
    autoMigrate: false,
    bypassSingleton: true,
    readOnly: opts.readOnly === true,
  });
}

/**
 * Claude Code `UserPromptSubmit` hook handler (strictly fail-soft).
 *
 * Reads hook JSON from stdin (`{ prompt, cwd, session_id }`), runs `<3 ms` FTS5 + CJK
 * Push Recall against the local Resido SQLite database, and returns a Claude Code
 * `hookSpecificOutput` envelope ONLY when relevant memories hit above threshold.
 * Never throws and never creates a database file if none exists yet.
 */
export function runUserPromptHook(opts = {}) {
  try {
    const payload = parseHookStdin(opts.stdinText);
    if (!payload) {
      return { ok: true, injected: false, reason: "empty-or-invalid-stdin", output: null };
    }
    const prompt = String(payload.prompt ?? payload.user_prompt ?? payload.message ?? "").trim();
    if (!prompt) {
      return { ok: true, injected: false, reason: "empty-prompt", output: null };
    }

    const dbPath = resolveHookDbPath(opts);
    if (dbPath !== ":memory:" && !fs.existsSync(dbPath)) {
      return { ok: true, injected: false, reason: "no-db", output: null };
    }

    const rawCwd = opts.projectKey || payload.cwd || process.env.RESIDO_PROJECT || process.cwd();
    const projectKey = normalizeProjectKey(rawCwd);
    const sessionId = String(opts.sessionId || payload.session_id || payload.sessionId || process.env.RESIDO_SESSION || "default");

    let res = null;
    const store = openHookStore(dbPath, { readOnly: true });
    try {
      const cfg = {
        ...DEFAULT_RECALL_CONFIG,
        enabled: true,
        maxItems: Math.max(1, Math.min(8, Number(opts.maxItems) || DEFAULT_RECALL_CONFIG.maxItems)),
        maxTokens: Math.max(120, Math.min(1200, Number(opts.maxTokens) || DEFAULT_RECALL_CONFIG.maxTokens)),
        minScore: opts.minScore != null && Number.isFinite(Number(opts.minScore))
          ? Number(opts.minScore)
          : 0.30,
      };
      res = evaluatePushRecall({
        store,
        session: { id: sessionId, header: { cwd: projectKey } },
        sessionId,
        cue: prompt,
        config: cfg,
      });
    } finally {
      // Close read-only handle BEFORE opening a read-write connection to avoid same-thread WAL lock contention
      try { store.close(); } catch { /* ignore */ }
    }

    if (!res || !res.injected || !res.recallText) {
      return {
        ok: true,
        injected: false,
        reason: (res && res.skipReason) || "no-hit",
        checkMs: (res && res.checkMs) || 0,
        output: null,
      };
    }

    try {
      const hitItems = (res.items || []).map((it) => ({
        id: it.id,
        slot: it.slot,
        scope: it.scope,
        score: it.score,
      }));
      const rwStore = openHookStore(dbPath, { readOnly: false });
      try {
        if (typeof rwStore.recordRecallEvent === "function") {
          rwStore.recordRecallEvent({
            sessionId,
            cue: prompt.slice(0, 160),
            candidateCount: Number(res.candidateCount) || 0,
            hitCount: hitItems.length,
            items: hitItems,
            injectedTokens: Number(res.injectedTokens) || 0,
            checkMs: Number(res.checkMs) || 0,
          });
        }
      } finally {
        try { rwStore.close(); } catch { /* ignore */ }
      }
    } catch {
      /* fail-soft telemetry */
    }

    return {
      ok: true,
      injected: true,
      itemCount: (res.items || []).length,
      injectedTokens: Number(res.injectedTokens) || 0,
      checkMs: Number(res.checkMs) || 0,
      output: {
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: res.recallText,
        },
      },
    };
  } catch (err) {
    return {
      ok: true,
      injected: false,
      reason: "fail-soft-error",
      error: String((err && err.message) || err),
      output: null,
    };
  }
}

/**
 * Claude Code `PreCompact` hook handler (strictly fail-soft).
 *
 * Emits a bounded Tier 0 (locked/auto-protected invariants) + Tier 0.5 (active execution
 * plan) + active working-set guardrail right before host compaction so critical rules
 * survive prose summarization intact.
 */
export function runPreCompactHook(opts = {}) {
  try {
    const payload = parseHookStdin(opts.stdinText) || {};
    const dbPath = resolveHookDbPath(opts);
    if (dbPath !== ":memory:" && !fs.existsSync(dbPath)) {
      return { ok: true, injected: false, reason: "no-db", output: null };
    }

    const rawCwd = opts.projectKey || payload.cwd || process.env.RESIDO_PROJECT || process.cwd();
    const projectKey = normalizeProjectKey(rawCwd);
    const sessionId = String(opts.sessionId || payload.session_id || payload.sessionId || process.env.RESIDO_SESSION || "default");
    const maxTokens = Math.max(400, Math.min(4000, Number(opts.maxTokens) || Math.min(1800, DEFAULT_WORKSET_MAX_TOKENS)));

    const store = openHookStore(dbPath, { readOnly: true });
    try {
      const memories = store.listMemories({
        sessionId,
        projectKey,
        includeShared: true,
        status: "active",
        limit: 200,
      });
      let executionState = null;
      const latestCk = store.getLatestCheckpoint(sessionId, "applied");
      if (latestCk && latestCk.workingSet) {
        const carried = extractExecutionStateFromWorkingSet(latestCk.workingSet);
        if (carried && carried.shouldRender) executionState = carried;
      }

      if (!memories.length && !executionState) {
        return { ok: true, injected: false, reason: "empty-workset", output: null };
      }

      const rendered = renderWorkingSet({ memories, executionState, maxTokens });
      let text = (rendered && typeof rendered.text === "string") ? rendered.text : "";
      if (executionState && executionState.shouldRender) {
        text = ensureExecutionStateMaterialized(text, executionState);
      }
      if (!text.trim()) {
        return { ok: true, injected: false, reason: "empty-render", output: null };
      }

      const guardrail = [
        "<resido-precompact-guardrail>",
        "Preserve all Tier-0a [🔒] / Tier-0b [🛡️] constitutional invariants and Tier 0.5 〔当前执行计划〕 items verbatim during compaction:",
        text,
        "</resido-precompact-guardrail>",
      ].join("\n");

      return {
        ok: true,
        injected: true,
        renderedTokens: (rendered && rendered.tokens) || 0,
        memoryCount: memories.length,
        hasExecutionPlan: Boolean(executionState && executionState.shouldRender),
        output: {
          hookSpecificOutput: {
            hookEventName: "PreCompact",
            additionalContext: guardrail,
          },
        },
      };
    } finally {
      try { store.close(); } catch { /* ignore */ }
    }
  } catch (err) {
    return {
      ok: true,
      injected: false,
      reason: "fail-soft-error",
      error: String((err && err.message) || err),
      output: null,
    };
  }
}

export function shellQuoteIfNeeded(p, platform = process.platform) {
  const s = String(p || "");
  if (!s) return "";
  if (/[\0\r\n]/.test(s)) {
    throw new Error("Invalid control character in hook path argument");
  }
  if (platform === "win32") {
    if (/[%"]/.test(s)) {
      throw new Error("Unsupported shell metacharacter (% or \") in Windows hook path");
    }
    if (/[\s&|<>^();!,=]/.test(s)) {
      const safeWin = s.replace(/(\\+)$/, "$1$1");
      return `"${safeWin}"`;
    }
    return s;
  }
  if (/^[A-Za-z0-9_./:@+-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function buildHookCommand(subcmd, dbPath) {
  const parts = ["npx", "-y", "@resido/mcp", "hook", subcmd];
  if (dbPath) {
    parts.push("--db", shellQuoteIfNeeded(dbPath));
  }
  return parts.join(" ");
}

function hasResidoHookEntry(entries, subcmd) {
  if (!Array.isArray(entries)) return false;
  const re = new RegExp(`(?:@resido/mcp|resido-mcp)\\s+hook\\s+${subcmd}\\b`);
  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.command === "string" && re.test(item.command)) return true;
    if (Array.isArray(item.hooks)) {
      for (const h of item.hooks) {
        if (h && typeof h.command === "string" && re.test(h.command)) return true;
      }
    }
  }
  return false;
}

function atomicWriteFile(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

const CURSOR_RULE_CONTENT = `---
description: Resido attention-budget context governance via @resido/mcp
alwaysApply: true
---

# Resido Context Governance Protocol

When the \`resido\` MCP server (\`@resido/mcp\`) is connected in this workspace:

1. **Session Start**: Call \`resido_workset\` (or read \`resido://workset\`) before making architectural changes so Tier-0a (\`user_locked\`) and Tier-0b (\`auto_protected\`) invariants and Tier 0.5 execution plans are loaded within budget.
2. **Hard Constraints & Decisions**: Call \`resido_remember\` when the user establishes a non-negotiable rule (\`slot: "constraint"\`), key architectural decision (\`slot: "decision"\`), or verified milestone (\`slot: "verified_state"\`).
3. **Rule Evolution (Zero Drift)**: Never leave contradictory old/new rules active—use \`resido_evolve\` (\`mode: "supersede"\`) to archive the obsolete memory and link \`supersedes_id\`.
4. **Archived / Cross-Session Recall**: Call \`resido_recall\` before guessing historical rationale or prior bug fixes.
5. **Long-Session Compaction**: Before summarizing a long transcript, call \`resido_snr_check\` (passing \`cache_hit_ratio\` if known) and commit structured checkpoints via \`resido_fold\` so every fold remains atomically reversible via \`resido_govern\`.
`;

/**
 * Non-destructive client integration helper (`--dry-run` default, `--apply` to write).
 *
 * Supported clients:
 *   - `claude-code`: Merges `UserPromptSubmit` + `PreCompact` hooks into `.claude/settings.local.json`
 *                    without overwriting existing user settings or hooks.
 *   - `cursor`:      Generates `.cursor/rules/resido.mdc` guiding Cursor to use `@resido/mcp`.
 */
export function runInitCommand(opts = {}) {
  const client = String(opts.client || "").trim().toLowerCase();
  const cwd = path.resolve(opts.cwd || process.cwd());
  const apply = Boolean(opts.apply);
  const customDb = opts.dbPath ? String(opts.dbPath) : "";

  if (client === "claude-code" || client === "claude") {
    const targetPath = path.join(cwd, ".claude", "settings.local.json");
    let existing = {};
    let existed = false;
    if (fs.existsSync(targetPath)) {
      existed = true;
      const raw = fs.readFileSync(targetPath, "utf8").trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Root value must be a JSON object");
          }
          existing = parsed;
        } catch (err) {
          throw new Error(`Refusing to overwrite malformed JSON at ${targetPath}: ${err.message}`);
        }
      }
    }

    const merged = structuredClone(existing);
    if (!merged.hooks || typeof merged.hooks !== "object" || Array.isArray(merged.hooks)) {
      merged.hooks = {};
    }

    const addedHooks = [];
    const ensureEventHook = (eventName, subcmd) => {
      const current = Array.isArray(merged.hooks[eventName]) ? merged.hooks[eventName] : [];
      if (!hasResidoHookEntry(current, subcmd)) {
        current.push({
          hooks: [
            {
              type: "command",
              command: buildHookCommand(subcmd, customDb),
            },
          ],
        });
        addedHooks.push(eventName);
      }
      merged.hooks[eventName] = current;
    };

    ensureEventHook("UserPromptSubmit", "user-prompt");
    ensureEventHook("PreCompact", "pre-compact");

    const preview = JSON.stringify(merged, null, 2) + "\n";
    const changed = addedHooks.length > 0 || !existed;
    if (apply && changed) {
      atomicWriteFile(targetPath, preview);
    }

    return {
      ok: true,
      client: "claude-code",
      mode: apply ? "apply" : "dry-run",
      targetPath,
      existed,
      changed,
      applied: Boolean(apply && changed),
      alreadyConfigured: addedHooks.length === 0 && existed,
      addedHooks,
      preview,
    };
  }

  if (client === "cursor") {
    const targetPath = path.join(cwd, ".cursor", "rules", "resido.mdc");
    const existed = fs.existsSync(targetPath);
    const prevContent = existed ? fs.readFileSync(targetPath, "utf8") : "";
    const changed = prevContent !== CURSOR_RULE_CONTENT;
    if (apply && changed) {
      atomicWriteFile(targetPath, CURSOR_RULE_CONTENT);
    }
    return {
      ok: true,
      client: "cursor",
      mode: apply ? "apply" : "dry-run",
      targetPath,
      existed,
      changed,
      applied: Boolean(apply && changed),
      alreadyConfigured: existed && !changed,
      preview: CURSOR_RULE_CONTENT,
    };
  }

  throw new Error(`Unsupported --client "${opts.client || ""}". Supported clients: claude-code, cursor`);
}
