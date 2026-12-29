/** Exact subpath declarations for @resido/core/media. */
export { inspectEventMedia, selectOffloadableToolImagesFromEvents, formatEventTextWithMedia } from "./index.d.ts";

// Wave 11 G9 parity declarations
export const DEFAULT_IMAGE_TOKENS: number;
export const DEFAULT_MEDIA_OFFLOAD_CONFIG: Readonly<Record<string, any>>;
export const OFFLOADED_IMAGE_TOKENS: number;
export function estimateImageTokens(...args: any[]): any;
export function eventHasActiveImage(...args: any[]): any;
export function extractEventContent(...args: any[]): any;
export function formatImagePlaceholder(...args: any[]): any;
export function inspectMediaBlock(...args: any[]): any;
