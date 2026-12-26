/**
 * Read-only legacy DSH data-root discovery probe for @resido/mcp.
 * Ensures existing DSH users keep zero-migration DB sharing without adding DSH coupling
 * to @resido/core/paths (never creates ~/.dsh on standalone hosts).
 */
import os from "node:os";
import path from "node:path";
import { registerDataRootProbe } from "@resido/core/paths";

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
