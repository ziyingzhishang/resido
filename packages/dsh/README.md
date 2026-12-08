# @local/contextledger — ContextLedger v2.8 上下文治理引擎

> **当前生产形态（2026-12，Phase 1–3 完整落地版）**：全链路纯 Node 24 + 原生 `node:sqlite`（**Schema v10**，`WAL + FTS5`）单库运行，v1 `cl.py` 兼容链路已正式退役，在线与全部 7 个 `ledger_*` 工具**零 Python 子进程、零外部 npm 依赖**；前端工作台拆分为 `src/client/01..08.js` 由 `scripts/build-client.mjs` 自动组装为 `client.js`；离线评测脚手架独立于 `contextledger-eval/`。

## 一、核心架构与 8 大自动治理机制

| 模块 | 挂钩位置 | 职责与核心参数 |
|---|---|---|
| **SNR + 三类冷启触发** (`lib/snr.js`) | `session/event` | 零 LLM（`<1ms`）度量可折叠区间信噪比；屏蔽 DSH 内部系统后台任务（`mnemon-run-*` 等）并精确区分冷启首轮与换页保护态；统一接入 `lib/tokens.js` 分语言精准计量 |
| **Delta v2 记忆演化链与增量蒸馏** (`lib/llm_distill.js` / `lib/distill.js`) | `session/event` | 已有 ≥3 条活跃记忆时自动启用 **Delta v2 协议（`keep/drop/replace/add` + `supersedes_id`）**：非人工锁定的旧记忆（含 `auto_protected=1`）可显式替代演进并归档旧项，消除新旧矛盾并存；`snr-coldstart` 与 `sub-turn` 超时放宽至 `35s` 且在 `<70%` 压力下遇 LLM 超时/报错直接跳过（严禁 `sqlite-fallback` 盲折）；异步 `snapshotSessionAsync` 零阻塞主线程 |
| **分语言精准 Token 与 KV Cache 感知 ROI** (`lib/tokens.js` / `lib/store.js`) | 全链路 + `/v2/cockpit` | O(N) 按字符族加权估算（CJK `0.68` / ASCII 字母数字 `0.25` / 代码符号 `0.35` / Emoji 代理对）；流式捕获真实 LLM `usage`（含 `cachedInputTokens`）落库 Schema v9/v10，驾驶舱核算 KV 前缀重建折损、3 步净省与平均回本步数 |
| **可逆换页记忆态快照** (`lib/store.js` / `lib/distill.js`) | 换页前 / `rollback` / `apply-failed` | 每次换页落库前拍摄 SQLite 记忆态快照（`memories_snapshot_json`）；`rollbackCheckpoint` 同步原子回滚磁盘日志与 SQLite 记忆态（保留换页后人工锁定项）；`apply-failed` 自动补偿还原，零表面/台账分裂 |
| **Schema v10 自动保护与项目隔离** (`lib/store.js` / `lib/workset.js` / `lib/mustkeep.js`) | `applyDistilledSlots` / `renderWorkingSet` | 严格按 `project_key` 隔离（`project_key IS NULL` 严禁穿透具体项目）；硬约束首轮自动置 `auto_protected=1`，跨 ≥3 轮晋升 `project` 域；`mustkeep.js` fail-closed 隔离 + 同项目强弱分层 |
| **6 判据亚毫秒守门** (`lib/gate.js`) | `agent/pre-step` | 均耗时 `~1ms`；含判据⑤真实日志尾最新真人轮误折检测、判据① `constitution` 免 delta 误拦、判据⑥按项目隔离免误报 |
| **引用反馈加权 Push 自动召回** (`lib/recall.js`) | `agent/pre-step` + `session/event` | 兼容真实 DSH claimed-batch 契约的三通道召回（`direct` / `focus-augmented` / `tool-discovery`）；自动屏蔽已被活跃新记忆替代的过时旧规则；条目级 `recall_hits` / `recall_cites` 贝叶斯平滑反馈加权；落库与匹配前自动脱敏常见密钥/令牌（`[REDACTED]`） |
| **轮内工具瘦身 + 子代理 Push-First + 宿主指令镜像** (`lib/pruner.js` / `lib/subagent.js` / `lib/host_instructions.js` / `lib/live_sync.js`) | `agent/pre-step` + `session/event` | 轮内大工具输出批量瘦身保 KV Cache；子代理首步继承父精简工作集且不阻断独立召回；宿主指令只读镜像 + 人工修订双通道即时生效 |

## 二、配置文件与开关总览（根目录 `~/.dsh/contextledger/data/`）

| 文件 | 语义 | 默认值 |
|---|---|---|
| `plugin_gate` | 治理总闸（随插件启停自动切换） | `on` |
| `distill_switch` | 自动换页、SNR、预蒸馏与冷会话接管统一开关 | `on` |
| `gate_switch` | 守门模式（`act` / `check` / `off`） | `act` |
| `trigger.json` | SNR 触发、`preDistillEnabled`、`subTurnEnabled`、冷却与阈值 | 见上表 |
| `recall.json` | Push 自动召回开关、条数、预算帽、门槛 | `enabled: true` |
| `pruner.json` | 轮内大工具瘦身开关、保底条数、批量与单条阈值 | `enabled: true` |
| `llm_distill.json` | 蒸馏模型策略（`inherit` 跟随会话 / `custom` 专用模型） | `inherit` |
| `observe.json` + `sessions.json` | 全局观测（`global`）或白名单模式（`allowlist`） | `global` |

## 三、HTTP 路由（10 条精确路径，直读 SQLite + `ctx.sessions` 内存）

所有 `POST` 写路由均内置轻量跨站 CSRF/Origin 守卫（放行内部 IPC、本地环回与 Electron 协议，拒绝外网跨站网页请求）：

- `GET /api/contextledger/v2/sessions`（含活跃会话、历史会话与未接管 `coldSessions`）
- `GET /api/contextledger/v2/workspace`（单会话健康条、6 判据、工作集预览、记忆 CRUD、演化预览 `supersededPreview`、换页 Diff）
- `POST /api/contextledger/v2/memories` / `POST /api/contextledger/v2/memories/act`（含 `unprotect` / `supersede` / `lineage`）/ `POST /api/contextledger/v2/memories/undo`
- `GET /api/contextledger/v2/source`（内存 O(1) 原文溯源）
- `GET /api/contextledger/v2/timeline`（同毫秒复合游标 `beforeTs` + `beforeKeys` 分页）
- `POST /api/contextledger/v2/actions`（`distill-now` / `apply-memories` / `rollback` 含活会话 HTTP 409 与双态记忆回滚 / `prune` / `prune-noise` / `adopt-cold` 含路径围栏 HTTP 403）
- `GET|POST /api/contextledger/v2/settings`（统一配置读写，即时生效）
- `GET /api/contextledger/v2/cockpit`（全局驾驶舱聚合 KPI、真实 usage 与 KV ROI、多粒度时间桶 `granularity`）

## 四、7 个 Agent 工具（纯 Node + SQLite，零 Python）

- `ledger_status`：总闸、Schema v10 单库体积、活跃/锁定/自动保护计数、守门与必保留概况
- `ledger_report`：单会话工作集常驻 token、槽位分布、守门/召回真实汇总与冷会话概况（只读）
- `ledger_recall`：按线索 FTS5 + 中文子串双通道召回（严格会话/项目隔离，只读）
- `ledger_live`：读取当前会话确定性渲染工作集
- `ledger_ingest`：只读预览（默认 `dry-run`）或精选导入（`apply: true`）历史冷会话高价值约束/决策
- `ledger_workset`：为子代理组装 `[🔒]`/`[🛡️]` 受保护约束 + 任务相关上下文（按项目隔离）
- `ledger_result`：将子代理结论回流至父会话 SQLite 工作记忆（按项目隔离）

## 五、前端构建与发布门禁

- 前端源码位于 `src/client/01-constants.js` ~ `08-workbench.js`，**禁止直接手改 `client.js`**；
- 修改前端后运行 `node scripts/build-client.mjs` 重新组装 `client.js`（写入 SHA-256 `src-manifest`）；
- 发布前必跑 `bash packages/contextledger/check.sh`（自动发现全量 `.js`/`.mjs` 语法 + `build-client.mjs --check` 同步校验），以及工作区根目录全量 v2 冒烟套件（`tests/smoke_v44` ~ `tests/smoke_v66`）。

---

## 历史演进记录（v1 / v10–WI-205 归档参考）

**用途**：在 DeepSeek Harness 插件页为 ContextLedger 上下文治理提供**原生开关**——开启=治理生效（agent 获得 ledger_* 工具、总闸 gate=on），关闭=完全停用（工具返回"对照侧"、gate=off），随时切换做真实会话对比。

## 开关语义（两层）

| 层 | 位置 | 语义 |
|---|---|---|
| 插件开关（主开关） | DSH 插件页启用/禁用本插件 | apply→`data/plugin_gate=on`；dispose→`gate=off`（即时） |
| cl.py 总开关 | `python3 cl.py on/off` | 落盘类操作（ingest --apply）的二级闸 |

A/B 对比：插件开关=实验侧/对照侧的唯一真源；`ledger_status` 可随时核实两层状态。

## 工具（preset 内，随插件开关受闸）

- `ledger_status`：两层开关状态 + 数据/审计概况
- `ledger_report`：真实会话治理报告（token 前后、节省率、常驻构成，只读）
- `ledger_recall`：按线索从治理记忆召回（只读）
- `ledger_ingest`：治理回放真实会话（默认 dry-run）

## 安装/卸载

- 安装登记见 profile（`~/.dsh/profiles/desktop/package.json` 的 link 依赖 + bundles）与
  `packages/superagent-mode/cordis.patch.yml` 的 preset 工具行；均已留 `.cl-bak` 备份。
- **一键卸载**：`bash packages/contextledger/rollback-plugin.sh`（恢复备份 + pnpm 同步 + 重启后移除）。

## 安全

写入仅限 `contextledger-bridge/`（gate 与审计）；会话数据只读；禁用即零行为。

## 部署规则（事故教训）

- **client.js**：刷新页面即生效（web 端按 rev 加载）；
- **index.js / core / lib（host 侧）**：**必须重启 DeepSeek Harness 才生效**——否则出现"新 UI 打旧路由"（404 文本引发 JSON 解析错误）。
- 发布前必跑 `./check.sh`（语法）+ host 冒烟（fake ctx 注册路由）。
- **冒烟协议**：任何 smoke/测试必须使用临时 bridgeDir，严禁写生产 state（2026-11-12 事故：负向冒烟写入假会话 id 污染 twin_state，导致"句柄为空"误诊）。

