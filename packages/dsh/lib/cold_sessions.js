/** lib/cold_sessions.js — ContextLedger v2.6 既有历史冷会话（D 类）发现与按需精选导入（纯 Node，零 Python）。
 *
 * 设计原则：
 *   1. 发现阶段零 LLM、零解压：仅扫描 ~/.dsh/sessions/<ws>/<sid>/session.v4.jsonl.zstd 文件头元信息 + 标题缓存，耗时 <5ms；
 *   2. 严格排除已入 SQLite 或正在活跃的会话，绝不自动批量烧 LLM Token；
 *   3. 仅在用户显式勾选或调用 ledger_ingest 时，只读流式解压单条会话，抽取真人消息 + 历次 compaction/summary，
 *      提炼高价值 constraint/decision 导入 SQLite（支持 scope='project' 跨会话共享，绝不修改原始会话文件）。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { resolveDshHome } from "../core/paths.js";
import { isRealUserEvent, isCheckpointEvent, isInternalSystemSession, SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG } from "./compact.js";
import { distillWithLlm } from "./llm_distill.js";
import { looksLikeHardConstraint, memorySimilarity } from "./store.js";
import { listColdSessionsNative, readSessionEventsNative } from "./dsh_session_context.js";

function findZstdBin() {
  for (const cand of ["/opt/homebrew/bin/zstd", "/usr/local/bin/zstd", "/usr/bin/zstd", "zstd"]) {
    if (cand === "zstd") return cand;
    try { if (fs.existsSync(cand)) return cand; } catch { /* ignore */ }
  }
  return "zstd";
}

export function defaultSessionsRoot() {
  if (process.env.RESIDO_SESSIONS_ROOT || process.env.CL_SESSIONS_ROOT) {
    return process.env.RESIDO_SESSIONS_ROOT || process.env.CL_SESSIONS_ROOT;
  }
  return path.join(resolveDshHome(), "sessions");
}

function eventPlainText(ev) {
  if (!ev || !ev.data) return "";
  const d = ev.data;
  const c = d.content ?? (d.message && d.message.content) ?? d.text ?? "";
  if (typeof c === "string") return c.trim();
  if (Array.isArray(c)) {
    return c.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("\n").trim();
  }
  return "";
}

