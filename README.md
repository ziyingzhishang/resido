# Resido

**Attention-budget context governance for long-running AI agents.**

> *Context windows are not storage—they are scarce attention budgets.*  
> Every token sitting in an agent's prompt pays an ongoing tax in attention dilution, inference latency, and reasoning interference. **Resido** *(formerly ContextLedger)* governs live agent sessions as an online weighted working set: it folds low-signal noise before hitting the compaction wall, guards hard constraints as immutable constitutional invariants, distills memory incrementally with zero compounding drift, and pages archived evidence back in on demand—all in pure **Node.js 24 + built-in `node:sqlite` (WAL + FTS5)** with zero Python dependencies.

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

## Why Resido?

Bigger context windows increase *capacity*, not *attention*. In real coding and research agent sessions, a single user prompt routinely triggers 20–60 tool calls—dumping stack traces, full source files, and repeated host injections into the transcript. Leaving that noise in the window degrades reasoning ("lost in the middle" + interference from superseded plans); running generic threshold summarization silently erases hard constraints and precise numbers.

| Dimension | Raw Full Context | Threshold Compaction | Fixed-Cadence Paging | Generic Memory / RAG | **Resido** |
|---|---|---|---|---|---|
| **Trigger Signal** | Never | Byte / % wall (reactive) | Fixed N turns | Manual / per-turn | **Foldable-Span SNR + 3-regime cold-start** |
| **Hard Constraints** | Buried in noise | Frequently summarized away | Erodes across folds | Competes with Top-K | **Constitutional invariants (Tier 0, fail-closed gate)** |
| **Multi-Stage Drift** | None | High (summary of summary) | Medium–High | Unbounded staleness | **0.0% DR via incremental Delta (`M1..Mn`)** |
| **Provenance** | Full raw text | Lost | Weak / none | Chunk-level only | **O(1) `seq` pointers + COW snapshot rollback** |
| **Hot-Path Cost** | Grows linearly | Spikes at wall | Periodic stalls | Embedding + vector DB | **`<3 ms` pure Node + SQLite WAL/FTS5** |

---

## Core Design

### 1. First Principle: Attention Budget

Resido formalizes session context management as **online weighted variable-size paging with lossy compression and lossless pointers**:

- **Every token pays rent.** Process payloads (raw tool dumps, failed attempts, superseded hypotheses) do not belong in the resident window once consumed.
- **Process is disposable; conclusions must survive.** Before folding a span, Resido extracts typed semantic slots (`GOAL`, `CONSTRAINT`, `DECISION`, `FACT`, `LESSON`, `OPEN`) and archives raw spans behind O(1) source pointers.
- **Asymmetric penalty ($\lambda_2 \gg \lambda_1$).** Violating a single hard constraint costs far more than keeping a few extra tokens. Therefore, Resido physically separates the resident prompt into two layers:
  1. **Constitutional Kernel** — immutable/append-only invariants (`GOAL`, hard `CONSTRAINT`, user-locked rulings, active must-keep work items). Never evicted on focus shifts.
  2. **Focal Working Set** — dynamically paged under a strict token cap (default `2,500 tok`), with cold facts paged back in on cue.

---

### 2. Foldable-Span SNR Trigger & Cold-Start Governance (`0.35 ms`, Zero LLM)

Fixed turn counters (`every 6 turns`) fail in production: a single tool storm dumps 40k–80k tokens while incrementing turn count by `+1`; six terse approvals (`"ok / proceed"`) shouldn't trigger folding; and process restarts wipe in-memory counters.

Naive raw-SNR triggers also fail in two ways:
1. **Small-denominator trap**: Turn 1 has a 15-word user prompt + a 2,500-token file read → `SNR < 1%`. Folding immediately destroys working context before intent stabilizes.
2. **High-SNR blind spot**: 20+ turns of pure prose architecture design keep `SNR > 0.75` until the session crashes into the host's hard compaction wall.

Resido solves both with a **stateless, zero-LLM 3-arm trigger evaluated strictly over the foldable span** (`shadow`, excluding protected `system` prompts and the most recent `keepRecentTurns` user turns):