## v10（2026-11-12）真双会话 + 独立模型 + 自动上下文校准

用户裁定设计：底层自动创建两个独立 DSH 会话；两会话可独立选模型（默认完全一致）；输入一次自动转发两会话同时执行；右会话开启自动上下文校准（每轮只读算工作集，随输入注入 + 双侧 token 遥测）。

**官方契约实证（app.asar 源码）**：
- `ctx.agents.create({ meta: { cwd, agentPreset }, agentOptions: { provider, model, reasoningEffort, maxTokens }, signal, setup })` —— **agentPreset 在 meta，不在 agentOptions**；
- `ctx.agents.resume({ resumeSessionId, agentOptions })`；
- 模型枚举：`ctx.llm.listProviders()` / `ctx.llm.listModels(providerId)`（ACP 同款数据源），inject 服务名 `"llm"`（官方 ACP 插件同款声明）；
- 运行时热切换（未接线，备选）：`agent.model.current()/select({provider,model})`，`model/selection` 事件落盘。

**新增路由**：`GET /api/contextledger/twin/models`（模型枚举）；`POST twin/reset` 接受 `{models:{left,right}, calibRight}` 配置体。
**面板**：双模型下拉（🔗同款默认联动）+ 自动校准（右）开关 + 列头模型徽章与"治理前 X → Y tok · 省 Z%"遥测。

**v10 修复的潜伏缺陷**：twin.js 用 `execFileSync` 但只 import `execFile`（运行时 ReferenceError 被 try/catch 吞掉→提交自验证恒 false，冒烟桩注入 commitProbe 掩盖了它）；check.sh 相对路径依赖 cwd + 漏检 lib/twin.js——已改为 cd 自身目录 + 全量登记。

**冒烟**：`node tests/smoke_v10.mjs`（mkdtemp 契约强制桩，17 断言：官方创建形态/模型透传/扇出注入/遥测/假成功拦截/陈旧态自愈/生产态零写入）。

## v10.1/v10.2（2026-11-12 夜）实测连环修复

- **v10.1**（用户实测"投递未提交"）：真根因=空 `agentOptions` 致 turn 报 "has no provider/model"（契约要求显式 provider/model）；修复=默认模型解析链（用户指定 > ifoohoo/mimo-v2.6-pro（主会话基准，request/header.config 实证）> 枚举首个）；ID 门放行 `session-N` 真实形态；cl.py 转写识别 `agent/inbox/spliced`（含 user/message 防双计对账）+ `turn/end` 错误透出 `[turn error]`；探针重试。教训：**UUID_RE 把真实 id 当假 id 会每轮重建会话**。
- **v10.2**（用户实测 "Cannot read properties of undefined (reading 'kind')"）：真根因=**UserMessage 契约残缺**——GUI 真形状 `{role, id, source:{kind:"user",rpcId,clientTimeZone}, content}`，我们只给 `{role,content}`，宿主 375 处裸读 `message.source.kind`（如 `visibleBaselineSource`）→ undefined 崩。修复=pushInput 全形状注入。**教训：契约桩会固化错误契约——桩断言的形状必须随实证同步升级，否则 bug 被合法化**（本次冒烟桩只断言 role+content，掩盖了 3 轮真实崩溃）。
- 取证姿势：会话正本 `turn/end` error 事件 + GUI 消息 `user/message` 事件逐字形状对照（`data keys: content,id,role,source`）。

## v11（2026-11-13）直投分发 + 右会话上下文真刷新（MemGPT 式换页）

用户裁定的设计转向：v10 的"注入工作集再分发"作废——输入必须**原样直投**双会话，两会话除"输入框不独立展示"外**完全一致于独立会话**；自动上下文校准从**消息层注入**移到**上下文治理层写回**：校准结果**直接刷新右会话的上下文本体**（不是遥测）。

**A/B 控制变量**：输入逐字一致、模型一致，唯一自变量 = 右会话的上下文治理 → 对比输出质量与 token，干净验证"注意力治理"命题。

**写回机制（非破坏，原生协议）**——`lib/compact.js` 逐字复刻 DSH 原生 compaction 提交协议（`dsh-compaction-basic/region.ts` 的 `commitCompactionBody`）：
1. `session.append('compaction/start', {compactionId, turn:<当前打开的 turn>})`（折叠锁；**turn 自动推导**——校验器不变量要求严格等于打开中的 turn，无 turn 才为 null，2026-11-19 修复 turn:null 违规）
2. `session.append('compaction/summary', {...summary:工作集, shadowedSeqs, shadowedTokenCount, provider:'contextledger'})`——走 **"unmarked / other summarizer"** 分支（协议显式允许非 LLM 蒸馏器）
3. `session.append('user/message', checkpoint, {surfaceOp:{op:'replace', startSeq, endSeq}, sourceEventSeqs:[...]})`——checkpoint = ContextLedger 工作集，帧与原生折叠逐字同形（`CHECKPOINT_PREAMBLE` + `<compacted-summary>`），`source.kind='compact-checkpoint'`
4. `session.append('compaction/end', {compactionId, turn:<同 start 的 owner>})`（owner 必须与 start 一致，否则校验器抛 "compaction/end changes its owner turn"）

关键依据（app.asar 源码）：SurfaceOp 注释 **"Used by compaction; any surface-replacing producer may use it."**；`compaction/summary` 类型 **"unmarked template, remote, or other summarizer"**。旧历史在表面被 checkpoint 阴影替换，下一轮只携带[工作集+最近 `KEEP_RECENT_TURNS` 回合原文]。

**触发**：`ctx.on('session/event', …)` 监听右会话 `turn/end`（completed/max-tokens）→ **defer（setTimeout 0）** 校准+写回（`session.append` 禁止在事件发布中重入）。

**非破坏 + 一键回滚**：写回前 `snapshotBefore` 备份会话文件 + 记录写回前 seq（`data/twin_snapshots/`）；`/twin/rollback` 恢复快照 + 重建右孪生；关闭开关 `calibRight=false` 停止一切写回。折叠是 append-only（完整 log 保留 shadowed 事件），表面仅是视图。

**安全边界**：`selectShadowSpan` 自选平衡折叠区间（两端 tool-call 配对平衡，不切开工具对；跳过开头 system/developer；checkpoint 不算回合起点）；`session.append` 事务性（契约校验失败=整体抛错、不改 log）；失败补记 `compaction/end{error}` 释放折叠锁，绝不留悬空锁。

**冒烟**：`node tests/smoke_v11.mjs`（31 断言：eventDelta 工具配对 / selectShadowSpan 折叠区间·边界平衡·checkpoint 去重 / checkpoint 帧与 compact-checkpoint 源 / 四事件事务顺序·sourceEventSeqs 覆盖 / 失败释放锁 / 空区间零写入）；`smoke_v10` 契约桩已同步 v11 直投语义（右收原文、零注入、扇出不写 lastCalib）。

**教训**：校准"刷新上下文"的正确落点是**表面折叠**（surfaceOp replace），不是改写用户消息——注入式会污染 A/B 的控制变量（两侧输入不一致），且让实验痕迹进正文。写回须用宿主折叠协议而非裸改 log，才能在会话 UI 里与原生折叠同形（两会话"完全一致"）。

## v11.1（2026-11-13）孪生会话预设对齐普通新会话（补齐能力组合）

用户实测发现：直投分发逻辑正确，但孪生会话**缺工具调用 / skill 等权限**，与全新会话差异大。根因 + 修复：

**根因**：`CreateAgentOptions.meta.agentPreset` **只是会话 header 元数据**（"The header is only a creation fact"，[dsh-headless/index.ts:201](dsh-headless/index.ts:201)），**不装载任何能力**。工具（`ctx.tools.register`）、skill、MCP、权限（`restrict()`）、persona、prompt 全来自 **preset 的 cordis 插件树**，装载动作 = `agentPresets.mount(agentCtx, presetId)`。普通新会话在 `setup` 里做这次 mount（[api-session-controller/agent.ts:261](dsh-api-session-controller/src/agent.ts:261) 的 `composeAgent`）；我们的 `create` **没传 setup** → agent scoped world 空 → 能对话但无能力。

**修复（照抄 composeAgent 配方）**：`makeAgent` 传 `setup: async (agentCtx) => { installModelSelection(agentCtx); await ctx.agentPresets.mount(agentCtx, resolvedId); }` + `meta.agentPreset = resolvedId`。`resolvedId = (await ctx.agentPresets.resolve(preset)).id`（省略→默认 preset = 普通新会话同款组合）。resume 路径（bindAgent/agentOf）同挂 setup 重载组合。`installModelSelection` 经防御式 `import('@deepseek-ai/dsh-agent')` 尽力包含（固定模型下 no-op，不可达则跳过）。

**顺带修 A/B 能力混淆**：v11 之前左右用不同 preset（standard / superagent-mode）→ 能力本就不同，是对比混淆变量。现**两孪生用同一 preset（默认=新会话组合）**，A/B 唯一自变量回归"上下文校准"。`st.preset` 可配，默认缺省=默认组合。

**冒烟**：`smoke_v10` 契约桩升级——create 桩执行 `req.setup` 并断言 `presets.mount` 被调、两孪生 `meta.agentPreset` 同为 `default-preset`、`hasSetup=true`（24 断言）。

**教训**：**能力 ≠ 会话元数据**。`meta.agentPreset` 只记名字，真正的工具/skill/权限是 preset 插件树，必须在 `setup` 里 `mount` 才生效；只 create 不 mount = 一个"空壳会话"。对照官方 `composeAgent` 配方逐字照抄是最快的对齐路径。

## v11.2（2026-11-13）孪生会话创建工作区落位修复（只建一个 + session-not-found）

用户实测：**只创建出一个会话**，且报 `历史加载失败：session "session-6" not found（session/not-found）`。

**根因**（dsh-session `prepare` 源码实证，[dsh-session/src/index.ts:1238](dsh-session/src/index.ts:1238)）：
```js
prepare(id?, options?) {
  if (id === undefined) sessionId = `session-${++this.counter}`  // 缺 sessionId → 计数器 id
  ...
  header = { ...meta?.cwd === undefined ? {} : { cwd: meta.cwd } }  // cwd 只认 meta.cwd
}
```
旧 `makeAgent` 用"猜测级联"（`create+meta`/`create+cwd`/`create+opt.cwd`/`create`），**全缺 `sessionId`**，且**只有 `create+meta` 设 `meta.cwd`**：
1. 缺 `sessionId` → `prepare(undefined)` 铸计数器 id `session-N`（而非 GUI 可加载的 `session-<uuid>`）；
2. 获胜变体（`create`/`create+cwd`）不设 `meta.cwd` → 会话掉进 **`_no-cwd` 工作区**（不在当前工作区注册表）；
3. 失败变体**抛错前已 `prepare`+建会话** → 孤儿会话 + 计数器跳号（`session-4`→`session-6`，5 被孤儿化）；
4. GUI 按当前工作区找 `_no-cwd/session-6` → **`session/not-found`**；面板引用其一只会话 → "只创建出一个"。

