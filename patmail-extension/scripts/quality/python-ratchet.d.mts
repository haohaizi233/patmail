export interface Diagnostic {
  code: string
  message: string
  basename: string
  sourceLine: string
}

export function diagnosticFingerprint(d: Diagnostic, occurrence?: number): string
export function fingerprintSet(diagnostics: Diagnostic[]): Set<string>
export function compareFingerprints(
  currentSet: Set<string>,
  baselineSet: Set<string>,
): { newDiagnostics: string[]; fixedDiagnostics: string[]; pass: boolean }
export function describe(d: Diagnostic): string
