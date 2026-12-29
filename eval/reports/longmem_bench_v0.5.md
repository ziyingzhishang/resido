# Resido v0.5.x LongMemEval Standardized Long-Memory Benchmark Report

> Mode: `offline-oracle, oracle-meta+zero-meta` · Dataset: `eval/fixtures/longmem_mini_60.json` (60 questions across 4 categories). Compatible with official LongMemEval-S (`--dataset /path/to/longmemeval_s.json`).

## 1. Overall 4-Arm Comparison (`oracle-meta`: Structured Distiller / MCP Upper Bound)

| Arm | Answer Recall | Stale-Fact Exposure (Update Qs) | Clean Accuracy (Answer ∧ ¬Stale) | Avg Prompt Tok | Total Prompt Tok (Δ vs Full) | Est. DeepSeek-V3 $ | Est. Sonnet-4 $ |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Full-Context (Raw Haystack)** | 100.0% | 100.0% (15/15) | **75.0%** | 4,825 | 289.5k (base) | $0.086 | $0.977 |
| **Sliding-Window (Last 4 Turns)** | 0.0% | 0.0% (0/15) | **0.0%** | 1,268 | 76.1k (-73.7%) | $0.029 | $0.336 |
| **Extractive Summary (450 tok + Tail)** | 26.7% | 100.0% (15/15) | **1.7%** | 90 | 5.4k (-98.1%) | $0.009 | $0.124 |
| **Resido v0.5.x (SQLite + Tier 0/0.5 + FTS5)** | 100.0% | 0.0% (0/15) | **100.0%** | 149 | 8.9k (-96.9%) | $0.010 | $0.135 |

## 1b. Pure Regex Ingestion Without Metadata Hints (`zero-meta` Honest Floor)

| Arm | Answer Recall | Stale-Fact Exposure (Update Qs) | Clean Accuracy (Answer ∧ ¬Stale) | Avg Prompt Tok | Total Prompt Tok (Δ vs Full) | Est. DeepSeek-V3 $ | Est. Sonnet-4 $ |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Full-Context (Raw Haystack)** | 100.0% | 100.0% (15/15) | **75.0%** | 4,825 | 289.5k (base) | $0.086 | $0.977 |
| **Sliding-Window (Last 4 Turns)** | 0.0% | 0.0% (0/15) | **0.0%** | 1,268 | 76.1k (-73.7%) | $0.029 | $0.336 |
| **Extractive Summary (450 tok + Tail)** | 26.7% | 100.0% (15/15) | **1.7%** | 90 | 5.4k (-98.1%) | $0.009 | $0.124 |
| **Resido v0.5.x (SQLite + Tier 0/0.5 + FTS5)** | 95.0% | 0.0% (0/15) | **95.0%** | 146 | 8.8k (-97.0%) | $0.010 | $0.134 |

## 2. Per-Category Breakdown (Clean Accuracy: Answer Present ∧ Zero Stale Pollution)

| Category | Questions | Full-Context | Sliding-Window | Naive-Summary | **Resido (`oracle-meta`)** | Resido (`zero-meta`) |
|---|---:|---:|---:|---:|---:|---:|
| `knowledge-update` | 15 | 0.0% (0/15) | 0.0% (0/15) | 0.0% (0/15) | **100.0% (15/15)** | 100.0% (15/15) |
| `single-session-preference` | 15 | 100.0% (15/15) | 0.0% (0/15) | 0.0% (0/15) | **100.0% (15/15)** | 100.0% (15/15) |
| `multi-session` | 15 | 100.0% (15/15) | 0.0% (0/15) | 6.7% (1/15) | **100.0% (15/15)** | 80.0% (12/15) |
| `temporal-reasoning` | 15 | 100.0% (15/15) | 0.0% (0/15) | 0.0% (0/15) | **100.0% (15/15)** | 100.0% (15/15) |

## 3. Why Resido Beats Even Full-Context on Knowledge Updates
- **Prompt Reduction**: Resido reduces prompt token footprint by **-96.9%** vs `Full-Context` (289.5k → 8.9k tok) while keeping **100.0%** answer evidence coverage.
- **Stale-Fact Hygiene**: On `knowledge-update` questions, `Full-Context` retains both the obsolete and updated values in the prompt (100.0% stale exposure), creating hallucination/drift risk; Resido's `supersedeMemory()` lineage archives the superseded value out of the active working set (**0.0%** stale exposure).
- **Honest Scope Caveat**: `--offline-oracle` verifies deterministic context-assembly fidelity and stale-fact hygiene without LLM variance. In `oracle-meta` mode (default CI), structured fixture metadata simulates an ideal structured distiller/MCP tool-call stream; pass `--zero-meta` to evaluate pure regex-only ingestion with zero metadata hints. For end-to-end generative grading across models or official LongMemEval-S (500 Qs), run with `--live --dataset <path>`.

---
Reproduce anytime with: `npm run bench:longmem`.
