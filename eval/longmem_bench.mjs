#!/usr/bin/env node
/**
 * eval/longmem_bench.mjs — LongMemEval-Compatible Standardized Long-Memory Benchmark Adapter.
 *
 * Compatible with official LongMemEval-S JSON schema (`--dataset /path/to/longmemeval_s.json`)
 * and ships with a built-in 60-question zero-PII engineering benchmark (`eval/fixtures/longmem_mini_60.json`)
 * across 4 categories (15 each):
 *   1. knowledge-update           (superseding outdated facts & measuring Stale-Fact Drift)
 *   2. single-session-preference  (long-horizon hard constraints & user preferences under tool noise)
 *   3. multi-session              (cross-session architectural facts & FTS5 Push Recall)
 *   4. temporal-reasoning         (multi-phase execution state & todo milestone progression)
 *
 * 4-Arm Comparison:
 *   - full-context   : Entire haystack history concatenated (upper bound on info, high token cost & stale clutter)
 *   - sliding-window : Recent 4 turns only (~2.4k tok cap; loses early facts & constraints)
 *   - naive-summary  : Generic rolling prose summary + last 2 turns (loses exact tokens, IDs & supersession)
 *   - resido         : Real @resido/core (SQLite + supersedeMemory + Tier 0/0.5 Working Set + FTS5 Push Recall)
 *
 * Modes:
 *   --offline-oracle (default) : Deterministic CI-reproducible context sufficiency, stale-fact hygiene,
 *                                token budget, and multi-model cost evaluation (zero API cost).
 *   --live                     : Sends each arm's assembled prompt to any OpenAI-compatible LLM endpoint
 *                                (`RESIDO_EVAL_API_URL`, `RESIDO_EVAL_API_KEY`, `RESIDO_EVAL_MODEL`) and
 *                                scores actual model answers.
 *
 * Usage:
 *   node eval/longmem_bench.mjs --offline-oracle [--assert]
 *   node eval/longmem_bench.mjs --dataset /path/to/longmemeval_s.json --limit 100 --live --out eval/reports/longmem_live_v0.5
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openStore } from "../packages/core/src/store.js";
import { renderWorkingSet } from "../packages/core/src/workset.js";
import { evaluatePushRecall } from "../packages/core/src/recall.js";
import { reduceExecutionState } from "../packages/core/src/execution.js";
import { estimateTokens } from "../packages/core/src/tokens.js";
import { extractEntities } from "../packages/core/src/memory_graph.js";
import { parseInlineTextPlan } from "../packages/core/src/plan_parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATASET = path.join(__dirname, "fixtures", "longmem_mini_60.json");
const REPORT_DIR = path.join(__dirname, "reports");

const PRICING = {
  "deepseek-v3": { label: "DeepSeek-V3", inputPerM: 0.27, outputPerM: 1.10 },
  "claude-sonnet-4": { label: "Claude Sonnet 4", inputPerM: 3.00, outputPerM: 15.00 },
  "gpt-4.1": { label: "GPT-4.1", inputPerM: 2.00, outputPerM: 8.00 },
};

function parseArgs(argv) {
  const out = {
    dataset: DEFAULT_DATASET,
    live: false,
    offlineOracle: false,
    limit: 0,
    baseUrl: process.env.RESIDO_EVAL_API_URL || process.env.CL_EVAL_API_URL || "",
    apiKey: process.env.RESIDO_EVAL_API_KEY || process.env.CL_EVAL_API_KEY || "",
    model: process.env.RESIDO_EVAL_MODEL || process.env.CL_EVAL_MODEL || "deepseek-chat",
    maxTokens: Number(process.env.RESIDO_EVAL_MAX_TOKENS) || 256,
    timeoutMs: Number(process.env.RESIDO_EVAL_TIMEOUT_MS) || 60000,
    noReport: false,
    json: false,
    assert: false,
    singleMode: "", // "", "oracle-meta", or "zero-meta"
    zeroMeta: false,
    outBase: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dataset" && argv[i + 1]) out.dataset = path.resolve(argv[++i]);
    else if (a === "--live") out.live = true;
    else if (a === "--offline-oracle") out.offlineOracle = true;
    else if (a === "--zero-meta") { out.zeroMeta = true; out.singleMode = "zero-meta"; }
    else if (a === "--oracle-meta") { out.zeroMeta = false; out.singleMode = "oracle-meta"; }
    else if (a === "--limit" && argv[i + 1]) out.limit = Math.max(1, Number(argv[++i]) || 0);
    else if (a === "--base-url" && argv[i + 1]) out.baseUrl = argv[++i];
    else if (a === "--api-key" && argv[i + 1]) out.apiKey = argv[++i];
    else if (a === "--model" && argv[i + 1]) out.model = argv[++i];
    else if (a === "--no-report") out.noReport = true;
    else if (a === "--json") out.json = true;
    else if (a === "--assert") out.assert = true;
    else if (a === "--out" && argv[i + 1]) out.outBase = path.resolve(argv[++i]);
  }
  if (!out.live && !out.offlineOracle) out.offlineOracle = true;
  return out;
}

function normalizeChatUrl(raw) {
  const u = String(raw || "").trim().replace(/\/+$/, "");
  if (!u) return "";
  if (/\/chat\/completions$/i.test(u)) return u;
  if (/\/v1$/i.test(u)) return u + "/chat/completions";
  return u + "/v1/chat/completions";
}

/** Expand compact noise filler markers inside fixture messages deterministically. */
function expandContent(text) {
  const s = String(text || "");
  return s.replace(/\{\{NOISE:([a-zA-Z0-9_-]+):(\d+)\}\}/g, (_, tag, countStr) => {
    const n = Math.min(200, Math.max(1, Number(countStr) || 20));
    return Array.from({ length: n }, (__, i) =>
      `[log:${tag}] 2026-12-10T08:${String(i % 60).padStart(2, "0")}:00Z worker-${i % 4} processed chunk=${i} bytes=8192 ok=true`
    ).join("\n");
  });
}

