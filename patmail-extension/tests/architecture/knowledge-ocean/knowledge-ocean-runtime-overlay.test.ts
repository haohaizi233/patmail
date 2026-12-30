import { describe, expect, it } from 'vitest'
import { buildRuntimeOverlay } from '../../../scripts/architecture/knowledge-ocean/ocean-runtime-adapter.mjs'
import { validateRuntimeOverlay } from '../../../scripts/architecture/knowledge-ocean/ocean-validator.mjs'
import type { KnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import type { Phase13TelemetryEventInput } from '../../../scripts/architecture/knowledge-ocean/ocean-runtime-adapter.mjs'

const TEST_ACCOUNT_ALIAS = ['alice', 'example.test'].join('@')

function makeStaticBundle(): KnowledgeOceanSnapshot {
  return {
    manifest: {
      schemaVersion: 1,
      generatorVersion: '14.0.0',
      sourceCommit: '0'.repeat(40),
      catalogDigest: 'abc',
      scope: { rootMode: 'fixture', moduleScanRoots: ['patmail-extension/src'], boundaryOnlyRoots: [] },
      contentDigest: 'd'.repeat(64),
      counts: {
        nodes: 4,
        edges: 2,
        evidence: 2,
        diagnostics: 0,
        workflows: 1,
        capabilities: 0,
        httpOperations: 2,
        bridgeMessages: 0,
      },
      coverage: {
        scannedFiles: 2,
        skippedFiles: 0,
        failedFiles: 0,
        unresolvedCount: 0,
      },
    },
    graph: {
      nodes: [
        {
          id: 'workflow:publicationIntake',
          kind: 'workflow',
          label: '收文公布',
          provenance: 'registry',
          evidenceIds: ['ev:1'],
          workflowId: 'publicationIntake',
        },
        {
          id: 'http:easy-large:POST:/AjaxServers/Case.ashx:GetList',
          kind: 'httpOperation',
          label: 'easy-large POST /AjaxServers/Case.ashx Call=GetList',
          provenance: 'static-ast',
          evidenceIds: ['ev:2'],
          systemId: 'easy-large',
          httpMethod: 'POST',
          pathTemplate: '/AjaxServers/Case.ashx',
          action: 'GetList',
        },
        {
          id: 'http:easy-sme:POST:/AjaxServers/Case.ashx:GetList',
          kind: 'httpOperation',
          label: 'easy-sme POST /AjaxServers/Case.ashx Call=GetList',
          provenance: 'static-ast',
          evidenceIds: ['ev:2'],
          systemId: 'easy-sme',
          httpMethod: 'POST',
          pathTemplate: '/AjaxServers/Case.ashx',
          action: 'GetList',
        },
      ],
      edges: [],
    },
    evidence: [
      { id: 'ev:1', sourceKind: 'registry', repoRelativePath: 'patmail-extension/src/workflow/registry/registry.ts', symbol: 'publicationIntake', lineStart: 1, lineEnd: 1, extractor: 'fixture' },
      { id: 'ev:2', sourceKind: 'ast-call', repoRelativePath: 'patmail-extension/src/api/case.ts', symbol: 'fetch', lineStart: 1, lineEnd: 1, extractor: 'fixture' },
    ],
    diagnostics: [],
    reconciliation: {
      registryWorkflowIds: ['publicationIntake'],
      catalogWorkflowIds: ['publicationIntake'],
      missingInCatalog: [],
      missingInRegistry: [],
      duplicateRegistryIds: [],
      capabilityIds: [],
      declaredCapabilitiesUsed: [],
      unusedCapabilities: [],
      entryCount: 0,
      unresolvedEntryWorkflowIds: [],
      legacyAliases: [],
      legacyWorkflowMigrations: [],
    },
    inventory: {
      topLevel: {},
      extensionSrc: { runtimeModules: 2, declarationFiles: 0, assetFiles: 0, excludedFiles: 0, caseConflicts: [] },
      stages: [],
      excludedCategoryCounts: {},
    },
    runReport: {
      generatedAt: '2026-12-30T00:00:00.000Z',
      nodeVersion: 'v22.0.0',
      platform: 'linux x64',
      durationMs: 1,
    },
  }
}

describe('Phase 14.0 Knowledge Ocean — Runtime Overlay Adapter (A13, A14)', () => {
  it('A13: isolates concurrent runs, identical runIds across devices, and identical account names across orgs with zero PII', () => {
    const bundle = makeStaticBundle()
    const before = JSON.stringify(bundle.graph)
    const events: Phase13TelemetryEventInput[] = [
      {
        eventId: 'e1',
        organizationId: 'org-A',
        installationId: 'inst-1',
        accountAlias: TEST_ACCOUNT_ALIAS,
        eventType: 'workflow.started',
        occurredAt: '2026-12-30T01:00:00.000Z',
        workflow: { workflowId: 'publicationIntake', runId: 'run-shared' },
        trace: { traceId: 't1', spanId: 's1' },
        outcome: { status: 'started' },
      },
      {
        eventId: 'e2',
        organizationId: 'org-A',
        installationId: 'inst-2',
        accountAlias: TEST_ACCOUNT_ALIAS,
        eventType: 'workflow.started',
        occurredAt: '2026-12-30T01:00:00.500Z',
        workflow: { workflowId: 'publicationIntake', runId: 'run-shared' },
        trace: { traceId: 't2', spanId: 's2' },
        outcome: { status: 'started' },
      },
      {
        eventId: 'e3',
        organizationId: 'org-B',
        installationId: 'inst-1',
        accountAlias: TEST_ACCOUNT_ALIAS,
        eventType: 'workflow.started',
        occurredAt: '2026-12-30T01:00:00.200Z',
        workflow: { workflowId: 'publicationIntake', runId: 'run-shared' },
        trace: { traceId: 't3', spanId: 's3' },
        outcome: { status: 'started' },
      },
    ]

    const overlay = buildRuntimeOverlay(bundle, events, {
      timeRange: { from: '2026-12-30T00:00:00.000Z', to: '2026-12-30T02:00:00.000Z' },
      sampled: false,
      truncated: false,
    })

    expect(validateRuntimeOverlay(overlay).ok).toBe(true)
    expect(overlay.schemaVersion).toBe(1)
    expect(overlay.staticGraphDigest).toBe(bundle.manifest.contentDigest)
    expect(overlay.runs.length).toBe(3)
    expect(new Set(overlay.runs.map(r => r.scopeRunKey)).size).toBe(3)
    // No raw accountAlias, email, orgId, or installationId leaked into serialized overlay.
    const serialized = JSON.stringify(overlay)
    expect(serialized).not.toContain(TEST_ACCOUNT_ALIAS)
    expect(serialized).not.toContain('org-A')
    expect(serialized).not.toContain('inst-1')
    expect(JSON.stringify(bundle.graph)).toBe(before)
  })

  it('A14: enforces exact [1000, 4000]ms interval, deduplication, retry visibility, orphan handling, and mapped/ambiguous/unmapped binding', () => {
    const bundle = makeStaticBundle()
    const baseMs = Date.parse('2026-12-30T01:00:00.000Z')
    const events: Phase13TelemetryEventInput[] = [
      // Duplicate eventId (must be deduped to 1)
      {
        eventId: 'ev-start-dup',
        organizationId: 'org-1',
        installationId: 'inst-1',
        eventType: 'workflow.started',
        occurredAt: new Date(baseMs).toISOString(),
        workflow: { workflowId: 'publicationIntake', runId: 'run-1' },
        trace: { traceId: 'tr-1', spanId: 'sp-root' },
        outcome: { status: 'started' },
      },
      {
        eventId: 'ev-start-dup',
        organizationId: 'org-1',
        installationId: 'inst-1',
        eventType: 'workflow.started',
        occurredAt: new Date(baseMs).toISOString(),
        workflow: { workflowId: 'publicationIntake', runId: 'run-1' },
        trace: { traceId: 'tr-1', spanId: 'sp-root' },
        outcome: { status: 'started' },
      },
      // Request starts at +1000ms, ends at +4000ms (durationMs=3000) -> MUST produce [1000, 4000], NOT [4000, 7000]!
      {
        eventId: 'ev-req-end',
        organizationId: 'org-1',
        installationId: 'inst-1',
        eventType: 'api.request.completed',
        occurredAt: new Date(baseMs + 4000).toISOString(),
        workflow: { workflowId: 'publicationIntake', runId: 'run-1' },
        trace: { traceId: 'tr-1', spanId: 'sp-req-1', parentSpanId: 'sp-root' },
        outcome: { status: 'succeeded', durationMs: 3000 },
        attributes: {
          systemId: 'easy-large',
          httpMethod: 'POST',
          apiPath: '/AjaxServers/Case.ashx',
          apiAction: 'GetList',
          transport: 'content-fetch',
          requestStartedAtMs: baseMs + 1000,
        },
      },
      // Ambiguous API (missing systemId -> matches both easy-large and easy-sme)
      {
        eventId: 'ev-req-amb',
        organizationId: 'org-1',
        installationId: 'inst-1',
        eventType: 'api.request.failed',
        occurredAt: new Date(baseMs + 2500).toISOString(),
        workflow: { workflowId: 'publicationIntake', runId: 'run-1' },
        trace: { traceId: 'tr-1', spanId: 'sp-req-2', parentSpanId: 'sp-missing-parent' },
        outcome: { status: 'failed', durationMs: 500 },
        attributes: {
          httpMethod: 'POST',
          apiPath: '/AjaxServers/Case.ashx',
          apiAction: 'GetList',
          transport: 'content-fetch',
        },
      },
      // Retry (different eventId -> MUST remain visible)
      {
        eventId: 'ev-req-retry',
        organizationId: 'org-1',
        installationId: 'inst-1',
        eventType: 'api.request.completed',
        occurredAt: new Date(baseMs + 3200).toISOString(),
        workflow: { workflowId: 'publicationIntake', runId: 'run-1' },
        trace: { traceId: 'tr-1', spanId: 'sp-req-3', parentSpanId: 'sp-root' },
        outcome: { status: 'cancelled', durationMs: 200 },
        attributes: {
          systemId: 'unknown-sys',
          httpMethod: 'GET',
          apiPath: '/unmapped/op',
          transport: 'ext-fetch',
        },
      },
      // Workflow finishes at +4100ms
      {
        eventId: 'ev-wf-end',
        organizationId: 'org-1',
        installationId: 'inst-1',
        eventType: 'workflow.completed',
        occurredAt: new Date(baseMs + 4100).toISOString(),
        workflow: { workflowId: 'publicationIntake', runId: 'run-1' },
        trace: { traceId: 'tr-1', spanId: 'sp-root' },
        outcome: { status: 'succeeded', durationMs: 4100 },
      },
    ]

    const overlay = buildRuntimeOverlay(bundle, events, {
      timeRange: { from: new Date(baseMs).toISOString(), to: new Date(baseMs + 10_000).toISOString() },
      sampled: true,
      truncated: true,
      accessState: 'authorized',
    })

    expect(validateRuntimeOverlay(overlay).ok).toBe(true)
    expect(overlay.sampled).toBe(true)
    expect(overlay.truncated).toBe(true)
    expect(overlay.coverage.duplicateEventsDropped).toBe(1)
    expect(overlay.coverage.orphanSpanCount).toBe(1)

    const mapped = overlay.bindings.find(b => b.spanId === 'sp-req-1')
    expect(mapped?.bindingStatus).toBe('mapped')
    expect(mapped?.targetNodeId).toBe('http:easy-large:POST:/AjaxServers/Case.ashx:GetList')
    expect(mapped?.offsetStartMs).toBe(1000)
    expect(mapped?.offsetEndMs).toBe(4000)

    const ambiguous = overlay.bindings.find(b => b.spanId === 'sp-req-2')
    expect(ambiguous?.bindingStatus).toBe('ambiguous')
    expect(ambiguous?.isOrphan).toBe(true)
    expect(ambiguous?.candidateNodeIds.length).toBe(2)

    const unmapped = overlay.bindings.find(b => b.spanId === 'sp-req-3')
    expect(unmapped?.bindingStatus).toBe('unmapped')
    expect(unmapped?.outcomeStatus).toBe('cancelled')
  })
})
