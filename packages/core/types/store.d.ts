/** Exact subpath declarations for @resido/core/store. */
export type { MemorySlot, MemoryScope, MemoryStatus, MemoryItem, MemoryConflictResult, OpenStoreOptions, ResidoStore } from "./index.d.ts";
export {
  VALID_SLOTS,
  VALID_SCOPES,
  VALID_STATUSES,
  EPHEMERAL_ENTITY_SLOTS,
  DEFAULT_RETENTION_CONFIG,
  resolveDefaultDbPath,
  openStore,
  createMemoryStorePort,
  closeAllStores,
  redactSecrets,
  normalizeProjectKey,
  looksLikeHardConstraint,
  detectMemoryConflict,
} from "./index.d.ts";

// Wave 11 G9 parity declarations (strictly typed, zero any)
export function effectiveV2Switch(): boolean;
export function isEphemeralTurnDirective(text: string): boolean;
export function memorySimilarity(a: string, b: string): number;
export function normalizeTags(tags: unknown, maxCount?: number): string[];

// Wave 14 hygiene declarations
export function isSingleSessionTaskDirective(text: string): boolean;
export function diagnoseMemoryHygiene(db: unknown, opts?: { projectKey?: string | null; limit?: number; summaryOnly?: boolean }): Record<string, unknown>;
export function applyMemoryHygiene(
  db: unknown,
  opts?: { projectKey?: string | null; apply?: boolean; limit?: number; now?: number },
  hooks?: Record<string, unknown>,
): Record<string, unknown>;

// Wave 15 doctor declarations
export function runStoreDoctor(opts?: {
  store?: ResidoStore | null;
  bridgeDir?: string | null;
  dataRoot?: string | null;
  dbPath?: string | null;
}): Record<string, unknown>;
export function formatDoctorTerminal(report: Record<string, unknown>): string;
