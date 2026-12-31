import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import { sha256HexPure, canonicalJson } from '../../../scripts/architecture/knowledge-ocean/ocean-rules.mjs'
import {
  buildProjection,
  computeProjectionDigest,
  deriveHighlight,
  expandOutOfBudgetPath,
  type ProjectionSnapshotInput,
} from '../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs'
import { computeLayout, type OceanLayoutBundle } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-core.mjs'
import { validateLayoutBundle } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-check.mjs'
import { publishValidatedLayoutBundle, readLayoutBundle } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-io.mjs'
import {
  createOceanDomainView,
  searchOceanNodes,
  type OceanLayoutBundle as DomainLayoutBundle,
} from '../../../src/knowledge-ocean/ocean-domain-view.mjs'
import type { OceanEvidence, OceanGraph } from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'

const extRoot = resolve(import.meta.dirname, '../../..')
const repoRoot = resolve(extRoot, '..')
const snapshotDir = resolve(repoRoot, 'artifacts/knowledge-ocean/phase14-1/input-a')

type SnapshotLike = {
  manifest: { contentDigest: string; sourceCommit: string }
  graph: OceanGraph
  evidence: OceanEvidence[]
  diagnostics: unknown[]
}

interface OwnerIndexRecord {
  grade: string
  rootPathGrade: string
  segmentGrade: string
  proofRef: string
  alternativeCount: number
}

interface ProofStoreRecord {
  id: string
  workflowId: string
  sourceEdgeIds: string[]
  evidenceIds: string[]
  resolution: string
  hiddenNodeCount: number
}

interface MutableLink {
  id: string
  source: string
  target: string
  relation: string
  resolution: string
  workflowIds?: string[]
  ownerIndex?: Record<string, OwnerIndexRecord>
  proofs?: Array<{ resolution: string; workflowId?: string; sourceEdgeIds: string[]; evidenceIds: string[]; hiddenNodeCount: number }>
}

interface MutableProjection {
  projectionDigest: string
  visibleNodes: Array<{ id: string; kind: string; label: string; categoryId: string }>
  displayLinks: MutableLink[]
  proofStore?: Record<string, ProofStoreRecord>
  evidenceRefs: Record<string, { lineStart: number; lineEnd: number; repoRelativePath: string; symbol: string; id: string; sourceKind: string }>
  assetIndex?: Record<string, { reverseWorkflowIds: string[] }>
  outOfBudgetPaths: Record<string, Record<string, unknown>>
  diagnostics?: unknown[]
  stats?: Record<string, number>
}

interface MutableBundle {
  manifest: {
    schemaVersion: number
    algorithmVersion: string
    sourceCommit: string
    projectionDigest: string
    geometryDigest: string
    layoutDigest: string
    seed: string
    view: string
    coordinateFrame: Record<string, unknown>
    counts: Record<string, number>
    relaxationIterations: number
  }
  projection: MutableProjection
  layout: {
    clusters: unknown[]
    anchors: unknown[]
    placements: Array<{ nodeId: string; clusterId: string; position: [number, number, number]; radius: number; priority: number }>
    cameraPilot: Record<string, unknown>
    qualityMetrics: Record<string, unknown>
  }
}

interface HighlightedLinkLike {
  id: string
  ownerGrade: string
  proofRef: string | null
}

interface HighlightLike {
  highlightedLinks: HighlightedLinkLike[]
}

interface PointerLike {
  contentId: string
  generationDir: string
  layoutDigest: string
}

let cachedSnap: SnapshotLike | null = null

async function getRealSnapshot(): Promise<SnapshotLike> {
  if (cachedSnap) return cachedSnap
  if (existsSync(resolve(snapshotDir, 'manifest.json'))) {
    cachedSnap = {
      manifest: JSON.parse(readFileSync(resolve(snapshotDir, 'manifest.json'), 'utf8')) as {
        contentDigest: string
        sourceCommit: string
      },
      graph: JSON.parse(readFileSync(resolve(snapshotDir, 'graph.json'), 'utf8')) as OceanGraph,
      evidence: JSON.parse(readFileSync(resolve(snapshotDir, 'evidence.json'), 'utf8')) as OceanEvidence[],
      diagnostics: JSON.parse(readFileSync(resolve(snapshotDir, 'diagnostics.json'), 'utf8')) as unknown[],
    }
    return cachedSnap
  }
  const built = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot })
  cachedSnap = {
    manifest: { contentDigest: built.manifest.contentDigest, sourceCommit: built.manifest.sourceCommit },
    graph: built.graph,
    evidence: built.evidence,
    diagnostics: built.diagnostics,
  }
  return cachedSnap
}

