import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build as viteBuild } from 'vite'
import { describe, expect, it } from 'vitest'
import {
  TRAVERSABLE_EDGE_KINDS,
  analyzeAssetImpact,
  analyzeEdgeCallsiteImpact,
  createGraphImpactIndex,
  verifyImpactReport,
  verifyImpactWitness,
  type ImpactEvidenceLike,
  type ImpactGraphLike,
} from '../../../src/knowledge-ocean/ocean-impact-core.mjs'
import {
  analyzeSingleAssetImpact,
  compareImpactBetweenSnapshots,
  renderImpactMarkdown,
  verifyImpactReportIntegrity,
  writeImpactArtifacts,
} from '../../../scripts/architecture/knowledge-ocean/ocean-impact.mjs'
import { canonicalJson, sha256Hex } from '../../../scripts/architecture/knowledge-ocean/ocean-privacy.mjs'
import {
  computeSnapshotDigest,
  type OceanEdge,
  type OceanEvidence,
  type OceanNode,
} from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'

const EXT_ROOT = resolve(import.meta.dirname, '../../..')
const REPO_ROOT = resolve(EXT_ROOT, '..')
const CLI_PATH = join(EXT_ROOT, 'scripts/architecture/knowledge-ocean/ocean-impact-cli.mjs')
const REAL_SNAPSHOT_DIR = join(REPO_ROOT, 'artifacts/knowledge-ocean')

function evId(n: number): string {
  return `ev:${String(n).padStart(12, '0')}`
}

function makeEvidence(id: string, repoRelativePath: string, lineStart = 1): OceanEvidence {
  return {
    id,
    sourceKind: 'source-file',
    repoRelativePath,
    symbol: id,
    lineStart,
    lineEnd: lineStart,
    extractor: 'test',
  }
}

function makeSnapshot({
  sourceCommit,
  catalogDigest = 'cat-v1',
  nodes,
  edges,
  evidence,
}: {
  sourceCommit: string
  catalogDigest?: string
  nodes: OceanNode[]
  edges: OceanEdge[]
  evidence: OceanEvidence[]
}) {
  const manifestCore = {
    schemaVersion: 1 as const,
    generatorVersion: '14.4.0',
    sourceCommit,
    catalogDigest,
    scope: { rootMode: 'full' as const, moduleScanRoots: ['patmail-extension/src'], boundaryOnlyRoots: [] },
    counts: { nodes: nodes.length, edges: edges.length, evidence: evidence.length, diagnostics: 0 },
    coverage: { scannedFiles: nodes.length, skippedFiles: 0, failedFiles: 0, unresolvedCount: 0 },
  }
  const contentDigest = computeSnapshotDigest({ manifestCore, graph: { nodes, edges }, evidence, diagnostics: [] })
  return {
    manifest: { ...manifestCore, contentDigest },
    graph: { nodes, edges },
    evidence,
    diagnostics: [],
  }
}

function runCli(args: string[]) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, stdout, stderr: '' }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    }
  }
}

function bruteForceReachableWorkflows(graph: ImpactGraphLike, targetId: string, confirmedOnly: boolean): string[] {
  const reverse = new Map<string, string[]>()
  for (const edge of graph.edges) {
    if (!TRAVERSABLE_EDGE_KINDS.has(edge.kind)) continue
    if (confirmedOnly && edge.resolution !== 'confirmed') continue
    if (!confirmedOnly && edge.resolution !== 'confirmed' && edge.resolution !== 'conditional') continue
    const list = reverse.get(edge.to) ?? []
    list.push(edge.from)
    reverse.set(edge.to, list)
  }
  const seen = new Set<string>([targetId])
  const queue = [targetId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const prev of reverse.get(cur) ?? []) {
      if (!seen.has(prev)) {
        seen.add(prev)
        queue.push(prev)
      }
    }
  }
  return graph.nodes
    .filter(n => n.kind === 'workflow' && seen.has(n.id))
    .map(n => n.id)
    .sort()
}

