/**
 * TypeScript declarations for @resido/core/tools.
 */

export declare const CORE_TOOL_NAMES: readonly string[];
export declare const ALL_TOOL_NAMES: readonly string[];
export declare const TOOL_OUTPUT_SCHEMAS: Readonly<Record<string, Record<string, unknown>>>;

export interface ToolTextResult {
  ok: boolean;
  aborted?: boolean;
  text: string;
  [key: string]: unknown;
}

export function executeStatus(opts?: {
  store: any;
  gateState?: string;
  readMustKeep?: () => any;
  signal?: AbortSignal | null;
}): ToolTextResult;

export function executeReport(opts?: {
  store: any;
  args?: Record<string, any>;
  sessionId?: string;
  cwd?: string | null;
  readMustKeep?: (opts?: any) => any;
  renderWorkingSet?: (opts?: any) => any;
  readColdDigest?: (() => Promise<any>) | null;
  signal?: AbortSignal | null;
}): Promise<ToolTextResult>;

export function executeRecall(opts?: {
  store: any;
  args?: Record<string, any>;
  sessionId?: string;
  cwd?: string | null;
  signal?: AbortSignal | null;
}): ToolTextResult;

export function executeLive(opts?: {
  store: any;
  sessionId?: string;
  cwd?: string | null;
  readMustKeep?: (opts?: any) => any;
  renderWorkingSet?: (opts?: any) => any;
  signal?: AbortSignal | null;
}): ToolTextResult;

export function executeIngest(opts?: {
  args?: Record<string, any>;
  adoptColdSession?: (opts: any) => Promise<any>;
  signal?: AbortSignal | null;
}): Promise<ToolTextResult>;

export function executeWorkset(opts?: {
  store: any;
  args?: Record<string, any>;
  sessionId?: string;
  cwd?: string | null;
  signal?: AbortSignal | null;
}): ToolTextResult;

export function executeResult(opts?: {
  store: any;
  args?: Record<string, any>;
  sessionId?: string;
  cwd?: string | null;
  signal?: AbortSignal | null;
}): ToolTextResult;