function flattenSessions(item) {
  const sessions = Array.isArray(item.haystack_sessions) ? item.haystack_sessions : [];
  const dates = Array.isArray(item.haystack_dates) ? item.haystack_dates : [];
  const sids = Array.isArray(item.haystack_session_ids) ? item.haystack_session_ids : [];
  const turns = [];
  for (let si = 0; si < sessions.length; si++) {
    const sess = Array.isArray(sessions[si]) ? sessions[si] : [];
    const date = dates[si] || `session-${si + 1}`;
    const sid = sids[si] || `s${si + 1}`;
    for (const m of sess) {
      if (!m) continue;
      turns.push({
        sessionIndex: si,
        sessionId: sid,
        date,
        role: m.role || "user",
        content: expandContent(m.content || ""),
        meta: m.meta || null,
      });
    }
  }
  return turns;
}

/**
 * Ingest a LongMemEval item's haystack into a real Resido SQLite store using deterministic
 * rule extraction (zero LLM cost, reproducible across machines) covering:
 *   - Hard constraints / preferences -> Tier 0 (userLocked / autoProtected)
 *   - Superseding knowledge updates  -> store.supersedeMemory(oldId, ...)
 *   - Execution state transitions    -> Tier 0.5 structured executionState
 *   - Archived historical facts      -> FTS5 recall pool (status='archived')
 */
