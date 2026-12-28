#!/usr/bin/env node
/**
 * verify-dsh-contracts.mjs — Zero-dependency DSH host ASAR contract verifier.
 *
 * Inspects the installed DeepSeek Harness `app.asar` archive directly using Node 24
 * built-ins (`node:fs`, `node:path`) and cross-checks 10 real host contract groups
 * against Resido's `@resido/dsh` adapters and `@resido/core/tools` JSON Schemas.
 *
 * Usage:
 *   node scripts/verify-dsh-contracts.mjs [--asar <path>] [--strict] [--json]
 *
 * Exit codes:
 *   0 — All 10 contract groups passed, or ASAR not found without --strict (SKIP).
 *   1 — One or more contract groups failed, or ASAR not found with --strict.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DEFAULT_ASAR_PATH = "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar";

function parseArgs(argv) {
  const opts = {
    asarPath: process.env.DSH_ASAR_PATH || DEFAULT_ASAR_PATH,
    strict: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--strict") opts.strict = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--asar" && argv[i + 1]) opts.asarPath = argv[++i];
    else if (a.startsWith("--asar=")) opts.asarPath = a.slice(7);
  }
  return opts;
}

function openAsarReader(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  const hdr = Buffer.alloc(16);
  const readHdr = fs.readSync(fd, hdr, 0, 16, 0);
  if (readHdr < 16) {
    fs.closeSync(fd);
    throw new Error(`Invalid ASAR header (size=${readHdr})`);
  }
  const headerSize = hdr.readUInt32LE(4);
  const jsonLen = hdr.readUInt32LE(12);
  if (!headerSize || !jsonLen || jsonLen > 64 * 1024 * 1024) {
    fs.closeSync(fd);
    throw new Error(`Invalid ASAR header lengths (headerSize=${headerSize}, jsonLen=${jsonLen})`);
  }
  const baseOffset = 8 + headerSize;
  const jsonBuf = Buffer.alloc(jsonLen);
  fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
  const tree = JSON.parse(jsonBuf.toString("utf8"));

  function readFile(relPath) {
    const parts = String(relPath).replace(/^\/+/, "").split("/");
    let node = tree;
    for (const part of parts) {
      node = node && node.files && node.files[part];
      if (!node) return null;
    }
    if (node.offset == null || typeof node.size !== "number") return null;
    const buf = Buffer.alloc(node.size);
    fs.readSync(fd, buf, 0, node.size, baseOffset + Number(node.offset));
    return buf.toString("utf8");
  }

  function close() {
    try {
      fs.closeSync(fd);
    } catch (_err) {
      void _err;
    }
  }

  return { readFile, close };
}

function readRepoFile(relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full, "utf8");
}

function validateDshSchemaNode(node, loc, errors) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node.type)) {
    errors.push(`${loc}: array type [${node.type.join(",")}] is disallowed (use oneOf)`);
  }
  for (const banned of ["$ref", "patternProperties", "allOf", "anyOf"]) {
    if (Object.hasOwn(node, banned)) {
      errors.push(`${loc}: unsupported JSON Schema keyword "${banned}"`);
    }
  }
  if (node.properties && typeof node.properties === "object") {
    for (const [k, v] of Object.entries(node.properties)) {
      validateDshSchemaNode(v, `${loc}.properties.${k}`, errors);
    }
  }
  if (node.items) {
    if (Array.isArray(node.items)) {
      node.items.forEach((it, idx) => validateDshSchemaNode(it, `${loc}.items[${idx}]`, errors));
    } else {
      validateDshSchemaNode(node.items, `${loc}.items`, errors);
    }
  }
  if (Array.isArray(node.oneOf)) {
    node.oneOf.forEach((branch, idx) => validateDshSchemaNode(branch, `${loc}.oneOf[${idx}]`, errors));
  }
}

async function runContracts(asar) {
  const pkgSrc = (pkg) => asar.readFile(`dsh/node_modules/@deepseek-ai/${pkg}/lib/index.js`);
  const results = [];

  const checkGroup = async (id, title, fn) => {
    const errors = [];
    try {
      await fn((cond, msg) => {
        if (!cond) errors.push(msg);
      });
    } catch (err) {
      errors.push(String((err && err.message) || err));
    }
    results.push({ id, title, ok: errors.length === 0, errors });
  };

  // 1. dsh-commands
  await checkGroup("dsh-commands", "dsh-commands (rawInput & register)", (assert) => {
    const host = pkgSrc("dsh-commands");
    assert(Boolean(host), "missing @deepseek-ai/dsh-commands/lib/index.js in ASAR");
    if (host) {
      assert(host.includes("rawInput"), "host dsh-commands missing rawInput");
      assert(host.includes("register("), "host dsh-commands missing register(");
    }
    const local = readRepoFile("packages/dsh/lib/dsh_commands.js") || "";
    assert(local.includes("rawInput"), "dsh_commands.js does not read invocation.rawInput");
  });

  // 2. dsh-overflow-recovery
  await checkGroup("dsh-overflow-recovery", "dsh-agent-loop + image-offload + compaction", (assert) => {
    const loop = pkgSrc("dsh-agent-loop");
    const img = pkgSrc("dsh-compaction-image-offload");
    const cmp = pkgSrc("dsh-compaction");
    assert(Boolean(loop), "missing dsh-agent-loop in ASAR");
    assert(Boolean(img), "missing dsh-compaction-image-offload in ASAR");
    assert(Boolean(cmp), "missing dsh-compaction in ASAR");
    if (loop) {
      assert(loop.includes("agent/request-finish"), "dsh-agent-loop missing agent/request-finish");
      assert(loop.includes("failure"), "dsh-agent-loop missing failure payload");
    }
    if (img) assert(img.includes("offloadImages"), "dsh-compaction-image-offload missing offloadImages");
    if (cmp) assert(cmp.includes("replaceGeneration"), "dsh-compaction missing replaceGeneration");
    const local = readRepoFile("packages/dsh/lib/dsh_overflow_recovery.js") || "";
    assert(local.includes("agent/request-finish"), "dsh_overflow_recovery.js missing agent/request-finish");
    assert(local.includes("failure"), "dsh_overflow_recovery.js missing failure check");
    assert(local.includes("offloadImages"), "dsh_overflow_recovery.js missing offloadImages");
    assert(local.includes("replaceGeneration"), "dsh_overflow_recovery.js missing replaceGeneration");
  });

  // 3. dsh-goals-plan
  await checkGroup("dsh-goals-plan", "dsh-goal + dsh-plan-mode (plural goals, blockedReason)", (assert) => {
    const goal = pkgSrc("dsh-goal");
    const plan = pkgSrc("dsh-plan-mode");
    assert(Boolean(goal), "missing dsh-goal in ASAR");
    assert(Boolean(plan), "missing dsh-plan-mode in ASAR");
    if (goal) {
      assert(goal.includes("blockedReason"), "dsh-goal missing blockedReason");
      assert(goal.includes("get("), "dsh-goal missing get(");
    }
    if (plan) {
      assert(plan.includes("planState"), "dsh-plan-mode missing planState");
      assert(plan.includes("get("), "dsh-plan-mode missing get(");
    }
    const local = readRepoFile("packages/dsh/lib/dsh_mustkeep_provider.js") || "";
    assert(local.includes("goals"), "dsh_mustkeep_provider.js missing plural goals");
    assert(local.includes("planMode"), "dsh_mustkeep_provider.js missing planMode");
    assert(local.includes("blockedReason"), "dsh_mustkeep_provider.js missing blockedReason handling");
  });

  // 4. dsh-agent-presets
  await checkGroup("dsh-agent-presets", "dsh-agent-preset-registry (serviceFor)", (assert) => {
    const host = pkgSrc("dsh-agent-preset-registry");
    assert(Boolean(host), "missing dsh-agent-preset-registry in ASAR");
    if (host) {
      assert(host.includes("serviceFor"), "dsh-agent-preset-registry missing serviceFor");
      assert(host.includes("presetForSession"), "dsh-agent-preset-registry missing presetForSession");
    }
    const mk = readRepoFile("packages/dsh/lib/dsh_mustkeep_provider.js") || "";
    const idx = readRepoFile("packages/dsh/index.js") || "";
    assert(mk.includes("serviceFor"), "dsh_mustkeep_provider.js missing serviceFor");
    assert(idx.includes("serviceFor"), "packages/dsh/index.js missing serviceFor");
  });

  // 5. dsh-session-context
  await checkGroup("dsh-session-context", "dsh-session-query + title + working-directory", (assert) => {
    const sq = pkgSrc("dsh-session-query");
    const st = pkgSrc("dsh-session-title");
    const wd = pkgSrc("dsh-working-directory");
    assert(Boolean(sq), "missing dsh-session-query in ASAR");
    assert(Boolean(st), "missing dsh-session-title in ASAR");
    assert(Boolean(wd), "missing dsh-working-directory in ASAR");
    if (sq) {
      for (const tok of ["readTitleSnapshots", "readEvent", "readSession", "target"]) {
        assert(sq.includes(tok), `dsh-session-query missing ${tok}`);
      }
    }
    if (st) assert(st.includes("get("), "dsh-session-title missing get(");
    if (wd) assert(wd.includes("get("), "dsh-working-directory missing get(");
    const local = readRepoFile("packages/dsh/lib/dsh_session_context.js") || "";
    assert(local.includes("Array.isArray"), "dsh_session_context.js missing Array.isArray guard for readTitleSnapshots");
    assert(local.includes(".target"), "dsh_session_context.js missing .target unwrapping for readEvent");
    assert(local.includes(".session"), "dsh_session_context.js missing .session lookup for readSession");
  });

  // 6. dsh-system-prompt
  await checkGroup("dsh-system-prompt", "dsh-system-prompt (context & interpolate: false)", (assert) => {
    const host = pkgSrc("dsh-system-prompt");
    assert(Boolean(host), "missing dsh-system-prompt in ASAR");
    if (host) {
      assert(host.includes("context("), "dsh-system-prompt missing context(");
      assert(host.includes("interpolate"), "dsh-system-prompt missing interpolate");
    }
    const local = readRepoFile("packages/dsh/lib/dsh_system_context.js") || "";
    assert(/interpolate\s*:\s*false/.test(local), "dsh_system_context.js missing interpolate: false");
  });

  // 7. dsh-token-meter
  await checkGroup("dsh-token-meter", "dsh-token-meter (contextPressure & measure)", (assert) => {
    const host = pkgSrc("dsh-token-meter");
    assert(Boolean(host), "missing dsh-token-meter in ASAR");
    if (host) {
      assert(host.includes("contextPressure"), "dsh-token-meter missing contextPressure");
      assert(host.includes("measure"), "dsh-token-meter missing measure");
    }
    const local = readRepoFile("packages/dsh/lib/dsh_token_meter.js") || "";
    assert(local.includes("tokenMeter"), "dsh_token_meter.js missing tokenMeter");
  });

  // 8. dsh-session-projection
  await checkGroup("dsh-session-projection", "dsh-session-projection (register & snapshot)", (assert) => {
    const host = pkgSrc("dsh-session-projection");
    assert(Boolean(host), "missing dsh-session-projection in ASAR");
    if (host) {
      assert(host.includes("register("), "dsh-session-projection missing register(");
      assert(host.includes("snapshot"), "dsh-session-projection missing snapshot");
    }
    const local = readRepoFile("packages/dsh/lib/dsh_session_projection.js") || "";
    assert(local.includes('"resido-governance"'), "dsh_session_projection.js missing resido-governance key");
  });

  // 9. dsh-tools-schema
  await checkGroup("dsh-tools-schema", "dsh-tools JSON Schema subset vs @resido/core/tools", async (assert) => {
    const host = pkgSrc("dsh-tools");
    assert(Boolean(host), "missing dsh-tools in ASAR");
    if (host) {
      for (const tok of ["register(", "parameters", "outputSchema", "presentCall", "presentResult", "oneOf"]) {
        assert(host.includes(tok), `dsh-tools missing ${tok}`);
      }
    }
    const coreToolsUrl = pathToFileURL(path.join(ROOT, "packages/core/src/tools.js")).href;
    const mod = await import(coreToolsUrl);
    const outSchemas = mod.TOOL_OUTPUT_SCHEMAS || {};
    const names = Object.keys(outSchemas);
    assert(names.length > 0, "@resido/core/tools TOOL_OUTPUT_SCHEMAS is empty");
    const schemaErrors = [];
    for (const name of names) {
      validateDshSchemaNode(outSchemas[name], `TOOL_OUTPUT_SCHEMAS.${name}`, schemaErrors);
    }
    for (const msg of schemaErrors) assert(false, msg);
  });

  // 10. dsh-storage-domain
  await checkGroup("dsh-storage-domain", "dsh-storage-domain (resido_runtime valueSchema)", async (assert) => {
    const host = pkgSrc("dsh-storage-domain");
    assert(Boolean(host), "missing dsh-storage-domain in ASAR");
    if (host) {
      for (const tok of ["tables", "valueSchema", "table("]) {
        assert(host.includes(tok), `dsh-storage-domain missing ${tok}`);
      }
    }
    const local = readRepoFile("packages/dsh/lib/dsh_host_state.js") || "";
    assert(local.includes('"resido_runtime"'), "dsh_host_state.js missing resido_runtime domain");
    assert(local.includes("tables"), "dsh_host_state.js missing tables declaration");
    assert(local.includes("valueSchema"), "dsh_host_state.js missing valueSchema declaration");

    // Verify runtime open() contract produces a table schema with .parse or Standard Schema ~standard
    const hostStateUrl = pathToFileURL(path.join(ROOT, "packages/dsh/lib/dsh_host_state.js")).href;
    const hsMod = await import(hostStateUrl);
    let capturedSpec = null;
    const fakeFac = {
      open(spec) {
        capturedSpec = spec;
        return { table: () => null, close: () => {} };
      },
    };
    const port = hsMod.createDshHostStatePort({ storageDomain: fakeFac, dataRoot: ROOT });
    if (typeof port.close === "function") port.close();
    const vs = capturedSpec && capturedSpec.tables && capturedSpec.tables.state && capturedSpec.tables.state.valueSchema;
    assert(
      Boolean(vs && (typeof vs.parse === "function" || (vs["~standard"] && typeof vs["~standard"].validate === "function"))),
      "resido_runtime.tables.state.valueSchema must implement .parse() or Standard Schema ~standard.validate()",
    );
    if (vs && typeof vs.parse === "function") {
      const parsed = vs.parse({ value: "on" });
      assert(parsed && parsed.value === "on", "resido_runtime valueSchema.parse failed on { value: 'on' }");
    }
  });

  return results;
}

const opts = parseArgs(process.argv.slice(2));

if (!fs.existsSync(opts.asarPath)) {
  if (opts.strict) {
    if (opts.json) {
      console.error(JSON.stringify({ ok: false, skipped: false, asarPath: opts.asarPath, error: "DSH app.asar not found" }, null, 2));
    } else {
      console.error(`[verify-dsh-contracts] FAIL: DSH app.asar not found at ${opts.asarPath}`);
    }
    process.exit(1);
  }
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, skipped: true, asarPath: opts.asarPath }, null, 2));
  } else {
    console.log(`[verify-dsh-contracts] SKIP: DSH app.asar not found at ${opts.asarPath}`);
  }
  process.exit(0);
}

const asar = openAsarReader(opts.asarPath);
let results;
try {
  results = await runContracts(asar);
} finally {
  asar.close();
}

const passed = results.filter((r) => r.ok).length;
const total = results.length;
const ok = passed === total;

if (opts.json) {
  console.log(JSON.stringify({ ok, skipped: false, asarPath: opts.asarPath, passed, total, results }, null, 2));
} else {
  for (const r of results) {
    console.log(`[verify-dsh-contracts] ${r.ok ? "PASS" : "FAIL"} ${r.id} — ${r.title}`);
    for (const e of r.errors) {
      console.error(`  - ${e}`);
    }
  }
  console.log(`[verify-dsh-contracts] ${ok ? "PASS" : "FAIL"} ${passed}/${total} (${opts.asarPath})`);
}

process.exit(ok ? 0 : 1);
