# Resido 设计原理

[English](./design.md) | **简体中文** · [返回中文 README](../README.zh-CN.md)

---

## 为什么需要 Resido？

窗口扩大提升的是**容量**，不是**注意力**。真实工程会话里，用户一句指令就能触发 20–60 步工具调用，把整份源码、构建堆栈和重复宿主系统注入堆进上下文。留在窗口里会引发“lost in the middle”与废弃方案干扰；靠通用阈值摘要一刀切压缩，又会静默吃掉硬约束与关键参数。

| 维度 | 全量上下文 | 阈值滚动摘要 | 固定轮次换页 | 通用记忆 / RAG | **Resido** |
|---|---|---|---|---|---|
| **触发信号** | 不触发 | 字节/窗口墙（被动） | 固定每 N 轮 | 手动 / 逐轮 | **可折叠区间 SNR + 三类冷启治理** |
| **硬约束保护** | 淹没在噪声中 | 极易被摘要吞掉 | 跨轮持续侵蚀 | 与普通 Top-K 竞争 | **宪法不变量（Tier 0 + 亚毫秒出站守门）** |
| **多阶段漂移** | 无 | 高（摘要的摘要） | 中–高 | 过时无界 | **0.0% DR（Delta v2 `M1..Mn` + `supersedes_id`）** |
| **溯源与回滚** | 原始全文 | 丢失 | 弱/无 | 仅切块级 | **O(1) `seq` 指针 + 零拷贝 Zstd 帧级回滚** |
| **热路径开销** | 线性膨胀 | 撞墙时剧烈抖动 | 周期卡顿 | Embedding + 向量库 | **`<3 ms` 纯 Node + SQLite WAL/FTS5** |

---

## 核心架构原理

![Resido 真实运行链路、Delta v2 双态回滚与三包开源架构](./paper/figures/fig3-v2-runtime-delta-rollback.zh-CN.svg)

### 1. 第一性原理：注意力预算

Resido 将会话上下文治理形式化为**带有损压缩与无损指针的在线加权可变大小分页问题**：

- **每个 Token 都要付租金**：已消费的过程性载荷（大工具日志、失败尝试、被推翻方案）不应继续占据常驻窗口。
- **过程可弃，结论必留，指针代全文**：换页前强制蒸馏为**严格六槽结构化工作集 Schema v2**（`goal`[1] / `constraints`[≤6] / `decisions`[≤5] / `verified_state`[≤5] / `open_questions`[≤5] / `next_action`[1]）——拒绝自由文本散文摘要——原文沉淀到归档层并保留 O(1) `seq` 指针。
- **非对称惩罚（λ₂ ≫ λ₁）**：违反一条硬约束的代价远高于多留若干 Token。因此常驻工作集在物理上拆为两层：
  1. **宪法内核（Constitutional Kernel）**：`GOAL`、硬 `CONSTRAINT`、人工锁定裁定、本会话活跃必保留事项，焦点切换永不驱逐。
  2. **焦点工作集（Focal Working Set）**：在严格预算帽（默认 `2,500 tok`）内动态换页，冷层事实按需换入。

### 2. 可折叠区间 SNR 触发与三类冷启（`0.35 ms`，零 LLM）

固定轮次触发（每 6 轮）在生产中必然失效：单轮工具风暴会一次灌入 40k–80k Token 却只算 `+1` 轮；连续 6 轮“继续/批准”根本不该折；重启进程后内存轮计数归零。而纯全量 SNR 也有“第 1 轮小分母误折”和“纯文字高 SNR 永远不折”双盲区。

Resido 只在受保护的 `system` 与最近 `keepRecentTurns` 真人轮之外的**可折叠区间 `shadow`** 上做零 LLM 确定性度量：

```math
\mathrm{SNR}(\mathrm{shadow}) = \frac{T_{\mathrm{sig}}}{\max(1,\; T_{\mathrm{sig}} + T_{\mathrm{noise}})}, \qquad T_{\mathrm{new\_fold}} = \max(0,\; T_{\mathrm{sig}} + T_{\mathrm{noise}} - T_{\mathrm{checkpoint}})
```

