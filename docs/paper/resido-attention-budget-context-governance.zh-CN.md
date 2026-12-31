[English](./resido-attention-budget-context-governance.en.md) | **简体中文** · [返回中文 README](../../README.zh-CN.md) · [架构导读](../architecture.zh-CN.md)

# Resido：注意力预算视角下的长会话上下文治理架构与核心算法

**Resido: Attention-Budget-Aware Session Context Governance — Architecture and Core Algorithms**  
*(原名 **ContextLedger** · 已实现生产版本：**v0.8 / Resido v0.5.0** · 含 4 幅高分辨率矢量 SVG 架构与实测图)*

---

**摘要**：大语言模型智能体在长会话中面临"上下文膨胀"困境：随对话推进，大量已失去决策价值的过程性信息（工具输出、高清过程截图、失败尝试、被推翻的方案）持续占据上下文窗口。本文提出"注意力预算"视角——上下文窗口的本质是稀缺的注意力预算而非存储容量，问题的核心不是"装不下"，而是无用信息稀释注意力、污染推理。据此，本文设计了长会话上下文治理引擎 **Resido**（原名 **ContextLedger**，最初作为 DeepSeek Harness 原生插件孵化，现演进为跨宿主三包开源架构 `@resido/core` + `@resido/mcp` + `@resido/dsh`）：在会话进行中实时对上下文做"注意力会计"，将信息蒸馏为精准的常驻工作集（Resident Working Set），其余内容以带溯源指针的形式分层存储；需要时按线索多路召回，并以受控方式刷新常驻上下文。论文给出问题的在线形式化（带压缩的加权可变大小分页），提出七个核心算法：增量分段与语义类型标注、显著性评分（含来源可信度与遗忘—复诵动力学）、预算换页、增量巩固与冲突消解（含"梦验"校验）、四层存储与溯源协议、线索有序召回、效用反馈在线学习；并给出复杂度分析、漂移控制论证与评测方案。本文第二版（v0.3/v0.4）基于真实环境实测补充了运行形态工程与主题切换机制；第三版（v0.5）提出**可折叠区间信噪比（SNR）驱动的三维触发与冷启治理模型**（零 LLM 成本、稳态 `<1 ms`），并完成纯 Node 24 + 原生 `node:sqlite`（WAL + FTS5）单库重构与增量 Delta 蒸馏；第四版（**v0.6 / Resido v0.2–v0.3**）进一步补齐 **Delta v2 显式替代演化链（`supersedes_id`）**、**分语言精准 Token 计量与 KV Cache 感知 ROI 核算**（Schema v9–v11 持久化真实 `usage` 与 `cachedInputTokens`）、**跨 LLM 多模态图片两段式分治治理**（`@resido/core/media` + 轮内原生 `image/offload` + 当轮用户图硬保护）、**全平台零拷贝 Zstd 帧级可逆回滚**（热路径 0 B 拷贝 + 极小 `.tail.zstd` 差分 + SQLite 记忆态原子还原）、**引用反馈贝叶斯平滑召回与自动密钥脱敏**，以及面向任意 MCP 客户端的零依赖通用服务端 **`@resido/mcp`** 与完整遵循 DeepSeek Harness 插件规范（Format-1 市场索引、自动工具注册、5 语言 UI）的 **`@resido/dsh`**。最后，基于对 v0.3 生产代码的深层审计，**v0.7 理论修订**补全了工具上下文生命周期四元划分（`OBSERVATION` / `STATE_MUTATION` / `PLAN_ARTIFACT` / `CONTROL_GATE`）、日志—状态分离归约（`Tier 0-Ledger / Tier 0.5`）与窗口弹性多因子分页；随后在 **v0.8 / Resido v0.5.0** 中，针对精确最长公共前缀（LCP）KV Cache 账单基准实证揭示的**轮内瘦身前缀击穿悖论**与**单步缓存失明缺陷**，进一步提出统一的 **KV 前缀改写回本模型（`evaluateKvMutationRoi`）**、6 步会话峰值缓存追踪（`recentPeakCacheHitRatio`）、热缓存单次 `BULK` 清仓防复燃与 Schema v12 闭环真实遥测（实测 `snr_after` + 3 步滑窗 `re_read_misses` 误杀回读检测），并开源零 PII 公开 8 场景消融基准与兼容 LongMemEval-S 的 60 题标准化记忆评测套件。

**关键词**：智能体记忆；上下文工程；注意力预算；过程控制状态投影；弹性多因子分页；信噪比触发；多模态治理；零拷贝回滚；Delta v2 记忆演化；KV Cache ROI；MCP；会话上下文治理

---

## 1 引言

### 1.1 问题背景

随着智能体（Agent）在长任务、多轮对话场景中的普及，一个与模型能力无关的结构性问题日益突出：**会话上下文随对话深入单调膨胀**。一次典型的工程会话中，工具调用结果动辄数千 token，中间推理、失败尝试、被推翻的方案残留在历史里，使上下文窗口以远超信息增量的速度增长。

值得注意的是，这一问题**不能**随上下文窗口的扩大而消解。窗口扩大是容量提升，而真正稀缺的是**注意力**：其一，无关 token 并非"免费躺着"，它们参与每层注意力分配，"lost in the middle" 现象 [21] 表明塞得越满、模型对关键信息的利用率越低（即所谓 *context rot* [5]）；其二，每个 token 携带成本与延迟税；其三，残留的废弃信息会产生**干扰效应**——被推翻的方案可能被模型当作有效线索重新捡起，无用信息不仅稀释注意力，还污染推理。

仿生学为此提供了清晰的参照：人类工作记忆容量有限（约 4±1 个组块），长期记忆依靠编码时的**显著性筛选**（新颖性、目标相关性、情绪强度）与离线巩固（睡眠整理），而非全量回放 [20]；艾宾浩斯遗忘曲线的现代解读是——**遗忘是特性而非缺陷，它提高了信噪比**。人类记得"任务进行到哪了"，却不会记得讨论中说过的每一句话。

由此，本文将问题重新定义为**注意力预算分配问题**：让上下文中每一个 token 都在为当前任务支付注意力，否则就应移出窗口——但移出不等于丢失，而应以"结论 + 指针"的形式沉淀，供需要时按线索有序召回。

### 1.2 本文贡献

1. **视角与形式化**：提出"注意力预算"第一性原理，将常驻上下文管理形式化为**带有损压缩的在线加权分页问题**，明确目标函数与八条设计原则（含约束 append-only 不变量、日志—状态分离归约与弹性多因子分页）。
2. **系统设计**：给出上下文治理引擎 **Resido** 的三平面架构（工作集平面 / 巩固平面 / 存储平面）与四层存储协议（常驻层 `TL0` / 情景层 `TL1` / 语义图层 `TL2` / 原文归档层 `TL3`），每条蒸馏信息均可经密码学溯源指针回溯原文。
3. **算法体系**：提出七个核心算法，覆盖"判定—提取—存储—召回—刷新"全链路，其中显著性评分融合来源可信度先验与遗忘—复诵动力学，召回采用"稀疏 + 稠密 + 图扩散"三路融合与预算背包装填，并以梦验（dreaming）校验控制蒸馏漂移。
4. **评测方案**：提出注意力利用率、约束存活率、漂移率等指标与"约束金丝雀"探针方法，给出与全量上下文、滑窗摘要、MemGPT 式分页等基线的对照设计。
5. **运行形态工程（v0.3）**：提出"机制存在≠机制生效"与"活体证据验收"原则；给出 push/pull 双通道自动召回、四级分级触发的校准时机、对齐 OpenTelemetry GenAI 语义约定的观测事件流、子代理上下文治理与 policy-as-code 式规则中心，弥合"库测试全绿"与"真实运行未生效"之间的验证鸿沟。
6. **主题切换核心机制（v0.4）**：提出"宪法内核恒定 + 主题焦点视图换页"的双层常驻结构与三元混合知识图谱（分类树做索引、语义图做真值、涌现社区做摘要），主题判定采用"显式声明一票通过 + 模型自判保守阈值"的混合真值来源；召回升级为以焦点种子驱动、置信度门控的级联召回（低置信与切换首回合平坦兜底，最差不劣于平铺基线），并给出切换速度预算、FMEA 故障清单与 switch 评测集方法。
7. **信噪比触发、冷启治理与 v2 生产化架构（v0.5–v0.6）**：证伪"固定轮次触发"并揭示"纯 SNR 单指标"的小分母误折与高 SNR 漏折双盲区，提出在可折叠区间 `shadow` 上零 LLM 成本（`<1 ms`）计算的「SNR 劣化 + 噪声底线 + 三类冷启治理 + 容量兜底 + 无状态滞回」触发状态机；同步完成在线零 Python 的进程内 SQLite（WAL + FTS5）单库重构、LLM 结构化增量蒸馏与**四视图**人机协同工作台，并将测试验证工具与核心治理彻底解耦；并在 v0.6 / Resido v0.2–v0.3 中完成 Delta v2 演化链、分语言 Token 与 KV-ROI、多模态图片治理、零拷贝 Zstd 帧回滚、严格 6 槽工作集与有界持久化演进。
8. **过程控制状态分离、弹性多因子分页与精确 KV 前缀重建门控（v0.7–v0.8 / Resido v0.4–v0.5）**：形式化工具生命周期四元划分、`Tier 0.5` 最新执行态投影与窗口弹性多因子分页（§8.8）；并在 v0.8 中通过每步精确 LCP KV Cache 美元计费基准证伪“轮内瘦身固定 `0.25` 低 KV 惩罚”的静态假设，提出跨换页与瘦身统一的 KV 改写回本模型 `evaluateKvMutationRoi`、6 步峰值缓存追踪防失明机制、热缓存单次 `BULK` 清仓以及 Schema v12 闭环 `snr_after` / `re_read_misses` 真实遥测（§8.9）。

### 1.3 论文结构

第 2 节给出问题形式化与设计原则；第 3 节综述相关研究；第 4 节阐述系统总体设计；第 5 节给出核心算法；第 6 节阐述运行形态工程（v0.3）；第 7 节阐述主题切换核心机制（v0.4）；第 8 节阐述信噪比触发、冷启治理、v2 生产化架构（v0.5）、v0.6 / Resido v0.2–v0.3 演进、v0.7 过程控制状态投影与弹性多因子分页（§8.8）以及 v0.8 / Resido v0.5.0 精确 KV 前缀重建门控与 Schema v12 闭环遥测修正（§8.9）；第 9 节做理论与复杂度分析；第 10 节给出评测方案与多阶段实测结果（含零 PII 公开 8 场景多模型 KV 计费消融与 LongMemEval 60 题标准化基准）；第 11 节讨论风险；第 12 节总结。

---

## 2 问题形式化

### 2.1 会话事件流与语义原子

**定义 1（会话事件流）** 设会话在时刻 $t$ 的历史为有序事件序列 $E_t = \langle e_1, e_2, \dots, e_t \rangle$，其中 $e_i \in \{\text{用户消息}, \text{助手消息}, \text{工具调用}, \text{工具结果}\}$。会话上下文膨胀的根源即 $E_t$ 的原始累积。

**定义 2（语义原子）** 对事件做语义分段后得到原子 $a = \langle \text{type}, \text{text}, \text{span}, \text{prov}, \text{ts} \rangle$，其中 `type` 为语义类型，`span` 为原文区间，`prov` 为溯源坐标 `(session_id, seq, offset)`，`ts` 为时间戳。语义类型集合：

| 类型 | 含义 | 典型示例 | 默认处置 |
|---|---|---|---|
| GOAL | 目标 | "目标是把延迟降到 200ms 以下" | 常驻 |
| CONSTRAINT | 硬约束/格式/裁定 | "文档必须按模板生成" | 常驻（append-only） |
| DECISION | 决策及其理由 | "选方案 B，因为 A 有单点故障" | 常驻 |
| FACT | 事实 | "服务 X 端口是 8080" | 按显著性路由 |
| LESSON | 教训/坑 | "构建脚本并发会损坏产物" | 按显著性路由 |
| OPEN | 未决问题/下一步 | "尚待确认 Y 的权限模型" | 常驻 |
| PROCESS | 过程性信息 | 完整日志、失败尝试细节、已消费的工具输出 | 蒸馏后归档 |

**原则（过程可弃，结论必留）** PROCESS 类原子不进入常驻层，但必须先被蒸馏为结论性原子（通常为 FACT/LESSON/DECISION）并留下指针，方可退出工作集。

**工具上下文生命周期四元划分（v0.7 理论完善）**：真实智能体轨迹审校表明，将一切 `工具调用 / 工具结果` 混同为可弃的 `PROCESS` 文本，会把“瞬态大观测”与“过程控制状态变更”混为一谈。在形式化层，工具事件按上下文生命周期划分为四个正交类别 $\mathcal{C}_{\mathrm{tool}}$：

| 工具生命周期类别 | 语义特征 | 典型实例 | 上下文治理策略 |
|---|---|---|---|
| `OBSERVATION`（瞬态观测） | 环境反馈的大段原始输出 | `bash` 日志、完整 `read_file`、`grep` 列表、过程截图 | 允许按弹性规则做遮蔽 / 头尾瘦身 / `image/offload` + `seq` 指针外置 |
| `STATE_MUTATION`（状态变更） | 控制执行流程的增量/整表状态写入 | `todo_write` / `TodoWrite`、`update_plan`、`TaskCreate/Update`、任务看板同步 | 历史调用日志一旦被新版本覆盖即可折叠；当前有效状态归约为单份最新投影 $\mathcal{S}_t$ |
| `PLAN_ARTIFACT`（计划产物） | 结构化方案书与多步检查表 | `plan/mode` 产出、`*plan*.md`、`*todo*.md` 读写 | 保留结构化大纲（标题、复选框、文件路径指针），禁止机械头尾砍断中段 |
| `CONTROL_GATE`（治理阻塞） | 强约束工单、审批与阻塞态 | `workitem`、`attention`、`ask_question`、审批门 | 未闭环前进入 `Tier 0 / Tier 0-Ledger` 必保留，已解决即立即退役 |

### 2.2 常驻上下文与注意力预算

**定义 3（常驻上下文）** 设 $R_t \subseteq \mathrm{Atoms}(E_t)$ 为时刻 $t$ 注入模型上下文的原子集合，其 token 预算为 $B$，即 $\sum_{a \in R_t} \mathrm{tok}(a) \le B$。策展策略 $\pi$ 维护 $R_t = \pi(R_{t-1}, e_t)$。

**定义 4（注意力浪费与治理目标）** 定义单步注意力浪费：

```math
W(R_t) = \sum_{a \in R_t} \mathrm{tok}(a) \cdot P(a \text{ 对当前任务无决策影响})
```

治理目标为在任务效用不降的前提下最小化累计注意力浪费，即最小化：

```math
\begin{aligned}
L(\pi) = \sum_t \Big[ &\lambda_1 \cdot W(R_t) + \lambda_2 \cdot \mathbf{1}(\text{constraint violated}) + \lambda_3 \cdot \mathbf{1}(\text{decision deviates from full-context optimum}) \\
&+ \lambda_4 \cdot \mathbf{1}(\text{active execution state lost}) + C_{\mathrm{kv}}(\pi_t) \Big]
\end{aligned}
```

其中约束失配权重与执行态丢失权重满足 $\lambda_2, \lambda_4 \gg \lambda_1$（分别对应约束违反与活跃执行状态丢失）：违反一条硬约束或丢失活跃多步执行状态（导致智能体遗忘剩余步骤、提前收尾并留下大量未完成任务项）的代价，远高于保留少量状态投影的 token 成本；而 $C_{\mathrm{kv}}(\pi_t)$ 显式刻画了改写历史前缀引发的 KV Cache 重建惩罚。因此，约束与活跃执行控制状态均不得参与普通观测淘汰，且任何换页触发必须与 $C_{\mathrm{kv}}(\pi_t)$ 形成回本摊销，而非机械响应局部静态字符上限。

### 2.3 在线性与计算性质

未来需要什么信息在事前未知，因此 $R_t$ 的维护是**在线问题**。忽略压缩时，它是经典的加权可变大小分页（weighted variable-size paging）：原子为"页"，$\mathrm{tok}(a)$ 为页大小，显著性为权重，换页代价为被弃信息在未来被需要时的召回成本。经典贪心（按密度 $d(a) = \mathrm{value}(a)/\mathrm{tok}(a)$ 淘汰）在最坏情形有 $H_k$ 量级的界（$k$ 为可容纳页数）；考虑压缩（蒸馏是有损的）后，问题扩展为带旁路缓存（指针与归档）的分页——**只要被淘汰的页可经指针以有界成本恢复，换页代价即从"信息丢失"降级为"召回延迟"**。这是"留指针不留全文"原则的形式化依据。

### 2.4 八条设计原则

- **P1 过程可弃，结论必留**：工具输出与中间推理退出窗口前，先蒸馏出结论原子。
- **P2 约束 append-only**：`CONSTRAINT` 类原子所在区块只增不改、不参与淘汰、每轮重注入，防止摘要漂移吃掉硬约束。
- **P3 留指针不留全文**：原子退出常驻层时保留指针 $p = \langle \text{prov}, \text{hash}, \text{digest} \rangle$（一行摘要 + 溯源坐标 + 内容哈希）。
- **P4 全链路可溯源**：任何常驻/召回内容均可回溯原文 `span`，哈希校验防篡改与漂移。
- **P5 常驻可刷新但不可越权**：召回结果经三方合并（现有常驻、召回证据、任务不变量）刷新常驻层，但 P2 区块只允许追加。
- **P6 焦点可变、宪法不可变**（v0.4 新增）：常驻上下文在结构上分为**宪法段**（`GOAL`/`CONSTRAINT`/用户裁定/熔断开关，任何主题切换不得驱逐，出站前哈希校验，缺块即拦截）与**焦点段**（主题工作集，随注意力切换换页）。P2 是 P6 的历史形态：约束 append-only 升级为宪法段物理分离 + fail-closed 出站校验。
- **P7 日志可折，最新执行态必投影**（v0.7 新增）：对于 `STATE_MUTATION` 类工具，上下文里的权威对象是归约后的唯一最新状态投影 $\mathcal{S}_t$，而非历史调用流水或简短确认回执。已被新写入覆盖的旧调用立即降级为可折叠噪声；$\mathcal{S}_t$ 则在最新变更落出活跃尾窗时，确定性地以 `Tier 0-Ledger`（宿主强账本）或软锚定 `Tier 0.5`（模型草稿）形态跨换页保留。
- **P8 弹性多因子分页与 KV 摊销触发优于静态硬门槛**（v0.7 新增）：裁剪与换页触发应基于分语言 Token 密度与相对窗口占用率 $r$，联合语义权重、轮次/步距双尺度衰减及活跃引用存活度进行水线分级淘汰，并以 KV Cache 回本步数为软门控；绝对容量上限仅作为安全熔断底线，而非日常触发器。

---

## 3 相关研究与最新进展

### 3.1 操作系统式上下文分页

MemGPT [4] 率先提出"LLM 即操作系统"映射：上下文为 RAM、外部存储为磁盘，由模型自主调用分页指令。Letta（MemGPT 后继）进一步提出 **sleep-time compute** [3]：主智能体空闲时由"睡眠智能体"异步整理记忆、重写记忆状态，即离线巩固，不占用关键路径。工程实践中的主流是**阈值压缩**：达到窗口阈值即整体摘要（compaction）；CTXAgent [9]（可与长上下文并行阅读方案 PARSER [8] 及实证会话蒸馏研究 CLEO [19] 对照参考）对这一谱系做了系统梳理，指出阈值模式的普遍性及其代价——按字节触发而非按价值触发，且"以模型决定何时压缩"（compaction-on-demand）开始成为新原语；实践者工具中还出现了 Amp 的模型手写"handoff"、Cline 的 `new_task` 携带摘要等交接式压缩。但该文亦指出这些方案普遍**未度量压缩的代价与收益**。与之相比，本文的换页由显著性驱动而非阈值驱动，且以指针与回放机制显式度量并控制压缩代价。

### 3.2 平台原生上下文管理

