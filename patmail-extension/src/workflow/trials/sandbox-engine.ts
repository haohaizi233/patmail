// Pure deterministic step execution engine for Phase 14.8 sandbox.
// Strictly re-resolves capabilities via local static TrialPolicy — never executes caller code.
// ZERO network, ZERO extension APIs, ZERO storage, ZERO XLSX bytes, ZERO downloads.

import {
  deduplicateRecordsPure,
  filterRecordsPure,
  parseTablePure,
} from '../capabilities/pure-ops'
import type { TrialArtifactPreview, TrialCapabilityMode } from './contracts'
import { getTrialFixtureById } from './fixtures'
import { checkValueBudget, TRIAL_LIMITS, utf8ByteLength } from './limits'
import { evaluateTrialCapability } from './policy'

const DANGEROUS_HEADERS = new Set(['__proto__', 'constructor', 'prototype'])

function asText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || value === undefined) return fallback
  return JSON.stringify(value)
}

/**
 * Strict trial wrapper around shared parseTablePure.
 * Rejects duplicate headers, dangerous prototype headers, and oversized tables.
 */
export function parseTableTrialPure(
  rawText: unknown,
):
  | { ok: true; value: { records: Record<string, string>[]; total: number } }
  | { ok: false; code: string; message: string } {
  const raw = asText(rawText).trim()
  if (!raw) {
    return { ok: true, value: { records: [], total: 0 } }
  }
  if (utf8ByteLength(raw) > TRIAL_LIMITS.maxInputBytes) {
    return {
      ok: false,
      code: 'TRIAL_BYTES_EXCEEDED',
      message: `表格文本超过试运行输入上限（最大 ${Math.floor(TRIAL_LIMITS.maxInputBytes / 1024)} KiB）。`,
    }
  }
  const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0)
  if (lines.length - 1 > TRIAL_LIMITS.maxRows) {
    return {
      ok: false,
      code: 'TRIAL_ROWS_EXCEEDED',
      message: `表格行数超过试运行上限（最大 ${TRIAL_LIMITS.maxRows} 行）。`,
    }
  }
  const sep = lines[0].includes('\t') ? '\t' : ','
  const headers = lines[0].split(sep).map(h => h.trim())
  if (headers.length > TRIAL_LIMITS.maxFieldsPerRecord) {
    return {
      ok: false,
      code: 'TRIAL_FIELDS_EXCEEDED',
      message: `表格列数超过试运行上限（最大 ${TRIAL_LIMITS.maxFieldsPerRecord} 列）。`,
    }
  }
  const seen = new Set<string>()
  for (const h of headers) {
    if (!h) continue
    if (DANGEROUS_HEADERS.has(h)) {
      return {
        ok: false,
        code: 'TRIAL_DANGEROUS_HEADER',
        message: `表格包含禁止的表头名称「${h}」。`,
      }
    }
    if (seen.has(h)) {
      return {
        ok: false,
        code: 'TRIAL_DUPLICATE_HEADER',
        message: `表格包含重复表头「${h}」，请修正后再试运行。`,
      }
    }
    seen.add(h)
  }

  const parsed = parseTablePure(raw)
  const outErr = checkValueBudget(parsed, TRIAL_LIMITS.maxStepOutputBytes)
  if (outErr) {
    return { ok: false, code: outErr.code, message: outErr.message }
  }
  return { ok: true, value: parsed }
}

export interface ExecuteTrialStepInput {
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly mode: TrialCapabilityMode
  readonly params: Record<string, unknown>
  readonly fixtureId?: string
}

export type ExecuteTrialStepOutput =
  | {
      ok: true
      value: unknown
      simulation?: boolean
      artifactPreview?: TrialArtifactPreview
    }
  | {
      ok: false
      code: string
      message: string
    }

