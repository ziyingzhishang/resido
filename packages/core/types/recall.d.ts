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

// Wave 11 G9 parity declarations
export const LEGACY_RECALL_OPEN_TAG: string;
export const RECALL_CLOSE_TAG: string;
export const RECALL_OPEN_TAG: string;
export function buildFocusHint(...args: any[]): any;
export function buildRecallUserMessage(...args: any[]): any;
export function cosineSimilarity(...args: any[]): any;
export function countCitedItems(...args: any[]): any;
export function evaluatePushRecallAsync(...args: any[]): any;
export function extractCodeAnchors(...args: any[]): any;
export function extractToolDiscoveryCue(...args: any[]): any;
export function findCitedItemIds(...args: any[]): any;
export function formatRecallBlock(...args: any[]): any;
export function fuseRrfRanks(...args: any[]): any;
export function isContinuationCue(...args: any[]): any;
export function messageText(...args: any[]): any;
