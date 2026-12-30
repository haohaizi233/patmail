import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertWithinRoot, scanTextForSensitivePatterns } from './ocean-privacy.mjs'
import {
  EDGE_KINDS,
  EDGE_RULES,
  GRAPH_SCHEMA_VERSION,
  NODE_KINDS,
  OVERLAY_SCHEMA_VERSION,
  computeSnapshotDigest,
} from './ocean-schema.mjs'

const FORBIDDEN_RAW_KEYS = new Set(['attributes', 'headers', 'cookies', 'body', 'password', 'token', 'rawUrl'])
const VALID_RESOLUTIONS = new Set(['confirmed', 'conditional', 'candidate', 'unresolved'])
const VALID_BINDING_STATUSES = new Set(['mapped', 'ambiguous', 'unmapped'])

const ALLOWED_NODE_KEYS = new Set([
  'id',
  'kind',
  'label',
  'provenance',
  'evidenceIds',
  'workflowId',
  'categoryId',
  'source',
  'aliases',
  'legacyMigrations',
  'entryType',
  'capabilityId',
  'layer',
  'repoRelativePath',
  'symbol',
  'roles',
  'metricId',
  'unit',
  'measurementVersion',
  'systemId',
  'httpMethod',
  'pathTemplate',
  'action',
  'transport',
  'transports',
  'callsiteCount',
  'boundaryId',
])

const ALLOWED_EDGE_KEYS = new Set([
  'id',
  'from',
  'to',
  'kind',
  'basis',
  'resolution',
  'evidenceIds',
  'branch',
  'lazy',
  'transport',
  'qualifier',
  'callsiteCount',
])

const ALLOWED_EVIDENCE_KEYS = new Set([
  'id',
  'sourceKind',
  'repoRelativePath',
  'symbol',
  'lineStart',
  'lineEnd',
  'extractor',
  'jsonPointer',
])

const EVIDENCE_ID_RE = /^ev:[a-f0-9]{12}$/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isSafeRepoRelativePath(p) {
  if (typeof p !== 'string' || !p) return false
  if (p.startsWith('/') || p.startsWith('\\')) return false
  if (/^[A-Za-z]:/.test(p)) return false
  if (p.includes('\\')) return false
  if (p.split('/').includes('..')) return false
  return true
}

