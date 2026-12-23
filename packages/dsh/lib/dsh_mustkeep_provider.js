/**
 * DSH MustKeepProvider adapter — encapsulates DSH superagent-mode + session_projcache
 * coupling inside @resido/dsh instead of @resido/core.
 */
import {
  readMustKeep as coreReadMustKeep,
  readRecentSettledTasks as coreReadRecentSettledTasks,
  resolveSessionCwdFromProjCache,
  resolveSuperagentDir,
} from "@resido/core/mustkeep";

export function createDshMustKeepProvider({ superagentDir, projCacheDir, resolveSessionCwd } = {}) {
  const baseDir = superagentDir || resolveSuperagentDir();
  return {
    readMustKeep(opts = {}) {
      return coreReadMustKeep({
        ...opts,
        dir: opts.dir || baseDir,
        projCacheDir: opts.projCacheDir || projCacheDir,
        resolveSessionCwd: opts.resolveSessionCwd || resolveSessionCwd,
        _skipProvider: true,
      });
    },
    readRecentSettledTasks(opts = {}) {
      return coreReadRecentSettledTasks({
        ...opts,
        dir: opts.dir || baseDir,
        _skipProvider: true,
      });
    },
    resolveSessionCwd(sessionId, opts = {}) {
      if (typeof resolveSessionCwd === "function") {
        try {
          const hit = resolveSessionCwd(sessionId);
          if (hit) return String(hit);
        } catch { /* fallback to projCache */ }
      }
      return resolveSessionCwdFromProjCache(sessionId, { projCacheDir: opts.projCacheDir || projCacheDir });
    },
  };
}

export default { createDshMustKeepProvider };
