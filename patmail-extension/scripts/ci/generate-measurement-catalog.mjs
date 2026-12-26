/**
 * Deterministic trusted measurement catalog generator, checker & semantic diff CLI.
 *
 * Single source of truth: reads `buildWorkflowRegistry()` and `resolveTelemetryPlan()` via Vite SSR.
 * Zero hardcoded workflow lists.
 *
 * Contract vs. Provenance separation (Phase 10.3-R3 R702.3):
 * - `measurement-catalog.json` (schemaVersion: 2): pure deterministic business contract.
 *   `contentDigest` hashes ONLY `{ schemaVersion, catalogVersion, workflows, metrics, compatibility }`.
 *   NO dynamic timestamps, NO Git SHA, NO machine paths.
 * - `measurement-catalog-manifest.json`: dynamic build provenance (sourceRevision, generatedAt,
 *   buildWorkflowRunId, generatorVersion, contentDigest).
 *
 * Flags:
 *   --output <path>         Target catalog path (default: patmail-telemetry-server/app/catalog/measurement-catalog.json)
 *   --manifest-out <path>   Provenance manifest path (default: artifacts/observability/measurement-catalog-manifest.json)
 *   --baseline <path>       Baseline catalog for --diff (default: same as --output)
 *   --catalog-version <v>   Semantic catalog version (default: 10.3r3-1)
 *   --check                 Fail (exit 1) if target catalog differs semantically or digest mismatches
 *   --diff                  Print/write semantic diff between baseline and freshly generated catalog
 *   --diff-out <path>       Write semantic diff output to file
 *   --format json|markdown  Output format for --diff (default: json)
 */
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
import { canonicalJson, diffMeasurementCatalogs, formatCatalogDiffMarkdown } from './measurement-catalog-diff.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const DEFAULT_OUT_PATH = resolve(repoRoot, 'patmail-telemetry-server/app/catalog/measurement-catalog.json')
const DEFAULT_MANIFEST_PATH = resolve(repoRoot, 'artifacts/observability/measurement-catalog-manifest.json')
const DEFAULT_BUNDLED_IDENTITY_PATH = resolve(extRoot, 'src/telemetry/measurement/bundled-catalog-identity.ts')
const DEFAULT_CATALOG_VERSION = '10.3r3-1'
const GENERATOR_VERSION = '2.1.0'
const DEFAULT_OUTCOMES = Object.freeze([
  'detected',
  'failed',
  'pending',
  'processed',
  'skipped',
  'unknown',
  'verified',
])

export function computeCatalogDigest(catalog) {
  const core = {
    schemaVersion: catalog.schemaVersion,
    catalogVersion: catalog.catalogVersion,
    ...(catalog.schemaVersion === 1 && catalog.sourceRevision !== undefined ? { sourceRevision: catalog.sourceRevision } : {}),
    workflows: catalog.workflows,
    metrics: catalog.metrics,
    compatibility: catalog.compatibility,
  }
  return createHash('sha256').update(canonicalJson(core), 'utf8').digest('hex')
}