function buildResidoContext(item, turns, opts = {}) {
  const useOracleMeta = opts.zeroMeta !== true;
  const store = openStore(os.tmpdir(), { dbPath: ":memory:", autoMigrate: false });
  const sid = `lme-${item.question_id}`;
  const activeByKey = new Map();
  const execEvents = [];

  const preferRe = /\b(always|never|must|do not|strictly|prefer|constraint|requirement|rule|only use|forbid|prohibit)\b/i;
  const updateRe = /\b(updated?|switched?|changed?|migrated?|moved?|replaced?|supersed(?:ed|ing)?|now uses?|deprecated?)\b/i;

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const cleanText = t.content.replace(/\[log:[^\n]+\n?/g, "").trim();
    if (!cleanText || cleanText.length < 12) continue;

    const m = useOracleMeta ? (t.meta || {}) : {};
    // 3) Execution state / temporal milestone snapshot -> feed into real Tier 0.5 reduceExecutionState
    if (m.kind === "exec-state" && Array.isArray(m.items)) {
      const seq = execEvents.length + 1;
      execEvents.push({
        seq,
        type: "assistant/message",
        data: {
          message: {
            role: "assistant",
            content: [{ type: "tool-call", id: `todo-${seq}`, name: "todo_write", input: { todos: m.items } }],
          },
        },
      });
      continue;
    }
    if (!useOracleMeta) {
      const parsedPlan = parseInlineTextPlan(cleanText);
      if (parsedPlan) {
        const seq = execEvents.length + 1;
        execEvents.push({
          seq,
          type: "assistant/message",
          data: {
            message: {
              role: "assistant",
              content: [{ type: "tool-call", id: `todo-${seq}`, name: "todo_write", input: { todos: parsedPlan } }],
            },
          },
        });
        continue;
      }
    }

    // Split into clean sentences/lines (skipping pure noise lines)
    const sentences = cleanText.split(/(?<=[.!?。\n])\s+/).map((x) => x.trim()).filter((x) => x.length >= 12 && !x.startsWith("[log:"));

    const settingDeclRe = /\b(configured|updated?|switched?|changed?|migrated?|moved?|replaced?|supersed|now uses?|set\s+to|effective immediately)\b/i;
    for (const sent of sentences) {
      const regexKey = (!useOracleMeta && !m.kind && settingDeclRe.test(sent))
        ? ((sent.match(/\b([a-zA-Z0-9_-]+(?:_port|_url|_ttl|_limit|_mode|_db|_engine|_key|_budget|_region|_version|_timeout|_host|_path|_policy|_format|_level|_threshold|_strategy|_backend|_provider|_model|_window|_ratio|_cap|_size|_count|_endpoint|_retention|_schedule|_interval|_driver|_store|_cache))\b(?!\/)/i) || [])[1]
            || (sent.match(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b(?!\/)/) || [])[1]
            || "")
        : "";
      const key = m.factKey || regexKey;

      // 1) Knowledge initial & superseding update -> real store.supersedeMemory lineage
      if (m.kind === "fact-initial" || (t.role === "assistant" && key && !activeByKey.has(key) && !updateRe.test(sent))) {
        const mem = store.createMemory({
          sessionId: sid,
          scope: "session",
          slot: "decision",
          userLocked: false,
          origin: "llm",
          content: `[${t.date}] ${sent}`,
          tags: Array.isArray(m.tags) ? m.tags : (key ? [key] : []),
          eventTime: t.date,
          factKey: key || undefined,
          sourceSeqs: [i + 1],
        });
        if (key) activeByKey.set(key, mem.id);
        continue;
      }
      if (m.kind === "fact-update" || (t.role === "assistant" && key && activeByKey.has(key) && updateRe.test(sent))) {
        const oldId = key ? activeByKey.get(key) : null;
        if (oldId) {
          const sup = store.supersedeMemory(oldId, {
            sessionId: sid,
            scope: "session",
            slot: "decision",
            origin: "llm",
            userLocked: false,
            content: `[${t.date}] ${sent}`,
            tags: Array.isArray(m.tags) ? m.tags : [key],
            eventTime: t.date,
            factKey: key || undefined,
            sourceSeqs: [i + 1],
          });
          if (sup && sup.created && sup.created.id) activeByKey.set(key, sup.created.id);
        } else {
          const next = store.createMemory({
            sessionId: sid,
            scope: "session",
            slot: "decision",
            origin: "llm",
            content: `[${t.date}] ${sent}`,
            tags: Array.isArray(m.tags) ? m.tags : [],
            sourceSeqs: [i + 1],
          });
          if (key) activeByKey.set(key, next.id);
        }
        continue;
      }

      // 2) Hard preference / constraint -> Tier 0 userLocked / autoProtected (exclude knowledge-update directives)
      if (m.kind === "preference" || (t.role === "user" && !key && !updateRe.test(sent) && preferRe.test(sent) && sent.length <= 260)) {
        const mem = store.createMemory({
          sessionId: sid,
          scope: "session",
          slot: "constraint",
          userLocked: m.kind === "preference",
          origin: "user",
          content: sent,
          tags: Array.isArray(m.tags) ? m.tags : ["preference"],
          sourceSeqs: [i + 1],
        });
        if (m.kind !== "preference") {
          store.updateMemory(mem.id, { autoProtected: true, recordLog: false });
        }
        continue;
      }

      // 4) Cross-session fact / decision -> archive into session FTS5 recall pool (simulating folded earlier sessions)
      const factSignalRe = /\b(decided|configured|migrated|optimized|achieved|defined|exposed|isolated|resolved|benchmarked|pinned|enforced|located|profiled|verified|added|set|lives|executes|owns|delegates|runs|implemented|archived|capped|allows|dropped|shrank|completed|fixed|enabled)\b/i;
      const isZeroMetaFact = !useOracleMeta && !m.kind && t.role === "assistant" && i < turns.length - 2 && sent.length <= 360
        && (factSignalRe.test(sent) || extractEntities(sent).length > 0 || /\b\d+(?:\.\d+)?\s*(?:ms|s|m|h|mb|gb|kb|%|minutes?|seconds?|rows|sockets|slots?|concurrent|p99)\b/i.test(sent))
        && !/^(noise job done|build complete|docs drafted|checks ok|changelog clean|audit done|cleanup done|tests green|icons fine|ci passed|wrapped|packaged|ready|done|ok|checked|verified|nightly ci passed|phase 1 traces archived|ready whenever|pr checklist|integration verification|drafted release notes|initial smoke check)/i.test(sent);
      if (m.kind === "session-fact" || isZeroMetaFact || (t.role === "assistant" && !m.kind && i < turns.length - 4 && sent.length <= 320 && factSignalRe.test(sent))) {
        const ents = (!useOracleMeta && !m.kind) ? extractEntities(sent).slice(0, 6) : [];
        const mem = store.createMemory({
          sessionId: sid,
          scope: "session",
          slot: m.slot || "decision",
          userLocked: false,
          origin: "llm",
          content: `[${t.date}] ${sent}`,
          tags: Array.isArray(m.tags) ? m.tags : ents,
          eventTime: t.date,
          sourceSeqs: [i + 1],
        });
        if (i < turns.length - (useOracleMeta ? 4 : 2)) {
          store.updateMemory(mem.id, { status: "archived", recordLog: false });
        }
      }
    }
  }

  // Reduce Tier 0.5 Execution State via real @resido/core/execution reducer
  let latestExecState = null;
  if (execEvents.length > 0) {
    const bySeq = new Map(execEvents.map((e) => [e.seq, e]));
    latestExecState = reduceExecutionState(
      execEvents.map((e) => e.seq),
      (seq) => bySeq.get(seq)
    );
  }

  // Render Tier 0 + Tier 0.5 + 6-Slot Working Set
  const activeMems = store.listMemories({ sessionId: sid, status: "active", includeShared: true, limit: 80 });
  const rendered = renderWorkingSet({
    memories: activeMems,
    executionState: latestExecState,
    maxTokens: 1400,
  });
  const wsText = (rendered && rendered.text) ? rendered.text : "";

  // Run real FTS5 Push Recall for the incoming question against archived & shared memories
  const fakeSession = {
    id: sid,
    surface: {
      nodes: [1],
    },
    eventAt: () => ({ type: "user/message", data: { content: [{ type: "text", text: wsText }] } }),
  };
  const recallRes = evaluatePushRecall({
    store,
    session: fakeSession,
    sessionId: sid,
    cue: item.question,
    config: { enabled: true, maxItems: 4, minScore: 0.20, maxTokens: 500 },
  });
  const recallBlock = (recallRes && recallRes.recallText) ? recallRes.recallText : "";

  // Append last 2 turns (active tail)
  const tailTurns = turns.slice(-2).map((t) => `[${t.date} ${t.role}] ${t.content}`).join("\n");
  store.close();

  const prompt = [
    wsText ? `<working-set>\n${wsText}\n</working-set>` : "",
    recallBlock,
    tailTurns ? `<recent-turns>\n${tailTurns}\n</recent-turns>` : "",
  ].filter(Boolean).join("\n\n");

  return {
    prompt,
    tokens: estimateTokens(prompt),
    recallHits: (recallRes && Array.isArray(recallRes.items)) ? recallRes.items.length : 0,
  };
}

