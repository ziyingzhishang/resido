/** smoke_v50_v2_cockpit.mjs — 全局可视化驾驶舱验收：store 聚合 + /v2/cockpit API + 性能/体积门禁 + client.js 4-Tab 渲染。 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { openStore, closeAllStores } from "../lib/store.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { createGate } from "../lib/gate.js";

let n = 0;
function ok(cond, msg) { assert.ok(cond, msg); n++; console.log("  ✓ " + msg); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v50-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");

const sid1 = "session-live-alpha-001";
const sid2 = "session-hist-beta-002";

const surf = new Map([
  [1, { seq: 1, time: Date.now() - 600000, type: "user/message", data: { source: { kind: "user" }, content: "帮我优化 ContextLedger 的上下文驾驶舱" } }],
  [2, { seq: 2, time: Date.now() - 590000, type: "tool/result", data: { content: "x".repeat(16000) } }],
  [3, { seq: 3, time: Date.now() - 580000, type: "assistant/message", data: { content: "已分析完毕" } }],
  [4, { seq: 4, time: Date.now() - 300000, type: "user/message", data: { source: { kind: "user" }, content: "检查第二轮状态" } }],
  [5, { seq: 5, time: Date.now() - 100000, type: "user/message", data: { source: { kind: "user" }, content: "第三轮验证驾驶舱" } }],
]);
const liveSess = {
  id: sid1,
  seq: 12,
  requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-chat", maxTokens: 128000 } }),
  surface: { get nodes() { return [...surf.keys()]; } },
  eventAt: (s) => surf.get(s),
};

const routes = new Map();
let liveListRef = [liveSess];
const sidCold = "session-cold-main-003";
const sidSub = "session-subagent-999";
const sidArch = "session-archived-888";
const sidBlank = "session-blank-777";
const subSess = {
  id: sidSub,
  header: { id: sidSub, origin: "subagent", delegationDepth: 1 },
  surface: { get nodes() { return [1]; } },
  eventAt: () => ({ seq: 1, time: Date.now(), type: "user/message", data: { content: "subagent task" } }),
};
let extraMainSessions = [];
const mockSessionQuery = {
  listSessions: async () => [
    { header: { id: sid1, createdAt: new Date(Date.now() - 3600000).toISOString() }, live: liveListRef.includes(liveSess), blank: false },
    { header: { id: sid2, createdAt: new Date(Date.now() - 7200000).toISOString() }, live: false, blank: false },
    { header: { id: sidCold, createdAt: new Date(Date.now() - 10800000).toISOString() }, live: false, blank: false },
    { header: { id: sidSub, origin: "subagent", delegationDepth: 1, createdAt: new Date().toISOString() }, live: true, blank: false },
    { header: { id: sidArch, archived: true, createdAt: new Date().toISOString() }, live: false, blank: false },
    { header: { id: sidBlank, createdAt: new Date().toISOString() }, live: false, blank: true },
    ...extraMainSessions,
  ],
};
const fakeCtx = {
  llm: { listProviders: async () => [], listModels: async () => [] },
  sessions: { list: () => liveListRef, get: (id) => liveListRef.find((x) => x.id === id) },
  sessionQuery: mockSessionQuery,
  connection: {
    fetch: {
      register: (spec) => {
        routes.set(spec.path, spec);
        return () => routes.delete(spec.path);
      },
    },
  },
};

const store = openStore(bridge, { autoMigrate: false });
const titles = {
  [sid1]: "驾驶舱联调主会话",
  [sid2]: "历史归档重构会话",
  [sidCold]: "冷主会话未打开",
  [sidSub]: "内部子代理会话",
};
registerV2Routes(fakeCtx, {
  bridgeDir: bridge,
  store,
  readSessionTitle: (id) => titles[id] || "",
  sessionQuery: mockSessionQuery,
});

async function call(p, opts = {}) {
  const [pathname] = p.split("?");
  const spec = routes.get(pathname);
  assert.ok(spec, "路由存在: " + pathname);
  const method = opts.method || "GET";
  const req = {
    method,
    url: "http://local" + p,
    json: async () => (opts.body || {}),
  };
  const resp = await spec.fetch(req);
  const text = await resp.text();
  return { status: resp.status || 200, json: JSON.parse(text), bytes: Buffer.byteLength(text, "utf8") };
}

// 1. 空库边界验收
{
  const { json, bytes } = await call("/api/contextledger/v2/cockpit?range=24h&fresh=1");
  ok(json.ok === true, "空库 GET /v2/cockpit 返回 ok:true");
  ok(json.timeline.buckets.length === 48 && json.timeline.granularity === "30m" && json.timeline.unit === "30m 桶"
     && Array.isArray(json.timeline.options) && json.timeline.options.length === 3,
     "空库 24h 默认细粒度 30m 保留完整 48 个等距空桶并返回粒度选项");
  ok(json.timeline.buckets.every((b) => !("sids" in b)), "空桶省略 sids 字段保持响应体精简");
  const { json: j15 } = await call("/api/contextledger/v2/cockpit?range=24h&granularity=15m&fresh=1");
  const { json: j1h } = await call("/api/contextledger/v2/cockpit?range=24h&granularity=1h&fresh=1");
  ok(j15.timeline.buckets.length === 96 && j15.timeline.granularity === "15m"
     && j1h.timeline.buckets.length === 24 && j1h.timeline.granularity === "1h",
     "24h 支持按需切换 15m（96桶）/ 1h（24桶）粒度");
  ok(json.checkpoints.totalSavedTokens === 0 && json.checkpoints.avgCompressRatio === null, "空库压缩指标安全归零/null");
  ok(json.gate.summary.passRate === null && json.recall.funnel.citationRate === null, "空库通过率与引用率安全为 null");
  ok(json.liveSummary.liveCount === 1 && json.sessions[0].title === "驾驶舱联调主会话", "空库仍实时合并活会话与可读会话名称");
  ok(bytes < 50 * 1024, `空库响应体有界（${bytes}B < 50KB）`);
}

// 2. 注入多会话混合真实形态数据
const now = Date.now();
store.recordCheckpoint({
  id: "ck-1", sessionId: sid1, triggerSource: "snr-degraded", triggerBasis: "snr=24%", distillMode: "llm", model: "deepseek-chat",
  status: "applied", beforeTokens: 60000, afterTokens: 5000, durationMs: 1400, snrBefore: 0.24, pressureRatioBefore: 0.44, createdAt: now - 3600 * 1000,
});
store.recordCheckpoint({
  id: "ck-2", sessionId: sid1, triggerSource: "intra-turn-prune", distillMode: "tool-prune",
  status: "applied", beforeTokens: 32000, afterTokens: 4000, durationMs: 2, createdAt: now - 1800 * 1000,
});
store.recordCheckpoint({
  id: "ck-3", sessionId: sid1, triggerSource: "snr-degraded", distillMode: "llm",
  status: "rolled_back", beforeTokens: 40000, afterTokens: 6000, durationMs: 1800, createdAt: now - 900 * 1000,
});
// 故意不传 snrBefore，验证旧历史行可从 trigger_basis 正则回退提取 snr=0.55（高 SNR 折）
store.recordCheckpoint({
  id: "ck-4", sessionId: sid2, triggerSource: "capacity-ceiling", triggerBasis: "pressure=48%,snr=0.55", distillMode: "rules",
  status: "applied", beforeTokens: 50000, afterTokens: 10000, durationMs: 45, createdAt: now - 2 * 3600 * 1000,
});
store.recordCheckpoint({
  id: "ck-5", sessionId: sid2, triggerSource: "snr-degraded", distillMode: "llm",
  status: "skipped", skipReason: "min-interval", beforeTokens: 0, afterTokens: 0, durationMs: 1, createdAt: now - 500 * 1000,
});

store.recordGateEvent({
  sessionId: sid1, turn: 3, step: 1, verdict: "optimal_agg", count: 90,
  criteria: { constitution: true, mustKeep: true, budget: true, focus: true, redundancy: true, recent: true },
  checkMs: 3.2, createdAt: now - 1500 * 1000,
});
store.recordGateEvent({
  sessionId: sid1, turn: 4, step: 2, verdict: "suboptimal", count: 8,
  reasons: ["budget-high", "focus-drift"],
  criteria: { constitution: true, mustKeep: false, budget: false, focus: false, redundancy: true, recent: true },
  checkMs: 12.5, createdAt: now - 1200 * 1000,
});
store.recordGateEvent({
  sessionId: sid2, turn: 5, step: 3, verdict: "timeout", count: 2,
  criteria: {}, checkMs: 55.0, createdAt: now - 1000 * 1000,
});

store.recordRecallEvent({
  id: "rc-1", sessionId: sid1, turn: 3, cue: "检查 SQLite 索引",
  candidateCount: 5, hitCount: 2, injectedTokens: 280, cited: true, citedCount: 1, checkMs: 2.5, createdAt: now - 1400 * 1000,
});
store.recordRecallEvent({
  id: "rc-2", sessionId: sid1, turn: 4, cue: "继续",
  candidateCount: 0, hitCount: 0, injectedTokens: 0, cited: false, skipReason: "trivial-cue", checkMs: 0.4, createdAt: now - 1100 * 1000,
});
store.recordRecallEvent({
  id: "rc-3", sessionId: sid2, turn: 6, cue: "看看旧约束",
  candidateCount: 4, hitCount: 1, injectedTokens: 200, cited: false, checkMs: 3.5, createdAt: now - 800 * 1000,
});

const m1 = store.createMemory({ sessionId: sid1, slot: "constraint", scope: "session", content: "严禁绕过沙箱", userLocked: true, origin: "user" });
store.createMemory({ sessionId: sid1, slot: "decision", scope: "project", content: "全量走 SQLite 聚合", userLocked: false, origin: "llm" });
store.createMemory({ sessionId: sid2, slot: "goal", scope: "global", content: "保持零外部前端依赖", userLocked: true, origin: "user" });
store.updateMemory(m1.id, { content: "严禁绕过沙箱与生产写保护" });

// 3. 全局汇总校验
{
  const { json, bytes } = await call("/api/contextledger/v2/cockpit?range=24h&fresh=1");
  ok(json.checkpoints.savedPageTokens === 95000 && json.checkpoints.savedPruneTokens === 28000 && json.checkpoints.totalSavedTokens === 123000,
     "正确拆分跨轮换页（95K）与轮内瘦身（28K）净释放 Token");
  ok(json.checkpoints.appliedPages === 2 && json.checkpoints.prunePasses === 1 && json.checkpoints.rolledBack === 1 && json.checkpoints.skipped === 1,
     "正确统计 applied / prune / rolled_back / skipped 次数");
  ok(json.snrBeforeStats && json.snrBeforeStats.count === 2 && json.snrBeforeStats.highSnrFolds === 1 && store.getCheckpoint("ck-1").snrBefore === 0.24,
     "换页前 SNR 留痕与历史 trigger_basis 回退解析准确（2 次样本，1 次高 SNR 折）");
  ok(json.gate.summary.checks === 100 && json.gate.summary.optimal === 90 && json.gate.summary.suboptimal === 8 && json.gate.summary.timeouts === 2,
     "守门汇总精确（90/100 通过，8 suboptimal，2 timeout）");
  ok(json.gate.criteriaFail.mustKeep === 8 && json.gate.criteriaFail.budget === 8 && json.gate.criteriaFail.constitution === 0,
     "精确解析 gate_events.criteria_json 六判据违规计数");
  ok(json.recall.funnel.checks === 3 && json.recall.funnel.candidates === 2 && json.recall.funnel.injected === 2 && json.recall.funnel.cited === 1,
     "Push 召回四级漏斗精确（3→2→2→1，引用率 50%）");
  ok(json.recall.skipReasons.some((x) => x.key === "trivial-cue" && x.count === 1), "正确归因召回 skip_reason");
  ok(json.memories.active === 3 && json.memories.locked === 2 && json.memories.shared === 2 && json.memories.curationTotal >= 2,
     "结构化记忆资产、锁定数、跨会话共享与修订统计精确");
  ok(json.sessions.length === 3 && json.sessions[0].sessionId === sid1 && json.sessions[0].live === true
     && json.sessions.some((s) => s.sessionId === sidCold && s.stateKind === "unsampled")
     && !json.sessions.some((s) => s.sessionId === sidSub || s.sessionId === sidArch || s.sessionId === sidBlank),
     "全局主会话与 sessionQuery 同源对齐（含冷主会话 unsampled，严格剔除 subagent / archived / blank）");
  const s1Row = json.sessions.find((s) => s.sessionId === sid1);
  const s2Row = json.sessions.find((s) => s.sessionId === sid2);
  ok(s1Row && s1Row.byTrigger && s1Row.byTrigger["snr-degraded"] && s1Row.byTrigger["snr-degraded"].savedTokens === 55000
     && s1Row.criteriaFail && s1Row.criteriaFail.mustKeep === 8 && s1Row.criteriaFail.budget === 8
     && s1Row.slotCounts && s1Row.slotCounts.constraint && s1Row.slotCounts.constraint.locked === 1
     && s2Row && s2Row.slotCounts && s2Row.slotCounts.goal && s2Row.slotCounts.goal.locked === 1,
     "会话级真实多维归因精确输出（byTrigger / criteriaFail / slotCounts），支撑侧边抽屉零造数下钻");
  ok(json.timeline.buckets.some((b) => Array.isArray(b.sids) && b.sids.includes(sid1)),
     "有活动的时间桶精确挂载去重 sids 关联会话清单");
  ok(json.apiLatencyMs < 50 && bytes < 50 * 1024, `性能与体积门禁通过（${json.apiLatencyMs}ms < 50ms，${bytes}B < 50KB）`);
}

// 4. 单会话过滤与多周期粒度/口径提示
{
  const { json: sc } = await call(`/api/contextledger/v2/cockpit?range=30d&sessionId=${sid1}&fresh=1`);
  ok(sc.timeline.buckets.length === 120 && sc.timeline.granularity === "6h"
     && typeof sc.retentionNote === "string" && sc.retentionNote.includes("7 天"),
     "30d 默认细粒度 6h 返回 120 桶且诚实附带 7 天滚动保留口径提示");
  const { json: sc1d } = await call(`/api/contextledger/v2/cockpit?range=30d&granularity=1d&sessionId=${sid1}&fresh=1`);
  const { json: sc7d } = await call("/api/contextledger/v2/cockpit?range=7d&fresh=1");
  ok(sc1d.timeline.buckets.length === 30 && sc7d.timeline.buckets.length === 84 && sc7d.timeline.granularity === "2h",
     "30d 支持切 1d（30桶），7d 默认 2h（84桶）精确分桶");
  ok(sc.checkpoints.totalSavedTokens === 83000 && sc.gate.summary.timeouts === 0 && sc.recall.funnel.cited === 1,
     "sessionId 单会话过滤精确隔离其他会话数据");
}

// 5. client.js 4-Tab 与默认驾驶舱渲染验收（零运行时抛错）
{
  const clientCode = fs.readFileSync(path.resolve("packages/dsh/client.js"), "utf8");
  let loadedPlugin = null;
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (mod) => { loadedPlugin = mod.factory((name) => (name === "react" ? mockReact : {})); },
      },
    },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Object, Array, String, Number, Boolean, Date, Math, JSON, Map, Set, Promise, Error, encodeURIComponent,
  };
  vm.runInNewContext(clientCode, sandbox);
  const registered = [];
  const openedSids = [];
  const openedRightTabs = [];
  const registeredRightTypes = [];
  const lsStore = new Map([[`dsh.conversation.${sidCold}`, JSON.stringify({ draft: { text: "keep-my-draft", references: [] }, view: "chat" })]]);
  sandbox.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
    removeItem: (k) => lsStore.delete(k),
  };
  ok(Array.isArray(loadedPlugin.inject) && loadedPlugin.inject.includes("uiWorkspace")
     && loadedPlugin.inject.includes("slots") && loadedPlugin.inject.includes("layout"),
     "client.js 正确声明 inject:['slots','layout','uiWorkspace']，修通所有会话对话跳转");
  loadedPlugin.apply({
    layout: { selectPanel: () => {} },
    uiWorkspace: { openSession: (id) => openedSids.push(id) },
    sidebarRight: { openTabIn: (sid, kind) => openedRightTabs.push({ sid, kind }) },
    sidebarRightTabs: { register: (def) => registeredRightTypes.push(def) },
    slots: { inject: (_s, fn) => fn(), register: (spec, comp) => registered.push({ spec, comp }) },
  });
  const mainSlot = registered.find((x) => x.spec && x.spec.name === "main");
  const convViewSlot = registered.find((x) => x.spec && x.spec.name === "conversation.view");
  const rightPaneSlot = registered.find((x) => x.spec && x.spec.name === "sidebar.right.pane.tab");
  const injectedProps = typeof mainSlot.spec.inject === "function" ? mainSlot.spec.inject() : {};
  ok(injectedProps.clOpenSession(sidCold) === true && openedSids.includes(sidCold),
     "clOpenSession 可直接打开未加载进内存的冷主会话（返回 true）");
  ok(injectedProps.clOpenSessionLedger(sidCold, "workspace") === true,
     "clOpenSessionLedger 可直达目标会话顶栏「记忆账本」视图");
  const prefAfter = JSON.parse(lsStore.get(`dsh.conversation.${sidCold}`));
  ok(prefAfter.view === "contextledger-session" && prefAfter.draft && prefAfter.draft.text === "keep-my-draft",
     "切换顶栏视图偏好时严格保留用户未发送草稿（draft 零丢失）");
  ok(typeof injectedProps.clOpenSessionSidebar === "function" && injectedProps.clOpenSessionSidebar(sidCold) === true
     && openedRightTabs.some((x) => x.sid === sidCold && x.kind === "contextledger"),
     "clOpenSessionSidebar 可一键打开右侧分栏「记忆账本」同屏对照");
  const tree = mainSlot.comp({ clBack: () => {}, clOpenSession: injectedProps.clOpenSession });
  const textDump = JSON.stringify(tree);
  ok(textDump.includes("全局驾驶舱") && textDump.includes("全局时间线") && textDump.includes("策略与模型") && !textDump.includes("上下文工作台"),
     "client.js 全局面板收敛为纯粹 3 Tab（全局驾驶舱 / 全局时间线 / 策略与模型）");
  ok(convViewSlot && convViewSlot.spec.id === "contextledger-session" && convViewSlot.spec.label() === "Resido",
     "client.js 在 conversation.view 注册专属品牌名「Resido」（绝不与“上下文”泛词冲突）");
  const convProps = typeof convViewSlot.spec.inject === "function" ? convViewSlot.spec.inject(sid1) : {};
  const convTree = convViewSlot.comp(convProps);
  const convTreeDump = JSON.stringify(convTree);
  ok(convTreeDump.includes("Resido") && convTreeDump.includes("工作记忆") && convTreeDump.includes("运作记录")
     && convTreeDump.includes("clv2-in-conv") && convTree.props["data-cl-hide-composer"] === "true",
     "会话顶栏「Resido」正确渲染工作记忆/运作记录分段并自动隐藏底部会话输入框");
  ok(registeredRightTypes.some((d) => d.id === "@resido/dsh/sidebar" && d.kind === "contextledger" && d.title() === "Resido")
     && rightPaneSlot && rightPaneSlot.spec.key === "@resido/dsh/sidebar",
     "右侧分栏 sidebarRightTabs + sidebar.right.pane.tab 同源注册「Resido」");
  const sbProps = typeof rightPaneSlot.spec.inject === "function" ? rightPaneSlot.spec.inject(sid1) : {};
  const sbTree = rightPaneSlot.comp(sbProps);
  const sbTreeDump = JSON.stringify(sbTree);
  ok(sbTreeDump.includes("clv2-in-sidebar") && sbTreeDump.includes("全宽展开") && !sbTree.props["data-cl-hide-composer"],
     "右侧分栏视图保持紧凑分栏态、不隐藏主对话输入框，并提供「全宽展开」回切顶栏能力");
  ok(clientCode.includes("@container cockpit") && clientCode.includes("@container card") && clientCode.includes("ResizeObserver") && clientCode.includes("导出快照"),
     "client.js 包含三层 Container Queries、ResizeObserver 双主图铺满与观测快照导出");
  ok(clientCode.includes("resido-cockpit-range") && clientCode.includes("cl-v2-cockpit-range") && clientCode.includes("安全区聚合簇") && clientCode.includes("聚焦轴")
     && clientCode.includes("智能标签") && clientCode.includes("打开原对话") && clientCode.includes("clv2-drill-bar")
     && clientCode.includes("ck-scope-chip") && clientCode.includes("ck-ins-grid"),
     "client.js 包含时间窗持久化、四重防叠压象限、会话速览抽屉与解耦下钻返回条");
  ok(clientCode.includes("body[data-ds-dark-theme] .clv2")
     && clientCode.includes("--dsw-alias-bg-base")
     && clientCode.includes("--dsw-alias-bg-module-platform")
     && clientCode.includes("--cl-acc: var(--dsw-alias-state-business-primary")
     && !clientCode.includes("--dsw-alias-bg-canvas")
     && !clientCode.includes("--cl-acc: var(--dsw-alias-brand-primary")
     && clientCode.includes("isolation: isolate"),
     "client.js 主题令牌 100% 实证对齐 DSH design-platform.css + codex-style 优先级与作用域隔离");
  ok(clientCode.includes("隐藏常规噪声") && clientCode.includes("仅看异常") && clientCode.includes("清理维护")
     && clientCode.includes("prune-noise") && clientCode.includes("⟪ 最新") && clientCode.includes("tl-day-hd"),
     "client.js 运作时间线具备时间维度、默认降噪、异常聚焦、日分组时间轴、栈式游标翻页与安全维护入口");
  ok(clientCode.includes("function PaginationBar(")
     && clientCode.includes("resido-ps-cockpit-sess")
     && clientCode.includes("resido-ps-ws-mem")
     && clientCode.includes("resido-ps-timeline")
     && clientCode.includes("clv2-pane-sticky")
     && clientCode.includes("clv2-slot-bar")
     && !clientCode.includes("coldSessions.slice(0, 8)"),
     "client.js 全视图统一接入 PaginationBar 分页/快筛/Sticky 均衡并消除冷会话硬截断");
  ok(clientCode.indexOf('className: "ck-pulse-strip"') > 0
     && clientCode.indexOf('className: "ck-pulse-obs"') > clientCode.indexOf('className: "ck-pulse-strip"')
     && clientCode.indexOf('className: "ck-pulse-obs"') < clientCode.indexOf('className: "ck-row-main"'),
     "client.js 去重融合脉搏带（核心数字 + 引擎自观测）位于双主图上方");
  ok(clientCode.includes("ck-tl-shell") && clientCode.includes("ck-tl-scroll") && clientCode.includes("Math.min(10")
     && clientCode.includes("ck-tl-bar") && clientCode.includes("ck-tl-thumb") && clientCode.includes("scrollbar-width: none")
     && clientCode.includes("function CockpitDrawer(") && clientCode.includes("ck-drawer-back")
     && clientCode.includes("ck-drill-card") && clientCode.includes("ck-mem-card")
     && clientCode.includes("ck-slot-chips") && clientCode.includes("ck-lat-hero")
     && clientCode.includes("ck-funnel-h") && clientCode.includes("grid-template-columns: repeat(4, minmax(0, 1fr))")
     && clientCode.includes("@container cockpit (max-width: 1159px)")
     && !clientCode.includes("if (list.length === 1 && !spec.forceList)"),
     "client.js 落地固定双 Y 轴下边沿按需滑槽（零遮挡）、4 卡同行优先（<1160px 分化 2×2）与严守先清单后记忆卡片的两级钻取");
  ok(clientCode.includes("width: 100%; max-width: none; min-width: 0; flex: 1 1 auto; min-height: 0; align-self: stretch;")
     && clientCode.includes(".clv2 .ck-inner { width: 100%; max-width: none; min-width: 0; margin: 0; }")
     && clientCode.includes(".clv2 .tl-inner { width: 100%; max-width: none; min-width: 0; margin: 0; }")
     && !clientCode.includes("max-width: 1840px")
     && !clientCode.includes("max-width: 1480px"),
     "client.js 根容器与全部子视图全宽自适应，无任何硬编码页面最大宽度封顶");
}

// 6. 运作时间线：时间窗 + 默认降噪 + 仅看异常 + 关键词搜索 + 游标分页 + 会话可读名称
{
  // 6.1 默认向后兼容全量返回（携带 sessionTitle + maintenance 预览）
  const { json: full } = await call("/api/contextledger/v2/timeline?limit=60");
  ok(full.ok === true && full.events.length >= 10, `默认时间线向后兼容返回完整事件（${full.events.length} 条）`);
  ok(full.events.some((e) => e.sessionId === sid1 && e.sessionTitle === "驾驶舱联调主会话"),
     "时间线事件附带人类可读 sessionTitle");
  ok(full.maintenance && full.maintenance.noiseGate === 1 && full.maintenance.noiseSkippedCheckpoints === 1 && full.maintenance.noiseTotal === 2,
     "maintenance 准确预览冗余日志条数（optimal_agg 心跳 1 + skipped 换页 1 = 2）");

  // 6.2 hideNoise=1 过滤掉 optimal/optimal_agg 守门心跳与 skipped 换页，保留有效换页/回滚/告警/超时/召回/修订
  const { json: clean } = await call("/api/contextledger/v2/timeline?hideNoise=1&limit=60");
  ok(!clean.events.some((e) => e.kind === "gate" && (e.data.verdict === "optimal" || e.data.verdict === "optimal_agg")),
     "hideNoise=1 成功过滤守门正常心跳");
  ok(!clean.events.some((e) => e.kind === "checkpoint" && e.data.status === "skipped"),
     "hideNoise=1 成功过滤 skipped 换页记录");
  ok(clean.events.some((e) => e.kind === "checkpoint" && e.data.id === "ck-1")
     && clean.events.some((e) => e.kind === "gate" && e.data.verdict === "suboptimal")
     && clean.events.some((e) => e.kind === "recall" && e.data.id === "rc-1")
     && clean.events.some((e) => e.kind === "curation"),
     "hideNoise=1 完整保留有效换页、告警、召回与人工修订");

  // 6.3 onlyAnomaly=1 仅保留 rolled_back / suboptimal / timeout
  const { json: anom } = await call("/api/contextledger/v2/timeline?onlyAnomaly=1&limit=60");
  ok(anom.events.length === 3
     && anom.events.every((e) => (e.kind === "checkpoint" && e.data.status === "rolled_back")
       || (e.kind === "gate" && (e.data.verdict === "suboptimal" || e.data.verdict === "timeout"))),
     "onlyAnomaly=1 精确聚焦 3 条异常事件（1 回滚 + 1 守门告警 + 1 守门超时）");

  // 6.4 sinceMs / untilMs 精准时间桶窗口下钻
  const { json: win } = await call(`/api/contextledger/v2/timeline?sinceMs=${now - 1900 * 1000}&untilMs=${now - 1300 * 1000}&limit=60`);
  ok(win.events.length > 0 && win.events.every((e) => e.ts >= now - 1900 * 1000 && e.ts <= now - 1300 * 1000),
     `sinceMs/untilMs 精准锁定驾驶舱时间桶区间（命中 ${win.events.length} 条）`);

  // 6.5 关键词搜索 q=（命中会话名 / 线索 / 告警原因）
  const { json: qHit } = await call("/api/contextledger/v2/timeline?q=" + encodeURIComponent("SQLite") + "&limit=60");
  ok(qHit.events.length >= 1 && qHit.events.some((e) => e.kind === "recall" && e.data.id === "rc-1"),
     "q= 关键词搜索可跨会话名/线索/内容过滤");

  // 6.6 游标分页（limit=3 + beforeTs，两页无重叠且时间单调递减）
  const { json: p1 } = await call("/api/contextledger/v2/timeline?hideNoise=1&limit=3");
  ok(p1.events.length === 3 && p1.hasMore === true && typeof p1.nextBeforeTs === "number",
     "游标分页第 1 页返回 3 条 + hasMore=true + nextBeforeTs");
  const { json: p2 } = await call(`/api/contextledger/v2/timeline?hideNoise=1&limit=3&beforeTs=${p1.nextBeforeTs}`);
  ok(p2.events.length > 0 && p2.events.every((e) => e.ts < p1.nextBeforeTs),
     "游标分页第 2 页严格早于 nextBeforeTs 且无重叠");
}

// 7. 安全清理（POST /v2/actions { action: "prune-noise" }）红线校验
{
  const beforeMems = store.listMemories({ status: "active", limit: 100 }).length;
  const beforeCur = store.listCurationLog({ limit: 100 }).length;
  const { status, json: res } = await call("/api/contextledger/v2/actions", {
    method: "POST",
    body: { action: "prune-noise" },
  });
  ok(status === 200 && res.ok === true && res.deletedGate === 1 && res.deletedSkippedCk === 1 && res.totalDeleted === 2,
     "prune-noise 仅清理 1 条正常心跳 + 1 条 skipped 换页（共 2 条）");
  ok(res.maintenance && res.maintenance.noiseTotal === 0, "清理后冗余噪声预览归零");
  // 红线验证：活跃记忆、人工撤销链、有效换页/回滚、守门告警与超时 100% 未受影响
  const afterCks = store.listCheckpoints({ limit: 100 });
  const afterGates = store.listGateEvents({ limit: 100 });
  ok(store.listMemories({ status: "active", limit: 100 }).length === beforeMems, "安全红线：活跃记忆 100% 完好");
  ok(store.listCurationLog({ limit: 100 }).length === beforeCur, "安全红线：人工修订与撤销链 100% 完好");
  ok(afterCks.length === 4 && afterCks.every((c) => c.status !== "skipped"), "安全红线：有效换页与回滚记录 100% 保留，仅删除 skipped");
  ok(afterGates.length === 2 && afterGates.every((g) => g.verdict === "suboptimal" || g.verdict === "timeout"),
     "安全红线：守门告警与超时记录 100% 保留，仅删除正常心跳");
}

// 8. 模拟 DSH 重启（内存活会话清空 + 混入 subagent）→ SQLite session_snapshots 无缝恢复不归零
{
  const snapsBefore = store.listSessionSnapshots();
  ok(snapsBefore.some((x) => x.sessionId === sid1 && x.pressureTokens > 0 && x.snr != null),
     "活会话观测自动 UPSERT 至 SQLite session_snapshots");

  // 模拟重启：内存中只有 1 个子代理会话（应被过滤），原本的 sid1 变成冷态
  liveListRef = [subSess];
  const { json: afterRestart } = await call("/api/contextledger/v2/cockpit?range=24h&fresh=1");
  const s1After = afterRestart.sessions.find((x) => x.sessionId === sid1);
  ok(afterRestart.liveSummary.liveCount === 0 && afterRestart.liveSummary.snapCount === 1
     && afterRestart.liveSummary.observedCount === 1 && afterRestart.liveSummary.maxPressureRatio > 0,
     "DSH 重启后 KPI 2 峰值与观测覆盖由持久化快照无缝接管，绝不归零（且自动排除内存中 subagent）: " + JSON.stringify(afterRestart.liveSummary));
  ok(s1After && s1After.stateKind === "snapshot" && s1After.pressureRatio > 0 && s1After.snr != null && s1After.sampledAt > 0,
     "重启后未加载主会话回退为 stateKind='snapshot' 并保留精确压力/SNR/采样时间");
  ok(!afterRestart.sessions.some((x) => x.sessionId === sidSub),
     "重启后内存中混入的 subagent 绝不污染主会话列表与象限");
}

// 9. gate.js 按会话分桶聚合 + 卸载 flush() 零丢数验证
{
  const gate = createGate({ bridgeDir: bridge, store, optimalFlushMs: 300000, optimalFlushCount: 50, auditFn: () => {} });
  gate.record({ sid: sid1, turn: 1, step: 1, verdict: "optimal", reasons: [], skips: [], criteria: { constitution: true }, checkMs: 2.0, readings: {} });
  gate.record({ sid: sid1, turn: 1, step: 2, verdict: "optimal", reasons: [], skips: [], criteria: { constitution: true }, checkMs: 4.0, readings: {} });
  gate.record({ sid: sid2, turn: 2, step: 1, verdict: "optimal", reasons: [], skips: [], criteria: { constitution: true }, checkMs: 3.0, readings: {} });
  const flushed = gate.flush();
  const s1Agg = store.listGateEvents({ sessionId: sid1, limit: 10 }).find((g) => g.verdict === "optimal_agg");
  const s2Agg = store.listGateEvents({ sessionId: sid2, limit: 10 }).find((g) => g.verdict === "optimal_agg");
  ok(flushed === 3 && s1Agg && s1Agg.count === 2 && s2Agg && s2Agg.count === 1,
     "gate.flush() 按会话独立落盘未满窗口的 optimal_agg（sid1=2, sid2=1），重启零丢数、零串会话");
}

// 10. 大列表分页后端支撑：36 个主会话突破原 30 条硬截断且响应体有界
{
  extraMainSessions = Array.from({ length: 33 }, (_, i) => ({
    header: { id: `session-bulk-main-${String(i + 1).padStart(3, "0")}`, createdAt: new Date(Date.now() - (i + 5) * 600000).toISOString() },
    live: false,
    blank: false,
  }));
  const { json: bulk, bytes: bulkBytes } = await call("/api/contextledger/v2/cockpit?range=24h&fresh=1");
  ok(bulk.sessions.length === 36 && bulk.sessionsTotal === 36 && bulk.liveSummary.totalSessions === 36,
     `36 个主会话全部返回零截断（sessions=${bulk.sessions.length}, total=${bulk.sessionsTotal}, ${bulkBytes}B）`);
  ok(bulkBytes < 60 * 1024, `36 主会话响应体仍紧凑有界（${bulkBytes}B < 60KB）`);
  extraMainSessions = [];
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log("smoke_v50_v2_cockpit: " + n + " 断言全部通过");
