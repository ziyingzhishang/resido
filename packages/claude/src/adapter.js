/**
 * @resido/claude/adapter — HostAdapter implementation for Claude Code using `@resido/core/ports`.
 */
import path from "node:path";
import { defaultDataRoot } from "@resido/core/paths";
import { createHostAdapter, validateHostAdapter } from "@resido/core/ports";
import { createMemoryStorePort } from "@resido/core/store";
import { createClaudeAuthoritySourcePort } from "./authority.js";

/** Honest capability flags for Claude Code (no DSH-specific surface mutation hooks). */
export const CLAUDE_HOST_CAPABILITIES = Object.freeze({
  surfaceReplace: false,
  intraTurnPrune: false,
  imageOffload: false,
  liveSystemContext: true,
  pushRecall: true,
  subagentLifecycle: true,
  overflowRecovery: false,
  nativeCommands: true,
  nativeProjections: false,
});

export function resolveClaudeDataRoot(opts = {}) {
  const env = opts.env || process.env;
  if (opts.dataRoot && String(opts.dataRoot).trim()) {
    return path.resolve(String(opts.dataRoot));
  }
  if (env.RESIDO_DATA && String(env.RESIDO_DATA).trim()) {
    return path.resolve(String(env.RESIDO_DATA));
  }
  if (opts.dbPath && String(opts.dbPath).trim() && opts.dbPath !== ":memory:") {
    return path.dirname(path.resolve(String(opts.dbPath)));
  }
  if (env.RESIDO_DB && String(env.RESIDO_DB).trim() && env.RESIDO_DB !== ":memory:") {
    return path.dirname(path.resolve(String(env.RESIDO_DB)));
  }
  return defaultDataRoot(opts.homeDir);
}

export function resolveClaudeDbPath(opts = {}) {
  const env = opts.env || process.env;
  if (opts.dbPath && String(opts.dbPath).trim()) {
    return opts.dbPath === ":memory:" ? ":memory:" : path.resolve(String(opts.dbPath));
  }
  if (env.RESIDO_DB && String(env.RESIDO_DB).trim()) {
    return env.RESIDO_DB === ":memory:" ? ":memory:" : path.resolve(String(env.RESIDO_DB));
  }
  return path.join(resolveClaudeDataRoot(opts), "resido.db");
}

/**
 * Build and validate a frozen `ResidoHostAdapter` for Claude Code.
 */
export function createClaudeHostAdapter(opts = {}) {
  const adapter = createHostAdapter({
    host: "claude-code",
    capabilities: CLAUDE_HOST_CAPABILITIES,
    storagePath: {
      resolveDataRoot: () => resolveClaudeDataRoot(opts),
      resolveDbPath: () => resolveClaudeDbPath(opts),
    },
    sessionContext: {
      getSessionId: (sessionOrId) => {
        if (!sessionOrId) return "";
        if (typeof sessionOrId === "string") return sessionOrId.trim();
        return String(sessionOrId.session_id || sessionOrId.sessionId || sessionOrId.id || "").trim();
      },
      getCwd: (sessionOrId) => {
        if (sessionOrId && typeof sessionOrId === "object") {
          return String(sessionOrId.cwd || (sessionOrId.header && sessionOrId.header.cwd) || "");
        }
        return String(opts.cwd || "");
      },
    },
    authoritySource: createClaudeAuthoritySourcePort(opts),
    memoryStore: opts.store ? createMemoryStorePort(opts.store) : null,
  });
  validateHostAdapter(adapter);
  return adapter;
}

export default {
  CLAUDE_HOST_CAPABILITIES,
  resolveClaudeDataRoot,
  resolveClaudeDbPath,
  createClaudeHostAdapter,
};
