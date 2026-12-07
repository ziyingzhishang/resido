# Resido 在 DeepSeek Harness（DSH）中的使用与 npm 发布指南

[English](./dsh-guide.md) | **简体中文** · [返回中文 README](../README.zh-CN.md)

本文档说明 **Resido**（`packages/contextledger/`，当前 v2.8 / Schema v10）在 **DeepSeek Harness（DSH）** 中的完整安装、配置、工具与工作台用法，以及如何打包发布至 **npm** 供社区用户直接安装。

---

## 1. 环境前提

- **DeepSeek Harness（DSH）**，运行于 **Node.js ≥ 24**（DSH 内置主运行时已包含 Node 24 及原生 `node:sqlite` WAL + FTS5）。
- **零 Python 运行时、零外部 npm 运行时依赖**（旧版 v1 `cl.py` 已正式退役）。

---

## 2. 在 DeepSeek Harness 中安装

### 方式 A：本地源码挂载（`link:`，当前立即可用）

1. 将仓库克隆到独立目录（不要放进 DSH 工作区 worktree）：
   ```bash
   git clone https://github.com/ziyingzhishang/resido.git ~/Documents/resido
   ```
2. 编辑 `~/.dsh/profiles/desktop/package.json`，添加本地 `link:` 依赖并在 `dsh.bundles` 中登记：
   ```json
   {
     "dependencies": {
       "@local/contextledger": "link:/Users/<你的用户名>/Documents/resido/packages/contextledger"
     },
     "dsh": {
       "profile": {
         "bundles": [
           "@local/contextledger"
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
   *（若全局 `PATH` 未安装 `pnpm`，可直接调用 DSH 内置运行时：`$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node $HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/pnpm.mjs install --prefer-offline`。）*
4. *（可选）* 如需向模型暴露 7 个纯 SQLite Agent 工具，在对应 Agent Preset 的 `cordis.patch.yml` 的 `plugins` 列表中追加：
   ```yaml
   - id: contextledger-core
     name: '@local/contextledger/core'
     config: {}
   ```
5. **重启 DeepSeek Harness**，使宿主进程加载 `index.js`、`core/` 与 `lib/`。
6. 打开 DSH **插件页**，将插件开关拨至**开启**（自动写入 `plugin_gate=on`）。

---

### 方式 B：配合发布至 npm（推荐给社区用户的分发形态）

`packages/contextledger/package.json` 已完全符合 DSH Cordis 插件包规范：

```json
{
  "name": "@resido/dsh",
  "version": "0.2.0",
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./core": "./core/index.js",
    "./icon": "./icon.svg",
    "./client": "./client.js"
  },
  "files": [
    "index.js",
    "core/",
    "lib/",
    "src/",
    "scripts/",
    "client.js",
    "cordis.patch.yml",
    "icon.svg",
    "README.md"
  ],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": ["@deepseek-ai/dsh-client-ui-theme"]
    }
  }
}
```

#### 维护者发布至 npm 清单

1. 修改 `packages/contextledger/package.json`：
   - 将 `"name"` 由 `"@local/contextledger"` 改为目标公开包名（例如 `"@resido/dsh"` 或 `"resido-dsh"`）；
   - 移除 `"private": true`，补充 `"license": "MIT"` 与 `"engines": { "node": ">=24.0.0" }`。
2. 修改 `packages/contextledger/cordis.patch.yml`：
   - 将 `name: '@local/contextledger'` 同步改为你的 npm 包名（例如 `name: '@resido/dsh'`）。
3. 发布前在仓库根目录跑全量校验与 24 套回归测试：
   ```bash
   npm run check
   npm test
   ```
4. 预览打包内容并发布：
   ```bash
   cd packages/contextledger
   npm pack --dry-run
   npm publish --access public
   ```

#### 终端用户从 npm 一键安装到 DSH

发布完成后，任何 DSH 用户无需克隆源码，直接在 `~/.dsh/profiles/desktop/package.json` 引用 npm 包即可：

1. 配置 `~/.dsh/profiles/desktop/package.json`：
   ```json
   {
     "dependencies": {
       "@resido/dsh": "^0.2.0"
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
2. *（可选）* 在 Agent Preset 的 `cordis.patch.yml` 挂载核心工具：
   ```yaml
   - id: resido-core
     name: '@resido/dsh/core'
     config: {}
   ```
3. 在 `~/.dsh/profiles/desktop` 执行 `pnpm install`，重启 DSH 即可生效。

---

## 3. 数据目录、开关与配置文件说明

运行时数据根目录按严格优先级解析（见 `core/paths.js`）：

1. 环境变量 `$CL_DATA`（自定义部署推荐）
2. `<bridgeDir>/.data-root` 指针文件
3. `<bridgeDir>/data`（DSH 默认落点：`~/.dsh/contextledger/data/`）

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

经 `./core` 暴露（受 `plugin_gate` 与 `project_key` 严格隔离）：
- `ledger_status`：查看总闸、Schema v10 单库体积、活跃/锁定/自动保护计数、守门与必保留概况。
- `ledger_report`：单会话工作集常驻 Token、槽位分布、守门/召回真实统计与冷会话概况（只读）。
- `ledger_recall`：按线索执行 FTS5 + 中文子串双通道召回（严格会话/项目隔离，只读）。
- `ledger_live`：读取当前会话确定性渲染工作集。
- `ledger_ingest`：只读预览（默认 `dry-run`）或精选导入（`apply: true`）历史冷会话高价值约束与决策。
- `ledger_workset`：为子代理组装 `[🔒]`/`[🛡️]` 受保护约束与任务相关上下文（按项目隔离）。
- `ledger_result`：将子代理已收敛结论回流至父会话 SQLite 工作记忆（按项目隔离）。

### 10 条本地 HTTP 路由（`/api/contextledger/v2/*`）

所有 `POST` 写路由均内置跨站 CSRF/Origin 守卫（放行内部 IPC、本地环回与 Electron 协议，拒绝外网跨站请求）：
- `GET /v2/sessions` · `GET /v2/workspace` · `GET /v2/source` · `GET /v2/timeline` · `GET /v2/cockpit`
- `POST /v2/memories` · `POST /v2/memories/act` · `POST /v2/memories/undo`
- `POST /v2/actions`（`distill-now` / `apply-memories` / `rollback` / `prune` / `prune-noise` / `adopt-cold`）
- `GET|POST /v2/settings`

---

## 5. 开发、部署与卸载规范

- **前端修改**：只编辑 `packages/contextledger/src/client/01-constants.js` 至 `08-workbench.js`（**禁止直接手改 `client.js`**），修改后运行 `npm run build:client` 重新组装 `client.js` 并更新 SHA-256 `src-manifest`。Web 端刷新页面即生效。
- **宿主侧修改（`index.js` / `core/` / `lib/`）**：修改后**必须重启 DeepSeek Harness**，避免“新 UI 调用旧路由”引发 404/JSON 解析错误。
- **零风险 A/B 停用**：在 DSH 插件页关闭插件开关即可即时将 `plugin_gate` 切为 `off`，所有钩子与工具进入零写入停用态。
- **彻底卸载**：从 `~/.dsh/profiles/desktop/package.json`（及可选 preset `cordis.patch.yml`）移除插件条目，运行 `pnpm install --prefer-offline` 并重启 DSH；`~/.dsh/contextledger/data/` 下的 SQLite 数据默认保留，按需手动清理即可。
