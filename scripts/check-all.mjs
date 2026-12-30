#!/usr/bin/env node
/**
 * Repository-wide verification & anti-regression gates:
 * 1. JS/MJS syntax check across all packages, eval, and scripts
 * 2. packages/dsh/client.js deterministic bundle verification
 * 3. Markdown internal relative-link validation across repository docs
 * 4. G1: Ban raw fs.writeFileSync to policy JSONs outside @resido/core/config
 * 5. G3: Ban SELECT * FROM checkpoints in analytics/pulse paths & hot-path wal_checkpoint(TRUNCATE)
 * 6. G6: Ban @resido/core/src/* importing packages/dsh or adding DSH coupling keywords
 * 7. G7: Ratchet ceilings (.check-ratchet.json) for file lines, empty catches & client hardcoded CJK
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_ROOTS = [
  "packages/core",
  "packages/mcp",
  "packages/claude",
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

function checkArchitectureAndRatchet() {
  const issues = [];
  const ratchetPath = path.join(ROOT, ".check-ratchet.json");
  const ratchet = fs.existsSync(ratchetPath)
    ? JSON.parse(fs.readFileSync(ratchetPath, "utf8"))
    : { maxNewFileLines: 800, maxEmptyCatches: 999, fileLineCeilings: {}, clientHardcodedCjkLines: {}, coreDshCouplingAllowlist: [] };

  const prodFiles = ["packages/core/src", "packages/dsh", "packages/mcp"]
    .flatMap((rel) => collectFiles(path.join(ROOT, rel)))
    .filter((f) => {
      const rel = path.relative(ROOT, f).replace(/\\/g, "/");
      return rel !== "packages/dsh/client.js" && !rel.includes("/tests/") && !rel.includes("/scripts/");
    })
    .sort();

  const LEGACY_POLICY_NAMES = [
    "trigger\\.json", "cadence\\.json", "pruner\\.json", "recall\\.json",
    "llm_distill\\.json", "storage\\.json", "observe\\.json", "sessions\\.json",
    "settings\\.json", "gate_switch", "distill_switch", "llm_distill_switch",
  ];
  const POLICY_TARGET_RE = new RegExp(`["'\`](?:${LEGACY_POLICY_NAMES.join("|")})["'\`]`);
  const WRITE_CALL_START_RE = /\b(?:atomicWriteFileSync|writeFileSync|writeFile)\s*\(/g;
  const VAR_POLICY_DECL_RE = new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=[^;\\n]{0,200}(?:${LEGACY_POLICY_NAMES.join("|")})`, "g");
  const HOT_PATH_SELECT_STAR_FILES = new Set([
    "packages/core/src/store_analytics.js",
    "packages/dsh/lib/v2_api_cockpit.js",
    "packages/dsh/lib/v2_pulse.js",
  ]);
  const DSH_COUPLING_RE = /\b(superagent-mode|mnemon-run-|session_projcache)\b|packages\/dsh|@resido\/dsh|\.\.\/dsh\//;
  const DSH_ALLOW = new Set(ratchet.coreDshCouplingAllowlist || []);
  const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\*[^*]*\*\/\s*)?\}/g;
  const MAX_NEW_LINES = Number(ratchet.maxNewFileLines) || 800;
  const lineCeilings = ratchet.fileLineCeilings || {};
  const cjkCeilings = ratchet.clientHardcodedCjkLines || {};

  function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  }

  let totalEmptyCatches = 0;

  for (const abs of prodFiles) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
    const txt = fs.readFileSync(abs, "utf8");
    const cleanTxt = stripComments(txt);
    const lines = txt.split(/\r?\n/);

    // G1: Direct raw writes to policy files (incl. multi-line calls & same-file variable-bound paths)
    if (rel !== "packages/core/src/config.js") {
      const boundVars = new Set();
      VAR_POLICY_DECL_RE.lastIndex = 0;
      let dm;
      while ((dm = VAR_POLICY_DECL_RE.exec(cleanTxt)) !== null) {
        if (dm[1]) boundVars.add(dm[1]);
      }
      WRITE_CALL_START_RE.lastIndex = 0;
      let wm;
      while ((wm = WRITE_CALL_START_RE.exec(cleanTxt)) !== null) {
        const snippet = cleanTxt.slice(wm.index, wm.index + 260);
        const firstArg = snippet.slice(snippet.indexOf("(") + 1).split(",")[0] || "";
        const hitsLiteral = POLICY_TARGET_RE.test(firstArg);
        let hitsVar = false;
        if (!hitsLiteral && boundVars.size > 0) {
          for (const v of boundVars) {
            if (new RegExp(`\\b${v}\\b`).test(firstArg)) { hitsVar = true; break; }
          }
        }
        if (hitsLiteral || hitsVar) {
          const lineNo = cleanTxt.slice(0, wm.index).split(/\r?\n/).length;
          issues.push(`[G1 config-write] ${rel}:${lineNo} writes policy file directly; use @resido/core/config writeConfigSection()`);
        }
      }
    }

    // G3: Hot-path SELECT * FROM checkpoints, heavy checkpoint helpers in v2_pulse.js, and wal_checkpoint(TRUNCATE)
    if (HOT_PATH_SELECT_STAR_FILES.has(rel) && /SELECT\s+\*\s+FROM\s+checkpoints\b/i.test(cleanTxt)) {
      issues.push(`[G3 hot-path] ${rel} contains SELECT * FROM checkpoints; use explicit lightweight column projection`);
    }
    if (rel === "packages/dsh/lib/v2_pulse.js") {
      if (/\bstore(?:Ref)?\.(?:getLatestCheckpoint|listCheckpoints)\s*\(/.test(cleanTxt)) {
        issues.push(`[G3 hot-path] ${rel} calls heavy store.getLatestCheckpoint()/listCheckpoints(); use Meta/Summary projection`);
      }
    }
    if (rel !== "packages/core/src/store_maintenance.js" && /wal_checkpoint\s*\(\s*["'`]?\s*TRUNCATE\s*["'`]?\s*\)/i.test(cleanTxt)) {
      issues.push(`[G3 hot-path] ${rel} calls wal_checkpoint(TRUNCATE) outside store_maintenance.js`);
    }

    // G6: Layering guard for @resido/core/src/* and @resido/claude/*
    if (rel.startsWith("packages/core/src/") && !DSH_ALLOW.has(rel)) {
      const cleanLines = cleanTxt.split(/\r?\n/);
      for (let i = 0; i < cleanLines.length; i++) {
        const ln = cleanLines[i];
        if (DSH_COUPLING_RE.test(ln) || /["'`]\.dsh["'`]/.test(ln) || /\/\.dsh(?:\/|["'`])/.test(ln)) {
          issues.push(`[G6 layering] ${rel}:${i + 1} introduces DSH-specific coupling inside @resido/core/src/*`);
        }
        if (/packages\/claude|@resido\/claude/.test(ln)) {
          issues.push(`[G6 layering] ${rel}:${i + 1} @resido/core/src/* must not import @resido/claude`);
        }
      }
    }
    if (rel.startsWith("packages/claude/src/") || rel.startsWith("packages/claude/bin/")) {
      if (/packages\/dsh|@resido\/dsh/.test(cleanTxt)) {
        issues.push(`[G6 layering] ${rel} must not import @resido/dsh`);
      }
    }

    // G7a: File line ceiling ratchet
    const lineCount = lines.length;
    const allowedLines = Object.prototype.hasOwnProperty.call(lineCeilings, rel)
      ? Number(lineCeilings[rel])
      : MAX_NEW_LINES;
    if (lineCount > allowedLines) {
      issues.push(`[G7 line-ratchet] ${rel} has ${lineCount} lines (ceiling ${allowedLines})`);
    }

    // G7b: Empty catch count accumulator
    const em = txt.match(EMPTY_CATCH_RE);
    if (em) totalEmptyCatches += em.length;

    // G7c: Hardcoded CJK strings in client UI source files (preserve http(s):// URLs)
    if (rel.startsWith("packages/dsh/src/client/") && rel.endsWith(".js")) {
      let cjkCount = 0;
      for (const ln of lines) {
        if (/^\s*(\/\/|\*|\/\*)/.test(ln)) continue;
        const stripped = ln.replace(/(^|[^:\\])\/\/.*$/, "$1").replace(/\/\*.*?\*\//g, "");
        if (/["'`][^"'`\n]*[\u4e00-\u9fff][^"'`\n]*["'`]/.test(stripped)) cjkCount += 1;
      }
      const allowedCjk = Object.prototype.hasOwnProperty.call(cjkCeilings, rel)
        ? Number(cjkCeilings[rel])
        : 0;
      if (cjkCount > allowedCjk) {
        issues.push(`[G7 client-i18n] ${rel} has ${cjkCount} hardcoded CJK string lines (ceiling ${allowedCjk})`);
      }
    }
  }

  if (totalEmptyCatches > Number(ratchet.maxEmptyCatches ?? 9999)) {
    issues.push(`[G7 empty-catch] total prod bare empty catches ${totalEmptyCatches} exceeds ceiling ${ratchet.maxEmptyCatches}`);
  }

  // G8: Wave 1 DSH compliance & Core purity gate
  const allowlist = Array.isArray(ratchet.coreDshCouplingAllowlist) ? ratchet.coreDshCouplingAllowlist : [];
  if (allowlist.length > 0) {
    issues.push(`[G8 core-purity] coreDshCouplingAllowlist must remain empty (got ${allowlist.length}: ${allowlist.join(", ")})`);
  }
  const dshPkgPath = path.join(ROOT, "packages", "dsh", "package.json");
  const dshMarketPath = path.join(ROOT, "dsh-market.json");
  const dshIndexPath = path.join(ROOT, "packages", "dsh", "index.js");
  if (fs.existsSync(dshPkgPath)) {
    const dshPkg = JSON.parse(fs.readFileSync(dshPkgPath, "utf8"));
    if (dshPkg?.dsh?.client?.immediately === true) {
      issues.push("[G8 dsh-manifest] packages/dsh/package.json must not set dsh.client.immediately=true");
    }
    if (fs.existsSync(dshMarketPath)) {
      const market = JSON.parse(fs.readFileSync(dshMarketPath, "utf8"));
      const marketTopVer = market?.plugins?.[0]?.versions?.[0]?.version;
      if (marketTopVer !== dshPkg.version) {
        issues.push(`[G8 market-sync] dsh-market.json top version (${marketTopVer}) != packages/dsh/package.json (${dshPkg.version})`);
      }
    }
  }
  if (fs.existsSync(dshIndexPath)) {
    const idxSrc = stripComments(fs.readFileSync(dshIndexPath, "utf8"));
    if (!/\bexport\s+const\s+name\s*=/.test(idxSrc)) {
      issues.push("[G8 dsh-exports] packages/dsh/index.js must export const name");
    }
    if (!/\bexport\s+const\s+Config\s*=/.test(idxSrc)) {
      issues.push("[G8 dsh-exports] packages/dsh/index.js must export const Config");
    }
    if (!/\bctx\.effect\s*\(/.test(idxSrc)) {
      issues.push("[G8 dsh-lifecycle] packages/dsh/index.js must register cleanup via ctx.effect()");
    }
    if (idxSrc.includes("session_projcache")) {
      issues.push("[G8 dsh-session-context] packages/dsh/index.js must not read session_projcache directly (use lib/dsh_session_context.js)");
    }
  }
  const corePkgPath = path.join(ROOT, "packages", "core", "package.json");
  const coreToolsPath = path.join(ROOT, "packages", "core", "src", "tools.js");
  if (fs.existsSync(corePkgPath)) {
    const corePkg = JSON.parse(fs.readFileSync(corePkgPath, "utf8"));
    if (corePkg?.exports?.["./tools"]?.default !== "./src/tools.js" || !fs.existsSync(coreToolsPath)) {
      issues.push("[G8 core-tools] @resido/core must export ./tools pointing to existing ./src/tools.js");
    }
  }
  const dshToolsPath = path.join(ROOT, "packages", "dsh", "core", "tools.js");
  if (fs.existsSync(dshToolsPath)) {
    const dshToolsSrc = stripComments(fs.readFileSync(dshToolsPath, "utf8"));
    if (!dshToolsSrc.includes("@resido/core/tools")) {
      issues.push("[G8 dsh-tools] packages/dsh/core/tools.js must reuse @resido/core/tools");
    }
    if (!dshToolsSrc.includes("TOOL_OUTPUT_SCHEMAS")) {
      issues.push("[G8 dsh-tools] packages/dsh/core/tools.js must use structured TOOL_OUTPUT_SCHEMAS");
    }
    if (!dshToolsSrc.includes("presentCall") || !dshToolsSrc.includes("presentResult")) {
      issues.push("[G8 dsh-tools] packages/dsh/core/tools.js must define presentCall and presentResult");
    }
  }
  // Wave 3 G8 checks: projections, host state port, client hack ban, and 5-locale parity
  const projPath = path.join(ROOT, "packages", "dsh", "lib", "dsh_session_projection.js");
  const hostStatePath = path.join(ROOT, "packages", "dsh", "lib", "dsh_host_state.js");
  if (!fs.existsSync(projPath) || !fs.existsSync(hostStatePath)) {
    issues.push("[G8 wave3-adapters] missing lib/dsh_session_projection.js or lib/dsh_host_state.js");
  } else if (fs.existsSync(dshIndexPath)) {
    const idxRaw = stripComments(fs.readFileSync(dshIndexPath, "utf8"));
    if (!idxRaw.includes("dsh_session_projection.js")) {
      issues.push("[G8 wave3-adapters] packages/dsh/index.js must import lib/dsh_session_projection.js");
    }
    if (!idxRaw.includes("dsh_host_state.js")) {
      issues.push("[G8 wave3-adapters] packages/dsh/index.js must import lib/dsh_host_state.js");
    }
  }
  const clientSrcDir = path.join(ROOT, "packages", "dsh", "src", "client");
  if (fs.existsSync(clientSrcDir)) {
    for (const f of fs.readdirSync(clientSrcDir).filter((n) => n.endsWith(".js")).sort()) {
      const cSrc = stripComments(fs.readFileSync(path.join(clientSrcDir, f), "utf8"));
      if (cSrc.includes("dsh.conversation.")) {
        issues.push(`[G8 client-isolation] packages/dsh/src/client/${f} must not touch private localStorage key dsh.conversation.`);
      }
      if (cSrc.includes("activateConvTabInDom")) {
        issues.push(`[G8 client-isolation] packages/dsh/src/client/${f} must not contain activateConvTabInDom DOM click hack`);
      }
    }
  }
  const localesDir = path.join(clientSrcDir, "locales");
  const localeFiles = ["zh-CN.json", "en.json", "zh-HK.json", "zh-TW.json", "ja.json"];
  if (fs.existsSync(localesDir)) {
    let refKeys = null;
    for (const lf of localeFiles) {
      const lp = path.join(localesDir, lf);
      if (!fs.existsSync(lp)) {
        issues.push(`[G8 i18n-parity] missing locale file ${lf}`);
        continue;
      }
      const keys = Object.keys(JSON.parse(fs.readFileSync(lp, "utf8"))).sort();
      if (refKeys === null) {
        refKeys = keys;
      } else {
        const refSet = new Set(refKeys);
        const curSet = new Set(keys);
        const missing = refKeys.filter((k) => !curSet.has(k));
        const extra = keys.filter((k) => !refSet.has(k));
        if (missing.length || extra.length) {
          issues.push(`[G8 i18n-parity] ${lf} key mismatch (missing=${missing.join(",") || "none"}, extra=${extra.join(",") || "none"})`);
        }
      }
    }
  }

  // Wave 4 G8 checks: @resido/claude official Claude Code plugin manifest & hooks
  const claudeDir = path.join(ROOT, "packages", "claude");
  const claudeRequired = [
    "package.json",
    ".claude-plugin/plugin.json",
    "hooks/hooks.json",
    ".mcp.json",
    "skills/resido/SKILL.md",
    "bin/resido-claude-hook.mjs",
  ];
  for (const relFile of claudeRequired) {
    if (!fs.existsSync(path.join(claudeDir, relFile))) {
      issues.push(`[G8 claude-manifest] missing packages/claude/${relFile}`);
    }
  }
  const claudePkgPath = path.join(claudeDir, "package.json");
  const claudePluginPath = path.join(claudeDir, ".claude-plugin", "plugin.json");
  const claudeHooksPath = path.join(claudeDir, "hooks", "hooks.json");
  if (fs.existsSync(claudePkgPath) && fs.existsSync(claudePluginPath)) {
    const claudePkg = JSON.parse(fs.readFileSync(claudePkgPath, "utf8"));
    const claudePlugin = JSON.parse(fs.readFileSync(claudePluginPath, "utf8"));
    if (claudePlugin.version !== claudePkg.version) {
      issues.push(`[G8 claude-manifest] plugin.json version (${claudePlugin.version}) != package.json (${claudePkg.version})`);
    }
  }
  if (fs.existsSync(claudeHooksPath)) {
    const hooksCfg = JSON.parse(fs.readFileSync(claudeHooksPath, "utf8"));
    const hookMap = (hooksCfg && hooksCfg.hooks) || {};
    for (const ev of ["SessionStart", "UserPromptSubmit", "PreCompact", "SubagentStart", "SubagentStop"]) {
      if (!Array.isArray(hookMap[ev]) || hookMap[ev].length === 0) {
        issues.push(`[G8 claude-hooks] hooks/hooks.json missing event ${ev}`);
      }
    }
  }

  return { issues, prodCount: prodFiles.length, totalEmptyCatches };
}

/** Collect all text from a .d.ts file and any relative `export * from "./..."` files it re-exports. */
function readDtsTransitive(dtsPath, visited = new Set()) {
  const abs = path.resolve(dtsPath);
  if (visited.has(abs) || !fs.existsSync(abs)) return "";
  visited.add(abs);
  const src = fs.readFileSync(abs, "utf8");
  let combined = src;
  for (const m of src.matchAll(/export\s+\*\s+from\s+["'](\.[^"']+)["']/g)) {
    const rel = m[1].endsWith(".d.ts") ? m[1] : `${m[1]}.d.ts`;
    combined += "\n" + readDtsTransitive(path.resolve(path.dirname(abs), rel), visited);
  }
  return combined;
}

