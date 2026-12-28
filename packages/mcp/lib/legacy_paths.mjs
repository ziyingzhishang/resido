/**
 * Read-only legacy DSH data-root discovery probe & unified 5-level DB path resolver for @resido/mcp.
 * Ensures existing DSH users keep zero-migration DB sharing without adding DSH coupling
 * to @resido/core/paths (never creates ~/.dsh on standalone hosts).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultDataRoot, registerDataRootProbe } from "@resido/core/paths";

registerDataRootProbe((homeDir, env) => {
  const home = String(homeDir ?? "").trim() || os.homedir();
  const dshDir = (env && env.DSH_HOME && String(env.DSH_HOME).trim())
    ? path.resolve(String(env.DSH_HOME).trim())
    : path.join(home, ".dsh");
  const dshResidoRoot = path.join(dshDir, "resido", "data");
  const dshLegacyRoot = path.join(dshDir, "contextledger", "data");
  return {
    cacheKey: `mcp-legacy:${dshDir}`,
    dbFiles: [
      { dir: dshResidoRoot, dbFile: "resido.db" },
      { dir: dshLegacyRoot, dbFile: "ledger.db" },
    ],
    dirs: [dshResidoRoot, dshLegacyRoot],
    fallbackDir: null,
  };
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
 * 5-level cross-host SQLite DB discovery matching `@resido/claude`:
 *   1. Explicit `opts.dbPath` or `env.RESIDO_DB` (`:memory:` preserved).
 *   2. Explicit `opts.dataRoot` or `env.RESIDO_DATA` / `env.RESIDO_DATA_ROOT`.
 *   3. Existing standalone default `<home>/.resido/data/resido.db`.
 *   4. Existing cross-host / legacy DBs (live DSH DB wins over stale `~/.resido/resido.db`):
 *      - `<dshDir>/resido/data/resido.db`
 *      - `<dshDir>/contextledger/data/ledger.db`
 *      - `<home>/.resido/resido.db`
 *   5. Fallback `<home>/.resido/data/resido.db`.
 */
export function resolveMcpDbPath(opts = {}) {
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
  const dshDir = (env.DSH_HOME && String(env.DSH_HOME).trim())
    ? path.resolve(String(env.DSH_HOME).trim())
    : path.join(home, ".dsh");
  const standaloneDb = path.join(home, ".resido", "data", "resido.db");
  if (fileExists(standaloneDb)) return standaloneDb;
  const crossHostCandidates = [
    path.join(dshDir, "resido", "data", "resido.db"),
    path.join(dshDir, "contextledger", "data", "ledger.db"),
    path.join(home, ".resido", "resido.db"),
  ];
  for (const candidate of crossHostCandidates) {
    if (fileExists(candidate)) return candidate;
  }
  return path.join(defaultDataRoot(home, env), "resido.db");
}