**修复（照抄官方 `createMinted`，[api-session-controller/agent.ts:442](dsh-api-session-controller/src/agent.ts:442)）**：
- `makeAgent` 改**单一权威调用**：`ctx.agents.create({ sessionId: 'session-'+uuid, agentOptions, meta:{cwd, agentPreset}, setup }).agent`——**去掉制造孤儿的猜测级联**；`sessionId` 用官方 `createMinted` 同款 `session-${randomUUID()}`，`meta.cwd=CWD` 落正确工作区。
- `makeSetup` **fail-soft**：`presets.mount` 失败**不抛**（契约"A setup throw rolls the scope back…Already committed Session events remain stored"= setup 抛错会留孤儿会话），吞掉并记入 `st.setupWarn` 诊断。
- `ID_RE` 认 **`session-<uuid>`**（官方铸的正式 id）——否则 GUI 可加载的 id 被当假 id，每次重建又孤儿。

**冒烟**：`smoke_v10` 契约桩升级到 v11.2——create 桩强制 `sessionId`（`session-<uuid>`）+ `meta.cwd`（工作区落位）必填，`agent.id===sessionId`（模拟真实 DSH）；新增断言"双会话 id=session-<uuid>（GUI 可加载）"、"create 带 meta.cwd（非 _no-cwd）"、"session-<uuid> 正式 id 保留不重建"（26 断言全绿）；`smoke_v11` 31 断言无回归。

**清理**：`_no-cwd/session-{1,2,3,4,6}` 五个计数器幽灵会话已删（绝对路径核实后 `rm`）；`twin_state.json` 复位 `left/right=null`，下次测试用新引擎建全新双会话。

**教训**：**会话"建成"不等于"落在对的地方"**。DSH `agents.create` 的 cwd **只**从 `meta.cwd` 生效，id 只在显式传 `sessionId` 时才是正式 `session-<uuid>`；缺任一都掉进 `_no-cwd` 计数器兜底。且 `prepare` 先建会话后跑 setup，**级联式重试会在抛错前留下孤儿会话**——创建必须"一次到位"，重试=制造幽灵。

## v11.3（2026-11-13）关闭/销毁入口（销毁对比自建会话，白名单护栏）

用户需求：**为双会话对比工作台增加一个关闭操作的入口，可以销毁对比时新建的会话**。

**前提（源码核实）**：DSH **没有会话硬删除 API**——官方生命周期只有 `AgentHandle.dispose()`（停循环、
`session/disposed` → `api-session/removed`，GUI 移出列表）与 `workspaceRegistry.archiveSession(id,{stopActivity})`
（归档隐藏，可逆）。数据目录 `~/.dsh/sessions/<ws>/<id>/` 的删除需自理——这正是风险点，故护栏先行。

**设计（非破坏承诺①的具体化）**：
1. **创建台账 = 销毁白名单**（`data/twin_created.json`）：`makeAgent` 铸出 `session-<uuid>` 即入账（独立文件，
   与 `twin_state` 互不覆盖；含半途失败遗留，均属"对比创建"可清理）。`teardown` **只销毁台账内 id**，
   外来/用户会话在物理上不可达——销毁器不可能成为"删除任意会话"的口子。
2. **数据目录围栏**（四重，任一不满足=宁可不删）：id 过 `ID_RE`（拒路径分隔符）→ 目录 basename 精确等于
   `id`/`session-<id>`（防穿越）→ 解析后路径必须落在 `~/.dsh/sessions` 内 → 仅台账白名单。
3. **销毁序**：①官方 `dispose` 停活句柄（`disposeCache` 缓存的 `AgentHandle.dispose` 优先，注册表兜底；
   无活句柄=非错误）→ ②删数据目录 → ③台账收敛 + `handleCache/disposeCache` 清理 → ④状态复位
   （=reset 语义）+ `lastTeardown` 逐会话回执留档（停用/删数据/跳过原因，诚实报账）。
4. **回滚兜底**：写回前快照**保留**于 `contextledger-bridge/data/twin_snapshots`（人工可恢复）；
   `keepData=true` 软关闭=只停句柄不删数据（API 级逃生口）。
5. **台账含全部历史孪生会话**：多次"应用并重建"遗留的旧孪生一并清理（它们只有台账这一个归宿）。

**入口**：
- 面板"关闭并销毁（N 会话）"按钮（危险色变体，确认弹窗列出会话清单+免责说明）→ `POST /api/contextledger/twin/teardown`；
- 路由支持 `{keepData:true}` 软关闭；回执逐会话直示（`message` 汇总：停用 X · 销毁 Y · 拒绝 Z · ⚠异常）。

**冒烟**（smoke_v10 34 断言全绿，新增 8 条）：teardown 销毁孪生自建目录 / 官方 dispose 被调用 /
**外来会话目录绝不误删（白名单护栏）** / **台账投毒 id `../../evil` 被 ID_RE 门拒绝** / 状态复位+回执留档 /
重复调用幂等 / keepData 保留数据 / keepData 仍复位状态。smoke_v11 31 断言无回归。

**教训**：**"删除能力"必须先回答"谁不在删除范围内"**。销毁器的正确形态不是"删得干净"，而是
"白名单之外物理不可达"——台账+围栏+ID_RE 三重独立校验，任何一层失守都有下一层兜底；
且删除永远保留可回滚锚点（快照），把用户的"便捷回滚"承诺贯穿到破坏性操作本身。

## v11.4（2026-11-13）销毁入口实测修复（面板清了、真实会话没删）

用户实测：点"关闭并销毁"后面板清了，但真实工作区的孪生会话仍在。

**根因**（回执+台账+目录三方证据）：`lastTeardown.items: []` + `twin_created.json: {ids:[]}` =
**销毁循环零目标**。那对孪生创建于 11:26（**引擎 v11.2 时代——当时还没有创建台账**）；重启后
v11.3 的 `ensureTwins` 见持久化 `left/right` 是合法 id → **早退复用、不创建** → `recordCreated`
从未执行 → 台账为空 → teardown 白名单=∅ 什么都删不了，但状态复位照常跑（"面板清了"）。
**设计缺陷：销毁白名单只覆盖"台账机制上线后、当次进程内创建"的会话；被持久化状态引用的
旧引擎会话对销毁器不可见。** 次要缺陷：零目标时回执"销毁 0"读起来像成功，不告警。

**修复（v11.4）**：
1. **补录自愈**：`ensureTwins` 复用持久化 id 时把它们补登台账（重启后旧孪生自动入白名单）；
2. **双源目标**：teardown 目标 = **台账 ∪ 当前状态 left/right**（状态 id 必为本引擎自建），
   回执逐项标注 `source: ledger|state`；keepData 软关闭把全部有效目标写回台账（防再次失联）；
3. **诚实报账**：零目标显式 `⚠ 无可销毁目标` 告警；数据目录不可达/不存在逐项标 `note`，
   不再静默装成功。

**冒烟**（smoke_v10 37 断言全绿，新增 3 条）：台账丢失仍销毁状态引用会话（双源）/
ensureTwins 复用现存 id 补录台账 / 零目标显式告警。smoke_v11 31 断言无回归。

**现场处置**：遗留孪生对（`session-80c134a1-…`=左、`session-da3df3e0-…`=右）以证据补录进
`twin_created.json`（依据：11:26 同批创建、fanout 首条输入逐字相同、`twin_snapshots` 写回记录
定右），重启后点按钮即按正常路径销毁。**未动** `session-4e1d6642-…`（内容指纹=开发会话，非孪生）。

**教训**：**白名单的覆盖面问题比白名单本身更隐蔽**——"只删我创建的"必须回答"我怎么知道哪些是我创建的"。
台账若只在创建路径登记，重启/版本升级造成的"复用不创建"就会产生**白名单盲区**：销毁器忠实执行
却零命中，且失败被"清空状态"的表面成功掩盖。凡"以登记制做保护"，登记必须在**每次引用时补录**
（复用即登记），并给"零命中"配显式告警——**保护性拒绝与无能为力必须可区分**。

## v11.5（2026-11-13）销毁序修复（数据删了、列表行还在 + session/not-found）

用户实测：点关闭后会话**数据确实销毁了**（点开报 `session/not-found`），但工作区列表行**没消失**。

**根因**（源码三环）：GUI 行可见性 = 会计槽位 × 头索引过滤 × 归档过滤：
1. [entity.ts:102](dsh-workspace/src/entity.ts) `get sessionIds()` = 槽位按**内存头索引**过滤（`candidateMatches`）；
2. 头索引只在**启动时**从持久化扫描建立——热删数据不触发重建 → 行仍在；点开加载 → 持久化无此会话 → `session/not-found`；
3. DSH "行立即消失"的官方机制是 **`archiveSession`**（"hidden from every grouping"，[index.ts:381](dsh-workspace/src/index.ts)）——
   此前 teardown 只删数据没归档。且其存在性检查（`sessionKnown`：活/持久化）要求**数据仍在**，故必须**先归档后删数据**。
   （另证：重启后头索引重建、扫描不再含已删目录 → 残留行自动消失——`sessionIds` getter 过滤掉无头槽位。）

**修复（v11.5）**：teardown 第一序改为 **①归档 `archiveSession(id,{stopActivity:true})`（官方停活+行立即隐藏，
归档集持久跨重启）→ ②dispose 停句柄 → ③删数据 → ④复位+回执**。归档 seam 缺失/失败如实记 `note/error`
不阻销毁（fail-soft）。keepData 软关闭不归档（保留可见可用）。

**冒烟**（smoke_v10 39 断言全绿，新增 2 条）：契约桩与真 DSH 同款存在性检查——**若实现先删数据后归档，
桩抛 WorkspaceUnknownSessionError → 断言失败（锁死顺序）**；"销毁的每一项都已归档" + "归档带 stopActivity:true"。
smoke_v11 31 断言无回归。

**教训**：**"删数据"与"从用户界面消失"是两个正交动作**。列表行由注册表索引/过滤驱动，不是目录扫描；
破坏性清理的正确序列由**存在性检查的方向**决定（归档要先于删除，正如"先停机后断电"）。
UI 层的"消失"必须走 UI 层的官方机制（归档隐藏），文件层的"消失"只解决一半问题。

