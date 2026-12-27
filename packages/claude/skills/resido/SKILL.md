---
name: resido
description: Attention-budget context governance for long Claude Code sessions using Resido's local SQLite WAL/FTS5 working-set store.
---

# Resido Context Governance

When the `resido` MCP server is connected in this session:

1. **Inspect status**: Call `resido_status` (or run `resido-claude-hook status`) to check active/locked memories, checkpoint count, and database path.
2. **Load working set**: Call `resido_workset` at session start or before architectural changes so locked invariants and active execution plans remain visible within budget.
3. **Lock hard constraints**: When the user states a non-negotiable requirement or decision, persist it via `resido_remember` (`slot: "constraint"` or `"decision"`).
4. **Evolve without drift**: When a newer decision replaces an older one, call `resido_evolve` (`mode: "supersede"`) rather than leaving contradictory active entries.
5. **Recall before guessing**: Use `resido_recall` to retrieve archived rationales, prior fixes, and cross-session constraints from SQLite FTS5.
6. **Preserve across compaction**: Lifecycle hooks (`PreCompact` and `SessionStart`) automatically extract recent hard constraints and execution plan state and restore them after compaction.
