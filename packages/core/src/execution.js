/**
 * @resido/core/execution — First-class execution-state extraction, idempotent snapshot reduction,
 * and bounded Tier 0.5 rendering (`〔当前执行计划〕`) for long-running AI agents.
 *
 * Design principles (v0.7):
 *   1. Host-agnostic Channel A recognition for structured planning/todo tool calls & results
 *      (`todo_write`, `TodoWrite`, `update_plan`, `update_steps`, `task_write`, etc.).
 *   2. Conservative Channel B fallback for explicit plan-section markdown checklists when no
 *      Channel A state exists; Channel A always supersedes Channel B.
 *   3. Transitive multi-fold continuity: parses prior `〔当前执行计划〕` sections from surface
 *      checkpoints so execution state survives across consecutive folds even after original
 *      tool calls are shadowed, and auto-retires all-completed plans after one fold cycle.
 *   4. Hard token budget cap (`DEFAULT_EXECUTION_STATE_MAX_TOKENS = 600`) with deterministic
 *      priority ordering: `in_progress > blocked > pending > completed(summary)`.
 *   5. 100% pure-memory, zero-LLM, fail-soft (<1ms per surface scan).
 */
import { isCheckpointEvent, SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG } from "./compact.js";
import { estimateTokens } from "./tokens.js";
import { extractEventContent } from "./media.js";

export const EXECUTION_STATE_HEADER = "〔当前执行计划〕";
export const EXECUTION_ALL_DONE_TAG = "[all-completed]";
export const DEFAULT_EXECUTION_STATE_MAX_TOKENS = 600;
export const RESIDO_EXEC_META_PREFIX = "<!-- resido:exec ";
export const RESIDO_EXEC_META_SUFFIX = " -->";

export function formatExecutionMetaComment(meta) {
  if (!meta || typeof meta !== "object") return "";
  return `${RESIDO_EXEC_META_PREFIX}${JSON.stringify(meta)}${RESIDO_EXEC_META_SUFFIX}`;
}

export function parseExecutionMetaComment(text) {
  const s = String(text || "");
  const start = s.indexOf(RESIDO_EXEC_META_PREFIX);
  if (start < 0) return null;
  const end = s.indexOf(RESIDO_EXEC_META_SUFFIX, start + RESIDO_EXEC_META_PREFIX.length);
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(s.slice(start + RESIDO_EXEC_META_PREFIX.length, end).trim());
    return (parsed && typeof parsed === "object") ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Normalized tool-name matcher for structured agent planning / todo / step-tracking tools.
 * Matches exact names as well as namespaced MCP variants (e.g. `builtin.todo_write`, `mcp__tasks__update_plan`).
 */
const EXECUTION_TOOL_EXACT = new Set([
  "todo_write",
  "todowrite",
  "write_todos",
  "writetodos",
  "todo_update",
  "todoupdate",
  "update_todo",
  "update_todos",
  "updatetodos",
  "manage_todo",
  "manage_todo_list",
  "managetodolist",
  "task_write",
  "taskwrite",
  "update_plan",
  "updateplan",
  "write_plan",
  "writeplan",
  "plan_write",
  "set_plan",
  "update_steps",
  "updatesteps",
  "set_steps",
  "todos_write",
  "dsh_team_todo",
  "team_todo",
]);

const EXECUTION_TOOL_PATTERN = /(^|[._:/-])(todo[_-]?write|write[_-]?todos?|todo[_-]?update|update[_-]?todos?|manage[_-]?todo(?:[_-]?list)?|task[_-]?write|update[_-]?plan|write[_-]?plan|plan[_-]?write|set[_-]?plan|update[_-]?steps?|set[_-]?steps?|todowrite|todos[_-]?write|team[_-]?todos?)($|[._:/-])/i;

export const VALID_TOOL_CLASSES = Object.freeze([
  "EXECUTION_STATE",
  "PLAN_ARTIFACT",
  "HIGH_SIGNAL",
  "BULK",
]);
const VALID_TOOL_CLASS_SET = new Set(VALID_TOOL_CLASSES);

/**
 * Normalize user-configured tool semantic overrides (`Record<string, ToolClass>` or `"tool=CLASS, prefix*=CLASS"`).
 */
export function normalizeToolClassOverrides(raw) {
  const out = {};
  if (!raw) return out;
  const assign = (k, v) => {
    const key = String(k || "").trim();
    const val = String(v || "").trim().toUpperCase().replace(/[\s-]+/g, "_");
    if (!key || key.length > 80 || !VALID_TOOL_CLASS_SET.has(val)) return;
    if (Object.keys(out).length >= 64) return;
    out[key] = val;
  };
  if (typeof raw === "string") {
    for (const part of raw.split(/[,;\n]+/)) {
      const seg = part.trim();
      if (!seg) continue;
      const eq = seg.indexOf("=");
      const sep = eq >= 0 ? eq : seg.indexOf(":");
      if (sep <= 0) continue;
      assign(seg.slice(0, sep), seg.slice(sep + 1));
    }
    return out;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) assign(k, v);
  }
  return out;
}

