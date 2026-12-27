# @resido/claude

面向 **Claude Code** 的官方插件原生适配包，基于 `@resido/core` 构建（零外部运行时依赖，纯 Node.js >= 24 + 内置 `node:sqlite` WAL/FTS5）。

## 目录组成

- `.claude-plugin/plugin.json` — Claude Code 官方插件清单（`resido`）。
- `hooks/hooks.json` — 基于 `${CLAUDE_PLUGIN_ROOT}` 路由 5 个官方生命周期事件：`SessionStart`、`UserPromptSubmit`、`PreCompact`、`SubagentStart`、`SubagentStop`。
- `.mcp.json` — 内置 stdio MCP 配置，自动联动 `@resido/mcp`。
- `skills/resido/SKILL.md` — `/resido` 工作流技能指引。
- `bin/resido-claude-hook.mjs` — 严格 fail-soft 的钩子 CLI（全路径退出码 `0`）。

## 共享 SQLite 数据库

`@resido/core`、`@resido/dsh`、`@resido/mcp` 与 `@resido/claude` 共享同一套数据库路径解析规则：

1. `--db <path>` 命令行参数
2. `RESIDO_DB` 环境变量
3. `RESIDO_DATA` 环境变量（`<RESIDO_DATA>/resido.db`）
4. 默认 `~/.resido/data/resido.db`

## 冷启动读写分离策略

- **只读类钩子**（`SessionStart`、`UserPromptSubmit`、`SubagentStart`）：当 `resido.db` 尚不存在时静默跳过，零磁盘写入、零建目录。
- **写入类钩子**（`PreCompact` 从 `transcript_path` 提取到硬约束/执行计划，`SubagentStop` 收到非空子代理结论）：按需自动初始化 `resido.db` 并落盘。

## 本地加载

```bash
claude --plugin-dir ./packages/claude
```
