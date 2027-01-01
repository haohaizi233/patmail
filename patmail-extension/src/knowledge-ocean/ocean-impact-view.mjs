// Pure, browser-safe view helpers for Knowledge Ocean Phase 14.4-B/C:
// - Optional impact-summary payload validation & async SHA-256 verification
// - Deterministic ranked asset search with filters & duplicate-name disambiguation
// - Factual 3-tab asset impact detail (scope / path evidence / reuse reference)
// - Desensitized plain-text regression summary formatter
// Zero Node built-ins, DOM, Vue, Three.js, or Chrome APIs.

import { canonicalJson, compareStable, sha256HexBrowser } from './ocean-canonical.mjs'

export const IMPACT_SUMMARY_SCHEMA_VERSION = 2
export const MAX_IMPACT_SUMMARY_BYTES = 2 * 1024 * 1024
export const MAX_SUMMARY_WORKFLOWS = 200
export const MAX_SUMMARY_REASONS_PER_WORKFLOW = 50
export const MAX_SUMMARY_REMOVED_EDGES = 500
export const MAX_SUMMARY_EXCLUDED_CHANGES = 500
export const MAX_SUMMARY_GAPS = 100
export const MAX_SUMMARY_DEPTH = 8

const HEX64_RE = /^[a-f0-9]{64}$/
const VALID_VIEWS = new Set(['business', 'engineering'])
const ABSOLUTE_PATH_RE = /(?:^[A-Za-z]:[\\/]|^\/Users\/|^\/home\/|^\/var\/|^\\\\)/
const ALLOWED_SUMMARY_KEYS = new Set([
  'schemaVersion',
  'analysisVersion',
  'view',
  'contentId',
  'projectionDigest',
  'sourceDigest',
  'reportDigest',
  'summaryDigest',
  'baseCommit',
  'headCommit',
  'fileAnalysisMode',
  'fileAnalysisNotice',
  'totalChangedFiles',
  'graphDiffSummary',
  'seedAccounting',
  'excludedChangesCount',
  'excludedChanges',
  'removedEdges',
  'byWorkflow',
  'gaps',
  'coverageStatus',
  'disclaimer',
])
const SOURCE_MISMATCH_CODES = new Set([
  'SUMMARY_VIEW_MISMATCH',
  'SUMMARY_CONTENT_ID_MISMATCH',
  'SUMMARY_PROJECTION_DIGEST_MISMATCH',
  'SUMMARY_SOURCE_DIGEST_MISMATCH',
  'SUMMARY_HEAD_COMMIT_MISMATCH',
])

export function getUtf8ByteLength(str) {
  if (typeof str !== 'string') return 0
  return new TextEncoder().encode(str).byteLength
}

export function isSummarySourceMismatchError(code) {
  return typeof code === 'string' && SOURCE_MISMATCH_CODES.has(code)
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function scanDepth(value, currentDepth, maxDepth, errors, pathLabel) {
  if (value === null || typeof value !== 'object') return
  if (currentDepth > maxDepth) {
    errors.push({
      code: 'SUMMARY_DEPTH_EXCEEDED',
      message: `Nesting depth (${currentDepth}) exceeds maximum (${maxDepth}) at ${pathLabel}`,
      path: pathLabel,
    })
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanDepth(value[i], currentDepth + 1, maxDepth, errors, `${pathLabel}[${i}]`)
      if (errors.some(e => e.code === 'SUMMARY_DEPTH_EXCEEDED')) return
    }
    return
  }
  for (const [k, v] of Object.entries(value)) {
    scanDepth(v, currentDepth + 1, maxDepth, errors, `${pathLabel}.${k}`)
    if (errors.some(e => e.code === 'SUMMARY_DEPTH_EXCEEDED')) return
  }
}

function scanAbsolutePaths(value, errors, pathLabel) {
  if (typeof value === 'string') {
    if (ABSOLUTE_PATH_RE.test(value)) {
      errors.push({
        code: 'ABSOLUTE_PATH_LEAK',
        message: `Absolute path detected at ${pathLabel}`,
        path: pathLabel,
      })
    }
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanAbsolutePaths(value[i], errors, `${pathLabel}[${i}]`)
    }
    return
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      scanAbsolutePaths(v, errors, `${pathLabel}.${k}`)
    }
  }
}

