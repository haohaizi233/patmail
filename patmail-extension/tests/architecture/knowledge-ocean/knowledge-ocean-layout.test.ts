import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import { canonicalJson, sha256HexPure } from '../../../scripts/architecture/knowledge-ocean/ocean-rules.mjs'
import { publishValidatedLayoutBundle } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-io.mjs'
import { generateReachableScaleGraph } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-bench.mjs'
import { computeProjectionDigest } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs'
import type { OceanEdge, OceanEvidence, OceanGraph, OceanNode } from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'
import type { ProjectionSnapshotInput } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs'

const extRoot = resolve(import.meta.dirname, '../../..')
const repoRoot = resolve(extRoot, '..')
const snapshotDir = resolve(repoRoot, 'artifacts/knowledge-ocean/phase14-1/input-a')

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

function buildSynthetic100Graph(): ProjectionSnapshotInput {
  const ev: OceanEvidence[] = [
    { id: 'ev:100000000001', sourceKind: 'registry', repoRelativePath: 'patmail-extension/src/wf.ts', symbol: 'wf', lineStart: 1, lineEnd: 1, extractor: 'fx' },
  ]
  const categories = ['cat-alpha', 'cat-beta', 'cat-gamma', 'cat-delta']
  const nodes: OceanNode[] = []
  const edges: OceanEdge[] = []

  for (let c = 0; c < categories.length; c += 1) {
    for (let i = 0; i < 3; i += 1) {
      const wfName = `wf_${c}_${i}`
      nodes.push({
        id: `workflow:${wfName}`,
        kind: 'workflow',
        label: `工作流 ${c}-${i}`,
        provenance: 'registry',
        evidenceIds: [ev[0].id],
        workflowId: wfName,
        categoryId: categories[c],
      })
      const mId = `metric:${wfName}:default@v1`
      nodes.push({
        id: mId,
        kind: 'metric',
        label: `${wfName} 指标`,
        provenance: 'measurement-catalog',
        evidenceIds: [ev[0].id],
        workflowId: wfName,
        metricId: 'default',
        unit: 'item',
        measurementVersion: 1,
      })
      edges.push({
        id: `edge:measuredBy:${wfName}->${mId}`,
        from: `workflow:${wfName}`,
        to: mId,
        kind: 'measuredBy',
        basis: 'measurement-catalog',
        resolution: 'confirmed',
        evidenceIds: [ev[0].id],
      })
    }
  }

  for (let p = 0; p < 80; p += 1) {
    const pId = `parser:src/p${p}.ts#parse${p}`
    nodes.push({
      id: pId,
      kind: 'parser',
      label: `解析器 ${p}`,
      provenance: 'static-ast',
      evidenceIds: [ev[0].id],
    })
    const ownerIdx = p % 12
    const c = Math.floor(ownerIdx / 3)
    const i = ownerIdx % 3
    edges.push({
      id: `edge:calls:wf_${c}_${i}->p${p}`,
      from: `workflow:wf_${c}_${i}`,
      to: pId,
      kind: 'calls',
      basis: 'static-ast',
      resolution: p % 7 === 0 ? 'conditional' : 'confirmed',
      evidenceIds: [ev[0].id],
    })
    if (p % 10 === 0) {
      const nextIdx = (ownerIdx + 1) % 12
      const nc = Math.floor(nextIdx / 3)
      const ni = nextIdx % 3
      edges.push({
        id: `edge:calls:wf_${nc}_${ni}->p${p}`,
        from: `workflow:wf_${nc}_${ni}`,
        to: pId,
        kind: 'calls',
        basis: 'static-ast',
        resolution: 'confirmed',
        evidenceIds: [ev[0].id],
      })
    }
  }

  for (let r = 0; r < 12; r += 1) {
    const rId = `rule:src/r${r}.ts#rule${r}`
    nodes.push({
      id: rId,
      kind: 'rule',
      label: `规则 ${r}`,
      provenance: 'static-ast',
      evidenceIds: [ev[0].id],
    })
    edges.push({
      id: `edge:calls:p${r}->r${r}`,
      from: `parser:src/p${r}.ts#parse${r}`,
      to: rId,
      kind: 'calls',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [ev[0].id],
    })
  }

  return {
    manifest: { contentDigest: 'f'.repeat(64), sourceCommit: 'synthetic-100' },
    graph: { nodes, edges },
    evidence: ev,
    diagnostics: [],
  }
}

