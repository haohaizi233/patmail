import 'fake-indexeddb/auto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import type { TelemetryEventInput, TelemetryEventV1 } from '../../../src/telemetry/contracts/events'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import { buildNetworkTelemetryEvent, normalizeNetworkObservation } from '../../../src/telemetry/network/normalizer'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import {
  isKnowledgeOceanRuntimeReplayEnabled,
  KNOWLEDGE_OCEAN_RUNTIME_REPLAY_DISABLE_STORAGE_KEY,
  KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLE_STORAGE_KEY,
  setKnowledgeOceanRuntimeReplayEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import { createOceanRuntimeReader } from '../../../src/knowledge-ocean/ocean-runtime-reader'
import { fetchSparseReplayRunsBatch, validateReverseCursorProgress } from '../../../src/knowledge-ocean/ocean-replay-pagination'
import {
  compareRuntimeTimelines,
  getReplayFrameState,
  normalizeRuntimeEvents,
  projectRuntimeSteps,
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
        {
          id: 'http:wipo-ehague:GET:/HagueEFilingWeb/protected/portfolioManager.xhtml',
          kind: 'httpOperation',
          label: 'wipo-ehague GET /HagueEFilingWeb/protected/portfolioManager.xhtml',
          systemId: 'wipo-ehague',
          httpMethod: 'GET',
          pathTemplate: '/HagueEFilingWeb/protected/portfolioManager.xhtml',
          provenance: 'synthetic',
          evidenceIds: [ev.id],
        },
        {
          id: 'httpOp:exmail:POST:/cgi-bin/readmail',
          kind: 'httpOperation',
          label: 'ReadMail',
          systemId: 'exmail',
          httpMethod: 'POST',
          pathTemplate: '/cgi-bin/readmail',
          provenance: 'synthetic',
          evidenceIds: [ev.id],
        },
      ],
      edges: [
        { id: 'e1', from: 'workflow:publicationIntake', to: 'external:pdfjs-dist/legacy/build/pdf.mjs', kind: 'imports', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e2', from: 'workflow:hague', to: 'external:pdfjs-dist/legacy/build/pdf.mjs', kind: 'imports', basis: 'synthetic', resolution: 'conditional', evidenceIds: [ev.id] },
        { id: 'e3', from: 'workflow:publicationIntake', to: 'capability:cap-parse-pdf', kind: 'requires', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e4', from: 'workflow:publicationIntake', to: 'metric:publicationIntake:publication_notice@v1', kind: 'measuredBy', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e5', from: 'workflow:hague', to: 'http:wipo-ehague:GET:/HagueEFilingWeb/protected/portfolioManager.xhtml', kind: 'requests', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e6', from: 'workflow:publicationIntake', to: 'httpOp:exmail:POST:/cgi-bin/readmail', kind: 'requests', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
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
    release: { extensionVersion: '2.14.3', buildId: 'build-143' },
  })
}

function nearestRank(values: number[], p: number): number {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  return s[Math.max(0, Math.min(s.length - 1, Math.ceil(s.length * p) - 1))]
}

