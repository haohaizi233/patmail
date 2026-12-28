/**
 * Duration & timestamp formatting utilities (Phase 12.1).
 */

export function formatDuration(ms: number | null | undefined, emptyLabel = '—'): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return emptyLabel
  if (ms < 1000) return `${Math.round(ms)} ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec < 10 ? sec.toFixed(2) : sec.toFixed(1)} s`
  const min = Math.floor(sec / 60)
  const remSec = Math.round(sec % 60)
  if (min < 60) return remSec > 0 ? `${min} min ${remSec} s` : `${min} min`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr} h ${remMin} min` : `${hr} h`
}

export function formatDateTimeInTz(
  iso: string | null | undefined,
  timeZone = 'Asia/Shanghai',
  emptyLabel = '尚未上报',
): string {
  if (!iso) return emptyLabel
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return iso
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(dt)
    .replace(/\//g, '-')
}

export function formatShortTime(iso: string | null | undefined, timeZone = 'Asia/Shanghai'): string {
  if (!iso) return '—'
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return iso
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
    .format(dt)
    .replace(/\//g, '-')
}

export function formatRelativeAge(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '从未上报'
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 60) return `${diffSec} 秒前`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay} 天前`
}
