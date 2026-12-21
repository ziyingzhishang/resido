/**
 * Zero-dependency JSON-RPC 2.0 stdio transport for Model Context Protocol (MCP).
 *
 * Supports BOTH:
 *   1. Newline-delimited UTF-8 JSON (standard MCP stdio transport 2024-11-05 / 2025-03-26)
 *   2. LSP-style `Content-Length: N\r\n\r\n` framing (auto-detected for legacy/bridge clients)
 *
 * Never writes diagnostics to stdout; stdout is reserved strictly for JSON-RPC frames.
 */

export const JSONRPC_VERSION = "2.0";

export const RPC_ERR = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  RESOURCE_NOT_FOUND: -32002,
});

export const MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB 防 OOM 上限

export function makeResult(id, result) {
  return { jsonrpc: JSONRPC_VERSION, id, result };
}

export function makeError(id, code, message, data = undefined) {
  const err = { code, message: String(message || "Unknown error") };
  if (data !== undefined) err.data = data;
  return { jsonrpc: JSONRPC_VERSION, id: id ?? null, error: err };
}

export function encodeFrame(payload, framing = "ndjson") {
  const body = JSON.stringify(payload);
  if (framing === "content-length") {
    const byteLen = Buffer.byteLength(body, "utf8");
    return `Content-Length: ${byteLen}\r\n\r\n${body}`;
  }
  return body + "\n";
}

/**
 * Stateful streaming parser accepting Buffers from stdin.
 * Invokes `onMessage(msg, framing)` for every complete JSON-RPC message and
 * `onParseError(err, framing)` if a frame cannot be parsed as JSON.
 */
export function createStdioFrameParser({ onMessage, onParseError, maxBufferBytes = MAX_FRAME_BYTES } = {}) {
  let buf = Buffer.alloc(0);
  let lastFraming = "ndjson";
  const maxBytes = Math.max(4096, Number(maxBufferBytes) || MAX_FRAME_BYTES);

  function tryConsumeContentLength() {
    // Trim leading blank CR/LF between framed messages
    let start = 0;
    while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start += 1;
    if (start > 0) buf = buf.subarray(start);
    if (buf.length === 0) return false;

    const headPreview = buf.subarray(0, Math.min(buf.length, 32)).toString("ascii");
    if (!/^(?:content-length|content-type):/i.test(headPreview)) return false;

    let sepIdx = buf.indexOf("\r\n\r\n");
    let sepLen = 4;
    if (sepIdx === -1) {
      sepIdx = buf.indexOf("\n\n");
      sepLen = 2;
    }
    if (sepIdx === -1) return false; // Wait for full header

    const headerStr = buf.subarray(0, sepIdx).toString("ascii");
    const m = /content-length:\s*(\d+)/i.exec(headerStr);
    if (!m) {
      buf = buf.subarray(sepIdx + sepLen);
      onParseError?.(new Error("Invalid Content-Length header"), "content-length");
      return true;
    }
    const contentLen = Number(m[1]);
    if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > maxBytes) {
      buf = Buffer.alloc(0);
      onParseError?.(new Error(`Content-Length ${contentLen} exceeds max frame limit (${maxBytes} bytes)`), "content-length");
      return false;
    }
    const bodyStart = sepIdx + sepLen;
    if (buf.length < bodyStart + contentLen) return false; // Wait for full body

    const bodyBuf = buf.subarray(bodyStart, bodyStart + contentLen);
    buf = buf.subarray(bodyStart + contentLen);
    lastFraming = "content-length";
    try {
      const parsed = JSON.parse(bodyBuf.toString("utf8"));
      onMessage?.(parsed, "content-length");
    } catch (e) {
      onParseError?.(e, "content-length");
    }
    return true;
  }

  function tryConsumeNdjson() {
    const nl = buf.indexOf(0x0a); // '\n'
    if (nl === -1) return false;
    const lineBuf = buf.subarray(0, nl);
    buf = buf.subarray(nl + 1);
    const line = lineBuf.toString("utf8").replace(/\r$/, "").trim();
    if (!line) return true;
    lastFraming = "ndjson";
    try {
      const parsed = JSON.parse(line);
      onMessage?.(parsed, "ndjson");
    } catch (e) {
      onParseError?.(e, "ndjson");
    }
    return true;
  }

  function push(chunk) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    if (buf.length + b.length > maxBytes) {
      buf = Buffer.alloc(0);
      onParseError?.(new Error(`Incoming stdio buffer exceeds max frame limit (${maxBytes} bytes)`), lastFraming);
      return;
    }
    buf = buf.length === 0 ? b : Buffer.concat([buf, b]);
    while (buf.length > 0) {
      // Check if buffer starts with Content-Length or Content-Type header (after optional whitespace)
      let i = 0;
      while (i < buf.length && (buf[i] === 0x0d || buf[i] === 0x0a)) i += 1;
      const preview = buf.subarray(i, Math.min(buf.length, i + 16)).toString("ascii");
      if (/^(?:content-length|content-type):/i.test(preview)) {
        if (!tryConsumeContentLength()) break;
      } else if (/^content-/i.test(preview) && buf.indexOf(0x0a, i) === -1) {
        // Possible partial "Content-Length:" / "Content-Type:" prefix — wait for more bytes
        break;
      } else {
        if (!tryConsumeNdjson()) break;
      }
    }
  }

  return {
    push,
    getLastFraming: () => lastFraming,
  };
}
