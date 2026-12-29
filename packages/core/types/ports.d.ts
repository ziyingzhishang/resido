/** Exact subpath declarations for @resido/core/ports. */
import type { DistillCompleteFn, ResidoStore } from "./index.d.ts";

export interface HostCapabilities {
  readonly surfaceReplace: boolean;
  readonly intraTurnPrune: boolean;
  readonly imageOffload: boolean;
  readonly liveSystemContext: boolean;
  readonly pushRecall: boolean;
  readonly subagentLifecycle: boolean;
  readonly overflowRecovery: boolean;
  readonly nativeCommands: boolean;
  readonly nativeProjections: boolean;
  readonly [key: string]: boolean;
}

export interface StoragePathPort {
  resolveDataRoot(bridgeDir?: string | null, env?: Record<string, string | undefined>): string;
  defaultDataRoot?(homeDir?: string, env?: Record<string, string | undefined>): string;
}

export interface SessionContextPort {
  getSessionId(session: unknown): string;
  getSessionCwd?(sessionOrId: unknown): string;
  getSessionTitle?(sessionOrId: unknown): string;
  getParentSessionId?(session: unknown): string | null;
  isInternalSession?(sessionOrId: unknown): boolean;
}

export interface AuthoritySourcePort {
  readMustKeep(opts?: Record<string, unknown>): Record<string, unknown>;
  readRecentSettledTasks?(opts?: Record<string, unknown>): { lines: string[]; text: string };
  resolveSessionCwd?(sessionId: string, opts?: Record<string, unknown>): string;
}

export interface TokenSessionMeasurement {
  readonly pressureTokens: number;
  readonly contextWindow: number | null;
  readonly surfaceTokens?: number;
  readonly surfaceDeltaTokens?: number;
  readonly nodes?: ReadonlyArray<Record<string, unknown>> | null;
  readonly basis: string;
}

export interface TokenMeterPort {
  isAvailable?(): boolean;
  measureSession(session: unknown): TokenSessionMeasurement | null;
  estimateEvent(ev: unknown, session?: unknown): number | null;
  resolveContextWindow?(session: unknown): { contextWindow: number; source: string } | null;
}

export interface DistillModelPort {
  complete: DistillCompleteFn;
  listModels?(): Promise<Array<{ provider: string; model: string; label?: string }>>;
}

export interface ContextMutationPort {
  injectContext?(session: unknown, text: string, opts?: Record<string, unknown>): unknown;
  replaceSurfaceSpan?(session: unknown, opts: Record<string, unknown>): unknown;
  pruneToolResults?(session: unknown, opts?: Record<string, unknown>): unknown;
  offloadImages?(session: unknown, opts?: Record<string, unknown>): unknown;
}

export type MemoryStorePort = Pick<ResidoStore, "listMemories" | "createMemory"> & Partial<ResidoStore>;

export interface HostStatePort {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete?(key: string): void;
}

export interface EmbeddingPort {
  isAvailable?(): boolean;
  readonly dimensions?: number;
  readonly modelId?: string;
  embed(texts: ReadonlyArray<string>, opts?: { signal?: AbortSignal }): Promise<number[][]>;
}

export interface ResidoHostAdapter {
  readonly host: string;
  readonly capabilities: HostCapabilities;
  readonly storagePath: StoragePathPort | null;
  readonly sessionContext: SessionContextPort | null;
  readonly authoritySource: AuthoritySourcePort;
  readonly tokenMeter: TokenMeterPort;
  readonly distillModel: DistillModelPort | null;
  readonly contextMutation: ContextMutationPort | null;
  readonly memoryStore: MemoryStorePort | null;
  readonly hostState: HostStatePort | null;
  readonly embedding: EmbeddingPort | null;
}

export interface HostAdapterSpec {
  host: string;
  capabilities?: Partial<HostCapabilities>;
  storagePath?: StoragePathPort | null;
  sessionContext?: SessionContextPort | null;
  authoritySource?: AuthoritySourcePort | null;
  tokenMeter?: TokenMeterPort | null;
  distillModel?: DistillModelPort | null;
  contextMutation?: ContextMutationPort | null;
  memoryStore?: MemoryStorePort | null;
  hostState?: HostStatePort | null;
  embedding?: EmbeddingPort | null;
}

export const DEFAULT_HOST_CAPABILITIES: HostCapabilities;
export function createNoopTokenMeterPort(): TokenMeterPort;
export function createNoopAuthoritySourcePort(): Required<AuthoritySourcePort>;
export function validateHostAdapter(adapter: unknown): ResidoHostAdapter;
export function createHostAdapter(spec: HostAdapterSpec): ResidoHostAdapter;

// Wave 11 G9 parity declarations
export function createNoopEmbeddingPort(): Required<EmbeddingPort>;
