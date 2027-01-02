// Pure Phase 14.7 Personal Workflow Design contracts & non-executable type guards.
// Zero Vue, Three.js, DOM, IndexedDB, chrome.storage, compiler, runtime, or telemetry imports.

import type { ParameterType } from '../capabilities/types'

export const DESIGN_KIND = 'ocean-design' as const
export const DESIGN_SCHEMA_VERSION = 1 as const

export const DESIGN_ID_PREFIX = 'kd_' as const
export const DESIGN_STEP_ID_PREFIX = 'ds_' as const
export const DESIGN_INPUT_ID_PREFIX = 'di_' as const
export const DESIGN_OP_ID_PREFIX = 'dop_' as const

export const DESIGN_LIMITS = Object.freeze({
  maxSteps: 32,
  maxInputs: 32,
  maxBindings: 128,
  maxItemFields: 64,
  maxFieldNameLength: 64,
  maxContentBytes: 262144, // 256 KiB UTF-8
  maxEnvelopeBytes: 16384, // 16 KiB UTF-8
  maxTitleLength: 80,
  maxDescriptionLength: 240,
  maxConstDepth: 4,
  maxConstStringLength: 128,
  maxConstArrayLength: 32,
  maxConstObjectKeys: 32,
  maxDesignsPerScope: 500,
  maxVersionsPerDesign: 200,
})

export const DESIGN_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

export const DESIGN_FORBIDDEN_ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  'executionAllowed',
  'runnable',
  'executorId',
  'scopeToken',
  'ticketId',
  'brokenBindings',
  'brokenBindingsByStepId',
  'removedStepTombstones',
  'sessionRevision',
  'tempWorkflowId',
  'saved',
  'canExecute',
])

export interface DesignSourceProvenance {
  graphContentId: string
  catalogSignature: string
  rulesVersion: string
}

export interface DesignVerificationBasis {
  verifiedAt: string
  graphContentId: string
  catalogSignature: string
  rulesVersion: string
}

export type DesignFieldCompleteness = 'unknown' | 'partial' | 'complete'

export interface DesignInputV1 {
  inputId: string
  name: string
  label: string
  type: ParameterType
  required: boolean
  itemFields?: readonly string[]
  itemFieldsComplete?: boolean
}

export type DesignConstPrimitive = string | number | boolean | null
export type DesignConstValue =
  | DesignConstPrimitive
  | readonly DesignConstValue[]
  | { readonly [key: string]: DesignConstValue }

export type DesignBindingV1 =
  | {
      readonly source: 'const'
      readonly value: DesignConstValue
    }
  | {
      readonly source: 'input'
      readonly inputId: string
      readonly name: string
    }
  | {
      readonly source: 'step'
      readonly stepId: string
      readonly path: string
    }

export interface DesignStepProvenanceV1 {
  origin: 'graph' | 'local'
  sourceNodeId?: string
  sourceStepId?: string
}

export interface DesignStepV1 {
  stepId: string
  capabilityId: string
  capabilityVersion: number
  title: string
  bindings: Readonly<Record<string, DesignBindingV1>>
  declaredOutputItemFields?: Readonly<Record<string, readonly string[]>>
  provenance?: DesignStepProvenanceV1
}

export interface DesignContentV1 {
  title: string
  description?: string
  inputs: readonly DesignInputV1[]
  steps: readonly DesignStepV1[]
}

export type DesignLifecycle = 'active' | 'archived'
export type DesignVersionIntent = 'create' | 'edit' | 'restore'

export interface DesignHead {
  kind: typeof DESIGN_KIND
  schemaVersion: typeof DESIGN_SCHEMA_VERSION
  scopeKey: string
  designId: string
  headVersion: number
  revision: number
  lifecycle: DesignLifecycle
  title: string
  description?: string
  stepCount: number
  inputCount: number
  capabilityIds: readonly string[]
  contentDigest: string
  compatibilityStatus: DesignCompatibilityStatus
  createdAt: string
  updatedAt: string
}

export interface DesignVersion {
  schemaVersion: typeof DESIGN_SCHEMA_VERSION
  scopeKey: string
  designId: string
  version: number
  parentVersion: number | null
  restoredFromVersion?: number
  intent: DesignVersionIntent
  createdAt: string
  contentDigest: string
  source: DesignSourceProvenance
  verificationBasis?: DesignVerificationBasis
  content: DesignContentV1
}

export interface DesignReceipt {
  schemaVersion: typeof DESIGN_SCHEMA_VERSION
  scopeKey: string
  operationId: string
  operationKind: 'create' | 'append' | 'restore' | 'archive' | 'unarchive'
  requestDigest: string
  designId: string
  headVersion: number
  revision: number
  contentDigest?: string
  status: 'committed' | 'unchanged'
  committedAt: string
}

