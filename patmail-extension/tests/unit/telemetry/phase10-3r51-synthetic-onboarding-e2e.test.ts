import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import {
  buildWorkflowCatalogSummary,
  compileDiscoverySnapshot,
} from '../../../src/telemetry/discovery/plan-builder'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import {
  TELEMETRY_PROTOCOL_VERSION,
  type EventCatalogRef,
  type TelemetryBatchRequest,
} from '../../../src/telemetry/contracts/events'

const SYNTHETIC_WF_ID = 'synthetic-observability-workflow'

describe('Phase 10.3-R5.1 B06: full registry-driven 22nd workflow onboarding without shared special cases', () => {
  it('registers N+1 workflow in isolated registry, flows through Runtime -> Bus -> Observer -> SDK -> IDB -> Scheduler', async () => {
    const baseDefs = defaultWorkflowCatalog().workflows
    const baseRegistry = buildWorkflowRegistry(baseDefs)
    const baselineCount = baseRegistry.workflows.length

    const tempRegistry = buildWorkflowRegistry([
      ...baseDefs,
      {
        id: SYNTHETIC_WF_ID,
        label: '合成业务核验工作流',
        summary: 'Isolated test-only workflow verifying zero shared infrastructure coupling.',
        kind: 'other',
        inputs: [],
        outputs: [],
        steps: [],
        measurement: {
          profileId: 'explicit_item_verified',
          primaryMetricId: 'synthetic_records_processed',
          metrics: [
            {
              metricId: 'synthetic_records_processed',
              unit: 'synthetic_record',
              unitLabel: '合成记录',
              measurementVersion: 1,
              aggregation: 'sum',
              confirmation: 'immediate',
            },
            {
              metricId: 'synthetic_files_verified',
              unit: 'synthetic_file',
              unitLabel: '合成文件',
              measurementVersion: 1,
              aggregation: 'sum',
              confirmation: 'immediate',
            },
          ],
        },
      } as unknown as (typeof baseDefs)[number],
    ])

    expect(tempRegistry.workflows.length).toBe(baselineCount + 1)
    expect(tempRegistry.get(SYNTHETIC_WF_ID)?.metadata.title).toBe('合成业务核验工作流')

    const snapshot = compileDiscoverySnapshot(tempRegistry, 1)
    const plan = snapshot.plans.get(SYNTHETIC_WF_ID)
    expect(plan).toBeDefined()
    expect(plan?.lifecycleEnabled).toBe(true)
    const summary = buildWorkflowCatalogSummary(tempRegistry, '2.1.0')
    expect(summary.workflows.some(w => w.workflowId === SYNTHETIC_WF_ID)).toBe(true)

    const syntheticCatalogRef: EventCatalogRef = {
      schemaVersion: 2,
      catalogVersion: '10.3r51-synthetic-n-plus-1',
      catalogDigest: 'e'.repeat(64),
      extensionVersion: '2.1.0',
    }

    const store = new TelemetryOutboxStore({
      indexedDB: new IDBFactory(),
      dbName: 'r51-synthetic-onboarding',
      release: { extensionVersion: '2.1.0' },
      getCatalogRef: () => syntheticCatalogRef,
    })
    const client = new TelemetryClient({
      store,
      source: 'extension',
      release: { extensionVersion: '2.1.0' },
      getCatalogBinding: () => ({ state: 'known', ref: syntheticCatalogRef, capturedAtMs: Date.now() }),
    })
    const observer = createTelemetryWorkflowObserver({
      emit: ev => client.emit(ev),
    })
    const unsub = workflowLifecycleBus.subscribe(observer)

    try {
      await executeWorkflowAction({
        workflowId: SYNTHETIC_WF_ID,
        completionMode: 'explicit',
        action: async handle => {
          handle.recordResult({
            metricId: 'synthetic_records_processed',
            unit: 'synthetic_record',
            status: 'verified',
            count: 3,
            operationId: 'syn_op_rec_1',
            businessItemId: 'syn_op_rec_1',
          })
          handle.recordResult({
            metricId: 'synthetic_files_verified',
            unit: 'synthetic_file',
            status: 'verified',
            count: 2,
            operationId: 'syn_op_file_1',
            businessItemId: 'syn_op_file_1',
          })
        },
      })
      await client.flush()
    } finally {
      unsub()
    }

    const captured: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'http://localhost:9999/api/v1/telemetry/events/batch', enableCompression: false },
      fetchImpl: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '') as TelemetryBatchRequest
        captured.push(parsed)
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: async () => ({
            protocolVersion: TELEMETRY_PROTOCOL_VERSION,
            batchId: parsed.batchId,
            acceptedEventIds: parsed.events.map(e => e.eventId),
            duplicateEventIds: [],
            rejectedEvents: [],
            serverTime: new Date().toISOString(),
          }),
        } as Response
      }),
      getCatalogIdentity: () => syntheticCatalogRef,
      requireCatalogIdentity: true,
      canUpload: () => true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('synced')
    expect(captured).toHaveLength(1)
    expect(captured[0].catalogIdentityState).toBe('known')
    expect(captured[0].catalogDigest).toBe(syntheticCatalogRef.catalogDigest)

    const lifecycleEvents = captured[0].events.filter(
      e => e.workflow?.workflowId === SYNTHETIC_WF_ID,
    )
    expect(lifecycleEvents.some(e => e.eventType === 'workflow.started')).toBe(true)
    expect(lifecycleEvents.some(e => e.eventType === 'workflow.completed')).toBe(true)

    // Ensure production server catalog is completely uncontaminated.
    const prodCatalogPath = resolve(import.meta.dirname, '../../../../patmail-telemetry-server/app/catalog/measurement-catalog.json')
    expect(existsSync(prodCatalogPath)).toBe(true)
    expect(readFileSync(prodCatalogPath, 'utf8')).not.toContain(SYNTHETIC_WF_ID)
    await store.close()
  })
})
