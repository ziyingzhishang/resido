/**
 * @resido/dsh/lib/dsh_host_state.js — Official `ctx.storageDomain` adapter for lightweight host state.
 *
 * Implements the approved Storage Dichotomy:
 *   - Core relational memory DB (`memories`, `memories_fts`, `checkpoints`, ...) stays in
 *     `@resido/core`'s `node:sqlite` (overridable via `MemoryStorePort`).
 *   - Lightweight DSH runtime state (`plugin_gate`, `distill_status`, `runtime_meta`) maps to
 *     official `ctx.storageDomain` (or `ctx.storage.domain`) through `HostStatePort`, mirroring
 *     `plugin_gate` to disk for cross-process `@resido/mcp` reads and legacy test compatibility.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveDataRoot } from "../core/paths.js";

export const RESIDO_STORAGE_DOMAIN = "resido-runtime";
export const RESIDO_STORAGE_DOMAIN_VERSION = 1;

function resolveDomainFacility(ctx, explicit) {
  if (explicit) return explicit;
  if (!ctx) return null;
  try {
    if (ctx.storageDomain) return ctx.storageDomain;
    if (ctx.storage && ctx.storage.domain) return ctx.storage.domain;
    if (typeof ctx.get === "function") {
      const sd = ctx.get("storageDomain");
      if (sd) return sd;
      const st = ctx.get("storage");
      if (st && st.domain) return st.domain;
    }
  } catch (_err) {
    void _err;
  }
  return null;
}

function mirrorFilePath(root, key) {
  if (key === "plugin_gate") return path.join(root, "plugin_gate");
  if (key === "distill_status") return path.join(root, "distill_status.json");
  return null;
}

function readMirrorFile(root, key) {
  const fp = mirrorFilePath(root, key);
  if (!fp) return undefined;
  try {
    if (!fs.existsSync(fp)) return undefined;
    const raw = fs.readFileSync(fp, "utf8");
    if (key === "plugin_gate") return raw.trim();
    return JSON.parse(raw);
  } catch (_err) {
    void _err;
    return undefined;
  }
}

function writeMirrorFile(root, key, value) {
  const fp = mirrorFilePath(root, key);
  if (!fp) return;
  try {
    fs.mkdirSync(root, { recursive: true });
    if (key === "plugin_gate") {
      fs.writeFileSync(fp, String(value ?? "off").trim() + "\n", "utf8");
    } else {
      fs.writeFileSync(fp, JSON.stringify(value ?? null, null, 2), "utf8");
    }
  } catch (_err) {
    void _err;
  }
}

function writeToUnit(unit, key, value) {
  if (!unit) return;
  try {
    let ret;
    if (typeof unit.set === "function") {
      ret = unit.set(key, value);
    } else if (typeof unit.putRecord === "function") {
      ret = unit.putRecord(key, value);
    } else if (typeof unit.put === "function") {
      ret = unit.put(key, value);
    } else if (typeof unit.setGlobal === "function" && key === "plugin_gate") {
      ret = unit.setGlobal({ plugin_gate: value });
    }
    if (ret && typeof ret.catch === "function") {
      ret.catch((_err) => { void _err; });
    }
  } catch (_err) {
    void _err;
  }
}

function readFromUnit(unit, key) {
  if (!unit) return undefined;
  try {
    if (typeof unit.get === "function") {
      const v = unit.get(key);
      if (v && typeof v.then === "function") {
        if (typeof v.catch === "function") v.catch((_err) => { void _err; });
        else v.then(undefined, (_err) => { void _err; });
        return undefined;
      }
      return v;
    }
    if (typeof unit.getRecord === "function") {
      const v = unit.getRecord(key);
      if (v && typeof v.then === "function") {
        if (typeof v.catch === "function") v.catch((_err) => { void _err; });
        else v.then(undefined, (_err) => { void _err; });
        return undefined;
      }
      return v;
    }
  } catch (_err) {
    void _err;
  }
  return undefined;
}

function deleteFromUnit(unit, key) {
  if (!unit) return;
  try {
    let ret;
    if (typeof unit.delete === "function") {
      ret = unit.delete(key);
    } else if (typeof unit.deleteRecord === "function") {
      ret = unit.deleteRecord(key);
    }
    if (ret && typeof ret.catch === "function") {
      ret.catch((_err) => { void _err; });
    }
  } catch (_err) {
    void _err;
  }
}

/**
 * Create a `HostStatePort` backed by DSH `ctx.storageDomain` with local file mirror fallback.
 */