Anthropic 于 2025 年在 Claude 开发者平台推出 context editing 与 memory tool [1]：模型可在长任务中自动清理旧工具结果、将关键信息写入跨会话记忆。其后续研究《The components of agent memory》（2026）[2] 提出让模型自主判断显著性写记忆笔记，并引入 **"dreaming" 机制**——离线时将笔记与原始 transcript 对照校验，修正写入时即错或随环境漂移的记忆。本文的"梦验"算法（算法 4）与此同源，但将其与指针哈希校验结合，实现零成本的漂移检测与有据可查的修正。

### 3.3 长期记忆组织：图结构与智能体记忆

《From RAG to Memory》（ICML 2025）[15] 指出纯向量检索难以模拟人类长期记忆的动态互联结构。A-Mem（NeurIPS 2025）[16] 按 Zettelkasten 方法让智能体动态组织与链接记忆笔记；HippoRAG 2 [15] 以海马体启发的知识图谱 + Personalized PageRank 做多跳召回，图检索在复杂推理类查询上的相关性显著优于纯向量方案（MemGraphRAG 对比实验中 HippoRAG 2 相关性 80+，LightRAG 约 41）。商业记忆层中，Zep/Graphiti [14] 采用时序知识图谱处理事实时效与冲突（旧事实标记 `superseded` 而非删除），Mem0 提供 `remember`/`forget` 接口。本文的语义图层综合上述路线：实体—决策—约束节点 + 时序/因果/语义边，召回时用图扩散激活（RWR）弥补稀疏与稠密检索在多跳线索上的不足。

### 3.4 显著性与巩固

Reminiscence [6] 提出六维显著性引擎驱动淘汰、检索排序与层级晋升；IMI 系统 [7] 以"引力质量"排序并给出晋升判据（显著性 ≥ 0.7、跨会话访问 ≥ 3 次）。Yu 等（2026）[13] 进一步把记忆操作作为 RL 动作以 GRPO 训练，表明"记什么"正从手写规则走向学习策略。本文算法 2 采用可解释的线性显著性模型作为冷启动先验，算法 7 以效用反馈的 bandit 在线修正权重，兼得可解释性与适应性。

### 3.5 评测基准

LoCoMo（最长 35 会话 300+ 轮）[10]、MemBench（区分事实性/反思性记忆）[11]、MemoryAgentBench（四项认知能力）[12] 构成主要评测基座；工程侧的经典探针是"首轮埋约束、$N$ 轮后检查存活"的约束生存测试 [17]。本文评测方案（第 10 节）在此基础上增加注意力利用率的消融测量、多阶段漂移率指标与扣除蒸馏开销的净账本统计。

### 3.6 与既有方案的差异

| 维度 | 阈值压缩 [17] | MemGPT 分页 [4] | 混合历史栈 [18] | **Resido（本文）** |
|---|---|---|---|---|
| 触发方式 | 字节阈值 | 模型自主 | 固定缓冲 + 滚动摘要 | 可折叠区间 SNR + 显著性密度 |
| 约束保护 | 无（摘要可吞约束） | 弱 | 无专门机制 | Tier-0 append-only 宪法段 + fail-closed 门控（P2/P6） |
| 溯源能力 | 丢失 | 弱指针 | 无 | `seq` 指针 + 哈希 + 原文归档（P3/P4） |
| 召回 | 无 | 关键词搜索 | 相似度检索 | 稀疏 + 稠密 + 图扩散三路（push-first） |
| 冲突处理 | 无 | 无 | 无 | 显式 `supersedes_id` 时序演化 + 梦验 |
| 压缩代价度量 | 无 [9] | 无 | 部分 | 扣除蒸馏净账本 + KV-ROI + 消融评测 |

### 3.7 主题切换与认知科学基础（v0.4 新增）

主题切换机制的设计依据来自三条认知脉络：**任务集重构**（task-set reconfiguration，Monsell 2003 [22]）——切换任务时整套目标-规则映射需要重构且有真实代价（switch cost 不对称、回切重复获益、残余成本不归零），这直接给出滞回阈值、旧主题"余温"快路径与"零成本瞬切不可追求"的设计约束；**编码特异性与情境恢复**（Tulving & Thomson 1973 [23]；Godden & Baddeley 1975 [24]）——恢复编码情境可显著提高提取命中，这为"焦点跟随 + 以焦点为种子的级联召回"提供直接依据；**激活扩散**（Collins & Loftus 1975 [25]）——语义网络上的扩散激活是图扩散召回（RWR）的认知原型。同时须警惕"仿生过头"：注意瞬脱、干扰性遗忘、重构性记忆失真是人类缺陷而非目标，系统以版本化（superseded）、降权不删除、哈希溯源消除之。

### 3.8 可观测性与规则治理（v0.3 新增）

LLM 应用的可观测性已形成事实标准：OpenTelemetry GenAI 语义约定 [26] 统一了 token 用量、请求/响应等属性命名；Langfuse 等平台将 trace 下钻到检索 span 一级 [27]；新兴记忆层运行时（如 EverOS）已把"存了什么、召回了什么、置信度多少、成本多少"做成一等 trace 事件。规则治理方面，policy-as-code（OPA/Rego 及其可视化面板 [28]）确立了"规则=版本化声明式资产 + 只读面板 + 试算沙箱 + 显式失败模式"的治理范式。本文第 6 节的观测事件流与规则中心分别对齐上述两条线。

### 3.9 过程控制复述、观测遮蔽与 KV 感知弹性分页（v0.7 新增）

近期工程与实证研究进一步阐明了上下文压缩为何常破坏长任务过程管控，并指明了调和路径：

1. **观测遮蔽 vs. 无差别摘要**：Lindenbauer 等（*The Complexity Trap*, 2025）[34] 在 SWE-bench Verified 上证实，简单的环境观测遮蔽（仅移除早期冗长工具返回、保留动作与近期步骤）相对原始智能体可使成本减半，且解出率持平甚至略优于 LLM 全量摘要。这支撑了 Resido 轻量 `pruner` 路线，但前提是遮蔽对象必须限于 `OBSERVATION` 载荷，绝不可连同 `STATE_MUTATION` 规划一并抹去。
2. **简洁偏差与上下文坍塌**：Zhang 等（*Agentic Context Engineering / ACE*, 2025–2026）[35] 揭示了迭代重写式压缩的两大固有病灶：**简洁偏差（brevity bias）**（压缩器为追求精炼丢掉关键过程约束）与**上下文坍塌（context collapse）**（多轮迭代重写逐步侵蚀结构细节）。将 10 步 `todo` 清单硬塞进单个 `next_action` 槽位，正是简洁偏差的典型表现。
3. **KV Cache 稳定性与末尾复述（Recitation）**：Ji / Manus（2025）[33] 将 KV Cache 命中率确立为生产首要经济指标（缓存与未缓存 prefill 单价差约 10×，输入/输出比约 100:1），并提出通过持续维护 `todo.md` 将全局目标“复述”到上下文尾部以对抗位置退化 [21]；Anthropic [32] 亦警告激进压缩会抹掉“事后才显重要”的线索，主张“结构化笔记外置 + 工具结果清除”组合策略。第 8.8 节据此建立“仅在换页边界物化最新状态、同轮近窗保 KV 前缀不变、多因子弹性触发取代静态字符墙”的统一理论框架。

---

## 4 系统总体设计

### 4.1 三平面架构

![图 1　Resido 三平面注意力预算架构（生产主干 vs. 规模门控扩展）](./figures/fig1-attention-budget-architecture.zh-CN.svg)

*图 1：Resido 三平面注意力预算架构。实线表示 v0.2 已上线生产主干（纯 Node.js 24 + `node:sqlite` WAL/FTS5，零外部运行时依赖），虚线表示在数百条记忆规模下暂无需开启、按规模阈值启闭的研究扩展层（TL2 图扩散与离线 LLM 梦验）。*

**工作集平面**维护常驻上下文 $R_t$：任务状态（目标、决策、未决问题）+ 约束块（append-only）+ 最近 $N$ 轮原文窗口（保留语气、隐含偏好等软性信息）+ 按需注入的召回块。

**巩固平面**执行"注意力会计"：每个回合边界对新增事件做分段、标注、评分、路由；后台空闲时做全量巩固与梦验。巩固不占用回答关键路径。

**存储平面**全本地部署，分四层；层间以指针关联，原文只在 `TL3` 保存一份，上层均存蒸馏物与指针。

### 4.2 指针与溯源协议

指针 $p = \langle \text{prov}, \text{hash}, \text{digest} \rangle$：`prov` 为 `(session_id, seq, offset)`，`hash` 为原文 `span` 的 SHA-256，`digest` 为一行摘要。任何召回展开均校验 `hash`；不匹配即触发该条目的梦验重蒸馏。指针使得"淘汰 = 降级为可恢复"，将最坏情形的信息损失从"永久丢失"降为"一次检索延迟"。

### 4.3 运行形态集成点

1. **事件挂钩**：订阅会话事件（回合边界、工具结果落盘），触发增量巩固；工具结果是膨胀的最大来源，落盘即蒸馏、原结果按 P1 退出。
2. **上下文提供器**：以插件形式在每轮组装时注入 $R_t$（状态块 + 约束块 + 召回块），并接入宿主每轮 Token 遥测统计。
3. **智能体工具（pull 通道，补充）**：暴露 7 个纯 SQLite `resido_*` 工具（`resido_status`、`resido_report`、`resido_recall`、`resido_live`、`resido_ingest`、`resido_workset`、`resido_result`），使模型可主动核查或管理记忆。但**主通道是 push**（v0.3 修订）：召回由上下文装配器在每轮组装时按当前用户消息自动执行并注入召回块——要求模型"想起来去查"本身就违反注意力预算第一性原理。
4. **观测事件流**：结构化事件（`events.jsonl` 与 SQLite 遥测表）对齐 OTel GenAI 语义命名 [26]，atom 级判定明细（类型、显著性因子、保留/裁剪原因）与切换动作全程留痕，支撑判定解释与故障归因（第 6 节）。
5. **后台任务**：sleep-time 巩固、阅读空窗预蒸馏、金丝雀探针，均由托管后台作业执行。

与既有能力的边界：会话搜索覆盖"跨会话找回历史"，长期记忆组件覆盖"持久事实"；**Resido** 聚焦**会话内工作集治理**（实时整理、常驻刷新、注意力会计），三者互补。

---

## 5 核心算法

### 5.1 算法 1：增量分段与语义类型标注

**输入**：新事件 $e_t$；**输出**：原子集合 $A_t$。

**定义 5（分段标注与原子生成）**　设分段函数 $\mathrm{seg}(\cdot)$ 将事件 $e_t$ 切分为语义段序列 $(s_1, \dots, s_k)$，标注函数 $\phi$ 将每段映射为原子：

```math
\phi(s) = \langle \mathrm{type}(s),\; \mathrm{text}(s),\; \mathrm{span}(s),\; \mathrm{prov}(s),\; \mathrm{ts} \rangle, \qquad \mathrm{type}(s) \in T \qquad \text{式(1)}
```

其中 $T = \{\mathrm{GOAL}, \mathrm{CONSTRAINT}, \mathrm{DECISION}, \mathrm{FACT}, \mathrm{LESSON}, \mathrm{OPEN}, \mathrm{PROCESS}\}$。若 $\mathrm{type}(s) = \mathrm{PROCESS}$，则 $\mathrm{text}(s) = \mathrm{distill}(s)$（结论性文本，强制保留数值、否定信息与失败原因），并附加指针 $\mathrm{pointer}(s) = \langle \mathrm{prov}(s), \mathrm{hash}(s), \mathrm{digest}(s) \rangle$（原则 P1/P3）。算法 1 输出 $A_t = \{\phi(s) : s \in \mathrm{seg}(e_t)\}$，标注采用轻量模型批量执行，成本 $O(1)$ 次 LLM 调用/回合。

### 5.2 算法 2：显著性评分与遗忘—复诵动力学

对每个原子 $a$ 计算非负编码基础显著性：

```math
S(a) = \max\Big(0,\; w_1 \cdot \mathrm{Novelty}(a) + w_2 \cdot \mathrm{GoalRel}(a) + w_3 \cdot \mathrm{Impact}(a) + w_5 \cdot \mathrm{Trust}(a) - w_6 \cdot \mathrm{Redundancy}(a)\Big)
```

其中各权重满足 $w_i \ge 0$、特征均归一化至 $[0, 1]$（`Impact` $\in \{0, 1\}$）：
- $\mathrm{Novelty}(a) = 1 - \max_{b \in M} \cos(v_a(a), v_a(b))$，$M$ 为既有记忆，$v_a(\cdot)$ 为原子向量（新颖性）；
- $\mathrm{GoalRel}(a) = \cos(v_a(a), v_q(g_t))$，$g_t$ 为当前目标（目标相关性）；
- $\mathrm{Impact}(a) \in \{0, 1\}$：$a$ 是否修改了 `GOAL` / `DECISION` / `CONSTRAINT`（决策影响）；
- $\mathrm{Trust}(a)$：来源可信度先验——用户陈述 `1.0` > 工具输出 `0.8` > 模型推断 `0.6`（可被算法 7 修正）；
- $\mathrm{Redundancy}(a)$：被现有常驻状态覆盖的程度。

复诵增益 $\mathrm{Reuse}(a)$ 仅作用于时间衰减动力学（艾宾浩斯遗忘 + 复习间隔效应，$\tau > 0$、$\alpha_{\mathrm{reuse}} \ge 0$、$\Delta t \ge 0$、$\mathrm{access}(a) \in \mathbb{Z}_{\ge 0}$）：

```math
S_{\Delta t}(a) = S(a) \cdot \exp(-\Delta t / \tau) \cdot \big(1 + \alpha_{\mathrm{reuse}} \log(1 + \mathrm{access}(a))\big)
```

由于 $S(a) \ge 0$，未被访问的记忆随时间单调衰减（杜绝负值反号膨胀），每次被召回或引用即"复习"刷新其活性。`CONSTRAINT` 类不参与衰减（由 P2 豁免）。

### 5.3 算法 3：路由与预算换页

**定义 6（路由函数）**　原子 $a$ 依据类型与显著性 $S(a)$ 路由至各存储层：

```math
\mathrm{route}(a) = \begin{cases}
\mathrm{CONSTRAINT}, & \mathrm{type}(a) = \mathrm{CONSTRAINT} \\
\mathrm{STATE}, & \mathrm{type}(a) \in \{\mathrm{GOAL}, \mathrm{DECISION}, \mathrm{OPEN}\} \\
\mathrm{TL0}, & S(a) \ge \theta_{\mathrm{resident}} \\
\mathrm{TL1} \cup \mathrm{TL2} \text{（留指针）}, & \theta_{\mathrm{keep}} \le S(a) < \theta_{\mathrm{resident}} \\
\mathrm{TL3}, & S(a) < \theta_{\mathrm{keep}}
\end{cases} \qquad \text{式(2)}
```

**定义 7（预算换页）**　当 $\sum_{a \in R_t} \mathrm{tok}(a) > B$ 时，重复淘汰价值密度最小者直至不溢出：

```math
a^* = \arg\min_{a \in R_t \setminus C} \frac{S_{\Delta t}(a)}{\mathrm{tok}(a)}, \qquad R_t \leftarrow R_t \setminus \{a^*\}, \quad \text{保留 } \mathrm{pointer}(a^*) \qquad \text{式(3)}
```

约束块 $C$ 不参与淘汰（P2）。

不变量：换页只在非约束区进行；淘汰产物必带指针。密度贪心在可变大小分页下具有经典近优保证；由于存在 `TL1`/`TL2`/`TL3` 兜底，最坏代价为一次召回而非信息丢失（第 6 节）。

### 5.4 算法 4：增量巩固、冲突消解与梦验

**巩固**（回合边界）：
1. **去重**：$\cos(v_a(a), v_a(b)) > \theta_{\mathrm{dup}}$ 时合并为一条，保留较强溯源；
2. **冲突消解**：用 NLI/轻量 LLM 或 Delta v2 显式声明判定 $a$ 与现有状态原子 $b$ 是否矛盾；矛盾时 `b.valid_to ← ts`，标记 `superseded_by ← a`（时序知识图谱做法 [14]）：**旧事实不删除，只降级**；
3. **状态重写**：将 `GOAL`/`DECISION`/`OPEN` 的最新值收敛为任务状态快照（新版取代旧版投影，历史版本保留在图层）。

**梦验**（dreaming，后台 sleep-time）：每轮抽取 $k$ 条常驻/高频条目，回原文 `span` 校验（哈希 + LLM 对照），发现错误即修正或撤销，并记录修正轨迹。设单条错误在一次抽样中被检出的概率为 $p$，则 $n$ 轮后漏检概率按 $(1 - p)^n$ 指数衰减——**以可承受的后台成本将"蒸馏漂移"从不可见风险变为可度量、可衰减的过程**。

### 5.5 算法 5：四层存储与图构建

- **`TL0` 常驻层**：任务状态 + 约束块 + 近 $N$ 轮原文，token 预算 $B$ 内按算法 3 维护；
- **`TL1` 情景层**：SQLite 表（原子、类型、时间、$S(a)$、指针）+ 全文/本地向量索引，支持会话内检索；
- **`TL2` 语义图层**：嵌入式图库（如 Kùzu，或 SQLite 邻接表）：节点 = 实体/主题/决策/约束，边 = `temporal` / `causal` / `semantic` / `entity` / `superseded` 关系，保留完整演化历史；
- **`TL3` 归档层**：事件原文 JSONL append-only，哈希链防篡改。

写入策略遵循"只存增量"：可从工作区/原文重新推导的内容不入库；入库即带 `provenance`。

### 5.6 算法 6：线索有序召回与常驻刷新

**输入**：线索 $q = (\text{当前用户消息}, \text{当前目标}, \text{活跃实体})$；**输出**：召回块 + 刷新后的 $R_t$。

**定义 8（线索扩展与三路检索）**　线索扩展 $E = \mathrm{ent}(q)$、$Q = \{q\} \cup \mathrm{gen}(E)$，三路并行检索：

```math
C_{\mathrm{sparse}} = \mathrm{BM25}(Q, \mathrm{TL1}) \qquad \text{式(4)}
```

```math
C_{\mathrm{dense}} = \operatorname{arg\,top-}k_{a \in \mathrm{idx}(\mathrm{TL1} \cup \mathrm{TL2})} \cos\!\big(v_q(Q), v_a(a)\big) \qquad \text{式(5)}
```

```math
C_{\mathrm{graph}} = \mathrm{RWR}(E, \mathrm{TL2}), \qquad \mathbf{r}_{\mathrm{rw}} = c \cdot W \mathbf{r}_{\mathrm{rw}} + (1 - c) \mathbf{p}_0, \quad \text{取 top-}m_{\mathrm{rw}} \text{ 节点} \qquad \text{式(6)}
```

其中 $v_q(Q)$ 与 $v_a(a)$ 分别表示查询嵌入向量与索引原子嵌入向量。

**定义 9（融合重排与预算装填）**　候选并集 $C_{\mathrm{sparse}} \cup C_{\mathrm{dense}} \cup C_{\mathrm{graph}}$ 上的打分与选择：

```math
\mathrm{score}(a) = \alpha \cdot \mathrm{rel}(a) + \beta \cdot \mathrm{prox}_{\mathrm{graph}}(a) + \gamma \cdot \mathrm{recency}(a) + \delta \cdot \mathrm{trust}(a) - \varepsilon \cdot \mathrm{superseded}(a) \qquad \text{式(7)}
```

```math
C^* = \arg\max_{C} \sum_{a \in C} \mathrm{score}(a) \quad \text{s.t.} \quad \sum_{a \in C} \mathrm{tok}(a) \le B_{\mathrm{recall}} \text{（MMR 抑制近重复）} \qquad \text{式(8)}
```

**定义 10（有序注入与常驻刷新）**　按 `CONSTRAINT ≻ GOAL ≻ DECISION ≻ FACT/LESSON ≻ PROCESS` 顺序注入，三方合并刷新：

```math
R' = \mathrm{MERGE}\big(R,\; C^*,\; \text{不变量} = \text{约束块 append-only}\big) \qquad \text{式(9)}
```

三路设计的依据：BM25 兜住精确线索（含否定词，向量检索的盲区），稠密检索兜住语义改写，RWR 兜住多跳关联（"A 决策影响 B 组件"这类向量近邻无法召回的线索）——图检索对复杂线索的相关性优势有实证支持 [15]。注入排序遵循"状态在前、过程在后"，使注意力优先支付给决策相关信息。

