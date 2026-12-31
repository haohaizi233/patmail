#!/usr/bin/env node
// Offline build-time Knowledge Ocean v2 bundle compiler.
// Generates deterministic, immutable, generation-pinned static bundles into
// <outDir>/assets/knowledge-ocean/{business,engineering}/ for lazy runtime fetch.
// Zero wall-clock timestamps inside dist/ artifacts for reproducible builds.

import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { join, resolve } from 'node:path'
import { EXTENSION_ROOT, REPO_ROOT } from '../shared/paths.mjs'
import { buildKnowledgeOceanSnapshot } from '../architecture/knowledge-ocean/ocean-graph-builder.mjs'
import { canonicalJson, sha256HexPure } from '../architecture/knowledge-ocean/ocean-rules.mjs'
import { buildProjection } from '../architecture/knowledge-ocean/layout/ocean-projection.mjs'
import { computeLayout } from '../architecture/knowledge-ocean/layout/ocean-layout-core.mjs'
import { validateLayoutBundle } from '../architecture/knowledge-ocean/layout/ocean-layout-check.mjs'
import { publishValidatedLayoutBundle, readLayoutBundle } from '../architecture/knowledge-ocean/layout/ocean-layout-io.mjs'
import { LAYOUT_ALGORITHM_VERSION, LAYOUT_SCHEMA_VERSION } from '../../src/knowledge-ocean/ocean-domain-view.mjs'
import { buildCompactImpactSummary } from '../architecture/knowledge-ocean/ocean-impact.mjs'
import {
  IMPACT_SUMMARY_SCHEMA_VERSION,
  validateImpactSummaryPayload,
} from '../../src/knowledge-ocean/ocean-impact-view.mjs'

function parseArg(name, fallback) {
  const idx = process.argv.indexOf(name)
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback
}

function getSourceRevisionLabel(repoRoot, sourceDigest) {
  let sha = 'unknown'
  let dirty = false
  try {
    sha = execSync('git rev-parse --short HEAD', { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    sha = 'unknown'
  }
  try {
    const status = execSync('git status --porcelain', { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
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

const outDirArg = parseArg('--out-dir', 'dist')
const impactReportArg = parseArg('--impact-summary', '')
const outDir = resolve(EXTENSION_ROOT, outDirArg)
const targetAssetRoot = join(outDir, 'assets', 'knowledge-ocean')
const cacheRoot = join(REPO_ROOT, 'artifacts', 'knowledge-ocean', 'build-cache')
const reportPath = join(EXTENSION_ROOT, 'test-results', 'ci', 'knowledge-ocean-build.json')

const startedAt = Date.now()
const snapshot = await buildKnowledgeOceanSnapshot({
  repoRoot: REPO_ROOT,
  extensionRoot: EXTENSION_ROOT,
})
const sourceDigest = snapshot.manifest.contentDigest
const sourceCommit = getSourceRevisionLabel(REPO_ROOT, sourceDigest)

const VIEW_CONFIGS = [
  { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4, includeTypeOnly: false, seed: 'patmail-v1' },
  { view: 'engineering', depth: 5, visitLimit: 300, maxAlternatives: 4, includeTypeOnly: false, seed: 'patmail-v1' },
]

const cacheKey = sha256HexPure(
  canonicalJson({
    sourceDigest,
    sourceCommit,
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    algorithmVersion: LAYOUT_ALGORITHM_VERSION,
    views: VIEW_CONFIGS,
  }),
).slice(0, 24)

const cacheDir = join(cacheRoot, cacheKey)
const viewReports = {}

mkdirSync(targetAssetRoot, { recursive: true })

for (const cfg of VIEW_CONFIGS) {
  const viewCacheDir = join(cacheDir, cfg.view)
  const viewOutDir = join(targetAssetRoot, cfg.view)
  let cacheStatus = 'miss'
  let bundle = null
  let publishResult = null

  if (existsSync(join(viewCacheDir, 'current.json'))) {
    try {
      const cached = readLayoutBundle(viewCacheDir)
      const check = validateLayoutBundle(cached, snapshot)
      if (check.ok) {
        bundle = cached
        publishResult = { contentId: cached.manifest.contentId, pointer: cached.pointer, generationDir: cached.generationDir }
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
      console.error(`[knowledge-ocean] Failed to publish ${cfg.view} bundle:`, pub.errors.slice(0, 5))
      process.exit(1)
    }
    publishResult = pub
  }

  // Copy only the immutable current generation + current.json into dist/assets/knowledge-ocean/<view>/
  // Use compact JSON (indent=0) so dist files stay smaller and within verify-dist's 8 MB scan cap.
  rmSync(viewOutDir, { recursive: true, force: true })
  const destGenDir = join(viewOutDir, 'gens', publishResult.contentId)
  mkdirSync(destGenDir, { recursive: true })
  for (const relFile of ['layout-manifest.json', 'projection.json', 'layout.json']) {
    const parsed = JSON.parse(readFileSync(join(publishResult.generationDir, relFile), 'utf8'))
    writeFileSync(join(destGenDir, relFile), canonicalJson(parsed, 0), 'utf8')
  }
  writeFileSync(join(viewOutDir, 'current.json'), canonicalJson(publishResult.pointer, 2), 'utf8')

  let impactSummaryBytes = 0
  if (impactReportArg) {
    const absImpactReport = resolve(EXTENSION_ROOT, impactReportArg)
    if (!existsSync(absImpactReport)) {
      console.error(`[knowledge-ocean] Missing --impact-summary input: ${absImpactReport}`)
      process.exit(1)
    }
    const rawReport = JSON.parse(readFileSync(absImpactReport, 'utf8'))
    const compact = buildCompactImpactSummary(rawReport)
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
    const check = validateImpactSummaryPayload(summaryPayload, {
      view: cfg.view,
      contentId: publishResult.contentId,
      projectionDigest: bundle.manifest.projectionDigest,
      sourceDigest,
    })
    if (!check.ok) {
      console.error(`[knowledge-ocean] Invalid impact summary for ${cfg.view}:`, check.errors)
      process.exit(1)
    }
    const serialized = canonicalJson(summaryPayload, 0)
    writeFileSync(join(destGenDir, 'impact-summary.json'), serialized, 'utf8')
    impactSummaryBytes = Buffer.byteLength(serialized, 'utf8')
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

const report = {
  schemaVersion: LAYOUT_SCHEMA_VERSION,
  algorithmVersion: LAYOUT_ALGORITHM_VERSION,
  outDir: outDirArg,
  sourceCommit,
  sourceDigest,
  cacheKey,
  durationMs: Date.now() - startedAt,
  views: viewReports,
}

mkdirSync(join(EXTENSION_ROOT, 'test-results', 'ci'), { recursive: true })
writeFileSync(reportPath, canonicalJson(report, 2), 'utf8')

console.log(
  `[knowledge-ocean] Built v2 bundles into ${outDirArg}/assets/knowledge-ocean/ ` +
    `(source=${sourceCommit}, business=${viewReports.business.cacheStatus} ${(viewReports.business.rawBytes / 1024).toFixed(1)}KB/${(viewReports.business.gzipBytes / 1024).toFixed(1)}KB gz, ` +
    `engineering=${viewReports.engineering.cacheStatus} ${(viewReports.engineering.rawBytes / 1024).toFixed(1)}KB/${(viewReports.engineering.gzipBytes / 1024).toFixed(1)}KB gz)`,
)
