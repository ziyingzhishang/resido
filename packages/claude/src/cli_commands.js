/**
 * @resido/claude/cli-commands — Ergonomic CLI subcommands (`pin`, `forget`, `handoff`, `statusline`)
 * for Claude Code users & statusLine integration.
 *
 * Cold-start contract: `handoff` and `statusline` are strictly read-only and never create a DB.
 */
import { renderWorkingSet } from "@resido/core/workset";
import { readClaudeMdRules } from "./authority.js";

function joinArgs(opts) {
  if (Array.isArray(opts && opts.args) && opts.args.length) {
    return opts.args.join(" ").trim();
  }
  return String((opts && opts.text) || "").trim();
}

/** `pin [project] <rule>` — Lock a Tier-0a user constraint into SQLite. */
export function handleClaudePin(opts, deps) {
  const { resolveContextMeta, openReadWrite } = deps;
  const { dbPath, projectKey, sessionId } = resolveContextMeta(opts, {});
  const raw = joinArgs(opts);
  if (!raw) {
    return { ok: false, text: "Usage: resido-claude-hook pin [project] <rule>" };
  }
  const isProject = Boolean(opts && opts.projectScope) || /^project\s+/i.test(raw);
  const rule = raw.replace(/^project\s+/i, "").trim();
  if (!rule) {
    return { ok: false, text: "Usage: resido-claude-hook pin [project] <rule>" };
  }
  const scope = isProject ? "project" : "session";
  const store = openReadWrite(dbPath);
  try {
    const rec = store.createMemory({
      sessionId: scope === "project" ? "project" : sessionId,
      scope,
      projectKey,
      slot: "constraint",
      content: rule,
      userLocked: true,
      origin: "user",
    });
    return {
      ok: true,
      memory: rec,
      text: `Pinned (${rec.scope}, id=${rec.id}): ${rec.content}`,
    };
  } finally {
    try { store.close(); } catch (_err) { void _err; }
  }
}

/** `forget <id|keyword>` — Archive an active memory by exact ID or keyword substring. */
export function handleClaudeForget(opts, deps) {
  const { resolveContextMeta, openReadOnlyIfExists, openReadWrite } = deps;
  const { dbPath, projectKey, sessionId } = resolveContextMeta(opts, {});
  const query = joinArgs(opts);
  if (!query) {
    return { ok: false, text: "Usage: resido-claude-hook forget <id|keyword>" };
  }
  const ro = openReadOnlyIfExists(dbPath);
  if (!ro) {
    return { ok: false, text: `No Resido database found at ${dbPath}` };
  }
  let target = null;
  try {
    target = typeof ro.getMemory === "function" ? ro.getMemory(query) : null;
    if (target && target.status !== "active") target = null;
    if (!target) {
      const qLow = query.toLowerCase();
      const list = ro.listMemories({ sessionId, projectKey, includeShared: true, status: "active", limit: 120 });
      target = list.find((m) => m && String(m.content || "").toLowerCase().includes(qLow)) || null;
    }
  } finally {
    try { ro.close(); } catch (_err) { void _err; }
  }
  if (!target) {
    return { ok: false, text: `No active memory matched: ${query}` };
  }
  const store = openReadWrite(dbPath);
  try {
    const updated = store.updateMemory(target.id, { status: "archived", userLocked: false, recordLog: true });
    return {
      ok: true,
      memory: updated,
      text: `Archived (id=${target.id}): ${String(target.content || "").slice(0, 80)}`,
    };
  } finally {
    try { store.close(); } catch (_err) { void _err; }
  }
}

/** `handoff` — Read-only compact Markdown handoff briefing. */
export function handleClaudeHandoff(opts, deps) {
  const { resolveContextMeta, openReadOnlyIfExists } = deps;
  const { dbPath, projectKey, sessionId, cwd, homeDir } = resolveContextMeta(opts, {});
  const mk = readClaudeMdRules({ cwd, homeDir });
  const store = openReadOnlyIfExists(dbPath);
  if (!store && mk.status !== "ok") {
    return { ok: true, dbExists: false, text: "(no active Resido working set)" };
  }
  try {
    const mems = store
      ? store.listMemories({ sessionId, projectKey, includeShared: true, status: "active", limit: 60 })
      : [];
    const ws = renderWorkingSet({
      mustKeep: mk.status === "ok" ? mk : undefined,
      memories: mems,
      maxTokens: 900,
    });
    const body = (ws && ws.text) ? ws.text.trim() : "(no active constraints or decisions)";
    return {
      ok: true,
      dbExists: Boolean(store),
      text: `### Resido Handoff (session=${sessionId})\n\n${body}`,
    };
  } finally {
    if (store) {
      try { store.close(); } catch (_err) { void _err; }
    }
  }
}

/** `statusline` — Ultra-compact single-line read-only status (silent empty output if no DB). */
export function handleClaudeStatusline(opts, deps) {
  const { resolveContextMeta, openReadOnlyIfExists } = deps;
  const { dbPath, projectKey, sessionId } = resolveContextMeta(opts, {});
  const store = openReadOnlyIfExists(dbPath);
  if (!store) {
    return { ok: true, dbExists: false, text: "" };
  }
  try {
    const mems = store.listMemories({ sessionId, projectKey, includeShared: true, status: "active", limit: 200 });
    const locked = mems.filter((m) => m.userLocked).length;
    const stats = typeof store.stats === "function" ? store.stats() : {};
    const sv = stats.schemaVersion || 13;
    return {
      ok: true,
      dbExists: true,
      activeCount: mems.length,
      lockedCount: locked,
      schemaVersion: sv,
      text: `Resido: ${locked} locked · ${mems.length} mem · v${sv}`,
    };
  } finally {
    try { store.close(); } catch (_err) { void _err; }
  }
}

export default {
  handleClaudePin,
  handleClaudeForget,
  handleClaudeHandoff,
  handleClaudeStatusline,
};
