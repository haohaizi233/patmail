// Node-only impact analysis orchestrator, Markdown renderer, workflow-grouped regression
// checklist generator, compact summary builder, and deterministic artifact writer
// for Knowledge Ocean Phase 14.4-A & 14.4-C.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  DEFAULT_IMPACT_BUDGETS,
  IMPACT_ANALYSIS_VERSION,
  IMPACT_SCHEMA_VERSION,
  analyzeAssetImpact,
  analyzeEdgeCallsiteImpact,
  createGraphImpactIndex,
  verifyImpactReport,
} from '../../../src/knowledge-ocean/ocean-impact-core.mjs'
import { diffKnowledgeOceanSnapshots } from './ocean-diff.mjs'
import { classifyChangedFilesAndSeeds, validateImpactSnapshotInputs } from './ocean-impact-changes.mjs'
import { canonicalJson, escapeMarkdownCell, sha256Hex } from './ocean-privacy.mjs'
import { compareStable } from './ocean-rules.mjs'
import { validateKnowledgeOceanSnapshot } from './ocean-validator.mjs'

function buildSnapshotMeta(snapshot, ref = null, sha = null) {
  if (!snapshot) return null
  return {
    sourceCommit: snapshot.manifest?.sourceCommit ?? 'unknown',
    ...(ref ? { ref: String(ref) } : {}),
    ...(sha ? { sha: String(sha) } : {}),
    contentDigest: snapshot.manifest?.contentDigest ?? '',
    catalogDigest: snapshot.manifest?.catalogDigest ?? '',
    generatorVersion: snapshot.manifest?.generatorVersion ?? '',
    schemaVersion: snapshot.manifest?.schemaVersion ?? 1,
    counts: snapshot.manifest?.counts ?? {},
    coverage: snapshot.manifest?.coverage ?? {},
  }
}

function isRuleExcludedDisposition(disposition) {
  return disposition === 'excluded_non_traversable' || disposition === 'excluded_type_only'
}

function summarizeSeedDisposition(baseScope, headScope) {
  const scopes = [baseScope, headScope].filter(Boolean)
  if (scopes.length === 0) return 'unresolved_file_evidence'
  if (scopes.every(s => s.disposition === 'excluded_type_only')) return 'excluded_type_only'
  if (scopes.every(s => isRuleExcludedDisposition(s.disposition))) return 'excluded_non_traversable'
  if (scopes.every(s => s.disposition === 'unverified_candidate')) return 'unverified_candidate'
  if (scopes.every(s => s.disposition === 'target_missing')) return 'target_missing'
  return 'analyzed'
}

function explainExclusion(disposition, edgeKind, exclusionReason) {
  if (disposition === 'excluded_type_only') {
    return '纯类型导入（importsType），默认不纳入运行时影响；如需查看可传入 --include-types。'
  }
  if (edgeKind) {
    return `结构/元数据边（${edgeKind}）不进入运行时调用依赖通路。`
  }
  return `按规则排除：${String(exclusionReason ?? disposition)}`
}

function classifyPresence(baseScope, headScope) {
  if (!baseScope && !headScope) {
    return 'insufficient_evidence'
  }
  const scopes = [baseScope, headScope].filter(Boolean)
  if (scopes.some(s => s.coverage !== 'complete')) {
    return 'insufficient_evidence'
  }
  if (scopes.every(s => isRuleExcludedDisposition(s.disposition))) {
    return 'excluded_by_rule'
  }
  if (scopes.every(s => s.disposition === 'unverified_candidate')) {
    return 'unverified_candidate'
  }
  const bCred = new Set(baseScope?.allCredibleWorkflowIds ?? [])
  const hCred = new Set(headScope?.allCredibleWorkflowIds ?? [])
  const inBase = bCred.size > 0
  const inHead = hCred.size > 0
  if (inBase && inHead) return 'in_both'
  if (inBase && !inHead) return 'only_in_base'
  if (!inBase && inHead) return 'only_in_head'
  return 'no_credible_impact'
}

