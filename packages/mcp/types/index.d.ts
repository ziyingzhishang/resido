/**
 * TypeScript declarations for @resido/mcp root entrypoint (`./lib/server.mjs`).
 * Subpaths (`./handlers`, `./hooks`, `./inspect`, `./protocol`) have their own exact declarations.
 */
import type { Readable, Writable } from "node:stream";
import type { ResidoMcpOptions, ResidoMcpHandlers } from "./handlers.d.ts";

export type { ResidoMcpOptions, ResidoMcpHandlers };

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
export function createResidoMcpServer(opts?: ResidoMcpOptions): ResidoMcpServer;
