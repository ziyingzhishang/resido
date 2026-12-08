# Resido（留度）独立离线评测套件（`eval/`）

本目录与 `@resido/core`、`@resido/dsh` 核心运行时及工作台 UI **完全解耦**，仅作离线轨迹回放、端到端问答质量与连续蒸馏漂移评测使用。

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

报告输出至 `eval/reports/replay_report_<timestamp>.{md,json}`。

## 2. 端到端三臂问答质量与约束遵守基准（`live_llm_eval.mjs`）

构造包含硬约束、精确参数事实、词法召回、零词面重叠语义标签召回与未结事项的工程基准，对照 `raw-full`、`official-compaction`、`cl-v2-full` 三臂：

```bash
# 离线上下文信息与 Rubric 保真校验（零 API 成本）
node eval/live_llm_eval.mjs --offline-oracle

# 接入任意 OpenAI 兼容端点跑真实 LLM 回答质量打分（兼容 CL_EVAL_* 旧变量名）
RESIDO_EVAL_API_URL="https://<endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/live_llm_eval.mjs --live
```

报告输出至 `eval/reports/live_llm_eval_<timestamp>.{md,json}`。

## 3. 端到端多阶段连续蒸馏抗漂移基准（`e2e_drift_eval.mjs`）

零预填 SQLite 记忆库，连续 3 阶段真实调用同一模型对比全量重写与 Delta 增量蒸馏的累积漂移率（DR）与净总成本：

```bash
node eval/e2e_drift_eval.mjs --offline-mock

RESIDO_EVAL_API_URL="https://<endpoint>/v1" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-v4-flash" \
  node eval/e2e_drift_eval.mjs --live
```
