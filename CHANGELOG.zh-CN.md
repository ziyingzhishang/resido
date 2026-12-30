# 更新日志（Changelog）

[English](./CHANGELOG.md) | **简体中文**

本文件记录 **Resido**（`@resido/core`、`@resido/mcp`、`@resido/dsh`、`@resido/claude`）的所有重要变更。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本（SemVer）](https://semver.org/lang/zh-CN/)。

---

## [0.7.0] - 2026-12-30

收口 Wave 11~16 全部迭代：SQLite Schema v13 实体图谱与双时态召回、零依赖可选 HTTP `EmbeddingPort` + RRF 混合召回（含设置页 UI 与召回通道遥测）、Provider 感知 KV 画像与切换点门控 + `kvDeferred` 遥测、默认 `toolProfile: "core"`、预设优先可滚动设置页、跨宿主 `@resido/mcp` / `@resido/claude` 齐平、统一只读诊断 `resido doctor`、G9 `.d.ts` 覆盖率与零 `any` 棘轮、存量超大文件无损拆分、记忆卫生治理与实体索引 GC、`sub-turn` 滚动预蒸馏刷新、死 v1 分支清理，以及热路径空 `catch {}` 分级可观测治理。

### 新增（Added）
- **Schema v13 实体图谱、双时态召回与回声隔离（`@resido/core/memory-graph`、`@resido/core/plan-parser`）**：
  - 幂等 Schema v13 迁移：为 `memories` 增加 `event_time`、`valid_from`、`valid_to`、`fact_key`，新增 `memory_entities` 共现图谱表并自动回填存量数据。
  - 新增 `quarantineSupersededEchoes()`、`queryEntityGraphRecall()`、`queryBiTemporalRecall()`、`normalizeFactKey()` 与纯文本执行计划解析器 —— 将 **`LongMemEval --zero-meta`** Clean Accuracy 从 **`55.0%` 提升至 `95.0%`**（`Stale = 0/15`；`oracle-meta = 100.0%`）。
  - Delta v2 蒸馏（`llm_distill.js`）与 `applyDistilledSlots()`（`store_memories.js`）打通可选 `fact_key` / `event_time`，在 `replace` 与同 `fact_key` `add` 时自动封口 `valid_to`、建立实体索引并隔离旧值回声（`retainMem` 同步无损保留既有元信息）。
- **零依赖可选 HTTP `EmbeddingPort` 与惰性向量缓存（`@resido/core/embedding-http`）**：
  - 新增 OpenAI 兼容 `/v1/embeddings` 适配器（Node 24 内置 `fetch`、默认关闭、超时 `2500ms` 严格 fail-soft、写配置自动剥离 `apiKey`），仅在首次启用时惰性建表 `memory_embeddings`（不升 Schema v14）。
  - `@resido/dsh/lib/recall.js` 接入可选异步 RRF 混合召回（`evaluatePushRecallAsync`），未启用时保持同步快路径零额外开销。
- **Provider 感知 KV 画像、切换点门控与 `kvDeferred` 遥测（`@resido/core/kv-profile`）**：
  - 新增 `anthropic` / `deepseek` / `openai` / `default` KV 计费画像、O(N) 滑动窗口任务切换点检测与周期震荡检测，成对驱动 `shouldDeferForProviderKv()` 与 `shouldDeferWarmImageOffload()`。
  - DSH 全部 6 处 `evaluateSnrTrigger`/`evaluateSubTurnTrigger` 调用点透传真实 `model`，在 `distill_status.json`、`/api/resido/v2/sessions/:id` 与 `/resido why` 中如实展示 `kvProfile`、`changePointScore` 与 `thrashingDetected`。
  - 新增惰性 `kv_defer_events` 表（`recordKvDeferral`、`getKvDeferSummary`）与 60s 节流上报（`pruner`、`image-offload`、`snr`、`sub-turn`），在驾驶舱 3.1 卡片页脚展示 `KV护栏` 真实次数并同步 5 套语言包（每语种 `1,378` 键）。
- **原生交互与跨宿主齐平（`@resido/dsh`、`@resido/mcp`、`@resido/claude`）**：
  - `@resido/dsh` 新增 `/resido pin [project] | forget | undo | why | handoff` 命令。
  - `@resido/mcp`：`resido_remember`/`resido_evolve` 支持 `event_time`/`fact_key`，`resido_recall` 接入双时态与 1-hop 实体图谱并附带 `channel`，`resido_status` 修正为 `Schema v13` 并返回 `memoryEntitiesCount`。
  - `@resido/claude`：新增 `pin | forget | handoff | statusline` 子命令（保持冷启动只读零写入），`PreCompact` 新增 `CLAUDE.md`/`AGENTS.md` 权威规则去重。
- **G9 `.d.ts` 导出覆盖率门禁（`scripts/check-all.mjs`）**：
  - 自动校验 `@resido/core` 全部 20 个子路径的具名导出是否完整声明于 `packages/core/types/*.d.ts`（零遗漏）。
- **记忆卫生治理与实体索引 GC（Wave 14）**：
  - 新增纯只读 `diagnoseMemoryHygiene()`（默认 `dry-run`）与显式可撤销 `applyMemoryHygiene({ apply: true })`（`@resido/core/store`），100% 豁免 `user_locked=1`；全链路接入 `resido-mcp hygiene`、`resido-claude-hook hygiene`（冷启动只读零建库）、DSH `GET /api/resido/v2/hygiene` / `POST /api/resido/v2/actions { action: "run-hygiene" }` 及设置页 `MemoryHygieneBanner`（5 套语言包同步）。
  - 新增 `pruneArchivedEntities()` 与严格活跃口径 DF/IDF（`memory_graph.js`），将 `projectActiveMaxPerKey` 淘汰排序改为引用优先（`recall_cites DESC, updated_at DESC, survival_count DESC`），并允许 Delta `retirements` 退役非锁定、非硬约束的历史伪约束。
- **Embedding 设置闭环、召回通道遥测与统一 `resido doctor`（Wave 15）**：
  - DSH `GET/POST /api/resido/v2/settings` 与 Recall 设置面板暴露可选 `embedding` 配置（Ollama / OpenAI 快捷填入、只读 `test-embedding` 连通探测，写盘严格剥离明文 `apiKey`）；`recall_events` 惰性补列记录 `channel`（`fts / entity-graph / bitemporal / embedding / rrf-hybrid`），在驾驶舱与 `resido-mcp inspect` 轻投影聚合展示（不扫描 `items_json`、不升 Schema）。
  - 新增跨端统一只读诊断 `runStoreDoctor`（`resido-mcp doctor` / `resido-claude-hook doctor`，冷启动零建库），汇总 SQLite `PRAGMA quick_check`、WAL 膨胀比、实体归档占比、记忆卫生计数、旧配置残留与脱敏 Embedding 状态。

### 变更（Changed）
- **DSH 默认 `toolProfile: "core"`**：默认仅注册 3 个高频工具（`resido_recall`、`resido_remember`、`resido_status`），显著降低短会话 Schema Token 税（`toolProfile: "full"` 保留全部 7 工具）。
- **预设优先可滚动设置页**：上线 `SettingsPresetHero` 与默认折叠的 `AdvancedSettingsDrawer`，外层 `.clst-scroll` 统一垂直滚动并固定顶部状态条与底部保存栏。
- **4 个存量超大文件无损拆分（Wave 13）**：
  - `03-utils.js` → `03-utils.js`（`541`）+ `03b-canvas-stock.js`（`735`）+ `03c-canvas-charts.js`（`546`）。
  - `04-cockpit.js` → `04-cockpit.js`（`702`）+ `04a-cockpit-widgets.js`（`719`）。
  - `07-settings.js` → `06b-settings-controls.js`（`519`）+ `07-settings.js`（`731`）+ `07c-settings-panes.js`（`322`）。
  - `packages/mcp/lib/handlers.mjs` → `handlers.mjs`（`793`）+ `schemas.mjs`（`286`）。
  - `.check-ratchet.json` `fileLineCeilings` 由 **15 个收紧至 11 个**；前端 16 模块由 `build-client.mjs` 自动组装。
- **后端模块化拆分、空 `catch` 分级治理与 `.d.ts` 清零 `any`（Wave 16A / 16B）**：
  - **W16A**：移除 `packages/dsh/lib/distill*.js` 死 `isV2Mode` / `!v2` / `"rules"` 分支与死导入（`distill.js` `810 → 796`），并保持具名/`default` 导出 100% 不变地拆分 4 个超大 `@resido/core` 模块（`store_events.js` + `store_sessions.js`、`store_analytics.js` + 纯内存 `store_analytics_roi.js`、`llm_distill.js` + `llm_distill_parse.js` + `llm_distill_input.js`、`snr.js` + `snr_metrics.js`）；`.check-ratchet.json` `fileLineCeilings` 由 **11 个进一步收紧至 6 个**。
  - **W16B**：对 10 个核心后端文件空 `catch {}` 执行 A/B 分级治理（真故障保留 fail-soft 并接入脱敏/节流告警，合法防御降级显式标注原因；`maxEmptyCatches` **`188 → 102`**）；清零 14 个 `packages/core/types/*.d.ts` 中全部 **162 处 `any` 占位声明**（`tsc --noEmit --strict` 零错误），并在 G9 新增 **`maxDtsAny: 0`** 棘轮。

### 修复（Fixed）
- 修复设置页展开「高级参数」时缺少垂直滚动条的问题，并修正预设卡与折叠按钮中未定义的 `--cl-bg2`/`--cl-ink1` 样式变量。
- 跨会话硬约束晋升门控（阻断单会话规则污染项目域）与同事务 `fact_key` 回声去重（`store_memories.js`）。
- `sub-turn` 低覆盖滚动预蒸馏刷新（覆盖率 `<65%` 时后台刷新旧缓存并上报 `subTurnPreStats.rollingRefreshes`）与 `snr-degraded` 前置竞态门控（`0ms` 跳过过期请求，不影响 `gate-deferred` 记忆落库）。
- 拆分 `store_memories_delta.js`（`store_memories.js` `797 → 487` 行）并补齐 `rawReplacements` 防污染继承护栏（阻断非用户 Delta 替换继承历史 `project/constraint` + `auto_protected=1` 或插入活墓碑）；`.check-ratchet.json` `maxEmptyCatches` 由 `234 → 188` 锁死。
- 修复 `evaluateSnrTrigger`/`evaluateSubTurnTrigger` 未返回 `kvProfile`/`changePoint`/`thrashing` 以及误读 `.provider`（应为 `.id`）的问题。
- 在 `@resido/core/store` 补充封装方法（`countMemoryEntities`、`getCachedEmbedding`、`putCachedEmbedding`）替代裸 `store.db` 访问，并修复 `v07_helpers.mjs` 中 `asksHistorical` 漏判 `intent.beforeDate > 0`。
- 修复 `smoke_v86_wave11_v07.mjs` 未传 `gateStateFn: () => "on"` 导致的测试假绿，真正验证 Anthropic 热缓存拦截与 `kvDeferred` 入库。
- **Wave 13.5 真实数据加固补丁**：
  - 修复 `pruner.js` 直接读取 `payload.agent.model` 对象导致 `kv_defer_events.model = "[object Object]"` 破坏 KV 画像分流的问题（`resolveSessionModel` 与 `recordKvDeferral` 统一安全解包）。
  - 新增 `groundEventTime(raw, sourceText)` 原文日期溯源校验（`memory_graph.js` + `llm_distill.js`），并在 `store_memories.js` 替代路径仅保留显式 `event_time`，杜绝小模型幻觉伪造历史日期污染双时态索引。
  - 新增 `isRetirementTombstone()` 与 `isProgressOrFocusStatement()` 确定性护栏：拦截退役墓碑入库，并将里程碑验收单/瞬态焦点从 Tier-0b `constraint` 自动降级至 `progress`。
  - `queryEntityGraphRecall` 增加高频枢纽实体（mega-hub）文档频率过滤与 IDF 降权；`evaluateSnrTrigger`/`evaluateSubTurnTrigger` 对全模型统一输出 `changePoint`/`thrashing` 轻量观测信号。

---

## [0.6.0] - 2026-12-28

合并未发布的 `0.5.2` 文档/素材订正及 `0.5.3`（Wave 1~6 与阶段 0）、Wave 7~10 全部变更。

### 新增（Added）
- **Ports & Adapters 核心架构（`@resido/core/ports`、`@resido/core/tools`）**：
  - 定义宿主无关端口契约（`HostAdapter`、`MemoryStorePort`、`HostStatePort`、`SessionContextPort`、`TokenMeterPort`、`AuthoritySourcePort`），`@resido/core/src/*` 实现零 DSH 宿主耦合（由 G6 门禁 `coreDshCouplingAllowlist: []` 锁定）。
- **原生 Claude Code 插件（`@resido/claude`）与自动验证器（`verify:claude`）**：
  - 新增独立适配包，内置 `.claude-plugin/plugin.json`、`hooks/hooks.json`（`${CLAUDE_PLUGIN_ROOT}`）、`.mcp.json`、`skills/resido/SKILL.md` 及 fail-soft `resido-claude-hook` CLI，完整覆盖 `SessionStart`、`UserPromptSubmit`、`PreCompact`、`SubagentStart`、`SubagentStop` 五大事件，支持冷启动读写分离与有界 JSONL `transcript_path` 尾部解析。
  - 新增 **5 级跨宿主 SQLite 数据库自动发现**（`--db`/`RESIDO_DB` → `RESIDO_DATA`/`RESIDO_DATA_ROOT` → `~/.resido/data/resido.db` → `~/.dsh/resido/data/resido.db` → `~/.dsh/contextledger/data/ledger.db` → `~/.resido/resido.db` → 冷启动兜底）。
  - 新增零依赖 `scripts/verify-claude-plugin.mjs`（`npm run verify:claude`），运行 6 项隔离往返检查并支持可选 `--live-cli` 实测本机 Claude Code CLI（已验证 `2.1.286`）。
- **DSH 官方 API 全面对齐与 ASAR 契约门禁（`@resido/dsh`、`verify:dsh`）**：
  - 最小化 `inject = ["connection", "sessions"]`，补齐零依赖 Standard Schema v1 `Config`、`ctx.effect` 生命周期回收、`ctx.tokenMeter` 精确计量、`ctx.systemPrompt.context` 缓存安全动态记忆通道（`interpolate: false`）、`ctx.sessionProjections`（`resido-governance`，`wire.summary: false`）、`agent/request-finish` 溢出/大图卸载自愈、Tier-0 `ctx.goals`/`ctx.planMode` 保护、原生 `/resido` 命令及带弃用响应头的 `V2_ROUTE_MANIFEST`。
  - 新增零依赖 `scripts/verify-dsh-contracts.mjs`（`npm run verify:dsh`），直接校验本机 `app.asar` 内 10 组真实宿主契约（无 ASAR 时默认 `SKIP`，`--strict` 时退出 1）。
- **Phase 2 统一配置废弃提示 UI 与 CLI 迁移（`AGENTS.md` §5）**：
  - 新增 `POST /api/resido/v2/settings` `{ action: "migrate-legacy-configs" }` 与非阻塞 `LegacyConfigBanner`（`packages/dsh/src/client/07a-legacy-banner.js`），支持一键迁移并归档至 `.legacy-config-backup/`。
  - `resido-mcp inspect`（终端 / `--json` / `--web`）暴露 `legacyConfigFiles` 非阻塞告警，并新增 `resido-mcp migrate-config [--db <path>] [--dry-run|--apply] [--json]`（默认 `--dry-run`）。
- **诚实 12~15 阶段多模型抗漂移基准（`eval/e2e_drift_eval.mjs`）与四包 Tarball 门禁**：
  - 支持 `--stages <3..15>` 与 `--models <m1,m2,...>` 多模型四臂矩阵（`npm run eval:drift`），归档 `eval/reports/e2e_drift_12stage_v0.6.md`。
  - 将 `@resido/claude` 纳入 `scripts/verify-tarballs.mjs` `/tmp` 隔离打包与运行校验；在 `.github/workflows/ci.yml` 增加 `verify:claude` 与 12 阶段 `eval:drift` 步骤。

### 变更（Changed）
- **性能与质量收敛（Wave 7）**：
  - 普通 `decision` 不再在 2 轮后自动晋升 Tier-0b（仅 `constraint` 或硬约束措辞自动保护）；新增单会话 `MAX_SESSION_AUTOPROTECTED = 8` 软帽（溢出降级 `auto_protected=0`，不删数据、不碰 `user_locked=1`）。
  - `sub-turn` 预蒸馏预热阈值由 `0.68×/0.72×` 下调至 `0.55×/0.58×`，新增冷却尾窗 `25s` 后台无锁预热并在 `distill_status.json` 记录 `subTurnPreStats`。
  - 修复 SQLite FTS5 JOIN 顺序反转（改用 `CROSS JOIN`），补齐幂等 `idx_memories_supersedes` 索引，单次有界池扫描替代 8× 串行 `LIKE`，延迟表面去重仅作用于 Top 候选 —— recall 提速 **7–15×**（14.2 MB 真实库 `10.91 ms → 0.91–1.48 ms`，10,000 行基准 `25.64 ms → 1.64 ms`）。
- **Phase 2 统一配置默认停写旧镜像（Wave 8）**：
  - `shouldMirrorLegacyConfig` 默认改为 `"0"`（仅写 `settings.json`，显式 `RESIDO_LEGACY_CONFIG_MIRROR=1` 可恢复镜像），完整保留双读兼容桥并支持直传 `{ dataRoot }`。
- **诚实基准与前端 5 语言零漏译收口（Wave 9~10）**：
  - 移除 `eval/live_llm_eval.mjs` 与 `eval/e2e_drift_eval.mjs` 中的 2 句硬编码稻草人摘要，改为预算对齐的滚动摘要基线（`--live` 模式下调用同模型实时压缩）。
  - 将 `03-utils.js`、`04-cockpit.js`、`04-session-cockpit.js`、`07-settings.js` 中剩余 **155 行硬编码 UI 中文**全部抽离至 5 套语言包（新增 142 键，每语种 `1,365` 键），并将 `.check-ratchet.json` `clientHardcodedCjkLines` 由 `176` 收紧至 **`20`**（仅保留 `01-constants.js` 语言自名与后端报错映射）。
- **文档、5 语言插件卡片元数据与演示素材订正（合并自未发布的 `0.5.2`）**：
  - 将 `packages/dsh/locale/{en,zh,zh-HK,zh-TW,ja}.json` 的 5 语言 DSH 插件卡片描述统一同步为 v0.5 用户视角定位。
  - 为 30 秒演示生成中英文严格对齐的 1920×1080 封面图（`resido-0.5.1-demo-cover.png` 与 `resido-0.5.1-demo-cover.en.png`），主视觉改用同口径上下文窗口占用（`83.2K → 6.75K`）并同步标注折叠区间（`43 个节点 · 83,171 → 339 tok`）与实测净省（`−8.26K，尚未回本`）；对 3 张公开演示截图（`01-before-fold.png`、`02-after-fold.png`、`03-work-memory.png`）中的模型标识做了不可逆马赛克脱敏。
  - 将 `README.md` / `README.zh-CN.md` 收束为首屏结构（定位 → 安装 → 可复现护栏指标 → 演示 → MCP / Claude Code → 链接），将设计说明迁至 `docs/design*.md`、实测数据迁至 `docs/benchmarks*.md`，并在 `.gitattributes` 补充 `*.mp4 binary`。

### 修复（Fixed）
- **设置弹窗卡死在「正在加载配置…」（`@resido/core`、`@resido/dsh`）**：
  - 在 `packages/core/src/llm_distill.js` 的 `listAvailableModels` 中新增并行有界超时（`_withTO`，默认 `2500ms`，`/settings` 路由传 `2000ms`），避免单个慢/挂起 provider 拖住 `GET /api/resido/v2/settings` 直至前端超时。
  - 在 `packages/dsh/lib/v2_api_settings.js` 中接入 fail-soft 响应式 `getLlm: () => hostServices.llm` 回退，并为 `listAvailableModels`、`inspectSnapshotsUsage`、`detectLegacyConfigFiles` 补齐路由级 `try/catch` 隔离保护。
  - 在 `packages/dsh/src/client/07a-legacy-banner.js` 与 `07-settings.js` 中新增内联 `SettingsLoadState` 错误卡片与重试按钮（5 套语言包同步补齐 `st.loadFail` / `st.retryBtn`，每语种升至 `1,365` 键），杜绝弹窗内静默卡在加载态。
- **溢出活跃记忆召回盲区（Wave 9）**：
  - 12 阶段基准压测暴露当活跃会话 `decision` 超过 `DEFAULT_SLOT_CAPS.decision = 5` 时会被 `renderWorkingSet` 省略，但 `searchRecallPool` 仅查 `archived/resolved` 导致漏召回。现按 `hasSurface` 条件开放溢出 `active` 会话记忆召回并依赖表面去重防止重复注入（无 `surface` 宿主保持原语义）。
- **DSH `storageDomain` 表契约（`packages/dsh/lib/dsh_host_state.js`）**：
  - 将 `RESIDO_STORAGE_DOMAIN` 改为 `"resido_runtime"` 并按官方规范声明 `tables: { state: { valueSchema } }`（`domain.table("state")`），支持 `entries()`、`put()`、`delete()`、`close()` 并兼容既有 mock 与失败告警日志。
- **真实的 `compactionScope` 遥测（`packages/dsh/index.js`）**：
  - 新增 `compactionScope`（`"root" | "agent-preset" | "absent"`），通过全局 `agent/created` 探测按 agent preset 隔离挂载的 `ctx.compaction`。
- **跨宿主单库收敛与 `sessionQuery` 真实返回结构修复（阶段 0）**：
  - 将 `@resido/mcp` 默认数据库发现（`packages/mcp/lib/legacy_paths.mjs` 的 `resolveMcpDbPath`）与 `@resido/claude` 的 5 级优先级完全对齐（活 DSH 库优先于陈旧 `~/.resido/resido.db`），根治 Claude Code 钩子与内置 MCP 工具之间的同机双库脑裂。
  - 修复 `dsh_session_context.js` 中 3 处 DSH `ctx.sessionQuery` 真实返回结构错位：数组形 `readTitleSnapshots()`、`readEvent().target` 解包与 `readSession().session` header 读取。
- **DSH 真机契约闭环修复（Wave 6）**：
  - 修复 `/resido` 命令参数解析优先读取官方 `invocation.rawInput`（兼容旧字段兜底）。
  - 将溢出与 `IMAGE_OFFLOAD_REQUIRED` 自愈迁移至官方 `agent/request-finish`（`reason.failure`、整数 `offloadImages`、`session.surface.replaceGeneration`），并对正常完成请求做 O(1) 零分配短路。
  - Tier-0 目标保护改读复数服务名 `ctx.goals`，接入 `ctx.agents.get` 解析 live `agent` 与 `agentPresets.serviceFor` 隔离域查找，正确跳过 `phase === "complete"` 终态并安全格式化对象形 `blockedReason`。
  - 在 `@resido/dsh` 入口补齐 `createHostAdapter` + `validateHostAdapter` 与 `config.memoryStore` 外部覆盖装配点（销毁时不误关外部注入 store）。
- **DSH 真机重启加固**：
  - 将 `TOOL_OUTPUT_SCHEMAS` 中 5 处数组 `type` 改为 DSH 支持的 `oneOf` 联合并加 fail-soft 保护；移除误加的 `conversation.session.header.actions` 标题栏入口；为可选服务补齐响应式 `ctx.inject()`；清理同步路径 `readTitleSnapshot` 与悬空 thenable；确保 `dsh_system_context.js` 始终返回 `string`。

---

## [0.5.1] - 2026-12-22

### 新增（Added）
- **30 秒演示与三张真实截图**：在 `docs/assets/resido-0.5.1/` 下加入已验收的 30 秒 MP4、封面、三张 1920×1080 截图与中英文 SRT。中英文 README 现在链接到视频与 `docs/demo-0.5.1.md` / `docs/demo-0.5.1.zh-CN.md`；演示页记录了单次会话测量口径（真实净省 −8.26K、尚未回本）以及剪辑与隐私边界。`@resido/dsh` 也链接到同一演示页。

### 变更（Changed）
- **仅文档订正重发（无运行时变化）**：重新发布 `@resido/core`、`@resido/mcp`、`@resido/dsh`，让 npm 包页面展示经过订正的 0.5.0 README 与包描述。运行时代码、API、Schema v12 与行为均与 0.5.0 一致。
- 文档与 README 表中的当前版本引用同步到 0.5.1；发布/README 冒烟测试中的版本断言同步为 0.5.1。
- **仅测试/CI 的负载容错**：`smoke_v48_iter1_iter2.mjs` 的 1.5MB gate 压测改为要求冷启动预热后的稳态零 timeout；召回引用闭环只断言功能计数与引用率，不再把 `avgMs` 当硬门槛。仅消除共享 runner 的计时抖动，不改运行时代码。macOS 矩阵因 arm64 runner 多次未获容量，CI 改用 `macos-15-intel`。

---

## [0.5.0] - 2026-12-22

### 新增（Added）
- **Schema v12 闭环遥测与误杀回读检测（`@resido/core/store`、`@resido/dsh`、`@resido/mcp`）**：
  - 幂等升级 **SQLite Schema v12**，在 `checkpoints` 表新增 `snr_after`、`re_read_misses` 与 `re_read_targets_json`，并在 `getCockpitAnalytics` 聚合输出 `snrAfterStats`（实测 `ΔSNR` 均值与正向率）及回读误杀率。
  - 在 `distill.js` 自动记录折叠后实测 `snr_after`，在 `pruner.js` 自动归因同会话已被瘦身文件的回读误杀（`detectReReadMiss` / `recordReReadMiss`）。
  - 在全局驾驶舱与单会话驾驶舱同步呈现真实 `ΔSNR` 回升与回读误杀告警（5 语言齐平）。
- **统一 KV-Aware 瘦身前缀成本门控（`@resido/core/tokens`、`@resido/core/snr`、`@resido/dsh`）**：
  - 在 `@resido/core/tokens` 新增唯一真源 `evaluateKvMutationRoi`（`KV_COLD_HIT_THRESHOLD = 0.05`、`KV_WARM_HIT_THRESHOLD = 0.50`、`KV_WARM_REBUILD_SLOPE = 0.65`），并在 `measureSurfaceUsage` 新增近 6 步 `recentPeakCacheHitRatio` 峰值追踪。
  - 升级 `pruner.js` 接入轮内 KV 前缀门控（`kvGateEnabled: true`、`kvPressureBypassRatio: 0.45`、`kvBreakEvenCap: 4.5`）及热缓存单趟 BULK 排空，根治高缓存写入溢价模型上的中段震荡，并在 5 语言策略设置页开放 `kvGateEnabled` 开关。
- **公开零隐私可复现基准与 CI 回归门禁（`eval/public_bench.mjs`、`eval/longmem_bench.mjs`）**：
  - 新增 8 条零 PII 多轮工程轨迹（`eval/fixtures/public_traces.json`），采用逐推理步精确最长公共前缀（LCP）KV 计费仿真，完整覆盖 DeepSeek-V3 / Claude Sonnet 4 / GPT-4.1 三套价目、5 条基线对照臂与 5 组单模块消融（`npm run bench:public`）。
  - 新增兼容 LongMemEval-S 的 60 题标准化长记忆基准（`eval/fixtures/longmem_mini_60.json`，`npm run bench:longmem`），支持零成本 `--offline-oracle` 与真模型 `--live --out <path>` 评估。
  - 为两套基准新增 `--assert` 回归断言门禁并接入 `.github/workflows/ci.yml`。
- **`@resido/mcp` v0.5 齐平、跨会话冲突提示、生命周期钩子与 `init` / `inspect` CLI（`@resido/core`、`@resido/mcp`、`@resido/dsh`）**：
  - 升级 `resido_status` 输出 Schema v12 闭环遥测（`snrAfterStats`、`reReadMisses`、`reReadMissRate`、`projectConflictsCount`），并在 `resido_snr_check` 新增可选 `cache_hit_ratio` 与唯一真源 `kvMutationRoi` 建议。
  - 在 `@resido/core/store` 新增零 LLM 跨会话项目记忆冲突探测器（`detectMemoryConflict` / `findProjectMemoryConflicts` / `listProjectConflicts`），在 `resido_remember` 返回只读 `conflictCandidates` / `conflictHint` 并在 `/api/resido/v2/workspace` 透出 `projectConflicts`（绝不静默覆盖旧规则）。
  - 新增零外部依赖、严格 Fail-Soft 的 CLI 子命令：`resido-mcp hook user-prompt`（Claude Code `UserPromptSubmit` `<3 ms` FTS5 主动召回）、`resido-mcp hook pre-compact`（Claude Code `PreCompact` Tier 0/0.5 快照护栏）、`resido-mcp init --client claude-code|cursor [--dry-run|--apply]` 非破坏式接入，以及 `resido-mcp inspect [--json] [--web [--port <n>]]`（终端诊断摘要 + 仅监听 `127.0.0.1` 的只读单页浏览器视图）。
- **超长单轮 `sub-turn` 异步预蒸馏（`@resido/dsh`）**：
  - 新增 `maybeSubTurnPreDistill` 与精确前缀复用（`matchSubTurnPre`）：单轮噪声达 `0.68×` 门槛时在后台非阻塞预热（不持有 `activeSessions` 锁、不阻塞 `pruner.js`），正式触发时自动合流在途请求并将折叠区间精确收敛至已平衡前缀，实现零信息丢失的 `<50 ms` 秒级换页。
  - 修复 `maybeSubTurnRefresh` 前置步数门槛，恢复 `step 6..11` 复合 `subturn-early-storm` 提前止暴生效。
- **厂商精确 `usage` 计量、自适应 KV-ROI 与驾驶舱健康水位带（`@resido/core/snr`、`@resido/dsh`）**：
  - 新增 `extractEventUsage` 与 `measureSurfaceUsage`，兼容 DSH/Anthropic（additive）与 OpenAI（inclusive）字段形态，在 `ctx.tokenMeter` 不可达时自动升级为 `session-usage` 精确计量并提取实时 `cacheHitRatio`。
  - 升级 `evaluateSnrTrigger` KV 回本门控：按实测 `cacheHitRatio` 动态标定重建惩罚（零缓存网关自动跳过虚假延迟）。
  - 新增 `classifyContextHealthBand` 甜点区健康带（`sweet-spot` / `light` / `elevated` / `critical`），并在全局/单会话驾驶舱同步 `<18%` 低水位静默带与实时 `KV 命中率` 徽标（5 语言齐平）。
- **跨轮动态 Token 尾窗、`skill` 保护与自定义工具语义覆盖（`@resido/core`、`@resido/dsh`）**：
  - 新增 `resolveDynamicKeepTurns`（`tailTokenBudget` 默认 `24,000 × elasticScale`，设为 `0` 退回固定轮数）：倒数第 2 轮为巨轮时自动收缩 `2→1`、连续轻量短对话自动扩展 `2→3`，不越权干预冷启 A/C 边界。
  - 将 `skill` 工具纳入默认 `HIGH_SIGNAL` 保护，持久化 `waterlineBulkRatio` / `waterlineHighValueRatio` 与支持 `*` 通配符的 `toolClassOverrides`（同步贯通 `pruner.js` 与 Tier 0.5 `reduceExecutionState`），并同步至 5 语言策略设置页。
- **宿主无关 `@resido/core` 内核（`pruner` / `transcript` / `distillWithLlm({ complete })` / `~/.resido/data`）、叶子模块解耦、TypeScript `.d.ts` 与三平台 CI 矩阵（`@resido/core`、`@resido/mcp`、`@resido/dsh`）**：
  - 将 4 级语义水线瘦身纯算法抽离至 `@resido/core/pruner`，并将 OpenAI/Anthropic/MCP 通用消息归一化（`normalizeTranscriptMessages`、`extractEventPlainText`）抽离至 `@resido/core/transcript`（`@resido/mcp` 直接复用）。
  - 为 `distillWithLlm()` 新增宿主无关 `complete` 回调适配器（自动兼容 OpenAI/Anthropic `usage` 与超时强中止竞态），并解耦 `defaultDataRoot()`：非 DSH 宿主默认落入 `~/.resido/data`，同时对已有 `~/.dsh/resido/data` 与 `~/.dsh/contextledger/data` 保持 100% 零迁移沿用。
  - 沿无环单向叶子边界低风险拆分核心/前端大文件（全部公开 API 与运行态 100% 兼容）：`store.js` → `store_schema.js` + `store_conflict.js` + `store_maintenance.js` + `store_analytics.js`，`distill.js` → `distill_storage.js`，`v2_api.js` → `v2_pulse.js`，`04-cockpit.js` → `04-session-cockpit.js`。
  - 为 `@resido/core` 与 `@resido/mcp` 补齐轻量化 `.d.ts` 类型声明（`types/index.d.ts`），升级 `scripts/run-tests.mjs` 自动发现全仓多包 `smoke_*.mjs` 测试，并将 `.github/workflows/ci.yml` 升级为 `ubuntu-latest` / `macos-latest` / `windows-latest` 三平台矩阵。
- **回归验收扩展（`core/smoke_core_*` + `smoke_v73`–`smoke_v80` + 扩展 `smoke_mcp`）**：全仓回归扩展至 **42/42 套件全绿**，并接入公开基准、LongMemEval 回归门禁与隔离 tarball CLI/类型声明校验。

### 修复与加固（Fixed & Hardened）
- **核心存储、算法边界与查询性能（`@resido/core`）**：
  - 将 `PRAGMA busy_timeout = 5000` 提前至建库首条 PRAGMA/DDL 之前，开启 `PRAGMA temp_store = MEMORY`，新增真 `readOnly: true` / `bypassSingleton` 连接隔离，并在全部 4 条记忆写入/更新路径统一接入 `redactSecrets()`。
  - 幂等补齐 3 个复合索引（`idx_memories_checkpoint`、`idx_curation_session_id`、`idx_gate_verdict_ts`），拆分 `searchRecallPool` 为命中复合索引的 `UNION ALL` 分支，预计算 `listProjectConflicts` 特征（正则计算降 ~100×），放宽列表查询上限至 `1000`，并在 `gate_events`/`recall_events` 上接入低频维护计数。
  - 修复快照回滚保护换页后 `user_locked` 手工修订、`undoLastCuration` 跳过 `rollback_restore` 审计行、`evaluateSubTurnTrigger` 透传 `preserveSeqs`（兼容 `Array`/`Set`），以及 `execution.js` 不再将折叠未完成项虚报为 `completed`。
  - 统一 `tokens.js` 与 `snr.js` 的 Anthropic additive `usage` 解析，修复 `measureSurfaceUsage` 排除换页前旧账（`seq < latestCheckpointSeq`），解耦 `kvRoiGateEnabled` 与 `elasticWindowEnabled` 并按回本步数门控冷启热缓存延迟，为 `trigger.json`/`recall.json` 接入纳秒级 `statSync` 写穿缓存，并补全 `detectMemoryConflict` 极性与日期/行号降噪。
- **MCP 安全、协议规范与遥测（`@resido/mcp`）**：
  - 修复 `resido_recall` `NaN` 排序与无关查询污染 `recallHits`，在 `resido_evolve`/`resido_govern` 强制执行 `project_key`/`session_id` 越权隔离，修复 `hook user-prompt` `recall_events` 落库，并加固 `init` CLI `--db` 安全转义与 `inspect --web`（`readOnly` 连接、`Host` DNS Rebinding 防护 `403`、`CSP`/`X-Frame-Options`、XSS 转义及 `/api/lineage` 防枚举 `404`）。
  - 在 `protocol.mjs` 新增 16 MiB 帧/缓冲帽与 `Content-Type` 前置头兼容；在 `server.mjs` 补齐 `EPIPE` 容错、规范 JSON-RPC 错误码（`-32602`/`-32002`）及按协议版本输出 `structuredContent`；在 `bin/resido-mcp.mjs` 拒收未知子命令并保证大输出管道 flush 安全退出。
- **DSH 运行时安全、前端渲染性能与评测纠偏（`@resido/dsh`、`eval/`）**：
  - 补齐 `gate.js` `FALLBACK_RULES`，提升并打通全写接口 `cockpitCache.clear()`，在 `/v2/cockpit` 补全 `snrAfterStats` 透传，将 24H 分时查询限额由 `200` 放宽至 `1000`，将 `adopt-cold` `403` 路径围栏前置到 `404` 之前，并在 `resido_ingest`/`resido_report` 补齐 `sessionsRoot` 围栏。
  - 修正 `pulseCollector` 与 `index.js` 对真实 `compact-checkpoint` 与 `shadowedTokenCount` 的识别，加固 `readSessionTitle` 防路径穿越，插件 `dispose` 存在在途异步蒸馏时延后关库，`restoreFromTailBackup` 拒绝越界 `truncateOffset`，修复 `pruner.js` 跨轮 `step` 归零导致的假误杀，并为 `pruner.json` 接入 `statSync` 写穿缓存与 `defaultSessionFile` 3s 负缓存。
  - 为 `04-cockpit.js` Canvas 悬浮重绘接入 `requestAnimationFrame` 节流并将点集合并去重优化为线性时间桶 $O(N)$；修复 `eval/e2e_drift_eval.mjs` 与 `eval/live_llm_eval.mjs` 的离线切片 Bug，并在 `eval/longmem_bench.mjs` 显式区分 `--oracle-meta` 与 `--zero-meta` 模式。

---

## [0.4.0] - 2026-12-16

### 新增（Added）
- **执行状态一等公民与 Tier 0.5（`@resido/core/execution`、`@resido/dsh`、`@resido/mcp`）**：
  - 新增 [`@resido/core/execution`](./packages/core/src/execution.js)，支持 Channel A 多宿主规划工具协议（`todo_write` / `TodoWrite` / `update_plan` / `update_steps` / `task_write` 等）与 Channel B 高置信度 checklist 兜底、跨折叠传递、全完成 1 周期自动退役及硬预算 `≤600 tok` 的 **Tier 0.5 `〔当前执行计划〕`** 渲染器。
  - 在 `workset.js`、`llm_distill.js`（补齐 `tool-call` 蒸馏可见性）与 `distill.js` 落地“先物化、后清理”硬不变量（最新计划位于尾窗时零重复）。
  - `/api/resido/v2/workspace` 透出活/冷会话 `executionState`，工作台 Tier 0/0.5 折叠护栏新增只读活跃计划卡片（全 5 语言同步）。
  - `@resido/mcp` 的 `resido_snr_check`、`resido_fold` 与 `resido_workset` 全面支持 `execution_plan` / `executionState`。
- **工具语义 4 分级、分语言 Token 化与双档滞回水线瘦身（`@resido/dsh`）**：
  - 升级 [`pruner.js`](./packages/dsh/lib/pruner.js) 实现 `EXECUTION_STATE` / `PLAN_ARTIFACT` / `HIGH_SIGNAL` / `BULK` 4 级语义分类；以分语言 `thresholdTokens`（默认 `1,500 tok`，无损兼容老磁盘 `thresholdChars`）替代 `3,000` 字符硬切。
  - 最新执行计划快照硬保护、已被覆盖的 `superseded` 旧快照安全回收、`PLAN_ARTIFACT`（`plan.md`/`spec.md`/`TASKS.md`）按章节与未完成项纲要压缩（`≤800 tok`）、非 todo 巨型会话快路径跳过，并升级为 $W_{\mathrm{sem}} \times W_{\mathrm{age}}$ 二因子效用排序与双档滞回水线止损（`0.35` 普通日志 / `0.55` 高价值项）。
  - 策略设置页（`07-settings.js`）同步切换 Token 单位滑块/预设，新增 `executionPlanProtect` 开关并升级语义交互模拟器。
- **200k 锚点窗口弹性 SNR、低水位静默、复合 `sub-turn` 与 KV 回本门控（`@resido/core/snr`、`@resido/dsh`、`@resido/mcp`）**：
  - 新增 200k 锚点零回归窗口弹性缩放（$\mathrm{clamp}(\sqrt{W/200\text{k}}, 1.0, 2.2)$）、超大窗（`>200k`）`<18%` 有界低水位静默（`low-pressure-deadzone`，`≥24k` 噪声硬穿透）、软性 KV Cache 回本延迟（`kv-roi-deferred`）与 `(step≥6 ∧ span≥35k)` 复合早期 `sub-turn` 止暴（`subturn-early-storm`）。
  - 收敛全局/单会话驾驶舱（`04-cockpit.js`、`/v2/cockpit`）与工作台（`05-workspace.js`）告警口径，静默/KV 延迟会话显示中性状态胶囊，彻底消除假告警。
- **离线可复现评测与回归套件扩展（`eval/replay_bench.mjs`、`smoke_v69`–`smoke_v72`）**：
  - 扩展 `--synthetic` 与 `--calibrate-snrw` 对照臂及 `PCR`、`DTR`、`LP-FTR`、`tailUnpaid` 指标；在真实 5 条 DSH 长会话（2,230 次工具调用）实测中，真实长规划会话 `PCR` 从 **`19.6% → 100.0%`**（丢计划 `4 → 0`），1M 窗口换页压降 **`-35.4%`** 且 `LP-FTR` 由 **`17 → 0`**；全仓回归扩展至 **31/31 套件全绿**。

---

## [0.3.0] - 2026-12-10

### 新增（Added）
- **跨 LLM 多模态图片治理（`@resido/core/media`、`@resido/dsh`、`@resido/mcp`）**：
  - 新增宿主无关的 [`@resido/core/media`](./packages/core/src/media.js) 归一化器，统一兼容 DSH（`attachment`）、Anthropic（`source`）、OpenAI（`image_url` / `input_image`）与 MCP（`mimeType`/`data`）四类图片块，支持 `offloaded` 幂等识别与 512×512 瓦片视觉 Token 估算。
  - 实现图片生命周期分治：轮内步级批量卸载已消费 `tool/result` 历史截图（`pruner.js` 经 DSH 原生 `image/offload` 非破坏卸载，默认保近 `2` 张、`≥3,000` vision tok 或 `≥3` 张批量触发）；超长单轮 `sub-turn` 硬保护当轮首条含图 `user/message` 用户参考图（`protectUserTurnImages=true`）。
  - 升级 `snr.js` 计入 `mediaNoiseTokens`、`activeImageCount` 与活跃图片上限（`maxShadowImages=4`）；升级 `llm_distill.js` / `gate.js` / `/source` 保留纯图消息 `[图片: name · W×H · ref=...]` 结构化占位符；扩展 `@resido/mcp` 的 `resido_snr_check` 支持多模态数组输入并输出 `mediaOffload` 建议。
- **全平台零拷贝 Zstd 帧级回滚与存储维护（`@resido/core` Schema v11、`@resido/dsh`）**：
  - 幂等升级 **SQLite Schema v11**，在 `checkpoints` 表新增通用逻辑锚点 `pre_fold_seq` 与 `rollback_kind`（内核与 MCP 永不拷贝宿主原始对话日志）。
  - 新增纯 Node.js 24（`node:zlib`）[`zstd_rollback.js`](./packages/dsh/lib/zstd_rollback.js)：默认 `rollbackMode="zero-copy"` 彻底消除换页热路径的整文件拷贝（跨 macOS / Linux / Windows 实现 0 字节拷贝、0 子进程）；仅在显式回滚时 Fail-Closed 倒扫多帧 Zstd 流、仅保存极小 `.tail.zstd` 尾部差分备份、对 200 ms 写缓冲混帧执行单帧外科裁剪并同步还原 SQLite 记忆态（在 75.54 MB 真机生产日志副本上实测耗时 `23.2 ms`、差分仅 `303.2 KB` / `-99.61%`、还原逐字节一致）。
  - 增强 `pruneSnapshotsNative` 自动清理孤儿 `latest-*.json`、退役 v1 `resident-merge-*.json`、按上限回收 `.tail.zstd` 并自动轮转超 2 MB 的 `audit.jsonl`（保留末尾 512 KB 且按换行对齐）。
- **5 语言设置面板与 HTTP API 配置入口**：
  - 在 `/api/resido/v2/settings`、`/api/resido/v2/actions`（新增 `prune-snapshots`）及 `07-settings.js` / `06-timeline.js` 全量开放多模态图片治理与零拷贝回滚/存储维护开关，同步补齐 5 语言词典（`zh-CN`、`en`、`zh-HK`、`zh-TW`、`ja`，每语种 1,008 键）。
- **回归测试覆盖扩展**：新增 `smoke_v67_multimodal_and_zerocopy.mjs`（43 项断言）并扩展 `smoke_mcp.mjs`（30 项断言），全仓回归升级至 **26/26 套件全绿**。

---

## [0.2.0] - 2026-12-08

### 新增（Added）
- **DSH 7 个 Agent 工具零配置自动注册**：`@resido/dsh` 启动时通过 `ctx.inject(["tools"], ...)` 自动注册全部 7 个纯 SQLite `resido_*` 工具，并内置 `WeakSet` 幂等防重保护，用户安装插件后无需再手改任何 Agent Preset 的 `cordis.patch.yml`。
- **DSH 插件市场 Format-1 索引清单**：新增 [`dsh-market.json`](./dsh-market.json)，严格符合 `@deepseek-ai/dsh-plugin-market-index` Format 1 规范（已通过 DSH 运行时真校验器 `parseMarketIndex` 实测）。
- **DSH 原生中英文详情页（`meta.detail`）**：新增 `packages/dsh/README.zh-CN.md`，并在 `packages/dsh/locale/{en,zh,zh-HK,zh-TW,ja}.json` 配置 `meta.detail`，使 DeepSeek Harness 按界面语言自动展示本地化插件详情。
- **完整 DSH 插件规范元数据**：在 `packages/dsh/package.json` 补齐顶层 `icon`、`main`、`author`、`engines.dsh: ">=0.2.0-rc.2"`、`exports["./cordis.patch.yml"]` 及社区检索关键词（`dsh`、`deepseek-harness-plugin`、`cordis`、`agent-memory`、`context-management` 等）。
- **双轨向后兼容回归测试**：在 `smoke_v66_post_restart_hardening.mjs` 新增针对 `resido.db`/`ledger.db` 自动无损识别、`RESIDO_*`/`CL_*` 环境变量回退、旧协议标签识别、自动注册 7 工具与 Format-1 索引的自动化断言。

### 变更（Changed）
- **全仓品牌与协议统一标准化（`Resido`）**：
  - 全端 5 语言 UI（`zh-CN`、`en`、`zh-HK`、`zh-TW`、`ja`）、插件元信息与文档统一使用品牌名 `Resido`（读音 `/ˈrɛzɪdoʊ/`）。
  - 7 个 DSH Agent 工具由 `ledger_*` 更名为 `resido_status`、`resido_report`、`resido_recall`、`resido_live`、`resido_ingest`、`resido_workset`、`resido_result`（与 `@resido/mcp` 命名体系一致）。
  - DSH 主 HTTP 路由切换为 `/api/resido/v2/*`，并自动挂载 `/api/contextledger/v2/*` 兼容别名。
  - 新生成的模型协议标签与换页 ID 切换为 `<resido-recall>`、`<resido-live-memory>`、`<resido-parent-workset>`、`[Resido 轮内瘦身`、`resido-<uuid>`、`provider: "resido"`；解析与去重器永久双识别新旧 `contextledger` / `cl-` 标记。
  - 环境变量优先读取 `RESIDO_*`（`RESIDO_DATA`、`RESIDO_TITLE_DIR`、`RESIDO_SESSIONS_ROOT`、`RESIDO_AUTO_PRUNE_MS`、`RESIDO_SNAP_MIN_INTERVAL_SEC`、`RESIDO_SNAP_BEFORE`、`RESIDO_EVAL_*`），全部自动向后兼容旧 `CL_*`。
  - 全新安装默认落库 `~/.dsh/resido/data/resido.db`；若检测到存量 `~/.dsh/contextledger/data/ledger.db` 则自动无损沿用（零迁移、零丢数）。
  - 评测目录 `contextledger-eval/` 更名为 `eval/`。
- **重写三包产品文档并归档研发历史**：以「痛点 → 核心能力 → 一键/CLI 用法 → 路线图」重写 `packages/{core,mcp,dsh}/README.md`；将原 `packages/dsh/README.md` 中 730 行历史研发日志迁出归档至 `docs/dev/dsh-changelog-archive.md`。
- **精简 `@resido/dsh` 发布包**：从 npm tarball 移除开发期 `src/` 与 `scripts/` 目录（包内文件由 50 个收敛至 37 个）。

### 修复（Fixed）
- 修复 `smoke_v62_phase2_arch_and_client.mjs` 在全新 CI 环境（`~/.dsh` 尚未创建）下调用 `fs.realpathSync` 触发 `ENOENT` 的问题。

---

## [0.1.0] - 2026-12-08

### 新增（Added）
- **独立三包 pnpm Monorepo** 首次公开发布至 npm（`@resido/*`）：
  - `@resido/core`：宿主无关的纯 Node.js ≥ 24 + 原生 `node:sqlite`（Schema v10，WAL + FTS5）注意力预算上下文治理内核，零第三方运行时依赖。
  - `@resido/mcp`：零依赖 JSON-RPC 2.0 Stdio MCP Server（兼容 `2024-11-05` & `2025-03-26`，同时支持 NDJSON 与 `Content-Length`），暴露 8 个 `resido_*` 工具、3 个 `resido://` 资源与 2 个 Prompt 模板。
  - `@resido/dsh`：DeepSeek Harness 原生 Cordis 插件（v2.8），包含 4 视图 5 语言工作台、可折叠区间 SNR 触发器、Delta v2 记忆演化链、分语言 Token 计量与 KV Cache ROI、Tier 0a/0b 宪法不变量、6 判据亚毫秒守门、引用反馈加权三通道 Push 自动召回、轮内工具瘦身、子代理 Push-First 继承与双态 COW 一键回滚。
- **自动化验证与评测体系**：`scripts/check-all.mjs`、25 套回归测试（`smoke_v44`–`smoke_v66` + `smoke_mcp`）、`/tmp` 隔离 tarball 安装门禁（`scripts/verify-tarballs.mjs`）及独立离线/真网评测脚手架（`eval/`）。
