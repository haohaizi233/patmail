import type { PolicyVersionItem } from '../../services/api'
import type { PolicyCollectionDraft } from './PolicyCollectionCard.vue'
import type { PolicySyncDraft } from './PolicySyncCard.vue'

export type OverrideMode = 'inherit' | 'enabled' | 'disabled'

export function createDefaultCollectionDraft(): PolicyCollectionDraft {
  return {
    enabled: true,
    workflowLifecycle: true,
    stepLifecycle: true,
    businessOutcomes: true,
    errors: true,
    wal: true,
    sampleRate: 0.25,
    slowThresholdMs: 3000,
    networkEnabled: true,
    networkSampleRate: 1.0,
    networkRecordUnscoped: true,
    networkSlowThresholdMs: 3000,
    networkExcludeHosts: '',
  }
}

export function createDefaultSyncDraft(defaultTimezone: string): PolicySyncDraft {
  return {
    syncEnabled: true,
    timezone: defaultTimezone,
    windowStart: '12:00',
    windowEnd: '14:00',
    jitterMinutes: 90,
    maxBatchEvents: 250,
    maxBatchBytes: 262144,
    compression: 'gzip',
    catchUpMissedWindow: true,
    acknowledgedDays: 7,
    diagnosticDays: 7,
    retryInitialDelayMs: 30000,
    retryMaxDelayMs: 3600000,
    retryMultiplier: 2,
    retryJitterRatio: 0.2,
    remoteSyncEnabled: false,
    remoteSyncPollMinutes: 30,
    remoteSyncIdleGraceSeconds: 120,
  }
}

export function hydratePolicyDraft(
  published: PolicyVersionItem | undefined,
  fallbackTimezone: string,
): {
  collectionDraft: PolicyCollectionDraft
  syncDraft: PolicySyncDraft
  workflowOverrides: Record<string, OverrideMode>
  baselineRevision: number
  baselineSnapshot: Record<string, unknown> | null
} | null {
  if (!published) return null
  const p = published.policy ?? {}
  const col = (p.collection ?? {}) as Record<string, unknown>
  const perf = (col.performance ?? {}) as Record<string, unknown>
  const net = (col.networkRequests ?? {}) as Record<string, unknown>
  const sync = (p.sync ?? {}) as Record<string, unknown>
  const ret = (p.retention ?? {}) as Record<string, unknown>
  const retry = (p.retry ?? {}) as Record<string, unknown>
  const rs = (p.remoteSync ?? {}) as Record<string, unknown>
  const rawOverrides = (p.workflowOverrides ?? {}) as Record<string, { enabled?: boolean | null }>

  const workflowOverrides: Record<string, OverrideMode> = {}
  for (const [wfId, val] of Object.entries(rawOverrides)) {
    if (val?.enabled === true) workflowOverrides[wfId] = 'enabled'
    else if (val?.enabled === false) workflowOverrides[wfId] = 'disabled'
  }

  return {
    workflowOverrides,
    collectionDraft: {
      enabled: typeof col.enabled === 'boolean' ? col.enabled : true,
      workflowLifecycle: typeof col.workflowLifecycle === 'boolean' ? col.workflowLifecycle : true,
      stepLifecycle: typeof col.stepLifecycle === 'boolean' ? col.stepLifecycle : true,
      businessOutcomes: typeof col.businessOutcomes === 'boolean' ? col.businessOutcomes : true,
      errors: typeof col.errors === 'boolean' ? col.errors : true,
      wal: typeof col.wal === 'boolean' ? col.wal : true,
      sampleRate: typeof perf.sampleRate === 'number' ? perf.sampleRate : 0.25,
      slowThresholdMs: typeof perf.slowThresholdMs === 'number' ? perf.slowThresholdMs : 3000,
      networkEnabled: typeof net.enabled === 'boolean' ? net.enabled : true,
      networkSampleRate: typeof net.sampleRate === 'number' ? net.sampleRate : 1.0,
      networkRecordUnscoped: typeof net.recordUnscoped === 'boolean' ? net.recordUnscoped : true,
      networkSlowThresholdMs: typeof net.slowThresholdMs === 'number' ? net.slowThresholdMs : 3000,
      networkExcludeHosts: Array.isArray(net.excludeHosts) ? net.excludeHosts.join(', ') : '',
    },
    syncDraft: {
      syncEnabled: typeof sync.enabled === 'boolean' ? sync.enabled : true,
      timezone: typeof sync.timezone === 'string' ? sync.timezone : fallbackTimezone,
      windowStart: typeof sync.windowStart === 'string' ? sync.windowStart : '12:00',
      windowEnd: typeof sync.windowEnd === 'string' ? sync.windowEnd : '14:00',
      jitterMinutes: typeof sync.jitterMinutes === 'number' ? sync.jitterMinutes : 90,
      maxBatchEvents: typeof sync.maxBatchEvents === 'number' ? sync.maxBatchEvents : 250,
      maxBatchBytes: typeof sync.maxBatchBytes === 'number' ? sync.maxBatchBytes : 262144,
      compression: sync.compression === 'none' ? 'none' : 'gzip',
      catchUpMissedWindow: typeof sync.catchUpMissedWindow === 'boolean' ? sync.catchUpMissedWindow : true,
      acknowledgedDays: typeof ret.acknowledgedDays === 'number' ? ret.acknowledgedDays : 7,
      diagnosticDays: typeof ret.diagnosticDays === 'number' ? ret.diagnosticDays : 7,
      retryInitialDelayMs: typeof retry.initialDelayMs === 'number' ? retry.initialDelayMs : 30000,
      retryMaxDelayMs: typeof retry.maxDelayMs === 'number' ? retry.maxDelayMs : 3600000,
      retryMultiplier: typeof retry.multiplier === 'number' ? retry.multiplier : 2,
      retryJitterRatio: typeof retry.jitterRatio === 'number' ? retry.jitterRatio : 0.2,
      remoteSyncEnabled: typeof rs.enabled === 'boolean' ? rs.enabled : false,
      remoteSyncPollMinutes: typeof rs.pollIntervalMinutes === 'number' ? rs.pollIntervalMinutes : 30,
      remoteSyncIdleGraceSeconds: typeof rs.idleGraceSeconds === 'number' ? rs.idleGraceSeconds : 120,
    },
    baselineRevision: published.revision,
    baselineSnapshot: JSON.parse(JSON.stringify(p)) as Record<string, unknown>,
  }
}

