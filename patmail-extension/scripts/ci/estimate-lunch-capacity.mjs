/**
 * Phase 11.1 W4: Pure lunch-window sync capacity estimator (reads NO business data).
 *
 * Models theoretical vs effective drain capacity under:
 *   - 15-minute base alarm (`patmail.telemetry.sync`)
 *   - maxBatchesPerRun = 10 (non-manual)
 *   - policy maxBatchEvents = 250 / maxBatchBytes = 262,144 B (aligned with server default)
 *   - end-exclusive lunch window [start, end) matching scheduler.ts
 *   - optional bounded 60s in-window continuation (theoretical upper bound, NOT an SLA)
 *
 * Writes `artifacts/observability/phase11-1/lunch-capacity-estimate.json`.
 */
import { execSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '../../..')
let gitSha = 'unknown'
try {
  gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()
} catch {
  gitSha = 'unknown'
}

const MAX_BATCH_EVENTS = 250
const MAX_BATCH_BYTES = 262_144
const MAX_BATCHES_PER_RUN = 10
const BASE_ALARM_PERIOD_MIN = 15
const CONTINUATION_GAP_SEC = 60

function estimateScenario({ name, assumedDailyEvents, avgEventBytes, p95EventBytes, windowMinutes, startJitterMin, rttMs, withContinuation, assumptionsNote }) {
  const activeMin = Math.max(0, windowMinutes - startJitterMin)
  const effectiveBatchByAvg = Math.min(MAX_BATCH_EVENTS, Math.max(1, Math.floor(MAX_BATCH_BYTES / avgEventBytes)))
  const effectiveBatchByP95 = Math.min(MAX_BATCH_EVENTS, Math.max(1, Math.floor(MAX_BATCH_BYTES / p95EventBytes)))
  // End-exclusive window [start, end): 13:30..14:00 (30m) yields 13:30 and 13:45 => 2 ticks.
  const baseTicks = activeMin > 0 ? Math.ceil(activeMin / BASE_ALARM_PERIOD_MIN) : 0
  const theoreticalBaseOnly = baseTicks * MAX_BATCHES_PER_RUN * MAX_BATCH_EVENTS
  const effectiveBaseOnly = baseTicks * MAX_BATCHES_PER_RUN * effectiveBatchByAvg
  const roundDurationSec = Math.max(1, (MAX_BATCHES_PER_RUN * rttMs) / 1000)
  const continuationRounds = withContinuation && activeMin > 0
    ? Math.max(baseTicks, Math.floor((activeMin * 60) / (CONTINUATION_GAP_SEC + roundDurationSec)))
    : baseTicks
  const effectiveWithContinuation = continuationRounds * MAX_BATCHES_PER_RUN * effectiveBatchByAvg
  return {
    scenario: name,
    dataSource: 'synthetic-assumption',
    assumptionsNote,
    postWindowCatchUpExcluded: true,
    postWindowCatchUpNote: 'Post-14:00 catch-up sync runs separately and is NOT counted in in-window capacity.',
    theoreticalUpperBoundNotSla: true,
    assumedDailyEvents,
    avgEventBytes,
    p95EventBytes,
    windowMinutes,
    startJitterMin,
    activeMinutes: activeMin,
    effectiveBatchEventsByAvgBytes: effectiveBatchByAvg,
    effectiveBatchEventsByP95Bytes: effectiveBatchByP95,
    baseAlarmTicks: baseTicks,
    theoreticalCapBase15mOnly: theoreticalBaseOnly,
    effectiveCapBase15mOnly: effectiveBaseOnly,
    effectiveCapWith60sContinuation: effectiveWithContinuation,
    canDrainInSingleWindowBaseOnly: effectiveBaseOnly >= assumedDailyEvents,
    canDrainInSingleWindowWithContinuation: effectiveWithContinuation >= assumedDailyEvents,
    estimatedRemainingBaseOnly: Math.max(0, assumedDailyEvents - effectiveBaseOnly),
    estimatedRemainingWithContinuation: Math.max(0, assumedDailyEvents - effectiveWithContinuation),
  }
}

const scenarios = [
  estimateScenario({
    name: 'normal_daily',
    assumedDailyEvents: 800,
    avgEventBytes: 900,
    p95EventBytes: 2400,
    windowMinutes: 120,
    startJitterMin: 45,
    rttMs: 250,
    withContinuation: true,
    assumptionsNote: 'Assumed normal single-employee workday (no field telemetry baseline yet).',
  }),
  estimateScenario({
    name: 'latest_jitter_1330',
    assumedDailyEvents: 3500,
    avgEventBytes: 900,
    p95EventBytes: 2400,
    windowMinutes: 120,
    startJitterMin: 90,
    rttMs: 350,
    withContinuation: true,
    assumptionsNote: 'Worst-case stable jitter starting at 13:30 Asia/Shanghai (end-exclusive [13:30, 14:00) => 13:30 & 13:45 = 2 ticks, base cap 5,000).',
  }),
  estimateScenario({
    name: 'multi_day_offline_backlog',
    assumedDailyEvents: 12000,
    avgEventBytes: 900,
    p95EventBytes: 2400,
    windowMinutes: 120,
    startJitterMin: 60,
    rttMs: 350,
    withContinuation: true,
    assumptionsNote: 'Multi-day offline backlog (3-5 days without lunch sync). 50,000 events is a stress benchmark, not a default single-lunch SLA.',
  }),
]

const outDir = resolve(repoRoot, 'artifacts/observability/phase11-1')
mkdirSync(outDir, { recursive: true })
const report = {
  schemaVersion: 1,
  gitSha,
  environment: 'local-estimator',
  timezone: 'Asia/Shanghai',
  window: '12:00-14:00',
  generatedAt: new Date().toISOString(),
  policyDefaults: {
    maxBatchEvents: MAX_BATCH_EVENTS,
    maxBatchBytes: MAX_BATCH_BYTES,
    maxBatchesPerNonManualRun: MAX_BATCHES_PER_RUN,
    baseAlarmPeriodMinutes: BASE_ALARM_PERIOD_MIN,
    boundedContinuationGapSeconds: CONTINUATION_GAP_SEC,
  },
  scenarios,
}
const outPath = resolve(outDir, 'lunch-capacity-estimate.json')
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
console.log(JSON.stringify(report, null, 2))
