#!/usr/bin/env node
/**
 * Resido MCP Server & Lifecycle Hook CLI (pure Node 24+, zero external dependencies).
 *
 * Usage:
 *   resido-mcp [--db ~/.resido/resido.db] [--project /path/to/repo] [--session default] [--budget 2500]
 *   resido-mcp hook user-prompt [--db <path>] [--project <dir>] [--session <id>]
 *   resido-mcp hook pre-compact [--db <path>] [--project <dir>] [--session <id>] [--budget <tokens>]
 *   resido-mcp init --client <claude-code|cursor> [--dry-run|--apply] [--cwd <dir>] [--db <path>]
 *   resido-mcp inspect [--db <path>] [--project <dir>] [--session <id>] [--json] [--web [--port <n>]]
 */
import os from "node:os";
import path from "node:path";

// Suppress harmless Node 24 ExperimentalWarning for built-in node:sqlite so MCP stdio & hook stderr stay clean.
const _origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const name = (warning && typeof warning === "object" && warning.name)
    || (typeof args[0] === "string" ? args[0] : (args[0] && args[0].type))
    || "";
  const msg = (warning && typeof warning === "object" && warning.message) || String(warning || "");
  if (name === "ExperimentalWarning" && /sqlite/i.test(msg)) return;
  return _origEmitWarning(warning, ...args);
};

const [
  { createResidoMcpServer, SERVER_INFO },
  { DEFAULT_DB_PATH },
  { runUserPromptHook, runPreCompactHook, runInitCommand },
  { collectInspectSnapshot, formatInspectTerminal, startInspectWebServer, runMigrateConfigCommand, runHygieneCommand, runDoctorCommand, formatDoctorTerminal },
] = await Promise.all([
  import("../lib/server.mjs"),
  import("../lib/handlers.mjs"),
  import("../lib/hooks.mjs"),
  import("../lib/inspect.mjs"),
]);

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const opts = { positionals: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "-v" || a === "--version") {
      opts.version = true;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
      opts.apply = false;
    } else if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--web") {
      opts.web = true;
    } else if (a === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (a.startsWith("--port=")) {
      opts.port = Number(a.slice(7));
    } else if (a === "--db" && argv[i + 1]) {
      opts.dbPath = expandHome(argv[++i]);
    } else if (a.startsWith("--db=")) {
      opts.dbPath = expandHome(a.slice(5));
    } else if (a === "--project" && argv[i + 1]) {
      opts.projectKey = expandHome(argv[++i]);
    } else if (a.startsWith("--project=")) {
      opts.projectKey = expandHome(a.slice(10));
    } else if (a === "--cwd" && argv[i + 1]) {
      opts.cwd = expandHome(argv[++i]);
    } else if (a.startsWith("--cwd=")) {
      opts.cwd = expandHome(a.slice(6));
    } else if (a === "--client" && argv[i + 1]) {
      opts.client = argv[++i];
    } else if (a.startsWith("--client=")) {
      opts.client = a.slice(9);
    } else if (a === "--session" && argv[i + 1]) {
      opts.sessionId = argv[++i];
    } else if (a.startsWith("--session=")) {
      opts.sessionId = a.slice(10);
    } else if (a === "--budget" && argv[i + 1]) {
      opts.maxTokens = Number(argv[++i]);
    } else if (a.startsWith("--budget=")) {
      opts.maxTokens = Number(a.slice(9));
    } else if (!a.startsWith("-")) {
      opts.positionals.push(a);
    }
  }
  return opts;
}

function readAllStdin(timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    const chunks = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

function writeAndExit(stream, text, code = 0) {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(code);
  };
  if (!text) {
    done();
    return;
  }
  stream.once("error", done);
  const ok = stream.write(text, done);
  if (!ok) {
    stream.once("drain", done);
  }
}

