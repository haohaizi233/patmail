/**
 * Centralized Chinese domain labels & status helpers (framework-free).
 * Unknown enum values degrade gracefully to the raw string.
 */

export function remoteSyncStatusLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    pending: '待领取',
    queued: '排队中',
    retry_wait: '重试等待',
    leased: '已领取',
    paused_busy: '等待空闲',
    running: '执行中',
    succeeded: '已完成',
    empty: '空队列',
    partial: '部分完成',
    failed: '失败',
    cancelled: '已取消',
    expired: '已过期',
    unsupported: '版本不支持',
    revoked: '已吊销',
  }
  return status ? (map[status] ?? status) : '未知'
}

export function remoteSyncTargetKindLabel(kind: string | null | undefined): string {
  const map: Record<string, string> = {
    single: '单台终端',
    selected: '勾选多台',
    department: '设备登记部门',
    extension_version: '扩展版本',
    all_authorized: '全部终端',
    account: '单账号',
    accounts: '多账号',
    business_department: '业务部门',
  }
  return kind ? (map[kind] ?? kind) : '未知范围'
}

export function sourceSystemLabel(source: string | null | undefined): string {
  if (source === 'large') return '大客户'
  if (source === 'sme') return '中小客户'
  if (source === 'pcl') return 'PCL'
  return source || '未知来源'
}

export function sourceSystemBadgeClass(source: string | null | undefined): string {
  if (source === 'large') return 'badge info'
  if (source === 'sme') return 'badge brand'
  if (source === 'pcl') return 'badge ok'
  return 'badge neutral'
}

export function accountStateLabel(state: string | null | undefined): string {
  const map: Record<string, string> = {
    resolved: '已识别',
    unresolved: '未识别',
    anonymous: '匿名 / 无登录态',
    ambiguous: '存在歧义',
    legacy_unknown: '历史未知',
    conflict: '归属冲突',
  }
  return state ? (map[state] ?? state) : '未知'
}

export function departmentStateLabel(state: string | null | undefined): string {
  const map: Record<string, string> = {
    resolved: '已解析',
    unassigned: '未分配部门',
    missing_history: '缺少历史记录',
    conflict: '同时间冲突',
    unknown: '未知',
  }
  return state ? (map[state] ?? state) : '未知'
}

export function observationMethodLabel(method: string | null | undefined): string {
  const map: Record<string, string> = {
    direct_dept_id: '直连部门 ID',
    org_directory: '组织目录',
    manual_admin: '管理员修订',
    inferred: '规则推断',
  }
  return method ? (map[method] ?? method) : '—'
}

export function historySourceLabel(src: string | null | undefined): string {
  const map: Record<string, string> = {
    manual_admin: '管理员修订',
    directory_sync: '目录同步',
    client_observed: '终端观测',
    enrollment: '设备登记',
  }
  return src ? (map[src] ?? src) : '—'
}

export function confidenceLabel(conf: string | null | undefined): string {
  const map: Record<string, string> = {
    authoritative: '高可信',
    high: '高可信',
    medium: '中可信',
    low: '低可信',
  }
  return conf ? (map[conf] ?? conf) : '—'
}

export function historyStatusLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    active: '生效中',
    resolved: '生效中',
    superseded: '已替代',
    closed: '已替代',
    conflict: '冲突',
    reverted: '已撤回',
  }
  return status ? (map[status] ?? status) : '—'
}

export function installationHealthLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    healthy: '健康',
    delayed: '延迟',
    stale: '久未上报',
    sync_failed: '同步失败',
    never_seen: '从未上报',
    revoked: '已吊销',
  }
  return status ? (map[status] ?? status) : '未知'
}

export function workflowUsageStatusLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    active_used: '本周期活跃',
    registered_unused: '已注册未使用',
    telemetry_disabled: '已关闭采集',
    no_business_measurement: '无业务计量',
    zero_output: '零业务产出',
    archived: '已归档',
    catalog_unknown: '目录未知',
  }
  return status ? (map[status] ?? status) : '未知'
}

export function windowReasonLabel(code: string | null | undefined): string {
  const map: Record<string, string> = {
    BUSINESS_UPLOAD_VERIFIED: '业务上传已验证',
    EMPTY_CHECK_VERIFIED: '无业务检查已验证',
    NO_SYNC_SESSION_RECEIPT: '缺少同步会话回执',
    LEGACY_NO_RECEIPT: '旧版终端无回执',
    MISSING_WINDOW_CHECK: '未按时执行窗口检查',
    SYNC_FAILED: '同步失败',
    QUEUE_NOT_DRAINED: '队列未清空',
    OFFLINE_OR_NEVER_SEEN: '离线或未上报',
    IN_PROGRESS: '窗口进行中',
  }
  return code ? (map[code] ?? code) : '待核实'
}

export function alertStatusLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    firing: '触发中',
    acknowledged: '已确认',
    silenced: '已静默',
    resolved: '已恢复',
  }
  return status ? (map[status] ?? status) : '未知'
}

export function baselineStatusLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    approved: '已审批',
    deprecated: '已停用',
    pending_review: '待审核',
    draft: '草稿',
  }
  return status ? (map[status] ?? status) : '未知'
}

export function errorStatusLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    open: '未解决',
    investigating: '排查中',
    resolved: '已解决',
    ignored: '已忽略',
  }
  return status ? (map[status] ?? status) : '未知'
}

export function policyAppStateLabel(state: string | null | undefined): string {
  const map: Record<string, string> = {
    applied: '已应用',
    pending: '待应用',
    rejected: '已拒绝',
    revoked: '已吊销',
  }
  return state ? (map[state] ?? state) : '未知'
}

export function connectivityStateLabel(state: string | null | undefined): string {
  const map: Record<string, string> = {
    online: '在线',
    offline: '离线',
    unknown: '未知',
  }
  return state ? (map[state] ?? state) : '未知'
}

export function policyVersionStatusLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    published: '已发布',
    superseded: '已替代',
    draft: '草稿',
    active: '生效中',
    revoked: '已撤销',
    expired: '已过期',
  }
  return status ? (map[status] ?? status) : '未知'
}

export function dedupCapabilityLabel(cap: string | null | undefined): string {
  if (cap === 'full') return '完整去重'
  if (cap === 'partial') return '部分去重'
  return '不可去重'
}