function discoverExistingWorkflowTests(repoRoot, workflowId) {
  if (!repoRoot) return []
  const bare = String(workflowId ?? '').replace(/^workflow:/, '')
  if (!bare) return []
  const extRoot = join(resolve(repoRoot), 'patmail-extension')
  const candidates = [
    `patmail-extension/tests/e2e/${bare}.e2e.mjs`,
    `patmail-extension/tests/unit/workflow/${bare}.test.ts`,
  ]
  // Known exact kebab/camel matches without inventing fake test commands
  const kebab = bare.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
  if (kebab !== bare) {
    candidates.push(`patmail-extension/tests/e2e/${kebab}.e2e.mjs`)
    candidates.push(`patmail-extension/tests/unit/workflow/${kebab}.test.ts`)
  }
  const found = []
  const seen = new Set()
  for (const rel of candidates) {
    const abs = join(resolve(repoRoot), rel)
    if (!seen.has(rel) && existsSync(abs) && existsSync(extRoot)) {
      seen.add(rel)
      found.push(rel)
    }
  }
  return found.sort(compareStable)
}

function computePriorityTier(reasons) {
  if (reasons.some(r => r.kind === 'edge_removed' || r.kind === 'edge_updated' || r.kind === 'edge_added')) {
    return 'P1_callsite_change'
  }
  if (reasons.some(r => r.kind === 'node_removed' || r.kind === 'node_updated' || r.kind === 'node_added')) {
    return 'P2_semantic_node'
  }
  if (reasons.some(r => r.kind.startsWith('file_module_'))) {
    return 'P3_file_level'
  }
  return 'P4_manual_review'
}

export function analyzeSingleAssetImpact(snapshot, assetId, options = {}) {
  const side = options.side ?? 'head'
  const validation = validateImpactSnapshotInputs({
    ...(side === 'base'
      ? { baseSnapshot: snapshot, baseSha: options.baseSha ?? null }
      : { headSnapshot: snapshot, headSha: options.headSha ?? null }),
    requireRefMatch: options.requireRefMatch !== false,
  })
  if (!validation.ok) {
    const err = new Error(
      `Impact snapshot validation failed: ${validation.errors.map(e => `${e.code}: ${e.reason}`).join('; ')}`,
    )
    err.code = 'SNAPSHOT_VALIDATION_FAILED'
    err.errors = validation.errors
    throw err
  }
  const index = createGraphImpactIndex(snapshot.graph, snapshot.evidence)
  const budgets = {
    maxDepth: options.maxDepth ?? DEFAULT_IMPACT_BUDGETS.maxDepth,
    maxVisitedNodes: options.maxVisitedNodes ?? DEFAULT_IMPACT_BUDGETS.maxVisitedNodes,
    maxInspectedEdges: options.maxInspectedEdges ?? DEFAULT_IMPACT_BUDGETS.maxInspectedEdges,
    maxWitnessesPerWorkflow: options.maxWitnessesPerWorkflow ?? DEFAULT_IMPACT_BUDGETS.maxWitnessesPerWorkflow,
    maxDrawLinks: options.maxDrawLinks ?? DEFAULT_IMPACT_BUDGETS.maxDrawLinks,
  }
  const includeTypeOnly = options.includeTypeOnly === true
  const scope = analyzeAssetImpact(index, assetId, { ...budgets, side, includeTypeOnly })

  const core = {
    schemaVersion: IMPACT_SCHEMA_VERSION,
    analysisVersion: IMPACT_ANALYSIS_VERSION,
    mode: 'asset',
    parameters: { ...budgets, includeTypeOnly },
    [side]: buildSnapshotMeta(snapshot),
    assetId: scope.targetId,
    scope,
  }
  return {
    ...core,
    reportDigest: sha256Hex(canonicalJson(core)),
  }
}

