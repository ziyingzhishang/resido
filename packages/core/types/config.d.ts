export const SETTINGS_FILE: "settings.json";
export const SETTINGS_SCHEMA_VERSION: 1;
export const LEGACY_POLICY_FILES: ReadonlyArray<string>;
export const SETTINGS_BOUNDS: Readonly<Record<string, readonly [number, number]>>;

export function boundMap<K, V>(map: Map<K, V>, key: K, val: V, cap?: number): V;
export function boundSet<V>(set: Set<V>, val: V, cap?: number): V;
export function statSig(p: string): string;
export function statMtimeNs(p: string): bigint;
export function atomicWriteFileSync(targetPath: string, text: string): void;
export function readCachedText(p: string, maxEntries?: number): string | null;
export function readCachedJson(p: string, maxEntries?: number): Record<string, unknown> | null;
export function clearConfigCaches(): void;
export function settingsFilePath(bridgeDir?: string | null): string;
export function shouldMirrorLegacyConfig(env?: Record<string, string | undefined>): boolean;
export function readUnifiedSettings(bridgeDir?: string | null): Record<string, unknown>;
export function readSectionMtimeNs(bridgeDir: string | null | undefined, section: string): bigint;
export function writeUnifiedSettings(bridgeDir?: string | null, patch?: Record<string, unknown>): Record<string, unknown>;
export function readConfigSection(
  bridgeDir: string | null | undefined,
  section: string,
  legacySpecs?: Array<{ file: string; kind?: "json" | "text"; mapText?: (raw: string) => unknown }>,
): { raw: unknown; source: string; fromLegacy: boolean };
export function writeConfigSection(
  bridgeDir: string | null | undefined,
  section: string,
  value: unknown,
  opts?: {
    mirror?: boolean;
    legacyFile?: string;
    legacyKind?: "json" | "text";
    legacyText?: string;
    extraLegacyMirrors?: Array<{ file: string; kind?: "json" | "text"; value?: unknown; text?: string }>;
  },
): Record<string, unknown>;
export function detectLegacyConfigFiles(bridgeDir?: string | null): string[];
export function migrateLegacyConfigs(
  bridgeDir?: string | null,
  opts?: { archive?: boolean },
): { ok: boolean; migrated: string[]; archived: string[]; settingsPath: string };