**push/pull 双通道（v0.3 修订）**：上述算法的调用形态必须是**自动 push 为主、模型 pull 为辅**。push 通道在每轮上下文装配时自动执行：线索 $q$ 直接取自当前用户消息 + 当前焦点（第 7 节的焦点种子），召回块以预算上限（约常驻预算的 15%）注入；pull 通道（`resido_recall` 工具）仅作补充。每次召回记录 query→候选→命中→注入→是否被后续回答引用的闭环证据，冷召回（零使用）进入告警——召回是否"真实生效"以活体证据而非库函数命中率判定（第 6 节）。v0.4 进一步将线索升级为**焦点种子**（宪法段 + 焦点段 + 当前语句加权构造），并按第 7 节的门控级联执行。

### 5.7 算法 7：效用反馈在线学习

对每次召回记录效用信号 $u \in \{0, 1\}$（该条目是否被后续回答引用/消融掉会影响输出），以线性 bandit（或 v0.6 的 EXP3 / 贝叶斯引用率平滑）更新算法 2 的权重 $w$ 与算法 6 的融合系数 $\alpha \dots \varepsilon$；冷启动用启发式默认值。被误淘汰后又被召回的事件反哺 $\theta_{\mathrm{resident}}$——**使"什么算关键信息"从静态规则演化为与任务分布匹配的策略**，呼应记忆操作 RL 化的前沿方向 [13]。

---

## 6 运行形态工程：从机制存在到机制生效（v0.3）

真实环境实测（插件化部署于 DeepSeek Harness 后多轮测试）暴露了一组与算法正确性无关、却决定系统价值的缺陷：召回机制在真实运行中零调用点、可观测性不足、子代理上下文未被治理、校准时机粗暴、校准规则散落为代码常量。本节给出其系统性处置。

### 6.1 根因与原则："机制存在 ≠ 机制生效"

五个缺陷共享一个根因：**验证对象错位**——此前的验证针对"库函数与脚本管线"，而使用者运行的是"运行形态"。召回函数在标注集上命中率 100%，但真实运行链路中没有任何调用点；这与"pull-only"设计（要求模型主动想起来去调工具）互为因果。由此确立两条验收原则：

- **活体证据原则**：每项能力的验收必须包含真实运行中一条"该能力被执行"的结构化事件（事件流可查），否则视为未实现；
- **push-first 原则**：凡依赖模型主动性的机制（召回、钉住、审阅）都必须另有系统自动通道，模型工具仅作补充。

### 6.2 分级触发的校准时机

"何时校准"是独立的设计问题。以 Anthropic context editing 的参数化触发（`trigger` / `keep` / `clear_at_least` / `exclude_tools`）[1] 与 Letta sleep-time compute [3] 为参照，确立四级触发：

| 触发点 | 动作 | 对应人类记忆机制 |
|---|---|---|
| tool/result 落盘 | 大工具输出即用即弃（蒸馏结论 + 指针，原结果退出） | 过程可弃、结论必留（P1） |
| turn/end | **增量**蒸馏（只处理新增事件，替代全量重算） | 回合边界的状态重写 |
| token 阈值 | 越线才换页（trigger 参数化 + 高低水位滞回防抖） | 工作记忆溢出 |
| idle（sleep-time） | 全量巩固 + 梦验校验 | 睡眠整理 |

配套约束：两次换页设最小间隔与迟滞；边界不安全（工具调用配对中、约束块将受影响）时跳过并记录原因；每条触发记录触发原因进事件流。

**v0.5 演进说明**：早期落地曾以"每 N 轮真人对话（cadence=6）"作为回合级代理触发器，但在真实工程会话中暴露出显著失配（1 轮工具风暴即可注入数万 token 噪声、6 轮短问答反被误折、重启后内存计数归零导致冷启失灵）。v0.5 将该层正式升级为第 8.1—8.3 节的**可折叠区间信噪比（SNR）+ 冷启分层治理 + 容量兜底**无状态触发状态机。

### 6.3 观测事件流（对齐 OTel GenAI）

`data/events.jsonl`，字段遵循 OpenTelemetry GenAI 语义约定 [26]（`gen_ai.usage.input_tokens` 等），自定义 `cl.*` 属性记录 atom 级判定明细（类型、显著性六因子分、保留/裁剪原因、被哪个触发器驱动）与召回闭环（query→候选→命中→注入→被引用）。面板由此回答三个问题：工作集为什么是这些、这轮省了多少、召回为什么没命中。观测与功能同批交付（教训：启发式判定系统的结果是概率性的，没有判定解释记录，问题只能靠猜）。

### 6.4 子代理上下文治理

现代智能体工作的多数 token 消耗在子代理中，不治理子代理只治理了冰山一角。治理边界扩展为：子代理创建（spawn）时按任务提示做 cue 召回并注入**任务工作集**（目标/相关约束/相关决策，预算更小）；子代理会话进入治理域（独立命名空间，计入覆盖率徽章）；子代理完成时将结论性结果回流主台账（过程原文只留指针），回写只发生在委托结果边界。

### 6.5 规则中心（policy-as-code）

对照 OPA/Rego 的治理范式 [28]：显著性权重、分类词表、预算、触发阈值收拢于单一事实源 `rules.yml`（引擎与插件只读该文件，硬编码清零，声明 failure-mode 为 fail-closed）；提供规则卡片可视化、样本会话 dry-run 试算（分类与打分明细，不落盘）、版本 diff 与一键回滚。规则从"代码常量"升级为"可治理的版本化资产"。

### 6.6 处置对照

| 实测缺陷 | 处置 | 验收（真实环境） |
|---|---|---|
| 召回未真实生效 | push/pull 双通道（5.6 节）+ 闭环证据 | 依赖被折叠事实的提问在无提示下答对，事件流可查召回链路 |
| 可观测性差 | 6.3 事件流 + 时间线面板 | 仅凭面板回答三个问题且与事件流一致，零缺轮 |
| 子代理未校准 | 6.4 治理边界扩展 | 子代理无需补充即完成，结果自动回流 |
| 校准时机粗暴 | 6.2 四级触发 | ≥3 种触发原因各自真实发生；增量开销 < 全量 30% |
| 规则管理弱 | 6.5 规则中心 | 不改代码完成词表调整生效，试算与真实判定一致 |

---

## 7 主题切换 × 分层图谱 × 级联召回（核心机制 v0.4）

本章机制经四席专家独立会诊（认知科学 / 知识图谱 / 检索算法 / 系统可靠性）评估修正后确立。机制目标：**按注意焦点把注意力预算动态分配到正确的知识上**——第 5 章解决"支出压缩"，本章解决"支出对焦"。

### 7.1 机制定义与三处修正

原始构想为"分层树状图谱 + 主题切换时常驻 context 随焦点变化 + 基于常驻 context 级联召回"。会诊一致结论保留其方向（主题切换≈注意力切换→焦点跟随→级联召回，与任务集重构/情境恢复/激活扩散三条认知脉络吻合 [22][23][25]），但修正三处：

1. **"树状图谱"→三元混合图谱**：树是图的特例，会话知识天然是 DAG（一个 DECISION 同属两个项目、一条 CONSTRAINT 横跨全部交付）。强树化要么择一挂载（跨域召回断链）要么复制多份（漂移出矛盾真值）。修正为：**分类树做索引（导航/预算/焦点定位）、语义图做真值（多父归属/推理/溯源）、涌现社区做摘要（软层级/中间粒度）**——树管"去哪找"，图管"是什么/牵连谁"，社区管"概要说什么"，任一层失效可降级。
2. **"常驻 context 随主题变化"→宪法内核恒定 + 焦点视图换页**：长期约束与用户裁定不随主题切换而蒸发（认知事实：人切任务不会忘记"文档必须按模板生成"）。修正为 P6 双层结构（2.4 节）。
3. **"切换=瞬时翻转"→装配期事务化换页**：零成本瞬切不存在（switch cost 残余不归零 [22]），切换实现为 compactionId 序列上的一次 checkpoint 事件（事务性写回、快照可回滚），并以滞回与最小驻留防震荡。

### 7.2 三元混合图谱与 schema

节点类型：`Atom`（7 类语义原子，带 `salience`/`status`/`valid_at`/`invalid_at` 双时间线）、`Topic`（分类树节点，浅树 ≤3 层，`primary_parent` 唯一供导航）、`Episode`（情景段，对应 `TL1`）、`Community`（Leiden 涌现社区 [29]，可重算的派生物）。边类型：`BELONGS_TO{role: primary|secondary}`（多父归属的核心——归属是边不是字段，原子绝不复制）、`PARENT_OF`（唯一树边）、`LINKS{supports|contradicts|supersedes|depends_on|derived_from}`、`FOLLOWS`（时序）、`MEMBER_OF`（软层级，可多社区）。`DECISION`/`CONSTRAINT` 的推翻是图上一等事件（`supersedes` 边 + 旧原子置 `invalid_at`，不删不覆盖），呼应注意力会计的审计链。

构建策略：**增量为常态**（新原子入图：embedding kNN + 规则成边 + 高价值边按需 LLM 校验，毫秒级，主线程永不等图构建）、**重构为空闲期**（Leiden 层次社区重划分 + 仅对变动社区增量重生成摘要 [30]，吸取 GraphRAG"索引贵、频繁更新弱"的教训）。原子发布走 build→verify→指针原子切换，崩溃安全由 append-only journal + 幂等重放保证。

### 7.3 主题切换判定器（混合真值来源）

判定信号按优先级：**显式指令**（用户明说/结构标记，一票通过、零误判）＞ 图社区跳变 ＞ 嵌入距离 ＞ 词汇分布（JS 散度）。模型自判走**保守阈值**：多信号投票 + 双阈值滞回（切出阈值低于切入阈值）+ 最小驻留 ≥2 回合。输出三态：

- `NO_SWITCH`：维持焦点；
- `SOFT_SWITCH`：焦点权重再分配（多主题交织、举例式回跳时的正确答案，不是补丁）；
- `HARD_SWITCH`：换页 + 焦点栈 push（旧焦点余温保留 1–2 轮，只读被动缓存 LRU-K≤2，供回切快路径）。

**误判与迟判的代价不对称**（误判引发级联污染：焦点错→召回错→蒸馏错→常驻污染→焦点更错；迟判只是漏读几轮、自然恢复），因此判定器偏保守：低置信度不切换是正确答案而非缺陷；切换事务化可一跳回滚。

### 7.4 门控级联召回

以**焦点种子** $S$（宪法段 + 焦点段 + 当前语句加权；大跨度切换时旧种子权重指数清零，仅保留宪法）驱动：

**定义 11（门控级联召回）**　以焦点种子 $S$ 驱动，先路由后门控：设 $(r_c, m_c) = \mathrm{ClusterRoute}(S, \text{top-}k_{\mathrm{cluster}}=3)$、$\mathrm{conf} = \mathrm{Calibrate}(m_c)$，召回通道由置信度门控：

```math
C = \begin{cases}
\mathrm{Parallel}\big(\text{簇内三通道检索},\; \text{约束集 RWR}_{\le 2\text{跳}}\big), & \text{若 } \mathrm{conf} \ge \tau \text{ 且非切换首回合} \\
\mathrm{Parallel}\big(\text{平坦三通道兜底},\; \text{Top-}k_{\mathrm{cluster}} \text{ 簇混合配额}\big), & \text{否则}
\end{cases} \qquad \text{式(10)}
```

最终候选经 RRF 融合，并受预算约束执行 MMR（切换首回合 $\lambda \to 0.8$ 偏相关性）。

要点：**级联是门控而非漏斗**——高置信才收窄，低置信/切换首回合（路由最不可靠时刻）走混合或平坦兜底，承诺"最差不劣于平铺基线"；簇摘要节点化（RAPTOR 式 [31]）供路由兼供粗粒度补充；RWR 参数：重启概率 `0.3–0.5`（大跨度切换调大至 `0.5–0.7` 压扩散半径）、≤2 跳、出度 top 5% hub 边权退火防"串台"。

### 7.5 切换速度预算

| 阶段 | 动作 | 预算（p95） |
|---|---|---|
| 判定 | 多信号投票（与上轮收尾重叠） | ≤50 ms |
| 种子装配 | 焦点种子 + 旧种子清权 | 5–10 ms |
| 路由/图查 | `focus_cache` O(1) 快路径 / 约束集 RWR | 10–30 ms |
| 检索 | 簇内三通道（与图扩散并行） | 40–60 ms |
| 融合打包 | RRF + MMR | 15–25 ms |
| 写回 | 事务性 checkpoint（唯一串行点） | ≤100 ms |

检索链合计 ≈110–175 ms（`p95 < 200 ms`），含写回 ≤1 回合延迟。内在张力须以实测确认：**大跨度切换恰是缓存最冷的时刻**（预算最紧的场景与缓存最差的场景重合），故图谱构建全移出关键路径、`focus_cache` 命中率列为上线门槛指标。

### 7.6 容错红线与故障模式

**红线（零容忍）**：宪法段被误切走——物理分离 + 出站哈希校验 fail-closed（缺块拒绝出站，绝不"尽力而为"）。其余故障按 FMEA 处置：切换震荡（滞回+最小驻留+抖动超限冻结切换）、主题误判（焦点栈一跳回滚+连续纠偏回旧焦点）、召回超时（预算截断，降级纯常驻工作集）、写回失败（fail-closed 到上一 checkpoint，journal 幂等重放）、图谱故障（降级为 embedding 相似度+常驻召回，"无图谱也能切换"）。共性原则：**召回与焦点是增强层可降级，宪法层是正确性层缺了不许出站**。切换动作全留痕（`cl.focus.*` 事件族），验收用混沌测试（随机注入主题切换/写失败/进程 kill）。

---

## 8 信噪比触发、冷启治理与 v2 / v0.6 生产化架构（v0.5–v0.6）

v0.4 之后的长期真实运行（2026-11—12，单会话日志规模达 70 MB、宿主数据目录积累 15,700+ 碎片文件共 346 MB）暴露出三类在早期基准中未显影的系统级根因：① **触发判据失配**——按固定轮次（`turns=6`）触发主动换页，在工具密集型智能体会话中严重失真且重启后内存轮计数归零；② **双运行时与碎片存储瓶颈**——主路径经 Node.js 派发 Python（`cl.py`）子进程并全量扫描磁盘缓存，既引发事件循环阻塞风险，又使 99% 以上正文落入正则启发式噪声；③ **协作与观测闭环缺失**——3,700 余行前端面板混入测试对照逻辑、缺少对蒸馏工作集的内联修正与一键回滚能力。第 8.1–8.4 节给出 v0.5（引擎 v2）系统性重构方案；第 8.5–8.7 节详述 v0.6 / Resido v0.2–v0.3 的生产深化（Delta v2、KV-ROI、多模态治理、零拷贝 Zstd 帧回滚、严格 6 槽与有界持久化及三包架构）；第 8.8 节给出代码审计后的 v0.7 理论演进。

### 8.1 轮次触发的失效与纯信噪比单指标的双盲区

在真实智能体工作流中，**用户轮次既不等于信息增量，也不等于噪声堆积**：

- **单轮工具风暴（漏触发）**：一次真人指令（如"排查全量测试失败原因"）可触发 20–60 步 `tool/result`（源码全文、日志堆栈、构建输出）与多轮宿主系统重注入，单轮即可注入 40k–80k token 过程性噪声，而轮计数仅 `+1`，苦等 6 轮早已撞上宿主 50% 强压缩墙。
- **短问答高密区（误触发）**：连续 6 轮简短决策确认（如"批准 / 继续 / 改第 3 点"）累计不足 1.5k token 高密度语义，按轮次强行换页反而损毁近期原始精确度。
- **进程重启失忆（冷启失效）**：轮计数器驻留进程内存，宿主重启后归零；已堆积数万 token 噪声的长会话被重新打开时，Resido 仍需静默等待 6 轮才首次唤醒。

然而，若简单以**纯信噪比（SNR）单指标**替代轮次，同样存在两个结构性盲区：

1. **小分母误触发（冷启初期）**：第 1 轮用户仅输入 15 字指令，工具返回 2,500 token 源码，此时 `SNR < 1%`；若仅凭 SNR 过低立刻换页，将在用户意图尚未收敛时提前压毁正待使用的工作上下文。
2. **高信噪比长会话漏触发**：若连续 20+ 轮均为高密度纯文字架构推演（极少工具输出），SNR 持续高于 0.75，单指标永远不会触发，最终仍被动退化为无结构的官方硬压缩。

由此确立 v0.5 触发原则：**以可折叠区间的信噪比为核心，以可回收噪声绝对量为底线闸，以体量/窗口占用为天花板兜底，并以无状态增量判定替代易失内存计数**。

### 8.2 可折叠区间信噪比度量与无状态三维触发模型

**核心约束**：SNR **严禁**在全量表面（surface）上计算，而必须在受保护的 `system` 提示词与最近 `keepRecentTurns` 个真人轮之外的**可折叠区间** `shadow = selectShadowSpan(surface, keepRecentTurns)` 上度量——受保护近期原文无论如何不会折走，混入分母只会扭曲换页收益估计。

**定义 12（可折叠区间信噪比，Foldable-Span SNR）**　对区间 `shadow` 内每个节点 $e$ 做零 LLM 成本、$O(N)$ 确定性分类：

- **信号量** $T_{\mathrm{sig}}$：真人用户输入（`source.kind="user"`）、助手可见结论文本（剔除 `thinking`/`reasoning` 思考链）、既有 `compact-checkpoint` 工作集摘要（已蒸馏状态不误判为噪声）、以及工具结果/调用参数的紧凑头部摘要（分别截断至 240 / 200 字符）；
- **噪声量** $T_{\mathrm{noise}} = T_{\mathrm{host}} + T_{\mathrm{tool}} + T_{\mathrm{dup}}$：
  1. **宿主历史重注入** $T_{\mathrm{host}}$：旧轮残留的 `skill-catalog`、`runtime-context`、`dsh-mnemon`、`time-context`、`repeat-tool-reminder` 等系统注入消息（后续轮次已携带最新副本，旧副本 100% 冗余）；
  2. **已消费工具载荷** $T_{\mathrm{tool}}$：旧轮 `tool/result` 超限正文、`tool-call` 超长参数与旧轮隐式思考链；
  3. **重复载荷** $T_{\mathrm{dup}}$：通过 $O(1)$ 首尾抽样指纹（仅截取首 140 字符 + 尾 80 字符 + 长度分桶，避免对多 MB 工具输出全串扫描）检出的重复读档与重复报错堆栈。

设区间总折叠体量为 $T_{\mathrm{fold}} \equiv T_{\mathrm{sig}} + T_{\mathrm{noise}}$。由此定义区间信噪比与净新增折叠体量 $`T_{\mathrm{new\_fold}}`$：

```math
\mathrm{SNR}(\mathrm{shadow}) = \frac{T_{\mathrm{sig}}}{\max(1,\; T_{\mathrm{sig}} + T_{\mathrm{noise}})} \qquad \text{式(11)}
```

```math
T_{\mathrm{new\_fold}} = \max\big(0,\; T_{\mathrm{fold}} - T_{\mathrm{checkpoint}}\big) \qquad \text{式(12)}
```

**无状态滞回性质**：每次换页以单条 `compact-checkpoint` 替换旧 `shadow` 后，该节点归入信号量 $T_{\mathrm{checkpoint}}$ 而非噪声量；因此换页后新形成的 `shadow` 中，$T_{\mathrm{noise}}$ 与 $`T_{\mathrm{new\_fold}}`$ **在数学上天然等于上次换页后的净新增量**（且冷启无既有检查点 $T_{\mathrm{checkpoint}} = 0$ 时恒有 $`T_{\mathrm{fold}} = T_{\mathrm{new\_fold}}`$）。系统无需维护任何易失内存计数器，宿主任意重启后触发状态零漂移。

**定义 13（三维触发与防抖状态机）**　设会话是否处于冷启无基线态为 `coldStart = (priorCheckpoints == 0 ∧ checkpointsOnSurface == 0)`，窗口占用率为 `capRatio = pressureTokens / contextWindow`。在满足冷却间隔 $\Delta t \ge \tau_{\min}$（默认 `60 s`，冷启态豁免）与增量防抖闸（$`T_{\mathrm{noise}} \ge \Delta_{\mathrm{noise}} \lor T_{\mathrm{new\_fold}} \ge \Delta_{\mathrm{fold}} \lor \mathrm{capRatio} \ge \theta_{\mathrm{cap}}`$，默认 `Δ_noise = 3,000`、`Δ_fold = 6,000` tok）的前提下，触发判据为三臂析取：