## v11.6（2026-11-18）事务化焦点换页（宪法段保护 + 焦点栈）

换页（checkpoint 阴影替换旧历史）补两道保险：**该保的 seq 绝不被折叠**、**换错的页一步可回**。

**机制（契约只扩展不改语义，compaction/start-summary-end + surfaceOp 序列与失败事务语义逐字不变）**：

1. **宪法段保护**（`selectShadowSpan(nodes, eventAt, {preserveSeqs})`）：被保护 seq（宪法段）**硬排除出阴影区间**——
   保护区与折叠区间边/角重叠 → 切开（trim）后照常折叠，排除后再收紧一次 tool-call 配对边界；
   保护区把区间切成 ≥2 段（横跨）/ 全覆盖 / 排除后无余量 → **整段跳过**，返回
   `{skipped:true, reason, preservedCount, preservedSeqs}`（reason ∈ `preserve-crosses-shadow` |
   `preserve-covers-shadow` | `no-foldable-after-preserve`）。`preserveSeqs` 缺省时旧语义逐字保持。
2. **checkpoint 携带 focusId**：`source.focusId`（调用方传入，可空=null），`applyContextRefresh` ok 结果增 `compactionId`。
3. **焦点栈**（`createFocalStack(3)`）：每次换页 push 一帧 `{focusId, compactionId, shadowedSeqs, snapshotBak, file, sessionId, ts}`；
   `rollbackFocus()` **一跳回滚**（LIFO）——恢复该次换页前快照（复用 snapshotBefore/rollbackRight 机制），
   成功才出栈、快照缺失=死帧弹出并如实上报、其余失败保留栈帧供重试；栈深上限 3，超限丢最旧帧。栈为引擎生命周期内存态。
4. **宪法段契约解析**：`parseCalibrate` 解析 cl.py calibrate 输出尾部 `# 宪法段 seqs: [1,2,5]` → `constitutionSeqs`；
   **缺行=无保护**并记 `constitutionNote:"no-constitution-line"`（保护拒绝与无能为力可区分）。
5. **焦点遥测**：`st.lastCalib.focus = {focusId, preserveCount, skip, note}`；focusId 由 cue 确定性派生（`focusIdOf`），
   **switch 判定器接线后可直接注入自定义 focusId（留接口）**——本期只做换页保护与焦点栈机械，判定驱动未接线。
   `rollbackFocus` 未挂面板工具面（index.js 非本席）。

**冒烟**：`node tests/smoke_v11.mjs`（**47 断言**：原 31 无破坏 + 新增 16——preserveSeqs 硬排除/横跨 skip/
全覆盖 skip/空保护旧语义保持/checkpoint focusId（含可空）/焦点栈 push·一跳回滚·栈深上限 3·丢最旧/
`# 宪法段 seqs` 契约解析+缺行 note/失败释放锁回归（focusId 路径））；`smoke_v10` 39 断言无回归。

## v11.7（2026-11-18）rollbackFocus 挂面板 + 复诵评测口径入档（W4 零星收尾）

**W4.1 焦点一跳回滚挂面板**：v11.6 遗留"`rollbackFocus` 未挂面板"已闭环——
1. **路由**：`index.js` 新增 `POST /api/contextledger/twin/rollback-focus`（调 `twin.rollbackFocus()` 直回执；
   fail-soft 与其他 twin 路由同款，dispose 链已登记）。
2. **面板**：`client.js` 新增「回滚焦点（一跳）」按钮（**确认弹窗**，沿用"关闭并销毁"交互模式；
   回执直示——成功=一跳恢复换页前快照+右会话待重建；空栈/死帧**如实报错**）。
3. **冒烟**：`smoke_v11` +7 断言（路由存在/POST 方法/回执字段 ok+message|error/空栈如实报错/
   按钮 vnode 渲染/onClick 接线 POST/确认取消零请求）→ **58 断言全绿**。

**W4.2 复诵评测口径入档**：复诵增益评测须 **冷启动**（`reset accesses`，消除访问计数累积对 salience 的影响）
+ **固定种子**（消除随机性扰动）；同一探针集口径做前后对照，排序差异先排随机再谈增益。
口径同步落 `contextledger-demo/contextledger/rules.json` `_comment` 与 events schema 版本注记
（`events.py` 顶部：`v=1` = 信封 + per-type 必填 attrs 两层校验，未知 `cl.*` 类型仅信封校验）。

## B 路（WI-133，2026-11-18）宿主 compaction 接缝：工作集蒸馏推式改写

**接缝契约**：见 contextledger-bridge/compaction_seam.md（app.asar 解包只读实证）。
**选定方案 B（产出后改写）**：`ctx.on('session/event')` 观察官方 checkpoint
（`user/message` + `source.kind='compact-checkpoint'`）落地 → `cl.py checkpoint --session … --json`
（新子命令：workingSet + preserveSeqs + stats）→ `selectShadowSpan(preserveSeqs 宪法段硬排除)`
→ `applyContextRefresh` 用工作集 checkpoint 替换阴影区间（含官方 checkpoint 节点，`provider=contextledger`
走 compaction/summary "other summarizer" 分支）。
**被拒**：A（同 isolate 注册 provider——需改 superagent-mode/cordis.patch.yml，红线禁写；
变体=装饰共享 llm 服务，横穿全部模型调用）；C（另注 checkpoint，双 checkpoint 语义不符）。

**铁律（fail-soft）**：仅 `config.distillCheckpoint`（**插件配置，缺省 OFF=纯官方行为**）
∧ `plugin_gate=on` ∧ 会话命中 `data/sessions.json` 白名单 才生效；否则/任何异常
→ 原样保留官方 compaction-basic 产出。防递归=自产 compactionId 入册 + 会话冷却；
改写 deferred 一个宏任务，绝不夹进官方 4 事件事务。每次生效记 `audit.jsonl`
（session/officialCompactionId/compactionId/前后 token/preservedCount）。
插件页一键停用=即刻回官方；rollback-plugin.sh 语义不变。

**测试**：`smoke_v13` 21 断言（真实 cl.py + 真实历史会话 session-4e1d6642 只读 fixture，
CL_ROOT 隔离写态）：①生效链路（工作集落 checkpoint/宪法 seqs 硬排除/audit 对账）
①b 固定 preserveSeqs 确定性排除 ②开关关原样 ③gate off 回退 ④白名单外回退 ⑤cl.py 异常回退。

**已知异常（上报引擎席）**：fixture 会话工作集=12 个宪法原子共 ~38,683 tok（单原子最大 6K tok），
疑 W2 分段回归（早间快照同会话 scored 149 条/1,975 tok）；宪法段逐字保真不可裁（出站校验 fail-closed），
故该会话 checkpoint 内容偏大。cl.py checkpoint 已加输出侧预算帽（宪法/约束/状态永保，
scored 超预算裁尾，JSON 记 estimatedTokens/droppedLines）。

## WI-139（2026-11-19）混合触发 + 可见性水印

**混合口径（用户裁定）**：压力触发保底（compaction-basic thresholdRatio=0.5 已配）+
**节奏换页**（每 N 轮主动工作集换页，N=data/cadence.json `turns`，缺省 6）；仅白名单会话。
**节奏换页器**：`turn/end` 轮计数（twin.js 同款信号语义）→ 复用 applyContextRefresh 写回
（compaction 协议同构：shadow 计价/preserveSeqs 硬排除/keepRecentTurns=2）；
**防撞车**=官方 compaction/start→end 进行中跳过本轮（audit 记 compaction-in-progress）；
**可回滚**=写回前快照 data/cl_snapshots/<sid>-<ts>.jsonl.zstd（快照失败=零动作）。
**可见性水印**：checkpoint 正文首行 `〔ContextLedger 换页 · 37,736→1,982 tok · ⏱cadence · 14:50 · cl-xxx〕`
（⚙auto/⏱cadence/👆manual 三值标识，B 路改写与节奏换页都带）。

**回滚路径**：①关节奏=写 `data/cadence.json` {"enabled": false}（压力触发照旧）；
②关全部=插件页停用（dispose→官方原样）或 `data/distill_switch=off`；
③数据回滚=把 data/cl_snapshots/ 对应快照拷回会话文件（快照含 latest-<sid>.json 索引）。
**pressure 快照口径**：tokenMeter 不可达时降级 requestHeader.maxTokens → 表面节点 token 估算，
capacityNote 注明不可得原因（不再留 null 裸字段）。

## WI-150 G2（2026-11-23）执行臂 + 节奏断点修复

**节奏换页触发信号**：轮计数锚=真实 user/message 轮起点（turn/end 事件未观测送达订阅面，
仅自证计数）；自证见 distill_status.cadence。
**G2 执行臂**：gate 判定有据 suboptimal（basis=surface）→ 工作集换页重排（🛡gate 水印）；
**防 churn 三护栏**=速率限制（≥5min 且 ≥10 步）/ delta 守卫（工作集变化<5% 不动手）/
2s 硬顶超时放弃。**回滚路径**：`data/gate_switch` 写 "check"（立即只判定不动手）或 "off"
（全旁路零开销）；数据回滚=data/cl_snapshots/ 快照拷回；节奏关= data/cadence.json {"enabled":false}。

## WI-162/163（2026-11-23）作用域分层 + 观测台三合一

**WI-162 记忆作用域分层**：Atom 增 `scope`（global/project/session）+ `session_id` 字段；
摄取自动归类启发式（user 约束/裁定/目标→global、蒸馏结论/LESSON→project、过程原子→session，
绑定 sessionId；老数据读时回退启发式，零迁移）。管理面：`resident scope <id> --value
global|project|session`（进 curation ops 日志，undo/restore 精确回滚，受 memory_write_switch
统一闸）；`resident list --scope` 过滤 + `counts.scopes` 计数。UI 记忆浏览器按域三分组
（全局·宪法段受保护层 / 项目·蒸馏结论 / 会话·过程原子）+ 作用域徽章 + 详情改域按钮。
**WI-163 观测台三合一（Console）**：观测/规则/记忆合并单 panellist 入口
（id=contextledger-console）+ 页签切换；子面板 embedded 模式挂载（标题去重、工具条保留）；
旧 key（contextledger-obs/rules/memory）以无入口别名保留（测试/引用零迁移）。
回滚：`data/uiv2_switch` 写 off → 子面板整组回 V1 旧观感；面板入口合并本身见
`client.js` 注册段（删 console panellist、恢复三入口即回旧结构）。
证据：smoke_v22 41/41 · verify_v22_real 9/9（只读，生产 resident.json 哈希不变自证）。

