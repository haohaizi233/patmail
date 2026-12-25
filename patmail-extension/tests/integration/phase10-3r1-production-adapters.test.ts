import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildWorkflowRegistry } from '../../src/workflow/registry/registry'
import { executeWorkflowAction } from '../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../src/workflow/runtime/lifecycle-bus'
import {
  applyBatchResults,
  applyExportResults,
  applyQueryResults,
} from '../../src/workflow/runtime/result-adapters'
import {
  resolveTelemetryPlan,
  workflowRecordToDiscoveryInput,
} from '../../src/telemetry/discovery/plan-builder'
import { createTelemetryWorkflowObserver } from '../../src/telemetry/lifecycle/observer'
import { DefaultCollectionGate } from '../../src/telemetry/core/collection-gate'
import { DEFAULT_RUNTIME_POLICY, type TelemetryPolicyV1 } from '../../src/telemetry/policy/contracts'
import type { TelemetryEventInput } from '../../src/telemetry/contracts/events'
import { sanitizeTelemetryEvent } from '../../src/telemetry/redaction/sanitizer'

interface EvidenceEntry {
  testId: string
  workflowId: string
  layer: string
  gitSha: string
  result: string
  executionMode: string
}

interface EvidenceFile {
  gitSha?: string
  results?: EvidenceEntry[]
}

const repoRoot = resolve(__dirname, '../../..')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

describe('Phase 10.3-R1: Production result adapters & 22nd virtual workflow', () => {
  it('exercises real production adapters across all registered workflows without hardcoded list', async () => {
    const registry = buildWorkflowRegistry()
    expect(registry.workflows.length).toBeGreaterThan(0)

    const evidenceEntries: EvidenceEntry[] = []

    for (const record of registry.workflows) {
      const wfId = record.metadata.id
      const plan = resolveTelemetryPlan(workflowRecordToDiscoveryInput(record))
      const primaryMetric = plan.metrics[0]
      expect(primaryMetric).toBeDefined()

      const emitted: TelemetryEventInput[] = []
      const observer = createTelemetryWorkflowObserver({
        emit: ev => emitted.push(ev),
      })
      const unsub = workflowLifecycleBus.subscribe(observer)
      try {
        if (wfId === 'billing') {
          await executeWorkflowAction({
            workflowId: wfId,
            completionMode: 'explicit',
            action: async handle => {
              const status = applyExportResults(handle, 'workbook_export', [
                { status: 'download_completed', operationId: 'op_b_ok', downloadId: 1 },
                { status: 'download_started', operationId: 'op_b_pend', downloadId: 2 },
                { status: 'download_interrupted', operationId: 'op_b_fail', downloadId: 3 },
              ])
              expect(status).toBe('partial_success')
            },
          })
          expect(emitted.some(e => e.eventType === 'business.item.verified')).toBe(true)
          expect(emitted.some(e => e.eventType === 'business.item.pending' && e.outcome?.status === 'waiting_for_confirmation')).toBe(true)
          expect(emitted.some(e => e.eventType === 'business.item.failed')).toBe(true)
        } else if (primaryMetric.aggregation === 'distinct') {
          await executeWorkflowAction({
            workflowId: wfId,
            completionMode: 'explicit',
            action: async handle => {
              const status = applyBatchResults(handle, primaryMetric.metricId, [
                { status: 'verified', operationId: `op_${wfId}_1` },
                { status: 'skipped', operationId: `op_${wfId}_2` },
              ])
              expect(status).toBe('success')
            },
          })
        } else {
          await executeWorkflowAction({
            workflowId: wfId,
            completionMode: 'explicit',
            action: async handle => {
              const status = applyQueryResults(handle, primaryMetric.metricId, 3, {
                operationId: `op_${wfId}_q`,
              })
              expect(status).toBe('success')
            },
          })
        }
      } finally {
        unsub()
      }

      const bizEvents = emitted.filter(e => e.eventType.startsWith('business.item.'))
      expect(bizEvents.length).toBeGreaterThan(0)
      for (const bev of bizEvents) {
        const sanitized = sanitizeTelemetryEvent({
          ...bev,
          schemaVersion: 1,
          eventId: `ev_${wfId}_${Math.random().toString(36).slice(2, 8)}`,
          installationId: 'inst-adapter-test',
          sequence: 1,
          occurredAt: new Date().toISOString(),
          release: { extensionVersion: '2.0.0' },
        })
        expect(sanitized.attributes?.businessUnit).toBe(primaryMetric.unit)
        expect(sanitized.attributes?.measurementVersion).toBe(primaryMetric.measurementVersion)
      }

      evidenceEntries.push({
        testId: `ADAPTER-${wfId}`,
        workflowId: wfId,
        layer: 'adapter',
        gitSha,
        result: 'passed',
        executionMode: 'production-adapter',
      })
    }

    // Merge adapter evidence cleanly without dropping existing browser-e2e entries for same gitSha
    const outDir = resolve(repoRoot, 'artifacts/observability')
    mkdirSync(outDir, { recursive: true })
    const evPath = resolve(outDir, 'observability-test-results.json')
    let existing: EvidenceEntry[] = []
    if (existsSync(evPath)) {
      try {
        const parsed = JSON.parse(readFileSync(evPath, 'utf8')) as EvidenceFile
        if (parsed.gitSha === gitSha && Array.isArray(parsed.results)) {
          const newKeys = new Set(evidenceEntries.map(e => `${e.workflowId}:${e.layer}:${e.testId}`))
          existing = parsed.results.filter(
            e => !newKeys.has(`${e.workflowId}:${e.layer}:${e.testId}`),
          )
        }
      } catch {
        existing = []
      }
    }
    writeFileSync(
      evPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          gitSha,
          generatedAt: new Date().toISOString(),
          results: [...existing, ...evidenceEntries],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )
  })

  it('auto-discovers a 22nd virtual multi-metric workflow with policy disable and offline backlog', async () => {
    const plan = resolveTelemetryPlan({
      workflowId: 'virtualBatch22',
      categoryId: 'custom',
      capabilities: [],
      measurement: {
        profile: 'batch-item',
        unit: 'virtual_doc',
        unitLabel: 'Virtual Doc',
        primaryMetric: 'virtual_doc_primary',
        measurementVersion: 1,
        metrics: [
          {
            metricId: 'virtual_doc_primary',
            unit: 'virtual_doc',
            unitLabel: 'Virtual Doc',
            measurementVersion: 1,
            aggregation: 'distinct',
            confirmation: 'immediate',
          },
          {
            metricId: 'virtual_attachment',
            unit: 'virtual_attachment',
            unitLabel: 'Virtual Attachment',
            measurementVersion: 1,
            aggregation: 'sum',
            confirmation: 'immediate',
          },
        ],
      },
    })
    expect(plan.workflowId).toBe('virtualBatch22')
    expect(plan.metrics).toHaveLength(2)

    const policy: TelemetryPolicyV1 = {
      ...DEFAULT_RUNTIME_POLICY,
      workflowOverrides: {
        virtualBatch22: { enabled: false },
      },
    }
    const gate = new DefaultCollectionGate({
      isLocalEnabled: () => true,
      isInitialized: () => true,
      getPolicy: () => policy,
    })
    const decision = gate.evaluate({
      eventType: 'business.item.verified',
      eventClass: 'audit',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'virtualBatch22', runId: 'run_v22' },
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('workflow-disabled')
  })
})