export function validateImpactSummaryPayload(payload, expected = {}) {
  const errors = []
  const push = (code, message, path = 'impact-summary.json') => {
    errors.push({ code, message, path })
  }

  if (!isPlainObject(payload)) {
    push('INVALID_SUMMARY_SHAPE', 'Impact summary must be a plain object')
    return { ok: false, errors }
  }
  scanDepth(payload, 0, MAX_SUMMARY_DEPTH, errors, 'impact-summary')
  for (const key of Object.keys(payload)) {
    if (!ALLOWED_SUMMARY_KEYS.has(key)) {
      push('SUMMARY_UNKNOWN_FIELD', `Unexpected field in impact summary: ${key}`, key)
    }
  }
  if (payload.schemaVersion === 1) {
    push(
      'SUMMARY_SCHEMA_UNSUPPORTED',
      '旧版 schemaVersion=1 摘要缺少来源强绑定与规则排除对账，请重新生成',
      'schemaVersion',
    )
  } else if (payload.schemaVersion !== IMPACT_SUMMARY_SCHEMA_VERSION) {
    push(
      'SUMMARY_SCHEMA_UNSUPPORTED',
      `Expected schemaVersion ${IMPACT_SUMMARY_SCHEMA_VERSION}, got ${String(payload.schemaVersion)}`,
      'schemaVersion',
    )
  }
  if (!VALID_VIEWS.has(payload.view)) {
    push('SUMMARY_INVALID_VIEW', `Invalid view: ${String(payload.view)}`, 'view')
  } else if (expected.view && payload.view !== expected.view) {
    push(
      'SUMMARY_VIEW_MISMATCH',
      `Summary view (${payload.view}) does not match active view (${expected.view})`,
      'view',
    )
  }
  if (typeof payload.contentId !== 'string' || !payload.contentId) {
    push('SUMMARY_MISSING_CONTENT_ID', 'Missing contentId binding', 'contentId')
  } else if (expected.contentId && payload.contentId !== expected.contentId) {
    push(
      'SUMMARY_CONTENT_ID_MISMATCH',
      `Summary contentId (${payload.contentId}) does not match active generation (${expected.contentId})`,
      'contentId',
    )
  }
  if (typeof payload.projectionDigest !== 'string' || !HEX64_RE.test(payload.projectionDigest)) {
    push('SUMMARY_INVALID_PROJECTION_DIGEST', 'Invalid projectionDigest format', 'projectionDigest')
  } else if (expected.projectionDigest && payload.projectionDigest !== expected.projectionDigest) {
    push('SUMMARY_PROJECTION_DIGEST_MISMATCH', 'Summary projectionDigest does not match active generation', 'projectionDigest')
  }
  if (typeof payload.sourceDigest !== 'string' || !HEX64_RE.test(payload.sourceDigest)) {
    push('SUMMARY_INVALID_SOURCE_DIGEST', 'Invalid sourceDigest format', 'sourceDigest')
  } else if (expected.sourceDigest && payload.sourceDigest !== expected.sourceDigest) {
    push('SUMMARY_SOURCE_DIGEST_MISMATCH', 'Summary sourceDigest does not match active snapshot', 'sourceDigest')
  }
  if (typeof payload.reportDigest !== 'string' || !HEX64_RE.test(payload.reportDigest)) {
    push('SUMMARY_INVALID_REPORT_DIGEST', 'Invalid reportDigest format', 'reportDigest')
  }
  if (typeof payload.headCommit !== 'string' || payload.headCommit.length === 0) {
    push('SUMMARY_MISSING_HEAD_COMMIT', 'Missing headCommit source binding', 'headCommit')
  } else if (
    expected.headCommit &&
    expected.headCommit !== 'unknown' &&
    payload.headCommit !== expected.headCommit
  ) {
    push(
      'SUMMARY_HEAD_COMMIT_MISMATCH',
      `Summary headCommit (${payload.headCommit}) does not match active sourceCommit (${expected.headCommit})`,
      'headCommit',
    )
  }
  if (typeof payload.summaryDigest !== 'string' || !HEX64_RE.test(payload.summaryDigest)) {
    push('SUMMARY_INVALID_DIGEST', 'Invalid summaryDigest format', 'summaryDigest')
  }

  if (!Array.isArray(payload.byWorkflow)) {
    push('SUMMARY_MISSING_WORKFLOWS', 'byWorkflow must be an array', 'byWorkflow')
  } else if (payload.byWorkflow.length > MAX_SUMMARY_WORKFLOWS) {
    push(
      'SUMMARY_WORKFLOW_LIMIT_EXCEEDED',
      `byWorkflow (${payload.byWorkflow.length}) exceeds ${MAX_SUMMARY_WORKFLOWS}`,
      'byWorkflow',
    )
  } else {
    for (let i = 0; i < payload.byWorkflow.length; i += 1) {
      const row = payload.byWorkflow[i]
      if (!isPlainObject(row) || typeof row.workflowId !== 'string' || !Array.isArray(row.reasons)) {
        push('SUMMARY_INVALID_WORKFLOW_ROW', `Invalid workflow row at index ${i}`, `byWorkflow[${i}]`)
        continue
      }
      if (row.reasons.length === 0) {
        push('SUMMARY_EMPTY_WORKFLOW_REASONS', `Workflow ${row.workflowId} must have at least 1 reason`, `byWorkflow[${i}].reasons`)
      }
      if (row.reasons.length > MAX_SUMMARY_REASONS_PER_WORKFLOW) {
        push(
          'SUMMARY_REASON_LIMIT_EXCEEDED',
          `Workflow ${row.workflowId} reasons (${row.reasons.length}) exceeds ${MAX_SUMMARY_REASONS_PER_WORKFLOW}`,
          `byWorkflow[${i}].reasons`,
        )
      }
      if (typeof row.reasonCount !== 'number' || !Number.isInteger(row.reasonCount) || row.reasonCount < row.reasons.length) {
        push(
          'SUMMARY_REASON_COUNT_MISMATCH',
          `Workflow ${row.workflowId} reasonCount (${String(row.reasonCount)}) must be >= reasons.length (${row.reasons.length})`,
          `byWorkflow[${i}].reasonCount`,
        )
      } else if (
        row.truncatedReasonCount !== undefined &&
        row.truncatedReasonCount !== row.reasonCount - row.reasons.length
      ) {
        push(
          'SUMMARY_REASON_COUNT_MISMATCH',
          `Workflow ${row.workflowId} truncatedReasonCount (${String(row.truncatedReasonCount)}) must equal ${row.reasonCount - row.reasons.length}`,
          `byWorkflow[${i}].truncatedReasonCount`,
        )
      }
    }
  }

  if (payload.removedEdges !== undefined) {
    if (!Array.isArray(payload.removedEdges)) {
      push('SUMMARY_INVALID_REMOVED_EDGES', 'removedEdges must be an array', 'removedEdges')
    } else if (payload.removedEdges.length > MAX_SUMMARY_REMOVED_EDGES) {
      push(
        'SUMMARY_REMOVED_EDGE_LIMIT_EXCEEDED',
        `removedEdges (${payload.removedEdges.length}) exceeds ${MAX_SUMMARY_REMOVED_EDGES}`,
        'removedEdges',
      )
    }
  }

  if (payload.excludedChanges !== undefined) {
    if (!Array.isArray(payload.excludedChanges)) {
      push('SUMMARY_INVALID_EXCLUDED_CHANGES', 'excludedChanges must be an array', 'excludedChanges')
    } else if (payload.excludedChanges.length > MAX_SUMMARY_EXCLUDED_CHANGES) {
      push(
        'SUMMARY_EXCLUDED_CHANGES_LIMIT_EXCEEDED',
        `excludedChanges (${payload.excludedChanges.length}) exceeds ${MAX_SUMMARY_EXCLUDED_CHANGES}`,
        'excludedChanges',
      )
    }
  }

  if (payload.gaps !== undefined) {
    if (!Array.isArray(payload.gaps)) {
      push('SUMMARY_INVALID_GAPS', 'gaps must be an array', 'gaps')
    } else if (payload.gaps.length > MAX_SUMMARY_GAPS) {
      push(
        'SUMMARY_GAPS_LIMIT_EXCEEDED',
        `gaps (${payload.gaps.length}) exceeds ${MAX_SUMMARY_GAPS}`,
        'gaps',
      )
    }
  }

  scanAbsolutePaths(payload, errors, 'impact-summary')
  return { ok: errors.length === 0, errors }
}