export function matchToolPattern(toolName, pattern) {
  const name = String(toolName || "").trim().toLowerCase();
  const pat = String(pattern || "").trim().toLowerCase();
  if (!name || !pat) return false;
  if (!pat.includes("*")) return name === pat;
  const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(name);
}

/**
 * Resolve a custom tool semantic class override (exact match first, then wildcard patterns).
 */
export function resolveToolClassOverride(rawName, overrides = null) {
  const name = String(rawName || "").trim();
  if (!name || !overrides || typeof overrides !== "object") return null;
  const lower = name.toLowerCase();
  let wildcardHit = null;
  for (const [pat, clsRaw] of Object.entries(overrides)) {
    const cls = String(clsRaw || "").trim().toUpperCase();
    if (!VALID_TOOL_CLASS_SET.has(cls)) continue;
    const pLower = String(pat || "").trim().toLowerCase();
    if (!pLower) continue;
    if (!pLower.includes("*")) {
      if (pLower === lower) return cls;
    } else if (!wildcardHit && matchToolPattern(lower, pLower)) {
      wildcardHit = cls;
    }
  }
  return wildcardHit;
}

/**
 * Returns true if the tool name corresponds to an agent execution-state / todo / step tracker.
 * Supports optional user-configured `toolClassOverrides` (both promotion to and demotion from EXECUTION_STATE).
 */
export function isExecutionToolName(rawName, toolClassOverrides = null) {
  const name = String(rawName || "").trim();
  if (!name) return false;
  const overridden = resolveToolClassOverride(name, toolClassOverrides);
  if (overridden) return overridden === "EXECUTION_STATE";
  const lower = name.toLowerCase();
  if (EXECUTION_TOOL_EXACT.has(lower)) return true;
  return EXECUTION_TOOL_PATTERN.test(lower);
}

/**
 * Normalize heterogeneous task status values across agent harnesses into 5 canonical states:
 *   "in_progress" | "blocked" | "pending" | "completed" | "cancelled"
 */
export function normalizeTaskStatus(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!s || s === "pending" || s === "todo" || s === "to_do" || s === "open" || s === "not_started" || s === "queued" || s === "planned") {
    return "pending";
  }
  if (s === "in_progress" || s === "doing" || s === "running" || s === "active" || s === "working" || s === "started" || s === "current" || s === "/") {
    return "in_progress";
  }
  if (s === "completed" || s === "done" || s === "finished" || s === "resolved" || s === "passed" || s === "complete" || s === "x") {
    return "completed";
  }
  if (s === "blocked" || s === "failed" || s === "error" || s === "stuck" || s === "waiting") {
    return "blocked";
  }
  if (s === "cancelled" || s === "canceled" || s === "skipped" || s === "dropped" || s === "abandoned" || s === "-") {
    return "cancelled";
  }
  return "pending";
}

function cleanLine(v, cap = 160) {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length <= cap ? s : (s.slice(0, cap - 1) + "…");
}