function formatHelp() {
  return (
    `${SERVER_INFO.name} v${SERVER_INFO.version} — Attention-budget context governance MCP server\n\n` +
    `Usage:\n` +
    `  resido-mcp [options]                                  Start stdio JSON-RPC 2.0 MCP server\n` +
    `  resido-mcp hook user-prompt [options]                 Claude Code UserPromptSubmit push-recall hook (fail-soft)\n` +
    `  resido-mcp hook pre-compact [options]                 Claude Code PreCompact Tier 0/0.5 guardrail hook (fail-soft)\n` +
    `  resido-mcp init --client <claude-code|cursor> [opts]  Preview (--dry-run, default) or --apply client hook/rule setup\n` +
    `  resido-mcp inspect [options]                          Inspect local SQLite DB (CLI summary, --json, or --web on 127.0.0.1)\n` +
    `  resido-mcp migrate-config [options]                   Migrate legacy flat policy files to settings.json (--dry-run default)\n` +
    `  resido-mcp hygiene [options]                          Diagnose/clean polluted memories (--dry-run default, --apply to fix)\n` +
    `  resido-mcp doctor [options]                           Unified read-only health check (integrity, WAL, entities, hygiene)\n\n` +
    `Options:\n` +
    `  --db <path>       SQLite database path (default: $RESIDO_DB or ${DEFAULT_DB_PATH})\n` +
    `  --project <dir>   Project workspace key for strict isolation (default: $RESIDO_PROJECT or cwd)\n` +
    `  --session <id>    Default session ID (default: $RESIDO_SESSION or "default")\n` +
    `  --budget <tokens> Default working-set token cap (default: $RESIDO_BUDGET or 2500)\n` +
    `  --client <name>   Client target for init: claude-code | cursor\n` +
    `  --cwd <dir>       Target workspace directory for init (default: current directory)\n` +
    `  --dry-run         Preview init output without writing files (default)\n` +
    `  --apply           Atomically merge/write client config during init, migrate-config, or hygiene\n` +
    `  --web             Launch read-only local browser viewer (127.0.0.1 only) for inspect\n` +
    `  --port <n>        Local port for inspect --web (default: 0 = auto-assign)\n` +
    `  --json            Emit structured JSON result for init / inspect / migrate-config\n` +
    `  -v, --version     Print server version\n` +
    `  -h, --help        Show this help\n`
  );
}

const opts = parseArgs(process.argv.slice(2));
const cmd = opts.positionals[0] || "";

