#!/usr/bin/env node
/**
 * smoke_core_v07_w12_wiring.mjs — Wave 12 Core wiring regression tests:
 *   1. Zero-dep HTTP EmbeddingPort (mock /v1/embeddings server, URL normalization, timeout & 500 fail-soft, secret safety)
 *   2. Lazy idempotent SQLite `memory_embeddings` cache (0 table when disabled, cache hits avoid duplicate HTTP calls)
 *   3. evaluatePushRecallAsync RRF rescues zero-lexical-overlap paraphrase queries
 *   4. Delta v2 `fact_key` / `event_time` parsing -> applyDistilledSlots bi-temporal closure & echo quarantine
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { openStore } from "@resido/core/store";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_EMBEDDING_CONFIG,
  readEmbeddingConfig,
  writeEmbeddingConfig,
  createHttpEmbeddingPort,
  createCachedEmbeddingPort,
} from "@resido/core/embedding-http";
import { parseDeltaDistillJson } from "@resido/core/llm-distill";
import { evaluatePushRecallAsync } from "@resido/core/recall";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
}

// Deterministic semantic vector fixture for zero-overlap paraphrase rescue
function mockVec(text) {
  const s = String(text || "").toLowerCase();
  if (/database|postgres|pgbouncer|pool|connection|饱和|连接池/.test(s)) return [1, 0, 0, 0];
  if (/theme|dark|css|color|palette|深色/.test(s)) return [0, 1, 0, 0];
  if (/deploy|region|frankfurt|tokyo|区域/.test(s)) return [0, 0, 1, 0];
  return [0, 0, 0, 1];
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w12-core-"));
let mode = "ok";
let httpCalls = 0;
let lastAuth = "";

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    httpCalls += 1;
    lastAuth = String(req.headers.authorization || "");
    if (mode === "error500") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "boom" }));
      return;
    }
    if (mode === "slow") {
      setTimeout(() => {
        try {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
        } catch (_err) { void _err; }
      }, 600);
      return;
    }
    const parsed = JSON.parse(body || "{}");
    const inputs = Array.isArray(parsed.input) ? parsed.input : [String(parsed.input || "")];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: inputs.map((t, index) => ({ index, embedding: mockVec(t) })),
    }));
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}/v1`;

try {
  // [1] Config sanitization & default-off contract
  const bridgeDir = path.join(tmp, "bridge");
  fs.mkdirSync(bridgeDir, { recursive: true });
  const defCfg = readEmbeddingConfig(bridgeDir);
  ok(defCfg.enabled === false && DEFAULT_EMBEDDING_CONFIG.enabled === false, "embedding defaults to disabled");

  writeEmbeddingConfig(bridgeDir, { enabled: true, baseUrl, model: "mock-emb-1", apiKey: "sk-SUPER-SECRET-NEVER-DISK" });
  const rawSettings = fs.readFileSync(path.join(bridgeDir, "data", "settings.json"), "utf8");
  ok(!rawSettings.includes("sk-SUPER-SECRET"), "writeEmbeddingConfig strips raw apiKey before writing settings.json");
  const loadedCfg = readEmbeddingConfig(bridgeDir);
  ok(loadedCfg.enabled === true && loadedCfg.baseUrl === baseUrl && loadedCfg.model === "mock-emb-1", "readEmbeddingConfig reads unified settings.json");

  // [2] Disabled port creates ZERO memory_embeddings table
  const dbPath = path.join(tmp, "data", "resido.db");
  const store = openStore(path.join(tmp, "data"), { dbPath, autoMigrate: false });
  const disabledPort = createHttpEmbeddingPort({ enabled: false, baseUrl: "" });
  const wrappedDisabled = createCachedEmbeddingPort(disabledPort, store);
  ok(wrappedDisabled.isAvailable() === false, "disabled HTTP port reports unavailable");
  const hasTable = () => {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try { return Boolean(ro.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_embeddings'").get()); }
    finally { ro.close(); }
  };
  ok(!hasTable(), "memory_embeddings table NOT created when embedding is disabled");

  // [3] Live HTTP EmbeddingPort + caching + auth header + fail-soft (500 & timeout)
  const rawPort = createHttpEmbeddingPort({ enabled: true, baseUrl, model: "mock-emb-1", apiKey: "tok-123", timeoutMs: 250 });
  const cachedPort = createCachedEmbeddingPort(rawPort, store);
  ok(cachedPort.isAvailable() === true, "configured HTTP port reports available");

  const v1 = await cachedPort.embed("pgbouncer pool saturated");
  ok(Array.isArray(v1) && v1[0] === 1 && lastAuth === "Bearer tok-123", "embed returns vector and passes Bearer header");
  const callsAfterFirst = httpCalls;
  const v2 = await cachedPort.embed("pgbouncer pool saturated");
  ok(Array.isArray(v2) && v2[0] === 1 && httpCalls === callsAfterFirst, "second embed hits SQLite memory_embeddings cache (0 extra HTTP call)");

  ok(hasTable(), "memory_embeddings table created lazily on first enabled embed");

  mode = "error500";
  const v500 = await rawPort.embed("uncached 500 query");
  ok(v500 === null, "500 response fails soft returning null");

  mode = "slow";
  const vSlow = await rawPort.embed("uncached slow timeout query");
  ok(vSlow === null, "timeout fails soft returning null without throwing");
  mode = "ok";

  // [4] evaluatePushRecallAsync RRF rescues zero-lexical-overlap OOD paraphrase
  store.createMemory({
    sessionId: "ses-rrf",
    scope: "session",
    slot: "decision",
    content: "Configured pgbouncer pool size to 64 for database stability.",
    origin: "user",
    userLocked: true,
  });
  store.createMemory({
    sessionId: "ses-rrf",
    scope: "session",
    slot: "note",
    content: "Adopted slate palette for dark theme CSS tokens.",
    origin: "llm",
  });
  const asyncRes = await evaluatePushRecallAsync({
    store,
    sessionId: "ses-rrf",
    cue: "为什么数据库连接池会饱和？",
    config: { enabled: true, maxItems: 3, maxTokens: 400, minScore: 0.2 },
    embeddingPort: cachedPort,
  });
  ok(asyncRes.injected && asyncRes.items.some((it) => it.content.includes("pgbouncer")), `evaluatePushRecallAsync rescues zero-overlap paraphrase (channel=${asyncRes.channel})`);

  // [5] Delta v2 fact_key / event_time -> applyDistilledSlots bi-temporal closure & echo quarantine
  const sid = "ses-w12-delta";
  const mOld = store.createMemory({
    sessionId: sid,
    scope: "session",
    slot: "decision",
    content: "Primary deploy region is eu-central-1",
    factKey: "deploy_region",
    eventTime: "2026-10-01",
    origin: "llm",
  });
  const mEcho = store.createMemory({
    sessionId: sid,
    scope: "session",
    slot: "progress",
    content: "Smoke check passed with eu-central-1 baseline",
    origin: "llm",
  });
  const catalog = [{ mid: "M1", mem: mOld }, { mid: "M2", mem: mEcho }];
  const deltaJson = JSON.stringify({
    mode: "delta",
    keep: ["M2"],
    replace: [{ old: "M1", text: "Primary deploy region is ap-northeast-1", fact_key: "deploy_region", event_time: "2026-11-15" }],
    add: [{ slot: "verified_state", text: "Failover drill executed cleanly", fact_key: "failover_drill", event_time: "2026-11-16" }],
  });
  const parsed = parseDeltaDistillJson(deltaJson, catalog);
  ok(parsed.replacements[0].factKey === "deploy_region" && parsed.replacements[0].eventTime === "2026-11-15", "parseDeltaDistillJson extracts fact_key & event_time on replace");
  const addIdx = parsed.progress.indexOf("Failover drill executed cleanly");
  ok(addIdx >= 0 && parsed.itemMeta.progress[addIdx]?.factKey === "failover_drill" && parsed.itemMeta.progress[addIdx]?.eventTime === "2026-11-16", "parseDeltaDistillJson extracts fact_key & event_time on add");

  store.applyDistilledSlots(sid, parsed, { archiveMissing: false });
  const oldAfter = store.getMemory(mOld.id);
  const echoAfter = store.getMemory(mEcho.id);
  ok(oldAfter.status === "archived" && oldAfter.validTo === "2026-11-15", `replaced memory closed with valid_to=2026-11-15 (got ${oldAfter.status}/${oldAfter.validTo})`);
  ok(echoAfter.status === "archived" && Boolean(echoAfter.validTo), `stale echo quarantined with valid_to (got ${echoAfter.status}/${echoAfter.validTo})`);

  // Direct add with matching fact_key supersedes previous active row
  const parsedAdd = parseDeltaDistillJson(JSON.stringify({
    mode: "delta",
    add: [{ slot: "decision", text: "Primary deploy region is us-west-2", fact_key: "deploy_region", event_time: "2026-12-01" }],
  }), []);
  store.applyDistilledSlots(sid, parsedAdd, { archiveMissing: false });
  const activeRegion = store.listMemories({ sessionId: sid, status: "active", limit: 20 })
    .filter((m) => m.factKey === "deploy_region");
  ok(activeRegion.length === 1 && activeRegion[0].content.includes("us-west-2"), "add with same fact_key supersedes prior active value cleanly");

  // Backward compatibility: legacy Delta JSON without fact_key/event_time still parses cleanly
  const legacyParsed = parseDeltaDistillJson(JSON.stringify({
    mode: "delta",
    add: [{ slot: "verified_state", text: "Legacy format without temporal keys" }],
  }), []);
  ok(legacyParsed.progress.length === 1 && legacyParsed.itemMeta.progress[0] === null, "legacy Delta JSON without fact_key/event_time stays backward compatible");

  store.close();
  console.log(`[smoke_core_v07_w12_wiring] PASS (${passed} assertions)`);
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
