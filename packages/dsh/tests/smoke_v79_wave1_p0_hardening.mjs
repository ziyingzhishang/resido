#!/usr/bin/env node
/**
 * smoke_v79_wave1_p0_hardening.mjs — Wave 1 P0 体检加固全量回归测试。
 *
 * 覆盖：
 *  1. store.js: readOnly 模式不污染读写单例、四条写入/更新路径自动 redactSecrets、
 *     restoreSessionMemoriesSnapshot 保护换页后对已锁定记忆的手工修订、
 *     undoLastCuration 跳过 rollback_restore 审计行；
 *  2. snr.js: evaluateSubTurnTrigger 透传 preserveSeqs 保护最新执行计划 seq；
 *  3. execution.js: 折叠未完成项（另有 N 项未完成）不再被虚报为 completed；
 *  4. gate.js: rulesFn 抛错时安全回退至 FALLBACK_RULES（无 ReferenceError）；
 *  5. v2_api.js: /cockpit 透传 snrAfterStats、写接口即刻失效 cockpitCache、
 *     adopt-cold 先做路径围栏(403)再做存在性判断(404)、pulseCollector 识别真实 compact-checkpoint + shadowedTokenCount；
 *  6. core/tools.js: resido_ingest 严格执行 sessionsRoot 路径围栏；
 *  7. zstd_rollback.js: restoreFromTailBackup 拒绝 truncateOffset > fileSize 防零填充破坏文件。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { openStore } from "../lib/store.js";
import { evaluateSubTurnTrigger } from "../lib/snr.js";
import { parseExecutionStateFromCheckpointText, extractExecutionStateFromWorkingSet } from "../lib/execution.js";
import { createGate } from "../lib/gate.js";
import { registerV2Routes, createLivePulseCollector } from "../lib/v2_api.js";
import { registerTools } from "../core/tools.js";
import { restoreFromTailBackup, ZSTD_MAGIC } from "../lib/zstd_rollback.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v79-wave1-"));
const bridgeDir = path.join(tmpDir, "bridge");
const dataDir = path.join(bridgeDir, "data");
const sessionsRoot = path.join(tmpDir, "sessions");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(sessionsRoot, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");

try {
  // =========================================================================
  // 1. store.js: readOnly isolation + redactSecrets on all 4 write paths + rollback/undo
  // =========================================================================
  console.log("\n[1] store.js: readOnly + 写入脱敏 + 回滚保锁 + undo 不死锁");
  {
    const store = openStore(bridgeDir);
    const sid = "ses-v79-store";
    const fakeTokA = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    const fakeTokB = "sk-" + "ProjSecretTokenFixture0000000000000001";
    const fakeTokC = "npm_" + "UpdateSecretTokenFixture000000000002";
    const fakeTokD = "gho_" + "DistillSecretTokenFixture00000000003";

    const m1 = store.createMemory({
      sessionId: sid,
      slot: "note",
      scope: "session",
      content: `Deploy credential ${fakeTokA} must stay redacted`,
      userLocked: true,
    });
    ok(!m1.content.includes(fakeTokA) && m1.content.includes("[REDACTED]"),
      "store.createMemory 自动脱敏高置信度密钥");

    const sup = store.supersedeMemory(m1.id, {
      content: `Rotated credential ${fakeTokB} for CI`,
    });
    ok(!sup.created.content.includes(fakeTokB) && sup.created.content.includes("[REDACTED]"),
      "store.supersedeMemory 自动脱敏替代内容");

    const upd = store.updateMemory(sup.created.id, {
      content: `Manual edit with ${fakeTokC}`,
    });
    ok(!upd.content.includes(fakeTokC) && upd.content.includes("[REDACTED]"),
      "store.updateMemory 自动脱敏编辑内容");

    const distRes = store.applyDistilledSlots(sid, {
      constraints: [`Never commit ${fakeTokD} to git`],
    });
    const createdDist = distRes.diff && distRes.diff.added && distRes.diff.added[0];
    ok(createdDist && !createdDist.content.includes(fakeTokD) && createdDist.content.includes("[REDACTED]"),
      "store.applyDistilledSlots 自动脱敏蒸馏结果");

    // readOnly connection opens same WAL DB cleanly without polluting RW singleton
    const roStore = openStore(bridgeDir, { readOnly: true });
    try {
      const roList = roStore.listMemories({ sessionId: sid, status: "active", includeShared: false });
      ok(roList.length >= 2, `openStore({ readOnly: true }) 正常只读查询 WAL 库（count=${roList.length}）`);
      let writeBlocked = false;
      try {
        roStore.createMemory({ sessionId: sid, slot: "note", content: "should fail on ro" });
      } catch {
        writeBlocked = true;
      }
      ok(writeBlocked, "readOnly 连接拒绝写入操作且不影响主读写单例");
    } finally {
      roStore.close();
    }

    // Rollback snapshot preserves post-fold manual edit to an existing user_locked memory
    const lockedMem = store.createMemory({
      sessionId: sid,
      slot: "constraint",
      content: "Initial locked rule v1",
      userLocked: true,
    });
    const snapJson = store.captureSessionMemoriesSnapshot(sid);
    const ckId = store.recordCheckpoint({
      sessionId: sid,
      status: "applied",
      beforeTokens: 12000,
      afterTokens: 3000,
      memoriesSnapshotJson: snapJson,
      createdMemoryIds: [],
    });
    // Post-fold user edits lockedMem content
    store.updateMemory(lockedMem.id, { content: "Post-fold refined locked rule v2" });
    const rb = store.restoreSessionMemoriesSnapshot(ckId);
    const afterRb = store.getMemory(lockedMem.id);
    ok(rb.restored === true && afterRb.userLocked === true && afterRb.content === "Post-fold refined locked rule v2",
      "restoreSessionMemoriesSnapshot 保护换页后用户对已锁定记忆的手工修订");

    // undoLastCuration must skip rollback_restore audit row and undo the real curation before it
    const undoRes = store.undoLastCuration(sid);
    ok(undoRes && undoRes.ok === true && undoRes.undone && undoRes.undone.op !== "rollback_restore",
      `undoLastCuration 自动跳过 rollback_restore 行并成功撤销前序人工修订 (op=${undoRes?.undone?.op})`);

    store.close();
  }

  // =========================================================================
  // 2. snr.js: evaluateSubTurnTrigger forwards preserveSeqs
  // =========================================================================
  console.log("\n[2] snr.js: evaluateSubTurnTrigger 透传 preserveSeqs");
  {
    const evs = new Map();
    const nodes = [];
    let seq = 1;
    const addEv = (ev) => { const s = seq++; nodes.push(s); evs.set(s, { seq: s, ...ev }); return s; };
    const userSeq = addEv({ type: "user/message", data: { text: "Debug worker pipeline across 10 steps" } });
    // Step 1: execution plan tool call/result (must be preserved via preserveSeqs)
    const planCallSeq = addEv({ type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "call_plan", name: "todo_write", input: { todos: [] } }] } } });
    const planSeq = addEv({ type: "tool/result", data: { callId: "call_plan", name: "todo_write", text: "plan saved ok" } });
    // Steps 2..11: noisy bash outputs that should be folded
    const noiseSeqs = [];
    for (let i = 0; i < 10; i++) {
      addEv({ type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: `call_${i}`, name: "bash", input: { cmd: `cat log_${i}` } }] } } });
      noiseSeqs.push(addEv({ type: "tool/result", data: { callId: `call_${i}`, name: "bash", text: `log line ${i}\n`.repeat(300) } }));
    }
    // Tail steps
    for (let t = 0; t < 2; t++) {
      addEv({ type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: `call_tail_${t}`, name: "bash", input: { cmd: "echo ok" } }] } } });
      addEv({ type: "tool/result", data: { callId: `call_tail_${t}`, name: "bash", text: "tail ok" } });
    }

    const res = evaluateSubTurnTrigger({
      nodes,
      eventAt: (s) => evs.get(s),
      step: 14,
      preserveSeqs: new Set([userSeq, planCallSeq, planSeq]),
      config: { subTurnMinStep: 10, subTurnRetainSteps: 2, subTurnNoiseTokens: 500, subTurnHardFoldTokens: 1000 },
    });
    ok(res.shouldTrigger === true && res.shadow
       && !res.shadow.shadowedSeqs.includes(planCallSeq)
       && !res.shadow.shadowedSeqs.includes(planSeq)
       && res.shadow.preservedSeqs.includes(planSeq)
       && noiseSeqs.slice(0, 4).some((s) => res.shadow.shadowedSeqs.includes(s)),
      `evaluateSubTurnTrigger 严格透传 preserveSeqs，planSeq=${planCallSeq}/${planSeq} 未被折叠进 shadow`);
  }

  // =========================================================================
  // 3. execution.js: folded remaining items do NOT inflate completed count
  // =========================================================================
  console.log("\n[3] execution.js: 折叠未完成项不虚报 completed");
  {
    const wsText = [
      "〔当前执行计划〕",
      "- 进度：已完成 2/8 项（进行中 1 / 阻塞 1 / 待办 4 · 来源: todo_write）",
      "- [进行中] #1 Fix store busy_timeout",
      "- [阻塞] #2 Wait for QA signoff",
      "- [待办] #3 Harden MCP handlers",
      "- … 另有 3 项未完成（详见原会话计划记录）",
    ].join("\n");
    const parsed = parseExecutionStateFromCheckpointText(wsText);
    const extracted = extractExecutionStateFromWorkingSet(wsText);
    ok(parsed && parsed.foldedRemainingHint === 3 && parsed.completedSummaryCount === 2,
      `parseExecutionStateFromCheckpointText 精确识别 foldedRemainingHint=${parsed?.foldedRemainingHint}, completedSummaryCount=${parsed?.completedSummaryCount}`);
    ok(extracted && extracted.counts.completed === 2 && extracted.counts.pending === 4 && extracted.counts.remaining === 6,
      `extractExecutionStateFromWorkingSet 不虚报已完成数 (completed=${extracted?.counts?.completed}, pending=${extracted?.counts?.pending}, remaining=${extracted?.counts?.remaining})`);
  }

  // =========================================================================
  // 4. gate.js: FALLBACK_RULES safe fallback when rulesFn throws
  // =========================================================================
  console.log("\n[4] gate.js: rulesFn 抛错时安全回退 FALLBACK_RULES");
  {
    const gate = createGate({
      bridgeDir,
      rulesFn: () => { throw new Error("simulated rules failure"); },
    });
    const res = gate.runChecks({
      agent: { session: { id: "ses-v79-gate", surface: { nodes: [] }, eventAt: () => null } },
      decision: { kind: "enter", messages: [{ role: "user", content: "hello" }] },
    });
    ok(res && (res.verdict === "optimal" || res.verdict === "suboptimal" || res.verdict === "timeout"),
      `gate.runChecks 在 rulesFn 异常时安全回退至 FALLBACK_RULES (verdict=${res?.verdict})`);
  }

  // =========================================================================
  // 5. v2_api.js: snrAfterStats + cockpitCache invalidation + adopt-cold 403-before-404 + pulseCollector
  // =========================================================================
  console.log("\n[5] v2_api.js: snrAfterStats + 缓存失效 + 路径围栏顺序 + compact-checkpoint 脉搏");
  {
    const store = openStore(bridgeDir);
    const routes = new Map();
    const fakeCtx = {
      connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } },
      sessions: { list: () => [] },
      llm: null,
    };
    registerV2Routes(fakeCtx, { bridgeDir, config: {}, store, sessionsRoot });

    // Record a checkpoint with snrAfter so snrAfterStats is populated
    store.recordCheckpoint({
      sessionId: "ses-v79-api",
      status: "applied",
      beforeTokens: 15000,
      afterTokens: 2500,
      snrBefore: 0.22,
      snrAfter: 0.78,
    });

    const c1 = await (await routes.get("/api/resido/v2/cockpit").fetch(new Request("http://local/api/resido/v2/cockpit?window=all"))).json();
    ok(c1.ok === true && c1.snrAfterStats && Number(c1.snrAfterStats.avg) > 0.7,
      `GET /v2/cockpit 正确透传 snrAfterStats (avg=${c1.snrAfterStats?.avg})`);

    // Immediately create a memory within the 2s cockpitCache TTL -> cache MUST be invalidated
    const prevActive = c1.memories.active;
    const createResp = await routes.get("/api/resido/v2/memories").fetch(new Request("http://local/api/resido/v2/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "ses-v79-api", slot: "constraint", content: "Cache bust test rule" }),
    }));
    const createJson = await createResp.json();
    assert.ok(createJson.ok);

    const c2 = await (await routes.get("/api/resido/v2/cockpit").fetch(new Request("http://local/api/resido/v2/cockpit?window=all"))).json();
    ok(c2.memories.active === prevActive + 1,
      `POST /v2/memories 立即失效 cockpitCache (${prevActive} → ${c2.memories.active})`);

    // adopt-cold: non-existent path OUTSIDE sessionsRoot must return 403 (NOT 404)
    const outsideResp = await routes.get("/api/resido/v2/actions").fetch(new Request("http://local/api/resido/v2/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "adopt-cold", filePath: "/nonexistent/outside/path/session.jsonl" }),
    }));
    ok(outsideResp.status === 403,
      `POST /v2/actions(adopt-cold) 越界不存在路径返回 403 而非 404 探测侧信道 (status=${outsideResp.status})`);

    // pulseCollector recognizes real compact-checkpoint event + shadowedTokenCount
    const pulse = createLivePulseCollector({ ctx: fakeCtx, bridgeDir, store });
    const fakeSess = {
      id: "ses-v79-pulse",
      surface: { nodes: [1] },
      eventAt: () => ({ seq: 1, type: "user/message", data: { text: "ping" } }),
    };
    pulse.recordEvent(
      fakeSess,
      { type: "user/message", data: { source: { kind: "compact-checkpoint" }, shadowedTokenCount: 4321 } },
      { pressureTokens: 8000, contextWindow: 128000, pressureRatio: 0.0625, snr: 0.65, noiseTokens: 1200 },
    );
    const snap = pulse.query({ sessionId: "ses-v79-pulse" });
    const pt = snap.sessionPoints && snap.sessionPoints[snap.sessionPoints.length - 1];
    ok(pt && pt.event === "page" && pt.deltaTokens === 4321,
      `pulseCollector 识别真实 compact-checkpoint 事件并提取 shadowedTokenCount=${pt?.deltaTokens}`);

    store.close();
  }

  // =========================================================================
  // 6. core/tools.js: resido_ingest enforces sessionsRoot path fence
  // =========================================================================
  console.log("\n[6] core/tools.js: resido_ingest 路径围栏");
  {
    const registered = new Map();
    registerTools(
      { tools: { register: (t) => { registered.set(t.name, t); return () => {}; } }, llm: null },
      { bridgeDir, sessionsRoot, toolProfile: "full" },
    );
    const outsidePath = path.join(tmpDir, "outside-secret.jsonl");
    fs.writeFileSync(outsidePath, '{"type":"user/message","data":{"text":"secret"}}\n');
    const res = await registered.get("resido_ingest").execute({ session: outsidePath, apply: false });
    ok(res && typeof res.text === "string" && res.text.includes("越界") && res.text.includes("拒绝读取"),
      "resido_ingest 拒绝 sessionsRoot 之外的任意文件路径读取");
  }

  // =========================================================================
  // 7. zstd_rollback.js: restoreFromTailBackup rejects offset > curSize
  // =========================================================================
  console.log("\n[7] zstd_rollback.js: restoreFromTailBackup 拒绝越界 truncateOffset");
  {
    const targetFile = path.join(tmpDir, "session.v4.jsonl.zstd");
    const tailFile = path.join(tmpDir, "session.tail.zstd");
    const origBytes = zlib.zstdCompressSync(Buffer.from('{"type":"user/message","data":{"text":"hello"}}\n'));
    const tailBytes = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message","data":{"text":"world"}}\n'));
    assert.equal(tailBytes.readUInt32LE(0), ZSTD_MAGIC);
    fs.writeFileSync(targetFile, origBytes);
    fs.writeFileSync(tailFile, tailBytes);

    const rb = restoreFromTailBackup({
      filePath: targetFile,
      tailBackupPath: tailFile,
      truncateOffset: origBytes.length + 1024,
    });
    ok(rb.ok === false && String(rb.error || "").includes("大于当前文件体积"),
      "restoreFromTailBackup 拒绝 truncateOffset > fileSize");
    ok(Buffer.compare(fs.readFileSync(targetFile), origBytes) === 0,
      "越界回滚被拒绝后目标会话文件一字节未损（无零填充破坏）");
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v79_wave1_p0_hardening: ${passed} passed, 0 failed`);