$$\text{SNR}(\text{shadow}) = \frac{T_{\text{sig}}}{\max(1,\; T_{\text{sig}} + T_{\text{noise}})}, \qquad T_{\text{new\_fold}} = \max(0,\; T_{\text{sig}} + T_{\text{noise}} - T_{\text{checkpoint}})$$

- **Signal ($T_{\text{sig}}$)**: user messages, visible assistant conclusions (excluding raw reasoning traces), existing structured checkpoints, and compact tool headers.
- **Noise ($T_{\text{noise}}$)**: stale host re-injections (`skill-catalog`, expired runtime blocks), consumed oversized tool outputs, and duplicate payloads detected via O(1) head/tail fingerprinting.
- **Stateless hysteresis**: Because prior checkpoints count as signal rather than noise, $T_{\text{noise}}$ and $T_{\text{new\_fold}}$ mathematically equal the net delta since the last fold—**zero drift across restarts, no volatile counters**.

**Three-arm disjunction** (with 60s cooldown and delta debounce):
1. **`snr-degraded`**: `¬coldStart ∧ SNR < 0.35 ∧ T_noise ≥ 5,000 tok`
2. **`snr-coldstart`**: `coldStart ∧ (T_noise ≥ 3,500 tok ∨ T_fold ≥ 8,000 tok)`
3. **`capacity-ceiling`**: `T_new_fold ≥ 18,000 tok ∨ capRatio ≥ 0.42` *(acts proactively ahead of typical 50% host walls)*

**Three explicit cold-start regimes**:
- **Cold-Start A (Fresh short session)**: Protected by `keepRecentTurns=2` and noise/volume floors—zero premature folds.
- **Cold-Start B (Restarted long session)**: Scans live surface on the first user turn and establishes a baseline immediately—zero waiting.
- **Cold-Start C (Early-turn tool storm)**: If Turn 1 generates `≥15,000 tok` of noise, dynamically contracts `keepRecentTurns` to `1` once Turn 2 begins (folding closed Turn 1 while keeping live Turn 2 verbatim), coordinated via a shared in-flight lock with the **intra-turn tool pruner** and **sub-turn segmented compactor**.

---

### 3. Constitutional Invariants & Zero-Drift Delta Distillation

#### Two-Tier Constitutional Protection + Fail-Closed Gate
Real deployments proved that relying solely on humans to click "Lock" leaves guardrails idle (`user_locked = 0`). Resido combines manual locks with **zero-touch automatic protection**:

- **Tier 0a (`user_locked`)**: Manually pinned invariants. Physically undroppable by LLM distillation.
- **Tier 0b (`auto_protected`)**: Hard constraints are auto-protected on Turn 1; `constraint` / `decision` items surviving `≥2` folds auto-protect and bypass the 2,500-token working-set eviction cap; items surviving `≥3` folds auto-promote to `scope='project'` strictly bound to normalized `project_key` (**100% same-project inheritance, 0.0% cross-project leakage**).
- **Sub-Millisecond Outbound Gate (`0.68–0.94 ms` avg, `1 ms` p95)**: Before every `pre-step`, Resido runs a 6-criterion deterministic check verifying that `user_locked ∪ auto_protected` invariants and active session must-keep items are intact on the outbound prompt.

#### Incremental Delta Distillation (`O(|Δ|)` instead of `O(|M|)`)
Re-summarizing the entire working set on every fold causes latency to grow linearly and introduces compounding semantic drift (`16.7% DR` in just 3 stages).

Once `≥3` active memories exist, Resido switches automatically to an **Incremental Delta Protocol**:
- Existing slots are addressed by short IDs (`M1..Mn`); the distillation model emits only `keep` / `update` / `add` / `drop` operations.
- `user_locked` items cannot be dropped; `auto_protected` items default to implicit `keep` unless explicitly superseded.
- Head-tail anchored input (`buildDistillInput`) reserves dedicated quota for early user turns so Day-0 tool floods cannot crowd out opening constraints.
- Background pre-distillation runs during user think-time for `<30 ms` zero-wait cache hits on the next turn.

