import type { TelemetryEventV1 } from '../telemetry/contracts/events'
import type { ReplayEventProvenance } from '../telemetry/persistence/indexed-db'
import type { OceanLayoutBundle } from './ocean-domain-view.mjs'

export type RuntimePhaseKind =
  | 'visit'
  | 'workflow_start'
  | 'step_start'
  | 'intent_persisted'
  | 'dispatched'
  | 'receipt_received'
  | 'verified'
  | 'step_completed'
  | 'retried'
  | 'recovery'
  | 'skipped'
  | 'pending'
  | 'failed'
  | 'workflow_end'

export type RuntimeMapping = 'direct' | 'ambiguous' | 'unmapped' | 'version_unknown'
export type RuntimeMappingStatus = 'mapped' | 'ambiguous' | 'unmapped'

export interface RuntimeEventIdConflict {
  eventId: string
  installationId: string
  reason: string
}

export interface RuntimeClockAnomaly {
  eventId: string
  installationId: string
  sequence: number
  deltaMs: number
}

export interface RuntimeGap {
  afterStepIndex: number
  realGapMs: number
  compressed: boolean
}

export interface RuntimeStep {
  index: number
  eventId: string
  sequence: number
  installationId: string
  occurredAt: string
  occurredMs: number | null
  startMs: number | null
  endMs: number | null
  durationMs: number | null
  eventType: string
  phaseKind: RuntimePhaseKind
  phaseLabel: string
  severity: string
  outcomeStatus: string
  errorCategory: string | null
  errorCode: string | null
  sideEffectState: string | null
  certainty: string | null
  writeConfirmed: boolean | null
  attemptId: string
  stepId: string | null
  spanId: string | null
  parentSpanId: string | null
  isOrphanSpan: boolean
  capabilityId: string | null
  extensionVersion: string | null
  buildId: string | null
  catalogVersion: string | null
  branchId: string
  parallelWithStepIds: string[]
  mappedNodeId: string | null
  mapping: RuntimeMapping
  mappingStatus: RuntimeMappingStatus
  mappingBasis: string
  unmappedReason: string | null
  candidateNodeIds: string[]
}

export interface RuntimeTimeline {
  workflowId: string
  workflowNodeId: string
  runId: string
  terminalIds: string[]
  isCrossDevice: boolean
  extensionVersion: string | null
  buildId: string | null
  catalogVersion: string | null
  runStatus: string
  runStatusLabel: string
  missingStart: boolean
  missingTerminal: boolean
  conflictingTerminals: boolean
  terminalStatuses: string[]
  truncated: boolean
  partiallyExpired: boolean
  playable: boolean
  totalDurationMs: number | null
  eventCount: number
  duplicateEventsDropped: number
  eventIdConflicts: RuntimeEventIdConflict[]
  clockAnomalies: RuntimeClockAnomaly[]
  orphanSpanCount: number
  gaps: RuntimeGap[]
  visitEventCount: number
  visitEvents: Array<{ eventId: string; occurredAt: string; installationId: string }>
  mappedCount: number
  ambiguousCount: number
  unmappedCount: number
  versionUnknownCount: number
  skippedCount: number
  retryCount: number
  failedCount: number
  firstFailureStepIndex: number
  ownedLinks: Array<{ id: string; source: string; target: string; relation: string }>
  steps: RuntimeStep[]
}

export interface ReplayFrameState {
  stepIndex: number
  currentStep: RuntimeStep | null
  currentNodeId: string | null
  observedNodeIds: string[]
  observedLinkIds: string[]
  failedNodeIds: string[]
  recoveredNodeIds: string[]
  unknownNodeIds: string[]
  unmappedCountSoFar: number
  evidenceByNodeId: Record<string, RuntimeStep[]>
  gapBeforeCurrentMs: number
}

export interface AlignedStepRecord {
  alignKey: string
  stepKey: string
  attemptOrdinal: number
  occurrenceOrdinal: number
  orderIndex?: number
  eventId: string
  eventType: string
  phaseKind: RuntimePhaseKind
  outcomeStatus: string
  durationMs: number | null
  mapping: RuntimeMapping
  occurredAt: string
}

export interface CommonAlignedStep {
  alignKey: string
  stepKey: string
  baseStatus: string
  otherStatus: string
  basePhaseKind: RuntimePhaseKind
  otherPhaseKind: RuntimePhaseKind
  baseDurationMs: number | null
  otherDurationMs: number | null
  durationDeltaMs: number | null
  baseMapping: RuntimeMapping
  otherMapping: RuntimeMapping
  differs: boolean
}

export interface RuntimeTimelineComparison {
  comparable: boolean
  incompatibleReason?: string
  workflowId: string
  baseRunId: string
  otherRunId: string
  extensionVersion: { base: string | null; other: string | null; comparable: boolean; differs: boolean | null }
  catalogVersion: { base: string | null; other: string | null; comparable: boolean }
  durationMs: { base: number | null; other: number | null; comparable: boolean; deltaMs: number | null }
  runStatus: { base: string; other: string }
  completeness: {
    base: { missingStart: boolean; missingTerminal: boolean; truncated: boolean; partiallyExpired: boolean }
    other: { missingStart: boolean; missingTerminal: boolean; truncated: boolean; partiallyExpired: boolean }
  }
  mappableRatio: { base: number; other: number }
  failedCount: { base: number; other: number; baseSteps: string[]; otherSteps: string[] }
  retryCount: { base: number; other: number }
  unmappedCount: { base: number; other: number }
  eventCount: { base: number; other: number }
  onlyInBase: AlignedStepRecord[]
  onlyInOther: AlignedStepRecord[]
  commonSteps: CommonAlignedStep[]
  firstDifference: {
    kind: 'only_in_base' | 'only_in_other' | 'status_mismatch' | 'mapping_mismatch'
    alignKey: string
    stepKey: string
    base: AlignedStepRecord | null
    other: AlignedStepRecord | null
  } | null
  causationDisclaimer: string
}

export declare const CHECKPOINT_INTERVAL: number
export declare const LONG_GAP_THRESHOLD_MS: number

export declare function normalizeRuntimeEvents(input: {
  events: readonly TelemetryEventV1[]
  workflowId: string
  runId: string
  installationId?: string
  eventProvenance?: Record<string, ReplayEventProvenance>
  truncated?: boolean
  partiallyExpired?: boolean
}): Record<string, unknown>

export declare function projectRuntimeSteps(normalized: Record<string, unknown>): Record<string, unknown>

export declare function mapRuntimeStepsToGraph(
  projected: Record<string, unknown>,
  bundle: OceanLayoutBundle | null,
): Record<string, unknown>

export declare function projectRuntimeTimeline(input: {
  events: readonly TelemetryEventV1[]
  bundle: OceanLayoutBundle | null
  workflowId: string
  runId: string
  installationId?: string
  eventProvenance?: Record<string, ReplayEventProvenance>
  truncated?: boolean
  partiallyExpired?: boolean
}): RuntimeTimeline

export declare function getReplayFrameState(
  timeline: RuntimeTimeline | null,
  stepIndex: number,
): ReplayFrameState

export declare function compareRuntimeTimelines(
  baseTimeline: RuntimeTimeline,
  otherTimeline: RuntimeTimeline,
): RuntimeTimelineComparison
