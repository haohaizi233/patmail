import { TELEMETRY_POLICY_REFRESH_ALARM } from '../policy/manager'
import { TELEMETRY_RECEIPT_CHECK_ALARM } from '../receipts/download-receipt'
import { REMOTE_SYNC_POLL_ALARM, REMOTE_SYNC_RECHECK_ALARM } from '../remote/contracts'
import { TELEMETRY_RETRY_ALARM, TELEMETRY_SYNC_ALARM } from './scheduler'

export interface TelemetryAlarmCoordinatorDeps {
  onPolicyRefreshAlarm: () => void | Promise<void>
  onSyncAlarm: (trigger: 'scheduled' | 'retry') => void | Promise<void>
  onReceiptCheckAlarm: () => void | Promise<void>
  onRemoteSyncPollAlarm?: () => void | Promise<void>
  onRemoteSyncRecheckAlarm?: () => void | Promise<void>
}

/**
 * Shared production alarm dispatcher used by `src/background/index.ts` and tested directly
 * without mocking or duplicating scheduling logic (R606.2).
 */
export function createTelemetryAlarmCoordinator(deps: TelemetryAlarmCoordinatorDeps) {
  return async (alarmName: string): Promise<boolean> => {
    if (alarmName === TELEMETRY_POLICY_REFRESH_ALARM) {
      await deps.onPolicyRefreshAlarm()
      return true
    }
    if (alarmName === TELEMETRY_SYNC_ALARM) {
      await deps.onSyncAlarm('scheduled')
      return true
    }
    if (alarmName === TELEMETRY_RETRY_ALARM) {
      await deps.onSyncAlarm('retry')
      return true
    }
    if (alarmName === TELEMETRY_RECEIPT_CHECK_ALARM) {
      await deps.onReceiptCheckAlarm()
      return true
    }
    if (alarmName === REMOTE_SYNC_POLL_ALARM && deps.onRemoteSyncPollAlarm) {
      await deps.onRemoteSyncPollAlarm()
      return true
    }
    if (alarmName === REMOTE_SYNC_RECHECK_ALARM && deps.onRemoteSyncRecheckAlarm) {
      await deps.onRemoteSyncRecheckAlarm()
      return true
    }
    return false
  }
}
