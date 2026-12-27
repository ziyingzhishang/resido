/**
 * @resido/core/tools — Host-agnostic structured agent tool executors & output schemas.
 *
 * Pure business logic for the 7 Resido agent tools. Each executor returns canonical
 * structured fields alongside a backward-compatible `text` summary so platform adapters
 * (@resido/dsh PTC mode, @resido/claude, @resido/mcp) stay thin and consistent.
 * Zero host coupling, zero external runtime dependencies.
 */

export const CORE_TOOL_NAMES = Object.freeze([
  "resido_status",
  "resido_recall",
  "resido_live",
]);

export const ALL_TOOL_NAMES = Object.freeze([
  "resido_status",
  "resido_report",
  "resido_recall",
  "resido_live",
  "resido_ingest",
  "resido_workset",
  "resido_result",
]);

export const TOOL_OUTPUT_SCHEMAS = Object.freeze({
  resido_status: Object.freeze({
    type: "object",
    properties: {
      ok: { type: "boolean" },
      gate: { type: "string" },
      engine: { type: "string" },
      dbPath: { type: "string" },
      dbBytes: { type: "number" },
      activeMemories: { type: "number" },
      lockedMemories: { type: "number" },
      autoProtectedMemories: { type: "number" },
      checkpoints: { type: "number" },
      gateSummary: { type: "object" },
      mustKeepStatus: { type: "string" },
      mustKeepTotal: { type: "number" },
      text: { type: "string" },
    },
  }),
  resido_report: Object.freeze({
    type: "object",
    properties: {
      ok: { type: "boolean" },
      sessionId: { type: "string" },
      cwd: { oneOf: [{ type: "string" }, { type: "null" }] },
      engine: { type: "string" },
      workingSetTokens: { type: "number" },
      availableMemories: { type: "number" },
      ownMemories: { type: "number" },
      lockedCount: { type: "number" },
      autoProtectedCount: { type: "number" },
      bySlot: { type: "object" },
      checkpointsTotal: { type: "number" },
      appliedCheckpoints: { type: "number" },
      savedTokens: { type: "number" },
      savePct: { type: "number" },
      latestCheckpoint: { oneOf: [{ type: "object" }, { type: "null" }] },
      gateSummary: { type: "object" },
      recallSummary: { type: "object" },
      coldDigest: { oneOf: [{ type: "object" }, { type: "null" }] },
      text: { type: "string" },
    },
  }),
  resido_recall: Object.freeze({
    type: "object",
    properties: {
      ok: { type: "boolean" },
      sessionId: { type: "string" },
      cue: { type: "string" },
      count: { type: "number" },
      hits: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            slot: { type: "string" },
            scope: { type: "string" },
            content: { type: "string" },
            userLocked: { type: "boolean" },
            autoProtected: { type: "boolean" },
            sourceSeqs: { type: "array", items: { type: "number" } },
          },
        },
      },
      text: { type: "string" },
    },
  }),
  resido_live: Object.freeze({
    type: "object",
    properties: {
      ok: { type: "boolean" },
      sessionId: { type: "string" },
      tokens: { type: "number" },
      counts: { type: "object" },
      itemsCount: { type: "number" },
      text: { type: "string" },
    },
  }),
  resido_ingest: Object.freeze({
    type: "object",
    properties: {
      ok: { type: "boolean" },
      dryRun: { type: "boolean" },
      sessionId: { type: "string" },
      mode: { type: "string" },
      scope: { type: "string" },
      totalEvents: { type: "number" },
      realTurns: { type: "number" },
      toolResults: { type: "number" },
      priorSummaries: { type: "number" },
      candidates: { type: "array" },
      importedCount: { type: "number" },
      skippedDup: { type: "number" },
      imported: { type: "array" },
      durationMs: { type: "number" },
      error: { oneOf: [{ type: "string" }, { type: "null" }] },
      text: { type: "string" },
    },
  }),
  resido_workset: Object.freeze({
    type: "object",
    properties: {
      ok: { type: "boolean" },
      sessionId: { type: "string" },
      cwd: { oneOf: [{ type: "string" }, { type: "null" }] },
      budget: { type: "number" },
      protectedCount: { type: "number" },
      recalledCount: { type: "number" },
      protectedItems: { type: "array" },
      recalledItems: { type: "array" },
      text: { type: "string" },
    },
  }),
  resido_result: Object.freeze({
    type: "object",
    properties: {
      ok: { type: "boolean" },
      id: { type: "string" },
      sessionId: { type: "string" },
      scope: { type: "string" },
      agent: { type: "string" },
      slot: { type: "string" },
      text: { type: "string" },
    },
  }),
});

