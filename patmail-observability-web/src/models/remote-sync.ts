export type RemoteSyncCommandType = 'FLUSH_PENDING' | 'RECONCILE_RETAINED'
export type RemoteSyncTargetKind =
  | 'single'
  | 'selected'
  | 'department'
  | 'extension_version'
  | 'all_authorized'
  | 'account'
  | 'accounts'
  | 'business_department'

export interface RemoteSyncTargetSelector {
  kind: RemoteSyncTargetKind
  installationIds?: string[]
  departmentId?: string
  extensionVersion?: string
  accountIds?: string[]
  businessDepartmentId?: string
  includeDescendants?: boolean
}

export interface RemoteSyncAccountStatusItem {
  accountId: string
  status: string
  targetDeviceCount: number
  completedDeviceCount: number
  failedDeviceCount: number
}

export interface RemoteSyncEventFilter {
  occurredFrom?: string | null
  occurredTo?: string | null
  timezone: string
  workflowIds: string[]
}

export interface RemoteSyncPreviewResponse {
  previewVersion: string
  type: RemoteSyncCommandType
  target: RemoteSyncTargetSelector
  filter: RemoteSyncEventFilter
  reason: string
  ttlMinutes: number
  targetCount: number
  excludedCount: number
  excluded: Array<{ installationId: string; maskedInstallationId: string; reason: string }>
  unknownCapabilityCount: number
  estimatedPendingEvents: number | null
  requiresLargeScopeConfirm: boolean
  expiresAt: string
  filterExclusionNote: string | null
  deliveryNotice: string
}

export interface RemoteSyncCommandSummary {
  commandId: string
  parentCommandId: string | null
  type: RemoteSyncCommandType
  protocolVersion: number
  status: string
  target: RemoteSyncTargetSelector
  filter: RemoteSyncEventFilter
  createdBy: string
  createdByRole: string
  reason: string
  ttlMinutes: number
  issuedAt: string
  expiresAt: string
  cancelledAt: string | null
  cancelledBy: string | null
  policyRevision: number
  frozenTargetCount: number
  completedCount: number
  unverifiedCount: number
  cumulativeClaimedCount: number
  accountStatuses?: RemoteSyncAccountStatusItem[]
  statusCounts: Record<string, number>
  eventCounts: {
    accepted: number
    duplicate: number
    quarantined: number
    missing: number
  }
  replayed?: boolean
}

export interface RemoteSyncCommandTargetItem {
  installationId: string
  maskedInstallationId: string
  deviceAlias: string | null
  departmentId: string
  departmentName?: string | null
  accountId?: string | null
  accountDisplayAlias?: string | null
  sourceSystemId?: string | null
  businessDepartmentId?: string | null
  businessDepartmentName?: string | null
  extensionVersion: string | null
  status: string
  statusLabelZh: string
  waitReason: string | null
  attempt: number
  leaseGeneration: number
  leaseUntil: string | null
  targetCount: number | null
  acceptedCount: number
  duplicateCount: number
  pendingCount: number | null
  inFlightCount: number | null
  quarantinedCount: number
  missingCount: number
  syncSessionId: string | null
  lastErrorCode: string | null
  lastContactAt: string | null
  lastActivityState: string | null
  lastActivityReportedAt: string | null
  reconcileSummary: Record<string, unknown> | null
  terminalAt: string | null
  updatedAt: string
}

export interface MutuallyExclusiveBreakdown {
  unclaimed: number
  waitingIdle: number
  syncing: number
  completed: number
  failed: number
  total: number
  cumulativeClaimed: number
}

/**
 * Compute the exact mutually exclusive 5-group distribution whose sum ALWAYS equals frozenTargetCount.
 * Never folds cumulativeClaimed into the sum.
 */
export function buildMutuallyExclusiveBreakdown(cmd: RemoteSyncCommandSummary): MutuallyExclusiveBreakdown {
  const sc = cmd.statusCounts || {}
  const unclaimed = (sc.queued ?? 0) + (sc.retry_wait ?? 0)
  const waitingIdle = sc.paused_busy ?? 0
  const syncing = (sc.leased ?? 0) + (sc.running ?? 0)
  const completed = (sc.succeeded ?? 0) + (sc.empty ?? 0)
  const failed = (sc.failed ?? 0) + (sc.partial ?? 0) + (sc.cancelled ?? 0) + (sc.expired ?? 0) + (sc.unsupported ?? 0) + (sc.revoked ?? 0)
  return {
    unclaimed,
    waitingIdle,
    syncing,
    completed,
    failed,
    total: unclaimed + waitingIdle + syncing + completed + failed,
    cumulativeClaimed: cmd.cumulativeClaimedCount ?? 0,
  }
}

export interface RemoteSyncCommandEventItem {
  eventId: string
  installationId: string | null
  maskedInstallationId: string | null
  eventKind: string
  actorType: string
  actorId: string | null
  fromStatus: string | null
  toStatus: string | null
  leaseGeneration: number | null
  syncSessionId: string | null
  reasonCode: string | null
  detail: Record<string, unknown> | null
  createdAt: string
}

