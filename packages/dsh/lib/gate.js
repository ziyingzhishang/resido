/** lib/gate.js — ContextLedger v2 每轮上下文守门（纯进程内 SQLite + mustkeep，零 Python 子进程，<2ms）。
 *
 * agent/pre-step 中间件（{global:true}）：每步对出站上下文跑六判据
 * （①宪法/受保护约束零丢失 ②预算带 ③焦点一致 ④无冗余失效 ⑤最近真人轮在场 ⑥未结事项零丢失），
 * verdict=optimal|suboptimal|timeout；G1 只读留痕，G2 在 act 模式下经安全护栏触发防失忆修复。
 */
import fs from "node:fs";
import path from "node:path";
import { estimateTokens, defaultSessionFile } from "./distill.js";
import { sessionGateCheck, gateState } from "../core/tools.js";
import { resolveDataRoot, auditLogPath } from "../core/paths.js";
import { atomicWriteFileSync, readConfigSection } from "@resido/core/config";
import { maybeRotateAuditLog } from "./distill_storage.js";
import { openStore } from "./store.js";
import { readMustKeep } from "./mustkeep.js";
import { isInternalSystemSession } from "./compact.js";
import { formatEventTextWithMedia } from "./media.js";
import { DEFAULT_WORKSET_MAX_TOKENS } from "./workset.js";
import { readTriggerConfig, DEFAULT_SNR_CONFIG } from "./snr.js";

// 守门预算高水位与 workset.js 单一真源（SSOT）对齐：Tier 1..7 软帽 + Tier 0/0.5 固定护栏余量
const WORKSET_GATE_HIGH_CAP = DEFAULT_WORKSET_MAX_TOKENS + 1500;
const GATE_FOCUS_EXIT_THRESHOLD = 0.45;
const FALLBACK_RULES = Object.freeze({
  low: DEFAULT_WORKSET_MAX_TOKENS,
  high: WORKSET_GATE_HIGH_CAP,
  keep: DEFAULT_SNR_CONFIG.keepRecentTurns,
  exit: GATE_FOCUS_EXIT_THRESHOLD,
});

/** 判据口径单一真源：预算带对齐 workset.js，近轮保护数实时读取 trigger.keepRecentTurns（fail-soft 回退默认 2 轮）。 */
function defaultRules(bridgeDir) {
  let keep = DEFAULT_SNR_CONFIG.keepRecentTurns;
  try {
    if (bridgeDir) {
      const tr = readTriggerConfig(bridgeDir, { defaultMode: "snr" });
      if (tr && Number.isFinite(Number(tr.keepRecentTurns))) keep = Math.max(1, Math.round(Number(tr.keepRecentTurns)));
    }
  } catch (_err) { /* 规则读取失败回退默认 */ void _err; }
  return {
    low: DEFAULT_WORKSET_MAX_TOKENS,
    high: WORKSET_GATE_HIGH_CAP,
    keep,
    exit: GATE_FOCUS_EXIT_THRESHOLD,
  };
}

function messagesText(msgs) {
  const parts = [];
  for (const m of msgs || []) {
    const c = m && (m.content !== undefined ? m.content : m.text);
    if (typeof c === "string") parts.push(c);
    else if (Array.isArray(c)) for (const b of c) parts.push((b && b.text) || "");
  }
  return parts.join("\n");
}

function messageTexts(msgs) {
  return (msgs || []).map((m) => messagesText([m]));
}

/** surface 节点文本（live 出站口径：链尾基座从 surface 投影出站；含图片时附紧凑占位符防止纯图消息判空）。 */
function nodeTextOf(e) {
  if (!e) return "";
  return formatEventTextWithMedia(e);
}
/** 宿主以 user 角色注入的文本（无 source.kind 的老会话/夹具 → 回退标记排除）。 */
const INJECTED_TEXT_MARKS = ["<system-reminder>", "<available_skills>", "[MNEMON]",
  "MNEMON RUNTIME MEMORY SNAPSHOT", "Time sampled while preparing turn"];

function sourceKindOf(e) { return String(((e && e.data && e.data.source) || {}).kind || ""); }

/** WI-191 判据④口径：这一段是否「宿主每轮重注入的系统文本」。
 * runtime-context / skill-catalog / time-context / dsh-mnemon / compact-checkpoint …
 * 按设计就是同一段文字反复注入（内容几乎逐字相同），拿它们做两两余弦必然 ≥0.9
 * → 判据④在真机恒假（实测 turn23 step1~13 连续 duplicate:9~10）。这不是冗余失效，
 * 是宿主的传输语义；冗余失效要判的是「台账把重复内容当有效内容注入」的浪费。
 * 有 source.kind 用 kind 正判；老会话无 source → 回退文本标记（与 isRealUser 同口径）。 */
function isHostInjected(text, kind) {
  if (kind) return kind !== "user";
  return INJECTED_TEXT_MARKS.some((m) => String(text || "").includes(m));
}

/** 真人用户输入判定（WI-189 根因修复）：`data.source.kind === "user"` 是唯一正判据。
 * 宿主注入的 user 角色消息（skill-catalog / runtime-context / time-context /
 * dsh-mnemon / model-selection / tool-jobs / repeat-tool-reminder / compact-checkpoint）
 * 一律不算真人输入——旧口径只排除 compact-checkpoint，导致判据③拿技能目录当 cue、
 * 判据⑤用注入条数凑数。旧会话无 source 时回退文本标记排除。 */
function isRealUser(e) {
  if (!e || e.type !== "user/message") return false;
  const kind = sourceKindOf(e);
  if (kind) return kind === "user";
  const t = nodeTextOf(e);
  return !!t && !INJECTED_TEXT_MARKS.some((m) => t.includes(m));
}

/** 反向查找最新工作集节点：优先真实 compact-checkpoint 事件（防普通对话提及关键字误命中），
 *  无显式 checkpoint 时再按文本标记反向回退。返回索引（未命中=-1）。 */