function checkAborted(signal) {
  if (signal && signal.aborted) {
    return { ok: false, aborted: true, text: "已取消" };
  }
  return null;
}

function emptyMustKeep() {
  return { status: "no-source", total: 0, lines: [], markers: [], items: [] };
}

function emptyWorkingSet() {
  return { tokens: 0, counts: { total: 0, locked: 0 }, text: "" };
}

/** Execute `resido_status`. */
export function executeStatus({
  store,
  gateState = "on",
  readMustKeep = emptyMustKeep,
  signal = null,
} = {}) {
  const ab = checkAborted(signal);
  if (ab) return ab;
  const st = store.stats();
  const gs = store.getGateSummary();
  const mk = readMustKeep() || emptyMustKeep();
  const lines = [
    `[plugin_gate=${gateState}] [engine=v2-sqlite]`,
    `SQLite: ${st.dbPath} (${(st.dbBytes / 1024).toFixed(1)} KB)`,
    `活跃记忆: ${st.activeMemories} 条（人工锁定 ${st.lockedMemories} 条，自动保护 ${st.autoProtectedMemories} 条）`,
    `换页记录: ${st.checkpoints} 次 · 守门判定: ${gs.checks} 次（optimal=${gs.optimal}, suboptimal=${gs.suboptimal}, avg=${gs.avgMs}ms）`,
    `必保留源: ${mk.status}（未结 ${mk.total} 条）`,
  ];
  return {
    ok: true,
    gate: String(gateState),
    engine: "v2-sqlite",
    dbPath: st.dbPath,
    dbBytes: st.dbBytes,
    activeMemories: st.activeMemories,
    lockedMemories: st.lockedMemories,
    autoProtectedMemories: st.autoProtectedMemories,
    checkpoints: st.checkpoints,
    gateSummary: gs,
    mustKeepStatus: mk.status,
    mustKeepTotal: mk.total,
    text: lines.join("\n"),
  };
}

