import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertAllowedPath,
  classifyChangedFilesAndSeeds,
  loadValidatedChangesManifest,
  parseGitNameStatusZ,
  validateImpactSnapshotInputs,
} from '../../../scripts/architecture/knowledge-ocean/ocean-impact-changes.mjs'
import {
  computeSnapshotDigest,
  type OceanDiagnostic,
  type OceanEdge,
  type OceanEvidence,
  type OceanNode,
} from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'

function makeSnapshot({
  sourceCommit,
  catalogDigest = 'cat-v1',
  nodes = [],
  edges = [],
  evidence = [],
  diagnostics = [],
}: {
  sourceCommit: string
  catalogDigest?: string
  nodes?: OceanNode[]
  edges?: OceanEdge[]
  evidence?: OceanEvidence[]
  diagnostics?: OceanDiagnostic[]
}) {
  const manifestCore = {
    schemaVersion: 1,
    generatorVersion: '14.0.0',
    sourceCommit,
    catalogDigest,
    scope: { rootMode: 'full', moduleScanRoots: ['patmail-extension/src'], boundaryOnlyRoots: [] },
    counts: { nodes: nodes.length, edges: edges.length, evidence: evidence.length, diagnostics: diagnostics.length },
    coverage: { scannedFiles: nodes.length, skippedFiles: 0, failedFiles: 0, unresolvedCount: 0 },
  }
  const contentDigest = computeSnapshotDigest({ manifestCore, graph: { nodes, edges }, evidence, diagnostics })
  return {
    manifest: { ...manifestCore, contentDigest },
    graph: { nodes, edges },
    evidence,
    diagnostics,
  }
}

