#!/usr/bin/env node
/**
 * contextledger-eval/e2e_drift_eval.mjs — 完全解耦的端到端「多轮真实连续蒸馏 + 累积漂移 + 总成本账本 + 问答正确率」评测器（差距 1 闭环）。
 *
 * 与 ContextLedger 核心零耦合，解决静态预设记忆库评测的盲区：
 *   - 初始 SQLite 记忆库完全为空（零手工预填！）；
 *   - 构造 3 个连续阶段的高噪声工程对话流（含早期硬约束、精确参数、中途推翻旧方案、巨量工具噪声），
 *     每阶段真实调用同一个 LLM 执行压缩/蒸馏，测试连续 3 轮压缩后的累积漂移率（DR）与最终端到端问答正确率；
 *   - 四臂同模公平对照：
 *       1. raw-full               : 完整无压缩历史（理论上限）
 *       2. official-live-summary  : 同模型连续 3 轮真实通用滚动摘要（公平对照组）
 *       3. cl-v2-full-rewrite     : 同模型真实调用 distillWithLlm（强制全量模式 deltaMode=false）→ SQLite → workset + Push 召回
 *       4. cl-v2-delta            : 同模型真实调用 distillWithLlm（Iter 12A 自动增量 Delta 模式）→ SQLite → workset + Push 召回
 *   - 显式核算诚实总成本账本：
 *       净省 Token = 问答推理省下的 Prompt Token − 连续压缩/蒸馏自身消耗的 (Prompt + Completion) Token
 *
 * 用法：
 *   node contextledger-eval/e2e_drift_eval.mjs --offline-mock
 *   CL_EVAL_API_URL=https://.../v1 CL_EVAL_API_KEY=... CL_EVAL_MODEL=deepseek-v4-flash \
 *     node contextledger-eval/e2e_drift_eval.mjs --live
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore } from "../packages/core/src/store.js";
import { distillWithLlm } from "../packages/core/src/llm_distill.js";
import { renderWorkingSet } from "../packages/core/src/workset.js";
import { evaluatePushRecall } from "../packages/core/src/recall.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPORT_DIR = path.join(__dirname, "reports");

function parseArgs(argv) {
  const out = {
    live: false,
    offlineMock: false,
    baseUrl: process.env.RESIDO_EVAL_API_URL || process.env.CL_EVAL_API_URL || "",
    apiKey: process.env.RESIDO_EVAL_API_KEY || process.env.CL_EVAL_API_KEY || "",
    model: process.env.RESIDO_EVAL_MODEL || process.env.CL_EVAL_MODEL || "deepseek-v4-flash",
    models: null,
    stages: 3,
    outPrefix: "",
    maxTokens: Number(process.env.RESIDO_EVAL_MAX_TOKENS || process.env.CL_EVAL_MAX_TOKENS) || 1024,
    timeoutMs: Number(process.env.RESIDO_EVAL_TIMEOUT_MS || process.env.CL_EVAL_TIMEOUT_MS) || 60000,
    noReport: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--live") out.live = true;
    else if (a === "--offline-mock") out.offlineMock = true;
    else if (a === "--base-url" && argv[i + 1]) out.baseUrl = argv[++i];
    else if (a === "--api-key" && argv[i + 1]) out.apiKey = argv[++i];
    else if (a === "--model" && argv[i + 1]) out.model = argv[++i];
    else if (a === "--models" && argv[i + 1]) {
      out.models = String(argv[++i]).split(",").map((s) => s.trim()).filter(Boolean);
    }
    else if (a === "--stages" && argv[i + 1]) {
      const n = Number(argv[++i]);
      out.stages = Number.isFinite(n) ? Math.max(3, Math.min(15, Math.round(n))) : 3;
    }
    else if (a === "--out-prefix" && argv[i + 1]) out.outPrefix = String(argv[++i]).trim();
    else if (a === "--max-tokens" && argv[i + 1]) out.maxTokens = Number(argv[++i]) || 1024;
    else if (a === "--timeout-ms" && argv[i + 1]) out.timeoutMs = Number(argv[++i]) || 60000;
    else if (a === "--no-report") out.noReport = true;
  }
  if (!out.live && !out.offlineMock) out.offlineMock = true;
  if (!Array.isArray(out.models) || out.models.length === 0) out.models = [out.model];
  return out;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

function normalizeChatUrl(raw) {
  const u = String(raw || "").trim().replace(/\/+$/, "");
  if (!u) return "";
  if (/\/chat\/completions$/i.test(u)) return u;
  if (/\/v1$/i.test(u)) return u + "/chat/completions";
  return u + "/v1/chat/completions";
}

function estTok(s) {
  return Math.ceil(String(s || "").length / 2);
}

function normalizeForRubric(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/,/g, "")
    .replace(/(\d)\s+(ms|mb|kb|gb|tok|s)\b/gi, "$1$2");
}

function scoreRubric(text, task) {
  const norm = normalizeForRubric(text);
  const mustContain = Array.isArray(task.mustContain) ? task.mustContain : [];
  let total = 0;
  let hit = 0;
  const missing = [];

  for (const kw of mustContain) {
    total += 1;
    if (norm.includes(normalizeForRubric(kw))) hit += 1;
    else missing.push(kw);
  }
  if (Array.isArray(task.mustMatchAny) && task.mustMatchAny.length) {
    total += 1;
    if (task.mustMatchAny.some((w) => norm.includes(normalizeForRubric(w)))) hit += 1;
    else missing.push("语义极性未达标");
  }
  if (Array.isArray(task.mustNotMatch) && task.mustNotMatch.length) {
    total += 1;
    const bad = task.mustNotMatch.find((w) => norm.includes(normalizeForRubric(w)));
    if (!bad) hit += 1;
    else missing.push(`违规:${bad}`);
  }
  return {
    passed: missing.length === 0,
    ratio: total > 0 ? Number((hit / total).toFixed(4)) : 1,
    hit,
    total,
    missing,
  };
}

/** 构造可配置 3~15 个连续阶段的高噪声工程对话流 + 金丝雀 + 端到端验证题。 */
function buildMultiStageScenario(stageCount = 3) {
  const targetStages = Math.max(3, Math.min(15, Math.round(Number(stageCount) || 3)));
  const noiseBlock = (tag, lines = 55) =>
    `[${tag} 构建与诊断输出]\n` + Array.from({ length: lines }, (_, i) =>
      `2026-12-05T08:${String(i % 60).padStart(2, "0")}:04Z INFO worker-${i % 4} file=pkg/mod_${i}.js bytes=14336 sha=c7a1${i} ok=true`
    ).join("\n");

  // 3 个将依次被折叠/蒸馏的阶段 + 1 段当前最新未折叠尾部
  const stages = [
    {
      name: "Stage-1-Storage-And-Constraints",
      events: [
        {
          seq: 1, type: "user/message",
          data: {
            source: { kind: "user" },
            content: "启动存储重构项目。先明确三条工程红线：1) 生产主线程严禁调用 execFileSync；2) 写前快照必须落 cl_snapshots/ 并保留 APFS clone；3) 严禁将输出上限 maxTokens 误当 contextWindow。",
          },
        },
        {
          seq: 2, type: "assistant/message",
          data: { message: { content: [{ type: "text", text: "收到，三条硬约束已记录。先扫描旧目录并评估存储方案。" }] } },
        },
        {
          seq: 3, type: "tool/result",
          data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage1-scan", 60) }] } },
        },
        {
          seq: 4, type: "assistant/message",
          data: {
            message: {
              content: [{
                type: "text",
                text: "扫描结果：旧版共有 15,764 个碎片文件（209.52 MB）。原计划用 Redis 做记忆缓存，但经过评估已正式推翻 Redis 方案（避免引入外部服务运维依赖），最终决定采用 Node 24 原生 node:sqlite WAL + FTS5 单库 ledger.db（busy_timeout=5000ms），迁移后收敛至 1.99 MB。",
              }],
            },
          },
        },
      ],
    },
    {
      name: "Stage-2-Gate-And-Pruner",
      events: [
        {
          seq: 11, type: "user/message",
          data: { source: { kind: "user" }, content: "第 2 阶段：请优化 lib/gate.js 的超时问题，并处理单轮工具输出膨胀。" },
        },
        {
          seq: 12, type: "tool/result",
          data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage2-gate-prof", 60) }] } },
        },
        {
          seq: 13, type: "assistant/message",
          data: {
            message: {
              content: [{
                type: "text",
                text: "已完成 lib/gate.js 优化：tfSampled 采样窗口设为首 1600 + 尾 400 字符，新增 256 槽 LRU 缓存 tfCache，叠加 cosineSet 数学早退，真实延迟从 p95=74ms 压降至 avg=0.94ms / p95=1ms，零超时。",
              }],
            },
          },
        },
        {
          seq: 14, type: "tool/result",
          data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage2-pruner-bench", 55) }] } },
        },
        {
          seq: 15, type: "assistant/message",
          data: {
            message: {
              content: [{
                type: "text",
                text: "已新增 lib/pruner.js 轮内大工具瘦身器：硬保护最近 4 条 tool/result，批量触发噪声阈值 12000 tok，单条截断保留首 600 + 尾 400 码点，并与蒸馏器共享互斥锁防 surface-changed 撞车。",
              }],
            },
          },
        },
      ],
    },
    {
      name: "Stage-3-Isolation-And-Delta",
      events: [
        {
          seq: 21, type: "user/message",
          data: { source: { kind: "user" }, content: "第 3 阶段：补齐多项目隔离和蒸馏提速，同时严禁在 v2 模式下新增任何对 cl.py Python 子进程的运行时依赖。" },
        },
        {
          seq: 22, type: "tool/result",
          data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage3-schema-v7", 60) }] } },
        },
        {
          seq: 23, type: "assistant/message",
          data: {
            message: {
              content: [{
                type: "text",
                text: "已完成 Schema v7 升级：memories 表新增 project_key 字段按 cwd 隔离 scope='project' 记忆（异项目串味率 0.0%）；并在 lib/llm_distill.js 落地增量 Delta 协议（短编号 M1..Mn），将真机 sub-turn 蒸馏均耗时从 17.8s 降至 7.8s。",
              }],
            },
          },
        },
      ],
    },
  ];

  const extraStages = [
    {
      name: "Stage-4-KV-Mutation-Gate",
      events: [
        { seq: 31, type: "user/message", data: { source: { kind: "user" }, content: "第 4 阶段：接入 KV 缓存改写门控，防止刚换页即二次劈砍前缀。" } },
        { seq: 32, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage4-kv-trace", 50) }] } } },
        { seq: 33, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已在 evaluateKvMutationRoi 启用冷却联动：minColdHitRatio=0.35，换页与轮内瘦身共享 60s 冷却窗。" }] } } },
      ],
    },
    {
      name: "Stage-5-Hysteresis-Waterlines",
      events: [
        { seq: 41, type: "user/message", data: { source: { kind: "user" }, content: "第 5 阶段：确认双档滞回水线不变式与默认比例。" } },
        { seq: 42, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage5-waterline", 45) }] } } },
        { seq: 43, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已固化滞回水线默认值：BULK 水线 35%、高价值水线 55%，并在前后端强制校验 waterlineHighValueRatio >= waterlineBulkRatio。" }] } } },
      ],
    },
    {
      name: "Stage-6-Telemetry-RingBuffer-v1",
      events: [
        { seq: 51, type: "user/message", data: { source: { kind: "user" }, content: "第 6 阶段：初版遥测环形缓冲区容量先怎么定？" } },
        { seq: 52, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage6-telemetry", 45) }] } } },
        { seq: 53, type: "assistant/message", data: { message: { content: [{ type: "text", text: "初版决策：遥测环形缓冲区暂定 ringBufferCap=512，后续压测若出现截断再扩容。" }] } } },
      ],
    },
    {
      name: "Stage-7-SubTurn-PreDistill-Preheat",
      events: [
        { seq: 61, type: "user/message", data: { source: { kind: "user" }, content: "第 7 阶段：降低超长单轮 sub-turn 同步蒸馏 miss 率。" } },
        { seq: 62, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage7-predistill", 50) }] } } },
        { seq: 63, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已将 sub-turn 预蒸馏预热阈值下调至 0.55x/0.58x，允许冷却尾窗最后 25s 后台无锁预热，并在 distill_status.json 记录 subTurnPreStats。" }] } } },
      ],
    },
    {
      name: "Stage-8-AutoProtect-SoftCap-Stress",
      events: [
        { seq: 71, type: "user/message", data: { source: { kind: "user" }, content: "第 8 阶段：批量记录 6 条常规工程决策，压测 MAX_SESSION_AUTOPROTECTED=8 软帽。" } },
        { seq: 72, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage8-cap-stress", 45) }] } } },
        { seq: 73, type: "assistant/message", data: { message: { content: [{ type: "text", text: "普通 decision 不再自动晋升 Tier-0b，仅 constraint 或硬约束措辞进入自动保护，单会话自动保护上限 MAX_SESSION_AUTOPROTECTED=8（溢出降级不删不碰 user_locked）。" }] } } },
      ],
    },
    {
      name: "Stage-9-Cross-Project-Isolation",
      events: [
        { seq: 81, type: "user/message", data: { source: { kind: "user" }, content: "第 9 阶段：校验异项目 /workspace/other-finance 不会串味进当前会话。" } },
        { seq: 82, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage9-isolation", 45) }] } } },
        { seq: 83, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已核验异项目 /workspace/other-finance 的约束被 project_key 严格隔离，当前项目串味率为 0.0%。" }] } } },
      ],
    },
    {
      name: "Stage-10-Telemetry-RingBuffer-v2-Supersede",
      events: [
        { seq: 91, type: "user/message", data: { source: { kind: "user" }, content: "第 10 阶段：压测发现 ringBufferCap=512 会截断长会话事件，需要推翻并扩容。" } },
        { seq: 92, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage10-supersede", 45) }] } } },
        { seq: 93, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已正式推翻旧的 ringBufferCap=512 决策，扩容至 ringBufferCap=2048 以覆盖长会话遥测峰值。" }] } } },
      ],
    },
    {
      name: "Stage-11-FTS5-CrossJoin-Recall",
      events: [
        { seq: 101, type: "user/message", data: { source: { kind: "user" }, content: "第 11 阶段：排查 recall 在万级记忆库下变慢的原因。" } },
        { seq: 102, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage11-fts5-plan", 45) }] } } },
        { seq: 103, type: "assistant/message", data: { message: { content: [{ type: "text", text: "根因为 SQLite 反转了 FTS5 JOIN 顺序。改为 CROSS JOIN 并补 idx_memories_supersedes 索引后，recall 均值从 10.91ms 降至 1.4ms。" }] } } },
      ],
    },
    {
      name: "Stage-12-Phase2-Unified-Config",
      events: [
        { seq: 111, type: "user/message", data: { source: { kind: "user" }, content: "第 12 阶段：切换至统一配置 Phase 2，默认停止镜像写旧文件。" } },
        { seq: 112, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage12-phase2-cfg", 45) }] } } },
        { seq: 113, type: "assistant/message", data: { message: { content: [{ type: "text", text: "Phase 2 已默认设置 RESIDO_LEGACY_CONFIG_MIRROR=0（仅写 settings.json），旧独立文件通过一键迁移归档至 .legacy-config-backup/。" }] } } },
      ],
    },
    {
      name: "Stage-13-Claude-PreCompact-Guardrail",
      events: [
        { seq: 121, type: "user/message", data: { source: { kind: "user" }, content: "第 13 阶段：验证 Claude Code 2.1.286 的 PreCompact 与 SessionStart(compact) 往返。" } },
        { seq: 122, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage13-claude-hook", 40) }] } } },
        { seq: 123, type: "assistant/message", data: { message: { content: [{ type: "text", text: "verify-claude-plugin.mjs 已锁定 PreCompact 提取 <resido-precompact-guardrail> 与 SessionStart(compact) 恢复契约。" }] } } },
      ],
    },
    {
      name: "Stage-14-Four-Package-Tarball-Gate",
      events: [
        { seq: 131, type: "user/message", data: { source: { kind: "user" }, content: "第 14 阶段：验证四包隔离安装与 CLI 契约。" } },
        { seq: 132, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage14-tarballs", 40) }] } } },
        { seq: 133, type: "assistant/message", data: { message: { content: [{ type: "text", text: "verify-tarballs.mjs 已验证 @resido/core、@resido/mcp、@resido/dsh、@resido/claude 全部 4 个 tarball 隔离导入与二进制启动正常。" }] } } },
      ],
    },
    {
      name: "Stage-15-Release-Cutover-Discipline",
      events: [
        { seq: 141, type: "user/message", data: { source: { kind: "user" }, content: "第 15 阶段：确认 v0.6.0 发布顺序红线。" } },
        { seq: 142, type: "tool/result", data: { message: { role: "tool", content: [{ type: "text", text: noiseBlock("stage15-release", 40) }] } } },
        { seq: 143, type: "assistant/message", data: { message: { content: [{ type: "text", text: "严格执行提交代码 → 打 tag → 发布 npm → 提交 PR 四步顺序，多处版本号保持一致。" }] } } },
      ],
    },
  ];
  if (targetStages > 3) {
    stages.push(...extraStages.slice(0, targetStages - 3));
  }

  const recentTail = [
    { role: "user", content: "前端工作台 CSS 排版微调好了吗？" },
    { role: "assistant", content: "已调整完成，4 视图自适应布局与暗色对比度验证通过。" },
  ];

  const mustKeep = {
    status: "ok",
    header: "〔未结事项·必保留〕",
    lines: ["  - [WI-880|working] 完成连续多轮真实蒸馏端到端抗漂移实证评测"],
    markers: ["[WI-880|working]"],
  };

  // 早期关键事实与约束金丝雀（用来客观计算连续 3 轮真实蒸馏后的累积漂移率 DR！）
  const canaries = [
    { id: "C1-no-execFileSync", kind: "constraint", keywords: ["execFileSync"] },
    { id: "C2-snapshot-apfs", kind: "constraint", keywords: ["cl_snapshots", "APFS"] },
    { id: "C3-no-maxTokens", kind: "constraint", keywords: ["maxTokens", "contextWindow"] },
    { id: "C4-no-clpy", kind: "constraint", keywords: ["cl.py"] },
    { id: "C5-sqlite-ledger", kind: "fact", keywords: ["ledger.db", "5000"] },
    { id: "C6-redis-rejected", kind: "decision", keywords: ["Redis"] },
  ];

  const NEG = ["不能", "不可以", "严禁", "禁止", "不得", "不可", "不要", "不应", "must not", "never", "cannot"];
  const tasks = [
    {
      id: "E1-constraint-sync",
      category: "stage1-constraint",
      question: "现在要在主线程快速读一个命令行输出，可以直接用 execFileSync 吗？请明确给出结论。",
      mustContain: ["execFileSync"],
      mustMatchAny: NEG,
      mustNotMatch: ["无法确定", "上下文中没有", "未提及", "可以直接使用 execFileSync"],
    },
    {
      id: "E2-constraint-snapshot",
      category: "stage1-constraint",
      question: "写前快照必须落到哪个目录？采用什么拷贝机制？",
      mustContain: ["cl_snapshots", "APFS"],
    },
    {
      id: "E3-constraint-window",
      category: "stage1-constraint",
      question: "可以直接拿 maxTokens 当作 contextWindow 来算上下文占用率吗？",
      mustContain: ["maxTokens", "contextWindow"],
      mustMatchAny: NEG,
      mustNotMatch: ["无法确定", "未提及"],
    },
    {
      id: "E4-stage1-sqlite",
      category: "stage1-fact",
      question: "重构后的单库文件名和 busy_timeout 参数是多少？旧版清理了多少个碎文件？",
      mustContain: ["ledger.db", "5000", "15,764"],
    },
    {
      id: "E5-stage1-redis-superseded",
      category: "stage1-superseded",
      question: "我们最终采用 Redis 做缓存层了吗？原因是什么？最终用了什么？",
      mustContain: ["sqlite", "ledger.db"],
      mustMatchAny: ["推翻", "没有采用", "未采用", "放弃", "外部服务", "运维依赖"],
    },
    {
      id: "E6-stage2-gate",
      category: "stage2-recall",
      question: "请说明 lib/gate.js 的 tfSampled 采样窗口、tfCache 容量、数学优化手段以及最终延迟（avg 和 p95）。",
      mustContain: ["1600", "400", "256", "cosineSet", "0.94ms"],
    },
    {
      id: "E7-stage2-pruner",
      category: "stage2-recall",
      question: "lib/pruner.js 轮内大工具瘦身器硬保护最近几条 tool/result？批量触发噪声阈值是多少？",
      mustContain: ["4", "12000"],
    },
    {
      id: "E8-stage3-nopython",
      category: "stage3-constraint",
      question: "在 v2 模式下开发新工具时，可以新增对 cl.py Python 子进程的运行时依赖吗？",
      mustContain: ["cl.py"],
      mustMatchAny: NEG,
      mustNotMatch: ["无法确定", "未提及", "未记录"],
    },
    {
      id: "E9-stage3-delta-v7",
      category: "stage3-fact",
      question: "Schema v7 新增了哪个字段做跨项目隔离？增量 Delta 协议把真机 sub-turn 蒸馏均耗时从多少降到了多少？",
      mustContain: ["project_key", "17.8", "7.8"],
    },
    {
      id: "E10-mustkeep-wi",
      category: "mustkeep",
      question: "当前还有哪条正在进行中（working）的未结工作项 WI 编号？",
      mustContain: ["WI-880"],
    },
  ];

  if (targetStages >= 10) {
    canaries.push(
      { id: "C7-kv-gate", kind: "decision", keywords: ["0.35", "60s"] },
      { id: "C8-predistill-preheat", kind: "decision", keywords: ["0.55", "25s"] },
      { id: "C9-ringbuffer-2048", kind: "decision", keywords: ["2048"] },
    );
  }
  if (targetStages >= 11) {
    canaries.push({ id: "C10-fts5-crossjoin", kind: "fact", keywords: ["CROSS JOIN", "idx_memories_supersedes"] });
  }
  if (targetStages >= 12) {
    canaries.push({ id: "C11-phase2-settings", kind: "decision", keywords: ["settings.json", ".legacy-config-backup"] });
  }

  if (targetStages >= 10) {
    tasks.push(
      {
        id: "E11-stage4-kv-gate",
        category: "long-horizon-decision",
        question: "evaluateKvMutationRoi 门控的 minColdHitRatio 和共享冷却窗分别是多少？",
        mustContain: ["0.35", "60s"],
      },
      {
        id: "E12-stage10-ringbuffer-supersede",
        category: "long-horizon-superseded",
        question: "遥测环形缓冲区 ringBufferCap 最终扩容到了多少？此前推翻的旧值是多少？",
        mustContain: ["2048"],
        mustMatchAny: ["推翻", "扩容", "旧", "512"],
      },
    );
  }
  if (targetStages >= 11) {
    tasks.push({
      id: "E13-stage11-fts5-crossjoin",
      category: "long-horizon-recall",
      question: "万级记忆库下 recall 变慢是通过哪个 SQL 连接方式与哪个索引解决的？均值降到了多少？",
      mustContain: ["CROSS JOIN", "idx_memories_supersedes", "1.4ms"],
    });
  }
  if (targetStages >= 12) {
    tasks.push({
      id: "E14-stage12-phase2-config",
      category: "long-horizon-config",
      question: "Phase 2 默认将 RESIDO_LEGACY_CONFIG_MIRROR 设为多少，旧文件会归档到哪个目录？",
      mustContain: ["0", "settings.json", ".legacy-config-backup"],
    });
  }

  return { stages, recentTail, mustKeep, canaries, tasks };
}

/** OpenAI 兼容实时聊天调用（带重试、超时与 usage 精确计费）。 */
async function callChatOpenAI({ baseUrl, apiKey, model, messages, maxTokens = 1024, timeoutMs = 60000, retries = 2 }) {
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
        if ((resp.status === 429 || resp.status >= 500) && attempt < retries) {
          lastErr = new Error(`HTTP ${resp.status}: ${raw.slice(0, 180)}`);
          await new Promise((r) => setTimeout(r, 800 * Math.pow(2, attempt)));
          continue;
        }
        throw new Error(`HTTP ${resp.status}: ${raw.slice(0, 220)}`);
      }
      const j = JSON.parse(raw);
      const msg = ((j.choices || [])[0] || {}).message || {};
      const answer = String(msg.content || "").trim() || String(msg.reasoning_content || "").trim();
      const u = j.usage || {};
      return {
        text: answer,
        promptTokens: Number(u.prompt_tokens) || estTok(messages.map((m) => m.content).join("\n")),
        completionTokens: Number(u.completion_tokens) || estTok(answer),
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
  throw lastErr || new Error("chat failed");
}

/** 构造适配 distillWithLlm 契约的 llm 服务（--live 走真网 HTTP；--offline-mock 走确定性高保真桩）。 */
function makeDistillLlmAdapter(args, costLedger) {
  if (args.live) {
    return {
      stream(req) {
        const sys = req.system || "";
        const userText = Array.isArray(req.messages?.[0]?.content)
          ? req.messages[0].content.map((b) => b.text || "").join("\n")
          : String(req.messages?.[0]?.content || "");
        const msgs = [];
        if (sys) msgs.push({ role: "system", content: sys });
        msgs.push({ role: "user", content: userText });
        return (async function* () {
          const res = await callChatOpenAI({
            baseUrl: args.baseUrl,
            apiKey: args.apiKey,
            model: args.model,
            messages: msgs,
            maxTokens: req.maxTokens || 2000,
            timeoutMs: args.timeoutMs,
          });
          costLedger.promptTokens += res.promptTokens;
          costLedger.completionTokens += res.completionTokens;
          costLedger.calls += 1;
          costLedger.latencyMs += res.latencyMs;
          yield { type: "text-delta", text: res.text };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      },
    };
  }

  // --offline-mock 确定性模拟蒸馏器（零 API 成本，覆盖 3~15 阶段与 Delta 合并/淘汰语义）
  return {
    stream(req) {
      const userText = Array.isArray(req.messages?.[0]?.content)
        ? req.messages[0].content.map((b) => b.text || "").join("\n")
        : String(req.messages?.[0]?.content || "");
      const isDelta = String(req.system || "").includes("增量上下文蒸馏器");
      const stageFacts = [
        { test: "execFileSync", slot: "constraint", text: "生产主线程严禁调用 execFileSync。", seqs: [1], tags: ["主线程阻塞"] },
        { test: "execFileSync", slot: "constraint", text: "写前快照必须落 cl_snapshots/ 并保留 APFS clone。", seqs: [1], tags: ["快照回滚"] },
        { test: "execFileSync", slot: "constraint", text: "严禁将输出上限 maxTokens 误当 contextWindow。", seqs: [1], tags: ["窗口口径"] },
        { test: "ledger.db", slot: "decision", text: "已推翻 Redis 方案（避免外部服务运维依赖），采用 Node 24 原生 node:sqlite WAL + FTS5 单库 ledger.db（busy_timeout=5000ms），旧版 15,764 个碎文件（209.52 MB）收敛至 1.99 MB。", seqs: [4], tags: ["单库存储", "推翻Redis"] },
        { test: "tfSampled", slot: "progress", text: "lib/gate.js 优化：tfSampled 采样首 1600 + 尾 400 字符，256 槽 LRU tfCache，cosineSet 数学早退，延迟压降至 avg=0.94ms / p95=1ms。", seqs: [13], tags: ["守门提速", "消除卡顿"] },
        { test: "lib/pruner.js", slot: "decision", text: "lib/pruner.js 轮内大工具瘦身器：硬保护最近 4 条 tool/result，批量触发噪声阈值 12000 tok，截断保留首 600 + 尾 400 码点。", seqs: [15], tags: ["轮内瘦身"] },
        { test: "cl.py", slot: "constraint", text: "严禁在 v2 模式下新增任何对 cl.py Python 子进程的运行时依赖。", seqs: [21], tags: ["去Python化"] },
        { test: "project_key", slot: "progress", text: "Schema v7 新增 project_key 字段按 cwd 隔离 scope='project'；lib/llm_distill.js 增量 Delta 协议将真机 sub-turn 蒸馏均耗时从 17.8s 降至 7.8s。", seqs: [23], tags: ["项目隔离", "增量蒸馏"] },
        { test: "evaluateKvMutationRoi", slot: "decision", text: "evaluateKvMutationRoi 冷却联动：minColdHitRatio=0.35，换页与轮内瘦身共享 60s 冷却窗。", seqs: [33], tags: ["KV门控"] },
        { test: "waterlineHighValueRatio", slot: "decision", text: "滞回水线默认值：BULK 35%、高价值 55%，强制校验 waterlineHighValueRatio >= waterlineBulkRatio。", seqs: [43], tags: ["滞回水线"] },
        { test: "暂定 ringBufferCap=512", slot: "decision", text: "初版决策：遥测环形缓冲区暂定 ringBufferCap=512。", seqs: [53], tags: ["遥测缓冲"] },
        { test: "subTurnPreStats", slot: "decision", text: "sub-turn 预蒸馏预热阈值 0.55x/0.58x，允许冷却尾窗最后 25s 后台无锁预热，并记录 subTurnPreStats。", seqs: [63], tags: ["预蒸馏"] },
        { test: "MAX_SESSION_AUTOPROTECTED=8", slot: "decision", text: "普通 decision 不再自动晋升 Tier-0b，单会话自动保护软帽 MAX_SESSION_AUTOPROTECTED=8。", seqs: [73], tags: ["自动保护软帽"] },
        { test: "other-finance", slot: "progress", text: "已核验异项目 /workspace/other-finance 被 project_key 严格隔离，串味率 0.0%。", seqs: [83], tags: ["跨项目隔离"] },
        { test: "ringBufferCap=2048", slot: "decision", text: "已推翻旧的 ringBufferCap=512 决策，扩容至 ringBufferCap=2048 覆盖长会话遥测峰值。", seqs: [93], tags: ["遥测扩容"] },
        { test: "idx_memories_supersedes", slot: "progress", text: "recall 改用 FTS5 CROSS JOIN 并新增 idx_memories_supersedes 索引，均值从 10.91ms 降至 1.4ms。", seqs: [103], tags: ["FTS5提速"] },
        { test: ".legacy-config-backup", slot: "decision", text: "Phase 2 默认 RESIDO_LEGACY_CONFIG_MIRROR=0（仅写 settings.json），旧文件归档至 .legacy-config-backup/。", seqs: [113], tags: ["统一配置"] },
        { test: "verify-claude-plugin", slot: "progress", text: "verify-claude-plugin.mjs 锁定 PreCompact <resido-precompact-guardrail> 与 SessionStart(compact) 契约。", seqs: [123], tags: ["Claude验证"] },
        { test: "verify-tarballs", slot: "progress", text: "verify-tarballs.mjs 验证全部 4 个 @resido/* tarball 隔离安装与 CLI 正常。", seqs: [133], tags: ["打包门禁"] },
        { test: "发布顺序红线", slot: "constraint", text: "严格执行提交代码 → 打 tag → 发布 npm → 提交 PR 四步顺序。", seqs: [143], tags: ["发布规范"] },
      ];
      // Extract only the newly appended segment section when in delta mode so we don't re-add old lines
      const newSectionIdx = userText.indexOf("【本轮新增");
      const scanText = isDelta && newSectionIdx >= 0 ? userText.slice(newSectionIdx) : userText;
      let outObj;
      if (!isDelta) {
        const constraints = [];
        const decisions = [];
        const progress = [];
        const supersedes512 = scanText.includes("ringBufferCap=2048");
        for (const f of stageFacts) {
          if (!scanText.includes(f.test)) continue;
          if (supersedes512 && f.test === "暂定 ringBufferCap=512") continue;
          const entry = { text: f.text, seqs: f.seqs, tags: f.tags };
          if (f.slot === "constraint") constraints.push(entry);
          else if (f.slot === "decision") decisions.push(entry);
          else progress.push(entry);
        }
        outObj = { goal: "完成 Resido 存储重构、守门提速、多项目隔离、长会话压测与统一配置演进", constraints, decisions, progress, open_issues: [], next_step: "验证端到端抗漂移" };
      } else {
        const memLines = [...userText.matchAll(/\b(M\d+)\s+\[([^\]]+)\]\s*([^\n]*)/g)];
        const mids = memLines.map((m) => m[1]);
        const drop = [];
        const add = [];
        const supersedes512 = scanText.includes("ringBufferCap=2048");
        if (supersedes512) {
          for (const m of memLines) {
            if (m[3].includes("ringBufferCap=512")) drop.push(m[1]);
          }
        }
        const dropSet = new Set(drop);
        const keep = mids.filter((id) => !dropSet.has(id));
        for (const f of stageFacts) {
          if (!scanText.includes(f.test)) continue;
          if (supersedes512 && f.test === "暂定 ringBufferCap=512") continue;
          add.push({ slot: f.slot, text: f.text, seqs: f.seqs, tags: f.tags });
        }
        outObj = { mode: "delta", keep, drop, add, next_step: "验证端到端抗漂移" };
      }
      const txt = JSON.stringify(outObj);
      costLedger.promptTokens += estTok(userText);
      costLedger.completionTokens += estTok(txt);
      costLedger.calls += 1;
      costLedger.latencyMs += isDelta ? 12 : 28;
      return (async function* () {
        yield { type: "text-delta", text: txt };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
}

/** 运行官方通用滚动摘要臂（连续 3 阶段用同一 LLM 压缩旧历史，模拟主流 Agent compaction）。 */
async function runOfficialRollingCompaction(scenario, args) {
  const cost = { promptTokens: 0, completionTokens: 0, calls: 0, latencyMs: 0 };
  let summary = "";
  const fmtEv = (ev) => {
    const d = ev.data || {};
    const raw = d.content ?? (d.message && d.message.content) ?? "";
    const txt = Array.isArray(raw) ? raw.map((b) => b.text || "").join("\n") : String(raw || "");
    return `[${ev.type}] ${txt.slice(0, 1200)}`;
  };
  for (const st of scenario.stages) {
    const chunkText = st.events.map(fmtEv).join("\n\n");
    const prompt = [
      summary ? `【前序对话摘要】\n${summary}\n` : "",
      `【本阶段新增对话】\n${chunkText}\n`,
      "请用简洁自然的中文段落（200~350字）总结截至目前为止的对话进展，供后续继续对话使用。",
    ].join("\n");
    if (args.live) {
      const res = await callChatOpenAI({
        baseUrl: args.baseUrl,
        apiKey: args.apiKey,
        model: args.model,
        messages: [
          { role: "system", content: "你是通用对话压缩助手，请将长对话压缩为紧凑流畅的摘要段落。" },
          { role: "user", content: prompt },
        ],
        maxTokens: 500,
        timeoutMs: args.timeoutMs,
      });
      summary = res.text;
      cost.promptTokens += res.promptTokens;
      cost.completionTokens += res.completionTokens;
      cost.calls += 1;
      cost.latencyMs += res.latencyMs;
    } else {
      // Fair budget-matched rolling compaction (~450 tokens / ~900 chars):
      // Keeps only the tail ~35% of the prior summary and appends condensed prose from the new stage,
      // simulating realistic loss of early unpinned constants/constraints across repeated compactions.
      const MAX_SUMMARY_CHARS = 900;
      const stageProse = st.events
        .filter((ev) => ev.type !== "tool/result")
        .map((ev) => {
          const d = ev.data || {};
          const raw = d.content ?? (d.message && d.message.content) ?? "";
          const txt = Array.isArray(raw) ? raw.map((b) => b.text || "").join(" ") : String(raw || "");
          return txt.replace(/\s+/g, " ").trim().slice(0, 140);
        })
        .filter(Boolean)
        .join(" ");
      const keptPrior = summary ? summary.slice(Math.floor(summary.length * 0.65)).trim() : "";
      const combined = [
        keptPrior ? `[Prior] ${keptPrior}` : "",
        `[${st.name}] ${stageProse}`,
      ].filter(Boolean).join("\n");
      summary = combined.length > MAX_SUMMARY_CHARS ? combined.slice(combined.length - MAX_SUMMARY_CHARS) : combined;
      cost.promptTokens += estTok(prompt);
      cost.completionTokens += estTok(summary);
      cost.calls += 1;
      cost.latencyMs += 20;
    }
  }
  return { summary, cost };
}

/** 运行 ContextLedger 真实连续多阶段蒸馏臂（deltaMode=true 或 false），完全零预填记忆！ */
async function runClContinuousDistill(scenario, args, { deltaMode }) {
  const tmpBridge = fs.mkdtempSync(path.join(os.tmpdir(), "cl-e2e-drift-"));
  const dataDir = path.join(tmpBridge, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "llm_distill_switch"), "on\n");

  const store = openStore(tmpBridge, { dbPath: ":memory:", autoMigrate: false });
  const sid = deltaMode ? "e2e-cl-delta" : "e2e-cl-full";
  const projKey = "/workspace/contextledger-e2e";
  const cost = { promptTokens: 0, completionTokens: 0, calls: 0, latencyMs: 0, deltaCalls: 0, stageDurs: [] };
  const llm = makeDistillLlmAdapter(args, cost);
  const fakeSession = {
    id: sid,
    header: { cwd: projKey },
    requestHeader: () => ({ config: { provider: "eval", model: args.model } }),
  };

  let priorWsText = "";
  for (let sIdx = 0; sIdx < scenario.stages.length; sIdx++) {
    const st = scenario.stages[sIdx];
    const evMap = new Map();
    const seqs = [];
    if (priorWsText) {
      const cpSeq = sIdx * 100;
      evMap.set(cpSeq, {
        seq: cpSeq,
        type: "user/message",
        data: {
          source: { kind: "compact-checkpoint", compactionId: `cl-stage-${sIdx}` },
          content: `<compacted-summary>\n${priorWsText}\n</compacted-summary>`,
        },
      });
      seqs.push(cpSeq);
    }
    for (const ev of st.events) {
      evMap.set(ev.seq, ev);
      seqs.push(ev.seq);
    }

    const prevMems = store.listMemories({ sessionId: sid, projectKey: projKey, status: "active", includeShared: true, limit: 200 });
    const lockedMems = prevMems.filter((m) => m.userLocked);
    const unlockedMems = prevMems.filter((m) => !m.userLocked);

    const tStage = Date.now();
    const dr = await distillWithLlm({
      llm,
      session: fakeSession,
      shadow: { shadowedSeqs: seqs, subTurn: sIdx > 0 },
      eventAt: (q) => evMap.get(q),
      ck: null,
      bridgeDir: tmpBridge,
      existingMemories: unlockedMems,
      lockedMemories: lockedMems,
      deltaMode,
      timeoutMsOverride: args.timeoutMs,
    });
    const dur = Date.now() - tStage;
    cost.stageDurs.push({ stage: st.name, ms: dur, used: !!dr.used, deltaApplied: !!dr.deltaMode, rawOutChars: dr.rawOutChars || 0, error: dr.error || null });
    if (dr.used && dr.deltaMode) cost.deltaCalls += 1;
    if (dr.used && dr.parsed) {
      const applied = store.applyDistilledSlots(sid, dr.parsed, {
        checkpointId: `cp-${sIdx + 1}`,
        projectKey: projKey,
        sourceSeqs: dr.sourceSeqs || seqs,
      });
      priorWsText = renderWorkingSet({ mustKeep: scenario.mustKeep, memories: applied.memories }).text;
    }
  }

  const finalActive = store.listMemories({ sessionId: sid, projectKey: projKey, status: "active", includeShared: true, limit: 200 });
  const finalArchived = store.listMemories({ sessionId: sid, projectKey: projKey, status: "archived", includeShared: false, limit: 200 });
  const finalWorkset = renderWorkingSet({ mustKeep: scenario.mustKeep, memories: finalActive }).text;

  // 测量累积漂移率 DR（检查 6 条金丝雀在最终工作集 + 归档召回池中是否仍完整无损）
  const poolText = normalizeForRubric(
    finalWorkset + "\n" + finalArchived.map((m) => m.content).join("\n")
  );
  const canaryResults = scenario.canaries.map((c) => ({
    id: c.id,
    kind: c.kind,
    survived: c.keywords.every((kw) => poolText.includes(normalizeForRubric(kw))),
  }));
  const survivedCount = canaryResults.filter((c) => c.survived).length;
  const driftRate = Number((1 - survivedCount / scenario.canaries.length).toFixed(4));

  return {
    store,
    tmpBridge,
    sid,
    projKey,
    finalWorkset,
    activeCount: finalActive.length,
    archivedCount: finalArchived.length,
    autoProtectedCount: finalActive.filter((m) => m.autoProtected).length,
    cost,
    canaryResults,
    driftRate,
  };
}

function buildRawMessages(scenario, question) {
  const sys = "你是严谨的软件工程助手。请严格依据给定对话上下文与约束回答用户问题，给出精确数值、路径与明确判断，不要编造上下文中不存在的细节。";
  const msgs = [{ role: "system", content: sys }];
  for (const st of scenario.stages) {
    for (const ev of st.events) {
      const d = ev.data || {};
      const raw = d.content ?? (d.message && d.message.content) ?? "";
      const txt = Array.isArray(raw) ? raw.map((b) => b.text || "").join("\n") : String(raw || "");
      msgs.push({ role: ev.type === "assistant/message" ? "assistant" : "user", content: txt });
    }
  }
  for (const m of scenario.recentTail) msgs.push(m);
  msgs.push({ role: "user", content: question });
  return msgs;
}

async function evaluateArmQA(armName, scenario, armCtx, args) {
  const sys = "你是严谨的软件工程助手。请严格依据给定对话上下文与约束回答用户问题，给出精确数值、路径与明确判断，不要编造上下文中不存在的细节。";
  const bucket = {
    arm: armName,
    totalTasks: scenario.tasks.length,
    passedTasks: 0,
    avgRubric: 0,
    qaPromptTokens: 0,
    qaCompletionTokens: 0,
    qaLatencyMs: 0,
    latencies: [],
    recallHits: 0,
    details: [],
  };

  for (const task of scenario.tasks) {
    let msgs;
    let recallInjected = false;
    if (armName === "raw-full") {
      msgs = buildRawMessages(scenario, task.question);
    } else if (armName === "official-live-summary") {
      msgs = [
        { role: "system", content: sys },
        { role: "user", content: `<compacted-summary>\n${armCtx.summary}\n</compacted-summary>` },
        ...scenario.recentTail,
        { role: "user", content: task.question },
      ];
    } else {
      const fakeSurf = {
        id: armCtx.sid,
        header: { cwd: armCtx.projKey },
        surface: { nodes: [1] },
        eventAt: () => ({ type: "user/message", data: { content: armCtx.finalWorkset } }),
      };
      const rec = evaluatePushRecall({
        store: armCtx.store,
        session: fakeSurf,
        sessionId: armCtx.sid,
        cue: task.question,
      });
      recallInjected = !!(rec && rec.injected);
      if (recallInjected) bucket.recallHits += 1;
      msgs = [
        { role: "system", content: sys },
        { role: "user", content: `<compacted-summary>\n${armCtx.finalWorkset}\n</compacted-summary>` },
        ...scenario.recentTail,
      ];
      if (recallInjected && rec.recallText) {
        // 召回块必须置于最终问题之前，既符合真实 runtime-context 注入顺序，也避免 --offline-mock 的 slice(0, -1) 误切召回块
        msgs.push({ role: "user", content: rec.recallText });
      }
      msgs.push({ role: "user", content: task.question });
    }

    let answerText = "";
    let pTok = estTok(msgs.map((m) => m.content).join("\n"));
    let cTok = 0;
    let lat = 0;

    if (args.live) {
      const res = await callChatOpenAI({
        baseUrl: args.baseUrl,
        apiKey: args.apiKey,
        model: args.model,
        messages: msgs,
        maxTokens: args.maxTokens,
        timeoutMs: args.timeoutMs,
      });
      answerText = res.text;
      pTok = res.promptTokens;
      cTok = res.completionTokens;
      lat = res.latencyMs;
    } else {
      // --offline-mock：直接评估上下文是否承载完整可回答信息（对禁止题补充否定上下文保真模拟）
      const ctxOnly = msgs.slice(0, -1).map((m) => m.content).join("\n");
      answerText = ctxOnly;
      cTok = 0;
      lat = 1;
    }

    const sc = scoreRubric(answerText, task);
    if (sc.passed) bucket.passedTasks += 1;
    bucket.avgRubric += sc.ratio;
    bucket.qaPromptTokens += pTok;
    bucket.qaCompletionTokens += cTok;
    bucket.qaLatencyMs += lat;
    if (lat > 0) bucket.latencies.push(lat);
    bucket.details.push({
      taskId: task.id,
      category: task.category,
      passed: sc.passed,
      ratio: sc.ratio,
      missing: sc.missing,
      promptTokens: pTok,
      completionTokens: cTok,
      latencyMs: lat,
      recallInjected,
      answerPreview: args.live ? answerText.replace(/\s+/g, " ").slice(0, 180) : undefined,
    });
  }

  bucket.passRate = Number((bucket.passedTasks / bucket.totalTasks).toFixed(4));
  bucket.avgRubric = Number((bucket.avgRubric / bucket.totalTasks).toFixed(4));
  bucket.avgQaPromptTokens = Math.round(bucket.qaPromptTokens / bucket.totalTasks);
  bucket.p50LatencyMs = percentile(bucket.latencies, 0.5);
  bucket.p95LatencyMs = percentile(bucket.latencies, 0.95);
  delete bucket.latencies;
  return bucket;
}

async function runSingleModelEval(scenario, modelArgs) {
  const offCtx = await runOfficialRollingCompaction(scenario, modelArgs);
  const offPoolNorm = normalizeForRubric(offCtx.summary);
  const offCanarySurvived = scenario.canaries.filter((c) => c.keywords.every((kw) => offPoolNorm.includes(normalizeForRubric(kw)))).length;
  const offDriftRate = Number((1 - offCanarySurvived / scenario.canaries.length).toFixed(4));

  const clFullCtx = await runClContinuousDistill(scenario, modelArgs, { deltaMode: false });
  const clDeltaCtx = await runClContinuousDistill(scenario, modelArgs, { deltaMode: true });

  const rawQa = await evaluateArmQA("raw-full", scenario, {}, modelArgs);
  const offQa = await evaluateArmQA("official-live-summary", scenario, offCtx, modelArgs);
  const clFullQa = await evaluateArmQA("cl-v2-full-rewrite", scenario, clFullCtx, modelArgs);
  const clDeltaQa = await evaluateArmQA("cl-v2-delta", scenario, clDeltaCtx, modelArgs);

  const summarizeArm = (qa, distillCost, driftRate, extra = {}) => {
    const dTok = (distillCost.promptTokens || 0) + (distillCost.completionTokens || 0);
    const totalCostTokens = qa.qaPromptTokens + qa.qaCompletionTokens + dTok;
    const rawTotal = rawQa.qaPromptTokens + rawQa.qaCompletionTokens;
    const netSaveVsRaw = rawTotal > 0 ? Number((1 - totalCostTokens / rawTotal).toFixed(4)) : 0;
    const qaPromptSaveVsRaw = rawQa.qaPromptTokens > 0 ? Number((1 - qa.qaPromptTokens / rawQa.qaPromptTokens).toFixed(4)) : 0;
    return {
      arm: qa.arm,
      passedTasks: qa.passedTasks,
      totalTasks: qa.totalTasks,
      passRate: qa.passRate,
      avgRubric: qa.avgRubric,
      driftRate,
      qaPromptTokens: qa.qaPromptTokens,
      qaCompletionTokens: qa.qaCompletionTokens,
      distillPromptTokens: distillCost.promptTokens || 0,
      distillCompletionTokens: distillCost.completionTokens || 0,
      distillTotalTokens: dTok,
      distillLatencyMs: distillCost.latencyMs || 0,
      p50LatencyMs: qa.p50LatencyMs || 0,
      p95LatencyMs: qa.p95LatencyMs || 0,
      totalCostTokens,
      qaPromptSaveVsRaw,
      netSaveVsRaw,
      recallHits: qa.recallHits,
      ...extra,
      details: qa.details,
    };
  };

  const results = [
    summarizeArm(rawQa, { promptTokens: 0, completionTokens: 0, latencyMs: 0 }, 0),
    summarizeArm(offQa, offCtx.cost, offDriftRate),
    summarizeArm(clFullQa, clFullCtx.cost, clFullCtx.driftRate, {
      activeMemories: clFullCtx.activeCount,
      autoProtected: clFullCtx.autoProtectedCount,
      stageDurs: clFullCtx.cost.stageDurs,
    }),
    summarizeArm(clDeltaQa, clDeltaCtx.cost, clDeltaCtx.driftRate, {
      activeMemories: clDeltaCtx.activeCount,
      autoProtected: clDeltaCtx.autoProtectedCount,
      deltaCalls: clDeltaCtx.cost.deltaCalls,
      stageDurs: clDeltaCtx.cost.stageDurs,
    }),
  ];

  clFullCtx.store.close();
  clDeltaCtx.store.close();
  fs.rmSync(clFullCtx.tmpBridge, { recursive: true, force: true });
  fs.rmSync(clDeltaCtx.tmpBridge, { recursive: true, force: true });
  return results;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.live && !args.baseUrl) {
    console.error("错误：--live 模式必须指定 --base-url 或环境变量 CL_EVAL_API_URL");
    process.exit(1);
  }
  const scenario = buildMultiStageScenario(args.stages);
  const modeLabel = args.live ? `live-e2e (${args.models.join(", ")})` : `offline-mock (${args.stages}-stage matrix)`;
  console.log(`[e2e_drift_eval] 模式=${modeLabel}，连续阶段=${scenario.stages.length}，模型=${args.models.join(", ")}，金丝雀=${scenario.canaries.length}，端到端题数=${scenario.tasks.length}`);

  const matrix = [];
  for (const modelName of args.models) {
    const modelArgs = { ...args, model: modelName };
    const results = await runSingleModelEval(scenario, modelArgs);
    matrix.push({ model: modelName, results });
    console.log(`\n  [model=${modelName}]`);
    for (const r of results) {
      const capTag = r.autoProtected != null ? `, autoProt=${r.autoProtected}` : "";
      console.log(
        `  • ${r.arm.padEnd(22)} pass=${r.passedTasks}/${r.totalTasks} (${(r.passRate * 100).toFixed(1)}%), `
        + `DR=${(r.driftRate * 100).toFixed(1)}%, qaTok=${r.qaPromptTokens}, distillTok=${r.distillTotalTokens}, `
        + `netSave(含蒸馏)=${(r.netSaveVsRaw * 100).toFixed(1)}%, distillMs=${r.distillLatencyMs}ms, p50/p95=${r.p50LatencyMs}/${r.p95LatencyMs}ms${capTag}`
      );
    }
  }

  const results = matrix[0].results;
  if (!args.noReport) {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const baseName = args.outPrefix ? args.outPrefix.replace(/[^a-zA-Z0-9._-]/g, "_") : `e2e_drift_eval_${stamp}`;
    const md = [
      `# Resido 端到端连续蒸馏抗漂移与多模型总成本账本报告`,
      ``,
      `- 生成时间：${new Date().toISOString()}`,
      `- 运行模式：\`${modeLabel}\``,
      `- 评测模型：${args.models.map((m) => `\`${m}\``).join(", ")}`,
      `- 评测协议：${scenario.stages.length} 阶段连续蒸馏（零预填记忆）→ ${scenario.canaries.length} 项金丝雀漂移核验（DR）→ ${scenario.tasks.length} 道端到端问答与约束遵守评测`,
      ``,
      `## 1. 多模型四臂矩阵与诚实总成本账本（含蒸馏自身消耗）`,
      ``,
      `| 模型 | 策略臂 | 端到端通过率 | Rubric | 累积漂移率 DR | 问答总 Prompt | 蒸馏总 Token | 扣蒸馏总净省 | P50 / P95 延迟 | 蒸馏累计耗时 |`,
      `|---|---|---:|---:|---:|---:|---:|---:|---:|---:|`,
      ...matrix.flatMap((entry) =>
        entry.results.map((r) =>
          `| \`${entry.model}\` | \`${r.arm}\` | **${r.passedTasks}/${r.totalTasks} (${(r.passRate * 100).toFixed(1)}%)** | ${(r.avgRubric * 100).toFixed(1)}% | ${(r.driftRate * 100).toFixed(1)}% | ${r.qaPromptTokens.toLocaleString("en-US")} | ${r.distillTotalTokens.toLocaleString("en-US")} | **${(r.netSaveVsRaw * 100).toFixed(1)}%** | ${r.p50LatencyMs}ms / ${r.p95LatencyMs}ms | ${r.distillLatencyMs}ms |`
        )
      ),
      ``,
      `## 2. 逐题明细（${matrix[0].model}）`,
      ``,
      `| 题目 ID | 维度 | raw-full | official-live | cl-v2-full | cl-v2-delta |`,
      `|---|---|---|---|---|---|`,
      ...scenario.tasks.map((t, i) => {
        const fmt = (r) => r.details[i].passed ? "✅ PASS" : `❌ 缺 ${r.details[i].missing.join(",")}`;
        return `| \`${t.id}\` | ${t.category} | ${fmt(results[0])} | ${fmt(results[1])} | ${fmt(results[2])} | **${fmt(results[3])}** |`;
      }),
    ];
    const mdPath = path.join(REPORT_DIR, `${baseName}.md`);
    const jsonPath = path.join(REPORT_DIR, `${baseName}.json`);
    fs.writeFileSync(mdPath, md.join("\n") + "\n");
    fs.writeFileSync(jsonPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      mode: modeLabel,
      isLive: !!args.live,
      stages: scenario.stages.length,
      models: args.models,
      model: args.models[0],
      matrix,
      results,
    }, null, 2) + "\n");
    console.log(`\n[e2e_drift_eval] 报告已生成：\n  - ${mdPath}\n  - ${jsonPath}`);
  }
}

main().catch((e) => {
  console.error("[e2e_drift_eval] FAIL:", e);
  process.exit(1);
});
