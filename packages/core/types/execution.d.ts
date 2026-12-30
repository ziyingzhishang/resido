/** Exact subpath declarations for @resido/core/execution. */
export { reduceExecutionState, extractExecutionStateFromWorkingSet } from "./index.d.ts";
export function normalizeExecutionItems(raw: unknown): Array<Record<string, unknown>>;
export function countExecutionItems(items: Array<Record<string, unknown>>): Record<string, number>;
export function ensureExecutionStateMaterialized(
  workingSetText: string,
  state: Record<string, unknown> | null,
  opts?: Record<string, unknown>,
): string;

// Wave 11 G9 parity declarations (strictly typed, zero any)
export const DEFAULT_EXECUTION_STATE_MAX_TOKENS: number;
export const EXECUTION_ALL_DONE_TAG: string;
export const EXECUTION_STATE_HEADER: string;
export const RESIDO_EXEC_META_PREFIX: string;
export const RESIDO_EXEC_META_SUFFIX: string;
export const VALID_TOOL_CLASSES: ReadonlyArray<string>;
export function extractExecutionUpdateFromEvent(ev: unknown, seq?: number, opts?: Record<string, unknown>): Record<string, unknown> | null;
export function extractToolCallsFromEvent(ev: unknown, opts?: Record<string, unknown>): Array<Record<string, unknown>>;
export function formatExecutionMetaComment(meta: Record<string, unknown> | null | undefined): string;
export function formatExecutionStateSection(state: Record<string, unknown> | null | undefined, opts?: Record<string, unknown>): string;
export function formatExecutionToolCallsSummary(ev: unknown, opts?: Record<string, unknown>): string;
export function isExecutionToolName(rawName: string, toolClassOverrides?: Record<string, string> | null): boolean;
export function matchToolPattern(toolName: string, pattern: string): boolean;
export function normalizeTaskStatus(raw: unknown): string | null;
export function normalizeToolClassOverrides(raw: unknown): Record<string, string>;
export function parseExecutionMetaComment(text: string): Record<string, unknown> | null;
export function parseExecutionStateFromCheckpointText(text: string): Record<string, unknown> | null;
export function resolveToolClassOverride(rawName: string, overrides?: Record<string, string> | null): string | null;
