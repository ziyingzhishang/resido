# Resido 架构与源码导读

[English](./architecture.md) | **简体中文** · [返回中文 README](../README.zh-CN.md) · [参与贡献](../CONTRIBUTING.zh-CN.md)

本文梳理 Resido 四包 Monorepo 拓扑、在线热路径数据流、SQLite Schema v13 表结构、DSH 前端模块拆分与回归套件索引（当前清单见 `scripts/run-tests.mjs`），帮助新贡献者在 5 分钟内定位任意子系统。

---

## 1. 三包 Monorepo 拓扑与真实生产运行链路

![Resido v0.6 / v0.3 真实运行链路、零拷贝回滚与三包开源架构](./paper/figures/fig3-v2-runtime-delta-rollback.zh-CN.svg)

- **架构红线 1**：`@resido/core` 严禁包含宿主耦合逻辑与任何第三方运行时依赖（通过 `MustKeepProvider` 注入机制解耦 DSH `superagent-mode`，由 `scripts/check-all.mjs` G6 门禁拦截）。
- **架构红线 2**：`eval/` 仅只读引用 `@resido/core` 执行评测，严禁被生产运行时反向导入。
- **Wave D 模块化拆分与统一配置注册表（`@resido/core/config`）**：
  - 统一策略文件 `settings.json`（`schemaVersion: 1`）+ `SETTINGS_BOUNDS` 边界唯一真源 + `statSig`/`atomicWriteFileSync`/`boundMap`/`boundSet` 热路径原语。
  - 三个历史巨型文件已完成无环拆分：`store.js` → `store_memories.js` / `store_memories_ops.js` / `store_events.js`；`v2_api.js` → `v2_api_sessions.js` / `v2_api_memories.js` / `v2_api_settings.js` / `v2_api_cockpit.js`；`distill.js` → `distill_rewrite.js` / `distill_pipeline.js` / `distill_predistill.js` / `distill_adopt.js`。
  - DSH 必保留适配器已抽离至 `packages/dsh/lib/dsh_mustkeep_provider.js`；`compact.js` 与 `execution.js` 新增结构化协议锚点（`source.residoMeta`、`<!-- resido:meta ... -->`、`<!-- resido:exec ... -->`）。
- **旧独立配置文件 3 阶段废弃与移除路线**：Phase 1（v0.5.x，已完成）双读兼容桥 → Phase 2（v0.6.0–v0.7.x，当前，≥90 天废弃期）默认只写 `settings.json` 并在 `inspect`/设置页展示非阻塞废弃提示 + `migrateLegacyConfigs({ archive: true })` → Phase 3（v1.0.0）最后一次启动自动归档至 `.legacy-config-backup/` 后彻底移除 11 个旧独立策略文件读口（运行态文件 `plugin_gate`/`distill_status.json`/`.auto-prune.json` 保持独立）。
- **Wave 11–17 演进亮点**：Schema v13 实体共现图与双时态召回（`@resido/core/memory-graph`）、零依赖可选 HTTP `EmbeddingPort` + RRF 混合召回（`@resido/core/embedding-http`）、厂商感知 KV 定价/拐点门控与双向 `fold ↔ prune ↔ sub-turn` 冷却（`@resido/core/kv-profile`）、只读 `runStoreDoctor`（`@resido/core/doctor`）、记忆卫生治理（`diagnoseMemoryHygiene` / `applyMemoryHygiene`）、Claude Code `Stop` 闭环钩子（`@resido/claude/src/stop_capture.js`）及后端模块无环拆分（`llm_distill_{parse,input}.js`、`snr_metrics.js`、`store_{sessions,analytics_roi,memories_delta}.js`）。
- 延伸图示：[三平面注意力预算架构](./paper/figures/fig1-attention-budget-architecture.zh-CN.svg) · [可折叠区间 SNR 与三类冷启状态机](./paper/figures/fig2-snr-trigger-coldstart.zh-CN.svg)。

---

## 2. 在线热路径数据流（`<3 ms`，热路径零 LLM）

在 `@resido/dsh` 中（以及 `@resido/mcp` 的等价工具闭环中），每一轮推理依次经过 4 道亚毫秒级治理管线：

1. **单轮分段换页 + 轮内大工具/截图瘦身（`agent/pre-step`）**：
   - 检查超长单轮是否需要分段折叠（`selectSubTurnShadowSpan`，并按 `protectUserTurnImages` 硬保护当轮首条含图用户消息）、通过原生 `image/offload` 批量卸载已消费历史工具截图（`pruner.js` + `@resido/core/media`），并对已消费超大文本工具输出执行批量瘦身；与在途异步蒸馏共享互斥锁（`isSessionDistilling`）避免自造 `surface-changed`。
2. **6 判据出站宪法守门（`agent/pre-step`，均值 `~1 ms`）**：
   - 校验 Tier 0a（人工锁定）、Tier 0b（首轮自动保护）、未结必保留项（`mustKeep`）、工作集预算、冗余度与近轮完整性。