describe('Phase 14.4-A1/A2 change attribution & safe git diff (I01-I04, I11)', () => {
  it('parses NUL-delimited git diff with spaces, Chinese paths, renames, copies, deletes, and unknown codes', () => {
    const raw = [
      'M',
      'patmail-extension/src/app/components/FileManageMail.vue',
      'A',
      'patmail-extension/docs/中文 空格 说明.md',
      'D',
      'patmail-extension/src/legacy/old.ts',
      'R095',
      'patmail-extension/src/old name.ts',
      'patmail-extension/src/new name.ts',
      'C100',
      'patmail-extension/src/a.ts',
      'patmail-extension/src/b.ts',
      'X',
      'patmail-extension/scripts/mystery.mjs',
      '',
    ].join('\0')
    const parsed = parseGitNameStatusZ(raw)
    expect(parsed).toHaveLength(6)
    expect(parsed.find(x => x.path.includes('中文 空格'))?.status).toBe('added')
    expect(parsed.find(x => x.path.includes('old.ts'))?.status).toBe('deleted')
    expect(parsed.find(x => x.path.includes('new name.ts'))).toMatchObject({
      status: 'renamed',
      oldPath: 'patmail-extension/src/old name.ts',
      similarity: 95,
    })
    expect(parsed.find(x => x.path.includes('b.ts'))?.status).toBe('copied')
    expect(parsed.find(x => x.path.includes('mystery.mjs'))).toMatchObject({ status: 'unknown', rawStatus: 'X' })
  })

  it('rejects path traversal and unsafe manifest paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocean-impact-guard-'))
    try {
      mkdirSync(join(dir, 'sub'), { recursive: true })
      const okFile = join(dir, 'sub', 'changes.json')
      writeFileSync(okFile, JSON.stringify([{ status: 'M', path: 'patmail-extension/src/a.ts' }]), 'utf8')
      expect(loadValidatedChangesManifest(okFile, [dir]).fileChanges).toHaveLength(1)

      const badFile = join(dir, 'sub', 'bad.json')
      writeFileSync(badFile, JSON.stringify([{ status: 'M', path: '../secret.env' }]), 'utf8')
      expect(() => loadValidatedChangesManifest(badFile, [dir])).toThrow(/CHANGES_MANIFEST_INVALID/)
      expect(() => assertAllowedPath(join(dir, '..', 'outside.json'), [dir])).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps file seeds when graph diff is zero (I01), ignores pure display/location drift (I02), and conserves buckets (I03)', () => {
    const ev: OceanEvidence = {
      id: 'ev:111111111111',
      sourceKind: 'source-file',
      repoRelativePath: 'patmail-extension/src/app/components/FileManageMail.vue',
      symbol: 'FileManageMail',
      lineStart: 1,
      lineEnd: 1,
      extractor: 'test',
    }
    const modNode: OceanNode = {
      id: 'module:src/app/components/FileManageMail.vue',
      kind: 'module',
      label: 'FileManageMail.vue',
      provenance: 'static-ast',
      repoRelativePath: ev.repoRelativePath,
      evidenceIds: [ev.id],
    }
    const snap = makeSnapshot({ sourceCommit: 'a'.repeat(40), nodes: [modNode], evidence: [ev] })

    const res = classifyChangedFilesAndSeeds({
      baseSnapshot: snap,
      headSnapshot: snap,
      fileAnalysisMode: 'git',
      fileChanges: [
        { status: 'modified', rawStatus: 'M', path: ev.repoRelativePath },
        { status: 'modified', rawStatus: 'M', path: 'patmail-extension/tests/unit/file.test.ts' },
        { status: 'modified', rawStatus: 'M', path: 'docs/guide.md' },
        { status: 'modified', rawStatus: 'M', path: '.github/workflows/ci.yml' },
        { status: 'modified', rawStatus: 'M', path: 'patmail-extension/src/other/FileManageMail.vue' }, // same basename, different dir!
      ],
      graphDiff: {
        semanticChanges: {
          addedNodes: [],
          removedNodes: [],
          updatedNodes: [],
          addedEdges: [],
          removedEdges: [],
          updatedEdges: [],
        },
        displayChanges: [{ nodeId: modNode.id, fromLabel: 'Old', toLabel: 'New' }],
        locationChanges: [{ key: 'ast|x|y', fromLines: [1], toLines: [5] }],
      },
    })

    // Conservation: sum of buckets === total changed files
    const bucketSum = Object.values(res.bucketCounts).reduce((a, b) => a + b, 0)
    expect(bucketSum).toBe(5)
    // Same basename in a different directory must NOT match!
    const other = res.classifiedFiles.find(f => f.path.includes('other/FileManageMail.vue'))
    expect(other?.bucket).toBe('unmapped_other')
    expect(other?.headNodeIds).toEqual([])
    // File seed preserved even with 0 semantic graph diff; display/location create 0 seeds
    expect(res.seeds).toHaveLength(1)
    expect(res.seeds[0]).toMatchObject({
      kind: 'file_module_modified',
      granularity: 'file_level',
      label: '文件级可能影响',
    })
    expect(res.displayChangeCount).toBe(1)
    expect(res.locationChangeCount).toBe(1)
  })

  it('validates ref bindings and flags catalogDigest changes explicitly (I11)', () => {
    const ev: OceanEvidence = {
      id: 'ev:222222222222',
      sourceKind: 'source-file',
      repoRelativePath: 'patmail-extension/src/a.ts',
      symbol: 'a',
      lineStart: 1,
      lineEnd: 1,
      extractor: 'test',
    }
    const base = makeSnapshot({
      sourceCommit: '1'.repeat(40),
      catalogDigest: 'cat-1',
      nodes: [{ id: 'module:src/a.ts', kind: 'module', label: 'a', provenance: 'static-ast', evidenceIds: [ev.id] }],
      evidence: [ev],
    })
    const head = makeSnapshot({
      sourceCommit: '2'.repeat(40),
      catalogDigest: 'cat-2',
      nodes: [{ id: 'module:src/a.ts', kind: 'module', label: 'a', provenance: 'static-ast', evidenceIds: [ev.id] }],
      evidence: [ev],
    })

    const okRes = validateImpactSnapshotInputs({
      baseSnapshot: base,
      headSnapshot: head,
      baseSha: '1'.repeat(40),
      headSha: '2'.repeat(40),
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.catalogChanged).toBe(true)

    const badRef = validateImpactSnapshotInputs({
      baseSnapshot: base,
      headSnapshot: head,
      baseSha: '3'.repeat(40),
      headSha: '2'.repeat(40),
    })
    expect(badRef.ok).toBe(false)
    expect(badRef.errors.some(e => e.code === 'BASE_REF_MISMATCH')).toBe(true)

    const graphOnly = classifyChangedFilesAndSeeds({
      baseSnapshot: base,
      headSnapshot: head,
      fileChanges: [],
      fileAnalysisMode: 'graph_only',
    })
    expect(graphOnly.fileAnalysisNotice).toBe('仅分析图结构，未检查文件实现')
  })
})