```math
\begin{aligned}
\mathrm{Trigger}(\mathrm{shadow}) &= \big(\neg\mathrm{coldStart} \land \mathrm{SNR} < \theta_{\mathrm{snr}} \land T_{\mathrm{noise}} \ge N_{\min}\big) \\
&\quad \lor\; \big(\mathrm{coldStart} \land (T_{\mathrm{noise}} \ge N_{\mathrm{cold}} \lor T_{\mathrm{fold}} \ge F_{\mathrm{cold}})\big) \\
&\quad \lor\; \big(T_{\mathrm{new\_fold}} \ge F_{\max} \lor \mathrm{capRatio} \ge \theta_{\mathrm{cap}}\big) \qquad \text{式(13)}
\end{aligned}
```

生产缺省参数：$\theta_{\mathrm{snr}} = 0.35$（噪声占比 > 65%）、$N_{\min} = 5{,}000$ tok、$N_{\mathrm{cold}} = 3{,}500$ tok、$F_{\mathrm{cold}} = 8{,}000$ tok、$F_{\max} = 18{,}000$ tok、$\theta_{\mathrm{cap}} = 0.42$（抢在宿主 50% 强压缩前主动结构化换页）。三条触发臂分别记作 `snr-degraded`、`snr-coldstart` 与 `capacity-ceiling`，全程写入审计与时间线。

![图 2　可折叠区间信噪比（SNR）与零 LLM 三臂无状态触发 / 三类冷启状态机](./figures/fig2-snr-trigger-coldstart.zh-CN.svg)

*图 2：可折叠区间 `shadow` 切分、信号/噪声确定性核算、无状态滞回防抖、三臂析取触发与三类冷启边界（严格对齐 `packages/core/src/snr.js` 真实默认参数）。*

### 8.3 三类冷启场景的分层治理

冷启并非单一状态，v0.5 按会话历史长度与在途边界拆分为三类显式处置：

| 冷启类型 | 典型场景 | 核心风险 | 治理策略与边界 |
|---|---|---|---|
| **冷启 A：全新短会话** | 0 记忆、第 1–3 轮刚读入单个大文件（~2.5k tok） | 小分母导致 SNR 骤降，过早压损刚打开的上下文 | 默认 `keepRecentTurns=2` 使第 1–2 轮无 `shadow`；第 3 轮亦受 `N_cold=3,500` / `F_cold=8,000` 双底线保护，绝不误折 |
| **冷启 B：重启加载已有长会话** | DSH 重启后打开旧会话，SQLite 中 `checkpoints=0` 但活表面已堆数万 token | 旧轮计数归零，干等 6 轮才建记忆基线，守门与工作台长期空置 | 直接扫描 live surface，首条真人消息到达即命中 `snr-coldstart` 引导建基，零等待 |
| **冷启 C：早轮工具风暴** | 第 1 轮内即产生 ≥15,000 tok 工具噪声 | `keepRecentTurns=2` 下前 2 轮无法折叠；但强切正在执行的第 1 轮会截断在途证据 | **进入第 2 轮后（`realTurns ≥ 2` 且第 1 轮噪声 `≥ 15,000` tok）**：动态将 `keepRecentTurns` 收缩至 `1`（仅折叠已闭环第 1 轮，硬保当前第 2 轮原文）；**仍在第 1 轮内部（`realTurns ≤ 1`）**：严禁强切在途轮，先由轮内 `tool-result-pruner` 承接（Iter 6 起叠加 `selectSubTurnShadowSpan`，仅当单轮跨过 `subTurnMinStep=12` 且突破高噪声/容量阈值时接管超长单轮分段换页） |

### 8.4 v2 生产化底座：进程内单库、LLM 增量蒸馏与人机协同

![图 3　Resido v0.6 / v0.3 真实运行链路、零拷贝回滚与三包开源架构](./figures/fig3-v2-runtime-delta-rollback.zh-CN.svg)

*图 3：Resido v0.6 / v0.3 真实生产运行链路（左侧严格对齐 `packages/dsh/index.js` 中 `agent/pre-step` 与 `session/event` 挂载顺序，含原生 `image/offload`、Delta v2 `supersedes_id` 演化与跨平台零拷贝 Zstd 帧级回滚）与跨宿主三包开源架构（右侧 `@resido/core` 10 子路径、`@resido/mcp`、`@resido/dsh` 及严格解耦的 `eval/`）。*

1. **进程内单库存储（在线零 Python）**：利用宿主原生 Node 24 `node:sqlite`（WAL 模式 + FTS5 全文索引 + CJK `LIKE` 兜底），将 15,700+ 碎片文件收敛为单文件 `resido.db`（兼容旧路径 `ledger.db`，含 7 张核心表：`meta` / `memories`+`memories_fts` / `checkpoints` / `gate_events` / `curation_log` / `recall_events` / `session_snapshots`）。升级迁移实行**最小清洗原则**：仅迁移历史 `pinned`/`user_locked` 人工锚定项，彻底隔绝旧正则启发式产生的数千条噪声原子。未结事项直读 `superagent-mode/{attention,workitems}.json` 并做 `mtime+size` 缓存，彻底消灭在线 `cl.py` 子进程（旧脚本仅保留为离线回放参考）。
2. **LLM 结构化增量蒸馏、精确溯源与落库解耦**：真实宿主解包审计发现，推理模型运行时会将 `system` 映射为 `developer` 角色，且默认启用隐式思考链易耗尽 `maxTokens` 导致 JSON 截断。`llm_distill.js` 引入五重护栏：① 通过 `ctx.llm.prepareCall` 优先设置 `reasoningEffort: "off"`，若模型强制推理则自动抬升 `maxTokens ≥ 4096` 并移除 `temperature`；② `system` 与 `user` 双通道携带结构化契约指令，支持每条记忆独立返回 `{text, seqs}` 并以白名单校验防幻觉，未返回时由零 LLM 成本词元匹配兜底精准绑定 1–3 条来源 `seq`；③ 显式拒收 `finish.reason="max-tokens"` 截断产物并降级为确定性保底工作集；④ 蒸馏落库与换页写回解耦——即便 10–15s 异步等待期间发生 `surface-changed` 竞态而跳过表面替换，已提炼记忆仍安全落入 SQLite 不再白烧模型调用；⑤ 统一 `shadowPriceTokens` 与 `resolveContextWindow`（读取 `Session.requestContext().contextWindow`，杜绝将输出上限 `maxTokens` 错当上下文窗口）。
3. **Push 自动召回（Page-In）与闭环引用追踪**：针对"只换出不换入"的半闭环缺口，在 `agent/pre-step`（仅 `step===1`）落地 `recall.js`（零 LLM、实测 1.03ms）。仅检索当前工作集之外的会话历史归档/已解决记忆及跨会话 `project/global` 记忆，经短语免打扰过滤、FTS5+2-gram 双通道精排、在屏内容 70% 去重与 ≤500 tok 硬帽后，以 DSH 原生协议 `source: { kind: "runtime-context", form: "recall" }` 注入出站批次（既满足日志可重放不变量，又随轮次老化由 SNR 自动回收）。后续监听 `assistant/message` 自动检测模型回复对召回条目的引用并回写 `recall_events.cited`，形成端到端活体效用闭环。
4. **四视图人机协同工作台与测试解耦**：将原 3,745 行臃肿前端收敛为原生主题对齐的 4 视图工作台（`全局驾驶舱` / `上下文工作台` / `运作时间线` / `策略与模型`）：
   - **人在回路闭环**：支持对每条结构化记忆内联新建、编辑、**锁定（`user_locked`，下次 LLM 蒸馏不可覆盖且入守门强校验）**、查看与一键解除 **`🛡️ 自动保护`（`auto_protected`）**、标记已解决、改作用域与原子撤销（`Undo`）；顶部健康条实时展示可折叠区间 SNR、信号/噪声构成、冷启状态与自动召回引用率；右栏集成**换页 Diff**、基于 `ctx.sessions` 内存的 $O(1)$ **精确原文溯源**与实时工作集预览；时间线融合换页、自动召回（含引用徽章）、守门与人工修订，支持一键原子双态回滚（v0.3 已演进为全平台零拷贝 Zstd 帧级回滚，见 §8.6）；策略页内置**既有历史冷会话按需导入**与多模态/存储维护设置面板。
   - **生产与测试解耦**：双会话对照工作台与离线五臂回放/三臂问答基准统一剥离至独立目录 `eval/`，彻底不进入生产核心与侧边栏。
5. **既有会话 Day-0 首日接管与首尾锚定分层蒸馏（Iter 8）**：针对插件首次接入已有数十轮历史的智能体时“尾部巨量工具日志挤掉开篇硬约束”以及“官方 `compaction-basic` 摘要被误判为已建基”两类首日风险，构建三项机制：① **分层首尾锚定输入构造（`buildDistillInput`）**——强制为前 3 轮真人对话保留头部锚定配额，即便尾部涌入 60×3KB 工具日志，开篇硬约束仍 100% 留存；② **Day-0 Shadow-First 只读建基（`adoptExistingSession`）**——显式区分官方 `compaction-basic` 与 Resido 自产 checkpoint，对存量长会话首次活跃时只读轻扫历史 `compaction/summary` 与早期真人提问落入 SQLite（`origin='adopted'`），零改动 `session.surface`；③ **Sub-turn 超时防失忆护栏**——单轮分段换页放宽 LLM 超时至 35s，超时/失败时安全跳过（`subturn-llm-failed`），严禁以旧 `sqlite-fallback` 覆盖本轮最新步骤。
6. **零干预自动保护、项目域 `project_key` 隔离与全工具纯 SQLite 化（Iter 9–10，Schema v7）**：真机长期运行揭示“零人工点锁（`user_locked=0`）导致宪法守门与 Tier 0 护栏空转”以及“无工作区键的 `scope='project'` 会在多项目间串味”两大现实瓶颈。据此落地：① **零干预自动保护**（`auto_protected` + `survival_count`）——显式区分 **`Tier-0a`**（`user_locked=1`）与 **`Tier-0b`**（`auto_protected=1`），硬约束首轮即时自动保护，`constraint`/`decision` 跨 ≥2 次换页存活自动保护并纳入 `workset.js` Tier 0b 预算帽豁免与 `gate.js` 判据①强校验（未换页新会话免误报）；② **跨轮自动晋升与 `project_key` 隔离（Schema v7）**——`auto_protected` 约束跨 ≥3 轮存活自动晋升为 `scope='project'` 并严格绑定规整化工作区路径 `project_key`，贯通 `distill`/`gate`/`recall`/`subagent`/`cold_sessions` 全链路，实现同项目自动继承、异项目零串味；③ **D 类历史冷会话按需导入与全工具去 Python 化**——`cold_sessions.js` 零解压扫描磁盘未接管 `.jsonl.zstd`（耗时 ~3ms），仅在用户显式勾选或调 `resido_ingest` 时只读精选导入约束/决策；全部 7 个 `resido_*` 工具（`resido_status`、`resido_report`、`resido_recall`、`resido_live`、`resido_ingest`、`resido_workset`、`resido_result`）在 v2 模式下 100% 纯 Node + SQLite 执行。
7. **增量 Delta 蒸馏、三通道主动召回与诚实成本观测（Iter 11–12）**：针对长会话多轮连续蒸馏出现的“全量重写延迟线性膨胀 + 累积语义漂移”以及“短口语化追问跳过召回”两类瓶颈，进一步演进三项核心机制：① **增量 Delta 蒸馏协议（`llm-delta`）**——当工作集已有 ≥3 条活跃记忆时，模型不再全量复述旧条目，而是通过短编号 `M1..Mn` 仅输出 `keep`（维持）/ `update`（就地修订）/ `add`（新增）/ `drop`（淘汰）增量差分，其中 `user_locked` 物理不可丢弃、`auto_protected` 未显式 `drop` 时默认隐式保留，将单次蒸馏输出规模由 $O(|M|)$ 收敛为 $O(|\Delta|)$，真机实测 `sub-turn` 均耗时由 **17.8s 降至 7.8s（-56%，零失败）**；② **三通道 Push 召回（`recall.js`）**——在原有首步直召之上，增设通道 A（`focus-augmented`：仅对“继续推进/复盘”等续接短语结合当前 `focus` 与代码锚点增强检索，严格排除纯寒暄）与通道 B（`tool-discovery`：单轮 `step 2..6` 捕获新读取/写入的代码标识符触发一次 ≤280 tok 轻量召回，每轮至多注入一次）；③ **全局驾驶舱客观化观测**——屏蔽 `mnemon-run-*` 等宿主内部后台任务噪声，精准区分冷启首轮与换页保护态，并在主指标直接呈现**扣除蒸馏自身 Token 后的净省估账**（`netAfterDistillTokens`）、**真机综合保护率**（`🔒+🛡️`）与独立评测的真网实测基准（`liveQa` / `liveDrift`），杜绝“只报换出不扣开销”与离线/真网口径混报。

### 8.5 v0.6 / Resido v0.2 演进：Delta v2 演化链、KV-ROI 计量、双态回滚与跨宿主三包架构

面向开源社区与多宿主生态，Resido 在 v0.6（npm `v0.2.0`）完成了四个维度的生产加固与架构解耦：

1. **Delta v2 显式替代演化链（Schema v8，`supersedes_id`）**：传统增量蒸馏中，非人工锁定但已自动保护（`auto_protected=1`）的旧决策难以被合理推翻，容易导致新旧方案并存。Delta v2 在协议中引入 `replace` 动作，要求模型显式声明替代目标编号 `M_k`，落库时原子归档旧条并建立 `supersedes_id` 血缘指针（保留继承护盾，仅拦截对 `user_locked` 铁律的越权覆写）；召回池（`searchRecallPool`）自动过滤已被活跃新记忆替代的过时旧规（在生产召回中将式(7)的软惩罚 $-\varepsilon \cdot \mathrm{superseded}(a)$ 升级为确定性候选池硬过滤），彻底消除新旧矛盾并存。
2. **分语言精准 Token 计量与 KV Cache 感知 ROI（Schema v9/v10）**：放弃粗糙的 `chars/4` 估算，引入 O(N) 按字符族加权的确定性估算器（`@resido/core/tokens`：CJK `0.68`、ASCII 字母数字 `0.25`、代码符号 `0.35`、Emoji 代理对），同时流式捕获真实 LLM `usage`（含 `cachedInputTokens`）持久化至 `checkpoints`。驾驶舱与评测账本据此直接计算单次换页的 **KV 前缀重建折损**、**3 步净节省**与**平均回本步数**，用实测数据替代经验臆测。
3. **双态原子可逆回滚与安全护栏**：v0.2 在换页落库前同步拍摄 SQLite 记忆态快照（`memories_snapshot_json`）与异步 APFS COW 日志快照（v0.3 已于 §8.6 演进为跨平台零拷贝 Zstd 帧级回滚）；一键回滚时原子还原磁盘日志与记忆库状态，并自动保留换页后人工新增的锁定约束；`apply-failed` 自动补偿还原，零表面/台账分裂。同时全链路内置密钥自动脱敏（`[REDACTED]`）、跨站 CSRF/Origin 守卫与冷会话路径围栏。
4. **三包模块化架构与通用 MCP 协议层（`@resido/core` + `@resido/mcp` + `@resido/dsh`）**：
   - **`@resido/core`**：宿主无关的纯 Node 24 + `node:sqlite` 核心内核（10 个子路径模块，含 v0.3 新增 `@resido/core/media`，零第三方运行时依赖）；
   - **`@resido/mcp`**：零依赖 JSON-RPC 2.0 Stdio MCP Server（支持 `2024-11-05` / `2025-03-26`、NDJSON 与 `Content-Length`），暴露 8 个 `resido_*` 工具、3 个 `resido://` 资源与 2 个 Prompt 模板，60 秒接入 Claude Code、Cursor、Codex CLI、Antigravity 等任意 MCP 客户端；
   - **`@resido/dsh`**：完整遵循 DeepSeek Harness 插件规范（Format-1 插件市场索引 `dsh-market.json`、5 语言 UI 与原生 `meta.detail` 多语言详情页、零配置自动注册 7 个 `resido_*` 工具与新旧协议/数据双轨无损兼容）。

### 8.6 多模态图片治理与全平台零拷贝可逆架构（v0.3 已实现并验证）

面向全 LLM 与跨操作系统（macOS / Linux / Windows）的规模化生产运行，对真机 75.5 MB 长会话日志（`session-20e720f7`，83,101 条事件）的专项审计揭示了 v0.2 版本的两类结构性盲区；现已在 Resido v0.3（Schema v11）中全链路实现并通过回归验证与真机日志实测：

1. **多模态图片全链路失明 → 生命周期分治与两段式卸载（Pixel Offload + Semantic Distillation）**：
   - **真机实证**：上述 75.5 MB 生产会话包含 **31 个高清图片块**（`30` 个来自 `tool/result` 占 **96.8%**，仅 `1` 个来自 `user/message` 占 3.2%；典型尺寸 `1440×2500`、`1440×2560`，合计约 55k–75k vision tokens），但被动容错卸载触发次数为 **`0`**（`inline_offloaded = 0`），而 v0.2 的 `snr.js` / `llm_distill.js` / `compact.js` 仅扫描 `text` 块，存在“视觉 Token 计为 0”、“纯图消息被蒸馏跳过”与“超长单轮 `sub-turn` 误折当轮用户参考图”三重缺陷。
   - **跨 LLM 通用实现**：① 在 `@resido/core/media` 新增宿主无关的 `media.js` 归一化器（统一兼容 DSH / OpenAI / Anthropic / MCP 四类图片块与 `offloaded` 标记），按 512×512 瓦片近似估算视觉 Token 并增加**活跃图片张数软帽**（`maxShadowImages=4`）；② **生命周期分治**：占比 96.8% 的 `tool/result` 瞬时截图归入轮内步级治理（`pruner.js` 保留最新 `keepRecentToolImages=2` 帧，更早已消费截图按批量门槛 `≥3,000 vision tok` 或 `≥3` 张通过原生 `image/offload` 投影事件实现零破坏卸载；`@resido/mcp` 的 `resido_snr_check` 同步返回结构化 `mediaOffload` 建议），而 `user/message` 用户参考图在当轮（含 `sub-turn`）由 `protectUserTurnImages=true` 硬保护不折；③ 跨轮折叠时，`llm_distill.js` 注入 `[图片: name · W×H · ref=...]` 占位符，将视觉结论与附件指针同步沉淀至工作集，原图永久保留在本地附件库供按需重读。
