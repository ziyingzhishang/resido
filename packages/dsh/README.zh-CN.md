# `@resido/dsh`

> **Resido 0.7.0 的 DeepSeek Harness（DSH）插件 —— 让你的 AI 在长任务里保持专注，附四视图 5 语言工作台。**<br>
> 纯 **Node.js ≥ 24** + 内置 **`node:sqlite`**（`Schema v13`，`WAL + FTS5`）· **零 Python 子进程、零外部 npm 运行时依赖**。<br>
> [English README](./README.md) · [30 秒演示](https://github.com/ziyingzhishang/resido/blob/main/docs/demo-0.5.1.zh-CN.md) · [DSH 完整指南](https://github.com/ziyingzhishang/resido/blob/main/docs/dsh-guide.zh-CN.md) · [项目主页](https://github.com/ziyingzhishang/resido/blob/main/README.zh-CN.md) · [Core (`@resido/core`)](https://www.npmjs.com/package/@resido/core) · [MCP (`@resido/mcp`)](https://www.npmjs.com/package/@resido/mcp) · [Claude Code (`@resido/claude`)](https://www.npmjs.com/package/@resido/claude)

---

## 解决什么痛点

在 DeepSeek Harness 中跑长工程会话时，一轮指令动辄触发 20–60 步工具调用：

1. **工具噪声过早撞上 50% 压缩墙**：整份源码、构建日志与重复宿主系统注入塞满窗口，稀释注意力并拉高推理延迟。
2. **黑盒摘要静默吞掉硬约束**：通用滚动摘要会在多次压缩中不断丢掉早期架构约束、精确阈值和未结工单。
3. **缺乏人机协同与可逆回滚**：一旦被宿主压缩，无法直观查看保留/丢弃 Diff、无法临时锁定约束即时生效，也无法原子回滚对话与记忆状态。

`@resido/dsh` 将 `@resido/core` 直接接入 DSH 生命周期，装上即自动启用全链路治理、四视图工作台与 7 个 `resido_*` 工具，并支持在插件页**一键启停做 A/B 对比**。

---

## 核心能力

### 1. 自动上下文治理（热路径零 LLM，耗时 `<3 ms`）

| 机制 | 能力说明 |
|---|---|
| **可折叠区间 SNR + 三类冷启触发** | `<1 ms` 无状态信噪比探针（计入视觉 Token `mediaNoiseTokens` 与活跃图片上限 `maxShadowImages=4`），在撞上硬压缩墙前主动折叠噪声，并自动屏蔽 `mnemon-run-*` 等后台系统任务。 |
| **Delta v2 增量演化蒸馏** | 基于 `M1..Mn`（`keep / drop / replace / add` + `supersedes_id`）增量演进记忆，保留 `[图片: ... · ref=...]` 结构化占位符，消除多阶段累积漂移（`0.0% DR`）与新旧规则冲突；`<70%` 压力下 LLM 超时安全跳过。 |
| **轮内工具与截图瘦身 + 超长单轮分段换页** | 批量瘦身已消费大工具结果并通过原生 `image/offload` 非破坏卸载历史 `tool/result` 截图（默认保近 `2` 张）；安全切分超长单轮且硬保护当轮首条含图 `user/message` 参考图（`protectUserTurnImages=true`）。 |
| **6 判据亚毫秒守门** | 均值 `~1 ms` 守护 Tier 0a（人工锁定）、Tier 0b（首轮硬约束自动保护）、未结必保留项、预算、冗余度与近轮完整性。 |
| **三通道 Push 自动召回** | `1–2 ms` FTS5 + 中文 2-gram + 语义标签检索，支持引用反馈贝叶斯加权与落库前自动密钥脱敏（`[REDACTED]`）。 |
| **子代理 Push-First + 即时下发** | 子代理首步自动继承父会话精简工作集（`≤900 tok`）并在结束时自动回流结论；你在工作台新增/锁定的规则下一推理步立即生效。 |
| **全平台零拷贝可逆回滚** | 换页热路径 **0 字节文件拷贝**（默认 `rollbackMode="zero-copy"`，跨 macOS / Linux / Windows 生效），仅落库 SQLite 记忆快照与逻辑 `pre_fold_seq`；显式回滚时由纯 Node 24 `zstd_rollback.js` 精准截断 Zstd 帧（含 200 ms 混帧外科拆分）并留存极小 `.tail.zstd` 差分备份，原子还原日志与记忆态（保留换页后人工锁定项）；自动清理孤儿指针并轮转 `audit.jsonl`。 |

### 2. 原生四视图 · 5 语言工作台

完全遵循 DSH 宿主主题令牌与 macOS 顶带让位，内置 **简体中文 / English / 繁體中文（香港）/ 繁體中文（台灣）/ 日本語**：

- **全局驾驶舱（Cockpit）**：多会话 KPI、真实 LLM `usage`（含 `cachedInputTokens`）、KV Cache 感知 ROI（3 步净省与回本步数）、实时 SNR 象限与多粒度时间桶。
- **会话工作台（顶栏 `Resido` / 右侧分栏常驻）**：健康条、6 判据状态、工作集预览、记忆内联 CRUD（`🔒 锁定` / `🛡️ 解除自动保护` / `演进替代` / `演化链` / `撤销`）、换页 Diff 与 O(1) 原文溯源。
- **运作时间线（Timeline）**：换页、轮内瘦身、工具截图卸载、Push 召回（含引用徽章）、守门与人工修订统一时间轴，支持同毫秒游标分页与一键零拷贝回滚。
- **策略与冷会话（Settings）**：可视化开关与阈值调节（全面覆盖多模态图片卸载、当轮用户图硬保护、零拷贝/COW 回滚模式、差分备份与审计日志上限及一键快照清理）、蒸馏模型选择，以及 `~3 ms` 零解压发现本地未接管历史会话并按需只读导入。

### 3. 自动注册 7 个纯 SQLite Agent 工具（零手改 YAML）

安装插件后自动注册以下工具（随插件开关受闸，严格按 `project_key` 隔离，无需手动编辑任何 Preset）：
`resido_status` · `resido_report` · `resido_recall` · `resido_live` · `resido_ingest` · `resido_workset` · `resido_result`

---

## 快速安装

### 方式 1：DSH 桌面端 / 网页端一键安装（推荐）

1. 打开 DeepSeek Harness **设置 → 插件（Plugins）→ 添加插件（Add plugin）**；
2. 输入 **`@resido/dsh`** 点击 **安装（Install）**；
   *(或前往 **插件市场 → 添加索引源**，填入 `https://raw.githubusercontent.com/ziyingzhishang/resido/main/dsh-market.json` 直接浏览并一键安装)*；
3. 重启 DeepSeek Harness 并开启 **Resido** 开关即可生效（关闭即置 `plugin_gate=off`，零写入、零副作用）。

### 方式 2：DSH CLI 一行命令安装 / 更新

```bash
# 桌面版安装
dsh plugin --profile desktop add @resido/dsh

# 网页版安装
dsh plugin --profile web add @resido/dsh

# 一键升级到最新版
dsh plugin --profile desktop update @resido/dsh@latest
```

### 数据目录与无损兼容

配置与单库 SQLite 默认位于 **`~/.dsh/resido/data/resido.db`**（可通过 `$RESIDO_DATA` 自定义）。若检测到本机已有存量 `~/.dsh/contextledger/data/ledger.db`，将自动无损沿用，**零迁移、零丢数**。

---

## 迭代路线图

- **跨模型 KV-ROI 自动标定**：基于 Schema v13 实测 `usage` 与 Provider KV 画像（`@resido/core/kv-profile`），按不同模型厂商的 Prompt Cache 策略自动微调单轮分段换页冷却与阈值。
- **跨端工作集一键交接导出**：将当前会话的宪法约束与活跃工作集一键导出至 `@resido/mcp` 或 Markdown 交接简报。
- **快捷键与无障碍增强**：为 4 视图工作台补齐键盘快捷操作与自动化可访问性检查。
- **解耦宿主适配层**：抽象 DSH 专属 Cordis 绑定，方便社区扩展至更多桌面 Agent 宿主。

---

## 开发与延伸文档

- **本地开发（`link:`）与完整配置参考**：[docs/dsh-guide.zh-CN.md](https://github.com/ziyingzhishang/resido/blob/main/docs/dsh-guide.zh-CN.md)
- **架构导读与更新日志**：[architecture.zh-CN.md](https://github.com/ziyingzhishang/resido/blob/main/docs/architecture.zh-CN.md) · [CHANGELOG.zh-CN.md](https://github.com/ziyingzhishang/resido/blob/main/CHANGELOG.zh-CN.md)
- **历史研发演进归档（v1 / v10–WI-205）**：[docs/dev/dsh-changelog-archive.md](https://github.com/ziyingzhishang/resido/blob/main/docs/dev/dsh-changelog-archive.md)
- **技术论文**：[简体中文](https://github.com/ziyingzhishang/resido/blob/main/docs/paper/resido-attention-budget-context-governance.zh-CN.md) · [English](https://github.com/ziyingzhishang/resido/blob/main/docs/paper/resido-attention-budget-context-governance.en.md)
- **开源协议**：MIT
