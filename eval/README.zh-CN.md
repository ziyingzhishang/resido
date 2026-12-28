# Resido 独立离线与真网评测套件（`eval/`）

[English](./README.md) | **简体中文** · [返回中文 README](../README.zh-CN.md) · [架构导读](../docs/architecture.zh-CN.md)

本目录与 `@resido/core`、`@resido/mcp`、`@resido/dsh` 核心运行时及工作台 UI **完全解耦**，用于可复现的离线真实轨迹回放、端到端问答质量评估与多阶段连续蒸馏抗漂移评测。

> **诚实口径声明**：本套件输出的所有净 Token 节省率均**严格扣除 Resido 自身蒸馏消耗的输入与输出 Token**；其中 `public_bench.mjs` 进一步按步仿真**精确最长公共前缀（LCP）KV Cache 计费**（含缓存命中折扣与冷重建写入溢价），覆盖 DeepSeek-V3、Claude Sonnet 4 与 GPT-4.1 三套公开定价。

---

## 0. 公开零依赖 8 场景基准与单模块消融套件（`public_bench.mjs`）

无需任何本地私有会话，直接基于仓库内提交的 **8 条零 PII 工程轨迹**（[`eval/fixtures/public_traces.json`](./fixtures/public_traces.json)）调用真实 `@resido/core` 与 `@resido/dsh` 引擎确定性复现：

- **5 臂主对照**：`raw-full`、`official-50%-wall`、`cadence-6`、`resido-v0.6-legacy`、`resido-v0.5`
- **5 项单模块消融**：去 Tier 0.5、去语义水线（退化 FIFO）、去窗口弹性与 KV 门槛、去轮内 Pruner/多模态卸载、去 FTS5 Push 召回
- **全维客观指标**：净 Prompt Token、KV Cache 真实命中率、三模型 KV 修正美元成本、撞墙次数、LP-FTR、PCR、CSR、Recall@4 与 Re-read Miss 误杀回读率。

```bash
npm run bench:public
# 或：node eval/public_bench.mjs
```

最新确定性实测报告：[`public_bench_v0.5.md`](./reports/public_bench_v0.5.md)。

---

## 0.5. LongMemEval 标准化长程记忆评测适配器（`longmem_bench.mjs`）

直接兼容官方 **LongMemEval-S** 数据集格式（`--dataset /path/to/longmemeval_s.json`），并内置 **60 题公开工程长程记忆测试集**（[`eval/fixtures/longmem_mini_60.json`](./fixtures/longmem_mini_60.json)：知识更新 / 硬约束偏好 / 跨会话综合 / 时序执行状态各 15 题），四臂对照 `Full-Context`、`Sliding-Window`、`Naive-Summary` 与 `Resido v0.5.0`：

```bash
# 离线确定性上下文保真与陈旧事实洁净度校验（零 API 成本）
npm run bench:longmem

# 真网多模型端到端评分（支持官方 LongMemEval-S 500 题）
RESIDO_EVAL_API_URL="https://<endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/longmem_bench.mjs --live --dataset eval/fixtures/longmem_mini_60.json
```

最新确定性实测报告：[`longmem_bench_v0.5.md`](./reports/longmem_bench_v0.5.md)。

---

## 1. 真实轨迹五臂离线对照评测（`replay_bench.mjs`）

只读解压本地真实 DSH 会话日志（`~/.dsh/sessions/*/*/session.v4.jsonl.zstd`），在同一批真实轨迹上严格对比五臂：
- `raw-full`：无治理全量累积基线
- `cadence-6`：固定每 6 轮换页基线
- `cl-v2-snr`：跨轮 SNR + 三类冷启 + 容量兜底
- `cl-v2-full`：叠加轮内已消费大工具结果批量瘦身 + Push 自动召回
- `cl-v2-iter6`：叠加超长单轮分段换页（Sub-Turn Compaction）

```bash
node eval/replay_bench.mjs --max-sessions 4 --sweep
```

报告输出至 `eval/reports/replay_report_<timestamp>.{md,json}`。归档实测报告：[`replay_report_2026-12-04T07-12-50.md`](./reports/replay_report_2026-12-04T07-12-50.md)。

---

## 2. 端到端三臂问答质量与约束遵守基准（`live_llm_eval.mjs`）

构造包含硬约束、精确参数事实、词法召回、零词面重叠语义标签召回与未结事项的工程基准（叠加高压护栏消融），对照 `raw-full`、`official-compaction`、`cl-v2-full` 三臂：

```bash
# 离线上下文信息与 Rubric 保真校验（预算对齐滚动摘要基线，零 API 成本）
npm run eval:offline
# 或：node eval/live_llm_eval.mjs --offline-oracle --suite extended

# 接入任意 OpenAI 兼容端点跑真实 LLM 评分（同模型实时生成通用滚动摘要并计入 Token 税）
RESIDO_EVAL_API_URL="https://<endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/live_llm_eval.mjs --live
```

归档真网实测报告：[`live_llm_eval_2026-12-04T15-06-59.md`](./reports/live_llm_eval_2026-12-04T15-06-59.md)。

---

## 3. 多阶段连续蒸馏抗漂移与多模型总成本账本基准（`e2e_drift_eval.mjs`）

初始 SQLite 记忆库**完全为空（零手工预填）**，支持 **3~15 阶段可配置**连续压缩/蒸馏与**多模型矩阵**（`--models m1,m2`），四臂公平对照 `raw-full`、`official-live-summary`、`cl-v2-full-rewrite` 与 `cl-v2-delta` 的累积漂移率（DR）、蒸馏 Token 税、净总省 Token、P50/P95 延迟与端到端问答通过率：

```bash
# 离线确定性 12 阶段基线（零 API 成本）
npm run eval:drift -- --stages 12

# 真网 12 阶段多模型矩阵实测
RESIDO_EVAL_API_URL="https://<endpoint>/v1" \
RESIDO_EVAL_API_KEY="<your-key>" \
  node eval/e2e_drift_eval.mjs --live --stages 12 --models deepseek-chat,gpt-4.1-mini
```

最新确定性 12 阶段报告：[`e2e_drift_12stage_v0.6.md`](./reports/e2e_drift_12stage_v0.6.md)。归档 3 阶段真网报告：[`e2e_drift_eval_2026-12-05T01-28-30.md`](./reports/e2e_drift_eval_2026-12-05T01-28-30.md)。

---

## 4. Claude Code 插件与 DSH 宿主契约验证器

```bash
# @resido/claude 6 项隔离往返验证（可选 --live-cli 实测本机 claude CLI）
npm run verify:claude
node scripts/verify-claude-plugin.mjs --live-cli

# DSH app.asar 10 组真实宿主契约校验（无 ASAR 时默认 SKIP，--strict 时失败退出 1）
npm run verify:dsh -- --strict
```
