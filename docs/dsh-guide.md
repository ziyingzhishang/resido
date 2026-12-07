# Using Resido in DeepSeek Harness (DSH) & Publishing to npm

[English](./dsh-guide.md) | [简体中文](./dsh-guide.zh-CN.md) · [Back to README](../README.md)

This guide explains how **Resido** (`packages/contextledger/`, v2.8 / Schema v10) runs inside **DeepSeek Harness (DSH)** today, how to configure its switches, workbench UI, and 7 agent tools, and how to package and publish it to **npm** so other DSH users can install it without cloning the source repository.

---

## 1. Prerequisites

- **DeepSeek Harness (DSH)** running on **Node.js ≥ 24** (DSH's bundled primary runtime includes Node 24 with built-in `node:sqlite`, WAL, and FTS5).
- Zero Python runtime or external npm dependencies are required (legacy v1 `cl.py` has been fully retired).

---

## 2. Installing in DeepSeek Harness

### Option A: Local Source Link (`link:`) — Available Today

1. Clone this repository into an independent local directory (outside your DSH workspace):
   ```bash
   git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
   ```
2. Edit `~/.dsh/profiles/desktop/package.json` to add the local link dependency and register the DSH bundle:
   ```json
   {
     "dependencies": {
       "@local/contextledger": "link:/Users/<your-user>/Documents/resido/packages/contextledger"
     },
     "dsh": {
       "profile": {
         "bundles": [
           "@local/contextledger"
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
   *(If `pnpm` is not on your global `PATH`, invoke DSH's bundled runtime: `$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node $HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/pnpm.mjs install --prefer-offline`.)*
4. *(Optional)* Expose the 7 pure-SQLite agent tools inside your Agent Preset's `cordis.patch.yml`:
   ```yaml
   - id: contextledger-core
     name: '@local/contextledger/core'
     config: {}
   ```
5. **Restart DeepSeek Harness** so the host process loads `index.js`, `core/`, and `lib/`.
6. Open the **Plugins** page in DSH and toggle the plugin **ON** (`plugin_gate=on`).

---

### Option B: Publishing & Installing via npm (Recommended for Distribution)

`packages/contextledger/package.json` already conforms to DSH's Cordis plugin manifest contract:

```json
{
  "name": "@resido/dsh",
  "version": "0.2.0",
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./core": "./core/index.js",
    "./icon": "./icon.svg",
    "./client": "./client.js"
  },
  "files": [
    "index.js",
    "core/",
    "lib/",
    "src/",
    "scripts/",
    "client.js",
    "cordis.patch.yml",
    "icon.svg",
    "README.md"
  ],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": ["@deepseek-ai/dsh-client-ui-theme"]
    }
  }
}
```

#### Maintainer Publish Checklist

1. In `packages/contextledger/package.json`:
   - Change `"name"` from `"@local/contextledger"` to your public npm package name (e.g., `"@resido/dsh"` or `"resido-dsh"`).
   - Remove `"private": true` and set `"license": "MIT"`, `"engines": { "node": ">=24.0.0" }`.
2. In `packages/contextledger/cordis.patch.yml`:
   - Update `name: '@local/contextledger'` to match your published npm package name (`name: '@resido/dsh'`).
3. Verify syntax, client bundle sync, and all 24 suites before publishing:
   ```bash
   npm run check
   npm test
   ```
4. Dry-run and publish to npm:
   ```bash
   cd packages/contextledger
   npm pack --dry-run
   npm publish --access public
   ```

#### End-User DSH Installation from npm

Once published, any DSH user can install Resido directly from npm without cloning GitHub:

1. Add the package to `~/.dsh/profiles/desktop/package.json`:
   ```json
   {
     "dependencies": {
       "@resido/dsh": "^0.2.0"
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
2. *(Optional)* Add the core tools plugin to an Agent Preset `cordis.patch.yml`:
   ```yaml
   - id: resido-core
     name: '@resido/dsh/core'
     config: {}
   ```
3. Run `pnpm install` inside `~/.dsh/profiles/desktop` and restart DSH.

---

## 3. Data Directory, Switches & Configuration

Resido resolves its runtime data directory in strict priority order (`core/paths.js`):

1. `$CL_DATA` environment variable (recommended for custom deployments)
2. `<bridgeDir>/.data-root` pointer file
3. `<bridgeDir>/data` (default in DSH: `~/.dsh/contextledger/data/`)

All live configuration files live inside the data root and take effect immediately (editable directly via the **Settings** tab in the DSH sidebar):

| File | Purpose | Default |
|---|---|---|
| `plugin_gate` | Master governance switch (automatically synced when toggling plugin in DSH Plugins UI) | `on` |
| `distill_switch` | Unified toggle for SNR paging, Delta v2 distillation, idle pre-distill, and Day-0 adoption | `on` |
| `gate_switch` | 6-criterion outbound constitutional guard mode (`act` / `check` / `off`) | `act` |
| `trigger.json` | SNR threshold (`0.35`), `minNoiseTokens` (`5000`), `coldStartNoiseTokens` (`3500`), `maxFoldTokens` (`18000`), `pressureRatioCeiling` (`0.42`), `preDistillEnabled`, `subTurnEnabled` | Built-in defaults |
| `recall.json` | 3-channel Push auto-recall enablement, Top-K cap, token budget (`≤500 tok`) | `enabled: true` |
| `pruner.json` | Intra-turn oversized tool-result pruner (`keepRecentToolResults=4`, `triggerNoiseTokens=12000`, `thresholdChars=3000`) | `enabled: true` |
| `llm_distill.json` | Distillation model policy (`inherit` current session model or `custom` dedicated model) | `inherit` |
| `observe.json` + `sessions.json` | Observation scope: `global` (all sessions) or `allowlist` (fail-closed per-session allowlist) | `global` |

---

## 4. Built-In DSH Capabilities

### 4-View Workbench Sidebar

Once enabled, Resido adds a native theme-aligned sidebar tab with 4 views:
- **Cockpit**: Global KPIs, real LLM `usage` (`cachedInputTokens`), KV-cache-aware ROI (3-step net savings & break-even steps), live SNR quadrant, multi-granularity time buckets.
- **Workspace**: Per-session health bar, 6-criterion gate status, deterministic working-set preview, inline memory CRUD (`Lock 🔒` / `Unprotect 🛡️` / `Supersede` / `Lineage` / `Undo`), folding Diff, and O(1) raw source viewer.
- **Timeline**: Unified audit stream (folds, tool pruning, Push recalls with `cited` badges, gate events, manual curations) with composite same-ms cursor pagination and **one-click dual-state rollback** (restores both transcript snapshot and SQLite memory state).
- **Settings & Cold Sessions**: Live policy editor, distillation model selector, and zero-decompress discovery (`~3 ms`) + selective read-only import of unmanaged historical `.jsonl.zstd` sessions.

### 7 Pure-SQLite Agent Tools

Exposed via `./core` (gated by `plugin_gate` and strict `project_key` isolation):
- `ledger_status` — Master gate, Schema v10 DB footprint, active/locked/auto-protected counts, gate & must-keep summary.
- `ledger_report` — Read-only working-set token breakdown, slot distribution, gate/recall stats, and cold session overview.
- `ledger_recall` — Read-only hybrid FTS5 + CJK substring recall (strictly session/project-isolated).
- `ledger_live` — Inspect the deterministic rendered working set for the active session.
- `ledger_ingest` — Preview (`dry-run` default) or selectively import (`apply: true`) high-value constraints/decisions from cold sessions.
- `ledger_workset` — Assemble protected `[🔒]`/`[🛡️]` constraints + task-relevant context for subagents.
- `ledger_result` — Merge settled subagent findings back into the parent session's SQLite working memory.

### 10 Local HTTP Endpoints (`/api/contextledger/v2/*`)

All `POST` routes enforce a lightweight CSRF/Origin guard (allowing internal IPC, loopback, and Electron origins while rejecting cross-site external web origins):
- `GET /v2/sessions` · `GET /v2/workspace` · `GET /v2/source` · `GET /v2/timeline` · `GET /v2/cockpit`
- `POST /v2/memories` · `POST /v2/memories/act` · `POST /v2/memories/undo`
- `POST /v2/actions` (`distill-now` / `apply-memories` / `rollback` / `prune` / `prune-noise` / `adopt-cold`)
- `GET|POST /v2/settings`

---

## 5. Development, Deployment & Rollback Rules

- **Frontend edits**: Edit modules under `packages/contextledger/src/client/01-constants.js` through `08-workbench.js` (never hand-edit `client.js`), then run `npm run build:client` to regenerate `client.js` with an updated SHA-256 `src-manifest`. Reload the DSH web UI to pick up frontend changes.
- **Host-side edits (`index.js`, `core/`, `lib/`)**: Always **restart DeepSeek Harness** after modifying host-side code so new routes and schema migrations load cleanly.
- **Instant A/B disable**: Toggle the plugin off on DSH's Plugins page—`plugin_gate` flips to `off` immediately with zero active hooks or tool mutations.
- **Clean uninstall**: Remove the package entry from `~/.dsh/profiles/desktop/package.json` (and optional preset `cordis.patch.yml`), run `pnpm install --prefer-offline`, and restart DSH. Your SQLite database under `~/.dsh/contextledger/data/` remains intact unless manually deleted.
