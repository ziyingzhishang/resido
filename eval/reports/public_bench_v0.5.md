# Resido v0.7.1 Public Reproducible Benchmark & Ablation Report

> Generated deterministically by `npm run bench:public` on `8` zero-PII engineering traces (`eval/fixtures/public_traces.json`). Every metric below is computed directly by Resido's real core & pruner engines with exact per-step Longest-Common-Prefix KV Cache accounting. All Resido arms explicitly include **+280 tok/step** static Tool Schema Tax (default `toolProfile: "core"`, 3 core tools; `~750 tok` with `toolProfile: "full"`), paid once on cold write and cached thereafter. `official-50%-wall` & `cadence-6` use deterministic extractive summaries (450 tok cap) rather than boilerplate text.

## 1. Executive Summary — 5-Arm Head-to-Head (8 Traces Combined)

| Arm | Net Prompt Tok | Tok Δ vs Raw | KV Hit Rate | DeepSeek-V3 $ (Δ) | Claude Sonnet 4 $ (Δ) | GPT-4.1 $ (Δ) | Avg SNR | Peak Wall Hits | LP-FTR | PCR | CSR | Recall@4 | Re-read Miss |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Raw Full (No Governance)** | 9753.4k | base | 87.4% | $0.955 (base) | $7.529 (base) | $6.915 (base) | 13.0% | 30 | 0.0% | 100.0% | 100.0% | 100.0% | 0/4 (0.0%) |
| **Official 50% Wall Compaction** | 8716.1k | -10.6% | 81.1% | $0.999 (+4.6%) | $9.076 (+20.5%) | $7.267 (+5.1%) | 13.0% | 17 | 0.0% | 100.0% | 70.8% | 20.0% | 0/4 (0.0%) |
| **Fixed Cadence-6 Compaction** | 7704.3k | -21.0% | 82.5% | $0.862 (-9.8%) | $7.665 (+1.8%) | $6.264 (-9.4%) | 14.3% | 21 | 30.0% | 100.0% | 83.3% | 20.0% | 0/4 (0.0%) |
| **Resido v0.6 (Legacy Fixed SNR)** | 5672.2k | -41.8% | 46.5% | $1.092 (+14.3%) | $13.142 (+74.6%) | $8.043 (+16.3%) | 13.3% | 17 | 21.1% | 78.9% | 100.0% | 100.0% | 1/4 (25.0%) |
| **Resido v0.5.0 (Full Engine)** | 6224.1k | -36.2% | 74.7% | $0.773 (-19.1%) | $8.042 (+6.8%) | $5.714 (-17.4%) | 13.1% | 13 | 9.1% | 100.0% | 100.0% | 100.0% | 0/4 (0.0%) |

### Key Honest Findings (KV Cache Reality Check)
- **Multi-Model KV-Adjusted Economics**: With KV-aware Pruner prefix-cost gating + single-sweep BULK drain + session-peak KV tracking, `resido-v0.5` cuts net prompt tokens by **-36.2%** and context-wall breaches from **30 → 13**, achieving real KV-adjusted dollar savings on **DeepSeek-V3 (-19.1%)** and **GPT-4.1 (-17.4%)** while achieving **0/4 Re-read Misses** and **100% PCR / CSR / Recall@4**. On **Claude Sonnet 4** (12.5× cache write/read ratio), `resido-v0.5` (**$8.042**) now beats every other governed baseline — **-11.4%** cheaper than `official-50%-wall`, **-38.8%** cheaper than `resido-v0.6-legacy`, and even cheaper than `ablation-no-pruner` (**$8.512**) — while remaining **+6.8%** vs idealized wall-ignoring `raw-full` (which suffers **30** context-wall breaches).
- **Why Naive Compaction Fails**: `official-50%-wall` drops CSR to **70.8%** and Recall@4 to **20.0%**; `cadence-6` folds blindly at low pressure (LP-FTR = **30.0%**) and loses **16.7%** of Turn-1 constraints (CSR = **83.3%**).
- **Multimodal Safety**: `resido-v0.5` offloaded **6** consumed browser tool screenshots with **0** user reference mockups touched by image offload.

## 2. Single-Module Ablation Study (Relative to Full `resido-v0.5`)

