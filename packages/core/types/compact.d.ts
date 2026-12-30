/** Exact subpath declarations for @resido/core/compact. */
export { selectShadowSpan, selectSubTurnShadowSpan, isCheckpointEvent, isRealUserEvent } from "./index.d.ts";
export function eventDelta(ev: unknown): number;
export function registerInternalSessionMatcher(fn: (sessionOrId: unknown) => boolean): () => void;
export function isInternalSystemSession(sessionOrId: unknown): boolean;
export function resolveDynamicKeepTurns(
  events: unknown[],
  turnStarts: number[],
  opts?: Record<string, unknown>,
): { keepTurns: number; dynamicApplied: boolean; tailTokens: number };

// Wave 11 G9 parity declarations (strictly typed, zero any)
export const CHECKPOINT_PREAMBLE: string;
export const DISTILL_PROVIDER: string;
export const LEGACY_DISTILL_PROVIDER: string;
export const RESIDO_META_PREFIX: string;
export const RESIDO_META_SUFFIX: string;
export const SUMMARY_CLOSE_TAG: string;
export const SUMMARY_OPEN_TAG: string;
export function buildCheckpointContent(workingSet: string): string;
export function buildCheckpointMessage(
  compactionId: string,
  workingSet: string,
  msgId: string,
  focusId?: string | null,
  residoMeta?: Record<string, unknown> | null,
): Record<string, unknown>;
export function buildSummaryBlocks(workingSet: string): Array<{ type: string; text: string }>;
export function formatResidoMetaComment(meta: Record<string, unknown> | null | undefined): string;
export function isContextLedgerCheckpointEvent(ev: unknown): boolean;
export function isResidoCheckpointEvent(ev: unknown): boolean;
export function makeCompactionId(): string;
export function parseResidoMetaComment(text: string): Record<string, unknown> | null;
