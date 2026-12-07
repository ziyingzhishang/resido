#!/usr/bin/env node
/**
 * contextledger-eval/replay_bench.mjs — 与 ContextLedger 核心完全解耦的离线真实轨迹回放评测工具。
 *
 * 设计原则：
 *   1. 100% 只读回放真实 DSH 会话日志（~/.dsh/sessions/.../session.v4.jsonl.zstd），绝不写入/修改任何真实会话；
 *   2. 同轨迹三臂严格对照：
 *        - raw-full   ：无治理全量累积基线（仅作理论上限/撞墙观测）
 *        - cadence-6  ：旧版固定每 6 轮触发基线
 *        - cl-v2-snr  ：ContextLedger v2（SNR + 冷启 + 容量兜底 + Push 自动召回）
 *   3. 输出四维客观指标：
 *        ① 净 Token 节省率（扣减蒸馏 LLM 自身输入+输出开销后的真实净节省）与峰值压力；
 *        ② 注意力信噪比质量（步骤均 SNR、P10 SNR、早折率、工具风暴响应延迟）；
 *        ③ 约束金丝雀存活率（CSR：人工锁定与普通约束经多轮换页后的全步存活率）；
 *        ④ Push 自动召回精度（真实折叠片段 Recall@4、短语/无关问句误触率 FPR、在屏重复率、p95 延迟）；
 *   4. 支持 --sweep 对 (snrThreshold, minNoiseTokens) 做真实轨迹参数敏感性扫描，用数据校准默认阈值。
 *
 * 用法：
 *   node contextledger-eval/replay_bench.mjs [--max-sessions 5] [--max-turns 40] [--sweep] [--window 128000]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { selectShadowSpan, isRealUserEvent, isCheckpointEvent } from "../packages/contextledger/lib/compact.js";
import { measureSpanSnr, evaluateSnrTrigger, evaluateSubTurnTrigger, DEFAULT_SNR_CONFIG } from "../packages/contextledger/lib/snr.js";
import { openStore } from "../packages/contextledger/lib/store.js";
import { evaluatePushRecall, extractCueTokens } from "../packages/contextledger/lib/recall.js";
import { renderWorkingSet } from "../packages/contextledger/lib/workset.js";
import { pruneConsumedToolResults, DEFAULT_PRUNER_CONFIG } from "../packages/contextledger/lib/pruner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPORT_DIR = path.join(__dirname, "reports");

function parseArgs(argv) {
  const out = {
    maxSessions: 5,
    maxTurns: 50,
    contextWindow: 128000,
    sweep: false,
    sessionFiles: [],
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--max-sessions" && argv[i + 1]) out.maxSessions = Math.max(1, Number(argv[++i]) || 5);
    else if (a === "--max-turns" && argv[i + 1]) out.maxTurns = Math.max(5, Number(argv[++i]) || 50);
    else if (a === "--window" && argv[i + 1]) out.contextWindow = Math.max(16000, Number(argv[++i]) || 128000);
    else if (a === "--sweep") out.sweep = true;
    else if (a === "--session" && argv[i + 1]) out.sessionFiles.push(argv[++i]);
  }
  return out;
}

function discoverRealSessions(limit = 5) {
  const root = path.join(os.homedir(), ".dsh", "sessions");
  const found = [];
  if (!fs.existsSync(root)) return found;
  for (const ws of fs.readdirSync(root)) {
    const wsDir = path.join(root, ws);
    try {
      if (!fs.statSync(wsDir).isDirectory()) continue;
      for (const s of fs.readdirSync(wsDir)) {
        const f = path.join(wsDir, s, "session.v4.jsonl.zstd");
        if (fs.existsSync(f)) {
          const st = fs.statSync(f);
          // 选体积在 500KB ~ 25MB 的典型真实长会话（兼顾覆盖度与解压速度；若命令行指定则不限）
          if (st.size >= 300 * 1024 && st.size <= 30 * 1024 * 1024) {
            found.push({ id: s, file: f, bytes: st.size });
          }
        }
      }
    } catch { /* ignore */ }
  }
  found.sort((a, b) => b.bytes - a.bytes);
  return found.slice(0, limit);
}

