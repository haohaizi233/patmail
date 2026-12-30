import { escapeCsvCell, escapeMarkdownCell } from './ocean-privacy.mjs'
import { createOceanSelectors } from './ocean-selectors.mjs'

function sampleEvidenceLocation(node, evidenceById) {
  for (const evId of node.evidenceIds ?? []) {
    const ev = evidenceById.get(evId)
    if (ev) return `${ev.repoRelativePath}:${ev.lineStart}`
  }
  return '—'
}

function computeReuseRankings(snapshot, selectors, evidenceById) {
  const businessAssets = []
  const infraAssets = []
  const queryParams = { includeTypeOnly: false, maxDepth: 12, limit: 500 }

  for (const node of snapshot.graph.nodes) {
    if (node.kind === 'parser' || node.kind === 'rule' || node.kind === 'capability') {
      const impact = selectors.getImpact(node.id, queryParams)
      if (impact.transitiveWorkflowCount > 0) {
        businessAssets.push({
          id: node.id,
          kind: node.kind,
          label: node.label,
          directCount: impact.directCount,
          transitiveWorkflowCount: impact.transitiveWorkflowCount,
          truncated: impact.truncated,
          workflows: impact.workflows,
          sampleEvidence: sampleEvidenceLocation(node, evidenceById),
        })
      }
    } else if (node.kind === 'externalPackage') {
      const impact = selectors.getImpact(node.id, queryParams)
      if (impact.transitiveWorkflowCount > 0) {
        infraAssets.push({
          id: node.id,
          kind: node.kind,
          label: node.label,
          directCount: impact.directCount,
          transitiveWorkflowCount: impact.transitiveWorkflowCount,
          truncated: impact.truncated,
          workflows: impact.workflows,
          sampleEvidence: sampleEvidenceLocation(node, evidenceById),
        })
      }
    }
  }

  const byReuse = (a, b) =>
    b.transitiveWorkflowCount - a.transitiveWorkflowCount ||
    b.directCount - a.directCount ||
    a.id.localeCompare(b.id)

  businessAssets.sort(byReuse)
  infraAssets.sort(byReuse)
  return {
    businessTop10: businessAssets.slice(0, 10),
    infraTop10: infraAssets.slice(0, 10),
  }
}

function computeWorkflowRowStats(snapshot, wf, selectors, nodesById) {
  const rawId = wf.workflowId ?? wf.id.replace(/^workflow:/, '')
  const focus = selectors.getWorkflowFocus(rawId, { view: 'engineering', depth: 6, limit: 500 })
  const parsers = focus.nodeIds.filter(id => nodesById.get(id)?.kind === 'parser').length
  const httpOps = focus.nodeIds.filter(id => nodesById.get(id)?.kind === 'httpOperation').length
  const caps = snapshot.graph.edges
    .filter(e => e.from === wf.id && e.kind === 'requires')
    .map(e => e.to.replace(/^capability:/, ''))
    .sort()
  const metricEdges = snapshot.graph.edges.filter(e => e.from === wf.id && e.kind === 'measuredBy')
  const metricUnits = [...new Set(metricEdges.map(e => nodesById.get(e.to)?.unit).filter(Boolean))].sort()
  const entryEdge = snapshot.graph.edges.find(e => e.from === wf.id && e.kind === 'opensEntry')
  const entryNode = entryEdge ? nodesById.get(entryEdge.to) : null
  const loadEdge = entryNode ? snapshot.graph.edges.find(e => e.from === entryNode.id && e.kind === 'loads') : null
  const entryTarget = loadEdge ? loadEdge.to.replace(/^module:/, '') : ''

  const reachableModulePaths = new Set()
  for (const id of focus.nodeIds) {
    const node = nodesById.get(id)
    if (node?.kind === 'module' && node.repoRelativePath) {
      reachableModulePaths.add(String(node.repoRelativePath))
    }
  }
  const unresolvedCount = snapshot.diagnostics.filter(d => {
    if (d.impactScope && String(d.impactScope).split(',').map(s => s.trim()).includes(rawId)) return true
    if (d.safeLocation === `workflow:${rawId}`) return true
    const locFile = String(d.safeLocation ?? '').split(':')[0]
    return locFile && reachableModulePaths.has(locFile)
  }).length

  const evidenceIds = [...new Set([...(wf.evidenceIds ?? []), ...(entryEdge?.evidenceIds ?? []), ...(loadEdge?.evidenceIds ?? [])])].sort()

  return {
    rawId,
    title: wf.label,
    categoryId: wf.categoryId ?? '',
    entryType: entryNode?.entryType ?? '',
    entryTarget,
    caps,
    metricCount: metricEdges.length,
    metricUnits,
    parsers,
    httpOps,
    focusTruncated: focus.truncated,
    unresolvedCount,
    evidenceIds,
  }
}

