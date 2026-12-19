import type { RecoveryTransport } from '../../patmail-extension/src/recovery/client'
export function startDesktopBridge(runtime: typeof chrome.runtime, alarms: typeof chrome.alarms, options: {
  recoveryTransport: RecoveryTransport
  downloadsApi: typeof chrome.downloads
  storageApi: typeof chrome.storage.local
  activeJobs: () => number | Promise<number>
  activityRevision: () => number
}): void
