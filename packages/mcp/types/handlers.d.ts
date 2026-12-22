/** TypeScript declarations for @resido/mcp/handlers (`./lib/handlers.mjs`). */
export interface ResidoMcpOptions {
  dbPath?: string;
  projectKey?: string;
  cwd?: string;
  sessionId?: string;
  maxTokens?: number;
  handlers?: ResidoMcpHandlers;
}

export interface ResidoMcpHandlers {
  store: Record<string, unknown>;
  tools: Array<Record<string, unknown>>;
  resources: Array<Record<string, unknown>>;
  prompts: Array<Record<string, unknown>>;
  callTool(name: string, args?: Record<string, unknown>): Record<string, unknown>;
  readResource(uri: string): { uri: string; mimeType: string; text: string };
  getPrompt(name: string, args?: Record<string, unknown>): Record<string, unknown>;
  close(): void;
}

export const DEFAULT_DB_PATH: string;
export const MCP_VERSION: string;
export const TOOLS: ReadonlyArray<Record<string, unknown>>;
export function createResidoMcpHandlers(opts?: ResidoMcpOptions): ResidoMcpHandlers;
