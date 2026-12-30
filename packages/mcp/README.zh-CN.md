# `@resido/mcp`

> **零外部依赖的 Model Context Protocol（MCP）服务端，接入 Resido 上下文运行时。**<br>
> 由 `@resido/core`（**Node.js ≥ 24 + 内置 `node:sqlite`**，`Schema v13`，`WAL + FTS5`）直接驱动。  
> [English README](./README.md) · [项目主页](https://github.com/ziyingzhishang/resido/blob/main/README.zh-CN.md) · [Core (`@resido/core`)](https://www.npmjs.com/package/@resido/core) · [DSH (`@resido/dsh`)](https://www.npmjs.com/package/@resido/dsh)

---

## 解决什么痛点

市面上大多数“记忆 MCP”本质上只是被动的 KV 存储或向量 RAG 检索箱：它们容易把无边界片段灌进上下文、允许过时旧规则与新决策并存冲突，而且对上下文膨胀与回滚安全毫无感知。

`@resido/mcp` 将 Resido 的**注意力预算工作集引擎**在 60 秒内接入任意支持 MCP 的客户端（**Claude Code**、**Cursor**、**Codex CLI**、**Windsurf**、**Antigravity**）：

- **硬约束永不丢失**：Tier-0a（人工锁定）与首轮 Tier-0b（硬约束自动保护）天然豁免预算裁剪。
- **零漂移规则演进**：新方案通过 `resido_evolve`（`supersedes_id`）原子替代旧规则并归档旧项，杜绝新旧矛盾并存。
- **主动换页 + 可逆回滚**：`<1 ms` 探测上下文信噪比（`resido_snr_check`），换页前自动拍摄记忆快照（`resido_fold`），随时一键撤销或回滚（`resido_govern`）。
- **严格工作区隔离 + 密钥脱敏**：按规范化 `project_key` 实现 `0.0%` 异项目串味；常见 API Token 落库前自动脱敏为 `[REDACTED]`。

---

## 快速上手

### 环境要求

- **Node.js ≥ 24.0.0**（使用内置 `node:sqlite`，运行时零第三方依赖）。

### 1. 通过 `npx` 直接验证（无需克隆源码）

```bash
npx -y @resido/mcp --help
```

### 2. 配置你的 MCP 客户端

#### Claude Code / Cursor / Windsurf / Antigravity（`mcpServers` JSON）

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

#### Claude Code CLI 一行接入

```bash
claude mcp add resido -- npx -y @resido/mcp --db ~/.resido/resido.db

# 可选：预览并原子写入 Claude Code 自动生命周期钩子（UserPromptSubmit 主动召回 + PreCompact Tier 0/0.5 护栏）
npx -y @resido/mcp init --client claude-code --dry-run
npx -y @resido/mcp init --client claude-code --apply
```

#### Cursor Rules 一键接入

```bash
npx -y @resido/mcp init --client cursor --dry-run
npx -y @resido/mcp init --client cursor --apply
```

### 3. CLI 参数与环境变量

| 参数 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `--db <path>` | `RESIDO_DB` | `~/.resido/resido.db` | 单文件 SQLite 数据库路径（`WAL + FTS5`） |
| `--project <dir>` | `RESIDO_PROJECT` | `process.cwd()` | 规范化工作区标识，严格隔离不同项目记忆 |
| `--session <id>` | `RESIDO_SESSION` | `default` | 默认会话 ID |
| `--budget <tokens>` | `RESIDO_BUDGET` | `2500` | 默认工作集注意力预算上限 |

---

## 典型 Agent 使用闭环

1. **会话启动 / 跨端交接**：读取 `resido://workset`（或调用 `resido_workset`），在严格预算帽内载入宪法约束与活跃槽位。
2. **任务推进中**：
   - 出现硬约束、架构决策或未决问题时调用 `resido_remember`；
   - 需要回溯历史决策或跨会话证据时调用 `resido_recall`；
   - 新方案推翻旧方案时调用 `resido_evolve`（保留演化血缘、自动屏蔽旧规则）。
3. **长会话换页**：对当前对话轨迹调用 `resido_snr_check`；建议折叠时配合 `resido-distill` + `resido_fold` 提交可逆换页点。
4. **安全回退**：需撤回误操作或换页时调用 `resido_govern`（`undo` 或 `rollback_checkpoint`），自动保留换页后的人工锁定项。

---

## 暴露能力一览

### 8 个工具（`resido_*`）

| 工具 | 作用 |
|---|---|
| `resido_workset` | 渲染预算封顶、带单槽基数帽的严格 6 槽 Schema v2 工作集（`≤ max_tokens`）并返回结构化 `schema` JSON（`goal` / `constraints` / `decisions` / `verified_state` / `open_questions` / `next_action`），自动豁免 Tier-0a/0b 宪法不变量。 |
| `resido_remember` | 写入结构化语义槽位（支持 `goal` / `constraint` / `decision` / `verified_state`（`progress`） / `open_questions`（`open_issue`） / `next_action`（`next_step`） / `note`），自带密钥脱敏、项目隔离、首轮硬约束自动保护，以及只读跨会话 `conflictCandidates` 冲突提示（绝不静默覆盖旧规则）。 |
| `resido_recall` | FTS5 + 中文子串 + 语义标签混合召回（覆盖活跃与归档池），屏蔽已被替代旧规并更新贝叶斯引用反馈。 |
| `resido_evolve` | Delta v2 记忆演化：原子替代旧规则（`supersedes_id`）或查询完整祖先/后代演化链（`mode="lineage"`）。 |
| `resido_govern` | 锁定/解锁/解除自动保护/已解决/归档/删除/恢复、`undo` 上次修订或 `rollback_checkpoint` 原子回滚（保留换页后人工锁定项并返回逻辑 `preFoldSeq` 与 `rollbackKind`）。 |
| `resido_snr_check` | 在纯文本或**多模态**对话轨迹（兼容 OpenAI / Anthropic / MCP / DSH 图片块）上运行 `<1 ms` 零 LLM 的可折叠区间 SNR 与冷启探测，支持传入 `cache_hit_ratio` 输出唯一真源 `kvMutationRoi` 回本建议、提取 Tier 0.5 `executionState`，并输出历史工具截图的 `mediaOffload` 卸载建议。 |
| `resido_fold` | 原子提交结构化 Delta/槽位换页点，自动留存换页前可逆快照、可选逻辑 `pre_fold_seq`（`rollbackKind="logical"`，零宿主日志拷贝）与 KV Cache ROI 核算。 |
| `resido_status` | 查看 Schema v13 数据库健康度、闭环遥测（`snrAfterStats`、`reReadMisses`、`reReadMissRate`、`memoryEntitiesCount`）、受保护条目计数、最近换页与召回汇总。 |

### 生命周期钩子与 `init` 一键接入子命令（零外部依赖、严格 Fail-Soft）

- `resido-mcp hook user-prompt` — Claude Code `UserPromptSubmit` 钩子：读取 stdin JSON，`<3 ms` 运行 FTS5 + 中文主动召回，仅命中时输出 `hookSpecificOutput.additionalContext`（未命中或异常静默退出 `0`）。
- `resido-mcp hook pre-compact` — Claude Code `PreCompact` 钩子：在宿主压缩前自动渲染有界 Tier 0 + Tier 0.5 护栏快照，防止关键硬约束与执行计划被 prose 摘要冲掉。
- `resido-mcp init --client claude-code|cursor [--dry-run|--apply]` — 默认 `--dry-run` 预览；加 `--apply` 后原子合并写入 `.claude/settings.local.json`（保留用户已有配置与钩子）或生成 `.cursor/rules/resido.mdc`。
- `resido-mcp inspect [--db <path>] [--project <dir>] [--json] [--web [--port <n>]]` — 只读本地诊断命令（默认终端摘要或 `--json`），加 `--web` 启动仅监听 `127.0.0.1` 的零依赖单页浏览器视图，可视化查看 DB 健康度、Tier-0 约束、跨会话冲突、`supersedes_id` 演化血缘链与闭环遥测。

### 3 个资源（Resources）

- `resido://workset` — 当前注意力预算工作集（`text/markdown`）
- `resido://constitution` — 全部活跃 Tier-0a + Tier-0b 宪法约束（`text/markdown`）
- `resido://status` — 引擎状态遥测（`application/json`）

### 2 个 Prompt 模板

- `resido-handoff` — 生成携带宪法不变量与精简工作集的会话交接提示词
- `resido-distill` — 生成带实时 `M1..Mn` 编号目录的 Delta v2 蒸馏提示词（配合 `resido_fold` 使用）

---

## 迭代路线图

- **Streamable HTTP / SSE 传输模式**：在零配置 Stdio 之外可选支持远程服务端形态，便于团队共享项目工作记忆。
- **MCP Sampling 集成**：宿主支持 MCP Sampling 时，`resido_fold` 可自动委托客户端模型完成增量蒸馏。

---

## 验证与协议

```bash
# 运行 JSON-RPC 2.0 Stdio 端到端回归测试
node packages/mcp/tests/smoke_mcp.mjs
```

- **协议兼容性**：MCP `2024-11-05` 与 `2025-03-26`，同时支持 NDJSON 与 `Content-Length` 帧格式。
- **更新日志**：[CHANGELOG.zh-CN.md](https://github.com/ziyingzhishang/resido/blob/main/CHANGELOG.zh-CN.md)
- **开源协议**：MIT