3. **多通道 Push 自动召回（`fts` / `entity-graph` / `fts+entity-graph` / `bitemporal` / `rrf-hybrid`）+ 人工修订即时下发（`agent/pre-step`，`1–2 ms`）**：
   - 彻底解耦触发模式 `anchorMode`（`direct` / `focus-augmented` / `tool-discovery`）与真实检索通道 `channel`（`fts` / `entity-graph` / `fts+entity-graph` / `bitemporal` / `embedding` / `rrf-hybrid`），结合引用反馈贝叶斯加权。
   - 尚未换页的活会话通过 `<resido-live-memory hash="...">` 即时下发工作台刚锁定的规则；子代理首步自动注入父会话精简工作集（`<resido-parent-workset>`，`≤900 tok`）。
4. **多模态 SNR 探针、Delta v2 增量蒸馏与零拷贝回滚（`session/event`，`0.35 ms` 探针 / 异步 LLM）**：
   - 评估可折叠区间 SNR（计入视觉 Token `mediaNoiseTokens` 与活跃图片上限 `maxShadowImages`）及三类冷启态（`snr.js` + `media.js`）；
   - 触发换页前仅拍摄 SQLite 记忆态快照（`memories_snapshot_json`）并记录逻辑 `pre_fold_seq`，**热路径 0 字节拷贝会话文件**（`rollbackMode="zero-copy"`）；按**严格六槽工作集 Schema v2**（`goal`[1] / `constraints`[≤6] / `decisions`[≤5] / `verified_state`[≤5] / `open_questions`[≤5] / `next_action`[1]）执行 Delta v2（`M1..Mn`：`keep / drop / replace / retire / add`）保留图片占位符与 `ref` 指针，按原生 compaction 协议提交（B-Path 宿主强压缩默认走 `officialMode="structured-schema"` 杜绝散文覆写）并落库真实 LLM `usage`。显式回滚时由 `zstd_rollback.js` 执行 Fail-Closed Zstd 帧级截断（含 200 ms 混帧外科拆分）与极小 `.tail.zstd` 差分备份。

---

## 3. SQLite Schema v13 表结构速查（`@resido/core/store`）

单文件 SQLite（`WAL` + `FTS5` + 新库默认 `PRAGMA auto_vacuum = INCREMENTAL` + 自动 `WAL TRUNCATE` 与 `DEFAULT_RETENTION_CONFIG` 有界清理），全新安装默认落 `~/.dsh/resido/data/resido.db`，若检测到存量 `~/.dsh/contextledger/data/ledger.db` 则自动无损沿用。四层有界持久化防单调膨胀：`skipped` 换页记录 3 天清理，`checkpoints` 每会话 50 条 / 全局 1,500 条封顶，`memories_snapshot_json` 仅保最新 3 条且 ≤7 天，`working_set`/`diff_json` 仅保最新 10 条且 ≤14 天；超 30 天无活动会话的非锁定活跃记忆自动归档，`project` 活跃记忆每项目封顶 30 条（`user_locked=1` 100% 豁免）；`curation_log` 30 天 / 1,500 条封顶（保底留最新 200 条）；每次维护执行非阻塞 `PRAGMA incremental_vacuum(128)`：

| 数据表 | 职责 | 核心字段 |
|---|---|---|
| `memories` | 结构化工作记忆与演化血缘链 | `id`、`session_id`、`scope`、`project_key`、`slot`、`content`、`tags`、`status`、`user_locked`、`auto_protected`、`survival_count`、`supersedes_id`、`source_seqs`、`recall_hits`、`recall_cites`、`event_time`、`valid_from`、`valid_to`、`fact_key` |
| `memory_entities` | 实体共现图索引（Schema v13；归档瞬态 `progress`/`next_step` 1 天 GC，耐久槽位 14 天 GC） | `memory_id`、`entity_key` |
| `memory_embeddings` | 懒建向量缓存（仅在 `embedding.enabled=true` 时创建） | `memory_id`、`model_id`、`content_hash`、`vec_json`、`updated_at` |
| `kv_defer_events` | 懒建 KV 缓存延迟遥测（`pruner` / `image-offload` / `snr` / `sub-turn`） | `id`、`session_id`、`kind`、`reason`、`model`、`saved_est`、`created_at` |
| `memories_fts` | FTS5 全文虚拟索引 | 由触发器与 `memories` 自动同步，配合中文 `LIKE` 兜底 |
| `checkpoints` | 换页/瘦身/卸载留痕与可逆记忆快照 | `id`、`session_id`、`trigger_source`、`distill_mode`、`status`、`before_tokens`、`after_tokens`、`snr_before`、`llm_input_tokens`、`llm_output_tokens`、`llm_cached_tokens`、`usage_source`、`memories_snapshot_json`、`snapshot_path`、`pre_fold_seq`、`rollback_kind`、`diff_json` |
| `gate_events` | 6 判据出站守门遥测 | `session_id`、`verdict`、`count`、`reasons_json`、`criteria_json`、`check_ms`（7 天滚动保留） |
| `recall_events` | Push 召回漏斗与引用闭环 | `id`、`session_id`、`cue`（已脱敏）、`candidate_count`、`hit_count`、`injected_tokens`、`cited`、`cited_count`、`skip_reason` |
| `curation_log` | 人机协作修订审计与撤销栈 | `memory_id`、`session_id`、`op`、`before_json`、`after_json` |
| `session_snapshots` | 跨重启活会话压力与 SNR 缓存 | `session_id`、`model`、`turns`、`pressure_tokens`、`pressure_ratio`、`snr` |

