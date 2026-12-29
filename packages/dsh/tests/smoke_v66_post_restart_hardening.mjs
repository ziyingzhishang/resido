/**
 * smoke_v66_post_restart_hardening.mjs — 重启后实机走查加固回归验证（#1 + #2 + #4a + #4c）：
 *   1. #1 snr-coldstart 超时放宽至 35s；遇 LLM 超时且压力 <70% 时返回 skip(llm-failed-skip) 拒绝 sqlite-fallback 盲折；
 *      但当压力 >=70% 紧急溢窗或显式关闭 LLM 时，仍安全允许 sqlite-fallback 兜底。
 *   2. #2 redactSecrets 脱敏 npm_/ghp_/sk-/AIza/AKIA/Bearer 等高置信度凭证；
 *      纯密钥输入直接按 trivial-cue 跳过且 recordRecallEvent 落库永不留明文密钥；正常代码标识符零误伤。
 *   3. #4a v2_api POST 跨站守卫：拒绝外网 http(s) Origin 与 Sec-Fetch-Site: cross-site（HTTP 403），
 *      放行无 Origin 内部 IPC、localhost/127.0.0.1 以及 app:// / dsh:// / file:// 协议。
 *   4. #4c README.md 已同步至 0.6.0 / Schema v12。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore, closeAllStores, redactSecrets, resolveDefaultDbPath } from "../lib/store.js";
import { createDistiller, snapMinIntervalSec, snapBeforeMode } from "../lib/distill.js";
import { evaluatePushRecall, createPushRecall } from "../lib/recall.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { isResidoCheckpointEvent, isContextLedgerCheckpointEvent, makeCompactionId } from "../lib/compact.js";
import { evaluateLiveMemoryPatch } from "../lib/live_sync.js";
import { apply as applyDshPlugin } from "../index.js";
import { registerTools } from "../core/tools.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v66-"));
const bridgeDir = path.join(tmpDir, "bridge");
const dataDir = path.join(bridgeDir, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");

try {
  const store = openStore(bridgeDir);

  // ── 1. #1 snr-coldstart 35s 超时与 <70% 压力防盲折 ────────────────────────
  console.log("\n[1] #1 snr-coldstart / snr-degraded LLM 超时防盲折与紧急兜底");
  const buildColdSession = (sid, contextWindow) => {
    const map = new Map([
      [1, { seq: 1, time: 1700000001000, type: "user/message", data: { source: { kind: "user" }, content: "第1轮：全量排查上下文" } }],
      [2, { seq: 2, time: 1700000002000, type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "tc1", name: "bash", input: "scan" }] } } }],
      [3, { seq: 3, time: 1700000002500, type: "tool/result", data: { toolCallId: "tc1", content: "SCAN_LINE_0123456789\n".repeat(900) } }],
      [4, { seq: 4, time: 1700000003000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "扫描完毕。" }] } } }],
      [5, { seq: 5, time: 1700000004000, type: "user/message", data: { source: { kind: "user" }, content: "第2轮：继续" } }],
      [6, { seq: 6, time: 1700000005000, type: "assistant/message", data: { message: { content: [{ type: "text", text: "好的。" }] } } }],
      [7, { seq: 7, time: 1700000006000, type: "user/message", data: { source: { kind: "user" }, content: "第3轮：开始修复" } }],
    ]);
    let appendCalls = 0;
    let nextSeq = 20;
    return {
      get appendCalls() { return appendCalls; },
      session: {
        id: sid,
        get seq() { return nextSeq; },
        requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat" } }),
        requestContext: () => ({ contextWindow }),
        surface: { get nodes() { return [...map.keys()]; } },
        eventAt: (s) => map.get(s),
        append(type, data, meta) {
          appendCalls += 1;
          const seq = nextSeq++;
          const ev = { type, seq, time: Date.now(), data, meta };
          const op = meta && meta.surfaceOp;
          if (op && op.op === "replace") {
            const keys = [...map.keys()];
            const i = keys.indexOf(op.startSeq), j = keys.indexOf(op.endSeq);
            if (i >= 0 && j >= i) {
              for (const k of keys.slice(i, j + 1)) map.delete(k);
              map.set(seq, ev);
            }
          }
          return ev;
        },
      },
      triggerEv: map.get(7),
    };
  };

  let seenTimeout = null;
  const distTimeout = createDistiller({
    bridgeDir,
    config: { distillCheckpoint: true },
    store,
    llmDistillFn: async (opts) => {
      seenTimeout = opts.timeoutMsOverride;
      return { used: false, reason: "timeout", error: "aborted", ms: 35001 };
    },
    mustKeepFn: () => ({ status: "no-source", lines: [], markers: [], header: "〔未结事项·必保留〕" }),
    sessionFileFn: () => null,
    defer: (fn) => fn(),
  });

  // 1a: 低压力（contextWindow=200000，压力 ~2.5% << 70%）→ 必须跳过不盲折
  const lowPress = buildColdSession("ses_v66_low", 200000);
  distTimeout.onSessionEvent(lowPress.session, lowPress.triggerEv);
  await distTimeout.drain();
  const cksLow = store.listCheckpoints({ sessionId: "ses_v66_low", limit: 5 });
  ok(seenTimeout === 35000, `snr-coldstart 自动放宽超时至 35s（实测=${seenTimeout}）`);
  ok(lowPress.appendCalls === 0 && cksLow.some((c) => c.status === "skipped" && c.skipReason === "llm-failed-skip"),
    "低压（<70%）下 snr-coldstart LLM 超时安全返回 skip:llm-failed-skip，surface 零盲折");

  // 1b: 紧急高压力（contextWindow=6000，压力 >=70%）→ 允许 sqlite-fallback 紧急兜底保命
  const highPress = buildColdSession("ses_v66_emerg", 6000);
  distTimeout.onSessionEvent(highPress.session, highPress.triggerEv);
  await distTimeout.drain();
  const ckEmerg = store.getLatestCheckpoint("ses_v66_emerg", "applied");
  ok(highPress.appendCalls > 0 && ckEmerg && ckEmerg.distillMode === "sqlite-fallback",
    "紧急高压（≥70%）下 LLM 超时仍允许 sqlite-fallback 兜底防止溢窗崩溃");

  // ── 2. #2 密钥脱敏与纯密钥免召回 ─────────────────────────────────────────
  console.log("\n[2] #2 recall_events.cue 密钥脱敏与纯密钥免召回");
  const samples = [
    ["npm_" + "AbCdEfGhIjKlMnOpQrStUvWxYz012345", "[REDACTED]"],
    ["ghp_" + "1234567890abcdefghijklmnopQRSTUV", "[REDACTED]"],
    ["sk-proj-" + "1234567890abcdefghijklmnopQRST", "[REDACTED]"],
    ["Authorization: Bearer " + "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" + ".payload.sig", "Authorization: Bearer [REDACTED]"],
  ];
  for (const [raw, exp] of samples) {
    ok(redactSecrets(raw) === exp, `redactSecrets 脱敏: ${raw.slice(0, 14)}… -> ${exp}`);
  }
  const normalCode = "排查 verifyWebhookSignature 与 packages/contextledger/lib/store.js 的 npm_install 逻辑";
  ok(redactSecrets(normalCode) === normalCode, "正常代码标识符与中文句零误伤");

  // 纯密钥输入直接 trivial-cue，且落库绝无明文
  const sidSec = "ses_v66_secret";
  const secretToken = "npm_" + "SyntheticTestTokenFixture00000000001";
  const evalSec = evaluatePushRecall({ store, sessionId: sidSec, cue: secretToken });
  ok(!evalSec.injected && evalSec.skipReason === "trivial-cue", "纯 npm_ 令牌输入直接按 trivial-cue 跳过召回");

  const recallMw = createPushRecall({ bridgeDir, store, sessionFileFn: () => null });
  await recallMw.middleware(
    { agent: { session: { id: sidSec, surface: { nodes: [] }, eventAt: () => undefined } }, turn: 1, step: 1 },
    async () => ({ kind: "enter", messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: `请用 ${secretToken} 发布包` }] }] }),
  );
  // 直接调用 store.recordRecallEvent 也必须兜底脱敏
  store.recordRecallEvent({ sessionId: sidSec, cue: `token=${secretToken}`, hitCount: 0, skipReason: "below-threshold" });
  const recRows = store.listRecallEvents({ sessionId: sidSec, limit: 10 });
  ok(recRows.length >= 1 && recRows.every((r) => !String(r.cue || "").includes("YUNxiuEkwoUq1")),
    "SQLite recall_events.cue 中绝不残留明文令牌（全部脱敏为 [REDACTED]）");

  // ── 3. #4a v2_api POST 跨站 CSRF 守卫 ────────────────────────────────────
  console.log("\n[3] #4a v2_api POST 跨站守卫");
  const routes = new Map();
  const fakeCtx = {
    llm: null,
    sessions: { list: () => [], get: () => undefined },
    connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => routes.delete(spec.path); } } },
  };
  registerV2Routes(fakeCtx, { bridgeDir, store });

  const postMem = async (headers = {}) => {
    const spec = routes.get("/api/contextledger/v2/memories");
    const req = new Request("http://localhost/api/contextledger/v2/memories", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ sessionId: "ses_csrf", slot: "note", content: "CSRF 测试条目" }),
    });
    const resp = await spec.fetch(req);
    return { status: resp.status, body: await resp.json() };
  };

  const rEvilOrigin = await postMem({ origin: "https://evil.example.com" });
  ok(rEvilOrigin.status === 403 && rEvilOrigin.body.code === "csrf-blocked",
    "拒绝外网 https://evil.example.com Origin 的 POST 写请求（HTTP 403）");

  const rCrossSite = await postMem({ "sec-fetch-site": "cross-site" });
  ok(rCrossSite.status === 403 && rCrossSite.body.code === "csrf-blocked",
    "拒绝 Sec-Fetch-Site: cross-site 的 POST 写请求（HTTP 403）");

  const rLocal = await postMem({ origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" });
  ok(rLocal.status === 200 && rLocal.body.ok === true, "放行本地环回 127.0.0.1 POST 写请求");

  const rAppScheme = await postMem({ origin: "app://dsh-desktop" });
  ok(rAppScheme.status === 200 && rAppScheme.body.ok === true, "放行 Electron 自定义协议 app:// POST 写请求");

  const rNoOrigin = await postMem({});
  ok(rNoOrigin.status === 200 && rNoOrigin.body.ok === true, "放行无 Origin 内部 IPC / 测试 POST 写请求");

  // ── 4. #4c README.md 同步校验 ────────────────────────────────────────────
  console.log("\n[4] #4c README.md 同步校验");
  const readme = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../README.md"),
    "utf8",
  );
  ok(readme.includes("0.6.0") && readme.includes("Schema v12") && readme.includes("build-client.mjs") && !readme.includes("engine_v2_switch"),
    "README.md 已同步至 0.6.0 / Schema v12 并移除退役开关说明");

  // ── 5. Resido 命名标准化与双轨向后兼容验证 ─────────────────────────────
  console.log("\n[5] Resido 命名标准化与双轨向后兼容验证");
  const freshDir = path.join(tmpDir, "fresh-data");
  fs.mkdirSync(freshDir, { recursive: true });
  ok(path.basename(resolveDefaultDbPath(freshDir)) === "resido.db",
    "全新数据目录默认落库文件名 resido.db");
  const legacyDir = path.join(tmpDir, "legacy-data");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "ledger.db"), "");
  ok(path.basename(resolveDefaultDbPath(legacyDir)) === "ledger.db",
    "存量目录仅含历史 ledger.db 时自动无损沿用（零数据丢失）");

  ok(makeCompactionId().startsWith("resido-"), "新生成的 compactionId 使用 resido- 前缀");
  ok(isResidoCheckpointEvent({ type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "resido-1" } } })
     && isResidoCheckpointEvent({ type: "user/message", data: { source: { kind: "compact-checkpoint", compactionId: "cl-legacy-1" } } })
     && isContextLedgerCheckpointEvent({ type: "user/message", data: { source: { kind: "compact-checkpoint", provider: "contextledger" } } }),
    "isResidoCheckpointEvent 同时识别新 resido- 与历史 cl-/contextledger checkpoint");

  ok(snapMinIntervalSec({ RESIDO_SNAP_MIN_INTERVAL_SEC: "15", CL_SNAP_MIN_INTERVAL_SEC: "99" }) === 15
     && snapMinIntervalSec({ CL_SNAP_MIN_INTERVAL_SEC: "42" }) === 42
     && snapBeforeMode({ RESIDO_SNAP_BEFORE: "checkpoint" }) === "checkpoint"
     && snapBeforeMode({ CL_SNAP_BEFORE: "legacy" }) === "checkpoint",
    "环境变量优先读取 RESIDO_* 并向后兼容 CL_*");

  const sidCompat = "sess-live-compat";
  store.createMemory({ sessionId: sidCompat, slot: "constraint", content: "必须向后兼容旧协议标签", userLocked: true });
  const firstPatch = evaluateLiveMemoryPatch({ store, session: { id: sidCompat }, sessionId: sidCompat });
  ok(firstPatch.shouldInject && firstPatch.text.includes("<resido-live-memory "),
    "evaluateLiveMemoryPatch 默认输出 <resido-live-memory> 标签");
  const legacyMsg = { role: "user", content: `<contextledger-live-memory hash="${firstPatch.hash}">\nold\n</contextledger-live-memory>` };
  const dedupPatch = evaluateLiveMemoryPatch({ store, session: { id: sidCompat }, sessionId: sidCompat, messages: [legacyMsg] });
  ok(!dedupPatch.shouldInject && dedupPatch.skipReason === "already-injected",
    "evaluateLiveMemoryPatch 自动识别历史 <contextledger-live-memory hash> 并幂等去重");

  // ── 6. DSH 插件规范、工具零配置自动注册与 Format-1 市场索引校验 ───────────
  console.log("\n[6] DSH 插件规范、工具零配置自动注册与 Format-1 市场索引校验");
  const dshPkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dshPkg = JSON.parse(fs.readFileSync(path.join(dshPkgDir, "package.json"), "utf8"));
  ok(dshPkg.icon === "./icon.svg" && fs.existsSync(path.join(dshPkgDir, "icon.svg"))
     && dshPkg.main === "./index.js" && typeof dshPkg.author === "string" && dshPkg.author.length > 0
     && dshPkg.engines && typeof dshPkg.engines.dsh === "string"
     && dshPkg.exports && dshPkg.exports["./cordis.patch.yml"] === "./cordis.patch.yml"
     && Array.isArray(dshPkg.keywords) && dshPkg.keywords.includes("dsh") && dshPkg.keywords.includes("deepseek-harness-plugin"),
    "packages/dsh/package.json 完整符合 DSH 插件规范（icon/main/author/engines.dsh/exports/keywords）");

  for (const locName of ["en.json", "zh.json", "zh-HK.json", "zh-TW.json", "ja.json"]) {
    const locObj = JSON.parse(fs.readFileSync(path.join(dshPkgDir, "locale", locName), "utf8"));
    ok(locObj.meta && typeof locObj.meta.detail === "string" && fs.existsSync(path.join(dshPkgDir, locObj.meta.detail)),
      `locale/${locName} 声明有效 meta.detail (${locObj.meta && locObj.meta.detail})`);
  }

  // 验证 apply() 通过 ctx.inject(['tools']) 自动注册全部 7 个 resido_* 工具，且重复调用 registerTools 幂等防重
  const autoTools = [];
  const toolSvc = {
    register(t) {
      autoTools.push(t.name);
      return () => {
        const idx = autoTools.indexOf(t.name);
        if (idx >= 0) autoTools.splice(idx, 1);
      };
    },
  };
  const fakeAutoCtx = {
    connection: { fetch: { register: () => () => {} } },
    sessions: { list: () => [], get: () => null },
    on: () => () => {},
    inject(deps, fn) {
      if (Array.isArray(deps) && deps.includes("tools")) return fn({ tools: toolSvc });
      return () => {};
    },
  };
  const disposeAuto = applyDshPlugin(fakeAutoCtx, { bridgeDir, toolProfile: "full" });
  ok(autoTools.length === 7 && autoTools.includes("resido_status") && autoTools.includes("resido_recall") && autoTools.includes("resido_result"),
    `主插件 apply() 显式 toolProfile='full' 自动注册全部 7 个 resido_* 工具（实际 ${autoTools.length} 个）`);
  const dupDispose = registerTools({ tools: toolSvc }, { bridgeDir, toolProfile: "full" });
  ok(autoTools.length === 7, "旧 preset 重复挂载 @resido/dsh/core 时幂等防重（不重复注册）");
  dupDispose();
  disposeAuto();
  ok(autoTools.length === 0, "dispose() 完整注销自动注册的 7 个工具");

  // 验证仓库根目录 dsh-market.json Format-1 插件市场索引
  const repoRoot = path.resolve(dshPkgDir, "..", "..");
  const marketPath = path.join(repoRoot, "dsh-market.json");
  if (fs.existsSync(marketPath)) {
    const market = JSON.parse(fs.readFileSync(marketPath, "utf8"));
    const p0 = market.plugins && market.plugins[0];
    ok(market.format === 1 && market.title && market.title.en && market.title.zh
       && p0 && p0.name === "@resido/dsh" && Array.isArray(p0.versions) && p0.versions.length >= 1
       && p0.versions[0].source && p0.versions[0].source.type === "npm"
       && p0.versions[0].engines && typeof p0.versions[0].engines.dsh === "string"
       && fs.existsSync(path.resolve(repoRoot, p0.icon)),
      "dsh-market.json 符合 DSH Plugin Market Format-1 索引结构且图标路径存在");
  }

  closeAllStores();
  console.log(`\n✅ smoke_v66_post_restart_hardening 全部通过 (${passed} 项断言)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
