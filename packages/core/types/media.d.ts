/** Exact subpath declarations for @resido/core/media. */
export { inspectEventMedia, selectOffloadableToolImagesFromEvents, formatEventTextWithMedia } from "./index.d.ts";

// Wave 11 G9 parity declarations (strictly typed, zero any)
export const DEFAULT_IMAGE_TOKENS: number;
export const DEFAULT_MEDIA_OFFLOAD_CONFIG: Readonly<Record<string, unknown>>;
export const OFFLOADED_IMAGE_TOKENS: number;
export function estimateImageTokens(meta: Record<string, unknown> | null | undefined): number;
export function eventHasActiveImage(ev: unknown, opts?: Record<string, unknown>): boolean;
export function extractEventContent(ev: unknown, opts?: Record<string, unknown>): unknown;
export function formatImagePlaceholder(meta: Record<string, unknown> | null | undefined, opts?: Record<string, unknown>): string;
export function inspectMediaBlock(block: unknown): Record<string, unknown> | null;