export function compareImpactBetweenSnapshots(baseSnapshot, headSnapshot, options = {}) {
  const validation = validateImpactSnapshotInputs({
    baseSnapshot,
    headSnapshot,
    baseSha: options.baseSha ?? null,
    headSha: options.headSha ?? null,
    requireRefMatch: options.requireRefMatch !== false,
  })
  if (!validation.ok) {
    const err = new Error(
      `Impact snapshot validation failed: ${validation.errors.map(e => `${e.code}: ${e.reason}`).join('; ')}`,
    )
    err.code = 'SNAPSHOT_VALIDATION_FAILED'
    err.errors = validation.errors
    throw err
  }

  const budgets = {
    maxDepth: options.maxDepth ?? DEFAULT_IMPACT_BUDGETS.maxDepth,
    maxVisitedNodes: options.maxVisitedNodes ?? DEFAULT_IMPACT_BUDGETS.maxVisitedNodes,
    maxInspectedEdges: options.maxInspectedEdges ?? DEFAULT_IMPACT_BUDGETS.maxInspectedEdges,
    maxWitnessesPerWorkflow: options.maxWitnessesPerWorkflow ?? DEFAULT_IMPACT_BUDGETS.maxWitnessesPerWorkflow,
    maxDrawLinks: options.maxDrawLinks ?? DEFAULT_IMPACT_BUDGETS.maxDrawLinks,
  }
  const includeTypeOnly = options.includeTypeOnly === true
  const fileAnalysisMode =
    options.fileAnalysisMode ??
    (Array.isArray(options.fileChanges) && options.fileChanges.length > 0 ? 'manifest' : 'graph_only')

  const graphDiff = baseSnapshot ? diffKnowledgeOceanSnapshots(baseSnapshot, headSnapshot) : null
  const classified = classifyChangedFilesAndSeeds({
    baseSnapshot,
    headSnapshot,
    fileChanges: options.fileChanges ?? [],
    graphDiff,
    fileAnalysisMode,
  })

  const baseIdx = baseSnapshot ? createGraphImpactIndex(baseSnapshot.graph, baseSnapshot.evidence) : null
  const headIdx = headSnapshot ? createGraphImpactIndex(headSnapshot.graph, headSnapshot.evidence) : null
  const baseEdgeMap = new Map((baseSnapshot?.graph?.edges ?? []).map(e => [e.id, e]))
  const headEdgeMap = new Map((headSnapshot?.graph?.edges ?? []).map(e => [e.id, e]))

  const seedImpacts = []
  const excludedChanges = []
  const byWorkflowMap = new Map()
  const seedAccounting = {
    totalSeeds: classified.seeds.length,
    analyzedCredible: 0,
    analyzedZeroCredible: 0,
    excludedByRule: 0,
    excludedTypeOnly: 0,
    unverifiedCandidate: 0,
    partialOrUnavailable: 0,
    bySide: {
      base: {
        analyzed: 0,
        excludedNonTraversable: 0,
        excludedTypeOnly: 0,
        unverifiedCandidate: 0,
        partial: 0,
        unavailable: 0,
      },
      head: {
        analyzed: 0,
        excludedNonTraversable: 0,
        excludedTypeOnly: 0,
        unverifiedCandidate: 0,
        partial: 0,
        unavailable: 0,
      },
    },
  }

  const recordSideAccounting = (sideKey, scope) => {
    if (!scope) return
    const bucket = seedAccounting.bySide[sideKey]
    if (scope.coverage === 'unavailable') bucket.unavailable += 1
    else if (scope.coverage === 'partial') bucket.partial += 1
    else if (scope.disposition === 'excluded_type_only') bucket.excludedTypeOnly += 1
    else if (scope.disposition === 'excluded_non_traversable') bucket.excludedNonTraversable += 1
    else if (scope.disposition === 'unverified_candidate') bucket.unverifiedCandidate += 1
    else bucket.analyzed += 1
  }

  const recordWorkflowReason = (workflowId, item) => {
    let entry = byWorkflowMap.get(workflowId)
    if (!entry) {
      const wfNode = headIdx?.nodesById.get(workflowId) ?? baseIdx?.nodesById.get(workflowId)
      const tests = discoverExistingWorkflowTests(options.repoRoot ?? null, workflowId)
      entry = {
        workflowId,
        label: wfNode?.label ?? workflowId,
        categoryId: wfNode?.categoryId ?? '',
        priority: 'P4_manual_review',
        reasons: [],
        existingTestPaths: tests,
        testStatus: tests.length > 0 ? 'mapped' : '待补用例',
      }
      byWorkflowMap.set(workflowId, entry)
    }
    entry.reasons.push(item)
  }

  for (const seed of classified.seeds) {
    let baseScope = null
    let headScope = null

    if (seed.granularity === 'semantic_edge') {
      if (baseIdx && (seed.sideScope === 'base' || seed.sideScope === 'both')) {
        const bEdge = baseEdgeMap.get(seed.edgeId)
        if (bEdge) baseScope = analyzeEdgeCallsiteImpact(baseIdx, bEdge, { ...budgets, side: 'base', includeTypeOnly })
      }
      if (headIdx && (seed.sideScope === 'head' || seed.sideScope === 'both')) {
        const hEdge = headEdgeMap.get(seed.edgeId)
        if (hEdge) headScope = analyzeEdgeCallsiteImpact(headIdx, hEdge, { ...budgets, side: 'head', includeTypeOnly })
      }
    } else if (seed.nodeId) {
      if (baseIdx && (seed.sideScope === 'base' || seed.sideScope === 'both') && seed.baseNodeIds.length > 0) {
        baseScope = analyzeAssetImpact(baseIdx, seed.baseNodeIds[0], { ...budgets, side: 'base', includeTypeOnly })
      }
      if (headIdx && (seed.sideScope === 'head' || seed.sideScope === 'both') && seed.headNodeIds.length > 0) {
        headScope = analyzeAssetImpact(headIdx, seed.headNodeIds[0], { ...budgets, side: 'head', includeTypeOnly })
      }
    }

    const presence = classifyPresence(baseScope, headScope)
    const disposition = summarizeSeedDisposition(baseScope, headScope)
    recordSideAccounting('base', baseScope)
    recordSideAccounting('head', headScope)

    for (const [sideKey, scope, edgeMap] of [
      ['base', baseScope, baseEdgeMap],
      ['head', headScope, headEdgeMap],
    ]) {
      if (!scope || !isRuleExcludedDisposition(scope.disposition)) continue
      const edgeObj = seed.edgeId ? edgeMap.get(seed.edgeId) : null
      excludedChanges.push({
        seedId: seed.seedId,
        kind: seed.kind,
        side: sideKey,
        ...(seed.edgeId ? { edgeId: seed.edgeId } : {}),
        ...(edgeObj?.kind ? { edgeKind: edgeObj.kind } : {}),
        ...(seed.fromId ? { fromId: seed.fromId } : {}),
        ...(seed.toId ? { toId: seed.toId } : {}),
        disposition: scope.disposition,
        exclusionReason: scope.exclusionReason,
        explanation: explainExclusion(scope.disposition, edgeObj?.kind, scope.exclusionReason),
      })
    }

    const anyIncomplete =
      (!baseScope && !headScope) ||
      (baseScope && baseScope.coverage !== 'complete') ||
      (headScope && headScope.coverage !== 'complete')
    const anyCredible =
      (baseScope?.allCredibleWorkflowIds?.length ?? 0) > 0 || (headScope?.allCredibleWorkflowIds?.length ?? 0) > 0
    if (anyIncomplete) seedAccounting.partialOrUnavailable += 1
    else if (disposition === 'excluded_type_only') seedAccounting.excludedTypeOnly += 1
    else if (disposition === 'excluded_non_traversable') seedAccounting.excludedByRule += 1
    else if (disposition === 'unverified_candidate') seedAccounting.unverifiedCandidate += 1
    else if (anyCredible) seedAccounting.analyzedCredible += 1
    else seedAccounting.analyzedZeroCredible += 1

    seedImpacts.push({
      seedId: seed.seedId,
      kind: seed.kind,
      granularity: seed.granularity,
      label: seed.label,
      ...(seed.filePath ? { filePath: seed.filePath } : {}),
      ...(seed.oldFilePath ? { oldFilePath: seed.oldFilePath } : {}),
      ...(seed.nodeId ? { nodeId: seed.nodeId } : {}),
      ...(seed.edgeId ? { edgeId: seed.edgeId } : {}),
      ...(seed.fromId ? { fromId: seed.fromId } : {}),
      ...(seed.toId ? { toId: seed.toId } : {}),
      disposition,
      presence,
      baseScope,
      headScope,
    })

    const baseWfs = new Set(baseScope?.allCredibleWorkflowIds ?? [])
    const headWfs = new Set(headScope?.allCredibleWorkflowIds ?? [])
    const allWfs = [...new Set([...baseWfs, ...headWfs])].sort(compareStable)
    for (const wfId of allWfs) {
      let wfSide = 'both'
      let uncertaintyReason = null
      if (baseWfs.has(wfId) && headWfs.has(wfId)) {
        wfSide = 'both'
      } else if (baseWfs.has(wfId) && !headWfs.has(wfId)) {
        if (seed.sideScope === 'base' || (headScope && headScope.coverage === 'complete')) {
          wfSide = 'base_only'
        } else {
          wfSide = 'insufficient_evidence'
          uncertaintyReason = 'head_coverage_incomplete'
        }
      } else if (seed.sideScope === 'head' || (baseScope && baseScope.coverage === 'complete')) {
        wfSide = 'head_only'
      } else {
        wfSide = 'insufficient_evidence'
        uncertaintyReason = 'base_coverage_incomplete'
      }
      const baseGrade = baseScope?.confirmedWorkflowIds.includes(wfId)
        ? 'confirmed'
        : baseScope?.conditionalOnlyWorkflowIds.includes(wfId)
          ? 'conditional'
          : null
      const headGrade = headScope?.confirmedWorkflowIds.includes(wfId)
        ? 'confirmed'
        : headScope?.conditionalOnlyWorkflowIds.includes(wfId)
          ? 'conditional'
          : null
      recordWorkflowReason(wfId, {
        seedId: seed.seedId,
        kind: seed.kind,
        granularity: seed.granularity,
        label: seed.label,
        ...(seed.filePath ? { filePath: seed.filePath } : {}),
        ...(seed.nodeId ? { nodeId: seed.nodeId } : {}),
        ...(seed.edgeId ? { edgeId: seed.edgeId } : {}),
        side: wfSide,
        ...(uncertaintyReason ? { knownInBase: baseWfs.has(wfId), knownInHead: headWfs.has(wfId), uncertaintyReason } : {}),
        baseGrade,
        headGrade,
      })
    }
  }

  const byWorkflow = [...byWorkflowMap.values()]
    .map(entry => {
      entry.reasons.sort((a, b) => compareStable(a.seedId, b.seedId))
      entry.priority = computePriorityTier(entry.reasons)
      return entry
    })
    .sort((a, b) => compareStable(a.priority, b.priority) || compareStable(a.workflowId, b.workflowId))

  const gaps = []
  if (classified.fileAnalysisNotice) gaps.push(classified.fileAnalysisNotice)
  if (validation.catalogChanged) {
    gaps.push(
      `measurement-catalog digest changed: ${validation.baseCatalogDigest?.slice(0, 12)} -> ${validation.headCatalogDigest?.slice(0, 12)}`,
    )
  }
  for (const si of seedImpacts) {
    if (si.baseScope?.coverage === 'partial') gaps.push(`${si.seedId} (base): ${si.baseScope.reasons.join(', ')}`)
    if (si.headScope?.coverage === 'partial') gaps.push(`${si.seedId} (head): ${si.headScope.reasons.join(', ')}`)
  }

  const core = {
    schemaVersion: IMPACT_SCHEMA_VERSION,
    analysisVersion: IMPACT_ANALYSIS_VERSION,
    mode: 'compare',
    parameters: { ...budgets, includeTypeOnly, fileAnalysisMode },
    base: buildSnapshotMeta(baseSnapshot, options.baseRef ?? null, options.baseSha ?? null),
    head: buildSnapshotMeta(headSnapshot, options.headRef ?? null, options.headSha ?? null),
    catalogChanged: validation.catalogChanged,
    warnings: validation.warnings,
    fileSummary: {
      fileAnalysisMode: classified.fileAnalysisMode,
      fileAnalysisNotice: classified.fileAnalysisNotice,
      totalChangedFiles: classified.totalChangedFiles,
      changedFilesWithBaseEvidence: classified.changedFilesWithBaseEvidence,
      changedFilesWithHeadEvidence: classified.changedFilesWithHeadEvidence,
      bucketCounts: classified.bucketCounts,
      classifiedFiles: classified.classifiedFiles,
    },
    graphDiffSummary: graphDiff
      ? {
          semantic: {
            addedNodes: graphDiff.semanticChanges.addedNodes.length,
            removedNodes: graphDiff.semanticChanges.removedNodes.length,
            updatedNodes: graphDiff.semanticChanges.updatedNodes.length,
            addedEdges: graphDiff.semanticChanges.addedEdges.length,
            removedEdges: graphDiff.semanticChanges.removedEdges.length,
            updatedEdges: graphDiff.semanticChanges.updatedEdges.length,
          },
          displayChangeCount: graphDiff.displayChanges.length,
          locationChangeCount: graphDiff.locationChanges.length,
        }
      : null,
    seeds: classified.seeds,
    seedImpacts,
    excludedChanges: excludedChanges.sort((a, b) => compareStable(a.seedId, b.seedId) || compareStable(a.side, b.side)),
    seedAccounting,
    byWorkflow,
    gaps: [...new Set(gaps)].sort(compareStable),
    disclaimer:
      '静态可达范围仅说明可能依赖路径，不代表某次实际运行必然执行对应分支；纯文件级改动不等于函数级行为变更。',
  }

  return {
    ...core,
    reportDigest: sha256Hex(canonicalJson(core)),
  }
}

