/** @resido/core/transcript — Host-agnostic chat-transcript adapter (zero dependencies).
 *
 * Converts OpenAI, Anthropic, Vercel AI SDK, LangGraph, or MCP chat message arrays
 * (`{ role, content, tool_calls, tool_name, call_id, usage, ... }`) into Resido's
 * canonical `{ nodes, eventAt, events, session }` event stream ready for:
 *   - `evaluateSnrTrigger({ nodes, eventAt, ... })`
 *   - `reduceExecutionState(nodes, eventAt)`
 *   - `selectPrunableToolResults(session, cfg)`
 *   - `selectOffloadableToolImagesFromEvents(nodes, eventAt)`
 */

function parseMaybeJson(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return val;
  try { return JSON.parse(trimmed); } catch { return val; }
}

function normalizeMessageContent(val) {
  if (val == null) return "";
  if (Array.isArray(val)) return val;
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    try { return JSON.stringify(val); } catch { return String(val); }
  }
  return String(val);
}

function extractBlocksPlainText(blocks) {
  const parts = [];
  for (const blk of blocks) {
    if (!blk) continue;
    if (typeof blk === "string") { parts.push(blk); continue; }
    if (typeof blk.text === "string") { parts.push(blk.text); continue; }
    if (typeof blk.content === "string") { parts.push(blk.content); continue; }
    if (Array.isArray(blk.content)) {
      const nested = extractBlocksPlainText(blk.content);
      if (nested) parts.push(nested);
    }
  }
  return parts.join("\n");
}

/**
 * Extract plain readable text from any normalized Resido event or raw chat message.
 */
export function extractEventPlainText(ev) {
  if (!ev) return "";
  if (typeof ev === "string") return ev;
  const d = (ev.data && typeof ev.data === "object") ? ev.data : ev;
  const c = (d.message && d.message.content) ?? d.content ?? (d.result && d.result.content) ?? d.output ?? d.text ?? "";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return extractBlocksPlainText(c);
  return "";
}

/**
 * Normalize a standard chat transcript (`messages[]`) into Resido's canonical
 * `{ nodes, eventAt, events, session }` representation while preserving tool-call
 * pairing balance (`cum === 0`) required by `selectShadowSpan`.
 *
 * Supports:
 *   - OpenAI (`role: "assistant"` + `tool_calls[]`, `role: "tool"` + `tool_call_id`)
 *   - Anthropic (`role: "assistant"` + `tool_use` blocks, `role: "user"` + `tool_result` blocks)
 *   - Interrupted / unpaired tool calls (auto-balanced across turn boundaries)
 */
