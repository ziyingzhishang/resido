#!/usr/bin/env node
/**
 * Run all Resido smoke/regression suites automatically discovered across all workspace packages
 * (`packages/<pkg>/tests/smoke_*.mjs`: @resido/core, @resido/dsh, @resido/mcp).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = path.join(ROOT, "packages");

const suites = [];
const pkgNames = fs.existsSync(PACKAGES_DIR)
  ? fs.readdirSync(PACKAGES_DIR).sort()
  : [];

for (const pkg of pkgNames) {
  const testsDir = path.join(PACKAGES_DIR, pkg, "tests");
  if (!fs.existsSync(testsDir) || !fs.statSync(testsDir).isDirectory()) continue;
  const files = fs
    .readdirSync(testsDir)
    .filter((f) => /^smoke_.*\.mjs$/.test(f))
    .sort();
  for (const f of files) {
    suites.push({ label: `${pkg}/${f}`, fullPath: path.join(testsDir, f) });
  }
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
