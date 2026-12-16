import { systemScope } from '../recovery/wal-ledger'
import type { GeelyProposalExecutionReceipt } from '../shared/geely-proposal-channel'
import { isRecord } from '../shared/guards'
import { resolveGeelyProcMode, type GeelyProposalItem } from './geely-proposal'

export const GEELY_DESK_BATCH_THRESHOLD = 50
export const GEELY_DESK_MIN_INTERVAL_MS = 8_000

export interface GeelyScanCursor {
  version: 1
  nextPage: number
  totalPages: number
  scannedEmails: number
  skippedForeign: number
  startDate: string
  endDate: string
  keyword: string
  sender: string
}

export interface GeelyDeskSnapshot {
  version: 1
  savedAt: number
  startDate: string
  endDate: string
  mailKeyword: string
  senderFilter: string
  caseNumbersInput: string
  items: GeelyProposalItem[]
  selectedIds: string[]
  receipts: Record<string, GeelyProposalExecutionReceipt>
  statusMessage: string
  scanCursor?: GeelyScanCursor | null
}

export function geelyDeskScope(account: { easyOrigin: string; operatorId: string } | null): string {
  if (!account) {
    return systemScope('local', 'geely-proposal:anonymous')
  }
  const op = account.operatorId.trim().toLowerCase() || 'default'
  return systemScope(account.easyOrigin, `geely-proposal:${op}`)
}

export function shouldFlushGeelyDesk(
  addedSinceLastSave: number,
  lastSavedAt: number,
  now = Date.now(),
): boolean {
  return (
    addedSinceLastSave >= GEELY_DESK_BATCH_THRESHOLD ||
    (addedSinceLastSave > 0 && now - lastSavedAt >= GEELY_DESK_MIN_INTERVAL_MS)
  )
}

export function shouldFlushGeelyScanProgress(
  addedSinceLastSave: number,
  progressedPages: boolean,
  lastSavedAt: number,
  now = Date.now(),
): boolean {
  return (
    shouldFlushGeelyDesk(addedSinceLastSave, lastSavedAt, now) ||
    (progressedPages && now - lastSavedAt >= GEELY_DESK_MIN_INTERVAL_MS)
  )
}

function parseGeelyScanCursor(raw: unknown): GeelyScanCursor | null {
  if (!isRecord(raw)) return null
  const nextPage = typeof raw.nextPage === 'number' && Number.isSafeInteger(raw.nextPage) ? raw.nextPage : -1
  const totalPages = typeof raw.totalPages === 'number' && Number.isSafeInteger(raw.totalPages) ? raw.totalPages : 0
  const confirmed = raw.version === 1
  if (nextPage < 0 || totalPages <= 0 || (confirmed && nextPage >= totalPages) ||
      (!confirmed && raw.version !== undefined)) {
    return null
  }
  return {
    version: 1,
    // Legacy cursors advanced before body reads. Replay the list and keep already imported cases.
    nextPage: confirmed ? nextPage : 0,
    totalPages,
    scannedEmails: confirmed && typeof raw.scannedEmails === 'number' && raw.scannedEmails >= 0 ? raw.scannedEmails : 0,
    skippedForeign: confirmed && typeof raw.skippedForeign === 'number' && raw.skippedForeign >= 0 ? raw.skippedForeign : 0,
    startDate: typeof raw.startDate === 'string' ? raw.startDate : '',
    endDate: typeof raw.endDate === 'string' ? raw.endDate : '',
    keyword: typeof raw.keyword === 'string' ? raw.keyword : '',
    sender: typeof raw.sender === 'string' ? raw.sender : '',
  }
}

export function parseGeelyDeskSnapshot(raw: unknown): GeelyDeskSnapshot | null {
  if (!isRecord(raw) || raw.forgotten === true || raw.version !== 1 || !Array.isArray(raw.items)) {
    return null
  }

  const items: GeelyProposalItem[] = []
  for (const entry of raw.items) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.caseNumber !== 'string') {
      continue
    }
    const rawItem = entry as unknown as GeelyProposalItem
    const migratedProcMode =
      rawItem.patentType === '外观设计' && (rawItem.procMode?.allocate !== false || rawItem.procMode?.procName !== '新申请')
        ? resolveGeelyProcMode(rawItem.patentType)
        : rawItem.procMode
    const item: GeelyProposalItem =
      migratedProcMode === rawItem.procMode ? rawItem : { ...rawItem, procMode: migratedProcMode }
    if (item.checkStatus === 'checking') {
      items.push({
        ...item,
        checkStatus: 'unchecked',
        checkMessage: '待查重',
      })
    } else {
      items.push(item)
    }
  }

  const selectedIds = Array.isArray(raw.selectedIds)
    ? raw.selectedIds.filter((id): id is string => typeof id === 'string')
    : []

  const receipts: Record<string, GeelyProposalExecutionReceipt> = {}
  if (isRecord(raw.receipts)) {
    for (const [key, val] of Object.entries(raw.receipts)) {
      if (isRecord(val) && typeof val.caseNumber === 'string' && typeof val.status === 'string') {
        receipts[key] = val as unknown as GeelyProposalExecutionReceipt
      }
    }
  }

  const scanCursor = parseGeelyScanCursor(raw.scanCursor)

  return {
    version: 1,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
    startDate: typeof raw.startDate === 'string' ? raw.startDate : '',
    endDate: typeof raw.endDate === 'string' ? raw.endDate : '',
    mailKeyword: typeof raw.mailKeyword === 'string' ? raw.mailKeyword : '',
    senderFilter: typeof raw.senderFilter === 'string' ? raw.senderFilter : '',
    caseNumbersInput: typeof raw.caseNumbersInput === 'string' ? raw.caseNumbersInput : '',
    items,
    selectedIds,
    receipts,
    statusMessage: typeof raw.statusMessage === 'string' ? raw.statusMessage : '',
    scanCursor,
  }
}