function safeParseJson(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/**
 * Extract structured task items from a parsed tool input/output object or array.
 * Supports common schemas: `{ todos }`, `{ steps }`, `{ plan }`, `{ tasks }`, `{ items }`,
 * `{ checklist }`, or a top-level array of task objects.
 */
export function normalizeExecutionItems(payload) {
  const parsed = safeParseJson(payload);
  if (!parsed) return [];
  let arr = null;
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (typeof parsed === "object") {
    const candidates = [
      parsed.todos,
      parsed.steps,
      parsed.plan,
      parsed.tasks,
      parsed.items,
      parsed.checklist,
      parsed.data && parsed.data.todos,
      parsed.data && parsed.data.steps,
      parsed.data && parsed.data.plan,
      parsed.data && parsed.data.tasks,
    ];
    for (const c of candidates) {
      if (Array.isArray(c) && c.length > 0) {
        arr = c;
        break;
      }
    }
  }
  if (!Array.isArray(arr) || !arr.length) return [];

  const out = [];
  const seenKey = new Set();
  for (let i = 0; i < arr.length && out.length < 64; i++) {
    const raw = arr[i];
    if (typeof raw === "string") {
      const title = cleanLine(raw, 160);
      if (!title) continue;
      const k = title.toLowerCase();
      if (seenKey.has(k)) continue;
      seenKey.add(k);
      out.push({ id: String(i + 1), title, status: "pending", priority: "" });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const title = cleanLine(
      raw.title ?? raw.content ?? raw.step ?? raw.task ?? raw.text ?? raw.subject ?? raw.description ?? raw.activeForm ?? "",
      160,
    );
    if (!title) continue;
    let status = normalizeTaskStatus(
      raw.status ?? raw.state ?? (raw.completed === true || raw.done === true ? "completed" : "pending"),
    );
    const id = cleanLine(raw.id ?? raw.key ?? raw.index ?? String(i + 1), 32) || String(i + 1);
    const priority = cleanLine(raw.priority ?? "", 16).toLowerCase();
    const dedupeKey = `${id.toLowerCase()}::${title.toLowerCase()}`;
    if (seenKey.has(dedupeKey)) continue;
    seenKey.add(dedupeKey);
    out.push({ id, title, status, priority });
  }
  return out;
}

/**
 * Extract all tool-call blocks from an event (supports DSH `tool-call`, Anthropic `tool_use`,
 * OpenAI `tool_call` / `function_call`).
 */
export function extractToolCallsFromEvent(ev, opts = {}) {
  const c = extractEventContent(ev, opts);
  if (!Array.isArray(c)) return [];
  const calls = [];
  for (const b of c) {
    if (!b || typeof b !== "object") continue;
    const t = String(b.type || "").toLowerCase();
    if (t !== "tool-call" && t !== "tool_use" && t !== "tool_call" && t !== "function_call") continue;
    const name = String(
      b.name ?? b.toolName ?? (b.function && b.function.name) ?? "",
    ).trim();
    const id = String(b.id ?? b.callId ?? b.toolCallId ?? "").trim();
    const rawInput = b.input !== undefined
      ? b.input
      : (b.arguments !== undefined
        ? b.arguments
        : (b.args !== undefined ? b.args : (b.function && b.function.arguments)));
    calls.push({ id, name, rawInput, input: safeParseJson(rawInput) });
  }
  return calls;
}

/**
 * Format a compact single-line summary of execution-state tool calls on an assistant event
 * (used by `buildDistillInput` so the LLM distiller sees plan updates without raw JSON noise).
 */
export function formatExecutionToolCallsSummary(ev, opts = {}) {
  const calls = extractToolCallsFromEvent(ev, opts);
  if (!calls.length) return "";
  const lines = [];
  for (const call of calls) {
    if (!isExecutionToolName(call.name)) continue;
    const items = normalizeExecutionItems(call.input ?? call.rawInput);
    if (!items.length) continue;
    const counts = countExecutionItems(items);
    const activeTitles = items
      .filter((it) => it.status === "in_progress" || it.status === "blocked")
      .slice(0, 2)
      .map((it) => it.title);
    const tail = activeTitles.length ? ` | 当前: ${activeTitles.join("; ")}` : "";
    lines.push(`[执行计划更新:${call.name}] 总计 ${counts.total} 项（已完成 ${counts.completed} / 进行中 ${counts.inProgress} / 阻塞 ${counts.blocked} / 待办 ${counts.pending}）${tail}`);
  }
  return lines.join("\n");
}

function getToolResultMeta(ev, opts = {}) {
  const d = (ev && ev.data) || {};
  const msg = (opts && opts.derivedMessage) || d.message || {};
  const src = msg.source || d.source || {};
  const toolName = String(
    src.toolName ?? src.name ?? d.toolName ?? msg.toolName ?? d.name ?? "",
  ).trim();
  const callId = String(
    src.callId ?? src.toolCallId ?? d.callId ?? msg.callId ?? "",
  ).trim();
  return { toolName, callId };
}

function plainTextOfEvent(ev, opts = {}) {
  const c = extractEventContent(ev, opts);
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b) => (typeof b === "string" ? b : (b && typeof b.text === "string" ? b.text : "")))
    .filter(Boolean)
    .join("\n");
}

/**
 * Extract a materialized `〔当前执行计划〕` block from an existing checkpoint event so
 * execution state carries forward transitively across consecutive folds.
 */
