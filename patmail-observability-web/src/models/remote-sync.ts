export type RemoteSyncCommandType = 'FLUSH_PENDING' | 'RECONCILE_RETAINED'
export type RemoteSyncTargetKind = 'single' | 'selected' | 'department' | 'extension_version' | 'all_authorized'

export interface RemoteSyncTargetSelector {
  kind: RemoteSyncTargetKind
  installationIds?: string[]
  departmentId?: string
  extensionVersion?: string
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
