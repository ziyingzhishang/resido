# Changelog

**English** | [简体中文](./CHANGELOG.zh-CN.md)

All notable changes to **Resido** (`@resido/core`, `@resido/mcp`, `@resido/dsh`, `@resido/claude`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.7.0] - 2026-12-30

Delivers Waves 11–16: SQLite Schema v13 entity graph & bi-temporal recall, optional zero-dep HTTP `EmbeddingPort` + RRF hybrid recall (with Settings UI & recall channel telemetry), provider-aware KV Cache + change-point gating with `kvDeferred` telemetry, default `toolProfile: "core"`, preset-first scrollable Settings UI, cross-host `@resido/mcp` / `@resido/claude` parity, unified `resido doctor`, G9 `.d.ts` coverage & zero-`any` gates, modular splitting of oversized files, memory hygiene governance & entity GC, sub-turn rolling pre-distill refresh, dead v1 branch removal, and graded hot-path catch observability.

### Added
- **Schema v13 Entity Graph, Bi-Temporal Recall & Echo Quarantine (`@resido/core/memory-graph`, `@resido/core/plan-parser`)**:
  - Idempotent Schema v13 migration adding `event_time`, `valid_from`, `valid_to`, and `fact_key` to `memories`, plus the `memory_entities` co-occurrence index with automatic backfill on existing DBs.
  - Added `quarantineSupersededEchoes()`, `queryEntityGraphRecall()`, `queryBiTemporalRecall()`, `normalizeFactKey()`, and plain-text execution-plan parsing wired into `execution.js` — lifting `LongMemEval --zero-meta` Clean Accuracy from **`55.0%` → `95.0%`** (`Stale = 0/15`; `oracle-meta = 100.0%`).
  - Wired optional `fact_key` and `event_time` through Delta v2 distillation (`llm_distill.js`) and `applyDistilledSlots()` (`store_memories.js`), automatically closing `valid_to`, indexing entities, and quarantining stale echoes on `replace` and matching-`fact_key` `add` while keeping `retainMem` metadata intact.
- **Zero-Dependency Optional HTTP `EmbeddingPort` & Lazy Vector Cache (`@resido/core/embedding-http`)**:
  - Added OpenAI-compatible `/v1/embeddings` adapter using Node 24 built-in `fetch` + bounded timeout (`2500ms`), default `enabled: false`, strictly fail-soft, stripping raw `apiKey` from `settings.json`, and lazily creating `memory_embeddings` only on first enabled call (no Schema v14 bump).
  - Wired optional async RRF hybrid recall (`evaluatePushRecallAsync`) into `@resido/dsh/lib/recall.js` (zero-overhead synchronous fast path when disabled).
- **Provider-Aware KV Profiles, Change-Point Gate & `kvDeferred` Telemetry (`@resido/core/kv-profile`)**:
  - Added provider KV pricing/gating profiles (`anthropic`, `deepseek`, `openai`, `default`), O(N) sliding-window task change-point detector, and periodic thrashing detector paired with `shouldDeferForProviderKv()` and `shouldDeferWarmImageOffload()`.
  - Propagated real session `model` into all 6 DSH `evaluateSnrTrigger`/`evaluateSubTurnTrigger` call sites and surfaced `kvProfile`, `changePointScore`, and `thrashingDetected` in `distill_status.json`, `/api/resido/v2/sessions/:id`, and `/resido why`.
  - Added lazy `kv_defer_events` storage (`recordKvDeferral`, `getKvDeferSummary`) with 60s-throttled DSH recording (`pruner`, `image-offload`, `snr`, `sub-turn`) and Cockpit Layer 3.1 `KV guard` footer display across all 5 locales (`1,378` keys/locale).
- **Native UX & Cross-Host Parity (`@resido/dsh`, `@resido/mcp`, `@resido/claude`)**:
  - Added `/resido pin [project] | forget | undo | why | handoff` in `@resido/dsh`.
  - Added Schema v13 `event_time`/`fact_key` on `resido_remember`/`resido_evolve`, entity-graph & bi-temporal recall (`channel`) on `resido_recall`, and `schemaVersion: 13` + `memoryEntitiesCount` on `resido_status` in `@resido/mcp`.
  - Added `pin | forget | handoff | statusline` CLI subcommands (cold-start read-only safe) and `CLAUDE.md`/`AGENTS.md` authority-rule deduplication on `PreCompact` in `@resido/claude`.
- **G9 `.d.ts` Export Coverage Gate (`scripts/check-all.mjs`)**:
  - Automated static verification ensuring every named export across all 20 `@resido/core` subpaths is declared in `packages/core/types/*.d.ts` (`0` missing exports).
- **Memory Hygiene Governance & Entity GC (Wave 14)**:
  - Added read-only `diagnoseMemoryHygiene()` (`dry-run` default) and explicit reversible `applyMemoryHygiene({ apply: true })` (`@resido/core/store`) strictly exempting `user_locked=1` rows; wired across `resido-mcp hygiene`, `resido-claude-hook hygiene` (cold-start zero-write safe), DSH `GET /api/resido/v2/hygiene` / `POST /api/resido/v2/actions { action: "run-hygiene" }`, and the Settings `MemoryHygieneBanner` across all 5 locales.
  - Added `pruneArchivedEntities()` + active-only DF/IDF scoring in `memory_graph.js`, switched `projectActiveMaxPerKey` eviction to citation-first order (`recall_cites DESC, updated_at DESC, survival_count DESC`), and allowed Delta `retirements` to retire non-locked non-hard-constraint pseudo-constraints.
- **Embedding Settings SSOT, Recall Channel Telemetry & Unified `resido doctor` (Wave 15)**:
  - DSH `GET/POST /api/resido/v2/settings` & Recall settings pane expose optional `embedding` config (Ollama / OpenAI presets, read-only `test-embedding` connectivity probe, raw `apiKey` strictly stripped); `recall_events` lazily records `channel` (`fts / entity-graph / bitemporal / embedding / rrf-hybrid`) surfaced in cockpit analytics & `resido-mcp inspect` without scanning `items_json` or bumping schema.
  - Added unified read-only `runStoreDoctor` (`resido-mcp doctor` / `resido-claude-hook doctor`, cold-start zero-write) checking SQLite `PRAGMA quick_check`, WAL ratio, entity archive ratio, hygiene issues, legacy configs, and sanitized embedding status.

