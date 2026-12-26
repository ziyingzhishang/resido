/** Exact subpath declarations for @resido/core/paths. */
export { defaultDataRoot, resolveDataRoot, defaultBridgeDir } from "./index.d.ts";
export interface DataRootProbeResult {
  dbFiles?: Array<{ dir: string; dbFile: string }>;
  dirs?: string[];
  fallbackDir?: string | null;
  cacheKey?: string;
}
export type DataRootProbeFn = (homeDir: string, env: Record<string, string | undefined>) => DataRootProbeResult | null;
export function registerDataRootProbe(probeFn: DataRootProbeFn): () => void;
export function clearDataRootCache(): void;
export function dataPath(bridgeDir?: string | null, ...parts: string[]): string;
export function auditLogPath(bridgeDir?: string | null, env?: Record<string, string | undefined>): string;
