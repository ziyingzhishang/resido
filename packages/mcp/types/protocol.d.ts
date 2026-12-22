/** TypeScript declarations for @resido/mcp/protocol (`./lib/protocol.mjs`). */
export const JSONRPC_VERSION: "2.0";
export const MAX_FRAME_BYTES: number;
export const RPC_ERR: Readonly<{
  PARSE_ERROR: number;
  INVALID_REQUEST: number;
  METHOD_NOT_FOUND: number;
  INVALID_PARAMS: number;
  INTERNAL_ERROR: number;
  RESOURCE_NOT_FOUND: number;
}>;
export function encodeFrame(payload: unknown, framing?: "ndjson" | "content-length"): string;
export function createStdioFrameParser(opts?: {
  onMessage?: (msg: unknown, framing: "ndjson" | "content-length") => void;
  onParseError?: (err: Error, framing: "ndjson" | "content-length") => void;
  maxBufferBytes?: number;
}): {
  push(chunk: Buffer | string): void;
  getLastFraming(): "ndjson" | "content-length";
};
