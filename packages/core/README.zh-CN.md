# `@resido/core`

> **Resido 的宿主无关上下文运行时：面向长会话 AI Agent 的确定性工作集与结构化记忆。**<br>
> 纯 **Node.js ≥ 24** + 内置 **`node:sqlite`**（`Schema v13`，`WAL + FTS5`）· **零外部 npm 运行时依赖**。<br>
> [English README](./README.md) · [项目主页](https://github.com/ziyingzhishang/resido/blob/main/README.zh-CN.md) · [架构导读](https://github.com/ziyingzhishang/resido/blob/main/docs/architecture.zh-CN.md) · [MCP (`@resido/mcp`)](https://www.npmjs.com/package/@resido/mcp) · [DSH (`@resido/dsh`)](https://www.npmjs.com/package/@resido/dsh) · [Claude Code (`@resido/claude`)](https://www.npmjs.com/package/@resido/claude)

---

## 解决什么痛点

长会话编程与研究型 Agent 通常会撞上三堵墙：

1. **注意力稀释与延迟膨胀**：工具输出、构建堆栈与废弃方案持续堆积在窗口里，远在到达硬 Token 上限之前就拖垮推理质量。
2. **滚动摘要漂移与失忆**：通用阈值摘要反复对“摘要再摘要”，静默抹除早期硬约束、精确参数与关键架构决策。
3. **重型记忆设施过重**：传统向量库 + Embedding 管线引入外部服务、额外延迟与黑盒分块召回，且难以回滚。

`@resido/core` 以嵌入式、确定性、亚毫秒级工作集内核解决上述问题：零 LLM 成本测量**可折叠区间 SNR**，以 **Tier-0 宪法不变量**守护硬约束，通过 **Delta v2（`M1..Mn` + `supersedes_id`）**实现零漂移记忆演进，并以 **FTS5 + 中文 2-gram + 引用反馈贝叶斯加权**按需召回归档证据。

---

## 子路径模块与核心能力

支持从 `@resido/core` 统一导入，或按子路径按需导入：

| 子路径 | 核心职责 |
|---|---|
| `@resido/core/config` | 统一 `settings.json`（`schemaVersion: 1`）配置注册表、`SETTINGS_BOUNDS` 27 项边界唯一真源、旧独立配置文件兼容桥与迁移（`detectLegacyConfigFiles` / `migrateLegacyConfigs`），以及热路径原语（`statSig` / `atomicWriteFileSync` / `readCachedJson` / `boundMap` / `boundSet`）。 |
| `@resido/core/store` | 单库 SQLite WAL + FTS5 存储引擎（`Schema v13`）：7 语义槽位、`project_key` 项目隔离、Tier-0a/0b 保护、Delta v2 `supersedes_id` 演化链、双时态列与 `memory_entities`、逻辑回滚锚点（`pre_fold_seq` / `rollback_kind`）、换页前可逆快照（`memories_snapshot_json`）、自动密钥脱敏（`[REDACTED]`）与惰性 `kv_defer_events` 遥测。 |
| `@resido/core/memory-graph` | Schema v13 实体共现图谱、双时态召回、`normalizeFactKey()`、`quarantineSupersededEchoes()` 与 RRF 融合。 |
| `@resido/core/kv-profile` | Provider 感知 KV Cache 计费画像（`anthropic` / `deepseek` / `openai` / `default`）、O(N) 切换点与震荡检测及成对延迟门控。 |
| `@resido/core/embedding-http` | 零依赖可选 OpenAI 兼容 HTTP `EmbeddingPort`（默认关闭、fail-soft、写配置剥离 `apiKey`、惰性 `memory_embeddings` 缓存）。 |
| `@resido/core/plan-parser` | 纯文本执行计划解析器（驱动 Tier 0.5 状态归约）。 |
| `@resido/core/media` | 跨 LLM 多模态图片归一化器：统一兼容 DSH（`attachment`）、Anthropic（`source`）、OpenAI（`image_url` / `input_image`）与 MCP（`mimeType`/`data`）四类图片块，支持 `offloaded` 幂等识别、512×512 瓦片视觉 Token 估算、溯源占位符与轮内工具截图批量卸载筛选。 |
| `@resido/core/execution` | Tier 0.5 执行状态归约与有界渲染器（`≤600 tok`）：识别多宿主规划工具（`todo_write`、`TodoWrite`、`update_plan`、`update_steps`、`task_write`）并提供保守清单兜底、跨折叠延续与全完成 1 周期自动退役。 |
| `@resido/core/snr` | 零 LLM（`<1 ms`）可折叠区间 SNR 探针（计入 `mediaNoiseTokens` 与 `maxShadowImages=4` 活跃图片上限）与三臂触发器（`snr-degraded` / `snr-coldstart` / `capacity-ceiling`），覆盖三类冷启治理。 |
| `@resido/core/workset` | 确定性注意力预算工作集渲染器（`≤ maxTokens`），支持 Tier-0 预算豁免与槽位优先级排序。 |
| `@resido/core/recall` | 三通道 Push 自动召回引擎（`direct` / `focus-augmented` / `tool-discovery`）：FTS5 + 中文 2-gram + 语义 `tags`，自动隐藏已替代旧规并应用引用反馈加权。 |
| `@resido/core/compact` | tool-call 配对平衡校验（`eventDelta`）、安全折叠区间选择（`selectShadowSpan` / `selectSubTurnShadowSpan`）、当轮用户参考图硬保护（`protectUserTurnImages`）与宪法段 `preserveSeqs` 保护。 |
| `@resido/core/llm-distill` | Delta v2（`keep / drop / replace / add`）提示词构造器、容错 JSON 解析器与宿主无关 `complete` 回调适配器（`distillWithLlm`）。 |
| `@resido/core/pruner` | 宿主无关 4 级语义工具结果瘦身算法（`TOOL_CLASS`、`selectPrunableToolResults`、`planPruneBatch`、`detectReReadMisses`）与 KV 前缀成本门控。 |
| `@resido/core/transcript` | 宿主无关 OpenAI / Anthropic / MCP 对话消息归一化器（`normalizeTranscriptMessages`、`extractEventPlainText`），保持 tool-call 配对平衡。 |
| `@resido/core/tokens` | O(N) 分语言加权 Token 估算器（CJK `0.68` / ASCII `0.25` / 代码 `0.35` / Emoji 代理对）与 KV Cache ROI / 回本步数计算器。 |
| `@resido/core/mustkeep` | fail-closed 作用域隔离的未结事项（workitems/attention）读取器。 |
| `@resido/core/paths` | 宿主无关数据根目录解析（`$RESIDO_DATA`，非 DSH 宿主默认 `~/.resido/data/resido.db`，自动无损兼容本机既有 `~/.dsh/resido/data` 与 `~/.dsh/contextledger/data`）。 |
| `@resido/core/ports` | 宿主无关 Ports & Adapters 端口契约（`HostAdapter`、`MemoryStorePort`、`HostStatePort`、`SessionContextPort`、`TokenMeterPort`、`AuthoritySourcePort`），含 `createHostAdapter` 与 `validateHostAdapter`。 |
| `@resido/core/tools` | 跨宿主共享的 7 个纯 SQLite Agent 工具定义与 `TOOL_OUTPUT_SCHEMAS`，供 DSH、MCP 等适配包统一复用。 |

---

## 快速上手

### 安装

```bash
npm install @resido/core
```

> **环境要求**：Node.js **≥ 24.0.0**（使用内置 `node:sqlite`）。

### 端到端最小集成示例

```js
import {
  openStore,
  renderWorkingSet,
  evaluateSnrTrigger,
  evaluatePushRecall,
} from "@resido/core";

// 1. 打开单文件 SQLite 记忆库（WAL + FTS5，Schema v13）
const store = openStore(null, {
  dataRoot: "/tmp/resido-demo",
  dbPath: "/tmp/resido-demo/resido.db",
});

const sessionId = "ses_demo";
const projectKey = process.cwd();

// 2. 写入一条受保护的硬约束（人工锁定 + 项目隔离）
store.createMemory({
  sessionId,
  projectKey,
  slot: "constraint",
  scope: "project",
  content: "热路径严禁引入 Python 子进程。",
  userLocked: true,
});

// 3. 确定性渲染预算封顶工作集（<= 2,500 tokens）
const active = store.listMemories({ sessionId, projectKey, status: "active", includeShared: true });
const ws = renderWorkingSet({ memories: active, maxTokens: 2500 });
console.log(ws.text);

// 4. 亚毫秒级 SNR 触发探测（零 LLM）
const trigger = evaluateSnrTrigger({
  nodes: [],
  eventAt: () => undefined,
  pressureTokens: 62000,
  contextWindow: 128000,
});
console.log(trigger.shouldTrigger, trigger.reason);

// 5. 按线索执行 Push 召回
const recalled = evaluatePushRecall({
  store,
  sessionId,
  cue: "热路径 Python 子进程约束",
});
console.log(recalled.injected, recalled.items.length);

store.close();
```

### 环境变量

| 变量名 | 说明 |
|---|---|
| `RESIDO_DATA` | 自定义运行时数据根目录（自动兼容旧 `CL_DATA`）。 |
| `RESIDO_TITLE_DIR` | 可选会话标题缓存目录（自动兼容旧 `CL_TITLE_DIR`）。 |

---

## 迭代路线图

- **可插拔存储适配层**：保持 `node:sqlite` 为零依赖默认后端，同时允许云端多节点 Agent 接入自定义存储实现。
- **跨模型家族标定预设**：针对 Claude、GPT、DeepSeek 与开源长上下文模型提供经过实测标定的 SNR 与 KV-ROI 预设参数。
- **按规模按需开启的轻量图扩散**：在单工作区记忆规模达到数千条以上时按阈值启用社区摘要与图扩散。

---

## 文档与协议

- **主仓库与实测报告**：[github.com/ziyingzhishang/resido](https://github.com/ziyingzhishang/resido)
- **技术论文**：[简体中文](https://github.com/ziyingzhishang/resido/blob/main/docs/paper/resido-attention-budget-context-governance.zh-CN.md) · [English](https://github.com/ziyingzhishang/resido/blob/main/docs/paper/resido-attention-budget-context-governance.en.md)
- **更新日志与贡献指南**：[CHANGELOG.zh-CN.md](https://github.com/ziyingzhishang/resido/blob/main/CHANGELOG.zh-CN.md) · [CONTRIBUTING.zh-CN.md](https://github.com/ziyingzhishang/resido/blob/main/CONTRIBUTING.zh-CN.md)
- **开源协议**：MIT
