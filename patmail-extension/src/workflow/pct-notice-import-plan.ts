import type { NoticeRow } from '../api/notice-types'
import type { CustomerMode } from '../settings/customer-mode'
import type { PctReplayHold } from '../shared/pct-notice-run'
import { replayImportStatus, type MergedReplayCheckRecord, type ReplayCheckRecord } from './pct-notice-excel'

interface NoticeIdentity {
  serial: string
  fallback: string
}

export interface PctImportEntry {
  key: string
  serial: string
  fallbacks: string[]
  systems: CustomerMode[]
}

type ImportAction = 'importNotice' | 'importCloseCase'

export interface PctImportClaim {
  key: string
  mode: CustomerMode
  oaId: string
  round: 1 | 2
  action: ImportAction
  confirmed: boolean
}

function normalized(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).normalize('NFKC').trim().toUpperCase() : ''
}

export function replayHoldIdentity(row: NoticeRow): PctReplayHold | undefined {
  const fid = typeof row.fid === 'string' ? row.fid.trim() : ''
  const serial = normalized(row.fawenxlh || row.FaWenXLH)
  const applications = [...new Set([row.cnApplicationnumber, row.internationalApplicationnumber, row.ShenQingH,
    row.cn_applicationnumber].map(value => normalized(value).replace(/\s+/g, '')).filter(Boolean))]
  return fid && serial && applications.length ? { fid, serial, applications } : undefined
}

export function enrichReplayHolds(holds: readonly PctReplayHold[], records: readonly ReplayCheckRecord[]): PctReplayHold[] {
  const applications = new Map<string, Set<string>>()
  for (const hold of holds) {
    const known = applications.get(hold.serial) ?? new Set<string>()
    for (const app of hold.applications) known.add(app)
    applications.set(hold.serial, known)
  }
  for (const row of records) {
    const app = normalized(row.applyNo).replace(/\s+/g, '')
    if (app) applications.get(normalized(row.fawenxlh))?.add(app)
  }
  return holds.map(hold => ({ ...hold, applications: [...(applications.get(hold.serial) ?? hold.applications)] }))
}

export function filterPctEntriesForReplayHolds(entries: readonly PctImportEntry[], holds: readonly PctReplayHold[]): PctImportEntry[] {
  if (!holds.length) return [...entries]
  const blockedSerials = new Set(holds.map(hold => hold.serial))
  const blockedApplications = new Set(holds.flatMap(hold => hold.applications))
  return entries.filter(entry => entry.serial && !blockedSerials.has(entry.serial) && entry.fallbacks.length > 0 &&
    entry.fallbacks.every(fallback => {
      const parts: unknown = JSON.parse(fallback)
      return Array.isArray(parts) && typeof parts[0] === 'string' && Boolean(parts[0]) && !blockedApplications.has(parts[0])
    }))
}

function identity(serial: unknown, application: unknown, name: unknown, date: unknown): NoticeIdentity {
  const appNo = normalized(application).replace(/\s+/g, '')
  const noticeName = normalized(name).replace(/\s+/g, '')
  const parsed = normalized(date).match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日|[ T]|$)/)
  const day = parsed ? [parsed[1], parsed[2].padStart(2, '0'), parsed[3].padStart(2, '0')].join('-') : ''
  return { serial: normalized(serial), fallback: appNo && noticeName && day ? JSON.stringify([appNo, noticeName, day]) : '' }
}

function importIdentity(row: NoticeRow): NoticeIdentity {
  return identity(row.FaWenXLH || row.fawenxlh, row.ShenQingH || row.cn_applicationnumber, row.oa_name, row.FaWenRQ || row.dianzifwrq)
}

