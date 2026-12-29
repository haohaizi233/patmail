export interface ScreenshotPageDef {
  slug: string
  route: string
}

export interface ExtraScreenshotDef {
  slug: string
  route: string
  viewport: string
}

export interface ObservabilityGateManifest {
  schemaVersion: number
  catalogPath: string
  scenarioContractsPath: string
  syntheticWorkflowIds: readonly string[]
  extraRequiredBrowserWorkflows: readonly string[]
  minScenarioContractCount: number
  r52f: {
    requiredArtifacts: readonly string[]
  }
  phase12_1: {
    artifactsSubdir: string
    requiredArtifacts: readonly string[]
    screenshotViewports: readonly string[]
    screenshotPages: readonly ScreenshotPageDef[]
    extraScreenshots: readonly ExtraScreenshotDef[]
    minScreenshotBytes: number
  }
}

export function verifyR52fArtifacts(
  artifactsDir: string,
  expectedSha: string,
  manifest: ObservabilityGateManifest,
): { ok: boolean; checked: number; errors: string[] }

export function verifyPhase121Artifacts(
  artifactsDir: string,
  expectedSha: string,
  manifest: ObservabilityGateManifest,
): { ok: boolean; checkedArtifacts: number; checkedScreenshots: number; errors: string[] }

export function verifyObservabilityGate(options: {
  artifactsDir: string
  expectedSha: string
  manifest: ObservabilityGateManifest
}): {
  ok: boolean
  r52f: { ok: boolean; checked: number; errors: string[] }
  phase121: { ok: boolean; checkedArtifacts: number; checkedScreenshots: number; errors: string[] }
  errors: string[]
}