## WI-185（2026-11-26）插件整体风格统一：单一主题源 cl_theme.py

**问题**：改造前有 4 套互不相干的调色板 —— 经典面板 `dashboard.html` 用军团蓝 `#2e4b7c`
（与 `client.js` 里 7 处散落硬编码同源），`dash.py`/`rules_panel.py` 用靛蓝 `#4F46E5`，
`memory_browser.py` 用 slate+语义色，DSH 侧边面板用天蓝 `#38bdf8`；字号 12/13/14/16px、
圆角 8/10/12px 也各写一套。同插件不同页面看起来像 4 个产品，且全部只支持浅色。
附带发现：`rules_panel.py` 用 `.format` 语法遗留了 `{{`/`}}` 字面量，**规则中心整页 CSS
一直是失效的**（浏览器丢弃全部规则，页面是无样式裸 HTML）。

**做法**：新增 `contextledger-bridge/cl_theme.py` 作为颜色/圆角/间距/字号的**单一事实源**：
- `TOKENS`（light/dark 各 34 个令牌，键集一致）+ 31 个旧变量名别名（`--p/--sv/--o/--on/
  --ov/--blue/--rose…` → `var(--cl-*)`），老 CSS 与行内 style 不改也跟随换肤；
- `base_css()` / `comp_css()`：全插件共用一套组件（`.cl-top` 页头+导航+主题开关、`.cl-card`、
  `.cl-kpi`、`.cl-badge`、`.cl-btn`、`.cl-note`、`.cl-empty`、`.cl-foot`）；
- `topbar()`：统一页头（4 条页链 + 当前页 `aria-current` + 主题开关）；
- `theme_js()`：首屏前置套用 `localStorage.cl-theme`（防闪白）+ `prefers-color-scheme` 跟随。

**接入面**：4 个生成器（`cl.py` 经典面板 / `dash.py` 观测台 / `memory_browser.py` 记忆浏览器 /
`rules_panel.py` 规则中心）全部改为 `cl_theme.styles(PAGE_CSS)`；页面私有 CSS 只允许
`var(--cl-*)`，字面色值归零；SVG（预算曲线、命中率仪表、六因子雷达）也改用 `var()`，
随主题换色。`client.js` 的 `V2C_LIGHT/V2C_DARK` 与 `--cl-*` 变量块对齐同一套值。

**顺带修掉的真 bug**：①规则中心 `{{}}` 字面量（整页 CSS 失效，已清零）；
②六因子雷达 viewBox 320 宽导致长标签被裁（"redundancy 0.10" 只剩 "fancy 0.10"），
画布改 464×312 留边；③观测台预算曲线在"813 轮仅 1 轮上报 budget_tokens"时把 813 个
"无数据"标签铺在 45528px 宽的 viewBox 里、缩进卡片后等于空白 —— 改为稀疏模式（覆盖度
说明 + 有数据轮次横排）。

**契约（smoke_v30，151 断言）**：①`TOKENS` 双主题键集一致且浅/深真的不同；②4 个生成器
产物在主题变量块之外 0 个字面色值；③`client.js` 的 12 个调色板键 × 双主题逐个等于
`cl_theme.TOKENS`（跨语言漂移断言，改色只改 `cl_theme.py` 后同步 `client.js`）；
④每页都有统一页头、4 条页链、`aria-current`、主题开关、无 `{{` 残留。
证据：smoke 22 套全绿（含 v30 151/151）· Python 46/46 · `check.sh` 46 文件全通过 ·
真机 headless Chrome 截图 6 张（`contextledger-bridge/artifacts/theme-2026-11-26/`）。
回滚：单页回退 = 该生成器 `cl_theme.styles(...)` 换回旧 CSS；整体回退 = 恢复
`cl_theme.py` 引入前的 4 个生成器（`/tmp` 备份不作为交付物，git 历史为准）。

## WI-186（2026-11-26）全局观测（去白名单）+ 面板 DSH 原生化（去网页感）

**用户两件事**：①插件应对**全局**生效，不再局限指定几个会话；②面板不是「嵌进来的一张网页」，
而是 **DSH 的一部分**——不能有明显的 head 与内容的界限，风格/交互向宿主靠拢。

### A 全局观测（Python 引擎侧 + 闸门同口径）

- **观测策略两档**（`data/observe.json`，热读，缺失即缺省）：`global`（缺省）/ `allowlist`（旧语义，回滚口径）。
  可调项与缺省：`maxSessions=6`、`activeDays=3`、`maxSessionMB=32`、`minSessionKB=8`、`replanSec=30`。
- **语义**：「全局可观测」= 白名单外一律放行（`matched="global"`）；`sessions.json` 里显式 `off`
  仍是**排除名单**（可逐个关闭），`default` 不再决定可达性。
- **watch 只托管活跃热集**：`watch_plan()` 是**纯计划函数**（可测、不落盘）——只读 `stat` 发现磁盘会话，
  按 `activeDays` 内 mtime 取前 `maxSessions` 个，逐条记 `skipped` 原因（`empty`/`too-small`/`too-large`/`excluded`）。
  主循环每 `replanSec` 重规划，**只对进出场差分动作**；退场会话从 `wl/leds/subs/last_sizes/dirty/last_flush/flushed_sz`
  等状态表一并清理（不泄漏、不重复 flush），入场失败 `audit("watch-add-failed")` fail-soft。
- **闸门同口径**：Python `check_session()` 与 JS `core/tools.js sessionGateCheck()` 同一判定
  （exact → 路径后缀 → global 放行 / allowlist fail-closed），治理工具不再「只有白名单会话能用」。
- **运维命令**：`cl.py observe show [--json]`（当前策略 + 实测计划，只读）/ `cl.py observe set --mode allowlist|global
  [--max-sessions N --active-days N --max-session-mb N --replan-sec N]`（改 observe.json + 审计 `observe-set`）。
- **实测（本机真实数据）**：`observe show` → `mode=global`、`discovered=247`、`cap=6`、计划 5 个活跃会话
  （含试运行会话与大历史会话）、`excluded: session-4e1d6642…`（显式 off 生效）；`audit.jsonl` 有
  `watch-plan trigger=boot mode=global watched=[5]` 与随后的 `ingest-merge` / `gate-check` 连续流水。

### B 面板原生化（`client.js`，观测台 V2 / 规则中心 V2）

① **不自绘页面**：`.v2` 底色 `transparent`（surface 继承宿主）、去掉 `--cl-bg` 底色与 16px 网页内边距；
② **页头 = 发丝分隔的紧凑工具栏**：`.v2-top` 去卡片底/圆角，只留 `1px` 分隔线，大标题降到 14px，
且 `embedded` 时**不再自报插件名**（侧栏已有）；③ **数据分区去边框化**：`.v2-card/.v2-kg/.v2-nav/.v2-mcard`
一律透明底 + 无边框 + 圆角 0，靠发丝线与小标题分区；④ **中性色走宿主令牌** `--dsw-alias-label-*` /
`--dsw-alias-border-l*`（缺省回落 `--cl-*`，独立诊断页同源）；⑤ **开发态文案清零**：删掉两处页脚
「View: 方向 A · … · 回滚：echo off > data/uiv2_switch」，顶栏不再复述「三合一/统一入口」等说明文。

**契约（smoke_v31，53 断言）**：观测策略缺省/落盘/坏值回落、`watch_plan` 纯函数与 skipped 分类、
热集滚动重规划与退场清理、闸门双端同口径、`allowlist` 回滚路径完整；面板侧 `.v2/.v2-top/.v2-card/.v2-kg/.v2-nav/.v2-mcard/.v2-console/.v2-ctop`
逐条断言「无自绘底色/无边框/无圆角/发丝分隔」、宿主令牌 ≥12 处、开发态文案（`View: 方向 A`/`回滚：echo off`/`v2-foot`）零残留，
并守住反作用护栏（独立诊断页 `--cl-*` 令牌与双主题仍在）。
证据：smoke 22 套全绿（v31 53/53）· Python 56/56 · `check.sh` 47 文件自动发现全通过。
回滚：①观测语义回旧 → `cl.py observe set --mode allowlist`（无需改代码）；②面板观感回旧 → `echo off > data/uiv2_switch` 走 V1 面板；
③代码级回退 → git 历史为准。

## WI-187 面板遵循 DSH 插件设计规范（顶部让位 / 返回会话 / 令牌配色）

人眼验收 WI-186 B 段时暴露三条硬伤：①**内容穿透宿主顶部工具栏**（macOS hiddenInset 标题带上
压着红绿灯、侧栏开关、New Session 控件）；②**没有返回主会话的导航**（进了主面板就出不来）；
③**部分字体与背景同色、读不出来**（面板自绘深色板撞上浅色宿主）。

### 规范来源（不是猜的）

| 判据 | 出处 |
|---|---|
| 顶带下沉量 | `ui-layout/README.zh.md`「框架始终在根元素发布 `--dsh-frame-top-clearance`（48px）：主面板中的**入口型页面**（插件管理器等类似页面，非对话）以它做顶部内边距」；`AppFrame.module.css` 定义 + `[data-global-panel]` 兜底 + plugin-manager `.pageHead` 消费范例 |
| 侧栏收起横让 | 同文：`--dsh-frame-leading-clearance` 仅由 `shell.leading` 座发布（框架左边缘起量） |
| 返回会话 | `ui-workspace/src/client/navigation.ts`：回会话即 `ctx.layout.selectPanel(null)`（用户点会话行走的同一条路）；`ctx.layout` 是宿主的中央面板导航服务 |
| 配色 | `ui-layout` `ThemePresenter`：宿主主题令牌写在 `body` 内联样式并打 `data-ds-dark-theme`；中性色令牌 `--dsw-alias-label-primary/secondary/tertiary`、`--dsw-alias-border-l1/l2`、`--dsw-alias-bg-layer-1/2`、状态色 `--dsw-alias-state-*-primary`、品牌色 `--dsw-alias-brand-primary` |
| 页头可拖窗 | `ui-web` base.css：`html[data-platform=darwin] [data-window-drag]{-webkit-app-region:drag}`，且其中的 button/a/input… 自动 `no-drag`（空白可拖、控件可点） |

### 一、顶部让位（`client.js` CSS）

- **滚动容器**（`.v2` / `.clp`）用「**盒子整体下移 + 高度扣减**」：`height: calc(100% - var(--dsh-frame-top-clearance, 0px)); margin-top: var(--dsh-frame-top-clearance, 0px)`。
  > 为什么不用 `padding-top`：padding 属于可滚动内容，一滚就把留白滚走，内容重新钻到顶带底下 —— 「穿透」会原样复发。