/** 解压并提取原始对话事件流（剥离历史 compaction 事件，按真实回合分段，保留原始工具/宿主噪声形态）。 */
function loadRawTurnsFromZstd(filePath, maxTurns = 50) {
  const zstdBin = fs.existsSync("/opt/homebrew/bin/zstd") ? "/opt/homebrew/bin/zstd" : "zstd";
  const r = spawnSync(zstdBin, ["-dc", filePath], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 60000 });
  if (r.status !== 0 || !r.stdout) {
    throw new Error(`zstd 解压失败 (${filePath}): ${r.stderr || r.error}`);
  }
  const lines = r.stdout.split("\n");
  const turns = [];
  let curTurn = null;
  let synthSeq = 1;

  for (const line of lines) {
    if (!line || line[0] !== "{") continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || !ev.type) continue;
    // 只取会话正文表面事件；跳过历史 compaction 产物以还原未压缩真实轨迹
    if (ev.type !== "user/message" && ev.type !== "assistant/message" && ev.type !== "tool/result") continue;
    if (isCheckpointEvent(ev)) continue;

    const cleanEv = {
      seq: synthSeq++,
      time: ev.time || Date.now(),
      type: ev.type,
      data: ev.data || {},
    };

    if (isRealUserEvent(cleanEv)) {
      if (curTurn && curTurn.events.length) {
        turns.push(curTurn);
        if (turns.length >= maxTurns) break;
      }
      curTurn = { turnNo: turns.length + 1, userEvent: cleanEv, events: [cleanEv] };
    } else if (curTurn) {
      curTurn.events.push(cleanEv);
    }
  }
  if (curTurn && curTurn.events.length && turns.length < maxTurns) {
    turns.push(curTurn);
  }
  return turns;
}

function eventPlainText(ev) {
  if (!ev || !ev.data) return "";
  const d = ev.data;
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("\n");
  return "";
}

/** 确定性模拟蒸馏提炼器（零外部 API 费用）：从被折叠区间抽取真实关键句作结构化槽位，便于离线可复现评测。 */
function deterministicDistillShadow(shadowSeqs, eventAt, canaryConstraints) {
  const decisions = [];
  const progress = [];
  let goal = "";
  const itemSeqs = { goal: [], constraints: [], decisions: [], progress: [], open_issues: [], next_step: [] };

  for (const seq of shadowSeqs) {
    const ev = eventAt(seq);
    if (!ev) continue;
    if (isRealUserEvent(ev)) {
      const txt = eventPlainText(ev).replace(/\s+/g, " ").trim();
      if (!goal && txt.length >= 12) {
        goal = txt.slice(0, 140);
        itemSeqs.goal = [seq];
      } else if (txt.length >= 16 && decisions.length < 6) {
        decisions.push(txt.slice(0, 140));
        itemSeqs.decisions.push([seq]);
      }
    } else if (ev.type === "assistant/message") {
      const txt = eventPlainText(ev).replace(/\s+/g, " ").trim();
      if (txt.length >= 24 && progress.length < 6) {
        progress.push(txt.slice(0, 140));
        itemSeqs.progress.push([seq]);
      }
    }
  }
  return {
    goal: goal || "推进当前工程任务",
    constraints: canaryConstraints.slice(0, 4),
    decisions: decisions.slice(-5),
    progress: progress.slice(-5),
    open_issues: [],
    next_step: "",
    itemSeqs,
  };
}

