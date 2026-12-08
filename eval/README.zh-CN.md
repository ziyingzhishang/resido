# Resido 独立离线与真网评测套件（`eval/`）

[English](./README.md) | **简体中文** · [返回中文 README](../README.zh-CN.md) · [架构导读](../docs/architecture.zh-CN.md)

本目录与 `@resido/core`、`@resido/mcp`、`@resido/dsh` 核心运行时及工作台 UI **完全解耦**，用于可复现的离线真实轨迹回放、端到端问答质量评估与多阶段连续蒸馏抗漂移评测。

> **诚实口径声明**：本套件输出的所有净 Token 节省率均**严格扣除 Resido 自身蒸馏消耗的输入与输出 Token**。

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
# 离线上下文信息与 Rubric 保真校验（零 API 成本）
node eval/live_llm_eval.mjs --offline-oracle

# 接入任意 OpenAI 兼容端点跑真实 LLM 回答质量打分（同时兼容旧 CL_EVAL_* 变量名）
RESIDO_EVAL_API_URL="https://<endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/live_llm_eval.mjs --live
```

归档真网实测报告：[`live_llm_eval_2026-12-04T15-06-59.md`](./reports/live_llm_eval_2026-12-04T15-06-59.md)。

---

## 3. 多阶段连续蒸馏抗漂移与总成本账本基准（`e2e_drift_eval.mjs`）

初始 SQLite 记忆库**完全为空（零手工预填）**，连续 3 个高噪声工程阶段真实调用同一模型，四臂公平对照 `raw-full`、`official-live-summary`、`cl-v2-full-rewrite` 与 `cl-v2-delta` 的累积漂移率（DR）、净总省 Token 与 10 题端到端问答通过率：

```bash
# 离线 mock 冒烟运行
node eval/e2e_drift_eval.mjs --offline-mock

# 真网连续 3 阶段实测
RESIDO_EVAL_API_URL="https://<endpoint>/v1" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-v4-flash" \
  node eval/e2e_drift_eval.mjs --live
```

归档真网实测报告：[`e2e_drift_eval_2026-12-05T01-28-30.md`](./reports/e2e_drift_eval_2026-12-05T01-28-30.md)。
