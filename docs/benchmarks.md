# Resido Benchmarks & Reproduction

**English** | [简体中文](./benchmarks.zh-CN.md) · [Back to README](../README.md)

## Evidence Tiers

- **(A) Publicly reproducible**: `npm run bench:public` / `npm run bench:longmem` — zero-PII fixtures, deterministic offline replay, no API key required.
- **(B) Live LLM runs**: full reports are committed under `eval/reports/`; rerunning requires your own OpenAI-compatible endpoint, and results vary by model.
- **(C) Private-trace replay / local measurements**: based on the author's local production sessions — **not publicly reproducible**, provided for reference only.

---

## Empirical Benchmarks

> **Accounting Policy:** All net token savings below **deduct Resido's own distillation input and output tokens**, and the public benchmark additionally simulates **exact per-step Longest-Common-Prefix KV Cache billing** (cache reads vs. cold cache-write rebuilds) across DeepSeek-V3, Claude Sonnet 4, and GPT-4.1. Offline replay and live evaluation harnesses live in [`eval/`](../eval/) and are strictly decoupled from the runtime core.

### At a Glance (Measured, Including Distillation Overhead)

| Metric | Measured Result | Baseline / Reference |
|---|---:|---|
| **Net Token Savings** *(4 real long sessions, 4,995 steps)* **(C)** | **98.4%** | vs. Raw full context *(incl. distillation tokens)* |
| **50% Context-Wall Hits** **(C)** | **-89.2%** *(4,938 → 532)* | vs. Raw full context |
| **Constraint Canary Survival (CSR)** **(C)** | **100.0%** | vs. 51.2% fixed-cadence (`cadence=6`) |
| **Multi-Stage E2E QA & Drift** *(live `deepseek-v4-flash`)* **(B)** | **10/10 · 0.0% DR** | vs. 7/10 · 16.7% DR *(full-rewrite distillation)* |
| **Live 14-Q Prompt Cost & p50 Latency** **(B)** | **-76.7% tok · -20.7% p50** | Matching `raw-full` accuracy *(vs. 28.6% generic summary)* |
| **Plan-Continuity Rate (PCR)** *(real 763-tool, 12-`todo` session)* **(C)** | **100.0%** *(0 drops)* | vs. 19.6% v0.6 baseline *(4 plan drops)* |
| **1M-Window Fold Reduction & Low-Pressure FTR** *(5 real sessions)* **(C)** | **-35.4% folds · 0.0% LP-FTR** | vs. 17 low-pressure false triggers in v0.6 |
| **Public 8-Trace KV-Adjusted Cost** *(`npm run bench:public`)* **(A)** | **-36.2% tok · -19.1% DS-V3 / -17.4% GPT-4.1** | Incl. `+280 tok/step` Tool Schema Tax (`toolProfile: "core"`) · `74.7%` KV · `0/4` Re-read Miss · `100%` PCR/CSR/Recall@4 · Sonnet-4 `$8.042` (`-11.4%` vs official wall) |
| **LongMemEval Mini-60 Clean Accuracy** *(`npm run bench:longmem`)* **(A)** | **`oracle-meta` 100.0% (`0/15` stale · `-96.9%` tok) / `zero-meta` 95.0%** | vs. `75.0%` Full-Context & `1.7%` Extractive Summary *(15/15 stale exposure)* |
| **Hot-Path Overhead** *(SNR probe + 6-rule gate + push recall)* **(C)** | **~2.5 ms total** | Zero LLM calls on the hot path |

---

### 0. Public Reproducible Zero-PII Benchmarks (`npm run bench:public` & `npm run bench:longmem`) (A)

Anyone can reproduce these results locally in ~2 seconds with **zero local session data and zero API keys**:

**A. 8-Trace Engineering Suite — 5-Arm Exact KV-Cache Billing & 5-Module Ablation** (all Resido arms explicitly include **+280 tok/step** static Tool Schema Tax for default `toolProfile: "core"`; `official-50%-wall` & `cadence-6` use deterministic 450-tok extractive summaries; see [`public_bench_v0.5.md`](../eval/reports/public_bench_v0.5.md)):