function makeSharedAssetSnapshot(workflowCount: number): SnapshotLike {
  const evidence: OceanEvidence[] = [
    {
      id: 'ev:142000000001',
      sourceKind: 'synthetic-phase14-2',
      repoRelativePath: 'patmail-extension/src/shared/core.ts',
      symbol: 'core',
      lineStart: 1,
      lineEnd: 1,
      extractor: 'phase14-2-test',
    },
    {
      id: 'ev:142000000002',
      sourceKind: 'synthetic-phase14-2',
      repoRelativePath: 'patmail-extension/src/shared/cond.ts',
      symbol: 'cond',
      lineStart: 10,
      lineEnd: 12,
      extractor: 'phase14-2-test',
    },
  ]
  const nodes: OceanGraph['nodes'] = [
    {
      id: 'parser:src/shared/hub.ts#parse',
      kind: 'parser',
      label: 'shared-parser',
      provenance: 'synthetic',
      evidenceIds: [evidence[0].id],
    },
    {
      id: 'external:shared-lib',
      kind: 'externalPackage',
      label: 'shared-lib',
      provenance: 'synthetic',
      evidenceIds: [evidence[0].id],
    },
  ]
  const edges: OceanGraph['edges'] = [
    {
      id: 'edge:imports:parser:src/shared/hub.ts#parse->external:shared-lib',
      from: 'parser:src/shared/hub.ts#parse',
      to: 'external:shared-lib',
      kind: 'imports',
      basis: 'synthetic',
      resolution: 'confirmed',
      evidenceIds: [evidence[0].id],
    },
  ]

  for (let i = 0; i < workflowCount; i += 1) {
    const wfId = `wf-${String(i).padStart(2, '0')}`
    const wfNodeId = `workflow:${wfId}`
    const entryMod = `module:src/wf/${wfId}.ts`
    const isConditional = i % 2 === 1
    nodes.push(
      {
        id: wfNodeId,
        kind: 'workflow',
        label: `工作流 ${wfId}`,
        provenance: 'synthetic',
        workflowId: wfId,
        categoryId: `cat-${i % 3}`,
        evidenceIds: [evidence[0].id],
      },
      {
        id: entryMod,
        kind: 'module',
        label: `${wfId}.ts`,
        provenance: 'synthetic',
        evidenceIds: [evidence[0].id],
      },
    )
    edges.push(
      {
        id: `edge:loads:${wfNodeId}->${entryMod}`,
        from: wfNodeId,
        to: entryMod,
        kind: 'loads',
        basis: 'synthetic',
        resolution: isConditional ? 'conditional' : 'confirmed',
        evidenceIds: [isConditional ? evidence[1].id : evidence[0].id],
      },
      {
        id: `edge:calls:${entryMod}->parser:src/shared/hub.ts#parse`,
        from: entryMod,
        to: 'parser:src/shared/hub.ts#parse',
        kind: 'calls',
        basis: 'synthetic',
        resolution: 'confirmed',
        evidenceIds: [evidence[0].id],
      },
    )
  }

  return {
    manifest: { contentDigest: 'a'.repeat(64), sourceCommit: 'synthetic-14-2' },
    graph: { nodes, edges },
    evidence,
    diagnostics: [],
  }
}

