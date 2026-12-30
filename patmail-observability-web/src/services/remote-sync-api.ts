import type {
  RemoteSyncCommandEventItem,
  RemoteSyncCommandSummary,
  RemoteSyncCommandTargetItem,
  RemoteSyncCommandType,
  RemoteSyncEventFilter,
  RemoteSyncPreviewResponse,
  RemoteSyncTargetSelector,
} from '../models/remote-sync'
import { buildQueryString, requestJson } from './api-client'

export function previewRemoteSyncCommand(
  token: string,
  payload: {
    type: RemoteSyncCommandType
    target: RemoteSyncTargetSelector
    filter: RemoteSyncEventFilter
    reason: string
    ttlMinutes: number
  },
): Promise<RemoteSyncPreviewResponse> {
  return requestJson<RemoteSyncPreviewResponse>('POST', '/api/v1/admin/sync-commands/preview', token, {
    body: { ...payload, protocolVersion: 1 },
  })
}

export async function createRemoteSyncCommand(
  token: string,
  idempotencyKey: string,
  payload: {
    type: RemoteSyncCommandType
    target: RemoteSyncTargetSelector
    filter: RemoteSyncEventFilter
    reason: string
    ttlMinutes: number
    previewVersion: string
    confirmLargeScope?: boolean
  },
): Promise<RemoteSyncCommandSummary> {
  const resp = await fetch('/api/v1/admin/sync-commands', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ ...payload, protocolVersion: 1 }),
  })
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error(errText || `创建任务失败 (HTTP ${resp.status})`)
  }
  return (await resp.json()) as RemoteSyncCommandSummary
}

export function fetchRemoteSyncCommands(
  token: string,
  params: {
    type?: string
    targetKind?: string
    status?: string
    dateFrom?: string
    dateTo?: string
    createdBy?: string
    limit?: number
    offset?: number
  } = {},
  signal?: AbortSignal,
): Promise<{ items: RemoteSyncCommandSummary[]; total: number; limit: number; offset: number }> {
  const qs = buildQueryString(params)
  return requestJson('GET', `/api/v1/admin/sync-commands${qs}`, token, { signal })
}