### Changed
- **Default DSH `toolProfile: "core"`**: Registers 3 essential tools (`resido_recall`, `resido_remember`, `resido_status`) by default to cut short-session schema token tax by >60% (`toolProfile: "full"` preserves all 7 tools).
- **Preset-First Scrollable Settings UI**: Added `SettingsPresetHero` + collapsible `AdvancedSettingsDrawer` wrapped inside `.clst-scroll` (pinned top status bar and bottom save bar with smooth single vertical scrolling across light/dark themes).
- **Modular Splitting of 4 Oversized Files (Wave 13)**:
  - Split `03-utils.js` → `03-utils.js` (`541`) + `03b-canvas-stock.js` (`735`) + `03c-canvas-charts.js` (`546`).
  - Split `04-cockpit.js` → `04-cockpit.js` (`702`) + `04a-cockpit-widgets.js` (`719`).
  - Split `07-settings.js` → `06b-settings-controls.js` (`519`) + `07-settings.js` (`731`) + `07c-settings-panes.js` (`322`).
  - Split `packages/mcp/lib/handlers.mjs` → `handlers.mjs` (`793`) + `schemas.mjs` (`286`).
  - Tightened `.check-ratchet.json` `fileLineCeilings` from **15 → 11 files**; all 16 client modules rebuild cleanly via `build-client.mjs`.
- **Backend Modularization, Catch Grading & Zero-`any` Declarations (Wave 16A / 16B)**:
  - **W16A**: Removed dead `isV2Mode` / `!v2` / `"rules"` branches and unused imports across `packages/dsh/lib/distill*.js` (`distill.js` `810 → 796`), and split 4 oversized `@resido/core` modules with 100% identical named/default exports (`store_events.js` + `store_sessions.js`, `store_analytics.js` + pure-JS `store_analytics_roi.js`, `llm_distill.js` + `llm_distill_parse.js` + `llm_distill_input.js`, `snr.js` + `snr_metrics.js`). Tightened `.check-ratchet.json` `fileLineCeilings` from **11 → 6 files**.
  - **W16B**: Graded empty `catch {}` blocks across 10 core backend files (fail-soft with throttled/sanitized diagnostics for real failures, explicit reasoned degradation elsewhere; `maxEmptyCatches` **`188 → 102`**). Replaced all **162 `any` placeholders** across 14 `packages/core/types/*.d.ts` files with explicit types (`tsc --noEmit --strict`: 0 errors) and added G9 **`maxDtsAny: 0`** ratchet in `scripts/check-all.mjs`.

### Fixed
- Fixed Settings modal missing vertical scrollbar when expanding Advanced Settings and undefined `--cl-bg2`/`--cl-ink1` CSS tokens in preset cards.
- Cross-session constraint auto-promotion guard (eliminates single-session project pollution) & same-transaction `fact_key` echo dedup (`store_memories.js`).
- Sub-turn rolling pre-distill refresh (refreshes stale low-coverage `<65%` cache to cut `low-coverage` sync stalls, with `subTurnPreStats.rollingRefreshes` telemetry) & `snr-degraded` pre-LLM race guard (skips stale surface/turn-progressed calls at `0ms` without blocking `gate-deferred` persistence).
- Extracted `store_memories_delta.js` (`store_memories.js` `797 → 487` lines) with `rawReplacements` anti-pollution guard (prevents non-user Delta replacements from inheriting legacy `project/constraint` + `auto_protected=1` or inserting live tombstones) and tightened `.check-ratchet.json` `maxEmptyCatches` from `234 → 188`.
- Fixed `evaluateSnrTrigger`/`evaluateSubTurnTrigger` omitting `kvProfile`/`changePoint`/`thrashing` return metadata and reading `.provider` instead of `.id`.
- Fixed encapsulated store access in `embedding_http.js` and `v07_helpers.mjs` (added `countMemoryEntities`, `getCachedEmbedding`, `putCachedEmbedding` to `@resido/core/store`), plus `asksHistorical` checking `intent.beforeDate > 0`.
- Fixed `smoke_v86_wave11_v07.mjs` test fixture missing `gateStateFn: () => "on"` so the Anthropic warm high-write KV guard and `kvDeferred` recording are genuinely exercised.
- **Wave 13.5 real-data hardening**:
  - Unwrapped DSH object `payload.agent.model` in `resolveSessionModel` / `pruner.js` and sanitized `store.recordKvDeferral` to eliminate `"[object Object]"` breaking provider KV routing.
  - Added deterministic `groundEventTime(raw, sourceText)` validation in `memory_graph.js` + `llm_distill.js` (and stopped defaulting `event_time` to `now` on replacements in `store_memories.js`) so hallucinated LLM dates never pollute bi-temporal indexes.
  - Added `isRetirementTombstone()` and `isProgressOrFocusStatement()` guards in `store_conflict.js` + `store_memories.js` to block retired-constraint tombstones and reroute milestone receipts from Tier-0b `constraint` to `progress`.
  - Added mega-hub document-frequency filtering & IDF scoring to `queryEntityGraphRecall`, and emitted `changePoint`/`thrashing` telemetry across all providers (not only `highWritePenalty`).

---

## [0.6.0] - 2026-12-28

Consolidates the previously unreleased `0.5.2` doc/asset polish and `0.5.3` alignment work (Waves 1–6 & Phase 0) with Waves 7–10.

### Added
- **Ports & Adapters Core Architecture (`@resido/core/ports`, `@resido/core/tools`)**:
  - Added host-agnostic port contracts (`HostAdapter`, `MemoryStorePort`, `HostStatePort`, `SessionContextPort`, `TokenMeterPort`, `AuthoritySourcePort`) with zero DSH host coupling in `@resido/core/src/*` (enforced by G6 ratchet `coreDshCouplingAllowlist: []`).
