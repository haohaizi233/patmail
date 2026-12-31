import type { TelemetryEventV1 } from '../telemetry/contracts/events'
import type { OceanLayoutBundle } from './ocean-domain-view.mjs'

export type RuntimePhaseKind =
  | 'visit'
  | 'workflow_start'
  | 'step_start'
  | 'dispatched'
  | 'receipt_received'
  | 'verified'
  | 'step_completed'
  | 'retried'
  | 'skipped'
  | 'pending'
  | 'failed'
  | 'workflow_end'

export type RuntimeMappingStatus = 'mapped' | 'ambiguous' | 'unmapped'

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
  attemptId: string
  stepId: string | null
  spanId: string | null
  parentSpanId: string | null
  capabilityId: string | null
  branchId: string
  parallelWithStepIds: string[]
  mappedNodeId: string | null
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
  catalogVersion: string | null
  runStatus: string
  runStatusLabel: string
  missingStart: boolean
  missingTerminal: boolean
  truncated: boolean
  playable: boolean
  totalDurationMs: number | null
  eventCount: number
  duplicateEventsDropped: number
  visitEventCount: number
  visitEvents: Array<{ eventId: string; occurredAt: string; installationId: string }>
  mappedCount: number
  ambiguousCount: number
  unmappedCount: number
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
}

export interface RuntimeTimelineComparison {
  baseRunId: string
  otherRunId: string
  extensionVersion: { base: string | null; other: string | null; comparable: boolean; differs: boolean | null }
  catalogVersion: { base: string | null; other: string | null; comparable: boolean }
  durationMs: { base: number | null; other: number | null; comparable: boolean; deltaMs: number | null }
  runStatus: { base: string; other: string }
  failedCount: { base: number; other: number; baseSteps: string[]; otherSteps: string[] }
  retryCount: { base: number; other: number }
  unmappedCount: { base: number; other: number }
  eventCount: { base: number; other: number }
  causationDisclaimer: string
}

export declare function projectRuntimeTimeline(input: {
  events: readonly TelemetryEventV1[]
  bundle: OceanLayoutBundle | null
  workflowId: string
  runId: string
  installationId?: string
  truncated?: boolean
}): RuntimeTimeline

export declare function getReplayFrameState(
  timeline: RuntimeTimeline | null,
  stepIndex: number,
): ReplayFrameState

export declare function compareRuntimeTimelines(
  baseTimeline: RuntimeTimeline,
  otherTimeline: RuntimeTimeline,
): RuntimeTimelineComparison
