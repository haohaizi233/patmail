/**
 * Midnight-safe sync window helpers for Observability E2E tests.
 *
 * Both `patmail-telemetry-server/app/domain/sync_window.py` and
 * `patmail-extension/src/telemetry/sync/window.ts` reject cross-midnight windows
 * (`endMin <= startMin`) and accept any valid IANA timezone.
 *
 * These helpers prefer `Asia/Shanghai` whenever the requested window stays strictly
 * within the same local calendar day `[00:00, 23:59]` with margin, and automatically
 * fall back to `UTC` near Shanghai midnight so windows never clamp across `00:00`.
 */

export const DEFAULT_SYNC_WINDOW_TIMEZONES = ['Asia/Shanghai', 'UTC']

const MAX_MINUTE_OF_DAY = 23 * 60 + 59

function formatHHMM(minutesOfDay) {
  const hh = String(Math.floor(minutesOfDay / 60)).padStart(2, '0')
  const mm = String(minutesOfDay % 60).padStart(2, '0')
  return `${hh}:${mm}`
}

function minutesOfDayInZone(nowMs, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs))
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]))
  const hour = Number(map.hour ?? '0') % 24
  const minute = Number(map.minute ?? '0')
  return hour * 60 + minute
}

export function buildActiveSyncWindow({
  beforeMinutes = 10,
  afterMinutes = 30,
  nowMs = Date.now(),
  preferredTimezones = DEFAULT_SYNC_WINDOW_TIMEZONES,
} = {}) {
  if (!Number.isInteger(beforeMinutes) || beforeMinutes < 0) {
    throw new Error(`Invalid beforeMinutes: ${String(beforeMinutes)}`)
  }
  if (!Number.isInteger(afterMinutes) || afterMinutes < 1) {
    throw new Error(`Invalid afterMinutes: ${String(afterMinutes)}`)
  }
  if (beforeMinutes + afterMinutes >= MAX_MINUTE_OF_DAY) {
    throw new Error(`Active window span too large: ${beforeMinutes} + ${afterMinutes} minutes`)
  }

  for (const timezone of preferredTimezones) {
    const nowMin = minutesOfDayInZone(nowMs, timezone)
    const startMin = nowMin - beforeMinutes
    const endMin = nowMin + afterMinutes
    if (startMin >= 0 && endMin > startMin && endMin <= MAX_MINUTE_OF_DAY) {
      return {
        timezone,
        windowStart: formatHHMM(startMin),
        windowEnd: formatHHMM(endMin),
      }
    }
  }

  throw new Error(
    `No candidate timezone (${preferredTimezones.join(', ')}) can fit active window [-${beforeMinutes}m, +${afterMinutes}m] within one day at ${new Date(nowMs).toISOString()}`,
  )
}

export function buildMissedSyncWindow({
  startOffsetMinutes = -90,
  endOffsetMinutes = -30,
  minRemainingDayMinutes = 20,
  nowMs = Date.now(),
  preferredTimezones = DEFAULT_SYNC_WINDOW_TIMEZONES,
} = {}) {
  if (
    !Number.isInteger(startOffsetMinutes) ||
    !Number.isInteger(endOffsetMinutes) ||
    !(startOffsetMinutes < endOffsetMinutes && endOffsetMinutes < 0)
  ) {
    throw new Error(
      `Invalid missed window offsets: start=${String(startOffsetMinutes)}, end=${String(endOffsetMinutes)}`,
    )
  }
  if (!Number.isInteger(minRemainingDayMinutes) || minRemainingDayMinutes < 0) {
    throw new Error(`Invalid minRemainingDayMinutes: ${String(minRemainingDayMinutes)}`)
  }

  for (const timezone of preferredTimezones) {
    const nowMin = minutesOfDayInZone(nowMs, timezone)
    const startMin = nowMin + startOffsetMinutes
    const endMin = nowMin + endOffsetMinutes
    if (
      startMin >= 0 &&
      endMin > startMin &&
      endMin <= nowMin - 1 &&
      nowMin <= MAX_MINUTE_OF_DAY - minRemainingDayMinutes
    ) {
      return {
        timezone,
        windowStart: formatHHMM(startMin),
        windowEnd: formatHHMM(endMin),
      }
    }
  }

  throw new Error(
    `No candidate timezone (${preferredTimezones.join(', ')}) can fit missed window [${startOffsetMinutes}m, ${endOffsetMinutes}m] with ${minRemainingDayMinutes}m remaining at ${new Date(nowMs).toISOString()}`,
  )
}
