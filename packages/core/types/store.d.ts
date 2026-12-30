/** Exact subpath declarations for @resido/core/store. */
export type { MemorySlot, MemoryScope, MemoryStatus, MemoryItem, MemoryConflictResult, OpenStoreOptions, ResidoStore } from "./index.d.ts";
export {
  VALID_SLOTS,
  VALID_SCOPES,
  VALID_STATUSES,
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

// Wave 11 G9 parity declarations
export function effectiveV2Switch(...args: any[]): any;
export function isEphemeralTurnDirective(...args: any[]): any;
export function memorySimilarity(...args: any[]): any;
export function normalizeTags(...args: any[]): any;

// Wave 14 hygiene declarations
export function isSingleSessionTaskDirective(text: string): boolean;
export function diagnoseMemoryHygiene(...args: any[]): any;
export function applyMemoryHygiene(...args: any[]): any;

// Wave 15 doctor declarations
export function runStoreDoctor(...args: any[]): any;
export function formatDoctorTerminal(...args: any[]): string;
