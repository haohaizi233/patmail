import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import os from 'node:os'
import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { DefaultCollectionGate } from '../../../src/telemetry/core/collection-gate'
import { DEFAULT_RUNTIME_POLICY, type TelemetryPolicyV1 } from '../../../src/telemetry/policy/contracts'
import { compileDiscoverySnapshot } from '../../../src/telemetry/discovery/plan-builder'
import { getMeasurementProfile } from '../../../src/telemetry/profiles/registry'
import { computeStableJitterMinutes } from '../../../src/telemetry/sync/scheduler'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(4))
}

describe('Phase 10.2 real production path benchmarks (R111)', () => {
  it('benchmarks real DefaultCollectionGate.evaluate(), compileDiscoverySnapshot(), normalize(), and computeStableJitterMinutes()', () => {
    // 1. DefaultCollectionGate.evaluate() with 200 workflow overrides
    const overrides: TelemetryPolicyV1['workflowOverrides'] = {}
    for (let i = 0; i < 200; i += 1) {
      overrides[`wf-${i}`] = { enabled: i % 10 !== 0 }
    }
    const policy: TelemetryPolicyV1 = {
      ...DEFAULT_RUNTIME_POLICY,
      revision: 12,
      workflowOverrides: overrides,
    }
    const gate = new DefaultCollectionGate({ getPolicy: () => policy })
    const event = {
      eventType: 'workflow.completed' as const,
      eventClass: 'audit' as const,
      severity: 'info' as const,
      source: 'extension' as const,
      workflow: { workflowId: 'wf-42', runId: 'run-bench-1' },
      trace: { traceId: 'trc-bench-1' },
    }

    const gateSamples: number[] = []
    let checksum = 0
    for (let i = 0; i < 10_000; i += 1) {
      const t0 = performance.now()
      const decision = gate.evaluate(event)
      const t1 = performance.now()
      if (decision.allowed) checksum += 1
      if (i >= 500) gateSamples.push(t1 - t0)
    }
    gateSamples.sort((a, b) => a - b)
    expect(checksum).toBe(10_000)

    // 2. Real compileDiscoverySnapshot() scaling (baseline, 50, 100, 200 workflows)
    const baseDefs = defaultWorkflowCatalog().workflows
    const discoveryMs: Record<string, number> = {}
    for (const targetCount of [0, 50, 100, 200]) {
      const defs =
        targetCount === 0
          ? baseDefs
          : [
              ...baseDefs,
              ...Array.from({ length: Math.max(0, targetCount - baseDefs.length) }, (_, i) => ({
                id: `bench-wf-${i}`,
                label: `Benchmark ${i}`,
                summary: 'benchmark',
                steps: [],
              })),
            ]
      const reg = buildWorkflowRegistry(defs)
      const t0 = performance.now()
      const snap = compileDiscoverySnapshot(reg, 12)
      const t1 = performance.now()
      discoveryMs[String(snap.registry.workflows.length)] = Number((t1 - t0).toFixed(3))
      expect(snap.list.length).toBe(snap.registry.workflows.length)
    }

    // 3. Real MeasurementProfile.normalize()
    const profile = getMeasurementProfile('document-recognition')
    const normSamples: number[] = []
    let normFacts = 0
    for (let i = 0; i < 5_000; i += 1) {
      const t0 = performance.now()
      const facts = profile.normalize({ resultStatus: i % 2 === 0 ? 'confirmed' : 'needs-review', count: 3 })
      const t1 = performance.now()
      normFacts += facts.length
      if (i >= 500) normSamples.push(t1 - t0)
    }
    normSamples.sort((a, b) => a - b)
    expect(normFacts).toBe(5_000)

    // 4. Real computeStableJitterMinutes() across 500 installations
    const buckets = new Map<number, number>()
    for (let i = 0; i < 500; i += 1) {
      const min = computeStableJitterMinutes(`inst-${String(i).padStart(4, '0')}`, '2026-12-25', 90)
      const b = Math.floor(min / 10) * 10
      buckets.set(b, (buckets.get(b) ?? 0) + 1)
    }
    const maxBucket = Math.max(...buckets.values())

    const report = {
      generatedAt: new Date().toISOString(),
      env: {
        node: process.version,
        platform: `${os.platform()} ${os.arch()}`,
        cpus: os.cpus().length,
      },
      productionFunctions: [
        'src/telemetry/core/collection-gate.ts#DefaultCollectionGate.evaluate',
        'src/telemetry/discovery/plan-builder.ts#compileDiscoverySnapshot',
        'src/telemetry/profiles/registry.ts#getMeasurementProfile.normalize',
        'src/telemetry/sync/scheduler.ts#computeStableJitterMinutes',
      ],
      collectionGate200OverridesMs: {
        samples: gateSamples.length,
        p50: pct(gateSamples, 50),
        p95: pct(gateSamples, 95),
        p99: pct(gateSamples, 99),
        checksum,
      },
      discoveryColdCompileMs: discoveryMs,
      measurementNormalizeMs: {
        samples: normSamples.length,
        p50: pct(normSamples, 50),
        p95: pct(normSamples, 95),
        p99: pct(normSamples, 99),
      },
      jitterDistribution500Insts: {
        windowMinutes: 90,
        bucketSizeMinutes: 10,
        maxInSingle10MinBucket: maxBucket,
        buckets: Object.fromEntries([...buckets.entries()].sort((a, b) => a[0] - b[0])),
      },
    }

    const outDir = resolve(__dirname, '../../../../artifacts/observability')
    mkdirSync(outDir, { recursive: true })
    writeFileSync(resolve(outDir, 'benchmark-results.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')

    // Target: CollectionGate P95 < 1ms
    expect(report.collectionGate200OverridesMs.p95).toBeLessThan(1)
  })
})