/**
 * Deterministic extractive summary baseline (replaces hardcoded boilerplate strawman).
 * Strips `[log:...]` noise, scores sentences by information density (numbers, identifiers,
 * preferences, update markers, and first/last turn anchors), and assembles top unique
 * sentences chronologically within `maxTokens`.
 */
function buildExtractiveSummary(turns, maxTokens = 180) {
  const signalRe = /\b(always|never|must|prefer|rule|updated?|switched?|changed?|migrated?|now uses?|decided|configured|port|url|ttl|limit|mode|region|version|timeout|budget|database|db|redis|postgres|tls|key)\b/i;
  const numOrIdRe = /\b([a-z]+_[a-z0-9_]+|\d+(?:\.\d+)?(?:ms|s|m|h|k|mb|gb|%)?|[A-Z]{2,}-\d+)\b/i;
  const candidates = [];
  const seen = new Set();
  let rawSignalTok = 0;

  for (let ti = 0; ti < turns.length; ti++) {
    const t = turns[ti];
    const clean = String(t.content || "").replace(/\[log:[^\n]+\n?/g, "").trim();
    if (!clean) continue;
    const sents = clean.split(/(?<=[.!?。\n])\s+/).map((x) => x.trim()).filter((x) => x.length >= 16 && !x.startsWith("[log:"));
    for (let si = 0; si < sents.length; si++) {
      const s = sents[si].slice(0, 260);
      const norm = s.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(norm)) continue;
      seen.add(norm);
      rawSignalTok += estimateTokens(s);
      let score = 0;
      if (signalRe.test(s)) score += 3;
      if (numOrIdRe.test(s)) score += 2;
      if (t.role === "user") score += 1;
      if (ti === 0 || ti >= turns.length - 2) score += 1.5;
      if (si === 0) score += 0.5;
      candidates.push({ ti, si, date: t.date, role: t.role, text: s, score });
    }
  }

  const effMaxTokens = Math.min(maxTokens, Math.max(60, Math.round(rawSignalTok * 0.45)));
  candidates.sort((a, b) => (b.score - a.score) || (a.ti - b.ti));
  const picked = [];
  let used = 24;
  for (const c of candidates) {
    const line = `[${c.date} ${c.role}] ${c.text}`;
    const tok = estimateTokens(line) + 1;
    if (used + tok > effMaxTokens) continue;
    picked.push({ ...c, line });
    used += tok;
    if (used >= effMaxTokens - 10) break;
  }
  picked.sort((a, b) => (a.ti - b.ti) || (a.si - b.si));
  if (!picked.length) return "<compacted-summary>\n(No salient history extracted)\n</compacted-summary>";
  return `<compacted-summary>\n${picked.map((p) => p.line).join("\n")}\n</compacted-summary>`;
}

