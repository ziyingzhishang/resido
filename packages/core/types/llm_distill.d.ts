/** Exact subpath declarations for @resido/core/llm-distill. */
export type { MemoryItem, DistillCompleteRequest, DistillCompleteResult, DistillCompleteFn } from "./index.d.ts";
export { distillWithLlm } from "./index.d.ts";
export const DEFAULT_LLM_DISTILL_CONFIG: Readonly<Record<string, unknown>>;
export function readLlmDistillConfig(bridgeDir?: string | null, config?: Record<string, unknown>): Record<string, unknown>;
export function writeLlmDistillConfig(bridgeDir: string, patch: Record<string, unknown>): Record<string, unknown>;
export function buildDistillInput(shadow: Record<string, unknown>, eventAt: (seq: number) => unknown, maxInputChars?: number, extra?: Record<string, unknown> | null): Record<string, unknown>;
export function parseDistillJson(rawText: string, validSeqs?: number[] | null): Record<string, unknown>;
export function parseDeltaDistillJson(rawText: string, deltaCatalog?: unknown[], validSeqs?: number[] | null, deltaHidden?: unknown[]): Record<string, unknown>;

// Wave 11 G9 parity declarations
export const LLM_DISTILL_TAG: string;
export const OFFICIAL_PRESERVED_TAG: string;
export function buildOfficialEnhancedWorkingSet(...args: any[]): any;
export function effectiveLlmDistillSwitch(...args: any[]): any;
export function enrichParsedSeqs(...args: any[]): any;
export function extractMustKeepSection(...args: any[]): any;
export function listAvailableModels(...args: any[]): any;
export function matchItemSeqs(...args: any[]): any;
export function renderDistilledWorkingSet(...args: any[]): any;
export function selectDistillControls(...args: any[]): any;