describe('Phase 14.4-A3/A4 credible reverse-impact engine & CLI (I04-I12)', () => {
  it('matches a brute-force oracle: long confirmed beats short conditional, cycles, diamonds, candidate excluded (I05)', () => {
    const graph: ImpactGraphLike = {
      nodes: [
        { id: 'external:lib', kind: 'external' },
        { id: 'module:a', kind: 'module' },
        { id: 'module:b', kind: 'module' },
        { id: 'module:c', kind: 'module' },
        { id: 'module:d', kind: 'module' },
        { id: 'module:cycle', kind: 'module' },
        { id: 'workflow:wf1', kind: 'workflow' },
        { id: 'workflow:wf2', kind: 'workflow' },
        { id: 'workflow:wf3', kind: 'workflow' },
      ],
      edges: [
        // wf1 has a SHORT conditional path AND a LONGER confirmed path -> MUST be classified confirmed!
        {
          id: 'e-cond-short',
          from: 'workflow:wf1',
          to: 'external:lib',
          kind: 'imports',
          resolution: 'conditional',
          branch: 'chrome108',
          evidenceIds: [evId(1)],
        },
        {
          id: 'e-c1',
          from: 'module:a',
          to: 'external:lib',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(2)],
        },
        {
          id: 'e-c2',
          from: 'module:d',
          to: 'module:a',
          kind: 'calls',
          resolution: 'confirmed',
          evidenceIds: [evId(3)],
        },
        {
          id: 'e-c3',
          from: 'workflow:wf1',
          to: 'module:d',
          kind: 'opensEntry',
          resolution: 'confirmed',
          evidenceIds: [evId(4)],
        },
        // wf2 is conditional-only
        {
          id: 'e3',
          from: 'module:b',
          to: 'external:lib',
          kind: 'imports',
          resolution: 'conditional',
          branch: 'feature_flag',
          evidenceIds: [evId(5)],
        },
        {
          id: 'e4',
          from: 'workflow:wf2',
          to: 'module:b',
          kind: 'calls',
          resolution: 'confirmed',
          evidenceIds: [evId(6)],
        },
        // Cycle back into module:a
        {
          id: 'e5',
          from: 'module:cycle',
          to: 'module:a',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(7)],
        },
        {
          id: 'e6',
          from: 'module:a',
          to: 'module:cycle',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(8)],
        },
        // Candidate/unresolved edge must never enter credible workflow counts
        {
          id: 'e7',
          from: 'module:c',
          to: 'external:lib',
          kind: 'calls',
          resolution: 'candidate',
          evidenceIds: [evId(9)],
        },
        {
          id: 'e8',
          from: 'workflow:wf3',
          to: 'module:c',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(10)],
        },
      ],
    }
    const evidence = Array.from({ length: 10 }, (_, i) =>
      makeEvidence(evId(i + 1), 'patmail-extension/src/x.ts', i + 1),
    )
    const index = createGraphImpactIndex(graph, evidence)
    const report = analyzeAssetImpact(index, 'external:lib', {
      maxDepth: 10,
      maxVisitedNodes: 100,
      maxInspectedEdges: 100,
    })

    expect(report.confirmedWorkflowIds).toEqual(bruteForceReachableWorkflows(graph, 'external:lib', true))
    expect(report.allCredibleWorkflowIds).toEqual(bruteForceReachableWorkflows(graph, 'external:lib', false))
    expect(report.confirmedWorkflowIds).toEqual(['workflow:wf1'])
    expect(report.conditionalOnlyWorkflowIds).toEqual(['workflow:wf2'])
    expect(report.unverifiedWorkflowIds).toEqual(['workflow:wf3'])
    expect(report.targetStatus).toBe('credible_impact')
    expect(report.coverage).toBe('complete')

    const wf1Witness = report.witnesses.find(w => w.workflowId === 'workflow:wf1')
    expect(wf1Witness?.grade).toBe('confirmed')
    for (const witness of report.witnesses) {
      expect(verifyImpactWitness(index, witness).ok).toBe(true)
    }
  })

  it('excludes reExports, contains, measuredBy, observed, unknown, and importsType (unless enabled) (I06)', () => {
    const graph: ImpactGraphLike = {
      nodes: [
        { id: 'module:target', kind: 'module' },
        { id: 'module:typeUser', kind: 'module' },
        { id: 'module:typeCand', kind: 'module' },
        { id: 'module:reExporter', kind: 'module' },
        { id: 'workflow:wfType', kind: 'workflow' },
        { id: 'workflow:wfTypeCand', kind: 'workflow' },
        { id: 'workflow:wfReExport', kind: 'workflow' },
        { id: 'workflow:wfMeta', kind: 'workflow' },
        { id: 'workflow:wfObs', kind: 'workflow' },
        { id: 'workflow:wfUnknown', kind: 'workflow' },
      ],
      edges: [
        {
          id: 'e-type',
          from: 'module:typeUser',
          to: 'module:target',
          kind: 'importsType',
          resolution: 'confirmed',
          evidenceIds: [evId(1)],
        },
        {
          id: 'e-type-wf',
          from: 'workflow:wfType',
          to: 'module:typeUser',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(2)],
        },
        {
          id: 'e-type-cand',
          from: 'module:typeCand',
          to: 'module:target',
          kind: 'importsType',
          resolution: 'candidate',
          evidenceIds: [evId(3)],
        },
        {
          id: 'e-type-cand-wf',
          from: 'workflow:wfTypeCand',
          to: 'module:typeCand',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(4)],
        },
        {
          id: 'e-reexport',
          from: 'module:reExporter',
          to: 'module:target',
          kind: 'reExports',
          resolution: 'confirmed',
          evidenceIds: [evId(5)],
        },
        {
          id: 'e-reexport-wf',
          from: 'workflow:wfReExport',
          to: 'module:reExporter',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(6)],
        },
        {
          id: 'e-contains',
          from: 'workflow:wfMeta',
          to: 'module:target',
          kind: 'contains',
          resolution: 'confirmed',
          evidenceIds: [evId(7)],
        },
        {
          id: 'e-obs',
          from: 'workflow:wfObs',
          to: 'module:target',
          kind: 'observed',
          resolution: 'confirmed',
          evidenceIds: [evId(8)],
        },
        {
          id: 'e-unknown',
          from: 'workflow:wfUnknown',
          to: 'module:target',
          kind: 'futureEdgeKind',
          resolution: 'confirmed',
          evidenceIds: [evId(9)],
        },
      ],
    }
    const index = createGraphImpactIndex(graph, [])
    const defaultReport = analyzeAssetImpact(index, 'module:target')
    expect(defaultReport.allCredibleWorkflowIds).toEqual([])
    expect(defaultReport.typeOnlyWorkflowIds).toEqual(['workflow:wfType'])
    expect(defaultReport.unverifiedWorkflowIds).toEqual([])

    const withTypes = analyzeAssetImpact(index, 'module:target', { includeTypeOnly: true })
    expect(withTypes.allCredibleWorkflowIds).toEqual(['workflow:wfType'])
    expect(withTypes.unverifiedWorkflowIds).toEqual(['workflow:wfTypeCand'])
  })

  it('respects exact N-1 / N / N+1 depth, node, edge, witness budgets and keeps target statuses distinct (I07, I08)', () => {
    const graph: ImpactGraphLike = {
      nodes: [
        { id: 'module:leaf', kind: 'module' },
        { id: 'module:mid', kind: 'module' },
        { id: 'module:mid2', kind: 'module' },
        { id: 'module:isolated', kind: 'module' },
        { id: 'module:cand', kind: 'module' },
        { id: 'workflow:wf', kind: 'workflow' },
        { id: 'workflow:wfCand', kind: 'workflow' },
      ],
      edges: [
        {
          id: 'e1',
          from: 'module:mid',
          to: 'module:leaf',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(1)],
        },
        {
          id: 'e2',
          from: 'workflow:wf',
          to: 'module:mid',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(2)],
        },
        {
          id: 'e2b',
          from: 'module:mid2',
          to: 'module:leaf',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(3)],
        },
        {
          id: 'e2c',
          from: 'workflow:wf',
          to: 'module:mid2',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(4)],
        },
        {
          id: 'e3',
          from: 'workflow:wfCand',
          to: 'module:cand',
          kind: 'calls',
          resolution: 'unresolved',
          evidenceIds: [evId(5)],
        },
      ],
    }
    const index = createGraphImpactIndex(graph, [])

    expect(analyzeAssetImpact(index, 'module:missing').targetStatus).toBe('unknown_target')
    expect(analyzeAssetImpact(index, 'module:isolated').targetStatus).toBe('isolated_no_references')
    expect(analyzeAssetImpact(index, 'module:cand').targetStatus).toBe('candidate_only')

    // Exact N-1 / N / N+1 depth budgets (wf is at distance 2)
    const d1 = analyzeAssetImpact(index, 'module:leaf', { maxDepth: 1 })
    expect(d1.coverage).toBe('partial')
    expect(d1.targetStatus).toBe('budget_limited')
    expect(d1.allCredibleWorkflowIds).toEqual([])
    expect(d1.unverifiedWorkflowIds).toEqual([]) // must NOT leak confirmed wf!
    expect(d1.typeOnlyWorkflowIds).toEqual([])

    const d2 = analyzeAssetImpact(index, 'module:leaf', { maxDepth: 2 })
    expect(d2.coverage).toBe('complete')
    expect(d2.allCredibleWorkflowIds).toEqual(['workflow:wf'])
    expect(d2.targetStatus).toBe('credible_impact')

    // Witness truncation is independent of coverage
    const w1 = analyzeAssetImpact(index, 'module:leaf', { maxDepth: 2, maxWitnessesPerWorkflow: 1, maxDrawLinks: 1 })
    expect(w1.coverage).toBe('complete')
    expect(w1.witnesses).toHaveLength(1)
    expect(w1.witnessesTruncated).toBe(true)
    expect(w1.omittedWitnessCount).toBe(1)

    const w2 = analyzeAssetImpact(index, 'module:leaf', { maxDepth: 2, maxWitnessesPerWorkflow: 2 })
    expect(w2.witnesses).toHaveLength(2)
    expect(w2.witnessesTruncated).toBe(false)

    // Exact visited-node & edge budgets
    const nLimit = analyzeAssetImpact(index, 'module:leaf', { maxVisitedNodes: 2 })
    expect(nLimit.coverage).toBe('partial')
    expect(nLimit.reasons).toContain('node_budget')

    const eLimit = analyzeAssetImpact(index, 'module:leaf', { maxInspectedEdges: 1 })
    expect(eLimit.coverage).toBe('partial')
    expect(eLimit.reasons).toContain('edge_budget')
  })

  it('isolates confirmed and conditional callsite edges and catches witness tampering (I04, I09)', () => {
    const graph: ImpactGraphLike = {
      nodes: [
        { id: 'module:callee', kind: 'module' },
        { id: 'module:callerA', kind: 'module' },
        { id: 'module:callerB', kind: 'module' },
        { id: 'workflow:wfA', kind: 'workflow' },
        { id: 'workflow:wfB', kind: 'workflow' },
      ],
      edges: [
        {
          id: 'eA',
          from: 'module:callerA',
          to: 'module:callee',
          kind: 'calls',
          resolution: 'confirmed',
          evidenceIds: [evId(1)],
        },
        {
          id: 'eB',
          from: 'module:callerB',
          to: 'module:callee',
          kind: 'calls',
          resolution: 'conditional',
          branch: 'win32',
          evidenceIds: [evId(2)],
        },
        {
          id: 'eWfA',
          from: 'workflow:wfA',
          to: 'module:callerA',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(3)],
        },
        {
          id: 'eWfB',
          from: 'workflow:wfB',
          to: 'module:callerB',
          kind: 'imports',
          resolution: 'confirmed',
          evidenceIds: [evId(4)],
        },
      ],
    }
    const evidence = [1, 2, 3, 4].map(n => makeEvidence(evId(n), 'patmail-extension/src/x.ts', n))
    const index = createGraphImpactIndex(graph, evidence)

    const callsiteA = analyzeEdgeCallsiteImpact(index, graph.edges[0])
    expect(callsiteA.confirmedWorkflowIds).toEqual(['workflow:wfA'])
    expect(callsiteA.conditionalOnlyWorkflowIds).toEqual([])

    // Conditional callsite MUST NEVER appear in confirmedWorkflowIds even when upstream edge is confirmed!
    const callsiteB = analyzeEdgeCallsiteImpact(index, graph.edges[1])
    expect(callsiteB.confirmedWorkflowIds).toEqual([])
    expect(callsiteB.conditionalOnlyWorkflowIds).toEqual(['workflow:wfB'])
    expect(verifyImpactWitness(index, callsiteB.witnesses[0]).ok).toBe(true)

    const witness = callsiteA.witnesses[0]
    expect(verifyImpactWitness(index, witness).ok).toBe(true)
    expect(verifyImpactWitness(index, { ...witness, edgeIds: ['eB', 'eWfB'] }).ok).toBe(false)
    expect(verifyImpactWitness(index, { ...witness, side: 'other' as 'base' }).ok).toBe(false)
    expect(
      verifyImpactWitness(index, {
        ...witness,
        evidenceByEdge: { ...witness.evidenceByEdge, eA: [evId(2)] }, // exists in snapshot, NOT attached to eA!
      }).errors.some(e => e.code === 'WITNESS_UNBOUND_EVIDENCE'),
    ).toBe(true)
  })

  it('tracks deleted edges from base snapshot, guarantees determinism, and leaks no absolute paths (I11, I12)', () => {
    const ev = makeEvidence(evId(1), 'patmail-extension/src/wf.ts', 1)
    const nodes: OceanNode[] = [
      { id: 'module:shared', kind: 'module', label: 'shared', provenance: 'static-ast', repoRelativePath: ev.repoRelativePath, evidenceIds: [ev.id] },
      { id: 'entry:alpha', kind: 'entry', label: 'alphaEntry', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'workflow:alpha', kind: 'workflow', label: 'alpha', provenance: 'static-ast', evidenceIds: [ev.id] },
    ]
    const openEdge: OceanEdge = {
      id: 'e:open',
      from: 'workflow:alpha',
      to: 'entry:alpha',
      kind: 'opensEntry',
      resolution: 'confirmed',
      basis: 'static-import',
      evidenceIds: [ev.id],
    }
    const baseEdge: OceanEdge = {
      id: 'e:shared',
      from: 'entry:alpha',
      to: 'module:shared',
      kind: 'loads',
      resolution: 'confirmed',
      basis: 'static-import',
      evidenceIds: [ev.id],
    }
    const base = makeSnapshot({ sourceCommit: 'a'.repeat(40), nodes, edges: [openEdge, baseEdge], evidence: [ev] })
    const head = makeSnapshot({ sourceCommit: 'b'.repeat(40), nodes, edges: [openEdge], evidence: [ev] })

    const r1 = compareImpactBetweenSnapshots(base, head, { fileAnalysisMode: 'graph_only' })
    const shuffledHead = makeSnapshot({
      sourceCommit: 'b'.repeat(40),
      nodes: [...nodes].reverse(),
      edges: [openEdge],
      evidence: [ev],
    })
    const r2 = compareImpactBetweenSnapshots(base, shuffledHead, { fileAnalysisMode: 'graph_only' })

    // Semantic analysis outputs are order-independent even when raw snapshot node order is reversed
    expect(r1.seeds).toEqual(r2.seeds)
    expect(r1.seedImpacts).toEqual(r2.seedImpacts)
    expect(r1.byWorkflow).toEqual(r2.byWorkflow)
    const idxA = createGraphImpactIndex(base.graph as unknown as ImpactGraphLike, base.evidence)
    const idxB = createGraphImpactIndex(
      { nodes: [...base.graph.nodes].reverse(), edges: [...base.graph.edges].reverse() } as unknown as ImpactGraphLike,
      base.evidence,
    )
    expect(analyzeAssetImpact(idxA, 'module:shared')).toEqual(analyzeAssetImpact(idxB, 'module:shared'))
    const md = renderImpactMarkdown(r1)
    expect(md).not.toMatch(/[A-Za-z]:\\|\/Users\/|\/home\//)
    expect(JSON.stringify(r1)).not.toMatch(/[A-Za-z]:\\Users|\\Desktop\\|\/home\//)
    expect(verifyImpactReportIntegrity(r1, { baseSnapshot: base, headSnapshot: head }).ok).toBe(true)
    expect(
      Array.isArray(r1.byWorkflow) &&
        r1.byWorkflow.some((w: { workflowId: string }) => w.workflowId === 'workflow:alpha'),
    ).toBe(true)

    const removed = (r1.seedImpacts as Array<{ kind: string; presence: string }>).find(s => s.kind === 'edge_removed')
    expect(removed?.presence).toBe('only_in_base')

    // Tampered duplicate byWorkflow row must be caught
    const dupReport = { ...r1, byWorkflow: [...(r1.byWorkflow as unknown[]), (r1.byWorkflow as unknown[])[0]] }
    expect(verifyImpactReport(dupReport).errors.some(e => e.code === 'DUPLICATE_WORKFLOW_ROW')).toBe(true)
  })

  it('supports CLI exit codes 0, 2, 3, 4 cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocean-impact-cli-'))
    try {
      const ev = makeEvidence(evId(1), 'patmail-extension/src/wf.ts', 1)
      const snap = makeSnapshot({
        sourceCommit: 'c'.repeat(40),
        nodes: [
          { id: 'module:leaf', kind: 'module', label: 'leaf', provenance: 'static-ast', evidenceIds: [ev.id] },
          { id: 'entry:alpha', kind: 'entry', label: 'alphaEntry', provenance: 'static-ast', evidenceIds: [ev.id] },
          { id: 'workflow:alpha', kind: 'workflow', label: 'alpha', provenance: 'static-ast', evidenceIds: [ev.id] },
        ],
        edges: [
          {
            id: 'e1',
            from: 'entry:alpha',
            to: 'module:leaf',
            kind: 'loads',
            resolution: 'confirmed',
            basis: 'static-import',
            evidenceIds: [ev.id],
          },
          {
            id: 'e2',
            from: 'workflow:alpha',
            to: 'entry:alpha',
            kind: 'opensEntry',
            resolution: 'confirmed',
            basis: 'static-import',
            evidenceIds: [ev.id],
          },
        ],
        evidence: [ev],
      })
      const snapDir = join(dir, 'snap')
      const outDir = join(dir, 'out')
      mkdirSync(snapDir, { recursive: true })
      writeFileSync(join(snapDir, 'manifest.json'), JSON.stringify(snap.manifest))
      writeFileSync(join(snapDir, 'graph.json'), JSON.stringify(snap.graph))
      writeFileSync(join(snapDir, 'evidence.json'), JSON.stringify(snap.evidence))
      writeFileSync(join(snapDir, 'diagnostics.json'), JSON.stringify([]))

      // Exit 0: valid asset query
      expect(runCli(['asset', 'module:leaf', '--in', snapDir, '--json']).status).toBe(0)
      // Exit 2: missing args
      expect(runCli(['asset']).status).toBe(2)
      // Exit 4: strict-complete on depth=1 truncated graph
      expect(runCli(['asset', 'module:leaf', '--in', snapDir, '--max-depth', '1', '--strict-complete']).status).toBe(4)

      // Exit 0 verify valid report, Exit 3 verify tampered report
      const report = compareImpactBetweenSnapshots(snap, snap, { fileAnalysisMode: 'graph_only' })
      writeImpactArtifacts(report, outDir, { mode: 'compare' })
      expect(runCli(['verify', '--in', outDir, '--base', snapDir, '--head', snapDir]).status).toBe(0)
      const tampered = { ...report, reportDigest: '0'.repeat(64) }
      const tamperedPath = join(dir, 'tampered.json')
      writeFileSync(tamperedPath, JSON.stringify(tampered))
      expect(runCli(['verify', '--in', tamperedPath, '--base', snapDir, '--head', snapDir]).status).toBe(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('builds ocean-impact-core.mjs cleanly for Chrome 108 browser targets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocean-impact-c108-'))
    try {
      const entry = join(dir, 'entry.js')
      writeFileSync(
        entry,
        `import { createGraphImpactIndex, analyzeAssetImpact } from ${JSON.stringify(join(EXT_ROOT, 'src/knowledge-ocean/ocean-impact-core.mjs'))}; export { createGraphImpactIndex, analyzeAssetImpact };`,
      )
      await viteBuild({
        configFile: false,
        root: dir,
        logLevel: 'silent',
        build: {
          target: 'chrome108',
          lib: { entry, formats: ['es'], fileName: 'bundle' },
        },
      })
      const built = pathToFileURL(join(dir, 'dist/bundle.js')).href
      expect(built.endsWith('bundle.js')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!existsSync(join(REAL_SNAPSHOT_DIR, 'graph.json')))(
    'reproduces exact I10 counts on the generated knowledge-ocean snapshot',
    () => {
      const graph = JSON.parse(readFileSync(join(REAL_SNAPSHOT_DIR, 'graph.json'), 'utf8')) as ImpactGraphLike
      const evidence = JSON.parse(
        readFileSync(join(REAL_SNAPSHOT_DIR, 'evidence.json'), 'utf8'),
      ) as ImpactEvidenceLike[]
      const index = createGraphImpactIndex(graph, evidence)

      const pdfjs = analyzeAssetImpact(index, 'external:pdfjs-dist/legacy/build/pdf.mjs')
      expect([pdfjs.directReferrerCount, pdfjs.allCredibleWorkflowIds.length]).toEqual([3, 3])
      expect(pdfjs.allCredibleWorkflowIds).toEqual([
        'workflow:lawArticleRemarks',
        'workflow:publicationIntake',
        'workflow:qihu360Workspace',
      ])

      const fileManage = analyzeAssetImpact(index, 'module:src/app/components/FileManageMail.vue')
      expect([fileManage.directReferrerCount, fileManage.allCredibleWorkflowIds.length]).toEqual([2, 3])
      expect(fileManage.allCredibleWorkflowIds).toEqual([
        'workflow:file-manage',
        'workflow:pct-pengcheng',
        'workflow:pct-reminder',
      ])

      const feeReduce = analyzeAssetImpact(index, 'module:src/app/pages/FeeReduceWorkflowPage.vue')
      expect([feeReduce.directReferrerCount, feeReduce.allCredibleWorkflowIds.length]).toEqual([2, 1])
      expect(feeReduce.allCredibleWorkflowIds).toEqual(['workflow:feeReduce'])

      const indexedDb = analyzeAssetImpact(index, 'module:src/telemetry/persistence/indexed-db.ts')
      expect([indexedDb.directReferrerCount, indexedDb.allCredibleWorkflowIds.length]).toEqual([5, 19])

      // Verify projection parity against built business & engineering v2 bundles when present
      const oceanDist = join(EXT_ROOT, 'dist/assets/knowledge-ocean')
      for (const view of ['business', 'engineering'] as const) {
        const currentFile = join(oceanDist, view, 'current.json')
        if (!existsSync(currentFile)) continue
        const current = JSON.parse(readFileSync(currentFile, 'utf8')) as { contentId: string }
        const projFile = join(oceanDist, view, 'gens', current.contentId, 'projection.json')
        expect(existsSync(projFile)).toBe(true)
        const proj = JSON.parse(readFileSync(projFile, 'utf8')) as {
          assetIndex?: Record<string, { directReferenceCount: number; reverseWorkflowIds: string[] }>
        }
        const pdfEntry = proj.assetIndex?.['external:pdfjs-dist/legacy/build/pdf.mjs']
        expect(pdfEntry?.directReferenceCount).toBe(3)
        expect(pdfEntry?.reverseWorkflowIds).toEqual(pdfjs.allCredibleWorkflowIds)
      }
    },
  )

  it('R1: separates excluded edges, type-only imports, unverified candidates, and missing edges from coverage gaps', () => {
    const graph: ImpactGraphLike = {
      nodes: [
        { id: 'module:m', kind: 'module' },
        { id: 'symbol:s', kind: 'symbol' },
        { id: 'module:t', kind: 'module' },
      ],
      edges: [
        { id: 'e:contains', from: 'module:m', to: 'symbol:s', kind: 'contains', resolution: 'confirmed', evidenceIds: [evId(1)] },
        { id: 'e:type', from: 'module:m', to: 'module:t', kind: 'importsType', resolution: 'confirmed', evidenceIds: [evId(2)] },
        { id: 'e:cand', from: 'module:m', to: 'module:t', kind: 'imports', resolution: 'candidate', evidenceIds: [evId(3)] },
      ],
    }
    const index = createGraphImpactIndex(graph, [])

    const c = analyzeEdgeCallsiteImpact(index, graph.edges[0])
    expect(c).toMatchObject({
      disposition: 'excluded_non_traversable',
      targetStatus: 'excluded_by_rule',
      coverage: 'complete',
      reasons: [],
      exclusionReason: 'non_traversable_edge_kind:contains',
    })

    const ty = analyzeEdgeCallsiteImpact(index, graph.edges[1])
    expect(ty).toMatchObject({
      disposition: 'excluded_type_only',
      targetStatus: 'excluded_type_only',
      coverage: 'complete',
      reasons: [],
      exclusionReason: 'type_only_import',
    })

    const tyIncluded = analyzeEdgeCallsiteImpact(index, graph.edges[1], { includeTypeOnly: true })
    expect(tyIncluded.disposition).toBe('analyzed')
    expect(tyIncluded.typeDependencyAnalyzed).toBe(true)

    const cand = analyzeEdgeCallsiteImpact(index, graph.edges[2])
    expect(cand).toMatchObject({
      disposition: 'unverified_candidate',
      targetStatus: 'candidate_only',
      coverage: 'complete',
      reasons: [],
      exclusionReason: 'edge_resolution_candidate',
    })

    const missing = analyzeEdgeCallsiteImpact(index, {
      id: 'e:missing',
      from: 'module:nope',
      to: 'module:t',
      kind: 'imports',
      resolution: 'confirmed',
    })
    expect(missing).toMatchObject({
      disposition: 'target_missing',
      targetStatus: 'unknown_target',
      coverage: 'unavailable',
      reasons: ['edge_missing_or_invalid'],
    })
  })

  it('R1: accounts for excludedChanges and enforces per-workflow side honesty under partial head coverage', () => {
    const ev = makeEvidence(evId(1), 'patmail-extension/src/shared.ts', 1)
    const nodes: OceanNode[] = [
      { id: 'module:shared', kind: 'module', label: 'shared', provenance: 'static-ast', repoRelativePath: ev.repoRelativePath, evidenceIds: [ev.id] },
      { id: 'module:other', kind: 'module', label: 'other', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'entry:e1', kind: 'entry', label: 'e1', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'entry:e2', kind: 'entry', label: 'e2', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'entry:e3', kind: 'entry', label: 'e3', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'workflow:wf1', kind: 'workflow', label: 'wf1', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'workflow:wf2', kind: 'workflow', label: 'wf2', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'workflow:wf3', kind: 'workflow', label: 'wf3', provenance: 'static-ast', evidenceIds: [ev.id] },
    ]
    const baseEdges: OceanEdge[] = [
      { id: 'e:w1', from: 'workflow:wf1', to: 'entry:e1', kind: 'opensEntry', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:w2', from: 'workflow:wf2', to: 'entry:e2', kind: 'opensEntry', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:1s', from: 'entry:e1', to: 'module:shared', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:2s', from: 'entry:e2', to: 'module:shared', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
    ]
    const headEdges: OceanEdge[] = [
      { id: 'e:w2', from: 'workflow:wf2', to: 'entry:e2', kind: 'opensEntry', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:w3', from: 'workflow:wf3', to: 'entry:e3', kind: 'opensEntry', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:2s', from: 'entry:e2', to: 'module:shared', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:3s', from: 'entry:e3', to: 'module:shared', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:type', from: 'module:other', to: 'module:shared', kind: 'importsType', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
    ]
    const base = makeSnapshot({ sourceCommit: 'a'.repeat(40), nodes, edges: baseEdges, evidence: [ev] })
    const head = makeSnapshot({ sourceCommit: 'b'.repeat(40), nodes, edges: headEdges, evidence: [ev] })

    const full = compareImpactBetweenSnapshots(base, head, {
      fileChanges: [{ status: 'modified', rawStatus: 'M', path: 'patmail-extension/src/shared.ts' }],
      fileAnalysisMode: 'manifest',
    })
    expect(verifyImpactReportIntegrity(full, { baseSnapshot: base, headSnapshot: head }).ok).toBe(true)
    const excluded = full.excludedChanges as Array<{ edgeKind: string; disposition: string }>
    expect(excluded.some(e => e.edgeKind === 'importsType' && e.disposition === 'excluded_type_only')).toBe(true)

    const accounting = full.seedAccounting as {
      totalSeeds: number
      analyzedCredible: number
      analyzedZeroCredible: number
      excludedByRule: number
      excludedTypeOnly: number
      unverifiedCandidate: number
      partialOrUnavailable: number
    }
    expect(
      accounting.analyzedCredible +
        accounting.analyzedZeroCredible +
        accounting.excludedByRule +
        accounting.excludedTypeOnly +
        accounting.unverifiedCandidate +
        accounting.partialOrUnavailable,
    ).toBe(accounting.totalSeeds)

    const fileSeedId = 'seed:file_module_modified:patmail-extension/src/shared.ts'
    const wfRows = full.byWorkflow as Array<{ workflowId: string; reasons: Array<{ seedId: string; side: string }> }>
    const sideOf = (wfId: string) => wfRows.find(w => w.workflowId === wfId)?.reasons.find(r => r.seedId === fileSeedId)?.side
    expect(sideOf('workflow:wf1')).toBe('base_only')
    expect(sideOf('workflow:wf2')).toBe('both')
    expect(sideOf('workflow:wf3')).toBe('head_only')

    // Under maxDepth=1, head is truncated (partial) -> wf1 MUST be insufficient_evidence, never base_only!
    const partial = compareImpactBetweenSnapshots(base, head, {
      fileChanges: [{ status: 'modified', rawStatus: 'M', path: 'patmail-extension/src/shared.ts' }],
      fileAnalysisMode: 'manifest',
      maxDepth: 1,
    })
    expect(verifyImpactReportIntegrity(partial, { baseSnapshot: base, headSnapshot: head }).ok).toBe(true)
    expect(partial.byWorkflow).toBeDefined()
    expect(
      (partial.seedImpacts as Array<{ seedId: string; presence: string }>).find(s => s.seedId === fileSeedId)?.presence,
    ).toBe('insufficient_evidence')
  })

  it('R2: rejects damaged snapshots across all entrypoints while preserving valid isolated nodes', () => {
    const ev = makeEvidence(evId(1), 'patmail-extension/src/iso.ts', 1)
    const nodes: OceanNode[] = [
      { id: 'module:iso', kind: 'module', label: 'iso', provenance: 'static-ast', repoRelativePath: ev.repoRelativePath, evidenceIds: [ev.id] },
      { id: 'module:a', kind: 'module', label: 'a', provenance: 'static-ast', evidenceIds: [ev.id] },
    ]
    const edges: OceanEdge[] = [
      { id: 'e:a-iso', from: 'module:a', to: 'module:iso', kind: 'imports', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
    ]
    const validIsolated = makeSnapshot({
      sourceCommit: 'c'.repeat(40),
      nodes: [nodes[0]],
      edges: [],
      evidence: [ev],
    })
    const isoReport = analyzeSingleAssetImpact(validIsolated, 'module:iso')
    const isoScope = isoReport.scope as { targetStatus: string; coverage: string }
    expect(isoScope.targetStatus).toBe('isolated_no_references')
    expect(isoScope.coverage).toBe('complete')

    const validSnap = makeSnapshot({ sourceCommit: 'd'.repeat(40), nodes, edges, evidence: [ev] })
    const damagedSnap = structuredClone(validSnap)
    // Remove an edge without updating manifest digest/counts (simulates C4)
    damagedSnap.graph.edges = []

    expect(() => analyzeSingleAssetImpact(damagedSnap, 'module:iso')).toThrow(/SNAPSHOT_VALIDATION_FAILED|validation failed/i)
    expect(() => compareImpactBetweenSnapshots(validSnap, damagedSnap)).toThrow(/SNAPSHOT_VALIDATION_FAILED|validation failed/i)
    const validReport = compareImpactBetweenSnapshots(validSnap, validSnap)
    const verifyDamaged = verifyImpactReportIntegrity(validReport, { baseSnapshot: validSnap, headSnapshot: damagedSnap })
    expect(verifyDamaged.ok).toBe(false)
    expect(verifyDamaged.errors.some(e => e.code.startsWith('HEAD_SNAPSHOT_INVALID:'))).toBe(true)

    const tmp = mkdtempSync(join(tmpdir(), 'ko-r2-cli-'))
    try {
      const snapDir = join(tmp, 'damaged')
      mkdirSync(snapDir, { recursive: true })
      writeFileSync(join(snapDir, 'manifest.json'), JSON.stringify(damagedSnap.manifest, null, 2))
      writeFileSync(join(snapDir, 'graph.json'), JSON.stringify(damagedSnap.graph, null, 2))
      writeFileSync(join(snapDir, 'evidence.json'), JSON.stringify(damagedSnap.evidence, null, 2))
      writeFileSync(join(snapDir, 'diagnostics.json'), JSON.stringify(damagedSnap.diagnostics, null, 2))
      const repPath = join(tmp, 'report.json')
      writeFileSync(repPath, canonicalJson(validReport, 2))

      const runCli = (args: string[]) => {
        try {
          const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', stdio: 'pipe' })
          return { status: 0, stdout, stderr: '' }
        } catch (err) {
          const e = err as { status?: number; stdout?: string; stderr?: string }
          return { status: e.status ?? -1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') }
        }
      }
      const assetRes = runCli(['asset', 'module:iso', '--in', snapDir, '--strict-complete'])
      expect(assetRes.status).toBe(2)
      expect(assetRes.stderr).toMatch(/SNAPSHOT_VALIDATION_FAILED|DIGEST_MISMATCH|COUNT_MISMATCH/)
      const cmpRes = runCli(['compare', '--base', snapDir, '--head', snapDir])
      expect(cmpRes.status).toBe(2)
      expect(cmpRes.stderr).toMatch(/SNAPSHOT_VALIDATION_FAILED|DIGEST_MISMATCH|COUNT_MISMATCH/)
      const verRes = runCli(['verify', '--in', repPath, '--head', snapDir])
      expect(verRes.status).toBe(3)
      expect(`${verRes.stdout}\n${verRes.stderr}`).toContain('HEAD_SNAPSHOT_INVALID:')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('R2: catches all 6 C5 negative mutations, cross-owner reasons, missing callsite edge, and discloses verificationScope', () => {
    const ev = makeEvidence(evId(1), 'patmail-extension/src/shared.ts', 1)
    const nodes: OceanNode[] = [
      { id: 'module:shared', kind: 'module', label: 'shared', provenance: 'static-ast', repoRelativePath: ev.repoRelativePath, evidenceIds: [ev.id] },
      { id: 'entry:e1', kind: 'entry', label: 'e1', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'entry:e2', kind: 'entry', label: 'e2', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'workflow:wf1', kind: 'workflow', label: 'wf1', provenance: 'static-ast', evidenceIds: [ev.id] },
      { id: 'workflow:wf2', kind: 'workflow', label: 'wf2', provenance: 'static-ast', evidenceIds: [ev.id] },
    ]
    const baseEdges: OceanEdge[] = [
      { id: 'e:w1', from: 'workflow:wf1', to: 'entry:e1', kind: 'opensEntry', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:w2', from: 'workflow:wf2', to: 'entry:e2', kind: 'opensEntry', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
      { id: 'e:1s', from: 'entry:e1', to: 'module:shared', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
    ]
    const headEdges: OceanEdge[] = [
      ...baseEdges,
      { id: 'e:2s', from: 'entry:e2', to: 'module:shared', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [ev.id] },
    ]
    const base = makeSnapshot({ sourceCommit: '1'.repeat(40), nodes, edges: baseEdges, evidence: [ev] })
    const head = makeSnapshot({ sourceCommit: '2'.repeat(40), nodes, edges: headEdges, evidence: [ev] })
    const otherHead = makeSnapshot({ sourceCommit: '3'.repeat(40), nodes, edges: headEdges, evidence: [ev] })

    const report = compareImpactBetweenSnapshots(base, head, {
      fileChanges: [{ status: 'modified', rawStatus: 'M', path: 'patmail-extension/src/shared.ts' }],
      fileAnalysisMode: 'manifest',
    })
    const noSnapCheck = verifyImpactReportIntegrity(report)
    expect(noSnapCheck.ok).toBe(true)
    expect(noSnapCheck.verificationScope).toBe('structure_and_digest_only')
    expect(noSnapCheck.warnings.length).toBeGreaterThan(0)

    const withRecomputedDigest = (mutated: Record<string, unknown>) => {
      const { reportDigest: _old, ...core } = mutated
      return { ...core, reportDigest: sha256Hex(canonicalJson(core)) }
    }

    const mutations: Array<{ name: string; expectedCode: string; mutate: (r: Record<string, unknown>) => void }> = [
      {
        name: 'empty reasons',
        expectedCode: 'EMPTY_WORKFLOW_REASONS',
        mutate: r => {
          ;(r.byWorkflow as Array<{ reasons: unknown[] }>)[0].reasons = []
        },
      },
      {
        name: 'nonexistent seed',
        expectedCode: 'INVALID_WORKFLOW_REASON_SEED',
        mutate: r => {
          ;(r.byWorkflow as Array<{ reasons: Array<{ seedId: string }> }>)[0].reasons[0].seedId = 'seed:ghost'
        },
      },
      {
        name: 'contradictory file total',
        expectedCode: 'FILE_TOTAL_MISMATCH',
        mutate: r => {
          ;(r.fileSummary as { totalChangedFiles: number }).totalChangedFiles += 1
        },
      },
      {
        name: 'wrong head commit',
        expectedCode: 'HEAD_COMMIT_MISMATCH',
        mutate: r => {
          ;(r.head as { sourceCommit: string }).sourceCommit = 'f'.repeat(40)
        },
      },
      {
        name: 'missing byWorkflow',
        expectedCode: 'MISSING_BY_WORKFLOW',
        mutate: r => {
          delete r.byWorkflow
        },
      },
      {
        name: 'cross-owner borrowed reason',
        expectedCode: 'CROSS_OWNER_REASON_BORROWED',
        mutate: r => {
          const wfs = r.byWorkflow as Array<{ workflowId: string; reasons: Array<{ seedId: string; side: string; confidenceGrade: string }> }>
          const wf2 = wfs.find(w => w.workflowId === 'workflow:wf2')
          if (!wf2) throw new Error('expected wf2')
          wf2.reasons.push({ seedId: 'seed:edge_added:e:2s', side: 'head_only', confidenceGrade: 'A' })
          const wf1 = wfs.find(w => w.workflowId === 'workflow:wf1')
          if (!wf1) throw new Error('expected wf1')
          wf1.reasons.push({ seedId: 'seed:edge_added:e:2s', side: 'head_only', confidenceGrade: 'A' })
        },
      },
    ]

    for (const m of mutations) {
      const rawMutated = structuredClone<Record<string, unknown>>(report)
      m.mutate(rawMutated)
      const rawCheck = verifyImpactReportIntegrity(rawMutated, { baseSnapshot: base, headSnapshot: head })
      expect(rawCheck.ok, `${m.name} (raw digest)`).toBe(false)
      expect(rawCheck.errors.some(e => e.code === 'REPORT_DIGEST_MISMATCH'), `${m.name} digest mismatch`).toBe(true)

      const recomputed = withRecomputedDigest(rawMutated)
      const structCheck = verifyImpactReportIntegrity(recomputed, { baseSnapshot: base, headSnapshot: head })
      expect(structCheck.ok, `${m.name} (recomputed digest)`).toBe(false)
      expect(
        structCheck.errors.some(e => e.code === m.expectedCode),
        `${m.name} expected ${m.expectedCode}, got ${structCheck.errors.map(e => e.code).join(',')}`,
      ).toBe(true)
    }

    // Unchanged report verified against a snapshot with a different sourceCommit
    const diffHeadCheck = verifyImpactReportIntegrity(report, { baseSnapshot: base, headSnapshot: otherHead })
    expect(diffHeadCheck.ok).toBe(false)
    expect(diffHeadCheck.errors.some(e => e.code === 'HEAD_COMMIT_MISMATCH')).toBe(true)

    // Missing callsite edge in witness
    const edgeMutated = structuredClone<Record<string, unknown>>(report)
    const edgeSeed = (edgeMutated.seedImpacts as Array<{ granularity: string; headScope?: { witnesses?: Array<{ edgeIds: string[] }> } }>).find(
      s => s.granularity === 'semantic_edge' && (s.headScope?.witnesses?.length ?? 0) > 0,
    )
    expect(edgeSeed).toBeTruthy()
    const w = edgeSeed!.headScope!.witnesses![0]
    w.edgeIds = w.edgeIds.filter(id => id !== 'e:2s')
    const edgeCheck = verifyImpactReportIntegrity(withRecomputedDigest(edgeMutated), { baseSnapshot: base, headSnapshot: head })
    expect(edgeCheck.ok).toBe(false)
    expect(edgeCheck.errors.some(e => e.code === 'WITNESS_MISSING_CALLSITE_EDGE')).toBe(true)
  })

  it('G1 & G2: binds witness targets per side, rejects cross-target borrows, and reports honest verificationScope', () => {
    const evA = makeEvidence(evId(1), 'patmail-extension/src/file-a.ts', 1)
    const evB = makeEvidence(evId(2), 'patmail-extension/src/file-b.ts', 1)
    const nodes: OceanNode[] = [
      { id: 'module:file-a', kind: 'module', label: 'file-a', provenance: 'static-ast', repoRelativePath: evA.repoRelativePath, evidenceIds: [evA.id] },
      { id: 'module:file-b', kind: 'module', label: 'file-b', provenance: 'static-ast', repoRelativePath: evB.repoRelativePath, evidenceIds: [evB.id] },
      { id: 'entry:e1', kind: 'entry', label: 'e1', provenance: 'static-ast', evidenceIds: [evA.id] },
      { id: 'workflow:wf1', kind: 'workflow', label: 'wf1', provenance: 'static-ast', evidenceIds: [evA.id] },
    ]
    const edges: OceanEdge[] = [
      { id: 'e:w1-e1', from: 'workflow:wf1', to: 'entry:e1', kind: 'opensEntry', resolution: 'confirmed', basis: 'static-import', evidenceIds: [evA.id] },
      { id: 'e:e1-a', from: 'entry:e1', to: 'module:file-a', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [evA.id] },
      { id: 'e:e1-b', from: 'entry:e1', to: 'module:file-b', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [evB.id] },
    ]
    const base = makeSnapshot({ sourceCommit: 'a'.repeat(40), nodes, edges, evidence: [evA, evB] })
    const head = makeSnapshot({ sourceCommit: 'b'.repeat(40), nodes, edges, evidence: [evA, evB] })

    const report = compareImpactBetweenSnapshots(base, head, {
      fileChanges: [
        { status: 'modified', rawStatus: 'M', path: 'patmail-extension/src/file-a.ts' },
        { status: 'modified', rawStatus: 'M', path: 'patmail-extension/src/file-b.ts' },
      ],
      fileAnalysisMode: 'manifest',
    })

    // Positive control
    const fullCheck = verifyImpactReportIntegrity(report, { baseSnapshot: base, headSnapshot: head })
    expect(fullCheck.ok).toBe(true)
    expect(fullCheck.verificationScope).toBe('full_with_snapshots')
    expect(fullCheck.warnings).toHaveLength(0)

    // G2 matrix: 0-side, base-only, head-only, requireFullSnapshots
    const zeroSide = verifyImpactReportIntegrity(report)
    expect(zeroSide.ok).toBe(true)
    expect(zeroSide.verificationScope).toBe('structure_and_digest_only')
    expect(zeroSide.warnings.length).toBeGreaterThan(0)

    const baseOnly = verifyImpactReportIntegrity(report, { baseSnapshot: base })
    expect(baseOnly.ok).toBe(true)
    expect(baseOnly.verificationScope).toBe('partial_with_snapshots')
    expect(baseOnly.warnings.some(w => w.includes('head'))).toBe(true)

    const headOnly = verifyImpactReportIntegrity(report, { headSnapshot: head })
    expect(headOnly.ok).toBe(true)
    expect(headOnly.verificationScope).toBe('partial_with_snapshots')
    expect(headOnly.warnings.some(w => w.includes('base'))).toBe(true)

    const strictBaseOnly = verifyImpactReportIntegrity(report, { baseSnapshot: base, requireFullSnapshots: true })
    expect(strictBaseOnly.ok).toBe(false)
    expect(strictBaseOnly.errors.some(e => e.code === 'INCOMPLETE_VERIFICATION_SCOPE')).toBe(true)

    // Single-asset report scope check (correct side vs wrong side)
    const assetReport = analyzeSingleAssetImpact(head, 'module:file-a')
    expect(verifyImpactReportIntegrity(assetReport, { headSnapshot: head }).verificationScope).toBe('full_with_snapshots')
    const wrongSideAsset = verifyImpactReportIntegrity(assetReport, { baseSnapshot: base })
    expect(wrongSideAsset.verificationScope).toBe('partial_with_snapshots')
    expect(wrongSideAsset.warnings.length).toBeGreaterThan(0)

    const resign = (mut: Record<string, unknown>) => {
      const { reportDigest: _old, ...core } = mut
      return { ...core, reportDigest: sha256Hex(canonicalJson(core)) }
    }

    // G1.1: Replace only witness with same workflow's valid witness for file-b
    const swapWitness = structuredClone<Record<string, unknown>>(report)
    const siA = (swapWitness.seedImpacts as Array<Record<string, unknown>>).find(s => s.filePath === 'patmail-extension/src/file-a.ts')!
    const siB = (swapWitness.seedImpacts as Array<Record<string, unknown>>).find(s => s.filePath === 'patmail-extension/src/file-b.ts')!
    const headA = siA.headScope as { targetId: string; witnesses: Array<Record<string, unknown>> }
    const headB = siB.headScope as { targetId: string; witnesses: Array<Record<string, unknown>> }
    headA.witnesses = structuredClone(headB.witnesses)
    const rSwapWitness = verifyImpactReportIntegrity(resign(swapWitness), { baseSnapshot: base, headSnapshot: head })
    expect(rSwapWitness.ok).toBe(false)
    expect(rSwapWitness.errors.some(e => e.code === 'WITNESS_TARGET_MISMATCH')).toBe(true)

    // G1.2: Replace both scope.targetId and witness while keeping seed intact
    const swapScopeAndWitness = structuredClone<Record<string, unknown>>(report)
    const siA2 = (swapScopeAndWitness.seedImpacts as Array<Record<string, unknown>>).find(s => s.filePath === 'patmail-extension/src/file-a.ts')!
    const siB2 = (swapScopeAndWitness.seedImpacts as Array<Record<string, unknown>>).find(s => s.filePath === 'patmail-extension/src/file-b.ts')!
    siA2.headScope = structuredClone(siB2.headScope)
    const rSwapScope = verifyImpactReportIntegrity(resign(swapScopeAndWitness), { baseSnapshot: base, headSnapshot: head })
    expect(rSwapScope.ok).toBe(false)
    expect(rSwapScope.errors.some(e => e.code === 'SCOPE_TARGET_MISMATCH')).toBe(true)

    // G1.3: Mutate entry metadata + scope + witness while original seeds stay intact
    const swapEntry = structuredClone<Record<string, unknown>>(report)
    const siA3 = (swapEntry.seedImpacts as Array<Record<string, unknown>>).find(s => s.filePath === 'patmail-extension/src/file-a.ts')!
    const siB3 = (swapEntry.seedImpacts as Array<Record<string, unknown>>).find(s => s.filePath === 'patmail-extension/src/file-b.ts')!
    siA3.filePath = siB3.filePath
    siA3.nodeId = siB3.nodeId
    siA3.headScope = structuredClone(siB3.headScope)
    const rSwapEntry = verifyImpactReportIntegrity(resign(swapEntry), { baseSnapshot: base, headSnapshot: head })
    expect(rSwapEntry.ok).toBe(false)
    expect(rSwapEntry.errors.some(e => e.code === 'SEED_IMPACT_METADATA_MISMATCH')).toBe(true)

    // G1.4: Base-side mismatch
    const swapBase = structuredClone<Record<string, unknown>>(report)
    const siA4 = (swapBase.seedImpacts as Array<Record<string, unknown>>).find(s => s.filePath === 'patmail-extension/src/file-a.ts')!
    const siB4 = (swapBase.seedImpacts as Array<Record<string, unknown>>).find(s => s.filePath === 'patmail-extension/src/file-b.ts')!
    ;(siA4.baseScope as { witnesses: unknown[] }).witnesses = structuredClone((siB4.baseScope as { witnesses: unknown[] }).witnesses)
    const rSwapBase = verifyImpactReportIntegrity(resign(swapBase), { baseSnapshot: base, headSnapshot: head })
    expect(rSwapBase.ok).toBe(false)
    expect(rSwapBase.errors.some(e => e.code === 'WITNESS_TARGET_MISMATCH')).toBe(true)

    // G1.5: Valid rename & valid deleted edge still pass full verification
    const evOld = makeEvidence(evId(3), 'patmail-extension/src/old-name.ts', 1)
    const evNew = makeEvidence(evId(4), 'patmail-extension/src/new-name.ts', 1)
    const renameBase = makeSnapshot({
      sourceCommit: 'c'.repeat(40),
      nodes: [
        { id: 'module:old', kind: 'module', label: 'old', provenance: 'static-ast', repoRelativePath: evOld.repoRelativePath, evidenceIds: [evOld.id] },
        { id: 'entry:e1', kind: 'entry', label: 'e1', provenance: 'static-ast', evidenceIds: [evOld.id] },
        { id: 'workflow:wf1', kind: 'workflow', label: 'wf1', provenance: 'static-ast', evidenceIds: [evOld.id] },
      ],
      edges: [
        { id: 'e:w1-e1', from: 'workflow:wf1', to: 'entry:e1', kind: 'opensEntry', resolution: 'confirmed', basis: 'static-import', evidenceIds: [evOld.id] },
        { id: 'e:e1-old', from: 'entry:e1', to: 'module:old', kind: 'loads', resolution: 'confirmed', basis: 'static-import', evidenceIds: [evOld.id] },
      ],
      evidence: [evOld],
    })
    const renameHead = makeSnapshot({
      sourceCommit: 'd'.repeat(40),
      nodes: [
        { id: 'module:new', kind: 'module', label: 'new', provenance: 'static-ast', repoRelativePath: evNew.repoRelativePath, evidenceIds: [evNew.id] },
        { id: 'entry:e1', kind: 'entry', label: 'e1', provenance: 'static-ast', evidenceIds: [evNew.id] },
        { id: 'workflow:wf1', kind: 'workflow', label: 'wf1', provenance: 'static-ast', evidenceIds: [evNew.id] },
      ],
      edges: [],
      evidence: [evNew],
    })
    const renameReport = compareImpactBetweenSnapshots(renameBase, renameHead, {
      fileChanges: [{ status: 'renamed', rawStatus: 'R100', path: evNew.repoRelativePath, oldPath: evOld.repoRelativePath }],
      fileAnalysisMode: 'manifest',
    })
    const renameCheck = verifyImpactReportIntegrity(renameReport, { baseSnapshot: renameBase, headSnapshot: renameHead })
    expect(renameCheck.ok, JSON.stringify(renameCheck.errors)).toBe(true)
    expect(renameCheck.verificationScope).toBe('full_with_snapshots')

    // CLI verify exit 3 on cross-target witness swap
    const tmp = mkdtempSync(join(tmpdir(), 'ko-g1-cli-'))
    try {
      const bDir = join(tmp, 'base')
      const hDir = join(tmp, 'head')
      for (const [d, s] of [
        [bDir, base],
        [hDir, head],
      ] as const) {
        mkdirSync(d, { recursive: true })
        writeFileSync(join(d, 'manifest.json'), JSON.stringify(s.manifest, null, 2))
        writeFileSync(join(d, 'graph.json'), JSON.stringify(s.graph, null, 2))
        writeFileSync(join(d, 'evidence.json'), JSON.stringify(s.evidence, null, 2))
        writeFileSync(join(d, 'diagnostics.json'), JSON.stringify(s.diagnostics, null, 2))
      }
      const badPath = join(tmp, 'wrong-target.json')
      writeFileSync(badPath, canonicalJson(resign(swapWitness), 2))
      const verRes = runCli(['verify', '--in', badPath, '--base', bDir, '--head', hDir])
      expect(verRes.status).toBe(3)
      expect(`${verRes.stdout}\n${verRes.stderr}`).toContain('WITNESS_TARGET_MISMATCH')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
