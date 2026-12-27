import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import * as sanitizer from '../../../src/telemetry/redaction/sanitizer'
import type { EventCatalogBinding, TelemetryEventInput } from '../../../src/telemetry/contracts/events'

const KNOWN_BINDING: EventCatalogBinding = {
  state: 'known',
  ref: {
    schemaVersion: 2,
    catalogVersion: '10.3r3-1',
    catalogDigest: 'a'.repeat(64),
    extensionVersion: '2.0.0',
  },
}

function makeBizEvent(idx: number, overrides: Partial<TelemetryEventInput> = {}): TelemetryEventInput {
  return {
    eventType: 'business.item.verified',
    severity: 'info',
    source: 'extension',
    workflow: { workflowId: 'patent-annuity-verification', runId: `run-${idx}` },
    trace: { traceId: `trc-${idx}` },
    outcome: { status: 'success', certainty: 'confirmed' },
    metrics: { itemCount: 1 },
    attributes: { operationId: `op-${idx}`, metricId: 'annuity_verified', businessUnit: 'checked_record' },
    catalogBinding: KNOWN_BINDING,
    ...overrides,
  }
}

function makeOversizedEvent(idx: number): TelemetryEventInput {
  return makeBizEvent(idx, { attributes: { operationId: `op-big-${idx}` } })
}

async function getRunVerified(store: TelemetryOutboxStore, runId: string): Promise<number | undefined> {
  const runs = await store.listWorkflowRuns(100)
  return runs.find(r => r.runId === runId)?.itemVerified
}

