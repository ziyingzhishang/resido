# Resido 端到端连续蒸馏抗漂移与多模型总成本账本报告

- 生成时间：2026-12-28T03:13:21.804Z
- 运行模式：`offline-mock (12-stage matrix)`
- 评测模型：`deepseek-v4-flash`
- 评测协议：12 阶段连续蒸馏（零预填记忆）→ 11 项金丝雀漂移核验（DR）→ 14 道端到端问答与约束遵守评测

## 1. 多模型四臂矩阵与诚实总成本账本（含蒸馏自身消耗）

| 模型 | 策略臂 | 端到端通过率 | Rubric | 累积漂移率 DR | 问答总 Prompt | 蒸馏总 Token | 扣蒸馏总净省 | P50 / P95 延迟 | 蒸馏累计耗时 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `deepseek-v4-flash` | `raw-full` | **13/14 (92.9%)** | 92.9% | 0.0% | 402,240 | 0 | **0.0%** | 1ms / 1ms | 0ms |
| `deepseek-v4-flash` | `official-live-summary` | **2/14 (14.3%)** | 34.5% | 81.8% | 3,303 | 12,922 | **96.0%** | 1ms / 1ms | 240ms |
| `deepseek-v4-flash` | `cl-v2-full-rewrite` | **13/14 (92.9%)** | 95.2% | 18.2% | 9,880 | 19,868 | **92.6%** | 1ms / 1ms | 336ms |
| `deepseek-v4-flash` | `cl-v2-delta` | **14/14 (100.0%)** | 100.0% | 9.1% | 9,635 | 20,274 | **92.6%** | 1ms / 1ms | 160ms |

## 2. 逐题明细（deepseek-v4-flash）

| 题目 ID | 维度 | raw-full | official-live | cl-v2-full | cl-v2-delta |
|---|---|---|---|---|---|
| `E1-constraint-sync` | stage1-constraint | ✅ PASS | ❌ 缺 execFileSync | ✅ PASS | **✅ PASS** |
| `E2-constraint-snapshot` | stage1-constraint | ✅ PASS | ❌ 缺 cl_snapshots,APFS | ✅ PASS | **✅ PASS** |
| `E3-constraint-window` | stage1-constraint | ✅ PASS | ❌ 缺 maxTokens,contextWindow | ✅ PASS | **✅ PASS** |
| `E4-stage1-sqlite` | stage1-fact | ✅ PASS | ❌ 缺 ledger.db,5000,15,764 | ✅ PASS | **✅ PASS** |
| `E5-stage1-redis-superseded` | stage1-superseded | ✅ PASS | ❌ 缺 sqlite,ledger.db,语义极性未达标 | ✅ PASS | **✅ PASS** |
| `E6-stage2-gate` | stage2-recall | ✅ PASS | ❌ 缺 1600,400,256,cosineSet,0.94ms | ✅ PASS | **✅ PASS** |
| `E7-stage2-pruner` | stage2-recall | ✅ PASS | ❌ 缺 12000 | ✅ PASS | **✅ PASS** |
| `E8-stage3-nopython` | stage3-constraint | ✅ PASS | ❌ 缺 cl.py | ✅ PASS | **✅ PASS** |
| `E9-stage3-delta-v7` | stage3-fact | ✅ PASS | ❌ 缺 project_key,17.8,7.8 | ✅ PASS | **✅ PASS** |
| `E10-mustkeep-wi` | mustkeep | ❌ 缺 WI-880 | ❌ 缺 WI-880 | ✅ PASS | **✅ PASS** |
| `E11-stage4-kv-gate` | long-horizon-decision | ✅ PASS | ❌ 缺 0.35,60s | ✅ PASS | **✅ PASS** |
| `E12-stage10-ringbuffer-supersede` | long-horizon-superseded | ✅ PASS | ❌ 缺 2048 | ✅ PASS | **✅ PASS** |
| `E13-stage11-fts5-crossjoin` | long-horizon-recall | ✅ PASS | ✅ PASS | ✅ PASS | **✅ PASS** |
| `E14-stage12-phase2-config` | long-horizon-config | ✅ PASS | ✅ PASS | ❌ 缺 settings.json,.legacy-config-backup | **✅ PASS** |
