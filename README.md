<div align="center">

# Resido

**Attention-budget context governance for long-running AI agents.**

[![CI](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml/badge.svg)](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md) · [MCP Server (`@resido/mcp`)](./packages/mcp/README.md) · [DeepSeek Harness (DSH) Guide](./docs/dsh-guide.md) · [Technical Paper (ZH)](./docs/paper/ContextLedger_论文.md)

</div>

> *Context windows are not storage—they are scarce attention budgets.*  
> Every token sitting in an agent's prompt pays an ongoing tax in attention dilution, inference latency, and reasoning interference. **Resido** *(formerly ContextLedger)* governs live agent sessions as an online weighted working set: it folds low-signal noise before hitting the compaction wall, guards hard constraints as immutable constitutional invariants, evolves memory incrementally with zero compounding drift, and pages archived evidence back in on demand—all in pure **Node.js 24 + built-in `node:sqlite` (Schema v10, WAL + FTS5)** with zero Python and zero external npm runtime dependencies.

---

### At a Glance (Measured, Including Distillation Overhead)

| Metric | Measured Result | Baseline / Reference |
|---|---:|---|
| **Net Token Savings** *(4 real long sessions, 4,995 steps)* | **98.4%** | vs. Raw full context *(incl. distillation tokens)* |
| **50% Context-Wall Hits** | **-89.2%** *(4,938 → 532)* | vs. Raw full context |
| **Constraint Canary Survival (CSR)** | **100.0%** | vs. 51.2% fixed-cadence (`cadence=6`) |
| **Multi-Stage E2E QA & Drift** *(live `deepseek-v4-flash`)* | **10/10 · 0.0% DR** | vs. 7/10 · 16.7% DR *(full-rewrite distillation)* |
| **Live 14-Q Prompt Cost & p50 Latency** | **-76.7% tok · -20.7% p50** | Matching `raw-full` accuracy *(vs. 28.6% generic summary)* |
| **Hot-Path Overhead** *(SNR probe + 6-rule gate + push recall)* | **~2.5 ms total** | Zero LLM calls on the hot path |

---

## Current Progress & Milestones

Resido's core runtime has completed **v2.8 (Phase 1–3 production hardening)** inside **DeepSeek Harness (DSH)**, now ships with a **zero-dependency Stdio MCP Server (`@resido/mcp`)** for universal AI agents, and is verified in CI by **25 automated regression suites (`smoke_v44`–`smoke_v66` + `smoke_mcp`)** plus decoupled real-trace and live-LLM benchmarks.