- **非滚动容器**（`.tw` / `.v2-console`）用 `padding-top: var(--dsh-frame-top-clearance, 0px)`；页签正文 `.v2-tabbody > .v2` 复位（`margin-top:0; padding-top:10px`）防双倍。
- 变量缺省 `0px` → **浏览器 / Windows 零影响**（不写死 48px）。
- 页头（`.v2-top` / `.v2-ctop` / `.tw-top`）标 `data-window-drag` → 顶带空白可拖窗、按钮保持可点。

### 二、返回主会话（`client.js` 组件 + 注册）

- 插件 `inject: ["slots", "layout"]`；`backToConversation()` 调 `ctx.layout.selectPanel(null)`（拿不到 layout → 返回 `null`，独立 HTML 页不造假导航）。
- 统一 `BackButton`（`‹ 会话`，`.cl-back`）作为页头**首个控件**，五个 main 入口（观测/规则/记忆/双会话 + Console 外壳）全部经注册期 `inject` 面拿到 `clBack`。

### 三、令牌配色（不再自绘）

- 新增 `V2C_HOST`：`V2C` 的每个值在宿主在场时换成宿主 `var()` 字符串（行内 style 接受变量 → 主题切换由宿主实时生效，我们零重渲染）；`hostPalette()` 以 `body` 上是否挂 `--dsw-alias-label-primary` 判定，`hostDark()` 读 `data-ds-dark-theme`。
- `applyPalette()`：宿主在 → 取 `V2C_HOST` 并按宿主深浅返回；宿主不在 → 回落 `V2C_DARK/V2C_LIGHT`（独立页单一事实源 `cl_theme.py` 与 smoke_v30 漂移断言**原样保留**）。
- 观测/规则页此前**从不调用 `applyPalette`**（只有记忆页调）→ 停在观测页时行内样式一直是自绘深色字，这是"部分字体同色"的真因之一；现已同步。
- SVG 的 `fill`/`stroke` 是**呈现属性**、`var()` 在其中不生效 → 21 处配色全部搬进 `style` 对象。
- `.cl-host` 令牌覆盖块注入三张样式表（`.v2` / `.tw` / `.clp` 三条渲染路径一致）；宿主在手时主题三选一换成只读「主题：跟随宿主（DSH 深浅色）」，不给假开关。

### 契约与证据

`tests/smoke_v32.mjs`（36 断言）三组硬断言：①让位（且禁止滚动容器用 padding、禁止写死 48px）；②返回（`inject` 声明、官方调用、5 个入口、无 layout 时不画、点击真能把 `null` 送给 `selectPanel`）；③配色（`V2C_HOST` 三级文字令牌、CSS 变量同源、SVG 无呈现属性残留、`V2C_DARK/LIGHT` 字面值不被动、宿主态 SVG 文字色全是宿主令牌 / 独立页回落十六进制）。
全量回归：smoke 24 套全绿（v32 36/36，v30 主题漂移、v31 原生化均未回归）· Python 56/56 · `check.sh` 48 文件自动发现全过。

**回滚**：三条改动都在 `client.js` 内、无数据/无契约变更 —— 恢复 `client.js` 旧版本即回到修复前观感；单条回滚：删 `.cl-host` 类 = 回到自绘双色，去掉 `BackButton` 挂载 = 去掉返回入口，去掉 `--dsh-frame-top-clearance` 两行 = 回到穿透。

## WI-189 判据③/⑤ 根因修复：守门告警从 99.6% 假阳回到可信

P0 现象：`distill_status.json` 与 `audit.jsonl` 里 **400 次检查 400 次 verdict=suboptimal**（99.6%），
理由清一色 `focus-mismatch:0.06<0.45`。告警失真 → 执行臂（换页重排）无据可依，守门等于废掉。

### 根因（两处结构性错，都不是阈值）

| 判据 | 旧实现 | 错在哪 |
|---|---|---|
| ③焦点一致 | `containment(tf(最近 user 消息), tf(工作集))` | ①**cue 取错文本**：取的是宿主以 user 角色注入的 `<available_skills>` 技能目录（2890 词），人是「批准，先修 P0」——`source.kind` 有 9 类，旧口径只排除 `compact-checkpoint`；②**基准取错面**：只比 2KB 摘要，而真人 cue 由出站全文覆盖（实测 p50 0.76，旧口径 p50 0.067） |
| ⑤最近 N 轮 | `出站真实用户条数 ≥ keep_recent_turns` | 「条数」与「换页后的真实轮数」不是一回事：刚换页时出站只有 0~1 轮真人消息（原文在蒸馏座里是**设计**），被判违反；轮数又是注入条凑出来的 |

### 修法（`lib/gate.js`，三处 + 一处性能护栏）

1. **cue 只认真人**：`isRealUser(e)` 判据从「排除 compact-checkpoint 标记」升级为 `data.source.kind === "user"` 唯一正判据（无 source 的老会话/夹具回退文本标记排除）。
2. **基准换出站全文（去掉 cue 自身）**：`contextBasis()` 新增 `ctxText`；去 cue 是必须的——cue 就在出站里，含它会自我命中、判据恒真。
3. **⑤ 改真轮数**：台账新增 `recentTurns = {sinceLastCheckpoint, keep, texts}`（`cl.py checkpoint --json`）；`sinceLastCheckpoint=0` → 软跳过（`recent:just-paged`，无可检对象）；`>0` → 逐条查最近 keep 轮**原文是否逐字在出站**，真丢才报 `recent-missing`；台账不可读才回退旧口径。
4. **性能护栏（非显然的坑）**：首版用 `tf(出站全文)` 建 2-gram Map，实测 **816KB 出站 = 62ms**，直接击穿 50ms 硬预算 → 每次检查都 `timeout` fail-open（判据全失效）。改为 `coverageByText()`：cue 词元 × 原生 `indexOf` 子串命中，同规模 **0.98ms（60× 快）**，覆盖率语义不变（唯一差异=允许跨词边界命中，方向安全：只少报不误报）；cue 词元按步长抽样上限 200 枚。

### 证据

- `tests/smoke_v33.mjs`（17 断言）：③-1 历史原文覆盖 cue 必须通过 + `readings.focusBasis=context`；③-2 链尾注入技能目录不影响判定（`cueTokens=3` 而非数百）；**反向断言** ③-3 真·话题切换仍报 `focus-mismatch`（防修成恒真）、⑤-2 真丢原文仍报 `recent-missing`；③-4 零词 cue 软跳过；⑤-1 刚换页软跳过（`recent:just-paged`）；⑤-3 原文在场通过（`checked=2 missing=0`）；⑤-4 台账缺失回退旧口径；性能护栏 400 节点≈330KB → 1.7ms < 50ms 且未 timeout。
- 全量回归：`check.sh` 49 文件自动发现全过。
- 判据可审计：`readings` 新增 `focusBasis` / `cueTokens` / `recentSince` / `recentTurns{keep,checked,missing}` —— 判据退化能一眼看出来，不再只有一句 `suboptimal`。

**回滚**：只改 `lib/gate.js` 一个文件、无数据契约变更；恢复旧 `contextBasis`/③/⑤ 判定体即回到修复前（`recentTurns` 字段可留，旧逻辑不读）。

## WI-190 判据⑤冷缓存假阳性：重启/换页首轮必误报的根因收口

WI-189 修完后重启真机验证，第一条记录仍是假阳性：

```
turn=36 step=1 verdict=suboptimal reasons=["recent-short:0<2"]
readings={wsTok:3552, realUserCount:0}       ← 无 mustKeep*/focusBasis 字段 = ck 为 null
```

### 根因（三条叠加，都是"降级路径没有口径"）

1. **台账冷缓存**：`getCk()` 是异步刷新——首检必返回 `null`，刷新在后台。长会话上这个窗口很长：本机 18MB / 1.94M tok 会话，**冷建账实测 > 4 分钟**，热缓存增量 **3.03s**。
2. **⑤ 在没有台账时回退旧口径**（`出站真人条数 ≥ keep`）。刚换页当口出站真人轮本来 0 条（原文在蒸馏座，是设计）→ 首轮 100% 判 `recent-short`。①宪法、⑥未结事项在同样情况下是软跳过，只有 ⑤ 会构罪——**同类情况两套口径**。
3. **执行臂不查判定完整性**：`attemptAct` 只校验 `basis === "surface"`，冷缓存（`ck=null`）的判定照样触发换页重排 → 实盘 **542 次 `no-foldable` 空转**（按下噪声的 verdict 改上下文）。

### 修法（`lib/gate.js`，三处）

1. ⑤ 新增分支：`ck` 不可得 → 软跳过 `recent:no-ledger`（与 ①⑥ 同口径，宁缺勿误报）；台账在但 `recentTurns` 缺失（旧 cl.py）→ 保留旧口径兜底。
2. `runChecks()` 返回 `cacheCold: !ck`；`attemptAct()` 首位新增 `gateSkip("cache-cold")`——**判定不完整就不许动手**。
3. `record()` 把 `skips` 与 `cacheCold` 落进 `lastGateCheck` 与 `audit.jsonl`。旧版这两个字段全丢，故障只能靠猜（本次诊断就是先数"缺哪些 readings 字段"倒推出来的）。

### 证据（真机数据，不是纸面）

- `tests/smoke_v34.mjs`（14 断言）：⑤-5 冷缓存 + 出站 0 真人轮（真机 turn36 原样）→ 现判 `optimal`，`skips=[recent:no-ledger]`；⑤-6 冷缓存 + `attemptAct` → `{applied:false, reason:"cache-cold"}` 且 `repairFn` 零调用；**反向断言** ⑤-7 台账在 + 原文真丢 → 仍报 `recent-missing:1/1`、仍 `suboptimal`（没修成恒真）；⑤-8 旧 cl.py 兜底保留；⑤-9 `skips`/`cacheCold` 可审计。
- `tests/verify_v34_real.mjs`（11 断言）：喂活会话 `cl.py checkpoint` **真实产出**（fullTokens=1.94M、mustKeep 15 条、sinceLastCheckpoint=0）→ 同一份数据修复前 `suboptimal` / 修复后 `optimal`，`mustKeepMissing=0`、`wsTok=2000`（台账真值）、`checkMs=2ms`。
- 全量：26 套 smoke 全绿 · Python 56/56 · `check.sh` 50 文件自动发现全过。

**回滚**：仍只改 `lib/gate.js` 一个文件；删掉 ⑤ 的 `!ck` 分支、`cacheCold` 两处引用即回到 WI-189 行为。

