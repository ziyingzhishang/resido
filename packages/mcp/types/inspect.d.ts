/** TypeScript declarations for @resido/mcp/inspect (`./lib/inspect.mjs`). */
import type { Server } from "node:http";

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
  server: Server;
  close(): Promise<void>;
}>;