| Arm / Ablation | Net Prompt Tok (Δ) | KV Hit | DeepSeek-V3 $ | Claude Sonnet 4 $ | GPT-4.1 $ | Wall Hits | PCR | CSR | Recall@4 | Re-read Miss |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `raw-full` *(no governance)* | 9,753.4k *(base)* | 87.4% | $0.955 | $7.529 | $6.915 | 30 | 100.0% | 100.0% | 100.0% | 0/4 |
| `official-50%-wall` | 8,716.1k *(-10.6%)* | 81.1% | $0.999 *(+4.6%)* | $9.076 *(+20.5%)* | $7.267 *(+5.1%)* | 17 | 100.0% | 70.8% | 20.0% | 0/4 |
| `cadence-6` | 7,704.3k *(-21.0%)* | 82.5% | $0.862 *(-9.8%)* | $7.665 *(+1.8%)* | $6.264 *(-9.4%)* | 21 | 100.0% | 83.3% | 20.0% | 0/4 |
| `resido-v0.6-legacy` | 5,672.2k *(-41.8%)* | 46.5% | $1.092 *(+14.3%)* | $13.142 *(+74.6%)* | $8.043 *(+16.3%)* | 17 | 78.9% | 100.0% | 100.0% | 1/4 |
| **`resido-v0.5` *(Full Engine, W17)*** | **6,224.1k (-36.2%)** | **74.7%** | **$0.773 (-19.1%)** | **$8.042 (-11.4% vs wall)** | **$5.714 (-17.4%)** | **13** | **100.0%** | **100.0%** | **100.0%** | **0/4** |
| `w/o Tier 0.5` *(ablation)* | 5,514.0k | 70.0% | — | $8.085 | — | 12 | **78.9%** | 100.0% | 100.0% | 0/4 |
| `w/o Semantic Pruner` *(FIFO)* | 5,283.7k | 66.6% | — | $8.395 | — | 12 | 100.0% | 100.0% | 100.0% | **1/4** |
| `w/o Elastic SNR & KV Gate` | 5,808.0k | 47.0% | — | **$13.347** | — | 17 | 100.0% | 100.0% | 100.0% | 1/4 |
| `w/o Pruner & Image Offload` | 6,359.1k | 73.7% | — | $8.512 | — | 13 | 100.0% | 100.0% | 100.0% | 0/4 |
| `w/o FTS5 Push Recall` | 5,515.2k | 70.0% | — | $8.086 | — | 12 | 100.0% | 100.0% | **20.0%** | 0/4 |

**B. LongMemEval-Compatible 60-Question Memory Suite** (`--offline-oracle` reports both `oracle-meta` structured-distiller upper bound & `zero-meta` pure regex honest floor; `naive-summary` uses a deterministic extractive summary; [`longmem_bench_v0.5.md`](../eval/reports/longmem_bench_v0.5.md)):

| Arm | Answer Recall | Stale-Fact Exposure (Update Qs) | Clean Accuracy (`Answer ∧ ¬Stale`) | Avg Prompt Tok | Total Prompt Tok (Δ) |
|---|---:|---:|---:|---:|---:|
| `full-context` | 100.0% | 100.0% *(15/15)* | 75.0% | 4,825 | 289.5k *(base)* |
| `sliding-window` *(last 4 turns)* | 0.0% | 0.0% | 0.0% | 1,268 | 76.1k *(-73.7%)* |
| `naive-summary` *(extractive)* | 26.7% | 100.0% *(15/15)* | 1.7% | 90 | 5.4k *(-98.1%)* |
| **`resido` (`oracle-meta`, Schema v13)** | **100.0%** | **0.0% (0/15)** | **100.0%** | **149** | **8.9k (-96.9%)** |
| **`resido` (`zero-meta`, Schema v13)** | **95.0%** | **0.0% (0/15)** | **95.0%** | **146** | **8.8k (-97.0%)** |

### 1. Five-Arm Real-Trace Replay (4 Production Long Sessions · 118 Turns · 4,995 Steps) (C) — private traces, not publicly reproducible

Read-only replay of four real engineering sessions (`128,000 tok` window baseline; see [`replay_report_2026-12-04T07-12-50.md`](../eval/reports/replay_report_2026-12-04T07-12-50.md)):

