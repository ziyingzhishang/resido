#!/usr/bin/env node
/**
 * Run all Resido / ContextLedger v2 smoke & regression suites (Node 24+ built-in node:sqlite).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TESTS_DIR = path.join(ROOT, "packages", "contextledger", "tests");

const files = fs
  .readdirSync(TESTS_DIR)
  .filter((f) => /^smoke_v\d+.*\.mjs$/.test(f))
  .sort();

let passed = 0;
let failed = 0;

for (const file of files) {
  const fullPath = path.join(TESTS_DIR, file);
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [fullPath], {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
  });
  const ms = Date.now() - t0;
  if (res.status === 0) {
    passed += 1;
    console.log(`PASS  ${file} (${ms}ms)`);
  } else {
    failed += 1;
    console.error(`FAIL  ${file} (exit=${res.status}, ${ms}ms)`);
    if (res.stdout) console.error(res.stdout.trim());
    if (res.stderr) console.error(res.stderr.trim());
  }
}

console.log(`\nSummary: ${passed}/${files.length} suites passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
