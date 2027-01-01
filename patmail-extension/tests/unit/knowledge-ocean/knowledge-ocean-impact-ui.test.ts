import { describe, expect, it, vi } from 'vitest'
import {
  KNOWLEDGE_OCEAN_CHANGE_SUMMARY_DISABLE_STORAGE_KEY,
  KNOWLEDGE_OCEAN_IMPACT_DISABLE_STORAGE_KEY,
  KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED,
  isKnowledgeOceanChangeSummaryEnabled,
  isKnowledgeOceanImpactAnalysisEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import {
  createOceanDomainView,
  deriveHighlight,
  type OceanLayoutBundle,
} from '../../../src/knowledge-ocean/ocean-domain-view.mjs'
import { canonicalJson, sha256HexBrowser } from '../../../src/knowledge-ocean/ocean-canonical.mjs'
import { createOceanImpactSummaryLoader } from '../../../src/knowledge-ocean/ocean-impact-summary-loader'
import {
  deriveAssetImpactDetail,
  formatDesensitizedRegressionSummaryText,
  formatPriorityLabelZh,
  formatReasonLabelZh,
  searchOceanAssetsRanked,
  validateImpactSummaryPayload,
  verifyImpactSummaryDigestAsync,
  type OceanImpactSummaryPayload,
} from '../../../src/knowledge-ocean/ocean-impact-view.mjs'

function makeMinimalBundle(): OceanLayoutBundle {
  return {
    manifest: {
      schemaVersion: 2,
      algorithmVersion: '14.2.0-layered-ocean-v2',
      sourceCommit: 'a53b8db8',
      sourceDigest: '5'.repeat(64),
      contentId: 'v2-000000000000000000000001',
      view: 'engineering',
      seed: 'test',
      mode: 'canonical',
      requestedMode: 'canonical',
      fallbackApplied: false,
      fallbackReason: null,
      previousLayoutDigest: null,
      projectionDigest: '1'.repeat(64),
      configDigest: '2'.repeat(64),
      geometryDigest: '3'.repeat(64),
      layoutDigest: '4'.repeat(64),
      coordinateFrame: {
        handedness: 'right',
        upAxis: 'y',
        forwardAxis: '-z',
        precisionDecimals: 3,
        oceanSurfaceY: 0,
      },
      counts: {},
      relaxationIterations: 0,
    },
    projection: {
      schemaVersion: 2,
      algorithmVersion: '14.2.0-layered-ocean-v2',
      sourceCommit: 'a53b8db8',
      sourceDigest: '5'.repeat(64),
      projectionDigest: '1'.repeat(64),
      config: { view: 'engineering', maxHighlightLinks: 60 },
      categories: ['docs', 'infra'],
      visibleNodes: [
        { id: 'workflow:alpha', kind: 'workflow', label: 'Alpha流程', categoryId: 'docs' },
        { id: 'workflow:beta', kind: 'workflow', label: 'Beta流程', categoryId: 'docs' },
        { id: 'module:src/a/pdf-reader.ts', kind: 'module', label: 'PDF阅读器', categoryId: 'docs' },
        { id: 'module:src/b/pdf-reader.ts', kind: 'module', label: 'PDF阅读器', categoryId: 'docs' },
        { id: 'external:pdfjs-dist/legacy/build/pdf.mjs', kind: 'externalPackage', label: 'pdfjs-dist', categoryId: 'docs' },
        { id: 'module:src/telemetry/persistence/indexed-db.ts', kind: 'module', label: 'indexed-db.ts', categoryId: 'infra' },
      ],
      displayLinks: [
        {
          id: 'lnk:alpha-pdf',
          source: 'workflow:alpha',
          target: 'external:pdfjs-dist/legacy/build/pdf.mjs',
          relation: 'dependency',
          resolution: 'confirmed',
          workflowIds: ['workflow:alpha'],
          ownerIndex: {
            'workflow:alpha': { grade: 'confirmed', rootPathGrade: 'confirmed', segmentGrade: 'confirmed', proofRef: 'p1', alternativeCount: 1 },
          },
          proofs: [{ id: 'p1', resolution: 'confirmed', sourceEdgeIds: ['e1'], evidenceIds: ['ev1'], workflowId: 'workflow:alpha', hiddenNodeCount: 1 }],
          alternativesTruncated: false,
        },
        {
          id: 'lnk:beta-pdf',
          source: 'workflow:beta',
          target: 'external:pdfjs-dist/legacy/build/pdf.mjs',
          relation: 'dependency',
          resolution: 'conditional',
          workflowIds: ['workflow:beta'],
          ownerIndex: {
            'workflow:beta': { grade: 'conditional', rootPathGrade: 'conditional', segmentGrade: 'conditional', proofRef: 'p2', alternativeCount: 1 },
          },
          proofs: [{ id: 'p2', resolution: 'conditional', sourceEdgeIds: ['e2'], evidenceIds: ['ev2'], workflowId: 'workflow:beta', hiddenNodeCount: 0 }],
          alternativesTruncated: false,
        },
      ],
      unverifiedLinks: [
        {
          id: 'lnk:unv',
          source: 'module:src/a/pdf-reader.ts',
          target: 'external:pdfjs-dist/legacy/build/pdf.mjs',
          relation: 'dependency',
          resolution: 'candidate',
          workflowIds: [],
          ownerIndex: {},
          proofs: [],
          alternativesTruncated: false,
        },
      ],
      membershipLinks: [],
      unboundCapabilities: [],
      legacyMigrations: [],
      workflowSummaries: [
        {
          workflowId: 'workflow:alpha',
          title: 'Alpha流程',
          categoryId: 'docs',
          visibleTargetCount: 1,
          validPathTargets: 1,
          metricCount: 0,
          conditionalPathCount: 0,
          depthReached: false,
          visitLimitTruncated: false,
          fullGraphExplored: true,
        },
        {
          workflowId: 'workflow:beta',
          title: 'Beta流程',
          categoryId: 'docs',
          visibleTargetCount: 1,
          validPathTargets: 1,
          metricCount: 0,
          conditionalPathCount: 1,
          depthReached: false,
          visitLimitTruncated: false,
          fullGraphExplored: true,
        },
      ],
      assetIndex: {
        'external:pdfjs-dist/legacy/build/pdf.mjs': {
          id: 'external:pdfjs-dist/legacy/build/pdf.mjs',
          kind: 'externalPackage',
          forwardWorkflowIds: ['workflow:alpha', 'workflow:beta'],
          reverseWorkflowIds: ['workflow:alpha', 'workflow:beta'],
          outOfBudgetWorkflowIds: [],
          directReferenceCount: 2,
          reverseTruncated: false,
          scopeCertainty: 'known-scope-only',
          isSharedWithinKnownScope: true,
          isInfrastructureHub: false,
          unbound: false,
        },
        'module:src/telemetry/persistence/indexed-db.ts': {
          id: 'module:src/telemetry/persistence/indexed-db.ts',
          kind: 'module',
          forwardWorkflowIds: [],
          reverseWorkflowIds: ['workflow:alpha'],
          outOfBudgetWorkflowIds: [],
          directReferenceCount: 1,
          reverseTruncated: false,
          scopeCertainty: 'known-scope-only',
          isSharedWithinKnownScope: true,
          isInfrastructureHub: true,
          unbound: false,
        },
      },
      outOfBudgetPaths: {},
      budgetStatus: {},
      proofStore: {
        p1: { id: 'p1', workflowId: 'workflow:alpha', resolution: 'confirmed', sourceEdgeIds: ['e1'], evidenceIds: ['ev1'], hiddenNodeCount: 1 },
        p2: { id: 'p2', workflowId: 'workflow:beta', resolution: 'conditional', sourceEdgeIds: ['e2'], evidenceIds: ['ev2'], hiddenNodeCount: 0 },
      },
      evidenceRefs: {
        ev1: { id: 'ev1', sourceKind: 'source-file', repoRelativePath: 'patmail-extension/src/alpha.ts', symbol: 'readPdf', lineStart: 10, lineEnd: 12 },
        ev2: { id: 'ev2', sourceKind: 'source-file', repoRelativePath: 'patmail-extension/src/beta.ts', symbol: 'parsePdf', lineStart: 20, lineEnd: 25 },
      },
      diagnostics: [],
      stats: {},
    },
    layout: {
      schemaVersion: 2,
      algorithmVersion: '14.2.0-layered-ocean-v2',
      cameraPilot: {
        position: [0, 10, 20],
        lookAt: [0, 0, 0],
        fovDeg: 45,
        near: 0.1,
        far: 200,
        oceanSurfaceY: 0,
        sceneTransform: { translate: [0, 0, 0], scale: 1 },
      },
      clusters: [],
      anchors: [],
      placements: [],
      qualityMetrics: {},
    },
  }
}

async function makeSignedSummary(overrides: Partial<OceanImpactSummaryPayload> = {}): Promise<OceanImpactSummaryPayload> {
  const core = {
    schemaVersion: 2 as const,
    analysisVersion: '14.4.1-impact-r1',
    view: 'engineering' as const,
    contentId: 'v2-000000000000000000000001',
    projectionDigest: '1'.repeat(64),
    sourceDigest: '5'.repeat(64),
    reportDigest: 'a'.repeat(64),
    baseCommit: 'd87e8d75',
    headCommit: 'a53b8db8',
    fileAnalysisMode: 'git',
    fileAnalysisNotice: null,
    totalChangedFiles: 2,
    graphDiffSummary: null,
    seedAccounting: null,
    excludedChangesCount: 0,
    excludedChanges: [],
    removedEdges: [
      {
        seedId: 'seed:edge_removed:e-old',
        edgeId: 'e-old',
        fromId: 'workflow:alpha',
        toId: 'external:pdfjs-dist/legacy/build/pdf.mjs',
        baseWorkflowIds: ['workflow:alpha'],
      },
    ],
    byWorkflow: [
      {
        workflowId: 'workflow:alpha',
        label: 'Alpha流程',
        priority: 'P1_callsite_change',
        reasonCount: 1,
        totalReasonCount: 1,
        truncatedReasonCount: 0,
        reasons: [
          {
            seedId: 'seed:edge_removed:e-old',
            kind: 'edge_removed',
            granularity: 'semantic_edge',
            side: 'base_only',
            nodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs',
            edgeId: 'e-old',
            baseGrade: 'confirmed',
            headGrade: null,
          },
        ],
        testStatus: '待补用例',
      },
    ],
    gaps: [],
    coverageStatus: 'complete' as const,
    disclaimer: '静态可达范围不代表实际运行',
    ...overrides,
  }
  const { summaryDigest: _drop, ...withoutDigest } = core as OceanImpactSummaryPayload
  const summaryDigest = await sha256HexBrowser(canonicalJson(withoutDigest))
  return { ...withoutDigest, summaryDigest }
}

describe('Phase 14.4-B impact view, search ranking, pair isolation & summary loader', () => {
  it('keeps replay OFF by default and exposes independent static rollback switches', () => {
    const store = new Map<string, string>()
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)) },
        removeItem: (k: string) => { store.delete(k) },
      },
    })
    try {
      expect(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED).toBe(false)
      expect(isKnowledgeOceanImpactAnalysisEnabled()).toBe(true)
      expect(isKnowledgeOceanChangeSummaryEnabled()).toBe(true)

      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_IMPACT_DISABLE_STORAGE_KEY, '1')
      expect(isKnowledgeOceanImpactAnalysisEnabled()).toBe(false)
      expect(isKnowledgeOceanChangeSummaryEnabled()).toBe(true)

      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_CHANGE_SUMMARY_DISABLE_STORAGE_KEY, '1')
      expect(isKnowledgeOceanChangeSummaryEnabled()).toBe(false)
    } finally {
      if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage)
      else delete (globalThis as Record<string, unknown>).localStorage
    }
  })

  it('ranks asset search deterministically and disambiguates duplicate names', () => {
    const view = createOceanDomainView(makeMinimalBundle())
    const pdfRows = searchOceanAssetsRanked(view, { query: 'pdfjs' })
    expect(pdfRows[0]?.id).toBe('external:pdfjs-dist/legacy/build/pdf.mjs')
    expect(pdfRows[0]?.reverseWorkflowCount).toBe(2)

    const dupRows = searchOceanAssetsRanked(view, { query: 'PDF阅读器' })
    expect(dupRows).toHaveLength(2)
    expect(dupRows[0]?.sourceHint).not.toBe('')
    expect(dupRows[0]?.disambiguatedLabel).not.toBe(dupRows[1]?.disambiguatedLabel)

    const sharedRows = searchOceanAssetsRanked(view, { sharedOnly: true })
    expect(sharedRows.map(r => r.id)).toEqual(['external:pdfjs-dist/legacy/build/pdf.mjs'])

    const condRows = searchOceanAssetsRanked(view, { credibilityFilter: 'conditional' })
    expect(condRows.map(r => r.id)).toEqual(['external:pdfjs-dist/legacy/build/pdf.mjs'])
  })

  it('isolates held workflow path over locked asset and restores all paths on release (U01)', () => {
    const bundle = makeMinimalBundle()
    const locked = deriveHighlight(bundle.projection, {
      lockedNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs',
    })
    expect(locked.mode).toBe('locked')
    expect(locked.pairedWorkflowId).toBeNull()
    expect(locked.activeLinkIds).toEqual(['lnk:alpha-pdf', 'lnk:beta-pdf'])

    const held = deriveHighlight(bundle.projection, {
      lockedNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs',
      heldWorkflowId: 'workflow:alpha',
    })
    expect(held.mode).toBe('held')
    expect(held.focusId).toBe('external:pdfjs-dist/legacy/build/pdf.mjs')
    expect(held.direction).toBe('reverse')
    expect(held.pairedWorkflowId).toBe('workflow:alpha')
    expect(held.activeLinkIds).toEqual(['lnk:alpha-pdf'])
    expect(held.activeNodeIds).toEqual(['external:pdfjs-dist/legacy/build/pdf.mjs', 'workflow:alpha'])

    // Release restores all referencing workflows cleanly
    const released = deriveHighlight(bundle.projection, {
      lockedNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs',
      heldWorkflowId: null,
    })
    expect(released.activeLinkIds).toEqual(['lnk:alpha-pdf', 'lnk:beta-pdf'])
  })

  it('derives 3-tab asset detail with removed-path separation and internal infra warning', async () => {
    const view = createOceanDomainView(makeMinimalBundle())
    const summary = await makeSignedSummary()

    const pdfDetail = deriveAssetImpactDetail(view, 'external:pdfjs-dist/legacy/build/pdf.mjs', {
      impactSummary: summary,
    })!
    expect(pdfDetail.impactScope.credibleWorkflowCount).toBe(2)
    expect(pdfDetail.impactScope.conditionalWorkflowCount).toBe(1)
    expect(pdfDetail.impactScope.unverifiedLinkCount).toBe(1)
    expect(pdfDetail.impactScope.removedPaths).toHaveLength(1)
    expect(pdfDetail.pathEvidence).toHaveLength(2)
    expect(pdfDetail.reuseReference.isInternalInfrastructure).toBe(false)
    expect(formatDesensitizedRegressionSummaryText(summary)).toContain('Alpha流程')

    const dbDetail = deriveAssetImpactDetail(view, 'module:src/telemetry/persistence/indexed-db.ts')!
    expect(dbDetail.reuseReference.isInternalInfrastructure).toBe(true)
    expect(dbDetail.reuseReference.internalInfraWarning).toContain('不建议业务工作流直接耦合复用')
  })

  it('rejects tampered summary digest, wrong view, absolute paths, and stale responses (I09, U03)', async () => {
    const valid = await makeSignedSummary()
    expect(validateImpactSummaryPayload(valid, { view: 'engineering', contentId: valid.contentId, projectionDigest: valid.projectionDigest }).ok).toBe(true)
    expect((await verifyImpactSummaryDigestAsync(valid)).ok).toBe(true)

    const tampered = { ...valid, totalChangedFiles: 999 }
    expect((await verifyImpactSummaryDigestAsync(tampered)).ok).toBe(false)
    expect(validateImpactSummaryPayload(valid, { view: 'business' }).ok).toBe(false)

    const absLeak = await makeSignedSummary({ disclaimer: 'C:\\Users\\secret\\file.ts' })
    expect(validateImpactSummaryPayload(absLeak).errors.some(e => e.code === 'ABSOLUTE_PATH_LEAK')).toBe(true)

    const fetch404 = vi.fn(async () => new Response('missing', { status: 404 }))
    const loader404 = createOceanImpactSummaryLoader({
      fetchImpl: fetch404 as unknown as typeof fetch,
      baseUrlResolver: () => './assets/knowledge-ocean/engineering',
    })
    const res404 = await loader404.loadImpactSummary(
      'engineering',
      { contentId: valid.contentId, generationDir: `gens/${valid.contentId}`, projectionDigest: valid.projectionDigest },
      valid.sourceDigest,
    )
    expect(res404.status).toBe('not_provided')
    expect(res404.summary).toBeNull()

    const badLoader = createOceanImpactSummaryLoader({
      fetchImpl: vi.fn(async () => new Response(JSON.stringify(tampered), { status: 200 })) as unknown as typeof fetch,
      baseUrlResolver: () => './assets/knowledge-ocean/engineering',
    })
    const resBad = await badLoader.loadImpactSummary(
      'engineering',
      { contentId: valid.contentId, generationDir: `gens/${valid.contentId}`, projectionDigest: valid.projectionDigest },
      valid.sourceDigest,
    )
    expect(resBad.status).toBe('invalid')
    expect(resBad.summary).toBeNull()

    // Non-local URL rejected before fetch
    const extFetch = vi.fn()
    const extLoader = createOceanImpactSummaryLoader({
      fetchImpl: extFetch as unknown as typeof fetch,
      baseUrlResolver: () => 'https://evil.example/ocean',
    })
    const resExt = await extLoader.loadImpactSummary(
      'engineering',
      { contentId: valid.contentId, generationDir: `gens/${valid.contentId}`, projectionDigest: valid.projectionDigest },
      valid.sourceDigest,
    )
    expect(resExt.status).toBe('invalid')
    expect(resExt.errorCode).toBe('EXTERNAL_URL_REJECTED')
    expect(extFetch).not.toHaveBeenCalled()
  })

  it('R3: enforces schemaVersion=2, exact headCommit mismatch, unknown fields, depth limit, and UTF-8 byte boundary', async () => {
    const valid = await makeSignedSummary()

    // Legacy v1 rejected with clear message
    const legacy = { ...valid, schemaVersion: 1 }
    const legacyRes = validateImpactSummaryPayload(legacy)
    expect(legacyRes.ok).toBe(false)
    expect(legacyRes.errors.some(e => e.code === 'SUMMARY_SCHEMA_UNSUPPORTED' && e.message.includes('schemaVersion=1'))).toBe(true)

    // Unknown field rejected
    const unknownRes = validateImpactSummaryPayload({ ...valid, extraEvil: true })
    expect(unknownRes.ok).toBe(false)
    expect(unknownRes.errors.some(e => e.code === 'SUMMARY_UNKNOWN_FIELD')).toBe(true)

    // Excessive nesting depth rejected
    let deep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 12; i += 1) deep = { child: deep }
    const deepRes = validateImpactSummaryPayload({ ...valid, graphDiffSummary: deep })
    expect(deepRes.ok).toBe(false)
    expect(deepRes.errors.some(e => e.code === 'SUMMARY_DEPTH_EXCEEDED')).toBe(true)

    // Exact headCommit mismatch returns status='mismatch'
    const mismatchLoader = createOceanImpactSummaryLoader({
      fetchImpl: vi.fn(async () => new Response(JSON.stringify(valid), { status: 200 })) as unknown as typeof fetch,
      baseUrlResolver: () => './assets/knowledge-ocean/engineering',
    })
    const resMismatch = await mismatchLoader.loadImpactSummary(
      'engineering',
      { contentId: valid.contentId, generationDir: `gens/${valid.contentId}`, projectionDigest: valid.projectionDigest },
      valid.sourceDigest,
      { expectedHeadCommit: 'a53b8db8deadbeef' },
    )
    expect(resMismatch.status).toBe('mismatch')
    expect(resMismatch.errorCode).toBe('SUMMARY_HEAD_COMMIT_MISMATCH')

    // UTF-8 byte length boundary: Chinese char = 3 bytes, emoji = 4 bytes
    const exactJson = JSON.stringify(valid)
    const exactBytes = new TextEncoder().encode(exactJson).byteLength
    const utf8Over = await makeSignedSummary({ disclaimer: '中'.repeat(20) + '🚀'.repeat(5) })
    const overJson = JSON.stringify(utf8Over)
    const overUtf16Len = overJson.length
    const overUtf8Bytes = new TextEncoder().encode(overJson).byteLength
    expect(overUtf8Bytes).toBeGreaterThan(overUtf16Len)

    const passLoader = createOceanImpactSummaryLoader({
      fetchImpl: vi.fn(async () => new Response(exactJson, { status: 200 })) as unknown as typeof fetch,
      baseUrlResolver: () => './assets/knowledge-ocean/engineering',
      maxBytes: exactBytes,
    })
    const passRes = await passLoader.loadImpactSummary(
      'engineering',
      { contentId: valid.contentId, generationDir: `gens/${valid.contentId}`, projectionDigest: valid.projectionDigest },
      valid.sourceDigest,
      { expectedHeadCommit: valid.headCommit ?? undefined },
    )
    expect(passRes.status).toBe('ok')

    const rejectUtf8Loader = createOceanImpactSummaryLoader({
      fetchImpl: vi.fn(async () => new Response(overJson, { status: 200 })) as unknown as typeof fetch,
      baseUrlResolver: () => './assets/knowledge-ocean/engineering',
      maxBytes: overUtf16Len, // UTF-16 length would fit, UTF-8 byte length overflows!
    })
    const rejectRes = await rejectUtf8Loader.loadImpactSummary(
      'engineering',
      { contentId: utf8Over.contentId, generationDir: `gens/${utf8Over.contentId}`, projectionDigest: utf8Over.projectionDigest },
      utf8Over.sourceDigest,
    )
    expect(rejectRes.status).toBe('invalid')
    expect(rejectRes.errorCode).toBe('SUMMARY_SIZE_EXCEEDED')
  })

  it('R4: formats Chinese priority/reason labels, 13+ reason truncation notice, and empty-result warning', async () => {
    expect(formatPriorityLabelZh('P1_callsite_change')).toBe('高 · 调用关系有变')
    expect(formatPriorityLabelZh('P3_file_level')).toBe('低 · 文件实现有改动')
    expect(
      formatReasonLabelZh({
        seedId: 's1',
        kind: 'edge_removed',
        granularity: 'semantic_edge',
        side: 'base_only',
        baseGrade: 'conditional',
        headGrade: null,
      }),
    ).toContain('仅条件分支')

    const reasons = Array.from({ length: 12 }, (_, i) => ({
      seedId: `seed:file_module_modified:patmail-extension/src/f${i}.ts`,
      kind: 'file_module_modified',
      granularity: 'file_module',
      side: 'both',
      filePath: `patmail-extension/src/f${i}.ts`,
      baseGrade: 'confirmed',
      headGrade: 'confirmed',
    }))
    const truncSummary = await makeSignedSummary({
      coverageStatus: 'partial',
      gaps: ['存在动态导入缺口'],
      byWorkflow: [
        {
          workflowId: 'workflow:alpha',
          label: 'Alpha流程',
          priority: 'P3_file_level',
          reasonCount: 15,
          totalReasonCount: 15,
          truncatedReasonCount: 3,
          reasons,
          testStatus: '待补用例',
        },
      ],
    })
    const text = formatDesensitizedRegressionSummaryText(truncSummary)
    expect(text).toContain('低 · 文件实现有改动')
    expect(text).toContain('已显示 12 / 15 条原因')
    expect(text).toContain('覆盖有限，仍需人工核对')
    expect(text).toContain('存在动态导入缺口')

    const emptySummary = await makeSignedSummary({ byWorkflow: [] })
    const emptyText = formatDesensitizedRegressionSummaryText(emptySummary)
    expect(emptyText).toContain('当前范围未发现可证实的工作流')
    expect(emptyText).toContain('不代表无需回归')
    expect(formatDesensitizedRegressionSummaryText(null)).toBe('')
  })
})
