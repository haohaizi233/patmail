/**
 * Auto-generates the versioned trusted measurement catalog from the real Workflow Registry.
 * Zero hardcoded workflow lists: reads `buildWorkflowRegistry()` and `resolveTelemetryPlan()` via Vite SSR.
 *
 * Output: `patmail-telemetry-server/app/catalog/measurement-catalog.json`
 */
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createServer } from 'vite'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const outPath = resolve(repoRoot, 'patmail-telemetry-server/app/catalog/measurement-catalog.json')
const sourceRevision = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

const DEFAULT_OUTCOMES = ['detected', 'processed', 'pending', 'verified', 'failed', 'skipped', 'unknown']

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

const server = await createServer({
  root: extRoot,
  logLevel: 'silent',
  server: { middlewareMode: true },
  appType: 'custom',
})

let workflowsOut = []
const metricsOut = {}
try {
  const regMod = await server.ssrLoadModule('/src/workflow/registry/registry.ts')
  const planMod = await server.ssrLoadModule('/src/telemetry/discovery/plan-builder.ts')
  const registry = regMod.buildWorkflowRegistry()
  const resolvePlan = planMod.resolveTelemetryPlan
  const toInput = planMod.workflowRecordToDiscoveryInput

  for (const wf of registry.workflows) {
    const input = toInput(wf)
    const plan = resolvePlan(input)
    const wfMetrics = []
    for (const def of plan.metrics ?? []) {
      const aggregation = def.aggregation || 'sum'
      const confirmation = def.confirmation || 'immediate'
      const supportedVersions = [...new Set([1, Number(def.measurementVersion || 1)])].sort((a, b) => a - b)
      const isSingleOpDistinct =
        aggregation === 'distinct' && !def.metricId.startsWith('monthly_') && def.metricId !== 'default'
      const countConstraints = isSingleOpDistinct
        ? { min: 1, max: 1, integerOnly: true }
        : { min: 0, max: 100000, integerOnly: true }
      const entry = {
        metricId: def.metricId,
        unit: def.unit,
        unitLabel: def.unitLabel || def.unit,
        measurementVersion: Number(def.measurementVersion || 1),
        aggregation,
        confirmation,
        allowedOutcomes: DEFAULT_OUTCOMES,
        countConstraints,
        supportedVersions,
        deprecation: null,
      }
      wfMetrics.push(entry)
      const globalKey = `${plan.workflowId}::${def.metricId}`
      metricsOut[globalKey] = entry
    }
    // Always preserve backward-compatible legacy unit for billing/monthlyReport/hague if version evolved
    const primaryDef = wfMetrics.find(m => m.metricId === plan.primaryMetricId) ?? wfMetrics[0]
    workflowsOut.push({
      workflowId: String(plan.workflowId || wf.metadata?.id),
      workflowVersion: String(wf.metadata?.version || '1.0.0'),
      displayName: String(wf.metadata?.title || wf.id),
      categoryId: String(plan.categoryId || 'uncategorized'),
      measurementProfile: String(plan.profileId || 'batch-item'),
      measurementVersion: Number(primaryDef?.measurementVersion ?? plan.measurementVersion ?? 1),
      primaryMetricId: String(plan.primaryMetricId || wfMetrics[0]?.metricId || 'default'),
      metrics: wfMetrics,
    })
  }
} finally {
  await server.close()
}

workflowsOut = workflowsOut.sort((a, b) => a.workflowId.localeCompare(b.workflowId))

const corePayload = {
  schemaVersion: 1,
  catalogVersion: '10.3r1-1',
  sourceRevision,
  workflows: workflowsOut,
  metrics: metricsOut,
  compatibility: {
    allowLegacyMissingUnit: true,
    legacyStatusClassification: 'legacy_unclassified',
    legacyUnitsByWorkflow: {
      billing: ['billing_record'],
      monthlyReport: ['report_file'],
      hague: ['hague_case'],
    },
  },
}

const contentDigest = createHash('sha256').update(canonicalJson(corePayload)).digest('hex')
const finalCatalog = {
  ...corePayload,
  generatedAt: new Date().toISOString(),
  contentDigest,
}

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify(finalCatalog, null, 2) + '\n', 'utf8')
console.log(
  `[measurement-catalog] generated ${workflowsOut.length} workflows, ${Object.keys(metricsOut).length} metrics, digest=${contentDigest.slice(0, 12)} -> patmail-telemetry-server/app/catalog/measurement-catalog.json`,
)