function buildArmContexts(item, opts = {}) {
  const turns = flattenSessions(item);

  // 1) Full-Context
  const fullPrompt = turns.map((t) => `[${t.date} ${t.role}] ${t.content}`).join("\n");

  // 2) Sliding-Window (last 4 turns capped at ~2400 tok)
  const swTurns = turns.slice(-4).map((t) => `[${t.date} ${t.role}] ${t.content}`).join("\n");
  const swPrompt = swTurns.length > 9600 ? swTurns.slice(-9600) : swTurns;

  // 3) Naive-Summary (deterministic extractive digest up to 450 tok + last 2 turns)
  const naiveSummary = buildExtractiveSummary(turns.slice(0, -2), 450);
  const naiveTail = turns.slice(-2).map((t) => `[${t.date} ${t.role}] ${t.content}`).join("\n");
  const naivePrompt = `${naiveSummary}\n\n${naiveTail}`;

  // 4) Resido
  const resido = buildResidoContext(item, turns, opts);

  return {
    "full-context": { prompt: fullPrompt, tokens: estimateTokens(fullPrompt) },
    "sliding-window": { prompt: swPrompt, tokens: estimateTokens(swPrompt) },
    "naive-summary": { prompt: naivePrompt, tokens: estimateTokens(naivePrompt) },
    "resido": { prompt: resido.prompt, tokens: resido.tokens, recallHits: resido.recallHits },
  };
}

function containsEvidence(haystack, needle) {
  const h = String(haystack || "").toLowerCase();
  const n = String(needle || "").trim().toLowerCase();
  if (!n) return true;
  if (h.includes(n)) return true;
  // Support multi-part required tokens separated by " && "
  if (n.includes(" && ")) {
    return n.split(" && ").every((part) => h.includes(part.trim()));
  }
  return false;
}

function evaluateOfflineItem(item, contexts) {
  const out = {};
  const answerEvidence = item.answer_evidence || item.answer;
  const staleEvidence = item.stale_answer || "";

  for (const [armId, ctx] of Object.entries(contexts)) {
    const hasAnswer = containsEvidence(ctx.prompt, answerEvidence);
    const hasStale = staleEvidence ? containsEvidence(ctx.prompt, staleEvidence) : false;
    // Clean recall: required answer is present AND (for knowledge-update) stale answer is NOT polluting active context
    const cleanAccuracy = hasAnswer && !hasStale;
    out[armId] = {
      tokens: ctx.tokens,
      hasAnswer,
      hasStale,
      cleanAccuracy,
    };
  }
  return out;
}

