#!/usr/bin/env node
/**
 * Resido MCP Server CLI (stdio JSON-RPC 2.0, zero external dependencies, Node 24+).
 *
 * Usage:
 *   resido-mcp [--db ~/.resido/resido.db] [--project /path/to/repo] [--session default] [--budget 2500]
 */
import os from "node:os";
import path from "node:path";

// Suppress harmless Node 24 ExperimentalWarning for built-in node:sqlite so MCP stdio stderr stays clean.
const _origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const name = (warning && typeof warning === "object" && warning.name)
    || (typeof args[0] === "string" ? args[0] : (args[0] && args[0].type))
    || "";
  const msg = (warning && typeof warning === "object" && warning.message) || String(warning || "");
  if (name === "ExperimentalWarning" && /sqlite/i.test(msg)) return;
  return _origEmitWarning(warning, ...args);
};

const [{ createResidoMcpServer, SERVER_INFO }, { DEFAULT_DB_PATH }] = await Promise.all([
  import("../lib/server.mjs"),
  import("../lib/handlers.mjs"),
]);

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "-v" || a === "--version") {
      opts.version = true;
    } else if (a === "--db" && argv[i + 1]) {
      opts.dbPath = expandHome(argv[++i]);
    } else if (a.startsWith("--db=")) {
      opts.dbPath = expandHome(a.slice(5));
    } else if (a === "--project" && argv[i + 1]) {
      opts.projectKey = expandHome(argv[++i]);
    } else if (a.startsWith("--project=")) {
      opts.projectKey = expandHome(a.slice(10));
    } else if (a === "--session" && argv[i + 1]) {
      opts.sessionId = argv[++i];
    } else if (a.startsWith("--session=")) {
      opts.sessionId = a.slice(10);
    } else if (a === "--budget" && argv[i + 1]) {
      opts.maxTokens = Number(argv[++i]);
    } else if (a.startsWith("--budget=")) {
      opts.maxTokens = Number(a.slice(9));
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

if (opts.version) {
  process.stdout.write(`${SERVER_INFO.name} ${SERVER_INFO.version}\n`);
  process.exit(0);
}

if (opts.help) {
  process.stdout.write(
    `${SERVER_INFO.name} v${SERVER_INFO.version} — Attention-budget context governance MCP server\n\n` +
    `Usage:\n` +
    `  resido-mcp [options]\n\n` +
    `Options:\n` +
    `  --db <path>       SQLite database path (default: $RESIDO_DB or ${DEFAULT_DB_PATH})\n` +
    `  --project <dir>   Project workspace key for strict isolation (default: $RESIDO_PROJECT or cwd)\n` +
    `  --session <id>    Default session ID (default: $RESIDO_SESSION or "default")\n` +
    `  --budget <tokens> Default working-set token cap (default: $RESIDO_BUDGET or 2500)\n` +
    `  -v, --version     Print server version\n` +
    `  -h, --help        Show this help\n`,
  );
  process.exit(0);
}

const major = Number(String(process.versions.node || "0").split(".")[0]);
if (!Number.isFinite(major) || major < 24) {
  process.stderr.write(`[resido-mcp] Node.js >= 24.0.0 is required (current: ${process.versions.node})\n`);
  process.exit(1);
}

const server = createResidoMcpServer(opts);
const handle = server.startStdio(process.stdin, process.stdout);

const shutdown = () => {
  handle.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