- **Native Claude Code Plugin (`@resido/claude`) & Automated Verifier (`verify:claude`)**:
  - Added standalone plugin package with official `.claude-plugin/plugin.json`, `hooks/hooks.json` (`${CLAUDE_PLUGIN_ROOT}`), `.mcp.json`, `skills/resido/SKILL.md`, and fail-soft `resido-claude-hook` CLI covering `SessionStart`, `UserPromptSubmit`, `PreCompact`, `SubagentStart`, and `SubagentStop` with cold-start read/write split and bounded JSONL `transcript_path` tail parsing.
  - Added **5-level cross-host SQLite DB auto-discovery** (`--db`/`RESIDO_DB` → `RESIDO_DATA`/`RESIDO_DATA_ROOT` → `~/.resido/data/resido.db` → `~/.dsh/resido/data/resido.db` → `~/.dsh/contextledger/data/ledger.db` → `~/.resido/resido.db` → cold-start fallback).
  - Added zero-dependency `scripts/verify-claude-plugin.mjs` (`npm run verify:claude`) running 6 isolated lifecycle checks plus optional `--live-cli` probing against local Claude Code CLI (`2.1.286` verified).
- **DSH Official API Integration & ASAR Contract Gate (`@resido/dsh`, `verify:dsh`)**:
  - Aligned plugin manifest (`inject = ["connection", "sessions"]`), zero-dep Standard Schema v1 `Config`, `ctx.effect` lifecycle cleanup, `ctx.tokenMeter` metering, `ctx.systemPrompt.context` cache-safe live memory channel (`interpolate: false`), `ctx.sessionProjections` (`resido-governance`, `wire.summary: false`), `agent/request-finish` overflow/image recovery, Tier-0 `ctx.goals`/`ctx.planMode` protection, `/resido` native command, and `V2_ROUTE_MANIFEST` with alias deprecation headers.
  - Added zero-dependency `scripts/verify-dsh-contracts.mjs` (`npm run verify:dsh`) validating 10 real host contract groups against installed `app.asar` (clean `SKIP` when absent unless `--strict`).
- **Phase 2 Unified Config Deprecation UI & CLI Migration (`AGENTS.md` §5)**:
  - Added `POST /api/resido/v2/settings` `{ action: "migrate-legacy-configs" }` and non-blocking `LegacyConfigBanner` (`packages/dsh/src/client/07a-legacy-banner.js`) with one-click archive to `.legacy-config-backup/`.
  - Surfaced `legacyConfigFiles` warnings in `resido-mcp inspect` (terminal / `--json` / `--web`) and added `resido-mcp migrate-config [--db <path>] [--dry-run|--apply] [--json]` (default `--dry-run`).
- **Honest 12–15 Stage Multi-Model Drift Benchmark (`eval/e2e_drift_eval.mjs`) & 4-Package Tarball Gate**:
  - Upgraded `eval/e2e_drift_eval.mjs` to configurable `--stages <3..15>` and `--models <m1,m2,...>` matrix reporting (`npm run eval:drift`), archiving `eval/reports/e2e_drift_12stage_v0.6.md`.
  - Added `@resido/claude` to `scripts/verify-tarballs.mjs` isolated `/tmp` packing, install, import, and CLI verification.
  - Added `npm run verify:claude` and 12-stage `npm run eval:drift` steps to `.github/workflows/ci.yml`.

### Changed
- **Performance & Quality Tuning (Wave 7)**:
  - Ordinary `decision` entries no longer auto-promote to Tier-0b after 2 rounds (only `constraint` or hard-constraint phrasing); added `MAX_SESSION_AUTOPROTECTED = 8` soft cap (demotes overflow to `auto_protected=0` without deleting or touching `user_locked=1`).
  - Lowered `sub-turn` pre-distill preheat thresholds from `0.68×/0.72×` to `0.55×/0.58×`, added `SUBTURN_COOLDOWN_TAIL_PREHEAT_SEC = 25` lock-free tail preheat, and persisted `subTurnPreStats` (`hits`, `misses`, `lastMissReason`) in `distill_status.json`.
  - Fixed SQLite FTS5 join inversion using `CROSS JOIN`, added idempotent `idx_memories_supersedes` migration index, replaced 8× serial `LIKE` + `UNION ALL` with single-pass bounded pool scan, and lazily evaluated surface deduplication only on top recall candidates — accelerating recall **7–15×** (`10.91 ms → 0.91–1.48 ms` on a 14.2 MB production DB; `25.64 ms → 1.64 ms` on 10,000 rows).
- **Phase 2 Unified Config Sunset (Wave 8)**:
  - Flipped `shouldMirrorLegacyConfig` default from `"1"` to `"0"` (writes `settings.json` only; explicit `RESIDO_LEGACY_CONFIG_MIRROR=1` re-enables legacy mirroring) while keeping the dual-read compatibility bridge intact and adding direct `{ dataRoot }` support to config helpers.
- **Honest Benchmarks & Complete Frontend i18n (Waves 9–10)**:
  - Replaced hardcoded 2-sentence strawman summaries in `eval/live_llm_eval.mjs` and `eval/e2e_drift_eval.mjs` with budget-matched rolling compaction baselines (and same-model live compaction in `--live` mode).
  - Extracted all **155 remaining hardcoded UI CJK lines** from `03-utils.js`, `04-cockpit.js`, `04-session-cockpit.js`, and `07-settings.js` into all 5 locales (`1,365` keys/locale, 142 new keys), tightening `.check-ratchet.json` `clientHardcodedCjkLines` from `176` down to `20` (`01-constants.js` native names & backend error matchers only).
- **Documentation, locale metadata, and demo-asset polish (folded from unreleased `0.5.2`)**:
  - Aligned all 5 DSH plugin card descriptions (`packages/dsh/locale/{en,zh,zh-HK,zh-TW,ja}.json`) with the v0.5 user-facing positioning.
  - Replaced the mixed-language demo cover with matched Chinese (`resido-0.5.1-demo-cover.png`) and English (`resido-0.5.1-demo-cover.en.png`) 1920×1080 covers using apples-to-apples window-usage headline numbers (`83.2K → 6.75K`, with `43 nodes · 83,171 → 339 tok` and `−8.26K not yet paid back` shown clearly); redacted internal model identifiers from the three public demo stills (`01-before-fold.png`, `02-after-fold.png`, `03-work-memory.png`).
  - Restructured `README.md` / `README.zh-CN.md` to a first-screen layout (positioning → install → reproducible guardrail metrics → demo → MCP / Claude Code → links), moved design notes to `docs/design*.md` and benchmarks to `docs/benchmarks*.md`, and marked `*.mp4 binary` in `.gitattributes`.

