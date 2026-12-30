# Resido Architecture & Source Guide

**English** | [简体中文](./architecture.zh-CN.md) · [Back to README](../README.md) · [Contributing](../CONTRIBUTING.md)

This document maps the 4-package monorepo, data flows, SQLite Schema v13 layout, and a snapshot of the regression test suites so new contributors can locate and modify any subsystem in minutes.

---

## 1. Three-Package Monorepo Topology & Production Runtime

![Resido v0.6 / v0.3 Production Runtime, Zero-Copy Rollback & Three-Package Topology](./paper/figures/fig3-v2-runtime-delta-rollback.en.svg)

- **Hard boundary 1**: `@resido/core` has zero host-specific code and zero third-party runtime dependencies (DSH `superagent-mode` decoupled via `MustKeepProvider`, enforced by `scripts/check-all.mjs` G6).
- **Hard boundary 2**: `eval/` imports `@resido/core` read-only for benchmarking and is never imported by production packages.
- **Wave D Modular Split & Unified Config Registry (`@resido/core/config`)**:
  - Unified `settings.json` (`schemaVersion: 1`) + `SETTINGS_BOUNDS` SSOT + `statSig`/`atomicWriteFileSync`/`boundMap`/`boundSet` hot-path primitives.
  - 3 former god files split acyclically: `store.js` → `store_memories.js` / `store_memories_ops.js` / `store_events.js`; `v2_api.js` → `v2_api_sessions.js` / `v2_api_memories.js` / `v2_api_settings.js` / `v2_api_cockpit.js`; `distill.js` → `distill_rewrite.js` / `distill_pipeline.js` / `distill_predistill.js` / `distill_adopt.js`.
  - DSH adapter isolated in `packages/dsh/lib/dsh_mustkeep_provider.js`; structured protocol anchors (`source.residoMeta`, `<!-- resido:meta ... -->`, `<!-- resido:exec ... -->`) added in `compact.js` & `execution.js`.
- **Legacy Flat Config 3-Phase Sunset**: Phase 1 (`v0.5.x`, completed) dual-read bridge → Phase 2 (`v0.6.0–v0.7.x`, current, ≥90-day deprecation window) default `RESIDO_LEGACY_CONFIG_MIRROR=0`, non-blocking deprecation warning in `inspect`/UI + `migrateLegacyConfigs({ archive: true })` → Phase 3 (`v1.0.0`) final startup auto-migration to `.legacy-config-backup/` and full removal of the 11 legacy policy readers (`plugin_gate`, `distill_status.json`, `.auto-prune.json` stay separate runtime files).
- **Wave 11–17 Additions**: Schema v13 entity co-occurrence graph & bi-temporal recall (`@resido/core/memory-graph`), optional zero-dep HTTP `EmbeddingPort` + RRF hybrid recall (`@resido/core/embedding-http`), provider-aware KV pricing/change-point gating + bidirectional `fold ↔ prune ↔ sub-turn` cooldowns (`@resido/core/kv-profile`), unified read-only `runStoreDoctor` (`@resido/core/doctor`), memory hygiene governance (`diagnoseMemoryHygiene` / `applyMemoryHygiene`), Claude Code `Stop` closed-loop hook (`@resido/claude/src/stop_capture.js`), and modular backend splits (`llm_distill_{parse,input}.js`, `snr_metrics.js`, `store_{sessions,analytics_roi,memories_delta}.js`).
- See also the [Three-Plane Attention-Budget Architecture](./paper/figures/fig1-attention-budget-architecture.en.svg) and [Foldable-Span SNR Trigger Diagram](./paper/figures/fig2-snr-trigger-coldstart.en.svg).

---

## 2. Online Hot-Path Flow (`<3 ms`, Zero LLM)

Inside `@resido/dsh` (and via equivalent tool calls in `@resido/mcp`), every agent turn passes through four sub-millisecond middleware stages:

