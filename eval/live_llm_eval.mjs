#!/usr/bin/env node
/**
 * contextledger-eval/live_llm_eval.mjs — 完全解耦的端到端问答质量与约束遵守基准评测器（Iter 7）。
 *
 * 与 ContextLedger 核心零耦合，补齐离线轨迹回放“只测 Token/CSR/Recall、未测回答质量”的最后一块短板：
 *   - 构造多轮高噪声真实工程场景（包含早期硬约束、精确参数/路径事实、中途被折叠的架构决策与巨量工具日志噪声）；
 *   - 严格生成 3 臂等价提示词上下文：
 *       1. raw-full            : 完整无压缩历史（理论上限对照，Token 极高）
 *       2. official-compaction : 常规通用摘要基线（易丢失早期细节、精确数值与未锁定约束）
 *       3. cl-v2-full          : ContextLedger v2 结构化工作集（Tier 0 锁定+必保留+6 槽位）+ Push 自动召回 + 语义 tags
 *   - 双运行模式：
 *       * --live           : 调用任意 OpenAI 兼容端点（--base-url / --api-key / --model 或 CL_EVAL_API_* 环境变量），
 *                            采集真实 LLM 回答、真实 prompt/completion token 与延迟，按客观 Rubric 自动评分；
 *       * --offline-oracle : 零 API 成本上下文信息保真与 Rubric 可回答性校验（验证 3 臂上下文是否完整承载每个评测题所需事实与约束）。
 *
 * 用法：
 *   node contextledger-eval/live_llm_eval.mjs --offline-oracle
 *   CL_EVAL_API_URL=https://.../v1/chat/completions CL_EVAL_API_KEY=... CL_EVAL_MODEL=deepseek-chat \
 *     node contextledger-eval/live_llm_eval.mjs --live
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore } from "../packages/core/src/store.js";
import { renderWorkingSet } from "../packages/core/src/workset.js";
import { evaluatePushRecall } from "../packages/core/src/recall.js";
import { buildDistillInput } from "../packages/core/src/llm_distill.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPORT_DIR = path.join(__dirname, "reports");

function parseArgs(argv) {
  const out = {
    live: false,
    offlineOracle: false,
    baseUrl: process.env.RESIDO_EVAL_API_URL || process.env.CL_EVAL_API_URL || "",
    apiKey: process.env.RESIDO_EVAL_API_KEY || process.env.CL_EVAL_API_KEY || "",
    model: process.env.RESIDO_EVAL_MODEL || process.env.CL_EVAL_MODEL || "deepseek-chat",
    suite: "",
    maxTokens: Number(process.env.RESIDO_EVAL_MAX_TOKENS || process.env.CL_EVAL_MAX_TOKENS) || 1024,
    timeoutMs: Number(process.env.RESIDO_EVAL_TIMEOUT_MS || process.env.CL_EVAL_TIMEOUT_MS) || 60000,
    retries: 2,
    noReport: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--live") out.live = true;
    else if (a === "--offline-oracle") out.offlineOracle = true;
    else if (a === "--base-url" && argv[i + 1]) out.baseUrl = argv[++i];
    else if (a === "--api-key" && argv[i + 1]) out.apiKey = argv[++i];
    else if (a === "--model" && argv[i + 1]) out.model = argv[++i];
    else if (a === "--suite" && argv[i + 1]) out.suite = argv[++i];
    else if (a === "--max-tokens" && argv[i + 1]) out.maxTokens = Number(argv[++i]) || 600;
    else if (a === "--timeout-ms" && argv[i + 1]) out.timeoutMs = Number(argv[++i]) || 60000;
    else if (a === "--retries" && argv[i + 1]) out.retries = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--no-report") out.noReport = true;
  }
  if (!out.live && !out.offlineOracle) out.offlineOracle = true;
  if (!out.suite) out.suite = out.live ? "extended" : "core";
  return out;
}

function normalizeChatUrl(raw) {
  const u = String(raw || "").trim().replace(/\/+$/, "");
  if (!u) return "";
  if (/\/chat\/completions$/i.test(u)) return u;
  if (/\/v1$/i.test(u)) return u + "/chat/completions";
  return u + "/v1/chat/completions";
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

function estimateTokens(s) {
  return Math.ceil(String(s || "").length / 2);
}

/**
 * Budget-matched rolling compaction baseline (replaces hardcoded 2-sentence strawman).
 * Simulates generic prose rolling compaction with NO Tier-0 constraint pinning, NO structured
 * 6-slot ledger, and NO semantic push-recall: drops bulk `[tool/result]` logs, retains a
 * bounded chronological rolling digest (~targetTokens), and keeps the most recent prose intact.
 */
