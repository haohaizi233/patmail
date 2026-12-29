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
