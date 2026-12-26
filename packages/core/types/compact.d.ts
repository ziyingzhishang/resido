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