export function hasPartialOrUnavailableCoverage(report) {
  if (!report || typeof report !== 'object') return true
  if (report.mode === 'asset') {
    return report.scope?.coverage !== 'complete'
  }
  for (const si of report.seedImpacts ?? []) {
    if (!si.baseScope && !si.headScope) return true
    if (si.baseScope && si.baseScope.coverage !== 'complete') return true
    if (si.headScope && si.headScope.coverage !== 'complete') return true
  }
  return false
}

export function buildCompactImpactSummary(report) {
  const byWorkflow = (report.byWorkflow ?? []).map(w => ({
    workflowId: w.workflowId,
    label: w.label,
    priority: w.priority,
    reasonCount: w.reasons.length,
    totalReasonCount: w.reasons.length,
    truncatedReasonCount: Math.max(0, w.reasons.length - 12),
    reasons: w.reasons.slice(0, 12).map(r => ({
      seedId: r.seedId,
      kind: r.kind,
      granularity: r.granularity,
      side: r.side,
      ...(r.filePath ? { filePath: r.filePath } : {}),
      ...(r.nodeId ? { nodeId: r.nodeId } : {}),
      ...(r.edgeId ? { edgeId: r.edgeId } : {}),
      baseGrade: r.baseGrade ?? null,
      headGrade: r.headGrade ?? null,
    })),
    testStatus: w.testStatus,
  }))
  const removedEdges = (report.seedImpacts ?? [])
    .filter(s => s.kind === 'edge_removed')
    .map(s => ({
      seedId: s.seedId,
      edgeId: s.edgeId,
      fromId: s.fromId,
      toId: s.toId,
      baseWorkflowIds: s.baseScope?.allCredibleWorkflowIds ?? [],
    }))
  const excludedChanges = (report.excludedChanges ?? []).slice(0, 50).map(e => ({
    seedId: e.seedId,
    kind: e.kind,
    side: e.side,
    ...(e.edgeId ? { edgeId: e.edgeId } : {}),
    ...(e.edgeKind ? { edgeKind: e.edgeKind } : {}),
    disposition: e.disposition,
    exclusionReason: e.exclusionReason ?? null,
    explanation: e.explanation ?? '',
  }))
  return {
    schemaVersion: IMPACT_SCHEMA_VERSION,
    analysisVersion: IMPACT_ANALYSIS_VERSION,
    reportDigest: report.reportDigest,
    baseCommit: report.base?.sourceCommit ?? null,
    headCommit: report.head?.sourceCommit ?? null,
    fileAnalysisMode: report.fileSummary?.fileAnalysisMode ?? 'graph_only',
    fileAnalysisNotice: report.fileSummary?.fileAnalysisNotice ?? null,
    totalChangedFiles: report.fileSummary?.totalChangedFiles ?? 0,
    graphDiffSummary: report.graphDiffSummary ?? null,
    seedAccounting: report.seedAccounting ?? null,
    excludedChangesCount: (report.excludedChanges ?? []).length,
    excludedChanges,
    removedEdges,
    byWorkflow,
    gaps: report.gaps ?? [],
    coverageStatus: hasPartialOrUnavailableCoverage(report) ? 'partial' : 'complete',
    disclaimer: report.disclaimer,
  }
}

