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

export const RESIDO_STORAGE_DOMAIN = "resido_runtime";
export const RESIDO_STORAGE_DOMAIN_VERSION = 1;

function createStateValueSchema() {
  return Object.freeze({
    parse(input) {
      if (input && typeof input === "object" && !Array.isArray(input) && Object.hasOwn(input, "value")) {
        return {
          value: input.value,
          updatedAt: Number.isFinite(Number(input.updatedAt)) ? Number(input.updatedAt) : Date.now(),
        };
      }
      return { value: input, updatedAt: Date.now() };
    },
  });
}

function unwrapStateRecord(rec) {
  if (rec === undefined) return undefined;
  if (rec && typeof rec === "object" && !Array.isArray(rec) && Object.hasOwn(rec, "value")) {
    return rec.value;
  }
  return rec;
}

function defuseThenable(val) {
  if (val && typeof val.then === "function") {
    if (typeof val.catch === "function") val.catch((_err) => { void _err; });
    else val.then(undefined, (_err) => { void _err; });
    return true;
  }
  return false;
}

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

function writeToUnit(unit, table, key, value) {
  try {
    let ret;
    if (table && typeof table.put === "function") {
      ret = table.put(key, { value, updatedAt: Date.now() });
    } else if (!unit) {
      return;
    } else if (typeof unit.set === "function") {
      ret = unit.set(key, value);
    } else if (typeof unit.putRecord === "function") {
      ret = unit.putRecord(key, value);
    } else if (typeof unit.put === "function") {
      ret = unit.put(key, value);
    } else if (typeof unit.setGlobal === "function" && key === "plugin_gate") {
      ret = unit.setGlobal({ plugin_gate: value });
    }
    defuseThenable(ret);
  } catch (_err) {
    void _err;
  }
}

function readFromUnit(unit, table, key) {
  try {
    if (table && typeof table.get === "function") {
      const v = table.get(key);
      if (defuseThenable(v)) return undefined;
      return unwrapStateRecord(v);
    }
    if (!unit) return undefined;
    if (typeof unit.get === "function") {
      const v = unit.get(key);
      if (defuseThenable(v)) return undefined;
      return v;
    }
    if (typeof unit.getRecord === "function") {
      const v = unit.getRecord(key);
      if (defuseThenable(v)) return undefined;
      return v;
    }
  } catch (_err) {
    void _err;
  }
  return undefined;
}

function deleteFromUnit(unit, table, key) {
  try {
    let ret;
    if (table && typeof table.delete === "function") {
      ret = table.delete(key);
    } else if (!unit) {
      return;
    } else if (typeof unit.delete === "function") {
      ret = unit.delete(key);
    } else if (typeof unit.deleteRecord === "function") {
      ret = unit.deleteRecord(key);
    }
    defuseThenable(ret);
  } catch (_err) {
    void _err;
  }
}

function hydrateFromTable(table, cache) {
  if (!table || typeof table.entries !== "function") return;
  try {
    const it = table.entries();
    if (!it || typeof it[Symbol.iterator] !== "function") return;
    for (const entry of it) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [k, rec] = entry;
      const key = String(k || "");
      if (!key || cache.has(key)) continue;
      const val = unwrapStateRecord(rec);
      if (val !== undefined) cache.set(key, val);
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
  let table = null;
  let nativeBacked = false;
  let closed = false;
  let injectDispose = null;

  const closeUnit = () => {
    const u = unit;
    unit = null;
    table = null;
    if (u && typeof u.close === "function") {
      try {
        defuseThenable(u.close());
      } catch (_err) {
        void _err;
      }
    }
  };

  const bindOpened = (opened) => {
    if (!opened || typeof opened !== "object") {
      unit = null;
      table = null;
      nativeBacked = false;
      return;
    }
    unit = opened;
    if (typeof opened.table === "function") {
      try {
        table = opened.table("state") || null;
      } catch (_err) {
        log(`host-state: storageDomain table("state") failed: ${String((_err && _err.message) || _err)}`);
        table = null;
      }
    } else {
      table = null;
    }
    nativeBacked = true;
    hydrateFromTable(table, cache);
    for (const [k, v] of cache.entries()) {
      writeToUnit(unit, table, k, v);
    }
  };

  const attachFacility = (fac) => {
    if (closed || unit || !fac || typeof fac.open !== "function") return;
    try {
      const opened = fac.open({
        name: RESIDO_STORAGE_DOMAIN,
        version: RESIDO_STORAGE_DOMAIN_VERSION,
        tables: {
          state: {
            valueSchema: createStateValueSchema(),
          },
        },
      });
      if (opened && typeof opened.then === "function") {
        nativeBacked = true;
        opened.then((u) => {
          if (closed) {
            if (u && typeof u.close === "function") {
              try {
                defuseThenable(u.close());
              } catch (_err) { void _err; }
            }
            return;
          }
          bindOpened(u);
          if (nativeBacked) {
            log(`host-state: attached storageDomain=${RESIDO_STORAGE_DOMAIN} (table=${table ? "state" : "legacy"})`);
          }
        }).catch((err) => {
          unit = null;
          table = null;
          nativeBacked = false;
          log(`host-state: storageDomain open failed: ${String((err && err.message) || err)}`);
        });
      } else if (opened && typeof opened === "object") {
        bindOpened(opened);
        if (nativeBacked) {
          log(`host-state: attached storageDomain=${RESIDO_STORAGE_DOMAIN} (table=${table ? "state" : "legacy"})`);
        }
      }
    } catch (err) {
      unit = null;
      table = null;
      nativeBacked = false;
      log(`host-state: storageDomain open failed: ${String((err && err.message) || err)}`);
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
      if (unit || table) {
        const uv = readFromUnit(unit, table, k);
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
      if (unit || table) writeToUnit(unit, table, k, value);
      writeMirrorFile(root, k, value);
    },
    delete(key) {
      const k = String(key || "");
      if (!k) return;
      cache.delete(k);
      if (unit || table) deleteFromUnit(unit, table, k);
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