### Fixed
- **Settings modal loading hang (`@resido/core`, `@resido/dsh`)**:
  - Added parallel bounded timeout (`_withTO`, default `2500ms`, `/settings` `2000ms`) to `listAvailableModels` in `packages/core/src/llm_distill.js` so a hanging provider no longer blocks `GET /api/resido/v2/settings` until client abort.
  - Wired fail-soft reactive `getLlm: () => hostServices.llm` fallback and route-level `try/catch` guards around `listAvailableModels`, `inspectSnapshotsUsage`, and `detectLegacyConfigFiles` in `packages/dsh/lib/v2_api_settings.js`.
  - Added inline `SettingsLoadState` error card with retry button in `packages/dsh/src/client/07a-legacy-banner.js` & `07-settings.js` (plus `st.loadFail` / `st.retryBtn` across 5 locales, bringing total keys to `1,365`/locale) instead of leaving the modal stuck on `"Loading configuration…"`.
- **Active-overflow recall blind spot (Wave 9)**:
  - 12-stage drift testing exposed that active `session` decisions exceeding `DEFAULT_SLOT_CAPS.decision = 5` were dropped from `renderWorkingSet` yet ignored by `searchRecallPool` (`status IN ('archived', 'resolved')`). Enabled `includeActiveSession: hasSurface` in `evaluatePushRecall` with `isAlreadyOnSurface` deduplication so overflow active decisions remain recallable on surface-backed hosts while preserving no-surface host semantics.
- **DSH `storageDomain` table contract (`packages/dsh/lib/dsh_host_state.js`)**:
  - Switched `RESIDO_STORAGE_DOMAIN` to `"resido_runtime"` with `tables: { state: { valueSchema } }` (`domain.table("state")`), supporting `entries()`, `put()`, `delete()`, and `close()` while preserving legacy unit mock compatibility and logging open errors.
- **Truthful `compactionScope` telemetry (`packages/dsh/index.js`)**:
  - Added `compactionScope` (`"root" | "agent-preset" | "absent"`) and global `agent/created` detection for isolated per-agent `ctx.compaction` presets.
- **Cross-host DB convergence & `sessionQuery` return-shape fixes (Phase 0)**:
  - Unified `@resido/mcp` default DB resolution (`resolveMcpDbPath` in `packages/mcp/lib/legacy_paths.mjs`) to match `@resido/claude`'s 5-level discovery order (DSH live DB wins over stale `~/.resido/resido.db`), eliminating split-brain between Claude Code hooks and bundled MCP tools.
  - Fixed 3 real DSH `ctx.sessionQuery` return-shape mismatches in `dsh_session_context.js`: array-shaped `readTitleSnapshots()`, `readEvent().target` unwrapping, and `readSession().session` header lookup.
- **Real-machine DSH contract closure (Wave 6)**:
  - Fixed `/resido` command parsing to read official `invocation.rawInput` (preserving legacy fallbacks).
  - Moved overflow & `IMAGE_OFFLOAD_REQUIRED` recovery to official `agent/request-finish` (`reason.failure`, integer `offloadImages`, `session.surface.replaceGeneration`) with O(1) short-circuit on normal completions.
  - Switched Tier-0 goal lookup to plural `ctx.goals` with live `agent` resolution (`ctx.agents.get`) + `agentPresets.serviceFor` isolate lookup, `phase === "complete"` exit, and object `blockedReason` formatting.
  - Wired canonical `createHostAdapter` + `validateHostAdapter` and external `config.memoryStore` override support in `@resido/dsh` `apply()` (without closing externally injected stores).
- **Real-machine DSH post-restart hardening**:
  - Converted array-`type` fields in `TOOL_OUTPUT_SCHEMAS` to DSH-supported `oneOf` unions with fail-soft registration guard; removed unwanted `conversation.session.header.actions` button; wired reactive `ctx.inject()` for late-mounted optional services; defused sync thenables & removed async `readTitleSnapshot` from sync `readSessionTitleNative`; guaranteed `string` return values in `dsh_system_context.js`.

---

## [0.5.1] - 2026-12-22

### Added
- **30-second demo and three real stills**: added the accepted 30-second MP4, cover image, three 1920×1080 screenshots, and Chinese/English SRT files under `docs/assets/resido-0.5.1/`. The English and Chinese READMEs now link to the video and to `docs/demo-0.5.1.md` / `docs/demo-0.5.1.zh-CN.md`, which record the single-session measurement scope (−8.26K net savings, not yet paid back) and the editing/privacy limits. `@resido/dsh` links to the same demo page.

### Changed
- **Documentation-only republish (no runtime changes)**: `@resido/core`, `@resido/mcp`, and `@resido/dsh` are republished so the npm package pages carry the corrected 0.5.0 READMEs and package descriptions. The runtime code, API, Schema v12, and behavior are unchanged from 0.5.0.
- Synced the current-version references in the docs and README tables to 0.5.1; the version assertions in the release/README smoke tests now expect 0.5.1.
- **CI/test-only load tolerance**: in `smoke_v48_iter1_iter2.mjs`, the 1.5 MB gate stress check now requires zero timeouts after the cold warm-up step, and recall citation tracking checks the functional counts/rate without enforcing an `avgMs` ceiling. This only removes shared-runner timing flakes; no runtime code changed. CI now uses `macos-15-intel` for the macOS matrix leg after the arm64 runner repeatedly failed to acquire capacity.

---

## [0.5.0] - 2026-12-22

