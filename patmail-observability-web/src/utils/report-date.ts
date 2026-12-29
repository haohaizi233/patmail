export const DEFAULT_REPORT_TIMEZONE = 'Asia/Shanghai'

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:[Zz]|[+-]\d{2}:\d{2})$/

export type QuickDatePreset =
  | 'today'
  | 'yesterday'
  | '7d'
  | '14d'
  | '30d'
  | 'this_week'
  | 'last_week'
  | 'this_month'
  | 'last_month'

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

export function daysBetweenInclusive(from: string, to: string): number {
  const mf = DATE_ONLY_RE.exec(from.trim())
  const mt = DATE_ONLY_RE.exec(to.trim())
  if (!mf || !mt) return 0
  const df = Date.UTC(Number(mf[1]), Number(mf[2]) - 1, Number(mf[3]))
  const dt = Date.UTC(Number(mt[1]), Number(mt[2]) - 1, Number(mt[3]))
  return Math.floor((dt - df) / 86_400_000) + 1
}

/**
 * Compute a YYYY-MM-DD date offset from "today" in the given IANA timezone.
 * Strictly avoids fixed +8h millisecond arithmetic.
 */
export function offsetDateInTimeZone(
  daysOffset = 0,
  timeZone: string = DEFAULT_REPORT_TIMEZONE,
  now: Date = new Date(),
): string {
  const today = formatDateInTimeZone(now, timeZone)
  return daysOffset === 0 ? today : addCalendarDays(today, daysOffset)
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
  if (preset === '14d') {
    return { from: addCalendarDays(today, -13), to: today }
  }
  if (preset === 'this_week') {
    const [y, m, d] = today.split('-').map(Number)
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay() // 0=Sun..6=Sat
    const mondayOffset = dow === 0 ? -6 : 1 - dow
    return { from: addCalendarDays(today, mondayOffset), to: today }
  }
  if (preset === 'last_week') {
    const [y, m, d] = today.split('-').map(Number)
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
    const mondayOffset = dow === 0 ? -6 : 1 - dow
    const thisMonday = addCalendarDays(today, mondayOffset)
    return { from: addCalendarDays(thisMonday, -7), to: addCalendarDays(thisMonday, -1) }
  }
  if (preset === 'this_month') {
    return { from: `${today.slice(0, 7)}-01`, to: today }
  }
  if (preset === 'last_month') {
    const [y, m] = today.split('-').map(Number)
    const prevLast = new Date(Date.UTC(y, m - 1, 0))
    const py = String(prevLast.getUTCFullYear()).padStart(4, '0')
    const pm = String(prevLast.getUTCMonth() + 1).padStart(2, '0')
    const pd = String(prevLast.getUTCDate()).padStart(2, '0')
    return { from: `${py}-${pm}-01`, to: `${py}-${pm}-${pd}` }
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

export function isValidRfc3339Timestamp(raw: string): boolean {
  const clean = raw.trim()
  if (!RFC3339_RE.test(clean)) return false
  return Number.isFinite(Date.parse(clean.replace(' ', 'T')))
}

export function validateDateRangeInput(
  from: string,
  to: string,
): { ok: true; from: string; to: string } | { ok: false; message: string } {
  const cleanFrom = from.trim()
  const cleanTo = to.trim()
  const fromIsDate = isValidCalendarDate(cleanFrom)
  const fromIsTs = isValidRfc3339Timestamp(cleanFrom)
  const toIsDate = isValidCalendarDate(cleanTo)
  const toIsTs = isValidRfc3339Timestamp(cleanTo)
  if (cleanFrom && !fromIsDate && !fromIsTs) {
    return { ok: false, message: `开始日期无效（应为 YYYY-MM-DD）：${cleanFrom}` }
  }
  if (cleanTo && !toIsDate && !toIsTs) {
    return { ok: false, message: `截止日期无效（应为 YYYY-MM-DD）：${cleanTo}` }
  }
  if (cleanFrom && cleanTo) {
    if (fromIsDate && toIsDate && cleanFrom > cleanTo) {
      return { ok: false, message: '开始日期不能晚于截止日期，请调整后重试' }
    }
    if ((fromIsTs || toIsTs) && Date.parse(cleanFrom.replace(' ', 'T')) > Date.parse(cleanTo.replace(' ', 'T'))) {
      return { ok: false, message: '开始时间不能晚于截止时间，请调整后重试' }
    }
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
