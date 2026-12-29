/** Exact subpath declarations for @resido/core/workset. */
export type { MemorySlot, MemoryItem } from "./index.d.ts";
export { DEFAULT_WORKSET_MAX_TOKENS, normalizeSlotName, renderWorkingSet, estimateWorksetTokens } from "./index.d.ts";

// Wave 11 G9 parity declarations
export const DEFAULT_SLOT_CAPS: Readonly<Record<string, any>>;
export const LOCKED_HEADER: string;
export const SLOT_ALIAS_MAP: Readonly<Record<string, any>>;
export const SLOT_META: ReadonlyArray<any>;
export function buildFallbackWorkingSet(...args: any[]): any;
export function prependDeterministicGuards(...args: any[]): any;