### Added
- **Schema v12 Closed-Loop Telemetry & Re-Read Miss Detection (`@resido/core/store`, `@resido/dsh`, `@resido/mcp`)**:
  - Idempotent **SQLite Schema v12** migration adding `snr_after`, `re_read_misses`, and `re_read_targets_json` to `checkpoints`, plus `recordReReadMiss` and `snrAfterStats` (`count`, `avgAfter`, `avgDelta`, `positiveRate`) in `getCockpitAnalytics`.
  - Wired post-fold SNR measurement in `distill.js` and automatic re-read miss attribution in `pruner.js` (`detectReReadMiss`) when an agent re-reads a path that was pruned in the same session.
  - Surfaced real `ΔSNR` lift and Re-read Miss warnings directly in the Global & Single-Session DSH Cockpit across all 5 locales (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`).
- **Unified KV-Aware Pruner Prefix-Cost Gate (`@resido/core/tokens`, `@resido/core/snr`, `@resido/dsh`)**:
  - Added SSOT `evaluateKvMutationRoi` (`KV_COLD_HIT_THRESHOLD = 0.05`, `KV_WARM_HIT_THRESHOLD = 0.50`, `KV_WARM_REBUILD_SLOPE = 0.65`) and 6-step `recentPeakCacheHitRatio` tracking in `measureSurfaceUsage`.
  - Upgraded `pruner.js` with an intra-turn KV prefix-cost gate (`kvGateEnabled: true`, `kvPressureBypassRatio: 0.45`, `kvBreakEvenCap: 4.5`) plus warm-KV single-sweep BULK drain to stop mid-cache thrashing on high-cache-write models, and exposed the `kvGateEnabled` toggle in 5-language Settings UI.
- **Public Zero-PII Reproducible Benchmarks & CI Regression Gates (`eval/public_bench.mjs`, `eval/longmem_bench.mjs`)**:
  - Added 8 zero-PII multi-turn engineering traces (`eval/fixtures/public_traces.json`) with exact step-by-step Longest-Common-Prefix KV billing across DeepSeek-V3 / Claude Sonnet 4 / GPT-4.1, 5 baseline arms, and 5 single-module ablations (`npm run bench:public`).
  - Added LongMemEval-compatible 60-question benchmark (`eval/fixtures/longmem_mini_60.json`, `npm run bench:longmem`) supporting both deterministic `--offline-oracle` and `--live --out <path>` evaluation.
  - Wired `--assert` regression gates for both `bench:public` and `bench:longmem` directly into `.github/workflows/ci.yml`.
- **`@resido/mcp` v0.5 Parity, Lifecycle Push Hooks, `init` & `inspect` CLI (`@resido/mcp`)**:
  - Upgraded `resido_status` to Schema v12 closed-loop telemetry (`snrAfterStats`, `reReadMisses`, `reReadMissRate`, `projectConflictsCount`) and extended `resido_snr_check` with optional `cache_hit_ratio` + SSOT `kvMutationRoi` advice.
  - Added read-only cross-session project memory conflict detection (`detectMemoryConflict`, `findProjectMemoryConflicts`, `listProjectConflicts` in `@resido/core/store`), surfaced as non-destructive `conflictCandidates` / `conflictHint` in `resido_remember` and `projectConflicts` in `/api/resido/v2/workspace` (never silently overwrites existing rules).
  - Added zero-dependency fail-soft CLI subcommands: `resido-mcp hook user-prompt` (Claude Code `UserPromptSubmit` `<3 ms` FTS5 Push Recall), `resido-mcp hook pre-compact` (Claude Code `PreCompact` Tier 0/0.5 snapshot), `resido-mcp init --client claude-code|cursor [--dry-run|--apply]` for non-destructive setup, and `resido-mcp inspect [--json] [--web [--port <n>]]` (terminal summary + strictly `127.0.0.1` read-only browser viewer).
- **Sub-Turn Async Pre-Distillation (`@resido/dsh`)**:
  - Added non-blocking exact-prefix pre-distillation (`maybeSubTurnPreDistill` + `matchSubTurnPre`) triggered at `0.68×` noise / `0.72×` volume thresholds without holding the `activeSessions` lock, coalescing in-flight requests and snapping formal `sub-turn` folds to the verified balanced prefix for near-instant (`<50 ms`) handoff with zero information loss.
  - Fixed `maybeSubTurnRefresh` pre-check so composite `subturn-early-storm` (`step 6..11`) is no longer short-circuited by `subTurnMinStep (12)`.
- **Provider Usage Metering, Adaptive KV-ROI & Cockpit Health Bands (`@resido/core/snr`, `@resido/dsh`)**:
  - Added `extractEventUsage` and `measureSurfaceUsage` supporting DSH/Anthropic additive and OpenAI inclusive usage schemas, upgrading `collectSnapshot` and live session probes to exact `session-usage` metering + live `cacheHitRatio` whenever `ctx.tokenMeter` is unavailable.
  - Upgraded `evaluateSnrTrigger`'s KV-ROI gate to scale rebuild penalties by measured `cacheHitRatio` (skipping cache deferral on zero-cache endpoints).
  - Added `classifyContextHealthBand` (`sweet-spot` / `light` / `elevated` / `critical`), calm `<18%` quiet-zone overlay on large windows in the Cockpit Risk Quadrant, and absolute-token + live KV-hit health pills in Single-Session Cockpit across all 5 locales.
- **Dynamic Token Tail Window, `skill` Protection & Custom Tool Overrides (`@resido/core`, `@resido/dsh`)**:
  - Added `resolveDynamicKeepTurns` (`tailTokenBudget`, default `24,000 × elasticScale`, `0` = fixed turns): contracts `2→1` when a heavy penultimate turn exceeds budget and expands `2→3` for lightweight conversational turns while leaving early cold-start sessions untouched.
  - Added default `HIGH_SIGNAL` protection for `skill` tools, persisted `waterlineBulkRatio` / `waterlineHighValueRatio` / `toolClassOverrides` (exact + `*` wildcard, flowing into both `pruner.js` and Tier 0.5 `reduceExecutionState`), and exposed all controls in 5-language Settings UI.
- **Host-Agnostic `@resido/core` Kernel (`pruner` / `transcript` / `distillWithLlm({ complete })` / `~/.resido/data`), Leaf Modularization, TypeScript `.d.ts` & Tri-Platform CI (`@resido/core`, `@resido/mcp`, `@resido/dsh`)**:
  - Extracted the pure 4-tier semantic pruner (`TOOL_CLASS`, `classifyToolResult`, `computeCandidateUtility`, `selectPrunableToolResults`, `planPruneBatch`, `summarizePlanArtifactContent`, `detectReReadMisses`) into `@resido/core/pruner`, and extracted OpenAI/Anthropic/MCP transcript normalization (`normalizeTranscriptMessages`, `extractEventPlainText`) into `@resido/core/transcript` (consumed directly by `@resido/mcp`).
  - Added a host-agnostic `complete` callback adapter (`distillWithLlm({ complete })` / `llm.complete`) with OpenAI/Anthropic usage normalization and hard abort-timeout racing, and decoupled `defaultDataRoot()` so standalone non-DSH hosts default cleanly to `~/.resido/data` while preserving 100% zero-migration detection for existing `~/.dsh/resido/data` and `~/.dsh/contextledger/data`.
  - Modularized large core/runtime/UI modules along zero-cycle leaf boundaries without changing public APIs: `store.js` → `store_schema.js` + `store_conflict.js` + `store_maintenance.js` + `store_analytics.js`, `distill.js` → `distill_storage.js`, `v2_api.js` → `v2_pulse.js`, and `04-cockpit.js` → `04-session-cockpit.js`.
  - Shipped lightweight `.d.ts` TypeScript declarations for `@resido/core` and `@resido/mcp` (`types/index.d.ts`), upgraded `scripts/run-tests.mjs` to auto-discover `packages/*/tests/smoke_*.mjs`, and expanded `.github/workflows/ci.yml` to a 3-OS matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`).
- **Regression Coverage (`core/smoke_core_*` + `smoke_v73`–`smoke_v80` + extended `smoke_mcp`)**: Expanded CI to **42/42 passing suites** plus automated public & LongMemEval benchmark gates and isolated CLI/tarball checks.

### Fixed & Hardened
- **Core Storage, Algorithms & Query Performance (`@resido/core`)**:
  - Set `PRAGMA busy_timeout = 5000` before initial PRAGMA/DDL operations, enabled `PRAGMA temp_store = MEMORY`, added true `readOnly: true` / `bypassSingleton` connection isolation, and enforced `redactSecrets()` across all 4 SQLite memory write/update paths.
  - Added 3 idempotent composite indexes (`idx_memories_checkpoint`, `idx_curation_session_id`, `idx_gate_verdict_ts`), split `searchRecallPool` into index-friendly `UNION ALL` branches, precomputed conflict features in `listProjectConflicts` (~100× fewer regex passes), raised list query caps to `1000`, and added low-frequency maintenance ticks on `gate_events`/`recall_events`.
  - Preserved post-fold manual edits to `user_locked` memories during snapshot rollback, skipped `rollback_restore` rows in `undoLastCuration`, forwarded `preserveSeqs` in `evaluateSubTurnTrigger` (supporting both `Array` and `Set`), and stopped inflating `counts.completed` with folded unfinished plan items in `execution.js`.
  - Unified Anthropic additive usage parsing across `tokens.js` and `snr.js`, skipped pre-compaction assistant usage (`seq < latestCheckpointSeq`) in `measureSurfaceUsage`, decoupled `kvRoiGateEnabled` from `elasticWindowEnabled` and gated cold-start warm-cache deferral on break-even turns, added `statSync` write-through config caching (`trigger.json`/`recall.json`), and hardened `detectMemoryConflict` polarity & date/line-number noise suppression.
- **MCP Security, Protocol Compliance & Telemetry (`@resido/mcp`)**:
  - Fixed numeric `computeFeedbackMultiplier` scoring in `resido_recall` (eliminating `NaN` scores and unrelated fallback `recallHits` pollution), enforced strict `project_key` / `session_id` ownership checks on `resido_evolve` and `resido_govern`, fixed `hook user-prompt` `recall_events` persistence (`hitCount` + `items`), and hardened `init` CLI `--db` shell quoting against metacharacter injection.
  - Hardened `inspect --web` with `readOnly` DB access, localhost `Host` DNS-rebinding allowlist (`403`), `X-Frame-Options`/`CSP` headers, attribute XSS escaping, and scoped `/api/lineage` anti-enumeration (`404`).
  - Added 16 MiB frame/buffer cap and `Content-Type` header support in `protocol.mjs`, `EPIPE` handling, spec-compliant JSON-RPC error codes (`-32602` / `-32002`) and protocol-version-gated `structuredContent` in `server.mjs`, plus immediate unknown-subcommand exit and pipe-safe flush in `bin/resido-mcp.mjs`.
- **DSH Runtime Safety, Caching & Cockpit Performance (`@resido/dsh`, `eval/`)**:
  - Defined `FALLBACK_RULES` in `gate.js`, hoisted and wired `cockpitCache.clear()` across all V2 write endpoints (removing read-path clearing), forwarded `snrAfterStats` in `/v2/cockpit`, raised 24H fine-bucket query limits (`200 → 1000`), ordered `adopt-cold` path fencing (`403`) ahead of existence probes (`404`), and enforced `sessionsRoot` fencing in `resido_ingest`/`resido_report`.
  - Recognized real `compact-checkpoint` events (`shadowedTokenCount`) in `pulseCollector` and `index.js`, sanitized `readSessionTitle`, deferred SQLite close on `dispose` when async distillation is in-flight, guarded `restoreFromTailBackup` against out-of-bounds `truncateOffset`, fixed cross-turn step reset in `pruner.js` `detectReReadMisses`, and added `statSync` write-through caching (`pruner.json`) plus 3s negative caching in `defaultSessionFile`.
  - Throttled Cockpit Canvas hover redraws via `requestAnimationFrame` and replaced $O(N^2)$ point deduplication with linear bucketed lookup in `04-cockpit.js`; fixed offline rubric slicing bugs in `eval/e2e_drift_eval.mjs` and `eval/live_llm_eval.mjs`, and added explicit `--oracle-meta` / `--zero-meta` mode disclosure in `eval/longmem_bench.mjs`.

---

## [0.4.0] - 2026-12-16

### Added
- **First-Class Execution-Control State (`@resido/core/execution`, `@resido/dsh`, `@resido/mcp`)**:
  - Added [`@resido/core/execution`](./packages/core/src/execution.js) with Channel A structured tool recognition (`todo_write`, `TodoWrite`, `update_plan`, `update_steps`, `task_write`, etc.), conservative Channel B checklist fallback, transitive multi-fold continuity, 1-cycle auto-retirement after all tasks complete, and a bounded **Tier 0.5 `〔当前执行计划〕`** renderer (`≤600 tok`).
  - Wired the materialize-before-shadow invariant across `workset.js`, `llm_distill.js` (including `tool-call`-aware input summaries), and `distill.js` (zero duplication when the latest plan lives in the unshadowed tail).
  - Exposed live/cold `executionState` in `/api/resido/v2/workspace` and rendered a read-only Tier 0.5 active-plan card inside the Workbench Tier 0/0.5 guardrail strip across all 5 locales.
  - Extended `@resido/mcp` (`resido_snr_check`, `resido_fold`, `resido_workset`) with first-class `execution_plan` / `executionState` support.
- **Tool-Semantic Language-Aware Pruner & Two-Factor Hysteresis Waterline (`@resido/dsh`)**:
  - Upgraded [`pruner.js`](./packages/dsh/lib/pruner.js) to 4 semantic classes (`EXECUTION_STATE`, `PLAN_ARTIFACT`, `HIGH_SIGNAL`, `BULK`), replacing rigid 3,000-char limits with language-aware `thresholdTokens` (default `1,500 tok`, dual-field backward-compatible with legacy `pruner.json` `thresholdChars`).
  - Added hard protection for latest `EXECUTION_STATE` snapshots, safe reclamation for `superseded` older snapshots, structural outline compression (`≤800 tok`) for `PLAN_ARTIFACT` docs (`plan.md` / `spec.md` / `TASKS.md`), fast-path skip for non-todo mega-sessions, and two-factor retention utility ranking ($W_{\mathrm{sem}} \times W_{\mathrm{age}}$) with dual-tier hysteresis waterlines (`0.35` bulk / `0.55` high-value).
  - Synchronized Settings UI (`07-settings.js`) with token-unit slider/presets, `executionPlanProtect` toggle, and a truthful semantic interactive simulator.
- **Window-Elastic SNR, Bounded Low-Pressure Quiet Zone, Early Sub-Turn & KV Break-Even Gate (`@resido/core/snr`, `@resido/dsh`, `@resido/mcp`)**:
  - Added 200k-anchored window-elastic scaling ($\mathrm{clamp}(\sqrt{W/200\text{k}}, 1.0, 2.2)$), bounded `<18%` low-pressure quiet zone (`low-pressure-deadzone`) on `>200k` windows with `≥24k` absolute-noise bypass, soft KV Cache break-even deferral (`kv-roi-deferred`), and composite `(step≥6 ∧ span≥35k)` early sub-turn storm protection (`subturn-early-storm`).
  - Aligned Cockpit (`04-cockpit.js`, `/v2/cockpit`) and Workbench (`05-workspace.js`) alert semantics so quiet/KV-deferred live sessions show calm status pills instead of false-positive warnings.
- **Reproducible v0.7 Benchmark & Empirical Validation (`eval/replay_bench.mjs`, `smoke_v69`–`smoke_v72`)**:
  - Added `--synthetic` and `--calibrate-snrw` arms with `PCR`, `DTR`, `LP-FTR`, and `tailUnpaid` metrics.
  - Verified on both 3 synthetic scenarios and 5 real DSH multi-turn sessions (`2,230` tool calls): real-session `PCR` jumped **`19.6% → 100.0%`** (`droppedPlanFolds 4 → 0`), 1M-window folds dropped **`-35.4%`** with **`LP-FTR 17 → 0`**, and CI expanded to **31/31 passing suites**.

---

## [0.3.0] - 2026-12-10

### Added
- **Cross-LLM Multimodal Image Governance (`@resido/core/media`, `@resido/dsh`, `@resido/mcp`)**:
  - Added host-agnostic [`@resido/core/media`](./packages/core/src/media.js) normalizer supporting DSH (`attachment`), Anthropic (`source`), OpenAI (`image_url` / `input_image`), and MCP (`mimeType`/`data`) image blocks with `offloaded` idempotency and 512×512 tile vision-token estimation.
  - Added lifecycle-split image handling: intra-turn batched pixel offloading for consumed `tool/result` screenshots (`pruner.js` via native DSH `image/offload`, retaining `keepRecentToolImages=2`, triggering at `≥3,000` vision tokens or `≥3` stale images) + active-turn hard protection for `user/message` reference images during `sub-turn` compaction (`protectUserTurnImages=true`).
  - Upgraded `snr.js` with `mediaNoiseTokens`, `activeImageCount`, and an active-image cap (`maxShadowImages=4`), upgraded `llm_distill.js` / `gate.js` / `v2_api.js` source trace to preserve `[image: name · W×H · ref=...]` placeholders on image-only turns, and extended `@resido/mcp`'s `resido_snr_check` with multimodal content arrays and `mediaOffload` advice.
- **Cross-Platform Zero-Copy Zstd Frame Rollback & Storage Maintenance (`@resido/core` Schema v11, `@resido/dsh`)**:
  - Idempotent **SQLite Schema v11** migration adding logical `pre_fold_seq` and `rollback_kind` to `checkpoints` across all hosts (`@resido/core` & `@resido/mcp` never copy host chat logs).
  - Pure Node.js 24 (`node:zlib`) [`zstd_rollback.js`](./packages/dsh/lib/zstd_rollback.js): eliminates whole-file snapshot copies on fold hot paths (`rollbackMode="zero-copy"`, 0 B copy / 0 subprocesses across macOS, Linux, and Windows); on rollback, scans concatenated Zstd frames fail-closed, saves only the tiny `[F.start .. EOF]` `.tail.zstd` delta backup, surgically splits 200 ms coalesced mixed frames when `k > 0`, and restores SQLite memories atomically (verified on a 75.54 MB live log copy: `23.2 ms`, `303.2 KB` tail = `-99.61%`, byte-identical restore).
  - Upgraded `pruneSnapshotsNative` to clean orphan `latest-*.json`, retired v1 `resident-merge-*.json`, enforce `.tail.zstd` caps, and auto-rotate `audit.jsonl` (`>2 MB` → `512 KB`, newline-aligned).
- **5-Language Settings UI & API Controls**:
  - Exposed all multimodal image governance (`imageOffloadEnabled`, `keepRecentToolImages`, `imageOffloadMinTokens`, `imageOffloadMinCount`, `maxShadowImages`, `protectUserTurnImages`) and zero-copy storage maintenance (`rollbackMode`, `tailBackupMaxTotalMb`, `tailBackupMaxPerSession`, `auditMaxBytes`, `snapshotsSummary`, `prune-snapshots` action) in `/api/resido/v2/settings`, `/api/resido/v2/actions`, and `07-settings.js` / `06-timeline.js` across all 5 locales (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`, 1,008 keys each).
- **Regression Coverage (`smoke_v67_multimodal_and_zerocopy.mjs`, 43 assertions + `smoke_mcp.mjs`, 30 assertions)**: Expanded CI to **26/26 passing test suites**.

---

## [0.2.0] - 2026-12-08

### Added
- **Zero-config DSH agent tool registration**: `@resido/dsh` now auto-registers all 7 pure-SQLite `resido_*` tools via `ctx.inject(["tools"], ...)` on startup with `WeakSet` duplicate-registration protection (no manual Agent Preset `cordis.patch.yml` editing required).
- **DSH Plugin Market Format-1 Index**: Added [`dsh-market.json`](./dsh-market.json) conforming to `@deepseek-ai/dsh-plugin-market-index` Format 1 (verified directly against DSH's runtime `parseMarketIndex` validator).
- **Localized DSH plugin detail pages (`meta.detail`)**: Added `packages/dsh/README.zh-CN.md` and wired `meta.detail` across `packages/dsh/locale/{en,zh,zh-HK,zh-TW,ja}.json` so DeepSeek Harness renders native Chinese or English detail docs matching the host language.
- **Full DSH plugin specification metadata**: Added top-level `icon`, `main`, `author`, `engines.dsh: ">=0.2.0-rc.2"`, `exports["./cordis.patch.yml"]`, and standard DSH discovery keywords (`dsh`, `deepseek-harness-plugin`, `cordis`, `agent-memory`, `context-management`) to `packages/dsh/package.json`.
- **Dual-track backward-compatibility test suite**: Added dedicated regression tests in `smoke_v66_post_restart_hardening.mjs` covering `resido.db`/`ledger.db` auto-detection, `RESIDO_*`/`CL_*` env fallback, legacy `<contextledger-*>` / `cl-` recognition, auto-registered tools, and Format-1 index validation.

### Changed
- **Unified brand naming (`Resido`)**:
  - Standardized all 5 UI locales (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`), plugin titles, and documentation to `Resido` (pronounced `/ˈrɛzɪdoʊ/`).
  - Renamed DSH agent tools from `ledger_*` to `resido_status`, `resido_report`, `resido_recall`, `resido_live`, `resido_ingest`, `resido_workset`, `resido_result` (aligned with `@resido/mcp`).
  - Switched primary DSH HTTP API routes to `/api/resido/v2/*` while automatically registering `/api/contextledger/v2/*` compatibility aliases.
  - Switched newly emitted protocol tags and checkpoint IDs to `<resido-recall>`, `<resido-live-memory>`, `<resido-parent-workset>`, `[Resido 轮内瘦身`, `resido-<uuid>`, and `provider: "resido"`, while parsers permanently recognize both new and legacy `contextledger` / `cl-` forms.
  - Switched primary environment variables to `RESIDO_*` (`RESIDO_DATA`, `RESIDO_TITLE_DIR`, `RESIDO_SESSIONS_ROOT`, `RESIDO_AUTO_PRUNE_MS`, `RESIDO_SNAP_MIN_INTERVAL_SEC`, `RESIDO_SNAP_BEFORE`, `RESIDO_EVAL_*`) with automatic fallback to `CL_*`.
  - Default data root for fresh installations is now `~/.dsh/resido/data/resido.db`, with automatic zero-loss detection and reuse of existing `~/.dsh/contextledger/data/ledger.db`.
  - Renamed evaluation directory `contextledger-eval/` → `eval/`.
- **Product-focused package READMEs**: Rewrote `packages/core/README.md`, `packages/mcp/README.md`, and `packages/dsh/README.md` around pain points, capabilities, one-click/CLI usage, and roadmaps; archived legacy v1/v10–WI-205 development logs to `docs/dev/dsh-changelog-archive.md`.
- **Leaner `@resido/dsh` npm package**: Excluded development-only `src/` and `scripts/` from the published npm tarball (reduced from 50 to 37 files).

### Fixed
- Fixed `ENOENT` failure in `smoke_v62_phase2_arch_and_client.mjs` on fresh CI runners where `~/.dsh` does not yet exist.

---

## [0.1.0] - 2026-12-08

### Added
- **3-package pnpm monorepo** published publicly to npm under `@resido`:
  - `@resido/core`: Host-agnostic Node.js ≥ 24 + built-in `node:sqlite` (Schema v10, `WAL + FTS5`) attention-budget context governance kernel with zero external runtime dependencies.
  - `@resido/mcp`: Zero-dependency JSON-RPC 2.0 stdio MCP server (`2024-11-05` & `2025-03-26`, NDJSON + `Content-Length`) exposing 8 `resido_*` tools, 3 `resido://` resources, and 2 prompts.
  - `@resido/dsh`: DeepSeek Harness Cordis plugin (v2.8) with 4-view 5-language workbench (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`), foldable-span SNR trigger, Delta v2 memory evolution chain (`supersedes_id`), script-weighted token metering & KV-cache ROI, Tier-0a/0b constitutional invariants, 6-criterion sub-ms gate, 3-channel Bayesian-weighted Push auto-recall, intra-turn tool pruning, subagent push-first inheritance, and dual-state COW rollback.
- **Automated CI & verification gates**: `scripts/check-all.mjs`, 25 regression test suites (`smoke_v44`–`smoke_v66` + `smoke_mcp`), isolated `/tmp` tarball installation gate (`scripts/verify-tarballs.mjs`), and decoupled offline/live evaluation benchmarks (`eval/`).