export function renderImpactMarkdown(report) {
  if (report.mode === 'asset') {
    const s = report.scope
    const lines = [
      '# 资产反向影响分析',
      '',
      `- 目标资产：\`${escapeMarkdownCell(s.targetId)}\``,
      `- 状态：\`${s.targetStatus}\` · 覆盖度：\`${s.coverage}\``,
      `- 直接引用节点：${s.directReferrerCount} · 直接工作流：${s.directWorkflowIds.length}`,
      `- 可信工作流（去重）：${s.allCredibleWorkflowIds.length}（confirmed: ${s.confirmedWorkflowIds.length}，conditionalOnly: ${s.conditionalOnlyWorkflowIds.length}）`,
      `- 未核实候选工作流：${s.unverifiedWorkflowIds.length} · 仅类型引用工作流：${s.typeOnlyWorkflowIds.length}`,
      '',
      '| 工作流 | 级别 | 路径 |',
      '| --- | --- | --- |',
    ]
    for (const w of s.witnesses ?? []) {
      lines.push(
        `| \`${escapeMarkdownCell(w.workflowId)}\` | \`${w.grade}\` | \`${escapeMarkdownCell(w.nodeIds.join(' → '))}\` |`,
      )
    }
    return `${lines.join('\n')}\n`
  }

  const fs = report.fileSummary
  const gs = report.graphDiffSummary
  const lines = [
    '# 知识海洋变更影响与回归建议报告',
    '',
    `- 基线：\`${report.base?.sourceCommit ?? 'none'}\` · 当前：\`${report.head?.sourceCommit ?? 'none'}\``,
    `- 报告摘要：\`${report.reportDigest}\``,
    `- 文件分析模式：\`${fs.fileAnalysisMode}\`${fs.fileAnalysisNotice ? `（${fs.fileAnalysisNotice}）` : ''}`,
    `- 改动文件：${fs.totalChangedFiles}（head 证据命中 ${fs.changedFilesWithHeadEvidence}，base 证据命中 ${fs.changedFilesWithBaseEvidence}）`,
    gs
      ? `- 图差异：语义变化（+节点 ${gs.semantic.addedNodes} / -节点 ${gs.semantic.removedNodes} / ~节点 ${gs.semantic.updatedNodes} / +边 ${gs.semantic.addedEdges} / -边 ${gs.semantic.removedEdges} / ~边 ${gs.semantic.updatedEdges}），展示变化 ${gs.displayChangeCount}，定位变化 ${gs.locationChangeCount}`
      : '- 图差异：无基线快照',
    '',
    '## 回归清单（按工作流去重）',
    '',
    '| 工作流 | 优先级 | 原因数 | 用例映射 |',
    '| --- | --- | ---: | --- |',
  ]
  for (const w of report.byWorkflow ?? []) {
    lines.push(
      `| \`${escapeMarkdownCell(w.workflowId)}\`（${escapeMarkdownCell(w.label)}） | \`${w.priority}\` | ${w.reasons.length} | ${escapeMarkdownCell(w.existingTestPaths.length > 0 ? w.existingTestPaths.join(', ') : w.testStatus)} |`,
    )
  }
  if ((report.excludedChanges ?? []).length > 0) {
    lines.push('', `## 规则排除项（${report.excludedChanges.length} 条，不进入可信回归清单）`, '')
    lines.push('| 种子 | 侧 | 类型 | 处置 | 说明 |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const ex of report.excludedChanges) {
      lines.push(
        `| \`${escapeMarkdownCell(ex.seedId)}\` | \`${ex.side}\` | \`${escapeMarkdownCell(ex.edgeKind ?? ex.kind)}\` | \`${ex.disposition}\` | ${escapeMarkdownCell(ex.explanation)} |`,
      )
    }
  }
  if ((report.gaps ?? []).length > 0) {
    lines.push('', '## 覆盖缺口与说明', '')
    for (const g of report.gaps) lines.push(`- ${escapeMarkdownCell(g)}`)
  }
  lines.push('', `> ${report.disclaimer}`, '')
  return `${lines.join('\n')}\n`
}

