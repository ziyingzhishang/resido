/**
 * @resido/dsh/lib/mustkeep.js — DSH MustKeep facade.
 * Delegates to any registered core provider first, otherwise falls back to the DSH
 * `superagent-mode` + `session_projcache` reader (`./dsh_mustkeep_provider.js`).
 */
import {
  MUSTKEEP_HEADER,
  PEER_MUSTKEEP_HEADER,
  setDefaultMustKeepProvider,
  getDefaultMustKeepProvider,
  createMustKeepResolver,
} from "@resido/core/mustkeep";
import {
  resolveSuperagentDir,
  resolveSessionCwdFromProjCache,
  readDshMustKeep,
  readDshRecentSettledTasks,
  clearMustKeepCache,
  createDshMustKeepProvider,
} from "./dsh_mustkeep_provider.js";

export {
  MUSTKEEP_HEADER,
  PEER_MUSTKEEP_HEADER,
  setDefaultMustKeepProvider,
  getDefaultMustKeepProvider,
  createMustKeepResolver,
  resolveSuperagentDir,
  resolveSessionCwdFromProjCache,
  clearMustKeepCache,
  createDshMustKeepProvider,
};

let _reentrant = false;

export function readMustKeep(opts = {}) {
  const provider = (opts && opts.provider && typeof opts.provider.readMustKeep === "function")
    ? opts.provider
    : (!opts || !opts.dir ? getDefaultMustKeepProvider() : null);
  if (provider && !(opts && opts._skipProvider) && !_reentrant) {
    _reentrant = true;
    try {
      return provider.readMustKeep({ ...opts, _skipProvider: true });
    } finally {
      _reentrant = false;
    }
  }
  return readDshMustKeep(opts);
}

export function readRecentSettledTasks(opts = {}) {
  const explicitProvider = (opts && opts.provider && typeof opts.provider === "object") ? opts.provider : null;
  const provider = explicitProvider || (!opts || !opts.dir ? getDefaultMustKeepProvider() : null);
  if (provider && !(opts && opts._skipProvider) && !_reentrant) {
    if (typeof provider.readRecentSettledTasks !== "function") {
      return { lines: [], text: "" };
    }
    _reentrant = true;
    try {
      return provider.readRecentSettledTasks({ ...opts, _skipProvider: true });
    } finally {
      _reentrant = false;
    }
  }
  return readDshRecentSettledTasks(opts);
}

export default {
  MUSTKEEP_HEADER,
  PEER_MUSTKEEP_HEADER,
  setDefaultMustKeepProvider,
  getDefaultMustKeepProvider,
  createMustKeepResolver,
  resolveSuperagentDir,
  resolveSessionCwdFromProjCache,
  readMustKeep,
  readRecentSettledTasks,
  clearMustKeepCache,
  createDshMustKeepProvider,
};
