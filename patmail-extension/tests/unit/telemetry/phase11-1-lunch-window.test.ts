import { describe, expect, it, vi } from 'vitest'
import {
  TELEMETRY_RETRY_ALARM,
  TelemetrySyncScheduler,
  isWithinSyncWindow,
  scheduleTelemetryRetryAlarm,
} from '../../../src/telemetry/sync/scheduler'
import { DEFAULT_TELEMETRY_SYNC_POLICY } from '../../../src/telemetry/contracts/events'
import type { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'

function shanghaiMs(hh: number, mm: number, day = 27): number {
  return Date.UTC(2026, 11, day, hh - 8, mm, 0)
}

function makeFakeStore(counts: { pendingCount: number; inFlightCount: number; acknowledgedCount?: number }) {
  const updates: Array<Record<string, unknown>> = []
  const store = {
    getSyncState: vi.fn(async () => ({
      id: 'default',
      consecutiveFailures: 0,
      lastSyncedWindowKey: undefined as string | undefined,
      scanResumeAfterSequence: 0,
    })),
    updateSyncState: vi.fn(async (patch: Record<string, unknown>) => {
      updates.push(patch)
    }),
    getOrCreateInstallation: vi.fn(async () => ({ installationId: 'inst-clock-1' })),
    getCounts: vi.fn(async () => ({
      pendingCount: counts.pendingCount,
      inFlightCount: counts.inFlightCount,
      acknowledgedCount: counts.acknowledgedCount ?? 0,
      quarantinedCount: 0,
      estimatedBytes: 0,
    })),
    claimPendingBatch: vi.fn(async () => null),
    pruneAcknowledged: vi.fn(async () => 0),
    recoverExpiredLeases: vi.fn(async () => 0),
  }
  return { store: store as unknown as TelemetryOutboxStore, updates }
}

describe('Phase 11.1 W4: lunch-window boundaries, fullyDrained, and alarm preservation', () => {
  it('evaluates Asia/Shanghai 12:00-14:00 window boundaries accurately regardless of host TZ', () => {
    const policy = { ...DEFAULT_TELEMETRY_SYNC_POLICY, timezone: 'Asia/Shanghai', windowStart: '12:00', windowEnd: '14:00' }
    expect(isWithinSyncWindow(shanghaiMs(11, 59), policy).inWindow).toBe(false)
    expect(isWithinSyncWindow(shanghaiMs(12, 0), policy).inWindow).toBe(true)
    expect(isWithinSyncWindow(shanghaiMs(13, 59), policy).inWindow).toBe(true)
    expect(isWithinSyncWindow(shanghaiMs(14, 0), policy).inWindow).toBe(false)
    expect(isWithinSyncWindow(shanghaiMs(14, 0), policy).afterWindow).toBe(true)
  })

  it('RED->GREEN: does NOT mark window fullyDrained when pendingCount === 0 but inFlightCount > 0', async () => {
    const { store, updates } = makeFakeStore({ pendingCount: 0, inFlightCount: 25 })
    const scheduler = new TelemetrySyncScheduler({
      store,
      now: () => shanghaiMs(13, 50),
      policy: {
        ...DEFAULT_TELEMETRY_SYNC_POLICY,
        enabled: true,
        endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
        timezone: 'Asia/Shanghai',
        windowStart: '12:00',
        windowEnd: '14:00',
        jitterMinutes: 0,
      },
    })
    await scheduler.runSync('scheduled')
    const markedDone = updates.some(u => typeof u.lastSyncedWindowKey === 'string')
    const markedIncomplete = updates.some(u => u.missedWindowDetected === true)
    expect(markedDone).toBe(false)
    expect(markedIncomplete).toBe(true)
  })

  it('does NOT overwrite an earlier valid retry alarm with a later one', async () => {
    const now = Date.now()
    const earlierWhen = now + 30_000
    const laterWhen = now + 120_000
    const create = vi.fn()
    const alarmsApi = {
      get: vi.fn(async () => ({ name: TELEMETRY_RETRY_ALARM, scheduledTime: earlierWhen })),
      create,
    } as unknown as typeof chrome.alarms

    scheduleTelemetryRetryAlarm(laterWhen, alarmsApi)
    await new Promise(r => setTimeout(r, 20))
    expect(create).not.toHaveBeenCalled()

    scheduleTelemetryRetryAlarm(now + 10_000, alarmsApi)
    await new Promise(r => setTimeout(r, 20))
    expect(create).toHaveBeenCalledTimes(1)
  })
})