/** G9: Verify every @resido/core subpath export has a matching declaration in its .d.ts file and enforce maxDtsAny ratchet. */
async function checkCoreDtsParity() {
  const issues = [];
  const corePkgPath = path.join(ROOT, "packages", "core", "package.json");
  if (!fs.existsSync(corePkgPath)) return { issues, dtsAny: 0 };
  const pkg = JSON.parse(fs.readFileSync(corePkgPath, "utf8"));
  const exportsMap = pkg && pkg.exports && typeof pkg.exports === "object" ? pkg.exports : {};
  for (const [sub, spec] of Object.entries(exportsMap)) {
    if (!spec || typeof spec !== "object" || !spec.default || !spec.types) continue;
    const modPath = path.join(ROOT, "packages", "core", spec.default);
    const dtsPath = path.join(ROOT, "packages", "core", spec.types);
    if (!fs.existsSync(dtsPath)) {
      issues.push(`[G9 dts-missing] ${sub} missing declaration file ${spec.types}`);
      continue;
    }
    const dtsSrc = readDtsTransitive(dtsPath);
    const mod = await import("file://" + modPath);
    const missing = Object.keys(mod).filter((k) => k !== "default" && !new RegExp(`\\b${k}\\b`).test(dtsSrc));
    if (missing.length) {
      issues.push(`[G9 dts-parity] ${sub} (${spec.types}) missing exports: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ` (+${missing.length - 8})` : ""}`);
    }
  }
  let dtsAny = 0;
  const typesDir = path.join(ROOT, "packages", "core", "types");
  if (fs.existsSync(typesDir)) {
    for (const name of fs.readdirSync(typesDir)) {
      if (!name.endsWith(".d.ts")) continue;
      const raw = fs.readFileSync(path.join(typesDir, name), "utf8");
      const clean = raw
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
        .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
      const matches = clean.match(/\bany\b/g);
      if (matches) dtsAny += matches.length;
    }
  }
  const ratchetPath = path.join(ROOT, ".check-ratchet.json");
  if (fs.existsSync(ratchetPath)) {
    const ratchet = JSON.parse(fs.readFileSync(ratchetPath, "utf8"));
    if (ratchet.maxDtsAny !== undefined && dtsAny > Number(ratchet.maxDtsAny)) {
      issues.push(`[G9 dts-any-ratchet] packages/core/types/*.d.ts has ${dtsAny} any occurrences (ceiling ${ratchet.maxDtsAny})`);
    }
  }
  return { issues, dtsAny };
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

const arch = checkArchitectureAndRatchet();
for (const issue of arch.issues) {
  failures += 1;
  console.error(`[check] ${issue}`);
}

const dtsResult = await checkCoreDtsParity();
for (const issue of dtsResult.issues) {
  failures += 1;
  console.error(`[check] ${issue}`);
}

if (failures === 0) {
  console.log(
    `[check] OK: ${files.length} JS/MJS files syntax-checked + client.js verified + ${checkedLinks} links across ${mdFiles.length} Markdown files valid + G1/G3/G6/G7/G8/G9 passed (${arch.prodCount} prod files, ${arch.totalEmptyCatches} empty catches, ${dtsResult.dtsAny} dts any).`
  );
  process.exit(0);
} else {
  console.error(`[check] FAILED (${failures} issue(s)).`);
  process.exit(1);
}
