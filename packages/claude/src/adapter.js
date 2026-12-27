/**
 * @resido/claude/adapter — HostAdapter implementation for Claude Code using `@resido/core/ports`.
 */
import fs from "node:fs";
import os from "node:os";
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

function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch (_err) {
    void _err;
    return false;
  }
}

function resolveExistingDbInDir(dir) {
  const residoDb = path.join(dir, "resido.db");
  if (fileExists(residoDb)) return residoDb;
  const legacyDb = path.join(dir, "ledger.db");
  if (fileExists(legacyDb)) return legacyDb;
  return residoDb;
}

/**
 * 5-level cross-host SQLite DB discovery for Claude Code:
 *   1. Explicit `opts.dbPath` or `env.RESIDO_DB` (`:memory:` preserved).
 *   2. Explicit `opts.dataRoot` or `env.RESIDO_DATA` / `env.RESIDO_DATA_ROOT`.
 *   3. Existing standalone default `<home>/.resido/data/resido.db`.
 *   4. Existing cross-host / legacy DBs in order (so live DSH DB wins over empty legacy file):
 *      - `<home>/.dsh/resido/data/resido.db`
 *      - `<home>/.dsh/contextledger/data/ledger.db`
 *      - `<home>/.resido/resido.db`
 *   5. Fallback `<home>/.resido/data/resido.db` (never created by read-only hooks).
 */
export function resolveClaudeDbPath(opts = {}) {
  const env = opts.env || process.env;
  if (opts.dbPath && String(opts.dbPath).trim()) {
    return opts.dbPath === ":memory:" ? ":memory:" : path.resolve(String(opts.dbPath));
  }
  if (env.RESIDO_DB && String(env.RESIDO_DB).trim()) {
    return env.RESIDO_DB === ":memory:" ? ":memory:" : path.resolve(String(env.RESIDO_DB));
  }
  const explicitDir = (opts.dataRoot && String(opts.dataRoot).trim())
    || (env.RESIDO_DATA && String(env.RESIDO_DATA).trim())
    || (env.RESIDO_DATA_ROOT && String(env.RESIDO_DATA_ROOT).trim())
    || "";
  if (explicitDir) {
    return resolveExistingDbInDir(path.resolve(explicitDir));
  }
  const home = opts.homeDir ? path.resolve(String(opts.homeDir)) : os.homedir();
  const standaloneDb = path.join(defaultDataRoot(home), "resido.db");
  if (fileExists(standaloneDb)) return standaloneDb;
  const crossHostCandidates = [
    path.join(home, ".dsh", "resido", "data", "resido.db"),
    path.join(home, ".dsh", "contextledger", "data", "ledger.db"),
    path.join(home, ".resido", "resido.db"),
  ];
  for (const candidate of crossHostCandidates) {
    if (fileExists(candidate)) return candidate;
  }
  return standaloneDb;
}

export function resolveClaudeDataRoot(opts = {}) {
  const env = opts.env || process.env;
  const explicitDir = (opts.dataRoot && String(opts.dataRoot).trim())
    || (env.RESIDO_DATA && String(env.RESIDO_DATA).trim())
    || (env.RESIDO_DATA_ROOT && String(env.RESIDO_DATA_ROOT).trim())
    || "";
  if (explicitDir) return path.resolve(explicitDir);
  const resolved = resolveClaudeDbPath(opts);
  return resolved === ":memory:" ? defaultDataRoot(opts.homeDir) : path.dirname(resolved);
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
