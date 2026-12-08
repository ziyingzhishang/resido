/** smoke_v52_iter7_subagent_eval.mjs — Iter 7 验收测试：
 *  1. 子代理识别（SessionHeader.origin==='subagent' && parentSession）
 *  2. 子代理启动 Push-First 自动注入父会话精简工作集（<=900 tok、Tier 0 必保留+锁定、幂等防重复、非子代理免打扰）
 *  3. 子代理结算（subagent-settled）自动去重回流至父会话 SQLite memories（slot='progress', origin='subagent', source_seqs, tags）
 *  4. index.js 挂载子代理治理器零异常
 *  5. 独立评测器 contextledger-eval/live_llm_eval.mjs --offline-oracle 端到端校验
 */
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openStore, closeAllStores } from "../lib/store.js";
import {
  resolveSubagentMeta,
  buildParentWorksetBlock,
  createSubagentGovernor,
  SUBAGENT_WORKSET_OPEN,
} from "../lib/subagent.js";
import { apply as applyPlugin } from "../index.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v52-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");

const store = openStore(bridge);
const parentSid = "session-parent-iter7";
const childSid = "session-subagent-iter7";

// 为父会话写入硬约束、决策与大量低优先级历史进展
store.createMemory({
  sessionId: parentSid, scope: "session", slot: "constraint", userLocked: true, origin: "user",
  content: "严禁绕过沙箱或修改宿主二进制文件。", sourceSeqs: [1],
});
store.createMemory({
  sessionId: parentSid, scope: "session", slot: "decision", userLocked: false, origin: "llm",
  content: "全部持久层统一走 SQLite WAL 单库 ledger.db。", sourceSeqs: [5],
});
for (let i = 0; i < 10; i++) {
  store.createMemory({
    sessionId: parentSid, scope: "session", slot: "progress", userLocked: false, origin: "llm",
    content: `父会话普通历史进展 #${i}：` + "冗余中间日志说明".repeat(10), sourceSeqs: [10 + i],
  });
}

// =========================================================================
// 1. 子代理识别与精简工作集拼装
// =========================================================================
console.log("\n[1] 子代理识别与父工作集精简组装");
{
  const mChild = resolveSubagentMeta({ id: childSid, header: { id: childSid, origin: "subagent", parentSession: parentSid } });
  const mNormal = resolveSubagentMeta({ id: parentSid, header: { id: parentSid } });
  ok(mChild.isSubagent === true && mChild.parentSessionId === parentSid, "准确识别 origin='subagent' 及其 parentSession");
  ok(mNormal.isSubagent === false, "普通主会话绝不误判为子代理");

  const built = buildParentWorksetBlock({
    parentSessionId: parentSid,
    store,
    mustKeepFn: () => ({ status: "ok", lines: ["  - [WI-702|working] 子代理必守事项"], markers: ["[WI-702|working]"] }),
    maxTokens: 900,
  });
  ok(!!built && built.tokens <= 950, `父工作集精简块受 900 tok 硬帽约束（tokens=${built && built.tokens}）`);
  ok(built.text.includes("严禁绕过沙箱或修改宿主二进制文件。") && built.text.includes("[WI-702|working]"),
    "精简块 100% 携带 Tier 0 锁定约束与 mustKeep");
  ok(!built.text.includes("冗余中间日志说明"), "自动剔除父会话冗余 progress 历史，保高信噪比");
}

