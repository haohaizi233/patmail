import type { ExpectedAccountScope } from '../shared/connection'
import { isRecord } from '../shared/guards'
import {
  isLawRemarkRow,
  isLawVolume,
  LAW_REMARKS_MAX_CASES,
  LAW_REMARKS_WORKFLOW_ID,
  type LawRemarkRow,
} from '../shared/law-remarks'

export type LawRemarkGuardCategory = 'closed' | 'reviewed-or-order' | 'format-limit' | 'other'
export const LAW_REMARKS_CONCURRENCY = 6

export interface ProcInfoColumnDef {
  name: string
  editable: boolean
  nullableType: boolean
}

function extractBraceBlock(source: string, openBraceIndex: number): string {
  if (openBraceIndex < 0 || source[openBraceIndex] !== '{') return ''
  let depth = 0
  let quote: string | null = null
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(openBraceIndex + 1, i)
    }
  }
  return ''
}

export function parseProcInfoSchema(scriptText: string): ProcInfoColumnDef[] {
  const baseIdx = scriptText.indexOf('CaseProcPara.BaseInfo')
  if (baseIdx < 0) return []
  const baseOpen = scriptText.indexOf('{', baseIdx)
  const baseBody = extractBraceBlock(scriptText, baseOpen)
  if (!baseBody) return []
  const procMatch = /\bp_proc_info\s*:\s*\{/.exec(baseBody)
  if (!procMatch) return []
  const procOpen = procMatch.index + procMatch[0].length - 1
  const procBody = extractBraceBlock(baseBody, procOpen)
  if (!procBody) return []

  const clean = procBody
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '')

  const columns: ProcInfoColumnDef[] = []
  const seen = new Set<string>()
  let i = 0
  while (i < clean.length) {
    while (i < clean.length && /[\s,]/.test(clean[i])) i += 1
    if (i >= clean.length) break
    const keyMatch = /^([A-Za-z0-9_]+)\s*:\s*\{/.exec(clean.slice(i))
    if (!keyMatch) {
      i += 1
      continue
    }
    const name = keyMatch[1]
    const openIdx = i + keyMatch[0].length - 1
    const body = extractBraceBlock(clean, openIdx)
    i = openIdx + body.length + 2
    if (seen.has(name)) continue
    seen.add(name)
    const editFalse = /\bEdit\s*:\s*['"]false['"]/i.test(body)
    const nullableType = /\bdataType\s*:\s*['"](?:datetime|int)['"]/i.test(body)
    columns.push({
      name,
      editable: !editFalse && name !== 'is_valid',
      nullableType,
    })
  }
  return columns
}

const escapeProcXml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/&/g, '&amp;')

export function buildProcSaveElement(
  procId: string,
  schema: readonly ProcInfoColumnDef[],
  row: Record<string, unknown>,
  proposedNote: string,
): string {
  let inner = `&lt;proc_id&gt;${procId}&lt;/proc_id&gt;`
  for (const col of schema) {
    if (!col.editable || col.name === 'proc_id') continue
    const rawVal = row[col.name]
    let value = col.name === 'proc_note'
      ? proposedNote
      : (typeof rawVal === 'string'
          ? rawVal
          : typeof rawVal === 'number' || typeof rawVal === 'boolean'
            ? String(rawVal)
            : '')
    if (col.nullableType && !value) {
      value = '_date_null'
    }
    inner += `&lt;${col.name}&gt;${escapeProcXml(value)}&lt;/${col.name}&gt;`
  }
  return `&lt;p_proc_info&gt;${inner}&lt;/p_proc_info&gt;`
}

export async function runLawRemarkPipeline<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldStop?: () => boolean,
): Promise<void> {
  if (!items.length) return
  const poolSize = Math.min(Math.max(1, Math.floor(concurrency)), items.length)
  let nextIndex = 0
  const runWorker = async (): Promise<void> => {
    while (!shouldStop?.()) {
      const index = nextIndex
      if (index >= items.length) return
      nextIndex += 1
      await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: poolSize }, () => runWorker()))
}
export type LawRemarkDeskPhase = 'idle' | 'preflighting' | 'writing' | 'verifying' | 'paused' | 'done'
export type LawRemarkStatusFilter = 'all' | 'ready' | 'guarded' | 'done' | 'issue'

export interface LawRemarkDeskSnapshot {
  version: 1
  savedAt: number
  mode: 'large' | 'sme'
  text: string
  rows: LawRemarkRow[]
  selected: string[]
  statusFilter: LawRemarkStatusFilter
  scope: ExpectedAccountScope | null
  phase: LawRemarkDeskPhase
  progressDone: number
  progressTotal: number
  notice: string
}

const VALID_PHASES = new Set<LawRemarkDeskPhase>(['idle', 'preflighting', 'writing', 'verifying', 'paused', 'done'])
const VALID_FILTERS = new Set<LawRemarkStatusFilter>(['all', 'ready', 'guarded', 'done', 'issue'])

