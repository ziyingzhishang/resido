# Resido Evaluation Suite (`eval/`)

**English** | [简体中文](./README.zh-CN.md) · [Back to README](../README.md) · [Architecture](../docs/architecture.md)

This directory is **strictly decoupled** from `@resido/core`, `@resido/mcp`, and `@resido/dsh` production runtimes. It provides reproducible offline real-trace replays, live LLM QA benchmarks, and multi-stage continuous distillation drift evaluations.

> **Honest Accounting Policy:** All net token savings reported by this suite explicitly **deduct Resido's own distillation input and output tokens**.

---

## 1. Five-Arm Real-Trace Replay (`replay_bench.mjs`)

Reads local DeepSeek Harness session logs (`~/.dsh/sessions/*/*/session.v4.jsonl.zstd`, strictly read-only) and compares five governance arms on identical real transcripts:

- `raw-full`: Ungoverned full-context baseline
- `cadence-6`: Fixed every-6-turn paging baseline
- `cl-v2-snr`: Cross-turn Foldable-Span SNR + 3-regime cold-start + capacity ceiling
- `cl-v2-full`: Adds intra-turn consumed tool-result pruning + Push auto-recall
- `cl-v2-iter6`: Adds runaway single-turn segmented compaction (Sub-Turn Compaction)

```bash
node eval/replay_bench.mjs --max-sessions 4 --sweep
```

Reports are written to `eval/reports/replay_report_<timestamp>.{md,json}`. Curated baseline: [`replay_report_2026-12-04T07-12-50.md`](./reports/replay_report_2026-12-04T07-12-50.md).

---

## 2. Three-Arm End-to-End QA & Constraint Compliance Benchmark (`live_llm_eval.mjs`)

Evaluates `raw-full`, `official-compaction`, and `cl-v2-full` on engineering tasks testing hard constraints, exact constants, lexical recall, zero-lexical-overlap semantic tag recall, and open workitems, plus high-pressure guardrail ablations:

```bash
# Zero-API offline rubric & information-retention oracle
node eval/live_llm_eval.mjs --offline-oracle

# Live scoring against any OpenAI-compatible endpoint (also accepts legacy CL_EVAL_* vars)
RESIDO_EVAL_API_URL="https://<endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/live_llm_eval.mjs --live
```

Curated live report: [`live_llm_eval_2026-12-04T15-06-59.md`](./reports/live_llm_eval_2026-12-04T15-06-59.md).

---

## 3. Multi-Stage Continuous Distillation Drift Benchmark (`e2e_drift_eval.mjs`)

Starts from a **completely empty SQLite database** (zero pre-seeded memories), runs 3 consecutive live compression/distillation stages on the same model, and measures compounding drift rate (`DR`), net total token savings, and final 10-question E2E QA accuracy across 4 arms (`raw-full`, `official-live-summary`, `cl-v2-full-rewrite`, `cl-v2-delta`):

```bash
# Offline mock smoke run
node eval/e2e_drift_eval.mjs --offline-mock

# Live multi-stage drift benchmark
RESIDO_EVAL_API_URL="https://<endpoint>/v1" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-v4-flash" \
  node eval/e2e_drift_eval.mjs --live
```

Curated live report: [`e2e_drift_eval_2026-12-05T01-28-30.md`](./reports/e2e_drift_eval_2026-12-05T01-28-30.md).
