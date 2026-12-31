import type { CnipaPatentBasicInfo } from '../cnipa/types'
import type { EasyNearestAnnualFee } from './easy-source'
import type { PatentIdentity } from './identity'
import type {
  BusinessVerdict,
  PatentFeeRecord,
  PatentLegalStatus,
  PatentSurchargeTier,
  PaymentStatus,
  QueryExecutionStatus,
  SourceCoverageRecord,
  VerificationRiskStatus,
} from './fee-model'
import type { ReconciliationDiffItem } from './reconciliation'
import type { AnnuityRiskFinding } from './risk-rules'

export interface AnnuityManualReview {
  status: 'PENDING' | 'CONFIRMED_ANOMALY' | 'ACCEPTED_DIFF' | 'MANUAL_FOLLOWUP'
  note: string
  reviewedAt: string
}

export interface EasyCaseMatchCandidate {
  easyCaseId: string
  caseVolume: string
  customerName?: string
  system: 'large' | 'sme' | 'excel' | 'csv' | 'manual'
  legalStatus?: PatentLegalStatus
  observedAt?: string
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
  surchargeSchedule?: PatentSurchargeTier[]
  easyFees: PatentFeeRecord[]
  easyNearestAnnualFee?: EasyNearestAnnualFee | null
  easyCaseMatches?: EasyCaseMatchCandidate[]
  sourceCoverages?: SourceCoverageRecord[]
  businessVerdict?: BusinessVerdict
  verdictLabel?: string
  verdictReasons?: string[]
  latestHistoricalPaidAnnualFee?: PatentFeeRecord | null
  legacySchema?: boolean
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
  schemaVersion: 1 | 2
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
  nextEligibleAt?: string | null
  selectedEasySystems?: Array<'large' | 'sme'>
  storageWarning?: string | null
  telemetry: {
    totalQueryMs: number
    requestCount: number
    retryCount: number
    authExpiredCount: number
    exportCount: number
  }
}

export type SaveTaskResult =
  | { ok: true }
  | { ok: false; code: 'QUOTA_EXCEEDED' | 'STORAGE_ERROR'; message: string }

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

export function canAccessAnnuityTask(task: Pick<AnnuityVerificationTask, 'ownerScope'>, currentOwnerScope: string): boolean {
  if (!currentOwnerScope || !task.ownerScope) return false
  if (currentOwnerScope.endsWith('::anonymous') && !task.ownerScope.endsWith('::anonymous')) return false
  return task.ownerScope === currentOwnerScope
}

/**
 * 非破坏性、幂等迁移 v1 历史任务记录。
 * 缺失 sourceCoverages 的历史记录显式标记 legacySchema: true，绝不擅自重算为完整/正常。
 */
export function migrateAnnuityTask(raw: unknown): AnnuityVerificationTask | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Partial<AnnuityVerificationTask>
  if (typeof obj.taskId !== 'string' || !obj.taskId || typeof obj.ownerScope !== 'string' || !obj.ownerScope) {
    return null
  }
  const resultsByAppNo: Record<string, AnnuityCaseResult> = {}
  const rawResults = obj.resultsByAppNo && typeof obj.resultsByAppNo === 'object' ? obj.resultsByAppNo : {}
  for (const [appNo, val] of Object.entries(rawResults)) {
    if (!val || typeof val !== 'object') continue
    const rec = val
    const hasCoverage = Array.isArray(rec.sourceCoverages) && rec.sourceCoverages.length > 0
    resultsByAppNo[appNo] = hasCoverage || rec.legacySchema === false
      ? rec
      : { ...rec, legacySchema: true }
  }
  return {
    ...obj,
    taskId: obj.taskId,
    ownerScope: obj.ownerScope,
    schemaVersion: obj.schemaVersion === 2 ? 2 : 1,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : '',
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
    inputSummary: typeof obj.inputSummary === 'string' ? obj.inputSummary : '',
    policy: obj.policy ?? { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
    status: obj.status ?? 'UNKNOWN',
    identities: Array.isArray(obj.identities) ? obj.identities : [],
    resultsByAppNo,
    completedAppNos: Array.isArray(obj.completedAppNos) ? obj.completedAppNos : [],
    pendingAppNos: Array.isArray(obj.pendingAppNos) ? obj.pendingAppNos : [],
    nextEligibleAt: typeof obj.nextEligibleAt === 'string' ? obj.nextEligibleAt : null,
    selectedEasySystems: Array.isArray(obj.selectedEasySystems) ? obj.selectedEasySystems : undefined,
    storageWarning: typeof obj.storageWarning === 'string' ? obj.storageWarning : null,
    telemetry: obj.telemetry ?? {
      totalQueryMs: 0,
      requestCount: 0,
      retryCount: 0,
      authExpiredCount: 0,
      exportCount: 0,
    },
  }
}

export function listAnnuityTasks(ownerScope: string, storage: Storage = localStorage): AnnuityVerificationTask[] {
  try {
    const raw = storage.getItem(`${STORAGE_KEY_PREFIX}${ownerScope}`)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: AnnuityVerificationTask[] = []
    for (const item of parsed) {
      const migrated = migrateAnnuityTask(item)
      if (migrated && canAccessAnnuityTask(migrated, ownerScope)) {
        out.push(migrated)
      }
    }
    return out
  } catch {
    return []
  }
}

function isQuotaExceededError(err: unknown): boolean {
  return (
    (err instanceof Error && (err.name === 'QuotaExceededError' || /quota/i.test(err.message))) ||
    (typeof err === 'object' && err !== null && (err as { code?: number }).code === 22)
  )
}

export function saveAnnuityTask(task: AnnuityVerificationTask, storage: Storage = localStorage): SaveTaskResult {
  const storageKey = `${STORAGE_KEY_PREFIX}${task.ownerScope}`
  try {
    const list = listAnnuityTasks(task.ownerScope, storage)
    const next = [task, ...list.filter(item => item.taskId !== task.taskId)].slice(0, MAX_STORED_TASKS)
    try {
      storage.setItem(storageKey, JSON.stringify(next))
      return { ok: true }
    } catch (err) {
      if (!isQuotaExceededError(err)) throw err
      // 配额不足时逐级裁剪最旧的历史任务，尽量保留当前任务检查点
      for (let keep = next.length - 1; keep >= 1; keep -= 1) {
        try {
          storage.setItem(storageKey, JSON.stringify(next.slice(0, keep)))
          return { ok: true }
        } catch (retryErr) {
          if (!isQuotaExceededError(retryErr)) throw retryErr
        }
      }
      return {
        ok: false,
        code: 'QUOTA_EXCEEDED',
        message: '检查点未保存：浏览器本地存储配额不足，当前任务可继续但刷新后可能无法恢复。',
      }
    }
  } catch (err) {
    const isQuota = isQuotaExceededError(err)
    return {
      ok: false,
      code: isQuota ? 'QUOTA_EXCEEDED' : 'STORAGE_ERROR',
      message: isQuota
        ? '检查点未保存：浏览器本地存储配额不足，当前任务可继续但刷新后可能无法恢复。'
        : '检查点未保存：本地存储写入失败，当前任务可继续但刷新后可能无法恢复。',
    }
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