export function parseExecutionStateFromCheckpointText(text) {
  const raw = String(text || "");
  const headerIdx = raw.indexOf(EXECUTION_STATE_HEADER);
  if (headerIdx < 0) return null;

  let body = raw.slice(headerIdx);
  const closeIdx = body.indexOf(SUMMARY_CLOSE_TAG);
  if (closeIdx >= 0) body = body.slice(0, closeIdx);
  const lines = body.split("\n");
  const sectionLines = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^〔[^〕]+〕/.test(trimmed)) break;
    sectionLines.push(lines[i]);
  }
  const blockText = sectionLines.join("\n");
  const headerMetaLine = sectionLines.length > 1 ? sectionLines[1].trim() : "";
  const structMeta = headerMetaLine.startsWith(RESIDO_EXEC_META_PREFIX)
    ? parseExecutionMetaComment(headerMetaLine)
    : null;
  if (structMeta && structMeta.all === 1) {
    return {
      kind: "checkpoint",
      toolName: String(structMeta.src || "checkpoint"),
      planKey: "default",
      allCompletedReceipt: true,
      items: [],
      completedSummaryCount: 0,
      totalHint: 0,
    };
  }
  if (!structMeta && blockText.includes(EXECUTION_ALL_DONE_TAG)) {
    return {
      kind: "checkpoint",
      toolName: "checkpoint",
      planKey: "default",
      allCompletedReceipt: true,
      items: [],
      completedSummaryCount: 0,
      totalHint: 0,
    };
  }

  let completedSummaryCount = structMeta ? Math.max(0, Number(structMeta.done) || 0) : 0;
  let totalHint = structMeta ? Math.max(0, Number(structMeta.total) || 0) : 0;
  let inProgressHint = structMeta ? Math.max(0, Number(structMeta.ip) || 0) : 0;
  let blockedHint = structMeta ? Math.max(0, Number(structMeta.blk) || 0) : 0;
  let pendingHint = structMeta ? Math.max(0, Number(structMeta.pend) || 0) : 0;
  let foldedRemainingHint = structMeta ? Math.max(0, Number(structMeta.folded) || 0) : 0;
  let sourceToolName = (structMeta && structMeta.src) ? String(structMeta.src) : "checkpoint";
  const items = [];
  for (let i = 1; i < sectionLines.length; i++) {
    const ln = sectionLines[i].trim();
    if (!ln || ln.startsWith(RESIDO_EXEC_META_PREFIX)) continue;
    const progMatch = ln.match(/已完成\s*(\d+)\s*\/\s*(\d+)/);
    if (progMatch) {
      completedSummaryCount = Math.max(completedSummaryCount, Number(progMatch[1]) || 0);
      totalHint = Math.max(totalHint, Number(progMatch[2]) || 0);
      const ipMatch = ln.match(/进行中\s*(\d+)/);
      if (ipMatch) inProgressHint = Math.max(inProgressHint, Number(ipMatch[1]) || 0);
      const blkMatch = ln.match(/阻塞\s*(\d+)/);
      if (blkMatch) blockedHint = Math.max(blockedHint, Number(blkMatch[1]) || 0);
      const pendMatch = ln.match(/待办\s*(\d+)/);
      if (pendMatch) pendingHint = Math.max(pendingHint, Number(pendMatch[1]) || 0);
      const srcMatch = ln.match(/来源:\s*([^,，）)]+)/);
      if (srcMatch && srcMatch[1]) sourceToolName = srcMatch[1].trim();
      continue;
    }
    const foldedMatch = ln.match(/另有\s*(\d+)\s*项未完成/);
    if (foldedMatch) {
      foldedRemainingHint = Math.max(foldedRemainingHint, Number(foldedMatch[1]) || 0);
      continue;
    }
    const itemMatch = ln.match(/^[-*]\s*\[(进行中|阻塞|待办|已完成|已取消|in_progress|blocked|pending|completed|cancelled)\]\s+(.+)$/i);
    if (!itemMatch) continue;
    const rawSt = itemMatch[1].toLowerCase();
    const title = cleanLine(itemMatch[2], 160);
    if (!title) continue;
    let status = "pending";
    if (rawSt === "进行中" || rawSt === "in_progress") status = "in_progress";
    else if (rawSt === "阻塞" || rawSt === "blocked") status = "blocked";
    else if (rawSt === "已完成" || rawSt === "completed") status = "completed";
    else if (rawSt === "已取消" || rawSt === "cancelled") status = "cancelled";
    items.push({ id: String(items.length + 1), title, status, priority: "" });
  }
  if (!items.length && completedSummaryCount === 0) return null;
  return {
    kind: "checkpoint",
    toolName: sourceToolName,
    planKey: "default",
    allCompletedReceipt: false,
    items,
    completedSummaryCount,
    totalHint,
    inProgressHint,
    blockedHint,
    pendingHint,
    foldedRemainingHint,
  };
}

/**
 * Conservative Channel B extractor: only detects an explicit plan/todo checklist section
 * with a clear heading and at least 2 markdown checkbox items (`- [ ]`, `- [x]`, `- [/]`).
 */
const PLAN_HEADING_RE = /(?:^|\n)\s*(?:#{1,4}\s*|\*{2})?(?:执行计划|任务清单|实施步骤|行动计划|TODO\s*List|Execution\s*Plan|Action\s*Plan|Task\s*Checklist|Implementation\s*Steps)(?:\*{2})?\s*[:：]?\s*$/im;

function extractChannelBChecklist(text) {
  const s = String(text || "");
  if (!s || s.length < 24) return null;
  const headMatch = PLAN_HEADING_RE.exec(s);
  if (!headMatch) return null;
  const tail = s.slice(headMatch.index + headMatch[0].length, headMatch.index + headMatch[0].length + 4000);
  const lines = tail.split("\n");
  const items = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (items.length >= 2) break;
      continue;
    }
    if (/^#{1,4}\s+/.test(trimmed) && items.length > 0) break;
    const m = trimmed.match(/^(?:[-*]|\d+\.)\s*\[([ xX/\-~])\]\s+(.+)$/);
    if (!m) {
      if (items.length >= 2) break;
      continue;
    }
    const mark = m[1];
    const title = cleanLine(m[2], 160);
    if (!title) continue;
    let status = "pending";
    if (mark === "x" || mark === "X") status = "completed";
    else if (mark === "/") status = "in_progress";
    else if (mark === "-" || mark === "~") status = "cancelled";
    items.push({ id: String(items.length + 1), title, status, priority: "" });
    if (items.length >= 32) break;
  }
  if (items.length < 2) return null;
  return items;
}

export function countExecutionItems(items, completedExtra = 0) {
  let inProgress = 0;
  let blocked = 0;
  let pending = 0;
  let completed = Math.max(0, Number(completedExtra) || 0);
  let cancelled = 0;
  for (const it of items || []) {
    if (!it) continue;
    if (it.status === "in_progress") inProgress += 1;
    else if (it.status === "blocked") blocked += 1;
    else if (it.status === "completed") completed += 1;
    else if (it.status === "cancelled") cancelled += 1;
    else pending += 1;
  }
  const remaining = inProgress + blocked + pending;
  const total = remaining + completed + cancelled;
  return { total, inProgress, blocked, pending, completed, cancelled, remaining };
}

