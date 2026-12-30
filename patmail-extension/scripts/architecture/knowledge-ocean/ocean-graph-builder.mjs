import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { canonicalJson } from './ocean-privacy.mjs'

const require = createRequire(import.meta.url)
const ts = require('typescript')
import {
  GENERATOR_VERSION,
  GRAPH_SCHEMA_VERSION,
  boundaryNodeId,
  bridgeNodeId,
  capabilityNodeId,
  computeSnapshotDigest,
  entryNodeId,
  externalNodeId,
  httpOpNodeId,
  makeEdgeId,
  makeEvidenceId,
  metricNodeId,
  moduleNodeId,
  parserNodeId,
  ruleNodeId,
  systemNodeId,
  workflowNodeId,
} from './ocean-schema.mjs'
import { getGitCommit, scanRepositoryInventory } from './ocean-inventory.mjs'
import { loadExtensionMetadata } from './ocean-metadata-loader.mjs'
import { extractStaticSemantics } from './ocean-static-extractor.mjs'
import { renderInventoryCsv, renderMarkdownReport } from './ocean-report.mjs'

function normalizeForMatch(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

function findCatalogMetricPointer(measurementCatalog, wfId, metric) {
  const workflows = measurementCatalog?.workflows
  if (!Array.isArray(workflows)) return null
  const wfIdx = workflows.findIndex(w => w && String(w.workflowId) === wfId)
  if (wfIdx < 0) return null
  const metrics = workflows[wfIdx]?.metrics
  if (!Array.isArray(metrics)) return null
  let mIdx = metrics.findIndex(
    m =>
      m &&
      String(m.metricId) === metric.metricId &&
      Number(m.measurementVersion ?? workflows[wfIdx].measurementVersion ?? 1) === metric.measurementVersion &&
      String(m.unit ?? '') === metric.unit,
  )
  if (mIdx < 0) {
    mIdx = metrics.findIndex(
      m =>
        m &&
        String(m.metricId) === metric.metricId &&
        Number(m.measurementVersion ?? workflows[wfIdx].measurementVersion ?? 1) === metric.measurementVersion,
    )
  }
  if (mIdx < 0) return null
  return `/workflows/${wfIdx}/metrics/${mIdx}`
}

function resolveJsonPointer(doc, pointer) {
  if (!doc || typeof doc !== 'object' || typeof pointer !== 'string' || !pointer.startsWith('/')) {
    return { found: false, value: undefined }
  }
  let cursor = doc
  for (const rawToken of pointer.split('/').slice(1)) {
    const token = rawToken.replaceAll('~1', '/').replaceAll('~0', '~')
    if (Array.isArray(cursor)) {
      if (!/^(?:0|[1-9]\d*)$/.test(token)) return { found: false, value: undefined }
      const idx = Number(token)
      if (idx < 0 || idx >= cursor.length) return { found: false, value: undefined }
      cursor = cursor[idx]
    } else if (cursor && typeof cursor === 'object' && Object.hasOwn(cursor, token)) {
      cursor = cursor[token]
    } else {
      return { found: false, value: undefined }
    }
  }
  return { found: true, value: cursor }
}

function getJsonProperty(objLit, keyName) {
  if (!objLit || !ts.isObjectLiteralExpression(objLit)) return null
  for (const prop of objLit.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const name = ts.isStringLiteralLike(prop.name) || ts.isIdentifier(prop.name) ? prop.name.text : null
    if (name === keyName) return prop
  }
  return null
}

function indexCatalogMetricLines(rawText) {
  const index = new Map()
  if (!rawText) return index
  let sf
  try {
    sf = ts.parseJsonText('measurement-catalog.json', rawText)
  } catch {
    return index
  }
  const rootStmt = sf.statements?.[0]
  if (!rootStmt || !ts.isExpressionStatement(rootStmt) || !ts.isObjectLiteralExpression(rootStmt.expression)) {
    return index
  }
  const workflowsProp = getJsonProperty(rootStmt.expression, 'workflows')
  if (!workflowsProp || !ts.isArrayLiteralExpression(workflowsProp.initializer)) {
    return index
  }
  workflowsProp.initializer.elements.forEach((wfNode, wfIdx) => {
    if (!ts.isObjectLiteralExpression(wfNode)) return
    const metricsProp = getJsonProperty(wfNode, 'metrics')
    if (!metricsProp || !ts.isArrayLiteralExpression(metricsProp.initializer)) return
    metricsProp.initializer.elements.forEach((metricNode, mIdx) => {
      if (!ts.isObjectLiteralExpression(metricNode)) return
      const metricIdProp = getJsonProperty(metricNode, 'metricId')
      const targetNode = metricIdProp ?? metricNode
      const startLine = sf.getLineAndCharacterOfPosition(targetNode.getStart(sf)).line + 1
      const endLine = sf.getLineAndCharacterOfPosition(targetNode.getEnd()).line + 1
      index.set(`/workflows/${wfIdx}/metrics/${mIdx}`, {
        lineStart: Math.max(1, startLine),
        lineEnd: Math.max(startLine, endLine),
      })
    })
  })
  return index
}

export async function buildKnowledgeOceanSnapshot(options = {}) {
  const startedAtMs = performance.now()
  const extRoot = resolve(options.extensionRoot ?? join(options.repoRoot ?? process.cwd(), 'patmail-extension'))
  const repoRoot = resolve(options.repoRoot ?? join(extRoot, '..'))

  const inventory = scanRepositoryInventory(repoRoot, options)
  const metadata = await loadExtensionMetadata(extRoot, repoRoot, { ...options, inventory })
  const catalogMetricLines = indexCatalogMetricLines(metadata.measurementCatalogRaw)
  const semantics = extractStaticSemantics(extRoot, {
    repoRoot,
    allowedRelFiles: inventory.runtimeModuleRelPaths,
  })

  const nodes = new Map()
  const edges = new Map()
  const evidenceMap = new Map()
  const diagnostics = []

  const addEvidence = ({ sourceKind, repoRelativePath, symbol, lineStart, lineEnd, extractor, jsonPointer }) => {
    const id = makeEvidenceId(sourceKind, repoRelativePath, lineStart, symbol)
    if (!evidenceMap.has(id)) {
      evidenceMap.set(id, {
        id,
        sourceKind,
        repoRelativePath,
        symbol: symbol || '',
        lineStart: Math.max(1, lineStart || 1),
        lineEnd: Math.max(1, lineEnd || lineStart || 1),
        extractor,
        ...(jsonPointer ? { jsonPointer } : {}),
      })
    }
    return id
  }

  const upsertNode = node => {
    const existing = nodes.get(node.id)
    if (!existing) {
      nodes.set(node.id, {
        ...node,
        evidenceIds: [...new Set(node.evidenceIds ?? [])].sort(),
      })
      return
    }
    const mergedEv = [...new Set([...existing.evidenceIds, ...(node.evidenceIds ?? [])])].sort()
    existing.evidenceIds = mergedEv
    if (node.roles) {
      existing.roles = [...new Set([...(existing.roles ?? []), ...node.roles])].sort()
    }
    if (node.transports) {
      const mergedTransports = [...new Set([...(existing.transports ?? []), ...node.transports])].sort()
      existing.transports = mergedTransports
      existing.transport = mergedTransports.join(',')
    }
    if (node.callsiteCount) {
      existing.callsiteCount = (existing.callsiteCount ?? 1) + node.callsiteCount
    }
  }

  const upsertEdge = edge => {
    if (edge.from === edge.to) return // self-loops are invalid in canonical graph
    const id = makeEdgeId(edge.from, edge.kind, edge.to, edge.qualifier ?? '')
    const existing = edges.get(id)
    if (!existing) {
      edges.set(id, {
        id,
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        basis: edge.basis,
        resolution: edge.resolution ?? 'confirmed',
        evidenceIds: [...new Set(edge.evidenceIds ?? [])].sort(),
        ...(edge.branch ? { branch: edge.branch } : {}),
        ...(edge.lazy ? { lazy: true } : {}),
        ...(edge.transport ? { transport: edge.transport } : {}),
        ...(edge.qualifier ? { qualifier: edge.qualifier } : {}),
        ...(edge.callsiteCount ? { callsiteCount: edge.callsiteCount } : {}),
      })
      return
    }
    existing.evidenceIds = [...new Set([...existing.evidenceIds, ...(edge.evidenceIds ?? [])])].sort()
    if (existing.resolution !== 'confirmed' && edge.resolution === 'confirmed') {
      existing.resolution = 'confirmed'
    }
    if (edge.transport && !existing.transport) {
      existing.transport = edge.transport
    }
  }

  // 1) Runtime boundary nodes
  for (const bId of ['extension-page', 'service-worker', 'content-script', 'page-world', 'external-site', 'native-host']) {
    const evId = addEvidence({
      sourceKind: 'boundary-model',
      repoRelativePath: 'patmail-extension/manifest.json',
      symbol: bId,
      lineStart: 1,
      lineEnd: 1,
      extractor: 'ocean-graph-builder',
    })
    upsertNode({
      id: boundaryNodeId(bId),
      kind: 'runtimeBoundary',
      label: bId,
      provenance: 'manifest-model',
      boundaryId: bId,
      evidenceIds: [evId],
    })
  }

  // 2) Extension source module nodes
  const srcRelPrefix = 'patmail-extension/src/'
  for (const f of semantics.baseInventory.files) {
    const repoRel = `${srcRelPrefix}${f.file}`
    const evId = addEvidence({
      sourceKind: 'source-file',
      repoRelativePath: repoRel,
      symbol: f.file,
      lineStart: 1,
      lineEnd: 1,
      extractor: 'architecture-check',
    })
    upsertNode({
      id: moduleNodeId(`src/${f.file}`),
      kind: 'module',
      label: f.file,
      provenance: 'static-ast',
      layer: f.layer,
      repoRelativePath: repoRel,
      evidenceIds: [evId],
    })
  }

  // 3) Module import / re-export / dynamic-import / type-only edges (with barrel narrowing support!)
  for (const edge of semantics.baseInventory.edges) {
    const fromId = moduleNodeId(`src/${edge.from}`)
    if (!nodes.has(fromId)) continue
    const evId = addEvidence({
      sourceKind: 'ast-import',
      repoRelativePath: `${srcRelPrefix}${edge.from}`,
      symbol: edge.specifier,
      lineStart: edge.line,
      lineEnd: edge.line,
      extractor: 'architecture-check',
    })

    if (edge.external) {
      const extId = externalNodeId(edge.specifier)
      upsertNode({
        id: extId,
        kind: 'externalPackage',
        label: edge.specifier,
        provenance: 'static-ast',
        evidenceIds: [evId],
      })
      upsertEdge({
        from: fromId,
        to: extId,
        kind: edge.isTypeOnly ? 'importsType' : edge.kind === 're-export' ? 'reExports' : 'imports',
        basis: 'static-ast',
        resolution: 'confirmed',
        lazy: edge.kind === 'dynamic-import',
        evidenceIds: [evId],
      })
      continue
    }
    if (!edge.to) continue
    const toId = moduleNodeId(`src/${edge.to}`)
    if (!nodes.has(toId)) continue

    // Note: keep barrel re-export edges classified as `reExports` so selectors can narrow symbol-level impact!
    const edgeKind = edge.isTypeOnly
      ? 'importsType'
      : edge.kind === 're-export'
        ? 'reExports'
        : edge.kind === 'dynamic-import'
          ? 'loads'
          : 'imports'

    upsertEdge({
      from: fromId,
      to: toId,
      kind: edgeKind,
      basis: 'static-ast',
      resolution: 'confirmed',
      lazy: edge.kind === 'dynamic-import',
      evidenceIds: [evId],
    })
  }

  // 4) Capabilities
  for (const cap of metadata.capabilities) {
    const capLoc = metadata.capabilityLocators?.[cap.id]
    const evId = addEvidence({
      sourceKind: 'capability-registry',
      repoRelativePath: capLoc?.repoRelativePath ?? 'patmail-extension/src/workflow/capabilities/registry.ts',
      symbol: cap.id,
      lineStart: capLoc?.lineStart ?? 1,
      lineEnd: capLoc?.lineEnd ?? 1,
      extractor: metadata.metadataSource,
    })
    upsertNode({
      id: capabilityNodeId(cap.id),
      kind: 'capability',
      label: cap.title,
      provenance: 'registry',
      capabilityId: cap.id,
      categoryId: cap.categoryId,
      evidenceIds: [evId],
    })
  }

  // 5) Workflows, Entries, Metrics, and Declared Capabilities
  const workflowByExactId = new Map()
  const workflowByAlias = new Map()
  const workflowByNorm = new Map()
  const migrationsByCanonical = new Map()
  for (const mig of metadata.legacyWorkflowMigrations ?? []) {
    if (!mig.canonicalWorkflowId) continue
    const list = migrationsByCanonical.get(mig.canonicalWorkflowId) ?? []
    list.push({
      legacyWorkflowId: mig.legacyWorkflowId,
      canonicalMetricId: mig.canonicalMetricId,
      unit: mig.unit,
    })
    migrationsByCanonical.set(mig.canonicalWorkflowId, list)
  }

  for (const wf of metadata.workflows) {
    const wfId = workflowNodeId(wf.id)
    const wfLoc = metadata.workflowLocators?.[wf.id]
    const regEv = addEvidence({
      sourceKind: 'workflow-registry',
      repoRelativePath: wfLoc?.repoRelativePath ?? 'patmail-extension/src/workflow/registry/registry.ts',
      symbol: wf.id,
      lineStart: wfLoc?.lineStart ?? 1,
      lineEnd: wfLoc?.lineEnd ?? 1,
      extractor: metadata.metadataSource,
    })
    const wfMigrations = (migrationsByCanonical.get(wf.id) ?? []).sort((a, b) =>
      a.legacyWorkflowId.localeCompare(b.legacyWorkflowId),
    )
    upsertNode({
      id: wfId,
      kind: 'workflow',
      label: wf.title,
      provenance: 'registry',
      workflowId: wf.id,
      categoryId: wf.categoryId,
      source: wf.source,
      aliases: wf.aliases ?? [],
      ...(wfMigrations.length > 0 ? { legacyMigrations: wfMigrations } : {}),
      evidenceIds: [regEv],
    })

    workflowByExactId.set(wf.id, wf.id)
    for (const alias of wf.aliases ?? []) {
      const list = workflowByAlias.get(alias) ?? []
      list.push(wf.id)
      workflowByAlias.set(alias, list)
    }
    const norm = normalizeForMatch(wf.id)
    const nList = workflowByNorm.get(norm) ?? []
    nList.push(wf.id)
    workflowByNorm.set(norm, nList)

    // Entry node
    const eId = entryNodeId(wf.id)
    upsertNode({
      id: eId,
      kind: 'entry',
      label: `${wf.title} 入口`,
      provenance: 'registry',
      workflowId: wf.id,
      entryType: wf.entryType,
      evidenceIds: [regEv],
    })
    upsertEdge({
      from: wfId,
      to: eId,
      kind: 'opensEntry',
      basis: 'registry',
      resolution: 'confirmed',
      evidenceIds: [regEv],
    })

    // Resolve entry -> page module dynamically from AST/template bindings (zero hardcoding)
    let entryRel = null
    let entrySourceFile = null
    let entryLine = 1
    let entryBranch = undefined
    if (options.fixtureMetadata?.toolPageMap && Object.hasOwn(options.fixtureMetadata.toolPageMap, wf.target)) {
      entryRel = options.fixtureMetadata.toolPageMap[wf.target]
      entrySourceFile = entryRel
    } else if (wf.entryType === 'tool') {
      const bound = semantics.workflowEntryBindings.get(wf.id) ?? semantics.workflowEntryBindings.get(wf.target)
      if (bound) {
        entryRel = bound.file
        entrySourceFile = 'app/pages/WorkflowPage.vue'
        entryLine = bound.line
      }
    } else if (wf.entryType === 'catalog') {
      const branchBound = semantics.catalogBranchBindings.get(wf.id)
      if (branchBound) {
        entryRel = branchBound.file
        entrySourceFile = branchBound.sourceFile
        entryLine = branchBound.line
        entryBranch = branchBound.branch
      } else if (semantics.catalogDefaultEntry) {
        entryRel = semantics.catalogDefaultEntry.file
        entrySourceFile = semantics.catalogDefaultEntry.sourceFile
        entryLine = semantics.catalogDefaultEntry.line
      }
    }

    if (entryRel) {
      const pageModId = moduleNodeId(`src/${entryRel}`)
      if (nodes.has(pageModId)) {
        const loadEv = addEvidence({
          sourceKind: 'entry-binding',
          repoRelativePath: `${srcRelPrefix}${entrySourceFile ?? entryRel}`,
          symbol: wf.target,
          lineStart: entryLine,
          lineEnd: entryLine,
          extractor: 'ocean-graph-builder',
        })
        upsertEdge({
          from: eId,
          to: pageModId,
          kind: 'loads',
          basis: 'entry-binding',
          resolution: entryBranch ? 'conditional' : 'confirmed',
          ...(entryBranch ? { branch: entryBranch } : {}),
          lazy: wf.entryType === 'tool',
          evidenceIds: [loadEv],
        })
      }
    } else {
      diagnostics.push({
        code: 'UNRESOLVED_WORKFLOW_ENTRY',
        severity: 'warning',
        reason: `No static page module binding found for workflow entry target "${wf.target}"`,
        safeLocation: `workflow:${wf.id}`,
        candidateCount: 0,
      })
    }

    // Required capabilities
    for (const capId of wf.requiredCapabilities ?? []) {
      const cId = capabilityNodeId(capId)
      if (!nodes.has(cId)) continue
      upsertEdge({
        from: wfId,
        to: cId,
        kind: 'requires',
        basis: 'registry',
        resolution: 'confirmed',
        evidenceIds: [regEv],
      })
    }

    // Metrics (with RFC 6901 array-index JSON Pointers and conflict detection)
    const seenMetricUnits = new Map()
    for (const m of wf.metrics ?? []) {
      const mId = metricNodeId(wf.id, m.metricId, m.measurementVersion)
      const prevUnit = seenMetricUnits.get(mId)
      if (prevUnit !== undefined && prevUnit !== m.unit) {
        diagnostics.push({
          code: 'METRIC_DECLARATION_CONFLICT',
          severity: 'error',
          reason: `Conflicting metric units ("${prevUnit}" vs "${m.unit}") for ${wf.id}:${m.metricId}@v${m.measurementVersion}`,
          safeLocation: `workflow:${wf.id}`,
          candidateCount: 2,
        })
        continue
      }
      seenMetricUnits.set(mId, m.unit)

      const pointer = findCatalogMetricPointer(metadata.measurementCatalog, wf.id, m)
      if (pointer && metadata.measurementCatalog) {
        const wfPtr = pointer.split('/').slice(0, 3).join('/')
        const wfRes = resolveJsonPointer(metadata.measurementCatalog, wfPtr)
        const mRes = resolveJsonPointer(metadata.measurementCatalog, pointer)
        const wfObj = wfRes.found && wfRes.value && typeof wfRes.value === 'object' ? wfRes.value : null
        const mObj = mRes.found && mRes.value && typeof mRes.value === 'object' ? mRes.value : null
        const validReadback = Boolean(
          wfObj &&
          mObj &&
          String(wfObj.workflowId ?? '') === wf.id &&
          String(mObj.metricId ?? '') === m.metricId &&
          String(mObj.unit ?? '') === m.unit &&
          Number(mObj.measurementVersion ?? wfObj.measurementVersion ?? 1) === m.measurementVersion,
        )
        if (!validReadback) {
          diagnostics.push({
            code: 'CATALOG_POINTER_MISMATCH',
            severity: 'error',
            reason: `Catalog JSON Pointer ${pointer} failed readback verification for ${wf.id}:${m.metricId}@v${m.measurementVersion}`,
            safeLocation: `workflow:${wf.id}`,
            candidateCount: 0,
          })
        }
      }
      const metricLoc = pointer ? catalogMetricLines.get(pointer) : null
      const metricLineStart = metricLoc?.lineStart ?? 1
      const metricLineEnd = metricLoc?.lineEnd ?? metricLineStart
      const mEv = addEvidence({
        sourceKind: 'measurement-catalog',
        repoRelativePath: 'patmail-telemetry-server/app/catalog/measurement-catalog.json',
        symbol: `${wf.id}:${m.metricId}@v${m.measurementVersion}`,
        lineStart: metricLineStart,
        lineEnd: metricLineEnd,
        extractor: metadata.metadataSource,
        ...(pointer ? { jsonPointer: pointer } : {}),
      })
      upsertNode({
        id: mId,
        kind: 'metric',
        label: `${wf.id}.${m.metricId} (${m.unit} v${m.measurementVersion})`,
        provenance: 'measurement-catalog',
        workflowId: wf.id,
        metricId: m.metricId,
        unit: m.unit,
        measurementVersion: m.measurementVersion,
        evidenceIds: [mEv],
      })
      upsertEdge({
        from: wfId,
        to: mId,
        kind: 'measuredBy',
        basis: 'measurement-catalog',
        resolution: 'confirmed',
        evidenceIds: [mEv],
      })
    }
  }

  // 6) Resolved AST call edges (creating single canonical symbol/parser/rule node per target!)
  for (const call of semantics.calls) {
    const fromModId = moduleNodeId(`src/${call.fromFile}`)
    const toModId = moduleNodeId(`src/${call.toFile}`)
    if (!nodes.has(fromModId) || !nodes.has(toModId)) continue

    const evId = addEvidence({
      sourceKind: 'ast-call',
      repoRelativePath: `${srcRelPrefix}${call.fromFile}`,
      symbol: call.symbol,
      lineStart: call.line,
      lineEnd: call.line,
      extractor: 'ocean-static-extractor',
    })

    const isParser = semantics.isParserFile(call.toFile)
    const isRule = !isParser && semantics.isRuleFile(call.toFile)
    const targetKind = isParser ? 'parser' : isRule ? 'rule' : 'symbol'
    const targetId = isParser
      ? parserNodeId(`src/${call.toFile}`, call.symbol)
      : isRule
        ? ruleNodeId(`src/${call.toFile}`, call.symbol)
        : `symbol:src/${call.toFile}#${call.symbol}`

    upsertNode({
      id: targetId,
      kind: targetKind,
      label: `${call.symbol} (${call.toFile})`,
      provenance: 'static-ast',
      roles: isParser ? ['symbol', 'parser'] : isRule ? ['symbol', 'rule'] : ['symbol'],
      repoRelativePath: `${srcRelPrefix}${call.toFile}`,
      symbol: call.symbol,
      evidenceIds: [evId],
    })
    upsertEdge({
      from: toModId,
      to: targetId,
      kind: 'contains',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [evId],
    })
    upsertEdge({
      from: fromModId,
      to: targetId,
      kind: 'calls',
      basis: 'static-ast',
      resolution: call.conditional ? 'conditional' : 'confirmed',
      branch: call.branch,
      evidenceIds: [evId],
    })
  }

  // 7) Bridge calls & canonical workflow ID normalization audit
  for (const bc of semantics.bridgeCalls) {
    const exactMatch = workflowByExactId.get(bc.rawWorkflowId)
    if (exactMatch) continue
    const aliasMatches = workflowByAlias.get(bc.rawWorkflowId) ?? []
    if (aliasMatches.length === 1) continue
    const normMatches = workflowByNorm.get(normalizeForMatch(bc.rawWorkflowId)) ?? []
    if (normMatches.length > 0) {
      diagnostics.push({
        code: 'BRIDGE_ID_CANDIDATE_NORMALIZED',
        severity: 'warning',
        reason: `Bridge workflowId "${bc.rawWorkflowId}" matches ${normMatches.join(', ')} only after punctuation/case normalization (candidate, not auto-confirmed)`,
        safeLocation: `${srcRelPrefix}${bc.fromFile}:${bc.line}`,
        candidateCount: normMatches.length,
        impactScope: normMatches.join(', '),
        recommendation: 'Align createWorkflowBridge() argument with the canonical registry ID or declare an explicit alias.',
      })
    } else {
      diagnostics.push({
        code: 'BRIDGE_ID_UNMAPPED',
        severity: 'info',
        reason: `Bridge workflowId "${bc.rawWorkflowId}" is not in the default workflow registry`,
        safeLocation: `${srcRelPrefix}${bc.fromFile}:${bc.line}`,
        candidateCount: 0,
      })
    }
  }

  // 8) Bridge message dispatches
  for (const msg of semantics.messageTypesDispatched) {
    const fromModId = moduleNodeId(`src/${msg.fromFile}`)
    if (!nodes.has(fromModId)) continue
    const evId = addEvidence({
      sourceKind: 'bridge-dispatch',
      repoRelativePath: `${srcRelPrefix}${msg.fromFile}`,
      symbol: `MessageType.${msg.messageType}`,
      lineStart: msg.line,
      lineEnd: msg.line,
      extractor: 'ocean-static-extractor',
    })
    const bId = bridgeNodeId(msg.messageType)
    upsertNode({
      id: bId,
      kind: 'bridgeMessage',
      label: `bridge:${msg.messageType}`,
      provenance: 'static-ast',
      evidenceIds: [evId],
    })
    upsertEdge({
      from: fromModId,
      to: bId,
      kind: 'dispatches',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [evId],
    })
    upsertEdge({
      from: bId,
      to: boundaryNodeId('service-worker'),
      kind: 'crossesBoundary',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [evId],
    })
  }

  // 8b) Bridge MessageType handledBy links (separating registration evidence from declaration evidence)
  for (const mh of semantics.messageHandlers ?? []) {
    const bId = bridgeNodeId(mh.messageType)
    const handlerModId = moduleNodeId(`src/${mh.file}`)
    if (!nodes.has(bId) || !nodes.has(handlerModId)) continue
    const handlerEvIds = []
    let declEvId = null
    if (typeof mh.line === 'number' && mh.line >= 1) {
      declEvId = addEvidence({
        sourceKind: 'bridge-handler',
        repoRelativePath: `${srcRelPrefix}${mh.file}`,
        symbol: mh.declSymbol ?? mh.handlerSymbol ?? `MessageType.${mh.messageType}`,
        lineStart: mh.line,
        lineEnd: mh.line,
        extractor: 'ocean-static-extractor',
      })
      handlerEvIds.push(declEvId)
    }
    let regEvId = null
    if (mh.registrationFile && typeof mh.registrationLine === 'number' && mh.registrationLine >= 1) {
      regEvId = addEvidence({
        sourceKind: 'bridge-registration',
        repoRelativePath: `${srcRelPrefix}${mh.registrationFile}`,
        symbol: mh.registrationSymbol ?? `MessageType.${mh.messageType}`,
        lineStart: mh.registrationLine,
        lineEnd: mh.registrationLine,
        extractor: 'ocean-static-extractor',
      })
      handlerEvIds.push(regEvId)
    }
    if (handlerEvIds.length === 0) {
      diagnostics.push({
        code: 'UNRESOLVED_HANDLER_DECLARATION',
        severity: 'warning',
        reason: `No valid registration or declaration coordinate found for handler ${mh.messageType}`,
        safeLocation: `${srcRelPrefix}${mh.file}`,
        candidateCount: 0,
      })
      continue
    }
    const primaryEvId = declEvId ?? regEvId
    const isDegraded = declEvId === null && regEvId !== null
    let targetId = handlerModId
    if (mh.handlerSymbol) {
      targetId = `symbol:src/${mh.file}#${mh.handlerSymbol}`
      upsertNode({
        id: targetId,
        kind: 'symbol',
        label: `${mh.handlerSymbol} (${mh.file})`,
        provenance: 'static-ast',
        roles: ['symbol', 'handler'],
        repoRelativePath: `${srcRelPrefix}${mh.file}`,
        symbol: mh.handlerSymbol,
        evidenceIds: handlerEvIds,
      })
      upsertEdge({
        from: handlerModId,
        to: targetId,
        kind: 'contains',
        basis: 'static-ast',
        resolution: isDegraded ? 'candidate' : 'confirmed',
        evidenceIds: [primaryEvId],
      })
    }
    upsertEdge({
      from: bId,
      to: targetId,
      kind: 'handledBy',
      basis: 'static-ast',
      resolution: isDegraded ? 'candidate' : 'confirmed',
      evidenceIds: handlerEvIds,
    })
  }

  // 8c) Named runtime channels (dispatch -> bridge:channel:<value> -> handledBy -> background handler / page-world)
  const activeChannelIds = new Set()
  for (const ch of semantics.channelDispatches ?? []) {
    const fromModId = moduleNodeId(`src/${ch.fromFile}`)
    if (!nodes.has(fromModId)) continue
    const bId = bridgeNodeId(`channel:${ch.channelValue}`)
    activeChannelIds.add(bId)
    const evId = addEvidence({
      sourceKind: 'channel-dispatch',
      repoRelativePath: `${srcRelPrefix}${ch.fromFile}`,
      symbol: ch.channelConst,
      lineStart: ch.line,
      lineEnd: ch.line,
      extractor: 'ocean-static-extractor',
    })
    upsertNode({
      id: bId,
      kind: 'bridgeMessage',
      label: `channel:${ch.channelValue}`,
      provenance: 'static-ast',
      evidenceIds: [evId],
    })
    upsertEdge({
      from: fromModId,
      to: bId,
      kind: 'dispatches',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [evId],
    })
    upsertEdge({
      from: bId,
      to: boundaryNodeId('service-worker'),
      kind: 'crossesBoundary',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [evId],
    })
  }
  for (const ch of semantics.channelHandlers ?? []) {
    const bId = bridgeNodeId(`channel:${ch.channelValue}`)
    const handlerModId = moduleNodeId(`src/${ch.file}`)
    if (!nodes.has(handlerModId)) continue
    if (!activeChannelIds.has(bId) && !nodes.has(bId)) continue
    const handlerEvIds = []
    let declEvId = null
    if (typeof ch.line === 'number' && ch.line >= 1) {
      declEvId = addEvidence({
        sourceKind: 'channel-handler',
        repoRelativePath: `${srcRelPrefix}${ch.file}`,
        symbol: ch.declSymbol ?? ch.handlerSymbol ?? ch.channelConst,
        lineStart: ch.line,
        lineEnd: ch.line,
        extractor: 'ocean-static-extractor',
      })
      handlerEvIds.push(declEvId)
    }
    let regEvId = null
    if (ch.registrationFile && typeof ch.registrationLine === 'number' && ch.registrationLine >= 1) {
      regEvId = addEvidence({
        sourceKind: 'channel-registration',
        repoRelativePath: `${srcRelPrefix}${ch.registrationFile}`,
        symbol: ch.registrationSymbol ?? ch.channelConst,
        lineStart: ch.registrationLine,
        lineEnd: ch.registrationLine,
        extractor: 'ocean-static-extractor',
      })
      handlerEvIds.push(regEvId)
    }
    if (handlerEvIds.length === 0) {
      diagnostics.push({
        code: 'UNRESOLVED_HANDLER_DECLARATION',
        severity: 'warning',
        reason: `No valid registration or declaration coordinate found for channel handler ${ch.channelValue}`,
        safeLocation: `${srcRelPrefix}${ch.file}`,
        candidateCount: 0,
      })
      continue
    }
    const primaryEvId = declEvId ?? regEvId
    const isDegraded = declEvId === null && regEvId !== null
    let targetId = handlerModId
    if (ch.handlerSymbol) {
      targetId = `symbol:src/${ch.file}#${ch.handlerSymbol}`
      upsertNode({
        id: targetId,
        kind: 'symbol',
        label: `${ch.handlerSymbol} (${ch.file})`,
        provenance: 'static-ast',
        roles: ['symbol', 'handler'],
        repoRelativePath: `${srcRelPrefix}${ch.file}`,
        symbol: ch.handlerSymbol,
        evidenceIds: handlerEvIds,
      })
      upsertEdge({
        from: handlerModId,
        to: targetId,
        kind: 'contains',
        basis: 'static-ast',
        resolution: isDegraded ? 'candidate' : 'confirmed',
        evidenceIds: [primaryEvId],
      })
    }
    upsertEdge({
      from: bId,
      to: targetId,
      kind: 'handledBy',
      basis: 'static-ast',
      resolution: isDegraded ? 'candidate' : 'confirmed',
      evidenceIds: handlerEvIds,
    })
    if (ch.usesPageWorld) {
      upsertEdge({
        from: handlerModId,
        to: boundaryNodeId('page-world'),
        kind: 'crossesBoundary',
        basis: 'static-ast',
        resolution: 'confirmed',
        evidenceIds: [primaryEvId],
      })
    }
  }

  // 9) Verified HTTP Operations (deduplicated by system+method+pathTemplate+action, merging callsites!)
  for (const op of semantics.httpOps) {
    const fromModId = moduleNodeId(`src/${op.fromFile}`)
    if (!nodes.has(fromModId)) continue
    const evId = addEvidence({
      sourceKind: 'http-callsite',
      repoRelativePath: `${srcRelPrefix}${op.fromFile}`,
      symbol: `${op.method} ${op.pathTemplate}${op.action ? ` ${op.action}` : ''}`,
      lineStart: op.line,
      lineEnd: op.line,
      extractor: 'ocean-static-extractor',
    })

    const sysId = systemNodeId(op.systemId)
    upsertNode({
      id: sysId,
      kind: 'system',
      label: op.systemId,
      provenance: 'static-ast',
      systemId: op.systemId,
      evidenceIds: [evId],
    })

    const opId = httpOpNodeId(op.systemId, op.method, op.pathTemplate, op.action)
    upsertNode({
      id: opId,
      kind: 'httpOperation',
      label: `${op.systemId} ${op.method} ${op.pathTemplate}${op.action ? ` Call=${op.action}` : ''}`,
      provenance: 'static-ast',
      systemId: op.systemId,
      httpMethod: op.method,
      pathTemplate: op.pathTemplate,
      ...(op.action ? { action: op.action } : {}),
      transport: op.transport,
      transports: [op.transport],
      callsiteCount: 1,
      evidenceIds: [evId],
    })
    upsertEdge({
      from: sysId,
      to: opId,
      kind: 'contains',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [evId],
    })
    upsertEdge({
      from: fromModId,
      to: opId,
      kind: 'requests',
      basis: 'static-ast',
      resolution: op.conditional ? 'conditional' : 'confirmed',
      branch: op.branch,
      transport: op.transport,
      evidenceIds: [evId],
    })
  }

  // 10) Parse failures, rejected boundary paths, unresolved diagnostics & cycle diagnostics
  for (const pf of semantics.parseFailures ?? []) {
    diagnostics.push({
      code: pf.code ?? 'SYNTAX_PARSE_ERROR',
      severity: 'error',
      reason: pf.reason,
      safeLocation: `${srcRelPrefix}${pf.file}:${pf.line ?? 1}`,
      candidateCount: 0,
    })
  }
  for (const rej of inventory.rejectedBoundaryPaths ?? []) {
    diagnostics.push({
      code: 'BOUNDARY_PATH_REJECTED',
      severity: 'warning',
      reason: `Rejected path outside repository root (${rej.reason})`,
      safeLocation: rej.path,
      candidateCount: 0,
    })
  }
  for (const u of semantics.unresolved) {
    diagnostics.push({
      code: u.code,
      severity: 'warning',
      reason: u.reason,
      safeLocation: `${srcRelPrefix}${u.file}:${u.line}`,
      candidateCount: 0,
    })
  }
  for (const cycle of semantics.baseInventory.cycles ?? []) {
    diagnostics.push({
      code: 'RUNTIME_CYCLE_DETECTED',
      severity: 'info',
      reason: `Runtime import cycle detected (${cycle.length} modules)`,
      safeLocation: cycle.map(f => `${srcRelPrefix}${f}`).join(' <-> '),
      candidateCount: cycle.length,
    })
  }

  // Deterministic sorting
  const sortedNodes = [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id))
  const sortedEdges = [...edges.values()].sort((a, b) => a.id.localeCompare(b.id))
  const sortedEvidence = [...evidenceMap.values()].sort((a, b) => a.id.localeCompare(b.id))
  const sortedDiagnostics = [...diagnostics].sort(
    (a, b) => a.code.localeCompare(b.code) || a.safeLocation.localeCompare(b.safeLocation) || a.reason.localeCompare(b.reason),
  )

  const counts = {
    nodes: sortedNodes.length,
    edges: sortedEdges.length,
    evidence: sortedEvidence.length,
    diagnostics: sortedDiagnostics.length,
    workflows: sortedNodes.filter(n => n.kind === 'workflow').length,
    capabilities: sortedNodes.filter(n => n.kind === 'capability').length,
    httpOperations: sortedNodes.filter(n => n.kind === 'httpOperation').length,
    bridgeMessages: sortedNodes.filter(n => n.kind === 'bridgeMessage').length,
  }

  const manifestCore = {
    schemaVersion: GRAPH_SCHEMA_VERSION,
    generatorVersion: GENERATOR_VERSION,
    sourceCommit: getGitCommit(repoRoot),
    catalogDigest: metadata.catalogDigest,
    scope: {
      rootMode: inventory.rootMode,
      moduleScanRoots: ['patmail-extension/src'],
      boundaryOnlyRoots: inventory.boundaryOnlyRoots,
    },
    counts,
    coverage: {
      scannedFiles: semantics.baseInventory.fileCount,
      skippedFiles: inventory.stages[0]?.skipped ?? 0,
      failedFiles: semantics.failedFileCount ?? semantics.parseFailures.length,
      unresolvedCount: semantics.unresolved.length,
    },
  }

  const graph = { nodes: sortedNodes, edges: sortedEdges }
  const contentDigest = computeSnapshotDigest({
    manifestCore,
    graph,
    evidence: sortedEvidence,
    diagnostics: sortedDiagnostics,
  })

  const manifest = {
    ...manifestCore,
    contentDigest,
  }

  const durationMs = Math.round((performance.now() - startedAtMs) * 100) / 100
  return {
    manifest,
    graph,
    evidence: sortedEvidence,
    diagnostics: sortedDiagnostics,
    reconciliation: metadata.reconciliation,
    inventory: {
      topLevel: inventory.topLevel,
      extensionSrc: inventory.extensionSrc,
      stages: inventory.stages,
      excludedCategoryCounts: inventory.excludedCategoryCounts,
    },
    runReport: {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: `${process.platform} ${process.arch}`,
      durationMs,
    },
  }
}

