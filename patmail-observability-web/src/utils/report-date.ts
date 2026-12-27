export const DEFAULT_REPORT_TIMEZONE = 'Asia/Shanghai'

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export type QuickDatePreset = 'today' | 'yesterday' | '7d' | '30d'

/**
 * Format an instant as YYYY-MM-DD in the configured IANA report timezone
 * (strictly independent of browser local timezone and UTC `toISOString()`).
 */
export function formatDateInTimeZone(instant: Date, timeZone: string = DEFAULT_REPORT_TIMEZONE): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant)
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]))
  return `${map.year}-${map.month}-${map.day}`
}

/**
 * Calendar-day arithmetic on YYYY-MM-DD using pure UTC Gregorian date math
 * (never fixed-ms subtraction against local time).
 */
export function addCalendarDays(dateKey: string, deltaDays: number): string {
  const match = DATE_ONLY_RE.exec(dateKey.trim())
  if (!match) throw new Error(`无效日期格式: ${dateKey}`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const d = new Date(Date.UTC(year, month - 1, day))
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new Error(`无效日历日期: ${dateKey}`)
  }
  d.setUTCDate(d.getUTCDate() + deltaDays)
  const y = String(d.getUTCFullYear()).padStart(4, '0')
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${dd}`
}

export function computeQuickDateRange(
  preset: QuickDatePreset,
  now: Date = new Date(),
  timeZone: string = DEFAULT_REPORT_TIMEZONE,
): { from: string; to: string } {
  const today = formatDateInTimeZone(now, timeZone)
  if (preset === 'today') {
    return { from: today, to: today }
  }
  if (preset === 'yesterday') {
    const yesterday = addCalendarDays(today, -1)
    return { from: yesterday, to: yesterday }
  }
  if (preset === '7d') {
    return { from: addCalendarDays(today, -6), to: today }
  }
  return { from: addCalendarDays(today, -29), to: today }
}

export function isValidCalendarDate(raw: string): boolean {
  const match = DATE_ONLY_RE.exec(raw.trim())
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const d = new Date(Date.UTC(year, month - 1, day))
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}

export function validateDateRangeInput(
  from: string,
  to: string,
): { ok: true; from: string; to: string } | { ok: false; message: string } {
  const cleanFrom = from.trim()
  const cleanTo = to.trim()
  if (cleanFrom && !isValidCalendarDate(cleanFrom)) {
    return { ok: false, message: `开始日期无效（应为 YYYY-MM-DD）：${cleanFrom}` }
  }
  if (cleanTo && !isValidCalendarDate(cleanTo)) {
    return { ok: false, message: `截止日期无效（应为 YYYY-MM-DD）：${cleanTo}` }
  }
  if (cleanFrom && cleanTo && cleanFrom > cleanTo) {
    return { ok: false, message: '开始日期不能晚于截止日期，请调整后重试' }
  }
  return { ok: true, from: cleanFrom, to: cleanTo }
}

export function buildDateQueryParams(
  from: string,
  to: string,
  extra?: Record<string, string>,
): URLSearchParams {
  const params = new URLSearchParams()
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v) params.set(k, v)
    }
  }
  const cleanFrom = from.trim()
  const cleanTo = to.trim()
  if (cleanFrom) params.set('from', cleanFrom)
  if (cleanTo) params.set('to', cleanTo)
  return params
}
