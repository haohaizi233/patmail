export interface AccountCoverageResponse {
  organizationId: string
  timezone: string
  activeAccounts: number
  observedAccountsCount?: number
  activeInstallations: number
  executions: number
  identifiedRuns: number
  departmentResolvedRuns: number
  identityCoverage: number | null
  departmentCoverage: number | null
  unresolvedByState: Record<string, number>
  pageVisits: number
  verifiedRecords: number
  verifiedItemCount?: number
  uniqueOutcomes: number | null
  repeatedVerifications: number | null
  sharedOutcomes: number | null
  dedupCapability: 'full' | 'partial' | 'unavailable'
  outcomeKeyCoverage: number | null
  generatedAt: string
}

export interface AccountSummaryItem {
  accountId: string
  displayAlias: string
  sourceSystemId: string | null
  currentDepartmentId: string | null
  currentDepartmentName?: string | null
  departmentsInRange: string[]
  departmentsInRangeNames?: Record<string, string>
  activeInstallations: number
  executions: number
  errorRuns: number
  verifiedRecords: number
  verifiedItemCount?: number
  uniqueOutcomes: number | null
  dedupCapability: 'full' | 'partial' | 'unavailable'
  lastBusinessAt: string | null
  lastObservedAt?: string | null
}

export interface AccountListResponse {
  items: AccountSummaryItem[]
  total: number
  page: number
  pageSize: number
  timezone: string
}

export interface AccountDetailResponse {
  accountId: string
  displayAlias: string
  sourceSystemId: string | null
  currentDepartmentId: string | null
  currentDepartmentName?: string | null
  departmentsInRange: string[]
  departmentsInRangeNames?: Record<string, string>
  activeInstallations: number
  executions: number
  verifiedRecords: number
  verifiedItemCount?: number
  uniqueOutcomes: number | null
  repeatedVerifications: number | null
  dedupCapability: 'full' | 'partial' | 'unavailable'
  workflowBreakdown: Array<{ workflowId: string; executions: number; errorRuns: number }>
  departmentHistory: Array<{
    department_id: string | null
    department_name?: string | null
    valid_from: string
    valid_to: string | null
    source: string
    confidence: string
    status: string
  }>
  installations: Array<{ installationId: string; executions: number; lastBusinessAt: string | null }>
  timezone: string
}

export interface DepartmentTreeNode {
  departmentId: string
  name: string
  parentDepartmentId: string | null
  activeAccounts: number
  activeInstallations: number
  executions: number
  uniqueOutcomesFirstCredit: number
  directExecutions: number
}

export interface DepartmentTreeResponse {
  organizationId: string
  timezone: string
  includeDescendants: boolean
  nodes: DepartmentTreeNode[]
  unassignedRuns: number
  conflictRuns: number
  generatedAt: string
}

export interface IdentityIssuesResponse {
  attributionSummary: Array<{ account_state: string; department_state: string; cnt: number }>
  departmentConflicts: Array<{
    history_id: string
    account_id: string
    department_id: string | null
    valid_from: string
    status: string
    reason_code: string | null
    created_at: string
  }>
  departmentObservationIssues: Array<{
    observation_ref: string
    installation_id: string
    source_system_id: string
    subject_ref: string
    external_dept_key: string | null
    method: string
    resolution_state: string
    observed_at: string
  }>
}
