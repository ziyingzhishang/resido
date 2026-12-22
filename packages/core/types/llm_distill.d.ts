/** Exact subpath declarations for @resido/core/llm-distill. */
export type { MemoryItem, DistillCompleteRequest, DistillCompleteResult, DistillCompleteFn } from "./index.d.ts";
export { distillWithLlm } from "./index.d.ts";
export const DEFAULT_LLM_DISTILL_CONFIG: Readonly<Record<string, unknown>>;
export function readLlmDistillConfig(bridgeDir?: string | null, config?: Record<string, unknown>): Record<string, unknown>;
export function writeLlmDistillConfig(bridgeDir: string, patch: Record<string, unknown>): Record<string, unknown>;
export function buildDistillInput(shadow: Record<string, unknown>, eventAt: (seq: number) => unknown, maxInputChars?: number, extra?: Record<string, unknown> | null): Record<string, unknown>;
export function parseDistillJson(rawText: string, validSeqs?: number[] | null): Record<string, unknown>;
export function parseDeltaDistillJson(rawText: string, deltaCatalog?: unknown[], validSeqs?: number[] | null, deltaHidden?: unknown[]): Record<string, unknown>;
