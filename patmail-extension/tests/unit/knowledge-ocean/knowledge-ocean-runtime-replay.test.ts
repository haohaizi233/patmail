import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import type { TelemetryEventInput, TelemetryEventV1 } from '../../../src/telemetry/contracts/events'
import { createOceanRuntimeReader } from '../../../src/knowledge-ocean/ocean-runtime-reader'
import {
  compareRuntimeTimelines,
  getReplayFrameState,
  projectRuntimeTimeline,
} from '../../../src/knowledge-ocean/ocean-runtime-timeline.mjs'
import type { OceanLayoutBundle } from '../../../src/knowledge-ocean/ocean-domain-view.mjs'
import { buildProjection } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs'
import { computeLayout } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-core.mjs'

function makeReplayBundle(): OceanLayoutBundle {
  const ev = {
    id: 'ev:r143-01',
    sourceKind: 'synthetic-unit',
    repoRelativePath: 'patmail-extension/src/replay.ts',
    symbol: 'runFlow',
    lineStart: 1,
    lineEnd: 2,
    extractor: 'unit-test',
  }
  const snap = {
    manifest: { contentDigest: 'f'.repeat(64), sourceCommit: 'replay-commit' },
    graph: {
      nodes: [
        { id: 'workflow:publicationIntake', kind: 'workflow', label: '收文公布', provenance: 'synthetic', workflowId: 'publicationIntake', categoryId: 'official-sync', evidenceIds: [ev.id] },
        { id: 'workflow:hague', kind: 'workflow', label: '海牙新申请', provenance: 'synthetic', workflowId: 'hague', categoryId: 'patent-application', evidenceIds: [ev.id] },
        { id: 'external:pdfjs-dist/legacy/build/pdf.mjs', kind: 'externalPackage', label: 'pdfjs-dist', provenance: 'synthetic', evidenceIds: [ev.id] },
        { id: 'capability:cap-parse-pdf', kind: 'capability', label: 'PDF解析', provenance: 'synthetic', evidenceIds: [ev.id] },
        { id: 'metric:publicationIntake:publication_notice@v1', kind: 'metric', label: '公开著录', metricId: 'publication_notice', unit: 'publication_notice', provenance: 'synthetic', evidenceIds: [ev.id] },
        { id: 'httpOp:exmail:POST:/cgi-bin/readmail', kind: 'httpOperation', label: 'ReadMail', systemId: 'exmail', httpMethod: 'POST', pathTemplate: '/cgi-bin/readmail', provenance: 'synthetic', evidenceIds: [ev.id] },
      ],
      edges: [
        { id: 'e1', from: 'workflow:publicationIntake', to: 'external:pdfjs-dist/legacy/build/pdf.mjs', kind: 'imports', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e2', from: 'workflow:hague', to: 'external:pdfjs-dist/legacy/build/pdf.mjs', kind: 'imports', basis: 'synthetic', resolution: 'conditional', evidenceIds: [ev.id] },
        { id: 'e3', from: 'workflow:publicationIntake', to: 'capability:cap-parse-pdf', kind: 'usesCapability', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e4', from: 'workflow:publicationIntake', to: 'metric:publicationIntake:publication_notice@v1', kind: 'measuredBy', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e5', from: 'workflow:publicationIntake', to: 'httpOp:exmail:POST:/cgi-bin/readmail', kind: 'callsHttp', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
      ],
    },
    evidence: [ev],
    diagnostics: [],
  }
  const proj = buildProjection(snap as Parameters<typeof buildProjection>[0], {
    view: 'business',
    depth: 5,
    visitLimit: 100,
    maxAlternatives: 4,
  })
  return computeLayout(proj, { view: 'business', seed: 'replay-seed', mode: 'canonical' }) as unknown as OceanLayoutBundle
}

function makeStore(dbName: string, orgId = 'org-a'): TelemetryOutboxStore {
  return new TelemetryOutboxStore({
    indexedDB: new IDBFactory(),
    dbName,
    getOrganizationId: () => orgId,
    release: { extensionVersion: '2.14.3' },
  })
}

describe('Phase 14.3 Knowledge Ocean Runtime Replay', () => {
  it('reads authorized runs via bounded cursor pagination beyond 200 events and isolates cross-account same runId', async () => {
    const store = makeStore('ko-replay-auth-page')
    await store.setInstallationOrganization('org-a')

    // Write 260 events for Account A on runId='shared-run-1'
    const batchA: TelemetryEventInput[] = []
    for (let i = 0; i < 260; i += 1) {
      batchA.push({
        eventId: `ev-a-${i}`,
        eventType: i === 0 ? 'workflow.started' : i === 259 ? 'workflow.completed' : 'step.completed',
        severity: 'info',
        source: 'extension',
        actor: { subjectRef: 'subj-a', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' },
        workflow: { workflowId: 'publicationIntake', runId: 'shared-run-1', attemptId: 'att-1' },
        trace: { traceId: 'trc-a', stepId: `step-${i}` },
        outcome: { status: i === 0 ? 'started' : 'success' },
        occurredAt: new Date(Date.UTC(2026, 11, 31, 6, 0, 0) + i * 10).toISOString(),
      })
    }
    // Write 2 events for Account B with the EXACT SAME runId!
    batchA.push({
      eventId: 'ev-b-0',
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      actor: { subjectRef: 'subj-b', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' },
      workflow: { workflowId: 'publicationIntake', runId: 'shared-run-1', attemptId: 'att-1' },
      trace: { traceId: 'trc-b' },
      outcome: { status: 'started' },
      occurredAt: '2026-12-31T06:00:00.000Z',
    })
    // Write 1 visit-only event (must be excluded from runs list)
    batchA.push({
      eventId: 'ev-visit-1',
      eventType: 'workflow.opened',
      severity: 'info',
      source: 'extension',
      actor: { subjectRef: 'subj-a', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' },
      workflow: { workflowId: 'publicationIntake' },
      attributes: { visitId: 'visit-1' },
      occurredAt: '2026-12-31T06:00:00.000Z',
    })
    await store.appendEventsBatch(batchA)

    const readerA = createOceanRuntimeReader({
      store,
      getOrganizationId: () => 'org-a',
      getIdentitySnapshot: () => ({
        version: 1,
        state: 'resolved',
        subjectRef: 'subj-a',
        bindingVersion: 1,
        sourceSystemId: 'easy',
        capturedAt: new Date().toISOString(),
        evidenceSource: 'none',
      }),
      eventPageSize: 100,
    })

    const runsRes = await readerA.listRunsPage({ workflowId: 'publicationIntake' })
    expect(runsRes.ok).toBe(true)
    if (!runsRes.ok) return
    expect(runsRes.runs).toHaveLength(1)
    expect(runsRes.runs[0].runId).toBe('shared-run-1')
    expect(runsRes.runs[0].eventCount).toBe(260)

    const evRes = await readerA.loadRunEvents({ workflowId: 'publicationIntake', runId: 'shared-run-1' })
    expect(evRes.ok).toBe(true)
    if (!evRes.ok) return
    expect(evRes.events).toHaveLength(260)
    expect(evRes.pagesRead).toBe(3)
    expect(evRes.events.some(e => e.eventId === 'ev-b-0')).toBe(false)

    // Unauthenticated / conflict states are distinct from empty data
    const unauthReader = createOceanRuntimeReader({
      store,
      getIdentitySnapshot: () => ({ version: 1, state: 'unknown', capturedAt: new Date().toISOString(), evidenceSource: 'none' }),
    })
    const unauthRes = await unauthReader.listRunsPage({ workflowId: 'publicationIntake' })
    expect(unauthRes.ok).toBe(false)
    if (!unauthRes.ok) expect(unauthRes.accessState).toBe('unauthenticated')

    const conflictReader = createOceanRuntimeReader({
      store,
      getIdentitySnapshot: () => ({ version: 1, state: 'conflict', capturedAt: new Date().toISOString(), evidenceSource: 'none' }),
    })
    const conflictRes = await conflictReader.listRunsPage({ workflowId: 'publicationIntake' })
    expect(conflictRes.ok).toBe(false)
    if (!conflictRes.ok) expect(conflictRes.accessState).toBe('conflict')
  })

  it('drops late async responses immediately when account scope changes mid-flight', async () => {
    let resolvePage!: () => void
    const deferredStore = {
      isAvailable: true,
      listAuthorizedWorkflowRunsPage: () =>
        new Promise<{ runs: []; nextCursorSeq: number; done: boolean; truncated: boolean; scannedCount: number }>(resolve => {
          resolvePage = () => resolve({ runs: [], nextCursorSeq: 0, done: true, truncated: false, scannedCount: 0 })
        }),
      listAuthorizedRunEventsPage: async () => ({ events: [], nextAfterSequence: 0, done: true, truncated: false, scannedCount: 0 }),
    }
    const reader = createOceanRuntimeReader({
      store: deferredStore,
      getIdentitySnapshot: () => ({
        version: 1,
        state: 'resolved',
        subjectRef: 'subj-a',
        capturedAt: new Date().toISOString(),
        evidenceSource: 'none',
      }),
    })
    const pending = reader.listRunsPage({ workflowId: 'publicationIntake' })
    reader.invalidateScope('account_switched')
    resolvePage()
    const res = await pending
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason === 'scope_changed' || res.reason === 'aborted').toBe(true)
  })

  it('projects retries, parallel branches, strict mapping, skipped/unmapped, incomplete status, and cross-device sequence scoping', () => {
    const bundle = makeReplayBundle()
    const events: TelemetryEventV1[] = [
      // Duplicate eventId (must be deduped)
      {
        schemaVersion: 1,
        eventId: 'ev-start',
        installationId: 'term-1',
        sequence: 1,
        occurredAt: '2026-12-31T06:00:00.000Z',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        outcome: { status: 'started' },
      },
      {
        schemaVersion: 1,
        eventId: 'ev-start',
        installationId: 'term-1',
        sequence: 1,
        occurredAt: '2026-12-31T06:00:00.000Z',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        outcome: { status: 'started' },
      },
      // Failed attempt on capability
      {
        schemaVersion: 1,
        eventId: 'ev-cap-fail',
        installationId: 'term-1',
        sequence: 2,
        occurredAt: '2026-12-31T06:00:01.000Z',
        eventType: 'step.failed',
        severity: 'error',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        trace: { traceId: 't1', spanId: 'sp-a', capabilityId: 'cap-parse-pdf', stepId: 'parsePdf' },
        outcome: { status: 'failed', errorCategory: 'TIMEOUT', errorCode: 'TIMEOUT', durationMs: 800 },
      },
      // Parallel overlapping span on term-2 (sequence intentionally lower — must NOT be compared across devices!)
      {
        schemaVersion: 1,
        eventId: 'ev-cap-par',
        installationId: 'term-2',
        sequence: 1,
        occurredAt: '2026-12-31T06:00:01.000Z',
        eventType: 'step.completed',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        trace: { traceId: 't1', spanId: 'sp-b', stepId: 'unmappedCustomStep' },
        outcome: { status: 'success', durationMs: 600 },
      },
      // Skipped step (must NEVER be lit as executed)
      {
        schemaVersion: 1,
        eventId: 'ev-skip',
        installationId: 'term-1',
        sequence: 3,
        occurredAt: '2026-12-31T06:00:01.500Z',
        eventType: 'step.skipped',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        trace: { traceId: 't1', capabilityId: 'cap-parse-pdf' },
        outcome: { status: 'skipped' },
      },
      // Retry attempt succeeds on capability
      {
        schemaVersion: 1,
        eventId: 'ev-cap-retry-ok',
        installationId: 'term-1',
        sequence: 4,
        occurredAt: '2026-12-31T06:00:02.000Z',
        eventType: 'step.completed',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-2' },
        trace: { traceId: 't1', spanId: 'sp-c', capabilityId: 'cap-parse-pdf' },
        outcome: { status: 'success', durationMs: 250 },
      },
      // Missing terminal event -> incomplete!
    ]

    const tl = projectRuntimeTimeline({ events, bundle, workflowId: 'publicationIntake', runId: 'r1' })
    expect(tl.duplicateEventsDropped).toBe(1)
    expect(tl.isCrossDevice).toBe(true)
    expect(tl.terminalIds).toEqual(['term-1', 'term-2'])
    expect(tl.missingTerminal).toBe(true)
    expect(tl.runStatus).toBe('incomplete')
    expect(tl.runStatusLabel).toBe('记录不完整')
    expect(tl.totalDurationMs).toBeNull()
    expect(tl.retryCount).toBe(1)
    expect(tl.firstFailureStepIndex).toBe(tl.steps.findIndex(s => s.eventId === 'ev-cap-fail'))
    expect(tl.unmappedCount).toBeGreaterThanOrEqual(2) // unmappedCustomStep + skipped step

    // Frame 0 (only workflow.started): MUST NOT light the whole static path!
    const f0 = getReplayFrameState(tl, 0)
    expect(f0.observedNodeIds).toEqual(['workflow:publicationIntake'])

    // Frame at failure: capability is in failedNodeIds
    const f1 = getReplayFrameState(tl, tl.firstFailureStepIndex)
    expect(f1.failedNodeIds).toContain('capability:cap-parse-pdf')

    // Final frame (after retry succeeded): capability recovered, no longer failed
    const fEnd = getReplayFrameState(tl, tl.steps.length - 1)
    expect(fEnd.recoveredNodeIds).toContain('capability:cap-parse-pdf')
    expect(fEnd.failedNodeIds).not.toContain('capability:cap-parse-pdf')

    // Parallel overlap detected between sp-a and sp-b
    const failStep = tl.steps.find(s => s.eventId === 'ev-cap-fail')!
    expect(failStep.parallelWithStepIds).toContain('sp-b')

    // Comparison against legacy run without version
    const legacyTl = projectRuntimeTimeline({
      events: [
        {
          schemaVersion: 1,
          eventId: 'ev-leg-start',
          installationId: 'term-1',
          sequence: 1,
          occurredAt: '2026-12-30T06:00:00.000Z',
          eventType: 'workflow.started',
          severity: 'info',
          source: 'extension',
          release: {},
          workflow: { workflowId: 'publicationIntake', runId: 'r-legacy' },
          outcome: { status: 'started' },
        },
        {
          schemaVersion: 1,
          eventId: 'ev-leg-end',
          installationId: 'term-1',
          sequence: 2,
          occurredAt: '2026-12-30T06:00:05.000Z',
          eventType: 'workflow.completed',
          severity: 'info',
          source: 'extension',
          release: {},
          workflow: { workflowId: 'publicationIntake', runId: 'r-legacy' },
          outcome: { status: 'success' },
        },
      ],
      bundle,
      workflowId: 'publicationIntake',
      runId: 'r-legacy',
    })
    const cmp = compareRuntimeTimelines(tl, legacyTl)
    expect(cmp.extensionVersion.comparable).toBe(false)
    expect(cmp.durationMs.comparable).toBe(false)
    expect(cmp.causationDisclaimer).toContain('不推断版本差异导致故障')
  })

  it('strictly scopes shared PDF.js asset evidence to the active workflow and distinguishes dispatched/receipt/verified', () => {
    const bundle = makeReplayBundle()
    const events: TelemetryEventV1[] = [
      {
        schemaVersion: 1,
        eventId: 'ev-h-1',
        installationId: 'term-1',
        sequence: 1,
        occurredAt: '2026-12-31T07:00:00.000Z',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'hague', runId: 'h-1' },
        outcome: { status: 'started' },
      },
      {
        schemaVersion: 1,
        eventId: 'ev-h-2',
        installationId: 'term-1',
        sequence: 2,
        occurredAt: '2026-12-31T07:00:01.000Z',
        eventType: 'api.request.started',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'hague', runId: 'h-1' },
        attributes: { assetNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs' },
        outcome: { status: 'running', sideEffectState: 'sent' },
      },
      {
        schemaVersion: 1,
        eventId: 'ev-h-3',
        installationId: 'term-1',
        sequence: 3,
        occurredAt: '2026-12-31T07:00:02.000Z',
        eventType: 'wal.receipt.verified',
        severity: 'info',
        source: 'background',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'hague', runId: 'h-1' },
        attributes: { assetNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs' },
        outcome: { status: 'success', certainty: 'confirmed', sideEffectState: 'verified' },
      },
      {
        schemaVersion: 1,
        eventId: 'ev-h-4',
        installationId: 'term-1',
        sequence: 4,
        occurredAt: '2026-12-31T07:00:03.000Z',
        eventType: 'workflow.completed',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'hague', runId: 'h-1' },
        outcome: { status: 'success' },
      },
    ]

    const tl = projectRuntimeTimeline({ events, bundle, workflowId: 'hague', runId: 'h-1' })
    expect(tl.steps[1].phaseKind).toBe('dispatched')
    expect(tl.steps[2].phaseKind).toBe('verified')
    expect(tl.runStatus).toBe('success')

    const frame = getReplayFrameState(tl, 3)
    expect(frame.evidenceByNodeId['external:pdfjs-dist/legacy/build/pdf.mjs']).toHaveLength(2)
    expect(frame.observedNodeIds).not.toContain('workflow:publicationIntake')
  })
})