export function writeKnowledgeOceanSnapshot(snapshot, outDir) {
  const resolvedOut = resolve(outDir)
  mkdirSync(resolvedOut, { recursive: true })
  const payloadFiles = [
    ['manifest.json', canonicalJson(snapshot.manifest, 2)],
    ['graph.json', canonicalJson(snapshot.graph, 2)],
    ['evidence.json', canonicalJson(snapshot.evidence, 2)],
    ['diagnostics.json', canonicalJson(snapshot.diagnostics, 2)],
    ['reconciliation.json', canonicalJson(snapshot.reconciliation, 2)],
    ['run-report.json', canonicalJson(snapshot.runReport, 2)],
    ['inventory.csv', renderInventoryCsv(snapshot)],
    ['report.md', renderMarkdownReport(snapshot)],
  ]
  const tmpPaths = []
  try {
    for (const [name, content] of payloadFiles) {
      const tmpPath = join(resolvedOut, `${name}.tmp.${process.pid}`)
      writeFileSync(tmpPath, content, 'utf8')
      tmpPaths.push([tmpPath, join(resolvedOut, name)])
    }
    for (const [tmpPath, destPath] of tmpPaths) {
      renameSync(tmpPath, destPath)
    }
  } catch (err) {
    for (const [tmpPath] of tmpPaths) {
      rmSync(tmpPath, { force: true })
    }
    throw err
  }
}
