/** Exact subpath declarations for @resido/core/mustkeep. */
export interface MustKeepProvider {
  readMustKeep(opts?: Record<string, unknown>): Record<string, unknown>;
  readRecentSettledTasks?(opts?: Record<string, unknown>): { lines: string[]; text: string };
  resolveSessionCwd?(sessionId: string, opts?: Record<string, unknown>): string;
}

export function setDefaultMustKeepProvider(provider: MustKeepProvider | null): MustKeepProvider | null;
export function getDefaultMustKeepProvider(): MustKeepProvider | null;
export function createMustKeepResolver(provider: MustKeepProvider): Required<MustKeepProvider>;
export function readMustKeep(opts?: Record<string, unknown>): Record<string, unknown>;
export function readRecentSettledTasks(opts?: Record<string, unknown>): { lines: string[]; text: string };
export function clearMustKeepCache(): void;

// Wave 11 G9 parity declarations
export const MUSTKEEP_HEADER: string;
export const PEER_MUSTKEEP_HEADER: string;