| Arm | Cumulative Net Tokens *(incl. distill)* | Net Savings vs. Raw | 50% Wall Hits | Premature Folds | Constraint Survival (CSR) |
|---|---:|---:|---:|---:|---:|
| `raw-full` *(no governance)* | 13,414,294,306 | 0.0% | 4,938 | 0 | 100.0% |
| `cadence-6` *(every 6 turns)* | 3,978,793,935 | 70.3% | 4,854 | 0 | 51.2% |
| `resido-snr` *(cross-turn SNR only)* | 1,462,874,150 | 89.1% | 4,312 | 0 | 100.0% |
| `resido-pruner` *(+ intra-turn pruner)* | 1,088,723,799 | 91.9% | 4,172 | 0 | 100.0% |
| **`resido-full` *(+ sub-turn compaction)*** | **220,697,814** | **98.4%** | **532 (-89.2%)** | **0** | **100.0%** |

- **Push Auto-Recall**: `Recall@4 = 91.7%` *(44/48)*, False Positive Rate `FPR = 0.0%` *(0/28)*.
- **Peak Single-Turn Flattening**: Worst-case session peak dropped from `867,733 tok` (cross-turn + pruner) to `110,775 tok` (`-87.2%`).

### 2. Live E2E Multi-Stage Distillation & Drift (`deepseek-v4-flash`, Zero Pre-Seeded Memory) (B)

3 consecutive live compression/distillation stages → 6 early-stage canary drift checks (`DR`) → 10 E2E QA & constraint compliance tests (see [`e2e_drift_eval_2026-12-05T01-28-30.md`](../eval/reports/e2e_drift_eval_2026-12-05T01-28-30.md)):

| Arm | E2E Pass | Rubric | Cumulative Drift (DR) | QA Prompt Tokens | Distill Tokens | **Net Total Savings** | Cumulative Distill Time |
|---|---:|---:|---:|---:|---:|---:|---:|
| `raw-full` | 9/10 *(90.0%)* | 90.0% | 0.0% | 90,964 | 0 | 0.0% | 0 ms |
| `official-live-summary` *(same model)* | 9/10 *(90.0%)* | 90.0% | 0.0% | 6,344 | 4,676 | 86.1% | 6,729 ms |
| `resido-full-rewrite` *(legacy full rewrite)* | 7/10 *(70.0%)* | 87.3% | 16.7% | 7,064 | 7,823 | 81.0% | 15,242 ms |
| **`resido-delta` *(incremental M1..Mn)*** | **10/10 (100.0%)** | **100.0%** | **0.0%** | **6,820** | **5,749** | **83.8%** | **8,972 ms** |

### 3. Live 14-Question QA & Stress Guardrail Ablations (`deepseek-v4-flash`, 42 Live Calls) (B)

See [`live_llm_eval_2026-12-04T15-06-59.md`](../eval/reports/live_llm_eval_2026-12-04T15-06-59.md):

| Arm | Auto Pass Rate | Mean Rubric | Mean Prompt Tokens | Token Savings | p50 Latency |
|---|---:|---:|---:|---:|---:|
| `raw-full` | 12/14 *(85.7%)* | 91.1% | 12,606 | 0.0% | 3,289 ms |
| `official-compaction` *(generic summary)* | 4/14 *(28.6%)* | 33.3% | 2,722 | 78.4% | 3,222 ms |
| **`resido`** | **12/14 *(85.7%)*** | **91.1%** | **2,942** | **76.7%** | **2,607 ms (-20.7%)** |

**High-pressure guardrail ablations:**
- **Day-0 60×3 KB tool flood** *(8k-char distill budget)*: Head-tail anchoring preserved **3/3 (100%)** opening constraints vs. **0/3 (0%)** for tail-only truncation.
- **Zero-touch protection under extreme 140-token cap** (`user_locked = 0`): Tier 0b auto-protection preserved **2/2 (100%)** vs. **0/2 (0%)** without protection.
- **Workspace isolation (`project_key`)**: **100.0%** same-project inheritance, **0.0%** cross-project leakage.

### 4. Production Latency & Footprint (Node 24 + `node:sqlite`) (C)

