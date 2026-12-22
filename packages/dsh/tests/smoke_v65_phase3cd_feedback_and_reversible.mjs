/**
 * smoke_v65_phase3cd_feedback_and_reversible.mjs — Phase 3C（引用反馈加权召回）+ Phase 3D（可逆换页记忆快照）验收：
 *   1. Schema v10 迁移与幂等重启（recall_hits / recall_cites / last_recalled_at + memories_snapshot_json）
 *   2. Phase 3C computeFeedbackMultiplier：冷启中性(1.0)、高引用加权(>1.0)、低效噪声降权(<0.9)、锁定/自动保护免降权、温和老化衰减
 *   3. Phase 3C 端到端闭环：Push 召回注入自增 recall_hits → assistant 回复精准归因自增 recall_cites → 下轮高引用项稳定反超低效噪声项
 *   4. Phase 3D 端到端可逆换页：换页前自动拍摄 SQLite 记忆态快照 → rollbackCheckpoint 同步回滚磁盘日志与 SQLite 记忆态（恢复被误归档项、清除坏蒸馏项、绝不误删换页后人工锁定项）
 *   5. Phase 3D memoriesOnly 独立记忆态回滚与 client.js 文案同步校验
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore, closeAllStores } from "../lib/store.js";
import {
  computeFeedbackMultiplier,
  evaluatePushRecall,
  findCitedItemIds,
  createPushRecall,
} from "../lib/recall.js";
import { createDistiller } from "../lib/distill.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v65-"));
const bridgeDir = path.join(tmpDir, "bridge");
const dataDir = path.join(bridgeDir, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");

try {
  // ── 1. Schema v10 迁移与幂等重启 ──────────────────────────────────────────
  console.log("\n[1] Schema v10 迁移与幂等重启");
  let store = openStore(bridgeDir);
  ok(Number(store.getMeta("schema_version")) >= 10, "新库自动迁移至 schema_version >= 10");
  closeAllStores();
  store = openStore(bridgeDir);
  ok(Number(store.getMeta("schema_version")) >= 10, "重启后 schema_version >= 10 幂等无异常");

  // ── 2. Phase 3C computeFeedbackMultiplier 数学特性 ────────────────────────
  console.log("\n[2] Phase 3C 引用反馈加权乘数");
  ok(computeFeedbackMultiplier({ recallHits: 0, recallCites: 0 }) === 1.0, "冷启 0 次命中：严格中性 1.0");
  ok(computeFeedbackMultiplier({ recallHits: 1, recallCites: 0 }) === 1.0, "样本不足（1 次命中）：严格中性 1.0");

  const fHigh = computeFeedbackMultiplier({ recallHits: 6, recallCites: 6, scope: "session", status: "archived" });
  ok(fHigh > 1.08 && fHigh <= 1.12, `高频采纳记忆（6/6）获得温和正加权（factor=${fHigh}）`);

  const fLow = computeFeedbackMultiplier({ recallHits: 6, recallCites: 0, scope: "session", status: "archived" });
  ok(fLow >= 0.78 && fLow < 0.85, `反复召回零采纳噪声（0/6）遭降权（factor=${fLow}）`);

  const fLocked = computeFeedbackMultiplier({ recallHits: 8, recallCites: 0, userLocked: true, scope: "session", status: "archived" });
  const fAutoProt = computeFeedbackMultiplier({ recallHits: 8, recallCites: 0, autoProtected: true, scope: "session", status: "archived" });
  ok(fLocked === 1.0 && fAutoProt === 1.0, "userLocked 与 autoProtected 豁免负向降权（保底 1.0）");

  const oldTs = Date.now() - 35 * 24 * 3600 * 1000;
  const fOld = computeFeedbackMultiplier({ recallHits: 0, recallCites: 0, scope: "session", status: "archived", updatedAt: oldTs });
  ok(fOld >= 0.94 && fOld < 0.96, `超 30 天普通归档记忆温和衰减 ~5%（factor=${fOld}）`);

  // ── 3. Phase 3C 端到端闭环反馈与排序反转 ─────────────────────────────────
  console.log("\n[3] Phase 3C 端到端召回-引用闭环与排序反转");
  const sidC = "ses_v65_feedback";
  const projC = "/tmp/cl-v65-proj-c";
  const mNoise = store.createMemory({
    sessionId: sidC, projectKey: projC, scope: "session", slot: "decision",
    content: "paymentGatewayRetry 早期草稿考虑采用固定间隔重试方案 alpha",
    userLocked: false, origin: "llm", tags: ["paymentGatewayRetry"],
  });
  const mGood = store.createMemory({
    sessionId: sidC, projectKey: projC, scope: "session", slot: "decision",
    content: "paymentGatewayRetry 正式方案采用指数退避加抖动重试 backoffJitter",
    userLocked: false, origin: "llm", tags: ["paymentGatewayRetry"],
  });
  store.updateMemory(mNoise.id, { status: "archived" });
  store.updateMemory(mGood.id, { status: "archived" });

  // 模拟 4 轮召回-引用闭环：每次两条都被召回，但助手回复只采纳引用了 mGood（backoffJitter）
  const recallCtrl = createPushRecall({ bridgeDir, store, sessionFileFn: () => null });
  const fakeSessC = { id: sidC, cwd: projC, surface: { nodes: [] }, eventAt: () => undefined };
  for (let t = 1; t <= 4; t++) {
    const dec = await recallCtrl.middleware(
      { agent: { session: fakeSessC }, turn: t, step: 1 },
      async () => ({
        kind: "enter",
        messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "请检查 paymentGatewayRetry 重试策略" }] }],
      }),
    );
    assert.ok(dec.messages.length === 2, `第 ${t} 轮成功注入 Push 召回`);
    // 助手只引用了 mGood 的 backoffJitter，未引用 mNoise
    recallCtrl.onSessionEvent(fakeSessC, {
      type: "assistant/message",
      data: { message: { content: [{ type: "text", text: "按历史决策，继续沿用 backoffJitter 指数退避重试实现。" }] } },
    });
  }

  const mGoodAfter = store.getMemory(mGood.id);
  const mNoiseAfter = store.getMemory(mNoise.id);
  ok(mGoodAfter.recallHits === 4 && mGoodAfter.recallCites === 4 && mGoodAfter.lastRecalledAt > 0,
    `高价值记忆累计记账精确（hits=${mGoodAfter.recallHits}, cites=${mGoodAfter.recallCites}）`);
  ok(mNoiseAfter.recallHits === 4 && mNoiseAfter.recallCites === 0,
    `零引用噪声记忆累计记账精确（hits=${mNoiseAfter.recallHits}, cites=${mNoiseAfter.recallCites}）`);

  const evalRes = evaluatePushRecall({
    store,
    session: fakeSessC,
    sessionId: sidC,
    cue: "检查 paymentGatewayRetry 重试策略",
  });
  ok(evalRes.injected && evalRes.items.length === 2
     && evalRes.items[0].id === mGood.id
     && evalRes.items[0].score > evalRes.items[1].score
     && evalRes.items[0].feedbackFactor > 1.0
     && evalRes.items[1].feedbackFactor < 0.9,
    `闭环反馈驱动排序稳定偏向高引用项（top=${evalRes.items[0].score} [×${evalRes.items[0].feedbackFactor}] > noise=${evalRes.items[1].score} [×${evalRes.items[1].feedbackFactor}]）`);

  const citedIdsCheck = findCitedItemIds("我们采用 backoffJitter 来做退避", [mNoiseAfter, mGoodAfter]);
  ok(citedIdsCheck.length === 1 && citedIdsCheck[0] === mGood.id, "findCitedItemIds 精准识别被引用条目 ID");

  // 纯中文记忆（零英文标识符）引用闭环验证
  const mZhOnly = store.createMemory({
    sessionId: sidC, projectKey: projC, scope: "session", slot: "constraint",
    content: "所有资金结算接口必须经过双人复核审批流水校验",
    userLocked: false, origin: "llm",
  });
  const zhCitedIds = findCitedItemIds("本次变更涉及资金结算接口，已确认遵循双人复核审批流水要求。", [mZhOnly]);
  ok(zhCitedIds.length === 1 && zhCitedIds[0] === mZhOnly.id, "findCitedItemIds 支持纯中文（零英文标识符）记忆精准引用归因");

  // ── 4. Phase 3D 可逆换页记忆快照 + 磁盘/SQLite 双态原子回滚 ────────────────
  console.log("\n[4] Phase 3D 可逆换页记忆快照与双态原子回滚");
  const sidD = "ses_v65_reversible";
  const projD = "/tmp/cl-v65-proj-d";
  const sessFile = path.join(tmpDir, `${sidD}.jsonl`);
  const origDiskContent = JSON.stringify({ seq: 1, type: "user/message", data: { content: "原始磁盘会话内容" } }) + "\n";
  fs.writeFileSync(sessFile, origDiskContent, "utf8");

  const mOrigImportant = store.createMemory({
    sessionId: sidD, projectKey: projD, scope: "session", slot: "decision",
    content: "重要原决策：数据库主键统一使用 UUIDv7",
    userLocked: false, origin: "llm", sourceSeqs: [1],
  });
  const mOrigLocked = store.createMemory({
    sessionId: sidD, projectKey: projD, scope: "session", slot: "constraint",
    content: "人工锁定原红线：严禁明文打印密钥",
    userLocked: true, origin: "user", sourceSeqs: [1],
  });

  // 构造可触发冷启换页的活会话
  const surfMap = new Map([
    [1, { seq: 1, time: 1700000001000, type: "user/message", data: { source: { kind: "user" }, content: "第1轮：设计主键方案" } }],
    [2, { seq: 2, time: 1700000002000, type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "tc-d1", name: "bash", input: "scan" }] } } }],
    [3, { seq: 3, time: 1700000002500, type: "tool/result", data: { toolCallId: "tc-d1", content: "BIG_LOG_LINE_0123456789\n".repeat(720) } }],
    [4, { seq: 4, time: 1700000003000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "确认使用 UUIDv7。" }] } } }],
    [5, { seq: 5, time: 1700000004000, type: "user/message", data: { source: { kind: "user" }, content: "第2轮：开始实现" } }],
    [6, { seq: 6, time: 1700000005000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "实现中。" }] } } }],
    [7, { seq: 7, time: 1700000006000, type: "user/message", data: { source: { kind: "user" }, content: "第3轮：继续" } }],
  ]);
  let nextSeqD = 50;
  const fakeSessD = {
    id: sidD,
    cwd: projD,
    get seq() { return nextSeqD; },
    requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat", maxTokens: 128000 } }),
    surface: { get nodes() { return [...surfMap.keys()]; } },
    eventAt: (s) => surfMap.get(s),
    append(type, data, meta) {
      const seq = nextSeqD++;
      const ev = { type, seq, time: Date.now(), data, meta };
      const op = meta && meta.surfaceOp;
      if (op && op.op === "replace") {
        const keys = [...surfMap.keys()];
        const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
        if (i >= 0 && j >= i) {
          for (const k of keys.slice(i, j + 1)) surfMap.delete(k);
          surfMap.set(seq, ev);
        }
      }
      // 模拟宿主写入磁盘新事件
      fs.appendFileSync(sessFile, JSON.stringify(ev) + "\n", "utf8");
      return ev;
    },
  };

  // 模拟一次“坏蒸馏”：错误地遗漏了 mOrigImportant（致其被归档），并写入了一条错误结论
  const badLlm = {
    async *stream() {
      yield {
        type: "text-delta",
        text: JSON.stringify({
          goal: "错误理解的目标",
          constraints: [],
          decisions: ["错误蒸馏决策：改用自增整型主键"],
          progress: [],
          open_issues: [],
          next_step: "继续",
        }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const distiller = createDistiller({
    bridgeDir,
    config: { distillCheckpoint: true },
    store,
    llm: badLlm,
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: (id) => (id === sidD ? sessFile : null),
    defer: (fn) => fn(),
  });

  distiller.onSessionEvent(fakeSessD, surfMap.get(7));
  await distiller.drain();

  const ckD = store.getLatestCheckpoint(sidD, "applied");
  ok(ckD && ckD.hasMemoriesSnapshot === true, "换页自动拍摄并持久化换页前 SQLite 记忆态快照（hasMemoriesSnapshot=true）");
  ok(store.getMemory(mOrigImportant.id).status === "archived", "坏蒸馏导致原重要决策被误归档");
  const badMem = store.listMemories({ sessionId: sidD, status: "active" }).find((m) => m.content.includes("自增整型主键"));
  ok(!!badMem, "坏蒸馏写入了污染决策");

  // 换页后用户在工作台手动新增一条人工锁定红线（回滚时必须 100% 保留！）
  const mPostUserLock = store.createMemory({
    sessionId: sidD, projectKey: projD, scope: "session", slot: "constraint",
    content: "换页后人工新增红线：严禁回滚抹掉我",
    userLocked: true, origin: "user",
  });

  // 执行一键回滚（会话已关闭 isLiveSession=false）
  const rbRes = distiller.rollbackCheckpoint(ckD.id, { isLiveSession: false });
  ok(rbRes.ok === true && rbRes.memoryRollback && rbRes.memoryRollback.restored === true,
    `rollbackCheckpoint 双态回滚成功（restored=${rbRes.memoryRollback.restoredCount}, revertedCreated=${rbRes.memoryRollback.revertedCreatedCount}）`);
  ok(fs.readFileSync(sessFile, "utf8") === origDiskContent, "磁盘会话文件已逐字节恢复到换页前");
  ok(store.getMemory(mOrigImportant.id).status === "active", "被误归档的原重要决策已原子恢复为 active");
  ok(store.getMemory(badMem.id).status === "deleted", "坏蒸馏新建的污染记忆已被原子软删清除");
  ok(store.getMemory(mOrigLocked.id).status === "active" && store.getMemory(mOrigLocked.id).userLocked === true,
    "原有人工锁定红线完整保留");
  ok(store.getMemory(mPostUserLock.id).status === "active" && store.getMemory(mPostUserLock.id).userLocked === true,
    "换页后用户手动新增的锁定记忆绝不被回滚误删");
  ok(store.getCheckpoint(ckD.id).status === "rolled_back", "checkpoint 状态更新为 rolled_back");

  const curLogs = store.listCurationLog({ sessionId: sidD, limit: 10 });
  ok(curLogs.some((l) => l.op === "rollback_restore"), "curation_log 记录 rollback_restore 审计留痕");

  // FTS5 索引一致性验证：回滚后检索能搜到恢复的 UUIDv7，且绝不搜到已清除的污染记忆
  const ftsRestored = store.searchMemories("UUIDv7", { sessionId: sidD, projectKey: projD });
  const ftsBad = store.searchMemories("自增整型主键", { sessionId: sidD, projectKey: projD });
  ok(ftsRestored.some((m) => m.id === mOrigImportant.id) && ftsBad.length === 0,
    "回滚后 SQLite FTS5 全文索引与主表 100% 同步（恢复项可搜、污染项已剔除）");

  // apply-failed 原子补偿验证：若 session.append 抛错，SQLite 立即回滚到换页前状态
  const sidFail = "ses_v65_apply_fail";
  const mFailKeep = store.createMemory({
    sessionId: sidFail, projectKey: projD, scope: "session", slot: "decision",
    content: "重要待保留决策：严禁丢失协议头", userLocked: false, origin: "llm", sourceSeqs: [1],
  });
  const failSurf = new Map([
    [1, { seq: 1, time: 1700000001000, type: "user/message", data: { source: { kind: "user" }, content: "第1轮" } }],
    [2, { seq: 2, time: 1700000002000, type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "tc_f1", name: "bash", input: "x" }] } } }],
    [3, { seq: 3, time: 1700000002500, type: "tool/result", data: { toolCallId: "tc_f1", content: "LOG_ROW_0123456789\n".repeat(760) } }],
    [4, { seq: 4, time: 1700000003000, type: "user/message", data: { source: { kind: "user" }, content: "第2轮" } }],
    [5, { seq: 5, time: 1700000004000, type: "user/message", data: { source: { kind: "user" }, content: "第3轮" } }],
  ]);
  const failSess = {
    id: sidFail, cwd: projD, seq: 10,
    requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat", maxTokens: 128000 } }),
    surface: { get nodes() { return [...failSurf.keys()]; } },
    eventAt: (s) => failSurf.get(s),
    append() { throw new Error("simulated-surface-commit-failure"); },
  };
  distiller.onSessionEvent(failSess, failSurf.get(5));
  await distiller.drain();
  ok(store.getMemory(mFailKeep.id).status === "active"
     && !store.listMemories({ sessionId: sidFail, status: "active" }).some((m) => m.content.includes("自增整型主键")),
    "apply-failed 异常时原子补偿还原 SQLite，零表面/台账状态分裂");

  // ── 5. memoriesOnly 独立回滚与 client.js 静检 ────────────────────────────
  console.log("\n[5] memoriesOnly 独立回滚与 client.js 静检");
  const snapOnly = store.captureSessionMemoriesSnapshot(sidD, { projectKey: projD });
  store.recordCheckpoint({
    id: "ck_mem_only",
    sessionId: sidD,
    triggerSource: "panel",
    distillMode: "llm",
    status: "applied",
    beforeTokens: 10000,
    afterTokens: 2000,
    memoriesSnapshotJson: snapOnly,
  });
  store.updateMemory(mOrigImportant.id, { status: "archived" });
  const rbMemOnly = distiller.rollbackCheckpoint("ck_mem_only", { memoriesOnly: true });
  ok(rbMemOnly.ok === true && rbMemOnly.memoryRollback.restored === true
     && store.getMemory(mOrigImportant.id).status === "active",
    "memoriesOnly 模式可在无磁盘快照下独立还原 SQLite 记忆态");

  const clientCode = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"),
    "utf8",
  );
  ok(clientCode.includes("rollback_restore") && clientCode.includes("换页回滚还原") && clientCode.includes("同步还原记忆态"),
    "client.js 完整同步 rollback_restore 标签与双态回滚提示");

  closeAllStores();
  console.log(`\n✅ smoke_v65_phase3cd_feedback_and_reversible 全部通过 (${passed} 项断言)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
