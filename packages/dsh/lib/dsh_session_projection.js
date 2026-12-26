/**
 * @resido/dsh/lib/dsh_session_projection.js — Official `ctx.sessionProjections` pure sync projection.
 *
 * Follows DSH `ProjectionDefinition<K, S>`:
 *   - Pure synchronous `init(header, inheritedEventCount)` + `apply(state, event)`;
 *   - Plain JSON state for persisted projection cache compatibility;
 *   - Unrelated events strictly return the EXACT same `state` reference (`Object.is`) for zero churn;
 *   - `wire.view(state)` returns `state` directly so unchanged states reuse their wire reference.
 *
 * Falls back cleanly to a local synchronous fold when `ctx.sessionProjections` is absent.
 */
import { isCheckpointEvent, isRealUserEvent } from "./compact.js";

export const RESIDO_PROJECTION_KEY = "resido-governance";
export const RESIDO_PROJECTION_STATE_VERSION = 1;

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isValidProjectionState(v) {
  return (
    isPlainObject(v)
    && Number.isInteger(v.version)
    && Number.isInteger(v.checkpointCount)
    && Number.isInteger(v.pruneCount)
    && Number.isInteger(v.prunedItemsTotal)
    && Number.isInteger(v.imageOffloadCount)
    && Number.isInteger(v.realTurns)
    && Number.isInteger(v.lastEventSeq)
  );
}

/** Zero-dependency schema compatible with both Zod-like `.safeParse/.parse` and Standard Schema v1. */
export function createPlainObjectSchema(validatorFn = isValidProjectionState) {
  const validate = (input) => {
    if (validatorFn(input)) return { value: input };
    return { issues: [{ message: "Invalid resido-governance projection state" }] };
  };
  return Object.freeze({
    safeParse(input) {
      if (validatorFn(input)) return { success: true, data: input };
      return { success: false, error: new TypeError("Invalid resido-governance projection state") };
    },
    parse(input) {
      if (validatorFn(input)) return input;
      throw new TypeError("Invalid resido-governance projection state");
    },
    "~standard": Object.freeze({
      version: 1,
      vendor: "resido",
      validate,
    }),
  });
}

export function createInitialProjectionState(_header = null, inheritedEventCount = 0) {
  return {
    version: RESIDO_PROJECTION_STATE_VERSION,
    inheritedEventCount: Number.isInteger(Number(inheritedEventCount)) ? Math.max(0, Number(inheritedEventCount)) : 0,
    checkpointCount: 0,
    lastCompactionId: null,
    lastCheckpointSeq: null,
    pruneCount: 0,
    prunedItemsTotal: 0,
    imageOffloadCount: 0,
    realTurns: 0,
    lastEventSeq: 0,
  };
}

function extractCompactionId(event) {
  const d = event && event.data && typeof event.data === "object" ? event.data : null;
  if (!d) return null;
  const raw = d.compactionId
    ?? (d.source && d.source.compactionId)
    ?? (d.message && d.message.source && d.message.source.compactionId)
    ?? null;
  return raw != null && String(raw).trim() ? String(raw).trim() : null;
}

/**
 * Pure synchronous projection fold.
 * Returns the exact same `state` reference (`Object.is`) for unrelated events.
 */
export function applyProjectionEvent(state, event) {
  const base = state || createInitialProjectionState(null, 0);
  if (!event || typeof event !== "object" || !event.type) return base;
  const seq = Number.isInteger(event.seq) ? event.seq : base.lastEventSeq;
  const nextLastSeq = Math.max(base.lastEventSeq, seq);
  const t = event.type;

  if (t === "compaction/checkpoint" || isCheckpointEvent(event)) {
    const cid = extractCompactionId(event) ?? base.lastCompactionId;
    return {
      ...base,
      checkpointCount: base.checkpointCount + 1,
      lastCompactionId: cid,
      lastCheckpointSeq: Number.isInteger(event.seq) ? event.seq : base.lastCheckpointSeq,
      lastEventSeq: nextLastSeq,
    };
  }

  if (t === "compaction/prune") {
    const d = event.data && typeof event.data === "object" ? event.data : null;
    const count = d
      ? (Array.isArray(d.targets) ? d.targets.length : (Array.isArray(d.seqs) ? d.seqs.length : 1))
      : 1;
    return {
      ...base,
      pruneCount: base.pruneCount + 1,
      prunedItemsTotal: base.prunedItemsTotal + Math.max(0, Number(count) || 0),
      lastEventSeq: nextLastSeq,
    };
  }

  if (t === "image/offload") {
    const d = event.data && typeof event.data === "object" ? event.data : null;
    const count = d && Array.isArray(d.targets) ? d.targets.length : 1;
    return {
      ...base,
      imageOffloadCount: base.imageOffloadCount + Math.max(0, Number(count) || 0),
      lastEventSeq: nextLastSeq,
    };
  }

  if (t === "user/message" && isRealUserEvent(event)) {
    return {
      ...base,
      realTurns: base.realTurns + 1,
      lastEventSeq: nextLastSeq,
    };
  }

  return base;
}