function findLatestWorksetIndex(texts, evs) {
  if (Array.isArray(evs)) {
    for (let i = evs.length - 1; i >= 0; i--) {
      if (sourceKindOf(evs[i]) === "compact-checkpoint") return i;
    }
  }
  for (let i = texts.length - 1; i >= 0; i--) {
    const t = String(texts[i] || "");
    if (t.includes("〔Resido 换页") || t.includes("〔ContextLedger 换页") || t.includes("<compacted-summary>") || t.includes("〔约束块〕")) {
      return i;
    }
  }
  return -1;
}

/** 出站口径基底（WI-150 修读数链路：live 出站=链尾 surface 投影；payload.messages(claimed)
 * 只是本步新输入）。读数优先 surface；surface 不可得（夹具/桩）回退 messages 并留痕；
 * 仍不可得=判据软跳过，绝不误报。 */
function contextBasis(payload, session, ck) {
  const msgs = (payload && payload.messages) || [];
  let surfaceTexts = null, surfaceSeqs = null, wsText = null, cueText = null, cueIdx = -1, realUserCount = null;
  let kinds = null, types = null, realUserIndices = null, ckTs = 0, ckSeq = null, wsIsCheckpoint = false, sinceCheckpointUsers = 0;
  try {
    const nodes = Array.from((session && session.surface && session.surface.nodes) || []);
    if (nodes.length) {
      const eventAt = (s) => { try { return session.eventAt(s); } catch { return undefined; } };
      const evs = nodes.map(eventAt);
      surfaceSeqs = nodes;
      surfaceTexts = evs.map(nodeTextOf);
      const ckIdx = findLatestWorksetIndex(surfaceTexts, evs);
      if (ckIdx >= 0) {
        wsText = surfaceTexts[ckIdx];
        ckSeq = nodes[ckIdx];
        const ckEv = evs[ckIdx];
        wsIsCheckpoint = sourceKindOf(ckEv) === "compact-checkpoint"
          || String(wsText).includes("<compacted-summary>")
          || String(wsText).includes("〔Resido 换页")
          || String(wsText).includes("〔ContextLedger 换页");
        const rawTime = ckEv && (ckEv.time ?? (ckEv.data && ckEv.data.time));
        if (Number.isFinite(Number(rawTime)) && Number(rawTime) > 0) {
          const n = Number(rawTime);
          ckTs = n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
        }
        sinceCheckpointUsers = evs.slice(ckIdx + 1).filter(isRealUser).length;
      } else {
        sinceCheckpointUsers = evs.filter(isRealUser).length;
      }
      kinds = evs.map(sourceKindOf);                       // WI-191：判据④要按节点身份排除重注入
      types = evs.map((e) => (e && e.type) || "");
      realUserIndices = [];
      evs.forEach((e, i) => { if (isRealUser(e)) realUserIndices.push(i); });
      realUserCount = realUserIndices.length;
      cueIdx = realUserIndices.length ? realUserIndices[realUserIndices.length - 1] : -1;
      cueText = cueIdx >= 0 ? surfaceTexts[cueIdx] : null;
    }
  } catch (_err) { /* surface 不可读 → messages 回退 */ void _err; }
  const fallback = surfaceTexts === null;
  const texts = fallback ? messageTexts(msgs) : surfaceTexts;
  if (fallback) {
    const ckIdx = findLatestWorksetIndex(texts, msgs.map((m) => ({ data: m })));
    if (ckIdx >= 0) {
      wsText = texts[ckIdx];
      wsIsCheckpoint = sourceKindOf({ data: msgs[ckIdx] }) === "compact-checkpoint"
        || String(wsText).includes("<compacted-summary>")
        || String(wsText).includes("〔Resido 换页")
        || String(wsText).includes("〔ContextLedger 换页");
    }
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && (m.role === "user" || m.type === "user/message")) {
        const k = sourceKindOf(m);
        if (k ? k === "user" : isRealUser({ type: "user/message", data: m })) { cueIdx = i; break; }
      }
    }
    cueText = cueIdx >= 0 ? texts[cueIdx] : null;
    realUserCount = msgs.filter((m) => (m.role === "user" || m.type === "user/message")
      && (sourceKindOf(m) ? sourceKindOf(m) === "user" : isRealUser({ type: "user/message", data: m }))).length;
  }
  if (!wsText && ck && ck.workingSet) wsText = ck.workingSet;   // 节点缺失→台账工作集（同一缓存源）
  // 零拷贝包含检测：优先命中 wsText（O(wsLen)），未命中再逐节点扫描，避免每步拼接 MB 级整串
  const containsText = (needle) => {
    const s = String(needle || "");
    if (!s) return true;
    if (wsText && wsText.includes(s)) return true;
    for (let i = texts.length - 1; i >= 0; i--) {
      if (texts[i] && texts[i].includes(s)) return true;
    }
    return false;
  };
  let _cachedOutText = null;
  const hasCtx = texts.some((t, i) => i !== cueIdx && t && t.trim().length > 0);
  return {
    basis: fallback ? "messages-fallback" : "surface",
    get outText() {
      if (_cachedOutText === null) _cachedOutText = texts.join("\n");
      return _cachedOutText;
    },
    containsText,
    texts,
    seqs: surfaceSeqs,
    kinds,                                                // surface 专有：逐节点 source.kind（回退=null）
    types,                                                // surface 专有：逐节点 ev.type（回退=null）
    realUserIndices,                                      // surface 专有：真实用户回合索引表（用于界定近轮保护区）
    wsText,
    wsIsCheckpoint,
    ckTs,
    ckSeq,
    sinceCheckpointUsers,
    cueIdx,
    hasCtx,
    cueText,
    realUserCount: realUserCount || 0,
  };
}