/** Execute `resido_report`. */
export async function executeReport({
  store,
  args = {},
  sessionId = "",
  cwd = null,
  readMustKeep = emptyMustKeep,
  renderWorkingSet = emptyWorkingSet,
  readColdDigest = null,
  signal = null,
} = {}) {
  const ab = checkAborted(signal);
  if (ab) return ab;
  const sid = String(sessionId || args.session || "").trim();
  const sessCwd = cwd || undefined;
  const mems = store.listMemories({ sessionId: sid, projectKey: sessCwd, status: "active", includeShared: true, limit: 200 });
  const ownMems = mems.filter((m) => m.sessionId === sid);
  const lockedCount = mems.filter((m) => m.userLocked).length;
  const autoProtectedCount = mems.filter((m) => !m.userLocked && m.autoProtected).length;
  const bySlot = {};
  for (const m of mems) bySlot[m.slot] = (bySlot[m.slot] || 0) + 1;
  const mk = readMustKeep({ sessionId: sid, cwd: sessCwd, store }) || emptyMustKeep();
  const ws = renderWorkingSet({ mustKeep: mk, memories: mems }) || emptyWorkingSet();
  const cks = store.listCheckpoints({ sessionId: sid, limit: 100 });
  const appliedCks = cks.filter((c) => c.status === "applied");
  const savedTokens = appliedCks.reduce((acc, c) => acc + Math.max(0, (c.beforeTokens || 0) - (c.afterTokens || 0)), 0);
  const beforeSum = appliedCks.reduce((acc, c) => acc + (c.beforeTokens || 0), 0);
  const savePctNum = beforeSum > 0 ? Number(((savedTokens / beforeSum) * 100).toFixed(1)) : 0;
  const gs = store.getGateSummary(sid);
  const rs = store.getRecallSummary(sid);
  const slotStr = Object.entries(bySlot).map(([k, v]) => `${k}=${v}`).join(", ") || "无";
  const lines = [
    `〔Resido 治理报告 · session=${sid || String(args.session || "")} · engine=v2-sqlite〕`,
    `工作集常驻：~${ws.tokens} tok（可用记忆 ${mems.length} 条，本会话 ${ownMems.length} 条；🔒锁定 ${lockedCount}，🛡️自动保护 ${autoProtectedCount}）`,
    `槽位分布：${slotStr}`,
    `换页统计：共 ${cks.length} 条记录（实际换页 ${appliedCks.length} 次，累计净省 ${savedTokens} tok / ${savePctNum.toFixed(1)}%）`,
  ];
  const latestCheckpoint = appliedCks[0] || null;
  if (latestCheckpoint) {
    lines.push(`最近换页：${latestCheckpoint.distillMode || "distill"} (${latestCheckpoint.beforeTokens || 0} → ${latestCheckpoint.afterTokens || 0} tok，触发：${latestCheckpoint.triggerSource || "-"})`);
  }
  lines.push(`守门判定：${gs.checks} 次（optimal=${gs.optimal}, suboptimal=${gs.suboptimal}, avg=${gs.avgMs}ms）`);
  lines.push(`自动召回：注入 ${rs.injectedCount || 0} 次，命中条目 ${rs.totalHits || 0} 条`);

  let coldDigest = null;
  if (!cks.length && typeof readColdDigest === "function") {
    const ab2 = checkAborted(signal);
    if (ab2) return ab2;
    const dg = await readColdDigest();
    if (dg && dg.ok) {
      coldDigest = {
        totalEvents: dg.totalEvents,
        realTurns: dg.realTurns,
        toolResults: dg.toolResults,
      };
      lines.push(`磁盘冷会话概况：${dg.totalEvents} 条事件 / ${dg.realTurns} 轮真人对话 / ${dg.toolResults} 条工具返回（尚未入库，可用 resido_ingest 导入）`);
    }
  }

  return {
    ok: true,
    sessionId: sid,
    cwd: sessCwd || null,
    engine: "v2-sqlite",
    workingSetTokens: ws.tokens,
    availableMemories: mems.length,
    ownMemories: ownMems.length,
    lockedCount,
    autoProtectedCount,
    bySlot,
    checkpointsTotal: cks.length,
    appliedCheckpoints: appliedCks.length,
    savedTokens,
    savePct: savePctNum,
    latestCheckpoint,
    gateSummary: gs,
    recallSummary: rs,
    coldDigest,
    text: lines.join("\n"),
  };
}

/** Execute `resido_recall`. */
export function executeRecall({
  store,
  args = {},
  sessionId = "",
  cwd = null,
  signal = null,
} = {}) {
  const ab = checkAborted(signal);
  if (ab) return ab;
  const sid = String(sessionId || "").trim();
  const cue = String(args.cue || "").trim();
  const sessCwd = cwd || undefined;
  const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
  const rawHits = store.searchMemories(cue, { sessionId: sid || undefined, projectKey: sessCwd, limit });
  const hits = rawHits.map((m) => ({
    id: String(m.id || ""),
    slot: String(m.slot || ""),
    scope: String(m.scope || ""),
    content: String(m.content || ""),
    userLocked: !!m.userLocked,
    autoProtected: !!m.autoProtected,
    sourceSeqs: Array.isArray(m.sourceSeqs) ? m.sourceSeqs.map(Number).filter(Number.isFinite) : [],
  }));
  if (!hits.length) {
    return {
      ok: true,
      sessionId: sid,
      cue,
      count: 0,
      hits: [],
      text: `（未在 v2 记忆库中命中「${cue}」）`,
    };
  }
  const lines = hits.map((m, i) =>
    `${i + 1}. [${m.slot}${m.userLocked ? "|🔒锁定" : ""}|${m.scope}] ${m.content}`
    + (m.sourceSeqs.length ? ` (seq:${m.sourceSeqs.slice(-4).join(",")})` : ""),
  );
  return {
    ok: true,
    sessionId: sid,
    cue,
    count: hits.length,
    hits,
    text: `〔Resido 召回 · 命中 ${hits.length} 条〕\n` + lines.join("\n"),
  };
}

