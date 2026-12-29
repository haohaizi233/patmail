/**
 * Pure dashboard metric math & credibility formatting helpers (Phase 12.0 W6).
 * Kept framework-free so Node unit tests verify exact denominators and labels.
 */

export function formatRatioPct(numerator: number, denominator: number): string {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return '暂无可核验结果'
  }
  const pct = (numerator / denominator) * 100
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`
}

export function computeVerificationPassRate(verified: number, failed: number): {
  denominator: number
  ratio: number | null
  label: string
} {
  const safeVerified = Math.max(0, Number(verified) || 0)
  const safeFailed = Math.max(0, Number(failed) || 0)
  // Skipped items are intentionally EXCLUDED from the verification denominator.
  const denominator = safeVerified + safeFailed
  if (denominator === 0) {
    return { denominator: 0, ratio: null, label: '暂无可核验结果' }
  }
  const ratio = safeVerified / denominator
  return { denominator, ratio, label: formatRatioPct(safeVerified, denominator) }
}

export function computeRunShareBreakdown(overview: {
  totalRuns: number
  workflowCompletedCount?: number
  workflowPartialCount?: number
  workflowFailedCount?: number
}): {
  completedPct: string
  partialPct: string
  failedPct: string
  remainingCount: number
} {
  const total = Math.max(0, Number(overview.totalRuns) || 0)
  const completed = Math.max(0, Number(overview.workflowCompletedCount) || 0)
  const partial = Math.max(0, Number(overview.workflowPartialCount) || 0)
  const failed = Math.max(0, Number(overview.workflowFailedCount) || 0)
  const remainingCount = Math.max(0, total - completed - partial - failed)
  return {
    completedPct: formatRatioPct(completed, total),
    partialPct: formatRatioPct(partial, total),
    failedPct: formatRatioPct(failed, total),
    remainingCount,
  }
}

export function completenessLabelZh(status: string | null | undefined): string {
  const map: Record<string, string> = {
    complete: '完整链路',
    missing_start: '缺少启动事件',
    missing_terminal: '缺少终态事件',
    in_progress: '进行中',
  }
  return status ? (map[status] ?? status) : '未知'
}

export function runGroupLabelZh(group: string | null | undefined): string {
  const map: Record<string, string> = {
    all: '全部诊断',
    counted: '有效执行',
    subflow: '子流程',
    orphan: '孤立请求',
    uncounted: '其他未计入',
  }
  return group ? (map[group] ?? group) : '全部诊断'
}

export function formatIdentityCount(identityMode: string | undefined, activeUsers: number, activeTerminals?: number): string {
  if (identityMode === 'account_identity') {
    return `${activeUsers} 个账号`
  }
  if (identityMode === 'terminal_only') {
    return `未采集（活跃安装 ${activeTerminals ?? activeUsers} 台）`
  }
  return `${activeUsers} 人`
}

export function formatGroupIdentityLabel(
  identityMode: string | undefined,
  activeUsers: number,
  activeTerminals?: number,
): string {
  if (identityMode === 'account_identity') {
    return `${activeUsers} 个账号`
  }
  if (identityMode === 'terminal_only' || (!identityMode && activeUsers === 0)) {
    return activeTerminals !== undefined ? `未采集（活跃终端 ${activeTerminals} 台）` : '未采集'
  }
  if (identityMode === 'mixed') {
    return `已识别 ${activeUsers} 人（部分终端未上报）`
  }
  return `${activeUsers} 人`
}

export interface UnitVerificationEntry {
  key: string
  businessUnit: string
  label: string
  measurementVersion: number
  verified: number
  failed: number
  skipped: number
  denominator: number
  passRateLabel: string
}

export function summarizeMultiUnitVerification(
  units: ReadonlyArray<{
    workflowId?: string
    businessUnit: string
    measurementVersion: number
    metricId?: string
    verified: number
    failed: number
    skipped?: number
  }>,
  unitLabelFn: (unit: string) => string = unit => unit,
): {
  primary: string
  detail: string
  entries: UnitVerificationEntry[]
} {
  if (!units.length) {
    return { primary: '暂无可核验结果', detail: '暂无分单位业务核验记录', entries: [] }
  }
  // Canonical deterministic sort guarantees summary never depends on API array ordering.
  const sorted = [...units].sort((a, b) => {
    const ka = `${a.workflowId ?? ''}|${a.businessUnit}|${a.measurementVersion}|${a.metricId ?? ''}`
    const kb = `${b.workflowId ?? ''}|${b.businessUnit}|${b.measurementVersion}|${b.metricId ?? ''}`
    return ka.localeCompare(kb)
  })
  const entries: UnitVerificationEntry[] = sorted.map(u => {
    const r = computeVerificationPassRate(u.verified, u.failed)
    const label = unitLabelFn(u.businessUnit)
    return {
      key: `${u.workflowId ?? ''}:${u.businessUnit}:v${u.measurementVersion}:${u.metricId ?? ''}`,
      businessUnit: u.businessUnit,
      label,
      measurementVersion: u.measurementVersion,
      verified: Math.max(0, Number(u.verified) || 0),
      failed: Math.max(0, Number(u.failed) || 0),
      skipped: Math.max(0, Number(u.skipped) || 0),
      denominator: r.denominator,
      passRateLabel: r.label,
    }
  })
  if (entries.length === 1) {
    const only = entries[0]
    return {
      primary: only.denominator > 0 ? `${only.verified}/${only.denominator} · ${only.passRateLabel}` : only.passRateLabel,
      detail: `${only.label} v${only.measurementVersion}（跳过 ${only.skipped} 项不计入分母）`,
      entries,
    }
  }
  const withData = entries.filter(e => e.denominator > 0).length
  const primary =
    withData > 0
      ? `共 ${withData}/${entries.length} 组有可核验结果`
      : `0/${entries.length} 组有可核验结果（暂无可核验结果）`
  const detail = entries
    .map(e => {
      const ratePart = e.denominator > 0 ? `${e.verified}/${e.denominator} (${e.passRateLabel})` : '暂无可核验结果'
      return `${e.label} v${e.measurementVersion}: ${ratePart}${e.skipped > 0 ? `，跳过 ${e.skipped}` : ''}`
    })
    .join(' · ')
  return { primary, detail, entries }
}

export function computeComparisonDelta(
  current: number | null | undefined,
  previous: number | null | undefined,
  options: { isRatio?: boolean } = {},
): {
  previous: number | null
  current: number | null
  absoluteDelta: number | null
  relativePct: number | null
  percentagePoints: number | null
  status: 'up' | 'down' | 'flat' | 'new' | 'unavailable'
  label: string
} {
  if (current === null || current === undefined || !Number.isFinite(current)) {
    return {
      previous: previous ?? null,
      current: null,
      absoluteDelta: null,
      relativePct: null,
      percentagePoints: null,
      status: 'unavailable',
      label: '无可比较数据',
    }
  }
  if (previous === null || previous === undefined || !Number.isFinite(previous)) {
    return {
      previous: null,
      current,
      absoluteDelta: null,
      relativePct: null,
      percentagePoints: null,
      status: 'unavailable',
      label: '上周期无数据',
    }
  }

  if (options.isRatio) {
    const pp = (current - previous) * 100
    const rounded = Math.round(pp * 10) / 10
    if (rounded === 0) {
      return { previous, current, absoluteDelta: 0, relativePct: null, percentagePoints: 0, status: 'flat', label: '持平 (0 pp)' }
    }
    const sign = rounded > 0 ? '+' : ''
    return {
      previous,
      current,
      absoluteDelta: current - previous,
      relativePct: null,
      percentagePoints: rounded,
      status: rounded > 0 ? 'up' : 'down',
      label: `${sign}${rounded} pp`,
    }
  }

  const absDelta = current - previous
  if (previous === 0) {
    if (current === 0) {
      return { previous, current, absoluteDelta: 0, relativePct: null, percentagePoints: null, status: 'flat', label: '无变化' }
    }
    return { previous, current, absoluteDelta: absDelta, relativePct: null, percentagePoints: null, status: 'new', label: '新增' }
  }
  const rel = ((current - previous) / Math.abs(previous)) * 100
  const roundedRel = Math.round(rel * 10) / 10
  if (roundedRel === 0) {
    return { previous, current, absoluteDelta: absDelta, relativePct: 0, percentagePoints: null, status: 'flat', label: '持平' }
  }
  const sign = roundedRel > 0 ? '+' : ''
  return {
    previous,
    current,
    absoluteDelta: absDelta,
    relativePct: roundedRel,
    percentagePoints: null,
    status: roundedRel > 0 ? 'up' : 'down',
    label: `${sign}${roundedRel}%`,
  }
}
