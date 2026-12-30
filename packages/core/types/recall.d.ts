/** Exact subpath declarations for @resido/core/recall. */
export type { MemoryItem } from "./index.d.ts";
export {
  DEFAULT_RECALL_CONFIG,
  readRecallConfig,
  writeRecallConfig,
  extractCueTokens,
  computeFeedbackMultiplier,
  evaluatePushRecall,
} from "./index.d.ts";

// Wave 11 G9 parity declarations (strictly typed, zero any)
export const LEGACY_RECALL_OPEN_TAG: string;
export const RECALL_CLOSE_TAG: string;
export const RECALL_OPEN_TAG: string;
export function buildFocusHint(opts?: {
  messages?: unknown[];
  lastUserIdx?: number;
  activeMems?: MemoryItem[];
  session?: Record<string, unknown> | null;
}): string;
export function buildRecallUserMessage(recallText: string): Record<string, unknown> | null;
export function cosineSimilarity(vecA: ArrayLike<number>, vecB: ArrayLike<number>): number;
export function countCitedItems(assistantText: string, recalledItems: Array<Record<string, unknown>>): number;
export function evaluatePushRecallAsync(opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
export function extractCodeAnchors(text: string, maxAnchors?: number): string[];
export function extractToolDiscoveryCue(messages?: unknown[], afterIdx?: number, session?: Record<string, unknown> | null): string;
export function findCitedItemIds(assistantText: string, recalledItems: Array<Record<string, unknown>>): string[];
export function formatRecallBlock(items: Array<Record<string, unknown>>): string;
export function fuseRrfRanks(rankLists: Array<Array<{ id?: string; memory_id?: string; weight?: number }>>, k?: number): Map<string, number>;
export function isContinuationCue(text: string): boolean;
export function messageText(m: unknown): string;