export async function verifyImpactSummaryDigestAsync(payload) {
  if (!isPlainObject(payload) || typeof payload.summaryDigest !== 'string' || !HEX64_RE.test(payload.summaryDigest)) {
    return { ok: false, code: 'SUMMARY_INVALID_DIGEST', message: 'summaryDigest missing or malformed' }
  }
  const { summaryDigest, ...core } = payload
  const expected = await sha256HexBrowser(canonicalJson(core))
  if (summaryDigest !== expected) {
    return {
      ok: false,
      code: 'SUMMARY_DIGEST_MISMATCH',
      message: 'Impact summary content digest mismatch',
    }
  }
  return { ok: true }
}

function buildChangedNodeIdSet(impactSummary) {
  const changed = new Set()
  if (!impactSummary || !Array.isArray(impactSummary.byWorkflow)) return changed
  for (const row of impactSummary.byWorkflow) {
    for (const reason of row.reasons ?? []) {
      if (reason.nodeId) changed.add(reason.nodeId)
      if (reason.filePath) {
        const bare = reason.filePath.replace(/^patmail-extension\//, '')
        changed.add(`module:${bare}`)
      }
    }
  }
  for (const rem of impactSummary.removedEdges ?? []) {
    if (rem.fromId) changed.add(rem.fromId)
    if (rem.toId) changed.add(rem.toId)
  }
  return changed
}

function buildAssetEvidencePathIndex(projection) {
  const evRefs = projection?.evidenceRefs ?? {}
  const pathsByNode = new Map()
  const addPath = (nodeId, pathStr) => {
    if (!nodeId || !pathStr) return
    let set = pathsByNode.get(nodeId)
    if (!set) {
      set = new Set()
      pathsByNode.set(nodeId, set)
    }
    set.add(pathStr)
  }
  for (const link of projection?.displayLinks ?? []) {
    for (const proof of link.proofs ?? []) {
      for (const eid of proof.evidenceIds ?? []) {
        const ev = evRefs[eid]
        if (ev?.repoRelativePath) {
          addPath(link.source, ev.repoRelativePath)
          addPath(link.target, ev.repoRelativePath)
        }
      }
    }
  }
  return pathsByNode
}

function assetBasename(id) {
  const parts = String(id ?? '').split('/')
  return parts[parts.length - 1] ?? ''
}

export function searchOceanAssetsRanked(domainView, options = {}) {
  const projection = domainView?.projection
  if (!projection) return []
  const q = String(options.query ?? '').trim().toLowerCase()
  const categoryId = String(options.categoryId ?? '')
  const kindFilter = String(options.kindFilter ?? '')
  const sharedOnly = Boolean(options.sharedOnly)
  const credibilityFilter = options.credibilityFilter ?? 'all'
  const changedOnly = Boolean(options.changedOnly)
  const limit = Math.max(1, Number(options.limit ?? 100))
  const assetIndex = projection.assetIndex ?? {}
  const changedIds = buildChangedNodeIdSet(options.impactSummary ?? null)
  const evPathsByNode = q ? buildAssetEvidencePathIndex(projection) : null

  const condByAsset = new Set()
  const confByAsset = new Set()
  for (const link of projection.displayLinks ?? []) {
    if (link.relation !== 'dependency') continue
    if (link.resolution === 'conditional') {
      condByAsset.add(link.source)
      condByAsset.add(link.target)
    } else if (link.resolution === 'confirmed') {
      confByAsset.add(link.source)
      confByAsset.add(link.target)
    }
  }

  const matched = []
  for (const node of projection.visibleNodes ?? []) {
    if (node.kind === 'workflow' || node.kind === 'metric') continue
    if (categoryId && node.categoryId !== categoryId) continue
    if (kindFilter && node.kind !== kindFilter) continue
    const idxEntry = assetIndex[node.id]
    const reverseCount = idxEntry?.reverseWorkflowIds?.length ?? 0
    const directCount = idxEntry?.directReferenceCount ?? 0
    if (sharedOnly && reverseCount < 2) continue
    const hasConditional = condByAsset.has(node.id)
    const hasConfirmed = confByAsset.has(node.id)
    if (credibilityFilter === 'confirmed' && !hasConfirmed) continue
    if (credibilityFilter === 'conditional' && !hasConditional) continue
    const isChanged = changedIds.has(node.id)
    if (changedOnly && !isChanged) continue

    let matchTier = 0
    if (q) {
      const idLow = node.id.toLowerCase()
      const labelLow = String(node.label ?? '').toLowerCase()
      const baseLow = assetBasename(node.id).toLowerCase()
      const catLow = String(node.categoryId ?? '').toLowerCase()
      const evPaths = evPathsByNode?.get(node.id)
      const pathHit = evPaths ? [...evPaths].some(p => p.toLowerCase().includes(q)) : false
      const normalizedQ = q.replaceAll('.', '').replaceAll('-', '')
      const labelNorm = labelLow.replaceAll('.', '').replaceAll('-', '')
      const idNorm = idLow.replaceAll('.', '').replaceAll('-', '')

      if (idLow === q || labelLow === q || baseLow === q || (normalizedQ && labelNorm === normalizedQ)) {
        matchTier = 1
      } else if (
        labelLow.startsWith(q) ||
        baseLow.startsWith(q) ||
        idLow.startsWith(q) ||
        idLow.split(':').slice(1).join(':').startsWith(q)
      ) {
        matchTier = 2
      } else if (
        labelLow.includes(q) ||
        idLow.includes(q) ||
        catLow.includes(q) ||
        pathHit ||
        (normalizedQ.length >= 3 && (labelNorm.includes(normalizedQ) || idNorm.includes(normalizedQ)))
      ) {
        matchTier = 3
      } else {
        continue
      }
    }

    const disambiguatedLabel = domainView.getNodeDisplayLabel(node)
    const hasDup = domainView.hasDuplicateLabel(node.label)
    const idTail = node.id.split(':').slice(1).join(':') || node.id
    matched.push({
      id: node.id,
      kind: node.kind,
      label: node.label,
      categoryId: node.categoryId,
      disambiguatedLabel,
      sourceHint: hasDup ? idTail : '',
      reverseWorkflowCount: reverseCount,
      directReferenceCount: directCount,
      hasConditional,
      isChanged,
      matchTier,
    })
  }

  matched.sort((a, b) => {
    if (a.matchTier !== b.matchTier) return a.matchTier - b.matchTier
    if (a.isChanged !== b.isChanged) return a.isChanged ? -1 : 1
    if (b.reverseWorkflowCount !== a.reverseWorkflowCount) return b.reverseWorkflowCount - a.reverseWorkflowCount
    return compareStable(a.id, b.id)
  })

  return matched.slice(0, limit).map(({ matchTier: _t, ...rest }) => rest)
}

function isInternalInfraAsset(assetId, idxEntry) {
  if (idxEntry?.isInfrastructureHub) return true
  const s = String(assetId ?? '').toLowerCase()
  return (
    s.includes('/telemetry/') ||
    s.includes('/persistence/') ||
    s.includes('indexed-db') ||
    s.includes('/shared/infra')
  )
}

export function deriveAssetImpactDetail(domainView, assetId, options = {}) {
  const projection = domainView?.projection
  const node = domainView?.nodeById.get(assetId)
  if (!projection || !node) return null

  const view = domainView.manifest?.view === 'engineering' ? 'engineering' : 'business'
  const idxEntry = projection.assetIndex?.[assetId]
  const evRefs = projection.evidenceRefs ?? {}
  const proofStore = projection.proofStore ?? {}
  const wfSummaryById = domainView.workflowSummaryById ?? new Map()
  const impactSummary = options.impactSummary ?? null

  const reverseWorkflowIds = [...(idxEntry?.reverseWorkflowIds ?? [])].sort(compareStable)
  const forwardWorkflowIds = new Set(idxEntry?.forwardWorkflowIds ?? [])
  const outOfBudgetWorkflowIds = new Set(idxEntry?.outOfBudgetWorkflowIds ?? [])

  // Build reverse dependency subgraph leading into assetId
  const incomingByTarget = new Map()
  for (const link of projection.displayLinks ?? []) {
    if (link.relation !== 'dependency') continue
    let list = incomingByTarget.get(link.target)
    if (!list) {
      list = []
      incomingByTarget.set(link.target, list)
    }
    list.push(link)
  }

  const visitedNodes = new Set([assetId])
  const relevantLinks = new Map()
  const queue = [assetId]
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    for (const link of incomingByTarget.get(cur) ?? []) {
      relevantLinks.set(link.id, link)
      if (!visitedNodes.has(link.source)) {
        visitedNodes.add(link.source)
        queue.push(link.source)
      }
    }
  }

  const linksByWorkflow = new Map()
  for (const wfId of reverseWorkflowIds) {
    linksByWorkflow.set(wfId, [])
  }
  for (const link of relevantLinks.values()) {
    for (const wfId of link.workflowIds ?? []) {
      if (!linksByWorkflow.has(wfId)) continue
      linksByWorkflow.get(wfId).push(link)
    }
  }

  // Index change reasons from optional impactSummary by workflowId
  const changeReasonsByWf = new Map()
  if (impactSummary && Array.isArray(impactSummary.byWorkflow)) {
    for (const row of impactSummary.byWorkflow) {
      changeReasonsByWf.set(row.workflowId, row.reasons ?? [])
    }
  }

  const workflowItems = []
  const pathEvidenceGroups = []
  let conditionalWorkflowCount = 0
  const allConditions = new Set()
  const upstreamModuleCounts = new Map()
  const missingEvidenceGaps = new Set()

  for (const wfId of reverseWorkflowIds) {
    const wfNode = domainView.nodeById.get(wfId)
    const wfSum = wfSummaryById.get(wfId)
    const wfLinks = (linksByWorkflow.get(wfId) ?? []).sort((a, b) => compareStable(a.id, b.id))
    let isCond = false
    const wfConds = new Set()
    const segments = []
    const wfEvidencePaths = new Set()

    for (const link of wfLinks) {
      const ownerEntry = link.ownerIndex?.[wfId]
      const proof = ownerEntry?.proofRef ? proofStore[ownerEntry.proofRef] : null
      const grade = ownerEntry?.grade ?? link.resolution
      if (grade === 'conditional' || ownerEntry?.rootPathGrade === 'conditional' || ownerEntry?.segmentGrade === 'conditional') {
        isCond = true
        const condNote = ownerEntry?.segmentGrade === 'conditional' ? '条件调用分支' : '上游路径含条件分支'
        wfConds.add(condNote)
        allConditions.add(`${wfNode?.label ?? wfId}: ${condNote}`)
      }
      const evItems = (proof?.evidenceIds ?? [])
        .map(eid => evRefs[eid])
        .filter(Boolean)
        .map(ev => {
          wfEvidencePaths.add(ev.repoRelativePath)
          upstreamModuleCounts.set(ev.repoRelativePath, (upstreamModuleCounts.get(ev.repoRelativePath) ?? 0) + 1)
          return {
            id: ev.id,
            repoRelativePath: ev.repoRelativePath,
            lineStart: ev.lineStart,
            lineEnd: ev.lineEnd,
            symbol: ev.symbol ?? '',
          }
        })
      if (evItems.length === 0) {
        missingEvidenceGaps.add(`${wfNode?.label ?? wfId} 存在未附着代码行号的折叠段 (${link.id})`)
      }
      segments.push({
        linkId: link.id,
        source: link.source,
        sourceLabel: domainView.getNodeDisplayLabel(domainView.nodeById.get(link.source) ?? { id: link.source, label: link.source }),
        target: link.target,
        targetLabel: domainView.getNodeDisplayLabel(domainView.nodeById.get(link.target) ?? { id: link.target, label: link.target }),
        relation: link.relation,
        grade: grade === 'conditional' ? 'conditional' : 'confirmed',
        rootPathGrade: ownerEntry?.rootPathGrade ?? grade,
        segmentGrade: ownerEntry?.segmentGrade ?? link.resolution,
        sourceEdgeIds: proof?.sourceEdgeIds ?? [],
        hiddenNodeCount: proof?.hiddenNodeCount ?? 0,
        evidence: evItems,
        snapshotSide: 'head',
      })
    }

    if (isCond) conditionalWorkflowCount += 1
    const oobKey = `${wfId}|${assetId}`
    const oob = projection.outOfBudgetPaths?.[oobKey]
    if (outOfBudgetWorkflowIds.has(wfId) && !oob) {
      missingEvidenceGaps.add(`${wfNode?.label ?? wfId} 超过当前视图展开预算，需切工程视图或用 CLI 查看完整链路`)
    }

    workflowItems.push({
      workflowId: wfId,
      label: wfNode?.label ?? wfSum?.label ?? wfId,
      categoryId: wfNode?.categoryId ?? wfSum?.categoryId ?? '',
      grade: isCond ? 'conditional' : 'confirmed',
      inForwardProjection: forwardWorkflowIds.has(wfId),
      isOutOfBudget: outOfBudgetWorkflowIds.has(wfId),
      linkIds: wfLinks.map(l => l.id),
      conditions: [...wfConds],
      changeReasons: changeReasonsByWf.get(wfId) ?? [],
      evidencePaths: [...wfEvidencePaths].sort(compareStable).slice(0, 6),
    })

    pathEvidenceGroups.push({
      workflowId: wfId,
      workflowLabel: wfNode?.label ?? wfSum?.label ?? wfId,
      grade: isCond ? 'conditional' : 'confirmed',
      isOutOfBudget: outOfBudgetWorkflowIds.has(wfId),
      oobEdgeIds: oob?.sourceEdgeIds ?? [],
      segments,
    })
  }

  const unverifiedLinkCount = (projection.unverifiedLinks ?? []).filter(
    u => u.source === assetId || u.target === assetId,
  ).length

  const removedPaths = []
  if (impactSummary && Array.isArray(impactSummary.removedEdges)) {
    for (const rem of impactSummary.removedEdges) {
      if (rem.toId === assetId || rem.fromId === assetId) {
        removedPaths.push({
          seedId: rem.seedId,
          edgeId: rem.edgeId,
          fromId: rem.fromId,
          toId: rem.toId,
          baseWorkflowIds: rem.baseWorkflowIds ?? [],
        })
      }
    }
  }

  const coverageGaps = []
  if (view === 'business') {
    coverageGaps.push('当前为业务投影视图（depth=5），底层内部模块可能被折叠；如需完整模块链路请切换工程视图。')
  }
  if (idxEntry?.reverseTruncated) {
    coverageGaps.push('反向可达遍历已触及预算上限，展示数量为已知下界。')
  }
  if (outOfBudgetWorkflowIds.size > 0) {
    coverageGaps.push(`有 ${outOfBudgetWorkflowIds.size} 个工作流在正向展开预算之外，可在卡片中展开范围外路径。`)
  }
  if (unverifiedLinkCount > 0) {
    coverageGaps.push(`另有 ${unverifiedLinkCount} 条候选/未解析关联未计入可信工作流数。`)
  }
  if (idxEntry?.unbound) {
    coverageGaps.push('该资产存在未绑定能力记录。')
  }

  const isInternalInfra = isInternalInfraAsset(assetId, idxEntry)
  const recommendedModules = [...upstreamModuleCounts.entries()]
    .sort((a, b) => b[1] - a[1] || compareStable(a[0], b[0]))
    .slice(0, 8)
    .map(([repoRelativePath, refCount]) => ({ repoRelativePath, refCount }))

  if (!impactSummary) {
    missingEvidenceGaps.add('尚未加载版本对照摘要，无法区分近期新增或移除的调用边。')
  }
  if (isInternalInfra) {
    missingEvidenceGaps.add('属于底层/内部基础设施，复用前需确认是否违反分层边界与权限约束。')
  }

  return {
    impactScope: {
      assetId,
      label: node.label,
      kind: node.kind,
      view,
      scopeLabel: view === 'business' ? '业务视图已投影范围' : '工程视图静态可达范围',
      directReferenceCount: idxEntry?.directReferenceCount ?? 0,
      credibleWorkflowCount: reverseWorkflowIds.length,
      forwardWorkflowCount: forwardWorkflowIds.size,
      outOfBudgetWorkflowCount: outOfBudgetWorkflowIds.size,
      conditionalWorkflowCount,
      unverifiedLinkCount,
      reverseTruncated: Boolean(idxEntry?.reverseTruncated),
      scopeCertainty: idxEntry?.scopeCertainty ?? 'known-scope-only',
      unbound: Boolean(idxEntry?.unbound),
      isInfrastructureHub: Boolean(idxEntry?.isInfrastructureHub),
      coverageGaps,
      workflowItems,
      removedPaths,
    },
    pathEvidence: pathEvidenceGroups,
    reuseReference: {
      reuseWorkflowCount: reverseWorkflowIds.length,
      isInternalInfrastructure: isInternalInfra,
      internalInfraWarning: isInternalInfra
        ? '该资产属于内部基础设施或底层公共模块，不建议业务工作流直接耦合复用。'
        : '',
      representativeWorkflows: workflowItems.slice(0, 6).map(item => ({
        workflowId: item.workflowId,
        label: item.label,
        categoryId: item.categoryId,
        grade: item.grade,
        evidencePaths: item.evidencePaths,
      })),
      conditionsAndBoundaries: [...allConditions].sort(compareStable),
      missingEvidenceGaps: [...missingEvidenceGaps],
      recommendedModules,
    },
  }
}