describe('Phase 10.3-R5.2E E03: local persistence commit semantics & stable eventId idempotency', () => {
  it('baseline: 5 valid + 1 oversized yields 5 pending outbox, 1 dead-letter, and run itemVerified==1 each', async () => {
    const dbName = `r52e-e03-base-${Date.now()}-${Math.random()}`
    const store = new TelemetryOutboxStore({ dbName })
    const client = new TelemetryClient({ store, maxBatchPersistSize: 10 })

    const origValidate = sanitizer.validateEventSize
    const sizeSpy = vi.spyOn(sanitizer, 'validateEventSize').mockImplementation(ev => {
      if (ev.attributes?.operationId === 'op-big-99') {
        return { ok: false, byteSize: 99_999, reason: 'event_too_large:99999' }
      }
      return origValidate(ev)
    })
    try {
      client.emit(makeBizEvent(1))
      client.emit(makeBizEvent(2))
      client.emit(makeBizEvent(3))
      client.emit(makeBizEvent(4))
      client.emit(makeBizEvent(5))
      client.emit(makeOversizedEvent(99))
      await client.flush()
    } finally {
      sizeSpy.mockRestore()
    }

    const pending = await store.listPendingEvents(50)
    const dead = await store.listDeadLetters()
    expect(pending).toHaveLength(5)
    expect(dead).toHaveLength(1)
    for (let i = 1; i <= 5; i++) {
      expect(await getRunVerified(store, `run-${i}`)).toBe(1)
    }
    await store.close()
  })

  it('repro: dead-letter tx failure after batch commit MUST NOT duplicate valid events or run counts', async () => {
    const dbName = `r52e-e03-dl-fail-${Date.now()}-${Math.random()}`
    const store = new TelemetryOutboxStore({ dbName })
    const rawOpen = (store as unknown as { open: () => Promise<IDBDatabase> }).open.bind(store)
    let injected = false
    vi.spyOn(store as unknown as { open: () => Promise<IDBDatabase> }, 'open').mockImplementation(async () => {
      const db = await rawOpen()
      if (!injected) {
        injected = true
        const origTx = db.transaction.bind(db)
        db.transaction = ((storeNames: string | string[], mode?: IDBTransactionMode) => {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames]
          // Fault on the legacy separate post-commit dead-letter transaction ONLY.
          if (names.includes('dead_letter') && !names.includes('events')) {
            throw new Error('injected_dead_letter_tx_open_failure')
          }
          return origTx(storeNames, mode)
        }) as typeof db.transaction
      }
      return db
    })

    const origValidate = sanitizer.validateEventSize
    const sizeSpy = vi.spyOn(sanitizer, 'validateEventSize').mockImplementation(ev => {
      if (ev.attributes?.operationId === 'op-big-99') {
        return { ok: false, byteSize: 99_999, reason: 'event_too_large:99999' }
      }
      return origValidate(ev)
    })
    try {
      const client = new TelemetryClient({ store, maxBatchPersistSize: 10 })
      // Drain 1st event via single write, then batch remaining 4 valid + 1 oversized.
      client.emit(makeBizEvent(1))
      await client.flush()
      client.emit(makeBizEvent(2))
      client.emit(makeBizEvent(3))
      client.emit(makeBizEvent(4))
      client.emit(makeBizEvent(5))
      client.emit(makeOversizedEvent(99))
      await client.flush()
    } finally {
      sizeSpy.mockRestore()
    }

    const pending = await store.listPendingEvents(50)
    const dead = await store.listDeadLetters()
    expect(pending).toHaveLength(5)
    expect(dead).toHaveLength(1)
    for (let i = 1; i <= 5; i++) {
      expect(await getRunVerified(store, `run-${i}`)).toBe(1)
    }
    await store.close()
  })

  it('idempotently handles uncertain commit (batch commits then rejects) with stable eventId and zero double counts', async () => {
    const dbName = `r52e-e03-uncertain-${Date.now()}-${Math.random()}`
    const store = new TelemetryOutboxStore({ dbName })
    const origBatch = store.appendEventsBatch.bind(store)
    let failedOnce = false
    vi.spyOn(store, 'appendEventsBatch').mockImplementation(async inputs => {
      const res = await origBatch(inputs)
      if (!failedOnce) {
        failedOnce = true
        throw new Error('simulated_unknown_commit_outcome')
      }
      return res
    })

    const client = new TelemetryClient({ store, maxBatchPersistSize: 10 })
    client.emit(makeBizEvent(1))
    client.emit(makeBizEvent(2))
    client.emit(makeBizEvent(3))
    client.emit(makeBizEvent(4))
    client.emit(makeBizEvent(5))
    await client.flush()

    const pending = await store.listPendingEvents(50)
    expect(pending).toHaveLength(5)
    expect(new Set(pending.map(p => p.eventId)).size).toBe(5)
    for (let i = 1; i <= 5; i++) {
      expect(await getRunVerified(store, `run-${i}`)).toBe(1)
    }
    await store.close()
  })

  it('rejects conflicting payload reusing an existing eventId instead of silently overwriting', async () => {
    const dbName = `r52e-e03-conflict-${Date.now()}-${Math.random()}`
    const store = new TelemetryOutboxStore({ dbName })
    const baseOccurredAt = '2026-12-27T01:00:00.000Z'
    await store.appendEvent(makeBizEvent(1, { eventId: 'ev-fixed-1', occurredAt: baseOccurredAt }))
    await expect(
      store.appendEvent(
        makeBizEvent(2, {
          eventId: 'ev-fixed-1',
          occurredAt: baseOccurredAt,
          workflow: { workflowId: 'billing', runId: 'run-other' },
        }),
      ),
    ).rejects.toThrow(/EVENT_ID_CONFLICT|conflict/i)

    // E03 CR: reusing eventId across distinct measurement/outcome/timestamp/catalogBinding semantics MUST throw.
    const conflictingVariants: Array<{ label: string; override: Partial<TelemetryEventInput> }> = [
      {
        label: 'metricId',
        override: { attributes: { operationId: 'op-1', metricId: 'other_metric', businessUnit: 'checked_record' } },
      },
      {
        label: 'businessUnit',
        override: { attributes: { operationId: 'op-1', metricId: 'annuity_verified', businessUnit: 'other_unit' } },
      },
      {
        label: 'measurementVersion',
        override: {
          attributes: {
            operationId: 'op-1',
            metricId: 'annuity_verified',
            businessUnit: 'checked_record',
            measurementVersion: 9,
          },
        },
      },
      { label: 'outcome.status', override: { outcome: { status: 'failed', certainty: 'confirmed' } } },
      { label: 'outcome.certainty', override: { outcome: { status: 'success', certainty: 'unconfirmed' } } },
      { label: 'occurredAt', override: { occurredAt: '2026-12-27T02:00:00.000Z' } },
      {
        label: 'catalogBinding',
        override: {
          catalogBinding: {
            state: 'known',
            ref: {
              schemaVersion: 2,
              catalogVersion: '10.3r3-other',
              catalogDigest: 'b'.repeat(64),
              extensionVersion: '2.0.0',
            },
          },
        },
      },
    ]
    for (const variant of conflictingVariants) {
      await expect(
        store.appendEvent(makeBizEvent(1, { eventId: 'ev-fixed-1', occurredAt: baseOccurredAt, ...variant.override })),
        variant.label,
      ).rejects.toThrow(/EVENT_ID_CONFLICT/i)
    }

    // Identical logical replay MUST remain idempotent.
    const replay = await store.appendEvent(makeBizEvent(1, { eventId: 'ev-fixed-1', occurredAt: baseOccurredAt }))
    expect(replay?.eventId).toBe('ev-fixed-1')
    expect(replay?.event.attributes?.metricId).toBe('annuity_verified')
    await store.close()
  })

  it('drains events emitted during the flush tail without stranding them in memory', async () => {
    const dbName = `r52e-e03-tail-${Date.now()}-${Math.random()}`
    const store = new TelemetryOutboxStore({ dbName })
    let emittedTail = false
    const client = new TelemetryClient({
      store,
      maxBatchPersistSize: 2,
      onEventPersisted: () => {
        if (!emittedTail) {
          emittedTail = true
          client.emit(makeBizEvent(3))
        }
      },
    })
    client.emit(makeBizEvent(1))
    client.emit(makeBizEvent(2))
    await client.flush()
    // Allow microtask follow-up flush if scheduled
    await new Promise(r => setTimeout(r, 20))
    await client.flush()

    const pending = await store.listPendingEvents(20)
    expect(pending).toHaveLength(3)
    await store.close()
  })
})
