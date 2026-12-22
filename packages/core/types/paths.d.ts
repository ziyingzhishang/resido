/** Exact subpath declarations for @resido/core/paths. */
export { defaultDataRoot, resolveDataRoot, defaultBridgeDir } from "./index.d.ts";
export function dataPath(bridgeDir?: string | null, ...parts: string[]): string;
export function auditLogPath(bridgeDir?: string | null, env?: Record<string, string | undefined>): string;