/** TF 向量（判据③④轻量相似度）：CJK 走 2-gram 切分、拉丁/数字整词；毫秒级。 */
function tf(text) {
  const m = new Map();
  const add = (w) => { if (w) m.set(w, (m.get(w) || 0) + 1); };
  for (const raw of String(text || "").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue;
    const runs = raw.match(/[\p{Script=Han}]+|[^\p{Script=Han}]+/gu) || [];
    for (const run of runs) {
      if (/[\p{Script=Han}]/u.test(run)) {
        if (run.length === 1) add(run);
        for (let i = 0; i + 1 < run.length; i++) add(run.slice(i, i + 2));
      } else if (run.length > 1) add(run);
    }
  }
  return m;
}
/** 有界采样 TF（P0-1 性能护栏）：单条超长 tool/result 截头 1600 + 尾 400 字符建词袋，彻底杜绝 50ms 超时。 */
function tfSampled(text, headCap = 1600, tailCap = 400) {
  const s = String(text || "");
  if (s.length <= headCap + tailCap) return tf(s);
  return tf(s.slice(0, headCap) + "\n" + s.slice(s.length - tailCap));
}
/** cue→工作集 覆盖度（判据③）：cue 的 2-gram 被工作集覆盖的比例。 */
function containment(cue, ctxTf) {
  if (!cue.size) return 0;
  let hit = 0, total = 0;
  for (const [k, v] of cue) { total += v; const w = ctxTf.get(k); if (w) hit += Math.min(v, w); }
  return total ? hit / total : 0;
}
/** 判据③专用：cue 词元在出站上下文里的覆盖度（P0-1 零拷贝 + 工作集优先快路径）。 */
function coverageByText(cueTf, ctxOrTexts, skipIdx = -1, cap = 200, wsText = "") {
  if (!cueTf.size) return 0;
  const all = [...cueTf.keys()];
  const grams = all.length <= cap ? all : all.filter((_, i) => i % Math.ceil(all.length / cap) === 0).slice(0, cap);
  let hit = 0;
  const ws = String(wsText || "");
  if (Array.isArray(ctxOrTexts)) {
    const arr = ctxOrTexts;
    for (const g of grams) {
      if (ws && ws.includes(g)) { hit += 1; continue; }
      for (let i = arr.length - 1; i >= 0; i--) {
        if (i === skipIdx) continue;
        const s = arr[i];
        if (!s) continue;
        // 对超大单条工具日志抽样首尾 6KB 检查，防止 200 词元 × MB 级全文线性扫穿 50ms 预算
        if (s.length > 12000) {
          if (s.slice(0, 6000).includes(g) || s.slice(s.length - 6000).includes(g)) { hit += 1; break; }
        } else if (s.includes(g)) {
          hit += 1;
          break;
        }
      }
    }
  } else {
    const s = String(ctxOrTexts || "");
    if (!s) return 0;
    for (const g of grams) if (s.includes(g)) hit += 1;
  }
  return grams.length ? hit / grams.length : 0;
}
/** 二值集合余弦（判据④）：带数学精确早退（minCos>0 时一旦 miss 超过上界立即返回 0，零近似、零漏报）。 */
function cosineSet(a, b, minCos = 0) {
  if (!a.size || !b.size) return 0;
  const [s, l] = a.size <= b.size ? [a, b] : [b, a];
  const denom = Math.sqrt(a.size * b.size);
  if (minCos > 0) {
    const need = Math.ceil(minCos * denom);
    if (s.size < need) return 0;
    const maxMiss = s.size - need;
    let hit = 0, miss = 0;
    const keys = (s instanceof Map) ? s.keys() : s;
    for (const k of keys) {
      if (l.has(k)) hit++;
      else if (++miss > maxMiss) return 0;
    }
    return hit / denom;
  }
  let hit = 0;
  const keys = (s instanceof Map) ? s.keys() : s;
  for (const k of keys) if (l.has(k)) hit++;
  return hit / denom;
}

/** 判据④：两段词元的**多重集交集**规模（tok 数）——"重复了多少内容"，与余弦的"比例"互补。
 * 余弦只说"很像"，重叠量才说"浪费了多少预算"：两段 100 字符的 stderr 噪声可以 cos=0.92
 * 但只重叠 ~40 tok（不值得报）；两段 3KB 的文件转储才真吃掉预算。 */
function overlapTokens(a, b) {
  let n = 0;
  const [s, l] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of s) { const w = l.get(k); if (w) n += Math.min(v, w); }
  return n;
}

