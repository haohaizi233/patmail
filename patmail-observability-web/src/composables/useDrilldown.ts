import { useRouter } from 'vue-router'
import {
  CLEAR_FILTER,
  mergeInheritedQuery,
  type QueryOverrideValue,
} from '../utils/drilldown-query'
import { useDashboardFilters } from './useDashboardFilters'

export { CLEAR_FILTER, mergeInheritedQuery, type QueryOverrideValue }

/**
 * Drilldown helper preserving relevant active filters in URL query
 * so browser Back/Forward restores prior context cleanly.
 */
export function useDrilldown() {
  const router = useRouter()
  const { filters } = useDashboardFilters()

  function goTo(path: string, extraQuery: Record<string, QueryOverrideValue> = {}): void {
    void router.push({
      path,
      query: mergeInheritedQuery(filters.value as unknown as Record<string, unknown>, extraQuery),
    })
  }

  function goToRuns(extra: {
    runGroup?: string
    workflowId?: QueryOverrideValue
    departmentId?: QueryOverrideValue
    category?: QueryOverrideValue
    status?: QueryOverrideValue
    completeness?: QueryOverrideValue
    from?: QueryOverrideValue
    to?: QueryOverrideValue
    preset?: QueryOverrideValue
    weekday?: QueryOverrideValue
    hour?: QueryOverrideValue
  } = {}): void {
    const patch: Record<string, QueryOverrideValue> = {
      runGroup: extra.runGroup ?? 'counted',
    }
    for (const [k, v] of Object.entries(extra)) {
      if (k === 'runGroup' || v === undefined) continue
      patch[k] = v
    }
    goTo('/runs', patch)
  }

  function goToWorkflowDetail(workflowId: string): void {
    goTo(`/workflows/${encodeURIComponent(workflowId)}`)
  }

  function goToTrace(installationId: string | undefined, runId: string): void {
    if (installationId) {
      goTo(`/trace/${encodeURIComponent(installationId)}/${encodeURIComponent(runId)}`)
    } else {
      goTo('/trace', { runId })
    }
  }

  return {
    goTo,
    goToRuns,
    goToWorkflowDetail,
    goToTrace,
  }
}
