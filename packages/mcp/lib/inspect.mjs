/**
 * Zero-dependency diagnostic inspector (CLI + optional local 127.0.0.1 web viewer)
 * for @resido/mcp.
 *
 * Strictly read-only: never mutates SQLite memories or creates an empty DB if missing.
 * Always binds strictly to 127.0.0.1 when --web is enabled.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openStore, normalizeProjectKey, runStoreDoctor, formatDoctorTerminal } from "@resido/core/store";
import { detectLegacyConfigFiles, migrateLegacyConfigs, settingsFilePath } from "@resido/core/config";
import { MCP_VERSION } from "./handlers.mjs";
import { resolveMcpDbPath } from "./legacy_paths.mjs";

function openReadStore(dbPath) {
  const dataRoot = dbPath === ":memory:" ? os.tmpdir() : path.dirname(path.resolve(dbPath));
  return openStore(null, { dataRoot, dbPath, autoMigrate: false, readOnly: true });
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  return `${(Number(v) * 100).toFixed(1)}%`;
}

function fmtSignedPp(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const pp = Math.round(Number(v) * 100);
  return `${pp >= 0 ? "+" : ""}${pp}pp`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Collect a structured read-only diagnostic snapshot of a Resido SQLite database.
 */
export function collectInspectSnapshot(opts = {}) {
  const dbPath = resolveMcpDbPath({ dbPath: opts.dbPath, dataRoot: opts.dataRoot });
  const rawProject = opts.projectKey !== undefined
    ? opts.projectKey
    : (process.env.RESIDO_PROJECT || null);
  const projectKey = rawProject ? normalizeProjectKey(rawProject) : null;
  const sessionId = opts.sessionId ? String(opts.sessionId).trim() : "";
  const limit = Math.max(5, Math.min(200, Number(opts.limit) || 60));
  const configDir = dbPath && dbPath !== ":memory:" ? path.dirname(path.resolve(dbPath)) : null;
  const legacyConfigFiles = configDir ? detectLegacyConfigFiles(null, { dataRoot: configDir }) : [];

  if (dbPath !== ":memory:" && !fs.existsSync(dbPath)) {
    return {
      ok: true,
      exists: false,
      version: MCP_VERSION,
      dbPath,
      configDir,
      legacyConfigFiles,
      scope: { projectKey, sessionId: sessionId || null },
      message: `No Resido database found at ${dbPath}. Connect @resido/mcp or call resido_remember first.`,
    };
  }

  const store = openReadStore(dbPath);
  try {
    const dbStats = store.stats();
    const activeMemories = store.listMemories({
      ...(sessionId ? { sessionId } : {}),
      ...(projectKey ? { projectKey } : {}),
      includeShared: true,
      status: "active",
      limit,
    });
    const enrichedMemories = activeMemories.map((m) => {
      let supersededPreview = null;
      if (m.supersedesId) {
        const prev = store.getMemory(m.supersedesId);
        if (prev) supersededPreview = String(prev.content || "").slice(0, 120);
      }
      return {
        id: m.id,
        sessionId: m.sessionId,
        scope: m.scope,
        projectKey: m.projectKey,
        slot: m.slot,
        content: m.content,
        tags: m.tags || [],
        userLocked: !!m.userLocked,
        autoProtected: !!m.autoProtected,
        survivalCount: Number(m.survivalCount) || 1,
        supersedesId: m.supersedesId || null,
        supersededPreview,
        recallHits: Number(m.recallHits) || 0,
        recallCites: Number(m.recallCites) || 0,
        updatedAt: m.updatedAt,
      };
    });

    const enrichedById = new Map(enrichedMemories.map((m) => [m.id, m]));
    const invariants = store.listMemories({
      ...(sessionId ? { sessionId } : {}),
      ...(projectKey ? { projectKey } : {}),
      includeShared: true,
      status: "active",
      limit: Math.max(limit, 200),
    }).filter((m) => m.userLocked || m.autoProtected).map((m) => {
      const existing = enrichedById.get(m.id);
      if (existing) return existing;
      let supersededPreview = null;
      if (m.supersedesId) {
        const prev = store.getMemory(m.supersedesId);
        if (prev) supersededPreview = String(prev.content || "").slice(0, 120);
      }
      return {
        id: m.id,
        sessionId: m.sessionId,
        scope: m.scope,
        projectKey: m.projectKey,
        slot: m.slot,
        content: m.content,
        tags: m.tags || [],
        userLocked: !!m.userLocked,
        autoProtected: !!m.autoProtected,
        survivalCount: Number(m.survivalCount) || 1,
        supersedesId: m.supersedesId || null,
        supersededPreview,
        recallHits: Number(m.recallHits) || 0,
        recallCites: Number(m.recallCites) || 0,
        updatedAt: m.updatedAt,
      };
    });
    const conflicts = typeof store.listProjectConflicts === "function"
      ? store.listProjectConflicts({
          projectKey: projectKey || undefined,
          sessionId: sessionId || undefined,
          limit: 15,
        })
      : [];

    const analytics = typeof store.getCockpitAnalytics === "function"
      ? store.getCockpitAnalytics({
          range: "all",
          sessionId: sessionId || undefined,
          projectKey: projectKey || undefined,
        })
      : null;
    const ck = (analytics && analytics.checkpoints) || {};
    const rec = (analytics && analytics.recall && analytics.recall.funnel) || {};
    const checkpoints = store.listCheckpoints({
      ...(sessionId ? { sessionId } : {}),
      limit: 10,
    }).map((c) => ({
      id: c.id,
      sessionId: c.sessionId,
      triggerSource: c.triggerSource,
      distillMode: c.distillMode,
      status: c.status,
      beforeTokens: c.beforeTokens,
      afterTokens: c.afterTokens,
      savedTokens: Math.max(0, (Number(c.beforeTokens) || 0) - (Number(c.afterTokens) || 0)),
      snrBefore: c.snrBefore,
      snrAfter: c.snrAfter,
      reReadMisses: Number(c.reReadMisses) || 0,
      createdAt: c.createdAt,
    }));

    const sessions = ((analytics && analytics.bySession) || [])
      .slice()
      .sort((a, b) => (Number(b.lastActivityAt) || 0) - (Number(a.lastActivityAt) || 0))
      .slice(0, 12)
      .map((s) => ({
        sessionId: s.sessionId,
        activeMemories: Number(s.activeMemories) || 0,
        lockedMemories: Number(s.lockedMemories) || 0,
        appliedPages: Number(s.appliedPages) || 0,
        prunePasses: Number(s.prunePasses) || 0,
        totalSavedTokens: Number(s.totalSavedTokens) || 0,
        lastActivityAt: Number(s.lastActivityAt) || 0,
      }));

    return {
      ok: true,
      exists: true,
      version: MCP_VERSION,
      generatedAt: new Date().toISOString(),
      configDir,
      legacyConfigFiles,
      db: {
        dbPath: dbStats.dbPath,
        schemaVersion: dbStats.schemaVersion,
        dbBytes: dbStats.dbBytes,
        autoVacuum: dbStats.autoVacuum,
        freelistCount: dbStats.freelistCount,
        memoriesActive: dbStats.activeMemories,
        memoriesLocked: dbStats.lockedMemories,
        memoriesAutoProtected: dbStats.autoProtectedMemories,
        checkpoints: dbStats.checkpoints,
        recallEvents: dbStats.recallEvents,
      },
      scope: { projectKey, sessionId: sessionId || null },
      closedLoop: {
        appliedPages: Number(ck.appliedPages) || 0,
        prunePasses: Number(ck.prunePasses) || 0,
        savedPageTokens: Number(ck.savedPageTokens) || 0,
        savedPruneTokens: Number(ck.savedPruneTokens) || 0,
        snrBeforeAvg: analytics && analytics.snrBeforeStats ? analytics.snrBeforeStats.avg : null,
        snrAfterAvg: analytics && analytics.snrAfterStats ? analytics.snrAfterStats.avg : null,
        snrDeltaAvg: analytics && analytics.snrAfterStats ? analytics.snrAfterStats.avgDelta : null,
        reReadMisses: Number(ck.reReadMisses) || 0,
        reReadMissRate: ck.reReadMissRate ?? null,
        prunedItems: Number(ck.prunedItems) || 0,
      },
      recall: {
        checks: Number(rec.checks) || 0,
        injected: Number(rec.injected) || 0,
        cited: Number(rec.cited) || 0,
        citationRate: rec.citationRate ?? null,
        avgMs: Number(rec.avgMs) || 0,
        channels: Array.isArray(analytics && analytics.recall && analytics.recall.channels) ? analytics.recall.channels : [],
      },
      invariants,
      conflicts,
      hygieneSummary: typeof store.diagnoseMemoryHygiene === "function"
        ? store.diagnoseMemoryHygiene({ projectKey, summaryOnly: false, limit: 50 })
        : null,
      activeMemories: enrichedMemories,
      checkpoints,
      sessions,
    };
  } finally {
    try { store.close(); } catch { /* ignore */ }
  }
}