export function buildPctImportAudit(records: readonly ReplayCheckRecord[]) {
  const rows = records.map(record => ({ record, ...identity(record.fawenxlh, record.applyNo, record.noticeName, record.postDate) }))
  const byAlias = new Map<string, typeof rows>()
  const aliases = ({ serial, fallback }: NoticeIdentity) => [serial && `s:${serial}`, fallback && `f:${fallback}`].filter(Boolean)
  for (const row of rows) {
    const keys = aliases(row)
    if (!keys.length) throw new Error('核对清单存在缺少发文序列号及完整匹配字段的记录，无法完成双系统核对。')
    for (const key of keys) {
      const group = byAlias.get(key) ?? []
      group.push(row)
      byAlias.set(key, group)
    }
  }
  const seen = new Set<typeof rows[number]>()
  const entries: PctImportEntry[] = []
  let imported = 0
  let uncertain = 0
  for (const row of rows) {
    if (seen.has(row)) continue
    const group = [row]
    const visitedAliases = new Set<string>()
    seen.add(row)
    for (const member of group) {
      for (const key of aliases(member)) {
        if (visitedAliases.has(key)) continue
        visitedAliases.add(key)
        for (const match of byAlias.get(key) ?? []) {
          if (seen.has(match)) continue
          seen.add(match)
          group.push(match)
        }
      }
    }
    const statuses = group.map(member => replayImportStatus(member.record.importStatus))
    const serials = [...new Set(group.map(member => member.serial).filter(Boolean))]
    if (statuses.includes('imported')) {
      imported += 1
    } else if (statuses.includes('unknown') || serials.length > 1) {
      uncertain += 1
    } else {
      const fallbacks = [...new Set(group.map(member => member.fallback).filter(Boolean))].sort()
      const serial = serials[0] ?? ''
      entries.push({ key: serial ? `s:${serial}` : `f:${fallbacks[0]}`, serial, fallbacks,
        systems: [...new Set(group.map(member => member.record.system))] })
    }
  }
  return { entries, imported, uncertain }
}

export function pctImportMatcher(entries: readonly PctImportEntry[]) {
  const serials = new Map<string, PctImportEntry>()
  const fallbacks = new Map<string, PctImportEntry>()
  for (const entry of entries) {
    if (entry.serial) serials.set(entry.serial, entry)
    for (const fallback of entry.fallbacks) fallbacks.set(fallback, entry)
  }
  return ({ serial, fallback }: NoticeIdentity): PctImportEntry | undefined => {
    const primary = serials.get(serial)
    const secondary = fallbacks.get(fallback)
    if (primary && secondary && primary !== secondary) return undefined
    if (secondary?.serial && serial && secondary.serial !== serial) return undefined
    return primary ?? secondary
  }
}

export function annotatePctUnion(records: readonly ReplayCheckRecord[], rows: MergedReplayCheckRecord[]): void {
  try {
    const match = pctImportMatcher(buildPctImportAudit(records).entries)
    for (const row of rows) {
      const entry = match(identity(row.fawenxlh, row.applyNo, row.noticeName, row.postDate))
      row.crossSystemStatus = entry ? '未发现已导入，待确认归属' : '已导入或待人工核对'
    }
  } catch {
    for (const row of rows) row.crossSystemStatus = '清单缺少可核对标识'
  }
}

export function eligiblePctImportRows(rows: readonly NoticeRow[], entries: readonly PctImportEntry[]) {
  const match = pctImportMatcher(entries)
  const candidates = new Map<string, Map<string, NoticeRow>>()
  for (const row of rows) {
    const value = row.oa_id
    const oaId = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
    if (!oaId || !normalized(row.case_volume)) continue
    const entry = match(importIdentity(row))
    if (!entry) continue
    const matches = candidates.get(entry.key) ?? new Map<string, NoticeRow>()
    matches.set(oaId, row)
    candidates.set(entry.key, matches)
  }
  return candidates
}

export function narrowPctImportEntries(original: readonly PctImportEntry[], fresh: readonly PctImportEntry[]): PctImportEntry[] {
  const matchFresh = pctImportMatcher(fresh)
  return original.flatMap(entry => {
    const matches = new Set((entry.fallbacks.length ? entry.fallbacks : [''])
      .map(fallback => matchFresh({ serial: entry.serial, fallback })))
    const [match] = matches
    if (matches.size !== 1 || !match) return []
    const systems = entry.systems.filter(mode => match.systems.includes(mode))
    return systems.length ? [{ ...entry, systems }] : []
  })
}

export function choosePctImportOwners(
  entries: readonly PctImportEntry[],
  rows: Record<CustomerMode, readonly NoticeRow[]>
): PctImportEntry[] {
  const matches = { large: eligiblePctImportRows(rows.large, entries), sme: eligiblePctImportRows(rows.sme, entries) }
  return entries.flatMap(entry => {
    const systems = (['large', 'sme'] as const).filter(mode => matches[mode].get(entry.key)?.size)
    if (systems.length !== 1 || !entry.systems.includes(systems[0]) || matches[systems[0]].get(entry.key)?.size !== 1) return []
    return [{ ...entry, systems }]
  })
}
