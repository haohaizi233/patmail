import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildKnowledgeOceanSnapshot, writeKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import type { KnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import { validateKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-validator.mjs'
import { createOceanSelectors } from '../../../scripts/architecture/knowledge-ocean/ocean-selectors.mjs'

const extRoot = resolve(import.meta.dirname, '../../..')
const repoRoot = resolve(extRoot, '..')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Phase 14.0 Knowledge Ocean — Real Repository Verification (A01, A02, A05, A06, A17)', () => {
  let cachedSnap: KnowledgeOceanSnapshot

  beforeAll(async () => {
    cachedSnap = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot })
  }, 120_000)

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('A01 & A17: produces byte-identical core outputs across two offline scans and preserves unrelated files', async () => {
    const out1 = makeTempDir('ocean-real-1-')
    const out2 = makeTempDir('ocean-real-2-')
    const sentinelFile = join(out1, 'keep-me-user-file.txt')
    writeFileSync(sentinelFile, 'user-content-preserved', 'utf8')

    const snap1 = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot })
    const snap2 = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot })
    writeKnowledgeOceanSnapshot(snap1, out1)
    writeKnowledgeOceanSnapshot(snap2, out2)

    expect(validateKnowledgeOceanSnapshot(snap1).ok).toBe(true)
    for (const file of ['manifest.json', 'graph.json', 'evidence.json', 'diagnostics.json']) {
      const a = readFileSync(join(out1, file), 'utf8')
      const b = readFileSync(join(out2, file), 'utf8')
      expect(a).toBe(b)
    }
    expect(readFileSync(sentinelFile, 'utf8')).toBe('user-content-preserved')
    expect(snap2.manifest.coverage.scannedFiles).toBe(snap1.manifest.coverage.scannedFiles)
  }, 120_000)

  it('A02: reconciles workflow registry, measurement catalog, capabilities, and entries dynamically', () => {
    const snap = cachedSnap
    const r = snap.reconciliation
    expect(r.duplicateRegistryIds).toEqual([])
    expect(r.missingInCatalog).toEqual([])
    expect(r.missingInRegistry).toEqual([])
    const workflowNodes = snap.graph.nodes.filter(n => n.kind === 'workflow')
    expect(workflowNodes.length).toBe(r.registryWorkflowIds.length)
    expect(r.capabilityIds.length).toBeGreaterThan(0)
    // Dynamic template extraction must bind every single default workflow with 0 unresolved entries.
    expect(snap.diagnostics.filter(d => d.code === 'UNRESOLVED_WORKFLOW_ENTRY')).toEqual([])
  })

  it('A05: models qihu360Workspace as 1 workflow, 2 lazy child pages, 3 distinct metrics, and bridge handledBy path', () => {
    const snap = cachedSnap
    const selectors = createOceanSelectors(snap.graph, snap.evidence)
    const wf = selectors.getNode('workflow:qihu360Workspace')
    expect(wf).toBeDefined()

    const metricEdges = snap.graph.edges.filter(
      e => e.from === 'workflow:qihu360Workspace' && e.kind === 'measuredBy',
    )
    expect(metricEdges.length).toBe(3)

    const eng = selectors.getWorkflowFocus('qihu360Workspace', { view: 'engineering', depth: 5 })
    expect(eng.nodeIds.some(id => id.endsWith('Qihu360WorkspacePage.vue'))).toBe(true)
    expect(eng.nodeIds.some(id => id.endsWith('Qihu360ProposalWorkflowPage.vue'))).toBe(true)
    expect(eng.nodeIds.some(id => id.endsWith('Qihu360TransferWorkflowPage.vue'))).toBe(true)

    const reachableBridges = eng.nodeIds.filter(id => id.startsWith('bridge:'))
    expect(reachableBridges.length).toBeGreaterThan(0)
    const hasHandledByBg = reachableBridges.some(bId =>
      snap.graph.edges.some(
        e => e.from === bId && e.kind === 'handledBy' && e.to.startsWith('module:src/background/'),
      ),
    )
    const hasBoundaryCross = reachableBridges.some(bId =>
      snap.graph.edges.some(
        e => e.from === bId && e.kind === 'crossesBoundary' && e.to === 'boundary:service-worker',
      ),
    )
    expect(hasHandledByBg).toBe(true)
    expect(hasBoundaryCross).toBe(true)
  })

  it('A06: traces publicationIntake and lawArticleRemarks to one shared pdfjs-dist subpath with evidence and candidate bridge check', () => {
    const snap = cachedSnap
    const selectors = createOceanSelectors(snap.graph, snap.evidence)

    const pubFocus = selectors.getWorkflowFocus('publicationIntake', { view: 'engineering', depth: 6 })
    const lawFocus = selectors.getWorkflowFocus('lawArticleRemarks', { view: 'engineering', depth: 6 })
    expect(pubFocus.nodeIds.some(id => id.includes('publication-intake-pdf.ts') && id.includes('inspectPublicationPdfFirstPage'))).toBe(true)
    expect(lawFocus.nodeIds.some(id => id.includes('oa-pdf-laws.ts') && id.includes('extractCheckedOaLawsFromPdfBytes'))).toBe(true)

    const pdfNodes = snap.graph.nodes.filter(n => n.id === 'external:pdfjs-dist/legacy/build/pdf.mjs')
    expect(pdfNodes.length).toBe(1)

    const impact = selectors.getImpact('pdfjs-dist/legacy/build/pdf.mjs')
    expect(impact.workflows).toContain('workflow:publicationIntake')
    expect(impact.workflows).toContain('workflow:lawArticleRemarks')

    expect(
      snap.diagnostics.some(
        d => d.code === 'BRIDGE_ID_CANDIDATE_NORMALIZED' && d.safeLocation.includes('PublicationIntakeWorkflowPage.vue'),
      ),
    ).toBe(true)
  })
})
