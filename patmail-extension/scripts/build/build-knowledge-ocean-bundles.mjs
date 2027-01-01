#!/usr/bin/env node
// Offline build-time Knowledge Ocean v2 bundle compiler.
// Generates deterministic, immutable, generation-pinned static bundles into
// <outDir>/assets/knowledge-ocean/{business,engineering}/ for lazy runtime fetch.
// Zero wall-clock timestamps inside dist/ artifacts for reproducible builds.
//
// Phase 14.4-R (R3):
// - Canonical binding uses snapshot.manifest.{sourceCommit,contentDigest,catalogDigest,generatorVersion}
//   (never short/dirty display labels).
// - When --impact-summary is supplied, strictly verifies report mode, exact head binding,
//   explicit --base-snapshot (when base differs from current build), and full
//   verifyImpactReportIntegrity() BEFORE touching any output directory.
// - Never caches impact-summary.json inside build-cache.
// - Stages BOTH business and engineering views in a sibling temp dir on the same
//   filesystem, validates both, then swaps atomically with backup rollback.

import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { EXTENSION_ROOT, REPO_ROOT } from '../shared/paths.mjs'
import { buildKnowledgeOceanSnapshot } from '../architecture/knowledge-ocean/ocean-graph-builder.mjs'
import { canonicalJson, sha256HexPure } from '../architecture/knowledge-ocean/ocean-rules.mjs'
import { buildProjection } from '../architecture/knowledge-ocean/layout/ocean-projection.mjs'
import { computeLayout } from '../architecture/knowledge-ocean/layout/ocean-layout-core.mjs'
import { validateLayoutBundle } from '../architecture/knowledge-ocean/layout/ocean-layout-check.mjs'
import {
  publishValidatedLayoutBundle,
  readLayoutBundle,
  readSnapshotBundle,
} from '../architecture/knowledge-ocean/layout/ocean-layout-io.mjs'
import { LAYOUT_ALGORITHM_VERSION, LAYOUT_SCHEMA_VERSION } from '../../src/knowledge-ocean/ocean-domain-view.mjs'
import {
  buildCompactImpactSummary,
  verifyImpactReportIntegrity,
} from '../architecture/knowledge-ocean/ocean-impact.mjs'
import {
  IMPACT_SUMMARY_SCHEMA_VERSION,
  MAX_IMPACT_SUMMARY_BYTES,
  getUtf8ByteLength,
  validateImpactSummaryPayload,
  verifyImpactSummaryDigestAsync,
} from '../../src/knowledge-ocean/ocean-impact-view.mjs'

const VIEW_CONFIGS = [
  { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4, includeTypeOnly: false, seed: 'patmail-v1' },
  { view: 'engineering', depth: 5, visitLimit: 300, maxAlternatives: 4, includeTypeOnly: false, seed: 'patmail-v1' },
]

function parseArg(argv, name, fallback) {
  const idx = argv.indexOf(name)
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback
}