/** Execute `resido_live`. */
export function executeLive({
  store,
  sessionId = "",
  cwd = null,
  readMustKeep = emptyMustKeep,
  renderWorkingSet = emptyWorkingSet,
  signal = null,
} = {}) {
  const ab = checkAborted(signal);
  if (ab) return ab;
  const sid = String(sessionId || "").trim()
    || String(((store.listSessionSummaries()[0] || {}).sessionId) || "");
  const sessCwd = cwd || undefined;
  const mems = store.listMemories({ sessionId: sid || undefined, projectKey: sessCwd, status: "active", includeShared: true, limit: 100 });
  const mk = readMustKeep(sid ? { sessionId: sid, cwd: sessCwd, store } : {}) || emptyMustKeep();
  const ws = renderWorkingSet({ mustKeep: mk, memories: mems }) || emptyWorkingSet();
  return {
    ok: true,
    sessionId: sid || "global",
    tokens: ws.tokens,
    counts: ws.counts || { total: mems.length, locked: 0 },
    itemsCount: mems.length,
    text: `〔Resido 活工作集 · session=${sid || "global"} · ~${ws.tokens} tok · ${ws.counts.total} 条记忆（锁定 ${ws.counts.locked}）〕\n\n`
      + (ws.text || "（当前会话尚无结构化记忆）"),
  };
}

/** Execute `resido_ingest`. */
export async function executeIngest({
  args = {},
  adoptColdSession,
  signal = null,
} = {}) {
  const ab = checkAborted(signal);
  if (ab) return ab;
  if (typeof adoptColdSession !== "function") {
    return { ok: false, dryRun: !args.apply, sessionId: "", mode: "", scope: "", totalEvents: 0, realTurns: 0, toolResults: 0, priorSummaries: 0, candidates: [], importedCount: 0, skippedDup: 0, imported: [], durationMs: 0, error: "adoptColdSession unavailable", text: "〔resido_ingest 失败〕adoptColdSession unavailable" };
  }
  const res = await adoptColdSession({
    promoteProject: !!args.promoteProject,
    dryRun: !args.apply,
    signal,
  });
  if (!res || !res.ok) {
    const errMsg = (res && res.error) || "未知错误";
    return {
      ok: false,
      dryRun: !args.apply,
      sessionId: String((res && res.sessionId) || ""),
      mode: "",
      scope: "",
      totalEvents: Number((res && res.totalEvents) || 0),
      realTurns: Number((res && res.realTurns) || 0),
      toolResults: 0,
      priorSummaries: 0,
      candidates: [],
      importedCount: 0,
      skippedDup: 0,
      imported: [],
      durationMs: Number((res && res.durationMs) || 0),
      error: errMsg,
      text: `〔resido_ingest 失败〕${errMsg}`,
    };
  }
  if (res.dryRun) {
    const cands = Array.isArray(res.candidates) ? res.candidates : [];
    const lines = [
      `〔Resido 冷会话预览 · dry-run · session=${res.sessionId} · mode=${res.mode}〕`,
      `扫描：${res.totalEvents} 条事件 / ${res.realTurns} 轮真人对话 / ${res.toolResults} 条工具返回 / ${res.priorSummaries} 份历史摘要（${res.durationMs}ms）`,
      `拟提取高价值记忆 ${cands.length} 条：`,
      ...cands.slice(0, 12).map((c, i) => `  ${i + 1}. [${c.slot}] ${c.content}`),
    ];
    return {
      ok: true,
      dryRun: true,
      sessionId: String(res.sessionId || ""),
      mode: String(res.mode || ""),
      scope: res.scope ? String(res.scope) : (args.promoteProject ? "project" : "session"),
      totalEvents: Number(res.totalEvents || 0),
      realTurns: Number(res.realTurns || 0),
      toolResults: Number(res.toolResults || 0),
      priorSummaries: Number(res.priorSummaries || 0),
      candidates: cands,
      importedCount: 0,
      skippedDup: 0,
      imported: [],
      durationMs: Number(res.durationMs || 0),
      error: null,
      text: lines.join("\n"),
    };
  }
  const imported = Array.isArray(res.imported) ? res.imported : [];
  const lines = [
    `〔Resido 冷会话导入完成 · session=${res.sessionId} · mode=${res.mode} · scope=${res.scope}〕`,
    `新导入 ${res.importedCount} 条，去重跳过 ${res.skippedDup} 条，耗时 ${res.durationMs}ms（原会话文件只读未改）`,
    ...imported.slice(0, 12).map((m, i) => `  ${i + 1}. [${m.slot}${m.autoProtected ? "|🛡️自动保护" : ""}] ${m.content}`),
  ];
  return {
    ok: true,
    dryRun: false,
    sessionId: String(res.sessionId || ""),
    mode: String(res.mode || ""),
    scope: String(res.scope || ""),
    totalEvents: Number(res.totalEvents || 0),
    realTurns: Number(res.realTurns || 0),
    toolResults: 0,
    priorSummaries: 0,
    candidates: [],
    importedCount: Number(res.importedCount || 0),
    skippedDup: Number(res.skippedDup || 0),
    imported,
    durationMs: Number(res.durationMs || 0),
    error: null,
    text: lines.join("\n"),
  };
}

