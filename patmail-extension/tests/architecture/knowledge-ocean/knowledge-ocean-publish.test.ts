import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildKnowledgeOceanBundles } from '../../../scripts/build/build-knowledge-ocean-bundles.mjs'
import { compareImpactBetweenSnapshots } from '../../../scripts/architecture/knowledge-ocean/ocean-impact.mjs'
import { canonicalJson, sha256Hex } from '../../../scripts/architecture/knowledge-ocean/ocean-privacy.mjs'
import {
  computeSnapshotDigest,
  type OceanDiagnostic,
  type OceanEdge,
  type OceanEvidence,
  type OceanNode,
} from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'
import {
  IMPACT_SUMMARY_SCHEMA_VERSION,
  validateImpactSummaryPayload,
  verifyImpactSummaryDigestAsync,
} from '../../../src/knowledge-ocean/ocean-impact-view.mjs'

function makeEv(id: string, repoRelativePath: string, lineStart = 1): OceanEvidence {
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

function makeSnap(params: {
  sourceCommit: string
  nodes: OceanNode[]
  edges: OceanEdge[]
  evidence: OceanEvidence[]
}) {
  const graph = {
    nodes: [...params.nodes].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...params.edges].sort((a, b) => a.id.localeCompare(b.id)),
  }
  const evidence = [...params.evidence].sort((a, b) => a.id.localeCompare(b.id))
  const diagnostics: OceanDiagnostic[] = []
  const manifestCore = {
    schemaVersion: 1 as const,
    generatorVersion: '14.4.0',
    sourceCommit: params.sourceCommit,
    catalogDigest: 'cat-v1',
    scope: { rootMode: 'full' as const, moduleScanRoots: ['patmail-extension/src'], boundaryOnlyRoots: [] },
    counts: {
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      evidence: evidence.length,
      diagnostics: 0,
    },
    coverage: { scannedFiles: graph.nodes.length, skippedFiles: 0, failedFiles: 0, unresolvedCount: 0 },
  }
  const contentDigest = computeSnapshotDigest({ manifestCore, graph, evidence, diagnostics })
  return { manifest: { ...manifestCore, contentDigest }, graph, evidence, diagnostics }
}

function writeSnapDir(dir: string, snap: ReturnType<typeof makeSnap>) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(snap.manifest, null, 2))
  writeFileSync(join(dir, 'graph.json'), JSON.stringify(snap.graph, null, 2))
  writeFileSync(join(dir, 'evidence.json'), JSON.stringify(snap.evidence, null, 2))
  writeFileSync(join(dir, 'diagnostics.json'), JSON.stringify(snap.diagnostics, null, 2))
}

function buildFixtureSnapshots() {
  const ev = makeEv('ev:000000000001', 'patmail-extension/src/shared.ts', 1)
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
  return {
    snapD: makeSnap({ sourceCommit: '1'.repeat(40), nodes, edges: baseEdges, evidence: [ev] }),
    snapA: makeSnap({ sourceCommit: '2'.repeat(40), nodes, edges: headEdges, evidence: [ev] }),
    snapB: makeSnap({
      sourceCommit: '3'.repeat(40),
      nodes: [...nodes, { id: 'module:extra', kind: 'module', label: 'extra', provenance: 'static-ast', evidenceIds: [ev.id] }],
      edges: headEdges,
      evidence: [ev],
    }),
  }
}

