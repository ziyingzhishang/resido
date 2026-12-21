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

/**
 * Extract plain readable text from any normalized Resido event or raw chat message.
 */
export function extractEventPlainText(ev) {
  if (!ev) return "";
  if (typeof ev === "string") return ev;
  const d = (ev.data && typeof ev.data === "object") ? ev.data : ev;
  const c = (d.message && d.message.content) ?? d.content ?? (d.result && d.result.content) ?? d.output ?? d.text ?? "";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    const parts = [];
    for (const blk of c) {
      if (!blk) continue;
      if (typeof blk === "string") { parts.push(blk); continue; }
      if (typeof blk.text === "string") { parts.push(blk.text); continue; }
      if (typeof blk.content === "string") { parts.push(blk.content); continue; }
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * Normalize a standard chat transcript (`messages[]`) into Resido's canonical
 * `{ nodes, eventAt, events, session }` representation while preserving tool-call
 * pairing balance (`cum === 0`) required by `selectShadowSpan`.
 */
export function normalizeTranscriptMessages(messages = []) {
  const events = new Map();
  const nodes = [];
  let seq = 1;
  let openToolCalls = 0;

  const pushEv = (ev) => {
    const rec = { seq, ...ev };
    events.set(seq, rec);
    nodes.push(seq);
    seq += 1;
  };

  for (const m of messages || []) {
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "user").toLowerCase();
    const rawContent = Array.isArray(m.content) ? m.content : String(m.content || "");

    if (role === "system" || role === "developer") {
      pushEv({ type: "system/message", data: { content: rawContent } });
      continue;
    }

    if (role === "tool") {
      const toolName = String(m.tool_name ?? m.name ?? "");
      const callId = String(m.call_id ?? m.tool_call_id ?? m.toolCallId ?? "");
      // Ensure tool/result events are paired with a preceding assistant tool-call so
      // selectShadowSpan's tool-call pairing balance (cum === 0) holds for plain chat transcripts.
      if (openToolCalls <= 0) {
        pushEv({
          type: "assistant/message",
          data: {
            message: {
              content: [{ type: "tool-call", id: callId || undefined, name: toolName || "tool" }],
            },
          },
        });
        openToolCalls += 1;
      }
      pushEv({
        type: "tool/result",
        data: {
          callId,
          name: toolName,
          source: { kind: "tool", toolName, callId },
          content: rawContent,
        },
      });
      openToolCalls -= 1;
      continue;
    }

    if (role === "assistant") {
      const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const blocks = Array.isArray(rawContent)
        ? rawContent.map((b) => {
            if (b && b.type === "tool_use") {
              openToolCalls += 1;
              return { type: "tool-call", id: b.id, name: String(b.name || "tool"), input: b.input };
            }
            if (b && b.type === "tool-call") {
              openToolCalls += 1;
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
        blocks.push({ type: "tool-call", id: tc.id, name, input });
        openToolCalls += 1;
      }

      const data = blocks.length
        ? { content: rawContent, message: { content: blocks } }
        : { content: rawContent };
      if (m.usage && typeof m.usage === "object") {
        data.usage = m.usage;
      }
      pushEv({ type: "assistant/message", data });
      continue;
    }

    // Default: user message (with optional checkpoint / host-injection flags)
    const source = m.is_checkpoint
      ? { kind: "compact-checkpoint", compactionId: "resido-transcript", provider: "resido" }
      : m.is_host_injection
        ? { kind: "runtime-context", form: "host-injection" }
        : { kind: "user" };
    pushEv({ type: "user/message", data: { source, content: rawContent } });
  }

  const eventAt = (s) => events.get(s);
  const session = {
    surface: { nodes },
    eventAt,
  };
  return { nodes, eventAt, events, session };
}

export default {
  normalizeTranscriptMessages,
  extractEventPlainText,
};