1. **Sub-Turn Compaction & Intra-Turn Tool / Screenshot Pruner (`agent/pre-step`)**:
   - Checks if a runaway single turn needs segmented folding (`selectSubTurnShadowSpan`, hard-protecting the active turn's opening user reference image via `protectUserTurnImages`), offloads stale consumed `tool/result` screenshots via native `image/offload` (`pruner.js` + `@resido/core/media`), and prunes oversized consumed text tool outputs while mutually excluding in-flight async distillation (`isSessionDistilling`).
2. **6-Criterion Outbound Constitutional Gate (`agent/pre-step`, `~1 ms`)**:
   - Verifies Tier-0a (`user_locked`), Tier-0b (`auto_protected`), open workitems (`mustKeep`), working-set token budget, redundancy, and recent-turn retention.
3. **Push Auto-Recall (`fts` / `entity-graph` / `fts+entity-graph` / `bitemporal` / `rrf-hybrid`) & Live Sync (`agent/pre-step`, `1–2 ms`)**:
   - Injects `<resido-recall>` blocks decoupling trigger `anchorMode` (`direct`, `focus-augmented`, or `tool-discovery`) from actual retrieval `channel` (`fts`, `entity-graph`, `fts+entity-graph`, `bitemporal`, `embedding`, `rrf-hybrid`), weighted by Bayesian citation feedback.
   - Delivers newly created/locked manual rules immediately via `<resido-live-memory hash="...">` when no checkpoint exists yet.
   - On subagent step 1, injects a compact parent working set (`<resido-parent-workset>`, `≤900 tok`).
4. **Multimodal SNR Probe, Delta v2 Distillation & Zero-Copy Rollback (`session/event`, `0.35 ms` probe / async LLM)**:
   - Evaluates Foldable-Span SNR (including vision-token `mediaNoiseTokens` & `maxShadowImages` cap) + 3 cold-start regimes (`snr.js` + `media.js`).
   - When triggered, captures a pre-fold SQLite snapshot (`memories_snapshot_json`) + logical `pre_fold_seq` with **0-byte transcript copy** (`rollbackMode="zero-copy"`), runs incremental Delta v2 (`M1..Mn` `keep / drop / replace / retire / add`) under **Strict 6-Slot Schema v2** (`goal` [1], `constraints` [≤6], `decisions` [≤5], `verified_state` [≤5], `open_questions` [≤5], `next_action` [1]) preserving image placeholders & `ref` pointers, commits via native compaction protocol (defaulting B-path official compaction to `officialMode="structured-schema"` when structured memories exist), and records real LLM `usage` (`cachedInputTokens`). On explicit rollback, `zstd_rollback.js` performs fail-closed Zstd frame-level truncation (including 200 ms coalesced mixed-frame surgical splitting) with a tiny `.tail.zstd` delta backup.

---

## 3. SQLite Schema v13 Quick Reference (`@resido/core/store`)

Single-file SQLite (`WAL` + `FTS5` + `PRAGMA auto_vacuum = INCREMENTAL` on new DBs + automatic `WAL TRUNCATE` & bounded retention via `DEFAULT_RETENTION_CONFIG`), default path `~/.dsh/resido/data/resido.db` (auto-reusing legacy `~/.dsh/contextledger/data/ledger.db` if present). Tiered retention keeps steady-state DB size bounded (`skipped` checkpoints >3 d pruned; `50/session` & `1,500` global checkpoint cap; `memories_snapshot_json` kept for latest `3/session` & `7 d`; `working_set`/`diff_json` kept for latest `10/session` & `14 d`; inactive `>30 d` session active memories archived; `project` active memories capped at `30/project_key` while `user_locked=1` stays 100% exempt; `curation_log` 30 d / `1,500` cap keeping newest `200`; non-blocking `PRAGMA incremental_vacuum(128)`):

| Table | Purpose | Key Columns |
|---|---|---|
| `memories` | Structured working memory & evolution chain | `id`, `session_id`, `scope`, `project_key`, `slot`, `content`, `tags`, `status`, `user_locked`, `auto_protected`, `survival_count`, `supersedes_id`, `source_seqs`, `recall_hits`, `recall_cites`, `event_time`, `valid_from`, `valid_to`, `fact_key` |
| `memory_entities` | Co-occurrence entity graph index (Schema v13; ephemeral `progress`/`next_step` archived GC after 1 d, durable after 14 d) | `memory_id`, `entity_key` |
| `memory_embeddings` | Lazy vector cache (created only when `embedding.enabled=true`) | `memory_id`, `model_id`, `content_hash`, `vec_json`, `updated_at` |
| `kv_defer_events` | Lazy KV-cache deferral telemetry (`pruner` / `image-offload` / `snr` / `sub-turn`) | `id`, `session_id`, `kind`, `reason`, `model`, `saved_est`, `created_at` |
| `memories_fts` | FTS5 virtual full-text index | Synced via triggers on `memories`; paired with CJK `LIKE` fallback |
| `checkpoints` | Fold, prune & offload trail + reversible state | `id`, `session_id`, `trigger_source`, `distill_mode`, `status`, `before_tokens`, `after_tokens`, `snr_before`, `llm_input_tokens`, `llm_output_tokens`, `llm_cached_tokens`, `usage_source`, `memories_snapshot_json`, `snapshot_path`, `pre_fold_seq`, `rollback_kind`, `diff_json` |
| `gate_events` | Outbound 6-criterion gate telemetry | `session_id`, `verdict`, `count`, `reasons_json`, `criteria_json`, `check_ms` (7-day rolling cap) |
| `recall_events` | Push recall funnel & citation loop | `id`, `session_id`, `cue` (secret-redacted), `candidate_count`, `hit_count`, `injected_tokens`, `cited`, `cited_count`, `skip_reason` |
| `curation_log` | Human/AI mutation audit & atomic undo stack | `memory_id`, `session_id`, `op`, `before_json`, `after_json` |
| `session_snapshots` | Live pressure/SNR cache across restarts | `session_id`, `model`, `turns`, `pressure_tokens`, `pressure_ratio`, `snr` |

---

## 4. DSH Frontend Architecture (`packages/dsh/src/client/`)

Never edit `packages/dsh/client.js` directly. It is deterministically assembled by `packages/dsh/scripts/build-client.mjs` from **16 source modules** + 5 locale dictionaries (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`, 1,378 keys/locale), including split `03b-canvas-stock.js`, `03c-canvas-charts.js`, `04a-cockpit-widgets.js`, `06b-settings-controls.js`, `07a-legacy-banner.js`, and `07c-settings-panes.js`.

- `01-constants.js` — i18n runtime, host locale sync, storage keys (`resido-*` with `cl-v2-*` fallback)
- `02-styles.js` — Singleton host-token CSS (`--dsw-alias-*`, `--dsh-frame-top-clearance`, Container Queries)
- `03-utils.js` — `apiJson` with `AbortController`, formatters, `PaginationBar`
- `04-cockpit.js` — Global Cockpit (KPIs, KV-ROI, live SNR quadrant, multi-granularity trend buckets, session drawer)
- `04-session-cockpit.js` — Single-Session Cockpit cards, split-track pulse chart, and live health pills
- `05-workspace.js` — Session Workspace (health bar, 6-criteria strip, WYSIWYG memory curation, Diff, source viewer)
- `06-timeline.js` — Operations Timeline (same-ms composite cursor pagination, noise filter, one-click rollback)
- `07-settings.js` — Policy editor, distillation model selector, cold-session discovery & import
- `07a-legacy-banner.js` — Non-blocking Phase 2 legacy config migration banner & inline `SettingsLoadState` error/retry card
- `08-workbench.js` — Cordis slot registration (`sidebar.panellist`, `conversation.view`, `sidebar.right.pane.tab`)

---

## 5. Regression Test Suite Index (snapshot; see `scripts/run-tests.mjs`)

All suites run via `npm test` (`scripts/run-tests.mjs`, auto-discovering **58 suites** across `claude/`, `core/`, `dsh/`, and `mcp/` incl. `smoke_v86`–`smoke_v89`).

| Group | Suites | Coverage |
|---|---|---|
| **Core Storage & Pipeline** | `smoke_v44`–`smoke_v50` | SQLite WAL/FTS5, SNR trigger, pruner × distill lock exclusion, dedup, Cockpit API & 4-view UI |
| **Compaction & Subagents** | `smoke_v51`–`smoke_v56` | Pre-distill, sub-turn compaction, subagent push-first + eval oracle, auto-protect + cold sessions, `project_key` isolation, system session filtering |
| **Delta, MustKeep & Live Sync** | `smoke_v57`–`smoke_v60` | Delta distillation & 3-channel recall, `mustkeep` scoping, host instruction mirror & live sync, gate false-positive fixes |
| **Phase 1–3 Hardening & Spec** | `smoke_v61`–`smoke_v66` | Schema v7–v10, client hydration & `dispose()`, Delta v2 lineage (`supersedes_id`), KV-ROI & `tokens.js`, Bayesian feedback & dual-state rollback, CSRF/redaction/dual-track naming/DSH spec/Format-1 market index |
| **Multimodal, Zero-Copy, Schema v2 & Bounded Storage** | `smoke_v67` | `@resido/core/media` (DSH/Anthropic/OpenAI/MCP), SNR vision tokens & image cap, active-turn user image protection, batched native `image/offload`, pure Node 24 Zstd frame rollback (incl. 200 ms mixed-frame split), Schema v11, **Strict 6-Slot Schema v2** (`DEFAULT_SLOT_CAPS`, `retire`, structured `schema` JSON, `officialMode="structured-schema"`), **4-layer bounded SQLite retention** (`auto_vacuum = INCREMENTAL`, tiered checkpoint payload pruning, stale-session archival, per-project cap), 5-language settings UI & API |
| **Universal MCP Server** | `packages/mcp/tests/smoke_mcp.mjs` | E2E JSON-RPC 2.0 stdio assertions (NDJSON + `Content-Length`, 8 tools incl. canonical Schema v2 slot aliases & `resido_workset` `schema` JSON, multimodal `resido_snr_check` & `pre_fold_seq`, 3 resources, 2 prompts) |
