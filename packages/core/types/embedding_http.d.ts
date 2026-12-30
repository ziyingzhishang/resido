import type { ResidoStore } from "./index.d.ts";

export interface EmbeddingConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  timeoutMs: number;
  maxBatch: number;
  cacheEnabled: boolean;
  updatedAt?: string;
}

export interface HttpEmbeddingPort {
  provider: string;
  modelId: string;
  model: string;
  readonly dimensions: number;
  readonly dims: number;
  isAvailable(): boolean;
  embed(input: string, callOpts?: { signal?: AbortSignal }): Promise<number[] | null>;
  embed(input: string[], callOpts?: { signal?: AbortSignal }): Promise<Array<number[] | null>>;
  embedBatch(texts: string[], callOpts?: { signal?: AbortSignal }): Promise<Array<number[] | null>>;
}

export const DEFAULT_EMBEDDING_CONFIG: Readonly<EmbeddingConfig>;
export function readEmbeddingConfig(bridgeDir?: string | null): EmbeddingConfig;
export function writeEmbeddingConfig(bridgeDir: string | null | undefined, patch?: Partial<EmbeddingConfig>): EmbeddingConfig;
export function ensureEmbeddingCacheTable(db: unknown): boolean;
export function createHttpEmbeddingPort(options?: Partial<EmbeddingConfig> & { apiKey?: string; dimensions?: number; fetchFn?: typeof fetch }): HttpEmbeddingPort;
export function createCachedEmbeddingPort(innerPort: HttpEmbeddingPort, store: ResidoStore | null | undefined, opts?: { db?: unknown }): HttpEmbeddingPort;

declare const _default: {
  DEFAULT_EMBEDDING_CONFIG: typeof DEFAULT_EMBEDDING_CONFIG;
  readEmbeddingConfig: typeof readEmbeddingConfig;
  writeEmbeddingConfig: typeof writeEmbeddingConfig;
  ensureEmbeddingCacheTable: typeof ensureEmbeddingCacheTable;
  createHttpEmbeddingPort: typeof createHttpEmbeddingPort;
  createCachedEmbeddingPort: typeof createCachedEmbeddingPort;
};
export default _default;
