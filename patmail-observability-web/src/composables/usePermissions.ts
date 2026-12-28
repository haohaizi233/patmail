import { computed } from 'vue'
import { useSession } from './useSession'

/**
 * Mirrors backend ROLE_PERMISSIONS strictly for UI visibility.
 * Authorization is ALWAYS enforced server-side.
 */
const ROLE_PERMISSIONS: Record<string, ReadonlySet<string>> = {
  enterprise_manager: new Set(['metrics:read', 'efficiency:read', 'policy:read']),
  department_manager: new Set(['metrics:read', 'efficiency:read']),
  developer: new Set([
    'metrics:read',
    'runs:read',
    'errors:read',
    'errors:write',
    'releases:read',
    'installations:read',
    'policy:read',
    'diagnostics:write',
    'reconciliation:read',
  ]),
  system_admin: new Set([
    'metrics:read',
    'efficiency:read',
    'baselines:write',
    'runs:read',
    'errors:read',
    'errors:write',
    'releases:read',
    'installations:read',
    'installations:write',
    'enrollment:write',
    'audit:read',
    'policy:read',
    'policy:write',
    'diagnostics:write',
    'reconciliation:read',
  ]),
  auditor: new Set(['audit:read', 'metrics:read', 'policy:read', 'reconciliation:read']),
}

export function usePermissions() {
  const { session } = useSession()

  const roles = computed(() => session.value?.roles ?? [])

  function hasPermission(permission: string): boolean {
    if (!session.value) return false
    return roles.value.some(role => ROLE_PERMISSIONS[role]?.has(permission) ?? false)
  }

  const canReadMetrics = computed(() => hasPermission('metrics:read'))
  const canReadEfficiency = computed(() => hasPermission('efficiency:read'))
  const canWriteBaselines = computed(() => hasPermission('baselines:write'))
  const canReadRuns = computed(() => hasPermission('runs:read'))
  const canReadErrors = computed(() => hasPermission('errors:read'))
  const canWriteErrors = computed(() => hasPermission('errors:write'))
  const canReadReleases = computed(() => hasPermission('releases:read'))
  const canReadInstallations = computed(() => hasPermission('installations:read'))
  const canWriteInstallations = computed(() => hasPermission('installations:write'))
  const canIssueEnrollment = computed(() => hasPermission('enrollment:write'))
  const canReadReconciliation = computed(() => hasPermission('reconciliation:read'))
  const canReadPolicy = computed(() => hasPermission('policy:read'))
  const canWritePolicy = computed(() => hasPermission('policy:write'))
  const canWriteDiagnostics = computed(() => hasPermission('diagnostics:write'))

  return {
    roles,
    hasPermission,
    canReadMetrics,
    canReadEfficiency,
    canWriteBaselines,
    canReadRuns,
    canReadErrors,
    canWriteErrors,
    canReadReleases,
    canReadInstallations,
    canWriteInstallations,
    canIssueEnrollment,
    canReadReconciliation,
    canReadPolicy,
    canWritePolicy,
    canWriteDiagnostics,
  }
}
