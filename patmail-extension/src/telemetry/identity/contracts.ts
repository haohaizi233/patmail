/**
 * Phase 12.5 Identity & Attribution contracts (Chrome 108+ compatible).
 */

import type { WorkflowAttributionState, WorkflowIdentitySnapshot } from '../../workflow/runtime/lifecycle-events'

export type AttributionState = WorkflowAttributionState
export type RunIdentitySnapshot = WorkflowIdentitySnapshot

export type DepartmentResolutionState =
  | 'resolved'
  | 'unassigned'
  | 'ambiguous'
  | 'conflict'
  | 'pending_review'

export type DepartmentObservationMethod =
  | 'direct_dept_id'
  | 'tree_user_exact'
  | 'verified_directory_match'
  | 'full_path_candidate'
  | 'ambiguous'
  | 'unassigned'
  | 'manual_resolution'

export interface ResolvedAttribution {
  accountId: string | null
  businessDepartmentId: string | null
  accountState: AttributionState
  departmentState: DepartmentResolutionState
  attributionVersion: number
}

export interface DepartmentObservationPayload {
  ref: string
  sourceDepartmentKey?: string
  deptName?: string
  deptFullName?: string
  method: DepartmentObservationMethod
  observedAt: string
}

export interface IdentityObservationPayload {
  schemaVersion: 1
  observationId: string
  sourceSystemId: string
  subjectRef: string
  sourceSubjectKey: string
  keyVersion: number
  bindingVersion: number
  observedAt: string
  displayAlias?: string
  departmentObservation?: DepartmentObservationPayload
  protocolCapabilities?: string[]
}

export interface LocalIdentityBindingRecord {
  key: string // `${orgId}\u0000${sourceSystemId}\u0000${subjectKeyHash}`
  organizationId: string
  sourceSystemId: string
  subjectKey: string
  subjectRef: string
  bindingVersion: number
  keyVersion: number
  createdAt: string
  lastObservedAt: string
  synced: boolean
  departmentObservationRef?: string
  lastDisplayAlias?: string
  lastDeptKey?: string
}

export interface AccountIdentityScopeClause {
  subjectRef: string
  bindingVersion: number
  departmentObservationRefs?: string[]
  fromInclusive?: string
  toExclusive?: string
}

export interface AccountIdentityScope {
  scopeVersion: 1
  match: 'any_clause'
  clauses: AccountIdentityScopeClause[]
}
