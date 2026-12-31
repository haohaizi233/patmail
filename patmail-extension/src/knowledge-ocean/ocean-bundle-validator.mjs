// Browser-safe v2 Knowledge Ocean bundle validator (Layers 1 shape, 2 reference, 4 semantics)
// plus shared canonical digest payload builders and async WebCrypto digest verification.
// Zero Node built-ins, DOM, Vue, Three.js, or Chrome APIs.

import {
  RESOLUTION_RANK,
  canonicalJson,
  isCredibleResolution,
  isStrictFiniteNumber,
  sha256HexBrowser,
  weakestResolution,
} from './ocean-canonical.mjs'
import { LAYOUT_ALGORITHM_VERSION, LAYOUT_SCHEMA_VERSION } from './ocean-domain-view.mjs'

export const MAX_VISIBLE_NODES = 25_000
export const MAX_LINKS = 50_000
export const MAX_STRING_LENGTH = 2_048

const HEX64_RE = /^[a-f0-9]{64}$/
const CONTENT_ID_RE = /^v2-[a-f0-9]{24}$/
const GEN_DIR_RE = /^gens\/(v2-[a-f0-9]{24})$/
const VALID_VIEWS = new Set(['business', 'engineering'])
const ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\/Users\/|\/home\/|\/var\/|\\\\)/

export function validateGenerationPointer(pointer, expectedView) {
  const errors = []
  const push = (code, layer, path, reason) => {
    errors.push({ code, layer, path, message: reason, reason, safeLocation: path })
  }
  if (!isPlainObject(pointer)) {
    push('INVALID_GENERATION_POINTER', 'shape', 'current.json', 'Generation pointer must be a plain object')
    return { ok: false, errors }
  }
  if (pointer.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    push(
      'INVALID_GENERATION_POINTER',
      'shape',
      'current.json.schemaVersion',
      `Expected schemaVersion ${LAYOUT_SCHEMA_VERSION}, got ${String(pointer.schemaVersion)}`,
    )
  }
  if (typeof pointer.contentId !== 'string' || !CONTENT_ID_RE.test(pointer.contentId)) {
    push('INVALID_GENERATION_POINTER', 'shape', 'current.json.contentId', 'Invalid contentId format')
  }
  if (typeof pointer.generationDir !== 'string' || !GEN_DIR_RE.test(pointer.generationDir)) {
    push('INVALID_GENERATION_POINTER', 'shape', 'current.json.generationDir', 'Invalid generationDir format')
  } else if (typeof pointer.contentId === 'string' && pointer.generationDir !== `gens/${pointer.contentId}`) {
    push('INVALID_GENERATION_POINTER', 'reference', 'current.json.generationDir', 'generationDir does not match contentId')
  }
  if (typeof pointer.view !== 'string' || !VALID_VIEWS.has(pointer.view)) {
    push('INVALID_GENERATION_POINTER', 'shape', 'current.json.view', `Invalid pointer view: ${String(pointer.view)}`)
  } else if (expectedView !== undefined && expectedView !== null && pointer.view !== expectedView) {
    push(
      'VIEW_MISMATCH',
      'semantics',
      'current.json.view',
      `Pointer view (${pointer.view}) does not match requested view (${String(expectedView)})`,
    )
  }
  for (const field of ['layoutDigest', 'projectionDigest', 'geometryDigest']) {
    if (typeof pointer[field] !== 'string' || !HEX64_RE.test(pointer[field])) {
      push('INVALID_GENERATION_POINTER', 'shape', `current.json.${field}`, `Missing or invalid ${field}`)
    }
  }
  if (
    typeof pointer.contentId === 'string' &&
    typeof pointer.layoutDigest === 'string' &&
    HEX64_RE.test(pointer.layoutDigest) &&
    pointer.contentId !== `v2-${pointer.layoutDigest.slice(0, 24)}`
  ) {
    push(
      'POINTER_DIGEST_MISMATCH',
      'digest',
      'current.json.contentId',
      'Pointer contentId does not match layoutDigest prefix',
    )
  }
  return { ok: errors.length === 0, errors }
}

