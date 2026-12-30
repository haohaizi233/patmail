export const DEFAULT_EXCLUDED_DIRS: ReadonlySet<string>
export const SENSITIVE_ROOT_DIRS: ReadonlySet<string>
export const SENSITIVE_FILE_PATTERNS: readonly RegExp[]
export function toPosixPath(value: string): string
export function normalizeRelPath(rootDir: string, absPath: string): string
export function assertWithinRoot(rootDir: string, targetPath: string): string
export function isSensitiveFileName(fileName: string): boolean
export function scanTextForSensitivePatterns(
  text: string,
  extraSentinels?: readonly string[],
): Array<{ code: string }>
export function escapeCsvCell(value: unknown): string
export function escapeMarkdownCell(value: unknown): string
export function canonicalizeValue<T>(value: T): T
export function canonicalJson(value: unknown, indent?: number): string
export function sha256Hex(text: string): string
