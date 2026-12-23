# Resido Repository Guidelines (AGENTS.md)

## 核心工程铁律：全局唯一真源（SSOT）与观测真实性

任何对 `@resido/core`、`@resido/dsh`、`@resido/mcp` 及前端工作台的改动，必须永久遵守以下 4 条原则：

### 1. 全局唯一真源（Single Source of Truth, SSOT）
- **禁止跨文件双写配置默认值与边界**：所有可配参数的默认值与合法钳制边界（`min / max`）只能由后端内核 `DEFAULT_*_CONFIG` 与 `GET /api/resido/v2/settings`（`defaults` + `bounds`）单点定义与下发。
- **前端仅消费、不背诵**：前端 [07-settings.js](packages/dsh/src/client/07-settings.js) 的本地常量只作为离线首帧占位；加载后表单解析、滑块上下界、预设派生、保存校验与「恢复默认」均必须以服务端 `defaults + bounds` 为准。
- **参数三层治理（消灭硬编码 ≠ 滥加设置项）**：
  - **L1 用户策略配置（进设置 UI）**：直接决定省钱 vs 质量、激进 vs 保守、模型或隐私权衡的项；必须端到端可读写且运行态实时生效。
  - **L2 领域规范真源（放 `@resido/core` 命名常量导出，不污染设置 UI）**：如 `DEFAULT_WORKSET_MAX_TOKENS`、`OFFICIAL_HARD_CEILING`、`DEFAULT_CONTEXT_WINDOW`、`DEFAULT_RETENTION_CONFIG`、`computeKvRebuildCoef`、`DEFAULT_COUNTERFACTUAL_STEP_CAP` 等；跨模块与前后端统一引用或由 API 下发，禁止散落魔数。
  - **L3 内部工程护栏（模块私有，永不暴露）**：缓存 TTL、RingBuffer 容量、防 OOM 字节帽等实现细节。

### 2. 设置项全链路真实有效（No Dead Knobs）
- 任何在设置页暴露的开关或滑块，必须打通 **UI 保存 → 落盘校验（含跨字段不变式，如 `waterlineHighValueRatio >= waterlineBulkRatio`） → 失效后端缓存（`cockpitCache.clear()`） → 跨视图广播（`resido:settings-changed`） → 运行态全路径实时读取**（包括自动触发、手动换页、守门、瘦身、召回）。
- 不允许出现「界面保存一个值，运行态静默覆盖成另一个值」或「改完设置但侧栏/守门器仍读旧默认值」的分裂。

### 3. 驾驶舱遥测绝对真实（Truthful Telemetry）
- **绝不编造合成指标**：无实测数据时如实显示 `null` / `—`，禁止硬编造假回升（如 `+0.18` SNR）或假进度条（如拿条目数占比冒充 token 占比、拿不可配内部护栏冒充用户预算进度）。
- **状态与开关一致**：模块关闭态（`gateMode=off`、`recallEnabled=false`、`prunerEnabled=false`、`triggerEnabled=false`）在驾驶舱必须明确展示「已关闭」，禁止继续亮绿显示「纯净 / 就绪」。
- **触发口径一致**：单会话就绪度与触发说明必须如实反映当前真实触发原因（容量兜底 / SNR 劣化 / 固定轮次 / 低水位静默 / KV 延迟），严禁标题与副文案自相矛盾。

### 4. 构建与验证门禁
- 改动 `packages/dsh/src/client/` 后，必须运行 `node packages/dsh/scripts/build-client.mjs` 同步重建 `packages/dsh/client.js`，并同步维护全部 5 套语言包（`zh-CN / en / zh-HK / zh-TW / ja`）。
- 每次提交前必须通过 `node scripts/check-all.mjs` 与 `node scripts/run-tests.mjs`（全量测试套件 100% 通过）。

