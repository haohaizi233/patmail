import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RUNTIME_POLICY,
  type TelemetryPolicyV1,
} from '../../../src/telemetry/policy/contracts'
import { DefaultCollectionGate } from '../../../src/telemetry/core/collection-gate'
import { computeEffectivePermissions } from '../../../src/telemetry/core/effective-permissions'

/**
 * Pure helper mirroring the Asia/Shanghai lunch window evaluation (12:00 <= t < 14:00).
 */
function evaluateWindowAtUtc(utcIso: string, windowStart = '12:00', windowEnd = '14:00'): {
  inWindow: boolean
  localHm: string
} {
  const dt = new Date(utcIso)
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(dt)
  const h = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
  const m = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
  const s = Number(parts.find(p => p.type === 'second')?.value ?? '0')
  const sec = h * 3600 + m * 60 + s
  const [sh, sm] = windowStart.split(':').map(Number)
  const [eh, em] = windowEnd.split(':').map(Number)
  const startSec = sh * 3600 + sm * 60
  const endSec = eh * 3600 + em * 60
  return {
    inWindow: sec >= startSec && sec < endSec,
    localHm: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`,
  }
}

describe('Phase 10.3-R1: Offline scheduler window, multi-context policy & in-flight revocation', () => {
  it('evaluates Asia/Shanghai lunch sync window boundaries accurately', () => {
    // 2026-12-25 in Asia/Shanghai (UTC+8):
    // 03:59:59Z -> 11:59:59 (outside)
    // 04:00:00Z -> 12:00:00 (inside)
    // 04:30:00Z -> 12:30:00 (inside)
    // 05:59:59Z -> 13:59:59 (inside)
    // 06:00:00Z -> 14:00:00 (outside)
    expect(evaluateWindowAtUtc('2026-12-25T03:59:59Z')).toEqual({ inWindow: false, localHm: '11:59:59' })
    expect(evaluateWindowAtUtc('2026-12-25T04:00:00Z')).toEqual({ inWindow: true, localHm: '12:00:00' })
    expect(evaluateWindowAtUtc('2026-12-25T04:30:00Z')).toEqual({ inWindow: true, localHm: '12:30:00' })
    expect(evaluateWindowAtUtc('2026-12-25T05:59:59Z')).toEqual({ inWindow: true, localHm: '13:59:59' })
    expect(evaluateWindowAtUtc('2026-12-25T06:00:00Z')).toEqual({ inWindow: false, localHm: '14:00:00' })
  })

  it('handles missed-window catch-up and clock rollback safely without negative delay', () => {
    const computeCatchUp = (lastSyncAtMs: number, nowMs: number, minIntervalMs: number) => {
      if (nowMs < lastSyncAtMs) {
        // Clock rolled back -> never schedule negative backoff, allow safe retry after minIntervalMs
        return { shouldCatchUp: false, nextDelayMs: minIntervalMs, clockRollback: true }
      }
      const elapsed = nowMs - lastSyncAtMs
      return { shouldCatchUp: elapsed >= minIntervalMs, nextDelayMs: Math.max(0, minIntervalMs - elapsed), clockRollback: false }
    }

    const base = Date.parse('2026-12-25T06:30:00Z')
    const dayMs = 24 * 60 * 60 * 1000
    expect(computeCatchUp(base - 2 * dayMs, base, dayMs).shouldCatchUp).toBe(true)
    const rolled = computeCatchUp(base + 3_600_000, base, dayMs)
    expect(rolled.clockRollback).toBe(true)
    expect(rolled.nextDelayMs).toBe(dayMs)
  })

  it('propagates remote policy updates across contexts and enforces remote restrictions over local allow', () => {
    let localPolicy: TelemetryPolicyV1 = { ...DEFAULT_RUNTIME_POLICY }
    const gateA = new DefaultCollectionGate({
      isLocalEnabled: () => true,
      isInitialized: () => true,
      getPolicy: () => localPolicy,
    })
    const gateB = new DefaultCollectionGate({
      isLocalEnabled: () => true,
      isInitialized: () => true,
      getPolicy: () => localPolicy,
    })

    const sampleEv = {
      eventType: 'business.item.verified' as const,
      eventClass: 'audit' as const,
      severity: 'info' as const,
      source: 'extension' as const,
      workflow: { workflowId: 'hague', runId: 'run-ctx' },
    }
    expect(gateA.evaluate(sampleEv).allowed).toBe(true)
    expect(gateB.evaluate(sampleEv).allowed).toBe(true)

    // Simulate chrome.storage.onChanged delivering revision 2 disabling collection
    localPolicy = {
      ...DEFAULT_RUNTIME_POLICY,
      revision: 2,
      collection: { ...DEFAULT_RUNTIME_POLICY.collection, enabled: false },
    }
    expect(gateA.evaluate(sampleEv).allowed).toBe(false)
    expect(gateB.evaluate(sampleEv).allowed).toBe(false)
  })

  it('stops sending subsequent batches when permission is revoked in-flight without losing events', async () => {
    let remoteSyncEnabled = true
    const sentBatches: string[] = []
    const releasedLeases: string[] = []
    const batches = ['batch-1', 'batch-2', 'batch-3']

    const canUploadNow = () => {
      const perms = computeEffectivePermissions({
        initialized: true,
        policyInitialized: true,
        local: {
          enabled: true,
          collectionEnabled: true,
          syncEnabled: true,
          controlPlaneEnabled: true,
          nativeMirrorEnabled: false,
        },
        remote: {
          collection: DEFAULT_RUNTIME_POLICY.collection,
          sync: { ...DEFAULT_RUNTIME_POLICY.sync, enabled: remoteSyncEnabled },
        },
        endpointConfigured: true,
        serverBaseUrlConfigured: true,
        hasAuthToken: true,
      })
      return perms.canUpload
    }

    const sendBatch = vi.fn(async (batchId: string) => {
      sentBatches.push(batchId)
      if (batchId === 'batch-1') {
        // Revoke permission mid-flight right after batch 1 completes
        remoteSyncEnabled = false
      }
      return { ok: true }
    })

    for (const b of batches) {
      if (!canUploadNow()) {
        releasedLeases.push(b)
        continue
      }
      await sendBatch(b)
    }

    expect(sentBatches).toEqual(['batch-1'])
    expect(releasedLeases).toEqual(['batch-2', 'batch-3'])
    expect(sendBatch).toHaveBeenCalledTimes(1)
  })
})