export function validateKnowledgeOceanSnapshot(snapshot, options = {}) {
  const errors = []
  const push = (code, reason, safeLocation = 'snapshot') => {
    errors.push({ code, reason, safeLocation })
  }

  if (!isPlainObject(snapshot)) {
    push('INVALID_SNAPSHOT', 'Snapshot must be an object')
    return { ok: false, errors }
  }

  const { manifest, graph, evidence, diagnostics } = snapshot
  if (!isPlainObject(manifest)) {
    push('MISSING_MANIFEST', 'Snapshot is missing manifest')
    return { ok: false, errors }
  }
  if (manifest.schemaVersion !== GRAPH_SCHEMA_VERSION) {
    push(
      'SCHEMA_VERSION_UNSUPPORTED',
      `Unsupported schemaVersion ${String(manifest.schemaVersion)}; expected ${GRAPH_SCHEMA_VERSION}`,
      'manifest.schemaVersion',
    )
  }
  for (const field of ['generatorVersion', 'sourceCommit', 'catalogDigest']) {
    if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
      push('MISSING_MANIFEST_FIELD', `Manifest missing required non-empty string field: ${field}`, `manifest.${field}`)
    }
  }
  if (!isPlainObject(manifest.scope)) {
    push('MISSING_MANIFEST_FIELD', 'Manifest missing required object field: scope', 'manifest.scope')
  } else {
    if (typeof manifest.scope.rootMode !== 'string' || !manifest.scope.rootMode.trim()) {
      push('INVALID_MANIFEST_SCOPE', 'manifest.scope.rootMode must be a non-empty string', 'manifest.scope.rootMode')
    }
    if (
      !Array.isArray(manifest.scope.moduleScanRoots) ||
      !manifest.scope.moduleScanRoots.every(item => typeof item === 'string')
    ) {
      push('INVALID_MANIFEST_SCOPE', 'manifest.scope.moduleScanRoots must be an array of strings', 'manifest.scope.moduleScanRoots')
    }
    if (
      !Array.isArray(manifest.scope.boundaryOnlyRoots) ||
      !manifest.scope.boundaryOnlyRoots.every(item => typeof item === 'string')
    ) {
      push('INVALID_MANIFEST_SCOPE', 'manifest.scope.boundaryOnlyRoots must be an array of strings', 'manifest.scope.boundaryOnlyRoots')
    }
  }
  if (!isPlainObject(manifest.counts)) {
    push('MISSING_MANIFEST_FIELD', 'Manifest missing required object field: counts', 'manifest.counts')
  }
  if (!isPlainObject(manifest.coverage)) {
    push('MISSING_MANIFEST_FIELD', 'Manifest missing required object field: coverage', 'manifest.coverage')
  } else {
    for (const field of ['scannedFiles', 'skippedFiles', 'failedFiles', 'unresolvedCount']) {
      if (!isNonNegativeInt(manifest.coverage[field])) {
        push(
          'INVALID_MANIFEST_COVERAGE_FIELD',
          `manifest.coverage.${field} must be a non-negative integer`,
          `manifest.coverage.${field}`,
        )
      }
    }
    if (typeof manifest.coverage.failedFiles === 'number' && manifest.coverage.failedFiles > 0) {
      push(
        'PARSE_FAILURES_PRESENT',
        `Snapshot recorded ${manifest.coverage.failedFiles} failed file(s)`,
        'manifest.coverage.failedFiles',
      )
    }
  }
  if (!isPlainObject(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    push('INVALID_GRAPH', 'graph must be an object containing nodes and edges arrays', 'graph')
    return { ok: false, errors }
  }
  for (const key of Object.keys(graph)) {
    if (key !== 'nodes' && key !== 'edges') {
      push('UNKNOWN_GRAPH_FIELD', `Unexpected top-level field "${key}" on graph`, `graph.${key}`)
    }
  }
  if (!Array.isArray(evidence)) {
    push('INVALID_EVIDENCE_LIST', 'evidence must be an array', 'evidence')
    return { ok: false, errors }
  }
  if (!Array.isArray(diagnostics)) {
    push('INVALID_DIAGNOSTICS_LIST', 'diagnostics must be an array', 'diagnostics')
    return { ok: false, errors }
  }

  for (const diag of diagnostics) {
    if (diag && diag.severity === 'error') {
      push(
        String(diag.code ?? 'DIAGNOSTIC_ERROR'),
        String(diag.reason ?? 'Snapshot contains error diagnostic'),
        String(diag.safeLocation ?? 'diagnostics'),
      )
    }
  }

  if (isPlainObject(manifest.counts)) {
    const actualCounts = {
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      evidence: evidence.length,
      diagnostics: diagnostics.length,
    }
    for (const [k, actual] of Object.entries(actualCounts)) {
      if (manifest.counts[k] !== actual) {
        push(
          'MANIFEST_COUNTS_MISMATCH',
          `manifest.counts.${k} (${String(manifest.counts[k])}) does not match actual length (${actual})`,
          `manifest.counts.${k}`,
        )
      }
    }
  }

  const nodeIds = new Set()
  const nodeKinds = new Map()
  const seenMetricKeys = new Map()
  for (const node of graph.nodes) {
    if (!isPlainObject(node) || !node.id || typeof node.id !== 'string') {
      push('INVALID_NODE_ID', 'Node missing string id', 'graph.nodes')
      continue
    }
    if (nodeIds.has(node.id)) {
      push('DUPLICATE_NODE_ID', `Duplicate node id: ${node.id}`, node.id)
    }
    if (!NODE_KINDS.has(node.kind)) {
      push('INVALID_NODE_KIND', `Unknown node kind: ${String(node.kind)}`, node.id)
    }
    if (typeof node.label !== 'string') {
      push('INVALID_NODE_LABEL', 'Node label must be a string', node.id)
    }
    if (typeof node.provenance !== 'string') {
      push('INVALID_NODE_PROVENANCE', 'Node provenance must be a string', node.id)
    }
    if (!Array.isArray(node.evidenceIds) || node.evidenceIds.length === 0 || !node.evidenceIds.every(x => typeof x === 'string')) {
      push('MISSING_EVIDENCE_IDS', 'Node must reference at least one string evidence entry', node.id)
    }
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_RAW_KEYS.has(key)) {
        push('FORBIDDEN_RAW_ATTRIBUTE', `Forbidden raw field "${key}" on node`, node.id)
      } else if (!ALLOWED_NODE_KEYS.has(key)) {
        push('UNKNOWN_NODE_FIELD', `Unexpected field "${key}" on node`, node.id)
      }
    }
    for (const key of [
      'workflowId',
      'categoryId',
      'source',
      'entryType',
      'capabilityId',
      'layer',
      'repoRelativePath',
      'symbol',
      'metricId',
      'unit',
      'systemId',
      'httpMethod',
      'pathTemplate',
      'action',
      'transport',
      'boundaryId',
    ]) {
      if (node[key] !== undefined && typeof node[key] !== 'string') {
        push('INVALID_NODE_FIELD_TYPE', `Node field "${key}" must be a string`, node.id)
      }
    }
    for (const key of ['aliases', 'roles', 'transports']) {
      if (node[key] !== undefined && (!Array.isArray(node[key]) || !node[key].every(t => typeof t === 'string'))) {
        push(
          key === 'transports' ? 'INVALID_NODE_TRANSPORTS' : 'INVALID_NODE_FIELD_TYPE',
          `Node ${key} must be an array of strings`,
          node.id,
        )
      }
    }
    for (const key of ['measurementVersion', 'callsiteCount']) {
      if (node[key] !== undefined && !isPositiveInt(node[key])) {
        push('INVALID_NODE_FIELD_TYPE', `Node field "${key}" must be an integer >= 1`, node.id)
      }
    }
    if (node.legacyMigrations !== undefined) {
      if (!Array.isArray(node.legacyMigrations)) {
        push('INVALID_NODE_FIELD_TYPE', 'Node legacyMigrations must be an array', node.id)
      } else {
        for (const [mIdx, mig] of node.legacyMigrations.entries()) {
          if (!isPlainObject(mig)) {
            push('INVALID_LEGACY_MIGRATION', `legacyMigrations[${mIdx}] must be an object`, node.id)
            continue
          }
          const reqKeys = ['legacyWorkflowId', 'canonicalMetricId', 'unit']
          for (const rk of reqKeys) {
            if (typeof mig[rk] !== 'string') {
              push('INVALID_LEGACY_MIGRATION', `legacyMigrations[${mIdx}].${rk} must be a string`, node.id)
            }
          }
          for (const mk of Object.keys(mig)) {
            if (!reqKeys.includes(mk)) {
              push('INVALID_LEGACY_MIGRATION', `Unexpected field "${mk}" in legacyMigrations[${mIdx}]`, node.id)
            }
          }
        }
      }
    }
    if (node.kind === 'metric' && node.workflowId && node.metricId && node.measurementVersion !== undefined) {
      const mKey = `${node.workflowId}|${node.metricId}|v${node.measurementVersion}`
      const prevUnit = seenMetricKeys.get(mKey)
      if (prevUnit !== undefined && prevUnit !== node.unit) {
        push('METRIC_DECLARATION_CONFLICT', `Conflicting units for metric ${mKey}`, node.id)
      } else {
        seenMetricKeys.set(mKey, node.unit)
      }
    }
    nodeIds.add(node.id)
    nodeKinds.set(node.id, node.kind)
  }

  const evidenceIds = new Set()
  const fileLineCounts = new Map()
  const repoRootOpt = options.repoRoot ? resolve(options.repoRoot) : null
  const getRepoFileLineCount = relPath => {
    if (!repoRootOpt) return null
    if (fileLineCounts.has(relPath)) return fileLineCounts.get(relPath)
    let count = null
    try {
      const abs = assertWithinRoot(repoRootOpt, resolve(repoRootOpt, relPath))
      if (existsSync(abs)) {
        const text = readFileSync(abs, 'utf8')
        count = text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length
      }
    } catch {
      count = null
    }
    fileLineCounts.set(relPath, count)
    return count
  }

  for (const ev of evidence) {
    if (!isPlainObject(ev) || !ev.id || typeof ev.id !== 'string') {
      push('INVALID_EVIDENCE_ID', 'Evidence missing string id', 'evidence')
      continue
    }
    if (evidenceIds.has(ev.id)) {
      push('DUPLICATE_EVIDENCE_ID', `Duplicate evidence id: ${ev.id}`, ev.id)
    }
    if (!EVIDENCE_ID_RE.test(ev.id)) {
      push('INVALID_EVIDENCE_ID_FORMAT', `Evidence id does not match ^ev:[a-f0-9]{12}$: ${ev.id}`, ev.id)
    }
    if (typeof ev.sourceKind !== 'string' || !ev.sourceKind.trim()) {
      push('MISSING_EVIDENCE_FIELD', 'Evidence missing required non-empty string field: sourceKind', ev.id)
    }
    if (typeof ev.symbol !== 'string') {
      push('MISSING_EVIDENCE_FIELD', 'Evidence missing required string field: symbol', ev.id)
    }
    if (typeof ev.extractor !== 'string' || !ev.extractor.trim()) {
      push('MISSING_EVIDENCE_FIELD', 'Evidence missing required non-empty string field: extractor', ev.id)
    }
    if (!isPositiveInt(ev.lineStart)) {
      push('INVALID_EVIDENCE_LINE', 'Evidence lineStart must be an integer >= 1', ev.id)
    }
    if (!isPositiveInt(ev.lineEnd) || (typeof ev.lineStart === 'number' && ev.lineEnd < ev.lineStart)) {
      push('INVALID_EVIDENCE_LINE', 'Evidence lineEnd must be an integer >= lineStart', ev.id)
    }
    if (!isSafeRepoRelativePath(ev.repoRelativePath)) {
      push('INVALID_EVIDENCE_PATH', `Unsafe or non-relative evidence path: ${String(ev.repoRelativePath)}`, ev.id)
    } else if (repoRootOpt) {
      const totalLines = getRepoFileLineCount(ev.repoRelativePath)
      if (totalLines === null) {
        push('EVIDENCE_FILE_MISSING', `Evidence file does not exist within repoRoot: ${ev.repoRelativePath}`, ev.id)
      } else if (isPositiveInt(ev.lineEnd) && ev.lineEnd > totalLines) {
        push(
          'EVIDENCE_LINE_OUT_OF_BOUNDS',
          `Evidence lineEnd ${ev.lineEnd} exceeds file line count ${totalLines}: ${ev.repoRelativePath}`,
          ev.id,
        )
      }
    }
    if (ev.jsonPointer !== undefined && (typeof ev.jsonPointer !== 'string' || !ev.jsonPointer.startsWith('/'))) {
      push('INVALID_JSON_POINTER', `Invalid jsonPointer: ${String(ev.jsonPointer)}`, ev.id)
    }
    for (const key of Object.keys(ev)) {
      if (!ALLOWED_EVIDENCE_KEYS.has(key)) {
        push('UNKNOWN_EVIDENCE_FIELD', `Unexpected field "${key}" on evidence`, ev.id)
      }
    }
    evidenceIds.add(ev.id)
  }

  for (const node of graph.nodes) {
    for (const evId of node.evidenceIds ?? []) {
      if (!evidenceIds.has(evId)) {
        push('DANGLING_EVIDENCE_REF', `Node references missing evidence ${evId}`, node.id)
      }
    }
  }

  const edgeIds = new Set()
  for (const edge of graph.edges) {
    if (!isPlainObject(edge) || !edge.id || typeof edge.id !== 'string') {
      push('INVALID_EDGE_ID', 'Edge missing string id', 'graph.edges')
      continue
    }
    if (edgeIds.has(edge.id)) {
      push('DUPLICATE_EDGE_ID', `Duplicate edge id: ${edge.id}`, edge.id)
    }
    edgeIds.add(edge.id)

    if (!EDGE_KINDS.has(edge.kind)) {
      push('INVALID_EDGE_KIND', `Unknown edge kind: ${String(edge.kind)}`, edge.id)
    }
    if (typeof edge.basis !== 'string' || !edge.basis) {
      push('INVALID_EDGE_BASIS', 'Edge basis must be a non-empty string', edge.id)
    }
    if (!VALID_RESOLUTIONS.has(edge.resolution)) {
      push('INVALID_EDGE_RESOLUTION', `Invalid edge resolution: ${String(edge.resolution)}`, edge.id)
    }
    if (!Array.isArray(edge.evidenceIds) || edge.evidenceIds.length === 0 || !edge.evidenceIds.every(x => typeof x === 'string')) {
      push('MISSING_EVIDENCE_IDS', 'Edge must reference at least one string evidence entry', edge.id)
    }
    for (const key of Object.keys(edge)) {
      if (FORBIDDEN_RAW_KEYS.has(key)) {
        push('FORBIDDEN_RAW_ATTRIBUTE', `Forbidden raw field "${key}" on edge`, edge.id)
      } else if (!ALLOWED_EDGE_KEYS.has(key)) {
        push('UNKNOWN_EDGE_FIELD', `Unexpected field "${key}" on edge`, edge.id)
      }
    }
    if (typeof edge.from !== 'string' || !edge.from) {
      push('INVALID_EDGE_ENDPOINT', 'Edge from must be a non-empty string', edge.id)
    }
    if (typeof edge.to !== 'string' || !edge.to) {
      push('INVALID_EDGE_ENDPOINT', 'Edge to must be a non-empty string', edge.id)
    }
    for (const key of ['branch', 'transport', 'qualifier']) {
      if (edge[key] !== undefined && typeof edge[key] !== 'string') {
        push('INVALID_EDGE_FIELD_TYPE', `Edge field "${key}" must be a string`, edge.id)
      }
    }
    if (edge.lazy !== undefined && typeof edge.lazy !== 'boolean') {
      push('INVALID_EDGE_FIELD_TYPE', 'Edge field "lazy" must be a boolean', edge.id)
    }
    if (edge.callsiteCount !== undefined && !isPositiveInt(edge.callsiteCount)) {
      push('INVALID_EDGE_FIELD_TYPE', 'Edge field "callsiteCount" must be an integer >= 1', edge.id)
    }
    if (edge.from === edge.to) {
      push('SELF_LOOP_EDGE', `Self-loop edge not allowed: ${edge.from}`, edge.id)
    }
    if (!nodeIds.has(edge.from)) {
      push('DANGLING_EDGE_SOURCE', `Edge source missing: ${edge.from}`, edge.id)
    }
    if (!nodeIds.has(edge.to)) {
      push('DANGLING_EDGE_TARGET', `Edge target missing: ${edge.to}`, edge.id)
    }
    const rule = EDGE_RULES[edge.kind]
    if (rule && nodeKinds.has(edge.from) && nodeKinds.has(edge.to)) {
      const fromKind = nodeKinds.get(edge.from)
      const toKind = nodeKinds.get(edge.to)
      if (!rule.fromKinds.includes(fromKind) || !rule.toKinds.includes(toKind)) {
        push(
          'INVALID_EDGE_ENDPOINT_TYPE',
          `Edge ${edge.kind} cannot connect ${fromKind} -> ${toKind}`,
          edge.id,
        )
      }
    }
    for (const evId of edge.evidenceIds ?? []) {
      if (!evidenceIds.has(evId)) {
        push('DANGLING_EVIDENCE_REF', `Edge references missing evidence ${evId}`, edge.id)
      }
    }
  }

  // Recompute digest (excluding contentDigest itself)
  const { contentDigest, ...manifestCore } = manifest
  const expectedDigest = computeSnapshotDigest({ manifestCore, graph, evidence, diagnostics })
  if (contentDigest !== expectedDigest) {
    push(
      'DIGEST_MISMATCH',
      `contentDigest mismatch (expected ${expectedDigest.slice(0, 12)}, got ${String(contentDigest).slice(0, 12)})`,
      'manifest.contentDigest',
    )
  }

  // Sensitive content check
  const serialized = JSON.stringify({ manifest, graph, evidence, diagnostics })
  const sensitiveHits = scanTextForSensitivePatterns(serialized, options.extraSentinels ?? [])
  for (const hit of sensitiveHits) {
    push('SENSITIVE_CONTENT_DETECTED', `Detected sensitive pattern: ${hit.code}`, 'snapshot')
  }

  return { ok: errors.length === 0, errors }
}

