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

// Wave 11 G9 parity declarations
export const CHECKPOINT_PREAMBLE: string;
export const DISTILL_PROVIDER: string;
export const LEGACY_DISTILL_PROVIDER: string;
export const RESIDO_META_PREFIX: string;
export const RESIDO_META_SUFFIX: string;
export const SUMMARY_CLOSE_TAG: string;
export const SUMMARY_OPEN_TAG: string;
export function buildCheckpointContent(...args: any[]): any;
export function buildCheckpointMessage(...args: any[]): any;
export function buildSummaryBlocks(...args: any[]): any;
export function formatResidoMetaComment(...args: any[]): any;
export function isContextLedgerCheckpointEvent(...args: any[]): any;
export function isResidoCheckpointEvent(...args: any[]): any;
export function makeCompactionId(...args: any[]): any;
export function parseResidoMetaComment(...args: any[]): any;