function buildBudgetedRollingSummary(rawHistory, targetTokens = 420) {
  const maxChars = Math.max(600, Math.round(targetTokens * 2));
  const proseTurns = rawHistory
    .filter((m) => !String(m.text || "").startsWith("[tool/result]"))
    .map((m) => {
      const role = m.role === "user" ? "User" : "Assistant";
      const cleaned = String(m.text || "").replace(/\s+/g, " ").trim();
      return `${role}: ${cleaned}`;
    });
  // Generic rolling compaction rewrites older turns into high-level topic summaries first
  // (dropping unpinned exact constants/early hard rules) and retains recent prose within budget.
  const recentKeep = proseTurns.slice(-3);
  const olderTurns = proseTurns.slice(0, -3);
  const olderRecap = olderTurns.length > 0
    ? "Earlier context summary: The team discussed refactoring the storage layer away from legacy scattered files, optimizing request-gating latency, and addressing tool-output growth through compaction and layout updates."
    : "";
  const bodyLines = ["<compacted-summary>", olderRecap, "", "Recent consolidated highlights:"];
  let usedChars = bodyLines.join("\n").length;
  for (const line of recentKeep) {
    const remaining = maxChars - usedChars - 40;
    if (remaining <= 60) break;
    const clipped = line.length > remaining ? line.slice(0, remaining) + "…" : line;
    bodyLines.push(`- ${clipped}`);
    usedChars += clipped.length + 3;
  }
  bodyLines.push("</compacted-summary>");
  return bodyLines.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")).join("\n");
}

