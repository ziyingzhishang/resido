<div align="center">

# Resido

**让你的 AI 在长任务里保持专注。**<br>
*读音 `/ˈrɛzɪdoʊ/`（**REH-zi-doh**，口语可读作「瑞斯多」，源自 resident 常驻工作集与拉丁语 resīdō“沉淀、留驻”）*

[![CI](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml/badge.svg)](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml)
[![npm @resido/mcp](https://img.shields.io/npm/v/@resido/mcp.svg?label=%40resido%2Fmcp)](https://www.npmjs.com/package/@resido/mcp)
[![npm @resido/core](https://img.shields.io/npm/v/@resido/core.svg?label=%40resido%2Fcore)](https://www.npmjs.com/package/@resido/core)
[![npm @resido/dsh](https://img.shields.io/npm/v/@resido/dsh.svg?label=%40resido%2Fdsh)](https://www.npmjs.com/package/@resido/dsh)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文** · [30 秒演示](#一次换页长什么样) · [架构导读](./docs/architecture.zh-CN.md) · [MCP Server（`@resido/mcp`）](./packages/mcp/README.zh-CN.md) · [DSH 指南](./docs/dsh-guide.zh-CN.md) · [实测数据](./docs/benchmarks.zh-CN.md) · [设计原理](./docs/design.zh-CN.md) · [技术论文（中文）](./docs/paper/resido-attention-budget-context-governance.zh-CN.md) | [English](./docs/paper/resido-attention-budget-context-governance.en.md) · [更新日志](./CHANGELOG.zh-CN.md) · [参与贡献](./CONTRIBUTING.zh-CN.md)

</div>

**Resido 是 DeepSeek Harness（DSH）的上下文插件。** 它自动清走无关的上下文噪声，把目标、硬约束和还没做完的计划留在 AI 眼前——你继续干活，它负责不让 AI 跑偏。插件与数据都在本地运行（Node.js ≥ 24），不需要账号，也不需要 API Key。

```bash
dsh plugin --profile desktop add @resido/dsh
```

然后**重启 DeepSeek Harness**，在**设置 → 插件**里开启 **Resido** 开关（`plugin_gate=on`）。默认配置内置，不需要调参；也可以在同一处关闭插件，或在换页后从工作台回滚。

**你会感觉到的三件事**
- 前面定的规矩，后面还认
- 没做完的事，不会突然没下文
- 改过的主意，不再被翻旧账

**0.5.0 新增**：清理后可回看实测 ΔSNR 与回读误杀线索；改前缀前，先按 KV 缓存成本判断值不值；公开零 PII 基准可自行复跑。命令、样本量与边界见[实测数据汇总](./docs/benchmarks.zh-CN.md)。

**0.7.0**：上线 SQLite **Schema v13** 实体图谱与双时态召回（`LongMemEval --zero-meta` Clean Accuracy `55.0% → 95.0%`，`Stale = 0/15`）；新增零依赖可选 HTTP `EmbeddingPort`（`@resido/core/embedding-http`）、惰性向量缓存、设置页 UI 与召回通道遥测；落地 Provider 感知 KV 画像 + 切换点门控（`@resido/core/kv-profile`）与 5 语言 `kvDeferred`（`KV护栏`）遥测（每语种 `1,378` 键）；DSH 默认切换为 `toolProfile: "core"`（3 工具降税 >60%）；新增 `/resido pin | forget | undo | why | handoff` 与预设优先可滚动设置页；补齐 `@resido/mcp` 与 `@resido/claude` 跨宿主能力（含 `pin`/`forget`/`handoff`/`statusline`、记忆卫生治理、统一只读诊断 `resido doctor` 及 `CLAUDE.md`/`AGENTS.md` 去重）；无损拆分 9 个超大文件（`fileLineCeilings` `15 → 6`）、完成热路径空 `catch {}` 分级治理（`maxEmptyCatches` `234 → 102`）与 `@resido/core` `.d.ts` 零 `any`（G9 `maxDtsAny: 0`）。

**0.6.0**：完成 `@resido/dsh` 对 DSH 官方规范的全面对齐（`@resido/core/ports` 六边形架构、响应式 `ctx.inject`、`ctx.systemPrompt.context`、`ctx.sessionProjections`、`ctx.storageDomain` `resido_runtime` 表契约、`compactionScope` 真实遥测与 `verify:dsh` 10 组 ASAR 契约门禁）；新增原生 Claude Code 插件 **`@resido/claude`**（含 `verify:claude` 与 5 级跨宿主单库自动发现）；落地 Phase 2 统一配置收口与 UI/CLI 一键归档；完成 FTS5 `CROSS JOIN` 召回 7–15× 提速与溢出活跃记忆召回修复；升级 12–15 阶段多模型诚实基准；并将前端剩余 155 行硬编码中文全部抽离至 5 语言包（每语种 `1,365` 键）。

**0.5.1 是仅文档与元数据订正的重发版**：npm 包内 README、DSH 5 语言插件卡片描述、中英文演示封面与脱敏截图均已与 0.5.0 实际功能对齐；运行时代码与行为没有变化。

## 它守住了什么（可复现）

| 指标 | Resido 0.7.0 | 常见对照 |
|---|---:|---|
| 约束存活率（CSR） | **100.0%** | 官方 50% 压缩墙 `70.8%` · 固定 6 轮 `83.3%` |
| 跨轮召回（Recall@4） | **100.0%** | 官方 50% 压缩墙 `20.0%` · 固定 6 轮 `20.0%` |
| LongMemEval `zero-meta` 洁净准确率 | **95.0%** | `oracle-meta` `100.0%` · 全量上下文 `75.0%` |
| 过期事实污染（知识更新题） | **0 / 15** | 全量上下文 `15 / 15` |

> 数据来自 8 条零 PII 工程轨迹与 LongMemEval 兼容 60 题（`--offline-oracle`），均为离线确定性回放，无需 API Key。克隆仓库后运行 `npm run bench:public` 与 `npm run bench:longmem` 约 2 秒即可复现；完整消融、KV 计费对照及私有会话历史回放见 [docs/benchmarks.zh-CN.md](./docs/benchmarks.zh-CN.md)。

## 一次换页长什么样

[![播放 Resido 0.5.1 的 30 秒演示视频](./docs/assets/resido-0.5.1/resido-0.5.1-demo-cover.png)](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4)

一段 30 秒的本地 DeepSeek Harness 会话录屏（虚构周末出行比选数据）。手动换页后，上下文窗口占用从 `83.2K` 降到 `6.75K`（折叠区 `83,171 → 339 tok`），留下 11 条工作记忆（`~339 tok`）。截图拍在换页刚完成、后续轮次还来不及摊薄一次性成本（蒸馏 Token；KV 口径下还含前缀重建折损）的时刻，所以界面如实显示真实净省为 **−8.26K（未回本）**。[播放 MP4](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4) · [三张截图与测量口径](./docs/demo-0.5.1.zh-CN.md)

**它不是**记忆库，不换模型，也不是提示词模板。它管的是——这轮会话里，AI 眼前该有什么。蒸馏仍会调用宿主 LLM，因此有 Token 与延迟成本；回滚恢复的是会话前缀与记忆状态，不撤销工具的外部副作用。详见[已知边界与路线图](./docs/design.zh-CN.md#已知边界与路线图)。

**为什么需要它**：上下文窗口提升的是容量，不是注意力。长会话里留下的每一个无关 Token，都在稀释注意力、增加延迟，并让已被否定的方案重新干扰判断。Resido 把当前会话当作在线加权工作集：折叠低信号文本与视觉噪声，把硬约束当作宪法不变量保护，增量演化记忆，并零热路径文件拷贝完成回滚。完整机制、边界与 0.5 之前的演进见[核心架构原理](./docs/design.zh-CN.md#核心架构原理)与[技术论文](./docs/paper/resido-attention-budget-context-governance.zh-CN.md)。

## 在 Claude Code 与其他 Agent 中使用（MCP）

不想装 DSH？也可以通过零外部依赖的 **`@resido/mcp`**，让 Claude Code 在 **`/compact` 之后不丢约束**（需要 Node.js ≥ 24）：

```bash
# 接入 MCP Server
claude mcp add resido -- npx -y @resido/mcp --db ~/.resido/resido.db --budget 2500

# 预览并写入 Claude Code 钩子（PreCompact 护栏快照 + UserPromptSubmit 主动召回）
npx -y @resido/mcp init --client claude-code --dry-run
npx -y @resido/mcp init --client claude-code --apply
```

Cursor / Codex CLI / Windsurf / Antigravity 的 `mcpServers` JSON 配置与 `inspect` 诊断命令见 [`packages/mcp/README.zh-CN.md`](./packages/mcp/README.zh-CN.md)。原生 Claude Code 插件 **`@resido/claude`**（自动发现 DSH/独立模式的共享 SQLite 库）见 [`packages/claude/README.zh-CN.md`](./packages/claude/README.zh-CN.md)（`claude --plugin-dir ./packages/claude`）。

> **形态边界**：**自动换页仅在 DeepSeek Harness 插件（`@resido/dsh`）中提供。** MCP 形态提供约束保护（Tier 0/0.5）、FTS5 召回、`PreCompact` 护栏快照和手动换页工具（`resido_snr_check` / `resido_fold`）。

## 在 DeepSeek Harness 中使用

- 打开 DSH 桌面端或网页端 **设置 → 插件 → 添加插件**，搜索 **`@resido/dsh`** 安装并重启后开启开关；或在**插件市场 → 添加索引源**填入 `https://raw.githubusercontent.com/ziyingzhishang/resido/main/dsh-market.json`。
- CLI 升级：`dsh plugin --profile desktop update @resido/dsh@latest`。
- 完整配置、12 条 `/api/resido/v2/*` 路由、7 个工具与本地 `link:` 开发方式见 [docs/dsh-guide.zh-CN.md](./docs/dsh-guide.zh-CN.md)。

## 了解更多

- [实测数据与复现](./docs/benchmarks.zh-CN.md) — A/B/C 证据分级结果、KV 计费消融与本地复现命令
- [设计原理](./docs/design.zh-CN.md) — 设计动机、核心机制、已交付进展与已知边界
- [架构导读](./docs/architecture.zh-CN.md) — 三包拓扑、Schema v12 表结构与前端模块拆分
- [DSH 使用指南](./docs/dsh-guide.zh-CN.md) — 完整安装、配置、开关语义、路由与工具说明
- [`@resido/mcp` 说明文档](./packages/mcp/README.zh-CN.md) — MCP 工具、资源、Prompt、钩子、`init` 与 `inspect` CLI
- [技术论文（中文）](./docs/paper/resido-attention-budget-context-governance.zh-CN.md) · [Technical Paper (EN)](./docs/paper/resido-attention-budget-context-governance.en.md)
- [更新日志](./CHANGELOG.zh-CN.md) · [参与贡献](./CONTRIBUTING.zh-CN.md)

## 开源协议

[MIT](./LICENSE)
