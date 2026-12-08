# Resido 架构与源码导读

[English](./architecture.md) | **简体中文** · [返回中文 README](../README.zh-CN.md) · [参与贡献](../CONTRIBUTING.zh-CN.md)

本文梳理 Resido 三包 Monorepo 拓扑、在线热路径数据流、SQLite Schema v10 表结构、DSH 前端模块拆分与 25 套回归套件索引，帮助新贡献者在 5 分钟内定位任意子系统。

---

## 1. 三包 Monorepo 依赖拓扑

```text
                ┌──────────────────────────────────────────────┐
                │                 @resido/core                 │
                │  宿主无关的 Node 24 + node:sqlite 核心内核    │
                │  store · snr · workset · recall · compact    │
                │  llm_distill · tokens · mustkeep · paths     │
                └──────────────┬────────────────┬──────────────┘
                               │                │
               ┌───────────────▼───────┐  ┌─────▼──────────────────────────┐
               │      @resido/mcp      │  │          @resido/dsh           │
               │  零依赖 Stdio MCP 服务 │  │   DeepSeek Harness 原生插件   │
               │  8 工具 · 3 资源 ·    │  │   distill · gate · pruner ·    │
               │  2 Prompt（JSON-RPC）  │  │   subagent · live_sync ·       │
               │  Claude / Cursor /    │  │   v2_api · 4 视图 5 语言 UI    │
               │  Codex / Antigravity  │  │   7 个自动注册 Agent 工具      │
               └───────────────────────┘  └────────────────────────────────┘

                ┌──────────────────────────────────────────────┐
                │                     eval/                    │
                │  完全解耦的离线/真网评测套件（零生产引用）     │
                │  replay_bench · live_llm_eval · e2e_drift    │
                └──────────────────────────────────────────────┘
```

- **架构红线 1**：`@resido/core` 严禁包含宿主耦合逻辑与任何第三方运行时依赖。
- **架构红线 2**：`eval/` 仅只读引用 `@resido/core` 执行评测，严禁被生产运行时反向导入。

---

## 2. 在线热路径数据流（`<3 ms`，热路径零 LLM）

在 `@resido/dsh` 中（以及 `@resido/mcp` 的等价工具闭环中），每一轮推理依次经过 4 道亚毫秒级治理管线：

1. **单轮分段换页 + 轮内大工具瘦身（`agent/pre-step`）**：
   - 检查超长单轮是否需要分段折叠（`selectSubTurnShadowSpan`）或对已消费的超大工具返回执行批量瘦身（`pruner.js`），与在途异步蒸馏共享互斥锁（`isSessionDistilling`）避免自造 `surface-changed`。
2. **6 判据出站宪法守门（`agent/pre-step`，均值 `~1 ms`）**：
   - 校验 Tier 0a（人工锁定）、Tier 0b（首轮自动保护）、未结必保留项（`mustKeep`）、工作集预算、冗余度与近轮完整性。
3. **三通道 Push 自动召回 + 人工修订即时下发（`agent/pre-step`，`1–2 ms`）**：
   - 通过 FTS5 + 中文 2-gram + 语义标签从归档/跨会话池自动注入 `<resido-recall>`（`direct` / `focus-augmented` / `tool-discovery`），并结合引用反馈贝叶斯加权。
   - 尚未换页的活会话通过 `<resido-live-memory hash="...">` 即时下发工作台刚锁定的规则；子代理首步自动注入父会话精简工作集（`<resido-parent-workset>`，`≤900 tok`）。
4. **SNR 探针与 Delta v2 增量蒸馏（`session/event`，`0.35 ms` 探针 / 异步 LLM）**：
   - 评估可折叠区间 SNR 与三类冷启态（`snr.js`）；
   - 触发换页前拍摄 SQLite 记忆态快照（`memories_snapshot_json`）与异步 APFS COW 会话快照，执行 Delta v2（`M1..Mn`：`keep / drop / replace / add`），按原生 compaction 协议提交，并落库真实 LLM `usage`（含 `cachedInputTokens`）用于 KV Cache ROI 核算。

---

## 3. SQLite Schema v10 表结构速查（`@resido/core/store`）

单文件 SQLite（`WAL` + `FTS5` + 自动 `WAL TRUNCATE`），全新安装默认落 `~/.dsh/resido/data/resido.db`，若检测到存量 `~/.dsh/contextledger/data/ledger.db` 则自动无损沿用：

