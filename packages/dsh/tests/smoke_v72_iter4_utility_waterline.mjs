/**
 * smoke_v72_iter4_utility_waterline.mjs — v0.7 Iter 4 验收：
 *   1. 二因子保留效用 U(e) = W_sem × W_age(ΔS) 单调性与语义优先序
 *   2. 混合单轮工具风暴：优先清 superseded 与 BULK，触及滞回水线精准止损，完整保住 HIGH_SIGNAL（grep/报错）与 PLAN_ARTIFACT（plan.md）
 *   3. 极端超载防死锁：当 HIGH_SIGNAL 自身总量远超水线时，仍按效用由低到高继续释放至水线以下
 *   4. 时间线元数据轻量透出：intra-turn-prune checkpoint 的 triggerBasis/workingSet 记录 waterline 与 sparedHV
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore } from "../lib/store.js";
import {
  TOOL_CLASS,
  computeCandidateUtility,
  selectPrunableToolResults,
  pruneConsumedToolResults,
  createIntraTurnPruner,
} from "../lib/pruner.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

function createMockSession(id) {
  const map = new Map();
  let nodes = [];
  let nextSeq = 1;
  const appended = [];

  const pushEv = (ev) => {
    const seq = nextSeq++;
    const full = { seq, time: Date.now(), ...ev };
    map.set(seq, full);
    nodes.push(seq);
    return full;
  };

  const session = {
    id,
    get seq() { return nextSeq; },
    surface: { get nodes() { return nodes; } },
    eventAt: (s) => map.get(s),
    deriveEventMessage: (e) => e && e.data && e.data.message,
    append(type, data, meta) {
      const seq = nextSeq++;
      const ev = { seq, type, data, meta, time: Date.now() };
      map.set(seq, ev);
      appended.push(ev);
      if (meta && meta.surfaceOp && meta.surfaceOp.op === "replace") {
        const sIdx = nodes.indexOf(meta.surfaceOp.startSeq);
        const eIdx = nodes.indexOf(meta.surfaceOp.endSeq);
        if (sIdx >= 0 && eIdx >= sIdx) {
          nodes = [...nodes.slice(0, sIdx), seq, ...nodes.slice(eIdx + 1)];
        }
      }
      return ev;
    },
  };

  return { session, pushEv, map, appended, getNodes: () => nodes };
}

// ==================== 1. 二因子效用单调性与语义序 ====================
console.log("1. 二因子保留效用 U(e) = W_sem × W_age(ΔS) 排序校验");
{
  const uSup = computeCandidateUtility({ toolClass: TOOL_CLASS.EXECUTION_STATE, strategy: "superseded-execution", stepAge: 4 }).utility;
  const uBulkOld = computeCandidateUtility({ toolClass: TOOL_CLASS.BULK, stepAge: 12 }).utility;
  const uBulkNew = computeCandidateUtility({ toolClass: TOOL_CLASS.BULK, stepAge: 5 }).utility;
  const uHighOld = computeCandidateUtility({ toolClass: TOOL_CLASS.HIGH_SIGNAL, stepAge: 9 }).utility;
  const uHighNew = computeCandidateUtility({ toolClass: TOOL_CLASS.HIGH_SIGNAL, stepAge: 5 }).utility;
  const uPlan = computeCandidateUtility({ toolClass: TOOL_CLASS.PLAN_ARTIFACT, stepAge: 6 }).utility;

  ok(uSup < uBulkOld && uBulkOld < uBulkNew && uBulkNew < uHighOld && uHighOld < uHighNew && uHighNew < uPlan,
    `效用严格单调：superseded(${uSup}) < oldBulk(${uBulkOld}) < newBulk(${uBulkNew}) < oldHigh(${uHighOld}) < newHigh(${uHighNew}) < plan(${uPlan})`);
}

// ==================== 2. 混合单轮风暴：水线止损保住 HIGH_SIGNAL & PLAN_ARTIFACT ====================
console.log("2. 混合工具风暴：清 BULK 达水线即止，完整保住高价值 grep/报错 与 plan.md");
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v72-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
  fs.writeFileSync(path.join(dataDir, "engine_v2_switch"), "on\n");
  fs.writeFileSync(path.join(dataDir, "observe.json"), JSON.stringify({ mode: "global" }));

  const store = openStore(tmpDir);
  const { session, pushEv, getNodes } = createMockSession("sess-v72-waterline");
  pushEv({ type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "排查并修复构建失败" }] } });

  // 按时间穿插：先出现 HIGH_SIGNAL（grep），再出现 PLAN_ARTIFACT（plan.md），再出现 3 条巨型 BULK bash 日志
  // 旧 FIFO 顺序会先把最早的 grep 与 plan.md 截断；Iter 4 效用排序必须先清 3 条 BULK 并在水线止损，完整保住 grep 和 plan.md！
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-grep", name: "grep", input: { q: "TypeError" } }] } } });
  const grepRes = pushEv({
    type: "tool/result",
    data: { message: { role: "tool", source: { kind: "tool", callId: "tc-grep", toolName: "grep" }, content: [{ type: "text", text: "TypeError: src/auth.js:88 cannot read property token of undefined\n".repeat(160) }] } },
  }); // ~2.8k tok
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "已定位报错位置。" }] } } });

  const planBody = [
    "# 修复实施计划",
    "## 步骤 1",
    "- [x] 复现报错",
    "- [ ] 修复 auth.js 空指针",
    "## 步骤 2",
    "- [ ] 补齐回归单测",
    ...Array.from({ length: 110 }, (_, i) => `设计细节说明段落 ${i + 1}：记录鉴权链路与异常回退策略的上下文背景。`),
  ].join("\n");
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-plan", name: "read_file", input: { Path: "/repo/PLAN.md" } }] } } });
  const planRes = pushEv({
    type: "tool/result",
    data: { message: { role: "tool", source: { kind: "tool", callId: "tc-plan", toolName: "read_file" }, content: [{ type: "text", text: planBody }] } },
  }); // ~3.4k tok
  pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "已核对修复计划。" }] } } });

  const bulkSeqs = [];
  for (let i = 1; i <= 3; i++) {
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-bulk-" + i, name: "bash", input: { cmd: "npm run build" } }] } } });
    const tr = pushEv({
      type: "tool/result",
      data: { message: { role: "tool", source: { kind: "tool", callId: "tc-bulk-" + i, toolName: "bash" }, content: [{ type: "text", text: `RAW_BUILD_STDOUT_${i}_0123456789abcdef\n`.repeat(620) }] } },
    }); // ~5k tok each -> 3 * 5k = 15k tok
    bulkSeqs.push(tr.seq);
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: `构建日志 ${i} 已看。` }] } } });
  }

  // 末尾 4 条受保护活跃尾窗
  for (let k = 1; k <= 4; k++) {
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-tail-" + k, name: "read_file", input: { Path: `src/m${k}.js` } }] } } });
    pushEv({
      type: "tool/result",
      data: { message: { role: "tool", source: { kind: "tool", callId: "tc-tail-" + k, toolName: "read_file" }, content: [{ type: "text", text: `export const m${k} = ${k};` }] } },
    });
    if (k < 4) pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: `看 m${k}` }] } } });
  }

  const sel = selectPrunableToolResults(session, { keepRecentToolResults: 4, thresholdTokens: 1500 });
  ok(sel.candidates.length === 5
    && sel.candidates.slice(0, 3).every((c) => c.toolClass === TOOL_CLASS.BULK)
    && sel.candidates[3].seq === grepRes.seq
    && sel.candidates[4].seq === planRes.seq,
  "候选严格按效用升序排列：3 条较新 BULK 排在最老的 grep 与 PLAN.md 之前（打破 FIFO 误杀）");

  // 经中间件触发一次轮内瘦身并校验 checkpoint 留痕
  const pruner = createIntraTurnPruner({ bridgeDir: tmpDir, store, sessionFileFn: () => null });
  await pruner.middleware({ agent: { session }, turn: 1, step: 9 }, async () => ({ kind: "enter", messages: [] }));

  const liveNodes = getNodes();
  ok(bulkSeqs.every((s) => !liveNodes.includes(s)), "3 条低效用 BULK 日志全部被安全瘦身替换");
  ok(liveNodes.includes(grepRes.seq) && liveNodes.includes(planRes.seq),
    "触及高价值保护水线即止损：最老的 grep 报错与 PLAN.md 均 100% 原文保活");

  const cks = store.listCheckpoints({ sessionId: "sess-v72-waterline", limit: 5 });
  ok(cks.length === 1 && cks[0].triggerBasis.includes("waterline=") && cks[0].triggerBasis.includes("sparedHV=2"),
    `时间线 Checkpoint 透出水线与保活摘要（triggerBasis=${cks[0] && cks[0].triggerBasis}）`);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ==================== 3. 极端超载防死锁：纯 HIGH_SIGNAL 远超水线仍能释放 ====================
console.log("3. 极端超载防死锁：大量 HIGH_SIGNAL 超出水线时按效用继续推进释放");
{
  const { session, pushEv } = createMockSession("sess-v72-overload");
  pushEv({ type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "全仓排查错误" }] } });

  const highSeqs = [];
  for (let i = 1; i <= 5; i++) {
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-hs-" + i, name: "grep", input: { q: "ERR_" } }] } } });
    const tr = pushEv({
      type: "tool/result",
      data: { message: { role: "tool", source: { kind: "tool", callId: "tc-hs-" + i, toolName: "grep" }, content: [{ type: "text", text: `ERR_MATCH_${i}_FILE_LINE_0123456789abcdef\n`.repeat(560) }] } },
    }); // ~5k tok each -> 25k total
    highSeqs.push(tr.seq);
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: `已看报错 ${i}` }] } } });
  }
  for (let k = 1; k <= 4; k++) {
    pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-t-" + k, name: "read_file", input: { Path: `t${k}.js` } }] } } });
    pushEv({
      type: "tool/result",
      data: { message: { role: "tool", source: { kind: "tool", callId: "tc-t-" + k, toolName: "read_file" }, content: [{ type: "text", text: `const t${k} = 1;` }] } },
    });
    if (k < 4) pushEv({ type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: `ok ${k}` }] } } });
  }

  const res = pruneConsumedToolResults(session, { keepRecentToolResults: 4, thresholdTokens: 1500, triggerNoiseTokens: 12000 });
  ok(res.pruned && res.stoppedAtWaterline && res.count >= 3 && res.count < 5
    && res.prunedSeqs.includes(highSeqs[0]) && !res.prunedSeqs.includes(highSeqs[4]),
  `纯 HIGH_SIGNAL 超载（25k）绝不死锁：按步骤年龄淘汰最老 ${res.count} 条降至水线以下（剩余 ${res.remainingNoiseAfter} tok），保住最新 HIGH_SIGNAL`);
}

console.log(`\nsmoke_v72_iter4_utility_waterline: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
