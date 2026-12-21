# Resido v0.5.0 LongMemEval Standardized Long-Memory Benchmark Report

> Mode: `offline-oracle` · Dataset: `eval/fixtures/longmem_mini_60.json` (60 questions across 4 categories). Compatible with official LongMemEval-S (`--dataset /path/to/longmemeval_s.json`).

## 1. Overall 4-Arm Comparison

| Arm | Answer Recall | Stale-Fact Exposure (Update Qs) | Clean Accuracy (Answer ∧ ¬Stale) | Avg Prompt Tok | Total Prompt Tok (Δ vs Full) | Est. DeepSeek-V3 $ | Est. Sonnet-4 $ |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Full-Context (Raw Haystack)** | 100.0% | 100.0% (15/15) | **75.0%** | 4,825 | 289.5k (base) | $0.086 | $0.977 |
| **Sliding-Window (Last 4 Turns)** | 0.0% | 0.0% (0/15) | **0.0%** | 1,268 | 76.1k (-73.7%) | $0.029 | $0.336 |
| **Naive Summary (Prose + Tail)** | 0.0% | 0.0% (0/15) | **0.0%** | 106 | 6.4k (-97.8%) | $0.010 | $0.127 |
| **Resido v0.5.0 (SQLite + Tier 0/0.5 + FTS5)** | 100.0% | 0.0% (0/15) | **100.0%** | 118 | 7.1k (-97.5%) | $0.010 | $0.129 |

## 2. Per-Category Breakdown (Clean Accuracy: Answer Present ∧ Zero Stale Pollution)

| Category | Questions | Full-Context | Sliding-Window | Naive-Summary | **Resido v0.5.0** |
|---|---:|---:|---:|---:|---:|
| `knowledge-update` | 15 | 0.0% (0/15) | 0.0% (0/15) | 0.0% (0/15) | **100.0% (15/15)** |
| `single-session-preference` | 15 | 100.0% (15/15) | 0.0% (0/15) | 0.0% (0/15) | **100.0% (15/15)** |
| `multi-session` | 15 | 100.0% (15/15) | 0.0% (0/15) | 0.0% (0/15) | **100.0% (15/15)** |
| `temporal-reasoning` | 15 | 100.0% (15/15) | 0.0% (0/15) | 0.0% (0/15) | **100.0% (15/15)** |

## 3. Why Resido Beats Even Full-Context on Knowledge Updates
- **Prompt Reduction**: Resido reduces prompt token footprint by **-97.5%** vs `Full-Context` (289.5k → 7.1k tok) while keeping **100.0%** answer evidence coverage.
- **Stale-Fact Hygiene**: On `knowledge-update` questions, `Full-Context` retains both the obsolete and updated values in the prompt (100.0% stale exposure), creating hallucination/drift risk; Resido's `supersedeMemory()` lineage archives the superseded value out of the active working set (**0.0%** stale exposure).
- **Honest Scope Caveat**: `--offline-oracle` verifies deterministic context-assembly fidelity and stale-fact hygiene without LLM variance. For end-to-end generative grading across models (DeepSeek-V3 / Claude Sonnet 4 / GPT-4.1) or official LongMemEval-S (500 Qs), run with `--live --dataset <path>`.

---
Reproduce anytime with: `npm run bench:longmem`.