export function validatePointerBundleConsistency({ pointer, bundle, expectedView, generationDirName }) {
  const ptrCheck = validateGenerationPointer(pointer, expectedView)
  const errors = [...ptrCheck.errors]
  const push = (code, layer, path, reason) => {
    errors.push({ code, layer, path, message: reason, reason, safeLocation: path })
  }
  if (!isPlainObject(bundle) || !isPlainObject(bundle.manifest) || !isPlainObject(bundle.projection) || !isPlainObject(bundle.layout)) {
    push('INVALID_BUNDLE', 'shape', 'bundle', 'Bundle missing manifest/projection/layout')
    return { ok: false, errors }
  }
  if (!ptrCheck.ok) {
    return { ok: false, errors }
  }
  if (generationDirName !== undefined && generationDirName !== null && generationDirName !== pointer.contentId) {
    push(
      'GENERATION_DIR_MISMATCH',
      'reference',
      'generationDir',
      `Generation directory (${generationDirName}) does not match pointer contentId (${pointer.contentId})`,
    )
  }
  const { manifest, projection } = bundle
  if (manifest.view !== pointer.view) {
    push(
      'VIEW_MISMATCH',
      'semantics',
      'manifest.view',
      `Bundle manifest.view (${String(manifest.view)}) does not match pointer.view (${pointer.view})`,
    )
  }
  if (projection.config?.view !== pointer.view) {
    push(
      'VIEW_MISMATCH',
      'semantics',
      'projection.config.view',
      `Bundle projection.config.view (${String(projection.config?.view)}) does not match pointer.view (${pointer.view})`,
    )
  }
  if (expectedView !== undefined && expectedView !== null && manifest.view !== expectedView) {
    push(
      'VIEW_MISMATCH',
      'semantics',
      'manifest.view',
      `Bundle manifest.view (${String(manifest.view)}) does not match requested view (${String(expectedView)})`,
    )
  }
  if (manifest.contentId !== pointer.contentId) {
    push(
      'CONTENT_ID_MISMATCH',
      'digest',
      'manifest.contentId',
      `Bundle contentId (${String(manifest.contentId)}) does not match pointer.contentId (${pointer.contentId})`,
    )
  }
  if (manifest.layoutDigest !== pointer.layoutDigest) {
    push('POINTER_DIGEST_MISMATCH', 'digest', 'manifest.layoutDigest', 'manifest.layoutDigest does not match pointer.layoutDigest')
  }
  if (manifest.projectionDigest !== pointer.projectionDigest) {
    push('POINTER_DIGEST_MISMATCH', 'digest', 'manifest.projectionDigest', 'manifest.projectionDigest does not match pointer.projectionDigest')
  }
  if (projection.projectionDigest !== pointer.projectionDigest) {
    push('POINTER_DIGEST_MISMATCH', 'digest', 'projection.projectionDigest', 'projection.projectionDigest does not match pointer.projectionDigest')
  }
  if (manifest.geometryDigest !== pointer.geometryDigest) {
    push('POINTER_DIGEST_MISMATCH', 'digest', 'manifest.geometryDigest', 'manifest.geometryDigest does not match pointer.geometryDigest')
  }
  return { ok: errors.length === 0, errors }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isSafeBoundedString(v, maxLen = MAX_STRING_LENGTH) {
  return typeof v === 'string' && v.length <= maxLen
}

function isSafeNonEmptyString(v, maxLen = MAX_STRING_LENGTH) {
  return typeof v === 'string' && v.length > 0 && v.length <= maxLen
}

function isSafeRelativePath(p) {
  if (!isSafeNonEmptyString(p, 512)) return false
  if (ABS_PATH_RE.test(p)) return false
  const parts = p.replaceAll('\\', '/').split('/')
  return !parts.includes('..')
}

export function computeConfigDigestPayload(view, seed, config) {
  return {
    view,
    seed,
    depth: config?.depth,
    visitLimit: config?.visitLimit,
    maxAlternatives: config?.maxAlternatives,
    includeTypeOnly: Boolean(config?.includeTypeOnly),
    maxHighlightLinks: config?.maxHighlightLinks,
  }
}

export function computeProjectionDigestPayload(projection) {
  return {
    schemaVersion: projection.schemaVersion,
    algorithmVersion: projection.algorithmVersion,
    sourceCommit: projection.sourceCommit ?? '',
    sourceDigest: projection.sourceDigest ?? '',
    config: projection.config,
    categories: projection.categories ?? [],
    visibleNodes: (projection.visibleNodes ?? []).map(n => ({
      id: n.id,
      kind: n.kind,
      label: n.label,
      categoryId: n.categoryId,
      ...(n.unit !== undefined ? { unit: n.unit } : {}),
      ...(n.metricId !== undefined ? { metricId: n.metricId } : {}),
      ...(n.layer !== undefined ? { layer: n.layer } : {}),
    })),
    displayLinks: projection.displayLinks ?? [],
    unverifiedLinks: projection.unverifiedLinks ?? [],
    membershipLinks: projection.membershipLinks ?? [],
    unboundCapabilities: projection.unboundCapabilities ?? [],
    legacyMigrations: projection.legacyMigrations ?? [],
    workflowSummaries: projection.workflowSummaries ?? [],
    assetIndex: projection.assetIndex ?? {},
    outOfBudgetPaths: projection.outOfBudgetPaths ?? {},
    budgetStatus: projection.budgetStatus ?? {},
    proofStore: projection.proofStore ?? {},
    evidenceRefs: projection.evidenceRefs ?? {},
    diagnostics: projection.diagnostics ?? [],
    stats: projection.stats ?? {},
  }
}

export function computeGeometryDigestPayload(manifest, layout) {
  return {
    schemaVersion: manifest.schemaVersion,
    algorithmVersion: manifest.algorithmVersion,
    view: manifest.view,
    seed: manifest.seed,
    coordinateFrame: manifest.coordinateFrame,
    clusters: layout.clusters ?? [],
    anchors: layout.anchors ?? [],
    placements: layout.placements ?? [],
  }
}

export function computeLayoutDigestPayload(manifest, layout) {
  const { layoutDigest: _ld, contentId: _cid, ...manifestCore } = manifest
  return {
    manifestCore,
    cameraPilot: layout.cameraPilot,
    clusters: layout.clusters ?? [],
    anchors: layout.anchors ?? [],
    placements: layout.placements ?? [],
    qualityMetrics: layout.qualityMetrics,
  }
}

export function validateBundleStructure(bundle, options = {}) {
  const errors = []
  const maxNodes = options.maxNodes ?? MAX_VISIBLE_NODES
  const maxLinks = options.maxLinks ?? MAX_LINKS
  const push = (code, layer, path, reason) => {
    errors.push({ code, layer, path, message: reason, reason, safeLocation: path })
  }

  if (!isPlainObject(bundle)) {
    push('INVALID_BUNDLE', 'shape', 'bundle', 'Bundle must be a plain object')
    return { ok: false, errors }
  }

  const { manifest, projection, layout } = bundle
  if (!isPlainObject(manifest)) {
    push('MISSING_MANIFEST', 'shape', 'manifest', 'Bundle missing manifest object')
    return { ok: false, errors }
  }
  if (!isPlainObject(projection)) {
    push('MISSING_PROJECTION', 'shape', 'projection', 'Bundle missing projection object')
    return { ok: false, errors }
  }
  if (!isPlainObject(layout)) {
    push('MISSING_LAYOUT', 'shape', 'layout', 'Bundle missing layout object')
    return { ok: false, errors }
  }

  // Schema version & legacy rejection
  if (manifest.schemaVersion === 1 || projection.schemaVersion === 1 || layout.schemaVersion === 1) {
    push(
      'LEGACY_SCHEMA_VERSION_UNSUPPORTED',
      'shape',
      'manifest.schemaVersion',
      'Legacy Phase 14.1 schemaVersion 1 is not supported by Phase 14.2 v2 validator; migrate or rebuild bundle',
    )
    return { ok: false, errors }
  }
  if (manifest.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    push('SCHEMA_VERSION_MISMATCH', 'shape', 'manifest.schemaVersion', `Expected schemaVersion ${LAYOUT_SCHEMA_VERSION}, got ${String(manifest.schemaVersion)}`)
  }
  if (projection.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    push('SCHEMA_VERSION_MISMATCH', 'shape', 'projection.schemaVersion', `Expected schemaVersion ${LAYOUT_SCHEMA_VERSION}, got ${String(projection.schemaVersion)}`)
  }
  if (layout.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    push('SCHEMA_VERSION_MISMATCH', 'shape', 'layout.schemaVersion', `Expected schemaVersion ${LAYOUT_SCHEMA_VERSION}, got ${String(layout.schemaVersion)}`)
  }
  if (manifest.algorithmVersion !== LAYOUT_ALGORITHM_VERSION) {
    push('ALGORITHM_VERSION_UNSUPPORTED', 'shape', 'manifest.algorithmVersion', `Unsupported algorithmVersion ${String(manifest.algorithmVersion)}`)
  }

  // Required manifest fields
  for (const field of ['sourceCommit', 'view', 'seed', 'mode', 'requestedMode']) {
    if (!isSafeNonEmptyString(manifest[field], 256)) {
      push('MISSING_MANIFEST_FIELD', 'shape', `manifest.${field}`, `manifest.${field} must be a non-empty string`)
    }
  }
  for (const digestField of ['projectionDigest', 'configDigest', 'geometryDigest', 'layoutDigest']) {
    if (typeof manifest[digestField] !== 'string' || !HEX64_RE.test(manifest[digestField])) {
      push('INVALID_DIGEST_FORMAT', 'shape', `manifest.${digestField}`, `manifest.${digestField} must be a 64-char hex sha256`)
    }
  }
  if (manifest.view !== 'business' && manifest.view !== 'engineering') {
    push('INVALID_VIEW', 'shape', 'manifest.view', `Invalid view: ${String(manifest.view)}`)
  }
  if (!isPlainObject(manifest.counts)) {
    push('MISSING_MANIFEST_COUNTS', 'shape', 'manifest.counts', 'manifest.counts is required')
  }
  if (!isPlainObject(manifest.coordinateFrame)) {
    push('MISSING_COORDINATE_FRAME', 'shape', 'manifest.coordinateFrame', 'manifest.coordinateFrame is required')
  } else if (!isStrictFiniteNumber(manifest.coordinateFrame.oceanSurfaceY)) {
    push('INVALID_COORDINATE', 'shape', 'manifest.coordinateFrame.oceanSurfaceY', 'oceanSurfaceY must be finite and not -0')
  }

  // Required projection fields (missing key !== [])
  for (const arrField of [
    'categories',
    'visibleNodes',
    'displayLinks',
    'unverifiedLinks',
    'membershipLinks',
    'unboundCapabilities',
    'workflowSummaries',
    'diagnostics',
  ]) {
    if (!Array.isArray(projection[arrField])) {
      push('MISSING_PROJECTION_ARRAY', 'shape', `projection.${arrField}`, `projection.${arrField} must be an array`)
    }
  }
  for (const objField of ['config', 'assetIndex', 'outOfBudgetPaths', 'budgetStatus', 'proofStore', 'evidenceRefs', 'stats']) {
    if (!isPlainObject(projection[objField])) {
      push('MISSING_PROJECTION_OBJECT', 'shape', `projection.${objField}`, `projection.${objField} must be an object`)
    }
  }
  if (errors.length > 0 && (!Array.isArray(projection.visibleNodes) || !Array.isArray(projection.displayLinks))) {
    return { ok: false, errors }
  }

  if (projection.visibleNodes.length > maxNodes) {
    push('NODE_LIMIT_EXCEEDED', 'shape', 'projection.visibleNodes', `visibleNodes (${projection.visibleNodes.length}) exceeds limit ${maxNodes}`)
  }
  if (projection.displayLinks.length > maxLinks) {
    push('LINK_LIMIT_EXCEEDED', 'shape', 'projection.displayLinks', `displayLinks (${projection.displayLinks.length}) exceeds limit ${maxLinks}`)
  }

  // Projection config bounds
  if (isPlainObject(projection.config)) {
    const c = projection.config
    if (!Number.isInteger(c.depth) || c.depth < 1 || c.depth > 64) {
      push('INVALID_CONFIG_DEPTH', 'shape', 'projection.config.depth', `depth out of bounds: ${String(c.depth)}`)
    }
    if (!Number.isInteger(c.visitLimit) || c.visitLimit < 1 || c.visitLimit > 100_000) {
      push('INVALID_CONFIG_LIMIT', 'shape', 'projection.config.visitLimit', `visitLimit out of bounds: ${String(c.visitLimit)}`)
    }
    if (!Number.isInteger(c.maxAlternatives) || c.maxAlternatives < 1 || c.maxAlternatives > 50) {
      push('INVALID_CONFIG_ALTERNATIVES', 'shape', 'projection.config.maxAlternatives', `maxAlternatives out of bounds: ${String(c.maxAlternatives)}`)
    }
    if (!Number.isInteger(c.maxHighlightLinks) || c.maxHighlightLinks < 1 || c.maxHighlightLinks > 1_000) {
      push('INVALID_CONFIG_HIGHLIGHT', 'shape', 'projection.config.maxHighlightLinks', `maxHighlightLinks out of bounds: ${String(c.maxHighlightLinks)}`)
    }
  }

  if (manifest.projectionDigest !== projection.projectionDigest) {
    push('PROJECTION_DIGEST_MISMATCH', 'digest', 'manifest.projectionDigest', 'manifest.projectionDigest !== projection.projectionDigest')
  }

  // Layer 2: visibleNodes & unique IDs
  const visibleNodeMap = new Map()
  const visibleWorkflowIds = new Set()
  for (const n of projection.visibleNodes) {
    if (!isPlainObject(n) || !isSafeNonEmptyString(n.id, 512)) {
      push('INVALID_NODE', 'shape', 'projection.visibleNodes', 'Visible node missing valid id')
      continue
    }
    if (!isSafeNonEmptyString(n.kind, 64) || !isSafeBoundedString(n.label, 512) || !isSafeBoundedString(n.categoryId, 128)) {
      push('INVALID_NODE_FIELD', 'shape', n.id, `Visible node ${n.id} has invalid kind/label/categoryId`)
    }
    if (visibleNodeMap.has(n.id)) {
      push('DUPLICATE_VISIBLE_NODE', 'shape', n.id, `Duplicate visible node id: ${n.id}`)
    }
    visibleNodeMap.set(n.id, n)
    if (n.kind === 'workflow') visibleWorkflowIds.add(n.id)
  }

  // EvidenceRefs path sanitization
  const evRefs = isPlainObject(projection.evidenceRefs) ? projection.evidenceRefs : {}
  for (const [evKey, ev] of Object.entries(evRefs)) {
    if (!isPlainObject(ev) || ev.id !== evKey) {
      push('INVALID_EVIDENCE_REF', 'reference', `evidenceRefs.${evKey}`, `Invalid evidenceRef entry ${evKey}`)
      continue
    }
    if (!isSafeRelativePath(ev.repoRelativePath)) {
      push('UNSAFE_EVIDENCE_PATH', 'semantics', `evidenceRefs.${evKey}`, `Unsafe evidence path: ${String(ev.repoRelativePath)}`)
    }
    if (!Number.isInteger(ev.lineStart) || ev.lineStart < 1 || !Number.isInteger(ev.lineEnd) || ev.lineEnd < ev.lineStart) {
      push('INVALID_EVIDENCE_LINES', 'shape', `evidenceRefs.${evKey}`, `Invalid evidence line range for ${evKey}`)
    }
  }

  // ProofStore validation
  const proofStore = isPlainObject(projection.proofStore) ? projection.proofStore : {}
  for (const [proofKey, proof] of Object.entries(proofStore)) {
    if (!isPlainObject(proof) || proof.id !== proofKey) {
      push('INVALID_PROOF_STORE_ENTRY', 'reference', `proofStore.${proofKey}`, `Invalid proofStore entry ${proofKey}`)
      continue
    }
    if (!Object.hasOwn(RESOLUTION_RANK, proof.resolution)) {
      push('INVALID_PROOF_GRADE', 'shape', `proofStore.${proofKey}`, `Invalid proof grade ${String(proof.resolution)}`)
    }
    if (!Array.isArray(proof.sourceEdgeIds) || proof.sourceEdgeIds.length === 0) {
      push('EMPTY_PROOF_EDGES', 'shape', `proofStore.${proofKey}`, `Proof ${proofKey} missing sourceEdgeIds`)
    }
    if (!Array.isArray(proof.evidenceIds)) {
      push('INVALID_PROOF_EVIDENCE', 'shape', `proofStore.${proofKey}`, `Proof ${proofKey} missing evidenceIds array`)
    } else {
      for (const eid of proof.evidenceIds) {
        if (!Object.hasOwn(evRefs, eid)) {
          push('DANGLING_PROOF_EVIDENCE', 'reference', `proofStore.${proofKey}`, `Missing evidenceRef ${eid}`)
        }
      }
    }
  }

  // DisplayLinks validation (including ownerIndex 1:1 with workflowIds & proofStore refs)
  const linkIds = new Set()
  for (const link of projection.displayLinks) {
    if (!isPlainObject(link) || !isSafeNonEmptyString(link.id, 1024)) {
      push('INVALID_DISPLAY_LINK', 'shape', 'projection.displayLinks', 'Display link missing valid id')
      continue
    }
    if (linkIds.has(link.id)) {
      push('DUPLICATE_DISPLAY_LINK', 'shape', link.id, `Duplicate display link id: ${link.id}`)
    }
    linkIds.add(link.id)
    if (!visibleNodeMap.has(link.source) || !visibleNodeMap.has(link.target)) {
      push('DANGLING_DISPLAY_LINK', 'reference', link.id, `Display link ${link.id} references missing visible node`)
    }
    if (!Object.hasOwn(RESOLUTION_RANK, link.resolution)) {
      push('INVALID_LINK_GRADE', 'shape', link.id, `Invalid link resolution: ${String(link.resolution)}`)
    }
    if (!isCredibleResolution(link.resolution)) {
      push('UNVERIFIED_IN_DISPLAY_LINKS', 'semantics', link.id, `Non-credible link grade ${link.resolution} in displayLinks`)
    }
    if (!Array.isArray(link.workflowIds)) {
      push('MISSING_LINK_WORKFLOW_IDS', 'shape', link.id, `Display link ${link.id} missing workflowIds array`)
      continue
    }
    const wfSet = new Set(link.workflowIds)
    if (wfSet.size !== link.workflowIds.length) {
      push('DUPLICATE_LINK_OWNER', 'shape', link.id, `Duplicate workflowId in link ${link.id}`)
    }
    if (!isPlainObject(link.ownerIndex)) {
      push('MISSING_OWNER_INDEX', 'shape', link.id, `Display link ${link.id} missing ownerIndex`)
      continue
    }
    const ownerKeys = Object.keys(link.ownerIndex)
    if (ownerKeys.length !== wfSet.size || ownerKeys.some(k => !wfSet.has(k))) {
      push('OWNER_INDEX_KEY_MISMATCH', 'reference', link.id, `ownerIndex keys do not match workflowIds for ${link.id}`)
    }
    const ownerGrades = []
    for (const wfId of wfSet) {
      const entry = link.ownerIndex[wfId]
      if (!isPlainObject(entry)) {
        push('INVALID_OWNER_ENTRY', 'shape', `${link.id}:${wfId}`, `Invalid ownerIndex entry for ${wfId}`)
        continue
      }
      if (!Object.hasOwn(RESOLUTION_RANK, entry.grade)) {
        push('INVALID_OWNER_GRADE', 'shape', `${link.id}:${wfId}`, `Invalid owner grade for ${wfId}`)
      } else {
        ownerGrades.push(entry.grade)
      }
      if (!isCredibleResolution(entry.grade)) {
        push('UNVERIFIED_OWNER_IN_DISPLAY_LINK', 'semantics', `${link.id}:${wfId}`, `Non-credible owner grade ${entry.grade}`)
      }
      if (!isSafeNonEmptyString(entry.proofRef, 256) || !Object.hasOwn(proofStore, entry.proofRef)) {
        push('DANGLING_OWNER_PROOF_REF', 'reference', `${link.id}:${wfId}`, `Missing proofRef ${String(entry.proofRef)} in proofStore`)
      } else {
        const p = proofStore[entry.proofRef]
        if (entry.segmentGrade && p.resolution !== entry.segmentGrade) {
          push('OWNER_SEGMENT_GRADE_MISMATCH', 'semantics', `${link.id}:${wfId}`, `Owner segmentGrade ${entry.segmentGrade} !== proof ${p.resolution}`)
        }
      }
    }
    if (ownerGrades.length > 0 && link.resolution !== weakestResolution(ownerGrades)) {
      push('LINK_GRADE_MISMATCH', 'semantics', link.id, `Link ${link.id} resolution (${link.resolution}) !== weakest owner grade (${weakestResolution(ownerGrades)})`)
    }
    if (!Array.isArray(link.proofs) || link.proofs.length === 0) {
      push('MISSING_LINK_PROOF', 'shape', link.id, `Display link ${link.id} must have at least one proof`)
    } else {
      for (const proof of link.proofs) {
        if (!Object.hasOwn(RESOLUTION_RANK, proof.resolution)) {
          push('INVALID_PROOF_GRADE', 'shape', link.id, `Invalid proof resolution: ${String(proof.resolution)}`)
        }
        if (link.source.startsWith('workflow:') && proof.workflowId && proof.workflowId !== link.source) {
          push('PROOF_OWNER_MISMATCH', 'semantics', link.id, `Proof workflowId ${proof.workflowId} !== source ${link.source}`)
        }
        if (proof.workflowId && !wfSet.has(proof.workflowId)) {
          push('PROOF_OWNER_NOT_IN_LINK', 'reference', link.id, `Proof workflowId ${proof.workflowId} missing from workflowIds`)
        }
        if (!Array.isArray(proof.evidenceIds) || proof.evidenceIds.length === 0) {
          push('MISSING_PROOF_EVIDENCE', 'shape', link.id, `Proof for ${link.id} missing evidenceIds`)
        } else {
          for (const eid of proof.evidenceIds) {
            if (!Object.hasOwn(evRefs, eid)) {
              push('DANGLING_PROOF_EVIDENCE', 'reference', link.id, `Missing evidenceRef ${eid}`)
            }
          }
        }
      }
    }
    if (link.relation === 'measurement') {
      const targetNode = visibleNodeMap.get(link.target)
      if (!link.source.startsWith('workflow:') || targetNode?.kind !== 'metric') {
        push('INVALID_MEASUREMENT_EDGE', 'semantics', link.id, `Measurement link must connect workflow -> metric`)
      }
    }
  }

  // OutOfBudgetPaths validation (credible only in v2)
  if (isPlainObject(projection.outOfBudgetPaths)) {
    for (const [key, oob] of Object.entries(projection.outOfBudgetPaths)) {
      if (!isPlainObject(oob) || !isSafeNonEmptyString(oob.workflowId) || !isSafeNonEmptyString(oob.targetAssetId)) {
        push('INVALID_OOB_PATH', 'shape', `outOfBudgetPaths.${key}`, `Invalid outOfBudgetPaths entry ${key}`)
        continue
      }
      if (!isCredibleResolution(oob.resolution)) {
        push('UNVERIFIED_OOB_PATH', 'semantics', `outOfBudgetPaths.${key}`, `Non-credible resolution ${String(oob.resolution)} in outOfBudgetPaths`)
      }
      if (!Array.isArray(oob.sourceEdgeIds) || oob.sourceEdgeIds.length === 0) {
        push('EMPTY_OOB_EDGES', 'shape', `outOfBudgetPaths.${key}`, `outOfBudgetPaths.${key} missing sourceEdgeIds`)
      }
    }
  }

  // Layout validation
  for (const arrField of ['clusters', 'anchors', 'placements']) {
    if (!Array.isArray(layout[arrField])) {
      push('MISSING_LAYOUT_ARRAY', 'shape', `layout.${arrField}`, `layout.${arrField} must be an array`)
    }
  }
  if (!isPlainObject(layout.cameraPilot)) {
    push('MISSING_CAMERA_PILOT', 'shape', 'layout.cameraPilot', 'layout.cameraPilot is required')
  }
  if (!isPlainObject(layout.qualityMetrics)) {
    push('MISSING_QUALITY_METRICS', 'shape', 'layout.qualityMetrics', 'layout.qualityMetrics is required')
  }
  if (!Array.isArray(layout.placements) || !Array.isArray(layout.anchors) || !Array.isArray(layout.clusters)) {
    return { ok: false, errors }
  }

  const clusterIds = new Set()
  for (const c of layout.clusters) {
    if (!isPlainObject(c) || !isSafeNonEmptyString(c.id, 256)) {
      push('INVALID_CLUSTER', 'shape', 'layout.clusters', 'Cluster missing valid id')
      continue
    }
    if (clusterIds.has(c.id)) push('DUPLICATE_CLUSTER', 'shape', c.id, `Duplicate cluster id: ${c.id}`)
    clusterIds.add(c.id)
    if (!Array.isArray(c.center) || c.center.length !== 3 || !c.center.every(isStrictFiniteNumber)) {
      push('INVALID_CLUSTER_CENTER', 'shape', c.id, 'Cluster center must be 3 finite non-(-0) numbers')
    }
  }

  const placementIds = new Set()
  for (const p of layout.placements) {
    if (!isPlainObject(p) || !isSafeNonEmptyString(p.nodeId, 512)) {
      push('INVALID_PLACEMENT', 'shape', 'layout.placements', 'Placement missing valid nodeId')
      continue
    }
    if (placementIds.has(p.nodeId)) push('DUPLICATE_PLACEMENT', 'shape', p.nodeId, `Duplicate placement nodeId: ${p.nodeId}`)
    placementIds.add(p.nodeId)
    if (!Array.isArray(p.position) || p.position.length !== 3 || !p.position.every(isStrictFiniteNumber)) {
      push('INVALID_COORDINATE', 'shape', p.nodeId, 'Placement position must be 3 finite non-(-0) numbers')
    }
    if (!isStrictFiniteNumber(p.radius) || p.radius <= 0) {
      push('INVALID_RADIUS', 'shape', p.nodeId, 'Placement radius must be positive finite number')
    }
    if (!visibleNodeMap.has(p.nodeId)) {
      push('ORPHAN_PLACEMENT', 'reference', p.nodeId, `Placement references unknown visible node: ${p.nodeId}`)
    }
  }
  for (const id of visibleNodeMap.keys()) {
    if (!placementIds.has(id)) {
      push('MISSING_PLACEMENT', 'reference', id, `Visible node missing placement: ${id}`)
    }
  }

  const anchorIds = new Set()
  for (const a of layout.anchors) {
    if (!isPlainObject(a) || !isSafeNonEmptyString(a.workflowId, 512)) {
      push('INVALID_ANCHOR', 'shape', 'layout.anchors', 'Anchor missing valid workflowId')
      continue
    }
    if (anchorIds.has(a.workflowId)) push('DUPLICATE_ANCHOR', 'shape', a.workflowId, `Duplicate anchor workflowId: ${a.workflowId}`)
    anchorIds.add(a.workflowId)
    if (!visibleWorkflowIds.has(a.workflowId)) {
      push('UNKNOWN_ANCHOR_WORKFLOW', 'reference', a.workflowId, `Anchor references unknown visible workflow: ${a.workflowId}`)
    }
    if (!Array.isArray(a.position) || a.position.length !== 3 || !a.position.every(isStrictFiniteNumber)) {
      push('INVALID_ANCHOR_COORDINATE', 'shape', a.workflowId, 'Anchor position must be 3 finite non-(-0) numbers')
    }
  }

  // Manifest counts exact match
  if (isPlainObject(manifest.counts)) {
    const expectedCounts = {
      placements: layout.placements.length,
      anchors: layout.anchors.length,
      clusters: layout.clusters.length,
      displayLinks: projection.displayLinks.length,
      unverifiedLinks: Array.isArray(projection.unverifiedLinks) ? projection.unverifiedLinks.length : 0,
      membershipLinks: Array.isArray(projection.membershipLinks) ? projection.membershipLinks.length : 0,
      proofStore: Object.keys(proofStore).length,
      evidenceRefs: Object.keys(evRefs).length,
      outOfBudgetPaths: Object.keys(projection.outOfBudgetPaths ?? {}).length,
      workflowSummaries: Array.isArray(projection.workflowSummaries) ? projection.workflowSummaries.length : 0,
    }
    for (const [key, expected] of Object.entries(expectedCounts)) {
      if (manifest.counts[key] !== expected) {
        push('MANIFEST_COUNT_MISMATCH', 'semantics', `manifest.counts.${key}`, `manifest.counts.${key} (${String(manifest.counts[key])}) !== ${String(expected)}`)
      }
    }
  }

  // Projection stats exact match against derived arrays
  if (isPlainObject(projection.stats)) {
    const expectedStats = {
      uniqueVisibleNodes: projection.visibleNodes.length,
      displayLinkCount: projection.displayLinks.length,
      dependencyLinkCount: projection.displayLinks.filter(l => l.relation === 'dependency').length,
      measurementLinkCount: projection.displayLinks.filter(l => l.relation === 'measurement').length,
      membershipLinkCount: Array.isArray(projection.membershipLinks) ? projection.membershipLinks.length : 0,
      unverifiedLinkCount: Array.isArray(projection.unverifiedLinks) ? projection.unverifiedLinks.length : 0,
    }
    for (const [key, expected] of Object.entries(expectedStats)) {
      if (projection.stats[key] !== expected) {
        push('STATS_MISMATCH', 'semantics', `projection.stats.${key}`, `projection.stats.${key} (${String(projection.stats[key])}) !== ${String(expected)}`)
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

export async function verifyBundleDigestsAsync(bundle) {
  const errors = []
  const push = (code, path, reason) => {
    errors.push({ code, layer: 'digest', path, message: reason, reason, safeLocation: path })
  }
  const { manifest, projection, layout } = bundle ?? {}
  if (!manifest || !projection || !layout) {
    push('INVALID_BUNDLE', 'bundle', 'Missing manifest/projection/layout')
    return { ok: false, errors }
  }

  const expectedProjDigest = await sha256HexBrowser(canonicalJson(computeProjectionDigestPayload(projection)))
  if (projection.projectionDigest !== expectedProjDigest) {
    push('PROJECTION_PAYLOAD_DIGEST_MISMATCH', 'projection.projectionDigest', 'projection.projectionDigest mismatch')
  }
  if (manifest.projectionDigest !== expectedProjDigest) {
    push('PROJECTION_DIGEST_MISMATCH', 'manifest.projectionDigest', 'manifest.projectionDigest mismatch')
  }

  const expectedConfigDigest = await sha256HexBrowser(
    canonicalJson(computeConfigDigestPayload(manifest.view, manifest.seed, projection.config)),
  )
  if (manifest.configDigest !== expectedConfigDigest) {
    push('CONFIG_DIGEST_MISMATCH', 'manifest.configDigest', 'manifest.configDigest mismatch')
  }

  const expectedGeomDigest = await sha256HexBrowser(canonicalJson(computeGeometryDigestPayload(manifest, layout)))
  if (manifest.geometryDigest !== expectedGeomDigest) {
    push('GEOMETRY_DIGEST_MISMATCH', 'manifest.geometryDigest', 'manifest.geometryDigest mismatch')
  }

  const expectedLayoutDigest = await sha256HexBrowser(canonicalJson(computeLayoutDigestPayload(manifest, layout)))
  if (manifest.layoutDigest !== expectedLayoutDigest) {
    push('LAYOUT_DIGEST_MISMATCH', 'manifest.layoutDigest', 'manifest.layoutDigest mismatch')
  }

  if (manifest.contentId && manifest.contentId !== `v2-${expectedLayoutDigest.slice(0, 24)}`) {
    push('CONTENT_ID_MISMATCH', 'manifest.contentId', 'manifest.contentId mismatch')
  }

  return { ok: errors.length === 0, errors }
}
