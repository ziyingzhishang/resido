/**
 * smoke_claude_plugin.mjs — Comprehensive verification for Wave 4 (@resido/claude, W4-01 ~ W4-05).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateHostAdapter } from "@resido/core/ports";
import { openStore } from "@resido/core/store";
import { executeRecall } from "@resido/core/tools";
import {
  CLAUDE_HOST_CAPABILITIES,
  resolveClaudeDbPath,
  resolveClaudeDataRoot,
  createClaudeHostAdapter,
  readClaudeMdRules,
  clearClaudeAuthorityCache,
  extractClaudeTranscriptSnapshot,
  dispatchClaudeHook,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const binPath = path.join(pkgRoot, "bin", "resido-claude-hook.mjs");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resido-claude-"));
const projDir = path.join(tmpRoot, "project");
const homeDir = path.join(tmpRoot, "home");
const dbPath = path.join(tmpRoot, "resido-data", "resido.db");
fs.mkdirSync(projDir, { recursive: true });
fs.mkdirSync(homeDir, { recursive: true });

try {
  // =========================================================================
  // W4-01: Official Claude Code plugin manifest & ${CLAUDE_PLUGIN_ROOT} paths
  // =========================================================================
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, ".claude-plugin", "plugin.json"), "utf8"));
  const hooksJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, "hooks", "hooks.json"), "utf8"));
  const mcpJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, ".mcp.json"), "utf8"));
  assert.equal(pkgJson.name, "@resido/claude");
  assert.equal(pluginJson.name, "resido");
  assert.equal(pluginJson.version, pkgJson.version);
  assert.ok(mcpJson.mcpServers && mcpJson.mcpServers.resido);
  assert.ok(fs.existsSync(path.join(pkgRoot, "skills", "resido", "SKILL.md")));

  const expectedEvents = ["SessionStart", "UserPromptSubmit", "PreCompact", "SubagentStart", "SubagentStop"];
  for (const ev of expectedEvents) {
    const entries = hooksJson.hooks[ev];
    assert.ok(Array.isArray(entries) && entries.length > 0, `missing hook event ${ev}`);
    for (const grp of entries) {
      for (const h of grp.hooks) {
        const m = String(h.command || "").match(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"\s]+)/);
        assert.ok(m, `hook ${ev} must reference \${CLAUDE_PLUGIN_ROOT}`);
        const resolved = path.join(pkgRoot, m[1]);
        assert.ok(fs.existsSync(resolved), `hook ${ev} target does not exist: ${resolved}`);
      }
    }
  }

  // =========================================================================
  // W4-02: HostAdapter contract & read-only CLAUDE.md authority source
  // =========================================================================
  clearClaudeAuthorityCache();
  const emptyMk = readClaudeMdRules({ cwd: projDir, homeDir });
  assert.equal(emptyMk.status, "no-source");

  const claudeMdPath = path.join(projDir, "CLAUDE.md");
  const claudeMdContent = [
    "# Project Rules",
    "- Never modify frozen legacy directories directly.",
    "- 必须保持零外部运行时依赖并先通过全量门禁测试。",
    "- Regular note without hard requirement keywords.",
    "```bash",
    "- Never parse fenced code blocks as rules.",
    "```",
  ].join("\n");
  fs.writeFileSync(claudeMdPath, claudeMdContent, "utf8");

  const adapter = createClaudeHostAdapter({ cwd: projDir, homeDir, dbPath });
  validateHostAdapter(adapter);
  assert.equal(adapter.host, "claude-code");
  assert.equal(CLAUDE_HOST_CAPABILITIES.liveSystemContext, true);
  assert.equal(CLAUDE_HOST_CAPABILITIES.pushRecall, true);
  assert.equal(CLAUDE_HOST_CAPABILITIES.subagentLifecycle, true);
  assert.equal(CLAUDE_HOST_CAPABILITIES.surfaceReplace, false);
  assert.equal(CLAUDE_HOST_CAPABILITIES.nativeProjections, false);

  const mk = adapter.authoritySource.readMustKeep({ cwd: projDir, homeDir });
  assert.equal(mk.status, "ok");
  assert.equal(mk.total, 2);
  assert.equal(fs.readFileSync(claudeMdPath, "utf8"), claudeMdContent, "CLAUDE.md must never be modified");

  // =========================================================================
  // W4-03: Bounded JSONL transcript_path tail parser
  // =========================================================================
  const transcriptPath = path.join(tmpRoot, "session.jsonl");
  const paddingLine = JSON.stringify({ type: "meta", note: "x".repeat(400) });
  const jsonlLines = [
    ...Array.from({ length: 10 }, () => paddingLine),
    "{not valid json",
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: "架构约束：禁止在核心包引入 DSH 私有路径，所有新生产文件必须不超过 800 行。",
      },
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_todo_1",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "实现 Claude Code 适配包", status: "in_progress" },
                { content: "跑通 51 套回归测试", status: "pending" },
              ],
            },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_todo_1",
            content: "Todos updated successfully",
          },
        ],
      },
    }),
  ];
  fs.writeFileSync(transcriptPath, jsonlLines.join("\n") + "\n", "utf8");

  const snap = extractClaudeTranscriptSnapshot(transcriptPath, { maxBytes: 64 * 1024, maxLines: 50 });
  assert.equal(snap.ok, true);
  assert.equal(snap.malformedLines, 1);
  assert.ok(snap.constraints.length >= 1, "should extract hard constraint from transcript");
  assert.ok(snap.constraints.some((c) => c.includes("800 行")), "constraint should include 800 行");
  assert.ok(snap.durationMs < 100, `transcript parse too slow: ${snap.durationMs}ms`);

  // =========================================================================
  // W4-04: Cold-start read/write split & CLI subprocess pipes
  // =========================================================================
  // Read-only hooks MUST NOT create DB when absent
  for (const roEv of ["session-start", "user-prompt", "subagent-start"]) {
    const r = dispatchClaudeHook(roEv, {
      dbPath,
      projectKey: projDir,
      homeDir,
      sessionId: "cc-sess-1",
      stdinText: JSON.stringify({ prompt: "800 行限制", cwd: projDir, session_id: "cc-sess-1" }),
    });
    assert.equal(r.ok, true);
    assert.equal(r.injected, false);
    assert.equal(r.reason, "no-db");
    assert.equal(fs.existsSync(dbPath), false, `${roEv} must not initialize DB on cold start`);
  }

  // Write hook: PreCompact auto-initializes DB, extracts constraints, outputs guardrail
  const pcProc = spawnSync(
    process.execPath,
    [binPath, "pre-compact", "--db", dbPath],
    {
      input: JSON.stringify({ session_id: "cc-sess-1", cwd: projDir, transcript_path: transcriptPath }),
      encoding: "utf8",
    },
  );
  assert.equal(pcProc.status, 0, pcProc.stderr);
  assert.equal(fs.existsSync(dbPath), true, "PreCompact must initialize DB when transcript yields writes");
  const pcOut = JSON.parse(pcProc.stdout.trim());
  assert.equal(pcOut.hookSpecificOutput.hookEventName, "PreCompact");
  assert.match(pcOut.hookSpecificOutput.additionalContext, /<resido-precompact-guardrail>/);
  assert.match(pcOut.hookSpecificOutput.additionalContext, /800 行/);

  // SessionStart(compact) restores persisted constraint
  const ssProc = spawnSync(
    process.execPath,
    [binPath, "session-start", "--db", dbPath],
    {
      input: JSON.stringify({ session_id: "cc-sess-1", cwd: projDir, source: "compact" }),
      encoding: "utf8",
    },
  );
  assert.equal(ssProc.status, 0, ssProc.stderr);
  const ssOut = JSON.parse(ssProc.stdout.trim());
  assert.equal(ssOut.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(ssOut.hookSpecificOutput.additionalContext, /source="compact"/);
  assert.match(ssOut.hookSpecificOutput.additionalContext, /800 行/);

  // Seed a regular (non-protected) decision memory to verify UserPromptSubmit FTS5 recall
  // (autoProtected/userLocked invariants are already delivered by SessionStart/PreCompact).
  const seedStore = openStore(null, { dataRoot: path.dirname(dbPath), dbPath, autoMigrate: false, bypassSingleton: true });
  try {
    seedStore.createMemory({
      sessionId: "cc-sess-1",
      scope: "project",
      projectKey: projDir,
      slot: "decision",
      content: "数据库索引统一启用 WAL 模式与 FTS5 混合检索以保持亚毫秒召回",
      origin: "claude",
      userLocked: false,
      autoProtected: false,
    });
  } finally {
    try { seedStore.close(); } catch (_err) { void _err; }
  }

  // UserPromptSubmit hits regular memory via FTS5/CJK recall
  const upProc = spawnSync(
    process.execPath,
    [binPath, "user-prompt", "--db", dbPath],
    {
      input: JSON.stringify({ session_id: "cc-sess-1", cwd: projDir, prompt: "请问数据库索引和 FTS5 检索方案是什么？" }),
      encoding: "utf8",
    },
  );
  assert.equal(upProc.status, 0, upProc.stderr);
  const upOut = JSON.parse(upProc.stdout.trim());
  assert.equal(upOut.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(upOut.hookSpecificOutput.additionalContext, /FTS5/);

  // SubagentStart injects parent protected constraints
  const saStartProc = spawnSync(
    process.execPath,
    [binPath, "subagent-start", "--db", dbPath],
    {
      input: JSON.stringify({ session_id: "cc-sess-1", cwd: projDir, prompt: "check 800 line limit" }),
      encoding: "utf8",
    },
  );
  assert.equal(saStartProc.status, 0, saStartProc.stderr);
  const saStartOut = JSON.parse(saStartProc.stdout.trim());
  assert.equal(saStartOut.hookSpecificOutput.hookEventName, "SubagentStart");
  assert.match(saStartOut.hookSpecificOutput.additionalContext, /800 行/);

  // SubagentStop persists redacted conclusion (no stdout noise)
  const saStopProc = spawnSync(
    process.execPath,
    [binPath, "subagent-stop", "--db", dbPath],
    {
      input: JSON.stringify({
        session_id: "cc-sess-1",
        cwd: projDir,
        agent_name: "code-reviewer",
        last_assistant_message: "Review complete with token ghp_1234567890abcdefghijklmnop verified clean.",
      }),
      encoding: "utf8",
    },
  );
  assert.equal(saStopProc.status, 0, saStopProc.stderr);
  assert.equal(saStopProc.stdout.trim(), "");

  // Status subcommand
  const stProc = spawnSync(
    process.execPath,
    [binPath, "status", "--db", dbPath, "--cwd", projDir],
    { input: "", encoding: "utf8" },
  );
  assert.equal(stProc.status, 0, stProc.stderr);
  assert.match(stProc.stdout, /活跃记忆/);

  // Wave 12: statusline (cold zero-write vs warm compact line), pin, handoff, forget
  const coldLineDb = path.join(tmpRoot, "never-created-statusline.db");
  const slCold = spawnSync(process.execPath, [binPath, "statusline", "--db", coldLineDb, "--cwd", projDir], { input: "", encoding: "utf8" });
  assert.equal(slCold.status, 0);
  assert.equal(slCold.stdout.trim(), "", "statusline emits empty string when DB does not exist");
  assert.equal(fs.existsSync(coldLineDb), false, "statusline must never create DB on cold start");

  const pinProc = spawnSync(process.execPath, [binPath, "pin", "--db", dbPath, "--cwd", projDir, "project", "Always", "keep", "WAL", "enabled"], { input: "", encoding: "utf8" });
  assert.equal(pinProc.status, 0);
  assert.match(pinProc.stdout, /Pinned \(project,/);

  const slWarm = spawnSync(process.execPath, [binPath, "statusline", "--db", dbPath, "--cwd", projDir], { input: "", encoding: "utf8" });
  assert.equal(slWarm.status, 0);
  assert.match(slWarm.stdout.trim(), /^Resido: \d+ locked · \d+ mem · v\d+$/);

  const hoProc = spawnSync(process.execPath, [binPath, "handoff", "--db", dbPath, "--cwd", projDir], { input: "", encoding: "utf8" });
  assert.equal(hoProc.status, 0);
  assert.match(hoProc.stdout, /### Resido Handoff/);

  const fgProc = spawnSync(process.execPath, [binPath, "forget", "--db", dbPath, "--cwd", projDir, "Always keep WAL enabled"], { input: "", encoding: "utf8" });
  assert.equal(fgProc.status, 0);
  assert.match(fgProc.stdout, /Archived \(id=/);

  // Wave 12: PreCompact deduplicates rules already declared in CLAUDE.md / AGENTS.md
  const dedupProj = path.join(tmpRoot, "dedup-proj");
  fs.mkdirSync(dedupProj, { recursive: true });
  fs.writeFileSync(path.join(dedupProj, "AGENTS.md"), "# Rules\n- Never commit production API keys to git repository.\n", "utf8");
  const dedupTranscript = path.join(dedupProj, "transcript.jsonl");
  fs.writeFileSync(dedupTranscript, JSON.stringify({
    type: "user",
    message: { role: "user", content: "必须遵守: Never commit production API keys to git repository." },
  }) + "\n", "utf8");
  const dedupDb = path.join(tmpRoot, "dedup.db");
  const dedupRes = dispatchClaudeHook("PreCompact", {
    dbPath: dedupDb,
    projectKey: dedupProj,
    sessionId: "cc-dedup-1",
    stdinText: JSON.stringify({ session_id: "cc-dedup-1", cwd: dedupProj, transcript_path: dedupTranscript }),
  });
  assert.equal(dedupRes.ok, true);
  assert.equal(dedupRes.persistedConstraints, 0, "PreCompact must skip constraints already covered by AGENTS.md");
  assert.ok((dedupRes.skippedAuthorityDupes || 0) >= 1, "skippedAuthorityDupes reports dedup count");

  // =========================================================================
  // W5-03: 5-level cross-host SQLite DB auto-discovery
  // =========================================================================
  const discHome = path.join(tmpRoot, "disc-home");
  fs.mkdirSync(discHome, { recursive: true });
  const standaloneExpected = path.join(discHome, ".resido", "data", "resido.db");
  const dshResidoDb = path.join(discHome, ".dsh", "resido", "data", "resido.db");
  const dshLegacyDb = path.join(discHome, ".dsh", "contextledger", "data", "ledger.db");
  const legacyRootDb = path.join(discHome, ".resido", "resido.db");

  // Level 5: empty home falls back to standalone default without creating it
  assert.equal(resolveClaudeDbPath({ homeDir: discHome, env: {} }), standaloneExpected);
  assert.equal(resolveClaudeDataRoot({ homeDir: discHome, env: {} }), path.dirname(standaloneExpected));
  assert.equal(fs.existsSync(standaloneExpected), false);

  // Level 4: legacy ~/.resido/resido.db vs DSH contextledger ledger.db vs DSH resido.db
  fs.mkdirSync(path.dirname(legacyRootDb), { recursive: true });
  fs.writeFileSync(legacyRootDb, "");
  assert.equal(resolveClaudeDbPath({ homeDir: discHome, env: {} }), legacyRootDb);

  fs.mkdirSync(path.dirname(dshLegacyDb), { recursive: true });
  fs.writeFileSync(dshLegacyDb, "");
  assert.equal(resolveClaudeDbPath({ homeDir: discHome, env: {} }), dshLegacyDb, "DSH contextledger ledger.db wins over ~/.resido/resido.db");

  fs.mkdirSync(path.dirname(dshResidoDb), { recursive: true });
  fs.writeFileSync(dshResidoDb, "");
  assert.equal(resolveClaudeDbPath({ homeDir: discHome, env: {} }), dshResidoDb, "DSH resido.db wins over contextledger ledger.db");

  // Level 3: standalone ~/.resido/data/resido.db wins over DSH paths
  fs.mkdirSync(path.dirname(standaloneExpected), { recursive: true });
  fs.writeFileSync(standaloneExpected, "");
  assert.equal(resolveClaudeDbPath({ homeDir: discHome, env: {} }), standaloneExpected);

  // Level 2: RESIDO_DATA_ROOT / RESIDO_DATA overrides (prefers existing ledger.db when resido.db absent)
  const customRoot = path.join(tmpRoot, "custom-data-root");
  fs.mkdirSync(customRoot, { recursive: true });
  fs.writeFileSync(path.join(customRoot, "ledger.db"), "");
  assert.equal(
    resolveClaudeDbPath({ homeDir: discHome, env: { RESIDO_DATA_ROOT: customRoot } }),
    path.join(customRoot, "ledger.db"),
  );
  const customData = path.join(tmpRoot, "custom-data");
  assert.equal(
    resolveClaudeDbPath({ homeDir: discHome, env: { RESIDO_DATA: customData, RESIDO_DATA_ROOT: customRoot } }),
    path.join(customData, "resido.db"),
  );

  // Level 1: RESIDO_DB & explicit dbPath win over all
  const explicitDb = path.join(tmpRoot, "explicit.db");
  assert.equal(
    resolveClaudeDbPath({ homeDir: discHome, env: { RESIDO_DB: explicitDb, RESIDO_DATA: customData } }),
    explicitDb,
  );
  assert.equal(resolveClaudeDbPath({ dbPath: ":memory:", homeDir: discHome, env: { RESIDO_DB: explicitDb } }), ":memory:");

  // =========================================================================
  // W4-05: Shared SQLite interoperability with @resido/core
  // =========================================================================
  const shared = openStore(null, { dataRoot: path.dirname(dbPath), dbPath, autoMigrate: false, readOnly: true, bypassSingleton: true });
  try {
    const recSub = executeRecall({ store: shared, sessionId: "cc-sess-1", cwd: projDir, args: { cue: "code-reviewer" } });
    assert.equal(recSub.ok, true);
    assert.ok(recSub.count >= 1, "subagent summary persisted by @resido/claude must be readable by @resido/core");
    assert.ok(recSub.hits[0].content.includes("[REDACTED]"), "secrets must be redacted before storage");
    assert.ok(!recSub.hits[0].content.includes("ghp_1234567890"), "raw secret must never be stored");
  } finally {
    try { shared.close(); } catch (_err) { void _err; }
  }

  console.log("smoke_claude_plugin: PASS");
} finally {
  clearClaudeAuthorityCache();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
