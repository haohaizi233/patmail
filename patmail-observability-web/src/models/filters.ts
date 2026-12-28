import type { ComparisonMode, Granularity } from './analytics'
import type { RunGroup } from './metrics'

export type DatePreset =
  | 'today'
  | 'yesterday'
  | '7d'
  | '14d'
  | '30d'
  | 'this_week'
  | 'last_week'
  | 'this_month'
  | 'last_month'
  | 'custom'
  | ''

export interface DashboardFilterState {
  from: string
  to: string
  preset: DatePreset
  comparison: ComparisonMode
  granularity: Granularity
  workflowId: string
  departmentId: string
  installationId: string
  extensionVersion: string
  category: string
  status: string
  completeness: string
  weekday: string
  hour: string
  runGroup: RunGroup
  search: string
}

export const DEFAULT_FILTER_STATE: DashboardFilterState = {
  from: '',
  to: '',
  preset: '',
  comparison: 'previous_period',
  granularity: 'auto',
  workflowId: '',
  departmentId: '',
  installationId: '',
  extensionVersion: '',
  category: '',
  status: '',
  completeness: '',
  weekday: '',
  hour: '',
  runGroup: 'counted',
  search: '',
}