export function renderInventoryCsv(snapshot) {
  const headers = [
    'workflowId',
    'title',
    'categoryId',
    'entryType',
    'entryTarget',
    'declaredCapabilities',
    'metricCount',
    'metricUnits',
    'reachableParsers',
    'verifiedHttpOps',
    'focusTruncated',
    'unresolvedDiagnostics',
    'evidenceIds',
  ]
  const selectors = createOceanSelectors(snapshot.graph, snapshot.evidence)
  const nodesById = new Map(snapshot.graph.nodes.map(n => [n.id, n]))
  const workflows = snapshot.graph.nodes.filter(n => n.kind === 'workflow').sort((a, b) => a.id.localeCompare(b.id))

  const rows = [headers.join(',')]
  for (const wf of workflows) {
    const r = computeWorkflowRowStats(snapshot, wf, selectors, nodesById)
    rows.push(
      [
        r.rawId,
        r.title,
        r.categoryId,
        r.entryType,
        r.entryTarget,
        r.caps.join(';'),
        r.metricCount,
        r.metricUnits.join(';'),
        r.parsers,
        r.httpOps,
        r.focusTruncated ? 'true' : 'false',
        r.unresolvedCount,
        r.evidenceIds.join(';'),
      ]
        .map(escapeCsvCell)
        .join(','),
    )
  }
  return `${rows.join('\n')}\n`
}

