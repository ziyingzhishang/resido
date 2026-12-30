<div align="center">

# Resido

**Keep your AI on task in long sessions.**<br>
*Pronounced `/ˈrɛzɪdoʊ/` (**REH-zi-doh**, from resident working set + Latin resīdō).*

[![CI](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml/badge.svg)](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml)
[![npm @resido/mcp](https://img.shields.io/npm/v/@resido/mcp.svg?label=%40resido%2Fmcp)](https://www.npmjs.com/package/@resido/mcp)
[![npm @resido/core](https://img.shields.io/npm/v/@resido/core.svg?label=%40resido%2Fcore)](https://www.npmjs.com/package/@resido/core)
[![npm @resido/dsh](https://img.shields.io/npm/v/@resido/dsh.svg?label=%40resido%2Fdsh)](https://www.npmjs.com/package/@resido/dsh)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md) · [30-Second Demo](#what-one-fold-looks-like) · [Architecture](./docs/architecture.md) · [MCP Server (`@resido/mcp`)](./packages/mcp/README.md) · [DSH Guide](./docs/dsh-guide.md) · [Benchmarks](./docs/benchmarks.md) · [Design](./docs/design.md) · [Technical Paper (EN)](./docs/paper/resido-attention-budget-context-governance.en.md) | [中文](./docs/paper/resido-attention-budget-context-governance.zh-CN.md) · [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md)

</div>

**Resido is a context plugin for DeepSeek Harness (DSH).** It automatically clears irrelevant context noise and keeps your goal, hard constraints, and unfinished plan in front of the AI. You keep working; Resido keeps the AI on task. The plugin and its data run locally (Node.js ≥ 24), with no account and no API key.

```bash
dsh plugin --profile desktop add @resido/dsh
```

Then **restart DeepSeek Harness** and turn **Resido** on in **Settings → Plugins** (`plugin_gate=on`). Configuration defaults are built in; there is nothing to tune. Switch it off in the same place, or roll a fold back from the workbench.

**Three moments you will notice**
- Rules you set earlier still hold later.
- Unfinished work does not suddenly lose its thread.
- Decisions you changed are not reopened.

**New in 0.5.0**: after a cleanup, inspect the measured ΔSNR and re-read-miss signals; before rewriting the prompt prefix, check that it pays off against KV-cache cost; rerun the public zero-PII benchmarks yourself (see [Empirical Benchmarks](./docs/benchmarks.md) for commands, sample sizes, and limits).

**0.7.0**: introduces SQLite **Schema v13** entity co-occurrence graph & bi-temporal recall (`LongMemEval --zero-meta` Clean Accuracy `55.0% → 95.0%`, `Stale = 0/15`), optional zero-dep HTTP `EmbeddingPort` (`@resido/core/embedding-http`) with lazy vector caching, Settings UI, and recall channel telemetry, provider-aware KV Cache + change-point gating (`@resido/core/kv-profile`) with `kvDeferred` telemetry across 5 locales (`1,378` keys/locale), default `toolProfile: "core"` (3 tools, cutting short-session schema tax >60%), `/resido pin | forget | undo | why | handoff`, preset-first scrollable Settings UI, cross-host `@resido/mcp` & `@resido/claude` parity (incl. `pin`/`forget`/`handoff`/`statusline`, memory hygiene, unified `resido doctor`, & `CLAUDE.md`/`AGENTS.md` dedup), modular splitting across 9 oversized files (`fileLineCeilings` `15 → 6`), graded hot-path catch observability (`maxEmptyCatches` `234 → 102`), and zero-`any` `@resido/core` `.d.ts` declarations (`G9 maxDtsAny: 0`).

**0.6.0**: aligns `@resido/dsh` with official DSH plugin contracts (Ports & Adapters via `@resido/core/ports`, reactive `ctx.inject`, `ctx.systemPrompt.context`, `ctx.sessionProjections`, `ctx.storageDomain` `resido_runtime` table contract, `compactionScope` telemetry, and `verify:dsh` 10-group ASAR contract gate), adds the native **`@resido/claude`** Claude Code plugin with `verify:claude` and 5-level cross-host SQLite DB discovery, switches Phase 2 unified config writes to `settings.json` only with UI/CLI migration, accelerates recall 7–15× via FTS5 `CROSS JOIN` + active-overflow recall fix, upgrades `e2e_drift_eval` to 12–15 stages, and zeroes out all remaining 155 UI hardcoded CJK strings across 5 locales (`1,365` keys/locale).

**0.5.1 is a documentation & metadata-only republish**: the npm package READMEs, 5-language DSH plugin card descriptions, demo covers/redacted stills, and package docs are aligned with 0.5.0; runtime code and behavior are unchanged.

## What it preserves (reproducible)

| Metric | Resido 0.7.0 | Common baselines |
|---|---:|---|
| Constraint survival (CSR) | **100.0%** | Official 50% wall `70.8%` · Fixed every 6 turns `83.3%` |
| Cross-turn recall (Recall@4) | **100.0%** | Official 50% wall `20.0%` · Fixed every 6 turns `20.0%` |
| LongMemEval `zero-meta` Clean Acc | **95.0%** | `oracle-meta` `100.0%` · Full context `75.0%` |
| Stale-fact exposure (update Qs) | **0 / 15** | Full context `15 / 15` |

> Measured on 8 zero-PII engineering traces and a 60-question LongMemEval-compatible suite (`--offline-oracle`). Both are deterministic offline replays requiring no API key—run `npm run bench:public` and `npm run bench:longmem` (~2 s) to reproduce. Full ablations, KV-billing comparisons, and private-trace history live in [docs/benchmarks.md](./docs/benchmarks.md).

## What one fold looks like

[![Play the 30-second Resido 0.5.1 demo](./docs/assets/resido-0.5.1/resido-0.5.1-demo-cover.en.png)](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4)

One 30-second capture from a local DeepSeek Harness session (fictional weekend-trip data; Mandarin narration with English subtitles). After one manual fold, context-window usage drops from `83.2K` to `6.75K` (folded span `83,171 → 339 tok`) and 11 work-memory items (`~339 tok`) remain. The capture is taken right after the fold, before later turns could amortize its one-time cost (distillation tokens, plus prefix-rebuild cost in KV mode), so the UI truthfully reports **−8.26K (not yet paid back)**. [Play the MP4](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4) · [English subtitles](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.en.srt) · [Three stills and measurement notes](./docs/demo-0.5.1.md)

**It is not** a memory library, a model change, or a prompt template. It manages what sits in front of the model during this session. Distillation still uses the host LLM, so it has a token and latency cost; rollback restores the session prefix and memory state, not external tool side effects. See [Known limitations & roadmap](./docs/design.md#honest-limitations--roadmap).

**Why this exists:** a context window is capacity, not attention. Every irrelevant token left in a long session dilutes attention, adds latency, and lets superseded plans interfere. Resido treats the live session as an online weighted working set: it folds low-signal text and vision noise, guards hard constraints as constitutional invariants, evolves memory incrementally, and rolls folds back without hot-path file copies. For mechanisms, caveats, and pre-0.5 history, read [Core Design](./docs/design.md#core-design) and the [technical paper](./docs/paper/resido-attention-budget-context-governance.en.md).

## Using Resido with Claude Code & other agents (MCP)

Not on DSH? Use the zero-dependency **`@resido/mcp`** server to keep hard constraints intact across **`/compact`** in Claude Code (requires Node.js ≥ 24):

```bash
# Add the MCP server
claude mcp add resido -- npx -y @resido/mcp --db ~/.resido/resido.db --budget 2500

# Preview and install Claude Code hooks (PreCompact guardrail + UserPromptSubmit recall)
npx -y @resido/mcp init --client claude-code --dry-run
npx -y @resido/mcp init --client claude-code --apply
```

For Cursor, Codex CLI, Windsurf, and Antigravity `mcpServers` JSON setup and the `inspect` CLI, see [`packages/mcp/README.md`](./packages/mcp/README.md). For the native Claude Code plugin (`@resido/claude`, auto-discovering shared DSH/standalone SQLite DBs), see [`packages/claude/README.md`](./packages/claude/README.md) (`claude --plugin-dir ./packages/claude`).

> **Scope note:** **Automatic folding is only available in the DeepSeek Harness plugin (`@resido/dsh`).** The MCP integration provides Tier 0/0.5 constraint protection, FTS5 push recall, `PreCompact` guardrail snapshots, and manual fold tools (`resido_snr_check` / `resido_fold`).

## Using Resido in DeepSeek Harness

- In DSH Desktop or Web, open **Settings → Plugins → Add plugin**, search **`@resido/dsh`**, install, restart, and toggle it on — or add the market index `https://raw.githubusercontent.com/ziyingzhishang/resido/main/dsh-market.json`.
- Upgrade via CLI: `dsh plugin --profile desktop update @resido/dsh@latest`.
- Full configuration, 12 `/api/resido/v2/*` HTTP routes, 7 agent tools, and local `link:` development are documented in [docs/dsh-guide.md](./docs/dsh-guide.md).

## Learn more

- [Benchmarks & Reproduction](./docs/benchmarks.md) — evidence-tiered (A/B/C) results, KV-billing ablations, and local verification commands
- [Design & Principles](./docs/design.md) — why Resido exists, core mechanisms, shipped milestones, and honest limitations
- [Architecture & Source Guide](./docs/architecture.md) — monorepo topology, Schema v12 layout, and frontend modules
- [DeepSeek Harness Guide](./docs/dsh-guide.md) — full DSH installation, settings, switches, routes, and tools
- [`@resido/mcp` README](./packages/mcp/README.md) — MCP tools, resources, prompts, hooks, `init`, and `inspect` CLI
- [Technical Paper (EN)](./docs/paper/resido-attention-budget-context-governance.en.md) · [技术论文 (ZH)](./docs/paper/resido-attention-budget-context-governance.zh-CN.md)
- [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md)

## License

[MIT](./LICENSE)
