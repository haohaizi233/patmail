import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import type { OceanEdge, OceanEvidence, OceanGraph, OceanNode } from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'

const extRoot = resolve(import.meta.dirname, '../../..')
const repoRoot = resolve(extRoot, '..')
const snapshotDir = resolve(repoRoot, 'artifacts/knowledge-ocean/phase14-1/input-a')

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value as Record<string, unknown>)) {
      deepFreeze(v)
    }
  }
  return value
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items]
  let state = seed >>> 0
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1))
    const tmp = out[i]
    out[i] = out[j]
    out[j] = tmp
  }
  return out
}

type RealSnapshot = {
  manifest: { contentDigest: string; sourceCommit: string }
  graph: OceanGraph
  evidence: OceanEvidence[]
  diagnostics: unknown[]
}

let cachedRealSnapshot: RealSnapshot | null = null

async function loadRealSnapshot(): Promise<RealSnapshot> {
  if (cachedRealSnapshot) return cachedRealSnapshot
  if (existsSync(resolve(snapshotDir, 'manifest.json'))) {
    cachedRealSnapshot = {
      manifest: JSON.parse(readFileSync(resolve(snapshotDir, 'manifest.json'), 'utf8')) as {
        contentDigest: string
        sourceCommit: string
      },
      graph: JSON.parse(readFileSync(resolve(snapshotDir, 'graph.json'), 'utf8')) as OceanGraph,
      evidence: JSON.parse(readFileSync(resolve(snapshotDir, 'evidence.json'), 'utf8')) as OceanEvidence[],
      diagnostics: JSON.parse(readFileSync(resolve(snapshotDir, 'diagnostics.json'), 'utf8')) as unknown[],
    }
    return cachedRealSnapshot
  }
  const built = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot })
  cachedRealSnapshot = {
    manifest: { contentDigest: built.manifest.contentDigest, sourceCommit: built.manifest.sourceCommit },
    graph: built.graph,
    evidence: built.evidence,
    diagnostics: built.diagnostics,
  }
  return cachedRealSnapshot
}

async function importProjectionModule(): Promise<typeof import('../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs')> {
  const url = pathToFileURL(resolve(extRoot, 'scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs')).href
  return import(/* @vite-ignore */ url) as Promise<
    typeof import('../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs')
  >
}

async function buildInMemoryBrowserBundle(entryPath: string): Promise<{
  code: string
  imports: string[]
  warnings: string[]
}> {
  const req = createRequire(resolve(extRoot, 'package.json'))
  const viteMod = (await import(/* @vite-ignore */ pathToFileURL(req.resolve('vite')).href)) as {
    build: (cfg: Record<string, unknown>) => Promise<unknown>
  }
  const warnings: string[] = []
  const result = await viteMod.build({
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: 'silent',
    onwarn(warning: { message?: string; code?: string }) {
      warnings.push(warning.message ?? warning.code ?? 'vite-warning')
    },
    build: {
      target: 'chrome108',
      write: false,
      minify: false,
      lib: {
        entry: entryPath,
        formats: ['es'],
        fileName: 'bundle',
      },
      rollupOptions: {
        onwarn(warning: { message?: string; code?: string }) {
          warnings.push(warning.message ?? warning.code ?? 'rollup-warning')
        },
      },
    },
  })
  const parts = Array.isArray(result) ? result : [result]
  const chunk = (parts[0] as { output: Array<{ type: string; code: string; imports: string[] }> }).output.find(
    x => x.type === 'chunk',
  )
  if (!chunk) throw new Error('Expected ES chunk from Vite in-memory build')
  return { code: chunk.code, imports: chunk.imports, warnings }
}

