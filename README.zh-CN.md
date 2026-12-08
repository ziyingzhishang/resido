<div align="center">

# Resido

**面向长会话 AI Agent 的注意力预算上下文治理引擎**

[![CI](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml/badge.svg)](https://github.com/ziyingzhishang/resido/actions/workflows/ci.yml)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文** · [MCP Server（`@resido/mcp`）](./packages/mcp/README.md) · [DSH 使用与 npm 发布指南](./docs/dsh-guide.zh-CN.md) · [技术论文](./docs/paper/ContextLedger_论文.md)

</div>

> **上下文窗口不是存储容量，而是稀缺的注意力预算。**  
> 留在提示词里的每一个无关 Token，都在持续支付注意力稀释、推理延迟与过时方案干扰的隐性税。**Resido**（原 **ContextLedger**）将长会话上下文视为**在线加权工作集**：在撞上硬压缩墙之前按信噪比主动折叠噪声，以不可变“宪法不变量”守护硬约束，通过 Delta v2 增量演化协议实现零累积漂移，并在需要时按线索将归档证据自动换入——全链路纯 **Node.js 24 + 原生 `node:sqlite`（Schema v10，WAL + FTS5）**，**零 Python 子进程、零外部 npm 运行时依赖**。

---

### 核心实测速览（均已扣除蒸馏自身 Token 开销）

| 指标 | 实测结果 | 对照基线 / 口径 |
|---|---:|---|
| **净 Token 节省率**（4 条真实长会话，4,995 步） | **98.4%** | 对比全量上下文（已扣蒸馏开销） |
| **50% 上下文墙撞墙步数** | **-89.2%**（4,938 → 532） | 对比全量上下文 |
| **约束金丝雀存活率（CSR）** | **100.0%** | 对比固定轮次 `cadence=6`（51.2%） |
| **多阶段连续蒸馏 E2E 问答与漂移率**（`deepseek-v4-flash`） | **10/10 · 0.0% DR** | 对比旧全量重写（7/10 · 16.7% DR） |
| **真网 14 题 Prompt 成本与 p50 延迟** | **-76.7% tok · -20.7% p50** | 追平全量精度（通用摘要仅 28.6%） |
| **热路径在线开销**（SNR 探针 + 6 判据守门 + Push 召回） | **合计 ~2.5 ms** | 热路径零 LLM 调用 |

---

## 当前已取得的进展

Resido 核心引擎已在 **DeepSeek Harness（DSH）** 真实生产环境中完成 **v2.8（Phase 1–3 完整加固版）** 落地，现已补齐面向通用 AI Agent 的**零依赖 Stdio MCP Server（`@resido/mcp`）**，并在 GitHub Actions CI 中通过 **25 套自动化回归套件（`smoke_v44`–`smoke_v66` + `smoke_mcp`）** 与独立真机轨迹/真网 LLM 评测验证：

| 模块 | 当前状态 | 已落地并验证的能力 |
|---|---|---|
| **单库原生存储底座** | ✅ 已完成 | 纯 Node 24 + 内置 `node:sqlite`（**Schema v10**，`WAL + FTS5` + 自动 WAL TRUNCATE）。旧版 v1 Python（`cl.py`）已正式退役，运行时零外部 npm 依赖。 |
| **可折叠区间 SNR 与冷启触发** | ✅ 已完成 | 零 LLM（`0.35 ms`）无状态三臂触发器（`snr-degraded` / `snr-coldstart` / `capacity-ceiling`）、三类冷启分层治理、轮内大工具瘦身、超长单轮分段换页与助手空窗后台预蒸馏。 |
| **Delta v2 记忆演化链** | ✅ 已完成 | 增量差分协议（`M1..Mn`：`keep / drop / replace / add` + `supersedes_id`）；非人工锁定旧记忆（含 `auto_protected=1`）支持显式演进归档，消除新旧矛盾并存；`<70%` 压力下 LLM 超时安全跳过（严禁盲折）。 |
| **分语言 Token 计量与 KV ROI** | ✅ 已完成 | O(N) 按字符族加权估算（`lib/tokens.js`：CJK `0.68` / ASCII `0.25` / 代码 `0.35` / Emoji 代理对）+ 捕获真实 LLM `usage`（含 `cachedInputTokens`）落库 Schema v9/v10，驾驶舱直接核算 KV 前缀重建折损、3 步净省与回本步数。 |
| **宪法不变量与亚毫秒守门** | ✅ 已完成 | Tier 0a（`user_locked` 不可覆盖）+ Tier 0b 零干预 `auto_protected` + 跨 ≥3 轮自动晋升 `scope='project'` 并严格绑定 `project_key`（异项目串味率 **0.0%**）；6 判据出站守门均值 **~1 ms**。 |
| **双态可逆回滚** | ✅ 已完成 | 换页前同步拍摄 SQLite 记忆态快照（`memories_snapshot_json`）与异步 APFS `clonefile` COW 会话快照；一键回滚原子还原磁盘日志与记忆态（保留换页后人工锁定项），`apply-failed` 自动补偿。 |
| **引用反馈加权三通道 Push 召回** | ✅ 已完成 | 零 LLM（`1–2 ms`）FTS5 + CJK 2-gram + 语义 `tags` 检索（`direct` / `focus-augmented` / `tool-discovery`），兼容 DSH claimed-batch 契约，自动屏蔽已被替代旧规，引入 `recall_hits`/`recall_cites` 贝叶斯平滑反馈加权与落库前密钥自动脱敏（`[REDACTED]`）。 |
| **通用 MCP Server（`@resido/mcp`）** | ✅ 已完成 | 零外部依赖 JSON-RPC 2.0 Stdio MCP Server（依赖 `@resido/core`，兼容 `2024-11-05` & `2025-03-26`，同时支持 NDJSON 与 `Content-Length`），暴露 **8 个 `resido_*` 工具、3 个 `resido://` 资源与 2 个 Prompt 模板**，60 秒接入 Claude Code / Cursor / Codex CLI / Antigravity（`28/28` E2E 断言全绿）。 |
| **DSH 四视图 5 语言工作台（`@resido/dsh`）** | ✅ 已完成 | 前端拆分为 `src/client/01..08.js` 自动构建 `client.js`（带 SHA-256 `src-manifest`），内置完整 **5 语言国际化（`zh-CN` / `en` / `zh-HK` / `zh-TW` / `ja`）**，10 条带 CSRF/Origin 守卫的 `/v2/*` 路由，7 个纯 SQLite Agent 工具（`ledger_*`），子代理 Push-First 继承与宿主指令只读镜像。 |
| **3 包 Monorepo 与隔离打包门禁** | ✅ 已完成 | 拆分为独立可发布的 `@resido/core` + `@resido/mcp` + `@resido/dsh`（零第三方运行时依赖），通过 `/tmp` 隔离 `.tgz` 安装与真实运行校验（`npm run pack:verify`），随时可推送至 npm。 |

---

## 为什么需要 Resido？

窗口扩大提升的是**容量**，不是**注意力**。真实工程会话里，用户一句指令就能触发 20–60 步工具调用，把整份源码、构建堆栈和重复宿主系统注入堆进上下文。留在窗口里会引发“lost in the middle”与废弃方案干扰；靠通用阈值摘要一刀切压缩，又会静默吃掉硬约束与关键参数。

| 维度 | 全量上下文 | 阈值滚动摘要 | 固定轮次换页 | 通用记忆 / RAG | **Resido** |
|---|---|---|---|---|---|
| **触发信号** | 不触发 | 字节/窗口墙（被动） | 固定每 N 轮 | 手动 / 逐轮 | **可折叠区间 SNR + 三类冷启治理** |
| **硬约束保护** | 淹没在噪声中 | 极易被摘要吞掉 | 跨轮持续侵蚀 | 与普通 Top-K 竞争 | **宪法不变量（Tier 0 + 亚毫秒出站守门）** |
| **多阶段漂移** | 无 | 高（摘要的摘要） | 中–高 | 过时无界 | **0.0% DR（Delta v2 `M1..Mn` + `supersedes_id`）** |
| **溯源与回滚** | 原始全文 | 丢失 | 弱/无 | 仅切块级 | **O(1) `seq` 指针 + 双态 COW 一键回滚** |
| **热路径开销** | 线性膨胀 | 撞墙时剧烈抖动 | 周期卡顿 | Embedding + 向量库 | **`<3 ms` 纯 Node + SQLite WAL/FTS5** |

---

## 核心架构原理

### 1. 第一性原理：注意力预算

Resido 将会话上下文治理形式化为**带有损压缩与无损指针的在线加权可变大小分页问题**：

- **每个 Token 都要付租金**：已消费的过程性载荷（大工具日志、失败尝试、被推翻方案）不应继续占据常驻窗口。
- **过程可弃，结论必留，指针代全文**：换页前先蒸馏为类型化语义槽（`GOAL` / `CONSTRAINT` / `DECISION` / `FACT` / `LESSON` / `OPEN`），原文沉淀到归档层并保留 O(1) `seq` 指针。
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

通过 **`@resido/mcp`**（`packages/mcp/`），只需 **Node.js ≥ 24**、无需 `npm install`，即可将 **Claude Code / Cursor / Codex CLI / Windsurf / Antigravity** 直接接入 Resido 的 Schema v10 单库引擎：

```bash
git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
```

在 MCP 客户端配置中添加（或直接执行 `claude mcp add resido -- node ~/Documents/resido/packages/mcp/bin/resido-mcp.mjs --db ~/.resido/resido.db`）：

```json
{
  "mcpServers": {
    "resido": {
      "command": "node",
      "args": [
        "/absolute/path/to/resido/packages/mcp/bin/resido-mcp.mjs",
        "--db", "~/.resido/resido.db",
        "--budget", "2500"
      ]
    }
  }
}
```

内置 **8 个工具**（`resido_workset` / `resido_remember` / `resido_recall` / `resido_evolve` / `resido_govern` / `resido_snr_check` / `resido_fold` / `resido_status`）、**3 个资源**（`resido://workset` / `resido://constitution` / `resido://status`）与 **2 个 Prompt 模板**（`resido-handoff` / `resido-distill`），完整参数见 [`packages/mcp/README.md`](./packages/mcp/README.md)。

---

## 在 DeepSeek Harness（DSH）中的用法（支持配合 npm 发布）

Resido 当前作为 **DeepSeek Harness（Cordis）原生插件**开箱即用，提供自动上下文治理、4 视图侧边栏工作台（全局驾驶舱 / 上下文工作台 / 运作时间线 / 策略与模型）以及 7 个纯 SQLite Agent 工具，且支持在插件页一键启停做零风险 A/B 对比。

> **完整安装、配置、开关语义、10 条 HTTP 路由、7 个工具与 npm 发布流程，请看专篇：**  
> 👉 [DSH 使用与 npm 发布中文指南](./docs/dsh-guide.zh-CN.md) | [DSH Usage & npm Guide (EN)](./docs/dsh-guide.md)

### 方式 A：当前直接从本地克隆挂载（`link:`）

1. 将本仓库克隆到独立目录（勿混入 DSH 工作区 worktree）：
   ```bash
   git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
   ```
2. 在 `~/.dsh/profiles/desktop/package.json` 中登记插件依赖与 bundle：
   ```json
   {
     "dependencies": {
       "@resido/dsh": "link:/absolute/path/to/resido/packages/dsh"
     },
     "dsh": {
       "profile": {
         "bundles": [
           "@resido/dsh"
         ]
       }
     }
   }
   ```
3. 先在 `~/Documents/resido` 执行 `pnpm install --offline` 建立工作区软链，再在 `~/.dsh/profiles/desktop` 同步依赖并**重启 DeepSeek Harness**：
   ```bash
   cd ~/.dsh/profiles/desktop && pnpm install --prefer-offline
   ```
4. *（可选）* 在你的 Agent Preset 的 `cordis.patch.yml` 中挂载 7 个工具（`ledger_status` / `ledger_report` / `ledger_recall` / `ledger_live` / `ledger_ingest` / `ledger_workset` / `ledger_result`）：
   ```yaml
   - id: contextledger-core
     name: '@resido/dsh/core'
     config: {}
   ```
5. 打开 DSH **插件页**开启开关即可生效（开启写 `plugin_gate=on`，关闭即置 `plugin_gate=off` 零副作用）。

### 方式 B：发布至 npm 后在 DSH 中一键安装

`packages/contextledger/package.json` 已完整声明 DSH Cordis 所需导出（`.`、`./core`、`./client`、`./icon` 以及 `dsh.bundle.patch` / `dsh.client`）。发布至 npm（如 `@resido/dsh`）只需两步：

1. 将 `packages/contextledger/package.json` 的 `name` 改为 `@resido/dsh`、移除 `"private": true`，同步更新 `cordis.patch.yml` 中的包名后发布：
   ```bash
   cd packages/contextledger && npm publish --access public
   ```
2. 其他 DSH 用户无需克隆源码，直接在 `~/.dsh/profiles/desktop/package.json` 声明 npm 依赖即可：
   ```json
   {
     "dependencies": {
       "@resido/dsh": "^0.2.0"
     },
     "dsh": {
       "profile": {
         "bundles": ["@resido/dsh"]
       }
     }
   }
   ```

详细配置项（`~/.dsh/contextledger/data/` 与 `$CL_DATA`）、升级重启规则及一键回滚见 [docs/dsh-guide.zh-CN.md](./docs/dsh-guide.zh-CN.md)。

---

## 实测数据汇总

> **诚实口径声明**：以下全部净节省率均**已扣除 Resido 自身蒸馏消耗的输入与输出 Token**。全部评测脚手架独立位于 [`contextledger-eval/`](./contextledger-eval/)，与运行时核心零耦合。

### 1. 五臂真实轨迹回放（4 条生产长会话 · 118 轮 · 4,995 模型步，128k 窗口基线）

原始报告：[`replay_report_2026-12-04T07-12-50.md`](./contextledger-eval/reports/replay_report_2026-12-04T07-12-50.md)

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

原始报告：[`e2e_drift_eval_2026-12-05T01-28-30.md`](./contextledger-eval/reports/e2e_drift_eval_2026-12-05T01-28-30.md)

| 策略臂 | 端到端通过率 | Rubric | 累积漂移率 DR | 问答总 Prompt | 蒸馏自身 Token | **扣蒸馏后总净省** | 蒸馏累计耗时 |
|---|---:|---:|---:|---:|---:|---:|---:|
| `raw-full` | 9/10 *(90.0%)* | 90.0% | 0.0% | 90,964 | 0 | 0.0% | 0 ms |
| `official-live-summary`（同模型滚动摘要） | 9/10 *(90.0%)* | 90.0% | 0.0% | 6,344 | 4,676 | 86.1% | 6,729 ms |
| `resido-full-rewrite`（旧全量重写） | 7/10 *(70.0%)* | 87.3% | 16.7% | 7,064 | 7,823 | 81.0% | 15,242 ms |
| **`resido-delta`（增量 Delta 协议）** | **10/10 (100.0%)** | **100.0%** | **0.0%** | **6,820** | **5,749** | **83.8%** | **8,972 ms** |

### 3. 真网 14 题三臂问答与高压护栏消融（`deepseek-v4-flash`，42 次真实调用）

原始报告：[`live_llm_eval_2026-12-04T15-06-59.md`](./contextledger-eval/reports/live_llm_eval_2026-12-04T15-06-59.md)

| 策略臂 | 自动通过率 | Rubric 均分 | 单题均 Prompt Token | Token 节省 | p50 延迟 |
|---|---:|---:|---:|---:|---:|
| `raw-full` | 12/14 *(85.7%)* | 91.1% | 12,606 | 0.0% | 3,289 ms |
| `official-compaction`（通用摘要） | 4/14 *(28.6%)* | 33.3% | 2,722 | 78.4% | 3,222 ms |
| **`resido`** | **12/14 *(85.7%)*** | **91.1%** | **2,942** | **76.7%** | **2,607 ms (-20.7%)** |

- **Day-0 60×3 KB 工具洪流**：首尾锚定留存开篇硬约束 **3/3（100%）** vs 尾截断 **0/3（0%）**。
- **零人工锁定（`user_locked=0`）+ 140 tok 极紧预算帽**：Tier 0b 自动保护留存 **2/2（100%）** vs 无保护 **0/2（0%）**。
- **多项目工作区隔离（`project_key`）**：同项目继承 **100.0%**，异项目串味 **0.0%**。

---

## 本地快速验证

需要 **Node.js ≥ 24.0.0**（使用内置 `node:sqlite`，无需 `npm install` 第三方依赖）：

```bash
git clone https://github.com/ziyingzhishang/resido.git
cd resido
pnpm install --offline

# 1. 全量 76 个 JS/MJS 语法检查 + 5 语言 client.js 构建一致性校验
npm run check

# 2. 运行全部 25 套回归测试（24 套核心/DSH 套件 + MCP E2E 套件，零外部依赖）
npm test

# 3. 打包全部 3 个 @resido/* tarball 并在隔离 /tmp 目录验证安装与运行
npm run pack:verify

# 4. 零 API 成本跑离线问答 Rubric 保真校验
npm run eval:offline
```

---

## 已知边界与路线图

1. **v0.2 模块化 npm 发布**：v0.1 保留 `packages/contextledger/` 目录结构以确保现有 DSH 挂载与 24 套回归开箱全绿；下一阶段将抽离 `@resido/core`（通用引擎内核）、`@resido/mcp`（适配 Claude Code / Codex / Cursor 等任意 MCP 客户端）与 `@resido/dsh`（DSH 适配器）并发布至 npm。
2. **跨模型家族超长周期盲评**：已完成 `deepseek-v4-flash` 的 3 阶段连续蒸馏与 14 题真网实测，后续将扩展至 Claude / GPT / 开源长上下文模型的 10–30 阶段长任务盲评。
3. **按规模克制演进**：在数百条记忆规模下，Delta v2 + Tier 0 自动保护已实现 `0.0% DR`，重图谱（RWR/Leiden）与后台 LLM 梦验按规模阈值按需开启，避免中小库过度工程化。
4. **单轮冷却与 KV Cache 命中率联合标定**：依托 Schema v9/v10 真实 `usage` 采集持续标定单轮分段换页冷却（默认 90s）与厂商 Prompt Cache 命中率的最佳折中。

---

## 开源协议

[MIT](./LICENSE)
