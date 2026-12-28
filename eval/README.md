# Resido Evaluation Suite (`eval/`)

**English** | [简体中文](./README.zh-CN.md) · [Back to README](../README.md) · [Architecture](../docs/architecture.md)

This directory is **strictly decoupled** from `@resido/core`, `@resido/mcp`, and `@resido/dsh` production runtimes. It provides reproducible offline real-trace replays, live LLM QA benchmarks, and multi-stage continuous distillation drift evaluations.

> **Honest Accounting Policy:** All net token savings reported by this suite explicitly **deduct Resido's own distillation input and output tokens**, and `public_bench.mjs` additionally simulates **exact per-step Longest-Common-Prefix KV Cache billing** (cache reads vs cold cache-write rebuilds) across DeepSeek-V3, Claude Sonnet 4, and GPT-4.1.

---

## 0. Public Reproducible Benchmark & Ablation Suite (`public_bench.mjs`) — Zero Local Data Required

Runs 100% deterministically on **8 committed zero-PII engineering traces** ([`eval/fixtures/public_traces.json`](./fixtures/public_traces.json)) directly through Resido's real `@resido/core` and `@resido/dsh` pruner engines:

- **5 main arms**: `raw-full`, `official-50%-wall`, `cadence-6`, `resido-v0.6-legacy`, `resido-v0.5`
- **5 single-module ablations**: `w/o Tier 0.5`, `w/o Semantic Pruner`, `w/o Window-Elastic SNR & KV Gate`, `w/o Intra-Turn Pruner & Image Offload`, `w/o FTS5 Push Recall`
- **Metrics**: Net Prompt Tokens, Exact KV Cache Hit Rate, KV-Adjusted USD Cost (DeepSeek-V3 / Claude Sonnet 4 / GPT-4.1), Wall Hits, LP-FTR, PCR, CSR, Recall@4, and Re-read Miss Rate.

```bash
npm run bench:public
# or: node eval/public_bench.mjs
```

Latest deterministic report: [`public_bench_v0.5.md`](./reports/public_bench_v0.5.md).

---

## 0.5. LongMemEval-Compatible Standardized Long-Memory Benchmark (`longmem_bench.mjs`)

Compatible with official **LongMemEval-S** JSON datasets (`--dataset /path/to/longmemeval_s.json`) and ships with a **60-question zero-PII engineering suite** ([`eval/fixtures/longmem_mini_60.json`](./fixtures/longmem_mini_60.json): 15 `knowledge-update`, 15 `single-session-preference`, 15 `multi-session`, 15 `temporal-reasoning`) comparing `Full-Context`, `Sliding-Window`, `Naive-Summary`, and `Resido v0.5.0`:

```bash
# Deterministic offline oracle (zero API cost)
npm run bench:longmem

# Live multi-model scoring against any OpenAI-compatible endpoint (or official LongMemEval-S)
RESIDO_EVAL_API_URL="https://<endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/longmem_bench.mjs --live --dataset eval/fixtures/longmem_mini_60.json
```

Latest deterministic report: [`longmem_bench_v0.5.md`](./reports/longmem_bench_v0.5.md).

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
# Zero-API offline rubric & information-retention oracle (budget-matched rolling compaction baseline)
npm run eval:offline
# or: node eval/live_llm_eval.mjs --offline-oracle --suite extended

# Live scoring against any OpenAI-compatible endpoint (same-model rolling summary baseline + token tax)
RESIDO_EVAL_API_URL="https://<endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/live_llm_eval.mjs --live
```

Curated live report: [`live_llm_eval_2026-12-04T15-06-59.md`](./reports/live_llm_eval_2026-12-04T15-06-59.md).

---

## 3. Multi-Stage Continuous Distillation Drift Benchmark (`e2e_drift_eval.mjs`)

Starts from a **completely empty SQLite database** (zero pre-seeded memories), runs **3–15 configurable** consecutive compression/distillation stages across **one or more models** (`--models m1,m2`), and measures compounding drift rate (`DR`), distillation token tax, net total token savings, P50/P95 latency, and E2E QA accuracy across 4 arms (`raw-full`, `official-live-summary`, `cl-v2-full-rewrite`, `cl-v2-delta`):

```bash
# Offline deterministic 12-stage baseline (zero API cost)
npm run eval:drift -- --stages 12

# Live 12-stage multi-model matrix
RESIDO_EVAL_API_URL="https://<endpoint>/v1" \
RESIDO_EVAL_API_KEY="<your-key>" \
  node eval/e2e_drift_eval.mjs --live --stages 12 --models deepseek-chat,gpt-4.1-mini
```

Latest deterministic 12-stage report: [`e2e_drift_12stage_v0.6.md`](./reports/e2e_drift_12stage_v0.6.md). Curated 3-stage live report: [`e2e_drift_eval_2026-12-05T01-28-30.md`](./reports/e2e_drift_eval_2026-12-05T01-28-30.md).

---

## 4. Claude Code Plugin & DSH Contract Verifiers

```bash
# Claude Code @resido/claude 6-check isolated roundtrip (+ optional --live-cli probe)
npm run verify:claude
node scripts/verify-claude-plugin.mjs --live-cli

# DSH host app.asar 10-group contract verifier (skips cleanly if ASAR absent unless --strict)
npm run verify:dsh -- --strict
```