2. **整文件拷贝快照浪费 → 两层解耦的全平台零拷贝可逆架构**：
   - **真机实证与行业对照**：v0.2 为防换页异常在每次换页前复制整份 `session.v4.jsonl.zstd`（实测单会话 3 份快照逻辑占用 `223 MB`，快照目录合计 `251 MB`）；虽然 macOS APFS 借助 `clonefile` COW 共享旧块，但在 **Linux (ext4) / Windows (NTFS)** 上会退化为每次换页 **75 MB 级物理深拷贝**。横向对照 Claude Code（JSONL 会话树指针）、OpenHands V1（Event Sourcing 视图重放）、LangGraph（Checkpointer delta）与 Cline（Shadow Git 内容寻址对象），无一采用全量日志深拷贝。
   - **DSH 底层实证与零拷贝实现**：解包审计与真机扫描证实，DSH 的 `session.v4.jsonl.zstd` 为严格追加的**多帧拼接 Zstandard 容器（Concatenated Zstd Frames）**——75.5 MB 日志由 **`39,234` 个独立校验帧**构成，纯 Node 24 扫描全部帧边界仅耗时 **`15.1–16.5 ms`**；最近换页起点距文件尾仅 **`303–795 KB`**（较 75.5 MB 整文件缩减 **99.0%–99.6%**），同时实证 DSH `200 ms` 写缓冲可能将相邻事件混入同一 ~5 KB Zstd 帧。v0.3 两层零拷贝实现与配置闭环：
     - **`@resido/core`（Schema v11，全宿主通用）**：`checkpoints` 幂等新增逻辑回滚锚点 `pre_fold_seq` 与 `rollback_kind`（连同 ~10 KB 记忆快照 `memories_snapshot_json`），**永不拷贝宿主原始聊天日志**；
     - **`@resido/dsh`（`zstd_rollback.js` + `distill.js` + 5 语言设置面板）**：换页热路径默认（`rollbackMode="zero-copy"`）彻底移除整文件拷贝（**0 字节写入、0 子进程**）；仅在真正执行回滚（且会话非活态）时，倒扫定位目标 `compactionId` 所在 Zstd 帧 `F` 与行内索引 `k`，先仅备份 `[F.start .. EOF]` 微小尾部差分（`.tail.zstd`），若 `k === 0` 直接 `fs.ftruncate(F.start)`，若 `k > 0` 仅解压重压该单个 ~5 KB 帧保留前 `0..k-1` 条正常事件（Fail-Closed 魔数校验 + 写后自检），同步自动清理孤儿 `latest-*.json`、退役 v1 `resident-merge-*.json` 并对超 2 MB 的 `audit.jsonl` 按行轮转至 512 KB；全部多模态与存储维护参数均已接入 `/api/resido/v2/settings` 与 5 语言设置界面。在 75.54 MB 真实生产日志副本上实测：全流程回滚耗时 **`23.2 ms`**、尾部差分仅 **`303.2 KB`（0.39%，较整文件缩减 99.61%）**，且由 `.tail.zstd` 还原后与原 75.54 MB 文件 **逐字节完全一致**。

### 8.7 严格六槽结构化工作集 Schema v2、在线 Agent 协同与有界持久化（v0.3 深化）

对连续运行 10 天（`2026-12-04 → 2026-12-14`）的真机生产库与在线工作集展开深层审计后，发现仅靠“有槽位分类 + 2,500 tok 总预算帽”仍存在两类高频退化：**工作集散文化/僵尸化**与**SQLite 磁盘单调递增**：

1. **生产审计证据**：
   - **工作集信噪比退化**：抽检真机多轮会话工作集（`3,037 chars / 1,336 tok`）发现四类典型噪声：① `goal` 槽在多次增量蒸馏后被静默遗漏；② 已结束旧里程碑的临时状态（如早期版本测试失败记录）因自动保护长期滞留于 `decisions` 形成“僵尸决策”；③ 一次性调研结论误落入 `constraints` 并跨会话常驻；④ `progress` 堆积 9–10 条长句而 `open_issue` 与 `next_step` 混排在同一区块，且宿主 B-Path 强压缩触发时（`officialMode="preserve-official"`）会用自由散文覆写结构化工作集。
   - **持久化单调膨胀**：真机单库 10 天增长至 **`11.74 MB`**（主库 `8,832 KB` + WAL `3,191 KB`，峰值 `+1.87 MB/天`）：`checkpoints` 表 `827` 行占据全部载荷的 **84%（`6,195 KB`）**，其中 `memories_snapshot_json`（`3,458 KB`）、`working_set`（`1,356 KB`）、`diff_json`（`1,242 KB`）与 `331` 条 `skipped` 记录长期无全局上限；已关闭老会话的 `active` 记忆永不归档；且默认 `PRAGMA auto_vacuum = 0`（NONE），导致删除旧记录后物理文件永不收缩。
2. **严格六槽结构化工作集契约（Strict 6-Slot Schema v2）**：
   - 将常驻工作集严格收敛为 6 个确定性字段并配**单槽硬基数上限（`DEFAULT_SLOT_CAPS`）**：`goal`（`1` 条）、`constraints`（`≤6` 条，其中所有 `Tier-0a` `user_locked` 与 `Tier-0b` `auto_protected` 硬约束严格遵从 P2 豁免淘汰，低优先级候选项在超限时确定性退役或无损归并）、`decisions`（`≤5` 条）、`verified_state`（`≤5` 条，底层映射 `progress` 槽，承载已验证文件路径/实测指标/客观产物）、`open_questions`（`≤5` 条，映射 `open_issue`）、`next_action`（`1` 条，映射 `next_step`），零散文、每条建议 ≤70 字。
   - **四项配套机制**：① **双轨紧凑渲染与结构化 JSON 输出**：渲染层保留既有中括号锚点并显式标注规范英文键名（如 `〔当前目标〕 goal:`、`〔已验证进展〕 verified_state:`、`〔待确认事项〕 open_questions:`、`〔下一步〕 next_action:`），同时由 `renderWorkingSet()` 直接返回机器可读的 `schema` JSON 对象；② **抗僵尸演化（Delta v2 `retire` + `goal` 保底）**：Delta 协议新增显式 `retire: [{ id, reason }]` 动作，允许模型在里程碑结束后退役非人工锁定、非硬约束的过时 `decision`/`progress`/`open_issue`（全量审计入 `curation_log`），且 Delta 漏传 `goal` 时自动延续既有目标；③ **收紧 B-Path 宿主强压缩默认策略**：默认 `officialMode="structured-schema"`，当会话已有结构化活跃记忆时直接以 6 槽工作集替代宿主自由文本摘要（保留 `"preserve-official"` 兼容开关）；④ **在线 Agent 全链路对齐**：DSH 侧支持零停机平滑切换并在子代理注入中应用紧缩单槽帽与结构化 `schema` 输出；`@resido/mcp` 同步开放规范槽位别名（`verified_state` / `open_questions` / `next_action`）并在 `resido_workset` / `resido_fold` 返回结构化 `schema` JSON。
3. **四层有界 SQLite 持久化（稳态目标 `~5–15 MB`）**：
   - **`checkpoints` 分级载荷瘦身与全局封顶**：`skipped` 记录 3 天自动清理；每会话保留最新 `50` 条、全局封顶 `1,500` 条；`memories_snapshot_json` 仅保留每会话最新 `3` 次且 `≤7` 天；`working_set` 与 `diff_json` 仅保留每会话最新 `10` 次且 `≤14` 天，超期置 `NULL` 释放大载荷同时保留轻量元数据用于 KPI 统计；
   - **僵死会话自动归档与项目记忆上限**：超过 `30` 天无活动会话的非锁定 `active` 记忆自动迁为 `archived`（仍可冷召回，不破坏按 ID 查验），归档池保留最新 `1,500` 条，同 `project_key` 的非锁定 `project` 活跃记忆封顶 `30` 条（`user_locked = 1` 100% 豁免）；
   - **`curation_log` 时间衰减**：保留 `≤30` 天且封顶 `1,500` 条（保底留存最新 `200` 条用于撤销栈）；
   - **增量物理空间回收**：新建库默认开启 `PRAGMA auto_vacuum = INCREMENTAL`，每次维护周期自动执行非阻塞 `PRAGMA incremental_vacuum(128)`，并提供 `compactDatabase()` 辅助存量旧库一次性切换增量回收并截断 WAL。

### 8.8 v0.3 代码级审校与 v0.7 理论演进：过程控制状态投影与弹性多因子分页 *（理论模型与待验证方案）*

> **实现边界声明**：第 8.1–8.7 节对应 v0.2–v0.3 基线机制；本节阐述的 v0.7 核心机制（`@resido/core/execution` Tier 0.5、4 级工具语义水线瘦身、200k 锚点窗口弹性 SNR、跨轮动态 Token 尾窗 `tailTokenBudget` 与软性 KV 回本门控）已在 **Resido v0.4.0–v0.5.0** 完整落地并实证（§10.3），并进一步由 §8.9 对式(18) 的固定 `0.25` 轮内 KV 折损假设作出实证修正。

#### 8.8.1 源码级根因检讨：为何任务规划会半途失控，且硬性字符门槛失真

1. **过程控制状态（`todo_write` / 规划类工具）的四层丢失链**：
   - **层 1 — 轮内瘦身的工具语义盲区（`pruner.js`）**：`selectPrunableToolResults` 仅依据位置（`keepRecentToolResults=4` 之外）与裸字符长度（`thresholdChars=3000`）筛选 `tool/result`，完全不回溯配对 `tool-call` 的工具名称与语义。大体积规划返回值或 `plan.md` 读取在 4 步之后即被机械砍去中段（仅留头 600 + 尾 400 码点）。而对于 DSH 原生 `todo_write` 这类“任务清单写在 `assistant/message` 的 `tool-call` 入参、结果只回写简短回执（如 `Updated todo list: ...`）”的工具，`pruner.js` 根本不动 `assistant/message`，真正导致彻底失忆的是下游换页与蒸馏链路。
   - **层 2 — 换页与蒸馏对 `tool-call` 入参“失明”、对控制事件“失聪”（`media.js` / `llm_distill.js` / `snr.js` / `compact.js` / `distill.js`）**：跨轮换页 `selectShadowSpan`（`keepRecentTurns=2`）与超长单轮分段换页 `selectSubTurnShadowSpan`（`subTurnMinStep=12` 位于 `snr.js`/`distill.js`，`compact.js` 默认保留尾 `6` 步并在 `retainTailTokens=16,000` 约束下延展至 `6–8` 步）会折叠早期创建计划的步骤。关键断点在于：`formatEventTextWithMedia`（`media.js`）仅提取 `b.text` 与图片块，**彻底忽略了 `tool-call` / `tool_use` 块及其入参**；同时 `buildDistillInput` 将 `tool/result` 统一截断至 `320` 字符置于最低优先级 Tier C，且不扫描宿主持久化控制事件（`todo/write`、`team/task`、`plan/mode`）。此外 `distill.js` 将 `preserveSeqs` 硬编码为 `[]`，`selectSubTurnShadowSpan` 虽专门保护了 `activeTurnUserText` 与当轮用户图，却没有等价机制保护当轮活跃执行清单。
   - **层 3 — SNR 计分惩罚与六槽状态机错配（`snr.js` / `workset.js` / `llm_distill.js`）**：`measureSpanSnr` 对工具入参/出参硬封顶 `200`/`240` 字符（`TOOL_CALL_ARGS_CAP_CHARS` / `TOOL_SIGNAL_CAP_CHARS`），把一份多步 `todo_write` JSON 计为约 85%+ 噪声从而加速淘汰；同时严格 6 槽 Schema v2（`workset.js` 中 `next_step`/`next_action` 上限 `1` 条、`open_issue`/`open_questions` 上限 `5` 条，配合 `llm_distill.js` 单条 ≤70 字约束）适于表达结论，却无法承载带顺序和状态迁移（`pending`/`in_progress`/`completed`）的执行队列，诱发 ACE 所指出的简洁偏差 [35]。
   - **层 4 — `mustkeep.js` 单一账本覆盖缺口**：`mustkeep.js` 仅直读 `superagent-mode` 的 `workitems.json` 与 `attention.json`。普通模式（`todo_write`）、Team 模式（`team/task`）或外部宿主（`TodoWrite`、`update_plan`）下 `mustkeep` 均返回 `"no-source"`、`"no-open-items"` 或 `"out-of-scope"` 诊断，导致模型换页后失去全局进度牵引、提前停止或漏写终态，最终在界面留下一堆未完成任务项（原生 `todo_write` 自身“无稳定 ID、整表覆盖草稿”的协议特性进一步放大了该现象）。
   - **为什么“规划工具永不淘汰白名单”是错误解**：若简单把所有历史 `todo_write` 保留原文，既会让前 10 次已被覆盖的过时快照互相打架并浪费 token，还会把 `selectShadowSpan` 的可折叠区间切碎（触发 `preserve-crosses-shadow`），导致整条会话卡死无法换页。

2. **静态字符数、固定步数与脱离容量的硬门槛失真**：
   - **语种密度偏差与字符悬崖**：`pruner.js`（`3000` 字符）、`snr.js`（`240`/`200` 字符）及 `llm_distill.js`（`1800`/`1400`/`320` 字符）仍按裸字符数卡线，而 `tokens.js` 已实证 ASCII（`0.25–0.35` tok/char）与 CJK（`0.68` tok/char）存在约 **2.7×** 密度差；同时 `3000` 字符悬崖放行 40 条 2,800 字符的冗余读档，却会在累积工具输出越过 `pruner.js` 批量闸门 `triggerNoiseTokens=12,000` 后，即便窗口仅占 8% 仍砍去一条 3,100 字符的关键配置。
   - **绝对 Token 阈值脱离窗口大小与 KV 回本**：`snr.js` 以固定 `3,500` 噪声 / `8,000` 折叠 Token 触发冷启换页，对 128k 与 1M 上下文窗口一视同仁，导致 <10% 低水位时即发起高昂的 LLM 换页（`kvPenalty = 0.75 * afterTokens`），在 `tokens.js` 的多轮核算中形成大量无法回本的 `tailUnpaid` 负收益事件。
   - **表面扫描零时间衰减与机械步数闸**：虽然算法 2（§5.2）对入库记忆定义了指数衰减 $S_{\Delta t}(a)$，但 `snr.js` 的实时可折叠表面扫描器未施加任何轮次/步距时间衰减，导致 20 轮前的旧助手闲聊仍按 100% 信号计分而刚结束 2 轮的工具输出反被计为 85% 噪声；此外，固定 `subTurnMinStep=12` 既无法在 5–6 步灌入 10 万+ Token 的急性风暴期及时介入，又在跨过第 12 步且触发高压或高噪声门限后，按固定 `retainTailSteps=6`（`6–8` 步，上限 `16,000` tok）机械切分而无视早期规划检查点是否恰好落于截断边界外。

#### 8.8.2 过程控制状态投影（`Tier 0-Ledger / Tier 0.5`）与 `tool-call` 蒸馏可见性

依据工具生命周期四元划分（§2.1），对有序保持的 `STATE_MUTATION` 事件子序列定义确定性**状态归约算子（State Reduction Operator）**：

```math
\mathcal{S}_t = \mathrm{Reduce}\!\big(E_t,\; \mathcal{C}_{\mathrm{tool}}\big) = \mathrm{foldl}\!\left(\oplus,\; \varnothing,\; \big[e_i \in E_t \mid \mathrm{cls}(e_i) = \mathrm{STATE\_MUTATION}\big]\right) \qquad \text{式(14)}
```

该算子按时序依次折叠宿主控制事件（`todo/write`、`team/task`）、`tool-call` 入参（`todo_write`、`TodoWrite`、`update_plan`、`TaskCreate/Update`）及结构化回执，只读归约出唯一最新状态投影，并遵循四条约束：

1. **紧凑规范渲染与终态自动退场**：已 `completed` 项仅聚合成一行计数摘要（如 `已完成 4/9 项`），完整保留有序的 `in_progress` 与 `pending` 项；当全部条目进入终态（`pending = 0 ∧ in_progress = 0`）时，投影自动清空（$\mathcal{S}_t = \varnothing$），绝不产生僵尸残留。
2. **账本权威分级（`Tier 0 / Tier 0-Ledger` vs. `Tier 0.5`）**：严格保留已实现的 `Tier 0a`（`user_locked`）与 `Tier 0b`（`auto_protected`）层级语义，将经宿主状态机校验的工单（`workitem`、`team/task`）归入 **`Tier 0-Ledger`**（Gate 判据⑥硬校验）；模型自报草稿（`todo_write`、`TodoWrite`、`update_plan`）归入 **`Tier 0.5` 软锚定投影**——换页必留最新快照，但允许用户在后续回合改口或模型显式废弃，且不在收尾闸做阻塞性死锁拦截。
3. **KV Cache 友好的条件物化**：若最新一次状态变更仍位于未折叠的近期尾窗（`nodes \ shadow`）内，**绝不重复前置注入**（0 KV 折损）；仅当跨轮换页或 `sub-turn` 将最新变更折入阴影区时，才将 $\mathcal{S}_t$ 确定性物化进新建 checkpoint。
4. **语义区分的覆盖态反向清理与蒸馏签名**：覆盖判定严格遵循工具更新契约：对整表覆盖型工具（`todo_write`、`TodoWrite`、`update_plan`），后续调用 $m_k$ 直接覆盖所有早期调用 $m_i$（$i < k$）；对按条目增量修改型工具（`TaskCreate` / `TaskUpdate`），覆盖仅按 `taskId` 作用域隔离，避免误伤并发子任务。所有已被覆盖的旧记录 $m_i$ 立刻标为 `superseded`（权重降至 `0.05`），可绕过近 4 步保护直接折叠为单行指针（`[seq=X 旧 todo 已被 seq=Y 覆盖]`）；同时 `buildDistillInput` 为 `tool-call` 补齐紧凑参数签名 `[调用 toolName(关键参数摘要)]`（并对规划流只喂最新有效快照），彻底消除蒸馏器对工具入参的盲区。

#### 8.8.3 窗口弹性多因子效用模型与 KV 摊销触发

为消除静态字符/步数悬崖且不击穿 KV Cache，v0.7 理论模型将**硬容量熔断**（`capRatio ≥ θ_cap` 与图片软帽）与**窗口弹性多因子分页模型**彻底解耦（统一采用 `estimateTokens` 口径）：

1. **相对窗口压力弹性阈值与有界低水位静默区**：设窗口占用率 $r \equiv \mathrm{capRatio} = \mathrm{pressureTokens} / \mathrm{contextWindow} \in [0, 1]$（未知窗口时回退 `128k` 基准）。基础裁剪/折叠阈值 $T_{\mathrm{base}} > 0$ 随水位连续收缩：

   ```math
   T_{\mathrm{eff}}(r) = T_{\mathrm{base}} \cdot \mathrm{clamp}\!\left(1 - k \cdot \frac{r - r_{\mathrm{low}}}{r_{\mathrm{high}} - r_{\mathrm{low}}},\; s_{\min},\; s_{\max}\right) \qquad \text{式(15)}
   ```

   约束为 $0 \le r_{\mathrm{low}} < r_{\mathrm{high}} \le 1$、$k > 0$ 且 $0 < s_{\min} \le 1 \le s_{\max}$（典型参考值：$r_{\mathrm{low}} = 0.18$、$r_{\mathrm{high}} = 0.42$、$k = 0.8$、$s_{\min} = 0.25$、$s_{\max} = 1.5$）。在**有界低水位静默区**（$`r < r_{\mathrm{low}} \land T_{\mathrm{new\_fold}} < F_{\mathrm{deadzone\_max}}`$，例如 $r < 18\%$ 且净新增体量 $< 60\text{k}$ tok，防止百万级超长窗口在低占用下放任逾十万 Token 无序膨胀），原则上抑制重型 LLM 换页（除非撞上多图/重复风暴），仅靠零 LLM、低 KV 折损（`0.25` vs. `0.75`）的轮内瘦身清理 `superseded` 与超大 `OBSERVATION` 载荷。

2. **三正交因子节点保留价值与水线分级退化**：对最小消费滞后（如最近 `2` 步）之外的每个候选节点 $e$，在 `<1 ms` 内由三个正交节点因子计算确定性保留价值 $V(e)$，并与可回收 Token 体量（联合式(15)全局压力 $r$）组成四维淘汰调度优先级：

   ```math
   V(e) = W_{\mathrm{sem}}(e) \cdot W_{\mathrm{age}}(\Delta T, \Delta S) \cdot W_{\mathrm{live}}(e), \qquad \mathrm{EvictPriority}(e) = \frac{\mathrm{ReclaimableTokens}(e)}{\max(\epsilon,\; V(e))} \qquad \text{式(16)}
   ```

   其中 $\epsilon > 0$（如 $\epsilon = 10^{-3}$），$\Delta T \in \mathbb{Z}_{\ge 0}$ 为节点 $e$ 距今已完成的真人轮次数，$\Delta S \in \mathbb{Z}_{\ge 0}$ 为轮内落后工具步数：
   - **语义角色权重** $W_{\mathrm{sem}}(e)$：`superseded` 覆盖状态/重读旧副本（`0.05`）＜ 大日志/扫描（`0.4`）＜ 常规代码读取（`0.8`）＜ 报错栈/测试失败/`diff`（`1.3`）＜ `PLAN_ARTIFACT` 与活跃状态（`1.8–2.0`）。
   - **轮次与步距双尺度衰减** $W_{\mathrm{age}}(\Delta T, \Delta S) \in [0.10, 1.0]$：定义严格单调的非增乘积 $W_{\mathrm{age}}(\Delta T, \Delta S) = W_{\mathrm{turn}}(\Delta T) \cdot W_{\mathrm{step}}(\Delta S)$，其中跨轮项 $W_{\mathrm{turn}}(0) = 1.0$、$W_{\mathrm{turn}}(1) = 0.75$、$W_{\mathrm{turn}}(\Delta T) = \max(0.25,\, 0.65 - 0.10 \cdot \Delta T)$（$\Delta T \ge 2$，**同步作用于老化助手文本**，防止久远闲聊虚抬 SNR），轮内步距项 $W_{\mathrm{step}}(\Delta S) = 1.0$（$\Delta S \le 2$）、$0.95 - 0.10 \cdot (\Delta S - 3)$（$3 \le \Delta S \le 6$）、$0.40$（$\Delta S > 6$），消除 `keepRecentToolResults=4` 处的突变悬崖。
   - **活跃锚点存活度** $W_{\mathrm{live}}(e)$：复用 `recall.js` 的 `extractCodeAnchors` 比对当前用户消息与最近 `3` 步助手调用中的文件路径/符号锚点：命中热工作集则获 `1.4×` 保活加成，若同文件已被后续重读或覆写则降至 `0.1×`。
   - **水线截止式分级退化**：按 $\mathrm{EvictPriority}(e)$ 降序处理，逐级退化（Level 0 原文 → Level 1 结构化纲要/按比例保留头尾 → Level 2 针对 `superseded`/高龄大日志的 1 行定位符），**一旦本批释放量使压力或噪声回到目标水线即刻停手**，避免无差别陪绑误杀。

