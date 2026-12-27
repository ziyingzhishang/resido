#!/usr/bin/env node
/**
 * Stage B2 Tarball Isolation Gate:
 *   1. Packs @resido/core, @resido/mcp, @resido/dsh, and @resido/claude via `pnpm pack` into an isolated /tmp dir.
 *   2. Audits tarball contents (no tests/, no .DS_Store, no unresolved `workspace:*` protocol).
 *   3. Installs all 4 tarballs into a brand-new /tmp project completely outside this monorepo.
 *   4. Executes real E2E imports, stdio MCP subprocess checks, and @resido/claude hook CLI checks against installed node_modules.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = [
  { name: "@resido/core", dir: path.join(ROOT, "packages", "core") },
  { name: "@resido/mcp", dir: path.join(ROOT, "packages", "mcp") },
  { name: "@resido/dsh", dir: path.join(ROOT, "packages", "dsh") },
  { name: "@resido/claude", dir: path.join(ROOT, "packages", "claude") },
];

function findPnpm() {
  if (process.env.PNPM_MJS && fs.existsSync(process.env.PNPM_MJS)) {
    return { cmd: process.execPath, prefix: [process.env.PNPM_MJS] };
  }
  const dshPnpm = path.join(os.homedir(), ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies", "pnpm", "bin", "pnpm.mjs");
  if (fs.existsSync(dshPnpm)) {
    return { cmd: process.execPath, prefix: [dshPnpm] };
  }
  return { cmd: "pnpm", prefix: [] };
}

function runPnpm(args, cwd) {
  const { cmd, prefix } = findPnpm();
  const res = spawnSync(cmd, [...prefix, ...args], {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    shell: process.platform === "win32" && cmd === "pnpm",
  });
  if (res.status !== 0) {
    throw new Error(`pnpm ${args.join(" ")} failed (exit=${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout.trim();
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "resido-pack-verify-"));
const packDir = path.join(tmpDir, "tarballs");
const appDir = path.join(tmpDir, "consumer-app");
fs.mkdirSync(packDir, { recursive: true });
fs.mkdirSync(appDir, { recursive: true });

try {
  console.log("[1] Packing all 4 @resido/* packages...");
  const tarballs = {};
  for (const pkg of PACKAGES) {
    runPnpm(["pack", "--pack-destination", packDir], pkg.dir);
    const tgz = fs.readdirSync(packDir).find((f) => f.endsWith(".tgz") && f.includes(pkg.name.replace(/^@/, "").replace("/", "-")));
    assert.ok(tgz, `Tarball not produced for ${pkg.name}`);
    tarballs[pkg.name] = path.join(packDir, tgz);

    const listRes = spawnSync("tar", ["-tzf", tgz], { cwd: packDir, encoding: "utf8" });
    assert.equal(listRes.status, 0, `tar -tzf failed for ${tgz}: ${listRes.stderr || ""}`);
    const entries = String(listRes.stdout || "").trim().split(/\r?\n/).filter(Boolean);
    assert.ok(entries.length > 0, `Empty tarball listing for ${tgz}`);
    assert.ok(!entries.some((e) => e.includes("/tests/") || e.endsWith(".DS_Store")), `Forbidden test/OS files in ${tgz}`);

    const pkgRes = spawnSync("tar", ["-xOzf", tgz, "package/package.json"], { cwd: packDir, encoding: "utf8" });
    assert.equal(pkgRes.status, 0, `tar -xOzf package/package.json failed for ${tgz}: ${pkgRes.stderr || ""}`);
    const pkgJsonRaw = String(pkgRes.stdout || "");
    assert.ok(pkgJsonRaw.trim().length > 0, `Empty package/package.json extracted from ${tgz}`);
    assert.ok(!pkgJsonRaw.includes("workspace:"), `Unresolved workspace: protocol leaked into ${tgz} package.json`);
    console.log(`  ✓ ${pkg.name} -> ${tgz} (${entries.length} files, clean)`);
  }

  console.log("\n[2] Installing tarballs into isolated /tmp consumer project...");
  const toRelTarball = (p) => `file:../tarballs/${path.basename(p)}`;
  const consumerPkg = {
    name: "resido-tarball-consumer",
    private: true,
    type: "module",
    dependencies: {
      "@resido/core": toRelTarball(tarballs["@resido/core"]),
      "@resido/mcp": toRelTarball(tarballs["@resido/mcp"]),
      "@resido/dsh": toRelTarball(tarballs["@resido/dsh"]),
      "@resido/claude": toRelTarball(tarballs["@resido/claude"]),
    },
  };
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify(consumerPkg, null, 2) + "\n");
  fs.writeFileSync(
    path.join(appDir, "pnpm-workspace.yaml"),
    `overrides:\n  '@resido/core': '${toRelTarball(tarballs["@resido/core"])}'\n`,
  );
  runPnpm(["install", "--offline", "--ignore-scripts"], appDir);
  console.log("  ✓ Isolated consumer install succeeded");

  console.log("\n[3] Verifying isolated imports (@resido/core, @resido/dsh & @resido/claude)...");
  const verifyScript = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import * as core from "@resido/core";
    import * as corePruner from "@resido/core/pruner";
    import * as coreTranscript from "@resido/core/transcript";
    import * as dsh from "@resido/dsh";
    import * as dshCore from "@resido/dsh/core";
    import * as claude from "@resido/claude";
    import { createRequire } from "node:module";

    assert.equal(typeof core.openStore, "function", "@resido/core openStore");
    assert.equal(typeof core.renderWorkingSet, "function", "@resido/core renderWorkingSet");
    assert.equal(typeof core.evaluateSnrTrigger, "function", "@resido/core evaluateSnrTrigger");
    assert.equal(typeof corePruner.selectPrunableToolResults, "function", "@resido/core/pruner selectPrunableToolResults");
    assert.equal(typeof corePruner.planPruneBatch, "function", "@resido/core/pruner planPruneBatch");
    assert.equal(typeof corePruner.classifyToolResult, "function", "@resido/core/pruner classifyToolResult");
    assert.equal(typeof coreTranscript.normalizeTranscriptMessages, "function", "@resido/core/transcript normalizeTranscriptMessages");
    assert.equal(typeof coreTranscript.extractEventPlainText, "function", "@resido/core/transcript extractEventPlainText");
    const normCheck = coreTranscript.normalizeTranscriptMessages([{ role: "user", content: "ping" }]);
    assert.equal(normCheck.nodes.length, 1, "@resido/core/transcript runtime smoke");
    assert.equal(typeof core.distillWithLlm, "function", "@resido/core distillWithLlm");
    assert.equal(typeof core.defaultDataRoot, "function", "@resido/core defaultDataRoot");
    assert.ok(core.defaultDataRoot(path.join(process.cwd(), "nonexistent-home")).endsWith(path.join(".resido", "data")), "@resido/core standalone defaultDataRoot");
    assert.equal(typeof dsh.apply, "function", "@resido/dsh apply");
    assert.equal(typeof dshCore.apply, "function", "@resido/dsh/core apply");
    assert.equal(typeof claude.createClaudeHostAdapter, "function", "@resido/claude createClaudeHostAdapter");
    assert.equal(typeof claude.dispatchClaudeHook, "function", "@resido/claude dispatchClaudeHook");
    assert.equal(typeof claude.resolveClaudeDbPath, "function", "@resido/claude resolveClaudeDbPath");

    const req = createRequire(import.meta.url);
    const coreRoot = path.dirname(req.resolve("@resido/core/package.json"));
    const mcpRoot = path.dirname(req.resolve("@resido/mcp/package.json"));
    const claudeRoot = path.dirname(req.resolve("@resido/claude/package.json"));
    for (const rel of ["types/index.d.ts", "types/pruner.d.ts", "types/transcript.d.ts", "types/store.d.ts", "types/paths.d.ts", "types/llm_distill.d.ts"]) {
      assert.ok(fs.existsSync(path.join(coreRoot, rel)), "missing @resido/core " + rel);
    }
    for (const rel of ["types/index.d.ts", "types/handlers.d.ts", "types/hooks.d.ts", "types/inspect.d.ts", "types/protocol.d.ts"]) {
      assert.ok(fs.existsSync(path.join(mcpRoot, rel)), "missing @resido/mcp " + rel);
    }
    for (const rel of [".claude-plugin/plugin.json", "hooks/hooks.json", ".mcp.json", "skills/resido/SKILL.md", "bin/resido-claude-hook.mjs"]) {
      assert.ok(fs.existsSync(path.join(claudeRoot, rel)), "missing @resido/claude asset: " + rel);
    }
    const dshPkgPath = req.resolve("@resido/dsh/package.json");
    const dshRoot = path.dirname(dshPkgPath);
    for (const rel of ["client.js", "icon.svg", "cordis.patch.yml", "locale/en.json", "locale/zh.json", "core/locale/en.json"]) {
      assert.ok(fs.existsSync(path.join(dshRoot, rel)), "missing DSH asset: " + rel);
    }
    const clientSrc = fs.readFileSync(path.join(dshRoot, "client.js"), "utf8");
    assert.ok(clientSrc.includes('id: "@resido/dsh"') && clientSrc.includes("CL_LOCALES"), "client.js has @resido/dsh id & 5-language locales");
    console.log("  ✓ @resido/core (+ /pruner + .d.ts) + @resido/mcp (.d.ts) + @resido/dsh + @resido/claude + all assets verified");
  `;
  const impRes = spawnSync(process.execPath, ["--input-type=module", "-e", verifyScript], {
    cwd: appDir,
    stdio: "inherit",
  });
  assert.equal(impRes.status, 0, "Isolated import verification failed");

  console.log("\n[4] Verifying isolated @resido/mcp CLI binary over stdio...");
  const mcpShimUnix = path.join(appDir, "node_modules", ".bin", "resido-mcp");
  const mcpShimWin = path.join(appDir, "node_modules", ".bin", "resido-mcp.cmd");
  assert.ok(fs.existsSync(mcpShimUnix) || fs.existsSync(mcpShimWin), "missing .bin/resido-mcp shim");
  const mcpBin = path.join(appDir, "node_modules", "@resido", "mcp", "bin", "resido-mcp.mjs");
  const verDbGuard = path.join(tmpDir, "should-not-exist-on-version.db");
  const verRes = spawnSync(process.execPath, [mcpBin, "--version", "--db", verDbGuard], { encoding: "utf8" });
  assert.equal(verRes.status, 0, `resido-mcp --version failed: ${verRes.stderr}`);
  assert.ok(verRes.stdout.includes("@resido/mcp"), `unexpected version output: ${verRes.stdout}`);
  assert.ok(!fs.existsSync(verDbGuard), "resido-mcp --version must NOT fall through and create a SQLite DB");

  const dbPath = path.join(tmpDir, "isolated.db");
  const mcpOk = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpBin, "--db", dbPath, "--project", appDir], {
      cwd: appDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
      const lines = out.trim().split("\n").filter(Boolean);
      if (lines.length >= 2) {
        child.stdin.end();
      }
    });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("exit", (code) => {
      if (code !== 0 || err.trim()) return reject(new Error(`resido-mcp exited ${code}: ${err}`));
      const lines = out.trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(lines[0].result.serverInfo.name, "@resido/mcp");
      assert.equal(lines[1].result.tools.length, 8);
      resolve(true);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", clientInfo: { name: "pack-test", version: "1.0.0" }, capabilities: {} } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  });
  assert.ok(mcpOk);
  console.log("  ✓ Isolated @resido/mcp binary passed stdio handshake & tools/list (8 tools)");

  // Verify isolated CLI subcommands (init --dry-run, hook user-prompt fail-soft, inspect --json)
  const initDryRes = spawnSync(process.execPath, [mcpBin, "init", "--client", "claude-code", "--cwd", appDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(initDryRes.status, 0, `isolated init --dry-run failed: ${initDryRes.stderr}`);
  const initDryJson = JSON.parse(initDryRes.stdout);
  assert.equal(initDryJson.mode, "dry-run");
  assert.equal(initDryJson.applied, false);

  const hookRes = spawnSync(process.execPath, [mcpBin, "hook", "user-prompt", "--db", dbPath], {
    input: JSON.stringify({ prompt: "hello", cwd: appDir, session_id: "pack-test" }),
    encoding: "utf8",
  });
  assert.equal(hookRes.status, 0, `isolated hook user-prompt failed: ${hookRes.stderr}`);

  const inspRes = spawnSync(process.execPath, [mcpBin, "inspect", "--db", dbPath, "--project", appDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(inspRes.status, 0, `isolated inspect --json failed: ${inspRes.stderr}`);
  const inspJson = JSON.parse(inspRes.stdout);
  assert.equal(inspJson.exists, true);
  assert.equal(inspJson.db.schemaVersion, 12);
  console.log("  ✓ Isolated @resido/mcp CLI subcommands verified (init --dry-run, hook user-prompt, inspect --json)");

  console.log("\n[5] Verifying isolated @resido/claude CLI binary...");
  const claudeShimUnix = path.join(appDir, "node_modules", ".bin", "resido-claude-hook");
  const claudeShimWin = path.join(appDir, "node_modules", ".bin", "resido-claude-hook.cmd");
  assert.ok(fs.existsSync(claudeShimUnix) || fs.existsSync(claudeShimWin), "missing .bin/resido-claude-hook shim");
  const claudeBin = path.join(appDir, "node_modules", "@resido", "claude", "bin", "resido-claude-hook.mjs");

  const nonexistentDb = path.join(tmpDir, "should-not-exist-on-claude-status.db");
  const claudeEmptyRes = spawnSync(process.execPath, [claudeBin, "status", "--db", nonexistentDb, "--cwd", appDir], {
    encoding: "utf8",
  });
  assert.equal(claudeEmptyRes.status, 0, `resido-claude-hook status (empty) failed: ${claudeEmptyRes.stderr}`);
  assert.ok(claudeEmptyRes.stdout.includes("not initialized yet"), `unexpected empty status output: ${claudeEmptyRes.stdout}`);
  assert.ok(!fs.existsSync(nonexistentDb), "resido-claude-hook status must NOT create a missing DB");

  const claudeSharedRes = spawnSync(process.execPath, [claudeBin, "status", "--db", dbPath, "--cwd", appDir], {
    encoding: "utf8",
  });
  assert.equal(claudeSharedRes.status, 0, `resido-claude-hook status (shared) failed: ${claudeSharedRes.stderr}`);
  assert.ok(claudeSharedRes.stdout.includes("活跃记忆"), `unexpected shared status output: ${claudeSharedRes.stdout}`);
  console.log("  ✓ Isolated @resido/claude CLI binary passed cold-start & shared SQLite status checks");

  console.log("\n✅ ALL 4 TARBALLS PASSED ISOLATED PACKAGING & RUNTIME VERIFICATION.");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