function derivePlanKey(toolName, inputObj) {
  if (inputObj && typeof inputObj === "object") {
    const explicit = cleanLine(inputObj.planId ?? inputObj.plan_id ?? inputObj.listId ?? inputObj.list_id ?? inputObj.scope ?? "", 48);
    if (explicit) return explicit.toLowerCase();
  }
  return "default";
}

/**
 * Inspect a single event for execution-state updates (Channel A tool call/result, prior checkpoint,
 * or conservative Channel B checklist).
 */
export function extractExecutionUpdateFromEvent(ev, seq, opts = {}) {
  if (!ev || !ev.type) return null;
  const numSeq = Number.isFinite(Number(seq)) ? Number(seq) : Number(ev.seq || 0);

  // 1) Prior checkpoint with materialized Tier 0.5 state
  if (isCheckpointEvent(ev)) {
    const raw = plainTextOfEvent(ev, opts);
    const i1 = raw.indexOf(SUMMARY_OPEN_TAG);
    const i2 = raw.lastIndexOf(SUMMARY_CLOSE_TAG);
    const body = (i1 >= 0 && i2 > i1) ? raw.slice(i1 + SUMMARY_OPEN_TAG.length, i2) : raw;
    const parsed = parseExecutionStateFromCheckpointText(body);
    if (parsed) {
      return {
        seq: numSeq,
        channel: "checkpoint",
        kind: "checkpoint",
        toolName: parsed.toolName,
        planKey: parsed.planKey,
        fullSnapshot: true,
        allCompletedReceipt: !!parsed.allCompletedReceipt,
        items: parsed.items,
        completedSummaryCount: parsed.completedSummaryCount || 0,
        totalHint: parsed.totalHint || 0,
        inProgressHint: parsed.inProgressHint || 0,
        blockedHint: parsed.blockedHint || 0,
        pendingHint: parsed.pendingHint || 0,
        foldedRemainingHint: parsed.foldedRemainingHint || 0,
      };
    }
    return null;
  }

  // 2) Channel A: assistant/message structured execution tool calls
  if (ev.type === "assistant/message") {
    const calls = extractToolCallsFromEvent(ev, opts);
    let lastToolUpdate = null;
    for (const call of calls) {
      if (!isExecutionToolName(call.name, opts && opts.toolClassOverrides)) continue;
      const items = normalizeExecutionItems(call.input ?? call.rawInput);
      if (!items.length) continue;
      lastToolUpdate = {
        seq: numSeq,
        channel: "A",
        kind: "tool",
        toolName: call.name,
        callId: call.id || "",
        planKey: derivePlanKey(call.name, call.input),
        fullSnapshot: true,
        allCompletedReceipt: false,
        items,
        completedSummaryCount: 0,
        totalHint: items.length,
      };
    }
    if (lastToolUpdate) return lastToolUpdate;

    // 3) Channel B fallback: explicit plan heading + >=2 markdown checkboxes
    const text = plainTextOfEvent(ev, opts);
    const checklist = extractChannelBChecklist(text);
    if (checklist) {
      return {
        seq: numSeq,
        channel: "B",
        kind: "checklist",
        toolName: "checklist",
        planKey: "default",
        fullSnapshot: true,
        allCompletedReceipt: false,
        items: checklist,
        completedSummaryCount: 0,
        totalHint: checklist.length,
      };
    }
    return null;
  }

  // 4) Channel A (tool/result): some harnesses echo full todo/plan JSON in tool/result
  if (ev.type === "tool/result") {
    const meta = getToolResultMeta(ev, opts);
    if (!isExecutionToolName(meta.toolName, opts && opts.toolClassOverrides)) return null;
    const text = plainTextOfEvent(ev, opts);
    const items = normalizeExecutionItems(text);
    if (!items.length) return null;
    const parsedObj = safeParseJson(text);
    return {
      seq: numSeq,
      channel: "A",
      kind: "tool",
      toolName: meta.toolName,
      callId: meta.callId,
      planKey: derivePlanKey(meta.toolName, parsedObj),
      fullSnapshot: true,
      allCompletedReceipt: false,
      items,
      completedSummaryCount: 0,
      totalHint: items.length,
    };
  }

  return null;
}

/**
 * Reduce all execution-state updates on a live surface into a single authoritative,
 * idempotent execution state snapshot.
 *
 * @param {number[]} nodes - Ordered surface node seqs
 * @param {(seq: number) => object|undefined} eventAt
 * @param {object} [opts]
 * @param {number[]} [opts.shadowedSeqs] - Optional shadow span seqs to compute `inTail`
 * @param {number} [opts.shadowEndSeq] - Optional shadow end seq to compute `inTail`
 * @param {(ev: object) => object|null} [opts.deriveMessage]
 */