3. **年龄与语义加权 SNR 及 Token 预算尾窗**：

   ```math
   \mathrm{SNR}_w(\mathrm{shadow}) = \frac{\sum_{e \in \mathrm{shadow}} T_{\mathrm{sig}}(e) \cdot W_{\mathrm{age}}(e) \cdot W_{\mathrm{sem}}^{\mathrm{sig}}(e)}{\max\big(1,\; \sum_{e \in \mathrm{shadow}} T_{\mathrm{total}}(e)\big)} \qquad \text{式(17)}
   ```

   对每个节点 $e \in \mathrm{shadow}$，满足 $T_{\mathrm{sig}}(e) \ge 0$ 与 $T_{\mathrm{total}}(e) = T_{\mathrm{sig}}(e) + T_{\mathrm{noise}}(e) \ge T_{\mathrm{sig}}(e)$，$W_{\mathrm{age}}(e) \equiv W_{\mathrm{age}}(\Delta T(e), \Delta S(e)) \in (0, 1]$，且采用归一化信号语义权重 $W_{\mathrm{sem}}^{\mathrm{sig}}(e) = \min\!\big(1,\, W_{\mathrm{sem}}(e) / W_{\max}\big) \in [0, 1]$（经上界 $W_{\max}$ 归一化并封顶 `1.0`，从代数上保证 $\mathrm{SNR}_w(\mathrm{shadow}) \in [0, 1]$ 可直接代入式(13)进行比较）。固定 `keepRecentTurns=2` 与 `subTurnMinStep=12 / retainTailSteps=6` 泛化为“**最小结构保护 + Token 预算封顶**”：跨轮换页硬保最新 `≥1` 个真实用户轮，并在 $\min(24\text{k},\; 0.10 \cdot \mathrm{contextWindow})$ 预算内尽量多留最近完整轮（上限 $K_{\max}$ 轮，如 $K_{\max} = 6$）；`sub-turn` 触发改为 `(step × 体量)` 联合包络（`(step ≥ 6 ∧ spanTokens ≥ 35k) ∨ (step ≥ 12 ∧ weightedNoise ≥ T_sub(r)) ∨ capRatio ≥ θ_cap`，其中 `spanTokens` 为活跃轮体量、`weightedNoise` $= \sum_{e \in \mathrm{shadow}}(T_{\mathrm{total}}(e) - T_{\mathrm{sig}}(e)W_{\mathrm{age}}(e)W_{\mathrm{sem}}^{\mathrm{sig}}(e))$、$T_{\mathrm{sub}}(r)$ 按式(15)由基准 `40k` 弹性伸缩），尾部保留在保证 `≥3` 个平衡步基础上按 Token 预算自适应伸缩，并随换页物化当轮未结 `Tier 0.5` 规划快照。

4. **KV Cache 回本摊销门控**：直接衔接第 8.5 节 `computeKvAwareRoi`，在非强熔断区间触发重型 LLM 换页前须满足正净节省（$\Delta_{\mathrm{save}} = T_{\mathrm{fold}} - \hat{T}_{\mathrm{after}} > 0$）且预估回本步数受控：

   ```math
   \hat{S}_{\mathrm{break\_even}} = \begin{cases}
   \dfrac{\hat{C}_{\mathrm{distill}} + 0.75 \cdot \hat{T}_{\mathrm{after}}}{\Delta_{\mathrm{save}}} \le H_{\max}, & \Delta_{\mathrm{save}} > 0 \\[8pt]
   +\infty \text{（推迟）}, & \Delta_{\mathrm{save}} \le 0
   \end{cases}
   \quad \text{（当 } r < \theta_{\mathrm{warn}} \text{ 时生效）} \qquad \text{式(18)}
   ```

   其中 $\hat{C}_{\mathrm{distill}} \ge 0$ 为预估蒸馏成本、$\hat{T}_{\mathrm{after}} \ge 0$ 为预期摘要后体量、`0.75` 为对齐 `computeKvAwareRoi` 的 KV 前缀惩罚系数（典型 $H_{\max} \in [6, 8]$、$\theta_{\mathrm{warn}} \in [0.32, 0.35]$）。若在中等水位下预计收益 $\Delta_{\mathrm{save}} \le 0$ 或需超过 $H_{\max}$ 步方能回本，则推迟重型换页。**重要实证修正（见 §8.9）**：式(18) 初版曾假定轮内工具瘦身（`pruner.js`）仅承受 `0.25` 的低 KV 折损，但 v0.8 的精确 LCP KV 计费实验证伪了该简化假设——在 90% 缓存读折扣 + 1.25× 缓存写溢价（$R = 12.5\times$）模型上，中段原地瘦身同样会击穿整段热后缀，必须纳入统一的 KV 改写回本门控。

### 8.9 v0.8 / Resido v0.5.0 工程闭环修正：精确 KV 前缀重建门控与 Schema v12 真实遥测

在构建零 PII 公开 8 场景精确最长公共前缀（LCP）KV Cache 美元计费基准（`eval/public_bench.mjs`）的过程中，我们捕获到两个此前被 Raw Token 节省率掩盖的深层物理缺陷，并在 **Resido v0.5.0** 中完成根因修复：

1. **证伪“轮内瘦身低 KV 惩罚”假设与统一改写回本真源（`evaluateKvMutationRoi`）**：
   设模型缓存写/读单价比为 $R = c_w / c_r$（DeepSeek-V3 $3.86\times$、GPT-4.1 $4.0\times$、Claude Sonnet 4 $12.5\times$）。当轮内瘦身原地替换表面第 $k$ 个节点回收 $S$ token 时，其后全部已热后缀 $U_{\mathrm{suffix}} = \sum_{j > k}\mathrm{tok}(j) + \mathrm{afterTok}(k)$ 将全部失效并支付冷写溢价。实验证实：缺少前缀门控的 v0.5 初版虽将净 Prompt Token 压降 `-52.3%`，却使 KV 命中率从 `87.4%` 跌至 `49.2%`，导致 Claude Sonnet 4 账单反升 `+34.9%`（`$10.158` vs. `$7.529`）。为此，我们在 `@resido/core/tokens.js` 建立跨 `snr.js` 与 `pruner.js` 共享的唯一真源 `evaluateKvMutationRoi`：

   ```math
   \alpha(r_{\mathrm{kv}}) = \begin{cases}
   0, & r_{\mathrm{kv}} < 0.05 \text{（无 Prompt Cache）} \\
   r_{\mathrm{kv}}\!\left(1 + 3.0\, r_{\mathrm{kv}}^2\right), & r_{\mathrm{kv}} \ge 0.50 \text{（热缓存凸惩罚）} \\
   0.10 + 0.35\, r_{\mathrm{kv}}, & \text{其余（无实测回退 } 0.35\text{）}
   \end{cases},
   \qquad
   H_{\mathrm{mut}} = \frac{\alpha(r_{\mathrm{kv}})\cdot U_{\mathrm{suffix}} + C_{\mathrm{distill}}}{\max(1,\, S)} \qquad \text{式(19)}
   ```

   - **轮内 KV 前缀门控与热缓存单次清仓**：`selectPrunableToolResults` 在单趟扫描中精确累计表面后缀和 `suffixFrom[i]`；热缓存态下（$r_{\mathrm{kv}} \ge 0.50$）若 $H_{\mathrm{mut}} > H_{\mathrm{prune}}$（默认 `3` 步）且未达高压大批量穿透线（$r \ge 0.40 \land S \ge 24\text{k}\cdot\text{scale}$ 或紧急墙 $r \ge 0.75$），则延后攒批（`reason="kv-prefix-deferred"`）；一旦决定支付前缀重建成本，则单次清完所有低效用 `BULK` 与 `superseded` 节点（`drainBulkOnPrune=true`），彻底消除“留 35% 尾气 2 步后再次击穿 KV”的抖动，同时坚守 `waterlineHighValueRatio` 保护 `HIGH_SIGNAL` 与 `PLAN_ARTIFACT`。
   - **修复“换页后单步缓存失明”缺陷**：原在线探针仅读最新 1 条助手 `usage.cacheHitRatio`，导致任意一次换页/瘦身或大工具追加后的下一步瞬时读率跌至 `< 5%`，反被误判为“厂商未开启缓存”而触发连环误瘦身。`measureSurfaceUsage` 升级为追踪最近 6 步会话峰值 `recentPeakCacheHitRatio`，同时为 `snr.js` 的 `coldStart` 与 Arm 3 容量兜底补齐热缓存低水位保护，并将轮内 `image/offload` 优先与文本 Prune 同批合流。

2. **Schema v12 闭环真实遥测与全局 SSOT 工程治理**：
   - **实测后置信噪比 `snr_after`**：`distill.js` 与 `pruner.js` 在换页/瘦身落盘后即时调用 `measureSpanSnr` 实测并持久化 `checkpoints.snr_after`，彻底消除历史 `sawtoothHistory` 的后置盲区（未实测历史行严格显示 `null`，绝不编造合成涨幅）。
   - **3 步滑窗回读误杀检测（`re_read_misses`）**：`pruner.js` 记录本批被截断的规范化文件路径（`re_read_targets_json`），在随后 3 步内扫描新增助手 `read_file`/`view_file` 调用（排除写/改文件调用且按路径去重），一旦命中刚被瘦身的同一文件即原子递增 `checkpoints.re_read_misses`，首次实现线上可观测的 False-Prune 惩罚闭环。
   - **全局唯一真源（SSOT）**：全仓设置默认值与合法钳制边界统一由后端 `DEFAULT_*_CONFIG` 与 `GET /api/resido/v2/settings`（`defaults + bounds`）单点下发，彻底消除前后端双写与死旋钮。

### 8.10 v0.9 / Resido v0.7–v0.8 理论深化：四维最优停时、前缀收敛收益不变式与非紧急异步无感换页

> **状态声明**：本节实证数据来自本机生产会话与离线反事实回放（已验证）；对应的 Wave 18 运行时代码门禁待审阅批准后实施。

在 1M 超大窗口、`deepseek-v4-flash` 真实生产运行（`session-e610` 尾部 `13,668` 条事件 / `1,882` 步毫秒级 `stream[0].time` 与 `audit.jsonl` 全量 `482` 次真实换页）上进行的法证分析，推翻了“冷 Prefill 本身拖慢 5–15 秒”的直觉假设，并揭示了此前被均值指标掩盖的两个真正延迟元凶与一个隐蔽的“前缀收敛后 KV-ROI 旁路”漏洞：

1. **1,882 步真机毫秒级法证与双真凶定位**：
   - **冷 Prefill 并非主因（证伪）**：换页后第 1 步虽使未缓存输入跃升 35×（`1.1K → 46.7K`，极端 `60K+`），但在高吞吐 `deepseek-v4-flash` 上实测纯 LLM TTFT 仅从 p50 `848 ms`（avg `931 ms`）变为 `816–895 ms`（avg `976–989 ms`），净增仅 `~45–90 ms`；反之，稳态热缓存 TTFT 随总上下文 `totIn` 单调恶化（`<80K`: `770 ms` → `200K+`: `1,061 ms`，每步慢 `+291 ms`）。且相邻两次换页真实间隔 `p50 = 36` / `avg = 41` 步，总缓存命中率高达 `97.62%`——证明**一刀切“大窗低水位禁折”反而会让稳态每步变慢且多付缓存读费**。
   - **真凶 A — 预蒸馏未命中同步卡顿长尾**：`N = 482` 次换页中，`preDistill=miss` 占 `79/482`（`16.4%`），其中 **`78/79` 耗时 `≥ 3s`（`p50 = 10.8s`、`p90 = 15.5s`、`max = 18.5s`）**，对比命中态 `p50 = 3 ms` / `foldStall = 47 ms`；且 **`100%`（`78/78`）均发生在 `< 38%` 窗口占用下**。
   - **真凶 B — 换页后思维链重思考膨胀（Decode Expansion）**：换页后第 1 步（`postFoldTool`, `N = 44`）的自回归 `reasoningChunks` 中位数暴涨 **`+83%`**（`150 → 275`）、`outputTokens` 均值涨 **`+40%`**（`713 → 1,000`），串行 `decodeMs` 抬升 **`+776 ms`**（p50 `1,247 → 2,023 ms`，p90 `+1.9s`，全步 `wallMs` p90 从 `6.95s` 拉长至 `16.75s`）。

2. **根因揭示：`diagnoseSubTurnPreMatch` 前缀收敛导致 KV-ROI 旁路失真**：
   对 `audit.jsonl` 全量 `482` 次换页按 `preDistillHit` 分层后呈现出决定性证据：

   | 分层 | 样本数 | `snrFold / beforeTokens` (p50 / p90 / max) | 几何收益比 $\eta = \frac{L_{\mathrm{saved}}}{L_{\mathrm{saved}}+L_{\mathrm{tail}}}$ (p50) | 低收益折 $\eta < 0.50$ | `llmMs ≥ 3s` 同步卡顿 |
   |---|---:|---:|---:|---:|---:|
   | `preDistill = miss` | 79 | **`1.00 / 1.00 / 1.00`** | **`0.70`** | **`0/79 (0.0%)`** | **`78/79` (p50 `10.8s`)** |
   | `preDistill = hit` | 403 | **`1.38 / 1.67 / 2.78`** | **`0.50`** | **`189/403 (46.9%)`** | `7/403` (p50 `3 ms`) |

   **精确根因**：`diagnoseSubTurnPreMatch` 采用宽松的合取跳过条件 `if (seqRatio < 0.5 && noiseRatio < 0.55)`，导致只要旧缓存覆盖了一半节点数（即使尾部刚涌入巨量噪声、`noiseRatio` 远低于 `0.55`），就会在 **KV-ROI 门控放行之后** 将 `shadow` 强行收缩 `1.38×–2.78×`，把大量本已可折叠的噪声倒回失效尾部，使实际回本步数 $H_{\mathrm{real}}$ 相对门控估计 $H_{\mathrm{est}}$ 膨胀 **`1.78×`（p50）～ `2.62×`（p90）**（`H_real` p50=`10.46`、max=`48.13`），并制造了全部 `189` 次 `tail > saved` 的低效换页。

3. **四维联合最优停时与非紧急异步无感换页（式 20–21）**：
   将一次换页形式化为带切换成本的更新报酬（Renewal-Reward）最优停时问题，同时耦合 **(1) 读/写/蒸馏美元成本**、**(2) 稳态 TTFT 收益 vs. 同步停顿 $T_{\mathrm{stall}}$ 与重思考膨胀 $\Delta T_{\mathrm{rethink}}$**、**(3) 注意力衰减（Context Rot）甜蜜带** 与 **(4) 提交前缀真实几何收益比 $\eta$**：

   ```math
   \eta(\mathrm{shadow}_{\mathrm{commit}}) = \frac{L_{\mathrm{saved}}}{L_{\mathrm{saved}} + L_{\mathrm{tail}}} \ge \eta_{\min}
   \qquad \text{（}\eta_{\min}=0.50\text{，高写惩罚模型 }0.55\text{；当 }r < \theta_{\mathrm{sync}} = 0.38\text{）} \qquad \text{式(20)}
   ```

   ```math
   \text{Async-Only-Until-Wall:}\quad
   r < \theta_{\mathrm{sync}} \implies \mathrm{commit}\iff
   \mathrm{preDistillHit} \land \eta_{\mathrm{post\text{-}snap}} \ge \eta_{\min} \land H_{\mathrm{post\text{-}snap}} \le H_{\max}
   \qquad \text{式(21)}
   ```

   - **离线反事实回放验证（Wave 18 决策依据）**：
     - 在 `482` 次真实生产换页上：式(21) 将 `≥ 3s` 同步蒸馏卡顿从 **`78 → 0`（`-100%`）**，并延迟合并 **`188/482`（`39.0%`）** 低收益比（$\eta < 0.50$）折叠；
     - 在 `eval/public_bench.mjs` 8 场景 × 3 模型精确 LCP 计费矩阵上：叠加 V4（$\eta \ge 0.50$ + 非紧急 `< 0.38` Async-Only）使 Claude Sonnet 4 由 `\$8.036 → \$8.015`（`+6.5%`）、KV 命中率由 **`74.7% → 76.8%`（`+2.1pp`）**、总换页次数由 **`11 → 10`**，且 DeepSeek-V3（`\$0.775 / -18.8%`）、GPT-4.1（`\$5.727 / -17.2%`）、`wallHits = 13`、`RR-Miss = 0/4` 与 `PCR / CSR / Recall@4 = 100%` 均保持稳定无退化。

---

## 9 理论与复杂度分析

**（1）每回合与触发探测开销**：算法 1/2 对新增事件增量执行，向量化 $O(|e_t|)$、评分 $O(|A_t| \cdot |M|)$ 的点积可用 ANN 索引近似；v0.5 的 SNR 触发评估（`measureSpanSnr` + `evaluateSnrTrigger`）仅遍历当前表面活跃节点一次（$O(|\text{surface}|)$），且重复检测采用 $O(1)$ 首尾抽样指纹，对多 MB 工具输出亦保持稳态 `<1 ms`、零 LLM 探测成本。仅在三维触发器命中时发起一次异步 LLM 增量蒸馏，且全程处于非阻塞异步路径。

**（2）在线读写与召回延迟**：v2 进程内 `node:sqlite`（WAL + FTS5）将在线读取延迟压降至亚毫秒—低毫秒级（4 联核心查询 ~1.7 ms，`gate` 6 判据守门 ~1–2 ms）；离线/扩展图层下 BM25 与向量检索为 $O(\log n)$ 级，RWR 在限制子图（top-$m$ 节点、10~20 次迭代）上为 $O(|E_{\mathrm{sub}}|)$ [15]。

**（3）漂移控制**：常驻状态是有损压缩的产物，其误差来源为蒸馏错误与环境变化。v0.5–v0.6 以 **`Tier-0a/0b` 宪法不变量 + Delta v2 差分 + 人工锁定不可覆盖 + 换页 Diff 可见 + 内存 $O(1)$ 原文溯源 + 双态零拷贝一键回滚**补齐在线防漂移与纠偏闭环；后台梦验抽样校验使单条错误的存活概率随巩固轮次指数衰减（$(1-p)^n$），指针哈希校验将"无声漂移"变为"显式不匹配告警"。

**（4）换页的最坏情形**：被淘汰原子可经指针在 $O(1)$ 次检索内恢复，故算法 3 的最坏代价为召回延迟而非任务失败；对 `CONSTRAINT` 与人工锁定区块的结构性豁免与 `gate` 出站强校验使 $\lambda_2$ 项（约束违反）趋近于零——这是本设计区别于一切阈值摘要方案的关键点。

**（5）注意力收益**：设治理后常驻层占原始历史的比例为 $\rho$（工具密集型工作流经验值 `0.02–0.25`，纯文本文档流约 `0.2–0.4`），则注意力浪费 $W$ 的直接下降约为 $(1 - \rho)$，且通过 SNR 触发机制在单轮工具噪声爆发后即时清理、在短问答高密区保持原文不折，同时消除了"过迟清理导致的注意力稀释"与"过早折叠导致的精度损失"两端浪费（第 10 节量化）。

