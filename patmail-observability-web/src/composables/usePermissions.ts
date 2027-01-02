import { computed } from 'vue'
import { useSession } from './useSession'

/**
 * Mirrors backend ROLE_PERMISSIONS strictly for UI visibility.
 * Authorization is ALWAYS enforced server-side.
 */
const ROLE_PERMISSIONS: Record<string, ReadonlySet<string>> = {
  enterprise_manager: new Set([
    'metrics:read',
    'efficiency:read',
    'policy:read',
    'accounts:read',
    'remote_sync:summary:read',
  ]),
  department_manager: new Set([
    'metrics:read',
    'efficiency:read',
    'accounts:read',
    'remote_sync:summary:read',
    'remote_sync:devices:read',
  ]),
  account_viewer: new Set(['metrics:read', 'accounts:read', 'accounts:alias:read']),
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
    'remote_sync:summary:read',
    'remote_sync:devices:read',
    'remote_sync:create_single',
    'remote_sync:cancel',
    'remote_sync:retry',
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
    'accounts:read',
    'accounts:alias:read',
    'identity:issues:read',
    'identity:resolutions:write',
    'remote_sync:summary:read',
    'remote_sync:devices:read',
    'remote_sync:create_single',
    'remote_sync:create_batch',
    'remote_sync:create_org_all',
    'remote_sync:create_account',
    'remote_sync:create_business_dept',
    'remote_sync:reconcile',
    'remote_sync:cancel',
    'remote_sync:retry',
    'remote_sync:export',
  ]),
  auditor: new Set([
    'audit:read',
    'metrics:read',
    'policy:read',
    'reconciliation:read',
    'accounts:read',
    'identity:issues:read',
    'remote_sync:summary:read',
    'remote_sync:devices:read',
    'remote_sync:export',
  ]),
}

export function usePermissions() {
  const { session } = useSession()

  const roles = computed(() => session.value?.roles ?? [])

  function hasPermission(permission: string): boolean {
    if (!session.value) return false
    const serverPerms = session.value.permissions
    if (Array.isArray(serverPerms) && serverPerms.length > 0) {
      return serverPerms.includes(permission)
    }
    return roles.value.some(role => ROLE_PERMISSIONS[role]?.has(permission) ?? false)
  }

  /**
   * Independent Phase 15.0 Ocean Control permission check.
   * Strictly reads server-issued `oceanPermissions`; NEVER falls back to telemetry ROLE_PERMISSIONS or `releases:read`.
   */
  function hasOceanPermission(permission: string): boolean {
    if (!session.value) return false
    const oceanPerms = session.value.oceanPermissions
    return Array.isArray(oceanPerms) && oceanPerms.includes(permission)
  }

  const canReadOceanApprovals = computed(() => hasOceanPermission('ocean_release:read'))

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
  const canReadRemoteSyncSummary = computed(() => hasPermission('remote_sync:summary:read'))
  const canReadRemoteSyncDevices = computed(() => hasPermission('remote_sync:devices:read'))
  const canCreateSingleRemoteSync = computed(() => hasPermission('remote_sync:create_single'))
  const canCreateBatchRemoteSync = computed(() => hasPermission('remote_sync:create_batch'))
  const canCreateOrgRemoteSync = computed(() => hasPermission('remote_sync:create_org_all'))
  const canCreateAccountRemoteSync = computed(() => hasPermission('remote_sync:create_account'))
  const canCreateBusinessDeptRemoteSync = computed(() => hasPermission('remote_sync:create_business_dept'))
  const canCreateReconcile = computed(() => hasPermission('remote_sync:reconcile'))
  const canCancelRemoteSync = computed(() => hasPermission('remote_sync:cancel'))
  const canRetryRemoteSync = computed(() => hasPermission('remote_sync:retry'))
  const canExportRemoteSync = computed(() => hasPermission('remote_sync:export'))

  return {
    roles,
    hasPermission,
    hasOceanPermission,
    canReadOceanApprovals,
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
    canReadRemoteSyncSummary,
    canReadRemoteSyncDevices,
    canCreateSingleRemoteSync,
    canCreateBatchRemoteSync,
    canCreateOrgRemoteSync,
    canCreateAccountRemoteSync,
    canCreateBusinessDeptRemoteSync,
    canCreateReconcile,
    canCancelRemoteSync,
    canRetryRemoteSync,
    canExportRemoteSync,
  }
}