export function reduceExecutionState(nodes, eventAt, opts = {}) {
  const empty = {
    hasPlan: false,
    active: false,
    allCompleted: false,
    staleCompleted: false,
    shouldRender: false,
    inTail: false,
    materializedInCheckpoint: false,
    source: null,
    items: [],
    counts: { total: 0, inProgress: 0, blocked: 0, pending: 0, completed: 0, cancelled: 0, remaining: 0 },
    sourceSeqs: [],
    supersededSeqs: [],
    latestSeq: null,
  };
  if (!Array.isArray(nodes) || !nodes.length || typeof eventAt !== "function") return empty;

  const deriveMessage = typeof opts.deriveMessage === "function" ? opts.deriveMessage : null;
  const toolClassOverrides = (opts && opts.toolClassOverrides && typeof opts.toolClassOverrides === "object")
    ? opts.toolClassOverrides : null;
  const shadowedSet = Array.isArray(opts.shadowedSeqs) && opts.shadowedSeqs.length
    ? new Set(opts.shadowedSeqs.map(Number))
    : null;
  const shadowEndSeq = Number.isFinite(Number(opts.shadowEndSeq)) ? Number(opts.shadowEndSeq) : null;

  let current = null;
  let seenChannelA = false;
  let materializedInCheckpoint = false;
  const sourceSeqs = [];
  const snapshotHistoryByKey = new Map(); // planKey -> [{ seq, kind, channel, callId }]

  for (let i = 0; i < nodes.length; i++) {
    const seq = Number(nodes[i]);
    let ev;
    try { ev = eventAt(seq); } catch { ev = undefined; }
    if (!ev) continue;
    let derivedMessage = null;
    if (deriveMessage) {
      try { derivedMessage = deriveMessage(ev); } catch { derivedMessage = null; }
    }
    const upd = extractExecutionUpdateFromEvent(ev, seq, { derivedMessage, toolClassOverrides });
    if (!upd) continue;

    if (upd.channel === "checkpoint") {
      materializedInCheckpoint = true;
    }

    // Channel A is authoritative: never let a casual Channel B checklist overwrite Channel A
    if (upd.channel === "B" && seenChannelA) continue;
    if (upd.channel === "A") seenChannelA = true;

    sourceSeqs.push(seq);
    if (upd.fullSnapshot && upd.channel === "A") {
      const key = `${upd.planKey || "default"}`;
      const hist = snapshotHistoryByKey.get(key) || [];
      hist.push({ seq, kind: upd.kind, toolName: upd.toolName, callId: upd.callId || "" });
      snapshotHistoryByKey.set(key, hist);
    }

    // Handle 1-fold-cycle retirement of all-completed plans
    if (upd.allCompletedReceipt) {
      current = {
        ...upd,
        staleCompleted: true,
        allCompleted: true,
      };
      continue;
    }

    current = {
      ...upd,
      staleCompleted: false,
      allCompleted: false,
    };
  }

  if (!current) return empty;

  // Compute superseded full-snapshot seqs (same planKey, strictly earlier than latest Channel A snapshot;
  // keep call+result pair belonging to the latest callId intact)
  const supersededSeqs = [];
  for (const hist of snapshotHistoryByKey.values()) {
    if (hist.length <= 1) continue;
    const latest = hist[hist.length - 1];
    const latestCallId = latest.callId;
    for (let i = 0; i < hist.length - 1; i++) {
      const entry = hist[i];
      if (latestCallId && entry.callId && entry.callId === latestCallId) continue;
      if (entry.seq !== latest.seq) supersededSeqs.push(entry.seq);
    }
  }

  if (current.staleCompleted) {
    return {
      ...empty,
      hasPlan: true,
      active: false,
      allCompleted: true,
      staleCompleted: true,
      shouldRender: false,
      materializedInCheckpoint,
      source: { kind: current.kind, toolName: current.toolName, seq: current.seq, planKey: current.planKey },
      sourceSeqs,
      supersededSeqs,
      latestSeq: current.seq,
    };
  }

  const listedCompleted = current.items.filter((it) => it.status === "completed").length;
  const extraCompleted = Math.max(0, (current.completedSummaryCount || 0) - listedCompleted);
  const counts = countExecutionItems(current.items, extraCompleted);
  // 绝不把预算折叠的未完成任务或已取消任务伪造为 completed：按摘要/折叠计数如实归入 pending / cancelled
  const extraInProgress = current.inProgressHint && current.inProgressHint > counts.inProgress
    ? (current.inProgressHint - counts.inProgress) : 0;
  if (extraInProgress > 0) counts.inProgress += extraInProgress;
  const extraBlocked = current.blockedHint && current.blockedHint > counts.blocked
    ? (current.blockedHint - counts.blocked) : 0;
  if (extraBlocked > 0) counts.blocked += extraBlocked;
  const remainingFoldedForPending = Math.max(0, (current.foldedRemainingHint || 0) - extraInProgress - extraBlocked);
  const extraPending = Math.max(
    0,
    (current.pendingHint || 0) - counts.pending,
    remainingFoldedForPending,
  );
  if (extraPending > 0) {
    counts.pending += extraPending;
  }
  counts.remaining = counts.inProgress + counts.blocked + counts.pending;
  counts.total = counts.remaining + counts.completed + counts.cancelled;
  if (current.totalHint && current.totalHint > counts.total) {
    counts.cancelled += (current.totalHint - counts.total);
    counts.total = current.totalHint;
  }

  const allCompleted = counts.total > 0 && counts.remaining === 0;
  const active = counts.remaining > 0;
  const shouldRender = counts.total > 0;

  let inTail = false;
  if (shadowedSet) {
    inTail = !shadowedSet.has(current.seq);
  } else if (shadowEndSeq !== null) {
    inTail = current.seq > shadowEndSeq;
  } else if (current.kind !== "checkpoint") {
    inTail = true;
  }

  return {
    hasPlan: counts.total > 0,
    active,
    allCompleted,
    staleCompleted: false,
    shouldRender,
    inTail,
    materializedInCheckpoint,
    source: { kind: current.kind, toolName: current.toolName, seq: current.seq, planKey: current.planKey },
    items: current.items,
    counts,
    sourceSeqs,
    supersededSeqs,
    latestSeq: current.seq,
  };
}

