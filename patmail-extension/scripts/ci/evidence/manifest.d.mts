export declare const MANIFEST_SCHEMA_VERSION: number
export declare const MANIFEST_FILENAME: string
export declare function sha256File(filePath: string): string
export declare function listFiles(
  rootDir: string,
  options?: { filter?: (relPath: string) => boolean },
): string[]
export declare function buildManifest(
  rootDir: string,
  jobInstanceId: string,
  options?: { filter?: (relPath: string) => boolean },
): { schemaVersion: number; jobInstanceId: string; files: Array<{ path: string; size: number; sha256: string }> }
export declare function writeManifest(
  rootDir: string,
  jobInstanceId: string,
  options?: { filter?: (relPath: string) => boolean },
): { schemaVersion: number; jobInstanceId: string; files: Array<{ path: string; size: number; sha256: string }> }
export declare function verifyManifest(
  rootDir: string,
  manifest: { schemaVersion?: number; jobInstanceId?: string; files?: Array<{ path: string; size?: number; sha256?: string }> },
  options?: { expectedFiles?: string[] },
): { ok: boolean; violations: string[] }
