/** Exact subpath declarations for @resido/core/llm-distill. */
export type { MemoryItem, DistillCompleteRequest, DistillCompleteResult, DistillCompleteFn } from "./index.d.ts";
export { distillWithLlm } from "./index.d.ts";
export const DEFAULT_LLM_DISTILL_CONFIG: Readonly<Record<string, unknown>>;
export function readLlmDistillConfig(bridgeDir?: string | null, config?: Record<string, unknown>): Record<string, unknown>;
export function writeLlmDistillConfig(bridgeDir: string, patch: Record<string, unknown>): Record<string, unknown>;
export function buildDistillInput(shadow: Record<string, unknown>, eventAt: (seq: number) => unknown, maxInputChars?: number, extra?: Record<string, unknown> | null): Record<string, unknown>;
export function parseDistillJson(rawText: string, validSeqs?: number[] | null): Record<string, unknown>;
export function parseDeltaDistillJson(rawText: string, deltaCatalog?: unknown[], validSeqs?: number[] | null, deltaHidden?: unknown[]): Record<string, unknown>;

// Wave 11 G9 parity declarations (strictly typed, zero any)
export const LLM_DISTILL_TAG: string;
export const OFFICIAL_PRESERVED_TAG: string;
export function buildOfficialEnhancedWorkingSet(officialEvent: unknown, ckWorkingSet: string): string | null;
export function effectiveLlmDistillSwitch(bridgeDir?: string | null, config?: Record<string, unknown>): boolean;
export function enrichParsedSeqs(parsed: Record<string, unknown>, seqEntries: Array<Record<string, unknown>>): Record<string, unknown>;
export function extractMustKeepSection(workingSet: string): string;
export function listAvailableModels(
  llm: { listProviders?: () => Promise<Array<{ id: string }>>; listModels?: (providerId: string) => Promise<Array<{ id: string; name?: string }>> } | null | undefined,
  opts?: { timeoutMs?: number },
): Promise<{ ok: boolean; models: Array<{ provider: string; model: string; label: string }>; error?: string }>;
export function matchItemSeqs(itemText: string, seqEntries: Array<Record<string, unknown>>, maxSeqs?: number): number[];
export function renderDistilledWorkingSet(parsed: Record<string, unknown>, ckWorkingSet: string, extra?: Record<string, unknown> | null): string;
export function selectDistillControls(
  controls: Record<string, unknown> | null | undefined,
  modelInfo: Record<string, unknown> | null | undefined,
  defaultMaxTokens?: number,
): Record<string, unknown>;