/**
 * Convenience parser for non-live sessions (e.g. `/workspace` when the session is cold on disk):
 * recovers a read-only `executionState` directly from the latest persisted checkpoint workingSet.
 */
export function extractExecutionStateFromWorkingSet(workingSetText) {
  const parsed = parseExecutionStateFromCheckpointText(workingSetText);
  if (!parsed) {
    return {
      hasPlan: false,
      active: false,
      allCompleted: false,
      staleCompleted: false,
      shouldRender: false,
      inTail: false,
      materializedInCheckpoint: false,
      source: null,
      items: [],
      counts: { total: 0, inProgress: 0, blocked: 0, pending: 0, completed: 0, cancelled: 0, remaining: 0 },
      sourceSeqs: [],
      supersededSeqs: [],
      latestSeq: null,
    };
  }
  if (parsed.allCompletedReceipt) {
    return {
      hasPlan: true,
      active: false,
      allCompleted: true,
      staleCompleted: true,
      shouldRender: false,
      inTail: false,
      materializedInCheckpoint: true,
      source: { kind: "checkpoint", toolName: parsed.toolName, seq: null, planKey: "default" },
      items: [],
      counts: { total: 0, inProgress: 0, blocked: 0, pending: 0, completed: 0, cancelled: 0, remaining: 0 },
      sourceSeqs: [],
      supersededSeqs: [],
      latestSeq: null,
    };
  }
  const listedCompleted = parsed.items.filter((it) => it.status === "completed").length;
  const extraCompleted = Math.max(0, (parsed.completedSummaryCount || 0) - listedCompleted);
  const counts = countExecutionItems(parsed.items, extraCompleted);
  const extraInProgress = parsed.inProgressHint && parsed.inProgressHint > counts.inProgress
    ? (parsed.inProgressHint - counts.inProgress) : 0;
  if (extraInProgress > 0) counts.inProgress += extraInProgress;
  const extraBlocked = parsed.blockedHint && parsed.blockedHint > counts.blocked
    ? (parsed.blockedHint - counts.blocked) : 0;
  if (extraBlocked > 0) counts.blocked += extraBlocked;
  const remainingFoldedForPending = Math.max(0, (parsed.foldedRemainingHint || 0) - extraInProgress - extraBlocked);
  const extraPending = Math.max(
    0,
    (parsed.pendingHint || 0) - counts.pending,
    remainingFoldedForPending,
  );
  if (extraPending > 0) {
    counts.pending += extraPending;
  }
  counts.remaining = counts.inProgress + counts.blocked + counts.pending;
  counts.total = counts.remaining + counts.completed + counts.cancelled;
  if (parsed.totalHint && parsed.totalHint > counts.total) {
    counts.cancelled += (parsed.totalHint - counts.total);
    counts.total = parsed.totalHint;
  }
  return {
    hasPlan: counts.total > 0,
    active: counts.remaining > 0,
    allCompleted: counts.total > 0 && counts.remaining === 0,
    staleCompleted: false,
    shouldRender: counts.total > 0,
    inTail: false,
    materializedInCheckpoint: true,
    source: { kind: "checkpoint", toolName: parsed.toolName, seq: null, planKey: "default" },
    items: parsed.items,
    counts,
    sourceSeqs: [],
    supersededSeqs: [],
    latestSeq: null,
  };
}

/**
 * Render deterministic Tier 0.5 section (`〔当前执行计划〕`) within a strict token cap (default 600 tok).
 * Priority order under budget pressure:
 *   1. `in_progress` items (always kept first)
 *   2. `blocked` items
 *   3. `pending` items (remaining overflow folded into a compact count line)
 *   4. `completed` items (represented via progress summary; never crowds out open work)
 */