/**
 * Format an inspect snapshot as a concise, human-readable terminal report.
 */
export function formatInspectTerminal(snap) {
  const legacy = Array.isArray(snap && snap.legacyConfigFiles) ? snap.legacyConfigFiles : [];
  const legacyWarn = legacy.length > 0
    ? `⚠ Legacy Config Files (${legacy.length}): ${legacy.join(", ")} — run 'resido-mcp migrate-config --apply' to merge into settings.json & archive.\n`
    : "";
  if (!snap || !snap.exists) {
    return `[resido-mcp inspect] ${(snap && snap.message) || "Database not found."}\n${legacyWarn}`;
  }
  const { db, scope, closedLoop, recall, invariants, conflicts, activeMemories, checkpoints } = snap;
  const lines = [
    `=== Resido Inspect v${snap.version} (Schema v${db.schemaVersion}) ===`,
    `DB:    ${db.dbPath} (${fmtBytes(db.dbBytes)}, auto_vacuum=${db.autoVacuum}, freelist=${db.freelistCount})`,
    `Scope: project=${scope.projectKey || "all"} | session=${scope.sessionId || "all"}`,
    `Stats: active=${db.memoriesActive} (🔒locked=${db.memoriesLocked}, 🛡️auto=${db.memoriesAutoProtected}) | checkpoints=${db.checkpoints} | recalls=${db.recallEvents}`,
    `Loop:  pages=${closedLoop.appliedPages} (saved ${closedLoop.savedPageTokens} tok) | prunes=${closedLoop.prunePasses} (saved ${closedLoop.savedPruneTokens} tok) | avg ΔSNR=${fmtSignedPp(closedLoop.snrDeltaAvg)} | re-read misses=${closedLoop.reReadMisses}`,
    `Recall: checks=${recall.checks} | injected=${recall.injected} | cited=${recall.cited} (${fmtPct(recall.citationRate)}) | avg=${recall.avgMs}ms`,
  ];
  if (legacyWarn) {
    lines.push("");
    lines.push(legacyWarn.trimEnd());
  }

  lines.push("");
  if (conflicts.length > 0) {
    lines.push(`⚠ Potential Project Conflicts (${conflicts.length}) — nothing auto-overwritten; resolve via resido_evolve:`);
    for (const c of conflicts.slice(0, 5)) {
      lines.push(`  - [${c.reason}, conf=${c.confidence}] ${c.details}`);
      lines.push(`      older (${c.older.id}, ${c.older.scope}): ${c.older.content}`);
      lines.push(`      newer (${c.newer.id}, ${c.newer.scope}): ${c.newer.content}`);
    }
  } else {
    lines.push("✓ Potential Project Conflicts: 0");
  }

  lines.push("");
  lines.push(`Constitutional Invariants (${invariants.length}):`);
  if (!invariants.length) {
    lines.push("  (none)");
  } else {
    for (const m of invariants.slice(0, 12)) {
      const badge = m.userLocked ? "🔒" : "🛡️";
      lines.push(`  ${badge} [${m.slot}/${m.scope}] (${m.id}) ${m.content}`);
    }
  }

  lines.push("");
  lines.push(`Active Memories (${activeMemories.length} shown):`);
  if (!activeMemories.length) {
    lines.push("  (none)");
  } else {
    for (const m of activeMemories.slice(0, 15)) {
      const lineage = m.supersedesId ? ` ↳ supersedes ${m.supersedesId}` : "";
      lines.push(`  - [${m.slot}/${m.scope}] (${m.id}) ${m.content}${lineage}`);
    }
  }

  lines.push("");
  lines.push(`Recent Checkpoints (${checkpoints.length} shown):`);
  if (!checkpoints.length) {
    lines.push("  (none)");
  } else {
    for (const c of checkpoints.slice(0, 5)) {
      const snrTag = c.snrBefore != null
        ? ` snr=${fmtPct(c.snrBefore)}${c.snrAfter != null ? "→" + fmtPct(c.snrAfter) : ""}`
        : "";
      const rrTag = c.reReadMisses > 0 ? ` ⚠re-read=${c.reReadMisses}` : "";
      lines.push(`  - ${c.id} [${c.triggerSource}/${c.distillMode}] ${c.status} ${c.beforeTokens}→${c.afterTokens} tok${snrTag}${rrTag}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function renderInspectHtml(initialSnap) {
  const safeJson = JSON.stringify(initialSnap).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Resido Inspect — Local Memory &amp; Governance Viewer</title>
<style>
  :root {
    --bg: #0d1117; --card: #161b22; --line: #30363d; --ink: #e6edf3;
    --muted: #8b949e; --acc: #58a6ff; --ok: #3fb950; --warn: #d29922; --crit: #f85149;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f8fa; --card: #ffffff; --line: #d0d7de; --ink: #1f2328;
      --muted: #656d76; --acc: #0969da; --ok: #1a7f37; --warn: #9a6700; --crit: #cf222e;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--ink); }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 20px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 16px; border-bottom: 1px solid var(--line); padding-bottom: 12px; }
  h1 { margin: 0; font-size: 18px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .muted { color: var(--muted); }
  .btn { background: var(--card); color: var(--ink); border: 1px solid var(--line); border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 12.5px; }
  .btn:hover { border-color: var(--acc); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin-bottom: 16px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px; }
  .kpi-lbl { font-size: 12px; color: var(--muted); }
  .kpi-val { font-size: 22px; font-weight: 700; margin: 4px 0; }
  .section { margin-bottom: 16px; }
  .section h2 { margin: 0 0 10px; font-size: 14.5px; }
  .pill { display: inline-block; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--line); font-size: 11px; margin-right: 6px; }
  .pill.warn { color: var(--warn); border-color: var(--warn); }
  .pill.ok { color: var(--ok); border-color: var(--ok); }
  .pill.acc { color: var(--acc); border-color: var(--acc); }
  .item { padding: 9px 10px; border: 1px solid var(--line); border-radius: 8px; margin-bottom: 8px; }
  .item-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 4px; }
  .conflict { border-color: var(--warn); }
  .lineage-box { margin-top: 6px; padding: 8px; border-left: 2px solid var(--acc); background: rgba(88,166,255,0.06); font-size: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--line); }
  th { color: var(--muted); font-weight: 600; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Resido Inspect <span class="pill acc mono">read-only · 127.0.0.1</span></h1>
      <div id="meta" class="mono muted"></div>
    </div>
    <div>
      <button class="btn" id="refreshBtn">Refresh</button>
      <a class="btn" href="/api/inspect" target="_blank" style="text-decoration:none;">Raw JSON</a>
    </div>
  </header>
  <div id="app"></div>
</div>
<script>
let DATA = ${safeJson};
const esc = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
const pct = (v) => (v == null || !isFinite(Number(v))) ? "—" : (Number(v)*100).toFixed(1) + "%";
const pp = (v) => (v == null || !isFinite(Number(v))) ? "—" : ((Number(v)>=0?"+":"") + Math.round(Number(v)*100) + "pp");

async function loadLineage(id, el) {
  el.textContent = "Loading lineage…";
  try {
    const r = await fetch("/api/lineage?id=" + encodeURIComponent(id));
    const j = await r.json();
    if (!j.ok || !j.lineage || !j.lineage.chain) { el.textContent = "No lineage found."; return; }
    el.innerHTML = j.lineage.chain.map((m, i) =>
      "<div>" + (i + 1) + ". <span class='mono'>[" + esc(m.status) + " · " + esc(m.id) + "]</span> " + esc(m.content) + "</div>"
    ).join("");
  } catch (e) { el.textContent = "Failed: " + e.message; }
}

function render(d) {
  const meta = document.getElementById("meta");
  const app = document.getElementById("app");
  const legacyList = Array.isArray(d && d.legacyConfigFiles) ? d.legacyConfigFiles : [];
  const legacyHtml = legacyList.length > 0
    ? "<div class='card section conflict'><h2>⚠ Legacy Config Files (" + legacyList.length + ")</h2>" +
      "<div class='mono'>" + esc(legacyList.join(", ")) + "</div>" +
      "<div class='muted' style='margin-top:4px'>Run <code>resido-mcp migrate-config --apply</code> to merge into settings.json and archive to .legacy-config-backup/.</div></div>"
    : "";
  if (!d || !d.exists) {
    meta.textContent = (d && d.dbPath) || "";
    app.innerHTML = legacyHtml + "<div class='card'>" + esc((d && d.message) || "Database not found.") + "</div>";
    return;
  }
  meta.textContent = "v" + d.version + " · Schema v" + d.db.schemaVersion + " · " + d.db.dbPath + " (" + (d.db.dbBytes/1024).toFixed(1) + " KB)";
  const cl = d.closedLoop || {};
  const rec = d.recall || {};
  const conflictsHtml = (d.conflicts || []).length
    ? d.conflicts.map(c =>
        "<div class='item conflict'>" +
        "<div class='item-top'><span class='pill warn'>" + esc(c.reason) + "</span><span class='mono muted'>conf=" + esc(c.confidence) + " · " + esc(c.details) + "</span></div>" +
        "<div class='mono'>older (" + esc(c.older.id) + "): " + esc(c.older.content) + "</div>" +
        "<div class='mono'>newer (" + esc(c.newer.id) + "): " + esc(c.newer.content) + "</div>" +
        "</div>"
      ).join("")
    : "<div class='muted'>No active cross-session project conflicts detected.</div>";

  const memHtml = (d.activeMemories || []).length
    ? d.activeMemories.map(m => {
        const badge = m.userLocked ? "🔒 locked" : (m.autoProtected ? "🛡️ auto" : m.slot);
        const linBtn = m.supersedesId ? " <button class='btn mono' data-lin='" + esc(m.id) + "'>Lineage ↳</button>" : "";
        return "<div class='item'>" +
          "<div class='item-top'><span class='pill " + (m.userLocked ? "warn" : (m.autoProtected ? "ok" : "")) + "'>" + esc(badge) + "</span>" +
          "<span class='pill'>" + esc(m.slot) + "/" + esc(m.scope) + "</span>" +
          "<span class='mono muted'>" + esc(m.id) + "</span>" + linBtn + "</div>" +
          "<div>" + esc(m.content) + "</div>" +
          "<div class='lineage-box' id='lin-" + esc(m.id) + "' style='display:none'></div>" +
        "</div>";
      }).join("")
    : "<div class='muted'>No active memories in current scope.</div>";

  const ckRows = (d.checkpoints || []).map(c =>
    "<tr><td class='mono'>" + esc(c.id) + "</td><td>" + esc(c.triggerSource) + " / " + esc(c.distillMode) + "</td>" +
    "<td class='mono'>" + esc(c.beforeTokens) + " → " + esc(c.afterTokens) + "</td>" +
    "<td class='mono'>" + pct(c.snrBefore) + " → " + pct(c.snrAfter) + "</td>" +
    "<td class='mono'>" + (c.reReadMisses > 0 ? "<span class='pill warn'>" + c.reReadMisses + "</span>" : "0") + "</td></tr>"
  ).join("");

  app.innerHTML =
    legacyHtml +
    "<div class='grid'>" +
      "<div class='card'><div class='kpi-lbl'>Active Memories</div><div class='kpi-val'>" + esc(d.db.memoriesActive) + "</div><div class='mono muted'>🔒 " + esc(d.db.memoriesLocked) + " locked · 🛡️ " + esc(d.db.memoriesAutoProtected) + " auto</div></div>" +
      "<div class='card'><div class='kpi-lbl'>Paging &amp; Pruning Saved</div><div class='kpi-val'>" + esc(((cl.savedPageTokens||0)+(cl.savedPruneTokens||0)).toLocaleString()) + " tok</div><div class='mono muted'>pages=" + esc(cl.appliedPages) + " · prunes=" + esc(cl.prunePasses) + "</div></div>" +
      "<div class='card'><div class='kpi-lbl'>Closed-Loop Quality</div><div class='kpi-val'>" + pp(cl.snrDeltaAvg) + "</div><div class='mono muted'>ΔSNR · re-read misses=" + esc(cl.reReadMisses) + "</div></div>" +
      "<div class='card'><div class='kpi-lbl'>Push Recall</div><div class='kpi-val'>" + esc(rec.injected||0) + " / " + esc(rec.checks||0) + "</div><div class='mono muted'>cited=" + esc(rec.cited||0) + " (" + pct(rec.citationRate) + ") · " + esc(rec.avgMs||0) + "ms</div></div>" +
    "</div>" +
    "<div class='card section'><h2>⚠ Potential Cross-Session Project Conflicts (" + (d.conflicts||[]).length + ")</h2>" + conflictsHtml + "</div>" +
    "<div class='card section'><h2>Active Working Memories (" + (d.activeMemories||[]).length + ")</h2>" + memHtml + "</div>" +
    "<div class='card section'><h2>Recent Checkpoints (" + (d.checkpoints||[]).length + ")</h2>" +
      (ckRows ? "<table><thead><tr><th>ID</th><th>Trigger / Mode</th><th>Tokens</th><th>SNR</th><th>Re-read Miss</th></tr></thead><tbody>" + ckRows + "</tbody></table>" : "<div class='muted'>No checkpoints yet.</div>") +
    "</div>";

  for (const btn of app.querySelectorAll("[data-lin]")) {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-lin");
      const box = document.getElementById("lin-" + id);
      if (!box) return;
      box.style.display = box.style.display === "none" ? "block" : "none";
      if (box.style.display === "block" && !box.dataset.loaded) {
        box.dataset.loaded = "1";
        loadLineage(id, box);
      }
    });
  }
}

document.getElementById("refreshBtn").addEventListener("click", async () => {
  const r = await fetch("/api/inspect");
  DATA = await r.json();
  render(DATA);
});
render(DATA);
</script>
</body>
</html>`;
}

const LOCAL_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const SECURITY_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
});

function isMemoryInInspectScope(mem, projectKey, sessionId) {
  if (!mem) return false;
  if (mem.scope === "global") return true;
  if (mem.scope === "project") {
    if (projectKey) return !!(mem.projectKey && mem.projectKey === projectKey);
    return true;
  }
  if (mem.scope === "session") {
    return !sessionId || mem.sessionId === sessionId;
  }
  return true;
}

/**
 * Start a strictly local (127.0.0.1) read-only HTTP inspector server.
 */
export function startInspectWebServer(opts = {}) {
  const host = "127.0.0.1";
  const port = Number.isInteger(Number(opts.port)) && Number(opts.port) >= 0 ? Number(opts.port) : 0;
  const dbPath = resolveMcpDbPath({ dbPath: opts.dbPath, dataRoot: opts.dataRoot });
  const rawProject = opts.projectKey !== undefined ? opts.projectKey : (process.env.RESIDO_PROJECT || "");
  const scopeProjectKey = rawProject ? normalizeProjectKey(rawProject) : null;
  const scopeSessionId = String(opts.sessionId || process.env.RESIDO_SESSION || "").trim();

  const server = http.createServer((req, res) => {
    try {
      const hostHdr = String((req.headers && req.headers.host) || "").trim();
      if (!hostHdr || !LOCAL_HOST_RE.test(hostHdr)) {
        res.writeHead(403, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Forbidden host header (DNS rebinding protection)" }));
        return;
      }

      let reqUrl;
      try {
        reqUrl = new URL(req.url || "/", `http://${host}`);
      } catch {
        res.writeHead(400, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Malformed request URL" }));
        return;
      }

      if (req.method !== "GET") {
        res.writeHead(405, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Read-only inspector: GET only" }));
        return;
      }

      if (reqUrl.pathname === "/api/inspect") {
        const snap = collectInspectSnapshot({ ...opts, dbPath });
        res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(snap, null, 2));
        return;
      }

      if (reqUrl.pathname === "/api/lineage") {
        const memId = String(reqUrl.searchParams.get("id") || "").trim();
        if (!memId || (dbPath !== ":memory:" && !fs.existsSync(dbPath))) {
          res.writeHead(404, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Memory not found" }));
          return;
        }
        const store = openReadStore(dbPath);
        try {
          const lineage = store.getMemoryLineage(memId);
          if (!lineage || !isMemoryInInspectScope(lineage.current, scopeProjectKey, scopeSessionId)) {
            res.writeHead(404, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: "Not found" }));
            return;
          }
          const scopedLineage = {
            current: lineage.current,
            ancestors: (lineage.ancestors || []).filter((m) => isMemoryInInspectScope(m, scopeProjectKey, scopeSessionId)),
            descendants: (lineage.descendants || []).filter((m) => isMemoryInInspectScope(m, scopeProjectKey, scopeSessionId)),
            chain: (lineage.chain || []).filter((m) => isMemoryInInspectScope(m, scopeProjectKey, scopeSessionId)),
          };
          res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, lineage: scopedLineage }));
        } finally {
          try { store.close(); } catch { /* ignore */ }
        }
        return;
      }

      if (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html") {
        const snap = collectInspectSnapshot({ ...opts, dbPath });
        res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
        res.end(renderInspectHtml(snap));
        return;
      }

      res.writeHead(404, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } catch (err) {
      res.writeHead(503, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: String((err && err.message) || err) }));
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = (addr && typeof addr === "object") ? addr.port : port;
      resolve({
        server,
        host,
        port: boundPort,
        url: `http://${host}:${boundPort}/`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/**
 * Preview (--dry-run, default) or apply migration & archival of legacy flat policy files.
 */
export function runMigrateConfigCommand(opts = {}) {
  const dbPath = resolveMcpDbPath({ dbPath: opts.dbPath, dataRoot: opts.dataRoot });
  if (dbPath === ":memory:") {
    return { ok: false, error: "Cannot migrate configs for :memory: database" };
  }
  const dataRoot = path.dirname(path.resolve(dbPath));
  const found = detectLegacyConfigFiles(null, { dataRoot });
  if (!opts.apply) {
    return {
      ok: true,
      dryRun: true,
      applied: false,
      dbPath,
      dataRoot,
      settingsPath: settingsFilePath(null, { dataRoot }),
      legacyConfigFiles: found,
      migrated: [],
      archived: [],
    };
  }
  const res = migrateLegacyConfigs(null, { dataRoot, archive: true });
  return {
    ok: true,
    dryRun: false,
    applied: true,
    dbPath,
    dataRoot,
    settingsPath: res.settingsPath,
    legacyConfigFiles: detectLegacyConfigFiles(null, { dataRoot }),
    migrated: res.migrated,
    archived: res.archived,
  };
}

export function runHygieneCommand(opts = {}) {
  const dbPath = resolveMcpDbPath({ dbPath: opts.dbPath, dataRoot: opts.dataRoot });
  const rawProject = opts.projectKey !== undefined ? opts.projectKey : null;
  const projectKey = rawProject ? normalizeProjectKey(rawProject) : null;
  if (dbPath !== ":memory:" && !fs.existsSync(dbPath)) {
    return {
      ok: true,
      exists: false,
      dryRun: !opts.apply,
      applied: false,
      dbPath,
      totalIssues: 0,
      byCategory: { tombstone: 0, progressInConstraint: 0, singleSessionDirective: 0, ungroundedEventTime: 0, orphanProjectScope: 0 },
      findings: [],
      message: `No Resido database found at ${dbPath}.`,
    };
  }
  if (!opts.apply) {
    const ro = openReadStore(dbPath);
    try {
      const res = ro.diagnoseMemoryHygiene({ projectKey, limit: Number(opts.limit) || 100 });
      return { ...res, exists: true, applied: false, dbPath };
    } finally {
      try { ro.close(); } catch (_err) { void _err; }
    }
  }
  const dataRoot = dbPath === ":memory:" ? os.tmpdir() : path.dirname(path.resolve(dbPath));
  const rw = openStore(null, { dataRoot, dbPath, autoMigrate: false, readOnly: false });
  try {
    const res = rw.applyMemoryHygiene({ projectKey, apply: true, limit: Number(opts.limit) || 500 });
    return { ...res, exists: true, dbPath };
  } finally {
    try { rw.close(); } catch (_err) { void _err; }
  }
}

export function runDoctorCommand(opts = {}) {
  const dbPath = resolveMcpDbPath({ dbPath: opts.dbPath, dataRoot: opts.dataRoot });
  const rawProject = opts.projectKey !== undefined ? opts.projectKey : null;
  const projectKey = rawProject ? normalizeProjectKey(rawProject) : null;
  const dataRoot = dbPath === ":memory:" ? os.tmpdir() : path.dirname(path.resolve(dbPath));
  return runStoreDoctor({
    dbPath,
    dataRoot,
    projectKey,
    openStoreFn: (p, r) => openStore(null, { dataRoot: r, dbPath: p, autoMigrate: false, readOnly: true }),
  });
}

export { escapeHtml, formatDoctorTerminal };