export const PRIORITY_LABELS_ZH = Object.freeze({
  P1_callsite_change: '高 · 调用关系有变',
  P2_semantic_node: '中 · 语义节点有改动',
  P3_file_level: '低 · 文件实现有改动',
  P4_manual_review: '待核实',
})

export const REASON_KIND_LABELS_ZH = Object.freeze({
  edge_added: '调用关系新增',
  edge_removed: '调用关系已删除',
  edge_updated: '调用关系有变',
  node_added: '语义节点新增',
  node_removed: '语义节点已删除',
  node_updated: '语义节点有改动',
  file_module_added: '文件实现新增',
  file_module_modified: '文件实现有改动',
  file_module_deleted: '文件已删除',
  file_module_renamed: '文件已重命名',
})

export const REASON_SIDE_LABELS_ZH = Object.freeze({
  base_only: '仅旧版',
  head_only: '仅新版',
  both: '两版均有',
  insufficient_evidence: '证据不足/仅部分覆盖',
})

export function formatPriorityLabelZh(priority) {
  return PRIORITY_LABELS_ZH[priority] ?? '待核实'
}

export function formatReasonLabelZh(reason) {
  if (!reason || typeof reason !== 'object') return '待核实'
  const base = REASON_KIND_LABELS_ZH[reason.kind] ?? '待核实'
  const sideLabel = reason.side ? REASON_SIDE_LABELS_ZH[reason.side] ?? '' : ''
  const grade = reason.headGrade ?? reason.baseGrade ?? null
  const gradeTag = grade === 'conditional' ? '仅条件分支' : grade === 'candidate' ? '待核实' : ''
  return [base, sideLabel, gradeTag].filter(Boolean).join(' · ')
}