/** 零 LLM / 零解压发现磁盘上尚未被 ContextLedger 接管的历史冷会话（按修改时间倒序）。 */
export function discoverColdSessions(opts = {}) {
  const {
    sessionsRoot = defaultSessionsRoot(),
    store = null,
    liveSessionIds = [],
    knownSessionIds = null,
    readSessionTitle = () => "",
    limit = 20,
  } = opts || {};

  if (!sessionsRoot || !fs.existsSync(sessionsRoot)) return [];
  const knownIds = new Set((Array.isArray(liveSessionIds) ? liveSessionIds : []).map(String));
  if (knownSessionIds) {
    for (const id of knownSessionIds) {
      if (id) knownIds.add(String(id));
    }
  } else if (store && typeof store.listSessionSummaries === "function") {
    try {
      for (const s of store.listSessionSummaries()) {
        if (s && s.sessionId) knownIds.add(String(s.sessionId));
      }
    } catch { /* ignore */ }
  }

  const found = [];
  let wsDirs = [];
  try { wsDirs = fs.readdirSync(sessionsRoot); } catch { return []; }
  for (const ws of wsDirs) {
    const wsPath = path.join(sessionsRoot, ws);
    let stWs;
    try { stWs = fs.statSync(wsPath); } catch { continue; }
    if (!stWs.isDirectory()) continue;
    let sessDirs = [];
    try { sessDirs = fs.readdirSync(wsPath); } catch { continue; }
    for (const sid of sessDirs) {
      if (!sid || knownIds.has(sid) || isInternalSystemSession(sid)) continue;
      const fp = path.join(wsPath, sid, "session.v4.jsonl.zstd");
      let st;
      try { st = fs.statSync(fp); } catch { continue; }
      if (!st.isFile() || st.size < 256) continue;
      found.push({
        sessionId: sid,
        workspaceDir: ws,
        filePath: fp,
        sizeKb: Math.max(1, Math.round(st.size / 1024)),
        mtimeMs: Math.round(st.mtimeMs),
        title: "",
      });
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const top = found.slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
  // 仅对排序截取后的最终展示项读取标题（消除 >512 会话下 0% 命中缓存颠簸）
  for (const item of top) {
    item.title = readSessionTitle(item.sessionId) || "";
  }
  return top;
}

/** 异步优先经官方 `ctx.sessionQuery` 发现冷会话（零扫盘/零解压），缺失时回退磁盘扫描。 */
export async function discoverColdSessionsAsync(opts = {}) {
  const { sessionQuery = null, knownSessionIds = [], limit = 20 } = opts || {};
  if (sessionQuery && typeof sessionQuery.listSessions === "function") {
    const native = await listColdSessionsNative({ sessionQuery, knownSessionIds, limit });
    if (Array.isArray(native)) return native;
  }
  return discoverColdSessions(opts);
}

/** 创建冷会话行级解析累加器（供同步、异步流式与 sessionQuery 事件数组读取共用，零重复代码）。 */
function createDigestAccumulator(maxEvents, initialCwd = null) {
  const eventMap = new Map();
  const keptSeqs = [];
  const priorSummaries = [];
  const userTexts = [];
  const assistantTexts = [];
  let totalEvents = 0;
  let realTurns = 0;
  let toolResults = 0;
  let sessionCwd = (typeof initialCwd === "string" && initialCwd.trim()) ? initialCwd.trim() : null;

  function pushEvent(ev) {
    if (!ev || typeof ev !== "object") return true;
    totalEvents += 1;
    if (totalEvents > maxEvents) return false;
    if (!sessionCwd) {
      const c = ev.cwd || (ev.header && ev.header.cwd) || (ev.data && ev.data.cwd);
      if (typeof c === "string" && c.trim()) sessionCwd = c.trim();
    }
    const seq = Number.isInteger(ev.seq) ? ev.seq : totalEvents;
    if (!ev.type) return true;

    if (ev.type === "compaction/summary") {
      const sb = ev.data && ev.data.summary;
      const txt = Array.isArray(sb)
        ? sb.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\n").trim()
        : String(sb || "").trim();
      if (txt.length >= 20) priorSummaries.push(txt.slice(0, 2000));
    } else if (isCheckpointEvent(ev)) {
      const txt = eventPlainText(ev);
      const i1 = txt.indexOf(SUMMARY_OPEN_TAG);
      const i2 = txt.lastIndexOf(SUMMARY_CLOSE_TAG);
      const body = (i1 >= 0 && i2 > i1) ? txt.slice(i1 + SUMMARY_OPEN_TAG.length, i2).trim() : txt;
      if (body.length >= 20) priorSummaries.push(body.slice(0, 2000));
    } else if (ev.type === "user/message" && isRealUserEvent(ev)) {
      realTurns += 1;
      const txt = eventPlainText(ev);
      if (txt) {
        eventMap.set(seq, ev);
        keptSeqs.push(seq);
        userTexts.push({ seq, text: txt });
      }
    } else if (ev.type === "assistant/message") {
      const txt = eventPlainText(ev);
      if (txt.length >= 24) {
        eventMap.set(seq, ev);
        keptSeqs.push(seq);
        assistantTexts.push({ seq, text: txt });
      }
    } else if (ev.type === "tool/result") {
      toolResults += 1;
    }
    return true;
  }

  function pushLine(line) {
    if (!line || !line.trim()) return true;
    let ev;
    try { ev = JSON.parse(line); } catch (_err) { void _err; return true; }
    return pushEvent(ev);
  }

  function finish() {
    return {
      ok: true,
      cwd: sessionCwd,
      totalEvents,
      realTurns,
      toolResults,
      keptSeqs,
      priorSummaries,
      userTexts,
      assistantTexts,
      eventAt: (s) => eventMap.get(s),
    };
  }

  return { pushEvent, pushLine, finish };
}

/** 从事件数组直接构建冷会话摘要（供 `ctx.sessionQuery.readSession()` 零 zstd 复用）。 */
export function buildDigestFromEvents(events, opts = {}) {
  const maxEvents = Math.max(100, Number(opts.maxEvents) || 40000);
  const acc = createDigestAccumulator(maxEvents, opts.cwd || null);
  for (const ev of (Array.isArray(events) ? events : [])) {
    if (!acc.pushEvent(ev)) break;
  }
  return acc.finish();
}

/** 异步流式只读读取单个冷会话：优先走 `ctx.sessionQuery`（零 zstd 子进程），缺失时回退文件流式解压。 */
export async function readColdSessionDigestAsync(filePath, opts = {}) {
  const maxEvents = Math.max(100, Number(opts.maxEvents) || 40000);
  const timeoutMs = Math.max(3000, Number(opts.timeoutMs) || 30000);
  if (opts && opts.sessionQuery && opts.sessionId) {
    const native = await readSessionEventsNative({
      sessionQuery: opts.sessionQuery,
      sessionId: opts.sessionId,
      maxEvents,
    });
    if (native && Array.isArray(native.events)) {
      return buildDigestFromEvents(native.events, { maxEvents, cwd: native.cwd || null });
    }
  }
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error("冷会话文件不存在: " + filePath);
  }
  const acc = createDigestAccumulator(maxEvents);
  const isZstd = String(filePath).endsWith(".zstd") || String(filePath).endsWith(".zst");
  if (!isZstd) {
    const stream = fs.createReadStream(filePath, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!acc.pushLine(line)) break;
      }
    } finally {
      rl.close();
      stream.destroy();
    }
    return acc.finish();
  }

  return new Promise((resolve, reject) => {
    const child = spawn(findZstdBin(), ["-dc", filePath], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let settled = false;
    let truncatedEarly = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      done(new Error("zstd 解压超时"));
    }, timeoutMs);
    timer.unref?.();

    child.stderr.on("data", (d) => { if (stderr.length < 512) stderr += String(d); });
    child.on("error", (e) => done(new Error("zstd 启动失败: " + String((e && e.message) || e).slice(0, 160))));

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (truncatedEarly) return;
      if (!acc.pushLine(line)) {
        truncatedEarly = true;
        rl.close();
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }
    });
    child.on("close", (code) => {
      rl.close();
      if (!truncatedEarly && code !== 0) {
        done(new Error("zstd 解压失败: " + stderr.slice(0, 160)));
        return;
      }
      done(null, acc.finish());
    });
  });
}

