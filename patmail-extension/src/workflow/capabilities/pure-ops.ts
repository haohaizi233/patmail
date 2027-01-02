// Pure, side-effect-free table/record transformation algorithms shared between
// legacy capability runtime and Phase 14.8 isolated sandbox trials.
// Must remain free of DOM, Chrome extension APIs, network, storage, and XLSX encoders.

import { isRecord } from '../../shared/guards'

function asText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || value === undefined) return fallback
  return JSON.stringify(value)
}

export interface ParsedTableResult {
  records: Record<string, string>[]
  total: number
}

export function parseTablePure(rawText: unknown): ParsedTableResult {
  const raw = asText(rawText).trim()
  if (!raw) return { records: [], total: 0 }
  const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0)
  if (!lines.length) return { records: [], total: 0 }
  const sep = lines[0].includes('\t') ? '\t' : ','
  const headers = lines[0].split(sep).map(h => h.trim())
  const records = lines.slice(1).map(line => {
    const cells = line.split(sep).map(c => c.trim())
    const obj: Record<string, string> = {}
    headers.forEach((h, i) => {
      if (h) obj[h] = cells[i] ?? ''
    })
    return obj
  })
  return { records, total: records.length }
}

export interface FilterRecordsResult {
  records: unknown[]
  matchedCount: number
}

export function filterRecordsPure(params: {
  records: unknown
  field?: unknown
  equals?: unknown
}): FilterRecordsResult {
  const source = Array.isArray(params.records) ? params.records : []
  const field = asText(params.field, 'status')
  const equals = asText(params.equals).trim()
  const records = source.filter(row => {
    if (!isRecord(row)) return false
    const val = row[field]
    if (equals) return asText(val) === equals
    return val !== undefined && val !== null && asText(val).trim() !== ''
  })
  return { records, matchedCount: records.length }
}

export interface DeduplicateRecordsResult {
  records: unknown[]
  removedCount: number
}

export function deduplicateRecordsPure(params: {
  records: unknown
  keyField?: unknown
}): DeduplicateRecordsResult {
  const source = Array.isArray(params.records) ? params.records : []
  const keyField = asText(params.keyField, 'caseVolume')
  const seen = new Set<string>()
  const records: unknown[] = []
  for (const row of source) {
    if (!isRecord(row)) continue
    const key = asText(row[keyField]).trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    records.push(row)
  }
  return { records, removedCount: source.length - records.length }
}