export function createDshHostStatePort({
  ctx = null,
  storageDomain = null,
  bridgeDir = null,
  dataRoot = null,
  log = () => {},
} = {}) {
  const root = dataRoot ? path.resolve(String(dataRoot)) : resolveDataRoot(bridgeDir);
  const facility = resolveDomainFacility(ctx, storageDomain);
  const cache = new Map();
  let unit = null;
  let nativeBacked = false;
  let closed = false;
  let injectDispose = null;

  const closeUnit = () => {
    const u = unit;
    unit = null;
    if (u && typeof u.close === "function") {
      try {
        const ret = u.close();
        if (ret && typeof ret.catch === "function") ret.catch((_err) => { void _err; });
      } catch (_err) {
        void _err;
      }
    }
  };

  const attachFacility = (fac) => {
    if (closed || unit || !fac || typeof fac.open !== "function") return;
    try {
      const opened = fac.open({
        name: RESIDO_STORAGE_DOMAIN,
        version: RESIDO_STORAGE_DOMAIN_VERSION,
        layout: "single",
      });
      if (opened && typeof opened.then === "function") {
        nativeBacked = true;
        opened.then((u) => {
          if (closed) {
            if (u && typeof u.close === "function") {
              try {
                const ret = u.close();
                if (ret && typeof ret.catch === "function") ret.catch((_err) => { void _err; });
              } catch (_err) { void _err; }
            }
            return;
          }
          unit = u || null;
          for (const [k, v] of cache.entries()) {
            writeToUnit(unit, k, v);
          }
        }).catch((_err) => {
          void _err;
          nativeBacked = false;
        });
      } else if (opened && typeof opened === "object") {
        unit = opened;
        nativeBacked = true;
        for (const [k, v] of cache.entries()) {
          writeToUnit(unit, k, v);
        }
      }
      if (nativeBacked) {
        log(`host-state: attached storageDomain=${RESIDO_STORAGE_DOMAIN}`);
      }
    } catch (_err) {
      void _err;
      unit = null;
      nativeBacked = false;
    }
  };

  if (facility && typeof facility.open === "function") {
    attachFacility(facility);
  } else if (ctx && typeof ctx.inject === "function") {
    try {
      injectDispose = ctx.inject(["storageDomain"], (scope) => {
        attachFacility(scope && scope.storageDomain);
        return () => { closeUnit(); };
      });
    } catch (_err) {
      void _err;
      injectDispose = null;
    }
  }

  return Object.freeze({
    isNativeBacked: () => nativeBacked,
    get(key) {
      const k = String(key || "");
      if (!k) return undefined;
      if (unit) {
        const uv = readFromUnit(unit, k);
        if (uv !== undefined) {
          cache.set(k, uv);
          return uv;
        }
      }
      if (cache.has(k)) return cache.get(k);
      const fv = readMirrorFile(root, k);
      if (fv !== undefined) {
        cache.set(k, fv);
        return fv;
      }
      return undefined;
    },
    set(key, value) {
      const k = String(key || "");
      if (!k) return;
      cache.set(k, value);
      if (unit) writeToUnit(unit, k, value);
      writeMirrorFile(root, k, value);
    },
    delete(key) {
      const k = String(key || "");
      if (!k) return;
      cache.delete(k);
      if (unit) deleteFromUnit(unit, k);
      const fp = mirrorFilePath(root, k);
      if (fp) {
        try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (_err) { void _err; }
      }
    },
    flush() {
      if (unit && typeof unit.flush === "function") {
        try {
          const ret = unit.flush();
          if (ret && typeof ret.catch === "function") ret.catch((_err) => { void _err; });
        } catch (_err) {
          void _err;
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        if (typeof injectDispose === "function") injectDispose();
        else if (injectDispose && typeof injectDispose.dispose === "function") injectDispose.dispose();
      } catch (_err) {
        void _err;
      }
      injectDispose = null;
      closeUnit();
    },
  });
}

export default {
  RESIDO_STORAGE_DOMAIN,
  RESIDO_STORAGE_DOMAIN_VERSION,
  createDshHostStatePort,
};