| Component | Measured Latency / Size |
|---|---|
| `measureSpanSnr` (Foldable-span SNR probe) | **0.35 ms** *(zero LLM)* |
| `gate` (6-criterion constitutional guard) | **0.68–0.94 ms avg · 1 ms p95** *(3.60 ms under 1.5 MB stress)* |
| `recall` (3-channel Push auto-recall) | **1.03–2.01 ms** *(zero LLM)* |
| Production `sub-turn` Delta distillation | **7.8 s avg** *(down from 17.8 s / **-56%**, zero failures)* |
| Single-file SQLite cold start | **4 KB · 27.5 ms** *(replaced 15,764 fragmented files / 209.5 MB)* |
| Zero-copy Zstd frame rollback *(75.54 MB live log copy)* | **0 B copy on fold · `23.2 ms` rollback · `303.2 KB` tail (`-99.61%`, byte-identical restore)** |
| Local automated verification | **G1–G9 gates (incl. zero-`any` `.d.ts`) · 58/58 regression suites · 4/4 isolated tarball installs · `verify:dsh` (10/10) · `verify:claude` (7/7) passing** |

---

## Reproduce Locally

### Prerequisites

- **Node.js ≥ 24.0.0** (uses built-in `node:sqlite` with WAL + FTS5; zero external npm dependencies required).

```text
resido/
├── .github/                  # CI workflow + issue/PR templates
├── pnpm-workspace.yaml       # 4-package pnpm monorepo (packages/*)
├── dsh-market.json           # Format-1 DSH Plugin Market index
├── README.md / README.zh-CN.md
├── CHANGELOG.md / CHANGELOG.zh-CN.md
├── CONTRIBUTING.md / CONTRIBUTING.zh-CN.md
├── SECURITY.md / CODE_OF_CONDUCT.md
├── docs/
│   ├── architecture.md / architecture.zh-CN.md
│   ├── benchmarks.md / benchmarks.zh-CN.md
│   ├── design.md / design.zh-CN.md
│   ├── dsh-guide.md / dsh-guide.zh-CN.md
│   ├── demo-0.5.1.md / demo-0.5.1.zh-CN.md
│   ├── assets/               # 30-second demo MP4, EN/ZH covers, redacted stills, SRTs
│   ├── dev/                  # Historical engineering log archive
│   └── paper/                # Full technical paper v0.8 (EN + ZH)
├── packages/
│   ├── core/                 # @resido/core   — host-agnostic Node 24 + SQLite (Schema v12) kernel (16 subpaths)
│   ├── mcp/                  # @resido/mcp    — zero-dep Stdio MCP Server (8 tools, 3 resources, 2 prompts)
│   ├── dsh/                  # @resido/dsh    — DSH plugin (4-view 5-language UI, 7 tools, 43 DSH suites)
│   └── claude/               # @resido/claude — native Claude Code plugin (5 hooks, MCP, 5-level DB discovery)
├── eval/                     # Decoupled replay, live QA, and multi-stage drift benchmarks + reports
└── scripts/                  # check-all.mjs, run-tests.mjs, verify-dsh-contracts.mjs, verify-claude-plugin.mjs, verify-tarballs.mjs
```

### Run Verification & Benchmarks Locally

```bash
git clone https://github.com/ziyingzhishang/resido.git
cd resido
pnpm install --offline

# 1. Syntax check all JS/MJS files + verify 5-language client.js bundle sync + Markdown links
npm run check

# 2. Run all 51 regression test suites (1 Claude + 6 core + 43 DSH + 1 MCP)
npm test

# 3. Run public zero-PII 8-trace KV-billing & ablation benchmark + LongMemEval 60-Q benchmark
npm run bench:public
npm run bench:longmem

# 4. Pack all 4 @resido/* tarballs & verify isolated /tmp consumer install + runtime
npm run pack:verify

# 5. Run the Claude Code plugin verifier, offline QA rubric oracle & 12-stage drift eval (zero API cost)
npm run verify:claude
npm run eval:offline
npm run eval:drift -- --stages 12 --no-report
```

Live multi-stage drift benchmark against any OpenAI-compatible endpoint:

```bash
RESIDO_EVAL_API_URL="https://<your-endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-api-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/e2e_drift_eval.mjs --live
```
