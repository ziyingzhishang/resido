# Resido Design & Principles

**English** | [简体中文](./design.zh-CN.md) · [Back to README](../README.md)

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

![Resido Production Runtime, Delta v2 Rollback & Three-Package Topology](./paper/figures/fig3-v2-runtime-delta-rollback.en.svg)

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

## Current Progress & Milestones

Resido's core runtime has completed **v0.6.0 (Ports & Adapters Core, Native `@resido/claude` Plugin, DSH Official API & ASAR Contract Gate, Phase 2 Legacy Config Sunset, FTS5 Recall 7–15× Speedup, 12-Stage Multi-Model Drift Eval, Full 5-Locale UI Zero-CJK Hardcoding, plus v0.5.0 KV-Aware Pruner, Schema v12 Closed-Loop Telemetry, Tier 0.5 & Zero-Copy Rollback)** inside **DeepSeek Harness (DSH)** and **Claude Code**, ships with a **zero-dependency Stdio MCP Server + Lifecycle Hooks & `inspect` CLI (`@resido/mcp`)** for universal AI agents, and is verified in CI by **51 automated regression suites (`claude/smoke_claude_plugin` + `core/smoke_core_*` + `smoke_v44`–`smoke_v85` + `smoke_mcp`)** plus zero-PII public reproducible benchmarks (`npm run bench:public`, `npm run bench:longmem`, `npm run eval:drift`).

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
| **DSH Dual-Mode 5-Language Workbench (`@resido/dsh`)** | ✅ Done | Modular frontend (10 sources under `src/client/01..08.js`, incl. `04-session-cockpit.js` and `07a-legacy-banner.js` → `client.js` with SHA-256 `src-manifest`) with full **5-language i18n (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`, 1,365 keys/locale)**, 12 CSRF/Origin-guarded `/api/resido/v2/*` routes, Tier 0.5 active plan viewer, cockpit anti-false-warn quiet/KV-deferred pills, Token-native semantic pruner simulator, elastic/KV & plan-protection toggles, multi-turn ROI accounting, 7 pure-SQLite agent tools (`resido_*`), subagent push-first inheritance, host instruction read-only mirror. |
| **Published npm Packages (`@resido/*`)** | ✅ Ready (`0.6.0`) | `@resido/core`, `@resido/mcp`, `@resido/dsh`, and `@resido/claude` (zero external runtime deps), gated in CI by **51/51 test suites**, `verify:dsh` / `verify:claude`, 12-stage drift regression, public benchmark `--assert` gates, and isolated `/tmp` tarball install checks (`npm run pack:verify`). |

---

## Honest Limitations & Roadmap

1. **Cross-family & ultra-long blind evals**: Live E2E benchmarks are currently validated on `deepseek-v4-flash` (3-stage continuous distillation + 14-question QA). Expanding to 10–30 stage blind coding benchmarks across Claude, GPT, and open-weight long-context models is next.
2. **Keep the core simple until scale demands complexity**: At hundreds of memory items per workspace, Delta v2 + Tier-0 auto-protection already achieves `0.0% DR`. Heavier graph diffusion (RWR/Leiden) and background LLM "dreaming" verification stay gated behind scale thresholds rather than bloating small local databases.
3. **Sub-turn cooldown vs. KV-cache calibration**: Joint tuning of intra-turn compaction cooldown (default 90s) against provider prompt-cache hit rates remains an active measurement track (now instrumented via Schema v9/v10 real `usage` & KV ROI tracking).
