/**
 * Unified chart color tokens & ECharts theme helpers (Phase 12.1).
 * Centralizes visual constants so Vue components never scatter raw hex strings.
 */

export const CHART_COLORS = {
  brand: '#C9367B',
  brandHover: '#B52B6C',
  brandSoft: '#FDF0F6',
  blue: '#4779ED',
  cyan: '#14A6A6',
  success: '#16A36A',
  warn: '#E79822',
  error: '#E24A5A',
  purple: '#8564E8',
  slate: '#94A3B8',
  textPrimary: '#172033',
  textSecondary: '#64748B',
  textMuted: '#94A3B8',
  border: '#E5E9F0',
  gridLine: '#EDF0F5',
} as const

export const STATUS_COLORS: Record<string, string> = {
  completed: CHART_COLORS.success,
  success: CHART_COLORS.success,
  partial: CHART_COLORS.cyan,
  partial_success: CHART_COLORS.cyan,
  failed: CHART_COLORS.error,
  cancelled: CHART_COLORS.slate,
  blocked: CHART_COLORS.warn,
  interrupted: '#D97706',
  in_progress: CHART_COLORS.blue,
  running: CHART_COLORS.blue,
  started: CHART_COLORS.blue,
  no_op: '#A3B1C6',
  unknown: '#7C8BA1',
  other: '#94A3B8',
}

export const CATEGORY_PALETTE = [
  CHART_COLORS.blue,
  CHART_COLORS.brand,
  CHART_COLORS.cyan,
  CHART_COLORS.purple,
  CHART_COLORS.warn,
  CHART_COLORS.success,
  '#5C7CFA',
  '#E8590C',
] as const

export function categoryColor(index: number): string {
  return CATEGORY_PALETTE[Math.abs(index) % CATEGORY_PALETTE.length]
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function baseChartAnimation(): { animation: boolean; animationDuration: number } {
  const reduced = prefersReducedMotion()
  return {
    animation: !reduced,
    animationDuration: reduced ? 0 : 380,
  }
}

export const STATUS_LABELS_ZH: Record<string, string> = {
  completed: '完整完成',
  success: '完整完成',
  partial: '部分完成',
  partial_success: '部分完成',
  failed: '失败',
  cancelled: '已取消',
  blocked: '已阻塞',
  interrupted: '已中断',
  in_progress: '进行中',
  running: '运行中',
  started: '已启动',
  no_op: '无业务操作',
  unknown: '未知结果',
  other: '其他状态',
  missing_start: '缺少启动事件',
  recovered: '已恢复',
  skipped: '已跳过',
  waiting_for_confirmation: '待确认',
}

export function statusLabelZh(status: string | null | undefined): string {
  if (!status) return '未知'
  return STATUS_LABELS_ZH[status] ?? status
}

export const WEEKDAY_LABELS_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const

export function downsampleSeries<T>(items: readonly T[], maxPoints = 360): T[] {
  if (items.length <= maxPoints || maxPoints <= 2) return [...items]
  const step = Math.ceil(items.length / maxPoints)
  const out: T[] = []
  for (let i = 0; i < items.length; i += step) {
    out.push(items[i])
  }
  const last = items[items.length - 1]
  if (out[out.length - 1] !== last) out.push(last)
  return out
}
