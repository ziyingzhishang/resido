/** TypeScript declarations for @resido/mcp/hooks (`./lib/hooks.mjs`). */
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
