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
  if (identityMode === 'terminal_only') {
    return `未采集（活跃安装 ${activeTerminals ?? activeUsers} 台）`
  }
  return `${activeUsers} 人`
}