export function buildMeasurementCatalogFromRegistry(registry, resolvePlan, toInput, options = {}) {
  const catalogVersion = String(options.catalogVersion || DEFAULT_CATALOG_VERSION)
  const workflowsOut = []
  const metricsEntries = []
  const legacyWorkflowsEntries = []

  const sortedWorkflows = [...registry.workflows].sort((a, b) =>
    String(a.metadata?.id || '').localeCompare(String(b.metadata?.id || '')),
  )

  for (const wf of sortedWorkflows) {
    const input = toInput(wf)
    const plan = resolvePlan(input)
    const wfId = String(plan.workflowId || wf.metadata?.id)
    const wfMetrics = []

    const sortedMetrics = [...(plan.metrics ?? [])].sort((a, b) =>
      String(a.metricId || '').localeCompare(String(b.metricId || '')),
    )

    for (const def of sortedMetrics) {
      const aggregation = String(def.aggregation || 'sum')
      const confirmation = String(def.confirmation || 'immediate')
      const mv = Number(def.measurementVersion || 1)
      const supportedVersions = [
        ...new Set([...(def.supportedVersions ?? []), 1, mv].map(Number)),
      ].sort((a, b) => a - b)
      const isSingleOpDistinct =
        aggregation === 'distinct' && !String(def.metricId).startsWith('monthly_') && def.metricId !== 'default'
      const countConstraints = def.countConstraints
        ? {
            min: Number(def.countConstraints.min),
            max: Number(def.countConstraints.max),
            integerOnly: def.countConstraints.integerOnly !== false,
          }
        : isSingleOpDistinct
          ? { min: 1, max: 1, integerOnly: true }
          : { min: 0, max: 100000, integerOnly: true }

      const entry = {
        aggregation,
        allowedOutcomes: [...DEFAULT_OUTCOMES],
        confirmation,
        countConstraints,
        deprecation: null,
        measurementVersion: mv,
        metricId: String(def.metricId),
        supportedVersions,
        unit: String(def.unit),
        unitLabel: String(def.unitLabel || def.unit),
      }
      wfMetrics.push(entry)
      metricsEntries.push([`${wfId}::${def.metricId}`, entry])
    }

    const declaredPrimary = plan.primaryMetric || plan.primaryMetricId
    const primaryDef = wfMetrics.find(m => m.metricId === declaredPrimary) ?? wfMetrics[0]
    workflowsOut.push({
      categoryId: String(plan.categoryId || 'uncategorized'),
      displayName: String(wf.metadata?.title || wf.id),
      measurementProfile: String(plan.profileId || 'batch-item'),
      measurementVersion: Number(primaryDef?.measurementVersion ?? plan.measurementVersion ?? 1),
      metrics: wfMetrics,
      primaryMetricId: String(primaryDef?.metricId || declaredPrimary || 'default'),
      workflowId: wfId,
      workflowVersion: String(wf.metadata?.version || '1.0.0'),
    })

    for (const legacy of plan.legacyWorkflowIds ?? []) {
      const lwfId = String(legacy.workflowId || '').trim()
      if (!lwfId) continue
      const lmv = Number(legacy.measurementVersion ?? 1)
      legacyWorkflowsEntries.push([
        lwfId,
        {
          aggregation: String(legacy.aggregation || 'sum'),
          canonicalMetricId: legacy.metricId ? String(legacy.metricId) : null,
          canonicalWorkflowId: wfId,
          confirmation: String(legacy.confirmation || 'not_applicable'),
          notes: legacy.notes ? String(legacy.notes) : null,
          profile: String(legacy.profile || plan.profileId || 'generic'),
          sinceVersion: String(legacy.sinceVersion || catalogVersion),
          supportedVersions: [1, lmv].filter((v, i, arr) => arr.indexOf(v) === i).sort((a, b) => a - b),
          unit: String(legacy.unit),
          unitLabel: String(legacy.unitLabel || legacy.unit),
          workflowId: lwfId,
        },
      ])
    }
  }

  const metricsOut = Object.fromEntries(metricsEntries.sort(([a], [b]) => a.localeCompare(b)))
  const legacyWorkflowsOut = Object.fromEntries(legacyWorkflowsEntries.sort(([a], [b]) => a.localeCompare(b)))

  const corePayload = {
    schemaVersion: 2,
    catalogVersion,
    workflows: workflowsOut,
    metrics: metricsOut,
    compatibility: {
      allowLegacyMissingUnit: true,
      legacyStatusClassification: 'legacy_unclassified',
      legacyUnitsByWorkflow: {
        billing: ['billing_record'],
        hague: ['hague_case'],
        monthlyReport: ['report_file'],
      },
      legacyWorkflows: legacyWorkflowsOut,
    },
  }

  const contentDigest = computeCatalogDigest(corePayload)
  return {
    ...corePayload,
    contentDigest,
  }
}

