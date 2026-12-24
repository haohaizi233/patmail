import type { RecoveryTransport } from '../../patmail-extension/src/recovery/client'
export function bridgeRequest(
  command: 'hello' | 'status' | 'heartbeat' | 'poll_commands' | 'ack_command' | 'telemetry_append_batch' | 'telemetry_query_status' | 'telemetry_sync_request',
  runtime?: typeof chrome.runtime,
  extraPayload?: Record<string, unknown>
): Promise<Record<string, unknown>>
export function startDesktopBridge(runtime: typeof chrome.runtime, alarms: typeof chrome.alarms, options: {
  recoveryTransport: RecoveryTransport
  downloadsApi: typeof chrome.downloads
  storageApi: typeof chrome.storage.local
  activeJobs: () => number | Promise<number>
  activityRevision: () => number
}): void
