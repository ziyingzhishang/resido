export interface TemporalIntent {
  asksBefore: boolean;
  afterDate: number;
  beforeDate: number;
  asksLatest: boolean;
}

export interface BiTemporalRecallResult {
  intent: TemporalIntent;
  matched: boolean;
  rows: Record<string, unknown>[];
  suppressFactKeys: string[];
}

export function normalizeDateKey(dateStr: string): number;
export function normalizeEventTimeIso(val: string | number | null | undefined): string | null;
export function normalizeFactKey(raw: string | null | undefined): string | null;
export function groundEventTime(rawEventTime: string | number | null | undefined, sourceText?: string | null): string | null;
export function extractEntities(text: string): string[];
export function detectTemporalIntent(question: string): TemporalIntent;
export function extractSupersededValueTokens(oldContent: string, newContent: string): string[];
export function syncMemoryEntities(db: unknown, memoryId: string, content: string, tags?: string | string[]): number;
export function quarantineSupersededEchoes(
  db: unknown,
  opts?: {
    sessionId?: string;
    oldId?: string;
    oldContent?: string;
    newContent?: string;
    newId?: string | null;
    factKey?: string | null;
    validTo?: string | null;
  },
): number;
export function queryEntityGraphRecall(
  db: unknown,
  opts?: { sessionId?: string; projectKey?: string; query?: string; limit?: number },
): Record<string, unknown>[];
export function queryBiTemporalRecall(
  db: unknown,
  opts?: { sessionId?: string; projectKey?: string; query?: string; limit?: number },
): BiTemporalRecallResult;
export function fuseRrfRanks(rankLists: Array<Array<{ id?: string; memory_id?: string; weight?: number }>>, k?: number): Map<string, number>;
export function cosineSimilarity(vecA: number[], vecB: number[]): number;
export function mergeEmbeddingRecallRrf(opts: Record<string, unknown>): Promise<Record<string, unknown>>;

declare const _default: {
  normalizeDateKey: typeof normalizeDateKey;
  normalizeEventTimeIso: typeof normalizeEventTimeIso;
  normalizeFactKey: typeof normalizeFactKey;
  groundEventTime: typeof groundEventTime;
  extractEntities: typeof extractEntities;
  detectTemporalIntent: typeof detectTemporalIntent;
  extractSupersededValueTokens: typeof extractSupersededValueTokens;
  syncMemoryEntities: typeof syncMemoryEntities;
  quarantineSupersededEchoes: typeof quarantineSupersededEchoes;
  queryEntityGraphRecall: typeof queryEntityGraphRecall;
  queryBiTemporalRecall: typeof queryBiTemporalRecall;
  fuseRrfRanks: typeof fuseRrfRanks;
  cosineSimilarity: typeof cosineSimilarity;
  mergeEmbeddingRecallRrf: typeof mergeEmbeddingRecallRrf;
};
export default _default;