---

## 4. DSH 前端模块化架构（`packages/dsh/src/client/`）

**严禁直接修改 `packages/dsh/client.js`**。它由 `packages/dsh/scripts/build-client.mjs` 从 **16 个源码模块** + 5 语言字典（`zh-CN`、`en`、`zh-HK`、`zh-TW`、`ja`，每语种 1,378 键）确定性组装，含拆分后的 `03b-canvas-stock.js`、`03c-canvas-charts.js`、`04a-cockpit-widgets.js`、`06b-settings-controls.js`、`07a-legacy-banner.js`、`07c-settings-panes.js`。

- `01-constants.js`：5 语言 i18n 运行时、宿主语言同步、持久化键（`resido-*` 兼容 `cl-v2-*`）
- `02-styles.js`：单例宿主令牌样式表（`--dsw-alias-*`、`--dsh-frame-top-clearance`、Container Queries）
- `03-utils.js`：带 `AbortController` 的 `apiJson`、格式化工具、统一分页器 `PaginationBar`
- `04-cockpit.js`：全局驾驶舱（KPI、KV-ROI、实时 SNR 象限、多粒度时间桶、会话抽屉）
- `04-session-cockpit.js`：单会话驾驶舱卡片、双轨脉搏图与实时健康徽标
- `05-workspace.js`：会话工作台（健康条、6 判据条、工作集所见即所得协作、Diff、原文溯源）
- `06-timeline.js`：运作时间线（同毫秒复合游标分页、降噪筛选、双态一键回滚）
- `07-settings.js`：策略配置编辑器、蒸馏模型选择器、冷会话发现与只读导入
- `07a-legacy-banner.js`：Phase 2 旧独立配置文件非阻塞迁移横幅与 `SettingsLoadState` 内联错误/重试卡片
- `08-workbench.js`：Cordis 槽位挂载（`sidebar.panellist`、`conversation.view`、`sidebar.right.pane.tab`）

---

## 5. 回归测试套件索引（历史快照；当前清单见 `scripts/run-tests.mjs`）

通过 `npm test`（`scripts/run-tests.mjs`）自动发现并运行全部 **58 套回归套件**（覆盖 `claude/`、`core/`、`dsh/`、`mcp/`，含 `smoke_v86`–`smoke_v89`），以 runner 实时输出为准。

| 分组 | 套件 | 验证范围 |
|---|---|---|
| **核心存储与主链路** | `smoke_v44`–`smoke_v50` | SQLite WAL/FTS5、SNR 触发、pruner × distill 互斥、去重、驾驶舱 API 与 4 视图 UI |
| **分段换页与子代理** | `smoke_v51`–`smoke_v56` | 后台预蒸馏、单轮分段换页、子代理 Push-First + 评测校验、自动保护与冷会话、`project_key` 隔离、系统会话过滤 |
| **Delta、必保留与实时同步** | `smoke_v57`–`smoke_v60` | Delta 蒸馏与三通道召回、`mustkeep` 作用域隔离、宿主指令镜像与即时下发、守门假阳修复 |
| **Phase 1–3 加固与 DSH 规范** | `smoke_v61`–`smoke_v66` | Schema v7–v10、前端水合与 `dispose()`、Delta v2 演化链、KV-ROI 与 `tokens.js`、贝叶斯反馈与双态回滚、CSRF/脱敏/双轨命名/DSH 规范/Format-1 市场索引 |
| **多模态、零拷贝、Schema v2 与有界存储** | `smoke_v67` | `@resido/core/media`（DSH/Anthropic/OpenAI/MCP）、SNR 视觉 Token 与图片上限、当轮用户图硬保护、轮内原生 `image/offload`、纯 Node 24 Zstd 帧级回滚（含 200 ms 混帧拆分）、Schema v11、**严格 6 槽 Schema v2**（`DEFAULT_SLOT_CAPS` / `retire` / `schema` JSON / `officialMode="structured-schema"`）、**四层有界持久化**（`auto_vacuum = INCREMENTAL` / `checkpoints` 分级载荷瘦身 / 僵死会话自动归档 / 项目活跃帽）、5 语言设置面板与 API |
| **通用 MCP Server** | `packages/mcp/tests/smoke_mcp.mjs` | JSON-RPC 2.0 Stdio 端到端断言（NDJSON + `Content-Length`、8 工具含规范 Schema v2 槽位别名与 `resido_workset` `schema` JSON、多模态 `resido_snr_check` 与 `pre_fold_seq`、3 资源、2 Prompt） |