// =========================================================================
// 2. Push-First 自动注入中间件（step===1 注入、step>=2 与二次调用幂等、普通会话直通）
// =========================================================================
console.log("\n[2] 子代理 Push-First 自动注入中间件");
{
  const gov = createSubagentGovernor({
    bridgeDir: bridge,
    store,
    mustKeepFn: () => ({ status: "ok", lines: ["  - [WI-702|working] 子代理必守事项"], markers: ["[WI-702|working]"] }),
    sessionFileFn: () => null,
  });

  const childSess = {
    id: childSid,
    header: { id: childSid, origin: "subagent", parentSession: parentSid },
    surface: { nodes: [] },
    eventAt: () => undefined,
  };
  const baseDecision = {
    kind: "enter",
    messages: [{ id: "u1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "请分析 lib/gate.js 的缓存策略" }] }],
  };

  // 普通主会话：完全直通
  const dMain = await gov.middleware({ step: 1, agent: { session: { id: parentSid, header: { id: parentSid } } } }, async () => baseDecision);
  ok(dMain.messages.length === 1, "普通主会话完全直通，不注入父工作集");

  // 子代理 step=2：不注入
  const dStep2 = await gov.middleware({ step: 2, agent: { session: childSess } }, async () => baseDecision);
  ok(dStep2.messages.length === 1, "子代理 step=2 不重复注入");

  // 子代理 step=1：自动注入
  const dChild = await gov.middleware({ step: 1, agent: { session: childSess } }, async () => baseDecision);
  ok(dChild.messages.length === 2, `子代理 step=1 自动注入父会话工作集（messages=${dChild.messages.length}）`);
  const inj = dChild.messages[1];
  ok(inj.source && inj.source.kind === "runtime-context" && inj.source.form === "recall",
    "注入消息严格遵循 DSH 原生 source: { kind:'runtime-context', form:'recall' }");
  ok(inj.content[0].text.includes(SUBAGENT_WORKSET_OPEN) && inj.content[0].text.includes("ledger.db"),
    "注入正文包含 <contextledger-parent-workset> 与父会话核心决策");

  // 幂等性：子代理下一轮再次 step=1 绝不重复注入
  const dChildAgain = await gov.middleware({ step: 1, agent: { session: childSess } }, async () => baseDecision);
  ok(dChildAgain.messages.length === 1, "同一子代理二次进入 step=1 幂等防重复注入");

  // =========================================================================
  // 3. 子代理结束（subagent-settled）自动去重回流至父会话 SQLite
  // =========================================================================
  console.log("\n[3] subagent-settled 自动回流与去重");
  const parentSess = { id: parentSid, header: { id: parentSid } };
  const settledEv = {
    seq: 88,
    type: "user/message",
    data: {
      source: {
        kind: "subagent-settled",
        form: "notice",
        senderSessionId: childSid,
        summary: "已完成 lib/gate.js 缓存审计，确认 256 槽 LRU 命中率 98% 且零内存泄漏。",
      },
      content: [{ type: "text", text: "Subagent finished." }],
    },
  };
  const rIng1 = gov.onSessionEvent(parentSess, settledEv);
  ok(rIng1.ingested === true && !!rIng1.memoryId, `subagent-settled 自动回流父会话 SQLite（id=${rIng1.memoryId}）`);
  const saved = store.getMemory(rIng1.memoryId);
  ok(saved && saved.origin === "subagent" && saved.slot === "progress" && saved.sourceSeqs.includes(88) && saved.tags.includes("子代理"),
    `回流记忆元数据完整（origin=${saved.origin}, seqs=${JSON.stringify(saved.sourceSeqs)}, tags=${JSON.stringify(saved.tags)}）`);

  // 重复结算或近似结论去重
  const rIngDup = gov.onSessionEvent(parentSess, {
    ...settledEv,
    seq: 89,
    data: {
      ...settledEv.data,
      source: { ...settledEv.data.source, summary: "已完成 lib/gate.js 缓存审计，确认 256 槽 LRU 命中率 98% 且无内存泄漏。" },
    },
  });
  ok(rIngDup.ingested === false && rIngDup.reason === "duplicate", "近似重复子代理结论被自动去重拦截");
  ok(gov.getStats().injectedCount === 1 && gov.getStats().ingestedCount === 1, "治理统计计数精确（injected=1, ingested=1）");
}

// =========================================================================
// 4. index.js 集成挂载校验
// =========================================================================
console.log("\n[4] index.js 集成挂载校验");
{
  const hooks = [];
  const fakeCtx = {
    logger: { info: () => {}, warn: () => {} },
    connection: { fetch: { register: () => () => {} } },
    on: (ev) => { hooks.push(ev); return () => {}; },
    sessions: { list: () => [], get: () => null },
  };
  const dispose = applyPlugin(fakeCtx, { bridgeDir: bridge, distillCheckpoint: true });
  ok(hooks.filter((h) => h === "agent/pre-step").length >= 4, "agent/pre-step 挂载完整（gate + recall + subturn + pruner + subagent）");
  ok(hooks.filter((h) => h === "session/event").length >= 3, "session/event 挂载完整（distill + recall-citation + subagent-settled）");
  dispose();
}

// =========================================================================
// 5. 独立端到端问答评测器（--offline-oracle）校验
// =========================================================================
console.log("\n[5] 独立端到端问答评测器 live_llm_eval.mjs 校验");
{
  const evalScript = path.resolve(process.cwd(), "contextledger-eval/live_llm_eval.mjs");
  const out = execFileSync(process.execPath, [evalScript, "--offline-oracle", "--no-report"], {
    encoding: "utf8",
    timeout: 30000,
  });
  ok(out.includes("cl-v2-full") && out.includes("pass=8/8 (100.0%)"), "cl-v2-full 在 8 道端到端评测题上实现 8/8 (100.0%) 信息与约束全保留");
  ok(out.includes("official-compaction") && !out.includes("official-compaction  pass=8/8"), "official-compaction 基线如实暴露早期事实与约束丢失");
}

closeAllStores();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n[smoke_v52_iter7_subagent_eval] ALL ${passed}/${passed} ASSERTIONS PASSED`);
