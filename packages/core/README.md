# `@resido/core`

> **Resido's host-agnostic context runtime: a deterministic working set and structured memory for long-running AI agents.**<br>
> Pure **Node.js ≥ 24** + built-in **`node:sqlite`** (`Schema v13`, `WAL + FTS5`) · **Zero external runtime dependencies**.<br>
> [Main Docs](https://github.com/ziyingzhishang/resido#readme) · [简体中文 README](./README.zh-CN.md) · [Architecture](https://github.com/ziyingzhishang/resido/blob/main/docs/architecture.md) · [MCP Server (`@resido/mcp`)](https://www.npmjs.com/package/@resido/mcp) · [DSH Plugin (`@resido/dsh`)](https://www.npmjs.com/package/@resido/dsh) · [Claude Code (`@resido/claude`)](https://www.npmjs.com/package/@resido/claude)

---

## What Problem It Solves

Long-running coding and research agents fail in three predictable ways:

1. **Attention dilution & latency bloat**: Tool outputs, logs, and superseded plans pile up inside the context window, degrading reasoning long before the hard token limit.
2. **Summary drift & forgotten constraints**: Generic threshold summarization repeatedly rewrites summaries into summaries, silently erasing hard constraints, exact constants, and prior architecture decisions.
3. **Heavy memory infrastructure**: Typical vector-DB / embedding pipelines add latency, external services, and opaque chunk retrieval with no rollback path.

`@resido/core` solves this as an embedded, deterministic, sub-millisecond working-set engine: it measures **Foldable-Span SNR** without calling an LLM, guards hard constraints as **Tier-0 constitutional invariants**, evolves memory incrementally via **Delta v2 (`M1..Mn` + `supersedes_id`)**, and retrieves archived evidence on demand with **hybrid FTS5 + CJK + Bayesian citation feedback**.

---

## Modules & Capabilities

Every subsystem is exported both from `@resido/core` and as a focused subpath import:

| Subpath | Responsibility |
|---|---|
| `@resido/core/config` | Unified `settings.json` (`schemaVersion: 1`) registry, `SETTINGS_BOUNDS` SSOT (27 bounds), legacy flat-file bridge & migration (`detectLegacyConfigFiles`, `migrateLegacyConfigs`), and hot-path primitives (`statSig`, `atomicWriteFileSync`, `readCachedJson`, `boundMap`, `boundSet`). |
| `@resido/core/store` | Single-file SQLite WAL + FTS5 engine (`Schema v13`): typed slots (`goal`, `constraint`, `decision`, `progress`, `open_issue`, `next_step`, `note`), `project_key` workspace isolation, Tier-0a (`user_locked`) & Tier-0b (`auto_protected`), Delta v2 `supersedes_id` lineage, bi-temporal columns & `memory_entities`, logical rollback anchors (`pre_fold_seq`, `rollback_kind`), reversible pre-fold snapshots (`memories_snapshot_json`), secret redaction (`[REDACTED]`), and lazy `kv_defer_events` telemetry. |
| `@resido/core/memory-graph` | Schema v13 entity co-occurrence graph, bi-temporal recall, `normalizeFactKey()`, `quarantineSupersededEchoes()`, and RRF fusion. |
| `@resido/core/kv-profile` | Provider-aware KV Cache pricing profiles (`anthropic`, `deepseek`, `openai`, `default`), O(N) change-point & thrashing detectors, and paired deferral gating. |
| `@resido/core/embedding-http` | Optional zero-dep OpenAI-compatible HTTP `EmbeddingPort` (default disabled, fail-soft, secret-stripped config, lazy SQLite `memory_embeddings` cache). |
| `@resido/core/plan-parser` | Plain-text execution-plan parser feeding Tier 0.5 state reduction. |
| `@resido/core/media` | Cross-LLM multimodal image normalizer supporting DSH (`attachment`), Anthropic (`source`), OpenAI (`image_url` / `input_image`), and MCP (`mimeType`/`data`) blocks with `offloaded` idempotency, 512×512 tile vision-token estimation, provenance placeholders, and batched tool-screenshot offload selection. |
| `@resido/core/execution` | Tier 0.5 execution-control state reducer & bounded renderer (`≤600 tok`): recognizes structured planning tools (`todo_write`, `TodoWrite`, `update_plan`, `update_steps`, `task_write`) with conservative checklist fallback, transitive multi-fold continuity, and 1-cycle auto-retirement after completion. |
| `@resido/core/snr` | Zero-LLM (`<1 ms`) Foldable-Span SNR probe (including `mediaNoiseTokens` & `maxShadowImages=4` cap) and 3-arm cold-start trigger (`snr-degraded`, `snr-coldstart`, `capacity-ceiling`) with 3 cold-start regimes. |
| `@resido/core/workset` | Deterministic attention-budgeted working-set renderer (`≤ maxTokens`) with Tier-0 budget exemption and slot priority ordering. |
| `@resido/core/recall` | 3-channel Push auto-recall engine (`direct`, `focus-augmented`, `tool-discovery`): hybrid FTS5 + CJK 2-gram + semantic `tags`, superseded-rule hiding, and Bayesian citation-feedback weighting. |
| `@resido/core/compact` | Tool-call pairing invariant checker (`eventDelta`), balanced foldable-span selector (`selectShadowSpan` / `selectSubTurnShadowSpan`), active-turn user image protection (`protectUserTurnImages`), and constitutional `preserveSeqs` protection. |
| `@resido/core/llm-distill` | Delta v2 (`keep / drop / replace / add`) prompt builder, tolerant JSON parser, and host-agnostic `complete` callback adapter for `distillWithLlm()`. |
| `@resido/core/pruner` | Host-agnostic 4-tier semantic tool-result pruner (`TOOL_CLASS`, `selectPrunableToolResults`, `planPruneBatch`, `detectReReadMisses`) with KV prefix-cost gate. |
| `@resido/core/transcript` | Host-agnostic OpenAI / Anthropic / MCP chat transcript normalizer (`normalizeTranscriptMessages`, `extractEventPlainText`) preserving tool-call pairing balance. |
| `@resido/core/tokens` | O(N) script-aware token estimator (CJK `0.68`, ASCII `0.25`, code `0.35`, emoji surrogate pairs) and KV-cache-aware ROI / break-even calculator. |
| `@resido/core/mustkeep` | Fail-closed open workitem/attention reader with strict session & workspace scoping. |
| `@resido/core/paths` | Host-agnostic data-root resolver (`$RESIDO_DATA`, defaults to `~/.resido/data/resido.db` on standalone hosts, with automatic zero-migration detection of existing `~/.dsh/resido/data` or `~/.dsh/contextledger/data`). |
| `@resido/core/ports` | Host-agnostic Ports & Adapters interfaces (`HostAdapter`, `MemoryStorePort`, `HostStatePort`, `SessionContextPort`, `TokenMeterPort`, `AuthoritySourcePort`) with `createHostAdapter` and `validateHostAdapter`. |
| `@resido/core/tools` | Shared pure-SQLite agent tool definitions (`TOOL_OUTPUT_SCHEMAS`, 7 `resido_*` tools) reused across DSH, MCP, and other host adapters. |

---

## Quick Start

### Install

```bash
npm install @resido/core
```

> **Requirement:** Node.js **≥ 24.0.0** (uses built-in `node:sqlite`).

### Minimal End-to-End Example

```js
import {
  openStore,
  renderWorkingSet,
  evaluateSnrTrigger,
  evaluatePushRecall,
} from "@resido/core";

// 1. Open single-file SQLite store (WAL + FTS5, Schema v12)
const store = openStore(null, {
  dataRoot: "/tmp/resido-demo",
  dbPath: "/tmp/resido-demo/resido.db",
});

const sessionId = "ses_demo";
const projectKey = process.cwd();

// 2. Record a constitutional constraint (auto-protected + user-locked)
store.createMemory({
  sessionId,
  projectKey,
  slot: "constraint",
  scope: "project",
  content: "Never introduce Python subprocesses on the hot path.",
  userLocked: true,
});

// 3. Render a deterministic attention-budgeted working set (<= 2,500 tokens)
const active = store.listMemories({ sessionId, projectKey, status: "active", includeShared: true });
const ws = renderWorkingSet({ memories: active, maxTokens: 2500 });
console.log(ws.text);

// 4. Probe whether a conversation span should fold (zero LLM, <1 ms)
const trigger = evaluateSnrTrigger({
  nodes: [],
  eventAt: () => undefined,
  pressureTokens: 62000,
  contextWindow: 128000,
});
console.log(trigger.shouldTrigger, trigger.reason);

// 5. Sub-millisecond Push recall against archived & cross-session pools
const recalled = evaluatePushRecall({
  store,
  sessionId,
  cue: "Python subprocess hot path rule",
});
console.log(recalled.injected, recalled.items.length);

store.close();
```

### Environment Variables

| Variable | Description |
|---|---|
| `RESIDO_DATA` | Override runtime data directory (also falls back to legacy `CL_DATA`). |
| `RESIDO_TITLE_DIR` | Optional session title cache directory (also falls back to legacy `CL_TITLE_DIR`). |

---

## Roadmap

- **Pluggable storage adapters**: Keep `node:sqlite` as the zero-dep default while allowing custom persistence backends for multi-node cloud agents.
- **Cross-family calibration presets**: Expose empirically tuned SNR / KV-ROI presets for Claude, GPT, DeepSeek, and open-weight long-context models.
- **Scale-gated graph diffusion**: Optional lightweight memory graph clustering only activated above thousands of active workspace entries.

---

## Documentation & Links

- **Repository & Benchmarks**: [github.com/ziyingzhishang/resido](https://github.com/ziyingzhishang/resido)
- **Technical Paper**: [English](https://github.com/ziyingzhishang/resido/blob/main/docs/paper/resido-attention-budget-context-governance.en.md) · [简体中文](https://github.com/ziyingzhishang/resido/blob/main/docs/paper/resido-attention-budget-context-governance.zh-CN.md)
- **Changelog & Contributing**: [CHANGELOG.md](https://github.com/ziyingzhishang/resido/blob/main/CHANGELOG.md) · [CONTRIBUTING.md](https://github.com/ziyingzhishang/resido/blob/main/CONTRIBUTING.md)
- **License**: MIT