export function buildCatalogManifest(catalog, options = {}) {
  let sourceRevision = options.sourceRevision || ''
  if (!sourceRevision) {
    try {
      sourceRevision = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()
    } catch {
      sourceRevision = 'unknown'
    }
  }
  return {
    schemaVersion: 1,
    catalogSchemaVersion: catalog.schemaVersion,
    catalogVersion: catalog.catalogVersion,
    contentDigest: catalog.contentDigest,
    workflowCount: catalog.workflows.length,
    metricCount: Object.keys(catalog.metrics).length,
    legacyWorkflowCount: Object.keys(catalog.compatibility?.legacyWorkflows || {}).length,
    sourceRevision,
    buildWorkflowRunId: process.env.GITHUB_RUN_ID || '',
    buildRunAttempt: process.env.GITHUB_RUN_ATTEMPT ? Number(process.env.GITHUB_RUN_ATTEMPT) : null,
    generatorVersion: GENERATOR_VERSION,
    releaseVersion: options.releaseVersion || '2.0.0',
    generatedAt: options.generatedAt || new Date().toISOString(),
  }
}

async function generateFromRepoRegistry(catalogVersion) {
  const server = await createServer({
    root: extRoot,
    logLevel: 'silent',
    server: { middlewareMode: true },
    appType: 'custom',
  })
  try {
    const regMod = await server.ssrLoadModule('/src/workflow/registry/registry.ts')
    const planMod = await server.ssrLoadModule('/src/telemetry/discovery/plan-builder.ts')
    const registry = regMod.buildWorkflowRegistry()
    return buildMeasurementCatalogFromRegistry(
      registry,
      planMod.resolveTelemetryPlan,
      planMod.workflowRecordToDiscoveryInput,
      { catalogVersion },
    )
  } finally {
    await server.close()
  }
}