**遗留（下一刀，P1）**：冷建账 4 分钟 → 每次重启后守门有数分钟的"盲窗"（现口径是诚实软跳过，不再误报）。根治要向 `cl.py checkpoint --tail` 快路径走：只读尾部事件算 `mustKeep/recentTurns`，不建全账。

## WI-191 判据②④口径错误：把"别的东西"拿去判台账

WI-190 修完后重启，verdict 仍是 `suboptimal`，但理由换了：

```
turn=23 step=1  reasons=["budget-high:5981>3600","duplicate:10~26"]  cacheCold=True
turn=23 step=1~13 reasons=["duplicate:9~10"]                        cacheCold=False
```

同一个会话 `cl.py checkpoint` 的真值：`residentTokens=1961`，真实预算带 `[1500,3600]`。
两个理由都指向**同一个毛病：拿错了判据基准**（不是阈值松紧）。

### 根因（两处都是类别错误）

1. **② 冷缓存时拿"宿主的换页蒸馏页"判台账预算**。`ck=null` 时走"次选估数" `estimateTokens(basis.wsText)`，
   而换页当口的 `wsText` 正是宿主压缩器产出的那一大段蒸馏页 —— 它的 token 由宿主管辖、
   **不受台账预算带约束**。实测估出 5981 tok 判超标，而台账真实工作集只有 1961 tok。
2. **④ 拿"原始历史"判冗余**。`texts` 是出站 surface 节点，而宿主的 `runtime-context` /
   `skill-catalog` / `compact-checkpoint` **本来就每轮重注入同一段文字**。复算真实尾部 30 节点，
   旧口径命中 3 对，没有一对是"台账把重复内容当有效内容注入"：

   | 位置 | 长度 | cos | 性质 |
   |---|---|---|---|
   | 11~13 | 7050/7053 | 0.999 | 两页 `compact-checkpoint` —— 宿主按设计重注入 |
   | 9~10 | 125/122 | 0.919 | 两段 `bash` stderr —— 工具过程噪声，重叠仅 ~45 tok |
   | 20~23 | 11/11 | 1.000 | `(no output)` —— 空白输出 |

   顺带挖出一处**静默恒假**：`cosineSet()` 只吃 `Set`，本次改传 `Map`（tf 向量）后
   `for (const k of map)` 迭代出的是 `[key,value]` 对，`has()` 永远落空 → cos 恒 0。

### 修法（`lib/gate.js`，四处）

1. `contextBasis()` 返回 `kinds`（逐节点 `source.kind`）+ 新增 `isHostInjected(text, kind)`
   （有 kind 用 kind 正判，老会话回退文本标记，与 `isRealUser` 同口径）。
2. ② `ck` 不可得且是 live 出站 → 软跳过 `budget:no-ledger`（与 ①⑤⑥ 同口径）；夹具回退保留估数兜底。
3. ④ 改为判**真吃预算的重复**：两段各 ≥80 字符 + 重复词元 ≥120 tok + cos ≥0.9；宿主重注入段不计。
   `reason` 带证据：`duplicate:28~29(ov=1609,len=2014/2014)`。
4. `cosineSet()` 同时支持 `Set`/`Map`；新增 `overlapTokens()`（多重集交集）给"浪费了多少"提供绝对值。

### 证据（真实会话数据回放，不是纸面）

- `tests/smoke_v35.mjs`（17 断言）：②-1 冷缓存 + live 出站 → `budget:no-ledger`；②-2 温缓存仍照判带（9000 tok 仍报 high）；②-3 夹具兜底保留；④-1 两页 7k 逐字重注入 → 不判；④-2 真机那对 stderr（125/122 字符）→ 不判；④-3 真·3k 重复 → 仍判（且 `ov=407≥120`，此断言会挂掉旧 `cosineSet`）；④-4 两道地板逐项隔离；④-5 无 kind 老会话回退文本标记。
- `tests/verify_v35_real.mjs`（13 断言）：喂活会话 `cl.py checkpoint` 真实产出（`residentTokens=1961`、`mustKeep 15`）**与该会话出站尾部 30 节点原文**（88127 字符，含 5 个宿主重注入）→ 同一份数据修复前 `suboptimal` / 修复后 `optimal`，`checkMs=10ms`；**反向控制**追加真·重复仍报 `duplicate:28~29(ov=1609,…)`。
- 全量：26 套 smoke 全绿（`smoke_v35` 在列）· `check.sh` 52 文件自动发现全过。

**回滚**：只改 `lib/gate.js` 一个文件。删掉 ② 的 `liveCold` 分支、④ 的注入/地板过滤（恢复 `slice(-30)` 裸余弦）即回到 WI-190 行为。

**口径原则（这三次修的是同一件事）**：判据只能拿"它要判的那个东西"作基准 ——
台账的预算判台账真值、台账的冗余判注入内容；源不可用就软跳过并留痕，绝不拿旁边的量凑数。

## WI-196（2026-11-27）面板可读性 P1：口径三件套 + 死数据降级（1+2 档）

用户的原话是「数值不易读取，需知道每个数值代表什么、怎么来的、面板意义」。体检发现两类问题**性质不同**，
必须分开修，否则会把"显示口径错"当成"数据错"、把"没采集"当成"真的 0"：

### 两类问题的实测证据（真机复算，不是文档推断）

| # | 现象 | 真值 | 性质 |
|---|---|---|---|
| 1 | 记忆面板「驻留 16,601 条 / 1,307,506 tok」 | 有效 **2,595 条 / 196,792 tok**（库内 16,863 含 8,543 墓碑） | **口径错**（虚高 6.7×） |
| 2 | 观测面板「当前驻留 tok = 0」 | 3,105 点里只有 **1** 点带 token 值 | **未采集**（不是真空） |
| 3 | 观测面板预算曲线"从 9,503 砸到 0 并贴底" | 同一份稀疏数据 | 未采集被画成断崖 |
| 4 | 事件时间轴一条糊掉的黑带 | 3,105 轮里 diff 非空 **0** 轮 | 空轮被渲染成点 |
| 5 | 压缩瀑布 | 1,309 条里 **994** 条 before/after 均为 0 | 0→0 无信息 |
| 6 | 触发分布 | tool-result 占 **3,641/3,646（96%）** | 平台噪声淹没治理信号 |
| 7 | 「数据截至」 | 取浏览器 `now()` | 把"我看到的时间"冒充"数据时刻" |

### 修法（1+2 档：改口径文案 + 死数据降级；不改数据、不改采集）

**A. 口径三件套（后端出口 + 前端并列）** —— `cl.py resident list --json` 新增
`counts.matched / counts.effective / counts.matchedTokens / counts.effectiveTokens` + 顶层同样两键 + `generatedAt`：

- **有效**（effective）= 未 `evicted` 且 未 `superseded_by` 且 未 `valid_to` —— 真正在生效的记忆。
- **可浏览**（matched）= 库内全部 − 已删墓碑 —— 列表分页基准，`pageInfo.matched` 与 `counts.matched` 同源。
- **墓碑**（deleted）= 已删但可 restore。
- 不变量（回归硬锁）：`effective ≤ matched ≤ total`、`matchedTokens ≤ residentTokens`。
- 旧后端缺字段时**不显示"有效 0"**，回落旧文案（降级不冒充）。

**B. 死数据降级（只改"怎么画"，不改数据）** —— `client.js`：

- 预算曲线：有效点占比 < 30% → 显式「该维度暂无可画曲线（数据未采集）」；单点卡显「—」不再显 0。
- 事件时间轴：只画 `diff` 非空的轮，并注明「空轮不打点」。
- 压缩瀑布：过滤 before/after 均 0，**显式写出隐藏条数**（不静默吞）。
- 触发分布：`tool-result` 拆为「平台事件」并标注不计入治理触发。
- 冷召回告警：标出「数 `cl.recall.cold`（现 0 条）」——0 是没上报，不是没发生。
- 策展建议：标「扫描覆盖 400 样本 ≠ 全库体检」。
- 类型筛选：动态补齐 `PLATFORM/QUERY/OPEN`（此前 3,053 条原子点不到，暗格）。
- 删除伪节省率「全史 N tok → 驻留 M tok」（分子分母不同源），改为注明不可相除。
- 「数据截至」改取后端 `generatedAt`；规则中心改称「规则快照 · 热加载」（本来就没有时间戳）。
- 「驻留条目」卡标注"只取 live.sessions[0]，不是全库"。

### 证据

- `tests/smoke_v37.mjs`（30 断言）：13 条静态契约 + 3 条负向断言（旧误导写法必须清零）+ 14 条真机不变量
  （实时复算 `resident list` 与 `dash` 真数据）。其中"真机曲线仍稀疏 → 降级分支必须在"是**反向控制**：
  将来数据修好后有人删掉降级分支、再退化时就会立刻红。
- 顺带修两处**断言自身缺陷**（不是产品缺陷，是本轮跑全量暴露的）：
  - `smoke_v30`：把页面内嵌 `application/json` 数据岛当样式扫描，真实原子文本里出现 `#BB3E25` 就假红 →
    改为只扫标记/样式，并补正向自证（样式里的 `#ff0000` 仍必须被抓到），153 断言全绿。
  - `verify_v17/v18_real`：断言旧的「驻留 = 全库总量」文案（正是本单要消灭的误导写法）→
    改为断言新三口径真实数字上屏，且旧写法消失。
- 全量：`check.sh` 55 文件语义通过 · smoke/verify 全绿（详见结单回执）。

**回滚**：前端改动在 `client.js`（面板渲染），后端新增字段是**只读附加**（旧前端忽略新键即回到旧行为）；
不需要数据迁移。删掉前端降级分支即恢复"照旧画点"。

**口径原则（与 WI-189/190/191 同一条线）**：面板上每个数必须能回答"它是什么、从哪来、覆盖多少"。
没采集就写"未采集"，统计口径不同就分列三个数，绝不拿旁边的量凑数、也绝不把 0 当真空。

## WI-204（2026-11-27）观测台 v14：会话级实时观测 + 指标下钻 + 三视图直观化（重设计）

用户三点要求：①会话级——把最新 10 个会话列出来实施观测；②全局指标看板，点击可下钻；
③事件时间线 / 触发分布 / 召回链路不够直观，重设计。设计稿（可点击原型，真数据）：
`../contextledger-observability-v14-design.html`（由 `contextledger-bridge/tools/gen_obs_design.py` 生成，可重跑）。

### 诊断（真机复算，不是观感判断）

