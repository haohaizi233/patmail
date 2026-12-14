import { systemScope } from '../recovery/wal-ledger'
import type { AgentQuotaCaseRow, AgentQuotaDateRange, AgentQuotaParams, AgentQuotaReport } from './agent-quota'

export interface AgentQuotaPendingExport {
  mode: 'large' | 'small'
  sourceLabel: string
  targetGuid?: string
  knownGuids: string[]
  startedAt: number
  submittedAt?: number
  remainingRanges?: AgentQuotaDateRange[]
  completedRangeLabels?: string[]
  totalRanges?: number
  params: AgentQuotaParams
}

/**
 * Compact tuple encoding for an AgentQuotaCaseRow:
 * `[agentIndex, filingDate, applyTypeCode]`
 * where applyTypeCode is: `0` = 发明, `1` = 实用新型, `2` = 外观设计.
 */
export type CompactAgentQuotaCase = [number, string, 0 | 1 | 2]

export interface AgentQuotaDeskSnapshot {
  version: 1
  savedAt: number
  mode: 'large' | 'small'
  params: AgentQuotaParams
  dataSourceLabel: string
  agentKeyword: string
  onlyNegative: boolean
  agents: string[]
  compactCases: CompactAgentQuotaCase[]
  previewCases: AgentQuotaCaseRow[]
  report: AgentQuotaReport | null
  pendingExport: AgentQuotaPendingExport | null
}

const MAX_SNAPSHOT_CASES = 200_000
const MAX_PENDING_KNOWN_GUIDS = 500
const MAX_PREVIEW_CASES = 20
export const PENDING_EXPORT_MAX_AGE_MS = 10 * 60 * 1000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function agentQuotaDeskScope(origin: string, operatorId = '', mode?: 'large' | 'sme'): string {
  const op = operatorId.trim().slice(0, 64) || 'anonymous'
  const leaf = mode ? `agent-quota:${mode}:${op}` : `agent-quota:${op}`
  return systemScope(origin, leaf)
}

function encodeApplyType(applyType: AgentQuotaCaseRow['applyType']): 0 | 1 | 2 {
  if (applyType === '发明') return 0
  if (applyType === '实用新型') return 1
  return 2
}

function decodeApplyType(code: number): AgentQuotaCaseRow['applyType'] | null {
  if (code === 0) return '发明'
  if (code === 1) return '实用新型'
  if (code === 2) return '外观设计'
  return null
}

export function encodeCompactCases(cases: AgentQuotaCaseRow[]): {
  agents: string[]
  compactCases: CompactAgentQuotaCase[]
} {
  const agentIndexMap = new Map<string, number>()
  const agents: string[] = []
  const compactCases: CompactAgentQuotaCase[] = []
  const limit = Math.min(cases.length, MAX_SNAPSHOT_CASES)
  for (let i = 0; i < limit; i++) {
    const row = cases[i]
    let idx = agentIndexMap.get(row.agent)
    if (idx === undefined) {
      idx = agents.length
      agentIndexMap.set(row.agent, idx)
      agents.push(row.agent)
    }
    compactCases.push([idx, row.filingDate, encodeApplyType(row.applyType)])
  }
  return { agents, compactCases }
}

export function decodeCompactCases(
  agents: unknown,
  compactCases: unknown,
): AgentQuotaCaseRow[] {
  if (!Array.isArray(agents) || !Array.isArray(compactCases)) return []
  const safeAgents = agents.filter((item): item is string => typeof item === 'string')
  if (!safeAgents.length) return []
  const rows: AgentQuotaCaseRow[] = []
  const limit = Math.min(compactCases.length, MAX_SNAPSHOT_CASES)
  for (let i = 0; i < limit; i++) {
    const entry: unknown = compactCases[i]
    if (!Array.isArray(entry) || entry.length < 3) continue
    const tuple = entry as unknown[]
    const idx = tuple[0]
    const filingDate = tuple[1]
    const typeCode = tuple[2]
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= safeAgents.length) continue
    if (typeof filingDate !== 'string' || !filingDate) continue
    if (typeof typeCode !== 'number') continue
    const applyType = decodeApplyType(typeCode)
    if (!applyType) continue
    rows.push({
      agent: safeAgents[idx],
      filingDate,
      applyType,
      caseVolume: '',
    })
  }
  return rows
}

function parseParams(raw: unknown): AgentQuotaParams | null {
  if (!isRecord(raw)) return null
  const monthlyInventUtilityTotal = asFiniteNumber(raw.monthlyInventUtilityTotal, 20)
  const monthlyDesign = asFiniteNumber(raw.monthlyDesign, 13)
  const yearlyLimitTwo = asFiniteNumber(raw.yearlyLimitTwo, 240)
  const yearlyLimitThree = asFiniteNumber(raw.yearlyLimitThree, 400)
  const cutoffDate = asString(raw.cutoffDate)
  const startDate = asString(raw.startDate)
  if (!cutoffDate) return null
  return {
    monthlyInventUtilityTotal,
    monthlyDesign,
    yearlyLimitTwo,
    yearlyLimitThree,
    cutoffDate,
    startDate,
  }
}