describe('Phase 14.4-R3 bundle publish integrity & atomic two-view swap', () => {
  it('supports all 5 publish scenarios and preserves prior output on engineering failure injection', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ko-r3-publish-'))
    try {
      const { snapD, snapA, snapB } = buildFixtureSnapshots()
      const baseDirD = join(tmp, 'snap-d')
      const baseDirA = join(tmp, 'snap-a')
      writeSnapDir(baseDirD, snapD)
      writeSnapDir(baseDirA, snapA)

      const outDir = join(tmp, 'out')
      const cacheRoot = join(tmp, 'cache')

      // 1. Build without --impact-summary -> both views published, no impact-summary.json
      const readPtr = (view: 'business' | 'engineering') =>
        JSON.parse(readFileSync(join(outDir, 'assets/knowledge-ocean', view, 'current.json'), 'utf8')) as {
          contentId: string
          generationDir: string
          projectionDigest: string
        }
      const resNoSum = await buildKnowledgeOceanBundles({
        outDir,
        cacheRoot,
        headSnapshotObj: snapA,
        writeCiReport: false,
      })
      const bizPtrNoSum = readPtr('business')
      const engPtrNoSum = readPtr('engineering')
      expect(existsSync(join(outDir, 'assets/knowledge-ocean/business', bizPtrNoSum.generationDir, 'impact-summary.json'))).toBe(false)
      expect(existsSync(join(outDir, 'assets/knowledge-ocean/engineering', engPtrNoSum.generationDir, 'impact-summary.json'))).toBe(false)
      expect(resNoSum.sourceCommit).toBe(snapA.manifest.sourceCommit)

      // 2. Valid non-empty summary D -> A bound to head A
      const reportDA = compareImpactBetweenSnapshots(snapD, snapA, {
        fileChanges: [{ status: 'modified', rawStatus: 'M', path: 'patmail-extension/src/shared.ts' }],
        fileAnalysisMode: 'manifest',
      })
      const reportDAPath = join(tmp, 'report-da.json')
      writeFileSync(reportDAPath, canonicalJson(reportDA, 2))

      await buildKnowledgeOceanBundles({
        outDir,
        cacheRoot,
        headSnapshotObj: snapA,
        impactSummary: reportDAPath,
        baseSnapshot: baseDirD,
        writeCiReport: false,
      })
      for (const view of ['business', 'engineering'] as const) {
        const ptr = readPtr(view)
        const sumPath = join(outDir, 'assets/knowledge-ocean', view, ptr.generationDir, 'impact-summary.json')
        expect(existsSync(sumPath)).toBe(true)
        const sum = JSON.parse(readFileSync(sumPath, 'utf8')) as {
          schemaVersion: number
          headCommit: string
          baseCommit: string
          byWorkflow: unknown[]
        }
        expect(sum.schemaVersion).toBe(IMPACT_SUMMARY_SCHEMA_VERSION)
        expect(sum.headCommit).toBe(snapA.manifest.sourceCommit)
        expect(sum.baseCommit).toBe(snapD.manifest.sourceCommit)
        expect(
          validateImpactSummaryPayload(sum, {
            view,
            contentId: ptr.contentId,
            projectionDigest: ptr.projectionDigest,
            sourceDigest: snapA.manifest.contentDigest,
            headCommit: snapA.manifest.sourceCommit,
          }).ok,
        ).toBe(true)
        expect((await verifyImpactSummaryDigestAsync(sum)).ok).toBe(true)
      }

      // Snapshot current.json contents to verify immutability on subsequent failures
      const prevBizPtrRaw = readFileSync(join(outDir, 'assets/knowledge-ocean/business/current.json'), 'utf8')
      const prevEngPtrRaw = readFileSync(join(outDir, 'assets/knowledge-ocean/engineering/current.json'), 'utf8')

      // 3. Stale D -> A report passed to B build -> MUST fail BEFORE touching output
      await expect(
        buildKnowledgeOceanBundles({
          outDir,
          cacheRoot,
          headSnapshotObj: snapB,
          impactSummary: reportDAPath,
          baseSnapshot: baseDirD,
          writeCiReport: false,
        }),
      ).rejects.toThrow(/IMPACT_REPORT_HEAD_SOURCE_MISMATCH/)
      expect(readFileSync(join(outDir, 'assets/knowledge-ocean/business/current.json'), 'utf8')).toBe(prevBizPtrRaw)
      expect(readFileSync(join(outDir, 'assets/knowledge-ocean/engineering/current.json'), 'utf8')).toBe(prevEngPtrRaw)

      // 4. Cross-commit report without --base-snapshot -> MUST refuse downgrade
      await expect(
        buildKnowledgeOceanBundles({
          outDir,
          cacheRoot,
          headSnapshotObj: snapA,
          impactSummary: reportDAPath,
          writeCiReport: false,
        }),
      ).rejects.toThrow(/IMPACT_REPORT_MISSING_BASE_SNAPSHOT/)

      // 5. Invalid report (tampered reportDigest) -> MUST fail & preserve output
      const badReport = structuredClone<Record<string, unknown>>(reportDA)
      ;(badReport.fileSummary as { totalChangedFiles: number }).totalChangedFiles += 5
      const badReportPath = join(tmp, 'report-bad.json')
      writeFileSync(badReportPath, canonicalJson(badReport, 2))
      await expect(
        buildKnowledgeOceanBundles({
          outDir,
          cacheRoot,
          headSnapshotObj: snapA,
          impactSummary: badReportPath,
          baseSnapshot: baseDirD,
          writeCiReport: false,
        }),
      ).rejects.toThrow(/IMPACT_REPORT_VERIFY_FAILED/)

      // 6. Failure injection on engineering view AFTER business view staged -> MUST rollback cleanly
      await expect(
        buildKnowledgeOceanBundles({
          outDir,
          cacheRoot,
          headSnapshotObj: snapB,
          writeCiReport: false,
          onBeforeCommitView: (view: string) => {
            if (view === 'engineering') throw new Error('INJECTED_ENG_FAILURE')
          },
        }),
      ).rejects.toThrow(/INJECTED_ENG_FAILURE/)
      expect(readFileSync(join(outDir, 'assets/knowledge-ocean/business/current.json'), 'utf8')).toBe(prevBizPtrRaw)
      expect(readFileSync(join(outDir, 'assets/knowledge-ocean/engineering/current.json'), 'utf8')).toBe(prevEngPtrRaw)

      // 7. Valid empty self-compare B -> B (no --base-snapshot needed)
      const reportBB = compareImpactBetweenSnapshots(snapB, snapB)
      const reportBBPath = join(tmp, 'report-bb.json')
      writeFileSync(reportBBPath, canonicalJson(reportBB, 2))
      await buildKnowledgeOceanBundles({
        outDir,
        cacheRoot,
        headSnapshotObj: snapB,
        impactSummary: reportBBPath,
        writeCiReport: false,
      })
      const bizPtrBB = readPtr('business')
      const sumBB = JSON.parse(
        readFileSync(join(outDir, 'assets/knowledge-ocean/business', bizPtrBB.generationDir, 'impact-summary.json'), 'utf8'),
      ) as { byWorkflow: unknown[]; headCommit: string; baseCommit: string }
      expect(sumBB.byWorkflow).toEqual([])
      expect(sumBB.headCommit).toBe(snapB.manifest.sourceCommit)
      expect(sumBB.baseCommit).toBe(snapB.manifest.sourceCommit)
      expect(sha256Hex(canonicalJson(reportBB))).toHaveLength(64)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