function makeCandidateOobSnapshot(): SnapshotLike {
  const ev: OceanEvidence = {
    id: 'ev:142000000099',
    sourceKind: 'synthetic-oob',
    repoRelativePath: 'patmail-extension/src/oob.ts',
    symbol: 'oob',
    lineStart: 5,
    lineEnd: 5,
    extractor: 'phase14-2-test',
  }
  return {
    manifest: { contentDigest: 'c'.repeat(64), sourceCommit: 'synthetic-oob' },
    graph: {
      nodes: [
        { id: 'workflow:alpha', kind: 'workflow', label: 'Alpha', provenance: 'synthetic', workflowId: 'alpha', categoryId: 'cat-a', evidenceIds: [ev.id] },
        { id: 'module:src/a1.ts', kind: 'module', label: 'a1.ts', provenance: 'synthetic', evidenceIds: [ev.id] },
        { id: 'external:cand-only', kind: 'externalPackage', label: 'cand-only', provenance: 'synthetic', evidenceIds: [ev.id] },
        { id: 'external:unres-only', kind: 'externalPackage', label: 'unres-only', provenance: 'synthetic', evidenceIds: [ev.id] },
      ],
      edges: [
        { id: 'edge:loads:wf->a1', from: 'workflow:alpha', to: 'module:src/a1.ts', kind: 'loads', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'edge:imports:a1->cand', from: 'module:src/a1.ts', to: 'external:cand-only', kind: 'imports', basis: 'synthetic', resolution: 'candidate', evidenceIds: [ev.id] },
        { id: 'edge:imports:a1->unres', from: 'module:src/a1.ts', to: 'external:unres-only', kind: 'imports', basis: 'synthetic', resolution: 'unresolved', evidenceIds: [ev.id] },
      ],
    },
    evidence: [ev],
    diagnostics: [],
  }
}

function asMutable(bundle: OceanLayoutBundle): MutableBundle {
  return structuredClone(bundle) as unknown as MutableBundle
}

function asBundle(bundle: MutableBundle): OceanLayoutBundle {
  return bundle as unknown as OceanLayoutBundle
}

function recomputeAllPublicDigests(bundle: MutableBundle): MutableBundle {
  const projection = bundle.projection
  projection.projectionDigest = computeProjectionDigest(projection as unknown as Parameters<typeof computeProjectionDigest>[0])
  bundle.manifest.projectionDigest = projection.projectionDigest
  const geometryPayload = {
    seed: bundle.manifest.seed,
    view: bundle.manifest.view,
    coordinateFrame: bundle.manifest.coordinateFrame,
    clusters: bundle.layout.clusters,
    anchors: bundle.layout.anchors,
    placements: bundle.layout.placements,
  }
  bundle.manifest.geometryDigest = sha256HexPure(canonicalJson(geometryPayload))
  const layoutPayload = {
    algorithmVersion: bundle.manifest.algorithmVersion,
    sourceCommit: bundle.manifest.sourceCommit,
    projectionDigest: bundle.manifest.projectionDigest,
    geometryDigest: bundle.manifest.geometryDigest,
    placements: bundle.layout.placements,
    anchors: bundle.layout.anchors,
    clusters: bundle.layout.clusters,
    cameraPilot: bundle.layout.cameraPilot,
    qualityMetrics: bundle.layout.qualityMetrics,
    counts: bundle.manifest.counts,
    relaxationIterations: bundle.manifest.relaxationIterations,
  }
  bundle.manifest.layoutDigest = sha256HexPure(canonicalJson(layoutPayload))
  return bundle
}