export function validateRuntimeOverlay(overlay, options = {}) {
  const errors = []
  const push = (code, reason, safeLocation = 'overlay') => {
    errors.push({ code, reason, safeLocation })
  }

  if (!isPlainObject(overlay)) {
    push('INVALID_OVERLAY', 'Overlay must be an object')
    return { ok: false, errors }
  }
  if (overlay.schemaVersion !== OVERLAY_SCHEMA_VERSION) {
    push(
      'OVERLAY_SCHEMA_UNSUPPORTED',
      `Unsupported overlay schemaVersion ${String(overlay.schemaVersion)}; expected ${OVERLAY_SCHEMA_VERSION}`,
      'overlay.schemaVersion',
    )
  }
  if (typeof overlay.staticGraphDigest !== 'string' || !SHA256_HEX_RE.test(overlay.staticGraphDigest)) {
    push('INVALID_STATIC_DIGEST', 'staticGraphDigest must be a 64-char hex sha256 digest', 'overlay.staticGraphDigest')
  }
  if (!isPlainObject(overlay.timeRange) || !('from' in overlay.timeRange) || !('to' in overlay.timeRange)) {
    push('INVALID_TIME_RANGE', 'timeRange must have from and to fields', 'overlay.timeRange')
  } else {
    for (const bound of ['from', 'to']) {
      const val = overlay.timeRange[bound]
      if (val !== null && typeof val !== 'string') {
        push('INVALID_TIME_RANGE', `timeRange.${bound} must be a string or null`, `overlay.timeRange.${bound}`)
      }
    }
  }
  if (typeof overlay.sampled !== 'boolean' || typeof overlay.truncated !== 'boolean') {
    push('INVALID_SAMPLING_FLAGS', 'sampled and truncated must be booleans', 'overlay')
  }
  if (overlay.accessState !== undefined && typeof overlay.accessState !== 'string') {
    push('INVALID_ACCESS_STATE', 'accessState must be a string when present', 'overlay.accessState')
  }
  if (!isPlainObject(overlay.coverage)) {
    push('MISSING_OVERLAY_COVERAGE', 'coverage must be an object', 'overlay.coverage')
  } else {
    for (const field of [
      'inputEvents',
      'dedupedEvents',
      'duplicateEventsDropped',
      'orphanSpanCount',
      'mappedCount',
      'ambiguousCount',
      'unmappedCount',
    ]) {
      if (!isNonNegativeInt(overlay.coverage[field])) {
        push('INVALID_OVERLAY_COVERAGE_FIELD', `coverage.${field} must be a non-negative integer`, `overlay.coverage.${field}`)
      }
    }
    for (const field of ['crossScopeEventIdConflicts', 'visitEventCount']) {
      if (overlay.coverage[field] !== undefined && !isNonNegativeInt(overlay.coverage[field])) {
        push('INVALID_OVERLAY_COVERAGE_FIELD', `coverage.${field} must be a non-negative integer when present`, `overlay.coverage.${field}`)
      }
    }
  }
  if (overlay.visits !== undefined) {
    if (!Array.isArray(overlay.visits)) {
      push('INVALID_VISITS', 'visits must be an array when present', 'overlay.visits')
    } else {
      for (const [idx, v] of overlay.visits.entries()) {
        if (
          !isPlainObject(v) ||
          typeof v.scopeVisitKey !== 'string' ||
          typeof v.workflowId !== 'string' ||
          typeof v.occurredAt !== 'string'
        ) {
          push('INVALID_VISIT_ENTRY', 'Visit entry missing required string fields', `overlay.visits[${idx}]`)
        }
      }
    }
  }
  if (!Array.isArray(overlay.runs)) {
    push('INVALID_RUNS', 'runs must be an array', 'overlay.runs')
  } else {
    for (const [idx, r] of overlay.runs.entries()) {
      if (
        !isPlainObject(r) ||
        typeof r.scopeRunKey !== 'string' ||
        typeof r.workflowId !== 'string' ||
        !isNonNegativeInt(r.eventCount) ||
        typeof r.durationSpanMs !== 'number' ||
        r.durationSpanMs < 0
      ) {
        push('INVALID_RUN_ENTRY', 'Run entry missing required valid fields', `overlay.runs[${idx}]`)
      } else if (r.incomplete !== undefined && typeof r.incomplete !== 'boolean') {
        push('INVALID_RUN_ENTRY', 'Run entry incomplete must be a boolean when present', `overlay.runs[${idx}].incomplete`)
      }
    }
  }
  if (!Array.isArray(overlay.bindings)) {
    push('INVALID_BINDINGS', 'bindings must be an array', 'overlay.bindings')
  } else {
    for (const [idx, b] of overlay.bindings.entries()) {
      if (!isPlainObject(b)) {
        push('INVALID_BINDING_ENTRY', 'Binding entry must be an object', `overlay.bindings[${idx}]`)
        continue
      }
      if (
        typeof b.scopeRunKey !== 'string' ||
        typeof b.eventIdHash !== 'string' ||
        typeof b.isOrphan !== 'boolean' ||
        typeof b.outcomeStatus !== 'string' ||
        !Array.isArray(b.candidateNodeIds) ||
        !b.candidateNodeIds.every(item => typeof item === 'string') ||
        (b.targetNodeId !== null && typeof b.targetNodeId !== 'string')
      ) {
        push('INVALID_BINDING_ENTRY', 'Binding entry missing required valid fields', `overlay.bindings[${idx}]`)
      }
      for (const optStrOrNull of ['spanId', 'parentSpanId', 'transport']) {
        if (b[optStrOrNull] !== undefined && b[optStrOrNull] !== null && typeof b[optStrOrNull] !== 'string') {
          push('INVALID_BINDING_ENTRY', `Binding field "${optStrOrNull}" must be a string or null`, `overlay.bindings[${idx}].${optStrOrNull}`)
        }
      }
      if (b.durationMs !== undefined && b.durationMs !== null && (typeof b.durationMs !== 'number' || b.durationMs < 0)) {
        push('INVALID_BINDING_ENTRY', 'Binding field "durationMs" must be a non-negative number or null', `overlay.bindings[${idx}].durationMs`)
      }
      if (!VALID_BINDING_STATUSES.has(b.bindingStatus)) {
        push('INVALID_BINDING_STATUS', `Invalid bindingStatus: ${String(b.bindingStatus)}`, `overlay.bindings[${idx}]`)
      }
      if (
        typeof b.offsetStartMs !== 'number' ||
        b.offsetStartMs < 0 ||
        typeof b.offsetEndMs !== 'number' ||
        b.offsetEndMs < 0 ||
        b.offsetEndMs < b.offsetStartMs
      ) {
        push('INVALID_BINDING_INTERVAL', 'offsetStartMs and offsetEndMs must be >= 0 with offsetEndMs >= offsetStartMs', `overlay.bindings[${idx}]`)
      }
    }
  }

  const serialized = JSON.stringify(overlay)
  const sensitiveHits = scanTextForSensitivePatterns(serialized, options.extraSentinels ?? [])
  for (const hit of sensitiveHits) {
    push('SENSITIVE_CONTENT_DETECTED', `Detected sensitive pattern: ${hit.code}`, 'overlay')
  }

  return { ok: errors.length === 0, errors }
}
