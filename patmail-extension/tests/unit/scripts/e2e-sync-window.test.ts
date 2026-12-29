import { describe, expect, it } from 'vitest'
import { isWithinWindowHalfOpen, validateWindowDefinition } from '../../../src/telemetry/sync/window'
import { buildActiveSyncWindow, buildMissedSyncWindow } from '../../e2e/support/sync-window.mjs'

function makeWindowDefinition(spec: { timezone: string; windowStart: string; windowEnd: string }) {
  return validateWindowDefinition({
    policyId: 'enterprise-default',
    policyRevision: 1,
    timezone: spec.timezone,
    windowStart: spec.windowStart,
    windowEnd: spec.windowEnd,
    staggerMinutes: 0,
    batchLimit: 250,
    maxBatchBytes: 262144,
    uploadEnabled: true,
  })
}

describe('E2E midnight-safe sync window helpers', () => {
  const dayStartCstMs = Date.parse('2026-12-30T00:00:00+08:00')

  it('builds a valid active window containing nowMs and nowMs + 25m across all 1440 minutes of a day', () => {
    for (let m = 0; m < 1440; m += 1) {
      const nowMs = dayStartCstMs + m * 60_000
      const w = buildActiveSyncWindow({ beforeMinutes: 10, afterMinutes: 30, nowMs })
      expect(makeWindowDefinition(w).ok, `invalid active window at m=${m}: ${JSON.stringify(w)}`).toBe(true)
      expect(
        isWithinWindowHalfOpen(nowMs, w.windowStart, w.windowEnd, w.timezone).inWindow,
        `nowMs out of active window at m=${m}: ${JSON.stringify(w)}`,
      ).toBe(true)
      expect(
        isWithinWindowHalfOpen(nowMs + 25 * 60_000, w.windowStart, w.windowEnd, w.timezone).inWindow,
        `nowMs+25m out of active window at m=${m}: ${JSON.stringify(w)}`,
      ).toBe(true)
    }
  })

  it('builds a valid missed window strictly afterWindow at nowMs and nowMs + 15m across all 1440 minutes of a day', () => {
    for (let m = 0; m < 1440; m += 1) {
      const nowMs = dayStartCstMs + m * 60_000
      const w = buildMissedSyncWindow({ startOffsetMinutes: -90, endOffsetMinutes: -30, nowMs })
      expect(makeWindowDefinition(w).ok, `invalid missed window at m=${m}: ${JSON.stringify(w)}`).toBe(true)

      const checkNow = isWithinWindowHalfOpen(nowMs, w.windowStart, w.windowEnd, w.timezone)
      expect(checkNow.inWindow, `nowMs inside missed window at m=${m}: ${JSON.stringify(w)}`).toBe(false)
      expect(checkNow.afterWindow, `nowMs not after missed window at m=${m}: ${JSON.stringify(w)}`).toBe(true)

      const checkLater = isWithinWindowHalfOpen(nowMs + 15 * 60_000, w.windowStart, w.windowEnd, w.timezone)
      expect(checkLater.inWindow, `nowMs+15m inside missed window at m=${m}: ${JSON.stringify(w)}`).toBe(false)
      expect(checkLater.afterWindow, `nowMs+15m not after missed window at m=${m}: ${JSON.stringify(w)}`).toBe(true)
    }
  })

  it('prefers Asia/Shanghai during daytime and falls back to UTC near Shanghai midnight', () => {
    const activeCases: Array<[string, string]> = [
      ['2026-12-30T13:00:00+08:00', 'Asia/Shanghai'],
      ['2026-12-30T23:54:00+08:00', 'UTC'],
      ['2026-12-30T23:58:30+08:00', 'UTC'],
      ['2026-12-30T23:59:59+08:00', 'UTC'],
      ['2026-12-30T00:00:00+08:00', 'UTC'],
      ['2026-12-30T00:05:00+08:00', 'UTC'],
      ['2026-12-30T01:00:00+08:00', 'Asia/Shanghai'],
    ]
    for (const [iso, expectedTz] of activeCases) {
      const nowMs = Date.parse(iso)
      const w = buildActiveSyncWindow({ beforeMinutes: 10, afterMinutes: 30, nowMs })
      expect(w.timezone, `active timezone at ${iso}`).toBe(expectedTz)
      expect(isWithinWindowHalfOpen(nowMs, w.windowStart, w.windowEnd, w.timezone).inWindow).toBe(true)
      expect(isWithinWindowHalfOpen(nowMs + 25 * 60_000, w.windowStart, w.windowEnd, w.timezone).inWindow).toBe(true)
    }

    const missedCases: Array<[string, string]> = [
      ['2026-12-30T13:00:00+08:00', 'Asia/Shanghai'],
      ['2026-12-30T23:54:00+08:00', 'UTC'],
      ['2026-12-30T23:58:30+08:00', 'UTC'],
      ['2026-12-30T23:59:59+08:00', 'UTC'],
      ['2026-12-30T00:00:00+08:00', 'UTC'],
      ['2026-12-30T00:05:00+08:00', 'UTC'],
      ['2026-12-30T01:00:00+08:00', 'UTC'],
    ]
    for (const [iso, expectedTz] of missedCases) {
      const nowMs = Date.parse(iso)
      const w = buildMissedSyncWindow({ startOffsetMinutes: -90, endOffsetMinutes: -30, nowMs })
      expect(w.timezone, `missed timezone at ${iso}`).toBe(expectedTz)
      const checkNow = isWithinWindowHalfOpen(nowMs, w.windowStart, w.windowEnd, w.timezone)
      expect(checkNow.inWindow).toBe(false)
      expect(checkNow.afterWindow).toBe(true)
      const checkLater = isWithinWindowHalfOpen(nowMs + 15 * 60_000, w.windowStart, w.windowEnd, w.timezone)
      expect(checkLater.inWindow).toBe(false)
      expect(checkLater.afterWindow).toBe(true)
    }
  })
})