export function computePolicyChangeSummary(
  base: Record<string, unknown> | null,
  collectionDraft: PolicyCollectionDraft,
  syncDraft: PolicySyncDraft,
  workflowOverrides: Record<string, OverrideMode>,
): string[] {
  if (!base) return ['首次发布企业策略']
  const diffs: string[] = []
  const col = (base.collection ?? {}) as Record<string, unknown>
  const sync = (base.sync ?? {}) as Record<string, unknown>
  const rs = (base.remoteSync ?? {}) as Record<string, unknown>
  const ret = (base.retention ?? {}) as Record<string, unknown>
  if (col.enabled !== collectionDraft.enabled) {
    diffs.push(`全局采集: ${String(col.enabled)} → ${collectionDraft.enabled}`)
  }
  const baseNet = (col.networkRequests ?? {}) as Record<string, unknown>
  if ((typeof baseNet.enabled === 'boolean' ? baseNet.enabled : true) !== collectionDraft.networkEnabled) {
    diffs.push(`网络接口采集: ${String(baseNet.enabled ?? true)} → ${collectionDraft.networkEnabled}`)
  }
  if ((typeof baseNet.sampleRate === 'number' ? baseNet.sampleRate : 1) !== Number(collectionDraft.networkSampleRate)) {
    diffs.push(`接口采样率: ${String(baseNet.sampleRate ?? 1)} → ${collectionDraft.networkSampleRate}`)
  }
  if ((typeof baseNet.recordUnscoped === 'boolean' ? baseNet.recordUnscoped : true) !== Boolean(collectionDraft.networkRecordUnscoped)) {
    diffs.push(`含未绑定请求: ${String(baseNet.recordUnscoped ?? true)} → ${collectionDraft.networkRecordUnscoped}`)
  }
  if ((typeof baseNet.slowThresholdMs === 'number' ? baseNet.slowThresholdMs : 3000) !== Number(collectionDraft.networkSlowThresholdMs)) {
    diffs.push(`慢接口阈值: ${String(baseNet.slowThresholdMs ?? 3000)}ms → ${collectionDraft.networkSlowThresholdMs}ms`)
  }
  const baseExclude = Array.isArray(baseNet.excludeHosts)
    ? [...baseNet.excludeHosts].map(s => String(s).trim().toLowerCase()).filter(Boolean).sort().join(',')
    : ''
  const nextExclude = collectionDraft.networkExcludeHosts
    .split(/[\s,;]+/)
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 64)
    .sort()
    .join(',')
  if (baseExclude !== nextExclude) {
    diffs.push(`接口排除域名: ${baseExclude || '无'} → ${nextExclude || '无'}`)
  }
  if (sync.enabled !== syncDraft.syncEnabled) {
    diffs.push(`上传开关: ${String(sync.enabled)} → ${syncDraft.syncEnabled}`)
  }
  if (sync.windowStart !== syncDraft.windowStart || sync.windowEnd !== syncDraft.windowEnd) {
    diffs.push(`上传窗口: ${String(sync.windowStart)}-${String(sync.windowEnd)} → ${syncDraft.windowStart}-${syncDraft.windowEnd}`)
  }
  if (sync.maxBatchEvents !== syncDraft.maxBatchEvents) {
    diffs.push(`每批事件数: ${String(sync.maxBatchEvents)} → ${syncDraft.maxBatchEvents}`)
  }
  if (ret.acknowledgedDays !== syncDraft.acknowledgedDays) {
    diffs.push(`保留天数: ${String(ret.acknowledgedDays)} → ${syncDraft.acknowledgedDays}`)
  }
  if (Boolean(rs.enabled) !== Boolean(syncDraft.remoteSyncEnabled)) {
    diffs.push(`远程强制获取: ${String(Boolean(rs.enabled))} → ${syncDraft.remoteSyncEnabled}`)
  }
  const baseOv = (base.workflowOverrides ?? {}) as Record<string, { enabled?: boolean }>
  for (const [id, mode] of Object.entries(workflowOverrides)) {
    const prev = baseOv[id]?.enabled === true ? 'enabled' : baseOv[id]?.enabled === false ? 'disabled' : 'inherit'
    if (prev !== mode) diffs.push(`工作流 ${id}: ${prev} → ${mode}`)
  }
  for (const id of Object.keys(baseOv)) {
    if (!(id in workflowOverrides)) diffs.push(`工作流 ${id}: 移除覆盖 → inherit`)
  }
  return diffs
}

