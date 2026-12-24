import { describe, expect, it } from 'vitest'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'
import {
  buildWorkflowCatalogSummary,
  compileDiscoverySnapshot,
  resolveTelemetryPlan,
} from '../../../src/telemetry/discovery/plan-builder'
import { getMeasurementProfile } from '../../../src/telemetry/profiles/registry'
import { WorkflowLifecycleBus } from '../../../src/telemetry/lifecycle/bus'
import { TelemetryPolicyManager } from '../../../src/telemetry/policy/manager'
import { validateTelemetryPolicy } from '../../../src/telemetry/policy/validator'

describe('Phase 10 Zero-Config 22nd Workflow Gate & Dynamic Engine', () => {
  it('T10-003: auto-discovers a 22nd custom workflow with zero changes to telemetry core', () => {
    const baseFlows = defaultWorkflowCatalog().workflows
    const wf22 = {
      id: 'test-customer-transfer-22',
      label: '测试客户官文转文',
      summary: '自动化验证第22个工作流零配置遥测接入',
      workspace: {
        categoryId: 'official-sync',
        customerNames: [],
        aliases: ['测试转文'],
      },
      steps: [
        { id: 's1', title: '解析', detail: '', params: [], capabilityId: 'document.parse' },
        { id: 's2', title: '上传', detail: '', params: [], capabilityId: 'file.upload' },
        { id: 's3', title: '核验', detail: '', params: [], capabilityId: 'receipt.verify' },
      ],
    }

    const registryWith22 = buildWorkflowRegistry([...baseFlows, wf22])
    const snapshot = compileDiscoverySnapshot(registryWith22, 1)
    const plan = snapshot.plans.get('test-customer-transfer-22')

    expect(plan).toBeDefined()
    expect(plan?.lifecycleEnabled).toBe(true)
    expect(plan?.stepObservationEnabled).toBe(true)
    expect(plan?.apiObservationEnabled).toBe(true)
    expect(plan?.resolutionSource).toBe('capability')
    expect(plan?.profileId).toBe('file-upload')
    expect(plan?.businessMeasurementEnabled).toBe(true)
    expect(plan?.warnings.some(w => w.startsWith('capability_profile_conflict:'))).toBe(true)

    const catalog = buildWorkflowCatalogSummary(registryWith22, '2.0.0')
    expect(catalog.workflows.some(w => w.workflowId === 'test-customer-transfer-22')).toBe(true)
  })

  it('T10-008/T10-010: falls back to generic profile and never fabricates verified counts', () => {
    const plan = resolveTelemetryPlan({
      workflowId: 'unknown-custom-flow',
      categoryId: 'unknown-category',
      capabilities: [],
    })
    expect(plan.profileId).toBe('generic')
    expect(plan.resolutionSource).toBe('default')
    expect(plan.businessMeasurementEnabled).toBe(false)

    const generic = getMeasurementProfile('generic')
    const facts = generic.normalize({ resultStatus: 'confirmed', count: 5 })
    expect(facts[0]?.outcome).toBe('unknown')
    expect(facts[0]?.certainty).toBe('unconfirmed')
  })

  it('T10-010: document-recognition profile never promotes needs-review/conflict to verified', () => {
    const profile = getMeasurementProfile('document-recognition')
    expect(profile.normalize({ resultStatus: 'confirmed', count: 2 })[0]).toMatchObject({ outcome: 'verified', certainty: 'confirmed', count: 2 })
    expect(profile.normalize({ resultStatus: 'needs-review', count: 3 })[0]).toMatchObject({ outcome: 'unknown', certainty: 'unconfirmed', count: 3 })
    expect(profile.normalize({ resultStatus: 'conflict', count: 1 })[0]).toMatchObject({ outcome: 'unknown', certainty: 'unconfirmed', count: 1 })
    expect(profile.normalize({ resultStatus: 'not-publication', count: 4 })[0]).toMatchObject({ outcome: 'skipped', count: 4 })
  })

  it('T10-018: lifecycle bus deduplicates observers and isolates observer errors', () => {
    const bus = new WorkflowLifecycleBus()
    let calls = 0
    const badObserver = {
      onWorkflowEvent() {
        calls += 1
        throw new Error('observer_boom')
      },
    }
    const unsub1 = bus.subscribe(badObserver)
    bus.subscribe(badObserver)
    expect(bus.observerCount).toBe(1)

    expect(() => bus.emit({ type: 'workflow.opened', workflowId: 'hague', visitId: 'v1' })).not.toThrow()
    expect(calls).toBe(1)
    expect(bus.isolatedErrorCount).toBe(1)

    unsub1()
    expect(bus.observerCount).toBe(0)
  })

  it('T10-026/T10-027/T10-028/T10-032: policy validator rejects invalid/privileged/malicious policies and drops expired diagnostics', () => {
    const base = {
      schemaVersion: 1,
      policyId: 'enterprise-default',
      revision: 3,
      collection: {
        enabled: true,
        workflowLifecycle: true,
        stepLifecycle: true,
        businessOutcomes: true,
        errors: true,
        wal: true,
        performance: { enabled: true, sampleRate: 0.5, slowThresholdMs: 2000 },
      },
      sync: {
        enabled: true,
        timezone: 'Asia/Shanghai',
        windowStart: '12:00',
        windowEnd: '14:00',
        jitterMinutes: 60,
        maxBatchEvents: 300,
        maxBatchBytes: 512000,
        compression: 'gzip',
        catchUpMissedWindow: true,
      },
      retry: { initialDelayMs: 30000, maxDelayMs: 1800000, multiplier: 2, jitterRatio: 0.2 },
      retention: { acknowledgedDays: 14, diagnosticDays: 7 },
    }

    expect(validateTelemetryPolicy({ ...base, schemaVersion: 99 }).ok).toBe(false)
    expect(validateTelemetryPolicy({ ...base, endpointUrl: 'https://evil.example' }).ok).toBe(false)
    expect(validateTelemetryPolicy({ ...base, collection: { ...base.collection, performance: { enabled: true, sampleRate: 1.5, slowThresholdMs: 2000 } } }).ok).toBe(false)
    expect(validateTelemetryPolicy({ ...base, sync: { ...base.sync, windowStart: '15:00', windowEnd: '12:00' } }).ok).toBe(false)

    const withExpiredDiag = validateTelemetryPolicy(
      {
        ...base,
        activeDiagnostic: {
          sessionId: 'diag_1',
          workflowId: 'pct-reminder',
          expiresAt: '2020-01-01T00:00:00Z',
          stepTiming: true,
          failureCategory: true,
          httpStatus: true,
          walState: true,
          retries: true,
        },
      },
      Date.parse('2026-04-12T04:00:00Z'),
    )
    expect(withExpiredDiag.ok).toBe(true)
    if (withExpiredDiag.ok) {
      expect(withExpiredDiag.policy.activeDiagnostic).toBeNull()
    }
  })

  it('T10-024/T10-030: policy manager supports ETag 304 and hot-reload retention on invalid update', async () => {
    let serverStatus = 200
    const mgr = new TelemetryPolicyManager({
      getServerBaseUrl: async () => 'http://127.0.0.1:8790',
      getAuthToken: async () => 'tok-test',
      fetchImpl: (async () => {
        if (serverStatus === 304) return new Response(null, { status: 304 })
        if (serverStatus === 500) return new Response('boom', { status: 500 })
        return new Response(JSON.stringify({
          schemaVersion: 1,
          policyId: 'enterprise-default',
          revision: 5,
          etag: '"policy-revision-5"',
          collection: {
            enabled: true, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true,
            performance: { enabled: true, sampleRate: 0.1, slowThresholdMs: 3000 },
          },
          sync: {
            enabled: true, timezone: 'Asia/Shanghai', windowStart: '12:30', windowEnd: '14:30',
            jitterMinutes: 45, maxBatchEvents: 400, maxBatchBytes: 512000, compression: 'gzip', catchUpMissedWindow: true,
          },
          retry: { initialDelayMs: 30000, maxDelayMs: 1800000, multiplier: 2, jitterRatio: 0.2 },
          retention: { acknowledgedDays: 14, diagnosticDays: 7 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }) as typeof fetch,
    })

    const r1 = await mgr.refresh()
    expect(r1).toMatchObject({ status: 'updated', revision: 5 })
    expect(mgr.current().sync.maxBatchEvents).toBe(400)

    serverStatus = 304
    const r2 = await mgr.refresh()
    expect(r2).toMatchObject({ status: 'not_modified', revision: 5 })

    serverStatus = 500
    const r3 = await mgr.refresh()
    expect(r3.revision).toBe(5)
    expect(mgr.current().sync.maxBatchEvents).toBe(400)
  })

  it('T10-054/T10-055: compiles 100 and 200 dynamic workflows rapidly without rebuilding per query', () => {
    const baseFlows = defaultWorkflowCatalog().workflows
    const baseRegistryCount = buildWorkflowRegistry(baseFlows).workflows.length
    for (const total of [100, 200]) {
      const extras = Array.from({ length: total - baseRegistryCount }, (_, idx) => ({
        id: `dyn-wf-${idx}`,
        label: `动态工作流 ${idx}`,
        summary: 'perf benchmark',
        workspace: { categoryId: 'data-analytics', customerNames: [], aliases: [] },
        steps: [{ id: 'q', title: '查询', detail: '', params: [], capabilityId: 'records.query' }],
      }))
      const start = performance.now()
      const reg = buildWorkflowRegistry([...baseFlows, ...extras])
      const snap = compileDiscoverySnapshot(reg, 1)
      const elapsed = performance.now() - start
      expect(snap.list.length).toBe(total)
      expect(elapsed).toBeLessThan(1000)
    }
  })
})
