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

[English](./README.md) | **简体中文** · [30 秒演示](#30-秒演示) · [架构导读](./docs/architecture.zh-CN.md) · [MCP Server（`@resido/mcp`）](./packages/mcp/README.zh-CN.md) · [DSH 指南](./docs/dsh-guide.zh-CN.md) · [技术论文（中文）](./docs/paper/resido-attention-budget-context-governance.zh-CN.md) | [English](./docs/paper/resido-attention-budget-context-governance.en.md) · [更新日志](./CHANGELOG.zh-CN.md) · [参与贡献](./CONTRIBUTING.zh-CN.md)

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

**0.5.0 新增**：清理后可回看实测 ΔSNR 与回读误杀线索；改前缀前，先按 KV 缓存成本判断值不值；公开零 PII 基准可自行复跑。命令、样本量与边界见[实测数据汇总](#实测数据汇总)。

**0.5.1 是仅文档订正的重发版**：npm 包内 README 与描述已与 0.5.0 实际功能对齐；运行时与行为没有变化。

**它不是**记忆库，不换模型，也不是提示词模板。它管的是——这轮会话里，AI 眼前该有什么。蒸馏仍会调用宿主 LLM，因此有 Token 与延迟成本；回滚恢复的是会话前缀与记忆状态，不撤销工具的外部副作用。详见[已知边界与路线图](#已知边界与路线图)。

**为什么需要它**：上下文窗口提升的是容量，不是注意力。长会话里留下的每一个无关 Token，都在稀释注意力、增加延迟，并让已被否定的方案重新干扰判断。Resido 把当前会话当作在线加权工作集：折叠低信号文本与视觉噪声，把硬约束当作宪法不变量保护，增量演化记忆，并零热路径文件拷贝完成回滚。完整机制、边界与 0.5 之前的演进见[核心架构原理](#核心架构原理)与[技术论文](./docs/paper/resido-attention-budget-context-governance.zh-CN.md)。

## 30 秒演示

[![播放 Resido 0.5.1 的 30 秒演示视频](./docs/assets/resido-0.5.1/resido-0.5.1-demo-cover.png)](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4)

一段 30 秒的本地 DeepSeek Harness 会话录屏（演示数据为虚构的周末出行比选）。一次手动换页后，窗口占用从 83.2K 降到 6.75K，留下 11 条工作记忆（~339 tok）；界面同时显示这次换页的实测真实净省为 −8.26K，尚未回本。[播放 MP4](./docs/assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4) · [三张截图与测量口径](./docs/demo-0.5.1.zh-CN.md)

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

![Resido 真实运行链路、Delta v2 双态回滚与三包开源架构](./docs/paper/figures/fig3-v2-runtime-delta-rollback.zh-CN.svg)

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

## 60 秒接入任意 AI Agent（标准 MCP Server）

通过已发布的 **`@resido/mcp`**，只需 **Node.js ≥ 24**、无需克隆代码，即可将 **Claude Code / Cursor / Codex CLI / Windsurf / Antigravity** 直接接入 Resido 的 Schema v12 单库引擎：

#### Claude Code CLI 一键添加

```bash
claude mcp add resido -- npx -y @resido/mcp --db ~/.resido/resido.db --budget 2500
```

#### Claude Code / Cursor / Antigravity（`mcpServers` JSON）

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

也可以直接将宿主无关内核集成到自研 Node.js Agent：

```bash
npm install @resido/core
```

内置 **8 个工具**（`resido_workset` / `resido_remember` / `resido_recall` / `resido_evolve` / `resido_govern` / `resido_snr_check` / `resido_fold` / `resido_status`）、**3 个资源**（`resido://workset` / `resido://constitution` / `resido://status`）与 **2 个 Prompt 模板**（`resido-handoff` / `resido-distill`），完整参数见 [`packages/mcp/README.zh-CN.md`](./packages/mcp/README.zh-CN.md)。

---

## 在 DeepSeek Harness（DSH）中的用法（支持配合 npm 发布）

Resido 当前作为 **DeepSeek Harness（Cordis）原生插件**开箱即用，提供自动上下文治理、4 视图侧边栏工作台（全局驾驶舱 / 上下文工作台 / 运作时间线 / 策略与模型）以及 7 个纯 SQLite Agent 工具，且支持在插件页一键启停做零风险 A/B 对比。

> **完整安装、配置、开关语义、10 条 HTTP 路由、7 个工具与 npm 发布流程，请看专篇：**  
> 👉 [DSH 使用与 npm 发布中文指南](./docs/dsh-guide.zh-CN.md) | [DSH Usage & npm Guide (EN)](./docs/dsh-guide.md)

### 方式 A：DSH 桌面端 / 网页端一键安装（推荐）

1. 打开 DeepSeek Harness **设置 → 插件（Plugins）→ 添加插件（Add plugin）**；
2. 输入 **`@resido/dsh`** 点击 **安装（Install）** *(或在 **插件市场 → 添加索引源** 中填入 `https://raw.githubusercontent.com/ziyingzhishang/resido/main/dsh-market.json`，即可浏览中文详情页并一键安装)*；
3. 重启 DeepSeek Harness 并在插件页开启 **Resido** 开关（开启写 `plugin_gate=on`，关闭即置 `plugin_gate=off` 零副作用）。

安装后 8 大自动治理机制、4 视图 5 语言工作台与 7 个纯 SQLite `resido_*` Agent 工具全部自动启用，**无需手改 `package.json` 或任何 Preset YAML**。

### 方式 B：DSH CLI 一行命令安装 / 更新

```bash
# 桌面版安装
dsh plugin --profile desktop add @resido/dsh

# 网页版安装
dsh plugin --profile web add @resido/dsh

# 升级到最新版
dsh plugin --profile desktop update @resido/dsh@latest
```

### 方式 C：本地开发形态挂载（`link:`）

如需二次开发，将仓库克隆到独立目录后执行 `pnpm install --offline`，在 `~/.dsh/profiles/desktop/package.json` 中登记 `"@resido/dsh": "link:/absolute/path/to/resido/packages/dsh"` 与 bundle，再执行 `pnpm install --prefer-offline` 并重启 DSH。

详细配置项（`~/.dsh/resido/data/`，自动兼容历史 `~/.dsh/contextledger/data/ledger.db`，支持 `$RESIDO_DATA`）、升级重启规则及一键回滚见 [docs/dsh-guide.zh-CN.md](./docs/dsh-guide.zh-CN.md)。

---

## 实测数据汇总

> **诚实口径声明**：以下全部净节省率均**已扣除 Resido 自身蒸馏消耗的输入与输出 Token**；其中公开基准套件进一步按每步真实最长公共前缀（LCP）仿真 **KV Cache 命中折扣与冷重建写入溢价**，覆盖 DeepSeek-V3、Claude Sonnet 4 与 GPT-4.1 三套公开定价。全部评测脚手架独立位于 [`eval/`](./eval/)，与运行时核心零耦合。

### 核心实测速览（均已扣除蒸馏自身 Token 开销）

| 指标 | 实测结果 | 对照基线 / 口径 |
|---|---:|---|
| **净 Token 节省率**（4 条真实长会话，4,995 步） | **98.4%** | 对比全量上下文（已扣蒸馏开销） |
| **50% 上下文墙撞墙步数** | **-89.2%**（4,938 → 532） | 对比全量上下文 |
| **约束金丝雀存活率（CSR）** | **100.0%** | 对比固定轮次 `cadence=6`（51.2%） |
| **多阶段连续蒸馏 E2E 问答与漂移率**（`deepseek-v4-flash`） | **10/10 · 0.0% DR** | 对比旧全量重写（7/10 · 16.7% DR） |
| **真网 14 题 Prompt 成本与 p50 延迟** | **-76.7% tok · -20.7% p50** | 追平全量精度（通用摘要仅 28.6%） |
| **执行计划连续率（PCR）**（真实 763 步、12 次 `todo` 会话） | **100.0%**（0 次丢失） | 对比 v0.6 基线 19.6%（丢 4 次计划） |
| **1M 窗口换页降幅与低水位误触发**（5 条真实长会话） | **-35.4% 换页 · 0.0% LP-FTR** | 对比 v0.6 基线 17 次低水位误触发 |
| **公开 8 场景精确 KV 计费实测**（`npm run bench:public`） | **-47.9% tok · DS-V3 -19.5% / GPT-4.1 -18.5%** | 回读误杀 `0/4` · `100%` PCR/CSR/Recall@4 · Sonnet-4 比官方墙低 `-7.6%` |
| **LongMemEval 60 题洁净准确率**（`npm run bench:longmem`） | **100.0% · 0/15 陈旧污染 · -97.5% tok** | 对比全量上下文 `75.0%`（15/15 陈旧污染）与滑窗 `0%` |
| **热路径在线开销**（SNR 探针 + 6 判据守门 + Push 召回） | **合计 ~2.5 ms** | 热路径零 LLM 调用 |

---

### 0. 公开零依赖可复现基准（`npm run bench:public` & `npm run bench:longmem`）

无需任何本地私有会话与 API Key，克隆后约 2 秒即可全量复现：

**A. 8 场景工程套件：5 臂精确 KV 计费对照 + 5 项单模块消融**（详细报告：[`public_bench_v0.5.md`](./eval/reports/public_bench_v0.5.md)）：

| 策略臂 / 消融变体 | 净 Prompt Tok (Δ) | KV 命中率 | DeepSeek-V3 费用 | Claude Sonnet 4 费用 | GPT-4.1 费用 | 撞墙步数 | PCR | CSR | Recall@4 | 回读误杀 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `raw-full`（无治理） | 9,753.4k *(base)* | 87.4% | $0.955 | $7.529 | $6.915 | 30 | 100.0% | 100.0% | 100.0% | 0/4 |
| `official-50%-wall` | 8,715.8k *(-10.6%)* | 81.1% | $0.999 *(+4.5%)* | $9.075 *(+20.5%)* | $7.266 *(+5.1%)* | 17 | 100.0% | 62.5% | 20.0% | 0/4 |
| `cadence-6` | 7,704.0k *(-21.0%)* | 82.5% | $0.862 *(-9.8%)* | $7.665 *(+1.8%)* | $6.264 *(-9.4%)* | 21 | 100.0% | 12.5% | 20.0% | 0/4 |
| `resido-v0.6-legacy` | 5,293.0k *(-45.7%)* | 41.0% | $1.078 *(+12.8%)* | $13.230 *(+75.7%)* | $7.941 *(+14.8%)* | 10 | 78.9% | 100.0% | 100.0% | 1/4 |
| **`resido-v0.5`（全量引擎）** | **5,077.2k (-47.9%)** | **65.1%** | **$0.769 (-19.5%)** | **$8.386 (-7.6% vs 官方墙)** | **$5.633 (-18.5%)** | **13** | **100.0%** | **100.0%** | **100.0%** | **0/4** |
| 去 Tier 0.5（消融） | 5,076.4k | 65.1% | — | $8.385 | — | 13 | **78.9%** | 100.0% | 100.0% | 0/4 |
| 去语义水线（退化 FIFO） | 4,489.0k | 51.7% | — | $9.451 | — | 10 | 100.0% | 100.0% | 100.0% | **1/4** |
| 去窗口弹性与 KV 门控 | 5,457.8k | 42.6% | — | **$13.342** | — | 11 | 100.0% | 100.0% | 100.0% | 1/4 |
| 去轮内 Pruner 与图卸载 | 6,583.1k | 73.6% | — | $8.832 | — | 13 | 100.0% | 100.0% | 100.0% | 0/4 |
| 去 FTS5 Push 召回 | 5,077.2k | 65.1% | — | $8.386 | — | 13 | 100.0% | 100.0% | **20.0%** | 0/4 |

**B. LongMemEval 兼容 60 题长程记忆基准**（`--offline-oracle`，知识更新 / 硬约束偏好 / 跨会话综合 / 时序执行态各 15 题；详细报告：[`longmem_bench_v0.5.md`](./eval/reports/longmem_bench_v0.5.md)）：

| 策略臂 | 答案证据召回 | 陈旧事实污染（知识更新 15 题） | 洁净准确率（答案 ∧ 无陈旧） | 均题 Token | 总 Token (Δ) |
|---|---:|---:|---:|---:|---:|
| `full-context`（全量历史） | 100.0% | 100.0% *(15/15)* | 75.0% | 4,825 | 289.5k *(base)* |
| `sliding-window`（近 4 轮） | 0.0% | 0.0% | 0.0% | 1,268 | 76.1k *(-73.7%)* |
| `naive-summary`（通用摘要） | 0.0% | 0.0% | 0.0% | 106 | 6.4k *(-97.8%)* |
| **`resido-v0.5`** | **100.0%** | **0.0% (0/15)** | **100.0%** | **118** | **7.1k (-97.5%)** |

### 1. 五臂真实轨迹回放（4 条生产长会话 · 118 轮 · 4,995 模型步，128k 窗口基线）

原始报告：[`replay_report_2026-12-04T07-12-50.md`](./eval/reports/replay_report_2026-12-04T07-12-50.md)

| 策略臂 | 累计净消耗 Token（含蒸馏开销） | 较全量净省 | 50% 撞墙步数 | 过早折叠 | 约束存活率（CSR） |
|---|---:|---:|---:|---:|---:|
| `raw-full`（无治理） | 13,414,294,306 | 0.0% | 4,938 | 0 | 100.0% |
| `cadence-6`（固定每 6 轮） | 3,978,793,935 | 70.3% | 4,854 | 0 | 51.2% |
| `resido-snr`（仅跨轮 SNR） | 1,462,874,150 | 89.1% | 4,312 | 0 | 100.0% |
| `resido-pruner`（+ 轮内瘦身） | 1,088,723,799 | 91.9% | 4,172 | 0 | 100.0% |
| **`resido-full`（+ 单轮分段换页）** | **220,697,814** | **98.4%** | **532 (-89.2%)** | **0** | **100.0%** |

- **Push 自动召回**：`Recall@4 = 91.7%`（44/48），误触率 `FPR = 0.0%`（0/28）。
- **超长单轮削峰**：最重会话峰值从 `867,733 tok` 压降至 `110,775 tok`（`-87.2%`）。

### 2. 真网四臂 3 阶段连续蒸馏与抗漂移实测（`deepseek-v4-flash`，零预填记忆）

原始报告：[`e2e_drift_eval_2026-12-05T01-28-30.md`](./eval/reports/e2e_drift_eval_2026-12-05T01-28-30.md)

| 策略臂 | 端到端通过率 | Rubric | 累积漂移率 DR | 问答总 Prompt | 蒸馏自身 Token | **扣蒸馏后总净省** | 蒸馏累计耗时 |
|---|---:|---:|---:|---:|---:|---:|---:|
| `raw-full` | 9/10 *(90.0%)* | 90.0% | 0.0% | 90,964 | 0 | 0.0% | 0 ms |
| `official-live-summary`（同模型滚动摘要） | 9/10 *(90.0%)* | 90.0% | 0.0% | 6,344 | 4,676 | 86.1% | 6,729 ms |
| `resido-full-rewrite`（旧全量重写） | 7/10 *(70.0%)* | 87.3% | 16.7% | 7,064 | 7,823 | 81.0% | 15,242 ms |
| **`resido-delta`（增量 Delta 协议）** | **10/10 (100.0%)** | **100.0%** | **0.0%** | **6,820** | **5,749** | **83.8%** | **8,972 ms** |

### 3. 真网 14 题三臂问答与高压护栏消融（`deepseek-v4-flash`，42 次真实调用）

原始报告：[`live_llm_eval_2026-12-04T15-06-59.md`](./eval/reports/live_llm_eval_2026-12-04T15-06-59.md)

| 策略臂 | 自动通过率 | Rubric 均分 | 单题均 Prompt Token | Token 节省 | p50 延迟 |
|---|---:|---:|---:|---:|---:|
| `raw-full` | 12/14 *(85.7%)* | 91.1% | 12,606 | 0.0% | 3,289 ms |
| `official-compaction`（通用摘要） | 4/14 *(28.6%)* | 33.3% | 2,722 | 78.4% | 3,222 ms |
| **`resido`** | **12/14 *(85.7%)*** | **91.1%** | **2,942** | **76.7%** | **2,607 ms (-20.7%)** |

- **Day-0 60×3 KB 工具洪流**：首尾锚定留存开篇硬约束 **3/3（100%）** vs 尾截断 **0/3（0%）**。
- **零人工锁定（`user_locked=0`）+ 140 tok 极紧预算帽**：Tier 0b 自动保护留存 **2/2（100%）** vs 无保护 **0/2（0%）**。
- **多项目工作区隔离（`project_key`）**：同项目继承 **100.0%**，异项目串味 **0.0%**。

---

## 当前已取得的进展

Resido 核心引擎已在 **DeepSeek Harness（DSH）** 真实生产环境中完成 **v0.5.0 / v0.8（Pruner KV 前缀重建门控、Schema v12 实测 `snr_after` 与 3 步回读误杀闭环遥测、跨会话项目记忆冲突提示、动态尾窗、全局 SSOT 设置治理、执行状态 Tier 0.5、语义双档水线瘦身、窗口弹性 SNR + 多模态与零拷贝回滚）** 落地，同时提供面向通用 AI Agent 的**零依赖 Stdio MCP Server + 生命周期钩子与 `inspect` 诊断 CLI（`@resido/mcp`）**，并在 GitHub Actions CI 中通过 **42 套自动化回归套件（`core/smoke_core_*` + `smoke_v44`–`smoke_v80` + `smoke_mcp`）** 与零 PII 公开可复现基准（`npm run bench:public`、`npm run bench:longmem`）验证：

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
| **DSH 双态 5 语言工作台（`@resido/dsh`）** | ✅ 已完成 | 前端拆分为 `src/client/01..08.js` 自动构建 `client.js`（带 SHA-256 `src-manifest`），内置完整 **5 语言国际化（`zh-CN` / `en` / `zh-HK` / `zh-TW` / `ja`，每语种 1,170 键）**，11 条带 CSRF/Origin 守卫的 `/api/resido/v2/*` 路由，Tier 0.5 活跃执行计划只读区、驾驶舱低水位静默/KV 延迟防假告警、Token 化语义瘦身交互模拟器与窗口弹性高阶开关，7 个纯 SQLite Agent 工具（`resido_*`），子代理 Push-First 继承与宿主指令只读镜像。 |
| **公网 npm 三包发布（`@resido/*`）** | ✅ 就绪（`0.5.1`） | `@resido/core`、`@resido/mcp`、`@resido/dsh`（零第三方运行时依赖），CI 内置 **42/42 测试套件**、公开基准 `--assert` 门禁与 `/tmp` 隔离 tarball 安装验证门禁（`npm run pack:verify`）。 |

---

## 本地快速验证

需要 **Node.js ≥ 24.0.0**（使用内置 `node:sqlite`，无需 `npm install` 第三方依赖）：

```bash
git clone https://github.com/ziyingzhishang/resido.git
cd resido
pnpm install --offline

# 1. 全量 JS/MJS 语法检查 + 5 语言 client.js 构建一致性校验 + Markdown 链接校验
npm run check

# 2. 运行全部 42 套回归测试（41 套核心/DSH 套件 + MCP E2E 套件，零外部依赖）
npm test

# 3. 运行公开零 PII 8 场景精确 KV 计费与消融基准 + LongMemEval 60 题长程记忆基准
npm run bench:public
npm run bench:longmem

# 4. 打包全部 3 个 @resido/* tarball 并在隔离 /tmp 目录验证安装与运行
npm run pack:verify

# 5. 零 API 成本跑离线问答 Rubric 保真校验
npm run eval:offline
```

---

## 已知边界与路线图

1. **跨模型家族超长周期盲评**：已完成 `deepseek-v4-flash` 的 3 阶段连续蒸馏与 14 题真网实测，后续将扩展至 Claude / GPT / 开源长上下文模型的 10–30 阶段长任务盲评。
2. **按规模克制演进**：在数百条记忆规模下，Delta v2 + Tier 0 自动保护已实现 `0.0% DR`，重图谱（RWR/Leiden）与后台 LLM 梦验按规模阈值按需开启，避免中小库过度工程化。
3. **单轮冷却与 KV Cache 命中率联合标定**：依托 Schema v9/v10 真实 `usage` 采集持续标定单轮分段换页冷却（默认 90s）与厂商 Prompt Cache 命中率的最佳折中。

---

## 开源协议

[MIT](./LICENSE)
