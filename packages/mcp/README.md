# `@resido/mcp`

> **Zero-dependency Model Context Protocol (MCP) server for attention-budget context governance.**  
> Backed by `@resido/core` (**Node.js ≥ 24 + built-in `node:sqlite`**, `Schema v12`, `WAL + FTS5`).  
> [Main Docs](https://github.com/ziyingzhishang/resido#readme) · [简体中文 README](./README.zh-CN.md) · [Core Kernel (`@resido/core`)](https://www.npmjs.com/package/@resido/core) · [DSH Plugin (`@resido/dsh`)](https://www.npmjs.com/package/@resido/dsh)

---

## What Problem It Solves

Generic "memory MCP" servers act like passive key-value stores or vector RAG boxes—they dump unbounded snippets into your prompt, let outdated rules contradict new decisions, and offer no visibility into context bloat or rollback safety.

`@resido/mcp` brings Resido's **attention-budget working-set engine** to any MCP-compatible agent (**Claude Code**, **Cursor**, **Codex CLI**, **Windsurf**, **Antigravity**) in under 60 seconds:

- **Hard constraints never get forgotten**: Tier-0a (`user_locked`) and Turn-1 Tier-0b (`auto_protected`) invariants are exempt from budget truncation.
- **Zero-drift rule evolution**: Superseded decisions are atomically archived via `supersedes_id` lineage (`resido_evolve`), preventing old/new rule contradictions.
- **Proactive fold & safe rollback**: Check context signal-to-noise ratio in `<1 ms` (`resido_snr_check`), fold cleanly with a pre-fold memory snapshot (`resido_fold`), and undo or roll back anytime (`resido_govern`).
- **Strict workspace isolation & secret redaction**: Normalized `project_key` guarantees `0.0%` cross-project leakage; API tokens/keys are automatically redacted as `[REDACTED]` before hitting disk.

---

## Quick Start

### Requirements

- **Node.js ≥ 24.0.0** (uses built-in `node:sqlite`; zero third-party runtime dependencies).

### 1. Verify via `npx` (No Cloning Required)

```bash
npx -y @resido/mcp --help
```

### 2. Connect Your MCP Client

#### Claude Code / Cursor / Windsurf / Antigravity (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "resido": {
      "command": "npx",
      "args": [
        "-y",
        "@resido/mcp",
        "--db", "~/.resido/resido.db",
        "--budget", "2500"
      ]
    }
  }
}
```

#### Claude Code CLI

```bash
claude mcp add resido -- npx -y @resido/mcp --db ~/.resido/resido.db

# Optional: preview & apply automatic Claude Code lifecycle hooks (UserPromptSubmit Push Recall + PreCompact Tier 0/0.5 guardrail)
npx -y @resido/mcp init --client claude-code --dry-run
npx -y @resido/mcp init --client claude-code --apply
```

#### Cursor Rules Integration

```bash
npx -y @resido/mcp init --client cursor --dry-run
npx -y @resido/mcp init --client cursor --apply
```

### 3. CLI Options & Environment Variables

| Flag | Env Var | Default | Description |
|---|---|---|---|
| `--db <path>` | `RESIDO_DB` | `~/.resido/resido.db` | Single-file SQLite database path (`WAL + FTS5`) |
| `--project <dir>` | `RESIDO_PROJECT` | `process.cwd()` | Normalized workspace key for strict cross-project isolation |
| `--session <id>` | `RESIDO_SESSION` | `default` | Default session identifier |
| `--budget <tokens>` | `RESIDO_BUDGET` | `2500` | Default working-set attention budget cap |

---

## Typical Agent Workflow

1. **Session start / handoff**: Read `resido://workset` (or call `resido_workset`) to load protected invariants + typed active slots within your token budget.
2. **During work**:
   - Call `resido_remember` when a hard constraint, architectural decision, or open issue emerges.
   - Call `resido_recall` when you need historical evidence from archived or cross-session memories.
   - Call `resido_evolve` whenever a newer decision replaces an earlier rule (keeps lineage, hides the outdated rule from recall).
3. **Long-session compaction**: Call `resido_snr_check` on the current transcript; when folding is advised, invoke `resido-distill` + `resido_fold` to commit a reversible checkpoint.
4. **Recovery**: Call `resido_govern` (`undo` or `rollback_checkpoint`) if a fold or edit needs to be reverted without losing newer manual locks.

---

## Exposed Capabilities

### 8 Tools (`resido_*`)