export function verifyImpactReportIntegrity(report, options = {}) {
  const errors = []
  const warnings = []
  const hasBase = Boolean(options.baseSnapshot)
  const hasHead = Boolean(options.headSnapshot)
  if (hasBase) {
    const bv = validateKnowledgeOceanSnapshot(options.baseSnapshot)
    if (!bv.ok) {
      for (const e of bv.errors.slice(0, 10)) {
        errors.push({ code: `BASE_SNAPSHOT_INVALID:${e.code}`, reason: e.reason, safeLocation: e.safeLocation })
      }
    }
  }
  if (hasHead) {
    const hv = validateKnowledgeOceanSnapshot(options.headSnapshot)
    if (!hv.ok) {
      for (const e of hv.errors.slice(0, 10)) {
        errors.push({ code: `HEAD_SNAPSHOT_INVALID:${e.code}`, reason: e.reason, safeLocation: e.safeLocation })
      }
    }
  }

  let verificationScope = 'structure_and_digest_only'
  if (report?.mode === 'asset') {
    const requiredSide = report.scope?.side === 'base' ? 'base' : 'head'
    const hasRequired = requiredSide === 'base' ? hasBase : hasHead
    if (hasRequired) {
      verificationScope = 'full_with_snapshots'
    } else if (hasBase || hasHead) {
      verificationScope = 'partial_with_snapshots'
      warnings.push(`单资产报告需要 ${requiredSide} 侧快照，当前仅提供另一侧，未完成目标证据链复验。`)
    } else {
      warnings.push('未提供快照，本次仅校验报告结构、内部关系与字节摘要，未复验图谱证据链。')
    }
  } else {
    const needsBase = Boolean(report?.base)
    if (!hasBase && !hasHead) {
      verificationScope = 'structure_and_digest_only'
      warnings.push('未提供 base/head 快照，本次仅校验报告结构、内部关系与字节摘要，未复验图谱证据链。')
    } else if (needsBase && !hasBase) {
      verificationScope = 'partial_with_snapshots'
      warnings.push('缺少 base 快照，未复验旧版图谱证据链。')
    } else if (!hasHead) {
      verificationScope = 'partial_with_snapshots'
      warnings.push('缺少 head 快照，未复验新版图谱证据链。')
    } else {
      verificationScope = 'full_with_snapshots'
    }
  }

  if (options.requireFullSnapshots === true && verificationScope !== 'full_with_snapshots') {
    errors.push({
      code: 'INCOMPLETE_VERIFICATION_SCOPE',
      reason: `要求完整双侧快照验证，实际范围仅为 ${verificationScope}`,
      safeLocation: 'verificationScope',
    })
  }

  const baseCheck = verifyImpactReport(report, options)
  errors.push(...baseCheck.errors)
  if (report && typeof report === 'object') {
    const { reportDigest, ...core } = report
    const expectedDigest = sha256Hex(canonicalJson(core))
    if (typeof reportDigest !== 'string' || reportDigest !== expectedDigest) {
      errors.push({
        code: 'REPORT_DIGEST_MISMATCH',
        reason: `Expected reportDigest ${expectedDigest}, got ${String(reportDigest ?? '')}`,
        safeLocation: 'reportDigest',
      })
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    verificationScope,
    warnings,
  }
}

export function writeImpactArtifacts(report, outDir, runMeta = {}) {
  const abs = resolve(outDir)
  mkdirSync(abs, { recursive: true })
  const reportPath = join(abs, 'impact-report.json')
  const markdownPath = join(abs, 'impact-report.md')
  const runReportPath = join(abs, 'run-report.json')
  writeFileSync(reportPath, canonicalJson(report, 2), 'utf8')
  writeFileSync(markdownPath, renderImpactMarkdown(report), 'utf8')
  writeFileSync(
    runReportPath,
    canonicalJson(
      {
        generatedAt: new Date().toISOString(),
        nodeVersion: process.version,
        platform: process.platform,
        reportDigest: report.reportDigest,
        ...runMeta,
      },
      2,
    ),
    'utf8',
  )
  return { reportPath, markdownPath, runReportPath }
}
