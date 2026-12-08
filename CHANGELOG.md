# Changelog

**English** | [简体中文](./CHANGELOG.zh-CN.md)

All notable changes to **Resido** (`@resido/core`, `@resido/mcp`, `@resido/dsh`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