| 现状 | 数字 | 后果 |
|---|---|---|
| 面板一次刷新 | `dash --json` **900KB / 1.2s**，每 5s 一次 | 大带宽花在空数据上（3,105 时间点里 0 个带治理 diff、3,105 预算点里 1 个带 token） |
| 会话面 | 8 个有事件账的会话，界面只显示 `live.sessions[0]` **1 个** | 其余 7 个不可见、不可比、不可切 |
| 时间线 | 按 turn 等距画点，**无真实时间轴** | 看不出"哪小时/哪会话"在忙；空轮全画、真事件不突出 |
| 触发分布 | `tool-result` **3,641/3,646 = 99.86%** | 真治理信号 `token-threshold`（5 条）在等宽条里看不见 |
| 召回链路 | 34 query / 147 hit / 34 inject / **0 used（未上报）** | 无漏斗，判断不了"召回有没有被用上" |

三个根因：口径混用（全局聚合与单会话实时态拼一张卡）、没有层级（全局→会话→事件压一屏）、没有下钻（数字不可点）。

### 设计：三层 IA + 三口径数据

- **L1 全局总览**（默认）：健康条 → ① 会话矩阵（最新 ≤10 个会话：状态「实时跟 / 仅快照 / 仅事件账」、
  首问摘要、最近活动、全史 tok、驻留/预算、原子、事件、触发、召回、活跃条）→ ② 8 个指标砖
  （会话/事件/回合/触发/召回/守门/坏行/溢出，砖面数字与抽屉行数同源）→ ③ 三视图
  （真实时间桶堆叠时间线 / 触发分布横条+占比+噪声标记 / query→hit→inject→used 漏斗 + 链路表）。
- **L2 会话观测**：点矩阵任一行 → 面包屑「全局 › 会话」+ 三视图与指标砖切到该会话口径，可「返回全局」。
- **L3 事件明细**：点时间桶 / 触发条 / 漏斗层 / 指标砖 / 链路行 → 右侧抽屉（事件流按 id/type/kind/since/until
  **服务端过滤**，前端不聚合）；Esc 或遮罩关闭。

### 数据层（新，只读）

| 命令 | 用途 | 体积 · 时延（实测） |
|---|---|---|
| `cl.py overview --json [--limit 10]` | 全局总览 + 会话矩阵 + 时间桶 + 触发分布 + 召回漏斗 + gate/cadence | **8.8KB · 97ms** |
| `cl.py session-detail --id <sid> --json [--limit 300]` | 单会话下钻（统计/桶/触发/漏斗/链路/最近事件） | 约 60KB · 按需 |
| `cl.py events [...] --json` | 事件流明细（`--id/--type/--kind/--since/--until/--limit`） | 约 10KB · 按需 |

实现：`contextledger-bridge/obs.py`（新增，只读；sessionId 归一沿用 `panel_contract.md` §1 同一真值函数）。
**口径纪律**（沿 WI-189/190/191/196 同一条线）：`cl.recall.used` 生产 0 条 → 漏斗末级写「未上报」、
绝不显示 0%；`tool-result` 占比 ≥90% 标「噪声」但不隐藏；临时会话（`/tmp/frozen*`）标「临时」；
实时快照（watch）与事件账（events.jsonl）分源标注，不互相冒充。

### 路由层（`index.js`）

- `GET /panel/overview?limit=10`：Python 聚合 + 服务端叠加 `live`（watch 实时态）与 `session_names`
  首问摘要/白名单态；watch 有快照但无事件账的会话**显式**入矩阵（`noEvents:true`，不冒充有事件）。
- `GET /panel/session-detail?id=…`：按需；`id` 拒绝以 `-` 开头（防 argv 注入）。
- `GET /panel/events?...`：参数白名单校验后透传 cl.py。
- 开关 `data/uiv3_switch`（`off/0/false` → 回 V2；缺省开）：`effectiveUiV3Switch`。
- `GET /panel/dashboard` **只追加一个字段** `uiV3`（旧前端忽略即可，形状不破坏）；面板总数 16 条
  （原 13 + overview/session-detail/events）。
- **分发顺序（终版）**：`ObsPanel` 仍是旧面板本体（V2/V1 一行未改），先取既有 dashboard；
  **只有** dashboard 显式回 `uiV3 === true` 才挂 `ObsPanelV3Live`（自轮询 `/panel/overview` ≈9KB/5s）。
  这样：①旧观测台连"多一次请求/多一层组件"都没有；②开关关掉时前端根本不会去碰 overview；
  ③dashboard 每 5s 仍被轮询，但**开着时只回轻量心跳** `{ok, uiV3:true, uiV2}`（不跑 `dash --json`、
  不回 900KB）→ 5s 轮询变成 ≈200B；运行中翻开关，下一拍即回全量旧路径（零重载）。
  于是 v14 开/关两态的稳态流量：开 = overview 14.7KB/5s；关 = 旧 dashboard 900KB/5s（与改动前一致）。

### 渲染层（`client.js`）

`ObsPanelV3` + `PCSS_OB`（`.ob-*`，宿主令牌 `var(--cl-*) / var(--dsw-*)`，不新增自绘配色）：
会话矩阵（可点行、选中态、sparkline）、指标带（8 砖）、三视图、右侧抽屉；宿主嵌入时
`.v2-console .v2-tabbody > .ob` 让出窗口顶带（与 V2 同一条约定，不双倍让位）。
事件文本一律以 React 子节点渲染，**无 `dangerouslySetInnerHTML`**。

### 证据

- `contextledger-bridge/tests/test_obs_overview.py`（19 项）：会话归属唯一真值、时间桶等距不跳空/标签人读、
  触发 kinds 合计与占比、召回漏斗各级、链路配对、事件过滤只裁行不改值、坏行计数、**只读零写入**（mtime 不变）。
- `packages/contextledger/tests/smoke_v38.mjs`（66 项）：A 前端契约（组件/路由/开关/降级文案/负面断言）+
  B 后端不变量（真数据三口径互推：桶合计=事件总数、占比合计=100%、种类下钻=总览计数、会话下钻=矩阵行、
  usedReported 一致性）+ C **真渲染**（假 React + mock fetch：首屏三区块、点行→会话口径→返回全局、
  指标砖→抽屉、时间桶带 since/until、触发条带 kind、漏斗层带 type、Esc/× 关闭、uiV3 关→回旧路径）。
- 设计原型自检：`gen_obs_design.py` 生成的 HTML 在真实 Chrome 里跑 17 项点击自检全绿
  （`?selftest=1`，`--dump-dom` 可断言）。
- 全量：`check.sh` 57 文件语法通过 · Python 156 tests OK（+19 新）· smoke 30 套全绿
  （含 v12 路由计数 16、v32 顶部让位 3 处/返回键 6 处、v14/v16 旧观测台回归）。

**本轮修正（自查发现，非新增功能）**：①初版把分发做成"先探测 overview 判定 → 再渲染"，多一层组件
+ 多一次请求，且旧契约测试（v14/v16）因假 React 的 hook 槽位串味而红；改为 dashboard-first 分发后
旧路径零额外开销。②`smoke_v38` 的假 React 升级为"按组件实例分槽"（真实 React 语义：
`_enter(comp)` / 按出现序定位实例），并修正测试自身把顶层 `Comp({})` 放在 `expand` 之外调用导致
hook 跑在无槽上下文的问题——这是测试夹具缺陷，不是产品缺陷。

**回滚**：`echo off > data/uiv3_switch`（或 config.uiV3=false）即回 V2 观测台，零状态迁移；
V2/V1 代码与 `/panel/dashboard` 路由一行未改。

## WI-205（2026-11-28）面板口径修正：常驻工作集真读数（token↔token）+ 左栏两行分口径

**起因（用户人眼验收 v14 后指出两处「读起来像出故障」的显示缺陷）**：

1. **矩阵拿条数比 token**：会话级矩阵「驻留 / 预算」列显示 `870 / 2,000` 与 `99%`——
   `870` 是**原子条数**，`2,000` 是**token 预算**，分子分母不同量纲，占比因此毫无意义；
   且该行单元格比表头少一格（漏了「源」），整行右移错位。
2. **左栏把两个数并排当一对**：「有效 token 合计 266,622 / 预算 2,000」并列 → 看起来像 133× 严重超支。
   真相是**两个不同层**：266,622 是「库内可召回原子合计（按需取用）」，2,000 是「单轮常驻注入预算」，
   二者本来不该相除。

**改动（只动显示层，治理逻辑零改动）**：

- `lib/live.js`：新增 `readWorksetTokens(bridgeDir)`——按优先级读**真工作集 token 读数**：
  ①守门 `gate-check` 事件里的 `wsTok`（每步都有，最真）；②`audit.jsonl` 尾部 `watch_flush.resident`；
  ③`distill-checkpoint.afterTokens`。只扫 audit 尾部 1MB 有界窗口，缺失即 `null`（fail-soft，绝不猜）。
  `collectLive()` 每会话新增 `worksetTokens` / `worksetSource`（`gate` / `watch_flush` / `checkpoint` / `null`）。
- `client.js` 矩阵：「常驻」列改为 `worksetTokens`（token）；新增独立「原子」列放原条数；
  表头 11 列 ↔ 11 格（错位修复）；无读数显示 `—` 并在 title 里说明「该会话无守门/审计读数」。
- `client.js` 记忆库左栏拆两行：
  `常驻工作集 1,981 tok / 预算 2,000 tok（占预算 99%）· 每轮注入的那份工作集（读数源：守门 wsTok · <会话>）`
  `可召回库 270,465 tok（按需，不占常驻预算）· 被召回时才注入（单次预算 ~300 tok），与上面的常驻预算不互相挤压`
- `index.js`：`/panel/resident` 路由注入 `workset` 字段（来自 `readWorksetTokens`），其余字段形状不变。

**真机渲染实测（真数据 + 假 React，非估算）**：常驻 `1,981 / 2,000 = 99%`（源 `gate`，会话 `20e720f7`）；
可召回库 `270,465 tok`；矩阵行 `session-20e720f7 常驻=1981 预算=2000 占比=99% 原子=17899 源=gate`，
无读数会话（`frozen.v4` 等）显示 `—`。

**证据**：`tests/smoke_v39.mjs`（53 断言）锁住——`readWorksetTokens` 三源优先级与 fail-soft、
矩阵 token↔token 同比且表头/单元格格子数相等、无读数不冒 0、左栏两行文案与层口径、index 路由注入 workset。
全量：`check.sh` 58 文件语法全过 · smoke **31 套全绿**（含 v12 路由计数、v32 让位/返回键、v14/v16 旧面板回归）·
verify 14 套全绿。

**回滚**：`client.js` 矩阵列与左栏文案为纯显示改动，恢复旧文件即回；`lib/live.js` 的
`readWorksetTokens` 缺失时前端自动落到 `—`（不抛错），因此可单独回退任一侧。
