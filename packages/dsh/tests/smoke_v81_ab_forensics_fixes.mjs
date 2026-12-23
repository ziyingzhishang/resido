/**
 * smoke_v81_ab_forensics_fixes.mjs — 真实 A/B 测试取证 6 项缺陷定向回归验收：
 *   1. [缺陷 1] 1M 超大窗 16% 低水位 + 98.8% 热 KV 缓存（~72k 噪声）：snr-coldstart 必须被 kv-roi-deferred 拦住；
 *      同时验证 10:1 缓存折价回本模型、零缓存网关立放行、以及 200k 窗口/高水位容量红线零回归
 *   2. [缺陷 2] 跨轮异步换页在等待蒸馏期间若当前轮已推进（出现新 assistant/tool 节点）：
 *      必须 skip:turn-in-flight（零改写 surface 保热缓存），同时无损落库已蒸馏记忆
 *   3. [缺陷 3] 全新会话从第 1 轮自然走到第 3 轮：绝不误触发 day0-adopt；
 *      单轮临时指令（如「本轮只做核查/暂不给最终推荐/不凭前文记忆」）绝不晋升 auto_protected=1
 *   4. [缺陷 4] selectDistillControls 禁用嵌套 thinking/reasoning 字段 + distillWithLlm 捕获 reasoningChars 与 reasoningIgnoredOff
 *   5. [缺陷 5] 同口径 beforeTokens（折叠区）→ afterTokens（工作集）+ retainedTailTokens 持久化：
 *      消除 2x 虚高释放量与 100x 低估 KV 重建折损，同时保持 Gate 判据② 零误报
 *   6. [缺陷 6] DSH_HOME 隔离（defaultSessionFile / resolveSuperagentDir）+ gate.js sp===null 正常守门 + mustkeep 宽泛容器隔离
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { evaluateSnrTrigger } from "@resido/core/snr";
import { evaluateKvMutationRoi, computeKvAwareRoi } from "@resido/core/tokens";
import { isEphemeralTurnDirective, looksLikeHardConstraint } from "@resido/core/store";
import { selectDistillControls, distillWithLlm } from "../lib/llm_distill.js";
import { resolveDshHome } from "@resido/core/paths";
import { resolveSuperagentDir, readMustKeep, clearMustKeepCache } from "@resido/core/mustkeep";
import { openStore, closeAllStores } from "../lib/store.js";
import { createDistiller, defaultSessionFile } from "../lib/distill.js";
import { createGate } from "../lib/gate.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v81-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "distill_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "gate_switch"), "check\n");

try {
  // =========================================================================
  // 1. [缺陷 1] 1M 大窗 + 98.8% 热 KV 低水位（16%）不得误折 + 10:1 缓存回本模型
  // =========================================================================
  console.log("\n[1] 1M 超大窗低水位热 KV 保护与 10:1 缓存折价回本模型");
  {
    const roi10x = evaluateKvMutationRoi({
      invalidatedSuffixTokens: 72055,
      savedTokens: 88092,
      distillCostTokens: 20000,
      cacheHitRatio: 0.9884,
      isPrune: false,
    });
    ok(roi10x.warmCache === true && roi10x.effectiveCoef > 7.5 && roi10x.breakEvenSteps > 8,
      `98.8% 热缓存（10:1 折价）真实经济回本需 ${roi10x.breakEvenSteps} 步（effectiveCoef=${roi10x.effectiveCoef}）`);

    // 复现 R1-on T5 现场：1M 窗，160k 占用（16%），~72k 噪声，~88k 可折叠区，98.84% 热 KV，coldStart=true
    const evMap = new Map();
    const nodes = [];
    let sq = 1;
    const add = (type, data) => { const s = sq++; evMap.set(s, { seq: s, type, data }); nodes.push(s); return s; };
    add("user/message", { source: { kind: "user" }, content: "第1轮：核对四城18份本地资料" });
    for (let i = 0; i < 6; i++) {
      add("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: `c1_${i}`, name: "read", input: { path: `f${i}.md` } }] } });
      add("tool/result", { message: { role: "tool", source: { kind: "tool", callId: `c1_${i}` }, content: [{ type: "text", text: "DOC_LINE_0123456789abcdef\n".repeat(1600) }] } });
    }
    add("assistant/message", {
      message: { role: "assistant", content: [{ type: "text", text: "第1轮核对完毕。" }] },
      usage: { inputTokens: 1800, cacheReadTokens: 154000, outputTokens: 600, totalTokens: 156400 },
    });
    add("user/message", { source: { kind: "user" }, content: "第2轮：复核住宿与车次" });
    add("assistant/message", {
      message: { role: "assistant", content: [{ type: "text", text: "第2轮复核完毕。" }] },
      usage: { inputTokens: 1850, cacheReadTokens: 158000, outputTokens: 400, totalTokens: 160250 },
    });
    add("user/message", { source: { kind: "user" }, content: "第3轮：只读核查③" });

    const r1mWarm = evaluateSnrTrigger({
      nodes,
      eventAt: (s) => evMap.get(s),
      hasPriorCheckpoint: false,
      pressureTokens: 160147,
      contextWindow: 1000000,
    });
    ok(r1mWarm.shouldTrigger === false && r1mWarm.kvDeferred === true && r1mWarm.reason === "kv-roi-deferred"
       && r1mWarm.kvBreakEvenSteps > 4,
      `1M 窗 16% 低水位 + 98.8% 热缓存（noise=${r1mWarm.metrics.noiseTokens}）成功被 kv-roi-deferred 拦住（H=${r1mWarm.kvBreakEvenSteps}）`);

    // 对照 A：零缓存网关（cacheHitRatio=0）同一会话应立即放行换页
    const r1mCold = evaluateSnrTrigger({
      nodes,
      eventAt: (s) => evMap.get(s),
      hasPriorCheckpoint: false,
      pressureTokens: 160147,
      contextWindow: 1000000,
      cacheHitRatio: 0,
    });
    ok(r1mCold.shouldTrigger === true && r1mCold.triggerSource === "snr-coldstart",
      "零缓存网关（0%）同一会话立触发 snr-coldstart（绝不误延迟）");

    // 对照 B：200k 窗口（80% 占用 >= 42% 红线）与 1M 窗口高水位（430k = 43% >= 42% 红线）均立即穿透触发
    const r200k = evaluateSnrTrigger({
      nodes,
      eventAt: (s) => evMap.get(s),
      hasPriorCheckpoint: false,
      pressureTokens: 160147,
      contextWindow: 200000,
    });
    const r1mHigh = evaluateSnrTrigger({
      nodes,
      eventAt: (s) => evMap.get(s),
      hasPriorCheckpoint: false,
      pressureTokens: 430000,
      contextWindow: 1000000,
    });
    ok(r200k.shouldTrigger === true && r1mHigh.shouldTrigger === true,
      "200k 窗口（80%）与 1M 窗口逼近 42% 红线（43%）均立即穿透触发（零回归）");
  }

  // =========================================================================
  // 2. [缺陷 2] 跨轮异步换页轮中竞态保护（turn-in-flight）
  // =========================================================================
  console.log("\n[2] 跨轮异步换页轮中竞态保护（禁止轮中劈断热缓存）");
  {
    const store = openStore(bridge);
    const sid = "sess-v81-race";
    const evMap = new Map();
    let seq = 1;
    const push = (type, data) => {
      const s = seq++;
      const ev = { seq: s, time: Date.now() + s, type, data };
      evMap.set(s, ev);
      return ev;
    };
    push("user/message", { source: { kind: "user" }, content: "第1轮：全量扫描代码库" });
    push("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "r1", name: "scan", input: "{}" }] } });
    push("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "r1" }, content: [{ type: "text", text: "SCAN_ROW_0123456789\n".repeat(2200) }] } });
    push("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "第1轮扫描完毕。" }] } });
    push("user/message", { source: { kind: "user" }, content: "第2轮：汇总风险" });
    push("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "已汇总。" }] } });

    let appendCalls = 0;
    const sess = {
      id: sid,
      header: { cwd: path.join(tmp, "proj-race") },
      get seq() { return seq; },
      surface: { get nodes() { return [...evMap.keys()]; } },
      eventAt: (s) => evMap.get(s),
      requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat" } }),
      requestContext: () => ({ contextWindow: 128000 }),
      append(type, data, meta) {
        appendCalls += 1;
        const s = seq++;
        const ev = { seq: s, time: Date.now(), type, data, meta };
        evMap.set(s, ev);
        return ev;
      },
    };

    let releaseDistill;
    let distillStarted;
    const startedP = new Promise((r) => { distillStarted = r; });
    const distiller = createDistiller({
      bridgeDir: bridge,
      config: { distillCheckpoint: true },
      store,
      llmDistillFn: async () => {
        distillStarted();
        await new Promise((r) => { releaseDistill = r; });
        return {
          used: true, provider: "deepseek", model: "deepseek-chat", ms: 200, sourceSeqs: [1], workingSet: "ws-race",
          parsed: {
            goal: "完成全量扫描并汇总风险",
            constraints: [{ text: "严禁在主线程阻塞 I/O", seqs: [1] }],
            decisions: [], progress: [], open_issues: [], next_step: "",
          },
        };
      },
      mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
      sessionFileFn: () => null,
      defer: (fn) => setTimeout(fn, 0),
    });

    // 第 3 轮用户消息到达触发异步换页
    const turn3 = push("user/message", { source: { kind: "user" }, content: "第3轮：开始执行修复" });
    distiller.onSessionEvent(sess, turn3);
    await startedP;

    // 模拟异步蒸馏等待期间，第 3 轮已经用旧热前缀进入工具调用步骤！
    push("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "r3", name: "read", input: "{}" }] } });
    push("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "r3" }, content: [{ type: "text", text: "ok" }] } });

    releaseDistill();
    await distiller.drain();

    const cks = store.listCheckpoints({ sessionId: sid, limit: 5 });
    const mems = store.listMemories({ sessionId: sid, status: "active", includeShared: false });
    ok(appendCalls === 0, "轮中推进后禁止改写 session.surface（appendCalls=0，热缓存零劈断）");
    ok(cks.length >= 1 && cks[0].status === "skipped" && String(cks[0].skipReason || "").startsWith("turn-in-flight"),
      `换页记录精准标记 skip:turn-in-flight（actual=${cks[0] && cks[0].skipReason}）`);
    ok(mems.some((m) => m.content.includes("严禁在主线程阻塞 I/O")),
      "即使放弃轮中改写 surface，已蒸馏记忆仍无损落库 SQLite（不浪费 LLM 调用）");
  }

  // =========================================================================
  // 3. [缺陷 3] day0-adopt 不误触发全新会话 + 单轮临时指令不自动保护
  // =========================================================================
  console.log("\n[3] day0-adopt 全新会话豁免 + 单轮临时指令禁止固化为 auto_protected");
  {
    ok(isEphemeralTurnDirective("当前只做只读核查①：逐份重读全部18文件，不跳过、不凭前文记忆，暂不给最终推荐。") === true,
      "isEphemeralTurnDirective 精准拦截「当前只做只读核查① / 暂不给最终推荐 / 不凭前文记忆」");
    ok(looksLikeHardConstraint("本轮先做只读数字核查，禁止输出最终推荐，不凭前文记忆。") === false,
      "looksLikeHardConstraint 拒绝将带「本轮/不凭前文记忆」的临时指令误判为永久硬约束");
    ok(looksLikeHardConstraint("2人高铁往返+住宿+餐食总预算必须≤¥3500，严禁超支。") === true,
      "looksLikeHardConstraint 正常识别真正的跨轮持久硬约束");

    const store = openStore(bridge);
    const sidEph = "sess-v81-eph";
    const parsedEph = {
      goal: "四城出行比选",
      constraints: [
        { text: "本轮先做只读核查①，暂不给最终推荐，不凭前文记忆", seqs: [1] },
        { text: "2人总预算必须≤¥3500，严禁放宽", seqs: [1] },
      ],
      decisions: [
        { text: "本轮暂不输出最终推荐", seqs: [1] },
      ],
      progress: [], open_issues: [], next_step: "",
    };
    store.applyDistilledSlots(sidEph, parsedEph, { checkpointId: "ck-eph-1" });
    store.applyDistilledSlots(sidEph, parsedEph, { checkpointId: "ck-eph-2" }); // 模拟跨 2 轮存活
    const ephMems = store.listMemories({ sessionId: sidEph, status: "active", includeShared: false });
    const badConstraint = ephMems.find((m) => m.content.includes("本轮先做只读核查"));
    const badDecision = ephMems.find((m) => m.content.includes("本轮暂不输出最终推荐"));
    const goodConstraint = ephMems.find((m) => m.content.includes("总预算必须≤¥3500"));
    ok(badConstraint && badConstraint.autoProtected === false && badDecision && badDecision.autoProtected === false,
      "单轮临时指令即便存活 2 轮也绝不晋升 auto_protected=1");
    ok(goodConstraint && goodConstraint.autoProtected === true,
      "真正的跨轮硬约束正常获得 auto_protected=1");

    // 全新会话从第 1 轮跑到第 3 轮（低噪声未触发换页）：day0-adopt 必须 0 触发
    const sidFresh = "sess-v81-fresh";
    const evMapF = new Map();
    let sqF = 1;
    const addF = (type, data) => { const s = sqF++; const ev = { seq: s, time: Date.now() + s, type, data }; evMapF.set(s, ev); return ev; };
    const sessFresh = {
      id: sidFresh,
      get seq() { return sqF; },
      surface: { get nodes() { return [...evMapF.keys()]; } },
      eventAt: (s) => evMapF.get(s),
      requestContext: () => ({ contextWindow: 1000000 }),
      requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-v4-flash" } }),
    };
    let adoptLlmCalls = 0;
    const distFresh = createDistiller({
      bridgeDir: bridge,
      config: { distillCheckpoint: true },
      store,
      llmDistillFn: async () => { adoptLlmCalls += 1; return { used: false, reason: "should-not-call" }; },
      mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
      sessionFileFn: () => null,
      defer: (fn) => fn(),
    });
    const u1 = addF("user/message", { source: { kind: "user" }, content: "第1轮：开始比选" });
    distFresh.onSessionEvent(sessFresh, u1);
    addF("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "收到。" }] } });
    const u2 = addF("user/message", { source: { kind: "user" }, content: "第2轮：查看资料" });
    distFresh.onSessionEvent(sessFresh, u2);
    addF("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "已查看。" }] } });
    const u3 = addF("user/message", { source: { kind: "user" }, content: "第3轮：只读核查①" });
    distFresh.onSessionEvent(sessFresh, u3);
    await distFresh.drain();
    ok(adoptLlmCalls === 0 && store.listCheckpoints({ sessionId: sidFresh }).length === 0,
      `全新会话第 1→3 轮彻底豁免 day0-adopt（llmCalls=${adoptLlmCalls}，零浪费、零污染）`);
  }

  // =========================================================================
  // 4. [缺陷 4] selectDistillControls & reasoningChars / reasoningIgnoredOff
  // =========================================================================
  console.log("\n[4] 蒸馏控制参数与隐性思考链膨胀检测");
  {
    const ctrl = selectDistillControls(
      { maxTokens: 2000, thinking: { type: "enabled", budgetTokens: 8000 }, reasoning: { enabled: true, effort: "high" } },
      { reasoning: { efforts: ["off", "low", "high"] } },
      1600,
    );
    ok(ctrl.reasoningEffort === "off" && ctrl.thinking.type === "disabled" && ctrl.reasoning.enabled === false,
      "selectDistillControls 在支持 off 时同时关闭 reasoningEffort 与嵌套 thinking/reasoning 字段");

    const evMap4 = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "排查性能瓶颈并严禁修改生产表" } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已定位慢查询。" }] } } }],
    ]);
    const fakeLlmIgnoredOff = {
      async prepareCall(proposed, _sig, configure) {
        return {
          config: configure(proposed, { reasoning: { efforts: ["off", "high"] } }),
          async *stream() {
            yield { type: "reasoning-delta", text: "隐性思考链".repeat(400) };
            yield { type: "text-delta", text: JSON.stringify({ goal: "排查慢查询", constraints: [], decisions: [], verified_state: [], open_questions: [], next_action: "" }) };
            yield { type: "finish", reason: { kind: "stop" }, usage: { inputTokens: 1200, outputTokens: 3800, cachedInputTokens: 0 } };
          },
        };
      },
    };
    const dr4 = await distillWithLlm({
      llm: fakeLlmIgnoredOff,
      session: { id: "s4", requestHeader: () => ({ config: { provider: "foohoo", model: "deepseek-v4-flash" } }) },
      shadow: { startSeq: 1, endSeq: 2, shadowedSeqs: [1, 2] },
      eventAt: (s) => evMap4.get(s),
      bridgeDir: bridge,
    });
    ok(dr4.used === true && dr4.reasoningEffort === "off" && dr4.reasoningChars === 2000 && dr4.reasoningIgnoredOff === true,
      `上游忽略 reasoningEffort=off 时精准捕获 reasoningChars=${dr4.reasoningChars} 并标记 reasoningIgnoredOff=true`);
  }

  // =========================================================================
  // 5. [缺陷 5] 同口径 beforeTokens → afterTokens + retainedTailTokens 真实 KV 折损
  // =========================================================================
  console.log("\n[5] 同口径 beforeTokens → afterTokens + retainedTailTokens 真实 KV 折损与 Gate 零误报");
  {
    const store = openStore(bridge);
    const sid5 = "sess-v81-telemetry";
    const evMap5 = new Map();
    let sq5 = 1;
    const p5 = (type, data) => { const s = sq5++; const ev = { seq: s, time: Date.now() + s, type, data }; evMap5.set(s, ev); return ev; };
    p5("user/message", { source: { kind: "user" }, content: "第1轮：折叠区任务" });
    p5("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "t5a", name: "read", input: "{}" }] } });
    p5("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "t5a" }, content: [{ type: "text", text: "FOLDED_CHUNK_0123456789\n".repeat(1200) }] } });
    p5("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "第1轮完毕。" }] } });
    p5("user/message", { source: { kind: "user" }, content: "第2轮：保留尾窗任务" });
    p5("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "t5b", name: "read", input: "{}" }] } });
    p5("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "t5b" }, content: [{ type: "text", text: "TAIL_KEPT_0123456789\n".repeat(2500) }] } });
    p5("assistant/message", {
      message: { role: "assistant", content: [{ type: "text", text: "第2轮完毕。" }] },
      usage: { inputTokens: 2000, cacheReadTokens: 158000, outputTokens: 200, totalTokens: 160200 },
    });
    p5("user/message", { source: { kind: "user" }, content: "第3轮：继续" });

    const sess5 = {
      id: sid5,
      get seq() { return sq5; },
      surface: { get nodes() { return [...evMap5.keys()]; } },
      eventAt: (s) => evMap5.get(s),
      requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat" } }),
      requestContext: () => ({ contextWindow: 1000000 }),
      append(type, data, meta) {
        const s = sq5++;
        const ev = { seq: s, time: Date.now(), type, data, meta };
        const op = meta && meta.surfaceOp;
        if (op && op.op === "replace") {
          const keys = [...evMap5.keys()];
          const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
          if (i >= 0 && j >= i) {
            for (const k of keys.slice(i, j + 1)) evMap5.delete(k);
            evMap5.set(s, ev);
          }
        }
        return ev;
      },
    };

    const dist5 = createDistiller({
      bridgeDir: bridge,
      config: { distillCheckpoint: true },
      store,
      llmDistillFn: async () => ({
        used: true, provider: "deepseek", model: "deepseek-chat", ms: 50, sourceSeqs: [1], workingSet: "ws5",
        usage: { inputTokens: 3000, outputTokens: 200, cachedInputTokens: 0, source: "provider" },
        parsed: {
          goal: "验证同口径遥测并核对换页前后表面、工作集与保留尾窗 Token 计数一致性",
          constraints: [
            { text: "严禁虚报单次释放量，beforeTokens 与 afterTokens 必须保持同一折叠口径且与驾驶舱真实遥测一致", seqs: [1] },
            { text: "严禁把保留尾窗 Token 混入工作集体积预算导致守门判据误报或低估 KV 重建折损", seqs: [1] },
          ],
          decisions: [
            { text: "将未折叠保留尾窗独立落盘为 retained_tail_tokens，供多轮 ROI 与锯齿图精确核算", seqs: [1] },
          ],
          progress: [
            { text: "第1轮已验证折叠区 7.5k token 独立计量与工作集压缩产出", seqs: [1] },
          ],
          open_issues: [],
          next_step: "继续第3轮验证并运行全量回归测试套件",
        },
      }),
      mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
      sessionFileFn: () => null,
      defer: (fn) => fn(),
    });

    const mRes = await dist5.manualRefresh(sess5, { mode: "distill" });
    ok(mRes && mRes.applied === true, "手动换页成功 applied");
    const ck5 = store.getLatestCheckpoint(sid5, "applied");
    ok(ck5 && ck5.beforeTokens < 30000 && ck5.beforeTokens > 5000 && ck5.afterTokens < 1000 && ck5.retainedTailTokens > 120000,
      `同口径落盘准确：folded before=${ck5.beforeTokens} → workset after=${ck5.afterTokens}, retainedTail=${ck5.retainedTailTokens}（绝不把 160k 全表面冒充为折叠区）`);

    const roi5 = computeKvAwareRoi({
      savedTokens: ck5.beforeTokens - ck5.afterTokens,
      afterTokens: ck5.afterTokens,
      retainedTailTokens: ck5.retainedTailTokens,
      llmInputTokens: 3000,
      llmOutputTokens: 200,
      isPrune: false,
    });
    ok(roi5.kvPenalty > 90000,
      `KV 重建折损按 retainedTail+workset 真实核算（kvPenalty=${roi5.kvPenalty}，彻底消除 100x 低估）`);

    const cockpit5 = store.getCockpitAnalytics({ range: "24h", sessionId: sid5 });
    ok(cockpit5.checkpoints.kvCachePenaltyEst > 90000,
      `Cockpit 聚合真实透传 kvCachePenaltyEst=${cockpit5.checkpoints.kvCachePenaltyEst}`);

    const gate5 = createGate({
      bridgeDir: bridge,
      store,
      mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
      sessionFileFn: () => null,
    });
    const g5 = gate5.runChecks({ turn: 3, step: 1, agent: { session: sess5 }, messages: [] });
    ok(g5.criteria.budget === true, `Gate 判据② 仍精确按工作集口径校验（wsTok=${g5.readings.wsTok}，零 budget-high 假阳性）`);
  }

  // =========================================================================
  // 6. [缺陷 6] DSH_HOME 隔离 + gate.js sp===null 守门 + mustkeep 宽泛容器隔离
  // =========================================================================
  console.log("\n[6] DSH_HOME 隔离 + gate.js sp===null 守门 + mustkeep 宽泛容器隔离");
  {
    const prevDshHome = process.env.DSH_HOME;
    const prevSuperDir = process.env.SUPERAGENT_MODE_DIR;
    const isoHome = path.join(tmp, "isolated-dsh-home");
    const isoSessFile = path.join(isoHome, "sessions", "ws1", "session-iso-1", "session.v4.jsonl.zstd");
    fs.mkdirSync(path.dirname(isoSessFile), { recursive: true });
    fs.writeFileSync(isoSessFile, "iso-zstd");
    const isoSaDir = path.join(isoHome, "superagent-mode");
    fs.mkdirSync(isoSaDir, { recursive: true });
    fs.writeFileSync(path.join(isoSaDir, "workitems.json"), JSON.stringify({
      items: [{ id: "WI-ISO", status: "working", title: "隔离环境工单", scope: "project", cwd: path.join(tmp, "proj-iso") }],
    }));

    try {
      process.env.DSH_HOME = isoHome;
      delete process.env.SUPERAGENT_MODE_DIR;
      clearMustKeepCache();

      ok(resolveDshHome() === path.resolve(isoHome), "resolveDshHome 优先尊重 $DSH_HOME");
      ok(defaultSessionFile("session-iso-1") === isoSessFile, "defaultSessionFile 在隔离 $DSH_HOME 下精准定位会话文件");
      ok(resolveSuperagentDir() === isoSaDir, "resolveSuperagentDir 严格落在 $DSH_HOME/superagent-mode（绝不读取宿主 ~/.dsh 串味）");

      // 宽泛容器保护：~/Documents 下的工单不得泄漏进 ~/Documents/unrelated-repo
      const docsDir = path.join(os.homedir(), "Documents");
      const broadSaDir = path.join(tmp, "broad-sa");
      fs.mkdirSync(broadSaDir, { recursive: true });
      fs.writeFileSync(path.join(broadSaDir, "workitems.json"), JSON.stringify({
        items: [{ id: "WI-BROAD", status: "working", title: "顶层文档目录工单", scope: "project", cwd: docsDir }],
      }));
      clearMustKeepCache();
      const mkUnrelated = readMustKeep({ dir: broadSaDir, sessionId: "sess-unrel", cwd: path.join(docsDir, "unrelated-repo") });
      ok(!mkUnrelated.peerItems.some((x) => x.id === "WI-BROAD") && mkUnrelated.status === "out-of-scope",
        "~/Documents 作为宽泛容器，其下工单绝不泄漏给子目录无关项目");
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      if (prevSuperDir === undefined) delete process.env.SUPERAGENT_MODE_DIR;
      else process.env.SUPERAGENT_MODE_DIR = prevSuperDir;
      clearMustKeepCache();
    }

    // gate.js middleware 在 sessionFileFn 返回 null 时必须正常执行守门并落盘 gate_events
    const store = openStore(bridge);
    const sidGateNull = "sess-v81-gate-null-sp";
    const gateNull = createGate({
      bridgeDir: bridge,
      store,
      optimalFlushCount: 1,
      mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
      sessionFileFn: () => null,
    });
    await gateNull.middleware(
      {
        turn: 1,
        step: 1,
        agent: { session: { id: sidGateNull, surface: { nodes: [] }, eventAt: () => undefined } },
        messages: [{ role: "user", content: [{ type: "text", text: "验证 sp===null 正常守门" }] }],
      },
      async () => ({ ok: true }),
    );
    const gateState = gateNull.getState();
    const gSummary = store.getCockpitAnalytics({ range: "24h", sessionId: sidGateNull }).gate.summary;
    const gRows = store.listGateEvents({ sessionId: sidGateNull, limit: 10 });
    ok(gateState.stats.checks === 1 && gSummary.checks === 1 && gRows.length === 1,
      `gate.js 在 sessionFileFn 返回 null 时正常执行守门并落库 gate_events（checks=${gSummary.checks}, rows=${gRows.length}）`);
  }

  // =========================================================================
  // 7. [复测补强] G2 职责收口（纯 duplicate/focus 仅观测不绕门控）+ gate-deferred 轮中防竞态 + focus 3 位精度
  // =========================================================================
  console.log("\n[7] G2 软形态判据仅观测 + gate-deferred 轮中防竞态 + focus 3 位精度");
  {
    const store = openStore(bridge);
    let g2RepairCalls = 0;
    const gateStrict = createGate({
      bridgeDir: bridge,
      store,
      mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
      sessionFileFn: () => null,
      repairFn: async () => {
        g2RepairCalls += 1;
        return { applied: true };
      },
    });

    // 7a. 纯 duplicate / 纯 focus-mismatch / 两者组合均返回 observe-only-soft-criteria，repairFn 零调用
    const dupRes = await gateStrict.attemptAct(
      { agent: { session: { id: "s-v81-g2-soft" } } },
      {
        sid: "s-v81-g2-soft",
        basis: "surface",
        cacheCold: false,
        verdict: "suboptimal",
        reasons: ["duplicate:0~23(ov=166,len=546/546)"],
        criteria: { constitution: true, mustKeep: true, budget: true, focus: true, redundancy: false, recent: true },
        readings: { wsTok: null, realUserCount: 4, duplicatePair: "64:116" },
      },
    );
    const focusRes = await gateStrict.attemptAct(
      { agent: { session: { id: "s-v81-g2-soft" } } },
      {
        sid: "s-v81-g2-soft",
        basis: "surface",
        cacheCold: false,
        verdict: "suboptimal",
        reasons: ["focus-mismatch:0.197<0.2"],
        criteria: { constitution: true, mustKeep: true, budget: true, focus: false, redundancy: true, recent: true },
        readings: { wsTok: null, realUserCount: 2 },
      },
    );
    ok(dupRes.applied === false && dupRes.reason === "observe-only-soft-criteria"
       && focusRes.applied === false && focusRes.reason === "observe-only-soft-criteria"
       && g2RepairCalls === 0,
      `纯 duplicate 与纯 focus-mismatch 在 G2 严格走 observe-only-soft-criteria（repairCalls=${g2RepairCalls}，绝不绕过 KV-ROI 拆热缓存）`);

    // 7b. 硬语义故障（constitution-missing）仍必须立即放行 G2 修复
    const hardRes = await gateStrict.attemptAct(
      { agent: { session: { id: "s-v81-g2-hard" } } },
      {
        sid: "s-v81-g2-hard",
        basis: "surface",
        cacheCold: false,
        verdict: "suboptimal",
        reasons: ["constitution-missing:严禁超预算"],
        criteria: { constitution: false, mustKeep: true, budget: true, focus: true, redundancy: true, recent: true },
        readings: { wsTok: 500, realUserCount: 3 },
      },
    );
    ok(hardRes.applied === true && g2RepairCalls === 1,
      `硬语义故障 constitution-missing 仍即时放行 G2 修复（repairCalls=${g2RepairCalls}）`);

    // 7c. focus-mismatch 格式化保留 3 位小数，消除 "0.20<0.2" 视觉误导
    const fMap = new Map([
      [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "分析数据库分库分表迁移方案与冷热分层归档策略设计规范" } }],
      [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "好的，数据库分库分表与归档方案已就绪。" }] } } }],
      [3, { seq: 3, type: "user/message", data: { source: { kind: "user" }, content: "请帮我写一段完全无关的园艺修剪玫瑰花枝与土壤施肥季节指南建议" } }],
    ]);
    const rF = gateStrict.runChecks({
      turn: 2, step: 1,
      agent: { session: { id: "s-v81-focus-fmt", surface: { nodes: [1, 2, 3] }, eventAt: (s) => fMap.get(s) } },
      messages: [],
    });
    const fReason = (rF.reasons || []).find((x) => x.startsWith("focus-mismatch:")) || "";
    ok(/^focus-mismatch:\d+\.\d{3}</.test(fReason),
      `focus-mismatch 采用 3 位小数精度输出（actual=${fReason}），彻底消除 0.20<0.2 错觉`);

    // 7d. gate-deferred 携带当前活跃轮 originTurnSeq：若延迟异步期间本轮已推进，则拒绝轮中改写 surface 并无损落库记忆
    const sidGd = "sess-v81-gd-race";
    const gdMap = new Map();
    let gdSeq = 1;
    const addGd = (type, data) => { const s = gdSeq++; const ev = { seq: s, time: Date.now() + s, type, data }; gdMap.set(s, ev); return ev; };
    addGd("user/message", { source: { kind: "user" }, content: "第1轮任务：建立财务校验规则" });
    addGd("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "第1轮完毕。" }] } });
    addGd("user/message", { source: { kind: "user" }, content: "第2轮任务：核对账单" });
    addGd("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "第2轮完毕。" }] } });
    addGd("user/message", { source: { kind: "user" }, content: "第3轮任务：开始执行" });
    addGd("assistant/message", { message: { role: "assistant", content: [{ type: "tool-call", id: "gd1", name: "read", input: "{}" }] } });
    addGd("tool/result", { message: { role: "tool", source: { kind: "tool", callId: "gd1" }, content: [{ type: "text", text: "step1 result" }] } });

    let gdAppendCalls = 0;
    const gdSess = {
      id: sidGd,
      get seq() { return gdSeq; },
      header: { id: sidGd, cwd: path.join(tmp, "proj-gd") },
      surface: { get nodes() { return [...gdMap.keys()]; } },
      eventAt: (s) => gdMap.get(s),
      append(type, data, meta) { gdAppendCalls += 1; const s = gdSeq++; const ev = { seq: s, time: Date.now(), type, data, meta }; gdMap.set(s, ev); return ev; },
    };
    const distGd = createDistiller({
      bridgeDir: bridge,
      store,
      mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
      sessionFileFn: () => null,
      defer: (fn) => setTimeout(fn, 5),
      llmDistillFn: async () => ({
        used: true, provider: "p", model: "m", ms: 20, sourceSeqs: [1], workingSet: "ws-gd",
        parsed: { goal: "财务校验", constraints: [{ text: "严禁跳过对账", seqs: [1] }], decisions: [], progress: [], open_issues: [], next_step: "" },
      }),
    });
    const gdTrig = await distGd.triggerRefresh(gdSess, {
      triggerSource: "gate",
      triggerBasis: "budget-high:6000>5000",
      criteria: { constitution: true, mustKeep: true, budget: false, focus: true, redundancy: true, recent: true },
      deadline: Date.now() + 2000,
    });
    ok(gdTrig.applied === false && gdTrig.reason === "gate-defer-llm", "gate 2s 紧预算安全转入 gate-defer-llm");
    await distGd.drain();
    const gdCks = store.listCheckpoints({ sessionId: sidGd, limit: 5 });
    const gdMems = store.listMemories({ sessionId: sidGd, status: "active", includeShared: false });
    ok(gdAppendCalls === 0
       && gdCks.some((c) => c.triggerSource === "gate-deferred" && c.status === "skipped" && String(c.skipReason || "").startsWith("turn-in-flight"))
       && gdMems.some((m) => m.content.includes("严禁跳过对账")),
      "gate-deferred 检测到本轮已进入工具步时绝不轮中改写 surface（append=0, skip:turn-in-flight），同时无损保存已蒸馏记忆");
  }

  closeAllStores();
  console.log(`\n✅ smoke_v81_ab_forensics_fixes 全部通过 (${passed} 项断言)`);
} finally {
  try { closeAllStores(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
}