export function createGate(opts) {
  const {
    bridgeDir,
    sessionGateFn = sessionGateCheck,
    gateStateFn = gateState,
    sessionFileFn = defaultSessionFile,
    rulesFn = null,
    now = () => Date.now(),
    auditFn = null,
    budgetMs = 50,
    optimalFlushMs = 60 * 1000,   // 60s（或满 20 次）按会话落盘，显著降低重启前窗口丢数
    optimalFlushCount = 20,
    statsWindow = 200,
    // ---- G2 执行臂：repairFn(payload, {triggerSource, triggerBasis, criteria, deadline, abortSignal}) ----
    repairFn = null,
    store = null,                 // v2 SQLite 存储实例（唯一生产存储，零 Python 子进程）
    mustKeepFn = null,            // 测试可注入替身（缺省走 lib/mustkeep.readMustKeep）
    resolveSessionCwd = null,     // 链式反查会话 cwd（供 mustkeep.js 严格隔离同/异项目未结项）
    rateMinMs = 5 * 60 * 1000,    // 速率限制：两次 gate 重排最小间隔（时间）
    rateMinSteps = 10,            // 速率限制：最小步数间隔（按会话独立计数）
    deltaMin = 0.05,              // delta 守卫：工作集变化 <5% 不动手（宪法/未结项丢失除外）
    actBudgetMs = 2000, log = () => {},           // 执行臂 2s 硬顶（超时放弃，fail-open）
  } = opts || {}; let _lastErrLogAt = 0;

  let _lazyStore = null;
  const getV2Store = () => {
    if (store) return store;
    if (!_lazyStore) _lazyStore = openStore(bridgeDir);
    return _lazyStore;
  };

  const tfCache = new Map();                  // P0-1 LRU：`${sid}:${seq}:${len}` → Map（同 seq 跨步零重复分词）
  const TF_CACHE_MAX = 256;
  const getCachedTf = (sid, seq, text) => {
    if (seq == null) return tfSampled(text);
    const k = `${sid}:${seq}:${text.length}`;
    const hit = tfCache.get(k);
    if (hit) {
      tfCache.delete(k);
      tfCache.set(k, hit);
      return hit;
    }
    const m = tfSampled(text);
    if (tfCache.size >= TF_CACHE_MAX) {
      const oldest = tfCache.keys().next().value;
      if (oldest !== undefined) tfCache.delete(oldest);
    }
    tfCache.set(k, m);
    return m;
  };
  let lastStatusWriteAt = 0;
  let lastStatusVerdict = null;
  let rulesCache = { v: null, ts: -Infinity };
  const stats = { checks: 0, optimal: 0, suboptimal: 0, timeouts: 0, sumMs: 0, samples: [] };
  const pendingOptimalBySid = new Map();      // sid → { count, sumMs, since, turn, step, criteria, readings }
  let lastGateCheck = null;
  let switchCache = { v: "act", ts: -Infinity };
  const invalidateCache = () => {
    switchCache = { v: "act", ts: -Infinity };
    rulesCache = { v: null, ts: -Infinity };
  };
  const lastActBySid = new Map();             // 按会话隔离的 G2 执行臂基线（防多会话互相限流/跨会话比 delta）
  let lastActGlobal = { at: 0, checks: 0, wsTok: null };   // 仅用于 getState() 向后兼容展示
  const getLastAct = (sid) => {
    const key = String(sid || "unknown");
    let rec = lastActBySid.get(key);
    if (!rec) {
      if (lastActBySid.size >= 512) {
        const oldest = lastActBySid.keys().next().value;
        if (oldest !== undefined) lastActBySid.delete(oldest);
      }
      rec = { at: 0, checks: 0, sessionChecks: 0, wsTok: null };
      lastActBySid.set(key, rec);
    }
    return rec;
  };

  let _auditWriteCount = 0;
  function audit(entry) {
    try {
      (auditFn || ((e) => {
        fs.appendFileSync(auditLogPath(bridgeDir), JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n");
        _auditWriteCount += 1;
        if (_auditWriteCount >= 50) { _auditWriteCount = 0; maybeRotateAuditLog(bridgeDir); }
      }))({ action: "gate-check", ...entry });
    } catch (e) { log("gate-audit-write-failed: " + String((e && e.message) || e).slice(0, 100)); }
  }

  function writeStatus(patch) {
    try {
      const p = path.join(resolveDataRoot(bridgeDir), "distill_status.json");
      let cur = {};
      try { cur = JSON.parse(fs.readFileSync(p, "utf8")); } catch (_err) { /* 首次 */ void _err; }
      atomicWriteFileSync(p, JSON.stringify({ ...cur, ...patch, updatedAt: new Date().toISOString() }, null, 1));
    } catch (e) { log("gate-status-write-failed: " + String((e && e.message) || e).slice(0, 100)); }
  }

  const GATE_LEGACY_SPECS = Object.freeze([{ file: "gate_switch", kind: "text" }]);

  /** 守门开关三档（经 @resido/core/config 读取 settings.json[gateMode]，兼容 gate_switch，较新 mtime 优先）：
   * off=全旁路零开销 / check=G1 只判定 / act=判定+执行臂（缺省 act，用户已批 G2）。 */
  function gateMode() {
    const t = now();
    if (t - switchCache.ts < 1000) return switchCache.v;
    let v = "act";
    try {
      const sec = readConfigSection(bridgeDir, "gateMode", GATE_LEGACY_SPECS);
      const raw = typeof sec.raw === "string" ? sec.raw.trim() : "";
      if (raw === "off" || raw === "check" || raw === "act") v = raw;
    } catch (_err) { /* 无文件=act（缺省） */ void _err; }
    switchCache = { v, ts: t };
    return v;
  }
  function gateEnabled() { return gateMode() !== "off"; }

  function rules() {
    if (rulesFn) {
      try { return rulesFn() || FALLBACK_RULES; } catch { return { ...FALLBACK_RULES }; }
    }
    const t = now();
    if (rulesCache.v && (t - rulesCache.ts) < 10000) return rulesCache.v;
    try {
      const v = defaultRules(bridgeDir) || FALLBACK_RULES;
      rulesCache = { v, ts: t };
      return v;
    } catch { return { ...FALLBACK_RULES }; }
  }

  /** 六判据检查（纯进程内 SQLite + mustKeep，零子进程，只读零写会话）。 */
  function runChecks(payload) {
    const t0 = now();
    const deadline = t0 + budgetMs;
    const session = payload && payload.agent && payload.agent.session;
    const sid = String((session && session.id) || "unknown");
    const criteria = { constitution: true, budget: true, focus: true, redundancy: true, recent: true, mustKeep: true };
    const reasons = [];
    const skips = [];
    let focusScore = null;
    let timedOut = false;

    let v2Store = null, v2Mk = null, v2Locked = [], v2LatestCk = null;
    const sessCwd = (session && session.header && session.header.cwd) || (session && session.cwd) || undefined;
    const parentSessionId = (session && session.header && (session.header.parentSession || session.header.parentSessionId)) || undefined;
    try {
      v2Store = getV2Store();
      v2Locked = typeof v2Store.getProtectedMemories === "function"
        ? v2Store.getProtectedMemories(sid, { projectKey: sessCwd })
        : v2Store.getLockedMemories(sid, { projectKey: sessCwd });
      v2LatestCk = v2Store.getLatestCheckpoint(sid, "applied");
    } catch (e) { log("gate-store-read-failed: " + String((e && e.message) || e).slice(0, 100)); }
    try {
      v2Mk = (mustKeepFn || readMustKeep)({ sessionId: sid, parentSessionId, cwd: sessCwd, store: v2Store, resolveSessionCwd });
    } catch { v2Mk = { status: "no-source", lines: [], markers: [], peerLines: [], header: "〔未结事项·必保留〕" }; }
    const rg = rules();
    const basis = contextBasis(payload, session, null);
    const readings = { wsTok: null, realUserCount: basis.realUserCount };

    // ①宪法/人工锁定+自动保护零丢失
    {
      const hardLocked = v2Locked.filter((m) => m && m.userLocked && m.content).map((m) => m.content);
      const hasCk = !!(v2LatestCk || basis.wsIsCheckpoint);
      const lastCkTs = Number(v2LatestCk && v2LatestCk.createdAt) || (basis.ckTs ? basis.ckTs * 1000 : 0);
      const officialCkOnly = !v2LatestCk && !!basis.wsIsCheckpoint;
      const autoProtStrict = [];
      const autoProtCrossPending = [];
      if (hasCk) {
        for (const m of v2Locked) {
          if (!m || m.userLocked || !m.autoProtected || !m.content) continue;
          const isCrossShared = (m.scope === "project" || m.scope === "global") && m.sessionId && m.sessionId !== sid;
          if (isCrossShared && (officialCkOnly || (lastCkTs > 0 && (Number(m.updatedAt) || 0) > lastCkTs))) {
            autoProtCrossPending.push(m.content);
          } else {
            autoProtStrict.push(m.content);
          }
        }
      }
      const checkTexts = [...hardLocked, ...autoProtStrict];
      if (!checkTexts.length && !autoProtCrossPending.length) {
        skips.push("constitution:no-locked");
      } else {
        readings.constitutionLocked = hardLocked.length;
        readings.constitutionAutoProtected = autoProtStrict.length + autoProtCrossPending.length;
        const missing = checkTexts.filter((t) => !basis.containsText(t));
        const missingCross = autoProtCrossPending.filter((t) => !basis.containsText(t));
        if (missing.length) {
          if (!hasCk) {
            skips.push("constitution:live-sync-pending");
          } else {
            criteria.constitution = false;
            reasons.push("constitution-missing:" + missing[0].slice(0, 40));
          }
        } else if (missingCross.length) {
          skips.push("constitution:cross-project-sync-pending");
        }
      }
    }
    if (now() > deadline) timedOut = true;

    // ⑥未结事项零丢失（直读 mustkeep.js，<1ms）
    if (!v2LatestCk && !basis.wsIsCheckpoint) {
      skips.push("mustkeep:no-checkpoint-yet");
    } else if (v2Mk && v2Mk.status === "ok") {
      const mk = Array.isArray(v2Mk.markers) ? v2Mk.markers : [];
      if (!mk.length) {
        skips.push("mustkeep:no-open-items");
      } else {
        const extractItemId = (marker) => {
          const m = String(marker || "").match(/^\[([A-Z]+-\d+)\|/i);
          return m && m[1] ? m[1] : "";
        };
        let inTurnOnlyCount = 0;
        const missing = [];
        for (const t of mk) {
          if (!t) continue;
          if (basis.containsText(t)) continue;
          const rawId = extractItemId(t);
          if (rawId && basis.containsText(rawId)) {
            inTurnOnlyCount += 1;
            continue;
          }
          missing.push(t);
        }
        const header = String(v2Mk.header || "〔未结事项·必保留〕");
        const hasHeader = basis.containsText(header);
        const allInTurnNew = inTurnOnlyCount === mk.length;
        const noHeader = !hasHeader && !allInTurnNew;
        readings.mustKeep = mk.length;
        readings.mustKeepMissing = missing.length;
        readings.mustKeepSection = hasHeader;
        if (inTurnOnlyCount > 0) readings.mustKeepInTurn = inTurnOnlyCount;
        if (missing.length || noHeader) {
          criteria.mustKeep = false;
          reasons.push("mustkeep-missing:"
            + (missing.length ? String(missing[0]) : "section:" + header).slice(0, 40));
        }
      }
    } else {
      skips.push("mustkeep:" + ((v2Mk && v2Mk.status) || "no-source"));
    }
    if (now() > deadline) timedOut = true;

    // ②预算带：读最新工作集 checkpoint.afterTokens（同口径严格为工作集自身 Token 数，未换页=软跳过）
    if (!timedOut) {
      const wsTok = (v2LatestCk && Number(v2LatestCk.afterTokens) > 0)
        ? Number(v2LatestCk.afterTokens)
        : (basis.wsIsCheckpoint && basis.wsText ? estimateTokens(basis.wsText) : null);
      if (wsTok === null) {
        skips.push("budget:no-checkpoint-yet");
      } else {
        // Tier 0（受保护记忆 + mustKeep）豁免工作集软帽；动态抬高 Gate 判据②硬上限避免 >4000 tok 触发无法收敛的蒸馏死循环
        const protectedParts = [];
        for (const m of v2Locked) { if (m && m.content) protectedParts.push(m.content); }
        if (v2Mk && Array.isArray(v2Mk.lines)) {
          for (const ln of v2Mk.lines) { if (ln) protectedParts.push(String(ln)); }
        }
        const protectedFloorTok = protectedParts.length ? estimateTokens(protectedParts.join("\n")) : 0;
        const highCap = Math.max(rg.high, WORKSET_GATE_HIGH_CAP, protectedFloorTok > 0 ? protectedFloorTok + 1500 : 0);
        readings.wsTok = wsTok;
        readings.effectiveLow = 100;
        if (protectedFloorTok > 0) readings.protectedFloorTok = protectedFloorTok;
        if (wsTok > highCap) { criteria.budget = false; reasons.push("budget-high:" + wsTok + ">" + highCap); }
        else if (wsTok < 100) { criteria.budget = false; reasons.push("budget-low:" + wsTok + "<100"); }
      }
    } else skips.push("budget:timeout");
    if (now() > deadline) timedOut = true;

    // ③焦点一致：短口语跳过；真实长提问 2-gram 覆盖度 ≥ min(rg.exit, 0.20)
    if (!timedOut) {
      const cueRaw = String(basis.cueText || "").trim();
      const cueTf = cueRaw ? tfSampled(cueRaw, 1200, 400) : new Map();
      if (!cueTf.size) {
        skips.push("focus:no-cue-tokens");
      } else if (cueRaw.length < 16 || cueTf.size < 8) {
        skips.push("focus:short-cue");
      } else if (!basis.hasCtx && !String(basis.wsText || "").trim()) {
        skips.push("focus:no-context");
      } else {
        focusScore = basis.hasCtx
          ? coverageByText(cueTf, basis.texts, basis.cueIdx, 200, basis.wsText || "")
          : coverageByText(cueTf, basis.wsText || "");
        readings.focusBasis = basis.hasCtx ? "context" : "workset";
        readings.cueTokens = cueTf.size;
        const effectiveExit = Math.min(rg.exit, 0.20);
        if (focusScore < effectiveExit) {
          criteria.focus = false;
          reasons.push("focus-mismatch:" + focusScore.toFixed(3) + "<" + effectiveExit);
        }
      }
    } else skips.push("focus:timeout");
    if (now() > deadline) timedOut = true;

    // ④无冗余失效（有界采样 + seq 级 LRU 缓存 + 长度剪枝；排除近轮保护区内重复 tool/result 重读防空转）
    if (!timedOut) {
      const win = Math.min(basis.texts.length, 30);
      const from = basis.texts.length - win;
      let protectedTailStart = Infinity;
      if (basis.basis === "surface" && Array.isArray(basis.realUserIndices)) {
        protectedTailStart = basis.realUserIndices.length <= rg.keep
          ? 0
          : basis.realUserIndices[basis.realUserIndices.length - rg.keep];
      }
      const items = [];
      for (let i = from; i < basis.texts.length; i++) {
        const t = String(basis.texts[i] || "");
        if (t.trim().length < 80) continue;
        const kind = basis.kinds ? basis.kinds[i] : "";
        if (isHostInjected(t, kind)) continue;
        const seq = basis.seqs ? basis.seqs[i] : null;
        const type = basis.types ? basis.types[i] : "";
        const m = getCachedTf(sid, seq, t);
        if (m.size) items.push({ idx: i - from, origIdx: i, seq, type, len: t.length, m });
      }
      outer: for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i], b = items[j];
          // 近轮保护区（keepRecentTurns）内同一工具/文件的二次读取属正常核验，且跨轮蒸馏物理不可折，不判冗余失效
          if (a.type === "tool/result" && b.type === "tool/result"
              && a.origIdx >= protectedTailStart && b.origIdx >= protectedTailStart) {
            continue;
          }
          if (Math.max(a.len, b.len) > Math.min(a.len, b.len) * 3) continue;
          if (cosineSet(a.m, b.m, 0.9) < 0.9) continue;
          const ov = overlapTokens(a.m, b.m);
          if (ov < 120) continue;
          criteria.redundancy = false;
          if (a.seq != null && b.seq != null) readings.duplicatePair = `${a.seq}:${b.seq}`;
          reasons.push("duplicate:" + a.idx + "~" + b.idx + "(ov=" + ov
            + ",len=" + a.len + "/" + b.len + ")");
          break outer;
        }
      }
    } else skips.push("redundancy:timeout");
    if (now() > deadline) timedOut = true;

    // ⑤最近 N 轮原文在场：基于活 surface + 会话日志尾部校验最新真人轮是否被误折走
    if (!timedOut) {
      readings.recentSince = basis.sinceCheckpointUsers;
      let droppedLatestUser = false;
      let sawRealUserInLog = false;
      if (basis.basis === "surface" && Array.isArray(basis.seqs) && basis.seqs.length > 0
          && session && typeof session.eventAt === "function" && Number.isInteger(session.seq) && session.seq > 0) {
        const surfaceSeqSet = new Set(basis.seqs);
        const scanFrom = session.seq - 1;
        const scanTo = Math.max(0, scanFrom - 60);
        for (let sq = scanFrom; sq >= scanTo; sq--) {
          let ev = null;
          try { ev = session.eventAt(sq); } catch { ev = null; }
          if (ev && isRealUser(ev)) {
            sawRealUserInLog = true;
            if (!surfaceSeqSet.has(sq)) droppedLatestUser = true;
            break;
          }
        }
        // 长子会话未在尾窗命中真人输入时，再抽查会话最前面 16 条事件区分「全自主子代理会话」与「早期真人输入被误清」
        if (!sawRealUserInLog && basis.realUserCount === 0 && scanTo > 0) {
          const headEnd = Math.min(scanTo - 1, 15);
          for (let sq = 0; sq <= headEnd; sq++) {
            let ev = null;
            try { ev = session.eventAt(sq); } catch { ev = null; }
            if (ev && isRealUser(ev)) {
              sawRealUserInLog = true;
              break;
            }
          }
        }
      }
      if (droppedLatestUser) {
        criteria.recent = false;
        reasons.push("recent-missing:latest-user-dropped");
      } else if (basis.basis === "surface" && basis.texts.length > 0 && !basis.wsIsCheckpoint && basis.realUserCount === 0) {
        if (sawRealUserInLog) {
          criteria.recent = false;
          reasons.push("recent-missing:0-real-users");
        } else {
          skips.push("recent:no-real-user-session");
        }
      } else if (basis.wsIsCheckpoint && basis.sinceCheckpointUsers === 0) {
        skips.push("recent:just-paged");
      } else if (!basis.wsIsCheckpoint && basis.realUserCount < rg.keep) {
        skips.push("recent:early-session");
      }
    } else skips.push("recent:timeout");

    const checkMs = Math.max(0, now() - t0);
    const verdict = timedOut ? "timeout"
      : (criteria.constitution && criteria.mustKeep && criteria.budget && criteria.focus
          && criteria.redundancy && criteria.recent
        ? "optimal" : "suboptimal");
    return { sid, turn: (payload && payload.turn) ?? null, step: (payload && payload.step) ?? null,
             verdict, reasons, skips, criteria, checkMs, focusScore,
             basis: basis.basis, readings, cacheCold: false };
  }

  function flushOptimalBucket(sid, b) {
    if (!b || !b.count) return 0;
    const cnt = b.count;
    const avg = Math.round((b.sumMs / cnt) * 100) / 100;
    const winSec = Math.max(0, Math.round((now() - (b.since || now())) / 1000));
    audit({
      session: sid, aggregated: true, verdict: "optimal",
      count: cnt, windowSec: winSec, avgMs: avg,
      note: "optimal 按会话聚合落盘",
    });
    try {
      getV2Store().recordGateEvent({
        sessionId: sid, turn: b.turn ?? null, step: b.step ?? null, verdict: "optimal_agg",
        count: cnt, reasons: [], criteria: b.criteria || {}, readings: b.readings || {}, checkMs: avg,
        createdAt: b.lastAt || b.since || undefined,
      });
    } catch (e) { log("gate-optimal-flush-failed: " + String((e && e.message) || e).slice(0, 100)); }
    return cnt;
  }

  /** 将内存中所有待刷盘的 optimal 聚合桶同步写入 SQLite 与审计日志（供 DSH 重启/卸载零丢数）。 */
  function flush() {
    let total = 0;
    for (const [sid, b] of pendingOptimalBySid.entries()) {
      total += flushOptimalBucket(sid, b);
    }
    pendingOptimalBySid.clear();
    return total;
  }

  /** verdict 留痕：suboptimal/timeout 必记；optimal 按会话分桶聚合（满窗口或满条数自动落盘，卸载可 flush）。 */
  function record(r) {
    stats.checks += 1;
    getLastAct(r.sid).sessionChecks += 1;
    stats.sumMs += r.checkMs;
    stats.samples.push(r.checkMs);
    if (stats.samples.length > statsWindow) stats.samples.shift();
    if (r.verdict === "optimal") stats.optimal += 1;
    else if (r.verdict === "timeout") stats.timeouts += 1;
    else stats.suboptimal += 1;
    const sorted = [...stats.samples].sort((a, b) => a - b);
    const p95Ms = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
    const gateStats = {
      checks: stats.checks, optimal: stats.optimal, suboptimal: stats.suboptimal,
      timeouts: stats.timeouts,
      avgMs: Math.round((stats.sumMs / Math.max(1, stats.checks)) * 100) / 100,
      p95Ms,
    };
    lastGateCheck = {
      ts: new Date().toISOString(), session: r.sid, turn: r.turn, step: r.step,
      verdict: r.verdict, reasons: r.reasons, checkMs: r.checkMs,
      criteria: r.criteria, focusScore: r.focusScore,
      basis: r.basis, readings: r.readings,
      skips: r.skips, cacheCold: !!r.cacheCold,   // WI-190：跳读原因必须可审计（旧版此处全丢）
    };
    const tNow = now();
    const shouldWriteStatus = r.verdict !== "optimal" || lastStatusVerdict !== "optimal"
      || stats.checks === 1 || (tNow - lastStatusWriteAt) >= 2000;
    if (shouldWriteStatus) {
      writeStatus({ lastGateCheck, gateStats });
      lastStatusWriteAt = tNow;
      lastStatusVerdict = r.verdict;
    }
    if (r.verdict === "optimal") {
      const sidKey = String(r.sid || "unknown");
      let b = pendingOptimalBySid.get(sidKey);
      if (!b) {
        if (pendingOptimalBySid.size >= 256) {
          const oldestSid = pendingOptimalBySid.keys().next().value;
          if (oldestSid !== undefined) {
            flushOptimalBucket(oldestSid, pendingOptimalBySid.get(oldestSid));
            pendingOptimalBySid.delete(oldestSid);
          }
        }
        b = { count: 0, sumMs: 0, since: tNow, lastAt: tNow, turn: r.turn, step: r.step, criteria: r.criteria, readings: r.readings };
        pendingOptimalBySid.set(sidKey, b);
      }
      b.count += 1;
      b.sumMs += r.checkMs;
      b.lastAt = tNow;
      b.turn = r.turn;
      b.step = r.step;
      b.criteria = r.criteria;
      b.readings = r.readings;
      if ((tNow - b.since) >= optimalFlushMs || b.count >= optimalFlushCount) {
        flushOptimalBucket(sidKey, b);
        pendingOptimalBySid.delete(sidKey);
      }
    } else {
      audit({ session: r.sid, turn: r.turn, step: r.step, verdict: r.verdict,
              reasons: r.reasons, checkMs: r.checkMs, criteria: r.criteria,
              focusScore: r.focusScore, basis: r.basis, readings: r.readings,
              skips: r.skips, cacheCold: !!r.cacheCold });
      try {
        getV2Store().recordGateEvent({
          sessionId: r.sid, turn: r.turn, step: r.step, verdict: r.verdict,
          count: 1, reasons: r.reasons, criteria: r.criteria, readings: r.readings, checkMs: r.checkMs,
        });
      } catch (e) { log("gate-event-record-failed: " + String((e && e.message) || e).slice(0, 100)); }
    }
    return gateStats;
  }

  /** G2 执行臂：gate 判定有据 suboptimal（basis=surface）→ 换页重排。
   * 防 churn 三护栏：①速率限制（≥rateMinMs 且 ≥rateMinSteps 步，取严）
   * ②delta 守卫（工作集变化 <5% 跳过）③2s 硬顶超时放弃（fail-open）。
   * 全部跳过/失败留痕 gate-act-skip；写回只走 applyContextRefresh（流水线内快照+宪法硬排除）。 */
  async function attemptAct(payload, r) {
    const t0 = now();
    const sid = r.sid;
    const gateSkip = (reason, extra) => {
      audit({ action: "gate-act-skip", session: sid, verdict: r.verdict,
              reasons: r.reasons, reason, ...(extra || {}) });
      return { applied: false, reason };
    };
    if (!repairFn) return gateSkip("no-repair-fn");
    if (r.basis !== "surface") return gateSkip("basis-not-surface");  // 只动真判定
    // WI-190：判定不完整（台账冷缓存→①②⑤⑥ 至少一项没判）→ 不许换页重排。
    // 实测 542 次 no-foldable 空转皆源于此：判据没算全就动手，等于按噪声改上下文。
    if (r.cacheCold) return gateSkip("cache-cold");
    // 纯 budget-low 绝不触发换页：换页只能压缩不能扩容，纯低水位下换页只会把完整历史提前折成小摘要。
    const rs = Array.isArray(r.reasons) ? r.reasons : [];
    if (rs.length > 0 && rs.every((x) => String(x).startsWith("budget-low:"))) {
      return gateSkip("budget-low-no-compact");
    }
    // 软形态指标（纯 duplicate / 纯 focus-mismatch / 两者或 budget-low 组合）仅作可观测记录，绝不绕过 snr.js/KV-ROI 门控强行触发全量换页：
    //   - 重复工具输出与大体积噪声由 snr.js（duplicateNoiseTokens + 弹性窗 + KV-ROI）与 pruner.js 统一治理；
    //   - 话题切换引起的 focus-mismatch 无法靠压缩历史修复；
    //   - G2 执行臂专注硬语义/越界故障（constitution-missing / mustkeep-missing / recent-missing / budget-high）。
    const isObserveOnlySoft = rs.length > 0 && rs.every((x) => {
      const s = String(x);
      return s.startsWith("duplicate:") || s.startsWith("focus-mismatch:") || s.startsWith("budget-low:");
    });
    if (isObserveOnlySoft) {
      return gateSkip("observe-only-soft-criteria");
    }
    const lastAct = getLastAct(sid);
    if (t0 - lastAct.at < rateMinMs) return gateSkip("rate",
      { sinceActMs: t0 - lastAct.at, need: rateMinMs });
    if (lastAct.at && (lastAct.sessionChecks - lastAct.checks) < rateMinSteps) return gateSkip("rate",
      { sinceActSteps: lastAct.sessionChecks - lastAct.checks, need: rateMinSteps });
    const wsTok = r.readings && r.readings.wsTok;
    // WI-181 + Phase 1：未结事项或受保护宪法约束丢失均为语义级硬缺失，delta 守卫必须放行
    const criticalLost = !!(r.criteria && (r.criteria.mustKeep === false || r.criteria.constitution === false));
    // 未换页早期（尚无 checkpoint 且真实用户轮数 <= keepRecentTurns）物理无可折叠区间，跳过空转防写 skipped:no-foldable 垃圾行
    if (!criticalLost && wsTok == null && r.readings && Number(r.readings.realUserCount || 0) <= rules().keep) {
      return gateSkip("early-session-unfoldable");
    }
    if (!criticalLost && lastAct.wsTok && wsTok) {
      const delta = Math.abs(wsTok - lastAct.wsTok) / Math.max(1, lastAct.wsTok);
      if (delta < deltaMin) return gateSkip("delta", { delta, threshold: deltaMin });
    }
    const deadline = t0 + actBudgetMs;
    const ac = new AbortController();
    let res = null;
    let raceTimer = null;
    try {
      res = await Promise.race([
        Promise.resolve(repairFn(payload, {
          triggerSource: "gate",
          triggerBasis: (r.reasons || []).join("|") || "suboptimal",
          criteria: r.criteria || null,
          deadline,
          abortSignal: ac.signal,
        })),
        new Promise((resolve) => {
          raceTimer = setTimeout(() => {
            try { ac.abort(); } catch (_err) { /* abort 善后 */ void _err; }
            resolve({ applied: false, reason: "deadline" });
          }, actBudgetMs + 500);
          // 不 unref：await Promise.race 期间须保活事件循环（finally 负责早返时 clearTimeout 防泄漏）
        }),
      ]);
    } catch (e) {
      return gateSkip("act-error", { error: String((e && e.message) || e).slice(0, 120) });
    } finally {
      if (raceTimer !== null) clearTimeout(raceTimer);
    }
    if (res && res.applied) {
      lastAct.at = now();
      lastAct.checks = lastAct.sessionChecks;
      lastAct.wsTok = wsTok;
      lastActGlobal = { ...lastAct };
      return res;
    }
    const failReason = (res && res.reason) || "act-failed";
    return gateSkip(failReason);
  }

  /** pre-step 中间件：判定不动手（check 档）/判定+执行臂（act 档）；任何情况原样放行（fail-open）。 */
  async function middleware(payload, next) {
    try {
      const mode = gateMode();
      if (mode === "off") return next();                    // 全旁路=零开销
      const session = payload && payload.agent && payload.agent.session;
      const sid = String((session && session.id) || "");
      if (!sid || isInternalSystemSession(session)) return next();
      if (gateStateFn(bridgeDir) !== "on") return next();   // plugin_gate 闸
      const sp = sessionFileFn(sid);
      if (sp) {
        const g = sessionGateFn(bridgeDir, sp);
        if (!g || !g.allowed) return next();                // 白名单闸：外=零检查（与 distill/pruner 同口径：sp 不可达时不静默杀死守门）
      }
      const r = runChecks(payload);
      record(r);
      if (mode === "act" && r.verdict === "suboptimal") {
        await attemptAct(payload, r);                       // 2s 硬顶内完成或放弃
      }
    } catch (e) { if (now() - _lastErrLogAt >= 60000) { _lastErrLogAt = now(); log("gate-middleware-failed: " + String((e && e.message) || e).slice(0, 100)); } }
    return next();
  }

  return {
    middleware, runChecks, record, flush, gateEnabled, gateMode, invalidateCache, attemptAct,
    getState: () => ({ stats: { ...stats, samples: undefined }, lastGateCheck,
                       mode: gateMode(), lastAct: { ...lastActGlobal } }),
  };
}

export default createGate;