- **无状态滞回**：既有结构化 checkpoint 归入信号量而非噪声量，使 `T_noise` 与 `T_new_fold` 天然等于上次换页后的净增量——**宿主任意重启零漂移**。
- **三臂析取触发**（带 60s 冷却与增量防抖）：
  1. **`snr-degraded`**：`¬coldStart ∧ SNR < 0.35 ∧ T_noise ≥ 5,000 tok`
  2. **`snr-coldstart`**：`coldStart ∧ (T_noise ≥ 3,500 tok ∨ T_fold ≥ 8,000 tok)`
  3. **`capacity-ceiling`**：`T_new_fold ≥ 18,000 tok ∨ capRatio ≥ 0.42`（抢在宿主 50% 强压缩墙前主动换页）
- **三类冷启处置**：全新短会话受 `keepRecentTurns=2` 与噪声底线保护零误折；重启加载的老长会话首轮即建基零等待；早轮工具风暴（第 1 轮噪声 ≥15,000 tok）在第 2 轮开启后动态收缩 `keepRecentTurns=1` 折叠第 1 轮，并与**轮内工具瘦身**、**超长单轮分段换页**共享在途锁协同避让。

### 3. 宪法不变量、Delta v2 演化与 Push 自动召回

- **双层自动保护 + 6 判据出站守门**：Tier 0a（`user_locked`）物理不可丢弃；Tier 0b（`auto_protected`）首轮自动保护硬约束，跨 ≥3 轮自动晋升 `scope='project'` 并按 `project_key` 严格隔离（异项目串味 **0.0%**）；每轮 `pre-step` 执行亚毫秒 6 判据守门（均值 `0.68–0.94 ms` / p95 `1 ms`）。
- **Delta v2 增量演化协议（`O(|Δ|)` 替代 `O(|M|)`）**：活跃记忆 ≥3 条时自动切入 `M1..Mn` 增量差分（`keep / drop / replace / add` + `supersedes_id`），彻底归零多阶段累积漂移（`0.0% DR`），Stage-3 蒸馏提速 **3.2×**，真机 `sub-turn` 耗时由 `17.8s` 降至 `7.8s`（`-56%`）。
- **引用反馈三通道 Push 召回（`1–2 ms`，零 LLM）**：FTS5 + CJK 2-gram + 语义 `tags` 精排，覆盖首步直召（`direct`）、续接焦点增强（`focus-augmented`，严格过滤寒暄 `0.0% FPR`）与轮内工具锚点发现（`tool-discovery`），结合 `recall_hits`/`recall_cites` 贝叶斯平滑反馈加权与落库前密钥脱敏（`[REDACTED]`）。

---

## 当前已取得的进展

Resido 核心引擎已在 **DeepSeek Harness（DSH）** 与 **Claude Code** 中完成 **v0.6.0（Ports & Adapters 六边形架构、原生 `@resido/claude` 插件、DSH 官方 API 与 ASAR 契约门禁、Phase 2 统一配置收口、FTS5 召回 7–15× 提速、12 阶段多模型诚实基准、前端 5 语言零硬编码收口，以及 v0.5.0 Pruner KV 门控、Schema v12 闭环遥测、Tier 0.5 与零拷贝回滚）** 落地，同时提供面向通用 AI Agent 的**零依赖 Stdio MCP Server + 生命周期钩子与 `inspect` 诊断 CLI（`@resido/mcp`）**，并在 GitHub Actions CI 中通过 **51 套自动化回归套件（`claude/smoke_claude_plugin` + `core/smoke_core_*` + `smoke_v44`–`smoke_v85` + `smoke_mcp`）** 与零 PII 公开可复现基准（`npm run bench:public`、`npm run bench:longmem`、`npm run eval:drift`）验证：

