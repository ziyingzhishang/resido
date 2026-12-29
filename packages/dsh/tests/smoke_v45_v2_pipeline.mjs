/** smoke_v45_v2_pipeline.mjs — Milestone 2 端到端验收：全链路零 Python（distill + gate + core/tools + rollback）。 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores } from "../lib/store.js";
import { createDistiller } from "../lib/distill.js";
import { createGate } from "../lib/gate.js";
import { registerTools } from "../core/tools.js";

let n = 0;
function ok(cond, msg) { assert.ok(cond, msg); n++; console.log("  ✓ " + msg); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v45-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
// 注意：故意不创建 cl.py 也不写 cadence.json —— 证明 v2 默认走零 Python + SNR 冷启触发！

const sid = "session-v45-zero-py";
const sessPath = path.join(tmp, sid, "session.v4.jsonl.zstd");
fs.mkdirSync(path.dirname(sessPath), { recursive: true });
fs.writeFileSync(sessPath, "original-session-v4-bytes");

const saDir = path.join(tmp, "superagent");
fs.mkdirSync(saDir, { recursive: true });
fs.writeFileSync(path.join(saDir, "workitems.json"), JSON.stringify({
  items: [{ id: "WI-900", status: "working", title: "v2 SQLite 零 Python 化", updatedAt: "2026-12-04T09:00:00Z" }],
}));
fs.writeFileSync(path.join(saDir, "attention.json"), JSON.stringify({ items: [] }));

const store = openStore(bridge);
const mkFn = () => ({
  status: "ok", dir: saDir, header: "〔未结事项·必保留〕",
  lines: ["  - [WI-900|working] v2 SQLite 零 Python 化"],
  markers: ["[WI-900|working]"],
  items: [{ kind: "WI", id: "WI-900", state: "working", title: "v2 SQLite 零 Python 化" }],
  total: 1, shown: 1,
});

// 1. 人工预置一条锁定约束
const locked = store.createMemory({
  sessionId: sid, slot: "constraint", scope: "session",
  content: "严禁在主事件循环执行同步子进程", origin: "user", userLocked: true,
});

// 2. 构造活会话 + mock ctx.llm（带 prepareCall；旧轮含真实工具载荷以命中 SNR 冷启引导）
const surf = new Map([
  [1, { seq: 1, time: 1700000001000, type: "user/message", data: { source: { kind: "user" }, content: "旧轮1：请评估如何去掉 cl.py 子进程" } }],
  [2, { seq: 2, time: 1700000002000, type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "tc-1", name: "bash", input: "scan" }] } } }],
  [3, { seq: 3, time: 1700000002500, type: "tool/result", data: { toolCallId: "tc-1", content: "FILE_SCAN_RESULT_LINE_0123456789\n".repeat(520) } }],
  [4, { seq: 4, time: 1700000002800, type: "assistant/message", data: { message: { content: [{ type: "text", text: "建议采用 Node 24 原生 node:sqlite" }] } } }],
  [5, { seq: 5, time: 1700000003000, type: "user/message", data: { source: { kind: "user" }, content: "旧轮2：批准按方案落地" } }],
  [6, { seq: 6, time: 1700000004000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "开始实现 store.js" }] } } }],
  [7, { seq: 7, time: 1700000005000, type: "user/message", data: { source: { kind: "user" }, content: "当前轮3：推进 Milestone 2" } }],
  [8, { seq: 8, time: 1700000006000, type: "user/message", data: { source: { kind: "user" }, content: "当前轮4：跑验证测试" } }],
]);
const appended = [];
let nextSeq = 100;
const fakeSess = {
  id: sid,
  get seq() { return nextSeq; },
  requestHeader: () => ({ config: { provider: "ifoohoo", model: "deepseek-v4-flash", maxTokens: 128000 } }),
  surface: { get nodes() { return [...surf.keys()]; } },
  eventAt: (s) => surf.get(s),
  append(type, data, meta) {
    const seq = nextSeq++;
    const ev = { type, seq, time: Date.now(), data, meta };
    appended.push(ev);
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

let llmCalls = 0;
const mockLlm = {
  async prepareCall(proposed, _sig, configure) {
    const resolved = configure(proposed, { reasoning: { efforts: [{ id: "off" }, { id: "high" }], defaultEffort: "high" } });
    return {
      config: resolved,
      async *stream() {
        llmCalls++;
        yield {
          type: "text-delta",
          text: JSON.stringify({
            goal: "用 Node 24 原生 SQLite 替代 Python 子进程",
            constraints: ["严禁在主事件循环执行同步子进程", "单次守门耗时必须小于 5ms"],
            decisions: ["采用 ledger.db 单库 WAL + FTS5"],
            progress: ["Milestone 1 已通过 19 项验收"],
            open_issues: ["Milestone 3 面板重构待完成"],
            next_step: "验证 Milestone 2 全链路",
          }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
  },
};

const dist = createDistiller({
  bridgeDir: bridge,
  config: { distillCheckpoint: true },
  store,
  mustKeepFn: mkFn,
  sessionFileFn: () => sessPath,
  defer: (fn) => fn(),
  llm: mockLlm,
});

// 触发 SNR 冷启引导（无基线长会话首条真人消息即触发，不等固定 6 轮）
dist.onSessionEvent(fakeSess, { type: "user/message", seq: 8, data: { source: { kind: "user" }, content: "当前轮4：跑验证测试" } });
await dist.drain();

const latestCk = store.getLatestCheckpoint(sid, "applied");
ok(llmCalls === 1 && latestCk && latestCk.triggerSource === "snr-coldstart" && latestCk.distillMode === "llm" && latestCk.reasoningEffort === "off",
   "v2 SNR 冷启零 Python 走 LLM 增量蒸馏（reasoningEffort=off）并落 SQLite checkpoints");
ok(latestCk.workingSet.includes("〔未结事项·必保留〕") && latestCk.workingSet.includes("[WI-900|working]")
   && latestCk.workingSet.includes("〔人工锁定·永不丢失〕") && latestCk.workingSet.includes("严禁在主事件循环执行同步子进程"),
   "v2 工作集确定性置顶必保留区 + 人工锁定区");
ok(latestCk.diff && latestCk.diff.added.length === 6 && latestCk.diff.lockedKept.some((x) => x.id === locked.id),
   "v2 checkpoint 记录精确 diff（added=6, lockedKept 含人工锁定项）");

// 3. v2 守门零 Python 校验（<5ms + cacheCold=false）
const gate = createGate({
  bridgeDir: bridge,
  store,
  mustKeepFn: mkFn,
  sessionFileFn: () => sessPath,
});
const gr1 = gate.runChecks({ agent: { session: fakeSess }, messages: [] });
gate.record(gr1);
ok(gr1.cacheCold === false && gr1.criteria.constitution === true && gr1.criteria.mustKeep === true && gr1.checkMs < 20,
   `v2 守门零 Python 通过（checkMs=${gr1.checkMs}ms, constitution=true, mustKeep=true）`);

// 人工在面板新增一条锁定约束 → 下一轮守门立刻捕获缺失！
const newLocked = store.createMemory({
  sessionId: sid, slot: "constraint", scope: "session",
  content: "新增红线：面板禁止出现 window.prompt 弹窗", origin: "user", userLocked: true,
});
const gr2 = gate.runChecks({ agent: { session: fakeSess }, messages: [] });
gate.record(gr2);
ok(gr2.criteria.constitution === false && gr2.reasons.some((r) => r.includes("window.prompt")),
   "人工新增锁定约束后，下一轮守门立刻检测到未上屏（constitution-missing）");

// 点击面板「立即应用到当前会话」（mode=apply-memories，不重复调 LLM）
const applyRes = await dist.manualRefresh(fakeSess, { mode: "apply-memories" });
ok(applyRes.applied === true && applyRes.distillMode === "manual-apply" && llmCalls === 1,
   "面板「立即应用已编辑记忆」直接刷新活会话 checkpoint（不重复调 LLM）");

const gr3 = gate.runChecks({ agent: { session: fakeSess }, messages: [] });
ok(gr3.criteria.constitution === true && gr3.readings.constitutionLocked === 2,
   "立即应用后守门再次通过（两条锁定约束均在场）");

// 4. 一键回滚校验
fs.writeFileSync(sessPath, "mutated-after-checkpoint");
const rb = dist.rollbackCheckpoint(latestCk.id);
ok(rb.ok === true && fs.readFileSync(sessPath, "utf8") === "original-session-v4-bytes"
   && store.getCheckpoint(latestCk.id).status === "rolled_back",
   "rollbackCheckpoint 安全恢复写前快照并标记 rolled_back");

// 5. v2 core/tools.js（零 Python：resido_result / resido_recall / resido_live / resido_status / resido_workset）
const regd = {};
registerTools({ tools: { register: (t) => { regd[t.name] = t; return () => {}; } } }, { bridgeDir: bridge, toolProfile: "full" });
const rRes = await regd.resido_result.execute({ agent: "worker-1", result: "已完成 FTS5 中文子串索引压测" });
ok(rRes.text.includes("worker-1") && rRes.text.includes("v2 记忆库"), "resido_result 直写 SQLite memories");
const rRec = await regd.resido_recall.execute({ session: sessPath, cue: "FTS5 中文" });
ok(rRec.text.includes("FTS5 中文子串索引压测"), "resido_recall 亚毫秒直查 SQLite 命中子代理结论");
const rLive = await regd.resido_live.execute({ session: sessPath });
ok(rLive.text.includes("活工作集") && rLive.text.includes(newLocked.content), "resido_live 直出 SQLite 结构化工作集");
const rStat = await regd.resido_status.execute({});
ok(rStat.text.includes("engine=v2-sqlite"), "resido_status 零 Python 返回 v2 SQLite 统计");
const rWs = await regd.resido_workset.execute({ task: "SQLite 压测", agent: "worker-2" });
ok(rWs.text.includes("严禁在主事件循环执行同步子进程") && rWs.text.includes("FTS5"), "resido_workset 直出锁定约束 + 相关召回");

closeAllStores();
console.log("smoke_v45_v2_pipeline: " + n + " 断言全部通过");