export function normalizeTranscriptMessages(messages = []) {
  const events = new Map();
  const nodes = [];
  let seq = 1;
  const toolCallMetaById = new Map();
  const openToolCallQueue = [];

  const pushEv = (ev) => {
    const rec = { seq, ...ev };
    events.set(seq, rec);
    nodes.push(seq);
    seq += 1;
  };

  const pushToolResult = (toolNameRaw, callIdRaw, content) => {
    const callId = String(callIdRaw || "");
    const toolName = String(toolNameRaw || (callId && toolCallMetaById.get(callId)) || "");
    // Ensure tool/result events are paired with a preceding assistant tool-call so
    // selectShadowSpan's tool-call pairing balance (cum === 0) holds for plain chat transcripts.
    let matchedIdx = -1;
    if (callId) {
      matchedIdx = openToolCallQueue.findIndex((item) => item.id && item.id === callId);
    }
    if (matchedIdx >= 0) {
      openToolCallQueue.splice(matchedIdx, 1);
    } else if (openToolCallQueue.length > 0) {
      openToolCallQueue.shift();
    } else {
      pushEv({
        type: "assistant/message",
        data: {
          message: {
            content: [{ type: "tool-call", id: callId || undefined, name: toolName || "tool" }],
          },
        },
      });
    }
    pushEv({
      type: "tool/result",
      data: {
        callId,
        name: toolName,
        source: { kind: "tool", toolName, callId },
        content,
      },
    });
  };

  // Close any interrupted/dangling tool calls before moving to a new non-tool turn
  // so eventDelta cumulative balance (cum === 0) is preserved for selectShadowSpan.
  const flushOpenToolCalls = () => {
    while (openToolCallQueue.length > 0) {
      const pending = openToolCallQueue.shift();
      const cid = String((pending && pending.id) || "");
      const tname = String((pending && pending.name) || "tool");
      pushEv({
        type: "tool/result",
        data: {
          callId: cid,
          name: tname,
          source: { kind: "tool", toolName: tname, callId: cid },
          content: "[interrupted tool call]",
        },
      });
    }
  };

  for (const m of messages || []) {
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "user").toLowerCase();
    const rawContent = normalizeMessageContent(m.content);

    if (role === "system" || role === "developer") {
      flushOpenToolCalls();
      pushEv({ type: "system/message", data: { content: rawContent } });
      continue;
    }

    if (role === "tool") {
      const toolName = String(m.tool_name ?? m.name ?? "");
      const callId = String(m.call_id ?? m.tool_call_id ?? m.toolCallId ?? "");
      pushToolResult(toolName, callId, rawContent);
      continue;
    }

    if (role === "assistant") {
      flushOpenToolCalls();
      const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const blocks = Array.isArray(rawContent)
        ? rawContent.map((b) => {
            if (b && b.type === "tool_use") {
              const cid = b.id != null ? String(b.id) : "";
              const tname = String(b.name || "tool");
              if (cid) toolCallMetaById.set(cid, tname);
              openToolCallQueue.push({ id: cid, name: tname });
              return { type: "tool-call", id: b.id, name: tname, input: b.input };
            }
            if (b && b.type === "tool-call") {
              const cid = b.id != null ? String(b.id) : "";
              const tname = String(b.name || "tool");
              if (cid) toolCallMetaById.set(cid, tname);
              openToolCallQueue.push({ id: cid, name: tname });
            }
            return b;
          })
        : (rawContent ? [{ type: "text", text: rawContent }] : []);

      for (const tc of toolCalls) {
        if (!tc || typeof tc !== "object") continue;
        const fn = tc.function && typeof tc.function === "object" ? tc.function : null;
        const name = String(tc.name ?? (fn && fn.name) ?? "tool");
        const input = tc.input !== undefined
          ? tc.input
          : (tc.arguments !== undefined
              ? parseMaybeJson(tc.arguments)
              : (fn && fn.arguments !== undefined ? parseMaybeJson(fn.arguments) : undefined));
        const cid = tc.id != null ? String(tc.id) : "";
        if (cid) toolCallMetaById.set(cid, name);
        openToolCallQueue.push({ id: cid, name });
        blocks.push({ type: "tool-call", id: tc.id, name, input });
      }

      const data = blocks.length
        ? (typeof rawContent === "string" && rawContent.length > 0
            ? { content: rawContent, message: { content: blocks } }
            : { message: { content: blocks } })
        : { content: rawContent };
      if (m.usage && typeof m.usage === "object") {
        data.usage = m.usage;
      }
      pushEv({ type: "assistant/message", data });
      continue;
    }

    // Default: user message — unpack Anthropic `tool_result` blocks cleanly into `tool/result` events
    if (Array.isArray(rawContent) && rawContent.some((b) => b && b.type === "tool_result")) {
      const otherBlocks = [];
      for (const b of rawContent) {
        if (b && b.type === "tool_result") {
          const cid = String(b.tool_use_id ?? b.toolCallId ?? b.call_id ?? "");
          const tname = String(b.name ?? b.tool_name ?? "");
          pushToolResult(tname, cid, normalizeMessageContent(b.content));
        } else if (b != null) {
          otherBlocks.push(b);
        }
      }
      if (otherBlocks.length > 0) {
        flushOpenToolCalls();
        const source = m.is_checkpoint
          ? { kind: "compact-checkpoint", compactionId: "resido-transcript", provider: "resido" }
          : m.is_host_injection
            ? { kind: "runtime-context", form: "host-injection" }
            : { kind: "user" };
        pushEv({ type: "user/message", data: { source, content: otherBlocks } });
      }
      continue;
    }

    flushOpenToolCalls();
    const source = m.is_checkpoint
      ? { kind: "compact-checkpoint", compactionId: "resido-transcript", provider: "resido" }
      : m.is_host_injection
        ? { kind: "runtime-context", form: "host-injection" }
        : { kind: "user" };
    pushEv({ type: "user/message", data: { source, content: rawContent } });
  }

  flushOpenToolCalls();

  const eventAt = (s) => events.get(s);
  const session = {
    surface: { nodes },
    eventAt,
  };
  return { nodes, eventAt, events, session };
}