if (opts.version) {
  writeAndExit(process.stdout, `${SERVER_INFO.name} ${SERVER_INFO.version}\n`, 0);
} else if (opts.help) {
  writeAndExit(process.stdout, formatHelp(), 0);
} else {
  const major = Number(String(process.versions.node || "0").split(".")[0]);
  if (!Number.isFinite(major) || major < 24) {
    writeAndExit(process.stderr, `[resido-mcp] Node.js >= 24.0.0 is required (current: ${process.versions.node})\n`, 1);
  } else if (cmd === "hook") {
  const hookKind = opts.positionals[1] || "";
  const stdinText = await readAllStdin();
  let res = null;
  if (hookKind === "user-prompt") {
    res = runUserPromptHook({
      stdinText,
      dbPath: opts.dbPath,
      projectKey: opts.projectKey,
      sessionId: opts.sessionId,
      maxTokens: opts.maxTokens,
    });
  } else if (hookKind === "pre-compact") {
    res = runPreCompactHook({
      stdinText,
      dbPath: opts.dbPath,
      projectKey: opts.projectKey,
      sessionId: opts.sessionId,
      maxTokens: opts.maxTokens,
    });
  }
  if (res && res.output) {
    writeAndExit(process.stdout, JSON.stringify(res.output) + "\n", 0);
  } else {
    process.exit(0);
  }
} else if (cmd === "init") {
  // ── Subcommand: init --client <claude-code|cursor> [--dry-run|--apply] ───────
  try {
    const res = runInitCommand({
      client: opts.client || opts.positionals[1] || "",
      cwd: opts.cwd || process.cwd(),
      dbPath: opts.dbPath,
      apply: Boolean(opts.apply),
    });
    if (opts.json) {
      writeAndExit(process.stdout, JSON.stringify(res, null, 2) + "\n", 0);
    } else {
      const actionLabel = res.applied
        ? "Applied"
        : (res.alreadyConfigured ? "Already configured (no changes needed)" : "Dry-run preview (pass --apply to write)");
      const out = `[resido-mcp init] client=${res.client} target=${res.targetPath}\n`
        + `[resido-mcp init] status=${actionLabel}\n\n`
        + res.preview;
      writeAndExit(process.stdout, out, 0);
    }
  } catch (err) {
    writeAndExit(process.stderr, `[resido-mcp init] ${String((err && err.message) || err)}\n`, 1);
  }
} else if (cmd === "inspect") {
  // ── Subcommand: inspect [--json] [--web [--port <n>]] (read-only) ────────────
  if (opts.web) {
    try {
      const handle = await startInspectWebServer({
        dbPath: opts.dbPath,
        projectKey: opts.projectKey,
        sessionId: opts.sessionId,
        port: opts.port != null ? opts.port : 0,
      });
      process.stdout.write(`[resido-mcp inspect] Read-only local viewer running at ${handle.url} (Ctrl+C to stop)\n`);
      const stopWeb = async () => {
        await handle.close();
        process.exit(0);
      };
      process.on("SIGINT", stopWeb);
      process.on("SIGTERM", stopWeb);
    } catch (err) {
      writeAndExit(process.stderr, `[resido-mcp inspect] ${String((err && err.message) || err)}\n`, 1);
    }
  } else {
    try {
      const snap = collectInspectSnapshot({
        dbPath: opts.dbPath,
        projectKey: opts.projectKey,
        sessionId: opts.sessionId,
      });
      const out = opts.json ? (JSON.stringify(snap, null, 2) + "\n") : formatInspectTerminal(snap);
      writeAndExit(process.stdout, out, 0);
    } catch (err) {
      writeAndExit(process.stderr, `[resido-mcp inspect] ${String((err && err.message) || err)}\n`, 1);
    }
  }
} else if (cmd === "migrate-config") {
  // ── Subcommand: migrate-config [--db <path>] [--dry-run|--apply] [--json] ───
  try {
    const res = runMigrateConfigCommand({
      dbPath: opts.dbPath,
      apply: Boolean(opts.apply),
    });
    if (opts.json) {
      writeAndExit(process.stdout, JSON.stringify(res, null, 2) + "\n", res.ok ? 0 : 1);
    } else if (!res.ok) {
      writeAndExit(process.stderr, `[resido-mcp migrate-config] ${res.error}\n`, 1);
    } else if (!res.applied) {
      const msg = res.legacyConfigFiles.length === 0
        ? `[resido-mcp migrate-config] No legacy config files found in ${res.dataRoot}\n`
        : `[resido-mcp migrate-config] Dry-run preview (${res.legacyConfigFiles.length} legacy files in ${res.dataRoot}):\n`
          + `  Files: ${res.legacyConfigFiles.join(", ")}\n`
          + `  Target: ${res.settingsPath}\n`
          + `  Pass --apply to merge into settings.json and archive to .legacy-config-backup/\n`;
      writeAndExit(process.stdout, msg, 0);
    } else {
      const msg = `[resido-mcp migrate-config] Applied in ${res.dataRoot}\n`
        + `  Settings: ${res.settingsPath}\n`
        + `  Migrated: ${res.migrated.join(", ") || "(none newer than settings.json)"}\n`
        + `  Archived: ${res.archived.join(", ") || "(none)"}\n`
        + `  Remaining legacy files: ${res.legacyConfigFiles.length}\n`;
      writeAndExit(process.stdout, msg, 0);
    }
  } catch (err) {
    writeAndExit(process.stderr, `[resido-mcp migrate-config] ${String((err && err.message) || err)}\n`, 1);
  }
} else if (cmd === "hygiene") {
  // ── Subcommand: hygiene [--db <path>] [--project <dir>] [--dry-run|--apply] [--json] ──
  try {
    const res = runHygieneCommand({
      dbPath: opts.dbPath,
      projectKey: opts.projectKey,
      apply: Boolean(opts.apply),
    });
    if (opts.json) {
      writeAndExit(process.stdout, JSON.stringify(res, null, 2) + "\n", res.ok ? 0 : 1);
    } else if (!res.exists) {
      writeAndExit(process.stdout, `[resido-mcp hygiene] ${res.message}\n`, 0);
    } else if (!res.applied) {
      const bc = res.byCategory || {};
      const lines = [
        `[resido-mcp hygiene] Dry-run (${res.dbPath}): ${res.totalIssues} issue(s)`,
        `  tombstone=${bc.tombstone || 0} | progress-in-constraint=${bc.progressInConstraint || 0} | single-session-directive=${bc.singleSessionDirective || 0} | ungrounded-event-time=${bc.ungroundedEventTime || 0} | orphan-project=${bc.orphanProjectScope || 0}`,
      ];
      for (const f of (res.findings || []).slice(0, 20)) {
        lines.push(`  - [${f.category} -> ${f.recommendedAction}] (${f.id}) ${f.contentPreview}`);
      }
      if (res.totalIssues > 0) lines.push("  Pass --apply to remediate (user_locked=1 rows are 100% exempt and reversible via undo).");
      writeAndExit(process.stdout, lines.join("\n") + "\n", 0);
    } else {
      const rem = (res.remaining && res.remaining.totalIssues) || 0;
      const msg = `[resido-mcp hygiene] Applied (${res.dbPath}): remediated=${res.appliedCount}, remaining=${rem}\n`;
      writeAndExit(process.stdout, msg, 0);
    }
  } catch (err) {
    writeAndExit(process.stderr, `[resido-mcp hygiene] ${String((err && err.message) || err)}\n`, 1);
  }
} else if (cmd === "doctor") {
  // ── Subcommand: doctor [--db <path>] [--project <dir>] [--json] (read-only) ─
  try {
    const rep = runDoctorCommand({ dbPath: opts.dbPath, projectKey: opts.projectKey });
    const out = opts.json ? (JSON.stringify(rep, null, 2) + "\n") : formatDoctorTerminal(rep);
    writeAndExit(process.stdout, out, rep.ok ? 0 : 1);
  } catch (err) {
    writeAndExit(process.stderr, `[resido-mcp doctor] ${String((err && err.message) || err)}\n`, 1);
  }
} else if (cmd) {
  writeAndExit(
    process.stderr,
    `[resido-mcp] Unknown subcommand: ${cmd}\nRun 'resido-mcp --help' for usage.\n`,
    1,
  );
} else {
  // ── Default Mode: stdio JSON-RPC 2.0 MCP Server ────────────────────────────
  const server = createResidoMcpServer(opts);
  const handle = server.startStdio(process.stdin, process.stdout);

  const shutdown = () => {
    handle.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  }
}
