import type { CnipaPatentBasicInfo } from '../cnipa/types'
import type { EasyNearestAnnualFee } from './easy-source'
import type { PatentIdentity } from './identity'
import type {
  PatentFeeRecord,
  PatentLegalStatus,
  PaymentStatus,
  QueryExecutionStatus,
  VerificationRiskStatus,
} from './fee-model'
import type { ReconciliationDiffItem } from './reconciliation'
import type { AnnuityRiskFinding } from './risk-rules'

export interface AnnuityManualReview {
  status: 'PENDING' | 'CONFIRMED_ANOMALY' | 'ACCEPTED_DIFF' | 'MANUAL_FOLLOWUP'
  note: string
  reviewedAt: string
}

export interface AnnuityCaseResult {
  applicationNumber: string
  identity: PatentIdentity
  basicInfo?: CnipaPatentBasicInfo
  executionStatus: QueryExecutionStatus
  legalStatus: PatentLegalStatus
  feeStatus: PaymentStatus
  riskStatus: VerificationRiskStatus
  cnipaFees: PatentFeeRecord[]
  easyFees: PatentFeeRecord[]
  easyNearestAnnualFee?: EasyNearestAnnualFee | null
  nearestDueDate: string | null
  daysToDue: number | null
  payableTotal: string | null
  findings: AnnuityRiskFinding[]
  reconciliationDiffs: ReconciliationDiffItem[]
  errorCode?: string
  errorMessage?: string
  retryCount: number
  observedAt: string | null
  evidenceRefs: string[]
  manualReview?: AnnuityManualReview
}

export interface AnnuityTaskPolicy {
  mode: 'cnipa_only' | 'dual_easy'
  annualFeeOnly: boolean
  watchWindowDays: number
  batchSize: number
  saveEvidence: boolean
}

export interface AnnuityVerificationTask {
  taskId: string
  schemaVersion: 1
  ownerScope: string
  createdAt: string
  updatedAt: string
  inputSummary: string
  policy: AnnuityTaskPolicy
  status: QueryExecutionStatus
  identities: PatentIdentity[]
  resultsByAppNo: Record<string, AnnuityCaseResult>
  completedAppNos: string[]
  pendingAppNos: string[]
  telemetry: {
    totalQueryMs: number
    requestCount: number
    retryCount: number
    authExpiredCount: number
    exportCount: number
  }
}

const STORAGE_KEY_PREFIX = 'patmail.annuity.tasks.v1:'
const MAX_STORED_TASKS = 20

/**
 * 构建账号隔离范围（绝不含 Cookie / Token）。
 */
export function buildAnnuityOwnerScope(easyOrigin: string | undefined, operatorId: string | undefined): string {
  const site = (easyOrigin || 'local').trim().toLowerCase()
  const user = (operatorId || 'anonymous').trim()
  return `${site}::${user}`
}

export function listAnnuityTasks(ownerScope: string, storage: Storage = localStorage): AnnuityVerificationTask[] {
  try {
    const raw = storage.getItem(`${STORAGE_KEY_PREFIX}${ownerScope}`)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is AnnuityVerificationTask =>
        Boolean(item) && typeof item === 'object' && (item as AnnuityVerificationTask).ownerScope === ownerScope,
    )
  } catch {
    return []
  }
}

export function saveAnnuityTask(task: AnnuityVerificationTask, storage: Storage = localStorage): void {
  try {
    const list = listAnnuityTasks(task.ownerScope, storage)
    const next = [task, ...list.filter(item => item.taskId !== task.taskId)].slice(0, MAX_STORED_TASKS)
    storage.setItem(`${STORAGE_KEY_PREFIX}${task.ownerScope}`, JSON.stringify(next))
  } catch {
    // 存储配额不足时忽略本地镜像异常，不中断当前核查任务
  }
}

export function deleteAnnuityTask(ownerScope: string, taskId: string, storage: Storage = localStorage): void {
  try {
    const next = listAnnuityTasks(ownerScope, storage).filter(item => item.taskId !== taskId)
    storage.setItem(`${STORAGE_KEY_PREFIX}${ownerScope}`, JSON.stringify(next))
  } catch {
    // ignore
  }
}