export function executeTrialStepPure(input: ExecuteTrialStepInput): ExecuteTrialStepOutput {
  const decision = evaluateTrialCapability(input.capabilityId, input.capabilityVersion)
  if (!decision.allowed) {
    return { ok: false, code: decision.code, message: decision.reason }
  }
  if (decision.entry.mode !== input.mode) {
    return {
      ok: false,
      code: 'TRIAL_MODE_MISMATCH',
      message: `能力 ${input.capabilityId}@v${input.capabilityVersion} 试运行模式与准入策略不一致。`,
    }
  }

  switch (decision.entry.executorKey) {
    case 'trial.parse-table': {
      return parseTableTrialPure(input.params.rawText)
    }
    case 'trial.filter-records': {
      const budgetErr = checkValueBudget(input.params.records, TRIAL_LIMITS.maxInputBytes)
      if (budgetErr) return { ok: false, code: budgetErr.code, message: budgetErr.message }
      const result = filterRecordsPure({
        records: input.params.records,
        field: input.params.field,
        equals: input.params.equals,
      })
      return { ok: true, value: result }
    }
    case 'trial.deduplicate-records': {
      const budgetErr = checkValueBudget(input.params.records, TRIAL_LIMITS.maxInputBytes)
      if (budgetErr) return { ok: false, code: budgetErr.code, message: budgetErr.message }
      const result = deduplicateRecordsPure({
        records: input.params.records,
        keyField: input.params.keyField,
      })
      return { ok: true, value: result }
    }
    case 'trial.easy-query-fixture': {
      const hasExplicitRecords = Array.isArray(input.params.records) && input.params.records.length > 0
      const fixtureId = input.fixtureId ?? decision.entry.fixtureId ?? ''
      const fixture = fixtureId ? getTrialFixtureById(fixtureId) : undefined
      if (!hasExplicitRecords && (!fixture || !Array.isArray(fixture.sampleValue))) {
        return {
          ok: false,
          code: 'TRIAL_FIXTURE_MISSING',
          message: `未找到可用的离线合成夹具（${fixtureId || '未指定'}），已阻断模拟查询。`,
        }
      }
      const source: readonly unknown[] = hasExplicitRecords
        ? (input.params.records as readonly unknown[])
        : (fixture!.sampleValue as readonly unknown[])
      const customer = asText(input.params.customer).trim().toLowerCase()
      const keyword = asText(input.params.keyword).trim().toLowerCase()
      const limit =
        typeof input.params.limit === 'number' && Number.isFinite(input.params.limit)
          ? Math.max(1, Math.min(TRIAL_LIMITS.maxRows, Math.floor(input.params.limit)))
          : 200
      const filtered = source
        .filter(row => {
          if (!row || typeof row !== 'object') return false
          const r = row as Record<string, unknown>
          if (customer && !asText(r.customerName ?? r.customer).toLowerCase().includes(customer)) return false
          if (keyword && !JSON.stringify(r).toLowerCase().includes(keyword)) return false
          return true
        })
        .slice(0, limit)
      return {
        ok: true,
        simulation: true,
        value: {
          records: filtered,
          total: filtered.length,
          simulation: true,
        },
      }
    }
    case 'trial.excel-preview': {
      const records = Array.isArray(input.params.records) ? input.params.records : []
      const filename = asText(input.params.filename, 'trial-preview.xlsx') || 'trial-preview.xlsx'
      const sheetName = asText(input.params.sheetName, '导出预览') || '导出预览'
      const colSet = new Set<string>()
      for (const row of records) {
        if (row && typeof row === 'object' && !Array.isArray(row)) {
          for (const k of Object.keys(row as Record<string, unknown>)) colSet.add(k)
        }
      }
      const columns = [...colSet].slice(0, TRIAL_LIMITS.maxFieldsPerRecord)
      const preview: TrialArtifactPreview = {
        kind: 'xlsx-preview',
        filename,
        sheetName,
        rowCount: records.length,
        columnCount: columns.length,
        columns,
        bytesGenerated: 0,
        downloaded: false,
      }
      return {
        ok: true,
        artifactPreview: preview,
        value: preview,
      }
    }
    case 'trial.manual-confirm': {
      return {
        ok: false,
        code: 'TRIAL_MANUAL_PAUSE_REQUIRED',
        message: '人工核对步骤必须由宿主显式暂停等待用户操作，禁止在沙箱内自动通过。',
      }
    }
    default: {
      return {
        ok: false,
        code: 'TRIAL_CAPABILITY_DENIED',
        message: `未准入的试运行能力：${input.capabilityId}@v${input.capabilityVersion}`,
      }
    }
  }
}
