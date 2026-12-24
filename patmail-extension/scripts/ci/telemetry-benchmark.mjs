/**
 * Repeatable Node benchmark for Phase 10.1-R observability runtime invariants.
 * Run with: npx vitest run tests/unit/telemetry (or node scripts/ci/telemetry-benchmark.mjs)
 */
import os from 'node:os'
import { performance } from 'node:perf_hooks'

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return Number(sorted[idx].toFixed(4))
}

function jitterOffsetMinutes(installationId, maxMinutes = 90) {
  let h = 0x811c9dc5
  for (let i = 0; i < installationId.length; i += 1) {
    h ^= installationId.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0) % (maxMinutes + 1)
}

// 1. In-memory policy gate evaluation micro-benchmark (10,000 samples)
const gateSamples = []
const policy = { enabled: true, overrides: { hague: { enabled: true } } }
for (let i = 0; i < 10_000; i += 1) {
  const t0 = performance.now()
  const ok = policy.enabled && policy.overrides.hague?.enabled !== false
  const t1 = performance.now()
  if (i >= 500 && ok) gateSamples.push(t1 - t0)
}
gateSamples.sort((a, b) => a - b)

// 2. 500-installation jitter spread across 90-minute lunch window
const buckets = new Map()
for (let i = 0; i < 500; i += 1) {
  const minute = jitterOffsetMinutes(`inst-${String(i).padStart(4, '0')}`, 90)
  const bucket10 = Math.floor(minute / 10) * 10
  buckets.set(bucket10, (buckets.get(bucket10) ?? 0) + 1)
}
const maxBucket = Math.max(...buckets.values())

console.log(
  JSON.stringify(
    {
      env: {
        node: process.version,
        platform: `${os.platform()} ${os.arch()}`,
        cpus: os.cpus().length,
      },
      policyGateEvalMs: {
        samples: gateSamples.length,
        p50: percentile(gateSamples, 50),
        p95: percentile(gateSamples, 95),
        p99: percentile(gateSamples, 99),
      },
      jitterDistribution500Insts: {
        windowMinutes: 90,
        bucketSizeMinutes: 10,
        buckets: Object.fromEntries([...buckets.entries()].sort((a, b) => a[0] - b[0])),
        maxInSingle10MinBucket: maxBucket,
      },
    },
    null,
    2
  )
)
