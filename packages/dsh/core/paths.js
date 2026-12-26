/**
 * @resido/dsh/core/paths.js — DSH host path adapter & zero-migration data-root probe.
 * Re-exports `@resido/core/paths` and registers DSH discovery (`$DSH_HOME/resido/data` & legacy).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerDataRootProbe } from "@resido/core/paths";

export * from "@resido/core/paths";

/** Resolve the DSH host home directory, honoring `$DSH_HOME` isolation before `~/.dsh`. */
export function resolveDshHome(env = process.env, homeDir = os.homedir()) {
  const fromEnv = env && env.DSH_HOME && String(env.DSH_HOME).trim();
  if (fromEnv) return path.resolve(fromEnv);
  const home = String(homeDir ?? "").trim() || os.homedir();
  return path.join(home, ".dsh");
}

/** Create the DSH 4-tier data-root probe (preserves existing `~/.dsh/resido/data` & legacy `ledger.db`). */
export function createDshDataRootProbe() {
  return (homeDir, env) => {
    const home = String(homeDir ?? "").trim() || os.homedir();
    const dshDir = (homeDir !== undefined && homeDir !== os.homedir())
      ? path.join(home, ".dsh")
      : resolveDshHome(env, home);
    const dshResidoRoot = path.join(dshDir, "resido", "data");
    const dshLegacyRoot = path.join(dshDir, "contextledger", "data");
    let hasDshDir = false;
    try { hasDshDir = fs.existsSync(dshDir); } catch (_err) { void _err; }
    return {
      cacheKey: `dsh:${dshDir}`,
      dbFiles: [
        { dir: dshResidoRoot, dbFile: "resido.db" },
        { dir: dshLegacyRoot, dbFile: "ledger.db" },
      ],
      dirs: [dshResidoRoot, dshLegacyRoot],
      fallbackDir: hasDshDir ? dshResidoRoot : null,
    };
  };
}

registerDataRootProbe(createDshDataRootProbe());
