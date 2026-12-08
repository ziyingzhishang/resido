#!/usr/bin/env node
/**
 * Repository-wide syntax check (all .js/.mjs files) + client.js deterministic bundle verification.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_ROOTS = [
  "packages/core",
  "packages/mcp",
  "packages/dsh",
  "contextledger-eval",
  "scripts",
];

function collectFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name.startsWith(".backup-")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectFiles(full, out);
    else if (ent.isFile() && (ent.name.endsWith(".js") || ent.name.endsWith(".mjs"))) out.push(full);
  }
  return out;
}

const files = SCAN_ROOTS.flatMap((rel) => collectFiles(path.join(ROOT, rel))).sort();
let failures = 0;

for (const f of files) {
  const res = spawnSync(process.execPath, ["--check", f], { stdio: "pipe", encoding: "utf8" });
  if (res.status !== 0) {
    failures += 1;
    console.error(`[check] syntax error: ${path.relative(ROOT, f)}`);
    if (res.stderr) console.error(res.stderr.trim());
  }
}

const buildScript = path.join(ROOT, "packages", "dsh", "scripts", "build-client.mjs");
const syncRes = spawnSync(process.execPath, [buildScript, "--check"], { stdio: "inherit" });
if (syncRes.status !== 0) {
  failures += 1;
  console.error("[check] packages/dsh/client.js is out of sync with src/client/* — run npm run build:client");
}

if (failures === 0) {
  console.log(`[check] OK: ${files.length} JS/MJS files syntax-checked + client.js verified.`);
  process.exit(0);
} else {
  console.error(`[check] FAILED (${failures} issue(s)).`);
  process.exit(1);
}
