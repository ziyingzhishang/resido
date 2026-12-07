# ContextLedger 独立离线评测与运维工具（`contextledger-eval/`）

本目录与 `@local/contextledger` 核心插件及工作台 UI **完全解耦**，仅作离线效果验证、端到端质量评测与数据运维使用。

## 1. 真实轨迹五臂离线对照评测（`replay_bench.mjs`）

只读解压本地真实 DSH 会话日志（`~/.dsh/sessions/*/*/session.v4.jsonl.zstd`），在同一批真实轨迹上严格对比五臂：
- `raw-full`：无治理全量累积基线
- `cadence-6`：旧版固定每 6 轮换页基线
- `cl-v2-snr`：跨轮 SNR + 三类冷启 + 容量兜底
- `cl-v2-full`（Iter 4）：叠加轮内已消费大工具结果批量瘦身 + Push 自动召回
- `cl-v2-iter6`（Iter 6）：叠加超长单轮分段换页（Sub-Turn Compaction）

```bash
node \
  contextledger-eval/replay_bench.mjs --max-sessions 4 --sweep
```

报告输出至 `contextledger-eval/reports/replay_report_<timestamp>.{md,json}`。

## 2. 端到端三臂问答质量与约束遵守基准（`live_llm_eval.mjs`）

构造包含硬约束、精确参数事实、词法召回、零词面重叠语义标签召回与未结事项的 8 题工程基准，对照 `raw-full`、`official-compaction`、`cl-v2-full` 三臂：

```bash
# 离线上下文信息与 Rubric 保真校验（零 API 成本）
node \
  contextledger-eval/live_llm_eval.mjs --offline-oracle

# 接入任意 OpenAI 兼容端点跑真实 LLM 回答质量打分
CL_EVAL_API_URL="https://<endpoint>/v1/chat/completions" \
CL_EVAL_API_KEY="<your-key>" \
CL_EVAL_MODEL="deepseek-chat" \
  node \
  contextledger-eval/live_llm_eval.mjs --live
```

报告输出至 `contextledger-eval/reports/live_llm_eval_<timestamp>.{md,json}`。

## 3. 旧版 v1 碎片安全归档清理（`cleanup_v1_legacy.mjs`）

缺省只读 `--dry-run` 巡检；仅在显式传 `--apply` 时先打 `.tar.gz` 备份再移除旧版 v1 碎片，严格保护 `ledger.db*` 及全部 v2 配置文件。

```bash
node \
  contextledger-eval/cleanup_v1_legacy.mjs [--apply]
```