describe('Phase 14.3 Knowledge Ocean Runtime Replay (T02-T11)', () => {
  it('T02 & T08: captures real workflow via executeWorkflowAction -> observer -> TelemetryClient -> IDB -> reader with zero side effects', async () => {
    const store = makeStore('ko-replay-t02-pipeline')
    await store.setInstallationOrganization('org-a')
    const client = new TelemetryClient({
      store,
      source: 'extension',
      release: { extensionVersion: '2.14.3', buildId: 'build-143' },
      getDefaultActor: () => ({
        subjectRef: 'subj-a',
        bindingVersion: 1,
        sourceSystemId: 'easy',
        attributionState: 'resolved',
      }),
    })
    const emitSpy = vi.fn((ev: TelemetryEventInput) => client.emit(ev))
    const unsub = workflowLifecycleBus.subscribe(createTelemetryWorkflowObserver({ emit: emitSpy }))

    let capturedRunId = ''
    try {
      await executeWorkflowAction({
        workflowId: 'hague',
        categoryId: 'patent-application',
        identitySnapshot: {
          version: 1,
          state: 'resolved',
          subjectRef: 'subj-a',
          bindingVersion: 1,
          sourceSystemId: 'easy',
          capturedAt: new Date().toISOString(),
          evidenceSource: 'easy_session',
        },
        // Note: TelemetryClient persists events with sanitized release/attributes; ensure our network event
        // carries the exact sanitized fields expected by the reader and timeline mapper.
        action: async handle => {
          capturedRunId = handle.context.runId
          const sp = handle.span('fetch-portfolio', 'cap-parse-pdf')
          const netObs = normalizeNetworkObservation({
            method: 'GET',
            url: 'https://hague.wipo.int/HagueEFilingWeb/protected/portfolioManager.xhtml',
            status: 200,
            durationMs: 145,
            transport: 'sw-fetch',
          })
          expect(netObs).not.toBeNull()
          if (netObs) {
            const netEv = buildNetworkTelemetryEvent(netObs, 'background', {
              workflowId: 'hague',
              runId: handle.context.runId,
              traceId: handle.context.traceId,
              attemptId: handle.context.attemptId,
              parentSpanId: sp.spanId,
            })
            client.emit({
              ...netEv,
              actor: {
                subjectRef: 'subj-a',
                bindingVersion: 1,
                sourceSystemId: 'easy',
                attributionState: 'resolved',
              },
            })
          }
          handle.completeSpan(sp)
          handle.complete({ status: 'success' })
        },
      })
      await client.flush()
    } finally {
      unsub()
    }

    // Snapshot store counts BEFORE replay read (T08 zero side-effects)
    const beforeHealth = await store.getStorageHealth()
    const reader = createOceanRuntimeReader({
      store,
      getOrganizationId: () => 'org-a',
      getIdentitySnapshot: () => ({
        version: 1,
        state: 'resolved',
        subjectRef: 'subj-a',
        bindingVersion: 1,
        sourceSystemId: 'easy',
        capturedAt: new Date().toISOString(),
        evidenceSource: 'easy_session',
      }),
    })

    const runsRes = await reader.listRuns({ workflowId: 'hague' })
    expect(runsRes.ok).toBe(true)
    if (!runsRes.ok) return
    expect(runsRes.runs.some(r => r.runId === capturedRunId)).toBe(true)

    const evRes = await reader.readEvents({ workflowId: 'hague', runId: capturedRunId })
    expect(evRes.ok).toBe(true)
    if (!evRes.ok) return
    const bundle = makeReplayBundle()
    const tl = projectRuntimeTimeline({
      events: evRes.events,
      eventProvenance: evRes.eventProvenance,
      bundle,
      workflowId: 'hague',
      runId: capturedRunId,
    })
    expect(tl.runStatus).toBe('success')
    expect(tl.steps.some(s => s.mappedNodeId === 'http:wipo-ehague:GET:/HagueEFilingWeb/protected/portfolioManager.xhtml')).toBe(true)
    expect(tl.steps.every(s => !('_rawAttrs' in s))).toBe(true)

    // Verify ZERO IDB mutations occurred during replay read (T08; ignore dynamic updatedAtMs default)
    const afterHealth = await store.getStorageHealth()
    expect({ ...afterHealth, updatedAtMs: 0 }).toEqual({ ...beforeHealth, updatedAtMs: 0 })

    // Verify sanitized sample shape in memory without mutating tracked docs artifacts
    const sanitizedSample = {
      schema: 'patmail.knowledge-ocean.replay-sample.v1',
      workflowId: tl.workflowId,
      runStatus: tl.runStatus,
      extensionVersion: tl.extensionVersion,
      buildId: tl.buildId,
      mappedCount: tl.mappedCount,
      unmappedCount: tl.unmappedCount,
      steps: tl.steps.map(s => ({
        eventType: s.eventType,
        phaseKind: s.phaseKind,
        outcomeStatus: s.outcomeStatus,
        mapping: s.mapping,
        mappedNodeId: s.mappedNodeId,
        mappingBasis: s.mappingBasis,
        unmappedReason: s.unmappedReason,
      })),
    }
    expect(sanitizedSample.workflowId).toBe('hague')
    expect(sanitizedSample.steps.length).toBeGreaterThan(0)
    expect(JSON.stringify(sanitizedSample)).not.toContain('SECRET')
  })

  it('T03 & T04: isolates cross-account same runId, keeps cross-terminal runs separate, paginates >200 with snapshotMaxSeq, and enforces A->B->A invalidation', async () => {
    const store = makeStore('ko-replay-auth-page')
    await store.setInstallationOrganization('org-a')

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
        attributes: { email: 'leak@example.com', body: 'SECRET_BODY' },
      })
    }
    // Same runId under Account B -> must NEVER leak to A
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
    // Visit-only event -> excluded from runs list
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

    let activeSubject = 'subj-a'
    const readerA = createOceanRuntimeReader({
      store,
      getOrganizationId: () => 'org-a',
      getIdentitySnapshot: () => ({
        version: 1,
        state: 'resolved',
        subjectRef: activeSubject,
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
    expect(runsRes.runs[0].eventCount).toBe(260)
    expect(runsRes.snapshotMaxSeq).toBeGreaterThan(0)

    const evRes = await readerA.loadRunEvents({
      workflowId: 'publicationIntake',
      runId: 'shared-run-1',
      snapshotMaxSeq: runsRes.snapshotMaxSeq,
    })
    expect(evRes.ok).toBe(true)
    if (!evRes.ok) return
    expect(evRes.events).toHaveLength(260)
    expect(evRes.pagesRead).toBe(3)
    expect(evRes.events.some(e => e.eventId === 'ev-b-0')).toBe(false)
    // Strict allowlist stripped disallowed attributes
    expect(evRes.events.every(e => !e.attributes?.email && !e.attributes?.body)).toBe(true)

    // New write after snapshotMaxSeq must NOT appear until refresh
    await store.appendEventsBatch([
      {
        eventId: 'ev-a-late-after-snap',
        eventType: 'step.completed',
        severity: 'info',
        source: 'extension',
        actor: { subjectRef: 'subj-a', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' },
        workflow: { workflowId: 'publicationIntake', runId: 'shared-run-1', attemptId: 'att-1' },
        trace: { traceId: 'trc-a', stepId: 'late-step' },
        outcome: { status: 'success' },
        occurredAt: '2026-12-31T07:00:00.000Z',
      },
    ])
    const evResStable = await readerA.loadRunEvents({
      workflowId: 'publicationIntake',
      runId: 'shared-run-1',
      snapshotMaxSeq: runsRes.snapshotMaxSeq,
    })
    expect(evResStable.ok && evResStable.events.length).toBe(260)

    // A -> B -> A mid-flight async switch must reject stale pre-switch response
    let resolveDeferred!: () => void
    const deferredStore = {
      isAvailable: true,
      listAuthorizedWorkflowRunsPage: () =>
        new Promise<{ runs: []; nextCursorSeq: number; done: boolean; truncated: boolean; scannedCount: number }>(resolve => {
          resolveDeferred = () => resolve({ runs: [], nextCursorSeq: 0, done: true, truncated: false, scannedCount: 0 })
        }),
      listAuthorizedRunEventsPage: async () => ({ events: [], nextAfterSequence: 0, done: true, truncated: false, scannedCount: 0 }),
    }
    const abaReader = createOceanRuntimeReader({
      store: deferredStore,
      getIdentitySnapshot: () => ({
        version: 1,
        state: 'resolved',
        subjectRef: activeSubject,
        bindingVersion: 1,
        sourceSystemId: 'easy',
        capturedAt: new Date().toISOString(),
        evidenceSource: 'none',
      }),
    })
    const pendingA = abaReader.listRunsPage({ workflowId: 'publicationIntake' })
    activeSubject = 'subj-b'
    abaReader.invalidateScope('switch-to-b')
    activeSubject = 'subj-a'
    abaReader.invalidateScope('switch-back-to-a')
    resolveDeferred()
    const abaRes = await pendingA
    expect(abaRes.ok).toBe(false)
    if (!abaRes.ok) expect(abaRes.reason === 'scope_changed' || abaRes.reason === 'aborted').toBe(true)

    // Missing collection_disabled / unauthenticated / conflict distinct states (T09)
    const disabledReader = createOceanRuntimeReader({
      store,
      isCollectionEnabled: () => false,
      getIdentitySnapshot: () => ({ version: 1, state: 'resolved', subjectRef: 'subj-a', capturedAt: new Date().toISOString(), evidenceSource: 'none' }),
    })
    const disRes = await disabledReader.listRuns({ workflowId: 'publicationIntake' })
    expect(disRes.ok).toBe(false)
    if (!disRes.ok) expect(disRes.accessState).toBe('collection_disabled')

    const conflictReader = createOceanRuntimeReader({
      store,
      getIdentitySnapshot: () => ({ version: 1, state: 'conflict', capturedAt: new Date().toISOString(), evidenceSource: 'none' }),
    })
    const confRes = await conflictReader.listRuns({ workflowId: 'publicationIntake' })
    expect(confRes.ok).toBe(false)
    if (!confRes.ok) expect(confRes.accessState).toBe('conflict')
  })

  it('T04 & T05: detects eventId conflicts, clock regressions, orphan spans, conflicting terminals, WAL intent/dispatched/received/verified, and retry recovery', () => {
    const bundle = makeReplayBundle()
    const events: TelemetryEventV1[] = [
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
      // Exact duplicate (dropped cleanly)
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
      // Same eventId with DIFFERENT payload (flagged in eventIdConflicts!)
      {
        schemaVersion: 1,
        eventId: 'ev-start',
        installationId: 'term-1',
        sequence: 1,
        occurredAt: '2026-12-31T06:00:00.000Z',
        eventType: 'workflow.failed',
        severity: 'error',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        outcome: { status: 'failed' },
      },
      // WAL intent persisted (NOT dispatched!)
      {
        schemaVersion: 1,
        eventId: 'ev-wal-intent',
        installationId: 'term-1',
        sequence: 2,
        occurredAt: '2026-12-31T06:00:01.000Z',
        eventType: 'wal.intent.persisted',
        severity: 'info',
        source: 'background',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        attributes: { assetNodeId: 'capability:cap-parse-pdf' },
        outcome: { status: 'waiting_for_confirmation', sideEffectState: 'not_sent' },
      },
      // Orphan span (parentSpanId does not exist) + clock regression (earlier than seq 2)
      {
        schemaVersion: 1,
        eventId: 'ev-wal-recv',
        installationId: 'term-1',
        sequence: 3,
        occurredAt: '2026-12-31T06:00:00.500Z',
        eventType: 'wal.receipt.received',
        severity: 'info',
        source: 'background',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        trace: { traceId: 't1', spanId: 'sp-orphan', parentSpanId: 'sp-missing-parent' },
        attributes: { assetNodeId: 'capability:cap-parse-pdf' },
        outcome: { status: 'running', certainty: 'unconfirmed', sideEffectState: 'sent' },
      },
      // Retry failure -> then verified success
      {
        schemaVersion: 1,
        eventId: 'ev-cap-fail',
        installationId: 'term-1',
        sequence: 4,
        occurredAt: '2026-12-31T06:00:12.000Z',
        eventType: 'step.failed',
        severity: 'error',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-1' },
        trace: { traceId: 't1', spanId: 'sp-a', capabilityId: 'cap-parse-pdf' },
        outcome: { status: 'failed', errorCategory: 'TIMEOUT', durationMs: 500 },
      },
      {
        schemaVersion: 1,
        eventId: 'ev-wal-verified',
        installationId: 'term-1',
        sequence: 5,
        occurredAt: '2026-12-31T06:00:13.000Z',
        eventType: 'wal.receipt.verified',
        severity: 'info',
        source: 'background',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'r1', attemptId: 'att-2' },
        attributes: { assetNodeId: 'capability:cap-parse-pdf' },
        outcome: { status: 'success', certainty: 'confirmed', sideEffectState: 'verified' },
      },
    ]

    const norm = normalizeRuntimeEvents({ events, workflowId: 'publicationIntake', runId: 'r1' })
    expect((norm.duplicateEventsDropped as number)).toBe(1)
    expect((norm.eventIdConflicts as unknown[]).length).toBe(1)
    expect((norm.clockAnomalies as unknown[]).length).toBe(1)

    const proj = projectRuntimeSteps(norm)
    expect((proj.orphanSpanCount as number)).toBe(1)
    expect((proj.gaps as unknown[]).length).toBe(1) // > 5s gap between 06:00:01 and 06:00:12

    const tl = projectRuntimeTimeline({ events, bundle, workflowId: 'publicationIntake', runId: 'r1' })
    expect(tl.missingTerminal).toBe(true)
    expect(tl.runStatus).toBe('incomplete')
    expect(tl.retryCount).toBe(1)

    // Verify wal.receipt.received is NOT marked verified/confirmed
    const recvIdx = tl.steps.findIndex(s => s.eventId === 'ev-wal-recv')
    expect(tl.steps[recvIdx].writeConfirmed).toBe(false)
    const recvFrame = getReplayFrameState(tl, recvIdx)
    expect(recvFrame.unknownNodeIds).toContain('capability:cap-parse-pdf')
    expect(recvFrame.recoveredNodeIds).not.toContain('capability:cap-parse-pdf')

    // Verify wal.intent.persisted is distinct from dispatched
    const intentStep = tl.steps.find(s => s.eventId === 'ev-wal-intent')!
    expect(intentStep.phaseKind).toBe('intent_persisted')

    // Verify after wal.receipt.verified, capability is recovered
    const verifiedIdx = tl.steps.findIndex(s => s.eventId === 'ev-wal-verified')
    expect(tl.steps[verifiedIdx].writeConfirmed).toBe(true)
    const endFrame = getReplayFrameState(tl, verifiedIdx)
    expect(endFrame.recoveredNodeIds).toContain('capability:cap-parse-pdf')
    expect(endFrame.failedNodeIds).not.toContain('capability:cap-parse-pdf')
  })

  it('T06 & T09: handles version_unknown degradation, PDF.js owner isolation, and default-OFF feature flag', () => {
    const bundle = makeReplayBundle()
    // Legacy event with NO version attempting to target non-workflow asset -> degrades to version_unknown
    const legacyEvents: TelemetryEventV1[] = [
      {
        schemaVersion: 1,
        eventId: 'ev-leg-1',
        installationId: 'term-1',
        sequence: 1,
        occurredAt: '2026-12-30T06:00:00.000Z',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        release: {},
        workflow: { workflowId: 'hague', runId: 'h-leg' },
        outcome: { status: 'started' },
      },
      {
        schemaVersion: 1,
        eventId: 'ev-leg-2',
        installationId: 'term-1',
        sequence: 2,
        occurredAt: '2026-12-30T06:00:01.000Z',
        eventType: 'step.completed',
        severity: 'info',
        source: 'extension',
        release: {},
        workflow: { workflowId: 'hague', runId: 'h-leg' },
        attributes: { assetNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs' },
        outcome: { status: 'success' },
      },
    ]
    const tl = projectRuntimeTimeline({ events: legacyEvents, bundle, workflowId: 'hague', runId: 'h-leg' })
    expect(tl.steps[1].mapping).toBe('version_unknown')
    expect(tl.steps[1].mappedNodeId).toBeNull()
    expect(tl.versionUnknownCount).toBe(1)

    // Default-OFF feature gate behavior (T09)
    const orig = globalThis.localStorage
    const mem = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => { mem.set(k, v) },
        removeItem: (k: string) => { mem.delete(k) },
      },
    })
    try {
      expect(isKnowledgeOceanRuntimeReplayEnabled()).toBe(false)
      setKnowledgeOceanRuntimeReplayEnabled(true)
      expect(mem.get(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLE_STORAGE_KEY)).toBe('1')
      expect(isKnowledgeOceanRuntimeReplayEnabled()).toBe(true)
      mem.set(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_DISABLE_STORAGE_KEY, '1')
      expect(isKnowledgeOceanRuntimeReplayEnabled()).toBe(false)
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: orig })
    }
  })

  it('T07 & T10: checkpoint seeking matches full scan identically, and comparator aligns by stepKey+attempt (never index)', () => {
    const bundle = makeReplayBundle()
    const baseEvents: TelemetryEventV1[] = []
    for (let i = 0; i < 180; i += 1) {
      baseEvents.push({
        schemaVersion: 1,
        eventId: `cp-${i}`,
        installationId: 'term-1',
        sequence: i + 1,
        occurredAt: new Date(Date.UTC(2026, 11, 31, 6, 0, 0) + i * 50).toISOString(),
        eventType: i === 0 ? 'workflow.started' : i === 179 ? 'workflow.completed' : i === 70 ? 'step.failed' : 'step.completed',
        severity: i === 70 ? 'error' : 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'run-cp', attemptId: i >= 75 ? 'att-2' : 'att-1' },
        trace: { traceId: 't-cp', capabilityId: i % 3 === 0 ? 'cap-parse-pdf' : undefined, stepId: `step-${i % 5}` },
        outcome: { status: i === 70 ? 'failed' : i === 0 ? 'started' : 'success', durationMs: 20 },
      })
    }
    const tl = projectRuntimeTimeline({ events: baseEvents, bundle, workflowId: 'publicationIntake', runId: 'run-cp' })
    const tlNoCkpt = { ...tl, _checkpoints: [] }
    for (const idx of [0, 31, 63, 64, 70, 127, 128, 179, 5, 140, 64]) {
      expect(getReplayFrameState(tl, idx)).toEqual(getReplayFrameState(tlNoCkpt, idx))
    }

    // Comparator aligns by stepKey + attemptOrdinal (NOT array index)
    const otherTl = projectRuntimeTimeline({
      events: [
        {
          schemaVersion: 1,
          eventId: 'o-1',
          installationId: 'term-1',
          sequence: 1,
          occurredAt: '2026-12-30T06:00:00.000Z',
          eventType: 'workflow.started',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.14.2' },
          workflow: { workflowId: 'publicationIntake', runId: 'run-other', attemptId: 'att-x' },
          outcome: { status: 'started' },
        },
        {
          schemaVersion: 1,
          eventId: 'o-2',
          installationId: 'term-1',
          sequence: 2,
          occurredAt: '2026-12-30T06:00:02.000Z',
          eventType: 'step.completed',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.14.2' },
          workflow: { workflowId: 'publicationIntake', runId: 'run-other', attemptId: 'att-x' },
          trace: { traceId: 't-o', stepId: 'only-in-other-step' },
          outcome: { status: 'success', durationMs: 30 },
        },
      ],
      bundle,
      workflowId: 'publicationIntake',
      runId: 'run-other',
    })
    const cmp = compareRuntimeTimelines(tl, otherTl)
    expect(cmp.comparable).toBe(true)
    expect(cmp.onlyInOther.some(s => s.stepKey === 'only-in-other-step')).toBe(true)
    expect(cmp.commonSteps.length).toBeGreaterThanOrEqual(1)
    expect(cmp.firstDifference).not.toBeNull()
    expect(cmp.causationDisclaimer).toContain('不据两次样本推断版本回归')
  })

  it('T11: handles 10,000 synthetic events with O(1) checkpoint seeks P95 <= 100ms', () => {
    const bundle = makeReplayBundle()
    const big: TelemetryEventV1[] = new Array<TelemetryEventV1>(10_000)
    const baseMs = Date.UTC(2026, 11, 31, 6, 0, 0)
    for (let i = 0; i < 10_000; i += 1) {
      big[i] = {
        schemaVersion: 1,
        eventId: `b-${i}`,
        installationId: 'term-1',
        sequence: i + 1,
        occurredAt: new Date(baseMs + i * 5).toISOString(),
        eventType: i === 0 ? 'workflow.started' : i === 9999 ? 'workflow.completed' : 'step.completed',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.14.3' },
        workflow: { workflowId: 'publicationIntake', runId: 'run-10k', attemptId: 'att-1' },
        trace: { traceId: 't-10k', stepId: `s-${i % 20}` },
        outcome: { status: i === 0 ? 'started' : 'success', durationMs: 5 },
      }
    }
    const tl = projectRuntimeTimeline({ events: big, bundle, workflowId: 'publicationIntake', runId: 'run-10k' })
    expect(tl.eventCount).toBe(10_000)

    const seekTimes: number[] = []
    for (let i = 0; i < 200; i += 1) {
      const idx = (i * 97) % 10_000
      const t0 = performance.now()
      const f = getReplayFrameState(tl, idx)
      seekTimes.push(performance.now() - t0)
      expect(f.stepIndex).toBe(idx)
    }
    expect(nearestRank(seekTimes, 0.95)).toBeLessThanOrEqual(100)
  })

  it('CR regressions: IDB reverse-cursor pageSize=2 boundary keeps all 3 runs, chronological firstDifference, and buildId mismatch', async () => {
    // 1. Reverse-cursor boundary across 3 distinct runs with pageSize=2
    const store = makeStore('ko-replay-cr-cursor-boundary')
    await store.setInstallationOrganization('org-a')
    await store.appendEventsBatch([
      {
        eventId: 'cur-r1',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        actor: { subjectRef: 'subj-a', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' },
        workflow: { workflowId: 'publicationIntake', runId: 'run-1', attemptId: 'att-1' },
        outcome: { status: 'started' },
        occurredAt: '2026-12-31T06:00:01.000Z',
      },
      {
        eventId: 'cur-r2',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        actor: { subjectRef: 'subj-a', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' },
        workflow: { workflowId: 'publicationIntake', runId: 'run-2', attemptId: 'att-1' },
        outcome: { status: 'started' },
        occurredAt: '2026-12-31T06:00:02.000Z',
      },
      {
        eventId: 'cur-r3',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        actor: { subjectRef: 'subj-a', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' },
        workflow: { workflowId: 'publicationIntake', runId: 'run-3', attemptId: 'att-1' },
        outcome: { status: 'started' },
        occurredAt: '2026-12-31T06:00:03.000Z',
      },
    ])
    const authScope = { organizationId: 'org-a', subjectRef: 'subj-a', bindingVersion: 1, sourceSystemId: 'easy' }
    const page1 = await store.listAuthorizedWorkflowRunsPage({ workflowId: 'publicationIntake', authScope, pageSize: 2 })
    expect(page1.runs.map(r => r.runId)).toEqual(['run-3', 'run-2'])
    expect(page1.done).toBe(false)
    const page2 = await store.listAuthorizedWorkflowRunsPage({
      workflowId: 'publicationIntake',
      authScope,
      pageSize: 2,
      cursorSeq: page1.nextCursorSeq,
      snapshotMaxSeq: page1.snapshotMaxSeq,
    })
    expect(page2.runs.map(r => r.runId)).toEqual(['run-1'])
    expect(page2.done).toBe(true)

    // 2. Chronological firstDifference (zeta occurs BEFORE alpha, so zeta must win over alphabetical order)
    const bundle = makeReplayBundle()
    const baseTl = projectRuntimeTimeline({
      events: [
        {
          schemaVersion: 1,
          eventId: 'd-b-1',
          installationId: 'term-1',
          sequence: 1,
          occurredAt: '2026-12-31T06:00:01.000Z',
          eventType: 'step.completed',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.14.3' },
          workflow: { workflowId: 'publicationIntake', runId: 'r-diff-a', attemptId: 'att-1' },
          trace: { traceId: 't-d', stepId: 'zeta-early' },
          outcome: { status: 'success' },
        },
        {
          schemaVersion: 1,
          eventId: 'd-b-2',
          installationId: 'term-1',
          sequence: 2,
          occurredAt: '2026-12-31T06:00:02.000Z',
          eventType: 'step.failed',
          severity: 'error',
          source: 'extension',
          release: { extensionVersion: '2.14.3' },
          workflow: { workflowId: 'publicationIntake', runId: 'r-diff-a', attemptId: 'att-1' },
          trace: { traceId: 't-d', stepId: 'alpha-late' },
          outcome: { status: 'failed' },
        },
      ],
      bundle,
      workflowId: 'publicationIntake',
      runId: 'r-diff-a',
    })
    const otherTl = projectRuntimeTimeline({
      events: [
        {
          schemaVersion: 1,
          eventId: 'd-o-1',
          installationId: 'term-1',
          sequence: 1,
          occurredAt: '2026-12-31T06:00:01.000Z',
          eventType: 'step.completed',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.14.3' },
          workflow: { workflowId: 'publicationIntake', runId: 'r-diff-b', attemptId: 'att-1' },
          trace: { traceId: 't-d2', stepId: 'alpha-late' },
          outcome: { status: 'success' },
        },
      ],
      bundle,
      workflowId: 'publicationIntake',
      runId: 'r-diff-b',
    })
    const cmp = compareRuntimeTimelines(baseTl, otherTl)
    expect(cmp.firstDifference?.stepKey).toBe('zeta-early')
    expect(cmp.firstDifference?.kind).toBe('only_in_base')

    // 3. buildId mismatch degrades to version_unknown with build_version_mismatch
    const mismatchBundle = {
      ...bundle,
      manifest: { ...bundle.manifest, buildId: 'bundle-build-200' },
    } as OceanLayoutBundle
    const mismatchTl = projectRuntimeTimeline({
      events: [
        {
          schemaVersion: 1,
          eventId: 'mm-1',
          installationId: 'term-1',
          sequence: 1,
          occurredAt: '2026-12-31T06:00:01.000Z',
          eventType: 'step.completed',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.14.3', buildId: 'event-build-100' },
          workflow: { workflowId: 'publicationIntake', runId: 'r-mm', attemptId: 'att-1' },
          attributes: { assetNodeId: 'capability:cap-parse-pdf' },
          outcome: { status: 'success' },
        },
      ],
      bundle: mismatchBundle,
      workflowId: 'publicationIntake',
      runId: 'r-mm',
    })
    expect(mismatchTl.steps[0].mapping).toBe('version_unknown')
    expect(mismatchTl.steps[0].unmappedReason).toBe('build_version_mismatch')
  })
})

describe('Phase 14.3 independent CR regressions (A-J)', () => {
  const workflowId = 'publicationIntake'
  const authScope = { subjectRef: 'qa-user', organizationId: 'qa-org', bindingVersion: 1, sourceSystemId: 'easy' }
  const actor = { subjectRef: 'qa-user', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' as const }
  const makeEv = (i: number, runId = 'a', eventType: TelemetryEventInput['eventType'] = 'step.completed', wf = workflowId): TelemetryEventInput => ({
    eventId: `cr-${i}`,
    source: 'extension',
    severity: 'info',
    actor,
    workflow: { workflowId: wf, runId, attemptId: 'try1' },
    eventType,
    outcome: { status: eventType === 'workflow.started' ? 'started' : 'success' },
    trace: { traceId: 'cr', stepId: `s${i}` },
    occurredAt: new Date(Date.UTC(2026, 11, 31) + i * 50).toISOString(),
  })

  async function makeFixture(rows: TelemetryEventInput[], dbName: string) {
    const idb = new IDBFactory()
    const store = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName,
      getOrganizationId: () => authScope.organizationId,
      release: { extensionVersion: '2.14.3' },
    })
    await store.setInstallationOrganization(authScope.organizationId)
    await store.appendEventsBatch(rows)
    const reader = createOceanRuntimeReader({
      store,
      getOrganizationId: () => authScope.organizationId,
      getIdentitySnapshot: () => ({
        version: 1,
        state: 'resolved',
        subjectRef: 'qa-user',
        bindingVersion: 1,
        sourceSystemId: 'easy',
        capturedAt: '2026-12-31T00:00:00Z',
        evidenceSource: 'none',
      }),
    })
    return { idb, store, reader }
  }

  for (const n of [249, 250, 251, 500]) {
    it(`A: default page size 250 reads all ${n} events cleanly`, async () => {
      const rows = Array.from({ length: n }, (_, i) =>
        makeEv(i, 'a', i === 0 ? 'workflow.started' : i === n - 1 ? 'workflow.completed' : 'step.completed'),
      )
      const { store, reader } = await makeFixture(rows, `ko-cr-a-${n}`)
      const runs = await reader.listRuns({ workflowId })
      expect(runs.ok).toBe(true)
      if (!runs.ok) return
      expect(runs.runs[0].eventCount).toBe(n)
      const out = await reader.readEvents({
        workflowId,
        runId: 'a',
        installationId: runs.runs[0].installationId,
        snapshotMaxSeq: runs.snapshotMaxSeq,
      })
      expect(out.ok).toBe(true)
      if (out.ok) {
        expect(out.events).toHaveLength(n)
        expect(out.truncated).toBe(false)
      }
      // Calling with afterSequence === snapshotMaxSeq must return empty done=true instead of throwing IDBKeyRange error
      const beyond = await store.listAuthorizedRunEventsPage({
        workflowId,
        runId: 'a',
        authScope,
        afterSequence: runs.snapshotMaxSeq,
        snapshotMaxSeq: runs.snapshotMaxSeq,
      })
      expect(beyond.events).toEqual([])
      expect(beyond.done).toBe(true)
    })
  }

  it('B: forward maxScanRecords=100 boundary preserves row 101 match', async () => {
    const rows = Array.from({ length: 102 }, (_, i) => makeEv(i, i === 100 ? 'a' : 'b'))
    const { store } = await makeFixture(rows, 'ko-cr-b')
    const p1 = await store.listAuthorizedRunEventsPage({ workflowId, runId: 'a', authScope, maxScanRecords: 100 })
    const p2 = await store.listAuthorizedRunEventsPage({
      workflowId,
      runId: 'a',
      authScope,
      maxScanRecords: 100,
      afterSequence: p1.nextAfterSequence,
      snapshotMaxSeq: p1.snapshotMaxSeq,
    })
    expect([...p1.events, ...p2.events].map(x => x.eventId)).toEqual(['cr-100'])
  })

  it('C: reverse maxScanRecords=100 boundary preserves seq 2 match', async () => {
    const rows = Array.from({ length: 102 }, (_, i) => makeEv(i, 'a', 'workflow.completed', i === 1 ? workflowId : 'hague'))
    const { store } = await makeFixture(rows, 'ko-cr-c')
    const p1 = await store.listAuthorizedWorkflowRunsPage({ workflowId, authScope, maxScanRecords: 100 })
    const p2 = await store.listAuthorizedWorkflowRunsPage({
      workflowId,
      authScope,
      maxScanRecords: 100,
      cursorSeq: p1.nextCursorSeq,
      snapshotMaxSeq: p1.snapshotMaxSeq,
    })
    expect([...p1.runs, ...p2.runs].map(x => x.runId)).toEqual(['a'])
  })

  it('D: interleaved run appears exactly once across default run-list pages (stateful & fresh store)', async () => {
    const rows = [
      makeEv(0, 'a', 'workflow.started'),
      ...Array.from({ length: 20 }, (_, i) => makeEv(i + 1, `r${i}`, 'workflow.completed')),
      makeEv(21, 'a', 'workflow.completed'),
    ]
    const { idb, reader } = await makeFixture(rows, 'ko-cr-d')
    const p1 = await reader.listRuns({ workflowId })
    expect(p1.ok).toBe(true)
    if (!p1.ok) return
    const p2 = await reader.listRuns({ workflowId, cursorSeq: p1.nextCursorSeq, snapshotMaxSeq: p1.snapshotMaxSeq })
    expect(p2.ok).toBe(true)
    if (!p2.ok) return
    const all = [...p1.runs, ...p2.runs]
    expect(all).toHaveLength(21)
    expect(new Set(all.map(r => r.runId)).size).toBe(21)
    expect(all.find(x => x.runId === 'a')?.eventCount).toBe(2)
    expect(all.find(x => x.runId === 'a')?.status).toBe('success')

    // Fresh store without warm seen-above cache must also avoid duplicating run 'a'
    const freshStore = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName: 'ko-cr-d',
      getOrganizationId: () => authScope.organizationId,
      release: { extensionVersion: '2.14.3' },
    })
    const freshP2 = await freshStore.listAuthorizedWorkflowRunsPage({
      workflowId,
      authScope,
      cursorSeq: p1.nextCursorSeq,
      snapshotMaxSeq: p1.snapshotMaxSeq,
    })
    expect(freshP2.runs.some(r => r.runId === 'a')).toBe(false)
  })

  it('E: pre-aborted AbortSignal never returns cached runs or events', async () => {
    const { reader } = await makeFixture([makeEv(0)], 'ko-cr-e')
    expect((await reader.listRuns({ workflowId })).ok).toBe(true)
    expect((await reader.readEvents({ workflowId, runId: 'a' })).ok).toBe(true)
    const ac = new AbortController()
    ac.abort()
    const runsRes = await reader.listRuns({ workflowId }, ac.signal)
    expect(runsRes.ok).toBe(false)
    expect(runsRes.runs).toEqual([])
    const evRes = await reader.readEvents({ workflowId, runId: 'a' }, ac.signal)
    expect(evRes.ok).toBe(false)
    expect(evRes.events).toEqual([])
  })

  it('F: measurementVersion v2 never silently falls back to v1 metric node', () => {
    const metricId = 'publication_notice'
    const metricNodeId = 'metric:publicationIntake:publication_notice@v1'
    const owner = `workflow:${workflowId}`
    const syntheticBundle = {
      manifest: { buildId: 'demo' },
      projection: {
        visibleNodes: [
          { id: owner, kind: 'workflow' },
          { id: metricNodeId, kind: 'metric', metricId, measurementVersion: 1 },
        ],
        displayLinks: [{ source: owner, target: metricNodeId, relation: 'measurement', workflowIds: [owner] }],
      },
    } as unknown as OceanLayoutBundle
    const run = (ver: number) =>
      projectRuntimeTimeline({
        workflowId,
        runId: 'a',
        bundle: syntheticBundle,
        events: [
          {
            schemaVersion: 1,
            eventId: `m-${ver}`,
            installationId: 'i',
            sequence: 1,
            occurredAt: '2026-12-31T00:00:00Z',
            eventType: 'business.item.verified',
            severity: 'info',
            source: 'extension',
            release: { extensionVersion: '2.14.3' },
            workflow: { workflowId, runId: 'a', attemptId: 'try1' },
            outcome: { status: 'success' },
            attributes: { metricId, measurementVersion: ver },
          },
        ],
      }).steps[0]
    expect(run(1).mappedNodeId).toBe(metricNodeId)
    expect(run(2).mappedNodeId).toBeNull()
    expect(run(2).unmappedReason).toBe('measurement_version_mismatch')
  })

  it('G & I: incomplete and missing-start runs without explicit duration never fabricate 0ms delta', () => {
    const mk = (events: TelemetryEventInput[]) =>
      projectRuntimeTimeline({
        workflowId,
        runId: 'a',
        bundle: null,
        events: events.map((e, i) => ({
          schemaVersion: 1,
          installationId: 'i',
          sequence: i + 1,
          release: { extensionVersion: '2.14.3' },
          ...e,
        })) as TelemetryEventV1[],
      })
    const complete = mk([makeEv(0, 'a', 'workflow.started'), makeEv(4, 'a', 'workflow.completed')])
    const incomplete = mk([makeEv(0, 'a', 'workflow.started'), makeEv(1)])
    const terminalOnly = mk([makeEv(4, 'a', 'workflow.completed')])
    const terminalWithDur = mk([
      { ...makeEv(4, 'a', 'workflow.completed'), outcome: { status: 'success', durationMs: 120 } },
    ])
    expect(incomplete.totalDurationMs).toBeNull()
    expect(compareRuntimeTimelines(incomplete, complete).durationMs.deltaMs).toBeNull()
    expect(terminalOnly.missingStart).toBe(true)
    expect(terminalOnly.totalDurationMs).toBeNull()
    expect(compareRuntimeTimelines(terminalOnly, complete).durationMs.deltaMs).toBeNull()
    expect(terminalWithDur.totalDurationMs).toBe(120)
  })

  it('H: built business bundle metric node rejects mismatched measurementVersion', () => {
    const root = resolve(import.meta.dirname, '../../../dist/assets/knowledge-ocean/business')
    if (!existsSync(join(root, 'current.json'))) return
    const readJson = (p: string): unknown => JSON.parse(readFileSync(join(root, p), 'utf8'))
    const ptr = readJson('current.json') as { generationDir: string }
    const dir = ptr.generationDir
    const real = {
      manifest: readJson(join(dir, 'layout-manifest.json')),
      projection: readJson(join(dir, 'projection.json')),
      layout: readJson(join(dir, 'layout.json')),
    } as OceanLayoutBundle
    const actual = real.projection.visibleNodes.find(n => n.kind === 'metric' && n.workflowId === workflowId)
    expect(actual).toBeTruthy()
    if (!actual || typeof actual.measurementVersion !== 'number' || !actual.metricId) return
    const run = (ver: number) =>
      projectRuntimeTimeline({
        workflowId,
        runId: 'a',
        bundle: real,
        events: [
          {
            schemaVersion: 1,
            eventId: `mh-${ver}`,
            installationId: 'i',
            sequence: 1,
            occurredAt: '2026-12-31T00:00:00Z',
            eventType: 'business.item.verified',
            severity: 'info',
            source: 'extension',
            release: { extensionVersion: '2.14.3' },
            workflow: { workflowId, runId: 'a', attemptId: 'try1' },
            outcome: { status: 'success' },
            attributes: { metricId: actual.metricId!, measurementVersion: ver },
          },
        ],
      }).steps[0].mappedNodeId
    expect(run(actual.measurementVersion)).toBe(actual.id)
    expect(run(actual.measurementVersion + 1)).toBeNull()
  })

  for (const [kind, expected] of [
    ['cancelled', 'cancelled'],
    ['interrupted', 'interrupted'],
    ['blocked', 'blocked'],
    ['partially_completed', 'partial_success'],
  ] as const) {
    it(`J: workflow.${kind} without outcome never resolves to success`, async () => {
      const eventType = `workflow.${kind}` as TelemetryEventInput['eventType']
      const evStart = makeEv(0, 'a', 'workflow.started')
      const evEnd: TelemetryEventInput = { ...makeEv(5, 'a', eventType), outcome: undefined }
      const tl = projectRuntimeTimeline({
        workflowId,
        runId: 'a',
        bundle: null,
        events: [
          { schemaVersion: 1, installationId: 'i', sequence: 1, release: { extensionVersion: '2.14.3' }, ...evStart },
          { schemaVersion: 1, installationId: 'i', sequence: 2, release: { extensionVersion: '2.14.3' }, ...evEnd },
        ] as TelemetryEventV1[],
      })
      expect(tl.runStatus).toBe(expected)
      expect(tl.runStatus).not.toBe('success')

      const { store } = await makeFixture([evStart, evEnd], `ko-cr-j-${kind}`)
      const runs = await store.listAuthorizedWorkflowRunsPage({ workflowId, authScope })
      expect(runs.runs[0].status).toBe(expected)
      expect(runs.runs[0].status).not.toBe('success')

      // Blank outcome.status string must also fall back to terminal event default status
      const evBlankEnd: TelemetryEventInput = {
        ...makeEv(6, 'b', eventType),
        outcome: { status: '' as unknown as NonNullable<TelemetryEventInput['outcome']>['status'] },
      }
      const blankTl = projectRuntimeTimeline({
        workflowId,
        runId: 'b',
        bundle: null,
        events: [
          { schemaVersion: 1, installationId: 'i', sequence: 1, release: { extensionVersion: '2.14.3' }, ...makeEv(0, 'b', 'workflow.started') },
          { schemaVersion: 1, installationId: 'i', sequence: 2, release: { extensionVersion: '2.14.3' }, ...evBlankEnd },
        ] as TelemetryEventV1[],
      })
      expect(blankTl.runStatus).toBe(expected)
      expect(blankTl.runStatus).not.toBe('success')

      const { store: blankStore } = await makeFixture([makeEv(0, 'b', 'workflow.started'), evBlankEnd], `ko-cr-j-blank-${kind}`)
      const blankRuns = await blankStore.listAuthorizedWorkflowRunsPage({ workflowId, authScope })
      expect(blankRuns.runs[0].status).toBe(expected)
      expect(blankRuns.runs[0].status).not.toBe('success')
    })
  }
})