/** Build the DSH `ProjectionDefinition` descriptor for `resido-governance`. */
export function createResidoProjectionDef() {
  const schema = createPlainObjectSchema(isValidProjectionState);
  return {
    key: RESIDO_PROJECTION_KEY,
    stateVersion: RESIDO_PROJECTION_STATE_VERSION,
    stateSchema: schema,
    init: createInitialProjectionState,
    apply: applyProjectionEvent,
    wire: {
      viewSchema: schema,
      view: (state) => state,
      summary: true,
    },
  };
}

/** Fail-soft local synchronous fold when `ctx.sessionProjections` is absent. */
export function foldSessionFallback(session) {
  const hdr = (session && session.header) || null;
  let state = createInitialProjectionState(hdr, 0);
  if (!session || typeof session.eventAt !== "function") return state;
  const nodes = (session.surface && Array.isArray(session.surface.nodes))
    ? session.surface.nodes
    : null;
  if (nodes && nodes.length > 0) {
    for (const seq of nodes) {
      let ev = null;
      try { ev = session.eventAt(seq); } catch (_err) { void _err; ev = null; }
      if (ev) state = applyProjectionEvent(state, ev);
    }
    return state;
  }
  const upper = Number.isInteger(session.seq) ? Math.min(session.seq, 5000) : 0;
  for (let i = 0; i < upper; i++) {
    let ev = null;
    try { ev = session.eventAt(i); } catch (_err) { void _err; ev = null; }
    if (ev) state = applyProjectionEvent(state, ev);
  }
  return state;
}

/**
 * Register `resido-governance` on `ctx.sessionProjections` when available.
 * Returns `{ active, key, handle, stateOf(session), dispose() }`.
 */
export function registerResidoSessionProjection(ctx, opts = {}) {
  const { log = () => {} } = opts || {};
  let projSvc = opts.sessionProjections || null;
  if (!projSvc && ctx) {
    try {
      projSvc = ctx.sessionProjections ?? (typeof ctx.get === "function" ? ctx.get("sessionProjections") : null);
    } catch (_err) {
      void _err;
      projSvc = null;
    }
  }

  let handle = null;
  let active = false;
  if (projSvc && typeof projSvc.register === "function") {
    try {
      const reg = projSvc.register(createResidoProjectionDef());
      if (reg && typeof reg.then === "function") {
        reg.then((h) => { handle = h || null; }).catch((_err) => { void _err; });
        active = true;
      } else {
        handle = reg || null;
        active = true;
      }
      log(`session-projection registered (key=${RESIDO_PROJECTION_KEY}, v${RESIDO_PROJECTION_STATE_VERSION})`);
    } catch (_err) {
      void _err;
      handle = null;
      active = false;
    }
  }

  const stateOf = (session) => {
    if (!session) return null;
    if (handle && typeof handle.stateOf === "function") {
      try {
        return handle.stateOf(session);
      } catch (_err) {
        void _err;
      }
    }
    return foldSessionFallback(session);
  };

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      if (typeof handle === "function") {
        handle();
      } else if (handle && typeof handle.dispose === "function") {
        const ret = handle.dispose();
        if (ret && typeof ret.catch === "function") ret.catch((_err) => { void _err; });
      }
    } catch (_err) {
      void _err;
    }
  };

  return {
    active,
    key: RESIDO_PROJECTION_KEY,
    get handle() { return handle; },
    stateOf,
    dispose,
  };
}

export default {
  RESIDO_PROJECTION_KEY,
  RESIDO_PROJECTION_STATE_VERSION,
  createPlainObjectSchema,
  createInitialProjectionState,
  applyProjectionEvent,
  createResidoProjectionDef,
  foldSessionFallback,
  registerResidoSessionProjection,
};