export function lawRemarksDeskScope(origin: string, operatorId: string, mode: 'large' | 'sme'): string {
  return JSON.stringify([LAW_REMARKS_WORKFLOW_ID, origin, operatorId.toLowerCase(), mode])
}

function parseExpectedScope(value: unknown): ExpectedAccountScope | null {
  if (!isRecord(value)) return null
  if (
    typeof value.easyOrigin !== 'string' ||
    typeof value.operatorId !== 'string' ||
    typeof value.easyTabId !== 'number' ||
    !Number.isInteger(value.easyTabId) ||
    typeof value.connectionVersion !== 'number' ||
    !Number.isSafeInteger(value.connectionVersion)
  ) {
    return null
  }
  return {
    easyOrigin: value.easyOrigin,
    operatorId: value.operatorId,
    easyTabId: value.easyTabId,
    connectionVersion: value.connectionVersion,
  }
}

export function parseLawRemarkDeskSnapshot(raw: unknown): LawRemarkDeskSnapshot | null {
  if (!isRecord(raw) || raw.version !== 1) return null
  if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt)) return null
  if (raw.mode !== 'large' && raw.mode !== 'sme') return null
  if (typeof raw.text !== 'string') return null
  if (!Array.isArray(raw.rows) || !raw.rows.every(isLawRemarkRow)) return null
  if (!Array.isArray(raw.selected) || !raw.selected.every(item => typeof item === 'string' && isLawVolume(item))) return null
  if (typeof raw.statusFilter !== 'string' || !VALID_FILTERS.has(raw.statusFilter as LawRemarkStatusFilter)) return null
  if (typeof raw.phase !== 'string' || !VALID_PHASES.has(raw.phase as LawRemarkDeskPhase)) return null
  if (typeof raw.progressDone !== 'number' || !Number.isFinite(raw.progressDone) || raw.progressDone < 0) return null
  if (typeof raw.progressTotal !== 'number' || !Number.isFinite(raw.progressTotal) || raw.progressTotal < 0) return null
  if (typeof raw.notice !== 'string') return null

  const scope = raw.scope === null ? null : parseExpectedScope(raw.scope)
  if (raw.scope !== null && !scope) return null

  return {
    version: 1,
    savedAt: raw.savedAt,
    mode: raw.mode,
    text: raw.text,
    rows: raw.rows.map(row => ({
      ...row,
      target: row.target ? { ...row.target } : undefined,
      pdfRef: row.pdfRef ? { ...row.pdfRef } : undefined,
      pdfLaws: row.pdfLaws ? [...row.pdfLaws] : undefined,
    })),
    selected: [...raw.selected],
    statusFilter: raw.statusFilter as LawRemarkStatusFilter,
    scope,
    phase: raw.phase as LawRemarkDeskPhase,
    progressDone: raw.progressDone,
    progressTotal: raw.progressTotal,
    notice: raw.notice,
  }
}

export function chunkLawRemarkVolumes(
  volumes: readonly string[],
  batchSize = LAW_REMARKS_MAX_CASES
): string[][] {
  const size = Math.max(1, Math.floor(batchSize))
  const batches: string[][] = []
  for (let i = 0; i < volumes.length; i += size) {
    batches.push(volumes.slice(i, i + size))
  }
  return batches
}

export function classifyLawRemarkGuardReason(message: string): LawRemarkGuardCategory {
  if (message.includes('已结案')) return 'closed'
  if (message.includes('已审核') || message.includes('市场订单')) return 'reviewed-or-order'
  if (message.includes('格式受限') || message.includes('16,000') || message.includes('更新时间')) return 'format-limit'
  return 'other'
}

export function parseLawRemarkVolumes(input: string): string[] {
  const seen = new Set<string>()
  return input.split(/[\s,，;；、]+/u).filter(volume => {
    const key = volume.toUpperCase()
    if (!isLawVolume(volume) || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function lawRemarkVolumesFromSheet(rows: readonly (readonly string[])[]): string[] {
  for (const [index, row] of rows.slice(0, 2).entries()) {
    const headings = row.map(cell => cell.trim())
    const ownColumn = headings.indexOf('我方文号')
    const column = ownColumn >= 0 ? ownColumn : headings.indexOf('文号')
    if (column >= 0) return parseLawRemarkVolumes(rows.slice(index + 1).map(record => record[column] ?? '').join('\n'))
  }
  return []
}

export const normalizeLawRemark = (text: string): string => text.replace(/\r\n?/g, '\n')

export function appendMissingLaws(original: string, laws: readonly string[]): string {
  const current = normalizeLawRemark(original)
  const existing = new Set(current.split('\n').map(line => line.trim()))
  const missing: string[] = []
  for (const law of laws) {
    for (const line of normalizeLawRemark(law).split('\n')) {
      const clause = line.trim()
      if (!clause || clause === '引用法条' || existing.has(clause)) continue
      missing.push(clause)
      existing.add(clause)
    }
  }
  if (!missing.length) return current
  return (current.trim() ? current.trimEnd() + '\n' : '') + missing.join('\n')
}
