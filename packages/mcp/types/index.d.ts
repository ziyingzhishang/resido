/**
 * TypeScript declarations for @resido/mcp (v0.5.0).
 * Standalone Model Context Protocol (MCP) server, lifecycle hooks, and local read-only inspector.
 */
import type { Readable, Writable } from "node:stream";

export interface ResidoMcpOptions {
  dbPath?: string;
  projectKey?: string;
  cwd?: string;
  sessionId?: string;
  maxTokens?: number;
  handlers?: ResidoMcpHandlers;
}

export interface ResidoMcpHandlers {
  tools: Array<Record<string, unknown>>;
  resources: Array<Record<string, unknown>>;
  prompts: Array<Record<string, unknown>>;
  callTool(name: string, args?: Record<string, unknown>): Record<string, unknown>;
  readResource(uri: string): { uri: string; mimeType: string; text: string };
  getPrompt(name: string, args?: Record<string, unknown>): Record<string, unknown>;
  close(): void;
}

export interface ResidoMcpServer {
  handleRequest(msg: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  startStdio(input?: Readable, output?: Writable): { stop(): void };
  isInitialized(): boolean;
  handlers: ResidoMcpHandlers;
  close(): void;
}

export const SERVER_INFO: Readonly<{ name: string; version: string }>;
export const SUPPORTED_PROTOCOL_VERSIONS: Set<string>;
export const DEFAULT_PROTOCOL_VERSION: string;
export const DEFAULT_DB_PATH: string;
export const MCP_VERSION: string;

export function createResidoMcpServer(opts?: ResidoMcpOptions): ResidoMcpServer;
export function createResidoMcpHandlers(opts?: ResidoMcpOptions): ResidoMcpHandlers;

// hooks.mjs
export function runUserPromptHook(opts?: {
  stdinText?: string;
  dbPath?: string;
  projectKey?: string;
  sessionId?: string;
  maxItems?: number;
  maxTokens?: number;
  minScore?: number;
}): { ok: boolean; injected: boolean; reason?: string; output: Record<string, unknown> | null };

export function runPreCompactHook(opts?: {
  stdinText?: string;
  dbPath?: string;
  projectKey?: string;
  sessionId?: string;
  maxTokens?: number;
}): { ok: boolean; injected: boolean; reason?: string; output: Record<string, unknown> | null };

export function runInitCommand(opts?: {
  client: "claude-code" | "claude" | "cursor" | string;
  cwd?: string;
  dbPath?: string;
  apply?: boolean;
}): {
  ok: boolean;
  client: string;
  mode: "dry-run" | "apply";
  targetPath: string;
  changed: boolean;
  applied: boolean;
  alreadyConfigured?: boolean;
  preview: string;
};

export function shellQuoteIfNeeded(p: string, platform?: NodeJS.Platform): string;

// inspect.mjs
export function collectInspectSnapshot(opts?: {
  dbPath?: string;
  projectKey?: string;
  sessionId?: string;
}): Record<string, unknown>;

export function formatInspectTerminal(snap: Record<string, unknown>): string;

export function startInspectWebServer(opts?: {
  dbPath?: string;
  projectKey?: string;
  sessionId?: string;
  port?: number;
}): Promise<{
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}>;

// protocol.mjs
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
