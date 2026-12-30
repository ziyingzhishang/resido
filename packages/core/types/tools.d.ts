/**
 * TypeScript declarations for @resido/core/tools.
 */

import type { ResidoStore } from "./index.d.ts";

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
  store: ResidoStore;
  gateState?: string;
  readMustKeep?: () => Record<string, unknown>;
  signal?: AbortSignal | null;
}): ToolTextResult;

export function executeReport(opts?: {
  store: ResidoStore;
  args?: Record<string, unknown>;
  sessionId?: string;
  cwd?: string | null;
  readMustKeep?: (opts?: Record<string, unknown>) => Record<string, unknown>;
  renderWorkingSet?: (opts?: Record<string, unknown>) => { text?: string; [key: string]: unknown };
  readColdDigest?: (() => Promise<Record<string, unknown> | null>) | null;
  signal?: AbortSignal | null;
}): Promise<ToolTextResult>;

export function executeRecall(opts?: {
  store: ResidoStore;
  args?: Record<string, unknown>;
  sessionId?: string;
  cwd?: string | null;
  signal?: AbortSignal | null;
}): ToolTextResult;

export function executeLive(opts?: {
  store: ResidoStore;
  sessionId?: string;
  cwd?: string | null;
  readMustKeep?: (opts?: Record<string, unknown>) => Record<string, unknown>;
  renderWorkingSet?: (opts?: Record<string, unknown>) => { text?: string; [key: string]: unknown };
  signal?: AbortSignal | null;
}): ToolTextResult;

export function executeIngest(opts?: {
  args?: Record<string, unknown>;
  adoptColdSession?: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  signal?: AbortSignal | null;
}): Promise<ToolTextResult>;

export function executeWorkset(opts?: {
  store: ResidoStore;
  args?: Record<string, unknown>;
  sessionId?: string;
  cwd?: string | null;
  signal?: AbortSignal | null;
}): ToolTextResult;

export function executeResult(opts?: {
  store: ResidoStore;
  args?: Record<string, unknown>;
  sessionId?: string;
  cwd?: string | null;
  signal?: AbortSignal | null;
}): ToolTextResult;
