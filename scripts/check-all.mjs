#!/usr/bin/env node
/**
 * Repository-wide verification:
 * 1. JS/MJS syntax check across all packages, eval, and scripts
 * 2. packages/dsh/client.js deterministic bundle verification
 * 3. Markdown internal relative-link validation across repository docs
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
  "eval",
  "scripts",
];
const MD_EXCLUDE_FILES = new Set([
  "docs/dev/dsh-changelog-archive.md",
]);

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

function collectMarkdownFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".git" || ent.name.startsWith(".backup-")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectMarkdownFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".md")) {
      const rel = path.relative(ROOT, full).replace(/\\/g, "/");
      if (!MD_EXCLUDE_FILES.has(rel)) out.push(full);
    }
  }
  return out;
}

function stripInlineCode(line) {
  return line.replace(/`[^`]*`/g, "");
}

function checkMarkdownLinks(mdFiles) {
  const broken = [];
  let checkedLinks = 0;
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;

  for (const file of mdFiles) {
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.split(/\r?\n/);
    let fence = null;

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1][0];
        if (!fence) fence = marker;
        else if (fence === marker) fence = null;
        continue;
      }
      if (fence) continue;

      const cleaned = stripInlineCode(line);
      linkRe.lastIndex = 0;
      let match;
      while ((match = linkRe.exec(cleaned)) !== null) {
        let target = match[1].trim();
        if (!target) continue;
        if (target.startsWith("<") && target.includes(">")) {
          target = target.slice(1, target.indexOf(">")).trim();
        } else {
          // Strip optional link title: path "title" or path 'title'
          target = target.replace(/\s+["'][^"']*["']\s*$/, "").trim();
        }
        if (
          !target ||
          target.startsWith("#") ||
          /^(https?:|mailto:|tel:|data:|resido:|sidecar:|file:)/i.test(target)
        ) {
          continue;
        }
        const withoutAnchor = target.split("#")[0].split("?")[0];
        if (!withoutAnchor) continue;
        let decoded = withoutAnchor;
        try {
          decoded = decodeURIComponent(withoutAnchor);
        } catch {
          // Keep raw target if malformed percent-encoding
        }
        checkedLinks += 1;
        const resolved = decoded.startsWith("/")
          ? path.join(ROOT, decoded.slice(1))
          : path.resolve(path.dirname(file), decoded);
        if (!fs.existsSync(resolved)) {
          broken.push({
            file: path.relative(ROOT, file).replace(/\\/g, "/"),
            line: idx + 1,
            target,
          });
        }
      }
    }
  }
  return { broken, checkedLinks };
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

const mdFiles = collectMarkdownFiles(ROOT).sort();
const { broken, checkedLinks } = checkMarkdownLinks(mdFiles);
for (const b of broken) {
  failures += 1;
  console.error(`[check] broken markdown link: ${b.file}:${b.line} -> ${b.target}`);
}

if (failures === 0) {
  console.log(
    `[check] OK: ${files.length} JS/MJS files syntax-checked + client.js verified + ${checkedLinks} links across ${mdFiles.length} Markdown files valid.`
  );
  process.exit(0);
} else {
  console.error(`[check] FAILED (${failures} issue(s)).`);
  process.exit(1);
}