export function buildPolicyDraftPayload(
  collectionDraft: PolicyCollectionDraft,
  syncDraft: PolicySyncDraft,
  workflowOverrides: Record<string, OverrideMode>,
  notes: string,
): Record<string, unknown> {
  const overridesPayload: Record<string, { enabled: boolean }> = {}
  for (const [id, mode] of Object.entries(workflowOverrides)) {
    if (mode === 'enabled') overridesPayload[id] = { enabled: true }
    else if (mode === 'disabled') overridesPayload[id] = { enabled: false }
  }
  return {
    policyId: 'enterprise-default',
    scopeType: 'organization',
    scopeTarget: '*',
    collection: {
      enabled: collectionDraft.enabled,
      workflowLifecycle: collectionDraft.workflowLifecycle,
      stepLifecycle: collectionDraft.stepLifecycle,
      businessOutcomes: collectionDraft.businessOutcomes,
      errors: collectionDraft.errors,
      wal: collectionDraft.wal,
      performance: {
        enabled: true,
        sampleRate: Number(collectionDraft.sampleRate),
        slowThresholdMs: Number(collectionDraft.slowThresholdMs),
      },
      networkRequests: {
        enabled: Boolean(collectionDraft.networkEnabled),
        sampleRate: Number(collectionDraft.networkSampleRate),
        recordUnscoped: Boolean(collectionDraft.networkRecordUnscoped),
        slowThresholdMs: Number(collectionDraft.networkSlowThresholdMs),
        excludeHosts: collectionDraft.networkExcludeHosts
          .split(/[\s,;]+/)
          .map(s => s.trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 64),
      },
    },
    sync: {
      enabled: syncDraft.syncEnabled,
      timezone: syncDraft.timezone,
      windowStart: syncDraft.windowStart,
      windowEnd: syncDraft.windowEnd,
      jitterMinutes: Number(syncDraft.jitterMinutes),
      maxBatchEvents: Number(syncDraft.maxBatchEvents),
      maxBatchBytes: Number(syncDraft.maxBatchBytes),
      compression: syncDraft.compression,
      catchUpMissedWindow: syncDraft.catchUpMissedWindow,
    },
    retry: {
      initialDelayMs: Number(syncDraft.retryInitialDelayMs),
      maxDelayMs: Number(syncDraft.retryMaxDelayMs),
      multiplier: Number(syncDraft.retryMultiplier),
      jitterRatio: Number(syncDraft.retryJitterRatio),
    },
    retention: {
      acknowledgedDays: Number(syncDraft.acknowledgedDays),
      diagnosticDays: Number(syncDraft.diagnosticDays),
    },
    remoteSync: {
      enabled: Boolean(syncDraft.remoteSyncEnabled),
      pollIntervalMinutes: Number(syncDraft.remoteSyncPollMinutes),
      idleGraceSeconds: Number(syncDraft.remoteSyncIdleGraceSeconds),
      allowedCommandTypes: syncDraft.remoteSyncEnabled
        ? ['FLUSH_PENDING', 'RECONCILE_RETAINED']
        : ['FLUSH_PENDING'],
    },
    workflowOverrides: overridesPayload,
    notes: notes || undefined,
  }
}