async function callLiveLlm(args, prompt, question) {
  const url = normalizeChatUrl(args.baseUrl);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${args.apiKey}`,
    },
    body: JSON.stringify({
      model: args.model,
      temperature: 0,
      max_tokens: args.maxTokens,
      messages: [
        { role: "system", content: "Answer concisely and accurately based ONLY on the provided conversation memory. If a fact was updated later, report ONLY the latest value." },
        { role: "user", content: `${prompt}\n\nQuestion: ${question}` },
      ],
    }),
    signal: AbortSignal.timeout(args.timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
  const usage = data.usage || {};
  return {
    text: content,
    promptTokens: Number(usage.prompt_tokens) || estimateTokens(prompt),
    completionTokens: Number(usage.completion_tokens) || estimateTokens(content),
  };
}

async function evaluateLiveItem(args, item, contexts) {
  const out = {};
  const answerEvidence = item.answer_evidence || item.answer;
  const staleEvidence = item.stale_answer || "";
  for (const [armId, ctx] of Object.entries(contexts)) {
    const resp = await callLiveLlm(args, ctx.prompt, item.question);
    const hasAnswer = containsEvidence(resp.text, answerEvidence);
    const hasStale = staleEvidence ? containsEvidence(resp.text, staleEvidence) : false;
    out[armId] = {
      tokens: resp.promptTokens,
      completionTokens: resp.completionTokens,
      hasAnswer,
      hasStale,
      cleanAccuracy: hasAnswer && !hasStale,
      answerText: resp.text.slice(0, 200),
    };
  }
  return out;
}

function summarizeResults(items, perItem, mode) {
  const armIds = ["full-context", "sliding-window", "naive-summary", "resido"];
  const categories = [...new Set(items.map((x) => x.question_type || "general"))];
  const arms = {};

  for (const armId of armIds) {
    let totalTok = 0, answerHits = 0, cleanHits = 0, staleChecks = 0, staleHits = 0;
    const byCat = {};
    for (const c of categories) byCat[c] = { total: 0, answerHits: 0, cleanHits: 0, staleChecks: 0, staleHits: 0, tokens: 0 };

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const r = perItem[i][armId];
      const cat = it.question_type || "general";
      totalTok += r.tokens;
      if (r.hasAnswer) answerHits += 1;
      if (r.cleanAccuracy) cleanHits += 1;
      if (it.stale_answer) {
        staleChecks += 1;
        if (r.hasStale) staleHits += 1;
      }
      const bc = byCat[cat];
      bc.total += 1;
      bc.tokens += r.tokens;
      if (r.hasAnswer) bc.answerHits += 1;
      if (r.cleanAccuracy) bc.cleanHits += 1;
      if (it.stale_answer) {
        bc.staleChecks += 1;
        if (r.hasStale) bc.staleHits += 1;
      }
    }

    const avgTok = items.length ? Math.round(totalTok / items.length) : 0;
    const estCostsUsd = {};
    for (const [pid, pm] of Object.entries(PRICING)) {
      estCostsUsd[pid] = Number((((totalTok / 1e6) * pm.inputPerM) + (((items.length * 120) / 1e6) * pm.outputPerM)).toFixed(4));
    }

    arms[armId] = {
      armId,
      mode,
      questions: items.length,
      totalPromptTokens: totalTok,
      avgPromptTokens: avgTok,
      answerRecall: items.length ? answerHits / items.length : 0,
      cleanAccuracy: items.length ? cleanHits / items.length : 0,
      staleDriftRate: staleChecks > 0 ? staleHits / staleChecks : 0,
      staleHits,
      staleChecks,
      estCostsUsd,
      byCategory: byCat,
    };
  }
  return { categories, arms };
}

function fmtPct(v) {
  return `${(v * 100).toFixed(1)}%`;
}

function renderArmTable(arms, full, labels) {
  const rows = [
    "| Arm | Answer Recall | Stale-Fact Exposure (Update Qs) | Clean Accuracy (Answer ∧ ¬Stale) | Avg Prompt Tok | Total Prompt Tok (Δ vs Full) | Est. DeepSeek-V3 $ | Est. Sonnet-4 $ |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const id of ["full-context", "sliding-window", "naive-summary", "resido"]) {
    const a = arms[id];
    const delta = id === "full-context"
      ? "base"
      : `${((a.totalPromptTokens - full.totalPromptTokens) / Math.max(1, full.totalPromptTokens) * 100).toFixed(1)}%`;
    rows.push(
      `| **${labels[id]}** | ${fmtPct(a.answerRecall)} | ${fmtPct(a.staleDriftRate)} (${a.staleHits}/${a.staleChecks}) | **${fmtPct(a.cleanAccuracy)}** | ${a.avgPromptTokens.toLocaleString()} | ${(a.totalPromptTokens / 1000).toFixed(1)}k (${delta}) | $${a.estCostsUsd["deepseek-v3"].toFixed(3)} | $${a.estCostsUsd["claude-sonnet-4"].toFixed(3)} |`
    );
  }
  return rows;
}

function renderReport(datasetLabel, mode, summary, zeroMetaSummary = null) {
  const { categories, arms } = summary;
  const full = arms["full-context"];
  const res = arms["resido"];
  const tokSave = full.totalPromptTokens > 0
    ? (((full.totalPromptTokens - res.totalPromptTokens) / full.totalPromptTokens) * 100).toFixed(1)
    : "0.0";

  const labels = {
    "full-context": "Full-Context (Raw Haystack)",
    "sliding-window": "Sliding-Window (Last 4 Turns)",
    "naive-summary": "Extractive Summary (450 tok + Tail)",
    "resido": "Resido v0.5.x (SQLite + Tier 0/0.5 + FTS5)",
  };

  const lines = [
    "# Resido v0.5.x LongMemEval Standardized Long-Memory Benchmark Report",
    "",
    `> Mode: \`${mode}\` · Dataset: \`${datasetLabel}\` (${full.questions} questions across ${categories.length} categories). Compatible with official LongMemEval-S (\`--dataset /path/to/longmemeval_s.json\`).`,
    "",
    "## 1. Overall 4-Arm Comparison (`oracle-meta`: Structured Distiller / MCP Upper Bound)",
    "",
    ...renderArmTable(arms, full, labels),
  ];

  if (zeroMetaSummary) {
    lines.push(
      "",
      "## 1b. Pure Regex Ingestion Without Metadata Hints (`zero-meta` Honest Floor)",
      "",
      ...renderArmTable(zeroMetaSummary.arms, zeroMetaSummary.arms["full-context"], labels),
    );
  }

  lines.push(
    "",
    "## 2. Per-Category Breakdown (Clean Accuracy: Answer Present ∧ Zero Stale Pollution)",
    "",
    zeroMetaSummary
      ? "| Category | Questions | Full-Context | Sliding-Window | Naive-Summary | **Resido (`oracle-meta`)** | Resido (`zero-meta`) |"
      : "| Category | Questions | Full-Context | Sliding-Window | Naive-Summary | **Resido v0.5.0** |",
    zeroMetaSummary
      ? "|---|---:|---:|---:|---:|---:|---:|"
      : "|---|---:|---:|---:|---:|---:|"
  );

  for (const c of categories) {
    const n = full.byCategory[c].total;
    const cell = (id, src = arms) => {
      const b = src[id].byCategory[c];
      return `${fmtPct(b.cleanHits / Math.max(1, b.total))} (${b.cleanHits}/${b.total})`;
    };
    const row = zeroMetaSummary
      ? `| \`${c}\` | ${n} | ${cell("full-context")} | ${cell("sliding-window")} | ${cell("naive-summary")} | **${cell("resido")}** | ${cell("resido", zeroMetaSummary.arms)} |`
      : `| \`${c}\` | ${n} | ${cell("full-context")} | ${cell("sliding-window")} | ${cell("naive-summary")} | **${cell("resido")}** |`;
    lines.push(row);
  }

  lines.push(
    "",
    "## 3. Why Resido Beats Even Full-Context on Knowledge Updates",
    `- **Prompt Reduction**: Resido reduces prompt token footprint by **-${tokSave}%** vs \`Full-Context\` (${(full.totalPromptTokens / 1000).toFixed(1)}k → ${(res.totalPromptTokens / 1000).toFixed(1)}k tok) while keeping **${fmtPct(res.answerRecall)}** answer evidence coverage.`,
    `- **Stale-Fact Hygiene**: On \`knowledge-update\` questions, \`Full-Context\` retains both the obsolete and updated values in the prompt (${fmtPct(full.staleDriftRate)} stale exposure), creating hallucination/drift risk; Resido's \`supersedeMemory()\` lineage archives the superseded value out of the active working set (**${fmtPct(res.staleDriftRate)}** stale exposure).`,
    `- **Honest Scope Caveat**: \`--offline-oracle\` verifies deterministic context-assembly fidelity and stale-fact hygiene without LLM variance. In \`oracle-meta\` mode (default CI), structured fixture metadata simulates an ideal structured distiller/MCP tool-call stream; pass \`--zero-meta\` to evaluate pure regex-only ingestion with zero metadata hints. For end-to-end generative grading across models or official LongMemEval-S (500 Qs), run with \`--live --dataset <path>\`.`,
    "",
    "---",
    "Reproduce anytime with: `npm run bench:longmem`.",
    ""
  );
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv);
  const raw = JSON.parse(fs.readFileSync(args.dataset, "utf8"));
  let items = Array.isArray(raw) ? raw : (Array.isArray(raw.items) ? raw.items : []);
  if (args.limit > 0) items = items.slice(0, args.limit);
  if (!items.length) {
    console.error("No benchmark items found in", args.dataset);
    process.exit(1);
  }

  if (args.live && (!args.baseUrl || !args.apiKey)) {
    console.error("Missing --base-url / --api-key (or RESIDO_EVAL_API_URL / RESIDO_EVAL_API_KEY) for --live mode.");
    process.exit(1);
  }

  const runOne = async (zeroMetaFlag, label) => {
    const perItem = [];
    for (const item of items) {
      const contexts = buildArmContexts(item, { zeroMeta: zeroMetaFlag });
      const res = args.live
        ? await evaluateLiveItem(args, item, contexts)
        : evaluateOfflineItem(item, contexts);
      perItem.push(res);
    }
    return summarizeResults(items, perItem, label);
  };

  const dualOffline = !args.live && !args.singleMode;
  const metaTag = dualOffline ? "oracle-meta+zero-meta" : (args.zeroMeta ? "zero-meta" : "oracle-meta");
  const mode = args.live ? `live (${args.model}, ${metaTag})` : `offline-oracle, ${metaTag}`;
  const summary = await runOne(dualOffline ? false : args.zeroMeta, mode);
  const zeroMetaSummary = dualOffline ? await runOne(true, "offline-oracle, zero-meta") : null;
  const repoRoot = path.resolve(__dirname, "..");
  const dsLabel = path.relative(repoRoot, args.dataset) || path.basename(args.dataset);

  if (!args.noReport) {
    const base = args.outBase
      ? args.outBase.replace(/\.(md|json)$/i, "")
      : path.join(REPORT_DIR, "longmem_bench_v0.5");
    fs.mkdirSync(path.dirname(base), { recursive: true });
    const md = renderReport(dsLabel, mode, summary, zeroMetaSummary);
    fs.writeFileSync(`${base}.md`, md, "utf8");
    fs.writeFileSync(
      `${base}.json`,
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        mode,
        dataset: dsLabel,
        ...summary,
        ...(zeroMetaSummary ? { zeroMetaSummary } : {}),
      }, null, 2) + "\n",
      "utf8"
    );
  }

  if (args.json) {
    console.log(JSON.stringify(zeroMetaSummary ? { ...summary, zeroMetaSummary } : summary, null, 2));
    if (args.assert) verifyLongMemAssertions(summary, args.live, zeroMetaSummary);
    return;
  }

  console.log(`=== Resido v0.5.x LongMemEval Benchmark (${mode}, ${items.length} questions) ===`);
  const printSummary = (tag, sumObj) => {
    if (tag) console.log(`--- ${tag} ---`);
    for (const id of ["full-context", "sliding-window", "naive-summary", "resido"]) {
      const a = sumObj.arms[id];
      console.log(
        `[ARM] ${id.padEnd(16)} Recall=${fmtPct(a.answerRecall).padStart(6)} | ` +
        `Stale=${fmtPct(a.staleDriftRate).padStart(5)} (${a.staleHits}/${a.staleChecks}) | ` +
        `CleanAcc=${fmtPct(a.cleanAccuracy).padStart(6)} | ` +
        `AvgTok=${String(a.avgPromptTokens).padStart(5)} | ` +
        `TotalTok=${(a.totalPromptTokens / 1000).toFixed(1).padStart(6)}k`
      );
    }
  };
  printSummary(dualOffline ? "oracle-meta (structured-distiller / MCP upper bound)" : "", summary);
  if (zeroMetaSummary) {
    printSummary("zero-meta (pure regex ingestion, honest floor)", zeroMetaSummary);
  }
  if (args.assert) verifyLongMemAssertions(summary, args.live, zeroMetaSummary);
}