export interface DesignPermissions {
  canView: boolean
  canEdit: boolean
  canSave: boolean
  canExecute: false
}

export type DesignRecordHealth =
  | { status: 'ok' }
  | { status: 'unsupported_schema'; schemaVersion: number | null; reason: string }
  | { status: 'corrupted'; reason: string }
  | { status: 'missing_version'; version: number; reason: string }
  | { status: 'missing_head'; reason: string }

export type DesignCompatibilityStatus = 'compatible' | 'needs_review' | 'view_only'

export interface DesignCompatibilityReport {
  status: DesignCompatibilityStatus
  canEdit: boolean
  canContinueCreateVersion: boolean
  missingCapabilities: readonly string[]
  versionMismatches: readonly string[]
  reasons: readonly string[]
}

export type DesignErrorCode =
  | 'DESIGN_UNAUTHENTICATED'
  | 'DESIGN_SCOPE_CHANGED'
  | 'DESIGN_GATE_DISABLED'
  | 'DESIGN_NOT_FOUND'
  | 'DESIGN_ALREADY_EXISTS'
  | 'DESIGN_ARCHIVED'
  | 'DESIGN_NOT_ARCHIVED'
  | 'DESIGN_CONFLICT'
  | 'DESIGN_IDEMPOTENCY_CONFLICT'
  | 'DESIGN_VALIDATION_FAILED'
  | 'DESIGN_SIZE_LIMIT_EXCEEDED'
  | 'DESIGN_COUNT_LIMIT_EXCEEDED'
  | 'DESIGN_UNSUPPORTED_SCHEMA'
  | 'DESIGN_CORRUPTED'
  | 'DESIGN_SOURCE_VERSION_MISMATCH'
  | 'DESIGN_RESTORE_CURRENT_FORBIDDEN'
  | 'DESIGN_STORAGE_UNAVAILABLE'
  | 'DESIGN_STORAGE_QUOTA'
  | 'DESIGN_STORAGE_BLOCKED'
  | 'DESIGN_STORAGE_ABORTED'
  | 'DESIGN_COMMIT_UNKNOWN'
  | 'DESIGN_NOT_EXECUTABLE'

export type DesignOperationResult<T> =
  | { ok: true; data: T }
  | {
      ok: false
      code: DesignErrorCode
      message: string
      currentHead?: DesignHead
      operationId?: string
    }

export interface DesignValidationIssue {
  id: string
  code: string
  severity: 'blocking' | 'review'
  stepId?: string
  stepTitle?: string
  parameterKey?: string
  inputId?: string
  field?: string
  message: string
  remedy?: string
}

export interface DesignValidationResult {
  ok: boolean
  canSave: boolean
  canExecute: false
  contentDigest: string | null
  byteLength: number
  blockingItems: readonly DesignValidationIssue[]
  reviewItems: readonly DesignValidationIssue[]
  normalizedContent: DesignContentV1 | null
}

/**
 * Defense-in-depth runtime guard ensuring saved designs (`kd_*`, `kind: 'ocean-design'`),
 * legacy design-only markers (`kind: 'design-only'`, `executionAllowed: false`), and
 * temporary handoff sessions (`ko-temp-*`) can NEVER enter executable compilers or runners.
 */
export function isDesignOnlyWorkflowRef(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== 'object') return false
  const rec = candidate as Record<string, unknown>
  if (
    rec.kind === DESIGN_KIND ||
    rec.kind === 'design-only' ||
    rec.kind === 'ocean-trial-plan' ||
    rec.kind === 'ocean-sandbox-trial' ||
    rec.kind === 'ocean-release-candidate' ||
    rec.kind === 'ocean-release-qualification-plan'
  ) {
    return true
  }
  if (rec.executionAllowed === false || rec.trialOnly === true) return true
  if (
    typeof rec.id === 'string' &&
    (rec.id.startsWith(DESIGN_ID_PREFIX) ||
      rec.id.startsWith('ko-temp-') ||
      rec.id.startsWith('kr_') ||
      rec.id.startsWith('krop_'))
  ) {
    return true
  }
  if (
    typeof rec.workflowId === 'string' &&
    (rec.workflowId.startsWith(DESIGN_ID_PREFIX) ||
      rec.workflowId.startsWith('ko-temp-') ||
      rec.workflowId.startsWith('kr_') ||
      rec.workflowId.startsWith('krop_'))
  ) {
    return true
  }
  if (typeof rec.designId === 'string' && rec.designId.startsWith(DESIGN_ID_PREFIX)) {
    return true
  }
  if (typeof rec.releaseId === 'string' && rec.releaseId.trim().length > 0) {
    return true
  }
  if (typeof rec.frozenPlanDigest === 'string' && rec.frozenPlanDigest.length > 0) {
    return true
  }
  if (rec.qualificationPlan !== undefined) {
    return true
  }
  return false
}