describe('Phase 14.2 A1/A2/A3 — Contract, Owner-Proof, Integrity & Atomic Publish Suite', () => {
  beforeAll(async () => {
    await getRealSnapshot()
  }, 120_000)

  it('A1.1: preserves per-owner proofRef and exact owner grade across maxAlternatives=1/4/50 for 2/5/50 workflows', () => {
    for (const wfCount of [2, 5, 50]) {
      const snap = makeSharedAssetSnapshot(wfCount)
      for (const cap of [1, 4, 50]) {
        const rawProj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: cap })
        const proj = rawProj as unknown as MutableProjection
        expect(Boolean(proj.proofStore && typeof proj.proofStore === 'object')).toBe(true)

        const sharedLink = proj.displayLinks.find(l => l.target === 'external:shared-lib')
        expect(sharedLink).toBeDefined()
        expect(Boolean(sharedLink?.ownerIndex && typeof sharedLink.ownerIndex === 'object')).toBe(true)
        expect(Object.keys(sharedLink!.ownerIndex!).length).toBe(wfCount)

        for (let i = 0; i < wfCount; i += 1) {
          const wfId = `workflow:wf-${String(i).padStart(2, '0')}`
          const expectedGrade = i % 2 === 1 ? 'conditional' : 'confirmed'
          const ownerEntry = sharedLink!.ownerIndex![wfId]
          expect(ownerEntry, `missing ownerIndex for ${wfId} at cap=${cap}`).toBeDefined()
          expect(ownerEntry.segmentGrade).toBe('confirmed')
          expect(ownerEntry.rootPathGrade).toBe(expectedGrade)
          expect(ownerEntry.grade).toBe(expectedGrade)
          expect(proj.proofStore![ownerEntry.proofRef]).toBeDefined()
          expect(proj.proofStore![ownerEntry.proofRef].workflowId).toBeDefined()

          const hl = deriveHighlight(rawProj, { heldWorkflowId: wfId }) as unknown as HighlightLike
          const hlLink = hl.highlightedLinks.find(l => l.id === sharedLink!.id)
          expect(hlLink, `missing highlighted link for ${wfId} at cap=${cap}`).toBeDefined()
          expect(hlLink!.ownerGrade).toBe(expectedGrade)
          expect(hlLink!.proofRef).toBe(ownerEntry.proofRef)
        }
      }
    }
  })

  it('A1.2: real engineering view has complete per-owner proofs at maxAlternatives=1/4/50', async () => {
    const snap = await getRealSnapshot()
    const baseProj = buildProjection(snap, { view: 'engineering', depth: 5, visitLimit: 300, maxAlternatives: 50 }) as unknown as MutableProjection
    let expectedPairs = 0
    for (const link of baseProj.displayLinks) {
      expectedPairs += (link.workflowIds ?? []).length
    }
    expect(expectedPairs).toBeGreaterThan(0)

    for (const cap of [1, 4, 50]) {
      const proj =
        cap === 50
          ? baseProj
          : (buildProjection(snap, { view: 'engineering', depth: 5, visitLimit: 300, maxAlternatives: cap }) as unknown as MutableProjection)
      let coveredPairs = 0
      for (const link of proj.displayLinks) {
        for (const wfId of link.workflowIds ?? []) {
          const entry = link.ownerIndex?.[wfId]
          if (entry && entry.proofRef && proj.proofStore?.[entry.proofRef]) {
            coveredPairs += 1
          }
        }
      }
      expect(coveredPairs, `cap=${cap} missing owner proofs`).toBe(expectedPairs)
    }
  }, 60_000)

  it('A1.3: expandOutOfBudgetPath defaults to credibleOnly=true and excludes candidate/unresolved paths', () => {
    const snap = makeCandidateOobSnapshot()
    const candDefault = expandOutOfBudgetPath(snap, 'workflow:alpha', 'external:cand-only')
    expect(candDefault.found).toBe(false)
    const unresDefault = expandOutOfBudgetPath(snap, 'workflow:alpha', 'external:unres-only')
    expect(unresDefault.found).toBe(false)

    const candOptIn = expandOutOfBudgetPath(snap, 'workflow:alpha', 'external:cand-only', { credibleOnly: false })
    expect(candOptIn.found).toBe(true)
    expect(candOptIn.resolution).toBe('candidate')
  })

  it('A2.1: rejects all 8 deep.mjs tampering bypasses including recomputed hashes and fake ownership', async () => {
    const snap = await getRealSnapshot()
    const proj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const validBundle = computeLayout(proj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
    expect(validateLayoutBundle(validBundle, snap).ok).toBe(true)
    expect(validBundle.manifest.schemaVersion).toBe(2)

    // 1. Tamper visible node label
    const b1 = asMutable(validBundle)
    b1.projection.visibleNodes[0].label = 'TAMPERED_LABEL'
    expect(validateLayoutBundle(asBundle(b1), snap).ok).toBe(false)

    // 2. Tamper evidence locator
    const b2 = asMutable(validBundle)
    const firstEvKey = Object.keys(b2.projection.evidenceRefs)[0]
    b2.projection.evidenceRefs[firstEvKey].lineStart = 999999
    expect(validateLayoutBundle(asBundle(b2), snap).ok).toBe(false)

    // 3. Tamper assetIndex / delete assetIndex
    const b3a = asMutable(validBundle)
    const firstAssetKey = Object.keys(b3a.projection.assetIndex ?? {})[0]
    b3a.projection.assetIndex![firstAssetKey].reverseWorkflowIds.push('workflow:fake-owner')
    expect(validateLayoutBundle(asBundle(b3a), snap).ok).toBe(false)
    const b3b = asMutable(validBundle)
    delete b3b.projection.assetIndex
    expect(validateLayoutBundle(asBundle(b3b), snap).ok).toBe(false)

    // 4. Tamper outOfBudgetPaths
    const b4 = asMutable(validBundle)
    b4.projection.outOfBudgetPaths['workflow:fake|external:fake'] = {
      workflowId: 'workflow:fake',
      targetAssetId: 'external:fake',
      sourceEdgeIds: ['edge:fake'],
      evidenceIds: [],
      resolution: 'confirmed',
      hiddenNodeCount: 1,
    }
    expect(validateLayoutBundle(asBundle(b4), snap).ok).toBe(false)

    // 5. Delete stats
    const b5 = asMutable(validBundle)
    delete b5.projection.stats
    expect(validateLayoutBundle(asBundle(b5), snap).ok).toBe(false)

    // 6. Delete clusters & recompute hashes
    const b6 = asMutable(validBundle)
    b6.layout.clusters = []
    recomputeAllPublicDigests(b6)
    expect(validateLayoutBundle(asBundle(b6), snap).ok).toBe(false)

    // 7. Inject fake owner into Hague link & recompute ALL public hashes
    const b7 = asMutable(validBundle)
    const hagueLink = b7.projection.displayLinks.find(l => (l.workflowIds ?? []).includes('workflow:hague'))
    expect(hagueLink).toBeDefined()
    const fakeWf = b7.projection.visibleNodes.find(
      n => n.kind === 'workflow' && !(hagueLink!.workflowIds ?? []).includes(n.id),
    )
    expect(fakeWf).toBeDefined()
    hagueLink!.workflowIds = [...(hagueLink!.workflowIds ?? []), fakeWf!.id].sort()
    if (hagueLink!.ownerIndex) {
      const sampleEntry = Object.values(hagueLink!.ownerIndex)[0]
      hagueLink!.ownerIndex[fakeWf!.id] = structuredClone(sampleEntry)
    }
    recomputeAllPublicDigests(b7)
    expect(validateLayoutBundle(asBundle(b7), snap).ok).toBe(false)

    // 8. Tamper conditional proof to confirmed & recompute ALL public hashes
    const b8 = asMutable(validBundle)
    const condLink = b8.projection.displayLinks.find(l => l.resolution === 'conditional')
    expect(condLink).toBeDefined()
    condLink!.resolution = 'confirmed'
    if (condLink!.proofs?.[0]) condLink!.proofs[0].resolution = 'confirmed'
    recomputeAllPublicDigests(b8)
    expect(validateLayoutBundle(asBundle(b8), snap).ok).toBe(false)
  }, 60_000)

  it('A2.2: rejects legacy schemaVersion 1 explicitly and falls back safely on invalid previous bundle', async () => {
    const snap = await getRealSnapshot()
    const proj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const validBundle = computeLayout(proj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })

    const legacy = asMutable(validBundle)
    legacy.manifest.schemaVersion = 1
    const legacyCheck = validateLayoutBundle(asBundle(legacy))
    expect(legacyCheck.ok).toBe(false)
    expect(legacyCheck.errors.some(e => e.code === 'LEGACY_SCHEMA_VERSION_UNSUPPORTED')).toBe(true)

    // Additional A2 edge cases: null, NaN, -0, missing array vs empty array, oversized string, duplicate ID, invalid snapshot
    expect(validateLayoutBundle(null as unknown as OceanLayoutBundle).ok).toBe(false)

    const badNegZero = asMutable(validBundle)
    badNegZero.layout.placements[0].position[0] = -0
    expect(validateLayoutBundle(asBundle(badNegZero)).ok).toBe(false)

    const badNaN = asMutable(validBundle)
    badNaN.layout.placements[0].position[0] = Number.NaN
    expect(validateLayoutBundle(asBundle(badNaN)).ok).toBe(false)

    const missingArray = asMutable(validBundle)
    delete missingArray.projection.diagnostics
    expect(validateLayoutBundle(asBundle(missingArray)).ok).toBe(false)

    const oversizedLabel = asMutable(validBundle)
    oversizedLabel.projection.visibleNodes[0].label = 'x'.repeat(2500)
    expect(validateLayoutBundle(asBundle(oversizedLabel)).ok).toBe(false)

    const dupNode = asMutable(validBundle)
    dupNode.projection.visibleNodes.push({ ...dupNode.projection.visibleNodes[0] })
    expect(validateLayoutBundle(asBundle(dupNode)).ok).toBe(false)

    const invalidSnap = { manifest: { schemaVersion: 1 }, graph: { nodes: 'bad', edges: [] }, evidence: [] }
    expect(
      validateLayoutBundle(validBundle, invalidSnap as unknown as ProjectionSnapshotInput).errors.some(
        e => e.code === 'SOURCE_SNAPSHOT_INVALID',
      ),
    ).toBe(true)

    const incFallback = computeLayout(
      proj,
      { view: 'business', seed: 'patmail-v1', mode: 'incremental' },
      asBundle(legacy),
    )
    expect(incFallback.manifest.fallbackApplied).toBe(true)
    expect(incFallback.manifest.mode).toBe('canonical')
    expect(validateLayoutBundle(incFallback, snap).ok).toBe(true)
  }, 60_000)

  it('A3.1: publishes immutable generations atomically with current.json pointer and survives swap failures', async () => {
    const snap = await getRealSnapshot()
    const proj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const bundleV1 = computeLayout(proj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
    const bundleV2 = computeLayout(proj, { view: 'business', seed: 'patmail-v2', mode: 'canonical' })

    const tmp = mkdtempSync(join(tmpdir(), 'ocean-a3-atomic-'))
    try {
      // First publish failure leaves no corrupt current.json
      expect(() =>
        publishValidatedLayoutBundle(bundleV1, tmp, {
          _faultHooks: {
            onSwapPointer: () => {
              const err = new Error('Simulated EBUSY on initial swap') as NodeJS.ErrnoException
              err.code = 'EBUSY'
              throw err
            },
          },
        }),
      ).toThrow()
      expect(existsSync(join(tmp, 'current.json'))).toBe(false)

      // Clean publish of V1
      const p1 = publishValidatedLayoutBundle(bundleV1, tmp)
      expect(p1.ok).toBe(true)
      expect(existsSync(join(tmp, 'current.json'))).toBe(true)
      const pointerV1 = JSON.parse(readFileSync(join(tmp, 'current.json'), 'utf8')) as PointerLike
      expect(pointerV1.generationDir).toMatch(/^gens\//)

      // Interrupted / EBUSY publish of V2 preserves valid V1 pointer and bundle
      expect(() =>
        publishValidatedLayoutBundle(bundleV2, tmp, {
          _faultHooks: {
            onSwapPointer: () => {
              const err = new Error('Simulated crash before pointer swap') as NodeJS.ErrnoException
              err.code = 'EBUSY'
              throw err
            },
          },
        }),
      ).toThrow()
      const readAfterFail = readLayoutBundle(tmp)
      expect(readAfterFail.manifest.layoutDigest).toBe(bundleV1.manifest.layoutDigest)
      expect(validateLayoutBundle(readAfterFail, snap).ok).toBe(true)

      // Interrupted write/rename fault injections on fresh generation preserve prior valid generation
      const bundleV2FaultWrite = computeLayout(proj, { view: 'business', seed: 'patmail-v2-fault-write', mode: 'canonical' })
      expect(() =>
        publishValidatedLayoutBundle(bundleV2FaultWrite, tmp, {
          _faultHooks: {
            onWriteFile: (rel: string) => {
              if (rel === 'projection.json') throw new Error('Simulated crash during write')
            },
          },
        }),
      ).toThrow()
      expect(readLayoutBundle(tmp).manifest.layoutDigest).toBe(bundleV1.manifest.layoutDigest)

      const bundleV2FaultRename = computeLayout(proj, { view: 'business', seed: 'patmail-v2-fault-rename', mode: 'canonical' })
      expect(() =>
        publishValidatedLayoutBundle(bundleV2FaultRename, tmp, {
          _faultHooks: {
            onRenameGeneration: () => {
              const err = new Error('Simulated EBUSY on generation rename') as NodeJS.ErrnoException
              err.code = 'EBUSY'
              throw err
            },
          },
        }),
      ).toThrow()
      expect(readLayoutBundle(tmp).manifest.layoutDigest).toBe(bundleV1.manifest.layoutDigest)

      // Clean publish of V2 advances pointer cleanly and preserves V1 generation when pinned
      const p2 = publishValidatedLayoutBundle(bundleV2, tmp, {
        retainGenerations: 1,
        pinnedContentIds: [pointerV1.contentId],
      })
      expect(p2.ok).toBe(true)
      const readV2 = readLayoutBundle(tmp)
      expect(readV2.manifest.layoutDigest).toBe(bundleV2.manifest.layoutDigest)
      expect(validateLayoutBundle(readV2, snap).ok).toBe(true)
      expect(existsSync(join(tmp, pointerV1.generationDir, 'layout-manifest.json'))).toBe(true)

      // Publishing V3 with retainGenerations=1 and no pin keeps V3
      const bundleV3 = computeLayout(proj, { view: 'business', seed: 'patmail-v3', mode: 'canonical' })
      const p3 = publishValidatedLayoutBundle(bundleV3, tmp, { retainGenerations: 1 })
      expect(p3.ok).toBe(true)
      expect(readLayoutBundle(tmp).manifest.layoutDigest).toBe(bundleV3.manifest.layoutDigest)
      const pointerV3 = p3.pointer as unknown as PointerLike
      expect(existsSync(join(tmp, pointerV3.generationDir, 'layout-manifest.json'))).toBe(true)

      // Reject overlapping input/output directory
      const overlapDir = join(tmp, 'overlap')
      mkdirSync(overlapDir, { recursive: true })
      writeFileSync(join(overlapDir, 'manifest.json'), '{}', 'utf8')
      const overlapRes = publishValidatedLayoutBundle(bundleV1, overlapDir, { snapshotDir: tmp })
      expect(overlapRes.ok).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 60_000)

  it('A3.2: concurrent dual-writer publish keeps reader pinned to a complete valid generation', async () => {
    const snap = await getRealSnapshot()
    const proj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const bA = computeLayout(proj, { view: 'business', seed: 'conc-a', mode: 'canonical' })
    const bB = computeLayout(proj, { view: 'business', seed: 'conc-b', mode: 'canonical' })
    const tmp = mkdtempSync(join(tmpdir(), 'ocean-a3-conc-'))
    try {
      const fA = join(tmp, '.in-a.json')
      const fB = join(tmp, '.in-b.json')
      writeFileSync(fA, JSON.stringify(bA), 'utf8')
      writeFileSync(fB, JSON.stringify(bB), 'utf8')
      expect(publishValidatedLayoutBundle(bA, tmp).ok).toBe(true)

      const ioUrl = pathToFileURL(
        resolve(extRoot, 'scripts/architecture/knowledge-ocean/layout/ocean-layout-io.mjs'),
      ).href
      const runWriter = (inputPath: string) =>
        new Promise<number>(resolveCode => {
          const code = `import { readFileSync } from 'node:fs'; import { publishValidatedLayoutBundle } from ${JSON.stringify(ioUrl)}; const b = JSON.parse(readFileSync(${JSON.stringify(inputPath)}, 'utf8')); const r = publishValidatedLayoutBundle(b, ${JSON.stringify(tmp)}); process.exit(r.ok ? 0 : 1);`
          const child = spawn(process.execPath, ['--input-type=module', '-e', code])
          child.on('exit', c => resolveCode(c ?? 1))
        })

      const [cA, cB] = await Promise.all([runWriter(fA), runWriter(fB)])
      expect(cA).toBe(0)
      expect(cB).toBe(0)
      const finalBundle = readLayoutBundle(tmp)
      expect(validateLayoutBundle(finalBundle, snap).ok).toBe(true)
      expect([bA.manifest.layoutDigest, bB.manifest.layoutDigest]).toContain(finalBundle.manifest.layoutDigest)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 60_000)

  it('C18: synthetic added workflow and metric auto-appear in projection, layout, search, unit, and owner proof', () => {
    const snap = makeSharedAssetSnapshot(2)
    const evId = snap.evidence[0].id
    snap.graph.nodes.push(
      {
        id: 'workflow:syntheticNewFlow',
        kind: 'workflow',
        label: '合成新工作流',
        provenance: 'synthetic',
        workflowId: 'syntheticNewFlow',
        categoryId: 'cat-new',
        evidenceIds: [evId],
      },
      {
        id: 'metric:syntheticNewFlow:cases@v1',
        kind: 'metric',
        label: '合成处理案件数',
        unit: 'case',
        provenance: 'synthetic',
        evidenceIds: [evId],
      },
    )
    snap.graph.edges.push(
      {
        id: 'edge:calls:workflow:syntheticNewFlow->parser:src/shared/hub.ts#parse',
        from: 'workflow:syntheticNewFlow',
        to: 'parser:src/shared/hub.ts#parse',
        kind: 'calls',
        basis: 'synthetic',
        resolution: 'confirmed',
        evidenceIds: [evId],
      },
      {
        id: 'edge:measuredBy:workflow:syntheticNewFlow->metric:syntheticNewFlow:cases@v1',
        from: 'workflow:syntheticNewFlow',
        to: 'metric:syntheticNewFlow:cases@v1',
        kind: 'measuredBy',
        basis: 'synthetic',
        resolution: 'confirmed',
        evidenceIds: [evId],
      },
    )
    const proj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 200, maxAlternatives: 2 })
    const bundle = computeLayout(proj, { view: 'business', seed: 'c18-seed', mode: 'canonical' })
    const view = createOceanDomainView(bundle as unknown as DomainLayoutBundle)
    expect(view.categories).toContain('cat-new')
    expect(searchOceanNodes(view, '合成新工作流').some(n => n.id === 'workflow:syntheticNewFlow')).toBe(true)
    const metricNode = view.nodeById.get('metric:syntheticNewFlow:cases@v1')
    expect(metricNode?.unit).toBe('case')
    const sharedLink = bundle.projection.displayLinks.find(l => l.target === 'external:shared-lib')!
    const proof = view.getOwnerProof(sharedLink.id, 'workflow:syntheticNewFlow')
    expect(proof.status).toBe('verified')
    expect(proof.entry?.grade).toBe('confirmed')
  })

  it('A2.3: v2 invalid-layout-dangling-link example fails with DANGLING_DISPLAY_LINK and proof-store schema parses cleanly', () => {
    const schemaPath = join(repoRoot, 'docs/knowledge-ocean/contracts/proof-store.schema.json')
    const examplePath = join(repoRoot, 'docs/knowledge-ocean/contracts/examples/invalid-layout-dangling-link.json')
    const validMinPath = join(repoRoot, 'docs/knowledge-ocean/contracts/examples/valid-layout-minimal.json')
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as { $id?: string; type?: string }
    const dangling = JSON.parse(readFileSync(examplePath, 'utf8')) as OceanLayoutBundle
    const validMin = JSON.parse(readFileSync(validMinPath, 'utf8')) as { schemaVersion?: number }
    expect(schema.type).toBe('object')
    expect(validMin.schemaVersion).toBe(2)

    const check = validateLayoutBundle(dangling)
    expect(check.ok).toBe(false)
    const codes = check.errors.map(e => e.code)
    expect(codes).toContain('DANGLING_DISPLAY_LINK')
    expect(codes).not.toContain('LEGACY_SCHEMA_VERSION_UNSUPPORTED')
  })

  it('A2.4: Node readLayoutBundle enforces pointer digests and requested view consistency', async () => {
    const snap = await getRealSnapshot()
    const bizProj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const bizBundle = computeLayout(bizProj, { view: 'business', seed: 'ptr-parity', mode: 'canonical' })
    const tmp = mkdtempSync(join(tmpdir(), 'ocean-node-ptr-'))
    try {
      const pub = publishValidatedLayoutBundle(bizBundle, tmp)
      expect(pub.ok).toBe(true)
      expect(readLayoutBundle(tmp, { expectedView: 'business' }).manifest.view).toBe('business')
      expect(() => readLayoutBundle(tmp, { expectedView: 'engineering' })).toThrow(/VIEW_MISMATCH/)

      const ptrPath = join(tmp, 'current.json')
      const origPtr = JSON.parse(readFileSync(ptrPath, 'utf8')) as Record<string, unknown>

      // Missing projectionDigest / geometryDigest / layoutDigest
      for (const field of ['projectionDigest', 'geometryDigest', 'layoutDigest']) {
        const bad = { ...origPtr }
        delete bad[field]
        writeFileSync(ptrPath, JSON.stringify(bad), 'utf8')
        expect(() => readLayoutBundle(tmp)).toThrow(/INVALID_GENERATION_POINTER/)
      }

      // Pointer claims engineering, generation dir holds business bundle
      writeFileSync(ptrPath, JSON.stringify({ ...origPtr, view: 'engineering' }), 'utf8')
      expect(() => readLayoutBundle(tmp, { expectedView: 'engineering' })).toThrow(/VIEW_MISMATCH/)

      // Same contentId, mutated layoutDigest
      writeFileSync(ptrPath, JSON.stringify({ ...origPtr, layoutDigest: '0'.repeat(64) }), 'utf8')
      expect(() => readLayoutBundle(tmp)).toThrow(/POINTER_DIGEST_MISMATCH/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 60_000)
})