export function fetchRemoteSyncCommandEvents(
  token: string,
  commandId: string,
  params: { installationId?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<{ items: RemoteSyncCommandEventItem[]; total: number }> {
  const qs = buildQueryString(params)
  return requestJson(
    'GET',
    `/api/v1/admin/sync-commands/${encodeURIComponent(commandId)}/events${qs}`,
    token,
    { signal },
  )
}

export function fetchRemoteSyncCommandDetail(
  token: string,
  commandId: string,
  signal?: AbortSignal,
): Promise<RemoteSyncCommandSummary> {
  return requestJson<RemoteSyncCommandSummary>(
    'GET',
    `/api/v1/admin/sync-commands/${encodeURIComponent(commandId)}`,
    token,
    { signal },
  )
}

export function fetchRemoteSyncCommandTargets(
  token: string,
  commandId: string,
  params: { status?: string; errorCode?: string; limit?: number; offset?: number } = {},
  signal?: AbortSignal,
): Promise<{ items: RemoteSyncCommandTargetItem[]; total: number; limit: number; offset: number }> {
  const qs = buildQueryString(params)
  return requestJson(
    'GET',
    `/api/v1/admin/sync-commands/${encodeURIComponent(commandId)}/targets${qs}`,
    token,
    { signal },
  )
}

export function cancelRemoteSyncCommand(
  token: string,
  commandId: string,
  reason: string,
): Promise<RemoteSyncCommandSummary> {
  return requestJson<RemoteSyncCommandSummary>(
    'POST',
    `/api/v1/admin/sync-commands/${encodeURIComponent(commandId)}/cancel`,
    token,
    { body: { reason } },
  )
}

export function deleteRemoteSyncCommand(
  token: string,
  commandId: string,
): Promise<{ ok: boolean; deleted: boolean; commandId: string }> {
  return requestJson<{ ok: boolean; deleted: boolean; commandId: string }>(
    'DELETE',
    `/api/v1/admin/sync-commands/${encodeURIComponent(commandId)}`,
    token,
  )
}

export function retryFailedRemoteSyncCommand(
  token: string,
  commandId: string,
  reason: string,
  ttlMinutes = 240,
): Promise<RemoteSyncCommandSummary> {
  return requestJson<RemoteSyncCommandSummary>(
    'POST',
    `/api/v1/admin/sync-commands/${encodeURIComponent(commandId)}/retry-failed`,
    token,
    { body: { reason, ttlMinutes } },
  )
}

export async function downloadRemoteSyncCsv(token: string, commandId: string): Promise<void> {
  const resp = await fetch(`/api/v1/admin/sync-commands/${encodeURIComponent(commandId)}/export.csv`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!resp.ok) {
    throw new Error(`导出失败 (HTTP ${resp.status})`)
  }
  const blob = await resp.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `sync-command-${commandId.slice(0, 16)}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

export interface RemoteSyncPolicyStatus {
  revision: number
  enabled: boolean
  pollIntervalMinutes: number
  idleGraceSeconds: number
  busyRecheckMinutes: number
  allowedCommandTypes: RemoteSyncCommandType[]
}

export async function fetchRemoteSyncPolicyStatus(
  token: string,
  signal?: AbortSignal,
): Promise<RemoteSyncPolicyStatus> {
  const res = await requestJson<{
    versions: Array<{ revision: number; status: string; policy?: Record<string, unknown> }>
  }>('GET', '/api/v1/policies', token, { signal })
  const pub = (res.versions ?? []).find(v => v.status === 'published')
  const rs = ((pub?.policy ?? {}) as Record<string, unknown>).remoteSync as Record<string, unknown> | undefined
  const allowedRaw = Array.isArray(rs?.allowedCommandTypes) ? rs!.allowedCommandTypes : ['FLUSH_PENDING']
  const allowed = allowedRaw.filter(
    (t): t is RemoteSyncCommandType => t === 'FLUSH_PENDING' || t === 'RECONCILE_RETAINED',
  )
  return {
    revision: pub?.revision ?? 0,
    enabled: Boolean(rs?.enabled),
    pollIntervalMinutes: typeof rs?.pollIntervalMinutes === 'number' ? rs.pollIntervalMinutes : 30,
    idleGraceSeconds: typeof rs?.idleGraceSeconds === 'number' ? rs.idleGraceSeconds : 120,
    busyRecheckMinutes: typeof rs?.busyRecheckMinutes === 'number' ? rs.busyRecheckMinutes : 5,
    allowedCommandTypes: allowed.length ? allowed : ['FLUSH_PENDING'],
  }
}

export async function setOrgRemoteSyncEnabled(
  token: string,
  enabled: boolean,
): Promise<RemoteSyncPolicyStatus> {
  const res = await requestJson<{
    versions: Array<{ revision: number; status: string; policy?: Record<string, unknown> }>
  }>('GET', '/api/v1/policies', token)
  const pub = (res.versions ?? []).find(v => v.status === 'published')
  const p = (pub?.policy ?? {}) as Record<string, unknown>
  const prevRs = (p.remoteSync ?? {}) as Record<string, unknown>
  const body = {
    policyId: 'enterprise-default',
    scopeType: 'organization',
    scopeTarget: '*',
    ...(p.collection ? { collection: p.collection } : {}),
    ...(p.sync ? { sync: p.sync } : {}),
    ...(p.retry ? { retry: p.retry } : {}),
    ...(p.retention ? { retention: p.retention } : {}),
    ...(p.workflowOverrides ? { workflowOverrides: p.workflowOverrides } : {}),
    remoteSync: {
      enabled,
      pollIntervalMinutes: typeof prevRs.pollIntervalMinutes === 'number' ? prevRs.pollIntervalMinutes : 30,
      idleGraceSeconds: typeof prevRs.idleGraceSeconds === 'number' ? prevRs.idleGraceSeconds : 120,
      busyRecheckMinutes: typeof prevRs.busyRecheckMinutes === 'number' ? prevRs.busyRecheckMinutes : 5,
      defaultTtlMinutes: typeof prevRs.defaultTtlMinutes === 'number' ? prevRs.defaultTtlMinutes : 240,
      maxRetries: typeof prevRs.maxRetries === 'number' ? prevRs.maxRetries : 3,
      allowedCommandTypes: enabled
        ? ['FLUSH_PENDING', 'RECONCILE_RETAINED']
        : Array.isArray(prevRs.allowedCommandTypes) && prevRs.allowedCommandTypes.length
          ? prevRs.allowedCommandTypes
          : ['FLUSH_PENDING'],
      maxBatchEvents: typeof prevRs.maxBatchEvents === 'number' ? prevRs.maxBatchEvents : 250,
      maxBatchBytes: typeof prevRs.maxBatchBytes === 'number' ? prevRs.maxBatchBytes : 262144,
    },
    notes: enabled ? '管理员在远程同步中心开启强制获取总开关' : '管理员在远程同步中心关闭强制获取总开关',
  }
  const draft = await requestJson<{ revision: number }>('POST', '/api/v1/policies/draft', token, { body })
  await requestJson('POST', '/api/v1/policies/enterprise-default/publish', token, {
    body: { revision: draft.revision },
  })
  return {
    revision: draft.revision,
    enabled,
    pollIntervalMinutes: body.remoteSync.pollIntervalMinutes,
    idleGraceSeconds: body.remoteSync.idleGraceSeconds,
    busyRecheckMinutes: body.remoteSync.busyRecheckMinutes,
    allowedCommandTypes: body.remoteSync.allowedCommandTypes as RemoteSyncCommandType[],
  }
}