export function formatExecutionStateSection(state, opts = {}) {
  if (!state || !state.hasPlan || state.staleCompleted || !state.shouldRender) return "";
  const maxTokens = Math.max(80, Number(opts.maxTokens) || DEFAULT_EXECUTION_STATE_MAX_TOKENS);
  const counts = state.counts || countExecutionItems(state.items || []);

  if (state.allCompleted || counts.remaining === 0) {
    const doneMeta = formatExecutionMetaComment({ v: 1, all: 1, done: counts.completed, total: counts.total, ip: 0, blk: 0, pend: 0, folded: 0, src: (state.source && state.source.toolName) || "plan" });
    return `${EXECUTION_STATE_HEADER}\n${doneMeta}\n  - [已完成] ${EXECUTION_ALL_DONE_TAG} 全部 ${counts.total} 项任务已完成（下一轮折叠自动归档）`;
  }

  const srcTool = (state.source && state.source.toolName) ? state.source.toolName : "plan";
  const srcSeq = (state.source && Number.isFinite(Number(state.source.seq))) ? `, seq=${state.source.seq}` : "";
  const summaryLine = `  进度：已完成 ${counts.completed}/${counts.total} · 进行中 ${counts.inProgress} · 阻塞 ${counts.blocked} · 待办 ${counts.pending}（来源: ${srcTool}${srcSeq}）`;
  const lines = [EXECUTION_STATE_HEADER, summaryLine];

  const items = Array.isArray(state.items) ? state.items : [];
  const inProgress = items.filter((it) => it && it.status === "in_progress");
  const blocked = items.filter((it) => it && it.status === "blocked");
  const pending = items.filter((it) => it && it.status === "pending");

  const statusTag = (st) => (st === "in_progress" ? "进行中" : st === "blocked" ? "阻塞" : "待办");
  const ordered = [
    ...inProgress.map((it) => ({ it, tag: statusTag("in_progress") })),
    ...blocked.map((it) => ({ it, tag: statusTag("blocked") })),
    ...pending.map((it) => ({ it, tag: statusTag("pending") })),
  ];

  // Reserve room for both overflow notice and structured `<!-- resido:exec -->` anchor
  const metaReserve = 48;
  const overflowNoticeReserve = 24;
  let omitted = 0;

  for (let i = 0; i < ordered.length; i++) {
    const { it, tag } = ordered[i];
    const line = `  - [${tag}] ${it.title}`;
    const candidate = lines.concat(line).join("\n");
    const hasMore = i < ordered.length - 1;
    const limit = hasMore
      ? Math.max(60, maxTokens - overflowNoticeReserve - metaReserve)
      : Math.max(60, maxTokens - metaReserve);
    if (estimateTokens(candidate) <= limit) {
      lines.push(line);
    } else if (lines.length === 2) {
      // Even first active item is huge: hard-clip its title so at least the active item survives
      const clippedTitle = cleanLine(it.title, 72);
      lines.push(`  - [${tag}] ${clippedTitle}`);
      omitted = ordered.length - i - 1;
      break;
    } else {
      omitted = ordered.length - i;
      break;
    }
  }

  if (omitted > 0) {
    const note = `  - …（另有 ${omitted} 项未完成任务已按 ${maxTokens} tok 预算折叠）`;
    if (estimateTokens(lines.concat(note).join("\n")) <= Math.max(60, maxTokens - metaReserve)) {
      lines.push(note);
    }
  }

  const metaLine = formatExecutionMetaComment({
    v: 1,
    all: 0,
    done: counts.completed,
    total: counts.total,
    ip: counts.inProgress,
    blk: counts.blocked,
    pend: counts.pending,
    folded: omitted,
    src: srcTool,
  });
  if (estimateTokens(lines.join("\n") + "\n" + metaLine) <= maxTokens || lines.length <= 2) {
    lines.splice(1, 0, metaLine);
  }

  return lines.join("\n");
}

/**
 * Enforce the "materialize before shadow" invariant on a rendered working-set string:
 * if an active execution plan would be shadowed away and the checkpoint text does not yet
 * contain `〔当前执行计划〕`, deterministically inject Tier 0.5 right after Tier 0 headers.
 */
export function ensureExecutionStateMaterialized(workingSetText, state, opts = {}) {
  const base = String(workingSetText || "");
  if (!state || !state.hasPlan || state.staleCompleted || !state.shouldRender) return base;
  if (base.includes(EXECUTION_STATE_HEADER)) return base;
  const block = formatExecutionStateSection(state, opts);
  if (!block) return base;
  if (!base.trim()) return block;

  // Insert right after Tier 0 blocks (〔未结事项·必保留〕 / 〔人工锁定·永不丢失〕) if present
  const sections = base.split(/\n\n+/);
  let insertAt = 0;
  while (insertAt < sections.length) {
    const head = sections[insertAt].trim();
    if (head.startsWith("〔未结事项·必保留〕") || head.startsWith("〔人工锁定·永不丢失〕") || head.startsWith("〔本轮原始诉求〕")) {
      insertAt += 1;
    } else {
      break;
    }
  }
  sections.splice(insertAt, 0, block);
  return sections.join("\n\n");
}

export default {
  EXECUTION_STATE_HEADER,
  EXECUTION_ALL_DONE_TAG,
  DEFAULT_EXECUTION_STATE_MAX_TOKENS,
  RESIDO_EXEC_META_PREFIX,
  RESIDO_EXEC_META_SUFFIX,
  formatExecutionMetaComment,
  parseExecutionMetaComment,
  isExecutionToolName,
  normalizeTaskStatus,
  normalizeExecutionItems,
  extractToolCallsFromEvent,
  formatExecutionToolCallsSummary,
  parseExecutionStateFromCheckpointText,
  extractExecutionUpdateFromEvent,
  countExecutionItems,
  reduceExecutionState,
  extractExecutionStateFromWorkingSet,
  formatExecutionStateSection,
  ensureExecutionStateMaterialized,
};