describe('Phase 14.4-0 sparse replay pagination & cursor guards (R01-R02)', () => {
  const workflowId = 'publicationIntake'
  const authScope = { subjectRef: 'qa-user', organizationId: 'qa-org', bindingVersion: 1, sourceSystemId: 'easy' }
  const actor = { subjectRef: 'qa-user', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' as const }
  const makeEv = (i: number, runId = 'old', eventType: TelemetryEventInput['eventType'] = 'step.completed', wf = workflowId): TelemetryEventInput => ({
    eventId: `sp-${wf}-${i}`,
    source: 'extension',
    severity: 'info',
    actor,
    workflow: { workflowId: wf, runId, attemptId: 'try1' },
    eventType,
    outcome: { status: eventType === 'workflow.started' ? 'started' : 'success' },
    trace: { traceId: 'sp', stepId: `s${i}` },
    occurredAt: new Date(Date.UTC(2026, 11, 31) + i * 50).toISOString(),
  })

  async function makeSparseFixture(noiseCount: number, dbName: string, includeTarget = true) {
    const rows: TelemetryEventInput[] = []
    if (includeTarget) {
      rows.push(makeEv(0, 'old', 'workflow.started', workflowId))
      rows.push(makeEv(1, 'old', 'workflow.completed', workflowId))
    }
    for (let i = 0; i < noiseCount; i += 1) {
      rows.push(makeEv(i + 2, 'other', 'step.completed', 'hague'))
    }
    const store = new TelemetryOutboxStore({
      indexedDB: new IDBFactory(),
      dbName,
      getOrganizationId: () => authScope.organizationId,
      release: { extensionVersion: '2.14.3' },
    })
    await store.setInstallationOrganization(authScope.organizationId)
    await store.appendEventsBatch(rows)
    const reader = createOceanRuntimeReader({
      store,
      getOrganizationId: () => authScope.organizationId,
      getIdentitySnapshot: () => ({
        version: 1,
        state: 'resolved',
        subjectRef: 'qa-user',
        bindingVersion: 1,
        sourceSystemId: 'easy',
        capturedAt: '2026-12-31T00:00:00Z',
        evidenceSource: 'none',
      }),
    })
    return { store, reader }
  }

  it('R01: finds older run across 0, 1, 4999, 5000, 5001 noise events via bounded auto-continue', async () => {
    const { store, reader } = await makeSparseFixture(0, 'ko-sp-incremental')
    let currentNoise = 0
    for (const noise of [0, 1, 4999, 5000, 5001]) {
      if (noise > currentNoise) {
        const delta: TelemetryEventInput[] = []
        for (let i = currentNoise; i < noise; i += 1) {
          delta.push(makeEv(i + 2, 'other', 'step.completed', 'hague'))
        }
        await store.appendEventsBatch(delta)
        currentNoise = noise
      }
      reader.invalidateScope('next-boundary')
      const batch = await fetchSparseReplayRunsBatch({
        maxAutoContinuePages: 2,
        yieldFrame: async () => {},
        fetchPage: ({ cursorSeq, snapshotMaxSeq }) =>
          reader.listRunsPage({ workflowId, cursorSeq, snapshotMaxSeq, pageSize: 20 }),
      })
      expect(batch.status).toBe('ok')
      if (batch.status !== 'ok') return
      expect(batch.runs.map(r => r.runId)).toEqual(['old'])
      expect(batch.pagesFetched).toBe(noise < 5000 ? 1 : 2)
    }
  }, 240_000)

  it('R01: stops after 2 extra empty pages (3 pages total), then manual continue finds target', async () => {
    const { store } = await makeSparseFixture(450, 'ko-sp-multi-empty')
    const fetchPage = ({ cursorSeq, snapshotMaxSeq }: { cursorSeq?: number; snapshotMaxSeq?: number }) =>
      store
        .listAuthorizedWorkflowRunsPage({ workflowId, authScope, cursorSeq, snapshotMaxSeq, maxScanRecords: 100 })
        .then(r => ({ ok: true as const, ...r }))

    const first = await fetchSparseReplayRunsBatch({ maxAutoContinuePages: 2, yieldFrame: async () => {}, fetchPage })
    expect(first.status).toBe('ok')
    if (first.status !== 'ok') return
    expect(first.runs).toEqual([])
    expect(first.done).toBe(false)
    expect(first.pagesFetched).toBe(3)

    const second = await fetchSparseReplayRunsBatch({
      initialCursorSeq: first.nextCursorSeq,
      initialSnapshotMaxSeq: first.snapshotMaxSeq,
      maxAutoContinuePages: 2,
      yieldFrame: async () => {},
      fetchPage,
    })
    expect(second.status).toBe('ok')
    if (second.status !== 'ok') return
    expect(second.runs.map(r => r.runId)).toEqual(['old'])
    expect(second.done).toBe(true)
  })

  it('R02: detects stalled/invalid cursor and aborts cleanly on scope change', async () => {
    expect(validateReverseCursorProgress({ done: false, nextCursorSeq: 0, previousCursorSeq: 10, snapshotMaxSeq: 100 })).toEqual({
      ok: false,
      reason: 'invalid_cursor',
    })
    expect(validateReverseCursorProgress({ done: false, nextCursorSeq: 10, previousCursorSeq: 10, snapshotMaxSeq: 100 })).toEqual({
      ok: false,
      reason: 'stalled_cursor',
    })
    expect(validateReverseCursorProgress({ done: false, nextCursorSeq: 105, previousCursorSeq: 110, snapshotMaxSeq: 100 })).toEqual({
      ok: false,
      reason: 'cursor_out_of_snapshot',
    })

    const stalled = await fetchSparseReplayRunsBatch({
      initialCursorSeq: 50,
      initialSnapshotMaxSeq: 100,
      yieldFrame: async () => {},
      fetchPage: async () => ({
        ok: true,
        runs: [],
        nextCursorSeq: 50,
        snapshotMaxSeq: 100,
        done: false,
        truncated: true,
        scannedCount: 10,
      }),
    })
    expect(stalled.status).toBe('cursor_error')

    // Abort mid-continuation
    let aborted = false
    const cancelled = await fetchSparseReplayRunsBatch({
      shouldAbort: () => aborted,
      yieldFrame: async () => {
        aborted = true
      },
      fetchPage: async () => ({
        ok: true,
        runs: [],
        nextCursorSeq: 40,
        snapshotMaxSeq: 100,
        done: false,
        truncated: true,
        scannedCount: 10,
      }),
    })
    expect(cancelled.status).toBe('aborted')

    // All-empty unauthorized-only completes with done=true and runs=[]
    const { store } = await makeSparseFixture(5, 'ko-sp-unauth', false)
    const emptyRes = await fetchSparseReplayRunsBatch({
      yieldFrame: async () => {},
      fetchPage: ({ cursorSeq, snapshotMaxSeq }) =>
        store
          .listAuthorizedWorkflowRunsPage({ workflowId, authScope, cursorSeq, snapshotMaxSeq })
          .then(r => ({ ok: true as const, ...r })),
    })
    expect(emptyRes.status).toBe('ok')
    if (emptyRes.status === 'ok') {
      expect(emptyRes.runs).toEqual([])
      expect(emptyRes.done).toBe(true)
    }

    // New write during continuation must NOT leak past frozen snapshotMaxSeq
    const { store: snapStore } = await makeSparseFixture(120, 'ko-sp-snap')
    const p1 = await snapStore.listAuthorizedWorkflowRunsPage({ workflowId, authScope, maxScanRecords: 100 })
    expect(p1.runs).toEqual([])
    expect(p1.done).toBe(false)
    await snapStore.appendEventsBatch([makeEv(999, 'brand-new-after-snap', 'workflow.completed', workflowId)])
    const p2 = await fetchSparseReplayRunsBatch({
      initialCursorSeq: p1.nextCursorSeq,
      initialSnapshotMaxSeq: p1.snapshotMaxSeq,
      yieldFrame: async () => {},
      fetchPage: ({ cursorSeq, snapshotMaxSeq }) =>
        snapStore
          .listAuthorizedWorkflowRunsPage({ workflowId, authScope, cursorSeq, snapshotMaxSeq, maxScanRecords: 100 })
          .then(r => ({ ok: true as const, ...r })),
    })
    expect(p2.status).toBe('ok')
    if (p2.status === 'ok') {
      expect(p2.runs.map(r => r.runId)).toEqual(['old'])
    }
  })
})
