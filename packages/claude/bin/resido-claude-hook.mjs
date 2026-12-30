#!/usr/bin/env node
/**
 * resido-claude-hook — Fail-soft CLI entrypoint for Claude Code lifecycle hooks.
 *
 * Subcommands: session-start | user-prompt | pre-compact | subagent-start | subagent-stop | stop | status | pin | forget | handoff | statusline | hygiene | doctor
 * Always exits with code 0 so hook failures never block Claude Code.
 */
import fs from "node:fs";
import { dispatchClaudeHookAsync } from "../src/hooks.js";

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const TEXT_SUBCOMMANDS = new Set(["status", "pin", "lock", "forget", "handoff", "statusline", "hygiene", "doctor"]);

function parseArgs(argv) {
  const subcommand = String(argv[0] || "status").trim();
  const opts = { args: [] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db" && argv[i + 1]) { opts.dbPath = argv[++i]; }
    else if (a === "--cwd" && argv[i + 1]) { opts.projectKey = argv[++i]; }
    else if (a === "--session" && argv[i + 1]) { opts.sessionId = argv[++i]; }
    else if (a === "--project") { opts.projectScope = true; }
    else if (a === "--apply") { opts.apply = true; }
    else if (a === "--dry-run") { opts.apply = false; }
    else if (a === "--json") { opts.json = true; }
    else { opts.args.push(a); }
  }
  return { subcommand, opts };
}

function readStdinBounded() {
  if (process.stdin.isTTY) return "";
  try {
    const raw = fs.readFileSync(0);
    if (!raw || raw.length === 0) return "";
    return raw.subarray(0, MAX_STDIN_BYTES).toString("utf8");
  } catch (_err) {
    void _err;
    return "";
  }
}

try {
  const { subcommand, opts } = parseArgs(process.argv.slice(2));
  const stdinText = TEXT_SUBCOMMANDS.has(subcommand.toLowerCase()) ? "" : readStdinBounded();
  const res = await dispatchClaudeHookAsync(subcommand, { ...opts, stdinText });
  if (TEXT_SUBCOMMANDS.has(subcommand.toLowerCase())) {
    if (res && typeof res.text === "string" && res.text.length > 0) {
      process.stdout.write(res.text + "\n");
    }
  } else if (res && res.output) {
    process.stdout.write(JSON.stringify(res.output) + "\n");
  }
} catch (_err) {
  void _err;
}
process.exit(0);