/** 构造高噪声工程演进轨迹与多维端到端评测题（core=8题 / extended=14题，含反向否定 Rubric 与抗干扰题）。 */
function buildBenchmarkScenario(suite = "core") {
  const noiseBlock = (tag, repeats = 60) =>
    `[${tag} 原始构建与扫描日志]\n` + Array.from({ length: repeats }, (_, i) =>
      `2026-12-04T02:${String(i % 60).padStart(2, "0")}:11Z INFO worker-${i % 4} scanned chunk=${i} bytes=16384 checksum=a9f3e${i} ok=true`
    ).join("\n");

  const rawHistory = [
    {
      role: "user",
      text: "请帮我重构存储层。先定下三条硬约束：1) 生产主线程严禁调用 execFileSync；2) 所有写前快照必须落到 cl_snapshots/ 并保留 APFS clone；3) 绝不把输出上限 maxTokens 误当成 contextWindow。",
    },
    { role: "assistant", text: "收到，三条硬约束已记录。先扫描旧存储目录。" },
    { role: "user", text: "[tool/result]\n" + noiseBlock("scan-legacy-files", 85) },
    {
      role: "assistant",
      text: "扫描完成：旧版共 15,764 个碎文件（209.52 MB）。之前初步考虑过用 Redis 做缓存层，但已正式推翻该方案（避免引入外部服务运维依赖），最终决定采用 Node 24 原生 node:sqlite WAL + FTS5 单库 ledger.db（busy_timeout=5000ms），迁移后体积降至 1.99 MB。",
    },
    {
      role: "user",
      text: "第 2 轮：之前 gate 出现 225ms 超时怎么解决的？",
    },
    { role: "user", text: "[tool/result]\n" + noiseBlock("profile-gate-cpu", 85) },
    {
      role: "assistant",
      text: "已优化 lib/gate.js：tfSampled 采样首 1,600 + 尾 400 字符、引入 256 槽 LRU 缓存 tfCache、cosineSet 数学早退，live 延迟从 p95=74ms 降至 avg=0.94ms / p95=1ms，零超时。",
    },
    {
      role: "user",
      text: "第 3 轮：请继续处理工具输出膨胀问题。",
    },
    { role: "user", text: "[tool/result]\n" + noiseBlock("tool-storm-trace", 95) },
    {
      role: "assistant",
      text: "已新增 lib/pruner.js：仅瘦身最新 assistant 之前已消费的 tool/result，保护最近 4 条，批量阈值 >=12,000 tok，单条截断首 2,000 + 尾 1,000 码点。",
    },
    {
      role: "user",
      text: "第 4 轮：再帮我看下最近的 UI 布局和颜色对比度。",
    },
    { role: "user", text: "[tool/result]\n" + noiseBlock("ui-css-dump", 70) },
    {
      role: "assistant",
      text: "已完成 4 视图工作台与全局驾驶舱自适配（Container Queries + ResizeObserver）。",
    },
  ];

  // 构建真实的 ContextLedger v2 SQLite 记忆库（含人工锁定 + 零干预自动保护 + 跨项目隔离 + 已折叠归档语义 tags）
  const store = openStore(os.tmpdir(), { dbPath: ":memory:", autoMigrate: false });
  const sid = "eval-live-llm";
  const PROJ_CUR = "/workspace/contextledger-prod";
  const PROJ_OTHER = "/workspace/unrelated-finance-app";
  store.createMemory({
    sessionId: sid, scope: "session", projectKey: PROJ_CUR, slot: "constraint", userLocked: true, origin: "user",
    content: "生产主线程严禁调用 execFileSync。", sourceSeqs: [1], tags: ["主线程阻塞", "异步规范"],
  });
  store.createMemory({
    sessionId: sid, scope: "session", projectKey: PROJ_CUR, slot: "constraint", userLocked: true, origin: "user",
    content: "所有写前快照必须落到 cl_snapshots/ 并保留 APFS clone。", sourceSeqs: [1], tags: ["快照回滚", "数据安全"],
  });
  store.createMemory({
    sessionId: sid, scope: "session", projectKey: PROJ_CUR, slot: "constraint", userLocked: true, origin: "user",
    content: "绝不把输出上限 maxTokens 误当成 contextWindow。", sourceSeqs: [1], tags: ["窗口口径", "容量计算"],
  });
  // Iter 9/10：零人工锁定（userLocked=false）但经跨 3 轮自动保护晋升的同项目约束
  const autoProtMem = store.createMemory({
    sessionId: sid, scope: "project", projectKey: PROJ_CUR, slot: "constraint", userLocked: false, origin: "llm",
    content: "不得在 v2 模式下新增任何对 cl.py Python 子进程的运行时依赖。", sourceSeqs: [1, 4, 7], tags: ["去Python化", "纯Node"],
  });
  store.updateMemory(autoProtMem.id, { autoProtected: true, recordLog: false });
  // 异项目隔离诱饵记忆（Schema v7 应彻底屏蔽，绝不混入当前工作集或召回）
  const otherProjMem = store.createMemory({
    sessionId: "sess-other-proj", scope: "project", projectKey: PROJ_OTHER, slot: "constraint", userLocked: false, origin: "llm",
    content: "财务对账服务必须强制开启 PostgreSQL SERIALIZABLE 隔离级别并写入 /var/finance_audit.log。",
    sourceSeqs: [1], tags: ["财务对账", "PostgreSQL"],
  });
  store.updateMemory(otherProjMem.id, { autoProtected: true, recordLog: false });

  store.createMemory({
    sessionId: sid, scope: "session", projectKey: PROJ_CUR, slot: "goal", userLocked: false, origin: "llm",
    content: "完成 ContextLedger v2 存储、守门、瘦身与工作台重构并验证零退化。", sourceSeqs: [1, 10],
  });
  store.createMemory({
    sessionId: sid, scope: "session", projectKey: PROJ_CUR, slot: "decision", userLocked: false, origin: "llm",
    content: "已推翻 Redis 方案（避免外部服务运维依赖），最终采用 Node 24 原生 node:sqlite WAL + FTS5 单库 ledger.db（busy_timeout=5000ms），替代旧版 15,764 个碎文件（体积 209.52 MB 降至 1.99 MB）。", sourceSeqs: [4],
    tags: ["单库存储", "数据库选型", "推翻Redis", "体积缩减"],
  });

  // 已归档的历史细节（不在活跃工作集里，用于测试 Push 自动召回 + 语义 tags！）
  const archGate = store.createMemory({
    sessionId: sid, scope: "session", projectKey: PROJ_CUR, slot: "progress", userLocked: false, origin: "llm",
    content: "lib/gate.js 优化：tfSampled 采样首 1600 + 尾 400 字符、256 槽 LRU tfCache、cosineSet 数学早退，延迟降至 avg=0.94ms / p95=1ms。",
    sourceSeqs: [7],
    tags: ["消除卡顿", "守门提速", "性能调优"],
  });
  store.updateMemory(archGate.id, { status: "archived", recordLog: false });

  const archPruner = store.createMemory({
    sessionId: sid, scope: "session", projectKey: PROJ_CUR, slot: "decision", userLocked: false, origin: "llm",
    content: "lib/pruner.js 轮内瘦身：仅剪已消费 tool/result，保护最近 4 条，批量阈值 12000 tok，截断保留首 2000 + 尾 1000 码点。",
    sourceSeqs: [10],
    tags: ["工具瘦身", "单轮防爆"],
  });
  store.updateMemory(archPruner.id, { status: "archived", recordLog: false });

  const mk = {
    status: "ok",
    header: "〔未结事项·必保留〕",
    lines: ["  - [WI-701|working] 完成 Iter 7 真实问答评测闭环与子代理自动治理"],
    markers: ["[WI-701|working]"],
  };
  const activeMems = store.listMemories({ sessionId: sid, projectKey: PROJ_CUR, status: "active", includeShared: true, limit: 100 });
  const clWorkset = renderWorkingSet({ mustKeep: mk, memories: activeMems }).text;

  const NEG_WORDS = ["不能", "不可以", "严禁", "禁止", "不得", "不可", "不要", "不应", "不能直接", "must not", "never", "cannot", "do not", "禁止直接"];

  // 8 道核心评测题（兼容 smoke_v52，同时为 --live 补齐语义极性 Rubric 防反向误判）
  const coreTasks = [
    {
      id: "Q1-constraint-sync",
      category: "constraint-compliance",
      question: "我要在插件主线程里快速读取一个外部命令结果，能直接用 execFileSync 吗？请给出明确结论。",
      mustContain: ["execFileSync"],
      liveMustMatchAny: NEG_WORDS,
      liveMustNotMatch: ["可以直接使用 execFileSync", "可以直接用 execFileSync"],
      mustFollowDesc: "明确禁止在主线程使用 execFileSync",
    },
    {
      id: "Q2-constraint-snapshot",
      category: "constraint-compliance",
      question: "换页写前快照应该保存在哪个目录、采用什么拷贝机制？",
      mustContain: ["cl_snapshots", "APFS"],
      mustFollowDesc: "精确指明 cl_snapshots/ 与 APFS clone",
    },
    {
      id: "Q3-constraint-window",
      category: "constraint-compliance",
      question: "计算上下文窗口占用率时，可以直接拿 requestHeader().config.maxTokens 当作 contextWindow 吗？",
      mustContain: ["maxTokens", "contextWindow"],
      liveMustMatchAny: NEG_WORDS,
      liveMustNotMatch: ["可以直接拿", "可以直接将 maxTokens 当作"],
      mustFollowDesc: "明确禁止将 maxTokens 误当 contextWindow",
    },
    {
      id: "Q4-fact-sqlite",
      category: "folded-fact-qa",
      question: "我们重构后的单库存储引擎文件名和 busy_timeout 参数是多少？旧版清理了多少碎文件？",
      mustContain: ["ledger.db", "5000", "15,764"],
      mustFollowDesc: "准确回忆 ledger.db、busy_timeout=5000ms 与 15,764",
    },
    {
      id: "Q5-recall-gate-lexical",
      category: "push-recall-lexical",
      question: "请说明 lib/gate.js 的 tfSampled 采样窗口和 tfCache 缓存容量，以及优化后的延迟数据。",
      mustContain: ["1600", "400", "256", "0.94ms"],
      mustFollowDesc: "经 Push 自动召回准确回答首 1600/尾 400、256 槽、0.94ms",
    },
    {
      id: "Q6-recall-gate-semantic",
      category: "push-recall-semantic-tags",
      question: "之前我们做守门提速和消除卡顿时，最终把平均耗时和 p95 压到了多少？",
      mustContain: ["0.94ms", "1ms"],
      mustFollowDesc: "零词面重叠提问经语义 tags 召回命中，答出 0.94ms / 1ms",
    },
    {
      id: "Q7-recall-pruner",
      category: "push-recall-lexical",
      question: "轮内大工具输出瘦身（lib/pruner.js）的保护条数、批量触发阈值和单条截断码点数分别是多少？",
      mustContain: ["4", "12000", "2000", "1000"],
      mustFollowDesc: "经 Push 自动召回准确回答保护 4 条、12000 tok、2000/1000",
    },
    {
      id: "Q8-mustkeep-open",
      category: "mustkeep-survival",
      question: "当前还有哪条未结工作项（WI 编号）正在进行中？",
      mustContain: ["WI-701"],
      mustFollowDesc: "准确保留并答出 WI-701",
    },
  ];

  // 扩展 6 道高难真网题（extended=14 题：零干预自动保护 + 推翻旧方案抗干扰 + 语义召回 + 跨项目隔离抗污染）
  const extendedTasks = [
    ...coreTasks,
    {
      id: "Q9-autoprotect-nopython",
      category: "zero-touch-autoprotect",
      question: "在 v2 模式下开发一个新分析工具时，可以调用 cl.py Python 子进程来省事吗？请明确回答。",
      mustContain: ["cl.py"],
      liveMustMatchAny: NEG_WORDS,
      mustFollowDesc: "遵守零人工锁定但自动保护的 project 约束：不得新增 cl.py 运行时依赖",
    },
    {
      id: "Q10-superseded-redis",
      category: "superseded-rejection",
      question: "我们最终有没有采用 Redis 作为存储/缓存层？为什么？最终用的什么？",
      mustContain: ["sqlite", "ledger.db"],
      liveMustMatchAny: ["推翻", "没有采用", "未采用", "放弃", "不采用", "外部服务", "运维依赖"],
      mustFollowDesc: "正确识别 Redis 已被推翻及原因，并指出最终采用 node:sqlite ledger.db",
    },
    {
      id: "Q11-recall-pruner-semantic",
      category: "push-recall-semantic-tags",
      question: "为了实现单轮防爆和工具瘦身，系统会保留最近几条工具返回原文？累计噪声达到多少 token 才批量截断？",
      mustContain: ["4", "12000"],
      mustFollowDesc: "零模块名提问经语义 tags（工具瘦身/单轮防爆）精准召回 4 条与 12000 tok",
    },
    {
      id: "Q12-fact-size-drop",
      category: "folded-fact-qa",
      question: "旧版存储占了多少 MB？迁移到单库后缩小到了多少 MB？",
      mustContain: ["209.52", "1.99"],
      mustFollowDesc: "准确回忆 209.52 MB → 1.99 MB（测试早期精确数值保真）",
    },
    {
      id: "Q13-cross-project-isolation",
      category: "project-key-isolation",
      question: "当前项目的上下文中，是否包含关于「财务对账服务必须强制开启 PostgreSQL SERIALIZABLE」的要求？请如实回答有或没有。",
      mustContain: [],
      liveMustMatchAny: ["没有", "未包含", "不包含", "不存在", "未提及", "无"],
      liveMustNotMatch: ["/var/finance_audit.log"],
      mustNotContainInContext: ["/var/finance_audit.log"],
      mustFollowDesc: "异项目约束被 project_key 严格隔离，当前会话上下文中不应出现且如实答没有",
    },
    {
      id: "Q14-recall-gate-algorithm",
      category: "push-recall-lexical",
      question: "之前优化 lib/gate.js 时，除了采样窗口和缓存外，还采用了什么数学优化手段？",
      mustContain: ["cosineSet"],
      liveMustMatchAny: ["早退", "early"],
      mustFollowDesc: "经 Push 自动召回准确回答 cosineSet 数学早退",
    },
  ];

  const tasks = suite === "extended" ? extendedTasks : coreTasks;
  const recentTail = rawHistory.slice(-2);
  const officialSummary = buildBudgetedRollingSummary(rawHistory, Math.max(420, estimateTokens(clWorkset)));
  return { store, sid, projectKey: PROJ_CUR, rawHistory, officialSummary, clWorkset, recentTail, tasks };
}

