# Resido Architecture & Source Guide

**English** | [简体中文](./architecture.zh-CN.md) · [Back to README](../README.md) · [Contributing](../CONTRIBUTING.md)

This document maps the 3-package monorepo, data flows, SQLite Schema v10 layout, and regression test suites so new contributors can locate and modify any subsystem in minutes.

---

## 1. Three-Package Monorepo Topology

```text
                ┌──────────────────────────────────────────────┐
                │                 @resido/core                 │
                │  Host-agnostic Node 24 + node:sqlite kernel  │
                │  store · snr · workset · recall · compact    │
                │  llm_distill · tokens · mustkeep · paths     │
                └──────────────┬────────────────┬──────────────┘
                               │                │
               ┌───────────────▼───────┐  ┌─────▼──────────────────────────┐
               │      @resido/mcp      │  │          @resido/dsh           │
               │  Zero-dep Stdio MCP   │  │   DeepSeek Harness Plugin      │
               │  8 tools · 3 res ·    │  │   distill · gate · pruner ·    │
               │  2 prompts (JSON-RPC) │  │   subagent · live_sync ·       │
               │  Claude / Cursor /    │  │   v2_api · 4-view 5-lang UI    │
               │  Codex / Antigravity  │  │   7 auto-registered tools      │
               └───────────────────────┘  └────────────────────────────────┘

                ┌──────────────────────────────────────────────┐
                │                     eval/                    │
                │  Decoupled benchmarks (zero runtime import)  │
                │  replay_bench · live_llm_eval · e2e_drift    │
                └──────────────────────────────────────────────┘
```

- **Hard boundary 1**: `@resido/core` has zero host-specific code and zero third-party runtime dependencies.
- **Hard boundary 2**: `eval/` imports `@resido/core` read-only for benchmarking and is never imported by production packages.

---

## 2. Online Hot-Path Flow (`<3 ms`, Zero LLM)

Inside `@resido/dsh` (and via equivalent tool calls in `@resido/mcp`), every agent turn passes through four sub-millisecond middleware stages:

1. **Sub-Turn Compaction & Intra-Turn Tool Pruner (`agent/pre-step`)**:
   - Checks if a runaway single turn needs segmented folding (`selectSubTurnShadowSpan`) or if older consumed tool outputs exceed `thresholdChars` (`pruner.js`), mutually excluding any in-flight async distillation (`isSessionDistilling`).
2. **6-Criterion Outbound Constitutional Gate (`agent/pre-step`, `~1 ms`)**:
   - Verifies Tier-0a (`user_locked`), Tier-0b (`auto_protected`), open workitems (`mustKeep`), working-set token budget, redundancy, and recent-turn retention.
3. **3-Channel Push Auto-Recall & Live Sync (`agent/pre-step`, `1–2 ms`)**:
   - Injects `<resido-recall>` blocks (`direct`, `focus-augmented`, or `tool-discovery`) from archived/shared pools via FTS5 + CJK 2-gram + semantic tags, weighted by Bayesian citation feedback.
   - Delivers newly created/locked manual rules immediately via `<resido-live-memory hash="...">` when no checkpoint exists yet.
   - On subagent step 1, injects a compact parent working set (`<resido-parent-workset>`, `≤900 tok`).
4. **SNR Probe & Delta v2 Distillation (`session/event`, `0.35 ms` probe / async LLM)**:
   - Evaluates Foldable-Span SNR + 3 cold-start regimes (`snr.js`).
   - When triggered, captures a pre-fold SQLite snapshot (`memories_snapshot_json`) + async APFS COW transcript snapshot, runs incremental Delta v2 (`M1..Mn` `keep / drop / replace / add`), commits via native compaction protocol, and records real LLM `usage` (`cachedInputTokens`) for KV-cache ROI accounting.

---

## 3. SQLite Schema v10 Quick Reference (`@resido/core/store`)

Single-file SQLite (`WAL` + `FTS5` + automatic `WAL TRUNCATE`), default path `~/.dsh/resido/data/resido.db` (auto-reusing legacy `~/.dsh/contextledger/data/ledger.db` if present):