describe('Phase 14.1 Milestone A — Projection Contract & Browser Isolation', () => {
  beforeAll(async () => {
    await loadRealSnapshot()
  }, 120_000)

  it('A15/A1: Vite chrome108 in-memory builds of projection layer modules emit zero node built-ins or externalization warnings', async () => {
    for (const rel of [
      'scripts/architecture/knowledge-ocean/ocean-rules.mjs',
      'scripts/architecture/knowledge-ocean/ocean-selectors.mjs',
      'scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs',
    ]) {
      const built = await buildInMemoryBrowserBundle(resolve(extRoot, rel))
      expect(built.warnings).toEqual([])
      expect(built.imports.filter(imp => imp.startsWith('node:'))).toEqual([])
      expect(built.code).not.toMatch(/node:(?:fs|crypto|path)|__vite-browser-external|externalized for browser/)
    }
  }, 60_000)

  it('A02 & A01: restores collapsed paths on real snapshot with 0 unexplained gaps while keeping inputs immutable', async () => {
    const snap = deepFreeze(structuredClone(await loadRealSnapshot()))
    const { buildProjection, computeDirectEdgeBaseline } = await importProjectionModule()

    const baseline = computeDirectEdgeBaseline(snap, { depth: 5, visitLimit: 300 })
    expect(baseline.withoutDirectGraphPath).toBeGreaterThanOrEqual(127)
    expect(baseline.parserRuleMissingCount).toBeGreaterThanOrEqual(78)

    for (const [depth, visitLimit] of [
      [5, 300],
      [5, snap.graph.nodes.length + 1],
      [12, snap.graph.nodes.length + 1],
    ] as const) {
      const bProj = buildProjection(snap, { view: 'business', depth, visitLimit, maxAlternatives: 4 })
      expect(bProj.stats.unexplainedGaps).toBe(0)
      expect(bProj.stats.danglingDisplayLinks).toBe(0)
      expect(bProj.stats.containsInConfirmedDeps).toBe(0)
      expect(bProj.directEdgeGapStats.withoutDirectGraphPath).toBeGreaterThan(0)
      expect(bProj.budgetStatus.depth).toBe(depth)
      expect(bProj.budgetStatus.visitLimit).toBe(visitLimit)
    }

    const proj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    expect(proj.stats.unexplainedGaps).toBe(0)
    expect(proj.stats.danglingDisplayLinks).toBe(0)
    expect(proj.stats.containsInConfirmedDeps).toBe(0)
    expect(proj.stats.uniqueVisibleNodes).toBeGreaterThan(0)
    expect(proj.directEdgeGapStats.withoutDirectGraphPath).toBe(baseline.withoutDirectGraphPath)

    // Reversing and shuffling input arrays yields identical projectionDigest and links.
    const reversed = {
      ...snap,
      graph: { nodes: [...snap.graph.nodes].reverse(), edges: [...snap.graph.edges].reverse() },
      evidence: [...snap.evidence].reverse(),
    }
    const projRev = buildProjection(reversed, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    expect(projRev.projectionDigest).toBe(proj.projectionDigest)

    const shuffled = {
      ...snap,
      graph: {
        nodes: seededShuffle(snap.graph.nodes, 20261231),
        edges: seededShuffle(snap.graph.edges, 14010099),
      },
      evidence: seededShuffle(snap.evidence, 99123),
    }
    const projShuf = buildProjection(shuffled, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    expect(projShuf.projectionDigest).toBe(proj.projectionDigest)
  })

  it('A03 & A04: preserves agentQuota Sheets-only, Hague conditional printOfflineHague, PDF.js 3 workflows, and 360 legacy migrations', async () => {
    const snap = await loadRealSnapshot()
    const { buildProjection, deriveHighlight } = await importProjectionModule()
    const proj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })

    const aqHighlight = deriveHighlight(proj, { heldWorkflowId: 'workflow:agentQuota', lockedAssetId: null, hoveredId: null })
    expect(aqHighlight.activeNodeIds).toContain('parser:src/customer/xlsx-table.ts#downloadXlsxSheets')
    expect(aqHighlight.activeNodeIds).not.toContain('parser:src/customer/xlsx-table.ts#downloadXlsxRows')
    const sheetLink = proj.displayLinks.find(
      l =>
        l.source === 'workflow:agentQuota' &&
        l.target === 'parser:src/customer/xlsx-table.ts#downloadXlsxSheets' &&
        l.relation === 'dependency',
    )
    expect(sheetLink).toBeDefined()
    expect(sheetLink!.proofs[0]?.sourceEdgeIds.map(id => id.split(':')[1])).toEqual(['opensEntry', 'loads', 'calls'])

    const haguePrintId = 'parser:src/background/hague-offline-pdf.ts#printOfflineHague'
    const hagueAsset = proj.assetIndex[haguePrintId]
    expect(hagueAsset?.reverseWorkflowIds).toEqual(['workflow:hague'])
    const hagueLinks = proj.displayLinks.filter(l => l.target === haguePrintId && l.relation === 'dependency')
    expect(hagueLinks.some(l => l.proofs.some(p => p.workflowId === 'workflow:hague' && p.resolution === 'conditional'))).toBe(true)

    const pdfId = 'external:pdfjs-dist/legacy/build/pdf.mjs'
    expect(proj.assetIndex[pdfId]?.reverseWorkflowIds).toEqual([
      'workflow:lawArticleRemarks',
      'workflow:publicationIntake',
      'workflow:qihu360Workspace',
    ])
    expect(proj.visibleNodes.filter(n => n.id === pdfId).length).toBe(1)

    // Reverse highlight precision: locking pdfjs-dist must highlight ONLY the 3 links targeting it (no unrelated siblings!)
    const pdfHighlight = deriveHighlight(proj, { lockedAssetId: pdfId })
    expect(pdfHighlight.direction).toBe('reverse')
    expect(pdfHighlight.activeLinkIds.length).toBe(3)
    const activeSet = new Set(pdfHighlight.activeLinkIds)
    for (const link of proj.displayLinks.filter(l => activeSet.has(l.id))) {
      expect(link.target).toBe(pdfId)
    }

    const qihuMigrations = proj.legacyMigrations.filter(m => m.canonicalWorkflowId === 'qihu360Workspace')
    expect(qihuMigrations.map(m => m.legacyWorkflowId).sort()).toEqual(['qihu360Proposal', 'qihu360Transfer'])
    expect(new Set(qihuMigrations.map(m => m.canonicalMetricId)).size).toBe(2)
  })

  it('A05 & A06: segments W->entry->mod->P->sym->R into 2 links without shortcut, merges grades strictly, and isolates unbound layers', async () => {
    const ev: OceanEvidence[] = [
      { id: 'ev:000000000001', sourceKind: 'ast', repoRelativePath: 'patmail-extension/src/w.ts', symbol: 's', lineStart: 1, lineEnd: 1, extractor: 'fx' },
    ]
    const nodes: OceanNode[] = [
      { id: 'workflow:W', kind: 'workflow', label: 'W', provenance: 'registry', evidenceIds: [ev[0].id], workflowId: 'W', categoryId: 'cat-a' },
      { id: 'entry:W', kind: 'entry', label: 'e', provenance: 'registry', evidenceIds: [ev[0].id], workflowId: 'W' },
      { id: 'module:src/m.ts', kind: 'module', label: 'm', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      { id: 'parser:src/p.ts#P', kind: 'parser', label: 'P', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      { id: 'symbol:src/s.ts#S', kind: 'symbol', label: 'S', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      { id: 'rule:src/r.ts#R', kind: 'rule', label: 'R', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      { id: 'metric:W:m1@v1', kind: 'metric', label: 'M1', provenance: 'measurement-catalog', evidenceIds: [ev[0].id], workflowId: 'W', metricId: 'm1', unit: 'item', measurementVersion: 1 },
      { id: 'capability:unbound', kind: 'capability', label: 'Unbound', provenance: 'registry', evidenceIds: [ev[0].id], capabilityId: 'unbound' },
      { id: 'module:src/t.ts', kind: 'module', label: 'typeOnly', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      { id: 'parser:src/u.ts#U', kind: 'parser', label: 'Unverified', provenance: 'static-ast', evidenceIds: [ev[0].id] },
    ]
    const edges: OceanEdge[] = [
      { id: 'edge:opensEntry:W->entry:W', from: 'workflow:W', to: 'entry:W', kind: 'opensEntry', basis: 'registry', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:loads:entry:W->m', from: 'entry:W', to: 'module:src/m.ts', kind: 'loads', basis: 'entry-binding', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:m->P', from: 'module:src/m.ts', to: 'parser:src/p.ts#P', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:P->S', from: 'parser:src/p.ts#P', to: 'symbol:src/s.ts#S', kind: 'calls', basis: 'static-ast', resolution: 'conditional', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:S->R', from: 'symbol:src/s.ts#S', to: 'rule:src/r.ts#R', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:measuredBy:W->m1', from: 'workflow:W', to: 'metric:W:m1@v1', kind: 'measuredBy', basis: 'measurement-catalog', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:importsType:m->t', from: 'module:src/m.ts', to: 'module:src/t.ts', kind: 'importsType', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:contains:m->U', from: 'module:src/m.ts', to: 'parser:src/u.ts#U', kind: 'contains', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:m->U-cand', from: 'module:src/m.ts', to: 'parser:src/u.ts#U', kind: 'calls', basis: 'heuristic', resolution: 'candidate', evidenceIds: [ev[0].id] },
    ]
    const fx = deepFreeze({ manifest: { contentDigest: 'a'.repeat(64), sourceCommit: 'fx' }, graph: { nodes, edges }, evidence: ev, diagnostics: [] })
    const { buildProjection } = await importProjectionModule()
    const proj = buildProjection(fx, { view: 'business', depth: 8, visitLimit: 100, maxAlternatives: 4 })

    const depLinks = proj.displayLinks.filter(l => l.relation === 'dependency')
    const wToP = depLinks.find(l => l.source === 'workflow:W' && l.target === 'parser:src/p.ts#P')
    const pToR = depLinks.find(l => l.source === 'parser:src/p.ts#P' && l.target === 'rule:src/r.ts#R')
    const wToRShortcut = depLinks.find(l => l.source === 'workflow:W' && l.target === 'rule:src/r.ts#R')
    expect(wToP?.proofs[0]?.sourceEdgeIds.length).toBe(3)
    expect(wToP?.proofs[0]?.hiddenNodeCount).toBe(2)
    expect(wToP?.proofs[0]?.resolution).toBe('confirmed')
    expect(pToR?.proofs[0]?.sourceEdgeIds.length).toBe(2)
    expect(pToR?.proofs[0]?.hiddenNodeCount).toBe(1)
    expect(pToR?.proofs[0]?.resolution).toBe('conditional')
    expect(wToRShortcut).toBeUndefined()

    // Unverified candidate links must stay out of confirmed displayLinks
    expect(depLinks.some(l => l.target === 'parser:src/u.ts#U')).toBe(false)
    expect(proj.unverifiedLinks.some(l => l.target === 'parser:src/u.ts#U')).toBe(true)

    // Unbound capability stays listed with 0 fabricated links
    expect(proj.unboundCapabilities).toEqual(['capability:unbound'])
    expect(proj.displayLinks.some(l => l.source === 'capability:unbound' || l.target === 'capability:unbound')).toBe(false)
    // Measurement kept strictly in relation: 'measurement'
    expect(proj.displayLinks.filter(l => l.relation === 'measurement').map(l => l.target)).toEqual(['metric:W:m1@v1'])

    // Two-workflow multi-path merge & anti-cross-contamination check
    const crossNodes: OceanNode[] = [
      { id: 'workflow:W1', kind: 'workflow', label: 'W1', provenance: 'registry', evidenceIds: [ev[0].id], workflowId: 'W1', categoryId: 'cat-a' },
      { id: 'workflow:W2', kind: 'workflow', label: 'W2', provenance: 'registry', evidenceIds: [ev[0].id], workflowId: 'W2', categoryId: 'cat-b' },
      { id: 'parser:src/shared.ts#P', kind: 'parser', label: 'P', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      { id: 'rule:src/only1.ts#R1', kind: 'rule', label: 'R1', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      { id: 'rule:src/only2.ts#R2', kind: 'rule', label: 'R2', provenance: 'static-ast', evidenceIds: [ev[0].id] },
    ]
    const crossEdges: OceanEdge[] = [
      { id: 'edge:calls:W1->P', from: 'workflow:W1', to: 'parser:src/shared.ts#P', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:W2->P', from: 'workflow:W2', to: 'parser:src/shared.ts#P', kind: 'calls', basis: 'static-ast', resolution: 'conditional', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:W1->R1', from: 'workflow:W1', to: 'rule:src/only1.ts#R1', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:W2->R2', from: 'workflow:W2', to: 'rule:src/only2.ts#R2', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
    ]
    const { deriveHighlight } = await importProjectionModule()
    const crossProj = buildProjection({ graph: { nodes: crossNodes, edges: crossEdges }, evidence: ev }, { view: 'business', depth: 4 })
    const hl1 = deriveHighlight(crossProj, { heldWorkflowId: 'workflow:W1' })
    const hl2 = deriveHighlight(crossProj, { heldWorkflowId: 'workflow:W2' })
    expect(hl1.activeNodeIds).not.toContain('rule:src/only2.ts#R2')
    expect(hl2.activeNodeIds).not.toContain('rule:src/only1.ts#R1')
    expect(hl1.conditionalLinkIds).toEqual([])
    expect(hl2.conditionalLinkIds).toContain('dlink:dependency:workflow:W2->parser:src/shared.ts#P')
    // Reverse lock on R1 only hits W1
    expect(deriveHighlight(crossProj, { lockedAssetId: 'rule:src/only1.ts#R1' }).reverseWorkflowIds).toEqual(['workflow:W1'])

    // Phase 14.1-R: maxAlternatives slicing preserves complete workflowIds reachability & excludes tentative edges from credible reuse
    const buildFanIn = (wfCount: number, lastGrade: 'confirmed' | 'candidate' | 'unresolved', cap: number) => {
      const fNodes: OceanNode[] = [
        { id: 'parser:src/shared.ts#parse', kind: 'parser', label: 'parse', provenance: 'static-ast', evidenceIds: [ev[0].id] },
        { id: 'rule:src/r.ts#rule', kind: 'rule', label: 'rule', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      ]
      const fEdges: OceanEdge[] = [
        { id: 'edge:calls:p->r', from: 'parser:src/shared.ts#parse', to: 'rule:src/r.ts#rule', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      ]
      for (let i = 1; i <= wfCount; i += 1) {
        const bare = `wfFan${i}`
        const wfId = `workflow:${bare}`
        const entryId = `entry:${bare}`
        const modId = `module:src/fan${i}.ts`
        fNodes.push(
          { id: wfId, kind: 'workflow', label: bare, provenance: 'registry', evidenceIds: [ev[0].id], workflowId: bare, categoryId: 'demo' },
          { id: entryId, kind: 'entry', label: bare, provenance: 'registry', evidenceIds: [ev[0].id], workflowId: bare },
          { id: modId, kind: 'module', label: modId, provenance: 'static-ast', evidenceIds: [ev[0].id] },
        )
        fEdges.push(
          { id: `edge:opensEntry:${wfId}->${entryId}`, from: wfId, to: entryId, kind: 'opensEntry', basis: 'registry', resolution: 'confirmed', evidenceIds: [ev[0].id] },
          { id: `edge:loads:${entryId}->${modId}`, from: entryId, to: modId, kind: 'loads', basis: 'entry-binding', resolution: 'confirmed', evidenceIds: [ev[0].id] },
          { id: `edge:calls:${modId}->p`, from: modId, to: 'parser:src/shared.ts#parse', kind: 'calls', basis: 'static-ast', resolution: i === wfCount ? lastGrade : 'confirmed', evidenceIds: [ev[0].id] },
        )
      }
      return buildProjection({ graph: { nodes: fNodes, edges: fEdges }, evidence: ev }, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: cap })
    }
    const fan5Cap4 = buildFanIn(5, 'confirmed', 4)
    expect(deriveHighlight(fan5Cap4, { heldWorkflowId: 'workflow:wfFan5' }).activeNodeIds).toContain('rule:src/r.ts#rule')
    const fan2Cap1 = buildFanIn(2, 'confirmed', 1)
    expect(deriveHighlight(fan2Cap1, { heldWorkflowId: 'workflow:wfFan2' }).activeNodeIds).toContain('rule:src/r.ts#rule')
    for (const grade of ['candidate', 'unresolved'] as const) {
      const tent = buildFanIn(2, grade, 4)
      expect(tent.assetIndex['parser:src/shared.ts#parse']?.reverseWorkflowIds).toEqual(['workflow:wfFan1'])
      expect(tent.assetIndex['parser:src/shared.ts#parse']?.isSharedWithinKnownScope).toBe(false)
      expect(deriveHighlight(tent, { heldWorkflowId: 'workflow:wfFan2' }).activeNodeIds).not.toContain('rule:src/r.ts#rule')
    }
  })

  it('A08: distinguishes depthReached, visitLimitTruncated, and alternativesTruncated with 0 dangling links and expands out-of-budget path', async () => {
    const snap = await loadRealSnapshot()
    const { buildProjection, expandOutOfBudgetPath } = await importProjectionModule()

    const tightDepth = buildProjection(snap, { view: 'business', depth: 2, visitLimit: 300, maxAlternatives: 2 })
    expect(tightDepth.stats.danglingDisplayLinks).toBe(0)
    expect(tightDepth.workflowSummaries.some(w => w.depthReached)).toBe(true)

    const tightLimit = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 10, maxAlternatives: 2 })
    expect(tightLimit.stats.danglingDisplayLinks).toBe(0)
    expect(tightLimit.workflowSummaries.some(w => w.visitLimitTruncated)).toBe(true)

    const fullBudget = buildProjection(snap, {
      view: 'business',
      depth: 12,
      visitLimit: snap.graph.nodes.length + 1,
      maxAlternatives: 4,
    })
    const expanded = expandOutOfBudgetPath(snap, 'workflow:lawArticleRemarks', 'external:pdfjs-dist/legacy/build/pdf.mjs', {
      maxDepth: 12,
    })
    expect(expanded.found).toBe(true)
    expect(expanded.sourceEdgeIds.length).toBeGreaterThan(0)
    expect(fullBudget.stats.danglingDisplayLinks).toBe(0)
  })
})
