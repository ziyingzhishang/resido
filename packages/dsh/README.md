# `@resido/dsh`

> **DeepSeek Harness (DSH) plugin for Resido 0.7.0 — keep your AI on task in long sessions, with a 4-view 5-language workbench.**<br>
> Pure **Node.js ≥ 24** + built-in **`node:sqlite`** (`Schema v13`, `WAL + FTS5`) · **Zero Python subprocesses, zero external npm runtime dependencies**.<br>
> [30-second demo](https://github.com/ziyingzhishang/resido/blob/main/docs/demo-0.5.1.md) · [DSH 中文使用指南](https://github.com/ziyingzhishang/resido/blob/main/docs/dsh-guide.zh-CN.md) · [DSH Guide (EN)](https://github.com/ziyingzhishang/resido/blob/main/docs/dsh-guide.md) · [Main Docs](https://github.com/ziyingzhishang/resido#readme) · [Core (`@resido/core`)](https://www.npmjs.com/package/@resido/core) · [MCP (`@resido/mcp`)](https://www.npmjs.com/package/@resido/mcp) · [Claude Code (`@resido/claude`)](https://www.npmjs.com/package/@resido/claude)

---

## What Problem It Solves

Long engineering sessions in DeepSeek Harness routinely trigger 20–60 tool calls in a single turn:

1. **Tool noise hits the 50% compaction wall early**: Full file reads, build logs, and repeated host injections dilute attention and spike latency.
2. **Opaque compaction drops hard constraints**: Generic rolling summaries silently erase early architecture constraints, exact thresholds, and active workitems.
3. **No human-in-the-loop control or safe rollback**: Once context is compacted, you cannot inspect what was kept vs. dropped, pin a rule immediately, or roll back both transcript and memory atomically.

`@resido/dsh` integrates `@resido/core` directly into DSH's Cordis lifecycle (`session/event`, `agent/pre-step`, `connection.fetch`, `slots`, `sidebarRight`) with a **one-click plugin switch** for A/B comparison.

---

## Key Capabilities

### 1. Automatic Context Governance (Zero-LLM Hot Path `<3 ms`)

| Mechanism | Hook | What It Does |
|---|---|---|
| **Foldable-Span SNR & 3-Regime Cold-Start** | `session/event` | Measures signal-to-noise ratio (including vision-token `mediaNoiseTokens` & `maxShadowImages=4` cap) in `<1 ms` (no LLM) and triggers before the compaction wall while ignoring internal background system sessions (`mnemon-run-*`). |
| **Delta v2 Evolution Distillation** | `session/event` | Uses incremental `M1..Mn` (`keep / drop / replace / add` + `supersedes_id`) to eliminate compounding drift (`0.0% DR`) and old/new rule contradictions, preserving structured `[image: ... · ref=...]` placeholders; skips safely on `<70%` pressure LLM timeout. |
| **Intra-Turn Tool & Screenshot Pruner + Sub-Turn Compaction** | `agent/pre-step` | Batch-prunes consumed oversized text tool results and offloads stale `tool/result` screenshots via native DSH `image/offload` (`keepRecentToolImages=2`, non-destructive); splits runaway single turns safely while hard-protecting the active turn's opening `user/message` reference image (`protectUserTurnImages=true`). |
| **6-Criterion Outbound Gate** | `agent/pre-step` | Sub-millisecond (`~1 ms`) check guarding Tier-0a (`user_locked`), Tier-0b (`auto_protected`), open workitems (`mustKeep`), budget, redundancy, and recent turns. |
| **3-Channel Push Auto-Recall** | `agent/pre-step` + `session/event` | Zero-LLM (`1–2 ms`) FTS5 + CJK + semantic-tag recall (`direct` / `focus-augmented` / `tool-discovery`) with Bayesian citation-feedback weighting and automatic secret redaction (`[REDACTED]`). |
| **Subagent Push-First & Live Sync** | `agent/pre-step` + `session/event` | Auto-injects a compact parent working set (`≤900 tok`) on subagent step 1, auto-ingests settled subagent summaries, and delivers manual UI edits immediately on the next step. |
| **Cross-Platform Zero-Copy Reversible Rollback** | Pre-fold / `rollback` | **0-byte copy on fold hot paths** (`rollbackMode="zero-copy"`, cross macOS/Linux/Windows), recording SQLite `memories_snapshot_json` + logical `pre_fold_seq`; on rollback, `zstd_rollback.js` performs fail-closed Zstd frame truncation (including 200 ms coalesced mixed-frame splitting) with tiny `.tail.zstd` delta backups and atomically restores SQLite memories (preserving post-fold locks). Auto-prunes orphan `latest-*.json` / legacy v1 files and rotates `audit.jsonl` (`>2 MB` → `512 KB`). |

### 2. Native 4-View, 5-Language Workbench

Follows DSH's native theme tokens (`--dsw-alias-*`), macOS titlebar clearance (`--dsh-frame-top-clearance`), and ships with built-in **5-language i18n (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`)**:

- **Global Cockpit**: Multi-session KPIs, real LLM `usage` (`cachedInputTokens`), KV-cache-aware ROI (3-step net savings & break-even steps), live SNR quadrant, multi-granularity time buckets.
- **Session Workspace** *(conversation top bar & right sidebar pin)*: Live health bar, 6-criterion gate readout, WYSIWYG working-set preview, inline memory CRUD (`🔒 Lock`, `🛡️ Unprotect`, `Supersede`, `Lineage`, `Undo`), fold Diff, and O(1) source provenance viewer.
- **Operations Timeline**: Unified audit stream (folds, tool prunes, screenshot offloads, Push recalls with `cited` badges, gate alerts, manual edits) with same-ms composite cursor pagination and one-click zero-copy rollback.
- **Settings & Cold Sessions**: Live policy editor (including multimodal image offload / user-image protection toggles, zero-copy vs. COW rollback mode, `.tail.zstd` / `audit.jsonl` caps, and one-click snapshot/orphan cleanup), distillation model selector (`inherit` / `custom`), and zero-decompress discovery (`~3 ms`) + read-only selective import of unmanaged `.jsonl.zstd` sessions.

### 3. 7 Pure-SQLite Agent Tools (Auto-Registered)

Installed and registered automatically with `@resido/dsh` (zero manual preset YAML editing required; gated by `plugin_gate` and strict `project_key` isolation; `@resido/dsh/core` subpath also remains available for explicit preset mounting):

- `resido_status` — Master gate, Schema v12 DB footprint, invariant counts, and gate/must-keep summary.
- `resido_report` — Read-only working-set token breakdown, slot distribution, and gate/recall metrics.
- `resido_recall` — Hybrid FTS5 + CJK substring recall (strictly session/project isolated).
- `resido_live` — Deterministic rendered working set for the current session.
- `resido_ingest` — Preview (`dry-run` default) or import (`apply: true`) high-value rules from cold sessions.
- `resido_workset` — Protected constraints + task-relevant recall block for subagents.
- `resido_result` — Write settled subagent findings back into the parent session's working memory.

### 4. 12 Local HTTP Routes (`/api/resido/v2/*`)

All `POST` routes enforce CSRF/Origin protection; all routes also serve backward-compatible `/api/contextledger/v2/*` aliases:

- `GET`: `/sessions`, `/workspace`, `/source`, `/timeline`, `/savings`, `/cockpit`, `/live-pulse`
- `POST`: `/memories`, `/memories/act`, `/memories/undo`, `/actions`
- `GET|POST`: `/settings`

---

## Quick Start

### Option A — One-Click Install in DeepSeek Harness (Recommended)

1. Open **Settings → Plugins → Add plugin** in DeepSeek Harness Desktop or Web.
2. Enter **`@resido/dsh`** and click **Install** *(or add `https://raw.githubusercontent.com/ziyingzhishang/resido/main/dsh-market.json` under **Plugin Market → Indexes** to browse and install in one click)*.
3. Restart DeepSeek Harness and toggle **Resido** on (`plugin_gate=on`; toggling off immediately sets `plugin_gate=off` with zero side effects).

All 8 governance mechanisms, the 4-view 5-language workbench, and all 7 `resido_*` agent tools activate automatically—no manual `package.json` or `cordis.patch.yml` editing needed.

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

For local plugin development, link your checkout in `~/.dsh/profiles/desktop/package.json` (`"link:/path/to/resido/packages/dsh"`), run `pnpm install --prefer-offline`, and restart DSH. See [docs/dsh-guide.md](https://github.com/ziyingzhishang/resido/blob/main/docs/dsh-guide.md) for details.

### Data Directory & Zero-Loss Migration

Runtime configuration and SQLite storage default to **`~/.dsh/resido/data/resido.db`** (override via `$RESIDO_DATA`). If an existing `~/.dsh/contextledger/data/ledger.db` is detected on disk, Resido automatically opens it with **zero migration and zero data loss**.

---

## Roadmap

- **Cross-model KV-ROI calibration**: Auto-tune sub-turn compaction cooldown and thresholds per provider prompt-cache policy using persisted Schema v12 `usage` telemetry.
- **Session handoff export**: One-click export of a session's constitutional invariants and active working set into `@resido/mcp` or Markdown handoff briefs.
- **Expanded i18n & accessibility**: Keyboard shortcuts for workspace curation and automated a11y checks across all 4 views.
- **Decoupled host adapter interface**: Extract DSH-specific Cordis bindings cleanly to make building adapters for other desktop agent hosts straightforward.

---

## Development & Documentation

- **Frontend build**: Edit the 10 modular sources under `src/client/01-constants.js`–`08-workbench.js` (incl. `04-session-cockpit.js` and `07a-legacy-banner.js`; never hand-edit `client.js`), then run `node scripts/build-client.mjs` to regenerate `client.js` with a verified SHA-256 `src-manifest`.
- **Host-side edits (`index.js`, `core/`, `lib/`)**: Restart DeepSeek Harness to load updated routes and hooks.
- **Verification**: Run `npm run check`, `npm test` (51 suites: 1 Claude + 6 core + 43 DSH + 1 MCP), `npm run verify:dsh`, `npm run verify:claude`, and `npm run pack:verify` from the monorepo root.
- **Full Guides & Historical Dev Archive**:
  - [DeepSeek Harness Guide (EN)](https://github.com/ziyingzhishang/resido/blob/main/docs/dsh-guide.md) · [DSH 中文指南](https://github.com/ziyingzhishang/resido/blob/main/docs/dsh-guide.zh-CN.md)
  - [Architecture Overview](https://github.com/ziyingzhishang/resido/blob/main/docs/architecture.md) · [Changelog](https://github.com/ziyingzhishang/resido/blob/main/CHANGELOG.md)
  - [Historical Engineering Log Archive (v1 / v10–WI-205)](https://github.com/ziyingzhishang/resido/blob/main/docs/dev/dsh-changelog-archive.md)
  - [Technical Paper (EN)](https://github.com/ziyingzhishang/resido/blob/main/docs/paper/resido-attention-budget-context-governance.en.md) · [技术论文 (ZH)](https://github.com/ziyingzhishang/resido/blob/main/docs/paper/resido-attention-budget-context-governance.zh-CN.md)
- **License**: MIT