function parseArg(args, flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

export function renderBundledIdentityModule(catalog) {
  return [
    '/**',
    ' * AUTO-GENERATED by `scripts/ci/generate-measurement-catalog.mjs`. DO NOT EDIT MANUALLY.',
    ' * Deterministic build-time identity matching `patmail-telemetry-server/app/catalog/measurement-catalog.json`.',
    ' * Zero dynamic timestamps, zero Git SHA, zero machine paths.',
    ' */',
    '',
    'export interface BundledMeasurementCatalogIdentity {',
    '  readonly schemaVersion: number',
    '  readonly catalogVersion: string',
    '  readonly catalogDigest: string',
    '  readonly extensionVersion: string',
    '  readonly generatorVersion: string',
    '}',
    '',
    'export const BUNDLED_MEASUREMENT_CATALOG_CORE = Object.freeze({',
    `  schemaVersion: ${Number(catalog.schemaVersion)},`,
    `  catalogVersion: ${JSON.stringify(String(catalog.catalogVersion))},`,
    `  catalogDigest: ${JSON.stringify(String(catalog.contentDigest))},`,
    `  generatorVersion: ${JSON.stringify(GENERATOR_VERSION)},`,
    '})',
    '',
    'export function getBundledMeasurementCatalogIdentity(extensionVersion = \'2.0.0\'): BundledMeasurementCatalogIdentity {',
    '  return {',
    '    schemaVersion: BUNDLED_MEASUREMENT_CATALOG_CORE.schemaVersion,',
    '    catalogVersion: BUNDLED_MEASUREMENT_CATALOG_CORE.catalogVersion,',
    '    catalogDigest: BUNDLED_MEASUREMENT_CATALOG_CORE.catalogDigest,',
    '    extensionVersion: extensionVersion || \'2.0.0\',',
    '    generatorVersion: BUNDLED_MEASUREMENT_CATALOG_CORE.generatorVersion,',
    '  }',
    '}',
    '',
  ].join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  const outPath = resolve(parseArg(args, '--output') || DEFAULT_OUT_PATH)
  const manifestPath = resolve(parseArg(args, '--manifest-out') || DEFAULT_MANIFEST_PATH)
  const identityOutPath = resolve(parseArg(args, '--identity-out') || DEFAULT_BUNDLED_IDENTITY_PATH)
  const baselinePath = resolve(parseArg(args, '--baseline') || outPath)
  const diffOutPath = parseArg(args, '--diff-out') ? resolve(parseArg(args, '--diff-out')) : undefined
  const catalogVersion = parseArg(args, '--catalog-version') || DEFAULT_CATALOG_VERSION
  const format = (parseArg(args, '--format') || 'json').toLowerCase()
  const checkMode = args.includes('--check')
  const diffMode = args.includes('--diff')
  const writeManifest = args.includes('--manifest-out') || (!checkMode && !diffMode)
  const writeIdentity = args.includes('--identity-out') || (!checkMode && !diffMode && !parseArg(args, '--output'))

  const catalog = await generateFromRepoRegistry(catalogVersion)
  const manifest = buildCatalogManifest(catalog)
  const expectedIdentityTs = renderBundledIdentityModule(catalog)

  if (checkMode || diffMode) {
    if (!existsSync(baselinePath)) {
      console.error(`[measurement-catalog] missing baseline catalog: ${baselinePath}`)
      process.exit(1)
    }
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
    const diff = diffMeasurementCatalogs(baseline, catalog)
    const rendered = format === 'markdown' ? formatCatalogDiffMarkdown(diff) : JSON.stringify(diff, null, 2) + '\n'
    if (diffOutPath) {
      mkdirSync(dirname(diffOutPath), { recursive: true })
      writeFileSync(diffOutPath, rendered, 'utf8')
    }
    if (diffMode) {
      process.stdout.write(rendered)
    }
    if (checkMode) {
      const actualDigest = computeCatalogDigest(baseline)
      const digestValid = Boolean(baseline.contentDigest) && baseline.contentDigest === actualDigest
      const contractEqual =
        baseline.schemaVersion === catalog.schemaVersion &&
        baseline.catalogVersion === catalog.catalogVersion &&
        baseline.contentDigest === catalog.contentDigest &&
        !diff.hasDifferences
      const checkIdentity = !parseArg(args, '--output') || args.includes('--identity-out')
      let identityValid = true
      if (checkIdentity) {
        if (!existsSync(identityOutPath)) {
          identityValid = false
          console.error(`[measurement-catalog] missing bundled identity module: ${identityOutPath}`)
        } else {
          const actualIdentityTs = readFileSync(identityOutPath, 'utf8')
          if (actualIdentityTs !== expectedIdentityTs) {
            identityValid = false
            console.error(`[measurement-catalog] bundled identity module drift detected: ${identityOutPath}`)
          }
        }
      }
      if (!digestValid || !contractEqual || !identityValid) {
        console.error(
          `[measurement-catalog] CHECK FAILED: digestValid=${digestValid} contractEqual=${contractEqual} identityValid=${identityValid} changes=${diff.summary.total}`,
        )
        if (!diffMode) {
          console.error(formatCatalogDiffMarkdown(diff))
        }
        process.exit(1)
      }
      console.log(
        `[measurement-catalog] CHECK PASSED: ${catalog.workflows.length} workflows, ${Object.keys(catalog.metrics).length} metrics, ${Object.keys(catalog.compatibility.legacyWorkflows).length} legacy aliases, digest=${catalog.contentDigest.slice(0, 12)}`,
      )
    }
    return
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8')
  if (writeIdentity) {
    mkdirSync(dirname(identityOutPath), { recursive: true })
    writeFileSync(identityOutPath, expectedIdentityTs, 'utf8')
  }
  if (writeManifest) {
    mkdirSync(dirname(manifestPath), { recursive: true })
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  }
  console.log(
    `[measurement-catalog] generated ${catalog.workflows.length} workflows, ${Object.keys(catalog.metrics).length} metrics, ${Object.keys(catalog.compatibility.legacyWorkflows).length} legacy aliases, digest=${catalog.contentDigest.slice(0, 12)} -> ${outPath}`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
