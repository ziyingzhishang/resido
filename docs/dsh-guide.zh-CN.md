# Resido 在 DeepSeek Harness（DSH）中的使用与 npm 发布指南

[English](./dsh-guide.md) | **简体中文** · [返回中文 README](../README.zh-CN.md)

本文档说明 **Resido**（`@resido/dsh` / `packages/dsh/`，当前 v2.8 / Schema v10，支持 5 语言国际化）在 **DeepSeek Harness（DSH）** 中通过 **npm 一键安装**或**本地开发态挂载**的完整用法，以及配置开关、工作台与 7 个 Agent 工具说明。

---

## 1. 环境前提

- **DeepSeek Harness（DSH）**，运行于 **Node.js ≥ 24**（DSH 内置主运行时已包含 Node 24 及原生 `node:sqlite` WAL + FTS5）。
- **零 Python 运行时、零外部 npm 运行时依赖**（旧版 v1 `cl.py` 已正式退役）。

---

## 2. 在 DeepSeek Harness 中安装

### 方式 A：从 npm 一键安装（推荐）

`@resido/dsh` 已公开发布至 npm，内置完整 DSH Cordis 导出（`.`、`./core`、`./client`、`./icon`、5 语言 `./locale/*.json` 与 `./core/locale/*.json`、`dsh.bundle.patch`、`dsh.client`）：

