export interface Chrome108VerifyResult {
  ok: boolean
  generatedAt: string
  distDir: string
  minimumChromeVersion: string | null
  checkedFiles: number
  problems: string[]
  records: string[]
}

export function verifyChrome108Dist(distDir: string): Chrome108VerifyResult
