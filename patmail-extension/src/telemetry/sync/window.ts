/**
 * Unified WindowDefinition domain model for dynamic lunch-window policy consistency (Phase 12.2).
 * Mirrors `patmail-telemetry-server/app/domain/sync_window.py` strictly using half-open [start, end).
 */

export interface WindowDefinition {
  policyId: string
  policyRevision: number
  timezone: string
  windowStart: string
  windowEnd: string
  staggerMinutes: number
  batchLimit: number
  maxBatchBytes: number
  uploadEnabled: boolean
  effectiveFrom?: string | null
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function parseWindowMinutes(hhmm: string): number | null {
  const m = HHMM_RE.exec(hhmm.trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

export function validateWindowDefinition(def: WindowDefinition): { ok: true; value: WindowDefinition } | { ok: false; reason: string } {
  const startMin = parseWindowMinutes(def.windowStart)
  if (startMin === null) return { ok: false, reason: 'invalid_window_start' }
  const endMin = parseWindowMinutes(def.windowEnd)
  if (endMin === null) return { ok: false, reason: 'invalid_window_end' }
  if (endMin <= startMin) return { ok: false, reason: 'cross_midnight_or_empty_window_unsupported' }
  if (!def.timezone || !def.timezone.trim()) return { ok: false, reason: 'invalid_window_timezone' }
  if (!Number.isFinite(def.staggerMinutes) || def.staggerMinutes < 0 || def.staggerMinutes > 720) {
    return { ok: false, reason: 'invalid_stagger_minutes' }
  }
  if (!Number.isInteger(def.batchLimit) || def.batchLimit < 1 || def.batchLimit > 1000) {
    return { ok: false, reason: 'invalid_batch_limit' }
  }
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: def.timezone })
  } catch {
    return { ok: false, reason: 'unknown_window_timezone' }
  }
  return { ok: true, value: { ...def, timezone: def.timezone.trim() } }
}

/** Exact second-level half-open interval check `[windowStart, windowEnd)`. */
export function isWithinWindowHalfOpen(
  nowMs: number,
  windowStart: string,
  windowEnd: string,
  timezone = 'Asia/Shanghai',
): {
  inWindow: boolean
  dateKey: string
  secondsOfDay: number
  minutesOfDay: number
  startMin: number
  endMin: number
  afterWindow: boolean
} {
  let dateKey = '1970-01-01'
  let hour = 0
  let minute = 0
  let second = 0
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
    const map = Object.fromEntries(dtf.formatToParts(new Date(nowMs)).map(p => [p.type, p.value]))
    dateKey = `${map.year ?? '1970'}-${map.month ?? '01'}-${map.day ?? '01'}`
    hour = Number(map.hour ?? '0') % 24
    minute = Number(map.minute ?? '0')
    second = Number(map.second ?? '0')
  } catch {
    const sh = new Date(nowMs + 8 * 3600_000)
    dateKey = sh.toISOString().slice(0, 10)
    hour = sh.getUTCHours()
    minute = sh.getUTCMinutes()
    second = sh.getUTCSeconds()
  }
  const startMin = parseWindowMinutes(windowStart) ?? 12 * 60
  const endMin = parseWindowMinutes(windowEnd) ?? 14 * 60
  const minutesOfDay = hour * 60 + minute
  const secondsOfDay = minutesOfDay * 60 + second
  const startSec = startMin * 60
  const endSec = endMin * 60
  return {
    inWindow: secondsOfDay >= startSec && secondsOfDay < endSec,
    dateKey,
    secondsOfDay,
    minutesOfDay,
    startMin,
    endMin,
    afterWindow: secondsOfDay >= endSec,
  }
}
