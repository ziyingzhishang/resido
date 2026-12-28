/**
 * smoke_v85_wave3_projections_and_client.mjs — Verification for Wave 3 (W3-01 ~ W3-06).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { openStore, createMemoryStorePort } from "@resido/core/store";
import { validateHostAdapter } from "@resido/core/ports";
import {
  RESIDO_PROJECTION_KEY,
  createInitialProjectionState,
  applyProjectionEvent,
  createResidoProjectionDef,
  registerResidoSessionProjection,
} from "../lib/dsh_session_projection.js";
import { RESIDO_STORAGE_DOMAIN, createDshHostStatePort } from "../lib/dsh_host_state.js";
import { registerV2Routes, V2_ROUTE_MANIFEST } from "../lib/v2_api.js";
import { apply as applyDsh } from "../index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w3-"));
const dataDir = path.join(tmpRoot, "data");
fs.mkdirSync(dataDir, { recursive: true });
const store = openStore(tmpRoot, { dataRoot: dataDir, bypassSingleton: true });

try {
  // =========================================================================
  // W3-01: ctx.sessionProjections pure synchronous projection
  // =========================================================================
  const s0 = createInitialProjectionState({ id: "p-1" }, 3);
  assert.equal(s0.inheritedEventCount, 3);

  // Unrelated events MUST return exact same reference (Object.is)
  const sSame1 = applyProjectionEvent(s0, { seq: 1, type: "assistant/message", data: { content: "hi" } });
  const sSame2 = applyProjectionEvent(s0, { seq: 2, type: "tool/result", data: { content: "ok" } });
  assert.equal(Object.is(sSame1, s0), true);
  assert.equal(Object.is(sSame2, s0), true);

  const events = [
    { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "hello" }] } },
    { seq: 2, type: "assistant/message", data: { content: "working" } },
    { seq: 3, type: "compaction/prune", data: { targets: [{ seq: 2 }, { seq: 3 }] } },
    { seq: 4, type: "image/offload", data: { targets: [{ seq: 2, imageIndexes: [0] }] } },
    { seq: 5, type: "compaction/checkpoint", data: { compactionId: "ck-99" } },
  ];
  let folded = s0;
  for (const ev of events) folded = applyProjectionEvent(folded, ev);
  assert.equal(folded.realTurns, 1);
  assert.equal(folded.pruneCount, 1);
  assert.equal(folded.prunedItemsTotal, 2);
  assert.equal(folded.imageOffloadCount, 1);
  assert.equal(folded.checkpointCount, 1);
  assert.equal(folded.lastCompactionId, "ck-99");
  assert.equal(folded.lastCheckpointSeq, 5);
  assert.equal(folded.lastEventSeq, 5);

  const def = createResidoProjectionDef();
  assert.equal(def.key, RESIDO_PROJECTION_KEY);
  assert.equal(def.stateSchema.safeParse(folded).success, true);
  assert.equal(Object.is(def.wire.view(folded), folded), true);
  assert.equal(def.wire.summary, false, "resido-governance projection must not pollute session list summaries");

  // Register on mock ctx.sessionProjections + verify dispose
  let projRegistered = null;
  let projDisposed = false;
  const mockSess = {
    id: "sess-w3",
    header: { cwd: "/proj/w3" },
    surface: { nodes: [1, 2, 3, 4, 5] },
    eventAt: (seq) => events.find((e) => e.seq === seq),
  };
  const projReg = registerResidoSessionProjection({
    sessionProjections: {
      register(d) {
        projRegistered = d;
        return {
          stateOf(sess) {
            let st = d.init(sess.header, 0);
            for (const seq of sess.surface.nodes) st = d.apply(st, sess.eventAt(seq));
            return st;
          },
          dispose() { projDisposed = true; },
        };
      },
    },
  });
  assert.equal(projReg.active, true);
  assert.equal(projRegistered.key, RESIDO_PROJECTION_KEY);
  assert.equal(projReg.stateOf(mockSess).lastCompactionId, "ck-99");
  projReg.dispose();
  assert.equal(projDisposed, true);

  // Fallback when ctx.sessionProjections is absent
  const projFallback = registerResidoSessionProjection({});
  assert.equal(projFallback.active, false);
  assert.equal(projFallback.stateOf(mockSess).pruneCount, 1);

  // =========================================================================
  // W3-02: ctx.storageDomain HostStatePort + MemoryStorePort
  // =========================================================================
  const domainStore = new Map();
  let unitClosed = false;
  let openedSpec = null;
  const hostState = createDshHostStatePort({
    dataRoot: dataDir,
    storageDomain: {
      open(spec) {
        openedSpec = spec;
        return {
          get: (k) => domainStore.get(k),
          set: (k, v) => { domainStore.set(k, v); },
          delete: (k) => { domainStore.delete(k); },
          close: () => { unitClosed = true; },
        };
      },
    },
  });
  assert.equal(hostState.isNativeBacked(), true);
  assert.equal(openedSpec.name, RESIDO_STORAGE_DOMAIN);
  hostState.set("plugin_gate", "on");
  assert.equal(domainStore.get("plugin_gate"), "on");
  assert.equal(hostState.get("plugin_gate"), "on");
  assert.equal(fs.readFileSync(path.join(dataDir, "plugin_gate"), "utf8").trim(), "on");
  hostState.delete("plugin_gate");
  assert.equal(domainStore.has("plugin_gate"), false);

  const memPort = createMemoryStorePort(store);
  validateHostAdapter({ host: "dsh", hostState, memoryStore: memPort });
  hostState.close();
  assert.equal(unitClosed, true);

  // Real DSH StorageDomain table("state") contract (sync + async open)
  const tableRows = new Map([["persisted_key", { value: "from-table", updatedAt: 100 }]]);
  let realSpec = null;
  let realClosed = false;
  let parsedCount = 0;
  const makeRealDomain = () => ({
    table(name) {
      assert.equal(name, "state");
      return {
        entries: () => tableRows.entries(),
        get: (k) => tableRows.get(k),
        put: (k, v) => {
          const parsed = realSpec.tables.state.valueSchema.parse(v);
          parsedCount += 1;
          tableRows.set(k, parsed);
          return Promise.resolve();
        },
        delete: (k) => {
          tableRows.delete(k);
          return Promise.resolve();
        },
      };
    },
    close: () => {
      realClosed = true;
      return Promise.resolve();
    },
  });
  const realHostState = createDshHostStatePort({
    dataRoot: dataDir,
    storageDomain: {
      open(spec) {
        realSpec = spec;
        return makeRealDomain();
      },
    },
  });
  assert.equal(realHostState.isNativeBacked(), true);
  assert.equal(realSpec.name, "resido_runtime");
  assert.equal(realSpec.version, 1);
  assert.equal(typeof realSpec.tables?.state?.valueSchema?.parse, "function");
  assert.equal(realHostState.get("persisted_key"), "from-table", "hydrates cache from table.entries()");
  realHostState.set("plugin_gate", "on");
  assert.equal(tableRows.get("plugin_gate").value, "on");
  assert.ok(typeof tableRows.get("plugin_gate").updatedAt === "number");
  assert.ok(parsedCount >= 1, "table.put validates through valueSchema.parse");
  assert.equal(realHostState.get("plugin_gate"), "on");
  realHostState.delete("plugin_gate");
  assert.equal(tableRows.has("plugin_gate"), false);
  realHostState.close();
  assert.equal(realClosed, true);

  // Async open() with table("state")
  const asyncRows = new Map();
  let asyncClosed = false;
  let resolveAsyncOpen = null;
  const asyncHostState = createDshHostStatePort({
    dataRoot: dataDir,
    storageDomain: {
      open(spec) {
        assert.equal(spec.name, "resido_runtime");
        assert.ok(spec.tables && spec.tables.state && typeof spec.tables.state.valueSchema?.parse === "function");
        return new Promise((resolve) => { resolveAsyncOpen = resolve; });
      },
    },
  });
  asyncHostState.set("buffered_key", "hello-async");
  resolveAsyncOpen({
    table: () => ({
      entries: () => asyncRows.entries(),
      get: (k) => asyncRows.get(k),
      put: (k, v) => { asyncRows.set(k, v); return Promise.resolve(); },
      delete: (k) => { asyncRows.delete(k); return Promise.resolve(); },
    }),
    close: () => { asyncClosed = true; return Promise.resolve(); },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(asyncRows.get("buffered_key")?.value, "hello-async", "flushes pre-attach writes after async open()");
  asyncHostState.close();
  assert.equal(asyncClosed, true);

  // File-only fallback
  const fallbackState = createDshHostStatePort({ dataRoot: dataDir });
  assert.equal(fallbackState.isNativeBacked(), false);
  fallbackState.set("plugin_gate", "on");
  assert.equal(fallbackState.get("plugin_gate"), "on");

  // =========================================================================
  // W3-05: V2_ROUTE_MANIFEST + alias deprecation headers + workspace.projection
  // =========================================================================
  const routes = new Map();
  const mockCtx = {
    sessions: { list: () => [mockSess], get: (id) => (id === "sess-w3" ? mockSess : null) },
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } },
  };
  const disposeApi = registerV2Routes(mockCtx, {
    bridgeDir: tmpRoot,
    store,
    sessionProjection: projReg,
    enablePulseTimer: false,
  });

  assert.equal(V2_ROUTE_MANIFEST.length, 12);
  for (const entry of V2_ROUTE_MANIFEST) {
    assert.ok(routes.has(entry.path), `missing canonical route ${entry.path}`);
    assert.ok(routes.has(entry.legacyPath), `missing legacy alias ${entry.legacyPath}`);
  }

  const canonResp = await routes.get("/api/resido/v2/sessions").fetch(new Request("http://local/api/resido/v2/sessions"));
  assert.equal(canonResp.headers.get("Deprecation"), null);
  const legacyResp = await routes.get("/api/contextledger/v2/sessions").fetch(new Request("http://local/api/contextledger/v2/sessions"));
  assert.equal(legacyResp.headers.get("Deprecation"), "true");
  assert.equal(legacyResp.headers.get("X-Resido-Canonical-Path"), "/api/resido/v2/sessions");

  const wsResp = await routes.get("/api/resido/v2/workspace").fetch(new Request("http://local/api/resido/v2/workspace?sessionId=sess-w3"));
  const wsJson = await wsResp.json();
  assert.equal(wsJson.ok, true);
  assert.equal(wsJson.projection.lastCompactionId, "ck-99");
  assert.equal(wsJson.projection.imageOffloadCount, 1);
  disposeApi();

  // =========================================================================
  // W3-03 & W3-04: Clean client.js + conversation.session.header.actions + 5 locales
  // =========================================================================
  const clientCode = fs.readFileSync(path.join(pkgRoot, "client.js"), "utf8");
  assert.equal(clientCode.includes("dsh.conversation."), false, "client.js must not touch dsh.conversation.");
  assert.equal(clientCode.includes("activateConvTabInDom"), false, "client.js must not contain activateConvTabInDom");
  assert.equal(clientCode.includes("contextledger-console"), true, "preserve panel id contextledger-console");
  assert.equal(clientCode.includes("contextledger-session"), true, "preserve view id contextledger-session");

  const localesDir = path.join(pkgRoot, "src", "client", "locales");
  const localeNames = ["zh-CN.json", "en.json", "zh-HK.json", "zh-TW.json", "ja.json"];
  let baseKeys = null;
  for (const lf of localeNames) {
    const data = JSON.parse(fs.readFileSync(path.join(localesDir, lf), "utf8"));
    assert.equal(Object.hasOwn(data, "nav.headerActionLabel"), false, `${lf} must not keep removed nav.headerActionLabel`);
    assert.equal(Object.hasOwn(data, "nav.headerActionTip"), false, `${lf} must not keep removed nav.headerActionTip`);
    const keys = Object.keys(data).sort();
    if (!baseKeys) baseKeys = keys;
    else assert.deepEqual(keys, baseKeys, `${lf} locale keys must match zh-CN.json`);
  }

  let loadedPlugin = null;
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (mod) => { loadedPlugin = mod.factory((name) => (name === "react" ? fakeReact : {})); },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    Object, Array, String, Number, Boolean, Date, Math, JSON, Map, Set, Promise, Error, encodeURIComponent,
  };
  vm.runInNewContext(clientCode, sandbox);

  const slotEntries = [];
  let clientDisposed = 0;
  let sidebarOpened = null;
  const fakeClientCtx = {
    slots: {
      inject: (_slot, fn) => { fn(); return () => { clientDisposed += 1; }; },
      register: (spec, comp) => { slotEntries.push({ spec, comp }); return () => { clientDisposed += 1; }; },
    },
    layout: { selectPanel: () => {} },
    uiWorkspace: { openSession: () => {} },
    sidebarRight: { openTabIn: (sid, kind) => { sidebarOpened = { sid, kind }; } },
    sidebarRightTabs: { register: () => () => { clientDisposed += 1; } },
  };
  const disposeClient = loadedPlugin.apply(fakeClientCtx);
  const hdrEntry = slotEntries.find((e) => e.spec && e.spec.name === "conversation.session.header.actions");
  assert.equal(hdrEntry, undefined, "conversation.session.header.actions must not be registered");
  assert.ok(slotEntries.some((e) => e.spec && e.spec.name === "sidebar.panellist"), "sidebar.panellist must remain registered");
  assert.ok(slotEntries.some((e) => e.spec && e.spec.name === "conversation.view"), "conversation.view must remain registered");
  assert.ok(slotEntries.some((e) => e.spec && e.spec.name === "sidebar.right.pane.tab"), "sidebar.right.pane.tab must remain registered");

  disposeClient();
  assert.ok(clientDisposed >= 7, `expected all client registrations disposed, got ${clientDisposed}`);

  // =========================================================================
  // W6-04: External config.memoryStore injection & HostAdapter validation in apply()
  // =========================================================================
  const injBridge = path.join(tmpRoot, "inj-bridge");
  fs.mkdirSync(injBridge, { recursive: true });
  let externalCloseCalls = 0;
  let externalListCalls = 0;
  const externalStore = {
    listMemories: (...args) => { externalListCalls += 1; return store.listMemories(...args); },
    createMemory: (...args) => store.createMemory(...args),
    updateMemory: (...args) => store.updateMemory(...args),
    getMemory: (...args) => store.getMemory(...args),
    deleteMemory: (...args) => store.deleteMemory(...args),
    searchMemories: (...args) => store.searchMemories(...args),
    getLatestCheckpoint: (...args) => store.getLatestCheckpoint(...args),
    recordCheckpoint: (...args) => store.recordCheckpoint(...args),
    listCheckpoints: (...args) => store.listCheckpoints(...args),
    getSessionProjectKey: (...args) => store.getSessionProjectKey(...args),
    walCheckpoint: () => {},
    close: () => { externalCloseCalls += 1; },
  };
  const dshWarnings = [];
  const dshCtx = {
    logger: { info: () => {}, warn: (fmt, err) => { dshWarnings.push(`${fmt} ${String(err || "")}`); } },
    connection: { fetch: { register: () => () => {} } },
    sessions: { list: () => [mockSess], get: () => mockSess },
    on: () => () => {},
    effect: (fn) => fn(),
    inject: () => () => {},
  };
  const disposeDsh = applyDsh(dshCtx, { bridgeDir: injBridge, memoryStore: externalStore, distillCheckpoint: true });
  assert.equal(dshWarnings.some((w) => w.includes("HostAdapter validation failed")), false, `HostAdapter validation warned: ${dshWarnings.join("; ")}`);
  disposeDsh();
  assert.equal(externalCloseCalls, 0, "apply() dispose must NOT close externally injected config.memoryStore");
  assert.ok(externalListCalls >= 0);

  console.log("smoke_v85_wave3_projections_and_client: PASS");
} finally {
  try { store.close(); } catch (_err) { void _err; }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
