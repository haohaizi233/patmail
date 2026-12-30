import { scanTextForSensitivePatterns } from './ocean-privacy.mjs'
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

  if (!snapshot || typeof snapshot !== 'object') {
    push('INVALID_SNAPSHOT', 'Snapshot must be an object')
    return { ok: false, errors }
  }

  const { manifest, graph, evidence, diagnostics } = snapshot
  if (!manifest || typeof manifest !== 'object') {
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
  for (const field of ['generatorVersion', 'sourceCommit', 'catalogDigest', 'counts', 'coverage']) {
    if (manifest[field] === undefined || manifest[field] === null) {
      push('MISSING_MANIFEST_FIELD', `Manifest missing required field: ${field}`, `manifest.${field}`)
    }
  }
  if (manifest.counts && typeof manifest.counts === 'object') {
    const actualCounts = {
      nodes: graph?.nodes?.length ?? 0,
      edges: graph?.edges?.length ?? 0,
      evidence: evidence?.length ?? 0,
      diagnostics: diagnostics?.length ?? 0,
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
  for (const node of graph?.nodes ?? []) {
    if (!node?.id || typeof node.id !== 'string') {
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
    if (!Array.isArray(node.evidenceIds) || node.evidenceIds.length === 0) {
      push('MISSING_EVIDENCE_IDS', 'Node must reference at least one evidence entry', node.id)
    }
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_RAW_KEYS.has(key)) {
        push('FORBIDDEN_RAW_ATTRIBUTE', `Forbidden raw field "${key}" on node`, node.id)
      }
    }
    nodeIds.add(node.id)
    nodeKinds.set(node.id, node.kind)
  }

  const evidenceIds = new Set()
  for (const ev of evidence ?? []) {
    if (!ev?.id || typeof ev.id !== 'string') {
      push('INVALID_EVIDENCE_ID', 'Evidence missing string id', 'evidence')
      continue
    }
    if (evidenceIds.has(ev.id)) {
      push('DUPLICATE_EVIDENCE_ID', `Duplicate evidence id: ${ev.id}`, ev.id)
    }
    if (typeof ev.lineStart !== 'number' || ev.lineStart < 1) {
      push('INVALID_EVIDENCE_LINE', 'Evidence lineStart must be >= 1', ev.id)
    }
    if (typeof ev.lineEnd !== 'number' || ev.lineEnd < ev.lineStart) {
      push('INVALID_EVIDENCE_LINE', 'Evidence lineEnd must be >= lineStart', ev.id)
    }
    if (!isSafeRepoRelativePath(ev.repoRelativePath)) {
      push('INVALID_EVIDENCE_PATH', `Unsafe or non-relative evidence path: ${String(ev.repoRelativePath)}`, ev.id)
    }
    evidenceIds.add(ev.id)
  }

  for (const node of graph?.nodes ?? []) {
    for (const evId of node.evidenceIds ?? []) {
      if (!evidenceIds.has(evId)) {
        push('DANGLING_EVIDENCE_REF', `Node references missing evidence ${evId}`, node.id)
      }
    }
  }

  const edgeIds = new Set()
  for (const edge of graph?.edges ?? []) {
    if (!edge?.id || typeof edge.id !== 'string') {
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
    if (!Array.isArray(edge.evidenceIds) || edge.evidenceIds.length === 0) {
      push('MISSING_EVIDENCE_IDS', 'Edge must reference at least one evidence entry', edge.id)
    }
    for (const key of Object.keys(edge)) {
      if (FORBIDDEN_RAW_KEYS.has(key)) {
        push('FORBIDDEN_RAW_ATTRIBUTE', `Forbidden raw field "${key}" on edge`, edge.id)
      }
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

  if (!overlay || typeof overlay !== 'object') {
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
  if (typeof overlay.staticGraphDigest !== 'string' || !/^[a-f0-9]{64}$/.test(overlay.staticGraphDigest)) {
    push('INVALID_STATIC_DIGEST', 'staticGraphDigest must be a 64-char hex sha256 digest', 'overlay.staticGraphDigest')
  }
  if (!overlay.timeRange || typeof overlay.timeRange !== 'object' || !('from' in overlay.timeRange) || !('to' in overlay.timeRange)) {
    push('INVALID_TIME_RANGE', 'timeRange must have from and to fields', 'overlay.timeRange')
  }
  if (typeof overlay.sampled !== 'boolean' || typeof overlay.truncated !== 'boolean') {
    push('INVALID_SAMPLING_FLAGS', 'sampled and truncated must be booleans', 'overlay')
  }
  if (!Array.isArray(overlay.runs)) {
    push('INVALID_RUNS', 'runs must be an array', 'overlay.runs')
  }
  if (!Array.isArray(overlay.bindings)) {
    push('INVALID_BINDINGS', 'bindings must be an array', 'overlay.bindings')
  } else {
    for (const [idx, b] of overlay.bindings.entries()) {
      if (!VALID_BINDING_STATUSES.has(b?.bindingStatus)) {
        push('INVALID_BINDING_STATUS', `Invalid bindingStatus: ${String(b?.bindingStatus)}`, `overlay.bindings[${idx}]`)
      }
      if (typeof b?.offsetStartMs !== 'number' || typeof b?.offsetEndMs !== 'number' || b.offsetEndMs < b.offsetStartMs) {
        push('INVALID_BINDING_INTERVAL', 'offsetEndMs must be >= offsetStartMs', `overlay.bindings[${idx}]`)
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
