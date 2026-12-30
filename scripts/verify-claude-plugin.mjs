#!/usr/bin/env node
/**
 * verify-claude-plugin.mjs — Zero-dependency verifier for `@resido/claude` (Claude Code 2.1.x).
 *
 * Always runs 6 deterministic, isolated checks (temporary SQLite DB, zero writes to prod):
 *   1. manifest                 — .claude-plugin/plugin.json, hooks.json, .mcp.json, SKILL.md
 *   2. cold-start-readonly      — session-start / user-prompt skip silently without creating DB
 *   3. pre-compact-extract      — JSONL transcript -> PreCompact guardrail + DB persistence
 *   4. post-compact-session     — SessionStart(source="compact") restores Tier-0 & Tier-0.5
 *   5. user-prompt-push-recall  — UserPromptSubmit recalls archived memory via FTS5
 *   6. subagent-roundtrip       — SubagentStart injects constraints; SubagentStop persists summary
 *
 * Optional 7th check (`--live-cli`):
 *   Invokes real `claude --plugin-dir <ROOT>/packages/claude -p ...` inside an isolated temp dir
 *   with temp `RESIDO_DB`. Unauthenticated / unavailable CLI skips cleanly (exit 0) unless `--strict`.
 *
 * Usage:
 *   node scripts/verify-claude-plugin.mjs [--live-cli] [--strict] [--json] [--claude-bin <path>]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CLAUDE_PKG_DIR = path.join(ROOT, "packages", "claude");
const HOOK_BIN = path.join(CLAUDE_PKG_DIR, "bin", "resido-claude-hook.mjs");
const EXPECTED_EVENTS = ["SessionStart", "UserPromptSubmit", "PreCompact", "SubagentStart", "SubagentStop", "Stop"];

function parseArgs(argv) {
  const opts = {
    liveCli: false,
    strict: false,
    json: false,
    claudeBin: process.env.CLAUDE_BIN || "claude",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--live-cli") opts.liveCli = true;
    else if (a === "--strict") opts.strict = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--claude-bin" && argv[i + 1]) opts.claudeBin = argv[++i];
    else if (a.startsWith("--claude-bin=")) opts.claudeBin = a.slice(13);
  }
  return opts;
}

function runHook(subcommand, { dbPath, cwd, sessionId, payload, env }) {
  return spawnSync(
    process.execPath,
    [HOOK_BIN, subcommand, "--db", dbPath, "--cwd", cwd, "--session", sessionId],
    {
      input: payload !== undefined ? JSON.stringify(payload) : "",
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, ...(env || {}) },
    },
  );
}

function parseHookOutput(stdout) {
  const raw = String(stdout || "").trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_err) {
    void _err;
  }
}

async function runChecks(opts) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resido-verify-claude-"));
  const projDir = path.join(tmpRoot, "project");
  const coldDb = path.join(tmpRoot, "cold", "resido.db");
  const liveDb = path.join(tmpRoot, "work", "resido.db");
  const transcriptPath = path.join(tmpRoot, "transcript.jsonl");
  const sid = "claude-verify-session";
  fs.mkdirSync(projDir, { recursive: true });
  const results = [];

  const checkGroup = async (id, title, fn) => {
    const errors = [];
    let skipped = false;
    let note = "";
    try {
      await fn(
        (cond, msg) => {
          if (!cond) errors.push(msg);
        },
        (reason) => {
          skipped = true;
          note = reason;
        },
      );
    } catch (err) {
      errors.push(String((err && err.message) || err));
    }
    results.push({ id, title, ok: errors.length === 0, skipped, note, errors });
  };

  try {
    // 1. manifest
    await checkGroup("manifest", "Claude plugin manifest, hooks, MCP & skill files", (assert) => {
      const pkg = JSON.parse(fs.readFileSync(path.join(CLAUDE_PKG_DIR, "package.json"), "utf8"));
      const plugin = JSON.parse(fs.readFileSync(path.join(CLAUDE_PKG_DIR, ".claude-plugin", "plugin.json"), "utf8"));
      const hooks = JSON.parse(fs.readFileSync(path.join(CLAUDE_PKG_DIR, "hooks", "hooks.json"), "utf8"));
      const mcp = JSON.parse(fs.readFileSync(path.join(CLAUDE_PKG_DIR, ".mcp.json"), "utf8"));
      assert(plugin.name === "resido", `plugin.json name expected "resido", got "${plugin.name}"`);
      assert(plugin.version === pkg.version, `plugin.json version (${plugin.version}) != package.json (${pkg.version})`);
      assert(Boolean(plugin.hooks && plugin.mcpServers && plugin.skills), "plugin.json missing hooks/mcpServers/skills");
      assert(Boolean(mcp && mcp.mcpServers && mcp.mcpServers.resido), ".mcp.json missing mcpServers.resido");
      assert(fs.existsSync(path.join(CLAUDE_PKG_DIR, "skills", "resido", "SKILL.md")), "missing skills/resido/SKILL.md");
      for (const ev of EXPECTED_EVENTS) {
        const list = hooks && hooks.hooks && hooks.hooks[ev];
        assert(Array.isArray(list) && list.length > 0, `hooks.json missing event ${ev}`);
        const cmd = list && list[0] && list[0].hooks && list[0].hooks[0] && list[0].hooks[0].command;
        assert(
          typeof cmd === "string" && cmd.includes("${CLAUDE_PLUGIN_ROOT}/bin/resido-claude-hook.mjs"),
          `hooks.json ${ev} must reference \${CLAUDE_PLUGIN_ROOT}/bin/resido-claude-hook.mjs`,
        );
      }
    });

    // 2. cold-start-readonly
    await checkGroup("cold-start-readonly", "Cold-start read-only hooks do not create DB", (assert) => {
      const r1 = runHook("session-start", {
        dbPath: coldDb,
        cwd: projDir,
        sessionId: sid,
        payload: { session_id: sid, cwd: projDir, source: "startup" },
      });
      const r2 = runHook("user-prompt", {
        dbPath: coldDb,
        cwd: projDir,
        sessionId: sid,
        payload: { session_id: sid, cwd: projDir, prompt: "check architecture rules" },
      });
      assert(r1.status === 0, `session-start exit=${r1.status}`);
      assert(r2.status === 0, `user-prompt exit=${r2.status}`);
      assert(!String(r1.stdout || "").trim(), "session-start cold-start should emit empty stdout");
      assert(!String(r2.stdout || "").trim(), "user-prompt cold-start should emit empty stdout");
      assert(!fs.existsSync(coldDb), "cold-start read-only hooks must not create SQLite DB");
    });

    // 3. pre-compact-extract
    await checkGroup("pre-compact-extract", "PreCompact extracts Tier-0 constraints & Tier-0.5 plan", (assert) => {
      const lines = [
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: "硬约束：严禁在生产主线程调用 execFileSync。Must never disable TLS verification.",
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "call_todo_verify",
                name: "TodoWrite",
                input: {
                  todos: [
                    { content: "Verify storage schema migrations", status: "completed" },
                    { content: "Validate PreCompact roundtrip guardrail", status: "in_progress" },
                    { content: "Confirm post-compact restoration", status: "pending" },
                  ],
                },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "tool output noise ".repeat(120) },
        }),
      ];
      fs.writeFileSync(transcriptPath, lines.join("\n") + "\n", "utf8");
      const r = runHook("pre-compact", {
        dbPath: liveDb,
        cwd: projDir,
        sessionId: sid,
        payload: { session_id: sid, cwd: projDir, transcript_path: transcriptPath, trigger: "manual" },
      });
      assert(r.status === 0, `pre-compact exit=${r.status}`);
      const out = parseHookOutput(r.stdout);
      const hso = out && out.hookSpecificOutput;
      assert(hso && hso.hookEventName === "PreCompact", "PreCompact missing hookSpecificOutput.hookEventName");
      const ctx = String((hso && hso.additionalContext) || "");
      assert(ctx.includes("<resido-precompact-guardrail>"), "PreCompact missing guardrail wrapper");
      assert(ctx.includes("execFileSync"), "PreCompact missing extracted execFileSync constraint");
      assert(ctx.includes("Validate PreCompact roundtrip guardrail"), "PreCompact missing in-progress TodoWrite item");
      assert(fs.existsSync(liveDb), "PreCompact must persist extracted state to temp DB");
    });

    // 4. post-compact-session-start
    await checkGroup("post-compact-session", "SessionStart(compact) restores Tier-0 & Tier-0.5", (assert) => {
      const r = runHook("session-start", {
        dbPath: liveDb,
        cwd: projDir,
        sessionId: sid,
        payload: { session_id: sid, cwd: projDir, source: "compact" },
      });
      assert(r.status === 0, `session-start(compact) exit=${r.status}`);
      const out = parseHookOutput(r.stdout);
      const hso = out && out.hookSpecificOutput;
      assert(hso && hso.hookEventName === "SessionStart", "SessionStart missing hookSpecificOutput.hookEventName");
      const ctx = String((hso && hso.additionalContext) || "");
      assert(ctx.includes('<resido-session-context source="compact">'), "SessionStart missing compact wrapper");
      assert(ctx.includes("execFileSync"), "SessionStart(compact) lost Tier-0 execFileSync constraint");
      assert(ctx.includes("Validate PreCompact roundtrip guardrail"), "SessionStart(compact) lost Tier-0.5 plan");
    });

    // 5. user-prompt-push-recall
    await checkGroup("user-prompt-push-recall", "UserPromptSubmit FTS5 push recall", async (assert) => {
      const coreStoreUrl = pathToFileURL(path.join(ROOT, "packages", "core", "src", "store.js")).href;
      const { openStore, normalizeProjectKey } = await import(coreStoreUrl);
      const st = openStore(null, { dataRoot: path.dirname(liveDb), dbPath: liveDb, autoMigrate: false, bypassSingleton: true });
      try {
        const mem = st.createMemory({
          sessionId: sid,
          scope: "session",
          projectKey: normalizeProjectKey(projDir),
          slot: "decision",
          content: "gate.js tfSampled uses head 1600 + tail 400 chars with 256-slot LRU tfCache for 0.94ms avg latency.",
          tags: ["gate", "tfCache", "performance"],
        });
        st.updateMemory(mem.id, { status: "archived", recordLog: false });
      } finally {
        try { st.close(); } catch (_err) { void _err; }
      }
      const r = runHook("user-prompt", {
        dbPath: liveDb,
        cwd: projDir,
        sessionId: sid,
        payload: { session_id: sid, cwd: projDir, prompt: "What tfCache size and tfSampled window does gate.js use?" },
      });
      assert(r.status === 0, `user-prompt exit=${r.status}`);
      const out = parseHookOutput(r.stdout);
      const hso = out && out.hookSpecificOutput;
      assert(hso && hso.hookEventName === "UserPromptSubmit", "UserPromptSubmit missing hookSpecificOutput");
      const ctx = String((hso && hso.additionalContext) || "");
      assert(ctx.includes("256-slot") || ctx.includes("1600"), "UserPromptSubmit did not recall archived gate.js memory");
    });

    // 6. subagent-roundtrip
    await checkGroup("subagent-roundtrip", "SubagentStart inject & SubagentStop persist", async (assert) => {
      const rStart = runHook("subagent-start", {
        dbPath: liveDb,
        cwd: projDir,
        sessionId: sid,
        payload: { session_id: sid, cwd: projDir, prompt: "audit execFileSync usage" },
      });
      assert(rStart.status === 0, `subagent-start exit=${rStart.status}`);
      const outStart = parseHookOutput(rStart.stdout);
      const ctx = String((outStart && outStart.hookSpecificOutput && outStart.hookSpecificOutput.additionalContext) || "");
      assert(ctx.includes("<resido-subagent-workset>") && ctx.includes("execFileSync"), "SubagentStart missing parent constraint");

      const marker = "Verified zero synchronous execFileSync calls in hot path handlers.";
      const rStop = runHook("subagent-stop", {
        dbPath: liveDb,
        cwd: projDir,
        sessionId: sid,
        payload: {
          session_id: sid,
          cwd: projDir,
          agent_name: "auditor",
          last_assistant_message: marker,
        },
      });
      assert(rStop.status === 0, `subagent-stop exit=${rStop.status}`);
      const coreStoreUrl = pathToFileURL(path.join(ROOT, "packages", "core", "src", "store.js")).href;
      const { openStore, normalizeProjectKey } = await import(coreStoreUrl);
      const st = openStore(null, { dataRoot: path.dirname(liveDb), dbPath: liveDb, autoMigrate: false, readOnly: true, bypassSingleton: true });
      try {
        const rows = st.listMemories({ sessionId: sid, projectKey: normalizeProjectKey(projDir), status: "active", limit: 60 });
        assert(rows.some((m) => m.origin === "subagent" && m.content.includes("zero synchronous execFileSync")), "SubagentStop summary not persisted");
      } finally {
        try { st.close(); } catch (_err) { void _err; }
      }
    });

    // 6b. stop-closed-loop
    await checkGroup("stop-closed-loop", "Stop cold-start zero-write, recall citation closure & constraint capture", async (assert) => {
      // Cold-start zero-write when no DB & no constraints
      const rc = runHook("stop", {
        dbPath: coldDb,
        cwd: projDir,
        sessionId: sid,
        payload: { session_id: sid, cwd: projDir, last_assistant_message: "All done." },
      });
      assert(rc.status === 0 && !String(rc.stdout || "").trim() && !fs.existsSync(coldDb), "Stop cold-start must be silent and zero-write");

      // Write a transcript containing a new hard constraint not in CLAUDE.md
      const stopTp = path.join(tmpRoot, "stop-transcript.jsonl");
      fs.writeFileSync(stopTp, JSON.stringify({
        type: "user",
        message: { role: "user", content: "硬约束：所有对外 API 响应绝不允许泄漏内部栈信息。" },
      }) + "\n", "utf8");
      const rs = runHook("stop", {
        dbPath: liveDb,
        cwd: projDir,
        sessionId: sid,
        payload: {
          session_id: sid,
          cwd: projDir,
          transcript_path: stopTp,
          last_assistant_message: "Confirmed: gate.js tfSampled uses 256-slot tfCache with 1600 head window.",
        },
      });
      assert(rs.status === 0 && !String(rs.stdout || "").trim(), "Stop must emit empty stdout");
      const coreStoreUrl = pathToFileURL(path.join(ROOT, "packages", "core", "src", "store.js")).href;
      const { openStore, normalizeProjectKey } = await import(coreStoreUrl);
      const st = openStore(null, { dataRoot: path.dirname(liveDb), dbPath: liveDb, autoMigrate: false, readOnly: true, bypassSingleton: true });
      try {
        const mems = st.listMemories({ sessionId: sid, projectKey: normalizeProjectKey(projDir), status: "active", limit: 100 });
        assert(mems.some((m) => m.origin === "claude-stop" && m.content.includes("泄漏内部栈")), "Stop did not persist new hard constraint");
        const recEvs = st.listRecallEvents({ sessionId: sid, injectedOnly: true, limit: 5 });
        assert(recEvs.length > 0 && recEvs[0].cited === true, "Stop did not close recall_events citation loop");
        const ch = st.getRecallChannelSummary({ sinceMs: 0, sessionId: sid });
        assert(Array.isArray(ch) && ch.length > 0 && ch[0].key !== "direct", `UserPromptSubmit channel expected real channel, got ${JSON.stringify(ch)}`);
      } finally {
        try { st.close(); } catch (_err) { void _err; }
      }
    });

    // 7. Optional live CLI probe
    if (opts.liveCli) {
      await checkGroup("live-cli", `Live Claude CLI --plugin-dir probe (${opts.claudeBin})`, (assert, skip) => {
        const ver = spawnSync(opts.claudeBin, ["--version"], { encoding: "utf8", timeout: 5000 });
        if (ver.error || ver.status !== 0) {
          if (opts.strict) {
            assert(false, `claude CLI unavailable (${(ver.error && ver.error.message) || ver.status})`);
            return;
          }
          skip("claude CLI unavailable");
          return;
        }
        const liveRunDir = path.join(tmpRoot, "cli-cwd");
        const cliDb = path.join(tmpRoot, "cli-db", "resido.db");
        fs.mkdirSync(liveRunDir, { recursive: true });
        const run = spawnSync(
          opts.claudeBin,
          ["--plugin-dir", CLAUDE_PKG_DIR, "-p", "Reply with exactly OK", "--output-format", "json", "--max-turns", "1", "--no-session-persistence"],
          {
            cwd: liveRunDir,
            encoding: "utf8",
            timeout: 25000,
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, RESIDO_DB: cliDb },
          },
        );
        const combined = `${run.stdout || ""}\n${run.stderr || ""}`;
        const pluginErr = /(invalid plugin|failed to load plugin|plugin\.json.*error|hooks\.json.*error|hook schema|validation error.*hook)/i.test(combined);
        if (pluginErr) {
          assert(false, `Plugin/hook error from claude CLI: ${combined.trim().slice(0, 400)}`);
          return;
        }
        if (run.error || run.status !== 0) {
          let detail = combined.trim().replace(/\s+/g, " ");
          try {
            const parsed = JSON.parse(String(run.stdout || "").trim());
            if (parsed && typeof parsed.result === "string" && parsed.result.trim()) {
              detail = `${parsed.api_error_type || parsed.terminal_reason || "error"}: ${parsed.result.trim()}`;
            }
          } catch (_err) {
            void _err;
          }
          const envSkip = /(not logged in|please run.*login|authentication|unauthorized|api key|oauth|401|network|enotfound|econnrefused|timed out|not_found_error|api_error_status|api_error|unrecognized_model|may not exist or you may not have access)/i.test(combined)
            || (run.error && run.error.code === "ETIMEDOUT");
          if (envSkip && !opts.strict) {
            skip(`claude CLI skipped (auth/model/network): ${detail.slice(0, 180) || (run.error && run.error.code)}`);
            return;
          }
          assert(false, `claude CLI exited ${run.status}: ${detail.slice(0, 300)}`);
          return;
        }
        assert(true, "live CLI completed cleanly");
      });
    }
  } finally {
    removeDirSafe(tmpRoot);
  }

  return results;
}

const opts = parseArgs(process.argv.slice(2));
const results = await runChecks(opts);
const failed = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.ok && r.skipped);
const passed = results.filter((r) => r.ok && !r.skipped);
const ok = failed.length === 0;

if (opts.json) {
  console.log(JSON.stringify({ ok, passed: passed.length, skipped: skipped.length, failed: failed.length, results }, null, 2));
} else {
  for (const r of results) {
    const tag = !r.ok ? "FAIL" : (r.skipped ? "SKIP" : "PASS");
    const suffix = r.skipped && r.note ? ` (${r.note})` : "";
    console.log(`[verify-claude-plugin] ${tag} ${r.id} — ${r.title}${suffix}`);
    for (const e of r.errors) {
      console.error(`  - ${e}`);
    }
  }
  console.log(`[verify-claude-plugin] ${ok ? "PASS" : "FAIL"} ${passed.length} passed, ${skipped.length} skipped, ${failed.length} failed`);
}

process.exit(ok ? 0 : 1);
