/** Exact subpath declarations for @resido/core/workset. */
export type { MemorySlot, MemoryItem } from "./index.d.ts";
export { DEFAULT_WORKSET_MAX_TOKENS, normalizeSlotName, renderWorkingSet, estimateWorksetTokens } from "./index.d.ts";

// Wave 11 G9 parity declarations (strictly typed, zero any)
export const DEFAULT_SLOT_CAPS: Readonly<Record<string, number>>;
export const LOCKED_HEADER: string;
export const CONTINUITY_ANCHOR_LINE: string;
export const SLOT_ALIAS_MAP: Readonly<Record<string, MemorySlot>>;
export const SLOT_META: ReadonlyArray<{ key: MemorySlot; label?: string; title?: string; header?: string }>;
export function buildFallbackWorkingSet(opts: {
  mustKeep?: Record<string, unknown> | null;
  memories?: MemoryItem[];
  executionState?: Record<string, unknown> | null;
  shadow?: Record<string, unknown> | null;
  eventAt?: ((seq: number) => unknown) | null;
}): { text: string; [key: string]: unknown };
export function prependDeterministicGuards(
  officialBody: string,
  opts: {
    mustKeep?: Record<string, unknown> | null;
    memories?: MemoryItem[];
    executionState?: Record<string, unknown> | null;
  },
): string;
