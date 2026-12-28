import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { ComparisonMode, Granularity } from '../models/analytics'
import { DEFAULT_FILTER_STATE, type DashboardFilterState, type DatePreset } from '../models/filters'
import type { RunGroup } from '../models/metrics'
import {
  DEFAULT_REPORT_TIMEZONE,
  computeQuickDateRange,
  validateDateRangeInput,
  type QuickDatePreset,
} from '../utils/report-date'

const VALID_COMPARISONS = new Set<ComparisonMode>(['none', 'previous_period', 'previous_month', 'same_days_last_month'])
const VALID_GRANULARITIES = new Set<Granularity>(['auto', 'hour', 'day', 'week', 'month'])
const VALID_RUN_GROUPS = new Set<RunGroup>(['counted', 'all', 'subflow', 'orphan', 'uncounted'])

const reportTimezone = ref(DEFAULT_REPORT_TIMEZONE)

export function useDashboardFilters() {
  const route = useRoute()
  const router = useRouter()

  const filterError = computed(() => {
    const f = String(route.query.from ?? '')
    const t = String(route.query.to ?? '')
    const res = validateDateRangeInput(f, t)
    return res.ok ? '' : res.message
  })

  const filters = computed<DashboardFilterState>(() => {
    const q = route.query
    const rawComp = String(q.comparison ?? DEFAULT_FILTER_STATE.comparison) as ComparisonMode
    const rawGran = String(q.granularity ?? DEFAULT_FILTER_STATE.granularity) as Granularity
    const rawGroup = String(q.runGroup ?? DEFAULT_FILTER_STATE.runGroup) as RunGroup
    const rawWd = typeof q.weekday === 'string' && /^[0-6]$/.test(q.weekday) ? q.weekday : ''
    const rawHr = typeof q.hour === 'string' && /^(?:[0-9]|1[0-9]|2[0-3])$/.test(q.hour) ? q.hour : ''
    return {
      from: typeof q.from === 'string' ? q.from : '',
      to: typeof q.to === 'string' ? q.to : '',
      preset: (typeof q.preset === 'string' ? q.preset : '') as DatePreset,
      comparison: VALID_COMPARISONS.has(rawComp) ? rawComp : 'previous_period',
      granularity: VALID_GRANULARITIES.has(rawGran) ? rawGran : 'auto',
      workflowId: typeof q.workflowId === 'string' ? q.workflowId : '',
      departmentId: typeof q.departmentId === 'string' ? q.departmentId : '',
      installationId: typeof q.installationId === 'string' ? q.installationId : '',
      extensionVersion: typeof q.extensionVersion === 'string' ? q.extensionVersion : '',
      category: typeof q.category === 'string' ? q.category : '',
      status: typeof q.status === 'string' ? q.status : '',
      completeness: typeof q.completeness === 'string' ? q.completeness : '',
      weekday: rawWd,
      hour: rawHr,
      runGroup: VALID_RUN_GROUPS.has(rawGroup) ? rawGroup : 'counted',
      search: typeof q.search === 'string' ? q.search : '',
    }
  })

  const activeFilterCount = computed(() => {
    const f = filters.value
    let count = 0
    if (f.from || f.to) count += 1
    if (f.workflowId) count += 1
    if (f.departmentId) count += 1
    if (f.installationId) count += 1
    if (f.extensionVersion) count += 1
    if (f.category) count += 1
    if (f.status) count += 1
    if (f.completeness) count += 1
    if (f.weekday !== '' || f.hour !== '') count += 1
    return count
  })

  function updateFilters(patch: Partial<DashboardFilterState>, replace = false): void {
    const next: Record<string, string | undefined> = {}
    for (const [k, v] of Object.entries(route.query)) {
      if (typeof v === 'string') next[k] = v
    }
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null || v === '') {
        delete next[k]
      } else {
        next[k] = String(v)
      }
    }
    // Keep URL clean: remove default comparison if explicitly none or default
    const target = { path: route.path, query: next }
    if (replace) void router.replace(target)
    else void router.push(target)
  }

  function applyDatePreset(preset: QuickDatePreset): void {
    const range = computeQuickDateRange(preset, new Date(), reportTimezone.value)
    updateFilters({ from: range.from, to: range.to, preset })
  }

  function setCustomDateRange(from: string, to: string): void {
    updateFilters({ from, to, preset: from || to ? 'custom' : '' })
  }

  function clearAllFilters(): void {
    const cleanQuery: Record<string, string> = {}
    void router.push({ path: route.path, query: cleanQuery })
  }

  function setReportTimezone(tz: string): void {
    if (tz) reportTimezone.value = tz
  }

  const queryParamsKey = computed(() => JSON.stringify(filters.value))

  return {
    filters,
    filterError,
    reportTimezone,
    activeFilterCount,
    queryParamsKey,
    updateFilters,
    applyDatePreset,
    setCustomDateRange,
    clearAllFilters,
    setReportTimezone,
  }
}