| Area | Status | What Is Already Shipped & Verified |
|---|---|---|
| **Single-File Native Storage** | ✅ Done | Pure Node 24 + built-in `node:sqlite` (**Schema v10**, `WAL + FTS5`, automatic WAL TRUNCATE). Legacy v1 Python (`cl.py`) fully retired; zero external npm runtime deps. |
| **Foldable-Span SNR & Cold-Start Trigger** | ✅ Done | Zero-LLM (`0.35 ms`) 3-arm stateless trigger (`snr-degraded` / `snr-coldstart` / `capacity-ceiling`), 3 cold-start regimes, intra-turn tool pruner, sub-turn segmented compactor, idle background pre-distillation. |
| **Delta v2 Memory Evolution Chain** | ✅ Done | Incremental `keep / drop / replace / add` + `supersedes_id` protocol (`M1..Mn`); non-user-locked memories evolve cleanly without old/new contradictions; `<70%` pressure LLM timeouts skip safely instead of blind-folding. |
| **Language-Aware Metering & KV-Cache ROI** | ✅ Done | O(N) script-weighted tokenizer (`lib/tokens.js`: CJK `0.68`, ASCII `0.25`, code `0.35`, emoji surrogate pairs) + real LLM `usage` (`cachedInputTokens`) persisted in Schema v9/v10 to compute KV prefix rebuild cost, 3-step net savings, and break-even steps. |
| **Constitutional Invariants & Sub-ms Gate** | ✅ Done | Tier-0a (`user_locked`) + Tier-0b zero-touch `auto_protected` + ≥3-fold auto-promotion to `scope='project'` with strict `project_key` isolation (`0.0%` cross-project leakage); 6-criterion outbound gate (`~1 ms` avg). |
| **Reversible Dual-State Rollback** | ✅ Done | Pre-fold SQLite memory state snapshots (`memories_snapshot_json`) + async APFS `clonefile` COW transcript snapshots; atomic rollback restores both transcript and SQLite memory (preserving post-fold manual locks) with automatic compensation on `apply-failed`. |
| **Feedback-Weighted 3-Channel Push Recall** | ✅ Done | Zero-LLM (`1–2 ms`) FTS5 + CJK 2-gram + semantic `tags` retrieval (`direct` / `focus-augmented` / `tool-discovery`), DSH claimed-batch compatible, auto-hides superseded items, Bayesian-smoothed `recall_hits`/`recall_cites` weighting, automatic secret redaction (`[REDACTED]`). |
| **Universal MCP Server (`@resido/mcp`)** | ✅ Done | Zero-dependency JSON-RPC 2.0 stdio MCP server (`2024-11-05` & `2025-03-26`, NDJSON + `Content-Length`) depending only on `@resido/core`, exposing **8 `resido_*` tools, 3 `resido://` resources, and 2 prompts** for Claude Code, Cursor, Codex CLI, and Antigravity (`28/28` E2E assertions passing). |
| **DSH 4-View 5-Language Workbench (`@resido/dsh`)** | ✅ Done | Modular frontend (`src/client/01..08.js` → `client.js` with SHA-256 `src-manifest`) with full **5-language i18n (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`)**, 10 CSRF/Origin-guarded `/v2/*` routes, 7 pure-SQLite agent tools (`ledger_*`), subagent push-first inheritance, host instruction read-only mirror. |
| **Monorepo 3-Package Split & Tarball Gate** | ✅ Done | Clean pnpm monorepo (`@resido/core` + `@resido/mcp` + `@resido/dsh`, zero external runtime deps) verified by isolated `/tmp` tarball install gate (`npm run pack:verify`) in CI; ready for npm registry publishing. |

---

## Why Resido?

Bigger context windows increase *capacity*, not *attention*. In real coding and research agent sessions, a single user prompt routinely triggers 20–60 tool calls—dumping stack traces, full source files, and repeated host injections into the transcript. Leaving that noise in the window degrades reasoning ("lost in the middle" + interference from superseded plans); running generic threshold summarization silently erases hard constraints and precise numbers.

| Dimension | Raw Full Context | Threshold Compaction | Fixed-Cadence Paging | Generic Memory / RAG | **Resido** |
|---|---|---|---|---|---|
| **Trigger Signal** | Never | Byte / % wall (reactive) | Fixed N turns | Manual / per-turn | **Foldable-Span SNR + 3-regime cold-start** |
| **Hard Constraints** | Buried in noise | Frequently summarized away | Erodes across folds | Competes with Top-K | **Constitutional invariants (Tier 0, fail-closed gate)** |
| **Multi-Stage Drift** | None | High (summary of summary) | Medium–High | Unbounded staleness | **0.0% DR via Delta v2 (`M1..Mn` + `supersedes_id`)** |
| **Provenance & Safety** | Full raw text | Lost | Weak / none | Chunk-level only | **O(1) `seq` pointers + dual-state COW rollback** |
| **Hot-Path Cost** | Grows linearly | Spikes at wall | Periodic stalls | Embedding + vector DB | **`<3 ms` pure Node + SQLite WAL/FTS5** |

---

## Core Design

### 1. First Principle: Attention Budget

Resido formalizes session context management as **online weighted variable-size paging with lossy compression and lossless pointers**:

- **Every token pays rent.** Process payloads (raw tool dumps, failed attempts, superseded hypotheses) do not belong in the resident window once consumed.
- **Process is disposable; conclusions must survive.** Before folding a span, Resido extracts typed semantic slots (`GOAL`, `CONSTRAINT`, `DECISION`, `FACT`, `LESSON`, `OPEN`) and archives raw spans behind O(1) source pointers.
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

Use **`@resido/mcp`** (`packages/mcp/`) to connect **Claude Code**, **Cursor**, **Codex CLI**, **Windsurf**, or **Antigravity** directly to Resido's Schema v10 SQLite engine—requiring only **Node.js ≥ 24** and zero `npm install` steps:

```bash
git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
```

Add Resido to your MCP client configuration (or run `claude mcp add resido -- node ~/Documents/resido/packages/mcp/bin/resido-mcp.mjs --db ~/.resido/resido.db`):

```json
{
  "mcpServers": {
    "resido": {
      "command": "node",
      "args": [
        "/absolute/path/to/resido/packages/mcp/bin/resido-mcp.mjs",
        "--db", "~/.resido/resido.db",
        "--budget", "2500"
      ]
    }
  }
}
```

Exposes **8 tools** (`resido_workset`, `resido_remember`, `resido_recall`, `resido_evolve`, `resido_govern`, `resido_snr_check`, `resido_fold`, `resido_status`), **3 resources** (`resido://workset`, `resido://constitution`, `resido://status`), and **2 prompts** (`resido-handoff`, `resido-distill`). See [`packages/mcp/README.md`](./packages/mcp/README.md) for full details.

---

## Using Resido in DeepSeek Harness (DSH)

Resido currently runs natively as a **DeepSeek Harness (Cordis) plugin**—giving you automatic session governance, the 4-view Cockpit/Workbench/Timeline/Settings sidebar, and 7 agent tools (`ledger_*`), with one-click on/off switching for A/B comparison.

> **Full Guide (Installation, Configuration, Switches, Tools, & npm Publishing Workflow):**  
> 👉 [DeepSeek Harness (DSH) Usage & npm Guide](./docs/dsh-guide.md) | [DSH 使用与 npm 发布中文指南](./docs/dsh-guide.zh-CN.md)

### Option A — Install Today from Local Clone (`link:`)

1. Clone this repository outside your DSH workspace (e.g. `~/Documents/resido`):
   ```bash
   git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
   ```
2. Register the plugin in `~/.dsh/profiles/desktop/package.json`:
   ```json
   {
     "dependencies": {
       "@resido/dsh": "link:/absolute/path/to/resido/packages/dsh"
     },
     "dsh": {
       "profile": {
         "bundles": [
           "@resido/dsh"
         ]
       }
     }
   }
   ```
3. Link monorepo packages (`pnpm install --offline` inside `~/Documents/resido`), sync dependencies inside `~/.dsh/profiles/desktop`, and restart DeepSeek Harness:
   ```bash
   cd ~/.dsh/profiles/desktop && pnpm install --prefer-offline
   ```
4. *(Optional)* Mount the 7 agent tools (`ledger_status`, `ledger_report`, `ledger_recall`, `ledger_live`, `ledger_ingest`, `ledger_workset`, `ledger_result`) inside your Agent Preset's `cordis.patch.yml`:
   ```yaml
   - id: contextledger-core
     name: '@resido/dsh/core'
     config: {}
   ```
5. Open the **Plugins** page in DeepSeek Harness and toggle **ContextLedger / Resido** on (writes `plugin_gate=on`; toggling off immediately sets `plugin_gate=off` with zero side effects).

### Option B — Publish & Install via npm (for Community Distribution)

`packages/contextledger/package.json` already exports the exact DSH Cordis entrypoints (`.`, `./core`, `./client`, `./icon` + `dsh.bundle.patch` & `dsh.client`). To publish as an npm package (e.g. `@resido/dsh` or `resido-dsh`):

1. Update `packages/contextledger/package.json` (`"name": "@resido/dsh"`, remove `"private": true`) and point `cordis.patch.yml` to `"@resido/dsh"`.
2. Publish to npm:
   ```bash
   cd packages/contextledger && npm publish --access public
   ```
3. Any DSH user can then install directly from npm in `~/.dsh/profiles/desktop/package.json` without cloning the repo:
   ```json
   {
     "dependencies": {
       "@resido/dsh": "^0.2.0"
     },
     "dsh": {
       "profile": {
         "bundles": ["@resido/dsh"]
       }
     }
   }
   ```

See [docs/dsh-guide.md](./docs/dsh-guide.md) for the complete configuration reference (`~/.dsh/contextledger/data/*`), `$CL_DATA` override, 10 `/v2/*` HTTP routes, deployment rules, and one-click rollback.

---

## Empirical Benchmarks

> **Accounting Policy:** All net token savings below **deduct Resido's own distillation input and output tokens**. Offline replay and live evaluation harnesses live in [`contextledger-eval/`](./contextledger-eval/) and are strictly decoupled from the runtime core.

### 1. Five-Arm Real-Trace Replay (4 Production Long Sessions · 118 Turns · 4,995 Steps)

Read-only replay of four real engineering sessions (`128,000 tok` window baseline; see [`replay_report_2026-12-04T07-12-50.md`](./contextledger-eval/reports/replay_report_2026-12-04T07-12-50.md)):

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

3 consecutive live compression/distillation stages → 6 early-stage canary drift checks (`DR`) → 10 E2E QA & constraint compliance tests (see [`e2e_drift_eval_2026-12-05T01-28-30.md`](./contextledger-eval/reports/e2e_drift_eval_2026-12-05T01-28-30.md)):

| Arm | E2E Pass | Rubric | Cumulative Drift (DR) | QA Prompt Tokens | Distill Tokens | **Net Total Savings** | Cumulative Distill Time |
|---|---:|---:|---:|---:|---:|---:|---:|
| `raw-full` | 9/10 *(90.0%)* | 90.0% | 0.0% | 90,964 | 0 | 0.0% | 0 ms |
| `official-live-summary` *(same model)* | 9/10 *(90.0%)* | 90.0% | 0.0% | 6,344 | 4,676 | 86.1% | 6,729 ms |
| `resido-full-rewrite` *(legacy full rewrite)* | 7/10 *(70.0%)* | 87.3% | 16.7% | 7,064 | 7,823 | 81.0% | 15,242 ms |
| **`resido-delta` *(incremental M1..Mn)*** | **10/10 (100.0%)** | **100.0%** | **0.0%** | **6,820** | **5,749** | **83.8%** | **8,972 ms** |

### 3. Live 14-Question QA & Stress Guardrail Ablations (`deepseek-v4-flash`, 42 Live Calls)

See [`live_llm_eval_2026-12-04T15-06-59.md`](./contextledger-eval/reports/live_llm_eval_2026-12-04T15-06-59.md):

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
| Local automated verification | **76/76 syntax checks · 25/25 regression suites · 3/3 isolated tarball installs passing** |

---

## Repository Layout & Local Verification

### Prerequisites

- **Node.js ≥ 24.0.0** (uses built-in `node:sqlite` with WAL + FTS5; zero external npm dependencies required).

```text
resido/
├── .github/workflows/ci.yml  # GitHub Actions CI (Node 24: check + 25 suites + tarball gate + oracle)
├── pnpm-workspace.yaml       # 3-package pnpm monorepo (packages/*)
├── README.md                 # English documentation (this file)
├── README.zh-CN.md           # Simplified Chinese documentation
├── docs/
│   ├── dsh-guide.md          # DeepSeek Harness (DSH) usage & npm publishing guide (EN)
│   ├── dsh-guide.zh-CN.md    # DeepSeek Harness (DSH) 使用与 npm 发布指南 (ZH)
│   └── paper/                # Full technical paper (v0.1–v0.5)
├── packages/
│   ├── core/                 # @resido/core — host-agnostic Node 24 + SQLite (Schema v10) kernel
│   ├── mcp/                  # @resido/mcp  — zero-dep Stdio MCP Server (8 tools, 3 resources, 2 prompts)
│   └── dsh/                  # @resido/dsh  — DSH plugin (4-view 5-language UI, 7 tools, 24 v2 suites)
├── contextledger-eval/       # Decoupled replay, live QA, and multi-stage drift benchmarks + reports
└── scripts/                  # check-all.mjs, run-tests.mjs, verify-tarballs.mjs
```

### Run Verification & Benchmarks Locally

```bash
git clone https://github.com/ziyingzhishang/resido.git
cd resido
pnpm install --offline

# 1. Syntax check all 76 JS/MJS files + verify 5-language client.js bundle sync
npm run check

# 2. Run all 25 regression test suites (24 engine/DSH suites + MCP E2E stdio suite)
npm test

# 3. Pack all 3 @resido/* tarballs & verify isolated /tmp consumer install + runtime
npm run pack:verify

# 4. Run the offline QA rubric oracle (zero API cost)
npm run eval:offline
```

Live multi-stage drift benchmark against any OpenAI-compatible endpoint:

```bash
CL_EVAL_API_URL="https://<your-endpoint>/v1/chat/completions" \
CL_EVAL_API_KEY="<your-api-key>" \
CL_EVAL_MODEL="deepseek-chat" \
  node contextledger-eval/e2e_drift_eval.mjs --live
```

---

## Honest Limitations & Roadmap

1. **Modular npm distribution (v0.2)**: This v0.1 release preserves `packages/contextledger/` paths so existing DSH installs and all 24 suites run out of the box. Next milestone: publish `@resido/core` (host-agnostic kernel), `@resido/mcp` (standard MCP server for Claude Code / Codex / Cursor), and `@resido/dsh` (DSH adapter) to npm.
2. **Cross-family & ultra-long blind evals**: Live E2E benchmarks are currently validated on `deepseek-v4-flash` (3-stage continuous distillation + 14-question QA). Expanding to 10–30 stage blind coding benchmarks across Claude, GPT, and open-weight long-context models is next.
3. **Keep the core simple until scale demands complexity**: At hundreds of memory items per workspace, Delta v2 + Tier-0 auto-protection already achieves `0.0% DR`. Heavier graph diffusion (RWR/Leiden) and background LLM "dreaming" verification stay gated behind scale thresholds rather than bloating small local databases.
4. **Sub-turn cooldown vs. KV-cache calibration**: Joint tuning of intra-turn compaction cooldown (default 90s) against provider prompt-cache hit rates remains an active measurement track (now instrumented via Schema v9/v10 real `usage` & KV ROI tracking).

---

## License

[MIT](./LICENSE)