| 数据表 | 职责 | 核心字段 |
|---|---|---|
| `memories` | 结构化工作记忆与演化血缘链 | `id`、`session_id`、`scope`（`session`/`project`/`global`）、`project_key`、`slot`（7 槽位）、`content`、`tags`、`status`、`user_locked`、`auto_protected`、`survival_count`、`supersedes_id`、`source_seqs`、`recall_hits`、`recall_cites` |
| `memories_fts` | FTS5 全文虚拟索引 | 由触发器与 `memories` 自动同步，配合中文 `LIKE` 兜底 |
| `checkpoints` | 换页/瘦身留痕与可逆记忆快照 | `id`、`session_id`、`trigger_source`、`distill_mode`、`status`、`before_tokens`、`after_tokens`、`snr_before`、`llm_input_tokens`、`llm_output_tokens`、`llm_cached_tokens`、`usage_source`、`memories_snapshot_json`、`snapshot_path`、`diff_json` |
| `gate_events` | 6 判据出站守门遥测 | `session_id`、`verdict`、`count`、`reasons_json`、`criteria_json`、`check_ms`（7 天滚动保留） |
| `recall_events` | Push 召回漏斗与引用闭环 | `id`、`session_id`、`cue`（已脱敏）、`candidate_count`、`hit_count`、`injected_tokens`、`cited`、`cited_count`、`skip_reason` |
| `curation_log` | 人机协作修订审计与撤销栈 | `memory_id`、`session_id`、`op`、`before_json`、`after_json` |
| `session_snapshots` | 跨重启活会话压力与 SNR 缓存 | `session_id`、`model`、`turns`、`pressure_tokens`、`pressure_ratio`、`snr` |

---

## 4. DSH 前端模块化架构（`packages/dsh/src/client/`）

**严禁直接修改 `packages/dsh/client.js`**。它由 `packages/dsh/scripts/build-client.mjs` 从 8 个源码模块 + 5 语言字典（`zh-CN`、`en`、`zh-HK`、`zh-TW`、`ja`）确定性组装：

- `01-constants.js`：5 语言 i18n 运行时、宿主语言同步、持久化键（`resido-*` 兼容 `cl-v2-*`）
- `02-styles.js`：单例宿主令牌样式表（`--dsw-alias-*`、`--dsh-frame-top-clearance`、Container Queries）
- `03-utils.js`：带 `AbortController` 的 `apiJson`、格式化工具、统一分页器 `PaginationBar`
- `04-cockpit.js`：全局驾驶舱（KPI、KV-ROI、实时 SNR 象限、多粒度时间桶、会话抽屉）
- `05-workspace.js`：会话工作台（健康条、6 判据条、工作集所见即所得协作、Diff、原文溯源）
- `06-timeline.js`：运作时间线（同毫秒复合游标分页、降噪筛选、双态一键回滚）
- `07-settings.js`：策略配置编辑器、蒸馏模型选择器、冷会话发现与只读导入
- `08-workbench.js`：Cordis 槽位挂载（`sidebar.panellist`、`conversation.view`、`sidebar.right.pane.tab`）

---

## 5. 回归测试套件索引（共 25 套）

通过 `npm test`（`scripts/run-tests.mjs`）一键运行，全量约 3 秒完成：

| 分组 | 套件 | 验证范围 |
|---|---|---|
| **核心存储与主链路** | `smoke_v44`–`smoke_v50` | SQLite WAL/FTS5、SNR 触发、pruner × distill 互斥、去重、驾驶舱 API 与 4 视图 UI |
| **分段换页与子代理** | `smoke_v51`–`smoke_v56` | 后台预蒸馏、单轮分段换页、子代理 Push-First + 评测校验、自动保护与冷会话、`project_key` 隔离、系统会话过滤 |
| **Delta、必保留与实时同步** | `smoke_v57`–`smoke_v60` | Delta 蒸馏与三通道召回、`mustkeep` 作用域隔离、宿主指令镜像与即时下发、守门假阳修复 |
| **Phase 1–3 加固与 DSH 规范** | `smoke_v61`–`smoke_v66` | Schema v7–v10、前端水合与 `dispose()`、Delta v2 演化链、KV-ROI 与 `tokens.js`、贝叶斯反馈与双态回滚、CSRF/脱敏/双轨命名/DSH 规范/Format-1 市场索引 |
| **通用 MCP Server** | `packages/mcp/tests/smoke_mcp.mjs` | 28 项 JSON-RPC 2.0 Stdio 端到端断言（NDJSON + `Content-Length`、8 工具、3 资源、2 Prompt） |
