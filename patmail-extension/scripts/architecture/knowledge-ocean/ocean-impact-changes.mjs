// Node-only safe Git diff, no-Git changes manifest loader, snapshot/ref binding validator,
// and exact 3-source change attribution for Knowledge Ocean Phase 14.4-A.
// Uses execFileSync with argument arrays only (zero shell interpolation, external diff disabled).

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { assertWithinRoot, toPosixPath } from './ocean-privacy.mjs'
import { compareStable } from './ocean-rules.mjs'
import { validateKnowledgeOceanSnapshot } from './ocean-validator.mjs'

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024
const GIT_SHA40_RE = /^[a-f0-9]{40}$/i

const BUCKET_NAMES = [
  'mapped_src_module',
  'evidence_only_src',
  'config_or_catalog',
  'tests',
  'docs',
  'ci_or_scripts',
  'out_of_scan_scope',
  'unmapped_other',
]

function normalizeRepoPath(rawPath) {
  const posix = toPosixPath(String(rawPath ?? '')).replace(/^\.\//, '')
  if (!posix || posix.includes('\0')) return ''
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) return ''
  const parts = posix.split('/')
  if (parts.some(p => p === '..')) return ''
  return posix
}

export function assertAllowedPath(targetPath, allowedRoots) {
  const abs = resolve(String(targetPath ?? ''))
  const roots = Array.isArray(allowedRoots) ? allowedRoots.filter(Boolean).map(r => resolve(String(r))) : []
  if (roots.length === 0) {
    throw new Error('PATH_GUARD_MISCONFIGURED: allowedRoots must be non-empty')
  }
  let lastErr = null
  for (const root of roots) {
    try {
      return assertWithinRoot(root, abs)
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(
    `PATH_OUTSIDE_ALLOWED_ROOTS: rejected path outside approved directories (${lastErr instanceof Error ? lastErr.message : 'forbidden'})`,
  )
}

function mapGitStatus(rawStatus) {
  const code = String(rawStatus ?? '').trim()
  if (code === 'A') return { status: 'added' }
  if (code === 'M') return { status: 'modified' }
  if (code === 'D') return { status: 'deleted' }
  if (code === 'T') return { status: 'type_changed' }
  if (code === 'U') return { status: 'unmerged' }
  if (/^R(\d+)?$/.test(code)) {
    const score = code.length > 1 ? Number(code.slice(1)) : undefined
    return { status: 'renamed', similarity: Number.isFinite(score) ? score : undefined }
  }
  if (/^C(\d+)?$/.test(code)) {
    const score = code.length > 1 ? Number(code.slice(1)) : undefined
    return { status: 'copied', similarity: Number.isFinite(score) ? score : undefined }
  }
  return { status: 'unknown' }
}

/**
 * Parses `git diff --name-status -z --find-renames` NUL-delimited output safely.
 * Preserves spaces, Unicode/Chinese filenames, renames, copies, and unknown status codes.
 */
export function parseGitNameStatusZ(raw) {
  const tokens = String(raw ?? '').split('\0')
  const out = []
  let i = 0
  while (i < tokens.length) {
    const rawStatus = tokens[i++]
    if (!rawStatus) continue
    const mapped = mapGitStatus(rawStatus)
    if (mapped.status === 'renamed' || mapped.status === 'copied') {
      const oldPath = normalizeRepoPath(tokens[i++] ?? '')
      const newPath = normalizeRepoPath(tokens[i++] ?? '')
      if (!newPath && !oldPath) continue
      out.push({
        status: mapped.status,
        rawStatus,
        path: newPath || oldPath,
        ...(oldPath ? { oldPath } : {}),
        ...(mapped.similarity !== undefined ? { similarity: mapped.similarity } : {}),
      })
      continue
    }
    const filePath = normalizeRepoPath(tokens[i++] ?? '')
    if (!filePath) continue
    out.push({
      status: mapped.status,
      rawStatus,
      path: filePath,
    })
  }
  out.sort(
    (a, b) =>
      compareStable(a.path, b.path) ||
      compareStable(a.oldPath ?? '', b.oldPath ?? '') ||
      compareStable(a.rawStatus, b.rawStatus),
  )
  return out
}

export function resolveGitCommitSha(repoRoot, ref) {
  const trimmed = String(ref ?? '').trim()
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('\0')) {
    throw new Error(`INVALID_GIT_REF: invalid git ref "${trimmed}"`)
  }
  const resolved = execFileSync('git', ['rev-parse', '--verify', `${trimmed}^{commit}`], {
    cwd: resolve(repoRoot),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  if (!GIT_SHA40_RE.test(resolved)) {
    throw new Error(`INVALID_GIT_REF: ref "${trimmed}" did not resolve to a 40-char commit SHA`)
  }
  return resolved.toLowerCase()
}

export function extractGitFileChanges({ repoRoot, baseRef, headRef }) {
  const root = resolve(repoRoot)
  const baseSha = resolveGitCommitSha(root, baseRef)
  const headSha = resolveGitCommitSha(root, headRef)
  const raw = execFileSync(
    'git',
    [
      '-c',
      'diff.external=',
      '-c',
      'core.quotepath=false',
      'diff',
      '--name-status',
      '-z',
      '--find-renames',
      '--no-ext-diff',
      '--no-textconv',
      baseSha,
      headSha,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  return {
    baseSha,
    headSha,
    fileChanges: parseGitNameStatusZ(raw),
  }
}

export function loadValidatedChangesManifest(manifestPath, allowedRoots) {
  const safePath = assertAllowedPath(manifestPath, allowedRoots)
  if (!existsSync(safePath)) {
    throw new Error(`CHANGES_MANIFEST_MISSING: ${manifestPath}`)
  }
  const st = statSync(safePath)
  if (st.size > MAX_MANIFEST_BYTES) {
    throw new Error(`CHANGES_MANIFEST_TOO_LARGE: ${st.size} bytes exceeds ${MAX_MANIFEST_BYTES}`)
  }
  const parsed = JSON.parse(readFileSync(safePath, 'utf8'))
  const rawItems = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.changes ?? parsed.files)
      ? (parsed.changes ?? parsed.files)
      : null
  if (!rawItems) {
    throw new Error('CHANGES_MANIFEST_INVALID: expected array or object with changes/files array')
  }
  const fileChanges = []
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') {
      throw new Error('CHANGES_MANIFEST_INVALID: entry must be an object')
    }
    const rawStatus = String(item.rawStatus ?? item.status ?? 'M').trim()
    const pathVal = normalizeRepoPath(item.path ?? '')
    if (!pathVal) {
      throw new Error(`CHANGES_MANIFEST_INVALID: unsafe or empty path "${String(item.path ?? '')}"`)
    }
    const oldVal = item.oldPath !== undefined ? normalizeRepoPath(item.oldPath) : ''
    if (item.oldPath !== undefined && !oldVal) {
      throw new Error(`CHANGES_MANIFEST_INVALID: unsafe or empty oldPath "${String(item.oldPath ?? '')}"`)
    }
    const normalizedStatus = [
      'added',
      'modified',
      'deleted',
      'renamed',
      'copied',
      'type_changed',
      'unmerged',
      'unknown',
    ].includes(rawStatus)
      ? rawStatus
      : mapGitStatus(rawStatus).status
    fileChanges.push({
      status: normalizedStatus,
      rawStatus,
      path: pathVal,
      ...(oldVal ? { oldPath: oldVal } : {}),
    })
  }
  fileChanges.sort((a, b) => compareStable(a.path, b.path) || compareStable(a.oldPath ?? '', b.oldPath ?? ''))
  return {
    mode: 'manifest',
    fileChanges,
  }
}

function commitMatchesSha(snapshotCommit, expectedSha) {
  const s = String(snapshotCommit ?? '')
    .trim()
    .toLowerCase()
  const e = String(expectedSha ?? '')
    .trim()
    .toLowerCase()
  if (!s || !e) return false
  if (GIT_SHA40_RE.test(e)) {
    return s === e
  }
  if (s === e) return true
  if (s.length >= 7 && e.startsWith(s)) return true
  if (e.length >= 7 && s.startsWith(e)) return true
  return false
}

export function validateImpactSnapshotInputs({
  baseSnapshot = null,
  headSnapshot = null,
  baseSha = null,
  headSha = null,
  requireRefMatch = true,
}) {
  const errors = []
  const warnings = []
  const checkOne = (label, snap, expectedSha) => {
    if (!snap) return
    const res = validateKnowledgeOceanSnapshot(snap)
    if (!res.ok) {
      for (const e of res.errors.slice(0, 10)) {
        errors.push({ code: `${label.toUpperCase()}_${e.code}`, reason: e.reason, safeLocation: e.safeLocation })
      }
    }
    if (expectedSha && requireRefMatch && !commitMatchesSha(snap.manifest?.sourceCommit, expectedSha)) {
      errors.push({
        code: `${label.toUpperCase()}_REF_MISMATCH`,
        reason: `${label} snapshot sourceCommit (${String(snap.manifest?.sourceCommit ?? '')}) does not match expected commit (${expectedSha})`,
        safeLocation: `${label}.manifest.sourceCommit`,
      })
    }
  }

  checkOne('base', baseSnapshot, baseSha)
  checkOne('head', headSnapshot, headSha)

  const baseCatalogDigest = baseSnapshot?.manifest?.catalogDigest ?? null
  const headCatalogDigest = headSnapshot?.manifest?.catalogDigest ?? null
  const catalogChanged = Boolean(baseCatalogDigest && headCatalogDigest && baseCatalogDigest !== headCatalogDigest)
  if (catalogChanged) {
    warnings.push(
      `Catalog digest changed between base (${baseCatalogDigest.slice(0, 12)}) and head (${headCatalogDigest.slice(0, 12)}); each side is analyzed with its own catalog snapshot.`,
    )
  }

  if (
    baseSnapshot?.manifest?.generatorVersion &&
    headSnapshot?.manifest?.generatorVersion &&
    baseSnapshot.manifest.generatorVersion !== headSnapshot.manifest.generatorVersion
  ) {
    errors.push({
      code: 'GENERATOR_VERSION_MISMATCH',
      reason: `Base generatorVersion (${baseSnapshot.manifest.generatorVersion}) != head generatorVersion (${headSnapshot.manifest.generatorVersion})`,
      safeLocation: 'manifest.generatorVersion',
    })
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    catalogChanged,
    baseCatalogDigest,
    headCatalogDigest,
  }
}

export function indexEvidenceByPath(evidence) {
  const map = new Map()
  for (const ev of evidence ?? []) {
    if (!ev || typeof ev.repoRelativePath !== 'string') continue
    const key = normalizeRepoPath(ev.repoRelativePath)
    if (!key) continue
    let list = map.get(key)
    if (!list) {
      list = []
      map.set(key, list)
    }
    list.push(ev)
  }
  return map
}

function buildSnapshotFileIndex(snapshot) {
  const nodesByPath = new Map()
  const evByPath = new Map()
  const nodeIdsByEvId = new Map()
  const edgeIdsByEvId = new Map()

  if (!snapshot) {
    return { nodesByPath, evByPath, nodeIdsByEvId, edgeIdsByEvId }
  }

  for (const node of snapshot.graph?.nodes ?? []) {
    let relPath = ''
    if (typeof node.repoRelativePath === 'string' && node.repoRelativePath) {
      relPath = normalizeRepoPath(node.repoRelativePath)
    } else if (typeof node.id === 'string' && node.id.startsWith('module:src/')) {
      relPath = normalizeRepoPath(`patmail-extension/${node.id.slice('module:'.length)}`)
    }
    if (relPath) {
      let list = nodesByPath.get(relPath)
      if (!list) {
        list = []
        nodesByPath.set(relPath, list)
      }
      list.push(node.id)
    }
    for (const evId of node.evidenceIds ?? []) {
      let nList = nodeIdsByEvId.get(evId)
      if (!nList) {
        nList = []
        nodeIdsByEvId.set(evId, nList)
      }
      nList.push(node.id)
    }
  }

  for (const edge of snapshot.graph?.edges ?? []) {
    for (const evId of edge.evidenceIds ?? []) {
      let eList = edgeIdsByEvId.get(evId)
      if (!eList) {
        eList = []
        edgeIdsByEvId.set(evId, eList)
      }
      eList.push(edge.id)
    }
  }

  for (const ev of snapshot.evidence ?? []) {
    const relPath = normalizeRepoPath(ev.repoRelativePath ?? '')
    if (!relPath) continue
    let list = evByPath.get(relPath)
    if (!list) {
      list = []
      evByPath.set(relPath, list)
    }
    list.push(ev.id)
  }

  return { nodesByPath, evByPath, nodeIdsByEvId, edgeIdsByEvId }
}

function classifyBucket(filePath, baseNodeIds, headNodeIds, baseEvIds, headEvIds) {
  if (headNodeIds.length > 0 || baseNodeIds.length > 0)
    return { bucket: 'mapped_src_module', reason: 'exact_module_path_match' }
  if (headEvIds.length > 0 || baseEvIds.length > 0)
    return { bucket: 'evidence_only_src', reason: 'exact_evidence_path_match' }
  if (
    /(?:^|\/)measurement-catalog\.json$/i.test(filePath) ||
    /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|tsconfig.*\.json|vite(?:\.[\w-]+)?\.ts|eslint\.config\.js|manifest\.json)$/i.test(
      filePath,
    )
  ) {
    return { bucket: 'config_or_catalog', reason: 'config_or_catalog_file' }
  }
  if (/(?:^|\/)tests?\//i.test(filePath) || /\.(?:test|spec)\.[cm]?[jt]s$/i.test(filePath)) {
    return { bucket: 'tests', reason: 'test_file' }
  }
  if (/\.md$/i.test(filePath) || /(?:^|\/)docs\//i.test(filePath)) {
    return { bucket: 'docs', reason: 'documentation_file' }
  }
  if (filePath.startsWith('.github/') || /(?:^|\/)scripts\//i.test(filePath)) {
    return { bucket: 'ci_or_scripts', reason: 'ci_or_toolchain_script' }
  }
  if (!filePath.startsWith('patmail-extension/src/')) {
    return { bucket: 'out_of_scan_scope', reason: 'outside_extension_src_scan_scope' }
  }
  return { bucket: 'unmapped_other', reason: 'in_src_without_graph_or_evidence_match' }
}

/**
 * Combines graph semantic diff, file-level diff, and display/location diff while keeping
 * all three categories strictly separate and enforcing file-bucket conservation.
 */
export function classifyChangedFilesAndSeeds({
  baseSnapshot = null,
  headSnapshot = null,
  fileChanges = [],
  graphDiff = null,
  fileAnalysisMode = 'graph_only',
}) {
  const baseIdx = buildSnapshotFileIndex(baseSnapshot)
  const headIdx = buildSnapshotFileIndex(headSnapshot)
  const baseEdgeMap = new Map((baseSnapshot?.graph?.edges ?? []).map(e => [e.id, e]))
  const headEdgeMap = new Map((headSnapshot?.graph?.edges ?? []).map(e => [e.id, e]))

  const bucketCounts = Object.fromEntries(BUCKET_NAMES.map(b => [b, 0]))
  const classifiedFiles = []
  const seeds = []
  let changedFilesWithHeadEvidence = 0
  let changedFilesWithBaseEvidence = 0

  for (const fc of fileChanges) {
    const newPath = fc.path
    const oldPath = fc.oldPath ?? (fc.status === 'deleted' || fc.status === 'modified' ? fc.path : '')
    const baseNodeIds = oldPath ? [...new Set(baseIdx.nodesByPath.get(oldPath) ?? [])].sort(compareStable) : []
    const headNodeIds =
      fc.status !== 'deleted' ? [...new Set(headIdx.nodesByPath.get(newPath) ?? [])].sort(compareStable) : []
    const baseEvidenceIds = oldPath ? [...new Set(baseIdx.evByPath.get(oldPath) ?? [])].sort(compareStable) : []
    const headEvidenceIds =
      fc.status !== 'deleted' ? [...new Set(headIdx.evByPath.get(newPath) ?? [])].sort(compareStable) : []
    const referencedBaseNodeIds = [...new Set(baseEvidenceIds.flatMap(id => baseIdx.nodeIdsByEvId.get(id) ?? []))].sort(
      compareStable,
    )
    const referencedHeadNodeIds = [...new Set(headEvidenceIds.flatMap(id => headIdx.nodeIdsByEvId.get(id) ?? []))].sort(
      compareStable,
    )
    const referencedBaseEdgeIds = [...new Set(baseEvidenceIds.flatMap(id => baseIdx.edgeIdsByEvId.get(id) ?? []))].sort(
      compareStable,
    )
    const referencedHeadEdgeIds = [...new Set(headEvidenceIds.flatMap(id => headIdx.edgeIdsByEvId.get(id) ?? []))].sort(
      compareStable,
    )
    if (baseEvidenceIds.length > 0) changedFilesWithBaseEvidence += 1
    if (headEvidenceIds.length > 0) changedFilesWithHeadEvidence += 1

    const { bucket, reason } = classifyBucket(newPath, baseNodeIds, headNodeIds, baseEvidenceIds, headEvidenceIds)
    bucketCounts[bucket] += 1
    classifiedFiles.push({
      bucket,
      status: fc.status,
      rawStatus: fc.rawStatus,
      path: newPath,
      ...(fc.oldPath ? { oldPath: fc.oldPath } : {}),
      baseNodeIds,
      headNodeIds,
      baseEvidenceIds,
      headEvidenceIds,
      ...(bucket === 'evidence_only_src'
        ? {
            referencedBaseNodeIds,
            referencedHeadNodeIds,
            referencedBaseEdgeIds,
            referencedHeadEdgeIds,
          }
        : {}),
      reason,
    })

    if (bucket === 'mapped_src_module') {
      const kind =
        fc.status === 'added'
          ? 'file_module_added'
          : fc.status === 'deleted'
            ? 'file_module_removed'
            : fc.status === 'renamed'
              ? 'file_module_renamed'
              : 'file_module_modified'
      const sideScope = fc.status === 'added' ? 'head' : fc.status === 'deleted' ? 'base' : 'both'
      seeds.push({
        seedId: `seed:${kind}:${newPath}${fc.oldPath ? `<-${fc.oldPath}` : ''}`,
        kind,
        granularity: 'file_level',
        label: '文件级可能影响',
        sideScope,
        filePath: newPath,
        ...(fc.oldPath ? { oldFilePath: fc.oldPath } : {}),
        nodeId: headNodeIds[0] ?? baseNodeIds[0],
        baseNodeIds,
        headNodeIds,
        evidenceIdsBase: baseEvidenceIds,
        evidenceIdsHead: headEvidenceIds,
        reason: `file_${fc.status}`,
      })
    } else if (bucket === 'evidence_only_src') {
      const sideScope =
        headEvidenceIds.length > 0 && baseEvidenceIds.length > 0 ? 'both' : headEvidenceIds.length > 0 ? 'head' : 'base'
      seeds.push({
        seedId: `seed:file_evidence_only:${newPath}`,
        kind: 'file_evidence_only',
        granularity: 'file_level',
        label: '文件级可能影响（仅证据位置命中，调用方与实现方需结合证据区分）',
        sideScope,
        filePath: newPath,
        ...(fc.oldPath ? { oldFilePath: fc.oldPath } : {}),
        baseNodeIds: [],
        headNodeIds: [],
        referencedBaseNodeIds,
        referencedHeadNodeIds,
        referencedBaseEdgeIds,
        referencedHeadEdgeIds,
        evidenceIdsBase: baseEvidenceIds,
        evidenceIdsHead: headEvidenceIds,
        reason: 'evidence_location_file_changed',
      })
    }
  }

  // Graph semantic changes -> exact node/edge seeds (display & location changes NEVER create callsite seeds!)
  const sem = graphDiff?.semanticChanges ?? {}
  for (const edgeId of sem.addedEdges ?? []) {
    const edge = headEdgeMap.get(edgeId)
    if (!edge) continue
    seeds.push({
      seedId: `seed:edge_added:${edgeId}`,
      kind: 'edge_added',
      granularity: 'semantic_edge',
      label: '新增依赖边',
      sideScope: 'head',
      edgeId,
      fromId: edge.from,
      toId: edge.to,
      baseNodeIds: [],
      headNodeIds: [edge.from, edge.to],
      evidenceIdsBase: [],
      evidenceIdsHead: [...(edge.evidenceIds ?? [])].sort(compareStable),
      reason: 'graph_edge_added',
    })
  }
  for (const edgeId of sem.removedEdges ?? []) {
    const edge = baseEdgeMap.get(edgeId)
    if (!edge) continue
    seeds.push({
      seedId: `seed:edge_removed:${edgeId}`,
      kind: 'edge_removed',
      granularity: 'semantic_edge',
      label: '删除依赖边',
      sideScope: 'base',
      edgeId,
      fromId: edge.from,
      toId: edge.to,
      baseNodeIds: [edge.from, edge.to],
      headNodeIds: [],
      evidenceIdsBase: [...(edge.evidenceIds ?? [])].sort(compareStable),
      evidenceIdsHead: [],
      reason: 'graph_edge_removed',
    })
  }
  for (const upd of sem.updatedEdges ?? []) {
    const bEdge = baseEdgeMap.get(upd.edgeId)
    const hEdge = headEdgeMap.get(upd.edgeId)
    seeds.push({
      seedId: `seed:edge_updated:${upd.edgeId}`,
      kind: 'edge_updated',
      granularity: 'semantic_edge',
      label: '依赖边语义变更',
      sideScope: 'both',
      edgeId: upd.edgeId,
      fromId: hEdge?.from ?? bEdge?.from ?? upd.from,
      toId: hEdge?.to ?? bEdge?.to ?? upd.to,
      baseNodeIds: bEdge ? [bEdge.from, bEdge.to] : [],
      headNodeIds: hEdge ? [hEdge.from, hEdge.to] : [],
      evidenceIdsBase: [...(bEdge?.evidenceIds ?? [])].sort(compareStable),
      evidenceIdsHead: [...(hEdge?.evidenceIds ?? [])].sort(compareStable),
      reason: 'graph_edge_updated',
    })
  }
  for (const nodeId of sem.addedNodes ?? []) {
    seeds.push({
      seedId: `seed:node_added:${nodeId}`,
      kind: 'node_added',
      granularity: 'semantic_node',
      label: '新增节点',
      sideScope: 'head',
      nodeId,
      baseNodeIds: [],
      headNodeIds: [nodeId],
      evidenceIdsBase: [],
      evidenceIdsHead: [],
      reason: 'graph_node_added',
    })
  }
  for (const nodeId of sem.removedNodes ?? []) {
    seeds.push({
      seedId: `seed:node_removed:${nodeId}`,
      kind: 'node_removed',
      granularity: 'semantic_node',
      label: '删除节点',
      sideScope: 'base',
      nodeId,
      baseNodeIds: [nodeId],
      headNodeIds: [],
      evidenceIdsBase: [],
      evidenceIdsHead: [],
      reason: 'graph_node_removed',
    })
  }
  for (const upd of sem.updatedNodes ?? []) {
    seeds.push({
      seedId: `seed:node_updated:${upd.nodeId}`,
      kind: 'node_updated',
      granularity: 'semantic_node',
      label: '节点语义变更',
      sideScope: 'both',
      nodeId: upd.nodeId,
      baseNodeIds: [upd.nodeId],
      headNodeIds: [upd.nodeId],
      evidenceIdsBase: [],
      evidenceIdsHead: [],
      reason: 'graph_node_updated',
    })
  }

  classifiedFiles.sort((a, b) => compareStable(a.path, b.path) || compareStable(a.oldPath ?? '', b.oldPath ?? ''))
  seeds.sort((a, b) => compareStable(a.seedId, b.seedId))

  return {
    fileAnalysisMode,
    fileAnalysisNotice: fileAnalysisMode === 'graph_only' ? '仅分析图结构，未检查文件实现' : null,
    totalChangedFiles: classifiedFiles.length,
    changedFilesWithHeadEvidence,
    changedFilesWithBaseEvidence,
    bucketCounts,
    classifiedFiles,
    seeds,
    displayChangeCount: graphDiff?.displayChanges?.length ?? 0,
    locationChangeCount: graphDiff?.locationChanges?.length ?? 0,
  }
}

export function isPathInsideRepo(repoRoot, absPath) {
  const rel = relative(resolve(repoRoot), resolve(absPath))
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel))
}
