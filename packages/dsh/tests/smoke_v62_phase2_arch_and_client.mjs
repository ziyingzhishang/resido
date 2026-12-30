/**
 * smoke_v62_phase2_arch_and_client.mjs — Phase 2 架构瘦身与工程化回归验证：
 *   1. v1 cl.py 退役：effectiveV2Switch 恒为 true，/v2/settings 不回写 engine_v2_switch，defaultBridgeDir 零硬编码用户目录
 *   2. client.js 模块化构建闭环：build-client.mjs 与 client.js 字节一致、dispose() 真实执行全部 cleanups
 *   3. 时间线同毫秒复合游标分页（beforeTsInclusive + beforeKeys / nextBeforeKeys）零漏零重
 *   4. selectSubTurnShadowSpan 的 preserveSeqs 保护（防折叠宪法/保护事件）
 *   5. store.pruneRetention() 清理超期软删记忆（保留 active 与近期记录）
 *   6. dsh_contract.mjs 真实宿主契约（step=1 claimed-batch + step>=2 空 decision.messages 配合 recall 双通道）
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";

import { openStore, effectiveV2Switch } from "../lib/store.js";
import { selectSubTurnShadowSpan } from "../lib/compact.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { defaultBridgeDir, defaultDataRoot, resolveDataRoot, auditLogPath } from "../core/paths.js";
import { buildClientSource } from "../scripts/build-client.mjs";
import { createPushRecall, RECALL_OPEN_TAG } from "../lib/recall.js";
import { createDshContractSession } from "./helpers/dsh_contract.mjs";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v62-"));
const dataDir = path.join(tmpDir, "data");
fs.mkdirSync(dataDir, { recursive: true });

try {
  // ── 1. v1 cl.py 退役 & 零硬编码路径 ─────────────────────────────────────
  console.log("\n[1] v1 退役与零硬编码路径");
  fs.writeFileSync(path.join(dataDir, "engine_v2_switch"), "off\n");
  ok(effectiveV2Switch(dataDir) === true, "即使存在旧 engine_v2_switch=off，effectiveV2Switch 恒返回 true");

  const brDir = defaultBridgeDir({});
  ok(typeof brDir === "string" && brDir.endsWith("contextledger-bridge"),
    "defaultBridgeDir 动态相对包目录推导 contextledger-bridge");
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const rel of ["core/paths.js", "index.js", "core/tools.js"]) {
    const src = fs.readFileSync(path.join(pkgRoot, rel), "utf8");
    ok(!/\/Users\/[^/\s"']+/.test(src), `${rel} 源码无硬编码个人用户目录路径`);
  }
  const customBridge = path.resolve("/tmp/custom-cl-bridge");
  ok(defaultBridgeDir({ CL_BRIDGE_DIR: customBridge }) === customBridge,
    "defaultBridgeDir 尊重 CL_BRIDGE_DIR 环境变量");
  const missingBridge = path.join(tmpDir, "nonexistent-bridge-dir");
  const defRoot = defaultDataRoot();
  const resolvedDef = resolveDataRoot(missingBridge, {});
  const canonicalPath = (p) => {
    try { return fs.realpathSync(p); } catch { /* not created yet */ }
    const parent = path.dirname(p);
    return parent === p ? p : path.join(canonicalPath(parent), path.basename(p));
  };
  ok(resolvedDef === canonicalPath(defRoot),
    "独立仓库/npm 安装无 contextledger-bridge 时自动回落至默认用户数据根（不要求 ~/.dsh 预先存在）");
  ok(resolveDataRoot(missingBridge, { RESIDO_DATA: dataDir }) === fs.realpathSync(dataDir),
    "resolveDataRoot 尊重 RESIDO_DATA 环境变量");
  ok(auditLogPath(tmpDir, {}) === path.join(tmpDir, "audit.jsonl")
     && auditLogPath(missingBridge, { RESIDO_DATA: dataDir }) === path.join(fs.realpathSync(dataDir), "audit.jsonl"),
    "auditLogPath 在 bridgeDir 缺失时安全落入数据根而非抛出 ENOENT");

  // ── 2. client.js 模块化构建同步 & dispose() 真实清理 ──────────────────────
  console.log("\n[2] client.js 模块化构建与 dispose() 清理");
  const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const built = buildClientSource(path.join(pkgDir, "src", "client"));
  const diskClient = fs.readFileSync(path.join(pkgDir, "client.js"), "utf8");
  ok(built.files.length === 16, `src/client 共 16 个模块（实际 ${built.files.length}）`);
  ok(diskClient === built.code, "client.js 与 src/client/01..08.js（含 07a-legacy-banner.js）字节级完全同步");
  // Wave 3.1: Windows CRLF 检出场景下 buildClientSource 产出完全一致的 manifestHash 与 LF 代码
  const crlfDir = path.join(tmpDir, "crlf-client");
  fs.mkdirSync(path.join(crlfDir, "locales"), { recursive: true });
  for (const f of fs.readdirSync(path.join(pkgDir, "src", "client"))) {
    if (f.endsWith(".js")) {
      const s = fs.readFileSync(path.join(pkgDir, "src", "client", f), "utf8").replace(/\r?\n/g, "\r\n");
      fs.writeFileSync(path.join(crlfDir, f), s, "utf8");
    }
  }
  for (const lf of fs.readdirSync(path.join(pkgDir, "src", "client", "locales"))) {
    if (lf.endsWith(".json")) {
      const s = fs.readFileSync(path.join(pkgDir, "src", "client", "locales", lf), "utf8").replace(/\r?\n/g, "\r\n");
      fs.writeFileSync(path.join(crlfDir, "locales", lf), s, "utf8");
    }
  }
  const crlfBuilt = buildClientSource(crlfDir);
  ok(crlfBuilt.manifestHash === built.manifestHash && crlfBuilt.code === built.code,
    `Windows CRLF 源文件与 LF 产出完全一致 manifestHash=${crlfBuilt.manifestHash}`);
  ok(diskClient.includes("src-manifest:") && diskClient.includes("ensureStylesMounted")
     && diskClient.includes("AbortController") && diskClient.includes("nextBeforeKeys")
     && diskClient.includes("visibilityState"),
     "client.js 包含 Phase 2 全部工程化加固（src-manifest/单例样式/AbortController/同毫秒游标/隐藏停轮询）");

  let loadedPlugin = null;
  // 带真实状态与副作用驱动的轻量 React 运行时（确保驾驶舱/工作台/时间线/策略页均执行完整数据加载后的全部渲染分支，杜绝加载态早退假 Pass）
  let activeFiber = null;
  let pendingEffects = [];
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(init) {
      const f = activeFiber;
      if (!f) return [typeof init === "function" ? init() : init, () => {}];
      const idx = f.hookIdx++;
      if (!(idx in f.hooks)) f.hooks[idx] = typeof init === "function" ? init() : init;
      const setState = (val) => {
        f.hooks[idx] = typeof val === "function" ? val(f.hooks[idx]) : val;
      };
      return [f.hooks[idx], setState];
    },
    useEffect(fn, deps) {
      const f = activeFiber;
      if (!f) return;
      const idx = f.hookIdx++;
      const prev = f.hooks[idx];
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps)
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        f.hooks[idx] = { deps };
        pendingEffects.push(fn);
      }
    },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useRef(init) {
      const f = activeFiber;
      if (!f) return { current: init };
      const idx = f.hookIdx++;
      if (!(idx in f.hooks)) f.hooks[idx] = { current: init };
      return f.hooks[idx];
    },
  };

  const mockNow = Date.now();
  const mockApiResponses = {
    "/api/resido/v2/sessions": {
      ok: true,
      sessions: [{ sessionId: "ses_render_test", title: "渲染校验会话", live: true, activeMemories: 3, lastActivityAt: mockNow }],
      coldSessions: [{ sessionId: "ses_cold_1", title: "历史冷会话", sizeKb: 42, mtimeMs: mockNow - 3600000, filePath: "/tmp/c.jsonl.zst" }],
    },
    "/api/resido/v2/cockpit": {
      ok: true,
      range: "24h",
      unit: "1h 桶",
      checkpoints: {
        totalSavedTokens: 48000, savedPageTokens: 36000, savedPruneTokens: 12000,
        distillOverheadEst: 3410, distillWeightedCost: 3400, kvCachePenaltyEst: 3000,
        netAfterDistillTokens: 44590, netSaved3Steps: 137600, avgBreakEvenSteps: 0.13,
        llmInputTokens: 3200, llmOutputTokens: 210, llmCachedTokens: 1600,
        llmPages: 1, realUsagePages: 1, usageCoveragePct: 1,
        totalBeforeTokens: 60000, totalAfterTokens: 12000, avgCompressRatio: 0.8,
        appliedPages: 2, deltaPages: 1, prunePasses: 1, rolledBack: 0, skipped: 1,
      },
      liveSummary: { count: 1, maxPressureRatio: 0.31, warnCount: 0 },
      liveSessions: [{ sessionId: "ses_render_test", title: "渲染校验会话", live: true, pressureRatio: 0.31, pressureTokens: 40000, contextWindow: 128000, snr: 0.48, turns: 6 }],
      buckets: [{ ts: mockNow - 3600000, endTs: mockNow, label: "08:00", pageTok: 36000, pruneTok: 12000, ops: 3, gateSub: 0, recallHit: 2, rollbacks: 0 }],
      triggerDist: [{ key: "snr-degraded", count: 2, savedTokens: 36000 }],
      distillModes: [{ key: "llm-delta", count: 1 }, { key: "tool-prune", count: 1 }],
      skipReasons: [{ key: "below-delta-floor", count: 1 }],
      gate: { checks: 10, optimal: 9, suboptimal: 1, timeouts: 0, passRate: 0.9, avgMs: 1.2 },
      criteriaFail: { constitution: 0, mustKeep: 0, budget: 1, focus: 0, redundancy: 0, recent: 0 },
      recall: { total: 5, evaluated: 5, injected: 3, cited: 2, citationRate: 0.67, avgMs: 1.5, injectedTokens: 320 },
      memories: { active: 8, locked: 2, autoProtected: 2, protectedTotal: 4, protectedRatio: 0.5, bySlot: { constraint: 3, decision: 3, progress: 2 }, byScope: { session: 5, project: 2, global: 1 } },
      selfObs: { llmP50: 1200, llmP95: 1800, pruneAvgMs: 1.1, gateAvgMs: 1.2, dbBytes: 65536 },
      snrBeforeStats: { count: 2, avg: 0.25, p50: 0.25, highSnrFolds: 0, buckets: [{ key: "lt20", label: "<20%", count: 1 }, { key: "20_35", label: "20-35%", count: 1 }, { key: "35_50", label: "35-50%", count: 0 }, { key: "ge50", label: "≥50%", count: 0 }] },
      sessions: [{ sessionId: "ses_render_test", title: "渲染校验会话", live: true, savedPageTokens: 36000, savedPruneTokens: 12000, appliedPages: 2, prunePasses: 1, activeMemories: 8, lockedMemories: 2, lastActivityAt: mockNow }],
      dbStats: { dbBytes: 65536, activeMemories: 8, lockedMemories: 2, checkpoints: 3, gateEvents: 10, recallEvents: 5 },
    },
    "/api/resido/v2/workspace": {
      ok: true,
      sessionId: "ses_render_test",
      title: "渲染校验会话",
      live: true,
      liveInfo: { pressureTokens: 40000, contextWindow: 128000, surfaceTurns: 6, surfaceNodes: 18 },
      snr: { metrics: { snr: 0.42, noiseTokens: 4200, signalTokens: 3000 }, reason: "healthy-snr", coldStart: false },
      recallSummary: { total: 5, injected: 3, cited: 2, citationRate: 0.67 },
      recentRecalls: [],
      promotionSuggestions: [],
      hostInstructions: { items: [], totalTokens: 0 },
      liveSyncStatus: { mode: "live" },
      mustKeep: { status: "ok", items: [{ kind: "WI", id: "WI-1", state: "working", title: "核心工单" }], lines: ["  - [WI-1|working] 核心工单"] },
      memories: [
        { id: "m1", slot: "constraint", scope: "session", status: "active", content: "严禁破坏单库一致性", userLocked: true, autoProtected: false, origin: "user", tags: ["sqlite"], sourceSeqs: [1] },
        { id: "m2", slot: "decision", scope: "project", status: "active", content: "改用 SQLite WAL 单库替代 Redis", userLocked: false, autoProtected: true, survivalCount: 3, origin: "llm", supersedesId: "m0", supersededPreview: "旧版：使用 Redis 单节点", tags: ["sqlite"], sourceSeqs: [4] },
      ],
      resolved: [],
      latestCheckpoint: {
        id: "ck_1", triggerSource: "snr-degraded", distillMode: "llm-delta", model: "deepseek-chat",
        beforeTokens: 30000, afterTokens: 4000, shadowedCount: 12, shadowStartSeq: 1, shadowEndSeq: 12, durationMs: 1100, createdAt: mockNow,
        workingSet: "〔关键决策〕\n- 改用 SQLite WAL 单库替代 Redis",
        diff: {
          lockedKept: [{ slot: "constraint", content: "严禁破坏单库一致性" }],
          replaced: [{ id: "m2", supersedesId: "m0", slot: "decision", before: "旧版：使用 Redis 单节点", content: "改用 SQLite WAL 单库替代 Redis" }],
          added: [{ slot: "progress", content: "完成验证" }],
          removed: [],
          kept: [],
        },
      },
      recentCheckpoints: [],
      renderedWorkingSet: { text: "〔关键决策〕\n- 改用 SQLite WAL 单库替代 Redis", tokens: 30 },
      hasPendingEdits: false,
      canUndo: true,
      gate: { mode: "act", summary: { checks: 5, optimal: 5, suboptimal: 0 }, lastCheck: { verdict: "optimal", reasons: [], criteria: { constitution: true, mustKeep: true, budget: true, focus: true, redundancy: true, recent: true }, checkMs: 1.1 } },
      dbStats: { dbBytes: 65536 },
    },
    "/api/resido/v2/timeline": {
      ok: true,
      hasMore: true,
      nextBeforeTs: mockNow - 5000,
      nextBeforeKeys: ["gate:1"],
      maintenance: { noiseTotal: 3, expiredTotal: 1, noiseGate: 2, noiseSkippedCheckpoints: 1 },
      events: [
        { kind: "checkpoint", ts: mockNow, sessionId: "ses_render_test", sessionTitle: "渲染校验会话", data: { id: "ck_1", status: "applied", triggerSource: "snr-degraded", distillMode: "llm-delta", beforeTokens: 30000, afterTokens: 4000, durationMs: 1100, model: "deepseek-chat" } },
        { kind: "gate", ts: mockNow - 1000, sessionId: "ses_render_test", sessionTitle: "渲染校验会话", data: { id: 1, verdict: "suboptimal", reasons: ["budget:over"], checkMs: 1.3 } },
        { kind: "recall", ts: mockNow - 2000, sessionId: "ses_render_test", sessionTitle: "渲染校验会话", data: { id: "rc_1", cue: "排查签名", hitCount: 2, injectedTokens: 120, cited: true, citedCount: 1, items: [{ content: "校验 HMAC" }] } },
        { kind: "curation", ts: mockNow - 3000, sessionId: "ses_render_test", sessionTitle: "渲染校验会话", data: { id: 2, op: "supersede", before: { content: "旧方案" }, after: { content: "新方案" } } },
        { kind: "curation", ts: mockNow - 4000, sessionId: "ses_render_test", sessionTitle: "渲染校验会话", data: { id: 3, op: "rollback_restore", after: { content: "恢复快照" } } },
      ],
    },
    "/api/resido/v2/settings": {
      ok: true,
      pluginGate: "on",
      engineV2: true,
      gateMode: "act",
      observeMode: "global",
      trigger: { enabled: true, mode: "snr", turns: 6, snrThreshold: 0.35, minNoiseTokens: 5000, coldStartNoiseTokens: 3500, maxFoldTokens: 18000, pressureRatioCeiling: 0.42, earlyTurnStormNoiseTokens: 15000, minIntervalSec: 60, preDistillEnabled: true, subTurnEnabled: true },
      recall: { enabled: true, maxItems: 4, maxTokens: 500, minScore: 0.32 },
      pruner: { enabled: true, keepRecentToolResults: 4, triggerNoiseTokens: 12000, thresholdChars: 3000 },
      llmDistill: { enabled: true, mode: "inherit", provider: "", model: "", timeoutMs: 25000, maxTokens: 1600 },
      models: [{ provider: "deepseek", model: "deepseek-chat", label: "DeepSeek Chat" }],
      dbStats: { dbPath: "/tmp/ledger.db", dbBytes: 65536, activeMemories: 8, lockedMemories: 2, checkpoints: 3, gateEvents: 10, recallEvents: 5 },
    },
  };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) { loadedPlugin = mod.factory((name) => (name === "react" ? fakeReact : {})); },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    },
    fetch: async (url) => {
      const pathname = String(url || "").split("?")[0];
      const payload = mockApiResponses[pathname] || { ok: true };
      return {
        ok: true,
        status: 200,
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      };
    },
    AbortController,
    URLSearchParams,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  };
  vm.runInNewContext(diskClient, sandbox);
  ok(loadedPlugin && typeof loadedPlugin.apply === "function", "client.js 在 DSH ModuleLoader 中正常装载");

  let disposedCount = 0;
  const registeredComps = [];
  const fakeClientCtx = {
    slots: {
      inject(_slot, fn) {
        fn();
        return () => { disposedCount += 1; };
      },
      register(spec, comp) {
        registeredComps.push({ spec, comp });
        return () => { disposedCount += 1; };
      },
    },
    layout: { selectPanel: () => {} },
    uiWorkspace: { openSession: () => {} },
    sidebarRight: { openTab: () => {} },
    sidebarRightTabs: { register: () => () => { disposedCount += 1; } },
  };
  const dispose = loadedPlugin.apply(fakeClientCtx);
  ok(typeof dispose === "function", "client.js apply() 返回 dispose 函数");

  // 真状态 + 副作用水合渲染器：执行首帧 + useEffect 拉取 mock API + 二帧完整渲染，收集全部文本断言无早退假 Pass
  async function mountAndHydrate(RootComp, props, { forceSubTab = null, clickTitle = null } = {}) {
    const fibers = new Map();
    const collectText = (node, acc) => {
      if (node == null || typeof node === "boolean") return;
      if (typeof node === "string" || typeof node === "number") { acc.push(String(node)); return; }
      if (Array.isArray(node)) { for (const x of node) collectText(x, acc); return; }
      if (typeof node === "object") {
        if (node.props && typeof node.props.title === "string") acc.push(node.props.title);
        if (node.props && typeof node.props["aria-label"] === "string") acc.push(node.props["aria-label"]);
        if (Array.isArray(node.children)) for (const c of node.children) collectText(c, acc);
      }
    };
    const renderNode = (vnode, pathKey, depth = 0) => {
      if (!vnode || typeof vnode !== "object" || depth > 14) return vnode;
      if (Array.isArray(vnode)) return vnode.map((x, i) => renderNode(x, `${pathKey}[${i}]`, depth + 1));
      if (typeof vnode.type === "function") {
        const fKey = `${pathKey}:${vnode.type.name || "anon"}`;
        let fiber = fibers.get(fKey);
        if (!fiber) { fiber = { hooks: [], hookIdx: 0 }; fibers.set(fKey, fiber); }
        fiber.hookIdx = 0;
        const prev = activeFiber;
        activeFiber = fiber;
        let out;
        try {
          if (forceSubTab && vnode.type.name === "SessionLedgerView" && !(2 in fiber.hooks)) {
            fiber.hooks[2] = forceSubTab;
          }
          out = vnode.type(vnode.props || {});
        } finally {
          activeFiber = prev;
        }
        return renderNode(out, fKey, depth + 1);
      }
      if (Array.isArray(vnode.children)) {
        return {
          ...vnode,
          children: vnode.children.map((c, i) => renderNode(c, `${pathKey}.${i}`, depth + 1)),
        };
      }
      return vnode;
    };

    const findByTitle = (node, title) => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const x of node) { const r = findByTitle(x, title); if (r) return r; }
        return null;
      }
      if (node.props && node.props.title === title && typeof node.props.onClick === "function") return node;
      if (Array.isArray(node.children)) {
        for (const c of node.children) { const r = findByTitle(c, title); if (r) return r; }
      }
      return null;
    };

    let tree = null;
    let clicked = false;
    for (let pass = 0; pass < (clickTitle ? 5 : 3); pass++) {
      pendingEffects = [];
      tree = renderNode(fakeReact.createElement(RootComp, props), "root");
      if (clickTitle && !clicked && pass === 1) {
        const btn = findByTitle(tree, clickTitle);
        if (btn) { btn.props.onClick(); clicked = true; }
      }
      const effects = pendingEffects.slice();
      pendingEffects = [];
      for (const eff of effects) { eff(); }
      await new Promise((r) => setTimeout(r, 0));
    }
    const texts = [];
    collectText(tree, texts);
    return texts.join("\n");
  }

  const mainEntry = registeredComps.find((r) => r.spec && r.spec.name === "main");
  const convEntry = registeredComps.find((r) => r.spec && r.spec.name === "conversation.view");
  const sideEntry = registeredComps.find((r) => r.spec && r.spec.name === "sidebar.right.pane.tab");
  assert.ok(mainEntry && convEntry && sideEntry, "主工作台 / 会话顶栏 / 右侧分栏 3 个入口均已注册");

  sandbox.localStorage = { getItem: () => null, setItem: () => {} };
  const cockpitTxt = await mountAndHydrate(mainEntry.comp, mainEntry.spec.inject());
  ok(cockpitTxt.includes("0.13步回本") && cockpitTxt.includes("Usage 1/1") && cockpitTxt.includes("KV -3.00K") && cockpitTxt.includes("多轮真实净节约"),
    "CockpitView 完整数据水合渲染通过：包含多轮净节约、实测 usage、KV 折损与回本步数（非加载态假 Pass）");

  ok(cockpitTxt.includes("演化替代") && cockpitTxt.includes("换页回滚还原") && cockpitTxt.includes("排查签名"),
    "全局右侧栏默认 TimelineView 完整数据水合渲染通过：覆盖 4 类事件卡、hasMore 游标与演化/回滚标签");

  const settingsTxt = await mountAndHydrate(mainEntry.comp, mainEntry.spec.inject(), { clickTitle: "策略与模型设置" });
  ok(settingsTxt.includes("引擎：v2 原生 SQLite") && settingsTxt.includes("场景模式") && settingsTxt.includes("高级参数"),
    "SettingsModal 策略浮窗点击打开并完整水合渲染通过：包含 v2 引擎徽章、场景预设主选卡与高级参数折叠抽屉");

  const wsTxt = await mountAndHydrate(convEntry.comp, convEntry.spec.inject("ses_render_test"), { forceSubTab: "workspace" });
  ok(wsTxt.includes("↪ 替代旧版") && wsTxt.includes("🛡️ 自动保护") && wsTxt.includes("🔒 已锁定") && wsTxt.includes("旧版：使用 Redis 单节点") && wsTxt.includes("记忆注入"),
    "WorkspaceView 完整数据水合渲染通过：包含图标化演化替代/自动保护/锁定无障碍徽章、记忆注入胶囊与换页 Diff 替换明细");

  const sideTlTxt = await mountAndHydrate(sideEntry.comp, sideEntry.spec.inject("ses_render_test"), { forceSubTab: "timeline" });
  ok(sideTlTxt.includes("演化替代") && sideTlTxt.includes("换页回滚还原"),
    "右侧分栏 sidebar.right.pane.tab 下 TimelineView 完整数据水合渲染零 ReferenceError");

  dispose();
  ok(disposedCount >= 7, `dispose() 真实回收全部槽位与侧栏注册（回收 ${disposedCount} 个清理句柄）`);

  // ── 3. 同毫秒时间线复合游标分页（零漏零重） ───────────────────────────────
  console.log("\n[3] 时间线同毫秒复合游标分页");
  const store = openStore(dataDir);
  const sameTs = 1730000100000;
  for (let i = 1; i <= 5; i++) {
    store.recordGateEvent({
      sessionId: "ses_same_ms",
      verdict: "ok",
      action: "none",
      reason: `event-${i}`,
      createdAt: sameTs,
    });
  }

  const routes = new Map();
  const fakeHostCtx = {
    llm: null,
    sessions: { list: () => [], get: () => undefined },
    connection: {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec);
          return () => routes.delete(spec.path);
        },
      },
    },
  };
  registerV2Routes(fakeHostCtx, { bridgeDir: dataDir, store });

  async function callRoute(method, routePath, { query = {}, body = null } = {}) {
    const spec = routes.get(routePath);
    assert.ok(spec, `路由存在: ${routePath}`);
    const qs = Object.keys(query).length ? "?" + new URLSearchParams(query).toString() : "";
    const req = new Request(`http://localhost${routePath}${qs}`, {
      method,
      headers: body != null ? { "content-type": "application/json" } : {},
      body: body != null ? JSON.stringify(body) : undefined,
    });
    const resp = await spec.fetch(req);
    const payload = await resp.json();
    return { statusCode: resp.status, payload };
  }

  // 验证 /v2/settings POST 不再接受关闭 engineV2
  const setPost = await callRoute("POST", "/api/contextledger/v2/settings", {
    body: { engineV2: false, gateMode: "act" },
  });
  ok(setPost.statusCode === 200 && setPost.payload?.ok === true, "POST /v2/settings 正常返回");
  const setGet = await callRoute("GET", "/api/contextledger/v2/settings");
  ok(setGet.payload?.engineV2 === true, "GET /v2/settings 始终报告 engineV2=true");

  // 逐页翻阅 5 条同毫秒记录（limit=2）
  const seenKeys = [];
  let beforeTs = null;
  let beforeKeys = [];
  for (let page = 0; page < 6; page++) {
    const q = { sessionId: "ses_same_ms", limit: "2" };
    if (beforeTs != null) q.beforeTs = String(beforeTs);
    if (beforeKeys.length) q.beforeKeys = beforeKeys.join(",");
    const r = await callRoute("GET", "/api/contextledger/v2/timeline", { query: q });
    const items = r.payload?.events || [];
    for (const it of items) seenKeys.push(`${it.kind}:${it.data?.id}`);
    if (!r.payload?.hasMore) break;
    beforeTs = r.payload.nextBeforeTs;
    beforeKeys = r.payload.nextBeforeKeys || [];
  }
  const uniqKeys = new Set(seenKeys);
  ok(seenKeys.length === 5 && uniqKeys.size === 5,
    `同毫秒 5 条记录以 limit=2 游标翻页：零漏零重（共 ${seenKeys.length} 条，唯一 ${uniqKeys.size} 条）`);

  // ── 4. selectSubTurnShadowSpan 的 preserveSeqs 保护 ───────────────────────
  console.log("\n[4] selectSubTurnShadowSpan preserveSeqs 宪法段保护");
  const seqs = [];
  const evMap = new Map();
  let s = 1;
  evMap.set(s, { seq: s, type: "user/message", data: { source: { kind: "user" }, content: "请排查并修复配置" } });
  seqs.push(s++);
  for (let step = 1; step <= 12; step++) {
    const tcId = `tc_${step}`;
    evMap.set(s, {
      seq: s,
      type: "assistant/message",
      data: { message: { content: [{ type: "tool-call", id: tcId, name: "read_file", input: { path: `f${step}.js` } }] } },
    });
    seqs.push(s++);
    evMap.set(s, {
      seq: s,
      type: "tool/result",
      data: { toolCallId: tcId, content: "x".repeat(4000) },
    });
    seqs.push(s++);
  }
  const spanNoProt = selectSubTurnShadowSpan(seqs, (q) => evMap.get(q), {
    retainTailSteps: 4,
    retainTailTokens: 4000,
    minFoldSteps: 3,
  });
  ok(spanNoProt && spanNoProt.shadowedSeqs.includes(1), "无 preserveSeqs 时正常选中可折叠分段区间");

  const spanProtHead = selectSubTurnShadowSpan(seqs, (q) => evMap.get(q), {
    retainTailSteps: 4,
    retainTailTokens: 4000,
    minFoldSteps: 3,
    preserveSeqs: [1],
  });
  ok(spanProtHead && !spanProtHead.shadowedSeqs.includes(1), "preserveSeqs=[1] 保护首条用户消息不被折叠");

  const midSeq = spanNoProt.shadowedSeqs[Math.floor(spanNoProt.shadowedSeqs.length / 2)];
  const spanProtMid = selectSubTurnShadowSpan(seqs, (q) => evMap.get(q), {
    retainTailSteps: 4,
    retainTailTokens: 4000,
    minFoldSteps: 3,
    preserveSeqs: [midSeq],
  });
  ok(spanProtMid === null, `preserveSeqs=[${midSeq}] 位于区间中部时安全跳过（返回 null）`);

  // ── 5. pruneRetention() 清理超期软删记忆 ──────────────────────────────────
  console.log("\n[5] store.pruneRetention() 清理超期软删记忆并保留活跃记忆");
  const mActive = store.createMemory({ sessionId: "ses_ret", slot: "constraint", content: "永不删除的活跃约束" });
  const mOldDel = store.createMemory({ sessionId: "ses_ret", slot: "note", content: "40天前已删备忘" });
  store.updateMemory(mOldDel.id, { status: "deleted" });
  const oldTs = Date.now() - 40 * 24 * 3600 * 1000;
  const rawDb = new DatabaseSync(store.dbPath);
  rawDb.prepare("UPDATE memories SET updated_at = ? WHERE id IN (?, ?)").run(oldTs, mActive.id, mOldDel.id);
  rawDb.close();
  store.pruneRetention();
  ok(store.getMemory(mActive.id) !== null, "40 天前的 active 记忆绝不被 pruneRetention 清理");
  ok(store.getMemory(mOldDel.id) === null, "40 天前的非锁定 deleted 记忆已被 pruneRetention 清理");

  // ── 6. dsh_contract.mjs 真实宿主契约（双通道 Push 召回） ──────────────────
  console.log("\n[6] dsh_contract.mjs 真实宿主契约验证");
  fs.mkdirSync(path.join(dataDir, "data"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "data", "plugin_gate"), "on\n");
  const projDir = "/tmp/cl-contract-proj-v62";
  store.createMemory({
    sessionId: "ses_other_contract",
    projectKey: projDir,
    scope: "project",
    slot: "constraint",
    content: "支付网关回调签名必须使用 HMAC-SHA256 且校验 X-Signature-Timestamp 防重放",
    tags: ["payment", "hmac", "webhook"],
  });
  store.createMemory({
    sessionId: "ses_other_contract",
    projectKey: projDir,
    scope: "project",
    slot: "decision",
    content: "verifyWebhookSignature 在 payments/webhook_verifier.js 负责验签，严禁关闭时间戳窗口校验",
    tags: ["webhook_verifier.js", "verifyWebhookSignature"],
  });

  const ses = createDshContractSession({ id: "ses_live_contract", cwd: projDir });
  ses.pushUserTurn("请先看一下项目结构");
  ses.pushAssistantTurn("好的，我来查看。");
  ses.pushUserTurn("现在开始排查支付网关回调签名验证逻辑");

  const decStep1In = ses.buildPreStepDecision({ step: 1 });
  ok(decStep1In.messages.length === 1 && decStep1In.messages[0].content[0].text.includes("支付网关回调签名"),
    "step=1 claimed-batch 仅包含当前轮 user/message（符合真实 DSH 契约）");

  const recallMw = createPushRecall({ bridgeDir: dataDir, store, sessionFileFn: () => null });
  const decStep1Out = await recallMw.middleware(
    { agent: { session: ses }, turn: 2, step: 1 },
    async () => decStep1In,
  );
  const step1Txt = decStep1Out.messages.map((m) => JSON.stringify(m.content || "")).join("\n");
  ok(step1Txt.includes(RECALL_OPEN_TAG) && step1Txt.includes("HMAC-SHA256"),
    "step=1 通道 A 在真实宿主契约下成功召回跨会话约束");

  // turn 3: 用户发一句泛化问题未在 step=1 命中，step=2 工具读入 payments/webhook_verifier.js 且 decision.messages=[]
  ses.pushUserTurn("好，再顺手看一眼代码里的文件");
  ses.pushAssistantTurn("", [{ id: "tc_w1", name: "read_file", input: { path: "payments/webhook_verifier.js" } }]);
  ses.pushToolResult("tc_w1", "read_file", "export function verifyWebhookSignature(req) { // payments/webhook_verifier.js }");
  const decStep2In = ses.buildPreStepDecision({ step: 2 });
  ok(decStep2In.messages.length === 0, "step=2 claimed-batch 为空数组（工具结果位于 session.surface.nodes）");

  const decStep2Out = await recallMw.middleware(
    { agent: { session: ses }, turn: 3, step: 2 },
    async () => decStep2In,
  );
  const step2Txt = decStep2Out.messages.map((m) => JSON.stringify(m.content || "")).join("\n");
  ok(step2Txt.includes(RECALL_OPEN_TAG) && step2Txt.includes("verifyWebhookSignature"),
    "step=2 通道 B 在空 decision.messages 下从 session.surface 工具线索成功召回");

  store.close();
  console.log(`\n✅ smoke_v62_phase2_arch_and_client 全部通过 (${passed} 项断言)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
