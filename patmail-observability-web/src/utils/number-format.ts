/**
 * Number formatting utilities (Phase 12.1).
 * Strictly distinguishes 0 (confirmed zero) from null/undefined (unknown/N/A).
 */

export function formatInt(val: number | null | undefined, emptyLabel = '—'): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return emptyLabel
  return Math.round(val).toLocaleString('zh-CN')
}

export function formatDecimal(val: number | null | undefined, digits = 1, emptyLabel = '—'): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return emptyLabel
  return val.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: digits })
}

export function formatCompactNumber(val: number | null | undefined, emptyLabel = '—'): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return emptyLabel
  const abs = Math.abs(val)
  if (abs >= 10_000) return `${(val / 10_000).toFixed(1)}万`
  return formatInt(val, emptyLabel)
}

export function formatPercent(ratio: number | null | undefined, digits = 1, emptyLabel = '—'): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return emptyLabel
  const pct = ratio * 100
  return `${Number.isInteger(pct) ? pct : pct.toFixed(digits)}%`
}

export function formatHours(hours: number | null | undefined, emptyLabel = '暂未配置'): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return emptyLabel
  if (Math.abs(hours) < 0.01 && hours !== 0) return '< 0.01 h'
  return `${Number.isInteger(hours) ? hours : hours.toFixed(2)} h`
}

export function formatSignedDelta(
  val: number | null | undefined,
  unit: '%' | 'pp' | '' = '',
  digits = 1,
): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—'
  const sign = val > 0 ? '+' : ''
  const num = Number.isInteger(val) ? String(val) : val.toFixed(digits)
  return `${sign}${num}${unit}`
}

export function maskInstallationId(id: string | null | undefined): string {
  if (!id) return '—'
  if (id.length <= 12) return id
  return `${id.slice(0, 6)}…${id.slice(-4)}`
}