export function renderMarkdownReport(snapshot) {
  const selectors = createOceanSelectors(snapshot.graph, snapshot.evidence)
  const nodesById = new Map(snapshot.graph.nodes.map(n => [n.id, n]))
  const evidenceById = new Map(snapshot.evidence.map(e => [e.id, e]))
  const { businessTop10, infraTop10 } = computeReuseRankings(snapshot, selectors, evidenceById)
  const c = snapshot.manifest.counts
  const cov = snapshot.manifest.coverage
  const rec = snapshot.reconciliation

  const kindCounts = new Map()
  for (const n of snapshot.graph.nodes) {
    kindCounts.set(n.kind, (kindCounts.get(n.kind) ?? 0) + 1)
  }
  const dedupeKeyByKind = {
    workflow: 'workflow:<canonicalId>',
    entry: 'entry:<workflowId>',
    capability: 'capability:<capabilityId>',
    module: 'module:src/<repoRelativePath>',
    symbol: 'symbol:src/<path>#<exportName>',
    parser: 'parser:src/<path>#<exportName>',
    rule: 'rule:src/<path>#<exportName>',
    bridgeMessage: 'bridge:<messageTypeOrChannel>',
    system: 'system:<systemId>',
    httpOperation: 'http:<systemId>:<METHOD>:<pathTemplate>[:<action>]',
    metric: 'metric:<workflowId>:<metricId>@v<version>',
    externalPackage: 'external:<specifier>',
    runtimeBoundary: 'boundary:<boundaryId>',
  }

  const lines = [
    '# Knowledge Ocean Phase 14.0 离线盘点报告',
    '',
    `- **Schema 版本**：\`v${snapshot.manifest.schemaVersion}\`（生成器 \`${snapshot.manifest.generatorVersion}\`）`,
    `- **源提交**：\`${snapshot.manifest.sourceCommit}\``,
    `- **内容摘要**：\`${snapshot.manifest.contentDigest}\``,
    `- **计量目录摘要**：\`${snapshot.manifest.catalogDigest}\``,
    `- **扫描范围**：模块级扫描 \`patmail-extension/src\`；边界级盘点 ${snapshot.manifest.scope.boundaryOnlyRoots.map(r => `\`${r}\``).join('、') || '无'}`,
    '',
    '## 1. 总览统计与口径说明',
    '',
    '| 指标 | 数量 |',
    '| --- | ---: |',
    `| 规范工作流 | ${c.workflows} |`,
    `| 显式声明能力 | ${c.capabilities} |`,
    `| 图节点总数 | ${c.nodes} |`,
    `| 图边总数 | ${c.edges} |`,
    `| 源码证据条目 | ${c.evidence} |`,
    `| 诊断与未解析项 | ${c.diagnostics} |`,
    `| 可静态证实 HTTP 操作（下界） | ${c.httpOperations} |`,
    `| 桥接消息与命名通道 | ${c.bridgeMessages} |`,
    `| 已扫描源码文件 | ${cov.scannedFiles} |`,
    `| 跳过文件 / 解析失败 | ${cov.skippedFiles} / ${cov.failedFiles} |`,
    '',
    '> 口径说明：HTTP 操作数仅为静态 AST 可证实下界，不含动态拼接 URL，因此不提供“接口覆盖率 100%”。分母为 0 时指标显示为不适用。静态不可达资产仅标记待核查，禁止自动删除。`contains` 归属边保留在底图用于工程邻居浏览（`getNeighbors`），不计入工作流业务聚焦、影响反查、路径解释与报表可达使用量。',
    '',
    '### 实体种类数量与去重键',
    '',
    '| 实体种类 | 数量 | 去重键 |',
    '| --- | ---: | --- |',
    ...[...kindCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `| ${kind} | ${count} | \`${dedupeKeyByKind[kind] ?? kind}\` |`),
    '',
    '## 2. 注册表与计量目录对账',
    '',
    `- 注册表工作流数：\`${rec.registryWorkflowIds.length}\`；计量目录工作流数：\`${rec.catalogWorkflowIds.length}\``,
    `- 重复规范 ID：${rec.duplicateRegistryIds.length === 0 ? '无' : rec.duplicateRegistryIds.join(', ')}`,
    `- 注册表有而目录缺：${rec.missingInCatalog.length === 0 ? '无' : rec.missingInCatalog.join(', ')}`,
    `- 目录有而注册表缺：${rec.missingInRegistry.length === 0 ? '无' : rec.missingInRegistry.join(', ')}`,
    `- 显式能力总数 / 默认目录已声明引用：\`${rec.capabilityIds.length}\` / \`${rec.declaredCapabilitiesUsed.length}\``,
    `- 展示别名（legacyAliases）：${
      (rec.legacyAliases ?? []).length === 0
        ? '无'
        : rec.legacyAliases.map(a => `\`${escapeMarkdownCell(a.workflowId)}: ${escapeMarkdownCell(a.alias)}\``).join('、')
    }`,
    `- 历史迁移映射（legacyWorkflowMigrations）：${
      (rec.legacyWorkflowMigrations ?? []).length === 0
        ? '无'
        : rec.legacyWorkflowMigrations
            .map(
              m =>
                `\`${escapeMarkdownCell(m.legacyWorkflowId)}\` → \`${escapeMarkdownCell(m.canonicalWorkflowId)}\` (metric: \`${escapeMarkdownCell(m.canonicalMetricId)}\`, unit: \`${escapeMarkdownCell(m.unit)}\`)`,
            )
            .join('、')
    }`,
    '',
    '## 3. 业务资产复用 Top 10（按规范工作流去重，`maxDepth=12, limit=500, includeTypeOnly=false`）',
    '',
    '| 资产 | 类型 | 直接引用 | 可达工作流数 | 截断 | 证据路径样例 |',
    '| --- | --- | ---: | ---: | --- | --- |',
    ...businessTop10.map(
      item =>
        `| ${escapeMarkdownCell(item.id)} | ${item.kind} | ${item.directCount} | ${item.transitiveWorkflowCount} | ${item.truncated ? '是' : '否'} | \`${escapeMarkdownCell(item.sampleEvidence)}\` |`,
    ),
    ...(businessTop10.length === 0 ? ['| （暂无） | — | 0 | 0 | 否 | — |'] : []),
    '',
    '## 4. 基础设施依赖复用 Top 10（按规范工作流去重，`maxDepth=12, limit=500, includeTypeOnly=false`）',
    '',
    '| 外部依赖 | 直接引用 | 可达工作流数 | 截断 | 证据路径样例 |',
    '| --- | ---: | ---: | --- | --- |',
    ...infraTop10.map(
      item =>
        `| ${escapeMarkdownCell(item.id)} | ${item.directCount} | ${item.transitiveWorkflowCount} | ${item.truncated ? '是' : '否'} | \`${escapeMarkdownCell(item.sampleEvidence)}\` |`,
    ),
    ...(infraTop10.length === 0 ? ['| （暂无） | 0 | 0 | 否 | — |'] : []),
    '',
    '## 5. 工作流摘要（`view=engineering, depth=6, limit=500`）',
    '',
    '| 工作流 ID | 中文名 | 分类 | 入口 | 声明能力 | 计量单位 | 可达解析器 | 可证实 HTTP 操作 | 聚焦截断 | 未解析项 | 证据索引 |',
    '| --- | --- | --- | --- | --- | --- | ---: | ---: | --- | ---: | --- |',
  ]

  const workflows = snapshot.graph.nodes.filter(n => n.kind === 'workflow').sort((a, b) => a.id.localeCompare(b.id))
  for (const wf of workflows) {
    const r = computeWorkflowRowStats(snapshot, wf, selectors, nodesById)
    lines.push(
      `| ${escapeMarkdownCell(r.rawId)} | ${escapeMarkdownCell(r.title)} | ${escapeMarkdownCell(r.categoryId)} | \`${escapeMarkdownCell(r.entryTarget || '—')}\` | ${escapeMarkdownCell(r.caps.join(', ') || '—')} | ${escapeMarkdownCell(r.metricUnits.join(', ') || '—')} | ${r.parsers} | ${r.httpOps} | ${r.focusTruncated ? '是' : '否'} | ${r.unresolvedCount} | \`${escapeMarkdownCell(r.evidenceIds[0] ?? '—')}\` |`,
    )
  }

  return `${lines.join('\n')}\n`
}