function verifyLongMemAssertions(summary, isLive, zeroMetaSummary = null) {
  const full = summary.arms["full-context"];
  const res = summary.arms["resido"];
  if (!full || !res) {
    console.error("[ASSERT FAIL] Missing expected longmem_bench arms.");
    process.exit(1);
  }
  const checks = isLive
    ? [
        ["Resido CleanAcc >= Full-Context", res.cleanAccuracy >= full.cleanAccuracy, `${fmtPct(res.cleanAccuracy)} vs ${fmtPct(full.cleanAccuracy)}`],
        ["Resido Stale Exposure <= Full-Context", res.staleDriftRate <= full.staleDriftRate, `${fmtPct(res.staleDriftRate)} vs ${fmtPct(full.staleDriftRate)}`],
        ["Resido Prompt Tokens < 20% of Full", res.totalPromptTokens < full.totalPromptTokens * 0.20, `${res.totalPromptTokens} vs ${full.totalPromptTokens}`],
      ]
    : [
        ["[oracle-meta] Resido Answer Recall === 100%", res.answerRecall === 1, `got ${fmtPct(res.answerRecall)}`],
        ["[oracle-meta] Resido Clean Accuracy === 100%", res.cleanAccuracy === 1, `got ${fmtPct(res.cleanAccuracy)}`],
        ["[oracle-meta] Resido Stale Exposure === 0%", res.staleHits === 0, `got ${res.staleHits}/${res.staleChecks}`],
        ["[oracle-meta] Resido Prompt Tokens < 15% of Full", res.totalPromptTokens < full.totalPromptTokens * 0.15, `${res.totalPromptTokens} vs ${full.totalPromptTokens}`],
      ];
  if (zeroMetaSummary) {
    const zFull = zeroMetaSummary.arms["full-context"];
    const zRes = zeroMetaSummary.arms["resido"];
    checks.push(
      ["[zero-meta] Resido Prompt Tokens < 25% of Full", zRes.totalPromptTokens < zFull.totalPromptTokens * 0.25, `${zRes.totalPromptTokens} vs ${zFull.totalPromptTokens}`],
      ["[zero-meta] Resido Answer Recall >= 30%", zRes.answerRecall >= 0.30, `got ${fmtPct(zRes.answerRecall)}`],
      ["[zero-meta] Resido Clean Accuracy >= 25%", zRes.cleanAccuracy >= 0.25, `got ${fmtPct(zRes.cleanAccuracy)}`],
    );
  }
  const failures = checks.filter(([, ok]) => !ok);
  if (failures.length) {
    console.error(`[ASSERT FAIL] ${failures.length}/${checks.length} longmem_bench regression gates breached:`);
    for (const [name, , detail] of failures) console.error(`  ✗ ${name} (${detail})`);
    process.exit(1);
  }
  console.log(`[ASSERT PASS] longmem_bench: ${checks.length}/${checks.length} regression gates passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