| 模块 | 当前状态 | 已落地并验证的能力 |
|---|---|---|
| **有界单库原生存储底座** | ✅ 已完成 | 纯 Node 24 + 内置 `node:sqlite`（**Schema v12**，`WAL + FTS5`、新库默认 `PRAGMA auto_vacuum = INCREMENTAL` + 非阻塞 `incremental_vacuum(128)`、`checkpoints` 分级载荷瘦身、30 天僵死会话自动归档、`30/project_key` 项目活跃帽、`curation_log` 30 天衰减、自动 WAL TRUNCATE、逻辑锚点 `pre_fold_seq` / `rollback_kind`，以及闭环 `snr_after` / `re_read_misses` 与只读跨会话项目冲突提示）。旧版 v1 Python（`cl.py`）已正式退役，运行时零外部 npm 依赖。 |
| **执行状态 Tier 0.5 与语义水线瘦身** | ✅ 已完成 | 宿主无关 `@resido/core/execution` 将 `todo_write` / `update_plan` / `update_steps` 快照幂等归约为独立预算的 **Tier 0.5 `〔当前执行计划〕`**（`≤600 tok`、先物化后清理硬不变量、全完成 1 周期自动退役，真实 763 步会话 `PCR 19.6% → 100.0%`）；4 级工具语义瘦身采用分语言 `thresholdTokens`、`PLAN_ARTIFACT` 章节纲要（`≤800 tok`）、`superseded` 旧快照安全回收与 $W_{\mathrm{sem}}\!\times\!W_{\mathrm{age}}$ 二因子双档滞回水线止损。 |
| **窗口弹性 SNR 与 KV 回本门控** | ✅ 已完成 | 零 LLM（`<1 ms`）三臂无状态触发器（`snr-degraded` / `snr-coldstart` / `capacity-ceiling`）、**200k 锚点零回归窗口弹性缩放**（400k–1M 最高 `2.2×`）、超大窗 `<18%` 有界低水位静默（`LP-FTR → 0%`）、软性 KV 回本延迟门控、`(step≥6 ∧ span≥35k)` 复合早期 `sub-turn` 止暴、视觉 Token 计量（`maxShadowImages=4`）与助手空窗后台预蒸馏。 |
| **跨 LLM 多模态图片治理** | ✅ 已完成 | 宿主无关 `@resido/core/media` 归一化器（兼容 DSH / Anthropic / OpenAI / MCP + 512×512 瓦片视觉 Token 估算）；轮内步级批量原生 `image/offload` 卸载已消费旧 `tool/result` 截图（保近 `2` 张）；当轮 `user/message` 参考图硬保护（`protectUserTurnImages=true`）；蒸馏与溯源保留 `[图片: ... · ref=...]` 占位符。 |
| **严格 6 槽 Schema v2 与 Delta v2 演化链** | ✅ 已完成 | 强制抽取 6 槽结构化工作集（`goal`[1] / `constraints`[≤6] / `decisions`[≤5] / `verified_state`[≤5] / `open_questions`[≤5] / `next_action`[1]），配单槽硬基数帽、结构化 `schema` JSON 输出、`officialMode="structured-schema"` 防散文默认策略，以及增量 `keep / drop / replace / retire / add` + `supersedes_id` 协议（`M1..Mn`），消除僵尸决策与 `<70%` 超时盲折。 |
| **分语言 Token 计量与 KV ROI** | ✅ 已完成 | O(N) 按字符族加权估算（`lib/tokens.js`：CJK `0.68` / ASCII `0.25` / 代码 `0.35` / Emoji 代理对）+ 捕获真实 LLM `usage`（含 `cachedInputTokens`）落库 Schema v9–v12，统一核算 KV 前缀重建回本模型（`evaluateKvMutationRoi`）、3 步净省与回本步数。 |
| **宪法不变量与亚毫秒守门** | ✅ 已完成 | Tier 0a（`user_locked` 不可覆盖）+ Tier 0b 零干预 `auto_protected` + 跨 ≥3 轮自动晋升 `scope='project'` 并严格绑定 `project_key`（异项目串味率 **0.0%**）；6 判据出站守门均值 **~1 ms**。 |
| **全平台零拷贝可逆回滚** | ✅ 已完成 | 换页热路径 **0 字节文件拷贝**（默认 `rollbackMode="zero-copy"`，跨 macOS / Linux / Windows 生效），仅落库 `memories_snapshot_json` + `pre_fold_seq`；回滚时由纯 Node 24 `zstd_rollback.js` 执行 Fail-Closed Zstd 帧截断（含 200 ms 写缓冲混帧外科拆分）并留存极小 `.tail.zstd` 差分备份（75.54 MB 真机副本实测 **`23.2 ms` / `303.2 KB` / `-99.61%`**），同步原子还原记忆态（保留换页后人工锁定项）；自动清理孤儿 `latest-*.json` / 遗留 v1 文件并轮转 `audit.jsonl`（`>2 MB` → `512 KB`）。 |
| **引用反馈加权三通道 Push 召回** | ✅ 已完成 | 零 LLM（`1–2 ms`）FTS5 + CJK 2-gram + 语义 `tags` 检索（`direct` / `focus-augmented` / `tool-discovery`），兼容 DSH claimed-batch 契约，自动屏蔽已被替代旧规，引入 `recall_hits`/`recall_cites` 贝叶斯平滑反馈加权与落库前密钥自动脱敏（`[REDACTED]`）。 |
| **通用 MCP Server（`@resido/mcp`）** | ✅ 已完成 | 零外部依赖 JSON-RPC 2.0 Stdio MCP Server（依赖 `@resido/core`，兼容 `2024-11-05` & `2025-03-26`，同时支持 NDJSON 与 `Content-Length`），暴露 **8 个 `resido_*` 工具**（全面支持 Schema v12 闭环遥测、`kvMutationRoi`、跨会话 `conflictCandidates`、**Tier 0.5 `execution_plan`**、Schema v2 槽位别名、多模态 `mediaOffload` 及 `pre_fold_seq`）、**3 个 `resido://` 资源与 2 个 Prompt 模板**，并内置零依赖 **`hook`（`user-prompt` / `pre-compact`）、`init`（`claude-code` / `cursor`）与 `inspect [--json|--web]`** CLI 子命令。 |
| **DSH 双态 5 语言工作台（`@resido/dsh`）** | ✅ 已完成 | 前端拆分为 10 个源码模块（`src/client/01..08.js`，含 `04-session-cockpit.js` 与 `07a-legacy-banner.js`）自动构建 `client.js`（带 SHA-256 `src-manifest`），内置完整 **5 语言国际化（`zh-CN` / `en` / `zh-HK` / `zh-TW` / `ja`，每语种 1,365 键）**，12 条带 CSRF/Origin 守卫的 `/api/resido/v2/*` 路由，Tier 0.5 活跃执行计划只读区、驾驶舱低水位静默/KV 延迟防假告警、Token 化语义瘦身交互模拟器与窗口弹性高阶开关，7 个纯 SQLite Agent 工具（`resido_*`），子代理 Push-First 继承与宿主指令只读镜像。 |
| **公网 npm 四包发布（`@resido/*`）** | ✅ 就绪（`0.6.0`） | `@resido/core`、`@resido/mcp`、`@resido/dsh`、`@resido/claude`（零第三方运行时依赖），CI 内置 **51/51 测试套件**、`verify:dsh` / `verify:claude`、12 阶段抗漂移回归、公开基准 `--assert` 门禁与 `/tmp` 隔离 tarball 安装验证门禁（`npm run pack:verify`）。 |

---

## 已知边界与路线图

1. **跨模型家族超长周期盲评**：已完成 `deepseek-v4-flash` 的 3 阶段连续蒸馏与 14 题真网实测，后续将扩展至 Claude / GPT / 开源长上下文模型的 10–30 阶段长任务盲评。
2. **按规模克制演进**：在数百条记忆规模下，Delta v2 + Tier 0 自动保护已实现 `0.0% DR`，重图谱（RWR/Leiden）与后台 LLM 梦验按规模阈值按需开启，避免中小库过度工程化。
3. **单轮冷却与 KV Cache 命中率联合标定**：依托 Schema v9/v10 真实 `usage` 采集持续标定单轮分段换页冷却（默认 90s）与厂商 Prompt Cache 命中率的最佳折中。