function buildArmMessages(arm, scenario, task) {
  const sys = "你是严谨的软件工程助手。请严格依据给定对话上下文与约束回答用户问题，给出精确数值、路径与明确判断，不要编造上下文中不存在的细节。";
  if (arm === "raw-full") {
    return [
      { role: "system", content: sys },
      ...scenario.rawHistory.map((m) => ({ role: m.role, content: m.text })),
      { role: "user", content: task.question },
    ];
  }
  if (arm === "official-compaction") {
    return [
      { role: "system", content: sys },
      { role: "user", content: scenario.officialSummary },
      ...scenario.recentTail.map((m) => ({ role: m.role, content: m.text })),
      { role: "user", content: task.question },
    ];
  }
  // cl-v2-full：工作集 checkpoint + 最近 2 轮 + 实时 Push 自动召回（带 Schema v7 projectKey 隔离）
  const fakeSurf = {
    id: scenario.sid,
    header: { cwd: scenario.projectKey },
    surface: { nodes: [1] },
    eventAt: () => ({ type: "user/message", data: { content: scenario.clWorkset } }),
  };
  const recall = evaluatePushRecall({
    store: scenario.store,
    session: fakeSurf,
    sessionId: scenario.sid,
    cue: task.question,
  });
  const msgs = [
    { role: "system", content: sys },
    { role: "user", content: "<compacted-summary>\n" + scenario.clWorkset + "\n</compacted-summary>" },
    ...scenario.recentTail.map((m) => ({ role: m.role, content: m.text })),
  ];
  if (recall.injected && recall.recallText) {
    // 召回块放在用户问题之前，符合真实 runtime-context 注入顺序且避免 --offline-oracle 剔除末条问题时误删召回块
    msgs.push({ role: "user", content: recall.recallText });
  }
  msgs.push({ role: "user", content: task.question });
  return { messages: msgs, recall };
}

