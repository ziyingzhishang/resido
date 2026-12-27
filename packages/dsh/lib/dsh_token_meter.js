/**
 * @resido/dsh/lib/dsh_token_meter.js — DSH TokenMeterPort adapter.
 *
 * Implements `@resido/core`'s `TokenMeterPort` over official `ctx.tokenMeter`:
 *   - Uses `ctx.tokenMeter.measure(session)` as the authoritative gating/pressure input
 *     (instead of `contextPressure()`, which DSH documents as display-only and lagging post-compaction).
 *   - Uses `ctx.tokenMeter.estimateMessage(msg)` for `compaction/prune` `shadowedTokenCount`
 *     so DSH's O(1) `projectedTokens` fold stays exact.
 *   - Falls back cleanly to `contextPressure()` / null when unavailable, preserving zero-pressure
 *     network-failure protection.
 */

/**
 * Create a TokenMeterPort backed by DSH `ctx.tokenMeter` (or a legacy `pressureFn`).
 */
export function createDshTokenMeterPort({ tokenMeter = null, getTokenMeter = null, pressureFn = null } = {}) {
  const resolveTm = () => {
    const raw = typeof getTokenMeter === "function" ? getTokenMeter() : tokenMeter;
    return raw && typeof raw === "object" ? raw : null;
  };
  const fallbackPressureFn = typeof pressureFn === "function" ? pressureFn : null;

  const isAvailable = () => {
    const tm = resolveTm();
    return !!(
      (tm && (typeof tm.measure === "function" || typeof tm.contextPressure === "function"))
      || fallbackPressureFn
    );
  };

  const readContextWindowRaw = (session) => {
    const tm = resolveTm();
    if (tm && typeof tm.contextPressure === "function") {
      try {
        const cp = tm.contextPressure(session);
        if (cp && Number(cp.contextWindow) > 0) return Number(cp.contextWindow);
      } catch (_err) {
        void _err;
      }
    }
    if (fallbackPressureFn) {
      try {
        const fp = fallbackPressureFn(session);
        if (fp && Number(fp.contextWindow) > 0) return Number(fp.contextWindow);
      } catch (_err) {
        void _err;
      }
    }
    return null;
  };

  const resolveContextWindow = (session) => {
    const cw = readContextWindowRaw(session);
    return cw !== null ? { contextWindow: cw, source: "tokenMeter" } : null;
  };

  const measureSession = (session) => {
    if (!session) return null;
    const tm = resolveTm();
    if (tm && typeof tm.measure === "function") {
      try {
        const m = tm.measure(session);
        const cw = readContextWindowRaw(session);
        if (m && typeof m === "object") {
          const totalTokens = Number(m.totalTokens);
          const surfaceTokens = Number(m.surfaceTokens);
          const pressureTokens = (Number.isFinite(totalTokens) && totalTokens > 0)
            ? totalTokens
            : ((Number.isFinite(surfaceTokens) && surfaceTokens > 0) ? surfaceTokens : 0);
          return {
            pressureTokens,
            surfaceTokens: Number.isFinite(surfaceTokens) ? Math.max(0, surfaceTokens) : 0,
            surfaceDeltaTokens: Number.isFinite(Number(m.surfaceDeltaTokens)) ? Number(m.surfaceDeltaTokens) : 0,
            contextWindow: cw,
            nodes: Array.isArray(m.nodes) ? m.nodes : null,
            basis: pressureTokens > 0 ? "tokenMeter-measure" : "tokenMeter-zero",
          };
        }
      } catch (_err) {
        void _err;
      }
    }
    if (tm && typeof tm.contextPressure === "function") {
      try {
        const p = tm.contextPressure(session);
        if (p && typeof p === "object") {
          const pt = Number(p.pressureTokens);
          const cw = Number(p.contextWindow);
          if (pt > 0 || cw > 0) {
            return {
              pressureTokens: Number.isFinite(pt) && pt > 0 ? pt : 0,
              contextWindow: Number.isFinite(cw) && cw > 0 ? cw : null,
              surfaceTokens: 0,
              surfaceDeltaTokens: 0,
              nodes: null,
              basis: "tokenMeter",
            };
          }
        }
      } catch (_err) {
        void _err;
      }
    }
    if (fallbackPressureFn) {
      try {
        const p = fallbackPressureFn(session);
        if (p && typeof p === "object") {
          const pt = Number(p.pressureTokens);
          const cw = Number(p.contextWindow);
          if (pt > 0 || cw > 0) {
            return {
              pressureTokens: Number.isFinite(pt) && pt > 0 ? pt : 0,
              contextWindow: Number.isFinite(cw) && cw > 0 ? cw : null,
              surfaceTokens: Number.isFinite(Number(p.surfaceTokens)) ? Number(p.surfaceTokens) : 0,
              surfaceDeltaTokens: Number.isFinite(Number(p.surfaceDeltaTokens)) ? Number(p.surfaceDeltaTokens) : 0,
              nodes: Array.isArray(p.nodes) ? p.nodes : null,
              basis: typeof p.basis === "string" && p.basis ? p.basis : "tokenMeter",
            };
          }
        }
      } catch (_err) {
        void _err;
      }
    }
    return null;
  };

  const estimateEvent = (ev, session = null) => {
    if (!ev) return null;
    const tm = resolveTm();
    if (tm && typeof tm.estimateMessage === "function") {
      try {
        let msg = null;
        if (session && typeof session.deriveEventMessage === "function") {
          msg = session.deriveEventMessage(ev);
        }
        if (!msg && ev.data && ev.data.message && typeof ev.data.message === "object") {
          msg = ev.data.message;
        } else if (!msg && ev.data && typeof ev.data === "object") {
          msg = ev.data;
        }
        if (msg) {
          const val = Number(tm.estimateMessage(msg));
          if (Number.isFinite(val) && val > 0) return Math.round(val);
        }
      } catch (_err) {
        void _err;
      }
    }
    if (tm && typeof tm.measure === "function" && session && Number.isFinite(Number(ev.seq))) {
      try {
        const m = tm.measure(session);
        const nodes = m && Array.isArray(m.nodes) ? m.nodes : null;
        if (nodes) {
          const seqNum = Number(ev.seq);
          const hit = nodes.find((n) => n && Number(n.seq) === seqNum);
          if (hit) {
            const hTok = Number(hit.heuristicTokens);
            if (Number.isFinite(hTok) && hTok > 0) return Math.round(hTok);
            const rTok = Number(hit.tokens);
            if (Number.isFinite(rTok) && rTok > 0) return Math.round(rTok);
          }
        }
      } catch (_err) {
        void _err;
      }
    }
    return null;
  };

  return Object.freeze({
    isAvailable,
    resolveContextWindow,
    measureSession,
    estimateEvent,
  });
}

/** Adapt a TokenMeterPort to the legacy `pressureFn(session)` shape used across `@resido/dsh`. */
export function createCompatPressureFn(tokenMeterPort) {
  if (!tokenMeterPort || typeof tokenMeterPort.measureSession !== "function") return null;
  return (session) => {
    const m = tokenMeterPort.measureSession(session);
    if (!m) return {};
    return {
      pressureTokens: m.pressureTokens,
      contextWindow: m.contextWindow,
      surfaceTokens: m.surfaceTokens,
      surfaceDeltaTokens: m.surfaceDeltaTokens,
      nodes: m.nodes,
      basis: m.basis,
    };
  };
}

export default { createDshTokenMeterPort, createCompatPressureFn };
