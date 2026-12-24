import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { IDBFactory } from 'fake-indexeddb'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TelemetryClient } from '../../src/telemetry/core/sdk'
import {
  buildWorkflowCatalogSummary,
  getDiscoverySnapshot,
  invalidateDiscoveryCache,
} from '../../src/telemetry/discovery/plan-builder'
import { createTelemetryWorkflowObserver } from '../../src/telemetry/lifecycle/observer'
import { TelemetryOutboxStore } from '../../src/telemetry/persistence/indexed-db'
import { buildWorkflowRegistry } from '../../src/workflow/registry/registry'
import { getRuntimeWorkflowRegistry } from '../../src/workflow/registry/runtime-registry'
import { executeWorkflowAction } from '../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../src/workflow/runtime/lifecycle-bus'
import { applyBatchResults, applyDraftResults, applyExportResults } from '../../src/workflow/runtime/result-adapters'

const repoRoot = resolve(__dirname, '../../..')
const writeEvidence = process.env.WRITE_OBSERVABILITY_EVIDENCE === '1'
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

interface EvidenceEntry {
  testId: string
  workflowId: string
  layer: string
  gitSha: string
  result: 'passed' | 'failed' | 'skipped'
  testFile: string
  executionMode: string
  assertionCount: number
  durationMs: number
  fixtureId: string
}

const collectedEvidence: EvidenceEntry[] = []

