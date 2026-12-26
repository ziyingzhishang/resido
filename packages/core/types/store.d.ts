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
