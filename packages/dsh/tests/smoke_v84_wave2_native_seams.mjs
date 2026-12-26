/**
 * smoke_v84_wave2_native_seams.mjs — Comprehensive verification for Wave 2 (W2-01 ~ W2-05).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore } from "../lib/store.js";
import { createDshSessionContextPort, clearSessionContextCaches } from "../lib/dsh_session_context.js";
import { discoverColdSessionsAsync, readColdSessionDigestAsync, adoptColdSessionFile } from "../lib/cold_sessions.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { registerDshLiveMemoryContext, SYSTEM_PROMPT_CONTEXT_NAME } from "../lib/dsh_system_context.js";
import { createOverflowRecovery, isContextOverflowFailure, isImageOffloadFailure } from "../lib/dsh_overflow_recovery.js";
import { createDshMustKeepProvider } from "../lib/dsh_mustkeep_provider.js";
import { registerResidoCommands } from "../lib/dsh_commands.js";
import { registerTools } from "../core/tools.js";
import { ALL_TOOL_NAMES } from "@resido/core/tools";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w2-"));
const dataDir = path.join(tmpRoot, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "observe.json"), JSON.stringify({ mode: "global" }));

const store = openStore(tmpRoot, { dataRoot: dataDir, bypassSingleton: true });
const nonexistentSessionsRoot = path.join(tmpRoot, "does-not-exist-sessions");

try {
  // =========================================================================
  // W2-01: SessionContextPort + native sessionQuery / sessionTitle / workingDirectory
  // =========================================================================
  clearSessionContextCaches();
  const coldEvents = [
    { seq: 1, type: "user/message", time: "2026-12-26T10:00:00Z", data: { source: { kind: "user" }, content: [{ type: "text", text: "禁止直接修改冻结目录，必须走独立仓库" }] } },
    { seq: 2, type: "assistant/message", time: "2026-12-26T10:00:10Z", data: { content: [{ type: "text", text: "已确认方案：我们决定采用 Ports & Adapters 架构统一多宿主实现。" }] } },
    { seq: 3, type: "tool/result", time: "2026-12-26T10:00:20Z", data: { content: [{ type: "text", text: "ok" }] } },
  ];
  const mockSessionQuery = {
    async listSessions() {
      return [
        { header: { id: "cold-sq-1", cwd: "/repo/alpha", updatedAt: "2026-12-26T12:00:00Z" }, sizeBytes: 4096 },
        { header: { id: "sub-1", origin: "subagent", delegationDepth: 1, parentSession: "cold-sq-1", cwd: "/repo/alpha", updatedAt: "2026-12-26T12:05:00Z" } },
        { header: { id: "arch-1", archived: true, cwd: "/repo/alpha", updatedAt: "2026-12-26T12:06:00Z" } },
      ];
    },
    async readTitleSnapshots(ids) {
      return Object.fromEntries(ids.map((id) => [id, `Native Title for ${id}`]));
    },
    async readSession(sid) {
      if (sid !== "cold-sq-1") return null;
      return { header: { id: "cold-sq-1", cwd: "/repo/alpha" }, events: coldEvents };
    },
    async readEvent({ sessionId, seq }) {
      if (sessionId !== "cold-sq-1") return null;
      return coldEvents.find((e) => e.seq === seq) || null;
    },
  };
  const liveMockSess = { id: "live-1", header: { cwd: "/repo/live" }, surface: { nodes: [] }, eventAt: () => undefined };
  const scPort = createDshSessionContextPort({
    sessions: { get: (id) => (id === "live-1" ? liveMockSess : null), list: () => [liveMockSess] },
    sessionQuery: mockSessionQuery,
    sessionTitle: { get: (s) => (s && s.id === "live-1" ? "Live Native Title" : "") },
    workingDirectory: { get: (s) => ((s === liveMockSess || s === "live-1") ? "/repo/wd-override" : "") },
    store,
  });

  assert.equal(scPort.getTitle("live-1"), "Live Native Title");
  assert.equal(scPort.resolveSessionCwd("live-1"), "/repo/wd-override");
  assert.equal(scPort.isNativeQueryAvailable(), true);

  const discovered = await discoverColdSessionsAsync({
    sessionQuery: mockSessionQuery,
    sessionsRoot: nonexistentSessionsRoot,
    knownSessionIds: [],
    limit: 10,
  });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].sessionId, "cold-sq-1");
  assert.equal(discovered[0].title, "Native Title for cold-sq-1");
  assert.equal(discovered[0].fromSessionQuery, true);

  const dg = await readColdSessionDigestAsync("", {
    sessionQuery: mockSessionQuery,
    sessionId: "cold-sq-1",
    maxEvents: 1000,
  });
  assert.equal(dg.ok, true);
  assert.equal(dg.totalEvents, 3);
  assert.equal(dg.realTurns, 1);
  assert.equal(dg.toolResults, 1);
  assert.equal(dg.cwd, "/repo/alpha");

  const adopted = await adoptColdSessionFile({
    sessionId: "cold-sq-1",
    sessionQuery: mockSessionQuery,
    store,
    bridgeDir: tmpRoot,
    dryRun: true,
  });
  assert.equal(adopted.ok, true);
  assert.equal(adopted.dryRun, true);
  assert.ok(adopted.candidates.length >= 1);

  // Verify /api/resido/v2/source serves cold session via sessionQuery.readEvent
  const registeredRoutes = new Map();
  const mockCtxHttp = {
    sessions: { list: () => [liveMockSess], get: (id) => (id === "live-1" ? liveMockSess : null) },
    sessionQuery: mockSessionQuery,
    connection: { fetch: { register: (spec) => { registeredRoutes.set(spec.path, spec); return () => {}; } } },
  };
  const disposeApi = registerV2Routes(mockCtxHttp, {
    bridgeDir: tmpRoot,
    store,
    sessionQuery: mockSessionQuery,
    sessionContextPort: scPort,
    liveSyncChannel: "system-prompt",
    readSessionTitle: (sid) => scPort.getTitle(sid),
    resolveSessionCwd: (sid) => scPort.resolveSessionCwd(sid),
    enablePulseTimer: false,
  });

  const srcRoute = registeredRoutes.get("/api/resido/v2/source");
  const srcResp = await srcRoute.fetch(new Request("http://local/api/resido/v2/source?sessionId=cold-sq-1&seqs=1,2"));
  const srcJson = await srcResp.json();
  assert.equal(srcJson.ok, true);
  assert.equal(srcJson.live, false);
  assert.equal(srcJson.fromSessionQuery, true);
  assert.equal(srcJson.items.length, 2);
  assert.match(srcJson.items[0].text, /冻结目录/);

  const wsRoute = registeredRoutes.get("/api/resido/v2/workspace");
  const wsResp = await wsRoute.fetch(new Request("http://local/api/resido/v2/workspace?sessionId=live-1"));
  const wsJson = await wsResp.json();
  assert.equal(wsJson.ok, true);
  assert.equal(wsJson.liveSyncStatus.channel, "system-prompt");
  disposeApi();

  // =========================================================================
  // W2-02: ctx.systemPrompt.context() primary channel & fallback
  // =========================================================================
  store.createMemory({
    sessionId: "live-1",
    scope: "session",
    projectKey: "/repo/wd-override",
    slot: "constraint",
    content: "波次实施前须先通过 RTM 审批",
    userLocked: true,
    origin: "user",
  });
  let registeredCtxSpec = null;
  let sysCtxDisposed = false;
  const sysReg = registerDshLiveMemoryContext(
    {
      systemPrompt: {
        context: (spec) => {
          registeredCtxSpec = spec;
          return () => { sysCtxDisposed = true; };
        },
      },
    },
    { bridgeDir: tmpRoot, store },
  );
  assert.equal(sysReg.active, true);
  assert.equal(sysReg.channel, "system-prompt");
  assert.equal(registeredCtxSpec.name, SYSTEM_PROMPT_CONTEXT_NAME);
  const renderedCtx = registeredCtxSpec.text({ session: liveMockSess, sessionId: "live-1" });
  assert.match(renderedCtx, /RTM 审批/);
  sysReg.dispose();
  assert.equal(sysCtxDisposed, true);

  const fallbackReg = registerDshLiveMemoryContext({}, { bridgeDir: tmpRoot, store });
  assert.equal(fallbackReg.active, false);
  assert.equal(fallbackReg.channel, "pre-step");

  // =========================================================================
  // W2-03: DSH 7 tools structured schema, output.render, cards & exec.agent.session
  // =========================================================================
  const toolMap = new Map();
  const disposeTools = registerTools(
    { tools: { register: (t) => { toolMap.set(t.name, t); return () => toolMap.delete(t.name); } } },
    { bridgeDir: tmpRoot, store, sessionContextPort: scPort, sessionQuery: mockSessionQuery, sessionsRoot: nonexistentSessionsRoot },
  );
  assert.equal(toolMap.size, ALL_TOOL_NAMES.length);
  for (const name of ALL_TOOL_NAMES) {
    const t = toolMap.get(name);
    assert.ok(t, `missing tool ${name}`);
    assert.ok(Object.keys(t.output.schema.properties).length >= 4, `${name} must have structured schema`);
    assert.equal(typeof t.presentCall, "function");
    assert.equal(typeof t.presentResult, "function");
    const callCard = t.presentCall({ cue: "RTM" });
    assert.ok(callCard && callCard.title && callCard.summary);
  }
  const repNoArg = await toolMap.get("resido_report").execute({}, { agent: { session: liveMockSess } });
  assert.equal(repNoArg.ok, true);
  assert.equal(repNoArg.sessionId, "live-1");
  const recNoArg = await toolMap.get("resido_recall").execute({ cue: "RTM" }, { agent: { session: liveMockSess } });
  assert.equal(recNoArg.ok, true);
  assert.equal(recNoArg.sessionId, "live-1");
  assert.ok(recNoArg.count >= 1);
  const renderedBlocks = toolMap.get("resido_recall").output.render({ cue: "RTM" }, recNoArg);
  assert.equal(renderedBlocks[0].type, "text");
  assert.match(renderedBlocks[0].text, /RTM 审批/);
  disposeTools();

  // =========================================================================
  // W2-04: agent/request-error overflow & IMAGE_OFFLOAD_REQUIRED recovery (4 paths)
  // =========================================================================
  assert.equal(isContextOverflowFailure({ code: "context_length_exceeded" }), true);
  assert.equal(isContextOverflowFailure({ message: "prompt is too long for model" }), true);
  assert.equal(isImageOffloadFailure({ code: "IMAGE_OFFLOAD_REQUIRED", offloadImages: [{ seq: 2, imageIndexes: [0] }] }), true);

  let nextCalls = 0;
  const fakeNext = () => { nextCalls += 1; return { kind: "passthrough" }; };

  // Path 1: Overflow + surface generation advances -> retry
  const s1 = { id: "ovf-1", surface: { nodes: [], replacementGeneration: 1 } };
  const rec1 = createOverflowRecovery({
    bridgeDir: tmpRoot,
    pruneFn: () => { s1.surface.replacementGeneration = 2; },
    distillerRef: () => null,
    maxRecoveriesPerTurn: 2,
  });
  const r1 = await rec1.middleware({ agent: { session: s1 }, turn: 1, failure: { code: "context_length_exceeded" } }, fakeNext);
  assert.deepEqual(r1, { kind: "retry" });
  assert.equal(nextCalls, 0);

  // Path 2: Overflow + surface unchanged -> next()
  const s2 = { id: "ovf-2", surface: { nodes: [], replacementGeneration: 3 } };
  const rec2 = createOverflowRecovery({
    bridgeDir: tmpRoot,
    pruneFn: () => {},
    distillerRef: () => ({ triggerRefresh: async () => ({ applied: false }) }),
  });
  const r2 = await rec2.middleware({ agent: { session: s2 }, turn: 1, failure: { message: "maximum context length exceeded" } }, fakeNext);
  assert.deepEqual(r2, { kind: "passthrough" });
  assert.equal(nextCalls, 1);

  // Path 3: IMAGE_OFFLOAD_REQUIRED -> appends image/offload & retries on gen advance
  const appended = [];
  const s3 = {
    id: "img-1",
    surface: { nodes: [], replacementGeneration: 5 },
    append: (type, data) => {
      appended.push({ type, data });
      if (type === "image/offload") s3.surface.replacementGeneration = 6;
    },
  };
  const rec3 = createOverflowRecovery({ bridgeDir: tmpRoot, pruneFn: () => {} });
  const r3 = await rec3.middleware(
    { agent: { session: s3 }, turn: 1, failure: { code: "IMAGE_OFFLOAD_REQUIRED", offloadImages: [{ seq: 2, imageIndexes: [0] }] } },
    fakeNext,
  );
  assert.deepEqual(r3, { kind: "retry" });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, "image/offload");

  // Path 4: Exceeding maxRecoveriesPerTurn -> immediate next()
  const s4 = { id: "cap-1", surface: { nodes: [], replacementGeneration: 0 } };
  const rec4 = createOverflowRecovery({
    bridgeDir: tmpRoot,
    pruneFn: () => { s4.surface.replacementGeneration += 1; },
    maxRecoveriesPerTurn: 1,
  });
  assert.deepEqual(await rec4.middleware({ agent: { session: s4 }, turn: 9, failure: { code: "context_length_exceeded" } }, fakeNext), { kind: "retry" });
  const prevNext = nextCalls;
  assert.deepEqual(await rec4.middleware({ agent: { session: s4 }, turn: 9, failure: { code: "context_length_exceeded" } }, fakeNext), { kind: "passthrough" });
  assert.equal(nextCalls, prevNext + 1);

  // =========================================================================
  // W2-05: Native ctx.goal / ctx.planMode Tier 0 + /resido slash command
  // =========================================================================
  const mkProvider = createDshMustKeepProvider({
    superagentDir: path.join(tmpRoot, "no-superagent-dir"),
    goalSvc: { get: (s) => (s && s.id === "live-1" ? { objective: "完成 Wave 2 原生接缝对齐", phase: "active" } : null) },
    planModeSvc: { get: () => ({ active: true, summary: "按 RTM 逐步落地并跑全量测试" }) },
  });
  const mk = mkProvider.readMustKeep({ session: liveMockSess, sessionId: "live-1" });
  assert.equal(mk.status, "ok");
  assert.equal(mk.total, 2);
  assert.ok(mk.markers.some((m) => m.includes("goal|active")));
  assert.ok(mk.markers.some((m) => m.includes("plan-mode|active")));

  let cmdSpec = null;
  let cmdDisposed = false;
  let compactCalled = 0;
  const disposeCmd = registerResidoCommands(
    { commands: { register: (spec) => { cmdSpec = spec; return () => { cmdDisposed = true; }; } } },
    {
      bridgeDir: tmpRoot,
      store,
      distillerRef: () => ({
        manualRefresh: async () => { compactCalled += 1; return { applied: true, beforeTokens: 1200, afterTokens: 400, compactionId: "ck-cmd" }; },
      }),
      sessionContextPort: scPort,
      readMustKeep: () => mk,
    },
  );
  assert.equal(cmdSpec.name, "resido");
  const cStatus = await cmdSpec.handler({ input: "", session: liveMockSess });
  assert.equal(cStatus.kind, "success");
  assert.match(cStatus.text, /plugin_gate=on/);

  const cLock = await cmdSpec.handler({ input: "lock 所有新文件不超过 800 行", session: liveMockSess });
  assert.equal(cLock.kind, "success");
  assert.match(cLock.text, /已锁定硬约束/);

  const cRecall = await cmdSpec.handler({ input: "recall 800", session: liveMockSess });
  assert.equal(cRecall.kind, "success");
  assert.match(cRecall.text, /800 行/);

  const cCompact = await cmdSpec.handler({ input: "compact", session: liveMockSess });
  assert.equal(cCompact.kind, "success");
  assert.equal(compactCalled, 1);

  const cBad = await cmdSpec.handler({ input: "unknown-sub", session: liveMockSess });
  assert.equal(cBad.kind, "error");

  // Fail-closed when plugin_gate=off
  fs.writeFileSync(path.join(dataDir, "plugin_gate"), "off\n");
  const cOff = await cmdSpec.handler({ input: "lock 不应写入", session: liveMockSess });
  assert.equal(cOff.kind, "error");
  assert.match(cOff.text, /关闭/);
  fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");

  disposeCmd();
  assert.equal(cmdDisposed, true);

  console.log("smoke_v84_wave2_native_seams: PASS");
} finally {
  clearSessionContextCaches();
  try { store.close(); } catch (_err) { void _err; }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
