import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

const srcPath = resolve(import.meta.dirname, '../src/utils/waterfall-layout.ts')
const transpiled = ts.transpileModule(readFileSync(srcPath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText
const mod = await import(`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`)
const { buildWaterfallLayout } = mod

test('Fixture E: waterfall handles parent-child, concurrent, orphan, missing-end, point event, retry, dupes, and clock skew', () => {
  const layout = buildWaterfallLayout([
    {
      event_id: 'ev-root',
      event_type: 'workflow.started',
      severity: 'info',
      occurred_at: '2026-12-27T01:00:00.000Z',
      span_id: 'sp-root',
      parent_span_id: null,
      step_id: 'root',
      capability_id: null,
      outcome_status: 'started',
      duration_ms: 5000,
      error_code: null,
      side_effect_state: null,
    },
    // Duplicate of ev-root should be dropped
    {
      event_id: 'ev-root',
      event_type: 'workflow.started',
      severity: 'info',
      occurred_at: '2026-12-27T01:00:00.000Z',
      span_id: 'sp-root',
      parent_span_id: null,
      step_id: 'root',
      capability_id: null,
      outcome_status: 'started',
      duration_ms: 5000,
      error_code: null,
      side_effect_state: null,
    },
    // Concurrent child A
    {
      event_id: 'ev-a',
      event_type: 'step.completed',
      severity: 'info',
      occurred_at: '2026-12-27T01:00:00.500Z',
      span_id: 'sp-a',
      parent_span_id: 'sp-root',
      step_id: 'fetch-a',
      capability_id: 'http',
      outcome_status: 'success',
      duration_ms: 2000,
      error_code: null,
      side_effect_state: null,
    },
    // Concurrent child B (overlaps with A!)
    {
      event_id: 'ev-b',
      event_type: 'step.failed',
      severity: 'error',
      occurred_at: '2026-12-27T01:00:00.800Z',
      span_id: 'sp-b',
      parent_span_id: 'sp-root',
      step_id: 'fetch-b',
      capability_id: 'http',
      outcome_status: 'failed',
      duration_ms: 1500,
      error_code: 'TIMEOUT',
      side_effect_state: 'not_sent',
    },
    // Retry point event
    {
      event_id: 'ev-retry',
      event_type: 'step.retried',
      severity: 'warn',
      occurred_at: '2026-12-27T01:00:02.400Z',
      span_id: 'sp-r',
      parent_span_id: 'sp-root',
      step_id: 'fetch-b-retry',
      capability_id: 'http',
      outcome_status: null,
      duration_ms: null,
      error_code: null,
      side_effect_state: null,
    },
    // Missing end (started with no duration)
    {
      event_id: 'ev-open',
      event_type: 'step.started',
      severity: 'info',
      occurred_at: '2026-12-27T01:00:03.000Z',
      span_id: 'sp-open',
      parent_span_id: 'sp-root',
      step_id: 'stuck-step',
      capability_id: null,
      outcome_status: 'started',
      duration_ms: null,
      error_code: null,
      side_effect_state: null,
    },
    // Missing parent span (orphan)
    {
      event_id: 'ev-orphan',
      event_type: 'step.completed',
      severity: 'info',
      occurred_at: '2026-12-27T01:00:01.000Z',
      span_id: 'sp-orphan',
      parent_span_id: 'sp-does-not-exist',
      step_id: 'orphan-step',
      capability_id: null,
      outcome_status: 'success',
      duration_ms: 500,
      error_code: null,
      side_effect_state: null,
    },
    // Clock skewed event (before workflow.started)
    {
      event_id: 'ev-skew',
      event_type: 'wal.intent.persisted',
      severity: 'info',
      occurred_at: '2026-12-27T00:59:59.000Z',
      span_id: 'sp-skew',
      parent_span_id: null,
      step_id: 'wal-intent',
      capability_id: null,
      outcome_status: null,
      duration_ms: null,
      error_code: null,
      side_effect_state: 'intent',
    },
  ])

  assert.equal(layout.mode, 'spans')
  assert.equal(layout.duplicateEventsDropped, 1)
  assert.equal(layout.missingParentCount, 1)
  assert.equal(layout.missingEndCount, 1)
  assert.equal(layout.hasClockSkew, true)
  assert.equal(layout.firstFailureKey, 'ev-b')
  assert.equal(layout.slowestKey, 'ev-root')

  const nodeA = layout.nodes.find(n => n.eventId === 'ev-a')
  const nodeB = layout.nodes.find(n => n.eventId === 'ev-b')
  assert.equal(nodeA.depth, 1)
  assert.equal(nodeB.depth, 1)
  assert.ok(nodeB.startMs < nodeA.endMs, 'concurrent spans must overlap rather than serialize')

  const nodeRetry = layout.nodes.find(n => n.eventId === 'ev-retry')
  assert.equal(nodeRetry.isRetry, true)
  assert.equal(nodeRetry.isPointEvent, true)
  assert.equal(nodeRetry.durationMs, null, 'point events must not fabricate duration')

  const nodeOrphan = layout.nodes.find(n => n.eventId === 'ev-orphan')
  assert.equal(nodeOrphan.isMissingParent, true)
  assert.equal(nodeOrphan.depth, 0)

  const nodeSkew = layout.nodes.find(n => n.eventId === 'ev-skew')
  assert.equal(nodeSkew.isClockSkewed, true)
  assert.equal(nodeSkew.startMs, 0)
  assert.equal(nodeSkew.isWalEvent, true)
})

test('events without span_id render in events_only mode', () => {
  const layout = buildWaterfallLayout([
    {
      event_id: 'e1',
      event_type: 'workflow.opened',
      severity: 'info',
      occurred_at: '2026-12-27T01:00:00Z',
      span_id: null,
      parent_span_id: null,
      step_id: null,
      capability_id: null,
      outcome_status: null,
      duration_ms: null,
      error_code: null,
      side_effect_state: null,
    },
  ])
  assert.equal(layout.mode, 'events_only')
  assert.equal(layout.pointEventCount, 1)
})

test('CR-09: network terminal events place bar at true startMs (requestStartedAtMs or occurred_at - duration_ms)', () => {
  const layout = buildWaterfallLayout([
    {
      event_id: 'wf-s',
      event_type: 'workflow.started',
      severity: 'info',
      occurred_at: '2026-12-30T01:00:00.000Z',
      span_id: 'sp-wf',
      parent_span_id: null,
      step_id: null,
      capability_id: null,
      outcome_status: 'started',
      duration_ms: null,
      error_code: null,
      side_effect_state: null,
    },
    {
      event_id: 'net-legacy',
      event_type: 'api.request.completed',
      severity: 'info',
      occurred_at: '2026-12-30T01:00:04.000Z',
      span_id: 'sp-net-1',
      parent_span_id: 'sp-wf',
      step_id: null,
      capability_id: null,
      outcome_status: 'success',
      duration_ms: 3000,
      error_code: null,
      side_effect_state: null,
      api_host: 'demo.test',
      api_path: '/slow',
      http_method: 'POST',
      http_status: 200,
      transport: 'ext-fetch',
    },
    {
      event_id: 'net-explicit',
      event_type: 'api.request.completed',
      severity: 'info',
      occurred_at: '2026-12-30T01:00:04.000Z',
      span_id: 'sp-net-2',
      parent_span_id: 'sp-wf',
      step_id: null,
      capability_id: null,
      outcome_status: 'success',
      duration_ms: 2000,
      error_code: null,
      side_effect_state: null,
      attributes_json: JSON.stringify({ requestStartedAtMs: Date.parse('2026-12-30T01:00:01.500Z'), timestampBasis: 'completed' }),
    },
    {
      event_id: 'wf-c',
      event_type: 'workflow.completed',
      severity: 'info',
      occurred_at: '2026-12-30T01:00:04.100Z',
      span_id: 'sp-wf-c',
      parent_span_id: null,
      step_id: null,
      capability_id: null,
      outcome_status: 'success',
      duration_ms: null,
      error_code: null,
      side_effect_state: null,
    },
  ])
  const nLegacy = layout.nodes.find(n => n.eventId === 'net-legacy')
  const nExplicit = layout.nodes.find(n => n.eventId === 'net-explicit')
  assert.equal(nLegacy.startMs, 1000)
  assert.equal(nLegacy.endMs, 4000)
  assert.equal(nExplicit.startMs, 1500)
  assert.equal(nExplicit.endMs, 3500)
  assert.equal(layout.totalDurationMs, 4100)
})