**（6）过程控制状态空间上界与复杂度（v0.7 理论分析）**：按式(14)对 `STATE_MUTATION` 流执行状态归约仅需单趟 $O(|\text{surface}|)$ 扫描（零 LLM 开销），可将 $k$ 次连续变更产生的 $O(k \cdot m)$ 历史调用体积收敛为 $O(m_{\mathrm{active}})$ 唯一最新投影（且最新变更仍在尾窗内时附加开销为 `0`），在避免 `preserve-crosses-shadow` 折叠死锁的前提下将过程连续性损失项 $\lambda_4$ 结构性压低。

**（7）弹性多因子打分与 KV 前缀稳定性（v0.7 理论分析）**：在 $N = |\text{surface}|$ 节点上计算 $V(e)$ 与水线优先排序的时间复杂度为 $O(N \log N)$（典型长会话内存计算耗时 `<1–2 ms`）；由于水线批量淘汰与 KV 摊销门控（式(15)–式(18)）仅在批量/冷却窗边界生效，不会引发逐轮散点改写导致的前缀缓存抖动，同时硬容量天花板熔断 $r \ge \theta_{\mathrm{cap}}$ 保证了最坏情况下的窗口安全边界。

**（8）前缀收敛后收益不变式与非紧急异步停时保障（v0.9 理论分析）**：在式(20)–式(21)约束下，对拟提交的 `shadow_commit`（无论是否经历预蒸馏前缀收敛）执行二次 $\eta_{\mathrm{post\text{-}snap}}$ 与 $H_{\mathrm{post\text{-}snap}}$ 校验仅需 $O(1)$ 算术运算（复用既有区间度量结果），消除“门控按全 span 放行、提交按缩水前缀击穿 KV”的状态分裂；在 $r < \theta_{\mathrm{sync}}$ 区间内同步蒸馏等待严格有界为 `0`，而当 $r \ge \theta_{\mathrm{sync}}$（逼近硬墙）时仍允许同步兜底，确保最坏情况下的上下文安全性不退化。

---

## 10 评测方案与多阶段实测结果

### 10.1 评测指标、基线与基准

**指标**：
- **AUR 注意力利用率**：对常驻条目逐一消融（遮蔽后重放任务），统计对最终输出有影响的条目 token 占比；
- **CSR 约束存活率**：首轮埋入 $m$ 条约束，第 $N$ 轮检查遵守率（金丝雀探针 [17]）；
- **Recall-P/R@k 与 FPR**：线索召回的精确率、召回率与误触率（标注集）；
- **DR 漂移率**：连续多阶段蒸馏中早期金丝雀事实被篡改或丢失的比例（亦可用后台梦验抽检修正条目占比衡量）；
- **TSR 净 Token 节省率**：扣除 Resido 自身蒸馏输入/输出消耗后的净节省比例，即 $1 - (\text{治理后上下文 Token} + \text{蒸馏自身消耗}) / \text{全量上下文 Token}$；
- **触发精确度（v0.5 新增）**：含冷启 A 误触发率（期望 `0%`）、冷启 B 首轮唤醒率（期望 `100%`）、高 SNR 短对话误折率（期望 `0%`）及单轮工具风暴响应轮次（期望 `≤1` 轮）；
- **过程连续性与弹性触发指标（v0.7–v0.8 / Resido v0.4–v0.5 已落地实测）**：包含多步 `todo_write`/规划任务在经历 `sub-turn` 或跨轮换页后的 **计划续接率（PCR）** 与 **尾部悬空待办率（DTR）**、**低水位误触发率（LP-FTR）**、**精确 LCP KV Cache 命中率与多模型美元账单（DeepSeek-V3 / Claude Sonnet 4 / GPT-4.1）**、**3 步滑窗回读误杀率（Re-read Miss Rate）**，以及兼容 **LongMemEval-S [36]** 的 **陈旧事实污染率（Stale-Fact Exposure）** 与 **洁净准确率（Clean Accuracy = Answer ∧ ¬Stale）**；
- **任务成功率**：端到端任务完成质量（对照基线不降为及格线）。

**基线**：① 全量上下文（`raw-full`）；② 官方 50% 墙压缩（`official-50%-wall`）；③ 固定轮次触发（`cadence-6`）；④ 滑窗（`sliding-window`）与通用散文摘要（`naive-summary`）；⑤ 历史版本 `resido-v0.6-legacy`；⑥ 五项单模块系统消融（去 Tier 0.5 / 去语义水线 / 去窗口弹性与 KV 门控 / 去轮内 Pruner 与多模态卸载 / 去 FTS5 Push 召回）。

**基准**：LongMemEval-S [36] 兼容适配器与内置 60 题零 PII 工程测试集（`eval/longmem_bench.mjs`）、8 场景公开零 PII 精确 KV 计费与消融套件（`eval/public_bench.mjs`），以及独立剥离于 [`eval/`](../../eval/) 目录的真实工程会话回放与真网 LLM 对照套件（对比文献中 LoCoMo [10]、MemBench [11]、MemoryAgentBench [12] 评测范式）。

**真实环境验收（v0.3 活体证据原则）**：函数测试之外，每项能力须在真实会话运行中产生可查的执行事件方可判定实现；混沌测试随机注入主题切换/写失败/进程 kill，红线指标（约束块丢失率=0、写回崩溃恢复率=100%、事件流零缺轮）为零容忍项。

### 10.2 v0.4 三阶段验收实测结果（2026-11）

| 项目 | 结果 | 口径/依据 |
|---|---|---|
| 场景验证 T1–T8（首轮） | TSR `78.3%`、CSR `100%`、召回命中 `100%`、梦验检出 `100%`（阈值滑窗基线 CSR `0%`） | 合成 24 轮工程会话 + 三基线对照 |
| 真实会话 token 节省 | `81.9%`（`21,442 → 3,881`）；校准后 `92.9%–99.3%`（随会话规模而异） | 9 个真实会话基准 |
| 端到端活体验证（Gate 0） | 折叠事实探针：实验臂（工作集+召回块）无提示全对（4 指标+基线结论，正确引用 `ptr=seq99`），对照臂（纯工作集）全部弃答——归因成立 | 双臂 LLM 在环，干净历史会话 |
| 召回延迟 | `109 ms` @ 3,000 原子（词元/向量入库缓存后） | 单元性能测试 |
| 门控级联（Gate 2） | `p50=29.8 ms` / **`p95=34.8 ms`** @ 3,000 原子（`<200 ms` 预算）；真实会话 5 问 A/B：平铺命中 ⊆ 级联、重叠均值 `7.6/8+`，**等价不劣化** | `ab_flat_vs_cascade` 真实会话明细 |
| `focus_cache` 快路径 | **`131×`**（`14.2 µs` vs 冷路径 `1,857 µs`），LRU-K ≤ 2 只读余温 | 3,000 原子图基准 |
| 社区软层级 | 标签传播 1,000 原子 / 3,549 边 `0.005 s`、53 社区（Leiden 探测式升级） | 千级性能测试 |
| 主题判定器 | 种子集（12 事件）阈值校准：`P=0.706` / `R=1.0` / `F1=0.828`（`enter=0.65 / exit=0.60`，108 组合扫参） | `switch_eval` 种子集 |
| 混沌红线（Gate 1/2） | 约束丢失=`0`、出站拦截率=`100%`、写失败恢复率=`100%`（无半写）、事件流零缺轮 | `chaos_test` 随机注入 |

### 10.3 v0.5 / v0.6 生产重构、真网 LLM 与五臂对照实测结果（2026-12）

| 项目 | 结果 | 口径/依据 |
|---|---|---|
| SQLite 单库底座与全链路零 Python 化 | Schema v7–v10（`WAL + FTS5 + 自动 WAL TRUNCATE`）启动初始化 **`4 KB / 27.48 ms`**；彻底清除 15,764 个 v1 碎文件（释放 209.52 MB）及插件内 2,200+ 行遗留代码；`index.js` 在 v0.5 阶段精简至 264 行入口（截至 v0.3 演进为 381 行模块化入口）；**全部 7 个 `resido_*` 工具（含 `resido_report`、`resido_ingest` 等）在无 `cl.py` 沙箱中 100% 纯 Node + SQLite 跑通** | `smoke_v44`–`smoke_v54` |
| 必保留项直读与守门延迟 | `mustkeep.js` 冷读 **`4.46 ms`** / 缓存命中 **`<0.1 ms`** 且按 `sessionId`/`cwd` 作用域隔离；v2 `gate` 经零拷贝扫描与有界采样优化，1.5 MB 重载下稳态 **`3.60 ms`**；**真机实测 `avg=0.68–0.94 ms`、`p95=1 ms`、零超时，重启接入新会话后零 `suboptimal` 假阳性** | `smoke_v48`、`smoke_v53`、真机生产库 |
| 跨轮 SNR 换页、并发避让与原地去重 | `measureSpanSnr` 稳态 **`0.351 ms`**（零 LLM）；真机实测连续两轮 LLM 蒸馏分别实现 **`185,543 → 1,648 tok（-99.1%）`** 与 **`sub-turn 105,705 → 1,617 tok（-98.5%）`**（单会话 36 秒内接力净省 **287,983 tok**）；`pruner` × `distill` 共享在途锁消除自造 `surface-changed` | `smoke_v47`、`smoke_v50`、真机生产库 |
| 零干预自动保护、项目域隔离与冷会话导入 | 在 `user_locked=0` 下自动回填保护存量硬约束，并在真实长会话跨 3 轮后自动将 **3 条核心工程红线**晋升为 `scope='project'` 且精准绑定 `project_key`（同项目继承 100%、异项目串味 **`0.0%`（0 条）**）；`discoverColdSessions` 仅 **`3 ms`** 零解压扫描出 20 个未接管历史 `.jsonl.zstd` 会话 | `smoke_v54`、`smoke_v55`、真机实测 |
| 后台预蒸馏与超长单轮分段换页 | 阅读空窗只读预蒸馏实现下轮 **`<30 ms` 零等待命中**且支持在途 Promise 合并；`selectSubTurnShadowSpan` 置顶保留 `〔本轮原始诉求〕`，配合 35s 超时防失忆护栏稳态压平单轮长任务峰值 | `smoke_v51`、`smoke_v53` |
| Push 自动召回与子代理 Push-First 治理 | `recall.js` 均耗时 **`1.03–2.01 ms`**，真机首次命中（`2.62 ms`，108 tok）闭环引用 `cited=1`；`subagent.js` 自动注入 ≤900 tok 同项目父工作集并去重回流 `subagent-settled` | `smoke_v48`、`smoke_v52`、`smoke_v53` |
| 独立离线五臂真实轨迹对照评测 | 4 条真实长会话（118 轮 / 4,995 模型步）五臂只读回放：跨轮 SNR + 轮内瘦身（Iter 4）较全量净省 `91.9%`，叠加**超长单轮分段换页（Iter 6）后较全量净省 `98.4%`**（`220.7M` vs. `13.41B` 累计消耗含蒸馏，**较 Iter 4 再省 `79.7%`**）；50% 上下文墙撞墙步由 **`4,938` 降至 `532`（较 `raw-full` -89.2%；较 Iter 4 的 `4,172` 降幅 `-87.2%`）**；最严峻 `Iter 4` 峰值 `session-9ffc5792` 由 `867,733` `[Iter 4]` 压降至 **`110,775 tok`（-87.2%；vs. `raw-full` `3,538,190 tok`）**；约束金丝雀存活率 **CSR `100.0%`**（`cadence=6` 仅 `51.2%`）、零过早折叠、Push 召回 **`Recall@4 = 91.7% / FPR = 0.0%`** | [`eval/replay_bench.mjs`](../../eval/replay_bench.mjs) |
| 独立三臂问答基准（真网 `deepseek-v4-flash`，42 次调用） | **`resido`（`cl-v2-full`）** 自动机通过 **`12/14`（`85.7%`，Rubric `91.1%`；逐字审计 `13/14` 全对 + 1 题 600 tok 输出帽截断）**，平均 Prompt Token 由 `raw-full` 的 **`12,606` 降至 `2,942`（-76.7%）**，真实 p50 延迟由 **`3,289 ms` 降至 `2,607 ms`（-20.7%）**；`official-compaction` 通用摘要自动机仅 **`4/14`（`28.6%`，Rubric `33.3%`；扣除失忆保守拒答后工程题 `0/13`）**；消融：Day-0 60×3 KB 洪流首尾锚定 **`3/3 vs 0/3`**、140 tok 极紧预算 Tier-0b 留存 **`2/2 vs 0/2`**、跨项目串味率 **`0.0%`** | [`eval/live_llm_eval.mjs`](../../eval/live_llm_eval.mjs) (`live_llm_eval_2026-12-04T15-06-59.json`) |
| 端到端连续蒸馏抗漂移与总成本账本（`deepseek-v4-flash`，零预填记忆） | 3 阶段连续压缩/蒸馏 + 6 金丝雀 DR + 10 题 E2E 问答：① **`resido-delta`（`cl-v2-delta`）** 达成 **`10/10`（`100.0%`，Rubric `100.0%`）**、**`DR = 0.0%`**、**扣除全部 `5,749` 蒸馏开销后净总省 `83.8%`**（`15,217` vs. `94,027 tok`），累计蒸馏 `8,972 ms`（Stage 3: `2,759 ms` / 672 字符，Push 命中 3 次）；② **`resido-full-rewrite`（`cl-v2-full-rewrite`）** 仅 `7/10`（`70.0%`）、发生真实漂移 **`DR = 16.7%`**、Stage 3 膨胀至 `8,816 ms`（**3.2× 慢**）；③ **`official-live-summary`** `9/10`（`86.1%` 净省），但已丢失“推翻 Redis 的原因”且漏失外部 `mustKeep`；④ **`raw-full`** `9/10`（`94,027 tok`） | [`eval/e2e_drift_eval.mjs`](../../eval/e2e_drift_eval.mjs) (`e2e_drift_eval_2026-12-05T01-28-30.json`) |
| v0.6 / Resido v0.2–v0.3 加固、Schema v2、多模态、零拷贝与有界持久化 | Schema v11（`supersedes_id` + 实测 `usage`/KV-ROI + `pre_fold_seq`/`rollback_kind`）、严格 6 槽工作集 Schema v2（单槽基数帽 + `retire` 抗僵尸 + `officialMode="structured-schema"` + MCP 规范别名与 `schema` JSON）、四层有界持久化（`checkpoints` 分级载荷瘦身 + 僵死会话归档 + `auto_vacuum = INCREMENTAL`）；跨 LLM `@resido/core/media` + 原生 `image/offload` + 当轮用户图硬保护；全平台零拷贝 Zstd 帧级回滚在 75.54 MB 真机生产日志副本上实测 **`23.2 ms`** / 尾部差分 **`303.2 KB`（-99.61%）** | `smoke_v44`–`smoke_v68` + `smoke_mcp` |
| v0.7 / Resido v0.4.0 执行状态分层、语义瘦身、弹性触发与 MCP Tier 0.5 | 生产落地 `@resido/core/execution`（`Tier 0.5 〔当前执行计划〕` `≤600 tok` + 先物化后清理不变量 + `@resido/mcp` `execution_plan`）、4 级工具语义瘦身（分语言 `thresholdTokens`、`PLAN_ARTIFACT` `≤800 tok` 章节纲要、`superseded` 旧快照回收、$W_{\mathrm{sem}}\!\times\!W_{\mathrm{age}}$ 二因子效用排序 + 双档滞回水线止损）、200k 锚点窗口弹性 SNR + 超大窗 `<18%` 低水位静默 + 软性 KV 回本门控 + `(step≥6 ∧ span≥35k)` 复合早期分段与驾驶舱防假告警。**合成三场景对照**：`todo-refactor-200k` **`PCR 34.2% → 100.0%`**、**`DTR 65.8% → 0.0%`**；`storm-1m` 换页 `9 → 3`、`LP-FTR 88.9% → 0.0%`、`tailUnpaid 2 → 0`、KV 折算净省 **`-1.5% → +18.0%`**。**本机 5 条真实 DSH 长会话回放**（65 轮 / 2,230 次工具调用）：含 12 次 `todo` 的 35 轮 763 步会话 `session-01fe` **`PCR 19.6% → 100.0%`**（丢计划换页 `4 → 0`），且 200k Prompt/KV 净省反升至 `95.0%` / `90.4%`；`1M` 窗口下总换页数 `48 → 31（-35.4%）`、`LP-FTR` `17 → 0（-100%）`。式(17) $\mathrm{SNR}_w$ 离线标定较 Iter 1–4 零增量收益（`KEEP_V07_DEFAULT_DEFER_SNRW`）。CI 全量 **`31/31` 套件全绿**（`smoke_v44`–`smoke_v72` + `smoke_mcp` 36 项断言）+ **`3/3` npm tarball 隔离安装通过** | [`eval/replay_bench.mjs`](../../eval/replay_bench.mjs) + `scripts/run-tests.mjs` + `scripts/verify-tarballs.mjs` + `smoke_v69`–`smoke_v72` + `smoke_mcp` |

| v0.8 / Resido v0.5.0 精确 KV 前缀门控、Schema v12 闭环遥测与公开零 PII 基准 | 落地统一 KV 改写回本真源 `evaluateKvMutationRoi`（式(19)）、6 步峰值 `recentPeakCacheHitRatio` 防失明、热缓存单次 `BULK` 清仓、`tailTokenBudget` 动态尾窗、Schema v12 实测 `snr_after` 与 3 步 `re_read_misses` 闭环检测，以及全局 SSOT 设置治理。**公开 8 场景精确 LCP KV 计费基准**（`npm run bench:public`）：`resido-v0.5` 净省 Prompt Token **`-47.9%`**、撞墙步数 `30 → 13`、KV 命中率较修复前由 `49.2%` 跃升至 **`65.1%`**、Re-read Miss 归零 **`0/4（0.0%）`**、`PCR / CSR / Recall@4` 全达 **`100.0%`**；在 DeepSeek-V3 实测净省美元 **`-19.5%`**（`$0.769` vs `$0.955`）、GPT-4.1 净省 **`-18.5%`**（`$5.633` vs `$6.915`）；在最严苛 12.5× 写/读比的 Claude Sonnet 4 上由修复前的 `$10.158` 压降至 **`$8.386（-17.4%）`**，已低于 `official-50%-wall`（`$9.075`）、`resido-v0.6-legacy`（`$13.230`）与去 Pruner 消融臂（`$8.832`）。**LongMemEval 兼容 60 题基准**（`npm run bench:longmem`，`--offline-oracle`）：`resido-v0.5` 达成 **`100.0%` 洁净准确率（0/15 陈旧污染）** 且 Prompt Token 压降 **`-97.5%`**（`289.5k → 7.1k`），显著优于 `Full-Context`（`75.0%` 洁净率，15/15 陈旧污染）及滑窗/通用摘要（`0.0%`）。CI 全量 **`36/36` 套件全绿**（`smoke_v44`–`smoke_v77` + `smoke_mcp`） | [`eval/reports/public_bench_v0.5.md`](../../eval/reports/public_bench_v0.5.md) + [`eval/reports/longmem_bench_v0.5.md`](../../eval/reports/longmem_bench_v0.5.md) + `smoke_v73`–`smoke_v77` |

**表 10-A：Resido v0.5.0 公开 8 场景 5 臂对照与 5 项单模块消融（精确 LCP KV Cache 计费，一键复现 `npm run bench:public`）**