### 5. 统一配置注册表与旧独立配置文件废弃路线（Unified Config & Sunset）
- 所有 L1 策略配置读写必须经过 `@resido/core/config`（统一 `settings.json`，`schemaVersion: 1`）与 `SETTINGS_BOUNDS`；禁止业务模块直接 `fs.writeFileSync` 散落写入策略 JSON（由 `scripts/check-all.mjs` G1 门禁自动拦截）。
- **旧独立配置文件 3 阶段废弃与移除时间表**（涉及 11 个策略文件：`trigger.json`、`cadence.json`、`pruner.json`、`recall.json`、`llm_distill.json`、`storage.json`、`observe.json`、`sessions.json`、`gate_switch`、`distill_switch`、`llm_distill_switch`；运行态文件 `plugin_gate`、`distill_status.json`、`.auto-prune.json` 不并入 `settings.json`）：
  1. **Phase 1（v0.5.x，当前）**：双读兼容桥（`环境变量 > mtime 更新的旧独立文件 > settings.json > 旧独立文件 > DEFAULT_*_CONFIG`）；写入时默认先原子镜像旧文件（可通过 `RESIDO_LEGACY_CONFIG_MIRROR=0` 关闭），最后原子提交 `settings.json` 保证其时间戳最新。
  2. **Phase 2（v0.6.0，≥90 天废弃期）**：默认切换 `RESIDO_LEGACY_CONFIG_MIRROR=0`（只写 `settings.json`）；当 `detectLegacyConfigFiles()` 非空时，在 `resido-mcp inspect` 与 DSH 设置页展示非阻塞废弃提示，并提供 `migrateLegacyConfigs(bridgeDir, { archive: true })` 一键将旧文件归档至 `<dataRoot>/.legacy-config-backup/`。
  3. **Phase 3（v1.0.0，完全废弃移除）**：启动时执行最后一次自动迁移与归档后，彻底移除 11 个旧独立策略文件的读取兼容层。

### 6. 热路径与事件循环卫生（Hot-Path Hygiene）
- 禁止在热路径（`agent/pre-step`、高频 `session/event`、`live-pulse`）同步执行 `SELECT * FROM checkpoints`、调用重量级 `getLatestCheckpoint`/`listCheckpoints`（`v2_pulse.js` 须使用 `Meta`/`Summary` 投影）、或同步 `wal_checkpoint(TRUNCATE)`（由 `scripts/check-all.mjs` G3 门禁自动静态拦截）。
- 高频缓存应使用 `@resido/core/config` 导出的 `boundMap` / `boundSet` / `statSig`，避免无上限 `Map`/`Set` 与无防抖全量 SNR 重扫（通过代码走查与 `smoke_v82` 回归保障）；SQLite 维护统一走 `setImmediate` 延迟触发 + 非阻塞 `walCheckpoint("PASSIVE")`。

### 7. KV 缓存改写门控与联动冷却（KV-Mutation Gate）
- 任何会改写活跃会话 `surface` 前缀的操作（跨轮换页、单轮 `sub-turn`、轮内 `pruner`、`imageOffload`）在热缓存低水位态必须经过 `evaluateKvMutationRoi` 核算或明确的高水位穿透条件；换页与轮内瘦身必须共享联动冷却窗，避免刚换页即二次劈砍前缀。

### 8. 分层边界与结构化协议锚点（Layering & Structured Anchors）
- `@resido/core/src/*` 禁止导入 `packages/dsh`，亦不得在受冻结白名单（`paths.js`、`mustkeep.js`、`compact.js`）之外新增 DSH 宿主耦合标识（`superagent-mode`、`mnemon-run-`、`session_projcache`、`.dsh`；由 `scripts/check-all.mjs` G6 门禁拦截）。
- 跨模块协议锚点优先使用结构化字段（`source.residoMeta`、`<!-- resido:meta {...} -->`、`<!-- resido:exec {...} -->`），中文标点正则仅保留为向后兼容降级路径。

### 9. 复杂度棘轮、前端静态卫生与诚实基准（Ratchet & Honest Benchmarks）
- 新建生产源码文件不得超过 `800` 行；存量超大文件行数、裸空 `catch {}` 数量与前端 `packages/dsh/src/client/*.js` 硬编码中文字符串行数受 `.check-ratchet.json` 只降不升棘轮锁死（由 `scripts/check-all.mjs` G7 门禁强制校验）。
- 基准评测禁止使用 1～2 句硬编码稻草人摘要：`eval/longmem_bench.mjs` 必须双报 `oracle-meta` 与 `zero-meta`；`eval/public_bench.mjs` 必须显式计入 `resido_*` 工具 Schema Token 税并真实按 LCP 计费。