/** 同步版冷会话解析（保留供离线脚本/单测兼容；在线热路径请统一走 readColdSessionDigestAsync）。 */
export function readColdSessionDigest(filePath, opts = {}) {
  const maxEvents = Math.max(100, Number(opts.maxEvents) || 40000);
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error("冷会话文件不存在: " + filePath);
  }
  let raw = "";
  if (String(filePath).endsWith(".zstd") || String(filePath).endsWith(".zst")) {
    const r = spawnSync(findZstdBin(), ["-dc", filePath], {
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
      timeout: 30000,
    });
    if (r.status !== 0) {
      throw new Error("zstd 解压失败: " + String(r.stderr || r.error || "").slice(0, 160));
    }
    raw = r.stdout || "";
  } else {
    raw = fs.readFileSync(filePath, "utf8");
  }
  const acc = createDigestAccumulator(maxEvents);
  for (const line of raw.split("\n")) {
    if (!acc.pushLine(line)) break;
  }
  return acc.finish();
}

/** 零 LLM 兜底提炼器：当 ctx.llm 不可用或 dry-run 时，从历史真人消息与助手结论中规则抽取硬约束与关键决策。 */
function deterministicColdExtract(digest) {
  const constraints = [];
  const decisions = [];
  const seen = new Set();
  const push = (arr, text, seq) => {
    const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, 220);
    if (clean.length < 10) return;
    const k = clean.slice(0, 40).toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    arr.push({ text: clean, seqs: [seq], tags: ["历史冷会话"] });
  };
  for (const u of digest.userTexts) {
    for (const seg of u.text.split(/[。\n；;]+/)) {
      if (looksLikeHardConstraint(seg) && constraints.length < 6) {
        push(constraints, seg, u.seq);
      }
    }
  }
  for (const a of digest.assistantTexts.slice(-20)) {
    for (const seg of a.text.split(/[。\n；;]+/)) {
      if (/(决定|采用|方案|统一|架构|改用|替换|默认)/i.test(seg) && seg.trim().length >= 16 && decisions.length < 6) {
        push(decisions, seg, a.seq);
      }
    }
  }
  const goal = digest.userTexts[0] ? digest.userTexts[0].text.replace(/\s+/g, " ").trim().slice(0, 180) : "";
  return { goal, constraints, decisions, progress: [], open_issues: [], next_step: "" };
}