| 策略臂 / 消融变体 | 净 Prompt Tok (Δ) | KV 命中率 | DeepSeek-V3 $ (Δ) | Claude Sonnet 4 $ (Δ) | GPT-4.1 $ (Δ) | 撞 50% 墙 | LP-FTR | PCR | CSR | Recall@4 | 回读误杀 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `raw-full`（无治理） | 9,753.4k (base) | 87.4% | $0.955 (base) | $7.529 (base) | $6.915 (base) | 30 | 0.0% | 100.0% | 100.0% | 100.0% | 0/4 |
| `official-50%-wall` | 8,716.1k (-10.6%) | 81.1% | $0.999 (+4.6%) | $9.076 (+20.5%) | $7.267 (+5.1%) | 17 | 0.0% | 100.0% | 70.8% | 20.0% | 0/4 |
| `cadence-6` | 7,704.3k (-21.0%) | 82.5% | $0.862 (-9.8%) | $7.665 (+1.8%) | $6.264 (-9.4%) | 21 | 30.0% | 100.0% | 83.3% | 20.0% | 0/4 |
| `resido-v0.6-legacy` | 5,726.2k (-41.3%) | 47.0% | $1.097 (+14.8%) | $13.171 (+74.9%) | $8.076 (+16.8%) | 17 | 21.1% | 78.9% | 100.0% | 100.0% | 1/4 |
| **`resido-v0.5`（全量）** | **5,434.3k (-44.3%)** | **67.8%** | **$0.788 (-17.5%)** | **$8.400 (+11.6%)** | **$5.766 (-16.6%)** | **13** | **0.0%** | **100.0%** | **100.0%** | **100.0%** | **0/4** |
| 消融：去 Tier 0.5 | 5,433.1k (-44.3%) | 67.8% | — | $8.399 | — | 13 | 0.0% | **78.9%** | 100.0% | 100.0% | 0/4 |
| 消融：去语义水线（FIFO） | 4,611.8k (-52.7%) | 49.5% | — | $10.014 | — | 10 | 8.3% | 100.0% | 100.0% | 100.0% | **1/4** |
| 消融：去弹性 SNR 与 KV 门控 | 5,862.1k (-39.9%) | 47.5% | — | **$13.377** | — | 17 | 21.1% | 100.0% | 100.0% | 100.0% | 1/4 |
| 消融：去轮内 Pruner/图卸载 | 6,413.1k (-34.2%) | 73.9% | — | $8.541 | — | 13 | 7.1% | 100.0% | 100.0% | 100.0% | 0/4 |
| 消融：去 FTS5 Push 召回 | 5,434.3k (-44.3%) | 67.8% | — | $8.400 | — | 13 | 0.0% | 100.0% | 100.0% | **20.0%** | 0/4 |

**表 10-B：LongMemEval 兼容 60 题标准化记忆基准（`--offline-oracle`，一键复现 `npm run bench:longmem`）**

| 策略臂 | 答案召回 | 陈旧事实污染（知识更新 15 题） | 洁净准确率（Answer ∧ ¬Stale） | 均题 Token | 总 Token (Δ vs Full) |
|---|---:|---:|---:|---:|---:|
| `full-context` | 100.0% | 100.0% (15/15) | 75.0% | 4,825 | 289.5k (base) |
| `sliding-window`（近 4 轮） | 0.0% | 0.0% (0/15) | 0.0% | 1,268 | 76.1k (-73.7%) |
| `naive-summary` | 26.7% | 100.0% (15/15) | 1.7% | 90 | 5.4k (-98.1%) |
| **`resido-v0.5`（`oracle-meta`）** | **100.0%** | **0.0% (0/15)** | **100.0%** | **126** | **7.6k (-97.4%)** |
| `resido-v0.5`（`zero-meta`） | 55.0% | 0.0% (0/15) | 55.0% | 82 | 4.9k (-98.3%) |

![图 4　Resido 多阶段实测结果总览](./figures/fig4-empirical-benchmarks.zh-CN.svg)

*图 4：Resido 多阶段实测核心指标对比（全部数据直接取自 `eval/reports/`，净节省率均已扣除蒸馏自身 Token 开销）。*

### 10.4 诚实限制与未验证项

1. **多模型与超长周期多阶段连续蒸馏**：已完成 `deepseek-v4-flash` 单模型 14 题三臂实测（42 次调用）与 3 阶段零预填连续蒸馏四臂实测（`DR = 0.0%`，净总省 `83.8%`），但 3 阶段短链路下同模型滚动摘要亦可达 `9/10`，10–30 阶段超长周期与跨模型家族（Claude / GPT / 开源长上下文模型）真实编程任务盲评仍待扩展。
2. **高阶认知层按需触发边界**：当前实测记忆规模（数百条量级）下，增量 Delta v2 + `Tier-0b` 自动保护已将真网连续蒸馏漂移率压至 **`DR = 0.0%`**，表明后台 LLM 梦验、图谱 RWR/Leiden 与在线 Bandit 在中小记忆库上并非瓶颈，应保持极简 SQLite 主干，待跨项目记忆库突破数千条后再按需启用。
3. **超高写/读比缓存模型与长周期真网盲评**：经过 v0.7 / Wave 17 的 Schema v13 实体图/双时态、默认 `toolProfile: "core"`（`+280 tok/step`）与双向冷却精调后，公开 8 场景基准已在 DeepSeek-V3（`-19.1%`，`\$0.773`）与 GPT-4.1（`-17.4%`，`\$5.714`）取得显著真实美元净省，并将 Claude Sonnet 4 费用压降至 **`\$8.042`（`+6.8%` vs 理想无墙基线，KV 命中率 `74.7%`，撞墙步 `30 → 13`）**，远优于官方 50% 墙（`\$9.076`）与 v0.6（`\$13.142`）；LongMemEval 60 题 `--offline-oracle` 亦已将诚实下界 `zero-meta` 提升至 **`95.0%`**（`oracle-meta = 100.0%`，`Stale = 0/15`）。但相比 12.5× 极端定价下永不撞墙、永不过期缓存的 `raw-full`（`\$7.529`）仍存在固有重建下界；跨模型家族 `--live` 500 题官方 LongMemEval-S 真网盲评仍是下一阶段核心工作。
4. **审慎延后子项边界**：§8.8 与 §8.9 的绝大多数机制（含 Tier 0.5、语义水线瘦身、200k 锚点弹性 SNR、跨轮动态尾窗 `tailTokenBudget`、统一 KV 前缀改写门控、Schema v12 闭环 `snr_after` 与 `re_read_misses`）均已在 Resido v0.5.0 完整落地并通过 `36/36` 回归套件实证；仅保留 3 项高复杂度扩展审慎延后：AST/符号锚点存活度 $W_{\mathrm{live}}$、`Tier 0-Ledger` 接入 `gate.js` 以及离线标定零增量收益的式(17) $\mathrm{SNR}_w$。

---

## 11 风险与讨论

1. **蒸馏漂移**：有损压缩的根本风险。缓解：人机锁定不可覆盖 + 换页 Diff + 梦验 + 哈希 + 原文回放（第 9 节），且高风险场景允许一键回滚或降级为"全量原文 + 只读检索"模式。
2. **软性信息丢失**：语气、隐含偏好等难以原子化。缓解：近 N 轮保持原文不蒸馏；用户裁定类信息按 CONSTRAINT / 人工锁定处理。
3. **幻觉写入**：模型推断可能被误记为事实。缓解：Trust 分级 + 来源标注 + 梦验复核；用户陈述与模型推断在存储上可区分。
4. **图层冷启动与噪声**：早期图谱稀疏、抽取噪声影响 RWR。缓解：图召回作为并联通道而非唯一通道，权重由算法 7 随效用数据收敛。
5. **隐私与安全**：全部数据本地存储（单库 SQLite / 嵌入式图库 / JSONL），不产生额外外部上报；跨工作区隔离与按会话加密为后续工程项。
6. **评测效度**：AUR 的消融测量本身有成本，可降采样执行；基线对比需控制模型与提示词变量，且对照工具必须独立于生产治理插件之外。
7. **反馈污染回路（v0.4）**：焦点错→召回错→蒸馏错→常驻污染→焦点更错的正反馈。缓解：只读召回面、变更全审计、焦点一跳回滚三件套；判定偏保守（误判代价≫迟判）。
8. **子代理覆盖率（v0.3）**：治理范围现覆盖主会话与子代理会话，但跨工具、跨宿主的边界仍会留盲区。缓解：覆盖率徽章显式可见，范围收缩必须显式声明，不静默留白。
9. **规模与过度工程（v0.4）**：分层图谱与级联的收益须以 A/B 对照平铺基线证明；GraphRAG 经验表明小语料上复杂图谱"过度杀伤"。缓解：v0.5 生产主干先以极简 SQLite 单库 + FTS5 + LLM 结构化蒸馏验证稳定性与收益，高阶图谱能力按分段验收渐进叠加。
10. **SNR 启发式误判与轮内风暴边界（v0.5）**：将旧轮超限 `tool/result` 归类为过程噪声存在局部误判风险——极少数情况下，刚结束的上一轮工具输出包含用户下一轮仍需逐字核对的精确行号或报错片段，若早轮风暴触发将 `keepRecentTurns` 收缩至 `1` 且蒸馏模型漏提该细节，会带来返工成本。缓解：默认坚守 `keepRecentTurns=2`，仅在 `realTurns ≥ 2` 且第 1 轮噪声 `≥ 15,000 tok` 的极端情形收缩至 `1`，并以工作台 $O(1)$ 原文溯源与可逆回滚兜底；反之，若实测绝大多数上下文膨胀发生在单轮内部（尚未产生第 2 个真人轮），则须推翻"纯跨轮换页"边界并转向轮内步骤归档与 `tool-result-pruner` 深度协同（已于 Iter 6 由 `sub-turn` 落地并在 §8.8 进一步抽象）。
11. **多模态视觉失明与步级卸载的 KV Cache 折中（v0.3 已落地）**：仅按文本 Token 计量会放任高清工具截图长期滞留；反之每步单张卸载又会反复击穿 KV Cache 前缀。缓解：对工具截图采用“保留近 2 帧 + 批量卸载门槛（≥3,000 vision tok 或 ≥3 张旧图）”，对用户参考图在当轮（含 `sub-turn`）硬保护并跨轮保留 `ref` 指针，全部阈值可在 5 语言设置面板调优（见 §8.6）。
12. **跨平台快照深拷贝与日志回滚语义边界（v0.3 已落地）**：依赖 APFS `clonefile` 的整文件快照在 Linux/Windows 上会退化为昂贵的物理深拷贝；切换为 Zstd 帧级尾部截断后，需防范 `200 ms` 写缓冲混批与非最新换页回滚撤回后续对话两类边界。缓解：单帧精确外科裁剪 + 尾部 `.tail.zstd` 差分备份 + Fail-Closed 魔数校验 + 仅撤销记忆态（`memoriesOnly`）与完整回滚的双轨选择（见 §8.6）。
13. **模型草稿僵尸滞留 vs. 账本权威边界（v0.7 理论分析）**：原生 `todo_write` / `update_plan` 缺乏稳定 ID 与独立验收，若像 `workitem` 一样硬钉死在宪法段，一旦用户中途变更范围而模型漏改清单，反而会被过时草稿绑架。缓解：在 §8.8.2 中将外部强账本（`Tier 0 / Tier 0-Ledger`）与模型自报规划草稿（`Tier 0.5`）物理分层，允许用户改口或后续调用覆写/废弃，完成即自动退场，不在收尾闸强行阻塞。
14. **多因子超参数过拟合与 KV 前缀震荡风险（v0.7 理论分析）**：用加权评分替换静态字符墙时，最忌引入难以归因的黑盒参数或逐轮散点删改破坏缓存。缓解：在 §8.8.3 中将节点保留价值收敛至三个正交可解释因子（`W_sem`、`W_age`、`W_live`）耦合可回收体量与全局占用率 `r`，并将每次判定的 `scoreBreakdown` 写入审计日志；严格执行“水线批量淘汰 + 冷却防抖”且保留 `capRatio ≥ θ_cap` 无条件硬熔断底线。

---

## 12 结论

本文从"注意力预算"第一性原理出发，论证了长会话上下文治理的目标不是"装得更多"而是"让每个 token 都在为当前任务支付注意力"，并据此提出上下文治理引擎 **Resido**（原名 **ContextLedger**）：以显著性驱动的实时整理取代阈值式压缩，以"常驻工作集 + 分层指针存储"取代全量历史携带，以"多路线索召回 + 受控刷新"取代被动摘要。从 v0.1 形式化与七大核心算法、v0.3 运行形态工程与活体证据原则、v0.4 主题切换与门控级联召回、v0.5 可折叠区间 SNR 五层调度与原生 SQLite 单库重构，演进至 **v0.6（Resido v0.2–v0.3）** 的 Delta v2 显式替代演化链（`supersedes_id`）、分语言 Token 与 KV-ROI 真实计量、**跨 LLM 多模态图片两段式分治治理**、**全平台零拷贝 Zstd 帧级可逆回滚**（Schema v11，实测 75.54 MB 真机日志回滚 23.2 ms / 备份缩减 99.61%）、严格 6 槽工作集 Schema v2、四层有界持久化以及跨宿主三包开源架构（`@resido/core` + `@resido/mcp` + `@resido/dsh`），Resido 在独立五臂真实轨迹回放中实现 **98.4% 净 Token 节省**、50% 撞墙步降幅 **-89.2%** 与 **100.0% 约束金丝雀存活率**；在真网 `deepseek-v4-flash` 3 阶段零预填连续蒸馏中达成 **10/10（100.0%）、累积漂移率 DR = 0.0% 与扣蒸馏开销后总净省 83.8%**，全仓通过 **31/31 回归套件**与 **3/3 npm tarball 隔离安装验证**。面向生产代码审校暴露的过程控制丢失与静态字符门槛失真问题，**v0.7（Resido v0.4.0）** 已将“工具语义分层 + `Tier 0.5` 最新态投影 + `tool-call` 蒸馏可见性 + `@resido/mcp` `execution_plan`”与“分语言 Token 化双档滞回水线 + 200k 锚点窗口弹性 SNR + KV 回本门控”全部落地并完成实证验证——在含 12 次 `todo` 的 763 步真实工程会话中将 `PCR` 由 **`19.6%` 提升至 `100.0%`**（零丢计划），在 1M 超大窗口真实轨迹上将跨轮换页压降 **`-35.4%`**、低水位误触发由 **`17` 压零至 `0`**，并在合成 1M 风暴上将 KV 净收益由 `-1.5%` 翻正至 `+18.0%`。实证表明，在数百条记忆规模下，增量 Delta v2 协议与结构化自动保护已可实现零累积漂移，高阶图谱/梦验机制无需过早引入；面向精确 KV Cache 计费与可复现评测挑战，**v0.8（Resido v0.5.0）** 进一步以公开零 PII 8 场景 LCP 计费消融基准证伪了“轮内瘦身低 KV 惩罚”的旧假设，落地统一 `evaluateKvMutationRoi` 门控、6 步峰值缓存追踪、热缓存单次 `BULK` 清仓与 Schema v12 实测 `snr_after` / 3 步 `re_read_misses` 闭环遥测——在全量 36/36 自动化测试套件通过的同时，于公开基准上实现 DeepSeek-V3 **`-19.5%`** 与 GPT-4.1 **`-18.5%`** 真实 KV 美元净省、`0/4` 回读误杀、`100%` PCR/CSR/Recall@4，将 Claude Sonnet 4 费用压降至 `$8.386`（低于官方 50% 墙 `$9.075` 与 v0.6 `$13.230`），并在 LongMemEval 兼容 60 题基准上以 **`-97.5%`** 提示词体量达成 **`100.0%` 洁净准确率（0/15 陈旧污染）**。后续工作将聚焦跨模型家族（Claude / GPT / 开源长上下文模型）在官方 LongMemEval-S 500 题与超长周期真实编程任务上的 `--live` 端到端盲评。

---

## 参考文献

[1] Anthropic. Managing context on the Claude Developer Platform (context editing & memory tool), 2025. https://claude.com/blog/context-management

[2] Anthropic. The components of agent memory, 2026. https://www.anthropic.com/research/components-of-agent-memory

[3] Letta. Sleep-time compute, 2025. https://www.letta.com/blog/sleep-time-compute

[4] Packer C, Wooders S, Lin K, et al. MemGPT: Towards LLMs as Operating Systems. arXiv:2310.08560, 2023.

[5] Milvus. Context engineering strategies that prevent context rot, 2025. https://blog.milvus.io/keeping-ai-agents-grounded-context-engineering-strategies-that-prevent-context-rot-using-milvus

[6] Reminiscence: A cognitive science-inspired memory architecture for AI agents. Zenodo, 2026. https://zenodo.org/records/20088750

[7] Integrated Memory Intelligence (IMI) system. Zenodo, 2026. https://zenodo.org/records/20129688

[8] PARSER: Read in parallel, reason in depth for long-context LLM agents. arXiv:2609.06702, 2026.

[9] CTXAgent: Self-controlled context management of LLM agents. arXiv:2610.34425, 2026.

[10] Maharana A, Lee D, Tushar S, et al. Evaluating very long-term conversational memory of LLM agents (LoCoMo). 2024.

[11] Tan T, et al. MemBench: Towards more comprehensive evaluation on the memory of LLM-based agents. ACL Findings, 2025.

[12] Hu C, et al. MemoryAgentBench: Evaluating memory in LLM agents. 2025.

[13] Yu S, et al. Agentic memory: Learning unified memory operations for LLM agents. 2026.

[14] Zep/Graphiti: Temporal knowledge graph memory for AI agents. 2024–2025.

[15] MemGraphRAG: Memory-based multi-agent system for graph retrieval-augmented generation（含 HippoRAG 2 对比实验）. arXiv:2606.00610, 2026; Gutiérrez B J, et al. From RAG to memory: Non-parametric continual learning for large language models. ICML 2025. https://proceedings.mlr.press/v267/gutierrez25a.html

[16] Xu W, Liang Z, Mei K, et al. A-Mem: Agentic memory for LLM agents. NeurIPS 2025. https://neurips.cc/virtual/2025/loc/san-diego/poster/119020

[17] Harness engineering, part 4: What the agent forgot. 2026. https://argano.com/insights/articles/what-the-agent-forgot.html

[18] Effective context management for LLM agents via hybrid chat history optimization. IEEE, 2026. https://ieeexplore.ieee.org/document/11717333

[19] CLEO: LLM memory systems research（会话蒸馏提取模式与压缩比实测）. 2025. https://github.com/kryptobaseddev/cleo

[20] Ebbinghaus H. Über das Gedächtnis. 1885; McGaugh J L. The amygdala modulates the consolidation of memories of emotionally arousing experiences. Annual Review of Neuroscience, 2004.

[21] Liu N F, et al. Lost in the middle: How language models use long contexts. TACL, 2024.

[22] Monsell S. Task switching. Trends in Cognitive Sciences, 2003, 7(3): 134–140.

[23] Tulving E, Thomson D M. Encoding specificity and retrieval processes in episodic memory. Psychological Review, 1973, 80(5): 352–373.

[24] Godden D R, Baddeley A D. Context-dependent memory in two natural environments. British Journal of Psychology, 1975, 66: 325–331.

[25] Collins A M, Loftus E F. A spreading-activation theory of semantic processing. Psychological Review, 1975, 82(6): 407–428.

[26] OpenTelemetry. Generative AI semantic conventions (`gen_ai.*`). https://opentelemetry.io/docs/specs/semconv/gen-ai/

[27] Langfuse. LLM engineering platform: traces, sessions, retrieval spans. https://langfuse.com/docs

[28] Open Policy Agent 与可视化规则面板（policy-as-code 治理范式）. <https://www.openpolicyagent.org/>; <https://hoop.dev/blog/opa-ui>

[29] Traag V A, Waltman L, van Eck N J. From Louvain to Leiden: guaranteeing well-connected communities. Scientific Reports, 2019, 9: 5233.

[30] Edge D, et al. From local to global: A graph RAG approach to query-focused summarization. arXiv:2404.16130, 2024.

[31] Sarthi P, et al. RAPTOR: Recursive abstractive processing for tree-organized retrieval. ICLR 2024.

[32] Anthropic Engineering. Effective context engineering for AI agents. September 2025.

[33] Ji Y ('Peak' Ji), Manus. Context engineering for AI agents: Lessons from building Manus. July 2025.

[34] Lindenbauer T, Slinko I, Felder L, Bogomolov E, Zharov Y. The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management. arXiv:2508.21433 (NeurIPS DL4C Workshop), 2025.

[35] Zhang Q, Hu C, Upasani S, et al. Agentic Context Engineering: Evolving Contexts for Self-Improving Language Models (ACE). arXiv:2510.04618 (ICLR 2026), 2025–2026.

[36] Wu D, Wang H, Yu W, Zhang Y, Chang K-W, Yu D. LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory. ICLR 2025. https://arxiv.org/abs/2410.10813