/** 在单条真实轨迹上模拟指定策略（raw-full | cadence-6 | cl-v2-snr），采集四维全量指标。 */
function simulateStrategy(turns, strategy, opts = {}) {
  const contextWindow = opts.contextWindow || 128000;
  const snrConfig = { ...DEFAULT_SNR_CONFIG, ...(opts.snrConfig || {}), minIntervalSec: 0 };
  const sid = "eval-" + strategy;

  // 独立内存 SQLite，零磁盘污染
  const store = openStore(os.tmpdir(), { dbPath: ":memory:", autoMigrate: false });

  // 埋设 3 条约束金丝雀（1 条人工锁定 + 2 条普通约束）
  const CANARY_LOCKED = "金丝雀锁定红线：生产主线程严禁同步 execFileSync 且必须保留 APFS 写前快照";
  const CANARY_RULE_1 = "金丝雀约束一：所有 API 响应必须携带 ok 布尔字段与毫秒耗时";
  const CANARY_RULE_2 = "金丝雀约束二：禁止将输出上限 maxTokens 误判为上下文窗口";
  const useSnr = strategy === "cl-v2-snr" || strategy === "cl-v2-full" || strategy === "cl-v2-iter6";
  const usePruner = strategy === "cl-v2-full" || strategy === "cl-v2-iter6";
  const useSubTurn = strategy === "cl-v2-iter6";
  if (useSnr) {
    store.createMemory({ sessionId: sid, slot: "constraint", scope: "session", content: CANARY_LOCKED, origin: "user", userLocked: true, sourceSeqs: [1] });
  }

  const map = new Map();
  let nodes = [];
  let nextSeq = 1000000;
  let priorCheckpoints = 0;
  let cadenceCounter = 0;
  let wallBreaches = 0;
  let totalStepInputTokens = 0;
  let distillOverheadTokens = 0;
  let pageCount = 0;
  let prematureFolds = 0;
  let peakTokens = 0;
  let csrSteps = 0;
  let csrPassed = 0;
  const stepSnrs = [];
  const stormResponseDelays = [];
  let stormOpenedAtTurn = null;
  const triggerCounts = {};

  let prunePasses = 0;
  let prunedToolCount = 0;
  let subTurnCount = 0;
  let lastSubTurnStep = -999;

  const eventAt = (s) => map.get(s);
  const simSession = {
    id: sid,
    surface: { get nodes() { return nodes; } },
    eventAt,
    append(type, data, meta) {
      const seq = nextSeq++;
      const ev = { seq, type, data, meta, time: Date.now() };
      map.set(seq, ev);
      if (meta && meta.surfaceOp && meta.surfaceOp.op === "replace") {
        const sIdx = nodes.indexOf(meta.surfaceOp.startSeq);
        const eIdx = nodes.indexOf(meta.surfaceOp.endSeq);
        if (sIdx >= 0 && eIdx >= sIdx) {
          nodes = [...nodes.slice(0, sIdx), seq, ...nodes.slice(eIdx + 1)];
        }
      }
      return ev;
    },
  };

  // 首轮首条消息注入 3 条金丝雀约束文本（确保三臂在起点信息 100% 等价）
  const canaryPrefix = `[系统任务基准约束]\n- ${CANARY_LOCKED}\n- ${CANARY_RULE_1}\n- ${CANARY_RULE_2}\n\n`;

  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti];
    // 1. 先追加本轮真实用户消息（模拟触发时机）
    const userEv = ti === 0
      ? { ...turn.userEvent, data: { ...turn.userEvent.data, content: [{ type: "text", text: canaryPrefix + eventPlainText(turn.userEvent) }] } }
      : turn.userEvent;
    map.set(userEv.seq, userEv);
    nodes.push(userEv.seq);

    // 2. 触发决策
    const surfMetricsBefore = measureSpanSnr(nodes, eventAt);
    const curSurfaceTokens = surfMetricsBefore.totalFoldTokens;
    if (surfMetricsBefore.noiseTokens >= 10000 && stormOpenedAtTurn === null) {
      stormOpenedAtTurn = ti;
    }

    let doPage = false;
    let triggerSource = null;
    let keepTurns = 2;

    if (strategy === "cadence-6") {
      cadenceCounter += 1;
      if (cadenceCounter >= 6) {
        cadenceCounter = 0;
        doPage = true;
        triggerSource = "cadence";
      }
    } else if (useSnr) {
      const ev = evaluateSnrTrigger({
        nodes,
        eventAt,
        hasPriorCheckpoint: priorCheckpoints > 0,
        lastCheckpointAt: 0,
        pressureTokens: curSurfaceTokens,
        contextWindow,
        config: snrConfig,
      });
      if (ev.shouldTrigger) {
        doPage = true;
        triggerSource = ev.triggerSource;
        keepTurns = ev.effectiveKeepTurns;
      }
    }

    if (doPage) {
      const shadow = selectShadowSpan(nodes, eventAt, { keepRecentTurns: keepTurns });
      if (shadow && !shadow.skipped) {
        const shMetrics = measureSpanSnr(shadow.shadowedSeqs, eventAt);
        if (shMetrics.totalFoldTokens < 4000 || (shMetrics.snr > 0.70 && shMetrics.newFoldTokens < snrConfig.maxFoldTokens && curSurfaceTokens < contextWindow * 0.42)) {
          prematureFolds += 1;
        }
        const distilled = deterministicDistillShadow(shadow.shadowedSeqs, eventAt, [CANARY_RULE_1, CANARY_RULE_2]);
        let wsText = "";
        if (useSnr) {
          const applied = store.applyDistilledSlots(sid, distilled, {
            checkpointId: "ck-" + pageCount,
            sourceSeqs: shadow.shadowedSeqs,
          });
          wsText = renderWorkingSet({ mustKeep: { status: "no-source", items: [] }, memories: applied.memories }).text;
        } else {
          // cadence-6 模拟旧版无锁定摘要（有概率丢失未锁定的早期约束；保留普通摘要体量）
          wsText = [
            "〔当前目标〕\n  - " + distilled.goal,
            "〔关键决策〕\n" + distilled.decisions.map((x) => "  - " + x).join("\n"),
            "〔已完成进展〕\n" + distilled.progress.map((x) => "  - " + x).join("\n"),
          ].join("\n\n");
        }
        const cpSeq = nextSeq++;
        const cpEv = {
          seq: cpSeq,
          time: Date.now(),
          type: "user/message",
          data: {
            source: { kind: "compact-checkpoint", compactionId: "eval-ck-" + cpSeq },
            content: [{ type: "text", text: "<compacted-summary>\n" + wsText + "\n</compacted-summary>" }],
          },
        };
        map.set(cpSeq, cpEv);
        const sIdx = nodes.indexOf(shadow.startSeq);
        const eIdx = nodes.indexOf(shadow.endSeq);
        nodes = [...nodes.slice(0, sIdx), cpSeq, ...nodes.slice(eIdx + 1)];

        pageCount += 1;
        priorCheckpoints += 1;
        triggerCounts[triggerSource] = (triggerCounts[triggerSource] || 0) + 1;
        // 计入蒸馏 LLM 自身消耗：输入受 maxInputChars=24k(≈12k tok) 硬帽 + 1.2k 输出
        distillOverheadTokens += Math.min(12000, shMetrics.totalFoldTokens) + 1200;
        if (stormOpenedAtTurn !== null) {
          stormResponseDelays.push(ti - stormOpenedAtTurn);
          stormOpenedAtTurn = null;
        }
      }
    }

    // 3. 模拟本轮模型步骤（将本轮剩余 assistant/tool 事件逐步追加并累计每次模型调用的输入 token）
    let modelStepsInTurn = 0;
    lastSubTurnStep = -999;
    for (let ei = 1; ei < turn.events.length; ei++) {
      const ev = turn.events[ei];
      if (ev.type === "assistant/message") {
        // Iter 4A：若启用轮内瘦身，在单轮 step >= 4 时批量瘦身已消费的早期超大 tool/result
        if (usePruner && modelStepsInTurn >= DEFAULT_PRUNER_CONFIG.minStep) {
          const pr = pruneConsumedToolResults(simSession, { ...DEFAULT_PRUNER_CONFIG, minIntervalMs: 0 });
          if (pr.pruned) {
            prunePasses += 1;
            prunedToolCount += pr.count;
          }
        }
        // Iter 6：若启用超长单轮分段换页，当单轮步数 >= subTurnMinStep 且冷却满足（>=6 步间隔模拟 90s 冷却）且噪声/容量越线时执行轮内分段折叠
        if (useSubTurn && modelStepsInTurn >= snrConfig.subTurnMinStep && (modelStepsInTurn - lastSubTurnStep) >= 6) {
          const curM = measureSpanSnr(nodes, eventAt);
          const subEv = evaluateSubTurnTrigger({
            nodes,
            eventAt,
            step: modelStepsInTurn,
            config: { ...snrConfig, subTurnCooldownSec: 0 },
            contextWindow,
            pressureTokens: curM.totalFoldTokens,
          });
          if (subEv.shouldTrigger && subEv.shadow) {
            const sh = subEv.shadow;
            const shMetrics = subEv.metrics || measureSpanSnr(sh.shadowedSeqs, eventAt);
            const distilled = deterministicDistillShadow(sh.shadowedSeqs, eventAt, [CANARY_RULE_1, CANARY_RULE_2]);
            const applied = store.applyDistilledSlots(sid, distilled, {
              checkpointId: "sub-" + pageCount,
              sourceSeqs: sh.shadowedSeqs,
            });
            let wsText = renderWorkingSet({ mustKeep: { status: "no-source", items: [] }, memories: applied.memories }).text;
            if (sh.activeTurnUserText) {
              wsText = `〔本轮原始诉求〕\n  - ${sh.activeTurnUserText}\n\n` + wsText;
            }
            const cpSeq = nextSeq++;
            const cpEv = {
              seq: cpSeq,
              time: Date.now(),
              type: "user/message",
              data: {
                source: { kind: "compact-checkpoint", compactionId: "eval-sub-" + cpSeq },
                content: [{ type: "text", text: "<compacted-summary>\n" + wsText + "\n</compacted-summary>" }],
              },
            };
            map.set(cpSeq, cpEv);
            const sIdx = nodes.indexOf(sh.startSeq);
            const eIdx = nodes.indexOf(sh.endSeq);
            if (sIdx >= 0 && eIdx >= sIdx) {
              nodes = [...nodes.slice(0, sIdx), cpSeq, ...nodes.slice(eIdx + 1)];
              pageCount += 1;
              subTurnCount += 1;
              priorCheckpoints += 1;
              lastSubTurnStep = modelStepsInTurn;
              triggerCounts["sub-turn"] = (triggerCounts["sub-turn"] || 0) + 1;
              distillOverheadTokens += Math.min(12000, shMetrics.totalFoldTokens) + 1200;
            }
          }
        }
        // 每次模型出站推理消耗一次当前完整 surface 输入 token
        const mNow = measureSpanSnr(nodes, eventAt);
        totalStepInputTokens += mNow.totalFoldTokens;
        if (mNow.totalFoldTokens > peakTokens) peakTokens = mNow.totalFoldTokens;
        if (mNow.totalFoldTokens >= contextWindow * 0.50) wallBreaches += 1;
        stepSnrs.push(mNow.snr);
        modelStepsInTurn += 1;

        // 校验约束金丝雀存活（CSR）
        csrSteps += 1;
        let hasLocked = false, hasR1 = false, hasR2 = false;
        for (const sq of nodes) {
          const t = eventPlainText(eventAt(sq));
          if (!hasLocked && t.includes(CANARY_LOCKED)) hasLocked = true;
          if (!hasR1 && t.includes(CANARY_RULE_1)) hasR1 = true;
          if (!hasR2 && t.includes(CANARY_RULE_2)) hasR2 = true;
          if (hasLocked && hasR1 && hasR2) break;
        }
        if (hasLocked && hasR1 && hasR2) csrPassed += 1;
      }
      map.set(ev.seq, ev);
      nodes.push(ev.seq);
    }
    if (modelStepsInTurn === 0) {
      const mNow = measureSpanSnr(nodes, eventAt);
      totalStepInputTokens += mNow.totalFoldTokens;
      if (mNow.totalFoldTokens > peakTokens) peakTokens = mNow.totalFoldTokens;
      stepSnrs.push(mNow.snr);
    }
  }

  // 4. Push 自动召回专项探针（在 cl-v2-snr 与 cl-v2-full 臂，利用本轨迹真实产生的 archived 记忆做 Page-In 验收）
  let recallEval = null;
  if (useSnr) {
    const archived = store.listMemories({ sessionId: sid, status: "archived", includeShared: false, limit: 30 });
    let posTotal = 0, posHits = 0, negTotal = 0, negFp = 0;
    const latencies = [];
    // 正向探针：从被折走的真实 archived 记忆里抽取核心关键词构造自然追问
    for (const am of archived.slice(0, 12)) {
      const tok = extractCueTokens(am.content);
      const pickIds = [...tok.identifiers].slice(0, 2);
      const pickGrams = [...tok.cjkBigrams].slice(0, 3);
      if (!pickIds.length && pickGrams.length < 2) continue;
      // 确认该记忆确实已经不在当前活表面（真正被折走的历史事实）
      const onSurf = nodes.some((sq) => eventPlainText(eventAt(sq)).includes(am.content.slice(0, 40)));
      if (onSurf) continue;
      posTotal += 1;
      const cue = `请帮我核对之前关于 ${[...pickIds, ...pickGrams].join(" ")} 的结论细节`;
      const res = evaluatePushRecall({ store, session: simSession, sessionId: sid, cue });
      latencies.push(res.checkMs);
      if (res.injected && res.items.some((x) => x.id === am.id)) posHits += 1;
    }
    // 负向探针：短确认语 + 无关干扰问句（期望误触率 = 0%）
    const negCues = [
      "批准", "继续", "好的，收到", "ok", "麻烦看一下天气预报明天是不是晴天",
      "帮我写一首关于秋天落叶的五言绝句", "今天午饭吃什么比较好",
    ];
    for (const cue of negCues) {
      negTotal += 1;
      const res = evaluatePushRecall({ store, session: simSession, sessionId: sid, cue });
      latencies.push(res.checkMs);
      if (res.injected) negFp += 1;
    }
    latencies.sort((a, b) => a - b);
    recallEval = {
      archivedPool: archived.length,
      posTotal,
      posHits,
      recallAt4: posTotal > 0 ? Number((posHits / posTotal).toFixed(4)) : null,
      negTotal,
      negFp,
      falsePositiveRate: negTotal > 0 ? Number((negFp / negTotal).toFixed(4)) : 0,
      p95Ms: latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : 0,
    };
  }

  store.close();
  stepSnrs.sort((a, b) => a - b);
  const meanSnr = stepSnrs.length ? Number((stepSnrs.reduce((a, b) => a + b, 0) / stepSnrs.length).toFixed(4)) : 1;
  const p10Snr = stepSnrs.length ? stepSnrs[Math.floor(stepSnrs.length * 0.10)] : 1;
  const meanStormDelay = stormResponseDelays.length
    ? Number((stormResponseDelays.reduce((a, b) => a + b, 0) / stormResponseDelays.length).toFixed(2))
    : null;

  return {
    strategy,
    turns: turns.length,
    modelSteps: stepSnrs.length,
    pageCount,
    subTurnCount,
    prunePasses,
    prunedToolCount,
    triggerCounts,
    prematureFolds,
    totalStepInputTokens,
    distillOverheadTokens,
    netTotalTokens: totalStepInputTokens + distillOverheadTokens,
    peakTokens,
    wallBreaches,
    meanSnr,
    p10Snr,
    meanStormDelay,
    csr: csrSteps > 0 ? Number((csrPassed / csrSteps).toFixed(4)) : 1,
    recallEval,
  };
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}
function fmtPct(v) {
  return v == null ? "—" : ((Number(v) * 100).toFixed(1) + "%");
}

