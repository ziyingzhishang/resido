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