export function formatDesensitizedRegressionSummaryText(impactSummary) {
  if (!impactSummary || !Array.isArray(impactSummary.byWorkflow)) {
    return ''
  }
  const base = impactSummary.baseCommit ? impactSummary.baseCommit.slice(0, 12) : '无基线'
  const head = impactSummary.headCommit ? impactSummary.headCommit.slice(0, 12) : '未知'
  const lines = [
    'PatMail 知识海洋 · 回归建议摘要（脱敏纯文本）',
    `对比范围: ${base} → ${head}`,
    `分析模式: ${impactSummary.fileAnalysisMode ?? 'graph_only'} · 改动文件: ${impactSummary.totalChangedFiles ?? 0}`,
    `覆盖状态: ${impactSummary.coverageStatus === 'partial' ? '覆盖有限，仍需人工核对' : '当前范围内完整'}`,
    `报告摘要: ${String(impactSummary.reportDigest ?? '').slice(0, 16)}`,
  ]
  if (impactSummary.fileAnalysisNotice) {
    lines.push(`范围说明: ${impactSummary.fileAnalysisNotice}`)
  }
  if (Array.isArray(impactSummary.gaps) && impactSummary.gaps.length > 0) {
    lines.push('覆盖缺口:')
    for (const g of impactSummary.gaps.slice(0, 10)) {
      lines.push(`  - ${g}`)
    }
  }
  lines.push('')
  if (impactSummary.byWorkflow.length === 0) {
    lines.push('当前范围未发现可证实的工作流。这不代表无需回归，请结合覆盖缺口人工核对。')
  } else {
    for (const row of impactSummary.byWorkflow) {
      const shown = (row.reasons ?? []).length
      const total = row.reasonCount ?? shown
      const truncSuffix =
        total > shown
          ? `（已显示 ${shown} / ${total} 条原因，其余 ${total - shown} 条请运行 ocean:impact 查看完整报告）`
          : `（共 ${total} 条原因）`
      lines.push(
        `- [${formatPriorityLabelZh(row.priority)}] ${row.label} ${truncSuffix} · 用例: ${row.testStatus}`,
      )
      for (const r of row.reasons ?? []) {
        lines.push(`  · ${formatReasonLabelZh(r)}: ${r.filePath ?? r.edgeId ?? r.nodeId ?? r.seedId}`)
      }
    }
  }
  if (impactSummary.disclaimer) {
    lines.push('', impactSummary.disclaimer)
  }
  return lines.join('\n')
}
