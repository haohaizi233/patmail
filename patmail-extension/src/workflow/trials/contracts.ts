// Pure contracts for Phase 14.8 Controlled Trial & Sandbox Verification.
// Strictly separated from CompiledWorkflowPlan and business execution executors.

import type { DesignBindingV1, DesignInputV1, DesignSourceProvenance } from '../designs/contracts'

export const TRIAL_PLAN_SCHEMA_VERSION = 1
export const TRIAL_POLICY_VERSION = '2027-01-02.v1'
export const TRIAL_FIXTURE_VERSION = 'synthetic.v1'
export const TRIAL_PROTOCOL_VERSION = 1

/**
 * Execution mode for a single capability inside a controlled trial.
 * Default-deny: any capability/version not explicitly admitted is rejected.
 */
export type TrialCapabilityMode =
  | 'pure-local'
  | 'fixture'
  | 'artifact-preview'
  | 'manual-pause'

export interface TrialPolicyEntry {
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly enabled: boolean
  readonly mode: TrialCapabilityMode
  readonly executorKey: string
  readonly effectSet: readonly string[]
  readonly testRef: string
  readonly reason: string
  readonly fixtureId?: string
  readonly requiresHumanConfirm?: boolean
  readonly defaultOutputSummary: string
}

export interface TrialPolicySnapshot {
  readonly policyVersion: string
  readonly defaultDecision: 'deny'
  readonly entries: readonly TrialPolicyEntry[]
}

export type TrialDiagnosticSeverity = 'error' | 'warning' | 'info'

export interface TrialDiagnostic {
  readonly code: string
  readonly severity: TrialDiagnosticSeverity
  readonly message: string
  readonly stepId?: string
  readonly capabilityId?: string
  readonly field?: string
}

export interface TrialCompiledStep {
  readonly index: number
  readonly stepId: string
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly title: string
  readonly mode: TrialCapabilityMode
  readonly dependsOn: readonly string[]
  readonly bindings: Readonly<Record<string, DesignBindingV1>>
  readonly declaredOutputItemFields?: Readonly<Record<string, readonly string[]>>
  readonly fixtureId?: string
  readonly requiresHumanConfirm: boolean
}

/**
 * Isolated TrialPlan compiled strictly from a saved DesignVersion.
 * Intentionally carries NO trustedContext, NO allowWrite, NO executors, and NO business URLs.
 */
export interface TrialPlan {
  readonly kind: 'ocean-trial-plan'
  readonly schemaVersion: typeof TRIAL_PLAN_SCHEMA_VERSION
  readonly policyVersion: string
  readonly fixtureVersion: string
  readonly executionAllowed: false
  readonly trialOnly: true
  readonly scopeKey: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly contentDigest: string
  readonly title: string
  readonly source: DesignSourceProvenance
  readonly inputs: readonly DesignInputV1[]
  readonly steps: readonly TrialCompiledStep[]
  readonly fixtureIds: readonly string[]
  readonly hasManualPause: boolean
  readonly hasArtifactPreview: boolean
  readonly hasFixtureSteps: boolean
  readonly runnable: boolean
  readonly planDigest: string
  readonly diagnostics: readonly TrialDiagnostic[]
  readonly createdAt: string
}

export type TrialRunStatus =
  | 'ready'
  | 'running'
  | 'waiting_confirmation'
  | 'succeeded'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'timed_out'
  | 'revoked'
  | 'interrupted'
  | 'rejected'

export type TrialStepStatus =
  | 'pending'
  | 'running'
  | 'waiting_confirmation'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'skipped'

export interface TrialArtifactPreview {
  readonly kind: 'xlsx-preview'
  readonly filename: string
  readonly sheetName: string
  readonly rowCount: number
  readonly columnCount: number
  readonly columns: readonly string[]
  readonly bytesGenerated: 0
  readonly downloaded: false
}

export interface TrialStepTrace {
  readonly stepId: string
  readonly index: number
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly title: string
  readonly mode: TrialCapabilityMode
  readonly status: TrialStepStatus
  readonly startedAt: string | null
  readonly finishedAt: string | null
  readonly durationMs: number | null
  readonly inputSummary: string
  readonly outputSummary: string
  readonly outputSample: unknown
  readonly outputBytes: number
  readonly artifactPreview?: TrialArtifactPreview
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly truncated?: boolean
}

export interface TrialManualPrompt {
  readonly stepId: string
  readonly title: string
  readonly promptToken: string
  readonly note: string
  readonly requestedAt: string
  readonly expiresAt: string
}

export interface TrialRunSummary {
  readonly runId: string
  readonly designId: string
  readonly designVersion: number
  readonly contentDigest: string
  readonly policyVersion: string
  readonly fixtureVersion: string
  readonly status: TrialRunStatus
  readonly startedAt: string | null
  readonly finishedAt: string | null
  readonly durationMs: number | null
  readonly completedSteps: number
  readonly totalSteps: number
  readonly retainedBytes: number
  readonly peakRetainedBytes?: number
  readonly zeroBusinessWrites: true
  readonly zeroRealRequests: true
  readonly zeroDownloads: true
  readonly steps: readonly TrialStepTrace[]
  readonly artifactPreviews: readonly TrialArtifactPreview[]
  readonly diagnostics: readonly TrialDiagnostic[]
  readonly terminationReason?: string
}

export interface TrialGraphLocateStepRef {
  readonly stepId: string
  readonly title: string
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly status: TrialStepStatus
}

export interface TrialGraphLocateTarget {
  readonly mode: 'trial-path'
  readonly runId: string
  readonly designId: string
  readonly designVersion: number
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly capabilityIds: readonly string[]
  readonly stepStatuses: Readonly<Record<string, TrialStepStatus>>
  readonly steps?: readonly TrialGraphLocateStepRef[]
  readonly failedStepId?: string
  readonly label: string
}
