export const RATCHET_SCHEMA_VERSION: number

export interface Diagnostic {
  /** 仓库相对路径（指纹 v2 身份必填；basename 不参与身份） */
  path: string
  code: string
  message: string
  /** 展示用：basename 派生字段，不参与指纹 */
  basename?: string
  sourceLine: string
}

export function diagnosticFingerprint(d: Diagnostic, occurrence?: number): string
export function fingerprintSet(diagnostics: Diagnostic[]): Set<string>
export function compareFingerprints(
  currentSet: Set<string>,
  baselineSet: Set<string>,
): { newDiagnostics: string[]; fixedDiagnostics: string[]; pass: boolean; strictlyDecreasing: boolean | null }
export function describe(d: Diagnostic): string
export function baselineIntegrity(fingerprints: readonly string[]): string

/** 基线完整性校验输入（宽松形态：损坏/篡改的基线也要能被检查而不是抛解析错误） */
export interface BaselineLike {
  schemaVersion?: number
  tool?: string
  count?: number
  fingerprints?: unknown
  details?: unknown
  meta?: { integrity?: string; [key: string]: unknown }
  [key: string]: unknown
}

export function verifyBaselineIntegrity(baseline: BaselineLike): string[]