function getSourceRevisionLabel(repoRoot, sourceDigest) {
  let sha = 'unknown'
  let dirty = false
  try {
    sha = execSync('git rev-parse --short HEAD', {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    sha = 'unknown'
  }
  try {
    const status = execSync('git status --porcelain', {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    dirty = status.length > 0
  } catch {
    dirty = false
  }
  return dirty ? `${sha}-dirty-${sourceDigest.slice(0, 8)}` : sha
}

function measureDirSizes(dir) {
  let rawBytes = 0
  let gzipBytes = 0
  for (const name of ['layout-manifest.json', 'projection.json', 'layout.json']) {
    const p = join(dir, name)
    if (!existsSync(p)) continue
    const buf = readFileSync(p)
    rawBytes += buf.length
    gzipBytes += gzipSync(buf, { level: 9 }).length
  }
  return { rawBytes, gzipBytes }
}

function publishError(code, message) {
  const err = new Error(`[knowledge-ocean] ${code}: ${message}`)
  err.code = code
  return err
}

function validateAndLoadImpactReport({
  impactReportPath,
  baseSnapshotDir,
  headSnapshot,
  baseDirBase,
}) {
  const absImpactReport = resolve(baseDirBase, impactReportPath)
  if (!existsSync(absImpactReport)) {
    throw publishError('IMPACT_REPORT_NOT_FOUND', `Missing --impact-summary input: ${absImpactReport}`)
  }

  let rawReport
  try {
    rawReport = JSON.parse(readFileSync(absImpactReport, 'utf8'))
  } catch (err) {
    throw publishError(
      'IMPACT_REPORT_INVALID_JSON',
      `Failed to parse --impact-summary JSON: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  if (!rawReport || typeof rawReport !== 'object' || Array.isArray(rawReport)) {
    throw publishError('IMPACT_REPORT_INVALID_SHAPE', 'Impact report must be a JSON object')
  }

  if (rawReport.mode !== 'compare') {
    throw publishError(
      'IMPACT_REPORT_WRONG_MODE',
      `Only mode="compare" reports can be published into graph bundles (got mode=${String(rawReport.mode ?? 'missing')})`,
    )
  }

  const headManifest = headSnapshot.manifest ?? {}
  const reportHead = rawReport.head ?? {}
  const headMismatches = []
  if (reportHead.sourceCommit !== headManifest.sourceCommit) {
    headMismatches.push(
      `sourceCommit(report=${String(reportHead.sourceCommit ?? 'missing')}, build=${String(headManifest.sourceCommit ?? 'missing')})`,
    )
  }
  if (reportHead.contentDigest !== headManifest.contentDigest) {
    headMismatches.push(
      `contentDigest(report=${String(reportHead.contentDigest ?? 'missing').slice(0, 12)}, build=${String(headManifest.contentDigest ?? 'missing').slice(0, 12)})`,
    )
  }
  if (reportHead.catalogDigest !== headManifest.catalogDigest) {
    headMismatches.push(
      `catalogDigest(report=${String(reportHead.catalogDigest ?? 'missing').slice(0, 12)}, build=${String(headManifest.catalogDigest ?? 'missing').slice(0, 12)})`,
    )
  }
  if (reportHead.generatorVersion !== headManifest.generatorVersion) {
    headMismatches.push(
      `generatorVersion(report=${String(reportHead.generatorVersion ?? 'missing')}, build=${String(headManifest.generatorVersion ?? 'missing')})`,
    )
  }
  if (headMismatches.length > 0) {
    throw publishError(
      'IMPACT_REPORT_HEAD_SOURCE_MISMATCH',
      `Impact report head does not match current build snapshot: ${headMismatches.join('; ')}. Regenerate the report against the current commit before publishing.`,
    )
  }

  let baseSnapshotForVerify = null
  if (baseSnapshotDir) {
    const absBase = resolve(baseDirBase, baseSnapshotDir)
    if (!existsSync(absBase)) {
      throw publishError('IMPACT_REPORT_BASE_NOT_FOUND', `Missing --base-snapshot directory: ${absBase}`)
    }
    baseSnapshotForVerify = readSnapshotBundle(absBase)
  } else if (rawReport.base == null) {
    baseSnapshotForVerify = null
  } else if (
    rawReport.base.contentDigest === headManifest.contentDigest &&
    rawReport.base.sourceCommit === headManifest.sourceCommit
  ) {
    baseSnapshotForVerify = headSnapshot
  } else {
    throw publishError(
      'IMPACT_REPORT_MISSING_BASE_SNAPSHOT',
      'Cross-commit compare report requires explicit --base-snapshot <dir> for full integrity verification (refusing snapshot-less downgrade).',
    )
  }

  const verify = verifyImpactReportIntegrity(rawReport, {
    baseSnapshot: baseSnapshotForVerify,
    headSnapshot,
    requireFullSnapshots: true,
  })
  if (!verify.ok) {
    const codes = verify.errors
      .slice(0, 8)
      .map(e => `${e.code}: ${e.reason}`)
      .join('; ')
    throw publishError(
      'IMPACT_REPORT_VERIFY_FAILED',
      `Impact report failed full integrity verification (${codes}). Refusing to publish.`,
    )
  }

  return rawReport
}

export async function buildKnowledgeOceanBundles(options = {}) {
  const outDirArg = options.outDir ?? 'dist'
  const impactReportArg = options.impactSummary ?? ''
  const baseSnapshotArg = options.baseSnapshot ?? ''
  const headSnapshotArg = options.headSnapshot ?? ''
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const extensionRoot = options.extensionRoot ?? EXTENSION_ROOT
  const outDir = resolve(extensionRoot, outDirArg)
  const targetAssetRoot = join(outDir, 'assets', 'knowledge-ocean')
  const cacheRoot = options.cacheRoot ?? join(repoRoot, 'artifacts', 'knowledge-ocean', 'build-cache')
  const writeCiReport = options.writeCiReport !== false
  const reportPath = join(extensionRoot, 'test-results', 'ci', 'knowledge-ocean-build.json')
  const onBeforeCommitView = typeof options.onBeforeCommitView === 'function' ? options.onBeforeCommitView : null

  const startedAt = Date.now()
  const snapshot = options.headSnapshotObj
    ? options.headSnapshotObj
    : headSnapshotArg
      ? readSnapshotBundle(resolve(extensionRoot, headSnapshotArg))
      : await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot })

  const sourceDigest = snapshot.manifest.contentDigest
  const sourceCommit = snapshot.manifest.sourceCommit ?? 'unknown'
  const revisionLabel = getSourceRevisionLabel(repoRoot, sourceDigest)

  // Validate impact report completely BEFORE touching any output or staging directory.
  const validatedImpactReport = impactReportArg
    ? validateAndLoadImpactReport({
        impactReportPath: impactReportArg,
        baseSnapshotDir: baseSnapshotArg,
        headSnapshot: snapshot,
        baseDirBase: extensionRoot,
      })
    : null

  const cacheKey = sha256HexPure(
    canonicalJson({
      sourceDigest,
      sourceCommit,
      revisionLabel,
      schemaVersion: LAYOUT_SCHEMA_VERSION,
      algorithmVersion: LAYOUT_ALGORITHM_VERSION,
      views: VIEW_CONFIGS,
    }),
  ).slice(0, 24)
  const cacheDir = join(cacheRoot, cacheKey)

  const assetsParent = join(outDir, 'assets')
  mkdirSync(assetsParent, { recursive: true })
  const stagingRoot = join(assetsParent, `.knowledge-ocean-staging-${process.pid}-${randomUUID().slice(0, 8)}`)
  const backupRoot = join(assetsParent, `.knowledge-ocean-backup-${process.pid}-${randomUUID().slice(0, 8)}`)
  const viewReports = {}

  try {
    mkdirSync(stagingRoot, { recursive: true })

    for (const cfg of VIEW_CONFIGS) {
      const viewCacheDir = join(cacheDir, cfg.view)
      const stagingViewDir = join(stagingRoot, cfg.view)
      let cacheStatus = 'miss'
      let bundle = null
      let publishResult = null

      if (existsSync(join(viewCacheDir, 'current.json'))) {
        try {
          const cached = readLayoutBundle(viewCacheDir)
          const check = validateLayoutBundle(cached, snapshot)
          if (check.ok) {
            bundle = cached
            publishResult = {
              contentId: cached.manifest.contentId,
              pointer: cached.pointer,
              generationDir: cached.generationDir,
            }
            cacheStatus = 'hit'
          } else {
            cacheStatus = 'stale'
          }
        } catch {
          cacheStatus = 'stale'
        }
      }

      if (!bundle) {
        const projection = buildProjection(snapshot, {
          view: cfg.view,
          depth: cfg.depth,
          visitLimit: cfg.visitLimit,
          maxAlternatives: cfg.maxAlternatives,
          includeTypeOnly: cfg.includeTypeOnly,
        })
        bundle = computeLayout(projection, { view: cfg.view, seed: cfg.seed, mode: 'canonical' })
        const pub = publishValidatedLayoutBundle(bundle, viewCacheDir, { snapshot, retainGenerations: 2 })
        if (!pub.ok) {
          throw publishError(
            'BUNDLE_PUBLISH_FAILED',
            `Failed to publish ${cfg.view} bundle: ${JSON.stringify(pub.errors.slice(0, 5))}`,
          )
        }
        publishResult = pub
      }

      const destGenDir = join(stagingViewDir, 'gens', publishResult.contentId)
      mkdirSync(destGenDir, { recursive: true })
      for (const relFile of ['layout-manifest.json', 'projection.json', 'layout.json']) {
        const parsed = JSON.parse(readFileSync(join(publishResult.generationDir, relFile), 'utf8'))
        writeFileSync(join(destGenDir, relFile), canonicalJson(parsed, 0), 'utf8')
      }
      writeFileSync(join(stagingViewDir, 'current.json'), canonicalJson(publishResult.pointer, 2), 'utf8')

      let impactSummaryBytes = 0
      if (validatedImpactReport) {
        const compact = buildCompactImpactSummary(validatedImpactReport)
        const core = {
          ...compact,
          schemaVersion: IMPACT_SUMMARY_SCHEMA_VERSION,
          view: cfg.view,
          contentId: publishResult.contentId,
          projectionDigest: bundle.manifest.projectionDigest,
          sourceDigest,
        }
        const summaryDigest = sha256HexPure(canonicalJson(core))
        const summaryPayload = { ...core, summaryDigest }
        const structCheck = validateImpactSummaryPayload(summaryPayload, {
          view: cfg.view,
          contentId: publishResult.contentId,
          projectionDigest: bundle.manifest.projectionDigest,
          sourceDigest,
          headCommit: sourceCommit,
        })
        if (!structCheck.ok) {
          throw publishError(
            'IMPACT_SUMMARY_INVALID',
            `Invalid impact summary for ${cfg.view}: ${JSON.stringify(structCheck.errors)}`,
          )
        }
        const digestCheck = await verifyImpactSummaryDigestAsync(summaryPayload)
        if (!digestCheck.ok) {
          throw publishError(
            'IMPACT_SUMMARY_DIGEST_MISMATCH',
            `Impact summary digest mismatch for ${cfg.view}: ${digestCheck.message}`,
          )
        }
        const serialized = canonicalJson(summaryPayload, 0)
        impactSummaryBytes = getUtf8ByteLength(serialized)
        if (impactSummaryBytes > MAX_IMPACT_SUMMARY_BYTES) {
          throw publishError(
            'IMPACT_SUMMARY_SIZE_EXCEEDED',
            `Impact summary for ${cfg.view} exceeds ${MAX_IMPACT_SUMMARY_BYTES} UTF-8 bytes (${impactSummaryBytes})`,
          )
        }
        writeFileSync(join(destGenDir, 'impact-summary.json'), serialized, 'utf8')
      }

      if (onBeforeCommitView) {
        await onBeforeCommitView(cfg.view, stagingViewDir)
      }

      const sizes = measureDirSizes(destGenDir)
      viewReports[cfg.view] = {
        cacheStatus,
        contentId: publishResult.contentId,
        layoutDigest: bundle.manifest.layoutDigest,
        projectionDigest: bundle.manifest.projectionDigest,
        geometryDigest: bundle.manifest.geometryDigest,
        counts: bundle.manifest.counts,
        rawBytes: sizes.rawBytes,
        gzipBytes: sizes.gzipBytes,
        ...(impactSummaryBytes > 0 ? { impactSummaryBytes } : {}),
      }
    }

    // Atomic two-view swap on the same filesystem with backup rollback.
    let movedOld = false
    try {
      if (existsSync(targetAssetRoot)) {
        renameSync(targetAssetRoot, backupRoot)
        movedOld = true
      }
      renameSync(stagingRoot, targetAssetRoot)
    } catch (swapErr) {
      if (movedOld && !existsSync(targetAssetRoot) && existsSync(backupRoot)) {
        try {
          renameSync(backupRoot, targetAssetRoot)
        } catch {
          // best-effort rollback
        }
      }
      throw swapErr
    }
    if (movedOld && existsSync(backupRoot)) {
      rmSync(backupRoot, { recursive: true, force: true })
    }
  } catch (err) {
    if (existsSync(stagingRoot)) {
      rmSync(stagingRoot, { recursive: true, force: true })
    }
    throw err
  }

  const report = {
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    algorithmVersion: LAYOUT_ALGORITHM_VERSION,
    outDir: outDirArg,
    sourceCommit,
    revisionLabel,
    sourceDigest,
    cacheKey,
    durationMs: Date.now() - startedAt,
    views: viewReports,
  }

  if (writeCiReport) {
    mkdirSync(join(extensionRoot, 'test-results', 'ci'), { recursive: true })
    writeFileSync(reportPath, canonicalJson(report, 2), 'utf8')
  }

  return report
}

const isDirectEntry =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectEntry) {
  const argv = process.argv.slice(2)
  buildKnowledgeOceanBundles({
    outDir: parseArg(argv, '--out-dir', 'dist'),
    impactSummary: parseArg(argv, '--impact-summary', ''),
    baseSnapshot: parseArg(argv, '--base-snapshot', ''),
    headSnapshot: parseArg(argv, '--head-snapshot', ''),
  })
    .then(report => {
      console.log(
        `[knowledge-ocean] Built v2 bundles into ${report.outDir}/assets/knowledge-ocean/ ` +
          `(source=${report.revisionLabel}, business=${report.views.business.cacheStatus} ${(report.views.business.rawBytes / 1024).toFixed(1)}KB/${(report.views.business.gzipBytes / 1024).toFixed(1)}KB gz, ` +
          `engineering=${report.views.engineering.cacheStatus} ${(report.views.engineering.rawBytes / 1024).toFixed(1)}KB/${(report.views.engineering.gzipBytes / 1024).toFixed(1)}KB gz)`,
      )
    })
    .catch(err => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