/** 对用户显式选定的单条历史冷会话执行只读提炼并按需导入 SQLite（dryRun=true 时零写入）。 */
export async function adoptColdSessionFile(opts) {
  const {
    filePath,
    sessionId,
    store,
    llm = null,
    bridgeDir,
    config = {},
    llmDistillFn = null,
    promoteProject = true,
    dryRun = false,
    maxEvents = 40000,
  } = opts || {};

  const t0 = Date.now();
  const sid = String(sessionId || (filePath ? path.basename(path.dirname(path.resolve(String(filePath)))) : ""));
  const digest = await readColdSessionDigestAsync(filePath, {
    maxEvents,
    sessionQuery: opts.sessionQuery || null,
    sessionId: sid || undefined,
  });
  if (!digest.keptSeqs.length && !digest.priorSummaries.length) {
    return { ok: false, sessionId: sid, reason: "empty-cold-session", totalEvents: digest.totalEvents, realTurns: digest.realTurns };
  }

  const shadow = {
    startSeq: digest.keptSeqs[0] ?? 0,
    endSeq: digest.keptSeqs[digest.keptSeqs.length - 1] ?? 0,
    shadowedSeqs: digest.keptSeqs,
    adoptCold: true,
  };

  let parsed = null;
  let mode = "rules";
  let modelMeta = null;
  const runLlm = llmDistillFn || distillWithLlm;
  if (!dryRun && (llmDistillFn || (llm && (typeof llm.stream === "function" || typeof llm.prepareCall === "function")))) {
    try {
      const dr = await runLlm({
        llm,
        session: { id: sid, requestHeader: () => ({ config: {} }) },
        shadow,
        eventAt: digest.eventAt,
        ck: null,
        bridgeDir,
        config,
        existingMemories: [],
        lockedMemories: [],
        priorSummaries: digest.priorSummaries.slice(-3),
        timeoutMsOverride: 35000,
      });
      if (dr && dr.used && dr.parsed) {
        parsed = dr.parsed;
        mode = "llm";
        modelMeta = { provider: dr.provider || null, model: dr.model || null };
      }
    } catch { /* 回退规则抽取 */ }
  }
  if (!parsed) {
    parsed = deterministicColdExtract(digest);
    mode = "rules";
  }

  // 仅挑选高价值 constraint 与 decision（外加 goal），避免把过时冷会话的临时 progress 灌入当前项目记忆池
  const toImport = [];
  const pushList = (slot, list, seqList, tagList) => {
    (list || []).forEach((item, idx) => {
      const text = (typeof item === "string") ? item : (item && item.text);
      if (!text || !String(text).trim()) return;
      const seqs = (item && item.seqs) || (Array.isArray(seqList) && seqList[idx]) || [];
      const tags = (item && item.tags) || (Array.isArray(tagList) && tagList[idx]) || [];
      toImport.push({ slot, content: String(text).trim(), seqs, tags });
    });
  };
  const iseq = (parsed.itemSeqs && typeof parsed.itemSeqs === "object") ? parsed.itemSeqs : {};
  const itag = (parsed.itemTags && typeof parsed.itemTags === "object") ? parsed.itemTags : {};
  pushList("constraint", parsed.constraints, iseq.constraints, itag.constraints);
  pushList("decision", parsed.decisions, iseq.decisions, itag.decisions);
  if (!promoteProject && parsed.goal) {
    toImport.push({ slot: "goal", content: parsed.goal, seqs: parsed.goal_seqs || [], tags: parsed.goal_tags || [] });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      sessionId: sid,
      mode,
      totalEvents: digest.totalEvents,
      realTurns: digest.realTurns,
      toolResults: digest.toolResults,
      priorSummaries: digest.priorSummaries.length,
      candidates: toImport,
      durationMs: Date.now() - t0,
    };
  }

  if (!store) throw new Error("store 不可用");
  const targetScope = promoteProject ? "project" : "session";
  const targetProjectKey = opts.projectKey || digest.cwd || null;
  const existingPool = store.listMemories({
    sessionId: promoteProject ? undefined : sid,
    projectKey: targetProjectKey || undefined,
    scope: promoteProject ? "project" : undefined,
    status: "active",
    limit: 200,
  });

  const imported = [];
  let skippedDup = 0;
  for (const item of toImport) {
    if (existingPool.some((ex) => ex.slot === item.slot && memorySimilarity(ex.content, item.content).nearDup)) {
      skippedDup += 1;
      continue;
    }
    let created = store.createMemory({
      sessionId: sid,
      scope: targetScope,
      projectKey: targetProjectKey,
      slot: item.slot,
      content: item.content,
      tags: [...(item.tags || []), "冷会话导入"],
      origin: "adopted",
      userLocked: false,
      sourceSeqs: item.seqs || [],
    });
    if (item.slot === "constraint" && looksLikeHardConstraint(item.content)) {
      created = store.updateMemory(created.id, { autoProtected: true, recordLog: false }) || created;
    }
    existingPool.push(created);
    imported.push(created);
  }

  const adoptId = "adopt-cold-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  store.recordCheckpoint({
    id: adoptId,
    sessionId: sid,
    triggerSource: "cold-adopt",
    triggerBasis: `cold:turns=${digest.realTurns},imported=${imported.length},scope=${targetScope}`,
    distillMode: "adopt-readonly",
    provider: (modelMeta && modelMeta.provider) || null,
    model: (modelMeta && modelMeta.model) || null,
    status: "adopted",
    shadowStartSeq: shadow.startSeq,
    shadowEndSeq: shadow.endSeq,
    shadowedCount: digest.keptSeqs.length,
    beforeTokens: 0,
    afterTokens: 0,
    durationMs: Date.now() - t0,
  });

  return {
    ok: true,
    dryRun: false,
    sessionId: sid,
    adoptId,
    mode,
    scope: targetScope,
    totalEvents: digest.totalEvents,
    realTurns: digest.realTurns,
    importedCount: imported.length,
    skippedDup,
    imported,
    durationMs: Date.now() - t0,
  };
}

export default {
  defaultSessionsRoot,
  discoverColdSessions,
  discoverColdSessionsAsync,
  buildDigestFromEvents,
  readColdSessionDigest,
  readColdSessionDigestAsync,
  adoptColdSessionFile,
};