| Tool | Purpose |
|---|---|
| `resido_workset` | Render a deterministic Strict 6-Slot Schema v2 working set (`≤ max_tokens`, per-slot cardinality caps) plus structured `schema` JSON (`goal`, `constraints`, `decisions`, `verified_state`, `open_questions`, `next_action`), exempting Tier-0a (`user_locked`) and Tier-0b (`auto_protected`) invariants. |
| `resido_remember` | Store a typed slot (`goal`, `constraint`, `decision`, `verified_state`/`progress`, `open_questions`/`open_issue`, `next_action`/`next_step`, `note`) with automatic secret redaction, project isolation, Turn-1 hard-constraint auto-protection, and read-only cross-session `conflictCandidates` hints (never silently overwrites existing rules). |
| `resido_recall` | Hybrid FTS5 + CJK substring + semantic tag recall across active and archived pools, hiding superseded rules and updating Bayesian citation feedback. |
| `resido_evolve` | Delta v2 memory evolution: atomically supersede an outdated rule (`supersedes_id`) or inspect full ancestor/descendant lineage (`mode="lineage"`). |
| `resido_govern` | Lock, unlock, unprotect, resolve, archive, delete, restore memories, `undo` last curation, or `rollback_checkpoint` (restores SQLite memory while preserving post-fold manual locks, returning logical `preFoldSeq` & `rollbackKind`). |
| `resido_snr_check` | Run Resido's `<1 ms`, zero-LLM Foldable-Span SNR & 3-Arm Cold-Start Trigger probe on text or **multimodal** transcripts (OpenAI / Anthropic / MCP / DSH image blocks), with optional `cache_hit_ratio` → SSOT `kvMutationRoi` break-even advice, Tier 0.5 `executionState` extraction, and `mediaOffload` advice for stale tool screenshots. |
| `resido_fold` | Atomically commit a structured Delta/Slot fold checkpoint with pre-fold reversible `memories_snapshot_json`, optional logical `pre_fold_seq` (`rollbackKind="logical"`, zero host-log copying), and KV-aware ROI accounting. |
| `resido_status` | Inspect Schema v12 DB health, closed-loop telemetry (`snrAfterStats`, `reReadMisses`, `reReadMissRate`), invariant counts, latest checkpoint, and recall summary. |

### Lifecycle Hook & Init CLI Subcommands (Zero Dependencies, Strictly Fail-Soft)

- `resido-mcp hook user-prompt` — Claude Code `UserPromptSubmit` hook: reads stdin JSON, runs `<3 ms` FTS5 + CJK Push Recall, and returns `hookSpecificOutput.additionalContext` only on hits (exits `0` silently on miss or error).
- `resido-mcp hook pre-compact` — Claude Code `PreCompact` hook: renders a bounded Tier 0 + Tier 0.5 guardrail snapshot right before host compaction.
- `resido-mcp init --client claude-code|cursor [--dry-run|--apply]` — Defaults to `--dry-run` preview; `--apply` atomically merges into `.claude/settings.local.json` (preserving all existing hooks) or writes `.cursor/rules/resido.mdc`.
- `resido-mcp inspect [--db <path>] [--project <dir>] [--json] [--web [--port <n>]]` — Read-only local diagnostic CLI (terminal summary or `--json`) and optional single-page browser viewer strictly bound to `127.0.0.1` showing DB health, Tier-0 invariants, cross-session project conflicts, `supersedes_id` evolution lineage, and closed-loop telemetry.

### 3 Resources

- `resido://workset` — Live attention-budgeted working set (`text/markdown`)
- `resido://constitution` — Active Tier-0a + Tier-0b constitutional invariants (`text/markdown`)
- `resido://status` — Engine telemetry (`application/json`)

### 2 Prompts

- `resido-handoff` — Generates a compact session handoff prompt carrying invariants + working set
- `resido-distill` — Generates the live `M1..Mn` Delta v2 catalog prompt for calling `resido_fold`

---

## Roadmap

- **Streamable HTTP / SSE transport**: Optional remote server mode alongside zero-config stdio for shared team workspaces.
- **MCP sampling integration**: Optional client-delegated distillation so `resido_fold` can auto-distill transcripts when the host supports MCP sampling.

---

## Verification & Development

```bash
# Run end-to-end stdio JSON-RPC 2.0 test suite
node packages/mcp/tests/smoke_mcp.mjs
```

- **Protocol compatibility**: MCP `2024-11-05` & `2025-03-26`, both NDJSON and `Content-Length` framing.
- **Repository & Architecture**: [github.com/ziyingzhishang/resido](https://github.com/ziyingzhishang/resido)
- **License**: MIT