1. 在 `~/.dsh/profiles/desktop/package.json` 添加依赖与 bundle：
   ```json
   {
     "dependencies": {
       "@resido/dsh": "^0.1.0"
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
   *（注：若本机 DSH 的 `pnpm-workspace.yaml` 启用了 `minimumReleaseAge` 新包冷静期，在 `minimumReleaseAgeExclude` 中加入 `'- @resido/core@0.1.0'` 与 `'- @resido/dsh@0.1.0'` 即可立即安装。）*
2. *（可选）* 在 Agent Preset 的 `cordis.patch.yml` 的 `plugins` 中挂载 7 个纯 SQLite Agent 工具：
   ```yaml
   - id: contextledger-core
     name: '@resido/dsh/core'
     config: {}
   ```
3. 在 `~/.dsh/profiles/desktop` 执行 `pnpm install`，**重启 DeepSeek Harness** 即可生效。

---

### 方式 B：本地源码挂载（`link:`，适合二次开发/本地联调）

1. 将仓库克隆到独立目录（不要放进 DSH 工作区 worktree），并在仓库根目录建立工作区软链：
   ```bash
   git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
   cd ~/Documents/resido && pnpm install --offline
   ```
2. 编辑 `~/.dsh/profiles/desktop/package.json`，添加本地 `link:` 依赖并在 `dsh.profile.bundles` 中登记：
   ```json
   {
     "dependencies": {
       "@resido/dsh": "link:/Users/<你的用户名>/Documents/resido/packages/dsh"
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
3. 在 `~/.dsh/profiles/desktop` 中同步依赖：
   ```bash
   cd ~/.dsh/profiles/desktop
   pnpm install --prefer-offline
   ```
   *（若全局 `PATH` 未安装 `pnpm`，可直接调用 DSH 内置运行时：`$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node $HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs install --prefer-offline`。）*
4. *（可选）* 在对应 Agent Preset 的 `cordis.patch.yml` 追加：
   ```yaml
   - id: contextledger-core
     name: '@resido/dsh/core'
     config: {}
   ```
5. **重启 DeepSeek Harness**，在插件页开启 **Resido 留度** 开关（自动写入 `plugin_gate=on`）。

---

## 3. 数据目录、开关与配置文件说明

运行时数据根目录按严格优先级解析（见 `core/paths.js`）：

1. 环境变量 `$RESIDO_DATA`（兼容旧 `$CL_DATA`，自定义部署推荐）
2. `<bridgeDir>/.data-root` 指针文件
3. `<bridgeDir>/data`（若 `<bridgeDir>` 存在）
4. 默认用户数据根：`~/.dsh/resido/data/`（`resido.db`）；若检测到存量 `~/.dsh/contextledger/data/ledger.db` 则自动无损沿用（零迁移、零丢数）

所有配置文件均位于数据根目录下，支持通过侧边栏**策略与模型**页实时修改并即时生效：

| 文件 | 语义 | 默认值 |
|---|---|---|
| `plugin_gate` | 治理总闸（随 DSH 插件页启停自动切换） | `on` |
| `distill_switch` | 自动换页、SNR 触发、Delta v2 蒸馏、空窗预蒸馏与冷会话接管统一开关 | `on` |
| `gate_switch` | 6 判据亚毫秒出站守门模式（`act` / `check` / `off`） | `act` |
| `trigger.json` | SNR 阈值（`0.35`）、`minNoiseTokens`（`5000`）、`coldStartNoiseTokens`（`3500`）、`maxFoldTokens`（`18000`）、`pressureRatioCeiling`（`0.42`）、`preDistillEnabled`、`subTurnEnabled` | 内置默认 |
| `recall.json` | 三通道 Push 自动召回开关、条数与预算帽（`≤500 tok`） | `enabled: true` |
| `pruner.json` | 轮内大工具输出瘦身开关（`keepRecentToolResults=4`、`triggerNoiseTokens=12000`、`thresholdChars=3000`） | `enabled: true` |
| `llm_distill.json` | 蒸馏模型策略（`inherit` 跟随当前会话模型 / `custom` 指定专用模型） | `inherit` |
| `observe.json` + `sessions.json` | 观测范围：`global`（全局观测）或 `allowlist`（按会话白名单 fail-closed） | `global` |

---

## 4. DSH 内置能力一览

### 四视图人机协同工作台

启用插件后，DSH 侧边栏自动出现原生主题对齐的 4 视图工作台：
- **全局驾驶舱（Cockpit）**：聚合 KPI、真实 LLM `usage`（含 `cachedInputTokens`）、KV Cache 感知 ROI（3 步净省与回本步数）、实时 SNR 象限与多粒度时间桶。
- **上下文工作台（Workspace）**：单会话健康条、6 判据守门状态、确定性工作集预览、记忆内联 CRUD（`🔒 人工锁定` / `🛡️ 自动保护解除` / `演进替代` / `演化链 lineage` / `撤销 Undo`）、换页 Diff 与 O(1) 原文溯源。
- **运作时间线（Timeline）**：换页、轮内瘦身、Push 召回（含 `cited` 引用徽章）、守门与人工修订统一时间线，支持同毫秒复合游标分页与**双态一键回滚**（同时原子回滚磁盘日志与 SQLite 记忆态）。
- **策略与冷会话（Settings）**：可视化开关与阈值调节、蒸馏模型策略配置，以及零解压（`~3 ms`）扫描本地未接管 `.jsonl.zstd` 历史冷会话并按需只读精选导入。

### 7 个纯 SQLite Agent 工具

经 `@resido/dsh/core` 暴露（受 `plugin_gate` 与 `project_key` 严格隔离）：
- `resido_status`：查看总闸、Schema v10 单库体积、活跃/锁定/自动保护计数、守门与必保留概况。
- `resido_report`：单会话工作集常驻 Token、槽位分布、守门/召回真实统计与冷会话概况（只读）。
- `resido_recall`：按线索执行 FTS5 + 中文子串双通道召回（严格会话/项目隔离，只读）。
- `resido_live`：读取当前会话确定性渲染工作集。
- `resido_ingest`：只读预览（默认 `dry-run`）或精选导入（`apply: true`）历史冷会话高价值约束与决策。
- `resido_workset`：为子代理组装 `[🔒]`/`[🛡️]` 受保护约束与任务相关上下文（按项目隔离）。
- `resido_result`：将子代理已收敛结论回流至父会话 SQLite 工作记忆（按项目隔离）。

### 10 条本地 HTTP 路由（`/api/resido/v2/*`）

所有路由同步提供向后兼容的 `/api/contextledger/v2/*` 别名。所有 `POST` 写路由均内置跨站 CSRF/Origin 守卫（放行内部 IPC、本地环回与 Electron 协议，拒绝外网跨站请求）：
- `GET /v2/sessions` · `GET /v2/workspace` · `GET /v2/source` · `GET /v2/timeline` · `GET /v2/cockpit`
- `POST /v2/memories` · `POST /v2/memories/act` · `POST /v2/memories/undo`
- `POST /v2/actions`（`distill-now` / `apply-memories` / `rollback` / `prune` / `prune-noise` / `adopt-cold`）
- `GET|POST /v2/settings`

---

## 5. 开发、部署与卸载规范

- **前端修改**：只编辑 `packages/dsh/src/client/01-constants.js` 至 `08-workbench.js`（**禁止直接手改 `client.js`**），修改后运行 `npm run build:client` 重新组装 `client.js` 并更新 SHA-256 `src-manifest`。Web 端刷新页面即生效。
- **宿主侧修改（`index.js` / `core/` / `lib/`）**：修改后**必须重启 DeepSeek Harness**，避免“新 UI 调用旧路由”引发 404/JSON 解析错误。
- **零风险 A/B 停用**：在 DSH 插件页关闭插件开关即可即时将 `plugin_gate` 切为 `off`，所有钩子与工具进入零写入停用态。
- **彻底卸载**：从 `~/.dsh/profiles/desktop/package.json`（及可选 preset `cordis.patch.yml`）移除插件条目，运行 `pnpm install --prefer-offline` 并重启 DSH；`~/.dsh/resido/data/`（或历史 `~/.dsh/contextledger/data/`）下的 SQLite 数据默认保留，按需手动清理即可。
