# Using Resido in DeepSeek Harness (DSH) & Publishing to npm

**English** | [简体中文](./dsh-guide.zh-CN.md) · [Back to README](../README.md)

This guide explains how **Resido** (`@resido/dsh` / `packages/dsh/`, v0.7.0 / W17 `0.7.1`, Schema v13, with 5-language i18n) runs inside **DeepSeek Harness (DSH)** via **npm** or local `link:` development mode, and how to configure its switches, workbench UI, `/resido` commands, and `resido_*` agent tools (default `toolProfile: "core"` registers 3 tools; `"full"` registers 7).

---

## 1. Prerequisites

- **DeepSeek Harness (DSH)** running on **Node.js ≥ 24** (DSH's bundled primary runtime includes Node 24 with built-in `node:sqlite`, WAL, and FTS5).
- Zero Python runtime or external npm dependencies are required (legacy v1 `cl.py` has been fully retired).

---

## 2. Installing in DeepSeek Harness

### Option A: One-Click GUI Install (Recommended)

`@resido/dsh` follows the full DeepSeek Harness plugin specification (`engines.dsh`, `icon`, `dsh.bundle.patch`, `dsh.client`, 5-language `locale/*.json` with localized `meta.detail`, and auto-registered `resido_*` tools):

1. Open **Settings → Plugins → Add plugin** in DeepSeek Harness Desktop or Web.
2. Enter **`@resido/dsh`** and click **Install** *(or add `https://raw.githubusercontent.com/ziyingzhishang/resido/main/dsh-market.json` under **Plugin Market → Indexes** to browse and install in one click)*.
3. **Restart DeepSeek Harness** and toggle **Resido** ON in the Plugins page (`plugin_gate=on`).

All 8 governance mechanisms, the 4-view 5-language workbench, and all 7 `resido_*` agent tools activate automatically—no manual `package.json` or `cordis.patch.yml` edits are required.

---

### Option B: One-Line `dsh` CLI

```bash
# Desktop profile
dsh plugin --profile desktop add @resido/dsh

# Web profile
dsh plugin --profile web add @resido/dsh

# Upgrade to latest
dsh plugin --profile desktop update @resido/dsh@latest
```

*(Note: If your DSH profile enforces `minimumReleaseAge` on freshly published npm packages, add `'- @resido/core@<ver>'` and `'- @resido/dsh@<ver>'` under `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`.)*

---

### Option C: Local Source Link (`link:`) — For Contributors / Local Development

1. Clone this repository into an independent local directory (outside your DSH workspace) and link its workspace packages:
   ```bash
   git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
   cd ~/Documents/resido && pnpm install --offline
   ```
2. Edit `~/.dsh/profiles/desktop/package.json` to add the local link dependency and register the DSH bundle:
   ```json
   {
     "dependencies": {
       "@resido/dsh": "link:/Users/<your-user>/Documents/resido/packages/dsh"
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
3. Sync the profile lockfile inside `~/.dsh/profiles/desktop`:
   ```bash
   cd ~/.dsh/profiles/desktop
   pnpm install --prefer-offline
   ```
   *(If `pnpm` is not on your global `PATH`, invoke DSH's bundled runtime: `$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node $HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs install --prefer-offline`.)*
4. **Restart DeepSeek Harness** and toggle **Resido** ON in the Plugins page (`plugin_gate=on`). *(The 7 `resido_*` tools register automatically; the legacy `@resido/dsh/core` subpath remains supported with duplicate-registration protection.)*

---

## 3. Data Directory, Switches & Configuration

Resido resolves its runtime data directory in strict priority order (`core/paths.js`):

1. `$RESIDO_DATA` (or legacy `$CL_DATA`) environment variable (recommended for custom deployments)
2. `<bridgeDir>/.data-root` pointer file
3. `<bridgeDir>/data` (when `<bridgeDir>` exists)
4. Default user data root: `~/.dsh/resido/data/` (`resido.db`), automatically reusing legacy `~/.dsh/contextledger/data/ledger.db` if present (zero data loss)

All live configuration files live inside the data root and take effect immediately (editable directly via the **Settings** tab in the DSH sidebar):

| File | Purpose | Default |
|---|---|---|
| `plugin_gate` | Master governance switch (automatically synced when toggling plugin in DSH Plugins UI) | `on` |
| `distill_switch` | Unified toggle for SNR paging, Delta v2 distillation, idle pre-distill, and Day-0 adoption | `on` |
| `gate_switch` | 6-criterion outbound constitutional guard mode (`act` / `check` / `off`) | `act` |
| `trigger.json` | SNR threshold (`0.35`), `minNoiseTokens` (`5000`), `coldStartNoiseTokens` (`3500`), `maxFoldTokens` (`18000`), `pressureRatioCeiling` (`0.42`), `preDistillEnabled`, `subTurnEnabled`, `maxShadowImages` (`4`), `protectUserTurnImages` (`true`) | Built-in defaults |
| `recall.json` | 3-channel Push auto-recall enablement, Top-K cap, token budget (`≤500 tok`) | `enabled: true` |
| `pruner.json` | Intra-turn text tool pruner (`keepRecentToolResults=4`, `triggerNoiseTokens=12000`, `thresholdChars=3000`) & batched native screenshot offload (`imageOffloadEnabled=true`, `keepRecentToolImages=2`, `imageOffloadMinTokens=3000`, `imageOffloadMinCount=3`) | `enabled: true` |
| `storage.json` | Zero-copy Zstd frame rollback & maintenance policy (`rollbackMode="zero-copy"` \| `"cow-snapshot"`, `tailBackupMaxTotalMb=32`, `tailBackupMaxPerSession=5`, `auditMaxBytes=2MB`, `auditKeepBytes=512KB`) | `rollbackMode: "zero-copy"` |
| `llm_distill.json` | Distillation model policy (`inherit` current session model or `custom` dedicated model) | `inherit` |
| `observe.json` + `sessions.json` | Observation scope: `global` (all sessions) or `allowlist` (fail-closed per-session allowlist) | `global` |

---

## 4. Built-In DSH Capabilities

### 4-View Workbench Sidebar

Once enabled, Resido adds a native theme-aligned sidebar tab with 4 views:
- **Cockpit**: Global KPIs, real LLM `usage` (`cachedInputTokens`), KV-cache-aware ROI (3-step net savings & break-even steps), live SNR quadrant, multi-granularity time buckets.
- **Workspace**: Per-session health bar, 6-criterion gate status, deterministic working-set preview, inline memory CRUD (`Lock 🔒` / `Unprotect 🛡️` / `Supersede` / `Lineage` / `Undo`), folding Diff, and O(1) raw source viewer.
- **Timeline**: Unified audit stream (folds, tool pruning, screenshot offloads, Push recalls with `cited` badges, gate events, manual curations) with composite same-ms cursor pagination and **one-click zero-copy dual-state rollback** (truncates Zstd frames cleanly with `.tail.zstd` delta backup and restores SQLite memory state).
- **Settings & Cold Sessions**: Live policy editor (including multimodal image offload / user-image protection controls, zero-copy vs. COW rollback mode, `.tail.zstd` / `audit.jsonl` limits, and one-click snapshot/orphan cleanup), distillation model selector, and zero-decompress discovery (`~3 ms`) + selective read-only import of unmanaged historical `.jsonl.zstd` sessions.

### Agent Tools (`toolProfile: "core"` default = 3 tools; `"full"` = 7)

Exposed via `@resido/dsh/core` (gated by `plugin_gate` and strict `project_key` isolation; default `core` registers `resido_recall`, `resido_remember`, and `resido_status` to minimize short-session schema tax). Native `/resido` slash commands support `pin [project]`, `forget`, `undo`, `why`, and `handoff`:
- `resido_status` — Master gate, Schema v13 DB footprint (`memoryEntitiesCount`), active/locked/auto-protected counts, gate & must-keep summary.
- `resido_report` — Read-only working-set token breakdown, slot distribution, gate/recall stats, and cold session overview.
- `resido_recall` — Read-only hybrid FTS5 + CJK substring recall (strictly session/project-isolated).
- `resido_live` — Inspect the deterministic rendered working set for the active session.
- `resido_ingest` — Preview (`dry-run` default) or selectively import (`apply: true`) high-value constraints/decisions from cold sessions.
- `resido_workset` — Assemble protected `[🔒]`/`[🛡️]` constraints + task-relevant context for subagents.
- `resido_result` — Merge settled subagent findings back into the parent session's SQLite working memory.

### 12 Local HTTP Endpoints (`/api/resido/v2/*`)

All routes also expose backward-compatible `/api/contextledger/v2/*` aliases. All `POST` routes enforce a lightweight CSRF/Origin guard (allowing internal IPC, loopback, and Electron origins while rejecting cross-site external web origins):
- `GET /v2/sessions` · `GET /v2/workspace` · `GET /v2/source` · `GET /v2/timeline` · `GET /v2/savings` · `GET /v2/cockpit` · `GET /v2/live-pulse`
- `POST /v2/memories` · `POST /v2/memories/act` · `POST /v2/memories/undo`
- `POST /v2/actions` (`distill-now` / `apply-memories` / `rollback` / `prune` / `prune-noise` / `prune-snapshots` / `adopt-cold`)
- `GET|POST /v2/settings`

---

## 5. Development, Deployment & Rollback Rules

- **Frontend edits**: Edit the 16 modules under `packages/dsh/src/client/` (never hand-edit `client.js`), then run `npm run build:client` to regenerate `client.js` with an updated SHA-256 `src-manifest`. Reload the DSH web UI to pick up frontend changes.
- **Host-side edits (`index.js`, `core/`, `lib/`)**: Always **restart DeepSeek Harness** after modifying host-side code so new routes and schema migrations load cleanly.
- **Instant A/B disable**: Toggle the plugin off on DSH's Plugins page—`plugin_gate` flips to `off` immediately with zero active hooks or tool mutations.
- **Clean uninstall**: Remove the package entry from `~/.dsh/profiles/desktop/package.json` (and optional preset `cordis.patch.yml`), run `pnpm install --prefer-offline`, and restart DSH. Your SQLite database under `~/.dsh/resido/data/` (or legacy `~/.dsh/contextledger/data/`) remains intact unless manually deleted.
