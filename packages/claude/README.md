# @resido/claude

Native Claude Code plugin adapter for **Resido**, built on `@resido/core` (zero external runtime dependencies, pure Node.js >= 24 + built-in `node:sqlite` WAL/FTS5).

## Included Components

- `.claude-plugin/plugin.json` — Official Claude Code plugin manifest (`resido`).
- `hooks/hooks.json` — Lifecycle hook routing using `${CLAUDE_PLUGIN_ROOT}` for `SessionStart`, `UserPromptSubmit`, `PreCompact`, `SubagentStart`, and `SubagentStop`.
- `.mcp.json` — Bundled stdio MCP server configuration pointing to `@resido/mcp`.
- `skills/resido/SKILL.md` — Workflow guidance for working-set memory and compaction safety.
- `bin/resido-claude-hook.mjs` — Fail-soft hook & CLI (`exit 0` on all paths): lifecycle hooks plus `pin [project] <rule>`, `forget <id|keyword>`, `handoff`, and read-only `statusline`. `PreCompact` automatically deduplicates rules already present in `CLAUDE.md` / `AGENTS.md`.

## Shared SQLite Database

`@resido/claude` automatically discovers existing Resido databases across hosts in the following priority order:

1. `--db <path>` CLI argument or `RESIDO_DB` environment variable
2. `--data-root <dir>` / `RESIDO_DATA` / `RESIDO_DATA_ROOT` (`resido.db` if present, else `ledger.db`, else `resido.db`)
3. Standalone default `~/.resido/data/resido.db` (if present)
4. Existing cross-host / legacy DBs in order:
   - `~/.dsh/resido/data/resido.db`
   - `~/.dsh/contextledger/data/ledger.db`
   - `~/.resido/resido.db`
5. Cold-start fallback: `~/.resido/data/resido.db` (never created by read-only hooks)

## Cold-Start Behavior

- Read-only hooks (`SessionStart`, `UserPromptSubmit`, `SubagentStart`) skip silently without creating directories or DB files if `resido.db` does not exist yet.
- Write hooks (`PreCompact` when hard constraints or an active execution plan are extracted from `transcript_path`, and `SubagentStop` when a non-empty summary arrives) initialize `resido.db` on demand.

## Local Development

```bash
claude --plugin-dir ./packages/claude
```