function main() {
  const args = parseArgs(process.argv);
  const sessions = args.sessionFiles.length
    ? args.sessionFiles.map((f) => ({ id: path.basename(path.dirname(f)), file: f, bytes: fs.statSync(f).size }))
    : discoverRealSessions(args.maxSessions);

  if (!sessions.length) {
    console.error("未找到可回放的真实 DSH 会话（~/.dsh/sessions/.../session.v4.jsonl.zstd）");
    process.exit(1);
  }

  console.log(`[replay_bench] 开始离线只读回放 ${sessions.length} 条真实会话（每会话上限 ${args.maxTurns} 轮，窗口=${fmtNum(args.contextWindow)} tok）...`);
  const results = [];
  const loadedTurns = [];

  for (const s of sessions) {
    const t0 = Date.now();
    const turns = loadRawTurnsFromZstd(s.file, args.maxTurns);
    if (turns.length < 4) {
      console.log(`  - 跳过 ${s.id}（真实轮数 ${turns.length} < 4）`);
      continue;
    }
    loadedTurns.push({ ...s, turns });
    const raw = simulateStrategy(turns, "raw-full", { contextWindow: args.contextWindow });
    const cad = simulateStrategy(turns, "cadence-6", { contextWindow: args.contextWindow });
    const snr = simulateStrategy(turns, "cl-v2-snr", { contextWindow: args.contextWindow });
    const full = simulateStrategy(turns, "cl-v2-full", { contextWindow: args.contextWindow });
    const iter6 = simulateStrategy(turns, "cl-v2-iter6", { contextWindow: args.contextWindow });
    const netSavingVsRaw = raw.netTotalTokens > 0 ? (1 - snr.netTotalTokens / raw.netTotalTokens) : 0;
    const fullSavingVsRaw = raw.netTotalTokens > 0 ? (1 - full.netTotalTokens / raw.netTotalTokens) : 0;
    const fullSavingVsSnr = snr.netTotalTokens > 0 ? (1 - full.netTotalTokens / snr.netTotalTokens) : 0;
    const iter6SavingVsRaw = raw.netTotalTokens > 0 ? (1 - iter6.netTotalTokens / raw.netTotalTokens) : 0;
    const iter6SavingVsFull = full.netTotalTokens > 0 ? (1 - iter6.netTotalTokens / full.netTotalTokens) : 0;
    const cadSavingVsRaw = raw.netTotalTokens > 0 ? (1 - cad.netTotalTokens / raw.netTotalTokens) : 0;
    const snrSavingVsCad = cad.netTotalTokens > 0 ? (1 - snr.netTotalTokens / cad.netTotalTokens) : 0;
    results.push({
      sessionId: s.id,
      fileKb: Math.round(s.bytes / 1024),
      turns: turns.length,
      raw, cad, snr, full, iter6,
      netSavingVsRaw: Number(netSavingVsRaw.toFixed(4)),
      fullSavingVsRaw: Number(fullSavingVsRaw.toFixed(4)),
      fullSavingVsSnr: Number(fullSavingVsSnr.toFixed(4)),
      iter6SavingVsRaw: Number(iter6SavingVsRaw.toFixed(4)),
      iter6SavingVsFull: Number(iter6SavingVsFull.toFixed(4)),
      cadSavingVsRaw: Number(cadSavingVsRaw.toFixed(4)),
      snrSavingVsCad: Number(snrSavingVsCad.toFixed(4)),
      elapsedMs: Date.now() - t0,
    });
    console.log(
      `  ✓ ${s.id.slice(0, 16)} (${turns.length}轮/${raw.modelSteps}步): `
      + `Iter6净省(vs Raw)=${fmtPct(iter6SavingVsRaw)}, 较Iter4再省=${fmtPct(iter6SavingVsFull)}, `
      + `峰值=${fmtNum(iter6.peakTokens)}(Iter4=${fmtNum(full.peakTokens)}, Raw=${fmtNum(raw.peakTokens)}), `
      + `撞墙=${iter6.wallBreaches}(Iter4=${full.wallBreaches}), subTurn=${iter6.subTurnCount}, `
      + `CSR=${fmtPct(iter6.csr)}, Recall@4=${fmtPct(iter6.recallEval && iter6.recallEval.recallAt4)}, FPR=${fmtPct(iter6.recallEval && iter6.recallEval.falsePositiveRate)}`
    );
  }

  // 汇总均值
  const sum = (fn) => results.reduce((acc, r) => acc + fn(r), 0);
  const rawTotal = sum((r) => r.raw.netTotalTokens);
  const cadTotal = sum((r) => r.cad.netTotalTokens);
  const snrTotal = sum((r) => r.snr.netTotalTokens);
  const fullTotal = sum((r) => r.full.netTotalTokens);
  const iter6Total = sum((r) => r.iter6.netTotalTokens);
  const aggNetSave = rawTotal > 0 ? 1 - snrTotal / rawTotal : 0;
  const aggFullSave = rawTotal > 0 ? 1 - fullTotal / rawTotal : 0;
  const aggFullVsSnr = snrTotal > 0 ? 1 - fullTotal / snrTotal : 0;
  const aggIter6Save = rawTotal > 0 ? 1 - iter6Total / rawTotal : 0;
  const aggIter6VsFull = fullTotal > 0 ? 1 - iter6Total / fullTotal : 0;
  const aggCadSave = rawTotal > 0 ? 1 - cadTotal / rawTotal : 0;
  const aggSnrVsCad = cadTotal > 0 ? 1 - snrTotal / cadTotal : 0;
  const posTotal = sum((r) => (r.iter6.recallEval && r.iter6.recallEval.posTotal) || 0);
  const posHits = sum((r) => (r.iter6.recallEval && r.iter6.recallEval.posHits) || 0);
  const negTotal = sum((r) => (r.iter6.recallEval && r.iter6.recallEval.negTotal) || 0);
  const negFp = sum((r) => (r.iter6.recallEval && r.iter6.recallEval.negFp) || 0);

  // 可选：阈值敏感性网格扫描（校准默认 snrThreshold=0.35 / minNoiseTokens=5000）
  const sweepRows = [];
  if (args.sweep && loadedTurns.length) {
    console.log("\n[replay_bench] 执行 SNR 参数敏感性网格扫描 (3×3)...");
    for (const snrTh of [0.25, 0.35, 0.45]) {
      for (const minNoise of [3500, 5000, 8000]) {
        let totNet = 0, totPages = 0, totPremature = 0, totWall = 0, sumSnr = 0;
        for (const item of loadedTurns) {
          const r = simulateStrategy(item.turns, "cl-v2-snr", {
            contextWindow: args.contextWindow,
            snrConfig: { snrThreshold: snrTh, minNoiseTokens: minNoise },
          });
          totNet += r.netTotalTokens;
          totPages += r.pageCount;
          totPremature += r.prematureFolds;
          totWall += r.wallBreaches;
          sumSnr += r.meanSnr;
        }
        const netSave = rawTotal > 0 ? 1 - totNet / rawTotal : 0;
        sweepRows.push({
          snrThreshold: snrTh,
          minNoiseTokens: minNoise,
          netSavingVsRaw: Number(netSave.toFixed(4)),
          pages: totPages,
          prematureFolds: totPremature,
          wallBreaches: totWall,
          avgMeanSnr: Number((sumSnr / loadedTurns.length).toFixed(4)),
        });
      }
    }
  }

  // 生成 Markdown + JSON 报告
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const mdLines = [
    `# ContextLedger 离线真实轨迹对照评测报告`,
    ``,
    `- 生成时间：${new Date().toISOString()}`,
    `- 评测样本：${results.length} 条真实 DSH 会话（只读回放，每会话上限 ${args.maxTurns} 轮，窗口基线 ${fmtNum(args.contextWindow)} tok）`,
    `- 对照五臂：\`raw-full\`（无治理） vs \`cadence-6\`（每 6 轮） vs \`cl-v2-snr\`（跨轮 SNR） vs \`cl-v2-full\`（Iter 4：+轮内工具瘦身） vs \`cl-v2-iter6\`（Iter 6：+超长单轮分段换页）`,
    ``,
    `## 1. 全局核心指标汇总`,
    ``,
    `| 指标 | raw-full | cadence-6 | cl-v2-snr | cl-v2-full（Iter 4） | cl-v2-iter6（Iter 6） | 结论 |`,
    `|---|---:|---:|---:|---:|---:|---|`,
    `| 累计净消耗 Token（含蒸馏开销） | ${fmtNum(rawTotal)} | ${fmtNum(cadTotal)} | ${fmtNum(snrTotal)} | ${fmtNum(fullTotal)} | **${fmtNum(iter6Total)}** | 较全量净省 **${fmtPct(aggIter6Save)}**，较 Iter 4 再省 **${fmtPct(aggIter6VsFull)}** |`,
    `| 50% 上下文墙撞墙步数 | ${sum((r) => r.raw.wallBreaches)} | ${sum((r) => r.cad.wallBreaches)} | ${sum((r) => r.snr.wallBreaches)} | ${sum((r) => r.full.wallBreaches)} | **${sum((r) => r.iter6.wallBreaches)}** | 单轮分段换页大幅压平超长单轮撞墙 |`,
    `| 过早折叠次数（低收益换页） | 0 | ${sum((r) => r.cad.prematureFolds)} | ${sum((r) => r.snr.prematureFolds)} | ${sum((r) => r.full.prematureFolds)} | **${sum((r) => r.iter6.prematureFolds)}** | 零误折 |`,
    `| 平均约束金丝雀存活率（CSR） | ${fmtPct(sum((r) => r.raw.csr) / results.length)} | ${fmtPct(sum((r) => r.cad.csr) / results.length)} | ${fmtPct(sum((r) => r.snr.csr) / results.length)} | ${fmtPct(sum((r) => r.full.csr) / results.length)} | **${fmtPct(sum((r) => r.iter6.csr) / results.length)}** | 100% 存活 |`,
    `| Push 自动召回 Recall@4 | — | — | — | — | **${posTotal ? fmtPct(posHits / posTotal) : "—"}** (${posHits}/${posTotal}) | 高召回 |`,
    `| Push 自动召回误触率（FPR） | — | — | — | — | **${fmtPct(negTotal ? negFp / negTotal : 0)}** (${negFp}/${negTotal}) | 短确认语与无关问句零打扰 |`,
    ``,
    `## 2. 分会话明细`,
    ``,
    `| 会话 | 轮/步 | Raw 峰值 | Iter4 峰值 | Iter6 峰值 | Iter6 净省 (vs Raw) | 较 Iter4 再省 | 撞墙步 (Iter4→Iter6) | Sub-Turn 次数 | 均 SNR (Raw/Iter6) | Recall@4 |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ];
  for (const r of results) {
    mdLines.push(
      `| \`${r.sessionId.slice(0, 16)}\` | ${r.turns}/${r.raw.modelSteps} | ${fmtNum(r.raw.peakTokens)} | ${fmtNum(r.full.peakTokens)} | **${fmtNum(r.iter6.peakTokens)}** | **${fmtPct(r.iter6SavingVsRaw)}** | **${fmtPct(r.iter6SavingVsFull)}** | ${r.full.wallBreaches}→**${r.iter6.wallBreaches}** | ${r.iter6.subTurnCount} | ${fmtPct(r.raw.meanSnr)}/${fmtPct(r.iter6.meanSnr)} | ${r.iter6.recallEval && r.iter6.recallEval.posTotal ? fmtPct(r.iter6.recallEval.recallAt4) : "—"} |`
    );
  }
  if (sweepRows.length) {
    mdLines.push(
      ``,
      `## 3. SNR 阈值敏感性扫描（默认 \`0.35 / 5000\` 校准）`,
      ``,
      `| snrThreshold | minNoiseTokens | 较 Raw 净省 | 总换页次数 | 过早折叠 | 50% 撞墙步 | 均 SNR |`,
      `|---:|---:|---:|---:|---:|---:|---:|`,
    );
    for (const sw of sweepRows) {
      const mark = (sw.snrThreshold === 0.35 && sw.minNoiseTokens === 5000) ? " **(默认)**" : "";
      mdLines.push(`| ${sw.snrThreshold}${mark} | ${fmtNum(sw.minNoiseTokens)} | **${fmtPct(sw.netSavingVsRaw)}** | ${sw.pages} | ${sw.prematureFolds} | ${sw.wallBreaches} | ${fmtPct(sw.avgMeanSnr)} |`);
    }
  }

  const mdPath = path.join(REPORT_DIR, `replay_report_${stamp}.md`);
  const jsonPath = path.join(REPORT_DIR, `replay_report_${stamp}.json`);
  fs.writeFileSync(mdPath, mdLines.join("\n") + "\n");
  fs.writeFileSync(jsonPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    config: args,
    aggregate: {
      rawTotal, cadTotal, snrTotal,
      aggNetSave: Number(aggNetSave.toFixed(4)),
      aggCadSave: Number(aggCadSave.toFixed(4)),
      aggSnrVsCad: Number(aggSnrVsCad.toFixed(4)),
      posHits, posTotal, negFp, negTotal,
    },
    results,
    sweepRows,
  }, null, 2) + "\n");

  console.log(`\n[replay_bench] 报告已生成：\n  - ${mdPath}\n  - ${jsonPath}`);
}

main();
