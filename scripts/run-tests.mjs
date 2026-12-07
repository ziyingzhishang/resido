#!/usr/bin/env node
/**
 * Run all Resido v2 engine & MCP smoke/regression suites (Node 24+ built-in node:sqlite).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CL_TESTS_DIR = path.join(ROOT, "packages", "contextledger", "tests");
const MCP_TEST = path.join(ROOT, "packages", "mcp", "tests", "smoke_mcp.mjs");

const suites = fs
  .readdirSync(CL_TESTS_DIR)
  .filter((f) => /^smoke_v\d+.*\.mjs$/.test(f))
  .sort()
  .map((f) => ({ label: `contextledger/${f}`, fullPath: path.join(CL_TESTS_DIR, f) }));

if (fs.existsSync(MCP_TEST)) {
  suites.push({ label: "mcp/smoke_mcp.mjs", fullPath: MCP_TEST });
}

let passed = 0;
let failed = 0;

for (const suite of suites) {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [suite.fullPath], {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
  });
  const ms = Date.now() - t0;
  if (res.status === 0) {
    passed += 1;
    console.log(`PASS  ${suite.label} (${ms}ms)`);
  } else {
    failed += 1;
    console.error(`FAIL  ${suite.label} (exit=${res.status}, ${ms}ms)`);
    if (res.stdout) console.error(res.stdout.trim());
    if (res.stderr) console.error(res.stderr.trim());
  }
}

console.log(`\nSummary: ${passed}/${suites.length} suites passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
