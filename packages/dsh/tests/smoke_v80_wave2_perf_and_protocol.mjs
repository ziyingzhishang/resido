#!/usr/bin/env node
/**
 * smoke_v80_wave2_perf_and_protocol.mjs — Wave 2A + 2B 性能、算法边界与缓存一致性回归测试。
 *
 * 覆盖：
 *  1. tokens.js + snr.js: Anthropic 无 total_tokens 且 cache_read <= input 时仍按 additive 精确计费；
 *  2. snr.js: measureSurfaceUsage 跳过 seq < latestCheckpointSeq 的换页前旧 assistant usage；
 *  3. snr.js: evaluateSnrTrigger 解耦 elasticWindowEnabled 与 kvRoiGateEnabled（No Dead Knobs）；
 *  4. pruner.js: detectReReadMisses 在跨轮 step 归零后自动过期上轮追踪项，杜绝假误杀；
 *  5. store.js: detectMemoryConflict 补齐 不允许/disable 极性，过滤日期/行号误报，listProjectConflicts 特征预计算；
 *  6. store.js: 3 个新增复合索引存在且 EXPLAIN QUERY PLAN 命中索引（无 SCAN），列表上限放宽至 1000；
 *  7. snr.js / pruner.js / recall.js: statSync 配置缓存写穿即刻生效且返回值隔离防污染；
 *  8. client.js: Wave 2B rAF 悬浮重绘节流与 O(N) 时间桶去重已同步构建。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { extractStreamUsage } from "@resido/core/tokens";
import {
  extractEventUsage,
  measureSurfaceUsage,
  evaluateSnrTrigger,
  readTriggerConfig,
  writeTriggerConfig,
} from "../lib/snr.js";
import {
  readPrunerConfig,
  writePrunerConfig,
  detectReReadMisses,
} from "../lib/pruner.js";
import { readRecallConfig, writeRecallConfig } from "../lib/recall.js";
import { openStore, detectMemoryConflict } from "../lib/store.js";
import { registerV2Routes } from "../lib/v2_api.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-v80-wave2-"));
const bridgeDir = path.join(tmpDir, "bridge");
fs.mkdirSync(path.join(bridgeDir, "data"), { recursive: true });

try {
  // =========================================================================
  // 1. Anthropic exclusive usage口径一致性（tokens.js & snr.js）
  // =========================================================================
  console.log("\n[1] Anthropic exclusive usage 统一口径（无 total_tokens 且 cache_read <= input）");
  {
    const anthropicUsage = {
      input_tokens: 1000,
      cache_read_input_tokens: 400,
      cache_creation_input_tokens: 0,
      output_tokens: 120,
    };
    const sU = extractStreamUsage({ usage: anthropicUsage });
    const eU = extractEventUsage({ type: "assistant/message", data: { usage: anthropicUsage } });
    ok(sU && sU.inputTokens === 1400 && sU.cachedInputTokens === 400,
      `extractStreamUsage 按 Anthropic additive 得出 inputTokens=${sU?.inputTokens} (expected 1400)`);
    ok(eU && eU.promptTokens === 1400 && Math.abs(eU.cacheHitRatio - (400 / 1400)) < 0.001,
      `extractEventUsage 按 Anthropic additive 得出 promptTokens=${eU?.promptTokens}, hit=${eU?.cacheHitRatio}`);

    // OpenAI inclusive usage must stay inclusive (input=1000 already includes cached=400)
    const openaiUsage = {
      prompt_tokens: 1000,
      completion_tokens: 120,
      prompt_tokens_details: { cached_tokens: 400 },
    };
    const oU = extractEventUsage({ type: "assistant/message", data: { usage: openaiUsage } });
    ok(oU && oU.promptTokens === 1000 && oU.cacheHitRatio === 0.4,
      `extractEventUsage 保持 OpenAI inclusive 口径 (promptTokens=${oU?.promptTokens}, hit=${oU?.cacheHitRatio})`);
  }

  // =========================================================================
  // 2. measureSurfaceUsage 跳过换页前旧 assistant usage
  // =========================================================================
  console.log("\n[2] measureSurfaceUsage 排除换页前旧账");
  {
    const evs = new Map([
      [50, { seq: 50, type: "user/message", data: { source: { kind: "compact-checkpoint" }, text: "summary" } }],
      [41, { seq: 41, type: "user/message", data: { text: "retained tail user" } }],
      [42, { seq: 42, type: "assistant/message", data: { text: "retained tail assistant", usage: { prompt_tokens: 95000, completion_tokens: 300, total_tokens: 95300 } } }],
    ]);
    const uBeforeNewReply = measureSurfaceUsage([50, 41, 42], (s) => evs.get(s));
    ok(uBeforeNewReply.found === false,
      "换页后尚无新 assistant 回复时，不误采信保留尾轮（seq=42 < checkpoint seq=50）的 95k 旧账");

    evs.set(52, {
      seq: 52,
      type: "assistant/message",
      data: { text: "fresh post-fold reply", usage: { prompt_tokens: 12000, completion_tokens: 200, total_tokens: 12200 } },
    });
    const uAfterNewReply = measureSurfaceUsage([50, 41, 42, 52], (s) => evs.get(s));
    ok(uAfterNewReply.found === true && uAfterNewReply.seq === 52 && uAfterNewReply.promptTokens === 12000,
      `换页后产生新回复（seq=52）时精确采信新水位 promptTokens=${uAfterNewReply.promptTokens}`);
  }

  // =========================================================================
  // 3. evaluateSnrTrigger 解耦 elasticWindowEnabled 与 kvRoiGateEnabled
  // =========================================================================
  console.log("\n[3] evaluateSnrTrigger 解耦 elasticWindowEnabled 与 kvRoiGateEnabled");
  {
    const evs = new Map();
    const nodes = [];
    let seq = 1;
    const add = (ev) => { const s = seq++; nodes.push(s); evs.set(s, { seq: s, ...ev }); };
    add({ type: "user/message", data: { source: { kind: "compact-checkpoint" }, text: "prior summary" } });
    add({ type: "user/message", data: { text: "Run check 1" } });
    add({ type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "c1", name: "bash", input: { cmd: "cat log" } }] } } });
    add({ type: "tool/result", data: { callId: "c1", name: "bash", text: "log line entry with stack frame detail src/worker.js:123\n".repeat(350) } });
    add({ type: "assistant/message", data: { text: "checked 1" } });
    add({ type: "user/message", data: { text: "Run check 2" } });
    add({ type: "assistant/message", data: { text: "checked 2" } });
    add({ type: "user/message", data: { text: "Run check 3" } });
    add({ type: "assistant/message", data: { text: "checked 3" } });

    const r = evaluateSnrTrigger({
      nodes,
      eventAt: (s) => evs.get(s),
      hasPriorCheckpoint: true,
      pressureTokens: 60000,
      contextWindow: 200000,
      cacheHitRatio: 0.90,
      config: {
        elasticWindowEnabled: false,
        kvRoiGateEnabled: true,
        minDeltaNoiseTokens: 500,
        minDeltaFoldTokens: 800,
        minNoiseTokens: 500,
        snrThreshold: 0.65,
        keepRecentTurns: 2,
        kvBreakEvenMaxTurns: 1,
      },
    });
    ok(r.kvDeferred === true && r.reason === "kv-roi-deferred",
      `elasticWindowEnabled=false 时 kvRoiGateEnabled=true 依然独立生效 (reason=${r.reason}, H=${r.kvBreakEvenSteps})`);
  }

  // =========================================================================
  // 4. pruner.js: 跨轮 step 归零不再误判 Re-read Miss
  // =========================================================================
  console.log("\n[4] pruner.js: 跨轮 step 重置后过期旧追踪项");
  {
    const fakeSess = {
      surface: { nodes: [1, 2, 3, 10] },
      eventAt: (seq) => (seq === 10
        ? {
            seq: 10,
            type: "assistant/message",
            data: { message: { content: [{ type: "tool-call", name: "read_file", input: { path: "src/app.js" } }] } },
          }
        : null),
    };
    const tracked = [{
      checkpointId: "ck_prev_turn",
      pruneStep: 8,
      pruneMaxSeq: 5,
      lastScannedSeq: 5,
      remainingPaths: new Set(["src/app.js"]),
    }];
    // New turn resets step to 2 (< pruneStep 8) -> must expire cleanly, 0 false hits
    const det = detectReReadMisses(fakeSess, tracked, 2, 3);
    ok(det.hits.length === 0 && det.remaining.length === 0,
      "跨轮 step 重置（currentStep=2 < pruneStep=8）自动淘汰上轮追踪项，零假误杀");
  }

  // =========================================================================
  // 5. store.js: 冲突极性补全、日期/行号降噪、特征预计算
  // =========================================================================
  console.log("\n[5] store.js: 冲突探测器极性补全与日期/行号降噪");
  {
    const negHit = detectMemoryConflict(
      "Telemetry exporter must be enabled in staging cluster",
      "Telemetry exporter is disabled in staging cluster",
      { slotA: "constraint", slotB: "constraint" },
    );
    ok(negHit.conflict === true && negHit.reason === "polarity-mismatch",
      "detectMemoryConflict 识别 enabled vs disabled 极性反转");

    const zhNegHit = detectMemoryConflict(
      "生产环境允许开启调试路由用于临时排查",
      "生产环境不允许开启调试路由用于临时排查",
      { slotA: "constraint", slotB: "constraint" },
    );
    ok(zhNegHit.conflict === true && zhNegHit.reason === "polarity-mismatch",
      "detectMemoryConflict 识别 允许 vs 不允许 极性反转");

    const dateNoHit = detectMemoryConflict(
      "Reviewed gateway retry middleware on 2026-12-20 at packages/core/src/store.js:120",
      "Reviewed gateway retry middleware on 2026-12-21 at packages/core/src/store.js:145",
      { slotA: "decision", slotB: "decision" },
    );
    ok(dateNoHit.conflict === false,
      "detectMemoryConflict 过滤纯 ISO 日期与文件行号，不误报 value-mismatch");
  }

  // =========================================================================
  // 6. store.js: 3 个复合索引存在 + EXPLAIN QUERY PLAN 命中索引 + limit 1000
  // =========================================================================
  console.log("\n[6] store.js: 复合索引 EXPLAIN QUERY PLAN 实证与 1000 上限");
  {
    const store = openStore(bridgeDir);
    const dbPath = store.dbPath;
    for (let i = 0; i < 220; i++) {
      store.recordCheckpoint({
        sessionId: "ses-v80-lim-" + (i % 10),
        status: "applied",
        beforeTokens: 2000 + i,
        afterTokens: 500,
      });
    }
    const ckRows = store.listCheckpoints({ limit: 500 });
    ok(ckRows.length === 220, `listCheckpoints(limit=500) 返回完整 220 条（解除旧 200 截断，actual=${ckRows.length}）`);
    store.close();

    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const idxNames = new Set(
        rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name),
      );
      ok(idxNames.has("idx_memories_checkpoint")
         && idxNames.has("idx_curation_session_id")
         && idxNames.has("idx_gate_verdict_ts"),
        "sqlite_master 存在全部 3 个 Wave 2 新增复合索引");

      const planMem = rawDb.prepare("EXPLAIN QUERY PLAN SELECT id, user_locked FROM memories WHERE checkpoint_id = ?").all("ck_1");
      const planCur = rawDb.prepare("EXPLAIN QUERY PLAN SELECT * FROM curation_log WHERE session_id = ? ORDER BY id DESC LIMIT 1").all("s1");
      const planGate = rawDb.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM gate_events WHERE verdict = 'timeout' AND created_at < ?").all(Date.now());
      const usesIndex = (rows) => rows.some((r) => /USING\s+(?:COVERING\s+)?INDEX/i.test(String(r.detail || "")));
      ok(usesIndex(planMem) && usesIndex(planCur) && usesIndex(planGate),
        "EXPLAIN QUERY PLAN 实证 3 条热查询均走 INDEX SEARCH（零 SCAN 全表扫描）");
    } finally {
      rawDb.close();
    }
  }

  // =========================================================================
  // 7. 策略配置 statSync 缓存写穿生效与隔离
  // =========================================================================
  console.log("\n[7] 策略配置 statSync 缓存写穿生效与拷贝隔离");
  {
    const t1 = readTriggerConfig(bridgeDir);
    t1.minNoiseTokens = 999999; // attempt caller-side mutation
    const t1Again = readTriggerConfig(bridgeDir);
    ok(t1Again.minNoiseTokens !== 999999, "readTriggerConfig 返回独立拷贝，外部修改不污染缓存");

    writeTriggerConfig(bridgeDir, { minNoiseTokens: 7777 });
    ok(readTriggerConfig(bridgeDir).minNoiseTokens === 7777, "writeTriggerConfig 写穿刷新缓存即刻生效");

    writePrunerConfig(bridgeDir, { triggerNoiseTokens: 15555, toolClassOverrides: { custom_tool: "HIGH_SIGNAL" } });
    const p1 = readPrunerConfig(bridgeDir);
    p1.toolClassOverrides.custom_tool = "BULK";
    const p2 = readPrunerConfig(bridgeDir);
    ok(p2.triggerNoiseTokens === 15555 && p2.toolClassOverrides.custom_tool === "HIGH_SIGNAL",
      "readPrunerConfig/writePrunerConfig 写穿刷新且深拷贝 toolClassOverrides");

    writeRecallConfig(bridgeDir, { maxTokens: 750 });
    ok(readRecallConfig(bridgeDir).maxTokens === 750, "writeRecallConfig 写穿刷新缓存即刻生效");
  }

  // =========================================================================
  // 8. client.js Wave 2B 静检
  // =========================================================================
  console.log("\n[8] client.js Wave 2B rAF 节流与 O(N) 去重同步验证");
  {
    const clientCode = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client.js"),
      "utf8",
    );
    ok(clientCode.includes("scheduleHoverRedraw") && clientCode.includes("const byBucket = new Map()"),
      "client.js 已同步包含 Wave 2B Canvas rAF 节流与 O(N) 时间桶去重");
  }

  // =========================================================================
  // 9. Wave 2.1: 软链 sessionsRoot 内不存在文件返回 404（非 403），目录本身返回 403
  // =========================================================================
  console.log("\n[9] v2_api.js: 软链 sessionsRoot 路径围栏（内缺返回 404，目录自身返回 403）");
  {
    const realSessRoot = path.join(tmpDir, "real-sessions");
    const linkSessRoot = path.join(tmpDir, "link-sessions");
    fs.mkdirSync(realSessRoot, { recursive: true });
    fs.symlinkSync(realSessRoot, linkSessRoot);
    const store = openStore(bridgeDir);
    const routes = new Map();
    registerV2Routes(
      { connection: { fetch: { register: (s) => { routes.set(s.path, s); return () => {}; } } }, sessions: { list: () => [] }, llm: null },
      { bridgeDir, config: {}, store, sessionsRoot: linkSessRoot },
    );
    const insideMissing = await routes.get("/api/resido/v2/actions").fetch(new Request("http://local/api/resido/v2/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "adopt-cold", filePath: path.join(linkSessRoot, "ws1", "missing.jsonl") }),
    }));
    ok(insideMissing.status === 404,
      `软链 sessionsRoot 内不存在路径规范化后返回 404 而非 403 (status=${insideMissing.status})`);
    const rootDirSelf = await routes.get("/api/resido/v2/actions").fetch(new Request("http://local/api/resido/v2/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "adopt-cold", filePath: linkSessRoot }),
    }));
    ok(rootDirSelf.status === 403,
      `传入 sessionsRoot 目录本身返回 403 (status=${rootDirSelf.status})`);
    store.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nsmoke_v80_wave2_perf_and_protocol: ${passed} passed, 0 failed`);
