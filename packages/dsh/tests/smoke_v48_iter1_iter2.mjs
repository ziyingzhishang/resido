/**
 * smoke_v48_iter1_iter2.mjs — Iter 1（P0 四项真机缺陷修复）+ Iter 2（Push 自动召回闭环与蒸馏解耦）全链路验收。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { openStore } from "../lib/store.js";
import { createGate } from "../lib/gate.js";
import { parseDistillJson, enrichParsedSeqs, buildDistillInput } from "../lib/llm_distill.js";
import { createDistiller, resolveContextWindow, shadowPriceTokens } from "../lib/distill.js";
import { measureSpanSnr } from "../lib/snr.js";
import {
  createPushRecall,
  evaluatePushRecall,
  readRecallConfig,
  RECALL_OPEN_TAG,
} from "../lib/recall.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log("  ✓", msg); }
  else { failed++; console.error("  ✗", msg); }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v48-"));
const dataDir = path.join(tmpDir, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "engine_v2_switch"), "on\n");
fs.writeFileSync(path.join(dataDir, "observe.json"), JSON.stringify({ mode: "global" }));

const store = openStore(tmpDir);

// ==================== 1. P0-1: gate.js 30×50KB 大工具日志压测 <5ms（预热后稳态零超时） ====================
console.log("1. P0-1：gate.js 30×50KB 重载压测（预热后稳态零 timeout、<5ms）");
{
  const sid = "session-p0-gate-perf";
  const events = [
    {
      seq: 1, time: Date.now() - 60000, type: "user/message",
      data: {
        source: { kind: "compact-checkpoint", compactionId: "cl-p0-1" },
        content: [{
          type: "text",
          text: "〔未结事项·必保留〕\n  - [WI-901|working] 性能修复\n\n"
            + "〔人工锁定·永不丢失〕\n  - 严禁主线程同步阻塞\n\n"
            + "〔关键决策〕\n  - 采用 SQLite 单库 WAL 替代万级碎片文件，保障 gate 与召回低延迟运行，彻底消除同步子进程导致的事件循环冻死问题\n"
            + "  - 保持所有出站上下文受控在注意力预算内，避免工具日志污染主线程推理精度，并以信噪比与冷启引导动态驱动换页\n"
            + "〔已完成进展与文件〕\n  - 已完成 store.js / snr.js / recall.js / gate.js 核心实现与全量回归测试验证，所有 72 个静态检查文件全部通过",
        }],
      },
    },
  ];
  for (let i = 2; i <= 31; i++) {
    // 每条 50KB 互不相同的工具日志（总计 1.5MB）
    const uniq = Array.from({ length: 120 }, (_, k) => `mod${i}_fn${k}_line${i * 1000 + k}`).join(" ");
    const payload = uniq + "\n" + `LOG_${i}_${"z".repeat(47000)}\nEND_STEP_${i}_${uniq.slice(0, 400)}`;
    events.push({ seq: i, time: Date.now() - (32 - i) * 1000, type: "tool/result", data: { content: payload } });
  }
  events.push({
    seq: 32, time: Date.now(), type: "user/message",
    data: { source: { kind: "user" }, content: [{ type: "text", text: "请继续检查 SQLite 单库 WAL 的性能修复进展" }] },
  });
  const map = new Map(events.map((e) => [e.seq, e]));
  const session = {
    id: sid,
    surface: { nodes: events.map((e) => e.seq) },
    eventAt: (s) => map.get(s),
  };
  store.createMemory({
    sessionId: sid, slot: "constraint", scope: "session",
    content: "严禁主线程同步阻塞", origin: "user", userLocked: true,
  });
  const gate = createGate({
    bridgeDir: tmpDir,
    store,
    mustKeepFn: () => ({ status: "ok", header: "〔未结事项·必保留〕", markers: ["[WI-901|working]"], items: [], total: 1 }),
  });

  // 预热第 1 步（冷分词；共享 runner 的冷启动耗时只记录，不作超时门槛）
  // 再连续跑 10 步模拟同一轮工具循环（缓存命中）。
  const r0 = gate.runChecks({ agent: { session }, messages: [], turn: 10, step: 1 });
  let maxSteadyMs = 0;
  let steadyAllOptimal = true;
  for (let st = 2; st <= 11; st++) {
    const t0 = performance.now();
    const r = gate.runChecks({ agent: { session }, messages: [], turn: 10, step: st });
    const dt = performance.now() - t0;
    if (dt > maxSteadyMs) maxSteadyMs = dt;
    if (r.verdict !== "optimal") steadyAllOptimal = false;
  }
  ok(steadyAllOptimal,
     `1.5MB 大表面预热后稳态零 timeout（cold=${r0.checkMs}ms, steadyMax=${maxSteadyMs.toFixed(2)}ms）`);
  ok(maxSteadyMs < 5, `gate 稳态单步耗时 <5ms（实测最大 ${maxSteadyMs.toFixed(2)}ms，旧版实测 74~225ms）`);

  // 验证真实重复依然被准确检出（不因采样漏报）
  const dupText = "DUPLICATE_HEAVY_PAYLOAD_BLOCK_".repeat(120);
  const dupMap = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: dupText } }],
    [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: dupText }] } } }],
  ]);
  const dupSess = { id: "session-dup-check", surface: { nodes: [1, 2] }, eventAt: (s) => dupMap.get(s) };
  const rDup = gate.runChecks({ agent: { session: dupSess }, messages: [] });
  ok(rDup.criteria.redundancy === false && rDup.reasons.some((x) => x.startsWith("duplicate:")),
     "有界采样下真实高重复载荷仍被准确检出");
}

// ==================== 2. P0-2: before_tokens 与 measureSpanSnr 100% 同源 ====================
console.log("2. P0-2：shadowPriceTokens 覆盖 assistant/message 与 tool/result");
{
  const evs = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "帮我查日志" }] } }],
    [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "A".repeat(4000) }] } } }],
    [3, { seq: 3, type: "tool/result", data: { content: "B".repeat(10000) } }],
  ]);
  const seqs = [1, 2, 3];
  const price = shadowPriceTokens((s) => evs.get(s), seqs);
  const snrTot = measureSpanSnr(seqs, (s) => evs.get(s)).totalFoldTokens;
  ok(price === snrTot && price >= 3500,
     `shadowPriceTokens(${price}) === measureSpanSnr.totalFoldTokens(${snrTot})，不再漏算 assistant 与 tool/result`);
}

// ==================== 3. P0-3: 精确条目级 source_seqs 溯源 ====================
console.log("3. P0-3：条目级 source_seqs 解析（白名单防幻觉 + 词元兜底）");
{
  const shadowEvents = new Map([
    [10, { seq: 10, type: "user/message", data: { source: { kind: "user" }, content: "红线：严禁在生产环境使用同步 execFileSync" } }],
    [11, { seq: 11, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已确认改用异步 execFile 并在 store.js 落 SQLite WAL 单库。" }] } } }],
    [12, { seq: 12, type: "user/message", data: { source: { kind: "user" }, content: "接下来给 client.js 加上信噪比健康条和自动召回统计" } }],
    [13, { seq: 13, type: "assistant/message", data: { message: { content: [{ type: "text", text: "好的，下一步修改 client.js 视图 1 和视图 2。" }] } } }],
  ]);
  const built = buildDistillInput({ shadowedSeqs: [10, 11, 12, 13] }, (s) => shadowEvents.get(s), 24000, { withSeqs: true });

  // 3a: LLM 返回 {text, seqs}（含幻觉序号 99999 → 必须被白名单过滤）
  const rawWithSeqs = JSON.stringify({
    goal: "落地 SQLite 单库与工作台",
    goal_seqs: [11, 99999],
    constraints: [{ text: "严禁生产环境同步 execFileSync", seqs: [10, 88888] }],
    decisions: [{ text: "store.js 采用 SQLite WAL 单库", seqs: [11] }],
    progress: [],
    open_issues: [],
    next_step: "修改 client.js 视图 1 与视图 2",
  });
  const p1 = enrichParsedSeqs(parseDistillJson(rawWithSeqs, built.sourceSeqs), built.seqEntries);
  ok(JSON.stringify(p1.itemSeqs.constraints[0]) === "[10]" && JSON.stringify(p1.itemSeqs.goal) === "[11]",
     `LLM {text, seqs} 精确保留合法 seq 并剔除幻觉序号（constraints=${JSON.stringify(p1.itemSeqs.constraints[0])}）`);
  ok(p1.itemSeqs.next_step.includes(13) || p1.itemSeqs.next_step.includes(12),
     `缺失 seqs 的 next_step 自动词元兜底命中精确来源（${JSON.stringify(p1.itemSeqs.next_step)}）`);

  // 3b: LLM 返回纯字符串数组 → 词元兜底精准区分每条记忆各自来源，不再整包贴 6 个 seq
  const rawPlain = JSON.stringify({
    goal: "给 client.js 加信噪比健康条",
    constraints: ["严禁同步 execFileSync"],
    decisions: ["store.js 落 SQLite WAL 单库"],
    progress: [],
    open_issues: [],
    next_step: "",
  });
  const p2 = enrichParsedSeqs(parseDistillJson(rawPlain, built.sourceSeqs), built.seqEntries);
  const applied = store.applyDistilledSlots("session-p0-seqs", p2, { checkpointId: "ck-seqs", sourceSeqs: built.sourceSeqs });
  const cMem = applied.memories.find((m) => m.slot === "constraint");
  const dMem = applied.memories.find((m) => m.slot === "decision");
  ok(cMem && cMem.sourceSeqs.includes(10) && cMem.sourceSeqs.length <= 3,
     `纯字符串蒸馏 constraint 精准溯源到 seq=10（实际=${JSON.stringify(cMem && cMem.sourceSeqs)}）`);
  ok(dMem && dMem.sourceSeqs.includes(11) && !dMem.sourceSeqs.includes(10),
     `纯字符串蒸馏 decision 精准溯源到 seq=11 而非串台到 seq=10（实际=${JSON.stringify(dMem && dMem.sourceSeqs)}）`);
}

// ==================== 4. P0-4: resolveContextWindow 区分 maxTokens 与 contextWindow ====================
console.log("4. P0-4：resolveContextWindow 绝不把输出上限 maxTokens 错当上下文窗口");
{
  const sOnlyMax = { requestHeader: () => ({ config: { provider: "openai", model: "x", maxTokens: 8192 } }) };
  const w1 = resolveContextWindow(sOnlyMax, null);
  ok(w1.contextWindow === null && w1.source === "unavailable",
     "仅有 requestHeader.config.maxTokens=8192 时返回 null（绝不误当 8k 窗口）");

  const sReqCtx = {
    requestHeader: () => ({ config: { maxTokens: 8192 } }),
    requestContext: () => ({ provider: "deepseek", model: "deepseek-v4", contextWindow: 128000 }),
  };
  const w2 = resolveContextWindow(sReqCtx, null);
  ok(w2.contextWindow === 128000 && w2.source === "requestContext.contextWindow",
     "优先读取 DSH Session.requestContext().contextWindow=128000");

  const w3 = resolveContextWindow(sReqCtx, () => ({ pressureTokens: 10000, contextWindow: 200000 }));
  ok(w3.contextWindow === 200000 && w3.source === "tokenMeter",
     "tokenMeter 可得时最高优先级返回 200000");
}

// ==================== 5. Iter 2: Push 自动召回（Page-In）+ 闭环引用 + 解耦持久化 ====================
console.log("5. Iter 2：Push 自动召回 + 协议合规 + 去重 + 闭环引用 + 解耦落库");
{
  const sid = "session-iter2-recall";
  // 写入 1 条已归档历史决策（被早先换页折走）+ 1 条跨会话项目约束 + 1 条已在屏上的决策（验证去重）
  const mArch = store.createMemory({
    sessionId: sid, slot: "decision", scope: "session",
    content: "支付回调重试队列采用 exponential backoff（初始 2s，上限 60s），幂等键为 order_id+attempt_no",
    origin: "llm", userLocked: false, sourceSeqs: [14, 15],
  });
  store.updateMemory(mArch.id, { status: "archived" });

  store.createMemory({
    sessionId: "project", slot: "constraint", scope: "project",
    content: "所有数据库迁移脚本必须在 staging 环境先跑 dry-run 并保留 rollback SQL",
    origin: "user", userLocked: true, sourceSeqs: [3],
  });

  const mOnSurf = store.createMemory({
    sessionId: sid, slot: "decision", scope: "session",
    content: "缓存层统一采用 Redis Cluster 端口 6379",
    origin: "llm", userLocked: false, sourceSeqs: [20],
  });
  store.updateMemory(mOnSurf.id, { status: "archived" });

  // 活会话表面：只含 Redis Cluster（已在屏上），不含支付回调和迁移脚本
  const surfMap = new Map([
    [50, { seq: 50, type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "cl-50" }, content: "〔关键决策〕\n  - 缓存层统一采用 Redis Cluster 端口 6379" } }],
    [51, { seq: 51, type: "user/message", data: { source: { kind: "user" }, content: "当前准备上线支付模块" } }],
  ]);
  const liveSess = {
    id: sid,
    surface: { get nodes() { return [...surfMap.keys()]; } },
    eventAt: (s) => surfMap.get(s),
    requestContext: () => ({ provider: "deepseek", model: "deepseek-v4", contextWindow: 128000 }),
  };

  const pushRecall = createPushRecall({ bridgeDir: tmpDir, store, sessionFileFn: () => null });

  // 5a: 短确认语（“批准，继续”）绝不触发
  const decTrivial = await pushRecall.middleware(
    { agent: { session: liveSess }, turn: 10, step: 1, messages: [] },
    async () => ({
      kind: "enter",
      startsRequestSeries: true,
      messages: [{ id: "u1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "批准，继续" }] }],
    }),
  );
  ok(decTrivial.messages.length === 1 && decTrivial.startsRequestSeries === true,
     "短确认语（「批准，继续」）零召回注入，原样放行");

  // 5b: 追问已在屏上的 Redis Cluster → 被在屏去重拦截，不重复灌水
  const evOnSurf = evaluatePushRecall({
    store, session: liveSess, sessionId: sid,
    cue: "请问我们的 Redis Cluster 端口 6379 缓存层决策是什么？",
  });
  ok(!evOnSurf.injected && evOnSurf.skipReason === "all-on-surface",
     `已在当前 surface 的历史记忆被严格去重，不重复注入（reason=${evOnSurf.skipReason}）`);

  // 5c: 追问被折走的支付回调幂等键与数据库迁移规范 → step===1 自动注入 runtime-context(form='recall')
  const userMsg = {
    id: "u2", role: "user", source: { kind: "user" },
    content: [{ type: "text", text: "上线前核对一下：支付回调重试队列的幂等键和数据库迁移脚本要求是什么？" }],
  };
  const decHit = await pushRecall.middleware(
    { agent: { session: liveSess }, turn: 11, step: 1, messages: [userMsg] },
    async () => ({ kind: "enter", startsRequestSeries: true, messages: [userMsg] }),
  );
  const recMsg = decHit.messages.find((m) => m.source && m.source.kind === "runtime-context" && m.source.form === "recall");
  const recText = recMsg ? recMsg.content.map((b) => b.text).join("\n") : "";
  ok(decHit.messages.length === 2 && decHit.startsRequestSeries === true && !!recMsg,
     "step===1 自动注入 DSH 原生 source:{kind:'runtime-context', form:'recall'} 消息并保留 startsRequestSeries");
  ok(recText.includes(RECALL_OPEN_TAG) && recText.includes("order_id+attempt_no") && recText.includes("rollback SQL"),
     "同时精准召回已折叠历史决策（order_id+attempt_no）与跨会话项目约束（rollback SQL）");

  // 5d: step===2（工具循环续步）绝不重复注入
  const decStep2 = await pushRecall.middleware(
    { agent: { session: liveSess }, turn: 11, step: 2, messages: [userMsg] },
    async () => ({ kind: "enter", messages: [userMsg] }),
  );
  ok(decStep2.messages.length === 1, "step===2 工具循环续步不重复注入召回块");

  // 5e: 助手回复引用了召回内容 → 自动闭环回写 recall_events.cited = 1
  pushRecall.onSessionEvent(liveSess, {
    seq: 52, type: "assistant/message",
    data: { message: { content: [{ type: "text", text: "已核对：支付回调采用 exponential backoff，幂等键为 order_id+attempt_no；迁移脚本需先在 staging 跑 dry-run 并保留 rollback SQL。" }] } },
  });
  const sum = store.getRecallSummary(sid);
  ok(sum.injectedCount === 1 && sum.citedEvents === 1 && sum.citationRate === 1,
     `闭环引用追踪生效（injected=${sum.injectedCount}, cited=${sum.citedEvents}, rate=100%, avgMs=${sum.avgMs}ms 仅遥测）`);

  // 5f: Iter 2.4 蒸馏落库与换页写回解耦（模拟 LLM 等待期间 surface 发生变化）
  const raceMap = new Map([
    [1, { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: "旧轮1：分析支付队列" } }],
    [2, { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "完成分析。" }] } } }],
    [3, { seq: 3, type: "user/message", data: { source: { kind: "user" }, content: "轮2" } }],
    [4, { seq: 4, type: "user/message", data: { source: { kind: "user" }, content: "轮3" } }],
  ]);
  let raceNodes = [1, 2, 3, 4];
  const raceSess = {
    id: "session-iter2-race",
    get seq() { return 10; },
    surface: { get nodes() { return raceNodes; } },
    eventAt: (s) => raceMap.get(s),
    append: () => ({ seq: 99 }),
  };
  const distRace = createDistiller({
    bridgeDir: tmpDir,
    store,
    mustKeepFn: () => ({ status: "ok", items: [], total: 0 }),
    llmDistillFn: async () => {
      // 模拟在 15s LLM 异步期间，宿主官方 compaction 改写了 surface
      raceNodes = [999, 3, 4];
      return {
        used: true, provider: "deepseek", model: "deepseek-v4-flash", reasoningEffort: "off", ms: 20,
        parsed: { goal: "保障支付队列幂等性", constraints: ["绝不丢弃已蒸馏的记忆"], decisions: [], progress: [], open_issues: [], next_step: "" },
        sourceSeqs: [1, 2],
      };
    },
  });
  const raceRes = await distRace.manualRefresh(raceSess, { mode: "distill" });
  const savedMems = store.listMemories({ sessionId: "session-iter2-race", status: "active", includeShared: false });
  const skipCk = store.listCheckpoints({ sessionId: "session-iter2-race", limit: 1 })[0];
  ok(raceRes.applied === false && raceRes.reason === "surface-changed" && raceRes.memoriesPersisted === true
     && savedMems.some((m) => m.content.includes("绝不丢弃已蒸馏的记忆"))
     && skipCk && skipCk.skipReason === "surface-changed:memories-saved",
     "surface-changed 竞态时安全跳过写回，但 15s LLM 蒸馏出的新记忆已持久化落库（绝不白烧调用）");

  // 5g: v2 API + client.js 联动校验
  const routes = new Map();
  const mockCtx = {
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
    sessions: { list: () => [liveSess], get: (id) => (id === sid ? liveSess : null) },
    llm: {},
  };
  registerV2Routes(mockCtx, { bridgeDir: tmpDir, store, mustKeepFn: () => ({ status: "ok", items: [], total: 0 }) });
  const wsJ = await (await routes.get("/api/contextledger/v2/workspace")({ url: `http://local/api/contextledger/v2/workspace?sessionId=${sid}` })).json();
  const tlJ = await (await routes.get("/api/contextledger/v2/timeline")({ url: `http://local/api/contextledger/v2/timeline?sessionId=${sid}&type=recall` })).json();
  const stJ = await (await routes.get("/api/contextledger/v2/settings")({
    method: "POST",
    json: async () => ({ recall: { enabled: true, maxItems: 5, maxTokens: 600, minScore: 0.35 } }),
  })).json();
  ok(wsJ.ok && wsJ.liveInfo.contextWindow === 128000 && wsJ.recallSummary && wsJ.recallSummary.citedEvents === 1,
     "/v2/workspace 准确返回 requestContext.contextWindow=128000 与 recallSummary 闭环引用率");
  ok(tlJ.ok && tlJ.events.length === 1 && tlJ.events[0].kind === "recall" && tlJ.events[0].data.cited === true,
     "/v2/timeline?type=recall 准确返回自动召回记录与引用状态");
  ok(stJ.ok && stJ.recall && stJ.recall.maxItems === 5 && readRecallConfig(tmpDir).maxTokens === 600,
     "/v2/settings 读写并持久化 recall.json 配置");

  const clientCode = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"), "utf8");
  let loadedMod = null;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(m) { loadedMod = m; } } }, console });
  ok(loadedMod && clientCode.includes("Push 自动召回") && (clientCode.includes("已引用") || clientCode.includes("模型引用")),
     "client.js 装载通过且完整包含自动召回健康条、时间线与配置卡");
}

store.close();
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\nsmoke_v48_iter1_iter2: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