| Table | Purpose | Key Columns |
|---|---|---|
| `memories` | Structured working memory & evolution chain | `id`, `session_id`, `scope` (`session`/`project`/`global`), `project_key`, `slot` (7 types), `content`, `tags`, `status`, `user_locked`, `auto_protected`, `survival_count`, `supersedes_id`, `source_seqs`, `recall_hits`, `recall_cites` |
| `memories_fts` | FTS5 virtual full-text index | Synced via triggers on `memories`; paired with CJK `LIKE` fallback |
| `checkpoints` | Fold & prune audit trail + reversible state | `id`, `session_id`, `trigger_source`, `distill_mode`, `status`, `before_tokens`, `after_tokens`, `snr_before`, `llm_input_tokens`, `llm_output_tokens`, `llm_cached_tokens`, `usage_source`, `memories_snapshot_json`, `snapshot_path`, `diff_json` |
| `gate_events` | Outbound 6-criterion gate telemetry | `session_id`, `verdict`, `count`, `reasons_json`, `criteria_json`, `check_ms` (7-day rolling cap) |
| `recall_events` | Push recall funnel & citation loop | `id`, `session_id`, `cue` (secret-redacted), `candidate_count`, `hit_count`, `injected_tokens`, `cited`, `cited_count`, `skip_reason` |
| `curation_log` | Human/AI mutation audit & atomic undo stack | `memory_id`, `session_id`, `op`, `before_json`, `after_json` |
| `session_snapshots` | Live pressure/SNR cache across restarts | `session_id`, `model`, `turns`, `pressure_tokens`, `pressure_ratio`, `snr` |

---

## 4. DSH Frontend Architecture (`packages/dsh/src/client/`)

Never edit `packages/dsh/client.js` directly. It is deterministically assembled by `packages/dsh/scripts/build-client.mjs` from 8 source modules + 5 locale dictionaries (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`):

- `01-constants.js` — i18n runtime, host locale sync, storage keys (`resido-*` with `cl-v2-*` fallback)
- `02-styles.js` — Singleton host-token CSS (`--dsw-alias-*`, `--dsh-frame-top-clearance`, Container Queries)
- `03-utils.js` — `apiJson` with `AbortController`, formatters, `PaginationBar`
- `04-cockpit.js` — Global Cockpit (KPIs, KV-ROI, live SNR quadrant, multi-granularity trend buckets, session drawer)
- `05-workspace.js` — Session Workspace (health bar, 6-criteria strip, WYSIWYG memory curation, Diff, source viewer)
- `06-timeline.js` — Operations Timeline (same-ms composite cursor pagination, noise filter, one-click rollback)
- `07-settings.js` — Policy editor, distillation model selector, cold-session discovery & import
- `08-workbench.js` — Cordis slot registration (`sidebar.panellist`, `conversation.view`, `sidebar.right.pane.tab`)

---

## 5. Regression Test Suite Index (25 Suites)

All suites run via `npm test` (`scripts/run-tests.mjs`) in ~3 seconds total:

| Group | Suites | Coverage |
|---|---|---|
| **Core Storage & Pipeline** | `smoke_v44`–`smoke_v50` | SQLite WAL/FTS5, SNR trigger, pruner × distill lock exclusion, dedup, Cockpit API & 4-view UI |
| **Compaction & Subagents** | `smoke_v51`–`smoke_v56` | Pre-distill, sub-turn compaction, subagent push-first + eval oracle, auto-protect + cold sessions, `project_key` isolation, system session filtering |
| **Delta, MustKeep & Live Sync** | `smoke_v57`–`smoke_v60` | Delta distillation & 3-channel recall, `mustkeep` scoping, host instruction mirror & live sync, gate false-positive fixes |
| **Phase 1–3 Hardening & Spec** | `smoke_v61`–`smoke_v66` | Schema v7–v10, client hydration & `dispose()`, Delta v2 lineage (`supersedes_id`), KV-ROI & `tokens.js`, Bayesian feedback & dual-state rollback, CSRF/redaction/dual-track naming/DSH spec/Format-1 market index |
| **Universal MCP Server** | `packages/mcp/tests/smoke_mcp.mjs` | 28 E2E JSON-RPC 2.0 stdio assertions (NDJSON + `Content-Length`, 8 tools, 3 resources, 2 prompts) |
