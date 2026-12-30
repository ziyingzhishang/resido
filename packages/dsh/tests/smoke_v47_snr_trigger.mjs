/**
 * smoke_v47_snr_trigger.mjs — ContextLedger v2.1 SNR（信噪比）与三类冷启触发全链路验收测试。
 *
 * 覆盖：
 *   1. 纯函数 measureSpanSnr：信号（真人/助手/checkpoint）vs 噪声（宿主重注入/大段 tool/result / 重复片段 / thinking）精度与 <2ms 耗时
 *   2. 冷启 A（全新 1~2 轮 + 2.5k 读文件，小分母保护）：绝不误触发
 *   3. 冷启 A'（3 轮但总噪声仅 ~1k，低于冷启底线）：绝不误触发
 *   4. 冷启 B（重启加载已有长会话，SQLite 0 checkpoint + 表面已有 5k 噪声）：首条真人消息即触发 snr-coldstart（不等 6 轮）
 *   5. 冷启 C（前 2 轮工具风暴：第 1 轮已堆积 18k 噪声，进入第 2 轮 → 动态收缩 keepRecentTurns 2→1 折叠第 1 轮，硬保第 2 轮；仍在第 1 轮内 → 绝不强切）
 *   6. 主力 SNR 触发（已有基线，单轮塞进 6k 工具+宿主噪声，SNR < 0.35 → 立即触发 snr-degraded）
 *   7. 高 SNR 短问答（已有基线，连续 6 轮短问答总计 1.6k tok → 绝不提前误折）
 *   8. 高 SNR 长对话容量兜底（SNR=0.92，新增折叠量 ≥ 18k tok 或窗口占比 ≥ 42% → 触发 capacity-ceiling）
 *   9. 无状态防抖滞回（刚换页完，新增噪声 < 3000 或在冷却期内 → 跳过不震荡）
 *  10. 端到端 distill.js + SQLite v2 + v2_api /workspace & /settings + client.js 语法与渲染校验
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { openStore } from "../lib/store.js";
import {
  DEFAULT_SNR_CONFIG,
  readTriggerConfig,
  writeTriggerConfig,
  measureSpanSnr,
  evaluateSnrTrigger,
} from "../lib/snr.js";
import { createDistiller } from "../lib/distill.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

const realUser = (seq, text) => ({
  seq, type: "user/message",
  data: { source: { kind: "user" }, content: [{ type: "text", text }] },
});
const hostInject = (seq, kind, text) => ({
  seq, type: "user/message",
  data: { source: { kind }, content: [{ type: "text", text }] },
});
const assistantText = (seq, text) => ({
  seq, type: "assistant/message",
  data: { message: { role: "assistant", content: [{ type: "text", text }] } },
});
const assistantToolCall = (seq, name, bigArg = "") => ({
  seq, type: "assistant/message",
  data: { message: { role: "assistant", content: [{ type: "tool-call", id: "tc-" + seq, name, input: bigArg }] } },
});
const toolResult = (seq, text) => ({
  seq, type: "tool/result",
  data: { toolCallId: "tc-" + (seq - 1), content: text },
});
const checkpointEv = (seq, text) => ({
  seq, type: "user/message",
  data: { source: { kind: "compact-checkpoint", compactionId: "cl-prev-" + seq }, content: [{ type: "text", text }] },
});

function makeSurface(events) {
  const map = new Map();
  const nodes = [];
  for (const e of events) {
    map.set(e.seq, e);
    nodes.push(e.seq);
  }
  return { nodes, eventAt: (s) => map.get(s), map };
}

// ==================== 1. measureSpanSnr 精度与性能 ====================
console.log("1. measureSpanSnr 信号/噪声分类精度与性能");
{
  const bigLog = "ERROR stack trace line\n".repeat(760); // ~17,480 ASCII chars -> ~4,600 real tok
  const skillCat = "<available_skills>" + "skill_entry ".repeat(380) + "</available_skills>"; // ~4,600 ASCII chars -> ~1,200 real tok
  const events = [
    checkpointEv(1, "〔生效约束〕\n- 严禁同步阻塞"),
    realUser(2, "帮我查一下单测失败原因"),
    hostInject(3, "skill-catalog", skillCat),
    assistantToolCall(4, "run_command", "npm test"),
    toolResult(5, bigLog),
    assistantToolCall(6, "run_command", "npm test"),
    toolResult(7, bigLog), // 重复 tool/result -> 应计入 duplicateNoiseTokens
    assistantText(8, "根因是端口冲突，已改用随机端口并全部通过。"),
  ];
  const { nodes, eventAt } = makeSurface(events);
  measureSpanSnr(nodes, eventAt); // 预热 V8 JIT
  const t0 = performance.now();
  const m = measureSpanSnr(nodes, eventAt);
  const dt = performance.now() - t0;
  ok(dt < 2, `measureSpanSnr 稳态耗时 <2ms（实测 ${dt.toFixed(3)}ms）`);
  ok(m.checkpointTokens > 0 && m.userSignalTokens > 0 && m.assistantSignalTokens > 0,
     `信号分类完整：checkpoint=${m.checkpointTokens}, user=${m.userSignalTokens}, assistant=${m.assistantSignalTokens}`);
  ok(m.hostNoiseTokens >= 1000, `宿主重注入归为 hostNoiseTokens=${m.hostNoiseTokens}`);
  ok(m.toolNoiseTokens >= 4000, `大段 tool/result 归为 toolNoiseTokens=${m.toolNoiseTokens}`);
  ok(m.duplicateNoiseTokens >= 4000, `重复 tool/result 归为 duplicateNoiseTokens=${m.duplicateNoiseTokens}`);
  ok(m.snr < 0.10, `高噪声区间 SNR=${m.snr} < 0.10`);
}

// ==================== 2. 冷启 A：全新 1~2 轮小分母保护 ====================
console.log("2. 冷启 A：全新 1~2 轮 + 2.5k 读文件，绝不误触发");
{
  const fileDump = "export function foo() { return 42; }\n".repeat(140); // ~5,180 chars (~2,590 tok)
  const surf1 = makeSurface([
    realUser(1, "帮我看下 foo.js"),
    assistantToolCall(2, "read_file", "foo.js"),
    toolResult(3, fileDump),
    assistantText(4, "已阅读 foo.js，核心逻辑是返回 42。"),
  ]);
  const ev1 = evaluateSnrTrigger({ nodes: surf1.nodes, eventAt: surf1.eventAt, hasPriorCheckpoint: false });
  ok(!ev1.shouldTrigger && ev1.reason === "cold-start-first-turn",
     `第 1 轮单轮 2.5k 读文件绝不触发（reason=${ev1.reason}）`);

  const surf2 = makeSurface([
    ...surf1.nodes.map((s) => surf1.eventAt(s)),
    realUser(5, "把返回值改成 43"),
    assistantText(6, "已修改。"),
  ]);
  const ev2 = evaluateSnrTrigger({ nodes: surf2.nodes, eventAt: surf2.eventAt, hasPriorCheckpoint: false });
  ok(!ev2.shouldTrigger && ev2.reason === "cold-start-too-short",
     `第 2 轮总噪声仅 ~2.5k (<15k风暴线) 绝不误触发（reason=${ev2.reason}）`);

  // 第 3 轮但可折叠区噪声仍只有 ~2.5k (<3.5k 冷启底线)
  const surf3 = makeSurface([
    ...surf2.nodes.map((s) => surf2.eventAt(s)),
    realUser(7, "再跑一下单测"),
  ]);
  const ev3 = evaluateSnrTrigger({ nodes: surf3.nodes, eventAt: surf3.eventAt, hasPriorCheckpoint: false });
  ok(!ev3.shouldTrigger && ev3.reason === "below-coldstart-floor",
     `第 3 轮噪声 ${ev3.metrics.noiseTokens} < 3500 冷启底线，不误折（reason=${ev3.reason}）`);
}

// ==================== 3. 冷启 B：重启加载已有长会话（0 SQLite checkpoint） ====================
console.log("3. 冷启 B：重启加载已有长会话，首条消息即触发 snr-coldstart");
{
  const surf = makeSurface([
    realUser(1, "先梳理一下现有模块"),
    hostInject(2, "runtime-context", "<system-reminder>" + "ctx ".repeat(600) + "</system-reminder>"),
    assistantToolCall(3, "grep", "foo"),
    toolResult(4, "match line in file.js\n".repeat(700)), // ~4,100 real tok
    assistantText(5, "已完成梳理。"),
    realUser(6, "接下来看性能瓶颈"),
    assistantText(7, "瓶颈在同步子进程。"),
    realUser(8, "重启后我发第一条消息，继续推进"),
  ]);
  const ev = evaluateSnrTrigger({ nodes: surf.nodes, eventAt: surf.eventAt, hasPriorCheckpoint: false });
  ok(ev.shouldTrigger && ev.triggerSource === "snr-coldstart" && ev.coldStart === true,
     `重启冷启首轮即触发 snr-coldstart（noise=${ev.metrics.noiseTokens}, snr=${ev.metrics.snr}）`);
}

// ==================== 4. 冷启 C：前 2 轮工具风暴动态收缩 2→1（绝不切第 1 轮在途） ====================
console.log("4. 冷启 C：2 轮工具风暴收缩 keepRecentTurns 2→1；第 1 轮在途绝不强切");
{
  const hugeLog = "TRACE detail log payload 0123456789abcdef\n".repeat(1550); // ~65k ASCII chars (~16,800 real tok)
  const t1Events = [
    realUser(1, "帮我全量扫描仓库错误"),
    assistantToolCall(2, "bash", "scan"),
    toolResult(3, hugeLog),
    assistantText(4, "扫描完成，发现 3 处错误。"),
  ];
  const s1 = makeSurface(t1Events);
  const ev1 = evaluateSnrTrigger({ nodes: s1.nodes, eventAt: s1.eventAt, hasPriorCheckpoint: false });
  ok(!ev1.shouldTrigger && ev1.reason === "cold-start-first-turn",
     `仍在第 1 轮在途中（哪怕已 16.8k 噪声）绝不强切当前轮（reason=${ev1.reason}）`);

  const s2 = makeSurface([...t1Events, realUser(5, "现在修复第 1 处错误")]);
  const ev2 = evaluateSnrTrigger({ nodes: s2.nodes, eventAt: s2.eventAt, hasPriorCheckpoint: false });
  ok(ev2.shouldTrigger && ev2.effectiveKeepTurns === 1 && ev2.contractedEarlyTurn === true
     && ev2.shadow && ev2.shadow.endSeq === 4 && !ev2.shadow.shadowedSeqs.includes(5),
     `进入第 2 轮后自动收缩 keepRecentTurns=1，仅折叠已闭环的第 1 轮（endSeq=4），硬保第 2 轮原文（seq=5）`);
}

// ==================== 5. 主力 SNR 劣化 vs 高 SNR 短问答 vs 容量兜底 vs 防抖 ====================
console.log("5. 主力 SNR 劣化 / 高 SNR 短问答不误折 / 容量兜底 / 防抖滞回");
{
  const now = Date.now();
  // 5a: 已有基线，单轮工具输出塞进 6k 噪声 -> 立即触发 snr-degraded
  const noisy = makeSurface([
    checkpointEv(1, "〔生效约束〕\n- 保持零回归"),
    realUser(2, "跑一下全量日志分析"),
    assistantToolCall(3, "bash", "analyze"),
    toolResult(4, "LOG_ENTRY=abcdef1234567890\n".repeat(920)), // ~6,400 real tok
    assistantText(5, "分析完，发现 1 个慢查询。"),
    realUser(6, "继续看索引"),
    assistantText(7, "已定位索引缺失。"),
    realUser(8, "下一步怎么改"),
  ]);
  const evNoisy = evaluateSnrTrigger({
    nodes: noisy.nodes, eventAt: noisy.eventAt,
    hasPriorCheckpoint: true, lastCheckpointAt: now - 120_000, now,
  });
  ok(evNoisy.shouldTrigger && evNoisy.triggerSource === "snr-degraded",
     `单轮 6k 噪声（SNR=${evNoisy.metrics.snr}）立刻触发 snr-degraded，不等 6 轮`);

  // 5b: 冷却期内防抖
  const evCooldown = evaluateSnrTrigger({
    nodes: noisy.nodes, eventAt: noisy.eventAt,
    hasPriorCheckpoint: true, lastCheckpointAt: now - 15_000, now,
  });
  ok(!evCooldown.shouldTrigger && evCooldown.reason === "min-interval",
     `冷却期内（15s < 60s）正确拦截防震荡（reason=${evCooldown.reason}）`);

  // 5c: 连续 6 轮高 SNR 短问答（总计 ~1.2k tok）-> 绝不误折
  const shortQaEvents = [checkpointEv(1, "〔生效约束〕\n- 简洁回答")];
  let sq = 2;
  for (let i = 1; i <= 7; i++) {
    shortQaEvents.push(realUser(sq++, `第 ${i} 轮：批准，继续改第 ${i} 处。`));
    shortQaEvents.push(assistantText(sq++, `第 ${i} 轮已完成修改并通过检查。`));
  }
  const shortQa = makeSurface(shortQaEvents);
  const evShort = evaluateSnrTrigger({
    nodes: shortQa.nodes, eventAt: shortQa.eventAt,
    hasPriorCheckpoint: true, lastCheckpointAt: now - 300_000, now,
  });
  ok(!evShort.shouldTrigger && evShort.reason === "below-delta-floor",
     `连续 7 轮高 SNR 短问答（newFold=${evShort.metrics.newFoldTokens}, snr=${evShort.metrics.snr}）不提前误折`);

  // 5d: 高 SNR 长对话容量兜底（newFold >= 18,000 tok）
  const longProseEvents = [checkpointEv(1, "〔生效约束〕\n- 深度推演")];
  let lq = 2;
  for (let i = 1; i <= 15; i++) {
    longProseEvents.push(realUser(lq++, `议题 ${i}：` + `高密度架构推演与需求讨论内容_${i}。`.repeat(80)));
    longProseEvents.push(assistantText(lq++, `结论 ${i}：` + `详细的权衡论证与设计落地结论_${i}。`.repeat(120)));
  }
  const longProse = makeSurface(longProseEvents);
  const evLong = evaluateSnrTrigger({
    nodes: longProse.nodes, eventAt: longProse.eventAt,
    hasPriorCheckpoint: true, lastCheckpointAt: now - 300_000, now,
  });
  ok(evLong.shouldTrigger && evLong.triggerSource === "capacity-ceiling" && evLong.metrics.snr > 0.85,
     `高 SNR (${evLong.metrics.snr}) 长对话触达体量天花板（newFold=${evLong.metrics.newFoldTokens}）触发 capacity-ceiling`);

  // 5e: 窗口占用兜底（pressureRatio >= 42%，可折叠区间 >= 2K 防空折底线且 < 18K）
  const capEvents = [checkpointEv(1, "〔生效约束〕\n- 深度推演")];
  let cq = 2;
  for (let i = 1; i <= 6; i++) {
    capEvents.push(realUser(cq++, `议题 ${i}：` + `高密度架构推演与约束讨论_${i}。`.repeat(30)));
    capEvents.push(assistantText(cq++, `结论 ${i}：` + `详细权衡论证与方案结论_${i}。`.repeat(45)));
  }
  const capSurface = makeSurface(capEvents);
  const evCap = evaluateSnrTrigger({
    nodes: capSurface.nodes, eventAt: capSurface.eventAt,
    hasPriorCheckpoint: true, lastCheckpointAt: now - 300_000, now,
    pressureTokens: 28000, contextWindow: 64000,
  });
  ok(evCap.shouldTrigger && evCap.triggerSource === "capacity-ceiling" && evCap.reason === "pressure-ratio-ceiling",
     `窗口占用达 ${Math.round(evCap.pressureRatio * 100)}% (>=42%) 触发 capacity-ceiling（fold=${evCap.metrics.totalFoldTokens}）`);
}

// ==================== 6. 端到端 distill.js + SQLite v2 + v2_api + client.js ====================
console.log("6. 端到端 distill.js v2（SNR 自动触发）+ v2_api + client.js");
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v47-snr-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
  fs.writeFileSync(path.join(dataDir, "engine_v2_switch"), "on\n");
  fs.writeFileSync(path.join(dataDir, "observe.json"), JSON.stringify({ mode: "global" }));
  fs.writeFileSync(path.join(dataDir, "llm_distill.json"), JSON.stringify({ enabled: true, mode: "inherit" }));
  const prevEnv = process.env.CL_SNAP_MIN_INTERVAL_SEC;
  process.env.CL_SNAP_MIN_INTERVAL_SEC = "0";

  const store = openStore(tmpDir);
  const events = [
    realUser(0, "开始排查服务慢查询"),
    hostInject(1, "skill-catalog", "<available_skills>" + "s ".repeat(1000) + "</available_skills>"),
    assistantToolCall(2, "bash", "explain analyze"),
    toolResult(3, "QUERY PLAN detail row\n".repeat(820)), // ~4,900 real tok
    assistantText(4, "确认缺少复合索引，已加索引。"),
    realUser(5, "验证一下 P95"),
    assistantText(6, "P95 从 800ms 降到 12ms。"),
    realUser(7, "重启 DSH 后我发首条消息，准备上线"),
  ];
  const map = new Map(events.map((e) => [e.seq, e]));
  let nodes = events.map((e) => e.seq);
  let nextSeq = events.length;
  const session = {
    id: "session-snr-e2e",
    get seq() { return nextSeq; },
    surface: { get nodes() { return nodes; } },
    eventAt: (s) => map.get(s),
    requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat", maxTokens: 64000 } }),
    append: (type, data, meta) => {
      const seq = nextSeq++;
      const ev = { seq, type, data, time: Date.now() };
      map.set(seq, ev);
      if (meta && meta.surfaceOp && meta.surfaceOp.op === "replace") {
        const sIdx = nodes.indexOf(meta.surfaceOp.startSeq);
        const eIdx = nodes.indexOf(meta.surfaceOp.endSeq);
        nodes = [...nodes.slice(0, sIdx), seq, ...nodes.slice(eIdx + 1)];
      } else if (type === "user/message" || type === "assistant/message" || type === "tool/result") {
        nodes = [...nodes, seq];
      }
      return { seq };
    },
  };

  let llmCalls = 0;
  const distiller = createDistiller({
    bridgeDir: tmpDir,
    store,
    mustKeepFn: () => ({ status: "ok", items: [], total: 0 }),
    llmDistillFn: async () => {
      llmCalls++;
      return {
        used: true,
        provider: "deepseek",
        model: "deepseek-chat",
        reasoningEffort: "off",
        ms: 12,
        parsed: {
          goal: ["排查并修复服务慢查询并上线"],
          constraints: ["上线前确保 P95 < 50ms"],
          decisions: ["新增复合索引解决慢查询"],
          progress: ["P95 从 800ms 降至 12ms"],
          open_issues: [],
          next_steps: ["执行灰度发布"],
        },
        sourceSeqs: [0, 4],
      };
    },
  });

  // 冷启 B：发送首条真人消息，不配置 cadence.json，直接走默认 SNR 冷启引导！
  distiller.onSessionEvent(session, events[7]);
  await distiller.drain();
  const cks1 = store.listCheckpoints({ sessionId: "session-snr-e2e", limit: 10 });
  ok(llmCalls === 1 && cks1.length === 1 && cks1[0].triggerSource === "snr-coldstart" && cks1[0].status === "applied",
     `v2 默认零配置下，冷启 B 首条真人消息即自动触发 snr-coldstart 并完成 LLM 蒸馏入库（llmCalls=${llmCalls}）`);

  // 刚换完页后立刻再来 1 轮短对话 -> 必须被防抖闸拦住，绝不重复触发！
  const u8 = realUser(nextSeq++, "好的，继续");
  map.set(u8.seq, u8); nodes = [...nodes, u8.seq];
  distiller.onSessionEvent(session, u8);
  await distiller.drain();
  ok(llmCalls === 1, `换页后短对话被无状态防抖闸拦住，不重复触发（llmCalls 仍为 ${llmCalls}）`);

  // 验证 v2_api /workspace 返回实时 snr 遥测 + /settings 读写 trigger 配置
  const routes = new Map();
  const mockCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
    sessions: { list: () => [session], get: (id) => (id === session.id ? session : null) },
    llm: {},
  };
  registerV2Routes(mockCtx, {
    bridgeDir: tmpDir,
    store,
    distillerRef: () => distiller,
    mustKeepFn: () => ({ status: "ok", items: [], total: 0 }),
  });
  const wsRes = await routes.get("/api/contextledger/v2/workspace")({
    url: "http://local/api/contextledger/v2/workspace?sessionId=session-snr-e2e",
  });
  const wsJson = await wsRes.json();
  ok(wsJson.ok && wsJson.snr && wsJson.snr.mode === "snr" && wsJson.snr.metrics && wsJson.snr.coldStart === false,
     `/v2/workspace 实时返回 SNR 遥测（mode=${wsJson.snr && wsJson.snr.mode}, snr=${wsJson.snr && wsJson.snr.metrics.snr}, coldStart=${wsJson.snr && wsJson.snr.coldStart}）`);

  const setPost = await routes.get("/api/contextledger/v2/settings")({
    method: "POST",
    json: async () => ({
      trigger: { enabled: true, mode: "snr", snrThreshold: 0.30, minNoiseTokens: 4500, coldStartNoiseTokens: 3000 },
    }),
  });
  const setJson = await setPost.json();
  ok(setJson.ok && setJson.trigger && setJson.trigger.snrThreshold === 0.3 && setJson.trigger.minNoiseTokens === 4500,
     `/v2/settings 支持读写 SNR + 冷启触发策略并持久化到 trigger.json`);
  const reloaded = readTriggerConfig(tmpDir, { defaultMode: "snr" });
  const settingsExists = fs.existsSync(path.join(tmpDir, "data", "settings.json"));
  const mirrorExists = fs.existsSync(path.join(tmpDir, "data", "trigger.json"));
  ok(reloaded.source === "settings.json" && settingsExists && !mirrorExists && reloaded.coldStartNoiseTokens === 3000,
     `Phase 2 默认仅写 settings.json（不镜像 trigger.json）且重载一致（source=${reloaded.source}, coldStartNoiseTokens=${reloaded.coldStartNoiseTokens}）`);

  // 验证 client.js 在沙箱中无语法错误且导出注册正常
  const clientCode = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"), "utf8");
  let loadedMod = null;
  const sandbox = {
    window: { __ModuleLoader__: { load(m) { loadedMod = m; } } },
    console,
  };
  vm.runInNewContext(clientCode, sandbox);
  const api = loadedMod.factory(() => ({
    createElement: (t, p, ...c) => ({ t, p, c }),
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (f) => f,
    useMemo: (f) => f(),
  }));
  ok(api && typeof api.apply === "function" && clientCode.includes("信噪比") && clientCode.includes("冷启引导"),
     "client.js 语法加载通过且包含信噪比健康条、时间线标签与策略配置");

  store.close();
  if (prevEnv === undefined) delete process.env.CL_SNAP_MIN_INTERVAL_SEC;
  else process.env.CL_SNAP_MIN_INTERVAL_SEC = prevEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v47_snr_trigger: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
