/**
 * @resido/core/paths — Host-agnostic data-root resolver (zero DSH/Claude coupling).
 *
 * Priority:
 *   1. $RESIDO_DATA or $CL_DATA environment variable
 *   2. <bridgeDir>/.data-root pointer file (when present)
 *   3. <bridgeDir>/data (only when bridgeDir exists on disk)
 *   4. Default standalone root: ~/.resido/data (with optional host-registered legacy probes)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const _HERE = path.dirname(fileURLToPath(import.meta.url));
const _dataRootProbes = new Set();
const _dataRootCache = new Map();
const DATA_ROOT_CACHE_TTL_MS = 2000;
const DATA_ROOT_CACHE_MAX = 64;

/** Clear the bounded resolveDataRoot cache. */
export function clearDataRootCache() {
  _dataRootCache.clear();
}

/**
 * Register a host-specific data-root discovery probe.
 * Probe signature: `(homeDir, env) => ({ dbFiles?: Array<{ dir, dbFile }>, dirs?: string[], fallbackDir?: string | null, cacheKey?: string }) | null`
 * Returns a disposer function that removes the probe and clears the path cache.
 */
export function registerDataRootProbe(probeFn) {
  if (typeof probeFn !== "function") {
    throw new TypeError("registerDataRootProbe expects a function");
  }
  _dataRootProbes.add(probeFn);
  _dataRootCache.clear();
  return () => {
    _dataRootProbes.delete(probeFn);
    _dataRootCache.clear();
  };
}

/**
 * Resolve the default user data root (DB-file priority, standalone-first `~/.resido/data`).
 * Host adapters may register optional probes via `registerDataRootProbe` for zero-migration discovery.
 */
export function defaultDataRoot(homeDir = os.homedir(), env = process.env) {
  const home = String(homeDir ?? "").trim() || os.homedir();
  const standaloneRoot = path.join(home, ".resido", "data");
  const dbFiles = [];
  const dirRoots = [];
  let fallbackDir = null;

  for (const probe of _dataRootProbes) {
    try {
      const res = probe(home, env);
      if (!res || typeof res !== "object") continue;
      if (Array.isArray(res.dbFiles)) {
        for (const item of res.dbFiles) {
          if (item && item.dir && item.dbFile) dbFiles.push(item);
        }
      }
      if (Array.isArray(res.dirs)) {
        for (const d of res.dirs) {
          if (d) dirRoots.push(String(d));
        }
      }
      if (!fallbackDir && typeof res.fallbackDir === "string" && res.fallbackDir.trim()) {
        fallbackDir = res.fallbackDir;
      }
    } catch (_err) {
      void _err;
    }
  }

  try {
    // 1) Prefer real SQLite database files so empty dirs never shadow existing user data
    if (fs.existsSync(path.join(standaloneRoot, "resido.db"))) return standaloneRoot;
    for (const item of dbFiles) {
      if (fs.existsSync(path.join(item.dir, item.dbFile))) return item.dir;
    }
    // 2) Fall back to existing directories
    if (fs.existsSync(standaloneRoot)) return standaloneRoot;
    for (const d of dirRoots) {
      if (fs.existsSync(d)) return d;
    }
    // 3) Host-provided default for fresh host installs (e.g., ~/.dsh exists)
    if (fallbackDir) return fallbackDir;
  } catch (_err) {
    void _err;
  }
  return standaloneRoot;
}

/** Default bridgeDir derivation from $RESIDO_BRIDGE_DIR / $CL_BRIDGE_DIR or relative package fallback. */
export function defaultBridgeDir(env = process.env) {
  if (env && (env.RESIDO_BRIDGE_DIR || env.CL_BRIDGE_DIR)) {
    return path.resolve(String(env.RESIDO_BRIDGE_DIR || env.CL_BRIDGE_DIR));
  }
  return path.resolve(_HERE, "..", "..", "..", "contextledger-bridge");
}

function canonical(p) {
  try { return fs.realpathSync(p); } catch (_err) { void _err; }
  const parent = path.dirname(p);
  if (parent === p) return p;
  return path.join(canonical(parent), path.basename(p));
}

function buildProbeCacheKey(env) {
  const parts = [];
  for (const probe of _dataRootProbes) {
    try {
      const res = probe(os.homedir(), env);
      if (res && typeof res.cacheKey === "string") parts.push(res.cacheKey);
    } catch (_err) {
      void _err;
    }
  }
  return parts.join("|");
}

/** Resolve the absolute data root with a 2s bounded cache to avoid hot-path stat storms. */
export function resolveDataRoot(bridgeDir, env = process.env) {
  const fromEnv = env && (env.RESIDO_DATA || env.CL_DATA);
  const probeKey = buildProbeCacheKey(env);
  const cacheKey = `${bridgeDir || ""}\0${fromEnv || ""}\0${probeKey}`;
  const nowMs = Date.now();
  const cached = _dataRootCache.get(cacheKey);
  if (cached && (nowMs - cached.ts) < DATA_ROOT_CACHE_TTL_MS) {
    return cached.val;
  }
  let resolved;
  if (fromEnv) {
    resolved = canonical(path.resolve(String(fromEnv)));
  } else {
    if (bridgeDir) {
      try {
        const ptr = path.join(bridgeDir, ".data-root");
        if (fs.existsSync(ptr)) {
          const raw = fs.readFileSync(ptr, "utf8").trim();
          if (raw) resolved = canonical(path.resolve(path.isAbsolute(raw) ? raw : path.join(bridgeDir, raw)));
        }
      } catch (_err) {
        void _err;
      }
      if (!resolved) {
        try {
          if (fs.existsSync(bridgeDir)) {
            resolved = canonical(path.join(bridgeDir, "data"));
          }
        } catch (_err) {
          void _err;
        }
      }
    }
    if (!resolved) resolved = canonical(defaultDataRoot(os.homedir(), env));
  }
  if (_dataRootCache.size >= DATA_ROOT_CACHE_MAX && !_dataRootCache.has(cacheKey)) {
    const oldest = _dataRootCache.keys().next().value;
    if (oldest !== undefined) _dataRootCache.delete(oldest);
  }
  _dataRootCache.set(cacheKey, { ts: nowMs, val: resolved });
  return resolved;
}

/** Join paths under the resolved data root. */
export function dataPath(bridgeDir, ...parts) {
  return path.join(resolveDataRoot(bridgeDir), ...parts);
}

/** Audit log path: <bridgeDir>/audit.jsonl when bridgeDir exists, otherwise <dataRoot>/audit.jsonl. */
export function auditLogPath(bridgeDir, env = process.env) {
  if (bridgeDir) {
    try {
      if (fs.existsSync(bridgeDir)) return path.join(bridgeDir, "audit.jsonl");
    } catch (_err) {
      void _err;
    }
  }
  return path.join(resolveDataRoot(bridgeDir, env), "audit.jsonl");
}