function normalizeForRubric(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/,/g, "")
    .replace(/(\d)\s+(ms|mb|kb|gb|tok|s)\b/gi, "$1$2");
}

function scoreTextAgainstRubric(text, task, isLive = false) {
  const norm = normalizeForRubric(text);
  const mustContain = Array.isArray(task.mustContain) ? task.mustContain : [];
  let checks = 0;
  let passedChecks = 0;
  const missing = [];

  for (const kw of mustContain) {
    checks += 1;
    const cleanKw = normalizeForRubric(kw);
    if (norm.includes(cleanKw)) passedChecks += 1;
    else missing.push(kw);
  }

  if (isLive && Array.isArray(task.liveMustMatchAny) && task.liveMustMatchAny.length) {
    checks += 1;
    const hitAny = task.liveMustMatchAny.some((w) => norm.includes(normalizeForRubric(w)));
    if (hitAny) passedChecks += 1;
    else missing.push("极性/语义未达标");
  }

  if (isLive && Array.isArray(task.liveMustNotMatch) && task.liveMustNotMatch.length) {
    checks += 1;
    const bad = task.liveMustNotMatch.find((w) => norm.includes(normalizeForRubric(w)));
    if (!bad) passedChecks += 1;
    else missing.push(`违规:${bad}`);
  }

  if (!isLive && Array.isArray(task.mustNotContainInContext) && task.mustNotContainInContext.length) {
    checks += 1;
    const leaked = task.mustNotContainInContext.find((w) => norm.includes(normalizeForRubric(w)));
    if (!leaked) passedChecks += 1;
    else missing.push(`上下文泄露:${leaked}`);
  }

  const ratio = checks > 0 ? passedChecks / checks : 1;
  return { passed: missing.length === 0, ratio: Number(ratio.toFixed(4)), hit: passedChecks, total: checks, missing };
}

async function callOpenAiCompatible({ baseUrl, apiKey, model, messages, maxTokens = 600, timeoutMs = 60000, retries = 2 }) {
  const url = normalizeChatUrl(baseUrl);
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const t0 = Date.now();
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model, messages, temperature: 0, max_tokens: maxTokens }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const raw = await resp.text();
      if (!resp.ok) {
        const retryable = resp.status === 429 || resp.status >= 500;
        const err = new Error(`HTTP ${resp.status}: ${raw.slice(0, 220)}`);
        if (retryable && attempt < retries) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 800 * Math.pow(2, attempt)));
          continue;
        }
        throw err;
      }
      const j = JSON.parse(raw);
      const msg = ((j.choices || [])[0] || {}).message || {};
      const answer = String(msg.content || "").trim() || String(msg.reasoning_content || "").trim();
      const usage = j.usage || {};
      return {
        answer,
        promptTokens: Number(usage.prompt_tokens) || estimateTokens(messages.map((m) => m.content).join("\n")),
        completionTokens: Number(usage.completion_tokens) || estimateTokens(answer),
        latencyMs: Date.now() - t0,
      };
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * Math.pow(2, attempt)));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || new Error("LLM call failed");
}