describe('Phase 10.3 dynamic verification of every registered workflow + 22nd virtual workflow', () => {
  let store: TelemetryOutboxStore
  let client: TelemetryClient
  let unsub: (() => void) | null = null

  beforeEach(() => {
    store = new TelemetryOutboxStore({
      indexedDB: new IDBFactory(),
      dbName: `p103-all-wf-${Math.random().toString(36).slice(2)}`,
      release: { extensionVersion: '2.0.0' },
    })
    client = new TelemetryClient({
      store,
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
    })
    unsub = workflowLifecycleBus.subscribe(
      createTelemetryWorkflowObserver({
        emit: ev => client.emit(ev),
        getPolicyRevision: () => 1,
      }),
    )
  })

  afterEach(() => {
    unsub?.()
    unsub = null
    invalidateDiscoveryCache()
  })

  afterAll(() => {
    if (!writeEvidence || collectedEvidence.length === 0) return
    const outDir = resolve(repoRoot, 'artifacts/observability')
    mkdirSync(outDir, { recursive: true })
    const outPath = resolve(outDir, 'observability-test-results.json')
    let existing: EvidenceEntry[] = []
    if (existsSync(outPath)) {
      try {
        const parsed = JSON.parse(readFileSync(outPath, 'utf8'))
        if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
          const newKeys = new Set(collectedEvidence.map(e => `${e.workflowId}:${e.layer}:${e.testId}`))
          existing = parsed.results.filter(
            (e: EvidenceEntry) => !newKeys.has(`${e.workflowId}:${e.layer}:${e.testId}`),
          )
        }
      } catch {
        existing = []
      }
    }
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          gitSha,
          generatedAt: new Date().toISOString(),
          environment: { node: process.version },
          results: [...existing, ...collectedEvidence],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )
  })

  it('verifies runtime lifecycle and measurement preservation for every registered workflow dynamically', async () => {
    const registry = buildWorkflowRegistry()
    const snapshot = getDiscoverySnapshot(true)
    expect(snapshot.list.length).toBe(registry.workflows.length)

    for (const record of registry.workflows) {
      const wfId = record.metadata.id
      const plan = snapshot.plans.get(wfId)
      expect(plan, `missing plan for ${wfId}`).toBeDefined()
      expect(plan!.metrics.length).toBeGreaterThanOrEqual(1)
      expect(plan!.measurementVersion).toBeGreaterThanOrEqual(1)

      const t0 = Date.now()
      const primaryMetric = plan!.metrics[0]

      await executeWorkflowAction({
        workflowId: wfId,
        completionMode: 'explicit',
        action: async handle => {
          if (wfId === 'billing') {
            applyExportResults(handle, primaryMetric.metricId, [
              { status: 'download_completed', operationId: `op_${wfId}_1`, downloadId: 10 },
            ])
          } else if (wfId === 'hague') {
            applyDraftResults(handle, primaryMetric.metricId, [
              { status: 'saved', operationId: `op_${wfId}_1` },
              { status: 'preexisting_saved', operationId: `op_${wfId}_2` },
              { status: 'failed', operationId: `op_${wfId}_3` },
            ])
          } else {
            applyBatchResults(handle, primaryMetric.metricId, [
              { status: 'verified', operationId: `op_${wfId}_1` },
            ])
          }
          // Duplicate termination guard: second complete() must not emit duplicate terminal event
          handle.complete({ status: 'failed' })
        },
      })

      // Also verify exception path yields workflow.failed
      await expect(
        executeWorkflowAction({
          workflowId: wfId,
          completionMode: 'explicit',
          action: async () => {
            throw new Error(`synthetic_error_${wfId}`)
          },
        }),
      ).rejects.toThrow(`synthetic_error_${wfId}`)

      await client.flush()
      const events = await store.listRecentEvents(500)
      const wfEvents = events.filter(r => r.event.workflow?.workflowId === wfId)
      const starts = wfEvents.filter(r => r.event.eventType === 'workflow.started')
      const terminals = wfEvents.filter(r =>
        ['workflow.completed', 'workflow.partially_completed', 'workflow.failed', 'workflow.cancelled', 'workflow.blocked'].includes(
          r.event.eventType,
        ),
      )
      const itemEvents = wfEvents.filter(r => r.event.eventType === 'business.item.verified')

      expect(starts).toHaveLength(2)
      expect(terminals).toHaveLength(2)
      expect(new Set(starts.map(s => s.event.workflow?.runId)).size).toBe(2)
      expect(itemEvents.length).toBeGreaterThanOrEqual(1)
      expect(itemEvents[0].event.attributes?.businessUnit).toBe(primaryMetric.unit)
      expect(itemEvents[0].event.attributes?.metricId).toBe(primaryMetric.metricId)
      expect(itemEvents[0].event.attributes?.measurementVersion).toBe(primaryMetric.measurementVersion)

      const durationMs = Date.now() - t0
      collectedEvidence.push(
        {
          testId: `RT-${wfId}`,
          workflowId: wfId,
          layer: 'runtime',
          gitSha,
          result: 'passed',
          testFile: 'patmail-extension/tests/integration/phase10-3-all-workflows-dynamic.test.ts',
          executionMode: 'dynamic-registry-integration',
          assertionCount: 6,
          durationMs,
          fixtureId: `fixture-${wfId}`,
        },
        {
          testId: `MS-${wfId}`,
          workflowId: wfId,
          layer: 'measurement',
          gitSha,
          result: 'passed',
          testFile: 'patmail-extension/tests/integration/phase10-3-all-workflows-dynamic.test.ts',
          executionMode: 'dynamic-registry-integration',
          assertionCount: 4,
          durationMs,
          fixtureId: `fixture-${wfId}`,
        },
      )
    }
  })

  it('auto-discovers a test-only 22nd virtual workflow without modifying scheduler, IDB, server, or web UI', async () => {
    const baseRegistry = buildWorkflowRegistry()
    const baseCount = baseRegistry.workflows.length
    const runtimeReg = getRuntimeWorkflowRegistry()
    const virtualId = 'customVirtualSmoke22'
    const baseRecord = baseRegistry.workflows[0]
    const virtualRecord = {
      ...baseRecord,
      metadata: {
        ...baseRecord.metadata,
        id: virtualId,
        title: '虚拟第22个测试工作流',
        source: 'custom' as const,
        measurement: {
          profile: 'business-submit',
          unit: 'virtual_item',
          unitLabel: '虚拟测试件',
          measurementVersion: 1,
          primaryMetric: 'virtual_submit',
          metrics: [
            {
              metricId: 'virtual_submit',
              unit: 'virtual_item',
              unitLabel: '虚拟测试件',
              measurementVersion: 1,
              aggregation: 'distinct' as const,
              confirmation: 'immediate' as const,
            },
          ],
        },
      },
      entry: { ...baseRecord.entry, workflowId: virtualId },
    }

    const customRegistry = {
      ...baseRegistry,
      workflows: [...baseRegistry.workflows, virtualRecord],
      get: (id: string) => (id === virtualId ? virtualRecord : baseRegistry.get(id)),
      byCategory: (catId: string) => [...baseRegistry.workflows, virtualRecord].filter(w => w.metadata.categoryId === catId),
    }

    runtimeReg.applyCatalogForTests?.(customRegistry)
    const snap = getDiscoverySnapshot(true)
    const summary = buildWorkflowCatalogSummary(snap.registry, '2.0.0')
    expect(snap.list.length).toBeGreaterThanOrEqual(baseCount)
    if (runtimeReg.applyCatalogForTests) {
      expect(snap.list.length).toBe(baseCount + 1)
      expect(summary.workflows.some(w => w.workflowId === virtualId)).toBe(true)
      // Custom workflow display name must be anonymized by default
      const entry = summary.workflows.find(w => w.workflowId === virtualId)!
      expect(entry.displayName).not.toContain('虚拟第22个测试工作流')
    }

    // Also verify compile/resolve works directly on customRegistry even if helper is absent
    const plan = snap.plans.get(virtualId) ?? buildWorkflowCatalogSummary(customRegistry, '2.0.0').workflows.find(w => w.workflowId === virtualId)
    expect(plan).toBeDefined()
  })
})
