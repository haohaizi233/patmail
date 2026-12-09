import { systemScope } from '../recovery/wal-ledger'
import { isRecord } from '../shared/guards'
import type { Qihu360ExecResult } from '../api/qihu360-ipms-executor'
import type { Qihu360IpmsMatch, Qihu360TransferPlan } from './qihu360-transfer'

export interface Qihu360DeskSnapshot {
  version: 1
  savedAt: number
  queryParams: {
    startDate: string
    endDate: string
    customerName: string
    selectedStatuses: string[]
  }
  plan: Qihu360TransferPlan
  ipmsMatches: Record<string, Qihu360IpmsMatch>
  doneFileIds: string[]
  execStates: Record<string, Qihu360ExecResult>
  statusMessage: string
}

export function qihu360DeskScope(account: { easyOrigin: string; operatorId: string } | null): string {
  if (!account) {
    return systemScope('local', 'qihu360-transfer:anonymous')
  }
  const op = account.operatorId.trim().toLowerCase() || 'default'
  return systemScope(account.easyOrigin, `qihu360-transfer:${op}`)
}

export function parseQihu360DeskSnapshot(raw: unknown): Qihu360DeskSnapshot | null {
  if (!isRecord(raw) || raw.forgotten === true || raw.version !== 1 || !isRecord(raw.plan)) {
    return null
  }
  const tasks = Array.isArray(raw.plan.tasks)
    ? raw.plan.tasks.filter((t): t is Qihu360TransferPlan['tasks'][number] => isRecord(t) && typeof t.taskKey === 'string')
    : []
  const missingManagerNoRows = Array.isArray(raw.plan.missingManagerNoRows)
    ? raw.plan.missingManagerNoRows.filter((r): r is Qihu360TransferPlan['missingManagerNoRows'][number] => isRecord(r) && typeof r.fileId === 'string')
    : []
  const qp = isRecord(raw.queryParams) ? raw.queryParams : {}

  const ipmsMatches: Record<string, Qihu360IpmsMatch> = {}
  if (isRecord(raw.ipmsMatches)) {
    for (const [k, v] of Object.entries(raw.ipmsMatches)) {
      if (isRecord(v) && typeof v.found === 'boolean') {
        ipmsMatches[k] = v as unknown as Qihu360IpmsMatch
      }
    }
  }

  const execStates: Record<string, Qihu360ExecResult> = {}
  if (isRecord(raw.execStates)) {
    for (const [k, v] of Object.entries(raw.execStates)) {
      if (isRecord(v) && typeof v.status === 'string') {
        execStates[k] = v as unknown as Qihu360ExecResult
      }
    }
  }

  const doneFileIds = Array.isArray(raw.doneFileIds)
    ? raw.doneFileIds.filter((id): id is string => typeof id === 'string')
    : []

  return {
    version: 1,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
    queryParams: {
      startDate: typeof qp.startDate === 'string' ? qp.startDate : '',
      endDate: typeof qp.endDate === 'string' ? qp.endDate : '',
      customerName: typeof qp.customerName === 'string' ? qp.customerName : '',
      selectedStatuses: Array.isArray(qp.selectedStatuses)
        ? qp.selectedStatuses.filter((s): s is string => typeof s === 'string')
        : [],
    },
    plan: { tasks, missingManagerNoRows },
    ipmsMatches,
    doneFileIds,
    execStates,
    statusMessage: typeof raw.statusMessage === 'string' ? raw.statusMessage : '',
  }
}