function parseDateRanges(raw: unknown): AgentQuotaDateRange[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AgentQuotaDateRange[] = []
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) continue
    const startDate = asString(item.startDate)
    const endDate = asString(item.endDate)
    const label = asString(item.label)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) continue
    out.push({ startDate, endDate, label: label || `${startDate}~${endDate}` })
  }
  return out
}

function parsePendingExport(raw: unknown): AgentQuotaPendingExport | null {
  if (!isRecord(raw)) return null
  const mode = raw.mode === 'small' ? 'small' : raw.mode === 'large' ? 'large' : null
  if (!mode) return null
  const startedAt = asFiniteNumber(raw.startedAt, 0)
  if (startedAt <= 0) return null
  const params = parseParams(raw.params)
  if (!params) return null
  const targetGuid = typeof raw.targetGuid === 'string' && raw.targetGuid ? raw.targetGuid : undefined
  const knownGuids = Array.isArray(raw.knownGuids)
    ? raw.knownGuids.filter((g): g is string => typeof g === 'string' && g.length > 0).slice(0, MAX_PENDING_KNOWN_GUIDS)
    : []
  const submittedAt = typeof raw.submittedAt === 'number' && Number.isFinite(raw.submittedAt) && raw.submittedAt > 0
    ? raw.submittedAt
    : undefined
  const remainingRanges = parseDateRanges(raw.remainingRanges)
  const completedRangeLabels = Array.isArray(raw.completedRangeLabels)
    ? raw.completedRangeLabels.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : undefined
  const totalRanges = typeof raw.totalRanges === 'number' && Number.isInteger(raw.totalRanges) && raw.totalRanges > 0
    ? raw.totalRanges
    : undefined
  return {
    mode,
    sourceLabel: asString(raw.sourceLabel, mode === 'large' ? '大客户（纯接口拉取）' : '中小客户（纯接口拉取）'),
    targetGuid,
    knownGuids,
    startedAt,
    ...(submittedAt !== undefined ? { submittedAt } : {}),
    ...(remainingRanges !== undefined ? { remainingRanges } : {}),
    ...(completedRangeLabels !== undefined ? { completedRangeLabels } : {}),
    ...(totalRanges !== undefined ? { totalRanges } : {}),
    params,
  }
}

function parsePreviewCases(raw: unknown): AgentQuotaCaseRow[] {
  if (!Array.isArray(raw)) return []
  const result: AgentQuotaCaseRow[] = []
  for (const item of raw.slice(0, MAX_PREVIEW_CASES)) {
    if (!isRecord(item)) continue
    const agent = asString(item.agent)
    const filingDate = asString(item.filingDate)
    const applyType = item.applyType
    if (!agent || !filingDate) continue
    if (applyType !== '发明' && applyType !== '实用新型' && applyType !== '外观设计') continue
    result.push({
      agent,
      filingDate,
      applyType,
      caseVolume: asString(item.caseVolume),
    })
  }
  return result
}

function parseReport(raw: unknown): AgentQuotaReport | null {
  if (!isRecord(raw)) return null
  if (
    !Array.isArray(raw.months) ||
    !Array.isArray(raw.rows) ||
    typeof raw.totalInputCases !== 'number' ||
    typeof raw.validCases !== 'number' ||
    typeof raw.negativeAgents !== 'number'
  ) {
    return null
  }
  return raw as unknown as AgentQuotaReport
}

export function isPendingExportFresh(pending: AgentQuotaPendingExport, now = Date.now()): boolean {
  return now - pending.startedAt >= 0 && now - pending.startedAt <= PENDING_EXPORT_MAX_AGE_MS
}

export function parseAgentQuotaDeskSnapshot(raw: unknown): AgentQuotaDeskSnapshot | null {
  if (!isRecord(raw)) return null
  if (raw.forgotten === true) return null
  if (raw.version !== 1) return null
  const params = parseParams(raw.params)
  if (!params) return null
  const mode = raw.mode === 'small' ? 'small' : 'large'
  const agents = Array.isArray(raw.agents)
    ? raw.agents.filter((a): a is string => typeof a === 'string')
    : []
  const compactCases = Array.isArray(raw.compactCases)
    ? (raw.compactCases as CompactAgentQuotaCase[])
    : []
  return {
    version: 1,
    savedAt: asFiniteNumber(raw.savedAt, Date.now()),
    mode,
    params,
    dataSourceLabel: asString(raw.dataSourceLabel),
    agentKeyword: asString(raw.agentKeyword),
    onlyNegative: raw.onlyNegative === true,
    agents,
    compactCases,
    previewCases: parsePreviewCases(raw.previewCases),
    report: parseReport(raw.report),
    pendingExport: parsePendingExport(raw.pendingExport),
  }
}
