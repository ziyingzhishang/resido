/** Exact subpath declarations for @resido/core/execution. */
export { reduceExecutionState, extractExecutionStateFromWorkingSet } from "./index.d.ts";
export function normalizeExecutionItems(raw: unknown): Array<Record<string, unknown>>;
export function countExecutionItems(items: Array<Record<string, unknown>>): Record<string, number>;
export function ensureExecutionStateMaterialized(
  workingSetText: string,
  state: Record<string, unknown> | null,
  opts?: Record<string, unknown>,
): string;

// Wave 11 G9 parity declarations
export const DEFAULT_EXECUTION_STATE_MAX_TOKENS: number;
export const EXECUTION_ALL_DONE_TAG: string;
export const EXECUTION_STATE_HEADER: string;
export const RESIDO_EXEC_META_PREFIX: string;
export const RESIDO_EXEC_META_SUFFIX: string;
export const VALID_TOOL_CLASSES: ReadonlyArray<any>;
export function extractExecutionUpdateFromEvent(...args: any[]): any;
export function extractToolCallsFromEvent(...args: any[]): any;
export function formatExecutionMetaComment(...args: any[]): any;
export function formatExecutionStateSection(...args: any[]): any;
export function formatExecutionToolCallsSummary(...args: any[]): any;
export function isExecutionToolName(...args: any[]): any;
export function matchToolPattern(...args: any[]): any;
export function normalizeTaskStatus(...args: any[]): any;
export function normalizeToolClassOverrides(...args: any[]): any;
export function parseExecutionMetaComment(...args: any[]): any;
export function parseExecutionStateFromCheckpointText(...args: any[]): any;
export function resolveToolClassOverride(...args: any[]): any;
