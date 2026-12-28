import { useRouter } from 'vue-router'
import type { DashboardFilterState } from '../models/filters'
import { useDashboardFilters } from './useDashboardFilters'

/**
 * Drilldown helper preserving relevant active filters in URL query
 * so browser Back/Forward restores prior context cleanly.
 */
export function useDrilldown() {
  const router = useRouter()
  const { filters } = useDashboardFilters()

  function buildInheritedQuery(extra: Record<string, string | undefined> = {}): Record<string, string> {
    const q: Record<string, string> = {}
    const f = filters.value
    const inheritable: Array<keyof DashboardFilterState> = [
      'from',
      'to',
      'preset',
      'departmentId',
      'workflowId',
      'installationId',
      'extensionVersion',
      'category',
      'comparison',
    ]
    for (const key of inheritable) {
      const val = f[key]
      if (val) q[key] = String(val)
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined || v === '') delete q[k]
      else q[k] = v
    }
    return q
  }

  function goTo(path: string, extraQuery: Record<string, string | undefined> = {}): void {
    void router.push({ path, query: buildInheritedQuery(extraQuery) })
  }

  function goToRuns(extra: {
    runGroup?: string
    workflowId?: string
    status?: string
    completeness?: string
    from?: string
    to?: string
  } = {}): void {
    goTo('/runs', {
      runGroup: extra.runGroup ?? 'counted',
      workflowId: extra.workflowId,
      status: extra.status,
      completeness: extra.completeness,
      from: extra.from,
      to: extra.to,
    })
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
