<div align="center">

# Resido

**Keep your AI on task in long sessions.**<br>
*Pronounced `/ˈrɛzɪdoʊ/` (**REH-zi-doh**, from resident working set + Latin resīdō).*

[![CI](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml/badge.svg)](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml)
[![npm @resido/mcp](https://img.shields.io/npm/v/@resido/mcp.svg?label=%40resido%2Fmcp)](https://www.npmjs.com/package/@resido/mcp)
[![npm @resido/core](https://img.shields.io/npm/v/@resido/core.svg?label=%40resido%2Fcore)](https://www.npmjs.com/package/@resido/core)
[![npm @resido/dsh](https://img.shields.io/npm/v/@resido/dsh.svg?label=%40resido%2Fdsh)](https://www.npmjs.com/package/@resido/dsh)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md) · [30-Second Demo](#see-it-in-action) · [Architecture](./docs/architecture.md) · [MCP Server (`@resido/mcp`)](./packages/mcp/README.md) · [DSH Guide](./docs/dsh-guide.md) · [Technical Paper (EN)](./docs/paper/resido-attention-budget-context-governance.en.md) | [中文](./docs/paper/resido-attention-budget-context-governance.zh-CN.md) · [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md)

</div>

**Resido is a context plugin for DeepSeek Harness (DSH).** It automatically clears irrelevant context noise and keeps your goal, hard constraints, and unfinished plan in front of the AI. You keep working; Resido keeps the AI on task. The plugin and its data run locally (Node.js ≥ 24), with no account and no API key.

```bash
dsh plugin --profile desktop add @resido/dsh
```

Then **restart DeepSeek Harness** and turn **Resido** on in **Settings → Plugins** (`plugin_gate=on`). Configuration defaults are built in; there is nothing to tune. Switch it off in the same place, or roll a fold back from the workbench.

**Three moments you will notice**
- Rules you set earlier still hold later.
- Unfinished work does not suddenly lose its thread.
- Decisions you changed are not reopened.

**New in 0.5.0**: after a cleanup, inspect the measured ΔSNR and re-read-miss signals; before rewriting the prompt prefix, check that it pays off against KV-cache cost; rerun the public zero-PII benchmarks yourself (see [Empirical Benchmarks](#empirical-benchmarks) for commands, sample sizes, and limits).

**0.5.1 is a documentation-only republish**: the npm package READMEs and descriptions now match 0.5.0; runtime code and behavior are unchanged.

**It is not** a memory library, a model change, or a prompt template. It manages what sits in front of the model during this session. Distillation still uses the host LLM, so it has a token and latency cost; rollback restores the session prefix and memory state, not external tool side effects. See [Known limitations & roadmap](#honest-limitations--roadmap).

**Why this exists:** a context window is capacity, not attention. Every irrelevant token left in a long session dilutes attention, adds latency, and lets superseded plans interfere. Resido treats the live session as an online weighted working set: it folds low-signal text and vision noise, guards hard constraints as constitutional invariants, evolves memory incrementally, and rolls folds back without hot-path file copies. For mechanisms, caveats, and pre-0.5 history, read [Core Design](#core-design) and the [technical paper](./docs/paper/resido-attention-budget-context-governance.en.md).

## See it in action

[![Play the 30-second Resido 0.5.1 demo](./docs/assets/resido-0.5.1/resido-0.5.1-demo-cover.png)](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4)

One 30-second capture from a local DeepSeek Harness session (fictional weekend-trip data). After one manual fold, window usage drops from 83.2K to 6.75K and 11 work-memory items (~339 tok) remain. The same screen reports the fold's measured real net savings as −8.26K, not yet paid back. [Play the MP4](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4) · [Three stills and measurement notes](./docs/demo-0.5.1.md)

---

## Why Resido?

Bigger context windows increase *capacity*, not *attention*. In real coding and research agent sessions, a single user prompt routinely triggers 20–60 tool calls—dumping stack traces, full source files, and repeated host injections into the transcript. Leaving that noise in the window degrades reasoning ("lost in the middle" + interference from superseded plans); running generic threshold summarization silently erases hard constraints and precise numbers.

| Dimension | Raw Full Context | Threshold Compaction | Fixed-Cadence Paging | Generic Memory / RAG | **Resido** |
|---|---|---|---|---|---|
| **Trigger Signal** | Never | Byte / % wall (reactive) | Fixed N turns | Manual / per-turn | **Foldable-Span SNR + 3-regime cold-start** |
| **Hard Constraints** | Buried in noise | Frequently summarized away | Erodes across folds | Competes with Top-K | **Constitutional invariants (Tier 0, fail-closed gate)** |
| **Multi-Stage Drift** | None | High (summary of summary) | Medium–High | Unbounded staleness | **0.0% DR via Delta v2 (`M1..Mn` + `supersedes_id`)** |
| **Provenance & Safety** | Full raw text | Lost | Weak / none | Chunk-level only | **O(1) `seq` pointers + zero-copy Zstd frame rollback** |
| **Hot-Path Cost** | Grows linearly | Spikes at wall | Periodic stalls | Embedding + vector DB | **`<3 ms` pure Node + SQLite WAL/FTS5** |

---

## Core Design

![Resido Production Runtime, Delta v2 Rollback & Three-Package Topology](./docs/paper/figures/fig3-v2-runtime-delta-rollback.en.svg)

### 1. First Principle: Attention Budget

Resido formalizes session context management as **online weighted variable-size paging with lossy compression and lossless pointers**:

- **Every token pays rent.** Process payloads (raw tool dumps, failed attempts, superseded hypotheses) do not belong in the resident window once consumed.
- **Process is disposable; conclusions must survive.** Before folding a span, Resido extracts a **Strict 6-Slot Working-Set Schema v2** (`goal` [1], `constraints` [≤6], `decisions` [≤5], `verified_state` [≤5], `open_questions` [≤5], `next_action` [1])—zero free-form prose summaries—and archives raw spans behind O(1) source pointers.
- **Asymmetric penalty (λ₂ ≫ λ₁).** Violating a single hard constraint costs far more than keeping a few extra tokens. Resido physically separates the resident prompt into two layers:
  1. **Constitutional Kernel** — immutable/append-only invariants (`GOAL`, hard `CONSTRAINT`, user-locked rulings, active must-keep work items). Never evicted on focus shifts.
  2. **Focal Working Set** — dynamically paged under a strict token cap (default `2,500 tok`), with cold facts paged back in on cue.

### 2. Foldable-Span SNR Trigger & Cold-Start Governance (`0.35 ms`, Zero LLM)

Fixed turn counters (`every 6 turns`) fail in production: a single tool storm dumps 40k–80k tokens while incrementing turn count by `+1`; six terse approvals (`"ok / proceed"`) shouldn't trigger folding; and process restarts wipe in-memory counters. Naive raw-SNR triggers also fail on Turn-1 small denominators (`SNR < 1%`) and pure-prose high-SNR sessions (`SNR > 0.75`).

Resido evaluates a **stateless, zero-LLM 3-arm trigger strictly over the foldable span** (`shadow`, excluding protected `system` prompts and the most recent `keepRecentTurns` user turns):

```math
\mathrm{SNR}(\mathrm{shadow}) = \frac{T_{\mathrm{sig}}}{\max(1,\; T_{\mathrm{sig}} + T_{\mathrm{noise}})}, \qquad T_{\mathrm{new\_fold}} = \max(0,\; T_{\mathrm{sig}} + T_{\mathrm{noise}} - T_{\mathrm{checkpoint}})
```

- **Stateless hysteresis**: Because existing structured checkpoints count as signal rather than noise, `T_noise` and `T_new_fold` mathematically equal the net delta since the last fold—**zero drift across restarts, no volatile counters**.
- **Three-arm disjunction** (with 60s cooldown and delta debounce):
  1. **`snr-degraded`**: `¬coldStart ∧ SNR < 0.35 ∧ T_noise ≥ 5,000 tok`
  2. **`snr-coldstart`**: `coldStart ∧ (T_noise ≥ 3,500 tok ∨ T_fold ≥ 8,000 tok)`
  3. **`capacity-ceiling`**: `T_new_fold ≥ 18,000 tok ∨ capRatio ≥ 0.42` *(acts proactively ahead of typical 50% host walls)*
- **Three cold-start regimes**: Fresh short sessions are shielded against premature folding (`keepRecentTurns=2` + noise floors); restarted long sessions establish a baseline on Turn 1; early-turn tool storms (`≥15,000 tok` in Turn 1) dynamically shrink `keepRecentTurns` to `1` once Turn 2 opens, coordinated via a shared in-flight lock with the **intra-turn tool pruner** and **sub-turn segmented compactor**.

### 3. Constitutional Invariants, Delta v2 Evolution & Push Recall

- **Two-Tier Constitutional Protection + Fail-Closed Gate**: Tier 0a (`user_locked`) is physically undroppable; Tier 0b (`auto_protected`) automatically protects hard constraints on Turn 1, promotes surviving constraints/decisions across ≥3 folds to `scope='project'` bound strictly to `project_key` (`0.0%` cross-project leakage), and is verified before every model step by a 6-criterion deterministic gate (`0.68–0.94 ms` avg, `1 ms` p95).
- **Delta v2 Evolution Protocol (`O(|Δ|)` instead of `O(|M|)`)**: Once `≥3` active memories exist, Resido emits compact `M1..Mn` operations (`keep / drop / replace / add` + `supersedes_id`) rather than rewriting the full working set—eliminating compounding drift (`0.0% DR`), speeding up Stage-3 distillation by **3.2×**, and preventing old/new rule contradictions.
- **Citation-Feedback 3-Channel Push Recall (`1–2 ms`, Zero LLM)**: Hybrid FTS5 + CJK 2-gram + semantic `tags` retrieval across `direct`, `focus-augmented` (skipping small talk, `0.0% FPR`), and mid-turn `tool-discovery` channels, weighted by Bayesian-smoothed `recall_hits`/`recall_cites` feedback and protected by automatic secret redaction (`[REDACTED]`).

---

## 60-Second Quick Start with Any AI Agent (MCP)

Use **`@resido/mcp`** to connect **Claude Code**, **Cursor**, **Codex CLI**, **Windsurf**, or **Antigravity** directly to Resido's Schema v12 SQLite engine—requiring only **Node.js ≥ 24** and zero cloning:

#### Claude Code CLI

```bash
claude mcp add resido -- npx -y @resido/mcp --db ~/.resido/resido.db --budget 2500
```

#### Claude Code / Cursor / Antigravity (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "resido": {
      "command": "npx",
      "args": [
        "-y",
        "@resido/mcp",
        "--db", "~/.resido/resido.db",
        "--budget", "2500"
      ]
    }
  }
}
```

Or install the host-agnostic kernel directly into your own Node.js agent:

```bash
npm install @resido/core
```

Exposes **8 tools** (`resido_workset`, `resido_remember`, `resido_recall`, `resido_evolve`, `resido_govern`, `resido_snr_check`, `resido_fold`, `resido_status`), **3 resources** (`resido://workset`, `resido://constitution`, `resido://status`), and **2 prompts** (`resido-handoff`, `resido-distill`). See [`packages/mcp/README.md`](./packages/mcp/README.md) for full details.

---

## Using Resido in DeepSeek Harness (DSH)

Resido currently runs natively as a **DeepSeek Harness (Cordis) plugin**—giving you automatic session governance, the 4-view Cockpit/Workbench/Timeline/Settings sidebar, and 7 agent tools (`resido_*`), with one-click on/off switching for A/B comparison.

> **Full Guide (Installation, Configuration, Switches, Tools, & npm Publishing Workflow):**  
> 👉 [DeepSeek Harness (DSH) Usage & npm Guide](./docs/dsh-guide.md) | [DSH 使用与 npm 发布中文指南](./docs/dsh-guide.zh-CN.md)

### Option A — One-Click Install in DeepSeek Harness (Recommended)

1. Open **Settings → Plugins → Add plugin** in DeepSeek Harness Desktop or Web.
2. Enter **`@resido/dsh`** and click **Install** *(or add `https://raw.githubusercontent.com/ziyingzhishang/resido/main/dsh-market.json` under **Plugin Market → Indexes** to browse with localized docs and install in one click)*.
3. Restart DeepSeek Harness and toggle **Resido** on (`plugin_gate=on`; toggling off immediately sets `plugin_gate=off` with zero side effects).

All 8 governance mechanisms, the 4-view 5-language workbench, and all 7 pure-SQLite `resido_*` agent tools activate automatically—no manual `package.json` or `cordis.patch.yml` editing needed.

### Option B — One-Line `dsh` CLI

```bash
# Desktop profile
dsh plugin --profile desktop add @resido/dsh

# Web profile
dsh plugin --profile web add @resido/dsh

# Upgrade to latest
dsh plugin --profile desktop update @resido/dsh@latest
```

### Option C — Local Development Mode (`link:`)

For local plugin development, clone outside your DSH workspace, run `pnpm install --offline`, link `@resido/dsh` (`"link:/absolute/path/to/resido/packages/dsh"`) in `~/.dsh/profiles/desktop/package.json`, run `pnpm install --prefer-offline`, and restart DSH.

See [docs/dsh-guide.md](./docs/dsh-guide.md) for the complete configuration reference (`~/.dsh/resido/data/*`, auto-detecting legacy `~/.dsh/contextledger/data/ledger.db`), `$RESIDO_DATA` override, 10 `/api/resido/v2/*` HTTP routes, deployment rules, and one-click rollback.

---

## Empirical Benchmarks

> **Accounting Policy:** All net token savings below **deduct Resido's own distillation input and output tokens**, and the public benchmark additionally simulates **exact per-step Longest-Common-Prefix KV Cache billing** (cache reads vs. cold cache-write rebuilds) across DeepSeek-V3, Claude Sonnet 4, and GPT-4.1. Offline replay and live evaluation harnesses live in [`eval/`](./eval/) and are strictly decoupled from the runtime core.

### At a Glance (Measured, Including Distillation Overhead)

| Metric | Measured Result | Baseline / Reference |
|---|---:|---|
| **Net Token Savings** *(4 real long sessions, 4,995 steps)* | **98.4%** | vs. Raw full context *(incl. distillation tokens)* |
| **50% Context-Wall Hits** | **-89.2%** *(4,938 → 532)* | vs. Raw full context |
| **Constraint Canary Survival (CSR)** | **100.0%** | vs. 51.2% fixed-cadence (`cadence=6`) |
| **Multi-Stage E2E QA & Drift** *(live `deepseek-v4-flash`)* | **10/10 · 0.0% DR** | vs. 7/10 · 16.7% DR *(full-rewrite distillation)* |
| **Live 14-Q Prompt Cost & p50 Latency** | **-76.7% tok · -20.7% p50** | Matching `raw-full` accuracy *(vs. 28.6% generic summary)* |
| **Plan-Continuity Rate (PCR)** *(real 763-tool, 12-`todo` session)* | **100.0%** *(0 drops)* | vs. 19.6% v0.6 baseline *(4 plan drops)* |
| **1M-Window Fold Reduction & Low-Pressure FTR** *(5 real sessions)* | **-35.4% folds · 0.0% LP-FTR** | vs. 17 low-pressure false triggers in v0.6 |
| **Public 8-Trace KV-Adjusted Cost** *(`npm run bench:public`)* | **-47.9% tok · -19.5% DS-V3 / -18.5% GPT-4.1** | `0/4` Re-read Miss · `100%` PCR/CSR/Recall@4 · Sonnet-4 `-7.6%` vs official wall |
| **LongMemEval Mini-60 Clean Accuracy** *(`npm run bench:longmem`)* | **100.0% · 0/15 Stale · -97.5% tok** | vs. `75.0%` Full-Context *(15/15 stale exposure)* & `0%` Sliding-Window |
| **Hot-Path Overhead** *(SNR probe + 6-rule gate + push recall)* | **~2.5 ms total** | Zero LLM calls on the hot path |

---

### 0. Public Reproducible Zero-PII Benchmarks (`npm run bench:public` & `npm run bench:longmem`)

Anyone can reproduce these results locally in ~2 seconds with **zero local session data and zero API keys**:

**A. 8-Trace Engineering Suite — 5-Arm Exact KV-Cache Billing & 5-Module Ablation** ([`public_bench_v0.5.md`](./eval/reports/public_bench_v0.5.md)):

| Arm / Ablation | Net Prompt Tok (Δ) | KV Hit | DeepSeek-V3 $ | Claude Sonnet 4 $ | GPT-4.1 $ | Wall Hits | PCR | CSR | Recall@4 | Re-read Miss |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `raw-full` *(no governance)* | 9,753.4k *(base)* | 87.4% | $0.955 | $7.529 | $6.915 | 30 | 100.0% | 100.0% | 100.0% | 0/4 |
| `official-50%-wall` | 8,715.8k *(-10.6%)* | 81.1% | $0.999 *(+4.5%)* | $9.075 *(+20.5%)* | $7.266 *(+5.1%)* | 17 | 100.0% | 62.5% | 20.0% | 0/4 |
| `cadence-6` | 7,704.0k *(-21.0%)* | 82.5% | $0.862 *(-9.8%)* | $7.665 *(+1.8%)* | $6.264 *(-9.4%)* | 21 | 100.0% | 12.5% | 20.0% | 0/4 |
| `resido-v0.6-legacy` | 5,293.0k *(-45.7%)* | 41.0% | $1.078 *(+12.8%)* | $13.230 *(+75.7%)* | $7.941 *(+14.8%)* | 10 | 78.9% | 100.0% | 100.0% | 1/4 |
| **`resido-v0.5` *(Full Engine)*** | **5,077.2k (-47.9%)** | **65.1%** | **$0.769 (-19.5%)** | **$8.386 (-7.6% vs wall)** | **$5.633 (-18.5%)** | **13** | **100.0%** | **100.0%** | **100.0%** | **0/4** |
| `w/o Tier 0.5` *(ablation)* | 5,076.4k | 65.1% | — | $8.385 | — | 13 | **78.9%** | 100.0% | 100.0% | 0/4 |
| `w/o Semantic Pruner` *(FIFO)* | 4,489.0k | 51.7% | — | $9.451 | — | 10 | 100.0% | 100.0% | 100.0% | **1/4** |
| `w/o Elastic SNR & KV Gate` | 5,457.8k | 42.6% | — | **$13.342** | — | 11 | 100.0% | 100.0% | 100.0% | 1/4 |
| `w/o Pruner & Image Offload` | 6,583.1k | 73.6% | — | $8.832 | — | 13 | 100.0% | 100.0% | 100.0% | 0/4 |
| `w/o FTS5 Push Recall` | 5,077.2k | 65.1% | — | $8.386 | — | 13 | 100.0% | 100.0% | **20.0%** | 0/4 |

**B. LongMemEval-Compatible 60-Question Memory Suite** (`--offline-oracle`, 15 each: `knowledge-update`, `single-session-preference`, `multi-session`, `temporal-reasoning`; [`longmem_bench_v0.5.md`](./eval/reports/longmem_bench_v0.5.md)):

| Arm | Answer Recall | Stale-Fact Exposure (Update Qs) | Clean Accuracy (`Answer ∧ ¬Stale`) | Avg Prompt Tok | Total Prompt Tok (Δ) |
|---|---:|---:|---:|---:|---:|
| `full-context` | 100.0% | 100.0% *(15/15)* | 75.0% | 4,825 | 289.5k *(base)* |
| `sliding-window` *(last 4 turns)* | 0.0% | 0.0% | 0.0% | 1,268 | 76.1k *(-73.7%)* |
| `naive-summary` | 0.0% | 0.0% | 0.0% | 106 | 6.4k *(-97.8%)* |
| **`resido-v0.5`** | **100.0%** | **0.0% (0/15)** | **100.0%** | **118** | **7.1k (-97.5%)** |

### 1. Five-Arm Real-Trace Replay (4 Production Long Sessions · 118 Turns · 4,995 Steps)

Read-only replay of four real engineering sessions (`128,000 tok` window baseline; see [`replay_report_2026-12-04T07-12-50.md`](./eval/reports/replay_report_2026-12-04T07-12-50.md)):

| Arm | Cumulative Net Tokens *(incl. distill)* | Net Savings vs. Raw | 50% Wall Hits | Premature Folds | Constraint Survival (CSR) |
|---|---:|---:|---:|---:|---:|
| `raw-full` *(no governance)* | 13,414,294,306 | 0.0% | 4,938 | 0 | 100.0% |
| `cadence-6` *(every 6 turns)* | 3,978,793,935 | 70.3% | 4,854 | 0 | 51.2% |
| `resido-snr` *(cross-turn SNR only)* | 1,462,874,150 | 89.1% | 4,312 | 0 | 100.0% |
| `resido-pruner` *(+ intra-turn pruner)* | 1,088,723,799 | 91.9% | 4,172 | 0 | 100.0% |
| **`resido-full` *(+ sub-turn compaction)*** | **220,697,814** | **98.4%** | **532 (-89.2%)** | **0** | **100.0%** |

- **Push Auto-Recall**: `Recall@4 = 91.7%` *(44/48)*, False Positive Rate `FPR = 0.0%` *(0/28)*.
- **Peak Single-Turn Flattening**: Worst-case session peak dropped from `867,733 tok` (cross-turn + pruner) to `110,775 tok` (`-87.2%`).

### 2. Live E2E Multi-Stage Distillation & Drift (`deepseek-v4-flash`, Zero Pre-Seeded Memory)

3 consecutive live compression/distillation stages → 6 early-stage canary drift checks (`DR`) → 10 E2E QA & constraint compliance tests (see [`e2e_drift_eval_2026-12-05T01-28-30.md`](./eval/reports/e2e_drift_eval_2026-12-05T01-28-30.md)):

| Arm | E2E Pass | Rubric | Cumulative Drift (DR) | QA Prompt Tokens | Distill Tokens | **Net Total Savings** | Cumulative Distill Time |
|---|---:|---:|---:|---:|---:|---:|---:|
| `raw-full` | 9/10 *(90.0%)* | 90.0% | 0.0% | 90,964 | 0 | 0.0% | 0 ms |
| `official-live-summary` *(same model)* | 9/10 *(90.0%)* | 90.0% | 0.0% | 6,344 | 4,676 | 86.1% | 6,729 ms |
| `resido-full-rewrite` *(legacy full rewrite)* | 7/10 *(70.0%)* | 87.3% | 16.7% | 7,064 | 7,823 | 81.0% | 15,242 ms |
| **`resido-delta` *(incremental M1..Mn)*** | **10/10 (100.0%)** | **100.0%** | **0.0%** | **6,820** | **5,749** | **83.8%** | **8,972 ms** |

### 3. Live 14-Question QA & Stress Guardrail Ablations (`deepseek-v4-flash`, 42 Live Calls)

See [`live_llm_eval_2026-12-04T15-06-59.md`](./eval/reports/live_llm_eval_2026-12-04T15-06-59.md):

| Arm | Auto Pass Rate | Mean Rubric | Mean Prompt Tokens | Token Savings | p50 Latency |
|---|---:|---:|---:|---:|---:|
| `raw-full` | 12/14 *(85.7%)* | 91.1% | 12,606 | 0.0% | 3,289 ms |
| `official-compaction` *(generic summary)* | 4/14 *(28.6%)* | 33.3% | 2,722 | 78.4% | 3,222 ms |
| **`resido`** | **12/14 *(85.7%)*** | **91.1%** | **2,942** | **76.7%** | **2,607 ms (-20.7%)** |

**High-pressure guardrail ablations:**
- **Day-0 60×3 KB tool flood** *(8k-char distill budget)*: Head-tail anchoring preserved **3/3 (100%)** opening constraints vs. **0/3 (0%)** for tail-only truncation.
- **Zero-touch protection under extreme 140-token cap** (`user_locked = 0`): Tier 0b auto-protection preserved **2/2 (100%)** vs. **0/2 (0%)** without protection.
- **Workspace isolation (`project_key`)**: **100.0%** same-project inheritance, **0.0%** cross-project leakage.

### 4. Production Latency & Footprint (Node 24 + `node:sqlite`)

| Component | Measured Latency / Size |
|---|---|
| `measureSpanSnr` (Foldable-span SNR probe) | **0.35 ms** *(zero LLM)* |
| `gate` (6-criterion constitutional guard) | **0.68–0.94 ms avg · 1 ms p95** *(3.60 ms under 1.5 MB stress)* |
| `recall` (3-channel Push auto-recall) | **1.03–2.01 ms** *(zero LLM)* |
| Production `sub-turn` Delta distillation | **7.8 s avg** *(down from 17.8 s / **-56%**, zero failures)* |
| Single-file SQLite cold start | **4 KB · 27.5 ms** *(replaced 15,764 fragmented files / 209.5 MB)* |
| Zero-copy Zstd frame rollback *(75.54 MB live log copy)* | **0 B copy on fold · `23.2 ms` rollback · `303.2 KB` tail (`-99.61%`, byte-identical restore)** |
| Local automated verification | **111/111 JS/MJS syntax checks · 42/42 regression suites · 3/3 isolated tarball installs passing** |

---

## Current Progress & Milestones

Resido's core runtime has completed **v0.5.0 / v0.8 (KV-Aware Pruner Prefix-Cost Gate, Schema v12 Closed-Loop `snr_after` & Re-Read Miss Telemetry, Cross-Session Project Conflict Hints, Dynamic Token-Budgeted Tail, SSOT Settings Governance, Execution-Control Tier 0.5, Semantic Waterline Pruner, Window-Elastic SNR, Multimodal & Zero-Copy Rollback)** inside **DeepSeek Harness (DSH)**, ships with a **zero-dependency Stdio MCP Server + Lifecycle Hooks & `inspect` CLI (`@resido/mcp`)** for universal AI agents, and is verified in CI by **42 automated regression suites (`core/smoke_core_*` + `smoke_v44`–`smoke_v80` + `smoke_mcp`)** plus zero-PII public reproducible benchmarks (`npm run bench:public`, `npm run bench:longmem`).

| Area | Status | What Is Already Shipped & Verified |
|---|---|---|
| **Single-File Bounded Native Storage** | ✅ Done | Pure Node 24 + built-in `node:sqlite` (**Schema v12**, `WAL + FTS5`, `PRAGMA auto_vacuum = INCREMENTAL` on new DBs + `incremental_vacuum(128)`, tiered `checkpoints` payload pruning, stale-session archival, `30/project_key` active cap, `30 d` `curation_log` TTL, automatic WAL TRUNCATE, logical `pre_fold_seq` & `rollback_kind`, plus closed-loop `snr_after` / `re_read_misses` & read-only cross-session project conflict hints). Legacy v1 Python (`cl.py`) fully retired; zero external npm runtime deps. |
| **Execution-Control Tier 0.5 & Semantic Pruner** | ✅ Done | Host-agnostic `@resido/core/execution` reduces `todo_write` / `update_plan` / `update_steps` snapshots into a bounded **Tier 0.5 `〔当前执行计划〕`** (`≤600 tok`, materialize-before-shadow invariant, 1-cycle auto-retirement after completion, real-session `PCR 19.6% → 100.0%`). Semantic 4-class pruner uses language-aware `thresholdTokens`, outlines `PLAN_ARTIFACT` docs (`≤800 tok`), reclaims `superseded` snapshots, and ranks candidates by $W_{\mathrm{sem}}\!\times\!W_{\mathrm{age}}$ with dual-tier hysteresis waterlines. |
| **Foldable-Span Elastic SNR & KV-ROI Gate** | ✅ Done | Zero-LLM (`<1 ms`) 3-arm stateless trigger (`snr-degraded` / `snr-coldstart` / `capacity-ceiling`), **200k-anchored window-elastic scaling** (`400k–1M` up to `2.2×`), bounded `<18%` low-pressure quiet zone (`LP-FTR → 0%`), soft KV break-even deferral gate, composite `(step≥6 ∧ span≥35k)` early sub-turn storm protection, vision-token accounting (`maxShadowImages=4`), and idle background pre-distillation. |
| **Cross-LLM Multimodal Image Governance** | ✅ Done | Host-agnostic `@resido/core/media` normalizer (DSH / Anthropic / OpenAI / MCP + 512×512 tile vision-token estimation); batched step-level native `image/offload` for consumed `tool/result` screenshots (`keepRecentToolImages=2`); active-turn hard protection for `user/message` reference images (`protectUserTurnImages=true`); structured `[image: ... · ref=...]` placeholders in distillation & source trace. |
| **Strict 6-Slot Schema v2 & Delta v2 Evolution** | ✅ Done | Fixed 6-slot working set (`goal`[1], `constraints`[≤6], `decisions`[≤5], `verified_state`[≤5], `open_questions`[≤5], `next_action`[1]) with per-slot cardinality caps, structured `schema` JSON output, `officialMode="structured-schema"` anti-prose default, and incremental `keep / drop / replace / retire / add` + `supersedes_id` protocol (`M1..Mn`) eliminating zombie decisions and `<70%` timeout blind-folding. |
| **Language-Aware Metering & KV-Cache ROI** | ✅ Done | O(N) script-weighted tokenizer (`lib/tokens.js`: CJK `0.68`, ASCII `0.25`, code `0.35`, emoji surrogate pairs) + real LLM `usage` (`cachedInputTokens`) persisted in Schema v9–v12 to compute unified KV prefix rebuild break-even ROI (`evaluateKvMutationRoi`), 3-step net savings, and break-even steps. |
| **Constitutional Invariants & Sub-ms Gate** | ✅ Done | Tier-0a (`user_locked`) + Tier-0b zero-touch `auto_protected` + ≥3-fold auto-promotion to `scope='project'` with strict `project_key` isolation (`0.0%` cross-project leakage); 6-criterion outbound gate (`~1 ms` avg). |
| **Cross-Platform Zero-Copy Reversible Rollback** | ✅ Done | **0-byte copy on fold hot paths** (`rollbackMode="zero-copy"`, cross macOS/Linux/Windows) recording `memories_snapshot_json` + `pre_fold_seq`; on rollback, pure Node 24 `zstd_rollback.js` performs fail-closed Zstd frame truncation (including 200 ms coalesced mixed-frame surgical splitting) with tiny `.tail.zstd` delta backups (**303.2 KB / -99.61% in `23.2 ms`** on a 75.54 MB real log copy), atomically restoring SQLite memory while preserving post-fold locks; auto-prunes orphan `latest-*.json` / legacy v1 files and rotates `audit.jsonl` (`>2 MB` → `512 KB`). |
| **Feedback-Weighted 3-Channel Push Recall** | ✅ Done | Zero-LLM (`1–2 ms`) FTS5 + CJK 2-gram + semantic `tags` retrieval (`direct` / `focus-augmented` / `tool-discovery`), DSH claimed-batch compatible, auto-hides superseded items, Bayesian-smoothed `recall_hits`/`recall_cites` weighting, automatic secret redaction (`[REDACTED]`). |
| **Universal MCP Server (`@resido/mcp`)** | ✅ Done | Zero-dependency JSON-RPC 2.0 stdio MCP server (`2024-11-05` & `2025-03-26`, NDJSON + `Content-Length`) depending only on `@resido/core`, exposing **8 `resido_*` tools** (incl. Schema v12 closed-loop telemetry, `kvMutationRoi`, cross-session `conflictCandidates`, **Tier 0.5 `execution_plan`**, Schema v2 aliases, multimodal `mediaOffload`, and `pre_fold_seq`), **3 `resido://` resources, 2 prompts**, plus zero-dep **`hook` (`user-prompt` / `pre-compact`), `init` (`claude-code` / `cursor`), and `inspect [--json|--web]`** CLI subcommands. |
| **DSH Dual-Mode 5-Language Workbench (`@resido/dsh`)** | ✅ Done | Modular frontend (`src/client/01..08.js` → `client.js` with SHA-256 `src-manifest`) with full **5-language i18n (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`, 1,170 keys/locale)**, 11 CSRF/Origin-guarded `/api/resido/v2/*` routes, Tier 0.5 active plan viewer, cockpit anti-false-warn quiet/KV-deferred pills, Token-native semantic pruner simulator, elastic/KV & plan-protection toggles, multi-turn ROI accounting, 7 pure-SQLite agent tools (`resido_*`), subagent push-first inheritance, host instruction read-only mirror. |
| **Published npm Packages (`@resido/*`)** | ✅ Ready (`0.5.1`) | `@resido/core`, `@resido/mcp`, and `@resido/dsh` (zero external runtime deps), gated in CI by **42/42 test suites**, public benchmark `--assert` gates, and isolated `/tmp` tarball install checks (`npm run pack:verify`). |

---

## Repository Layout & Local Verification

### Prerequisites

- **Node.js ≥ 24.0.0** (uses built-in `node:sqlite` with WAL + FTS5; zero external npm dependencies required).

```text
resido/
├── .github/                  # CI workflow + issue/PR templates
├── pnpm-workspace.yaml       # 3-package pnpm monorepo (packages/*)
├── dsh-market.json           # Format-1 DSH Plugin Market index
├── README.md / README.zh-CN.md
├── CHANGELOG.md / CHANGELOG.zh-CN.md
├── CONTRIBUTING.md / CONTRIBUTING.zh-CN.md
├── SECURITY.md / CODE_OF_CONDUCT.md
├── docs/
│   ├── architecture.md / architecture.zh-CN.md
│   ├── dsh-guide.md / dsh-guide.zh-CN.md
│   ├── dev/                  # Historical engineering log archive
│   └── paper/                # Full technical paper v0.6 (EN + ZH)
├── packages/
│   ├── core/                 # @resido/core — host-agnostic Node 24 + SQLite (Schema v12) kernel (10 subpaths)
│   ├── mcp/                  # @resido/mcp  — zero-dep Stdio MCP Server (8 tools, 3 resources, 2 prompts)
│   └── dsh/                  # @resido/dsh  — DSH plugin (4-view 5-language UI, 7 tools, 25 v2 suites)
├── eval/                     # Decoupled replay, live QA, and multi-stage drift benchmarks + reports
└── scripts/                  # check-all.mjs, run-tests.mjs, verify-tarballs.mjs
```

### Run Verification & Benchmarks Locally

```bash
git clone https://github.com/ziyingzhishang/resido.git
cd resido
pnpm install --offline

# 1. Syntax check all JS/MJS files + verify 5-language client.js bundle sync + Markdown links
npm run check

# 2. Run all 42 regression test suites (41 engine/DSH suites + MCP E2E stdio suite)
npm test

# 3. Run public zero-PII 8-trace KV-billing & ablation benchmark + LongMemEval 60-Q benchmark
npm run bench:public
npm run bench:longmem

# 4. Pack all 3 @resido/* tarballs & verify isolated /tmp consumer install + runtime
npm run pack:verify

# 5. Run the offline QA rubric oracle (zero API cost)
npm run eval:offline
```

Live multi-stage drift benchmark against any OpenAI-compatible endpoint:

```bash
RESIDO_EVAL_API_URL="https://<your-endpoint>/v1/chat/completions" \
RESIDO_EVAL_API_KEY="<your-api-key>" \
RESIDO_EVAL_MODEL="deepseek-chat" \
  node eval/e2e_drift_eval.mjs --live
```

---

## Honest Limitations & Roadmap

1. **Cross-family & ultra-long blind evals**: Live E2E benchmarks are currently validated on `deepseek-v4-flash` (3-stage continuous distillation + 14-question QA). Expanding to 10–30 stage blind coding benchmarks across Claude, GPT, and open-weight long-context models is next.
2. **Keep the core simple until scale demands complexity**: At hundreds of memory items per workspace, Delta v2 + Tier-0 auto-protection already achieves `0.0% DR`. Heavier graph diffusion (RWR/Leiden) and background LLM "dreaming" verification stay gated behind scale thresholds rather than bloating small local databases.
3. **Sub-turn cooldown vs. KV-cache calibration**: Joint tuning of intra-turn compaction cooldown (default 90s) against provider prompt-cache hit rates remains an active measurement track (now instrumented via Schema v9/v10 real `usage` & KV ROI tracking).

---

## License

[MIT](./LICENSE)
