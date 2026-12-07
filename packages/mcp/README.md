# `@resido/mcp` — Resido MCP Server

Zero-dependency **Model Context Protocol (MCP)** stdio server backed directly by Resido's **Node.js 24 + built-in `node:sqlite` (Schema v10, WAL + FTS5)** attention-budget context governance engine.

Connect **Claude Code**, **Cursor**, **Codex CLI**, **Windsurf**, or **Antigravity** to Resido in under 60 seconds.

---

## Requirements

- **Node.js ≥ 24.0.0** (uses built-in `node:sqlite`; zero `npm install` runtime dependencies).

---

## Quick Start

### 1. Run Directly from This Repository

```bash
git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
node ~/Documents/resido/packages/mcp/bin/resido-mcp.mjs --help
```

### 2. Configure Your MCP Client

#### Claude Code / Cursor / Antigravity (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "resido": {
      "command": "node",
      "args": [
        "/absolute/path/to/resido/packages/mcp/bin/resido-mcp.mjs",
        "--db", "~/.resido/resido.db",
        "--budget", "2500"
      ]
    }
  }
}
```

#### Claude Code CLI

```bash
claude mcp add resido -- node /absolute/path/to/resido/packages/mcp/bin/resido-mcp.mjs --db ~/.resido/resido.db
```

#### CLI Options & Environment Variables

| Flag | Env Var | Default | Description |
|---|---|---|---|
| `--db <path>` | `RESIDO_DB` | `~/.resido/resido.db` | Single-file SQLite database path (`WAL + FTS5`) |
| `--project <dir>` | `RESIDO_PROJECT` | `process.cwd()` | Normalized workspace key for strict `0.0%` cross-project isolation |
| `--session <id>` | `RESIDO_SESSION` | `default` | Default session identifier |
| `--budget <tokens>` | `RESIDO_BUDGET` | `2500` | Default working-set attention budget cap |

---

## Exposed Capabilities

### 8 Tools (`resido_*`)

| Tool | Role |
|---|---|
| `resido_workset` | Render deterministic attention-budgeted working set (`≤ max_tokens`), exempting Tier-0a (`user_locked`) and Tier-0b (`auto_protected`) invariants |
| `resido_remember` | Store a typed slot (`goal`, `constraint`, `decision`, `progress`, `open_issue`, `next_step`, `note`) with automatic secret redaction (`[REDACTED]`), project isolation, and Turn-1 hard-constraint auto-protection |
| `resido_recall` | Hybrid FTS5 + CJK substring + semantic tag recall across active and cold archived pools, hiding superseded predecessors and updating Bayesian citation feedback |
| `resido_evolve` | Delta v2 memory evolution: atomically supersede an outdated rule (`supersedes_id`) or inspect full ancestor/descendant lineage (`mode="lineage"`) |
| `resido_govern` | Lock/unlock/unprotect/resolve/archive/delete/restore memories, `undo` last curation, or `rollback_checkpoint` atomically preserving post-fold manual locks |
| `resido_snr_check` | Run Resido's `<1 ms`, zero-LLM Foldable-Span SNR & 3-Arm Cold-Start Trigger probe on a conversation transcript |
| `resido_fold` | Atomically apply a structured Delta/Slot fold checkpoint with pre-fold reversible `memories_snapshot_json` snapshot and honest KV-aware ROI accounting |
| `resido_status` | Inspect Schema v10 DB health, invariant counts, latest checkpoint, and recall summary |

### 3 Resources

- `resido://workset` — Live attention-budgeted working set (`text/markdown`)
- `resido://constitution` — Active Tier-0a + Tier-0b constitutional invariants (`text/markdown`)
- `resido://status` — Engine telemetry (`application/json`)

### 2 Prompts

- `resido-handoff` — Generates a compact session handoff prompt with invariants + working set
- `resido-distill` — Generates the live `M1..Mn` Delta v2 catalog prompt for calling `resido_fold`

---

## Verification

```bash
node packages/mcp/tests/smoke_mcp.mjs
```