#### 3-Channel Push Auto-Recall & Verifiable Provenance (`1.03–2.01 ms`, Zero LLM)
Folding out without paging back in is only half a memory system. On `pre-step`, Resido runs zero-LLM hybrid retrieval (**SQLite FTS5 + CJK 2-gram + semantic `tags`**) across three channels:
1. **`direct`**: Cue-matched recall on turn entry (`≤500 tok` cap, 70% on-screen deduplication).
2. **`focus-augmented`**: Triggered on continuation phrases (e.g., *"continue / review"*), strictly skipping small talk (`0.0% FPR`).
3. **`tool-discovery`**: Captures newly read/written code identifiers during mid-turn steps (`step 2..6`, `≤280 tok`, at most once per turn).

Every injected item tracks closed-loop citation (`cited`) against the subsequent assistant reply, links to O(1) source spans, and is protected by write-before APFS `clonefile` COW snapshots for instant rollback.

---

## Architecture

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                         Host Agent Runtime (Node 24+)                     │
│                                                                           │
│  user/message ──► [snr.js  0.35 ms, 0-LLM] ──► 3-Arm Stateless Trigger    │
│  pre-step     ──► [gate.js 0.9 ms, 6-rule] + [recall.js 1–2 ms, 3-ch]     │
│  in-turn      ──► [pruner.js] ◄── shared lock ──► [sub-turn compactor]    │
│                           │                                               │
│                           ▼ (async, non-blocking + idle pre-distill)      │
│              [distill.js + llm_distill.js (Delta M1..Mn protocol)]        │
│                   │ COW write-before snapshot          │ context refresh  │
│                   ▼                                    ▼                  │
│   ┌─────────────────────────────────┐   ┌──────────────────────────────┐  │
│   │  ledger.db (built-in node:sqlite)│   │  Workbench & Host Surfaces   │  │
│   │  WAL + FTS5 + 6 core tables     │◄─►│  • 4-view Workbench UI       │  │
│   │  memories / checkpoints / gate  │   │  • 7 native agent tools      │  │
│   │  recall / curation / provenance │   │  • REST API (/v2/*)          │  │
│   └─────────────────────────────────┘   └──────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────────────┘
```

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

- **Push Auto-Recall**: `Recall@4 = 91.7%` *(44/48)*, False Positive Rate `FPR = 0.0%` *(0/28 on confirmations/irrelevant prompts)*.
- **Peak Single-Turn Flattening**: Worst-case session peak dropped from `867,733 tok` (cross-turn + pruner) to `110,775 tok` (`-87.2%`).

### 2. Live E2E Multi-Stage Distillation & Drift (`deepseek-v4-flash`, Zero Pre-Seeded Memory)

3 consecutive live compression/distillation stages → 6 early-stage canary drift checks (`DR`) → 10 E2E QA & constraint compliance tests (see [`e2e_drift_eval_2026-12-05T01-28-30.md`](./contextledger-eval/reports/e2e_drift_eval_2026-12-05T01-28-30.md)):

| Arm | E2E Pass | Rubric | Cumulative Drift (DR) | QA Prompt Tokens | Distill Tokens | **Net Total Savings** | Cumulative Distill Time |
|---|---:|---:|---:|---:|---:|---:|---:|
| `raw-full` | 9/10 *(90.0%)* | 90.0% | 0.0% | 90,964 | 0 | 0.0% | 0 ms |
| `official-live-summary` *(same model)* | 9/10 *(90.0%)* | 90.0% | 0.0% | 6,344 | 4,676 | 86.1% | 6,729 ms |
| `resido-full-rewrite` *(legacy full rewrite)* | 7/10 *(70.0%)* | 87.3% | 16.7% | 7,064 | 7,823 | 81.0% | 15,242 ms |
| **`resido-delta` *(incremental M1..Mn)*** | **10/10 (100.0%)** | **100.0%** | **0.0%** | **6,820** | **5,749** | **83.8%** | **8,972 ms** |

Key takeaways:
- Switching from full-rewrite to **Delta distillation** cut Stage-3 distillation time by **3.2×** (`8,816 ms → 2,759 ms`), reduced total distillation latency by **-41.1%**, and eliminated compounding drift (`16.7% → 0.0%`).
- By Stage 3, `official-live-summary` had already lost the rationale behind a superseded Redis decision and could not enforce external must-keep invariants (`E10`).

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
| Single-file SQLite cold start (Schema v7) | **4 KB · 27.5 ms** *(replaced 15,764 fragmented files / 209.5 MB)* |

---

## Repository Layout & Quick Start

### Prerequisites

- **Node.js ≥ 24.0.0** (uses built-in `node:sqlite` with WAL + FTS5; zero external npm dependencies required to run the core engine and tests).

### Directory Structure

```text
resido/
├── packages/contextledger/   # Core v2 engine (pure Node 24 + node:sqlite), 4-view workbench UI, & 24 v2 test suites
│   ├── lib/                  # snr.js, store.js, distill.js, llm_distill.js, gate.js, recall.js, pruner.js, workset.js, ...
│   ├── core/                 # paths.js, tools.js (7 native SQLite agent tools)
│   ├── src/client/           # Modular 4-view workbench frontend sources (01..08)
│   ├── scripts/              # build-client.mjs deterministic bundle sync
│   └── tests/                # v2 regression test suites (smoke_v44..smoke_v66)
├── contextledger-eval/       # Decoupled replay, live QA, and multi-stage drift benchmarks + verified reports
└── docs/paper/               # Technical paper (v0.1–v0.5)
```

### Run Verification & Benchmarks Locally

```bash
git clone https://github.com/ziyingzhishang/resido.git
cd resido

# 1. Syntax check all JS/MJS modules + verify client.js bundle sync
npm run check

# 2. Run all 24 v2 smoke & regression test suites (zero external dependencies)
npm test

# 3. Run the offline QA rubric oracle (zero API cost)
npm run eval:offline
```

To run the live multi-stage drift & QA benchmarks against any OpenAI-compatible endpoint:

```bash
CL_EVAL_API_URL="https://<your-endpoint>/v1/chat/completions" \
CL_EVAL_API_KEY="<your-api-key>" \
CL_EVAL_MODEL="deepseek-chat" \
  node contextledger-eval/e2e_drift_eval.mjs --live
```

---

## Honest Limitations & Roadmap

We prefer publishing exact boundaries over hand-waving:

1. **Modular npm distribution (v0.2)**: This initial v0.1 open-source release preserves the battle-tested `packages/contextledger/` internal paths so every regression test and benchmark runs cleanly out of the box. Next milestone: extract standalone `@resido/core` (host-agnostic governance kernel), `@resido/mcp` (standard MCP server for Claude Code / Codex / Cursor), and `resido` CLI.
2. **Cross-family & ultra-long blind evals**: Live E2E benchmarks are currently validated on `deepseek-v4-flash` (3-stage continuous distillation + 14-question QA). Expanding to 10–30 stage blind coding benchmarks across Claude, GPT, and open-weight long-context models is next.
3. **Keep the core simple until scale demands complexity**: At hundreds of memory items per workspace, Delta distillation + Tier-0 auto-protection already achieves `0.0% DR`. Heavier graph diffusion (RWR/Leiden) and background LLM "dreaming" verification are intentionally gated behind scale thresholds rather than forced onto small local databases.
4. **Sub-turn cooldown vs. KV-cache trade-off**: Optimizing intra-turn compaction cooldown (currently 90s default) jointly with provider prompt-cache hit rates remains an active calibration item.

---

## Technical Paper & History

Resido originated as **ContextLedger**, documented in the full technical paper [`docs/paper/ContextLedger_论文.md`](./docs/paper/ContextLedger_论文.md):  
*Attention-Budget-Aware Session Context Governance: Architecture and Core Algorithms* (v0.1–v0.5).

---

## License

[MIT](./LICENSE)
