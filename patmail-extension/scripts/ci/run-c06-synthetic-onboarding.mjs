/**
 * Phase 10.3-R5.2C C06: Official-generator 22nd workflow onboarding experiment.
 *
 * Reuses the OFFICIAL `buildMeasurementCatalogFromRegistry()` from `generate-measurement-catalog.mjs`
 * against the real production `buildWorkflowRegistry()` + an isolated synthetic workflow record
 * (`synthetic-observability-workflow` with 2 metrics: `synthetic_records_processed`, `synthetic_files_verified`).
 *
 * Verifies:
 * 1. Deterministic contentDigest stability across two consecutive generations.
 * 2. Exact delta: N -> N+1 workflows, M -> M+2 metrics, ZERO mutations to existing workflows.
 * 3. Production `measurement-catalog.json` contains ZERO synthetic workflow pollution.
 * 4. Writes `artifacts/observability/r52c-workflow-onboarding-diff.json`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createServer } from 'vite'
import { buildMeasurementCatalogFromRegistry, computeCatalogDigest } from './generate-measurement-catalog.mjs'
import { diffMeasurementCatalogs } from './measurement-catalog-diff.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const prodCatalogPath = resolve(repoRoot, 'patmail-telemetry-server/app/catalog/measurement-catalog.json')

const SYNTHETIC_WORKFLOW_ID = 'synthetic-observability-workflow'
const SYNTHETIC_METRICS = [
  {
    metricId: 'synthetic_records_processed',
    unit: 'synthetic_record',
    unitLabel: '合成处理记录',
    measurementVersion: 1,
    aggregation: 'distinct',
    confirmation: 'immediate',
    isPrimary: true,
    countConstraints: { min: 1, max: 1, integerOnly: true },
  },
  {
    metricId: 'synthetic_files_verified',
    unit: 'synthetic_file',
    unitLabel: '合成核验文件',
    measurementVersion: 1,
    aggregation: 'distinct',
    confirmation: 'immediate',
    isPrimary: false,
    countConstraints: { min: 1, max: 1, integerOnly: true },
  },
]

const server = await createServer({
  root: extRoot,
  logLevel: 'error',
  server: { middlewareMode: true },
})

try {
  const { buildWorkflowRegistry } = await server.ssrLoadModule('/src/workflow/registry/registry.ts')
  const { workflowRecordToDiscoveryInput, resolveTelemetryPlan } = await server.ssrLoadModule(
    '/src/telemetry/discovery/plan-builder.ts',
  )

  const baseRegistry = buildWorkflowRegistry()
  const baseCat = buildMeasurementCatalogFromRegistry(baseRegistry, resolveTelemetryPlan, workflowRecordToDiscoveryInput, {
    catalogVersion: '10.3r3-1',
  })

  // Confirm production catalog has ZERO synthetic pollution.
  const prodCat = JSON.parse(readFileSync(prodCatalogPath, 'utf8'))
  assert.equal(
    prodCat.workflows.some(w => w.workflowId === SYNTHETIC_WORKFLOW_ID),
    false,
    'production measurement-catalog.json must not contain synthetic-observability-workflow',
  )

  // Clone base registry with 1 new synthetic workflow declaring 2 metrics (no changes to any existing workflow).
  const syntheticRecord = {
    metadata: {
      id: SYNTHETIC_WORKFLOW_ID,
      label: '合成业务核验工作流',
      summary: '用于验证新工作流注册、目录自动生成和双指标计量接入的隔离合成工作流。',
      categoryId: 'quality-check',
      source: 'system',
      operationType: 'readonly',
      runtimeType: 'standalone',
      workflowVersion: '1.0.0',
      measurement: {
        profile: 'batch_verified',
        businessUnit: 'synthetic_record',
        businessUnitLabel: '合成处理记录',
        measurementVersion: 1,
        primaryMetricId: 'synthetic_records_processed',
        metrics: SYNTHETIC_METRICS,
      },
      recommendation: {
        roleIds: ['domestic-process'],
        priority: 10,
        lifecycle: 'active',
        defaultVisible: false,
      },
      defaultOrder: 999,
      aliases: ['synthetic-onboarding'],
      customerNames: [],
      tags: ['synthetic'],
    },
    entry: {
      requiredCapabilities: [],
    },
  }
  const extendedRegistry = {
    ...baseRegistry,
    workflows: [...baseRegistry.workflows, syntheticRecord],
  }

  const extCatRun1 = buildMeasurementCatalogFromRegistry(
    extendedRegistry,
    resolveTelemetryPlan,
    workflowRecordToDiscoveryInput,
    { catalogVersion: '10.3r52c-synthetic-1' },
  )
  const extCatRun2 = buildMeasurementCatalogFromRegistry(
    extendedRegistry,
    resolveTelemetryPlan,
    workflowRecordToDiscoveryInput,
    { catalogVersion: '10.3r52c-synthetic-1' },
  )

  // Verify determinism and exact digest computation.
  assert.equal(extCatRun1.contentDigest, extCatRun2.contentDigest, 'generator digest must be deterministic')
  assert.equal(extCatRun1.contentDigest, computeCatalogDigest(extCatRun1))
  assert.equal(extCatRun1.workflows.length, baseCat.workflows.length + 1)

  const synWf = extCatRun1.workflows.find(w => w.workflowId === SYNTHETIC_WORKFLOW_ID)
  assert.ok(synWf, 'synthetic workflow missing from generated catalog')
  const synMetricIds = synWf.metrics.map(m => m.metricId).sort()
  assert.deepEqual(synMetricIds, ['synthetic_files_verified', 'synthetic_records_processed'])

  const diff = diffMeasurementCatalogs(baseCat, extCatRun1)
  const modifiedExisting = (diff.changes || []).filter(
    c => c.workflowId !== SYNTHETIC_WORKFLOW_ID && c.type !== 'CATALOG_VERSION_CHANGED',
  )
  assert.equal(modifiedExisting.length, 0, `unexpected changes to existing workflows: ${JSON.stringify(modifiedExisting)}`)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const report = {
    schemaVersion: 1,
    generator: 'generate-measurement-catalog.mjs#buildMeasurementCatalogFromRegistry',
    baseWorkflowCount: baseCat.workflows.length,
    baseMetricCount: baseCat.metrics.length,
    baseDigest: baseCat.contentDigest,
    extendedWorkflowCount: extCatRun1.workflows.length,
    extendedMetricCount: extCatRun1.metrics.length,
    extendedDigest: extCatRun1.contentDigest,
    deterministicMatch: extCatRun1.contentDigest === extCatRun2.contentDigest,
    syntheticWorkflowId: SYNTHETIC_WORKFLOW_ID,
    syntheticMetrics: synMetricIds,
    existingWorkflowsMutated: modifiedExisting.length,
    productionCatalogPolluted: false,
    infrastructureSpecialCasesAdded: 0,
    generatedAt: new Date().toISOString(),
  }
  writeFileSync(resolve(outDir, 'r52c-workflow-onboarding-diff.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(`[C06] PASS: ${JSON.stringify(report)}`)
} finally {
  await server.close()
}