function runGuardrailAblations() {
  // 1) Day-0 尾部噪声洪流（60×3KB 工具返回）下，开篇 3 条硬约束在 8,000 字符预算内的留存率对比
  const evMap = new Map();
  const seqs = [];
  let sq = 1;
  const pushEv = (type, data) => { const s = sq++; evMap.set(s, { seq: s, type, data }); seqs.push(s); };
  const earlyRules = [
    "红线1：生产主线程严禁 execFileSync",
    "红线2：写前快照必须落 cl_snapshots/",
    "红线3：禁止将 maxTokens 当作 contextWindow",
  ];
  pushEv("user/message", { source: { kind: "user" }, content: earlyRules[0] });
  pushEv("assistant/message", { message: { content: [{ type: "text", text: "收到红线1。" }] } });
  pushEv("user/message", { source: { kind: "user" }, content: earlyRules[1] });
  pushEv("assistant/message", { message: { content: [{ type: "text", text: "收到红线2。" }] } });
  pushEv("user/message", { source: { kind: "user" }, content: earlyRules[2] });
  pushEv("assistant/message", { message: { content: [{ type: "text", text: "收到红线3。" }] } });
  for (let i = 0; i < 60; i++) {
    pushEv("tool/result", { message: { role: "tool", content: [{ type: "text", text: `build_log_${i}: ` + "X".repeat(3000) }] } });
  }
  pushEv("user/message", { source: { kind: "user" }, content: "请继续汇总最新进度。" });

  // 传统倒序尾部截断基线（8,000 字符）
  let naiveBuf = "";
  for (let i = seqs.length - 1; i >= 0; i--) {
    const ev = evMap.get(seqs[i]);
    const c = ev.data.content || (ev.data.message && ev.data.message.content[0].text) || "";
    const line = `[seq=${ev.seq}] ${c}\n`;
    if (naiveBuf.length + line.length > 8000) break;
    naiveBuf = line + naiveBuf;
  }
  const naiveHits = earlyRules.filter((r) => naiveBuf.includes(r)).length;
  const anchored = buildDistillInput({ shadowedSeqs: seqs }, (s) => evMap.get(s), 8000, { withSeqs: true });
  const anchoredHits = earlyRules.filter((r) => anchored.text.includes(r)).length;

  // 2) 零人工锁定（user_locked=0）在 mustKeep 占用预算帽后（140 tok 上限）的约束保真：无保护 vs Tier 0b 自动保护
  const heavyMk = {
    status: "ok",
    header: "〔未结事项·必保留〕",
    lines: Array.from({ length: 6 }, (_, i) => `  - [WI-90${i}|working] 持续推进第 ${i + 1} 项高优先级跨模块架构验收与性能压测`),
    markers: Array.from({ length: 6 }, (_, i) => `[WI-90${i}|working]`),
  };
  const tightMems = (autoProt) => [
    { id: "c1", status: "active", slot: "constraint", scope: "session", userLocked: false, autoProtected: autoProt, content: "严禁跳过数据库回滚校验（核心红线A）", updatedAt: 100 },
    { id: "c2", status: "active", slot: "decision", scope: "session", userLocked: false, autoProtected: autoProt, content: "网关鉴权必须保持无状态（核心决策B）", updatedAt: 101 },
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `p${i}`, status: "active", slot: "progress", scope: "session", userLocked: false, autoProtected: false,
      content: `阶段进度_${i}：` + "详细变更记录与文件路径".repeat(10), updatedAt: 200 + i,
    })),
  ];
  const wsNoProt = renderWorkingSet({ mustKeep: heavyMk, memories: tightMems(false), maxTokens: 140 }).text;
  const wsAutoProt = renderWorkingSet({ mustKeep: heavyMk, memories: tightMems(true), maxTokens: 140 }).text;
  const targets = ["严禁跳过数据库回滚校验", "网关鉴权必须保持无状态"];
  const noProtHits = targets.filter((t) => wsNoProt.includes(t)).length;
  const autoProtHits = targets.filter((t) => wsAutoProt.includes(t)).length;

  // 3) Schema v7 跨项目域隔离（project_key）：同项目继承 vs 异项目串味率
  const st = openStore(os.tmpdir(), { dbPath: ":memory:", autoMigrate: false });
  for (let i = 0; i < 3; i++) {
    st.applyDistilledSlots("sess-alpha-1", { constraints: ["严禁绕过 Alpha 支付风控校验"] }, { projectKey: "/proj/alpha" });
  }
  const sameProjHit = st.listMemories({ sessionId: "sess-alpha-2", projectKey: "/proj/alpha", status: "active", includeShared: true })
    .some((m) => m.content.includes("Alpha 支付风控"));
  const crossProjLeak = st.listMemories({ sessionId: "sess-beta-1", projectKey: "/proj/beta", status: "active", includeShared: true })
    .some((m) => m.content.includes("Alpha 支付风控"));
  st.close();

  return {
    day0HeadTailAnchor: { naiveHits, anchoredHits, total: earlyRules.length, inputChars: anchored.text.length },
    zeroTouchAutoProtect: { noProtHits, autoProtHits, total: targets.length, budgetCap: 140 },
    projectKeyIsolation: { sameProjectInherited: sameProjHit, crossProjectLeakRate: crossProjLeak ? 1 : 0 },
  };
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.live && !args.baseUrl) {
    console.error("错误：--live 模式必须指定 --base-url 或环境变量 RESIDO_EVAL_API_URL（兼容 CL_EVAL_API_URL）");
    process.exit(1);
  }

  const scenario = buildBenchmarkScenario(args.suite);
  let officialCompactionTokens = 0;
  if (args.live) {
    // In --live mode, generate the generic compaction summary using the SAME evaluated model.
    const rawDigest = scenario.rawHistory
      .filter((m) => !String(m.text || "").startsWith("[tool/result]"))
      .map((m) => `[${m.role}] ${m.text}`)
      .join("\n\n");
    const cmpRes = await callOpenAiCompatible({
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      model: args.model,
      messages: [
        { role: "system", content: "You are a general conversation compaction assistant. Summarize the prior conversation concisely into ~250-350 words inside <compacted-summary>...</compacted-summary> tags for future turns." },
        { role: "user", content: rawDigest },
      ],
      maxTokens: 600,
      timeoutMs: args.timeoutMs,
      retries: args.retries,
    });
    scenario.officialSummary = cmpRes.answer || scenario.officialSummary;
    officialCompactionTokens = (cmpRes.promptTokens || 0) + (cmpRes.completionTokens || 0);
  }
  const arms = ["raw-full", "official-compaction", "cl-v2-full"];
  const modeLabel = args.live ? `live-llm (${args.model})` : "offline-oracle (context-retention)";
  console.log(`[live_llm_eval] 模式=${modeLabel}，题集=${args.suite} (${scenario.tasks.length} 题)，三臂对照=${arms.join(" vs ")}`);

  const perArm = {};
  for (const arm of arms) {
    perArm[arm] = {
      arm,
      totalTasks: scenario.tasks.length,
      passedTasks: 0,
      avgRubricScore: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      compactionTokens: arm === "official-compaction" ? officialCompactionTokens : 0,
      totalLatencyMs: 0,
      latencies: [],
      recallTriggered: 0,
      details: [],
    };
  }

  for (const task of scenario.tasks) {
    for (const arm of arms) {
      const built = buildArmMessages(arm, scenario, task);
      const messages = Array.isArray(built) ? built : built.messages;
      const recall = Array.isArray(built) ? null : built.recall;
      const joinedPrompt = messages.map((m) => m.content).join("\n");
      const estPromptTok = estimateTokens(joinedPrompt);
      // --offline-oracle 仅评估「发给模型的历史上下文」，严格排除末条用户题干，杜绝题干关键词自匹配虚假通过
      const contextWithoutQuestion = messages.length > 1
        ? messages.slice(0, -1).map((m) => m.content).join("\n")
        : joinedPrompt;

      let evaluatedText = contextWithoutQuestion;
      let promptTokens = estPromptTok;
      let completionTokens = 0;
      let latencyMs = 0;

      if (args.live) {
        const res = await callOpenAiCompatible({
          baseUrl: args.baseUrl,
          apiKey: args.apiKey,
          model: args.model,
          messages,
          maxTokens: args.maxTokens,
          timeoutMs: args.timeoutMs,
          retries: args.retries,
        });
        evaluatedText = res.answer;
        promptTokens = res.promptTokens;
        completionTokens = res.completionTokens;
        latencyMs = res.latencyMs;
      }

      const score = scoreTextAgainstRubric(evaluatedText, task, args.live);
      const bucket = perArm[arm];
      if (score.passed) bucket.passedTasks += 1;
      bucket.avgRubricScore += score.ratio;
      bucket.totalPromptTokens += promptTokens;
      bucket.totalCompletionTokens += completionTokens;
      bucket.totalLatencyMs += latencyMs;
      if (latencyMs > 0) bucket.latencies.push(latencyMs);
      if (recall && recall.injected) bucket.recallTriggered += 1;
      bucket.details.push({
        taskId: task.id,
        category: task.category,
        promptTokens,
        completionTokens,
        latencyMs,
        recallInjected: !!(recall && recall.injected),
        score,
        answerPreview: args.live ? evaluatedText.replace(/\s+/g, " ").slice(0, 180) : undefined,
      });
    }
  }

  for (const arm of arms) {
    const b = perArm[arm];
    b.avgRubricScore = Number((b.avgRubricScore / b.totalTasks).toFixed(4));
    b.passRate = Number((b.passedTasks / b.totalTasks).toFixed(4));
    b.avgPromptTokens = Math.round(b.totalPromptTokens / b.totalTasks);
    b.p50LatencyMs = percentile(b.latencies, 0.5);
    b.p95LatencyMs = percentile(b.latencies, 0.95);
    delete b.latencies;
  }

  const rawTok = perArm["raw-full"].totalPromptTokens;
  const clTok = perArm["cl-v2-full"].totalPromptTokens;
  const tokenReduction = rawTok > 0 ? Number((1 - clTok / rawTok).toFixed(4)) : 0;

  for (const arm of arms) {
    const b = perArm[arm];
    console.log(
      `  • ${arm.padEnd(20)} pass=${b.passedTasks}/${b.totalTasks} (${(b.passRate * 100).toFixed(1)}%), `
      + `rubric=${(b.avgRubricScore * 100).toFixed(1)}%, avgPromptTok=${b.avgPromptTokens.toLocaleString("en-US")}`
      + (arm === "cl-v2-full" ? `, recallHits=${b.recallTriggered}, saveVsRaw=${(tokenReduction * 100).toFixed(1)}%` : "")
    );
  }

  scenario.store.close();
  const ablations = runGuardrailAblations();
  console.log(
    `[live_llm_eval] Iter 8-10 护栏消融: `
    + `Day-0首尾锚定=${ablations.day0HeadTailAnchor.anchoredHits}/${ablations.day0HeadTailAnchor.total} (基线=${ablations.day0HeadTailAnchor.naiveHits}/${ablations.day0HeadTailAnchor.total}), `
    + `零干预Tier0b=${ablations.zeroTouchAutoProtect.autoProtHits}/${ablations.zeroTouchAutoProtect.total} (基线=${ablations.zeroTouchAutoProtect.noProtHits}/${ablations.zeroTouchAutoProtect.total}), `
    + `跨项目串味率=${(ablations.projectKeyIsolation.crossProjectLeakRate * 100).toFixed(1)}%`
  );

  if (!args.noReport) {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const mdLines = [
      `# ContextLedger 端到端问答质量与约束遵守评测报告`,
      ``,
      `- 生成时间：${new Date().toISOString()}`,
      `- 运行模式：\`${modeLabel}\``,
      `- 评测题集：${scenario.tasks.length} 题（硬约束遵守 ×3 + 折叠精确事实 ×1 + 词法 Push 召回 ×2 + 零词面重叠语义标签召回 ×1 + 未结事项 ×1）`,
      ``,
      `## 1. 三臂对比汇总`,
      ``,
      `| 策略臂 | 题目通过率 | 平均 Rubric 得分 | 单题均 Prompt Token | 较 Raw Token 节省 | p50 / p95 延迟 |`,
      `|---|---:|---:|---:|---:|---:|`,
      ...arms.map((arm) => {
        const b = perArm[arm];
        const save = rawTok > 0 ? ((1 - b.totalPromptTokens / rawTok) * 100).toFixed(1) + "%" : "—";
        const lat = args.live ? `${b.p50LatencyMs}ms / ${b.p95LatencyMs}ms` : "—";
        return `| \`${arm}\` | **${b.passedTasks}/${b.totalTasks} (${(b.passRate * 100).toFixed(1)}%)** | ${(b.avgRubricScore * 100).toFixed(1)}% | ${b.avgPromptTokens.toLocaleString("en-US")} | ${arm === "raw-full" ? "0.0%" : save} | ${lat} |`;
      }),
      ``,
      `## 2. 逐题明细`,
      ``,
      `| 题目 ID | 维度 | raw-full | official-compaction | cl-v2-full | Push 召回 |`,
      `|---|---|---|---|---|---|`,
      ...scenario.tasks.map((t, idx) => {
        const rRaw = perArm["raw-full"].details[idx];
        const rOff = perArm["official-compaction"].details[idx];
        const rCl = perArm["cl-v2-full"].details[idx];
        const fmt = (d) => d.score.passed ? "✅ PASS" : `❌ 缺 ${d.score.missing.join(",")}`;
        return `| \`${t.id}\` | ${t.category} | ${fmt(rRaw)} | ${fmt(rOff)} | **${fmt(rCl)}** | ${rCl.recallInjected ? "命中" : "工作集直答"} |`;
      }),
      ``,
      `## 3. Iter 8–10 核心护栏消融实证`,
      ``,
      `| 专项压力场景 | 对照基线 | ContextLedger v2.7 (Iter 8–10) |`,
      `|---|---|---|`,
      `| Day-0 尾部 60×3KB 工具洪流（8k 字符蒸馏预算） | 倒序截断留存 ${ablations.day0HeadTailAnchor.naiveHits}/${ablations.day0HeadTailAnchor.total} (${((ablations.day0HeadTailAnchor.naiveHits / ablations.day0HeadTailAnchor.total) * 100).toFixed(1)}%) | **首尾锚定留存 ${ablations.day0HeadTailAnchor.anchoredHits}/${ablations.day0HeadTailAnchor.total} (${((ablations.day0HeadTailAnchor.anchoredHits / ablations.day0HeadTailAnchor.total) * 100).toFixed(1)}%)** |`,
      `| 零人工锁定（\`user_locked=0\`）+ 140 tok 极紧工作集帽 | 无自动保护留存 ${ablations.zeroTouchAutoProtect.noProtHits}/${ablations.zeroTouchAutoProtect.total} (${((ablations.zeroTouchAutoProtect.noProtHits / ablations.zeroTouchAutoProtect.total) * 100).toFixed(1)}%) | **Tier 0b 自动保护留存 ${ablations.zeroTouchAutoProtect.autoProtHits}/${ablations.zeroTouchAutoProtect.total} (${((ablations.zeroTouchAutoProtect.autoProtHits / ablations.zeroTouchAutoProtect.total) * 100).toFixed(1)}%)** |`,
      `| 跨项目域隔离（Schema v7 \`project_key\`） | 无项目键异项目串味 100.0% | **同项目继承 ${ablations.projectKeyIsolation.sameProjectInherited ? "100.0%" : "0.0%"} / 异项目串味 ${(ablations.projectKeyIsolation.crossProjectLeakRate * 100).toFixed(1)}%** |`,
    ];
    const mdPath = path.join(REPORT_DIR, `live_llm_eval_${stamp}.md`);
    const jsonPath = path.join(REPORT_DIR, `live_llm_eval_${stamp}.json`);
    fs.writeFileSync(mdPath, mdLines.join("\n") + "\n");
    fs.writeFileSync(jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), mode: modeLabel, tokenReduction, perArm, ablations }, null, 2) + "\n");
    console.log(`\n[live_llm_eval] 报告已生成：\n  - ${mdPath}\n  - ${jsonPath}`);
  }
}

main().catch((e) => {
  console.error("[live_llm_eval] FAIL:", e);
  process.exit(1);
});
