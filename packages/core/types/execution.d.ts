/** Exact subpath declarations for @resido/core/execution. */
export { reduceExecutionState, extractExecutionStateFromWorkingSet } from "./index.d.ts";
export function normalizeExecutionItems(raw: unknown): Array<Record<string, unknown>>;
export function countExecutionItems(items: Array<Record<string, unknown>>): Record<string, number>;
export function ensureExecutionStateMaterialized(
  workingSetText: string,
  state: Record<string, unknown> | null,
  opts?: Record<string, unknown>,
): string;
