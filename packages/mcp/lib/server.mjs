/**
 * Model Context Protocol (MCP) JSON-RPC 2.0 server for Resido.
 *
 * Implements MCP 2024-11-05 and 2025-03-26 over stdio with zero external dependencies:
 *   - initialize / notifications/initialized / ping
 *   - tools/list / tools/call (8 resido_* tools)
 *   - resources/list / resources/read (resido://workset, resido://constitution, resido://status)
 *   - prompts/list / prompts/get (resido-handoff, resido-distill)
 */
import {
  JSONRPC_VERSION,
  RPC_ERR,
  makeResult,
  makeError,
  encodeFrame,
  createStdioFrameParser,
} from "./protocol.mjs";
import { createResidoMcpHandlers, MCP_VERSION } from "./handlers.mjs";

export const SERVER_INFO = Object.freeze({
  name: "@resido/mcp",
  version: MCP_VERSION,
});

export const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export function createResidoMcpServer(opts = {}) {
  const handlers = opts.handlers || createResidoMcpHandlers(opts);
  const knownTools = new Set((handlers.tools || []).map((t) => t && t.name).filter(Boolean));
  let initialized = false;
  let negotiatedProtocolVersion = DEFAULT_PROTOCOL_VERSION;

  async function handleRequest(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return makeError(null, RPC_ERR.INVALID_REQUEST, "Request must be a JSON-RPC 2.0 object");
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const id = hasId ? msg.id : undefined;

    if (msg.jsonrpc !== JSONRPC_VERSION || typeof msg.method !== "string") {
      return hasId
        ? makeError(id, RPC_ERR.INVALID_REQUEST, "Invalid JSON-RPC 2.0 request envelope")
        : null;
    }

    const method = msg.method;
    const params = (msg.params && typeof msg.params === "object") ? msg.params : {};

    // Notifications (no id → must not emit a response)
    if (!hasId) {
      if (method === "notifications/initialized") initialized = true;
      return null;
    }

    try {
      switch (method) {
        case "initialize": {
          const reqVer = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVer) ? reqVer : DEFAULT_PROTOCOL_VERSION;
          negotiatedProtocolVersion = protocolVersion;
          return makeResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: SERVER_INFO,
            instructions:
              "Resido governs long-running AI agent sessions under an attention budget. " +
              "Call resido_workset at session start, resido_remember for hard constraints/decisions, " +
              "resido_recall to page in archived evidence, resido_evolve to supersede outdated rules, " +
              "resido_snr_check before folding, and resido_fold for reversible checkpoints.",
          });
        }

        case "ping":
          return makeResult(id, {});

        case "tools/list":
          return makeResult(id, { tools: handlers.tools });

        case "tools/call": {
          const toolName = String(params.name || "");
          const toolArgs = (params.arguments && typeof params.arguments === "object") ? params.arguments : {};
          if (!toolName) {
            return makeError(id, RPC_ERR.INVALID_PARAMS, "tools/call requires params.name");
          }
          if (knownTools.size > 0 && !knownTools.has(toolName)) {
            return makeError(id, RPC_ERR.INVALID_PARAMS, `Unknown tool: ${toolName}`);
          }
          try {
            const payload = handlers.callTool(toolName, toolArgs);
            const result = {
              content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              isError: false,
            };
            // MCP 2024-11-05 规范未定义 structuredContent；2025-03-26+ 才附带结构化返回
            if (negotiatedProtocolVersion !== "2024-11-05") {
              result.structuredContent = payload;
            }
            return makeResult(id, result);
          } catch (toolErr) {
            const errMsg = String((toolErr && toolErr.message) || toolErr);
            return makeResult(id, {
              content: [{ type: "text", text: JSON.stringify({ ok: false, error: errMsg }, null, 2) }],
              isError: true,
            });
          }
        }

        case "resources/list":
          return makeResult(id, { resources: handlers.resources });

        case "resources/read": {
          const uri = String(params.uri || "");
          if (!uri) return makeError(id, RPC_ERR.INVALID_PARAMS, "resources/read requires params.uri");
          try {
            const res = handlers.readResource(uri);
            return makeResult(id, { contents: [res] });
          } catch (resErr) {
            const msg = String((resErr && resErr.message) || resErr);
            const code = /unknown|not\s+found/i.test(msg) ? RPC_ERR.RESOURCE_NOT_FOUND : RPC_ERR.INVALID_PARAMS;
            return makeError(id, code, msg);
          }
        }

        case "prompts/list":
          return makeResult(id, { prompts: handlers.prompts });

        case "prompts/get": {
          const promptName = String(params.name || "");
          const promptArgs = (params.arguments && typeof params.arguments === "object") ? params.arguments : {};
          if (!promptName) return makeError(id, RPC_ERR.INVALID_PARAMS, "prompts/get requires params.name");
          try {
            const res = handlers.getPrompt(promptName, promptArgs);
            return makeResult(id, res);
          } catch (promptErr) {
            return makeError(id, RPC_ERR.INVALID_PARAMS, String((promptErr && promptErr.message) || promptErr));
          }
        }

        default:
          return makeError(id, RPC_ERR.METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (e) {
      return makeError(id, RPC_ERR.INTERNAL_ERROR, String((e && e.message) || e));
    }
  }

  function startStdio(input = process.stdin, output = process.stdout) {
    let stopped = false;
    const safeWrite = (frame) => {
      if (stopped) return;
      try {
        if (!output.destroyed && output.writable !== false) {
          output.write(frame);
        }
      } catch { /* ignore broken pipe */ }
    };
    const parser = createStdioFrameParser({
      onMessage(msg, framing) {
        Promise.resolve(handleRequest(msg))
          .then((resp) => {
            if (resp !== null && resp !== undefined) {
              safeWrite(encodeFrame(resp, framing));
            }
          })
          .catch((err) => {
            const fallback = makeError(
              msg && Object.prototype.hasOwnProperty.call(msg, "id") ? msg.id : null,
              RPC_ERR.INTERNAL_ERROR,
              String((err && err.message) || err),
            );
            safeWrite(encodeFrame(fallback, framing));
          });
      },
      onParseError(err, framing) {
        const resp = makeError(null, RPC_ERR.PARSE_ERROR, `JSON parse error: ${(err && err.message) || err}`);
        safeWrite(encodeFrame(resp, framing));
      },
    });

    const onData = (chunk) => parser.push(chunk);
    const onEnd = () => {
      try { handlers.close(); } catch { /* ignore */ }
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      input.off("data", onData);
      input.off("end", onEnd);
      if (typeof output.off === "function") output.off("error", onOutErr);
      try { handlers.close(); } catch { /* ignore */ }
    };
    const onOutErr = (err) => {
      if (err && (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED")) {
        stop();
      }
    };
    input.on("data", onData);
    input.on("end", onEnd);
    if (typeof output.on === "function") output.on("error", onOutErr);

    return { stop };
  }

  return {
    handleRequest,
    startStdio,
    isInitialized: () => initialized,
    handlers,
    close: () => handlers.close(),
  };
}
