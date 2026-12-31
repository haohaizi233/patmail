// Five-layer Knowledge Ocean v2 layout & projection validator:
// Layer 1 (shape) -> Layer 2 (reference) -> Layer 3 (digest) -> Layer 4 (semantics) -> Layer 5 (source cross-check).

import { canonicalJson, sha256HexPure } from '../ocean-rules.mjs'
import { validateKnowledgeOceanSnapshot } from '../ocean-validator.mjs'
import {
  computeConfigDigestPayload,
  computeGeometryDigestPayload,
  computeLayoutDigestPayload,
  computeProjectionDigestPayload,
  validateBundleStructure,
} from '../../../../src/knowledge-ocean/ocean-bundle-validator.mjs'
import { buildProjection } from './ocean-projection.mjs'

export function validateLayoutBundle(bundle, snapshot = undefined, options = {}) {
  const structCheck = validateBundleStructure(bundle, options)
  const errors = [...structCheck.errors]
  const push = (code, layer, path, reason) => {
    errors.push({ code, layer, path, message: reason, reason, safeLocation: path })
  }

  // Stop early if fundamental structure or legacy schema version rejected
  if (!bundle?.manifest || !bundle?.projection || !bundle?.layout) {
    return { ok: false, errors }
  }
  if (errors.some(e => e.code === 'LEGACY_SCHEMA_VERSION_UNSUPPORTED')) {
    return { ok: false, errors }
  }

  const { manifest, projection, layout } = bundle

  // Layer 3: Full canonical SHA-256 digest verification
  const expectedProjDigest = sha256HexPure(canonicalJson(computeProjectionDigestPayload(projection)))
  if (projection.projectionDigest !== expectedProjDigest) {
    push(
      'PROJECTION_PAYLOAD_DIGEST_MISMATCH',
      'digest',
      'projection.projectionDigest',
      'projection.projectionDigest does not match complete canonical projection payload',
    )
  }
  if (manifest.projectionDigest !== expectedProjDigest) {
    push(
      'PROJECTION_DIGEST_MISMATCH',
      'digest',
      'manifest.projectionDigest',
      'manifest.projectionDigest does not match projection.projectionDigest',
    )
  }

  if (projection.config) {
    const expectedConfigDigest = sha256HexPure(
      canonicalJson(computeConfigDigestPayload(manifest.view, manifest.seed, projection.config)),
    )
    if (manifest.configDigest !== expectedConfigDigest) {
      push(
        'CONFIG_DIGEST_MISMATCH',
        'digest',
        'manifest.configDigest',
        'manifest.configDigest does not match config payload',
      )
    }
  }

  const expectedGeomDigest = sha256HexPure(canonicalJson(computeGeometryDigestPayload(manifest, layout)))
  if (manifest.geometryDigest !== expectedGeomDigest) {
    push(
      'GEOMETRY_DIGEST_MISMATCH',
      'digest',
      'manifest.geometryDigest',
      'manifest.geometryDigest does not match layout geometry payload',
    )
  }

  const expectedLayoutDigest = sha256HexPure(canonicalJson(computeLayoutDigestPayload(manifest, layout)))
  if (manifest.layoutDigest !== expectedLayoutDigest) {
    push(
      'LAYOUT_DIGEST_MISMATCH',
      'digest',
      'manifest.layoutDigest',
      'manifest.layoutDigest does not match complete layout bundle payload',
    )
  }

  if (manifest.contentId && manifest.contentId !== `v2-${expectedLayoutDigest.slice(0, 24)}`) {
    push('CONTENT_ID_MISMATCH', 'digest', 'manifest.contentId', 'manifest.contentId does not match layoutDigest prefix')
  }

  // Layer 5: Full canonical source snapshot verification (catches recomputed-hash fake semantics & ownership)
  if (snapshot !== undefined && snapshot !== null) {
    if (snapshot.manifest?.schemaVersion !== undefined) {
      const snapCheck = validateKnowledgeOceanSnapshot(snapshot)
      if (!snapCheck.ok) {
        push(
          'SOURCE_SNAPSHOT_INVALID',
          'source',
          'snapshot',
          `Source snapshot failed validation: ${snapCheck.errors?.[0]?.code ?? 'invalid'}`,
        )
        return { ok: false, errors }
      }
    }
    if (!snapshot.graph || !Array.isArray(snapshot.graph.nodes) || !Array.isArray(snapshot.graph.edges)) {
      push('SOURCE_SNAPSHOT_INVALID', 'source', 'snapshot', 'Source snapshot missing graph.nodes/edges')
      return { ok: false, errors }
    }
    if (snapshot.manifest?.contentDigest && manifest.sourceDigest !== snapshot.manifest.contentDigest) {
      push(
        'SOURCE_DIGEST_MISMATCH',
        'source',
        'manifest.sourceDigest',
        'manifest.sourceDigest does not match source snapshot contentDigest',
      )
    }
    if (projection.config && typeof projection.config === 'object') {
      let expectedProjection = null
      try {
        expectedProjection = buildProjection(snapshot, projection.config)
      } catch (err) {
        push(
          'SOURCE_REPROJECTION_FAILED',
          'source',
          'snapshot',
          `Failed to rebuild canonical projection from source: ${err instanceof Error ? err.message : String(err)}`,
        )
        return { ok: false, errors }
      }
      if (expectedProjection.projectionDigest !== projection.projectionDigest) {
        if (canonicalJson(expectedProjection.visibleNodes) !== canonicalJson(projection.visibleNodes)) {
          push('SOURCE_NODES_MISMATCH', 'source', 'projection.visibleNodes', 'visibleNodes differ from source snapshot')
        }
        if (canonicalJson(expectedProjection.evidenceRefs) !== canonicalJson(projection.evidenceRefs)) {
          push('SOURCE_EVIDENCE_MISMATCH', 'source', 'projection.evidenceRefs', 'evidenceRefs differ from source snapshot')
        }
        if (canonicalJson(expectedProjection.assetIndex) !== canonicalJson(projection.assetIndex)) {
          push('SOURCE_ASSET_INDEX_MISMATCH', 'source', 'projection.assetIndex', 'assetIndex differs from source snapshot')
        }
        if (canonicalJson(expectedProjection.outOfBudgetPaths) !== canonicalJson(projection.outOfBudgetPaths)) {
          push('SOURCE_OOB_MISMATCH', 'source', 'projection.outOfBudgetPaths', 'outOfBudgetPaths differ from source snapshot')
        }
        if (
          canonicalJson(expectedProjection.displayLinks) !== canonicalJson(projection.displayLinks) ||
          canonicalJson(expectedProjection.proofStore) !== canonicalJson(projection.proofStore)
        ) {
          push(
            'SOURCE_LINKS_OR_OWNERS_MISMATCH',
            'source',
            'projection.displayLinks',
            'displayLinks, ownerIndex, or proofStore differ from source snapshot',
          )
        }
        if (canonicalJson(expectedProjection.stats) !== canonicalJson(projection.stats)) {
          push('SOURCE_STATS_MISMATCH', 'source', 'projection.stats', 'stats differ from source snapshot')
        }
        push(
          'SOURCE_PROJECTION_MISMATCH',
          'source',
          'projection.projectionDigest',
          'Rebuilt canonical projection digest does not match bundle projectionDigest',
        )
      }
    }
  }

  return { ok: errors.length === 0, errors }
}
