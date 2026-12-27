# @resido/claude

Native Claude Code plugin adapter for **Resido**, built on `@resido/core` (zero external runtime dependencies, pure Node.js >= 24 + built-in `node:sqlite` WAL/FTS5).

## Included Components

- `.claude-plugin/plugin.json` — Official Claude Code plugin manifest (`resido`).
- `hooks/hooks.json` — Lifecycle hook routing using `${CLAUDE_PLUGIN_ROOT}` for `SessionStart`, `UserPromptSubmit`, `PreCompact`, `SubagentStart`, and `SubagentStop`.
- `.mcp.json` — Bundled stdio MCP server configuration pointing to `@resido/mcp`.
- `skills/resido/SKILL.md` — Workflow guidance for working-set memory and compaction safety.
- `bin/resido-claude-hook.mjs` — Fail-soft hook CLI (`exit 0` on all paths).

## Shared SQLite Database

All Resido adapters (`@resido/core`, `@resido/dsh`, `@resido/mcp`, `@resido/claude`) share the same database path resolution:

1. `--db <path>` CLI argument
2. `RESIDO_DB` environment variable
3. `RESIDO_DATA` environment variable (`<RESIDO_DATA>/resido.db`)
4. Default `~/.resido/data/resido.db`

## Cold-Start Behavior

- Read-only hooks (`SessionStart`, `UserPromptSubmit`, `SubagentStart`) skip silently without creating directories or DB files if `resido.db` does not exist yet.
- Write hooks (`PreCompact` when hard constraints or an active execution plan are extracted from `transcript_path`, and `SubagentStop` when a non-empty summary arrives) initialize `resido.db` on demand.

## Local Development

```bash
claude --plugin-dir ./packages/claude
```
