/** smoke_v46_v2_workbench.mjs — Milestone 3 验收：v2 9 条 HTTP API + client.js 3 视图工作台单入口与渲染测试。 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { openStore, closeAllStores } from "../lib/store.js";
import { createDistiller } from "../lib/distill.js";
import { createGate } from "../lib/gate.js";
import { registerV2Routes } from "../lib/v2_api.js";

let n = 0;
function ok(cond, msg) { assert.ok(cond, msg); n++; console.log("  ✓ " + msg); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v46-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");

const sid = "session-v46-live";
const sessPath = path.join(tmp, sid, "session.v4.jsonl.zstd");
fs.mkdirSync(path.dirname(sessPath), { recursive: true });
fs.writeFileSync(sessPath, "snapshot-original-bytes");

const surf = new Map([
  [1, { seq: 1, time: 1700000001000, type: "user/message", data: { source: { kind: "user" }, content: "旧需求一：去掉双会话耦合" } }],
  [2, { seq: 2, time: 1700000002000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "好的，将双会话从核心工作台移除" }] } } }],
  [3, { seq: 3, time: 1700000003000, type: "user/message", data: { source: { kind: "user" }, content: "旧需求二：加内联编辑" } }],
  [4, { seq: 4, time: 1700000004000, type: "user/message", data: { source: { kind: "user" }, content: "当前轮一：验证 API" } }],
  [5, { seq: 5, time: 1700000005000, type: "user/message", data: { source: { kind: "user" }, content: "当前轮二：验证前端" } }],
]);
let nextSeq = 50;
const liveSess = {
  id: sid,
  get seq() { return nextSeq; },
  requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-v4-flash", maxTokens: 128000 } }),
  surface: { get nodes() { return [...surf.keys()]; } },
  eventAt: (s) => surf.get(s),
  append(type, data, meta) {
    const seq = nextSeq++;
    const ev = { type, seq, time: Date.now(), data, meta };
    const op = meta && meta.surfaceOp;
    if (op && op.op === "replace") {
      const keys = [...surf.keys()];
      const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
      if (i >= 0 && j >= i) {
        for (const k of keys.slice(i, j + 1)) surf.delete(k);
        surf.set(seq, ev);
      }
    }
    return ev;
  },
};

const routes = new Map();
const mockLlm = {
  async listProviders() { return [{ id: "ifoohoo" }]; },
  async listModels() { return [{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }]; },
  async prepareCall(proposed, _sig, configure) {
    return {
      config: configure(proposed, { reasoning: { efforts: [{ id: "off" }, { id: "high" }], defaultEffort: "high" } }),
      async *stream() {
        yield {
          type: "text-delta",
          text: JSON.stringify({
            goal: "完成 3 视图工作台与 SQLite 底座验证",
            constraints: ["双会话对比与核心逻辑彻底解耦"],
            decisions: ["全部走 /api/contextledger/v2/*"],
            progress: ["已实现 v2_api.js"],
            open_issues: [],
            next_step: "重启 DSH 实机验收",
          }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
  },
};
const fakeCtx = {
  llm: mockLlm,
  sessions: {
    list: () => [liveSess],
    get: (id) => (id === sid ? liveSess : undefined),
  },
  connection: {
    fetch: {
      register: (spec) => {
        assert.ok(!routes.has(spec.path), "路由路径唯一: " + spec.path);
        routes.set(spec.path, spec);
        return () => routes.delete(spec.path);
      },
    },
  },
};

const store = openStore(bridge);
const mkFn = () => ({ status: "ok", dir: tmp, header: "〔未结事项·必保留〕", lines: ["  - [WI-1|working] 验收测试"], markers: ["[WI-1|working]"], items: [{ kind: "WI", id: "WI-1", state: "working", title: "验收测试" }], total: 1, shown: 1 });
const dist = createDistiller({ bridgeDir: bridge, config: { distillCheckpoint: true }, store, mustKeepFn: mkFn, sessionFileFn: () => sessPath, defer: (fn) => fn(), llm: mockLlm });
const gate = createGate({ bridgeDir: bridge, store, mustKeepFn: mkFn, sessionFileFn: () => sessPath });

registerV2Routes(fakeCtx, {
  bridgeDir: bridge, store, distillerRef: () => dist, gateRef: () => gate,
  readSessionTitle: () => "测试活会话", mustKeepFn: mkFn,
});

const primaryRoutes = [...routes.keys()].filter((p) => p.startsWith("/api/resido/v2/"));
const legacyRoutes = [...routes.keys()].filter((p) => p.startsWith("/api/contextledger/v2/"));
ok(primaryRoutes.length === 13 && legacyRoutes.length === 13 && routes.size === 26,
   "成功注册 13 条主路由 /api/resido/v2/* + 13 条兼容别名 /api/contextledger/v2/*（含 live-pulse、savings 与 hygiene，无路径冲突）");

async function call(p, method = "GET", body = null) {
  const [pathname] = p.split("?");
  const spec = routes.get(pathname);
  assert.ok(spec, "路由存在: " + pathname);
  const req = {
    method,
    url: "http://local" + p,
    json: async () => body,
  };
  const resp = await spec.fetch(req);
  return JSON.parse(await resp.text());
}

// 1. GET /v2/sessions（主路由 + 旧兼容路由双验证）
const rSess = await call("/api/resido/v2/sessions");
const rSessLegacy = await call("/api/contextledger/v2/sessions");
ok(rSess.ok && rSessLegacy.ok && rSess.sessions.length === 1 && rSess.sessions[0].live === true && rSess.sessions[0].title === "测试活会话",
   "GET /api/resido/v2/sessions 与兼容路由 /api/contextledger/v2/sessions 均正确合并活会话与标题");

// 2. POST /v2/memories + /v2/memories/act + /v2/memories/undo
const rNew = await call("/api/contextledger/v2/memories", "POST", {
  sessionId: sid, slot: "constraint", scope: "session", content: "工作台禁止使用 window.prompt", sourceSeqs: [1, 2],
});
ok(rNew.ok && rNew.memory.userLocked === true, "POST /v2/memories 新建人工锁定记忆");

const rEdit = await call("/api/contextledger/v2/memories/act", "POST", {
  id: rNew.memory.id, action: "edit", content: "工作台所有交互必须内联，禁止 window.prompt",
});
ok(rEdit.ok && rEdit.memory.content.includes("所有交互必须内联"), "POST /v2/memories/act 内联编辑生效");

const rUndo = await call("/api/contextledger/v2/memories/undo", "POST", { sessionId: sid });
ok(rUndo.ok && store.getMemory(rNew.memory.id).content === "工作台禁止使用 window.prompt", "POST /v2/memories/undo 原子撤销生效");

// 3. GET /v2/source（O(1) 内存原文溯源）
const rSrc = await call(`/api/contextledger/v2/source?sessionId=${sid}&seqs=1,2`);
ok(rSrc.ok && rSrc.live === true && rSrc.items.length === 2 && rSrc.items[0].text.includes("去掉双会话耦合"),
   "GET /v2/source 经 ctx.sessions 内存 O(1) 溯源原始对话");

// 4. POST /v2/actions（distill-now → GET /v2/workspace 看 Diff → rollback）
const rAct = await call("/api/contextledger/v2/actions", "POST", { action: "distill-now", sessionId: sid });
ok(rAct.ok && rAct.applied === true && rAct.distillMode === "llm", "POST /v2/actions distill-now 成功执行一次 LLM 蒸馏换页");

const rWs = await call(`/api/contextledger/v2/workspace?sessionId=${sid}`);
ok(rWs.ok && rWs.latestCheckpoint && rWs.latestCheckpoint.diff && rWs.latestCheckpoint.diff.added.length === 5
   && rWs.memories.some((m) => m.id === rNew.memory.id),
   "GET /v2/workspace 完整返回结构化记忆、Diff、必保留区与健康态");

const rTl = await call(`/api/contextledger/v2/timeline?sessionId=${sid}`);
ok(rTl.ok && rTl.events.some((e) => e.kind === "checkpoint") && rTl.events.some((e) => e.kind === "curation"),
   "GET /v2/timeline 返回换页与人工修订统一时间轴");

// 5. GET/POST /v2/settings
const rSetGet = await call("/api/contextledger/v2/settings");
ok(rSetGet.ok && rSetGet.models.length === 1 && rSetGet.engineV2 === true, "GET /v2/settings 返回模型列表与 v2 状态");
const rSetPost = await call("/api/contextledger/v2/settings", "POST", {
  gateMode: "check",
  cadence: { enabled: true, turns: 8 },
  llmDistill: { enabled: true, mode: "custom", provider: "ifoohoo", model: "deepseek-v4-flash", timeoutMs: 20000, maxTokens: 1800 },
});
ok(rSetPost.ok && rSetPost.gateMode === "check" && rSetPost.cadence.turns === 8 && rSetPost.llmDistill.model === "deepseek-v4-flash",
   "POST /v2/settings 统一保存守门档位、节奏与 LLM 蒸馏配置");

// 6. client.js 装载验证：单一侧边栏入口、无 twin 耦合、无语法/渲染异常
{
  const clientCode = fs.readFileSync(path.resolve("packages/dsh/client.js"), "utf8");
  let loadedPlugin = null;
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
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
  ok(loadedPlugin && typeof loadedPlugin.apply === "function", "client.js 成功通过 DSH ModuleLoader 装载");

  const registeredSlots = [];
  const clientCtx = {
    layout: { selectPanel: () => {} },
    uiWorkspace: { openSession: () => {} },
    slots: {
      inject: (_slot, fn) => fn(),
      register: (spec, comp) => registeredSlots.push({ spec, comp }),
    },
  };
  loadedPlugin.apply(clientCtx);
  const sidebarSlots = registeredSlots.filter((s) => s.spec && s.spec.name === "sidebar.panellist");
  const mainSlots = registeredSlots.filter((s) => s.spec && s.spec.name === "main");
  ok(sidebarSlots.length === 1 && sidebarSlots[0].spec.id === "contextledger-console"
     && !registeredSlots.some((s) => String(s.spec && (s.spec.id || s.spec.key)).includes("twin")),
     "client.js 侧边栏收敛为单一入口（ContextLedger 工作台），与双会话对比完全解耦");
  ok(mainSlots.length === 1, "main slot 仅注册 1 个顶层工作台组件");

  // 直接执行顶层组件渲染函数验证无运行时抛错
  const tree = mainSlots[0].comp({ clBack: () => {}, clOpenSession: () => {} });
  ok(tree && tree.props && tree.props.className === "clv2", "ContextLedgerWorkbench 顶层组件渲染成功无异常");
}

closeAllStores();
console.log("smoke_v46_v2_workbench: " + n + " 断言全部通过");
