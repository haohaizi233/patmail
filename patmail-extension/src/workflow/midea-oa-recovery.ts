import { systemScope } from '../recovery/wal-ledger'
import { isRecord } from '../shared/guards'
import type { MideaCaseSubmitReceipt, MideaIpmsTaskContext } from '../shared/midea-oa-channel'
import type { MideaPendingCase } from './midea-oa-feedback'

export interface MideaDeskSnapshot {
  version: 1
  savedAt: number
  startDate: string
  endDate: string
  managementIdsText: string
  skippedWoIds: string[]
  ipmsTaskMap: Record<string, MideaIpmsTaskContext>
  pendingCases: MideaPendingCase[]
  selectedIds: string[]
  receipts: Record<string, MideaCaseSubmitReceipt>
  doneIds: string[]
  statusMessage: string
}

/** A persisted done marker is valid only for one exact pending IPMS task. */
export function mideaTaskProgressKey(context: MideaIpmsTaskContext | undefined): string | null {
  if (!context) return null
  const caseNumber = context.caseNumber.trim().toUpperCase()
  const pendingTaskId = typeof context.pendingTaskId === 'string' ? context.pendingTaskId.trim() : ''
  const workflowInstanceId = typeof context.workflowInstanceId === 'string' ? context.workflowInstanceId.trim() : ''
  const taskId = typeof context.taskId === 'string' ? context.taskId.trim() : ''
  if (!caseNumber || !pendingTaskId || !workflowInstanceId || !taskId) return null
  return `midea-task:${JSON.stringify([caseNumber, pendingTaskId, workflowInstanceId, taskId])}`
}

export function mideaDeskScope(account: { easyOrigin: string; operatorId: string } | null): string {
  if (!account) {
    return systemScope('local', 'midea-oa-feedback:anonymous')
  }
  const op = account.operatorId.trim().toLowerCase() || 'default'
  return systemScope(account.easyOrigin, `midea-oa-feedback:${op}`)
}

export function parseMideaDeskSnapshot(raw: unknown): MideaDeskSnapshot | null {
  if (!isRecord(raw) || raw.forgotten === true || raw.version !== 1 || !Array.isArray(raw.pendingCases)) {
    return null
  }

  const pendingCases = raw.pendingCases.filter(
    (item): item is MideaPendingCase =>
      isRecord(item) && typeof item.id === 'string' && typeof item.caseNumber === 'string',
  )

  const ipmsTaskMap: Record<string, MideaIpmsTaskContext> = {}
  if (isRecord(raw.ipmsTaskMap)) {
    for (const [k, v] of Object.entries(raw.ipmsTaskMap)) {
      if (isRecord(v) && typeof v.caseNumber === 'string') {
        ipmsTaskMap[k] = v as unknown as MideaIpmsTaskContext
      }
    }
  }

  const receipts: Record<string, MideaCaseSubmitReceipt> = {}
  if (isRecord(raw.receipts)) {
    for (const [k, v] of Object.entries(raw.receipts)) {
      if (isRecord(v) && typeof v.caseNumber === 'string' && typeof v.status === 'string') {
        receipts[k] = v as unknown as MideaCaseSubmitReceipt
      }
    }
  }

  return {
    version: 1,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
    startDate: typeof raw.startDate === 'string' ? raw.startDate : '',
    endDate: typeof raw.endDate === 'string' ? raw.endDate : '',
    managementIdsText: typeof raw.managementIdsText === 'string' ? raw.managementIdsText : '',
    skippedWoIds: Array.isArray(raw.skippedWoIds)
      ? raw.skippedWoIds.filter((s): s is string => typeof s === 'string')
      : [],
    ipmsTaskMap,
    pendingCases,
    selectedIds: Array.isArray(raw.selectedIds)
      ? raw.selectedIds.filter((s): s is string => typeof s === 'string')
      : [],
    receipts,
    doneIds: Array.isArray(raw.doneIds)
      ? raw.doneIds.filter((s): s is string => typeof s === 'string' && s.startsWith('midea-task:'))
      : [],
    statusMessage: typeof raw.statusMessage === 'string' ? raw.statusMessage : '',
  }
}