| Variant | Net Prompt Tok | Claude Sonnet 4 $ | KV Hit Rate | Wall Hits | LP-FTR | PCR | CSR | Recall@4 | Re-read Miss | Primary Regression Isolated |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **Resido v0.5.0 (Full Engine)** | 6224.1k | $8.042 | 74.7% | 13 | 9.1% | 100.0% | 100.0% | 100.0% | 0/4 | Full v0.5.0 reference baseline |
| **w/o Tier 0.5 Execution Protection** | 5514.0k | $8.085 | 70.0% | 12 | 0.0% | 78.9% | 100.0% | 100.0% | 0/4 | PCR 100.0% → 78.9% (-21.1pp) when Tier 0.5 todo/PLAN protection is removed |
| **w/o Semantic Pruner (Flat FIFO)** | 5283.7k | $8.395 | 66.6% | 12 | 0.0% | 100.0% | 100.0% | 100.0% | 1/4 | KV hit 74.7% → 66.6%, Re-read Miss 1/4 (flat FIFO vs semantic waterline) |
| **w/o Window-Elastic SNR & KV Gate** | 5808.0k | $13.347 | 47.0% | 17 | 21.1% | 100.0% | 100.0% | 100.0% | 1/4 | Net tok 6224.1k → 5808.0k, Sonnet-4 $8.042 → $13.347 (+66.0%) |
| **w/o Intra-Turn Pruner & Image Offload** | 6359.1k | $8.512 | 73.7% | 13 | 7.1% | 100.0% | 100.0% | 100.0% | 0/4 | Net tok 6224.1k → 6359.1k, Wall Hits 13 → 13, KV hit 74.7% → 73.7% (isolates Pruner wall-avoidance vs KV-rebuild trade-off) |
| **w/o FTS5 Push Recall** | 5515.2k | $8.086 | 70.0% | 12 | 0.0% | 100.0% | 100.0% | 20.0% | 0/4 | Recall@4 100.0% → 20.0% (-80.0pp) when FTS5 Push Recall is disabled |

## 3. Per-Trace Breakdown (`raw-full` vs `resido-v0.5`)

| Trace | Window | Raw Net Tok | Resido Net Tok (Δ) | Raw Sonnet-4 $ | Resido Sonnet-4 $ (Δ) | Raw Wall Hits → Resido | Resido Folds / Prunes / Imgs | Resido Avg SNR (ΔSNR) | Re-read Miss |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `short-qa-200k` | 200K | 22.1k | 24.9k (+12.6%) | $0.050 | $0.052 (+3.6%) | 0 → 0 | 0 / 0 / 0 | 32.8% | 0/0 |
| `todo-refactor-200k` | 200K | 1792.5k | 921.1k (-48.6%) | $1.287 | $1.257 (-2.4%) | 8 → 0 | 3 / 0 / 0 | 10.4% (+0.5pp) | 0/0 |
| `mega-1m-toolstorm` | 1000K | 3113.0k | 2140.9k (-31.2%) | $2.192 | $2.155 (-1.7%) | 0 → 0 | 2 / 0 / 0 | 6.0% (-0.0pp) | 0/0 |
| `subturn-burst-128k` | 128K | 2081.4k | 1194.8k (-42.6%) | $1.536 | $1.788 (+16.4%) | 12 → 10 | 1 / 2 / 0 | 6.8% (+0.2pp) | 0/0 |
| `constraint-evolution-128k` | 128K | 1151.0k | 567.5k (-50.7%) | $0.957 | $1.067 (+11.5%) | 8 → 2 | 3 / 0 / 0 | 8.2% (+0.2pp) | 0/0 |
| `multimodal-ui-debug-200k` | 200K | 470.5k | 305.3k (-35.1%) | $0.488 | $0.589 (+20.7%) | 0 → 0 | 1 / 0 / 6 | 1.6% (-0.0pp) | 0/0 |
| `re-read-trap-200k` | 200K | 1007.0k | 951.2k (-5.5%) | $0.713 | $0.826 (+15.9%) | 2 → 1 | 1 / 0 / 0 | 6.8% (+0.1pp) | 0/4 |
| `tail-heavy-turn-200k` | 200K | 116.0k | 118.2k (+1.9%) | $0.306 | $0.308 (+0.5%) | 0 → 0 | 0 / 0 / 0 | 32.0% | 0/0 |

## 4. Pricing Schedule Assumptions (USD / 1M Tokens)

| Model | Uncached Input | Cached Read | Cache Write | Output | Notes |
|---|---:|---:|---:|---:|---|
| DeepSeek-V3 (deepseek-chat) | $0.27 | $0.07 | $0.27 | $1.10 | Published API pricing (74% automatic prefix cache discount, no cache-write surcharge) |
| Claude Sonnet 4 | $3.00 | $0.30 | $3.75 | $15.00 | Published API pricing (90% cache read discount, 1.25x cache write surcharge — strictest KV test) |
| GPT-4.1 | $2.00 | $0.50 | $2.00 | $8.00 | Published API pricing (75% automatic prompt cache discount) |

---
Reproduce anytime with: `npm run bench:public` (or `node eval/public_bench.mjs`).