/** Execute `resido_workset`. */
export function executeWorkset({
  store,
  args = {},
  sessionId = "",
  cwd = null,
  signal = null,
} = {}) {
  const ab = checkAborted(signal);
  if (ab) return ab;
  const budget = Math.max(100, Number(args.budget) || 300);
  const sid = String(sessionId || "").trim();
  const projKey = cwd || undefined;
  const protectedMems = typeof store.getProtectedMemories === "function"
    ? store.getProtectedMemories(sid || "", { projectKey: projKey })
    : store.listMemories({ sessionId: sid || undefined, projectKey: projKey, status: "active", lockedOnly: true, limit: 30 });
  const hits = store.searchMemories(String(args.task || ""), { sessionId: sid || undefined, projectKey: projKey, limit: 20 });
  const lockedIds = new Set(protectedMems.map((m) => m.id));
  const lines = [];
  const protectedItems = protectedMems.slice(0, 30);
  if (protectedItems.length) {
    lines.push("〔必须遵守的受保护约束〕");
    for (const m of protectedItems) {
      lines.push("  - " + (m.userLocked ? "[🔒] " : "[🛡️] ") + m.content);
    }
  }
  const recalledItems = [];
  const cueLines = [];
  let usedTok = 0;
  for (const h of hits) {
    if (lockedIds.has(h.id)) continue;
    const tok = Math.ceil(String(h.content || "").length / 2);
    if (usedTok + tok > budget && cueLines.length > 0) break;
    cueLines.push(`  - [${h.slot}] ${h.content}`);
    recalledItems.push(h);
    usedTok += tok;
  }
  if (cueLines.length) {
    lines.push("〔任务相关上下文召回〕", ...cueLines);
  }
  return {
    ok: true,
    sessionId: sid,
    cwd: projKey || null,
    budget,
    protectedCount: protectedItems.length,
    recalledCount: recalledItems.length,
    protectedItems,
    recalledItems,
    text: lines.join("\n") || "（暂无相关工作集记忆）",
  };
}

/** Execute `resido_result`. */
export function executeResult({
  store,
  args = {},
  sessionId = "",
  cwd = null,
  signal = null,
} = {}) {
  const ab = checkAborted(signal);
  if (ab) return ab;
  const agent = String(args.agent || "").trim() || "unattributed";
  const explicitSid = String(sessionId || "").trim();
  const topSess = explicitSid || ((store.listSessionSummaries()[0] || {}).sessionId) || "project";
  const projKey = cwd || undefined;
  const rec = store.createMemory({
    sessionId: topSess,
    scope: topSess === "project" ? "project" : "session",
    projectKey: projKey,
    slot: "progress",
    content: `[${agent}] ${String(args.result || "").trim()}`,
    origin: "subagent",
    userLocked: false,
  });
  return {
    ok: true,
    id: String(rec.id || ""),
    sessionId: String(rec.sessionId || ""),
    scope: String(rec.scope || ""),
    agent,
    slot: String(rec.slot || "progress"),
    text: `已回流子代理结论至 v2 记忆库（id=${rec.id}, session=${rec.sessionId}, agent=${agent}）`,
  };
}

export default {
  CORE_TOOL_NAMES,
  ALL_TOOL_NAMES,
  TOOL_OUTPUT_SCHEMAS,
  executeStatus,
  executeReport,
  executeRecall,
  executeLive,
  executeIngest,
  executeWorkset,
  executeResult,
};
