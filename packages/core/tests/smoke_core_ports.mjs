#!/usr/bin/env node
/**
 * smoke_core_ports.mjs — Wave 1 RTM (W1-01, W1-02) verification:
 *   1. @resido/core/ports contract: DEFAULT_HOST_CAPABILITIES, createHostAdapter, validateHostAdapter, noop ports.
 *   2. @resido/core/paths purity: no hardcoded DSH probing; registerDataRootProbe + disposer work cleanly.
 *   3. @resido/core/compact purity: no hardcoded `mnemon-` match; registerInternalSessionMatcher + disposer work.
 *   4. @resido/core/mustkeep purity: returns `no-source` when no provider is registered.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_HOST_CAPABILITIES,
  createNoopTokenMeterPort,
  createNoopAuthoritySourcePort,
  validateHostAdapter,
  createHostAdapter,
} from "../src/ports.js";
import { defaultDataRoot, registerDataRootProbe, clearDataRootCache } from "../src/paths.js";
import { isInternalSystemSession, registerInternalSessionMatcher } from "../src/compact.js";
import { readMustKeep, readRecentSettledTasks, getDefaultMustKeepProvider, setDefaultMustKeepProvider } from "../src/mustkeep.js";

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log("  ✓", msg);
}

console.log("\n[1] @resido/core/ports contract");
{
  ok(DEFAULT_HOST_CAPABILITIES.surfaceReplace === false && DEFAULT_HOST_CAPABILITIES.intraTurnPrune === false,
    "DEFAULT_HOST_CAPABILITIES defaults all privileged flags to false");

  const noopTm = createNoopTokenMeterPort();
  ok(noopTm.measureSession({}) === null && noopTm.estimateEvent({}) === null && noopTm.resolveContextWindow({}) === null,
    "createNoopTokenMeterPort returns null for all hooks");

  const noopAuth = createNoopAuthoritySourcePort();
  const mkEmpty = noopAuth.readMustKeep({});
  ok(mkEmpty.status === "no-source" && Array.isArray(mkEmpty.lines) && mkEmpty.lines.length === 0,
    "createNoopAuthoritySourcePort returns canonical no-source envelope");

  const adapter = createHostAdapter({
    host: "claude-code",
    capabilities: { pushRecall: true, overflowRecovery: false },
  });
  ok(Object.isFrozen(adapter) && Object.isFrozen(adapter.capabilities),
    "createHostAdapter returns frozen adapter and frozen capabilities");
  ok(adapter.host === "claude-code" && adapter.capabilities.pushRecall === true && adapter.capabilities.surfaceReplace === false,
    "createHostAdapter merges partial capabilities with defaults");
  ok(adapter.tokenMeter.measureSession({}) === null && adapter.authoritySource.readMustKeep({}).status === "no-source",
    "createHostAdapter populates noop optional ports");
  ok(validateHostAdapter(adapter) === adapter, "validateHostAdapter accepts valid adapter");

  assert.throws(() => createHostAdapter({ host: "" }), TypeError, "empty host throws TypeError");
  assert.throws(() => createHostAdapter({ host: "x", capabilities: { pushRecall: "yes" } }), TypeError, "non-boolean capability throws");
  assert.throws(() => createHostAdapter({ host: "x", tokenMeter: { measureSession: () => null } }), TypeError, "incomplete tokenMeter throws");
  ok(true, "validateHostAdapter rejects malformed host, capabilities, and partial ports");
}

console.log("\n[2] @resido/core/paths purity & probe registration");
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resido-core-ports-"));
  try {
    const fakeHome = path.join(tmp, "home");
    fs.mkdirSync(path.join(fakeHome, ".dsh", "resido", "data"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".dsh", "resido", "data", "resido.db"), "");
    ok(defaultDataRoot(fakeHome) === path.join(fakeHome, ".resido", "data"),
      "core defaultDataRoot ignores ~/.dsh without a registered probe");

    const dispose = registerDataRootProbe((home) => ({
      cacheKey: `probe:${home}`,
      dbFiles: [{ dir: path.join(home, ".custom-host", "data"), dbFile: "resido.db" }],
      dirs: [path.join(home, ".custom-host", "data")],
      fallbackDir: fs.existsSync(path.join(home, ".custom-host")) ? path.join(home, ".custom-host", "data") : null,
    }));
    try {
      const h2 = path.join(tmp, "h2");
      fs.mkdirSync(path.join(h2, ".custom-host", "data"), { recursive: true });
      fs.writeFileSync(path.join(h2, ".custom-host", "data", "resido.db"), "");
      ok(defaultDataRoot(h2) === path.join(h2, ".custom-host", "data"),
        "registered probe discovers host DB file cleanly");
    } finally {
      dispose();
      clearDataRootCache();
    }
    const h3 = path.join(tmp, "h3");
    fs.mkdirSync(path.join(h3, ".custom-host", "data"), { recursive: true });
    ok(defaultDataRoot(h3) === path.join(h3, ".resido", "data"),
      "disposed probe no longer influences defaultDataRoot");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("\n[3] @resido/core/compact purity & internal-session matcher");
{
  ok(isInternalSystemSession("system-gc-1") === true, "generic system- prefix stays matched in core");
  ok(isInternalSystemSession("mnemon-run-v1-abc") === false, "bare core does not hardcode DSH mnemon-run- prefix");
  const dispose = registerInternalSessionMatcher((s) => String(s || "").startsWith("vendor-bg-"));
  try {
    ok(isInternalSystemSession("vendor-bg-42") === true, "registered host matcher is honored");
  } finally {
    dispose();
  }
  ok(isInternalSystemSession("vendor-bg-42") === false, "disposed matcher stops matching immediately");
}

console.log("\n[4] @resido/core/mustkeep purity (no default DSH filesystem reader)");
{
  const prev = getDefaultMustKeepProvider();
  setDefaultMustKeepProvider(null);
  try {
    const mk = readMustKeep({ sessionId: "s-1" });
    ok(mk.status === "no-source" && mk.total === 0, "readMustKeep returns no-source without provider");
    const st = readRecentSettledTasks({ sessionId: "s-1" });
    ok(Array.isArray(st.lines) && st.lines.length === 0 && st.text === "",
      "readRecentSettledTasks returns empty without provider");
  } finally {
    setDefaultMustKeepProvider(prev);
  }
}

console.log(`\nsmoke_core_ports: ${passed} passed, 0 failed.`);