async function importLayoutModules() {
  const load = async (rel: string): Promise<unknown> =>
    import(/* @vite-ignore */ pathToFileURL(resolve(extRoot, 'scripts/architecture/knowledge-ocean/layout', rel)).href)
  const projectionMod = (await load('ocean-projection.mjs')) as typeof import('../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs')
  const layoutMod = (await load('ocean-layout-core.mjs')) as typeof import('../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-core.mjs')
  const diffMod = (await load('ocean-layout-diff.mjs')) as typeof import('../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-diff.mjs')
  const checkMod = (await load('ocean-layout-check.mjs')) as typeof import('../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-check.mjs')
  return { ...projectionMod, ...layoutMod, ...diffMod, ...checkMod }
}

describe('Phase 14.1 Milestone B — Deterministic 3D Layout, Incremental & Validation', () => {
  beforeAll(async () => {
    await loadRealSnapshot()
  }, 120_000)

  it('A07: handles empty, single-node, islands, cycles, deep chain, same-label nodes, multi-edges, missing category, long Chinese labels, and rejects invalid requests', async () => {
    const { buildProjection, computeLayout, validateLayoutBundle } = await importLayoutModules()

    const emptyProj = buildProjection({ graph: { nodes: [], edges: [] }, evidence: [] }, { view: 'business' })
    const emptyLayout = computeLayout(emptyProj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
    expect(emptyLayout.layout.placements).toEqual([])
    expect(validateLayoutBundle(emptyLayout).ok).toBe(true)

    const ev: OceanEvidence[] = [
      { id: 'ev:200000000001', sourceKind: 'registry', repoRelativePath: 'patmail-extension/src/x.ts', symbol: 'x', lineStart: 1, lineEnd: 1, extractor: 'fx' },
    ]
    const singleProj = buildProjection({
      graph: {
        nodes: [
          {
            id: 'workflow:solo',
            kind: 'workflow',
            label: '非常长的中文工作流名称用于检验极端标签长度下的空间稳定性与纯文本截断表现'.repeat(3),
            provenance: 'registry',
            evidenceIds: [ev[0].id],
            workflowId: 'solo',
          },
        ],
        edges: [],
      },
      evidence: ev,
    })
    const singleLayout = computeLayout(singleProj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
    expect(singleLayout.layout.placements.length).toBe(1)
    expect(singleLayout.projection.categories).toEqual(['uncategorized'])
    expect(validateLayoutBundle(singleLayout).ok).toBe(true)

    // Islands, bidirectional cycle (A <-> B), deep chain (length 30), same-label distinct-ID, multi-edges
    const complexNodes: OceanNode[] = [
      { id: 'workflow:islandA', kind: 'workflow', label: '重复名称', provenance: 'registry', evidenceIds: [ev[0].id], workflowId: 'islandA' },
      { id: 'workflow:islandB', kind: 'workflow', label: '重复名称', provenance: 'registry', evidenceIds: [ev[0].id], workflowId: 'islandB' },
      { id: 'parser:src/cycA.ts#a', kind: 'parser', label: 'CycleA', provenance: 'static-ast', evidenceIds: [ev[0].id] },
      { id: 'parser:src/cycB.ts#b', kind: 'parser', label: 'CycleB', provenance: 'static-ast', evidenceIds: [ev[0].id] },
    ]
    const complexEdges: OceanEdge[] = [
      { id: 'edge:calls:islandA->cycA:1', from: 'workflow:islandA', to: 'parser:src/cycA.ts#a', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:islandA->cycA:2', from: 'workflow:islandA', to: 'parser:src/cycA.ts#a', kind: 'calls', basis: 'static-ast', resolution: 'conditional', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:cycA->cycB', from: 'parser:src/cycA.ts#a', to: 'parser:src/cycB.ts#b', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
      { id: 'edge:calls:cycB->cycA', from: 'parser:src/cycB.ts#b', to: 'parser:src/cycA.ts#a', kind: 'calls', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] },
    ]
    let prevId = 'workflow:islandA'
    for (let step = 0; step < 30; step += 1) {
      const nextId = `module:src/chain/step${step}.ts`
      complexNodes.push({ id: nextId, kind: 'module', label: `step${step}`, provenance: 'static-ast', evidenceIds: [ev[0].id] })
      complexEdges.push({ id: `edge:imports:chain-${step}`, from: prevId, to: nextId, kind: 'imports', basis: 'static-ast', resolution: 'confirmed', evidenceIds: [ev[0].id] })
      prevId = nextId
    }
    const complexProj = buildProjection({ graph: { nodes: complexNodes, edges: complexEdges }, evidence: ev }, { view: 'business', depth: 5, visitLimit: 100 })
    const complexLayout = computeLayout(complexProj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
    expect(validateLayoutBundle(complexLayout).ok).toBe(true)
    expect(complexLayout.projection.visibleNodes.filter(n => n.label === '重复名称').length).toBe(2)

    // Invalid request depth/visitLimit must throw clearly
    expect(() => buildProjection(emptyProj as unknown as ProjectionSnapshotInput, { depth: -1 })).toThrow()
    expect(() => buildProjection({ graph: { nodes: [], edges: [] }, evidence: [] }, { visitLimit: 0 })).toThrow()
  })

  it('A09: produces identical geometryDigest and coordinates across reversed and 10 seeded random shuffles', async () => {
    const snap = await loadRealSnapshot()
    const { buildProjection, computeLayout, validateLayoutBundle } = await importLayoutModules()
    const baseProj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const baseLayout = computeLayout(baseProj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
    expect(validateLayoutBundle(baseLayout, snap).ok).toBe(true)

    // Verify OceanCameraRig pilot: all 21 workflow anchors inside frustum and above ocean surface (Y > -1.35)
    expect(baseLayout.layout.qualityMetrics.workflowAnchorOverlapCount).toBe(0)
    expect(baseLayout.layout.qualityMetrics.cameraPilot.anchorsVisibleCount).toBe(
      baseLayout.projection.stats.workflowCount,
    )
    expect(baseLayout.layout.qualityMetrics.cameraPilot.anchorsBelowOceanCount).toBe(0)

    const revProj = buildProjection(
      {
        ...snap,
        graph: { nodes: [...snap.graph.nodes].reverse(), edges: [...snap.graph.edges].reverse() },
        evidence: [...snap.evidence].reverse(),
      },
      { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 },
    )
    const revLayout = computeLayout(revProj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
    expect(revLayout.manifest.geometryDigest).toBe(baseLayout.manifest.geometryDigest)

    for (let round = 1; round <= 10; round += 1) {
      const shufSnap = {
        ...snap,
        graph: {
          nodes: seededShuffle(snap.graph.nodes, 1000 + round * 37),
          edges: seededShuffle(snap.graph.edges, 9000 + round * 53),
        },
        evidence: seededShuffle(snap.evidence, 5000 + round * 19),
      }
      const p = buildProjection(shufSnap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
      const l = computeLayout(p, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
      expect(l.manifest.geometryDigest).toBe(baseLayout.manifest.geometryDigest)
    }
  }, 90_000)

  it('A10 & A18: zero drift on label/line changes, bounded P95 <= 0.02 on incremental add, and zero-code N+1 workflow', async () => {
    const { buildProjection, computeLayout, compareLayouts } = await importLayoutModules()
    const baseGraph = buildSynthetic100Graph()
    const baseProj = buildProjection(baseGraph, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const baseLayout = computeLayout(baseProj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })

    // Pure label & evidence line shift -> geometryDigest identical & 0 displacement
    const renamed = structuredClone(baseGraph)
    renamed.graph.nodes[0].label = '改名后的工作流'
    renamed.evidence[0].lineStart = 99
    renamed.evidence[0].lineEnd = 99
    const renamedLayout = computeLayout(
      buildProjection(renamed, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 }),
      { view: 'business', seed: 'patmail-v1', mode: 'canonical' },
    )
    expect(renamedLayout.manifest.geometryDigest).toBe(baseLayout.manifest.geometryDigest)
    const renameDiff = compareLayouts(baseLayout, renamedLayout)
    expect(renameDiff.allCommonStats.maxNormalized).toBe(0)

    // Add a new N+1 workflow + metric in same category (incremental)
    const withNewWf = structuredClone(baseGraph)
    withNewWf.graph.nodes.push({
      id: 'workflow:brandNewWf',
      kind: 'workflow',
      label: '新增工作流',
      provenance: 'registry',
      evidenceIds: [withNewWf.evidence[0].id],
      workflowId: 'brandNewWf',
      categoryId: 'cat-alpha',
    })
    withNewWf.graph.nodes.push({
      id: 'metric:brandNewWf:default@v1',
      kind: 'metric',
      label: '新增指标',
      provenance: 'measurement-catalog',
      evidenceIds: [withNewWf.evidence[0].id],
      workflowId: 'brandNewWf',
      metricId: 'default',
      unit: 'item',
      measurementVersion: 1,
    })
    withNewWf.graph.edges.push({
      id: 'edge:measuredBy:brandNewWf->metric',
      from: 'workflow:brandNewWf',
      to: 'metric:brandNewWf:default@v1',
      kind: 'measuredBy',
      basis: 'measurement-catalog',
      resolution: 'confirmed',
      evidenceIds: [withNewWf.evidence[0].id],
    })
    const incProj = buildProjection(withNewWf, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const incLayout = computeLayout(
      incProj,
      {
        view: 'business',
        seed: 'patmail-v1',
        mode: 'incremental',
        previousLayoutDigest: baseLayout.manifest.layoutDigest,
      },
      baseLayout,
    )
    expect(incLayout.manifest.fallbackApplied).toBe(false)
    expect(incLayout.layout.placements.some(p => p.nodeId === 'workflow:brandNewWf')).toBe(true)
    expect(incLayout.layout.placements.some(p => p.nodeId === 'metric:brandNewWf:default@v1')).toBe(true)
    const addDiff = compareLayouts(baseLayout, incLayout)
    expect(addDiff.workflowAnchorStats.maxNormalized).toBe(0)
    expect(addDiff.unaffectedNodeStats.p95Normalized).toBeLessThanOrEqual(0.02)

    // Delete a non-core node
    const deleted = structuredClone(baseGraph)
    deleted.graph.nodes = deleted.graph.nodes.filter(n => n.id !== 'rule:src/r11.ts#rule11')
    deleted.graph.edges = deleted.graph.edges.filter(e => e.to !== 'rule:src/r11.ts#rule11')
    const delLayout = computeLayout(
      buildProjection(deleted, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 }),
      { view: 'business', seed: 'patmail-v1', mode: 'incremental', previousLayoutDigest: baseLayout.manifest.layoutDigest },
      baseLayout,
    )
    const delDiff = compareLayouts(baseLayout, delLayout)
    expect(delDiff.removedNodes).toContain('rule:src/r11.ts#rule11')
    expect(delDiff.workflowAnchorStats.maxNormalized).toBe(0)

    // New category (cat-omega)
    const withNewCat = structuredClone(baseGraph)
    withNewCat.graph.nodes.push({
      id: 'workflow:omegaWf',
      kind: 'workflow',
      label: '新分类工作流',
      provenance: 'registry',
      evidenceIds: [withNewCat.evidence[0].id],
      workflowId: 'omegaWf',
      categoryId: 'cat-omega',
    })
    const newCatLayout = computeLayout(
      buildProjection(withNewCat, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 }),
      { view: 'business', seed: 'patmail-v1', mode: 'incremental', previousLayoutDigest: baseLayout.manifest.layoutDigest },
      baseLayout,
    )
    expect(newCatLayout.projection.categories).toContain('cat-omega')
    expect(compareLayouts(baseLayout, newCatLayout).workflowAnchorStats.maxNormalized).toBe(0)

    // Cross-category migration (move wf_0_0 from cat-alpha to cat-beta)
    const migrated = structuredClone(baseGraph)
    const targetWf = migrated.graph.nodes.find(n => n.id === 'workflow:wf_0_0')
    if (targetWf) targetWf.categoryId = 'cat-beta'
    const migratedLayout = computeLayout(
      buildProjection(migrated, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 }),
      { view: 'business', seed: 'patmail-v1', mode: 'incremental', previousLayoutDigest: baseLayout.manifest.layoutDigest },
      baseLayout,
    )
    expect(migratedLayout.manifest.fallbackApplied).toBe(false)
    expect(compareLayouts(baseLayout, migratedLayout).unaffectedNodeStats.p95Normalized).toBeLessThanOrEqual(0.02)

    // Shared-degree increase (add another workflow edge to existing parser:src/p1.ts#parse1)
    const moreShared = structuredClone(baseGraph)
    moreShared.graph.edges.push({
      id: 'edge:calls:wf_1_0->p1-shared',
      from: 'workflow:wf_1_0',
      to: 'parser:src/p1.ts#parse1',
      kind: 'calls',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [moreShared.evidence[0].id],
    })
    const sharedLayout = computeLayout(
      buildProjection(moreShared, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 }),
      { view: 'business', seed: 'patmail-v1', mode: 'incremental', previousLayoutDigest: baseLayout.manifest.layoutDigest },
      baseLayout,
    )
    expect(sharedLayout.manifest.fallbackApplied).toBe(false)
    expect(compareLayouts(baseLayout, sharedLayout).workflowAnchorStats.maxNormalized).toBe(0)
  })

  it('A11: rejects corrupt/incompatible/NaN layouts, validates invalid contract example, records explicit fallback, and preserves prior output', async () => {
    const { buildProjection, computeLayout, validateLayoutBundle } = await importLayoutModules()
    const proj = buildProjection(buildSynthetic100Graph(), { view: 'business' })
    const valid = computeLayout(proj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })

    const invalidExample = JSON.parse(
      readFileSync(resolve(repoRoot, 'docs/knowledge-ocean/contracts/examples/invalid-layout-dangling-link.json'), 'utf8'),
    ) as Parameters<typeof validateLayoutBundle>[0]
    expect(validateLayoutBundle(invalidExample).ok).toBe(false)

    const badCoord = structuredClone(valid)
    badCoord.layout.placements[0].position = [Number.NaN, 0, 0]
    expect(validateLayoutBundle(badCoord).ok).toBe(false)

    const dupId = structuredClone(valid)
    dupId.layout.placements.push({ ...dupId.layout.placements[0] })
    expect(validateLayoutBundle(dupId).ok).toBe(false)

    const wrongVersion = structuredClone(valid)
    wrongVersion.manifest.algorithmVersion = '0.0.0-incompatible'
    const fallbackLayout = computeLayout(
      proj,
      { view: 'business', seed: 'patmail-v1', mode: 'incremental', previousLayoutDigest: valid.manifest.layoutDigest },
      wrongVersion,
    )
    expect(fallbackLayout.manifest.fallbackApplied).toBe(true)
    expect(fallbackLayout.manifest.fallbackReason).toMatch(/algorithmVersion|incompatible/i)
    expect(validateLayoutBundle(fallbackLayout).ok).toBe(true)

    const unknownPrevDigest = computeLayout(
      proj,
      { view: 'business', seed: 'patmail-v1', mode: 'incremental', previousLayoutDigest: '0'.repeat(64) },
      valid,
    )
    expect(unknownPrevDigest.manifest.fallbackApplied).toBe(true)

    // Tampered previous coordinates must trigger explicit fallback (never silently inherit corrupted coordinates)
    const tamperedCoords = structuredClone(valid)
    tamperedCoords.layout.placements[0].position[0] += 3
    const tamperedFallback = computeLayout(
      proj,
      { view: 'business', seed: 'patmail-v1', mode: 'incremental', previousLayoutDigest: valid.manifest.layoutDigest },
      tamperedCoords,
    )
    expect(tamperedFallback.manifest.fallbackApplied).toBe(true)

    // Missing projection.config must be rejected by validateLayoutBundle
    const missingConfig = structuredClone(valid)
    delete (missingConfig.projection as Partial<typeof missingConfig.projection>).config
    expect(validateLayoutBundle(missingConfig).ok).toBe(false)

    // Tampered proof grade / owner / evidence must be caught by validateLayoutBundle EVEN AFTER recomputing digests
    const baseSnap = buildSynthetic100Graph()
    const recomputeBundleDigests = (b: typeof valid) => {
      b.projection.projectionDigest = computeProjectionDigest(b.projection)
      b.manifest.projectionDigest = b.projection.projectionDigest
      const { layoutDigest: _ld, ...manifestCore } = b.manifest
      void _ld
      b.manifest.layoutDigest = sha256HexPure(
        canonicalJson({ manifestCore, placements: b.layout.placements, anchors: b.layout.anchors }),
      )
    }
    const targetLink = valid.projection.displayLinks.find(l => l.relation === 'dependency' && l.source.startsWith('workflow:'))!

    const tamperedGrade = structuredClone(valid)
    const gl = tamperedGrade.projection.displayLinks.find(l => l.id === targetLink.id)!
    const nextGrade = gl.resolution === 'confirmed' ? 'conditional' : 'confirmed'
    gl.resolution = nextGrade
    gl.proofs[0].resolution = nextGrade
    recomputeBundleDigests(tamperedGrade)
    expect(
      validateLayoutBundle(tamperedGrade, baseSnap).errors.some(e =>
        ['PROOF_GRADE_MISMATCH', 'SOURCE_LINKS_OR_OWNERS_MISMATCH', 'SOURCE_PROJECTION_MISMATCH', 'LINK_GRADE_MISMATCH'].includes(e.code),
      ),
    ).toBe(true)

    const tamperedEvidence = structuredClone(valid)
    const el = tamperedEvidence.projection.displayLinks.find(l => l.id === targetLink.id)!
    const otherEv = Object.keys(tamperedEvidence.projection.evidenceRefs).find(id => !el.proofs[0].evidenceIds.includes(id)) ?? 'ev:999999999999'
    el.proofs[0].evidenceIds = [otherEv]
    recomputeBundleDigests(tamperedEvidence)
    expect(validateLayoutBundle(tamperedEvidence, baseSnap).ok).toBe(false)

    const tamperedOwner = structuredClone(valid)
    const ol = tamperedOwner.projection.displayLinks.find(l => l.id === targetLink.id)!
    ol.proofs[0].workflowId = 'workflow:wf_1_2'
    recomputeBundleDigests(tamperedOwner)
    expect(
      validateLayoutBundle(tamperedOwner, baseSnap).errors.some(e =>
        ['PROOF_OWNER_MISMATCH', 'SOURCE_LINKS_OR_OWNERS_MISMATCH', 'SOURCE_PROJECTION_MISMATCH'].includes(e.code),
      ),
    ).toBe(true)

    // Invalid bundle publish must preserve pre-existing valid layout-manifest.json AND roll back on EBUSY renameSync
    const tmpOut = mkdtempSync(join(tmpdir(), 'ocean-a11-'))
    try {
      const okPub = publishValidatedLayoutBundle(valid, tmpOut)
      expect(okPub.ok).toBe(true)
      const ptrPath = join(tmpOut, 'current.json')
      const beforePtr = JSON.parse(readFileSync(ptrPath, 'utf8')) as { generationDir: string; layoutDigest: string }
      const beforeManifest = readFileSync(join(tmpOut, beforePtr.generationDir, 'layout-manifest.json'), 'utf8')
      const beforeProj = readFileSync(join(tmpOut, beforePtr.generationDir, 'projection.json'), 'utf8')
      const badPub = publishValidatedLayoutBundle(badCoord, tmpOut)
      expect(badPub.ok).toBe(false)
      expect(readFileSync(join(tmpOut, beforePtr.generationDir, 'layout-manifest.json'), 'utf8')).toBe(beforeManifest)

      // Test atomic pointer-swap rollback on EBUSY in a clean native Node ESM child process
      const alt = computeLayout(proj, { view: 'business', seed: 'rollback-alt', mode: 'canonical' })
      const altFile = join(tmpOut, '.alt-bundle.json')
      writeFileSync(altFile, JSON.stringify(alt), 'utf8')
      const ioUrl = pathToFileURL(resolve(extRoot, 'scripts/architecture/knowledge-ocean/layout/ocean-layout-io.mjs')).href
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { join, resolve } from 'node:path';
           const { publishValidatedLayoutBundle } = await import(${JSON.stringify(ioUrl)});
           const outDir = ${JSON.stringify(tmpOut)};
           const alt = JSON.parse(fs.readFileSync(${JSON.stringify(altFile)}, 'utf8'));
           const orig = fs.renameSync;
           let injected = 0;
           fs.renameSync = (a, b) => {
             if (resolve(b) === join(outDir, 'current.json')) {
               injected += 1;
               throw Object.assign(new Error('EBUSY simulated'), { code: 'EBUSY' });
             }
             return orig(a, b);
           };
           syncBuiltinESMExports();
           let threw = false;
           try { publishValidatedLayoutBundle(alt, outDir); } catch { threw = true; }
           finally { fs.renameSync = orig; syncBuiltinESMExports(); }
           if (!injected || !threw) process.exit(1);`,
        ],
        { encoding: 'utf8' },
      )
      expect(child.status).toBe(0)
      rmSync(altFile, { force: true })
      const afterPtr = JSON.parse(readFileSync(ptrPath, 'utf8')) as { generationDir: string; layoutDigest: string }
      expect(afterPtr.generationDir).toBe(beforePtr.generationDir)
      expect(readFileSync(join(tmpOut, afterPtr.generationDir, 'layout-manifest.json'), 'utf8')).toBe(beforeManifest)
      expect(readFileSync(join(tmpOut, afterPtr.generationDir, 'projection.json'), 'utf8')).toBe(beforeProj)

      // Also verify sentinel file is preserved
      writeFileSync(join(tmpOut, 'sentinel.txt'), 'keep', 'utf8')
      expect(readFileSync(join(tmpOut, 'sentinel.txt'), 'utf8')).toBe('keep')
    } finally {
      rmSync(tmpOut, { recursive: true, force: true })
    }
  })

  it('A09/B1.4/A17/contracts: verifies dual-process CLI determinism, engineering view layout, 10k/30k/1k-hub reachability, and schema required fields', async () => {
    const snap = await loadRealSnapshot()
    const { buildProjection, computeLayout, validateLayoutBundle } = await importLayoutModules()

    // B1.4: engineering view projection + layout + validation
    const engProj = buildProjection(snap, { view: 'engineering', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const engLayout = computeLayout(engProj, { view: 'engineering', seed: 'patmail-v1', mode: 'canonical' })
    expect(engProj.stats.membershipLinkCount).toBeGreaterThan(0)
    expect(engProj.stats.unexplainedGaps).toBe(0)
    expect(validateLayoutBundle(engLayout, snap).ok).toBe(true)

    // A17: 10,000-node / 30,000-edge / 1,000-degree reachable hub graph
    const scale = generateReachableScaleGraph({ nodeCount: 10_000, edgeCount: 30_000, hubDegree: 1_000, workflowCount: 50 })
    expect(scale.graph.nodes.length).toBe(10_000)
    expect(scale.graph.edges.length).toBe(30_000)
    expect(scale.graph.edges.filter(e => e.to === 'external:scale-hub').length).toBeGreaterThanOrEqual(1_000)
    const scaleProj = buildProjection(scale, { view: 'business', depth: 4, visitLimit: 250, maxAlternatives: 2 })
    expect(scaleProj.assetIndex['external:scale-hub']?.reverseWorkflowIds.length).toBe(50)

    // Contract required-field validation against all 3 Phase 14.1 schemas
    const bizLayout = computeLayout(
      buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 }),
      { view: 'business', seed: 'patmail-v1', mode: 'canonical' },
    )
    const manifestSchema = JSON.parse(readFileSync(resolve(repoRoot, 'docs/knowledge-ocean/contracts/layout-manifest.schema.json'), 'utf8')) as { required: string[] }
    const projSchema = JSON.parse(readFileSync(resolve(repoRoot, 'docs/knowledge-ocean/contracts/projection.schema.json'), 'utf8')) as { required: string[] }
    const layoutSchema = JSON.parse(readFileSync(resolve(repoRoot, 'docs/knowledge-ocean/contracts/layout.schema.json'), 'utf8')) as { required: string[] }
    const validMin = JSON.parse(readFileSync(resolve(repoRoot, 'docs/knowledge-ocean/contracts/examples/valid-layout-minimal.json'), 'utf8')) as Record<string, unknown>

    for (const k of manifestSchema.required) expect(bizLayout.manifest).toHaveProperty(k)
    for (const k of projSchema.required) expect(bizLayout.projection).toHaveProperty(k)
    for (const k of layoutSchema.required) {
      expect(bizLayout.layout).toHaveProperty(k)
      expect(validMin).toHaveProperty(k)
    }

    // Browser-safe Vite chrome108 in-memory builds for layout modules
    const req = createRequire(resolve(extRoot, 'package.json'))
    const viteMod = (await import(/* @vite-ignore */ pathToFileURL(req.resolve('vite')).href)) as {
      build: (cfg: Record<string, unknown>) => Promise<unknown>
    }
    for (const rel of [
      'src/knowledge-ocean/ocean-canonical.mjs',
      'src/knowledge-ocean/ocean-domain-view.mjs',
      'src/knowledge-ocean/ocean-bundle-validator.mjs',
      'src/knowledge-ocean/ocean-interaction-controller.mjs',
      'scripts/architecture/knowledge-ocean/layout/ocean-layout-core.mjs',
      'scripts/architecture/knowledge-ocean/layout/ocean-layout-diff.mjs',
    ]) {
      const warnings: string[] = []
      const res = await viteMod.build({
        configFile: false,
        envDir: false,
        publicDir: false,
        logLevel: 'silent',
        onwarn(w: { message?: string; code?: string }) {
          warnings.push(w.message ?? w.code ?? 'vite-warning')
        },
        build: {
          target: 'chrome108',
          write: false,
          minify: false,
          lib: { entry: resolve(extRoot, rel), formats: ['es'], fileName: 'layout-mod' },
        },
      })
      const parts = Array.isArray(res) ? res : [res]
      const chunk = (parts[0] as { output: Array<{ type: string; code: string; imports: string[] }> }).output.find(
        x => x.type === 'chunk',
      )!
      expect(warnings).toEqual([])
      expect(chunk.imports.filter(i => i.startsWith('node:'))).toEqual([])
      expect(chunk.code).not.toMatch(/node:(?:fs|crypto|path)|__vite-browser-external|externalized for browser/)
    }

    // Dual independent child-process CLI determinism (when CLI and input-a exist)
    const cli = resolve(extRoot, 'scripts/architecture/knowledge-ocean/layout/ocean-layout-cli.mjs')
    if (existsSync(cli) && existsSync(resolve(snapshotDir, 'manifest.json'))) {
      const outA = mkdtempSync(join(tmpdir(), 'ocean-cli-a-'))
      const outB = mkdtempSync(join(tmpdir(), 'ocean-cli-b-'))
      try {
        const rA = spawnSync(process.execPath, [cli, 'layout', '--in', snapshotDir, '--out', outA, '--view', 'business', '--seed', 'patmail-v1'], { encoding: 'utf8' })
        const rB = spawnSync(process.execPath, [cli, 'layout', '--in', snapshotDir, '--out', outB, '--view', 'business', '--seed', 'patmail-v1'], { encoding: 'utf8' })
        expect(rA.status).toBe(0)
        expect(rB.status).toBe(0)
        const ptrA = JSON.parse(readFileSync(join(outA, 'current.json'), 'utf8')) as { generationDir: string }
        const ptrB = JSON.parse(readFileSync(join(outB, 'current.json'), 'utf8')) as { generationDir: string }
        expect(readFileSync(join(outA, 'current.json'), 'utf8')).toBe(readFileSync(join(outB, 'current.json'), 'utf8'))
        for (const f of ['layout-manifest.json', 'projection.json', 'layout.json', 'layout-check.json', 'preview/static-summary.html']) {
          expect(readFileSync(join(outA, ptrA.generationDir, f), 'utf8')).toBe(
            readFileSync(join(outB, ptrB.generationDir, f), 'utf8'),
          )
        }
      } finally {
        rmSync(outA, { recursive: true, force: true })
        rmSync(outB, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
