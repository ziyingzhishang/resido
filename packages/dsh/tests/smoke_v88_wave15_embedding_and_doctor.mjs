/**
 * smoke_v88_wave15_embedding_and_doctor.mjs — Wave 15 (Route B: W15-01 & W15-04) verification:
 *   1. GET/POST /api/resido/v2/settings reads/writes `embedding` config and strictly strips raw `apiKey`.
 *   2. POST /api/resido/v2/settings { action: "test-embedding" } probes a local stub /embeddings endpoint
 *      and rejects non-http(s) protocols (e.g. file://).
 *   3. recordRecallEvent persists `channel`; cockpit analytics & @resido/mcp inspect aggregate channels.
 *   4. Unified `resido doctor` works across Core, @resido/mcp, and @resido/claude (cold-start zero-write).
 */
import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openStore } from "../lib/store.js";
import { registerV2Routes } from "../lib/v2_api.js";
import { collectInspectSnapshot, runDoctorCommand } from "../../mcp/lib/inspect.mjs";
import { dispatchClaudeHook } from "../../claude/src/hooks.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓ " + msg);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-w15-"));
const bridge = path.join(tmp, "bridge");
const dataDir = path.join(bridge, "data");
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "plugin_gate"), "on\n");
fs.writeFileSync(path.join(dataDir, "engine_v2"), "on\n");

// Start local stub OpenAI-compatible /v1/embeddings server
const stubServer = http.createServer((req, res) => {
  if (req.url === "/v1/embeddings" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
      }));
      void body;
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => stubServer.listen(0, "127.0.0.1", r));
const port = stubServer.address().port;
const stubBaseUrl = `http://127.0.0.1:${port}/v1`;

try {
  const store = openStore(bridge);
  const routes = new Map();
  registerV2Routes(
    { connection: { fetch: { register: (spec) => { routes.set(spec.path, spec); return () => {}; } } } },
    { bridgeDir: bridge, store, enablePulseTimer: false, resolveSessionCwd: () => tmp },
  );
  const settingsRoute = routes.get("/api/resido/v2/settings");

  // [1] GET /settings exposes embedding + defaults.embedding + embTimeoutMs bounds
  const getRes = await (await settingsRoute.fetch(new Request("http://127.0.0.1/api/resido/v2/settings"))).json();
  ok(getRes.ok && getRes.embedding && getRes.embedding.enabled === false, "GET /settings returns default disabled embedding");
  ok(getRes.defaults && getRes.defaults.embedding && Array.isArray(getRes.bounds.embTimeoutMs), "GET /settings exposes defaults.embedding and bounds.embTimeoutMs");

  // [2] POST /settings saves embedding config and strips raw apiKey from settings.json
  const postRes = await (await settingsRoute.fetch(new Request("http://127.0.0.1/api/resido/v2/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      embedding: {
        enabled: true,
        baseUrl: stubBaseUrl,
        model: "nomic-embed-text",
        apiKeyEnv: "RESIDO_TEST_EMB_KEY",
        apiKey: "sk-must-never-persist-12345",
        timeoutMs: 2000,
        cacheEnabled: true,
      },
    }),
  }))).json();
  ok(postRes.ok && postRes.embedding.enabled === true && postRes.embedding.model === "nomic-embed-text", "POST /settings persists embedding config");
  const rawSettingsText = fs.readFileSync(path.join(dataDir, "settings.json"), "utf8");
  ok(!rawSettingsText.includes("sk-must-never-persist-12345"), "settings.json strictly strips raw apiKey secret");

  // [3] POST /settings { action: "test-embedding" } probes stub server & rejects file://
  const probeOk = await (await settingsRoute.fetch(new Request("http://127.0.0.1/api/resido/v2/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "test-embedding", embedding: { baseUrl: stubBaseUrl, model: "nomic-embed-text" } }),
  }))).json();
  ok(probeOk.ok === true && probeOk.reachable === true && probeOk.dimensions === 4, `test-embedding probes stub cleanly (dim=${probeOk.dimensions}, ms=${probeOk.ms})`);

  const probeBad = await settingsRoute.fetch(new Request("http://127.0.0.1/api/resido/v2/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "test-embedding", embedding: { baseUrl: "file:///etc/passwd" } }),
  }));
  const probeBadJson = await probeBad.json();
  ok(probeBad.status === 400 && probeBadJson.reachable === false, "test-embedding rejects non-http(s) protocol");

  // [4] Recall channel persistence & aggregation (cockpit + @resido/mcp inspect)
  store.recordRecallEvent({
    sessionId: "s-ch", turn: 1, cue: "deploy region", candidateCount: 5, hitCount: 2,
    injectedTokens: 120, items: [{ id: "m1", content: "x" }], checkMs: 4, channel: "entity-graph",
  });
  store.recordRecallEvent({
    sessionId: "s-ch", turn: 2, cue: "previous rule", candidateCount: 4, hitCount: 1,
    injectedTokens: 80, items: [{ id: "m2", content: "y" }], checkMs: 3, channel: "bitemporal",
  });
  store.recordRecallEvent({
    sessionId: "s-ch", turn: 3, cue: "wal config", candidateCount: 6, hitCount: 1,
    injectedTokens: 90, items: [{ id: "m3", content: "z" }], checkMs: 2, channel: "rrf-hybrid",
  });
  const chSummary = store.getRecallChannelSummary({ sinceMs: 0 });
  const chKeys = new Set(chSummary.map((c) => c.key));
  ok(chKeys.has("entity-graph") && chKeys.has("bitemporal") && chKeys.has("rrf-hybrid"),
    `getRecallChannelSummary aggregates all channels (${[...chKeys].join(",")})`);
  const analytics = store.getCockpitAnalytics({ range: "24h" });
  ok(Array.isArray(analytics.recall?.channels) && analytics.recall.channels.length === 3, "cockpit analytics exposes recall.channels");

  const snap = collectInspectSnapshot({ dbPath: store.dbPath, projectKey: tmp });
  ok(Array.isArray(snap.recall?.channels) && snap.recall.channels.length === 3, "@resido/mcp inspect exposes recall.channels");

  // [5] Unified `resido doctor` across MCP & Claude Code (cold-start zero-write)
  const missingDb = path.join(tmp, "missing-doctor.db");
  const claudeCold = dispatchClaudeHook("doctor", { dbPath: missingDb, projectKey: tmp });
  ok(claudeCold.ok === true && claudeCold.exists === false && claudeCold.status === "not-initialized" && !fs.existsSync(missingDb),
    "@resido/claude doctor cold-start never creates missing DB");

  const mcpDoc = runDoctorCommand({ dbPath: store.dbPath, projectKey: tmp });
  ok(mcpDoc.ok === true && mcpDoc.exists === true && mcpDoc.integrity.ok === true && mcpDoc.embedding.enabled === true,
    `resido-mcp doctor verifies healthy DB (status=${mcpDoc.status}, integrity=${mcpDoc.integrity.result})`);

  const claudeDoc = dispatchClaudeHook("doctor", { dbPath: store.dbPath, projectKey: tmp, json: true });
  const parsedDoc = JSON.parse(claudeDoc.text);
  ok(parsedDoc.ok === true && parsedDoc.integrity.ok === true && parsedDoc.recallChannels.length === 3,
    "@resido/claude doctor --json emits unified report");

  store.close();
  console.log(`[smoke_v88_wave15_embedding_and_doctor] PASS (${passed} assertions)`);
} finally {
  stubServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