/**
 * Convert YYYY-MM-DD local dates into strict half-open [occurredFrom, occurredTo) RFC3339 intervals.
 * End date maps to next day 00:00:00 in the target offset (default +08:00 for Asia/Shanghai).
 */
export function buildHalfOpenDateRange(
  dateFrom: string,
  dateTo: string,
  timezone = 'Asia/Shanghai',
): { occurredFrom: string | null; occurredTo: string | null; timezone: string } {
  const offset = timezone === 'UTC' ? 'Z' : '+08:00'
  const occurredFrom = dateFrom ? `${dateFrom}T00:00:00${offset}` : null
  let occurredTo: string | null = null
  if (dateTo) {
    const parts = dateTo.split('-').map(Number)
    if (parts.length === 3 && parts.every(Number.isFinite)) {
      const nextDay = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1))
      const yyyy = nextDay.getUTCFullYear()
      const mm = String(nextDay.getUTCMonth() + 1).padStart(2, '0')
      const dd = String(nextDay.getUTCDate()).padStart(2, '0')
      occurredTo = `${yyyy}-${mm}-${dd}T00:00:00${offset}`
    }
  }
  return { occurredFrom, occurredTo, timezone }
}

export function getRetryableTargetCount(cmd: RemoteSyncCommandSummary): number {
  const sc = cmd.statusCounts || {}
  return (sc.failed ?? 0) + (sc.partial ?? 0) + (sc.expired ?? 0)
}

export function buildRemoteSyncTargetPayload(input: {
  kind: string
  installationIds?: string[]
  departmentId?: string
  extensionVersion?: string
  accountIds?: string[]
  businessDepartmentId?: string
  includeDescendants?: boolean
}): RemoteSyncTargetSelector {
  switch (input.kind) {
    case 'single': {
      const ids = (input.installationIds ?? []).map(s => s.trim()).filter(Boolean)
      if (ids.length !== 1) {
        throw new Error('单台终端模式必须且只能选择 1 台终端')
      }
      return { kind: 'single', installationIds: [ids[0]] }
    }
    case 'selected': {
      const ids = Array.from(new Set((input.installationIds ?? []).map(s => s.trim()).filter(Boolean)))
      if (ids.length === 0) {
        throw new Error('多台终端模式至少选择 1 台终端')
      }
      return { kind: 'selected', installationIds: ids }
    }
    case 'department': {
      const deptId = (input.departmentId ?? '').trim()
      if (!deptId) {
        throw new Error('按设备登记部门模式必须指定 departmentId')
      }
      return { kind: 'department', departmentId: deptId }
    }
    case 'extension_version': {
      const ver = (input.extensionVersion ?? '').trim()
      if (!ver) {
        throw new Error('按扩展版本模式必须指定 extensionVersion')
      }
      return { kind: 'extension_version', extensionVersion: ver }
    }
    case 'all_authorized':
      return { kind: 'all_authorized' }
    case 'account': {
      const ids = (input.accountIds ?? []).map(s => s.trim()).filter(Boolean)
      if (ids.length !== 1) {
        throw new Error('单账号模式必须且只能选择 1 个账号')
      }
      return { kind: 'account', accountIds: [ids[0]] }
    }
    case 'accounts': {
      const ids = Array.from(new Set((input.accountIds ?? []).map(s => s.trim()).filter(Boolean)))
      if (ids.length === 0) {
        throw new Error('多账号模式至少选择 1 个账号')
      }
      return { kind: 'accounts', accountIds: ids }
    }
    case 'business_department': {
      const bdept = (input.businessDepartmentId ?? '').trim()
      if (!bdept) {
        throw new Error('按业务部门模式必须指定 businessDepartmentId')
      }
      return {
        kind: 'business_department',
        businessDepartmentId: bdept,
        includeDescendants: input.includeDescendants ?? true,
      }
    }
    default:
      throw new Error(`不支持的目标范围类型：${String(input.kind)}`)
  }
}

export function formatFreshnessLabel(iso: string | null | undefined, state: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '等待终端联系'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return '等待终端联系'
  const mins = Math.max(0, Math.floor((nowMs - ts) / 60_000))
  const stateMap: Record<string, string> = {
    IDLE: '空闲',
    RUNNING: '工作流运行中',
    BUSY: '忙碌',
    WAITING_USER: '等待用户',
    RECOVERING: '恢复中',
    UNKNOWN: '状态未知',
    INITIALIZING: '初始化',
  }
  const label = state ? (stateMap[state] ?? state) : '已联系'
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60)
    return `上次报告${label} · ${hrs} 小时前`
  }
  if (mins <= 0) return `上次报告${label} · 刚刚`
  return `上次报告${label} · ${mins} 分钟前`
}
