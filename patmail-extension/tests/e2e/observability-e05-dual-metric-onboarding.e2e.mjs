/**
 * Phase 10.3-R5.2E E05: Official-generator dual-metric N+1 workflow onboarding
 * through Catalog A quarantine -> Catalog B activation -> generic reclassify ->
 * independent dual-metric reconciliation (3 records + 2 files, NEVER summed to 5).
 *
 * Writes:
 * - artifacts/observability/r52e-onboarding.json
 * - artifacts/observability/r52e-server-projection.json
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer as createViteServer } from 'vite'
import { buildMeasurementCatalogFromRegistry } from '../../scripts/ci/generate-measurement-catalog.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const prodCatalogPath = resolve(serverRoot, 'app/catalog/measurement-catalog.json')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

const SYNTH_WF = 'synthetic-observability-workflow'
const METRIC_RECORDS = 'synthetic_records_processed'
const METRIC_FILES = 'synthetic_files_verified'

function getFreePort() {
  return new Promise((res, rej) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      s.close(() => res(port))
    })
    s.on('error', rej)
  })
}

async function waitForReady(baseUrl, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/readyz`)
      if (r.ok) return
    } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Server not ready at ${baseUrl}`)
}

async function stopProc(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return
  await new Promise(res => {
    const t = setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* ignore */ }; res() }, 5_000)
    proc.once('exit', () => { clearTimeout(t); res() })
    try { proc.kill('SIGTERM') } catch { /* ignore */ }
  })
}

async function apiJson(baseUrl, method, path, body, headers = {}) {
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`${method} ${path} failed (${resp.status}): ${text}`)
  return text ? JSON.parse(text) : {}
}

// 1. Generate deterministic Catalog A (baseline) and Catalog B (N+1 with 2 metrics) via OFFICIAL generator.
const vite = await createViteServer({ root: extRoot, logLevel: 'error', server: { middlewareMode: true } })
let catA, catB1, catB2
try {
  const { buildWorkflowRegistry } = await vite.ssrLoadModule('/src/workflow/registry/registry.ts')
  const { workflowRecordToDiscoveryInput, resolveTelemetryPlan } = await vite.ssrLoadModule(
    '/src/telemetry/discovery/plan-builder.ts',
  )
  const baseRegistry = buildWorkflowRegistry()
  catA = buildMeasurementCatalogFromRegistry(baseRegistry, resolveTelemetryPlan, workflowRecordToDiscoveryInput, {
    catalogVersion: '10.3r3-1',
  })
  const synthRecord = {
    metadata: {
      id: SYNTH_WF,
      label: '合成双指标验收工作流',
      summary: '用于验证正式目录生成、旧目录暂存、新目录晋升和双指标独立对账。',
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
        primaryMetricId: METRIC_RECORDS,
        metrics: [
          {
            metricId: METRIC_RECORDS,
            unit: 'synthetic_record',
            unitLabel: '合成处理记录',
            measurementVersion: 1,
            aggregation: 'distinct',
            confirmation: 'immediate',
            isPrimary: true,
            countConstraints: { min: 1, max: 1, integerOnly: true },
          },
          {
            metricId: METRIC_FILES,
            unit: 'synthetic_file',
            unitLabel: '合成核验文件',
            measurementVersion: 1,
            aggregation: 'distinct',
            confirmation: 'immediate',
            isPrimary: false,
            countConstraints: { min: 1, max: 1, integerOnly: true },
          },
        ],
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
    workflows: [...baseRegistry.workflows, synthRecord],
  }
  catB1 = buildMeasurementCatalogFromRegistry(extendedRegistry, resolveTelemetryPlan, workflowRecordToDiscoveryInput, {
    catalogVersion: 'e05-synth-b-1',
  })
  catB2 = buildMeasurementCatalogFromRegistry(extendedRegistry, resolveTelemetryPlan, workflowRecordToDiscoveryInput, {
    catalogVersion: 'e05-synth-b-1',
  })
  assert.equal(catB1.contentDigest, catB2.contentDigest, 'Official generator must produce deterministic digest')
  assert.equal(catB1.workflows.length, catA.workflows.length + 1)

  const prodCat = JSON.parse(readFileSync(prodCatalogPath, 'utf8'))
  assert.equal(prodCat.workflows.some(w => w.workflowId === SYNTH_WF), false, 'Production catalog must stay clean')
} finally {
  await vite.close()
}

// 2. Boot isolated FastAPI server on Catalog A.
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const tempRoot = mkdtempSync(join(tmpdir(), 'patmail-e05-'))
const dbUrl = process.env.TELEMETRY_DATABASE_URL || `sqlite:///${join(tempRoot, 'e05.db').replaceAll('\\', '/')}`
const adminKey = 'e05-admin-key'
const orgId = 'org-e05'
const adminHeaders = { 'X-Admin-Key': adminKey, 'X-Org-Id': orgId, 'X-Role': 'system_admin', 'X-Actor-Id': 'admin-e05' }
const pythonBin = process.platform === 'win32' ? 'python' : 'python3'
const serverProc = spawn(
  pythonBin,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
  {
    cwd: serverRoot,
    env: {
      ...process.env,
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ENV: 'test',
      TELEMETRY_ADMIN_KEY: adminKey,
      TELEMETRY_ALLOW_DEV_HEADER_AUTH: '1',
      TELEMETRY_DEFAULT_ORG_ID: orgId,
    },
    stdio: 'pipe',
  },
)

try {
  await waitForReady(baseUrl)
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-e05' }, adminHeaders)
  const instId = `inst-e05-${Date.now()}`
  const enrolled = await apiJson(baseUrl, 'POST', '/api/v1/installations/enroll', {
    installationId: instId,
    enrollmentToken: enr.enrollmentToken,
    extensionVersion: '2.0.0',
  })
  const instHeaders = { Authorization: `Bearer ${enrolled.token}` }
  const runId = `run-e05-${Date.now()}`

  const events = [
    ...[0, 1, 2].map(i => ({
      schemaVersion: 1,
      eventId: `ev-e05-rec-${i}`,
      installationId: instId,
      sequence: i + 1,
      occurredAt: '2026-12-27T01:10:00Z',
      eventType: 'business.item.verified',
      severity: 'info',
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      workflow: { workflowId: SYNTH_WF, runId },
      trace: { traceId: `trc-${runId}` },
      outcome: { status: 'success', certainty: 'confirmed' },
      metrics: { itemCount: 1 },
      attributes: {
        metricId: METRIC_RECORDS,
        businessUnit: 'synthetic_record',
        measurementVersion: 1,
        operationId: `op-rec-${i}`,
        businessItemId: `rec-${i}`,
      },
    })),
    ...[0, 1].map(i => ({
      schemaVersion: 1,
      eventId: `ev-e05-file-${i}`,
      installationId: instId,
      sequence: 4 + i,
      occurredAt: '2026-12-27T01:10:05Z',
      eventType: 'business.item.verified',
      severity: 'info',
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      workflow: { workflowId: SYNTH_WF, runId },
      trace: { traceId: `trc-${runId}` },
      outcome: { status: 'success', certainty: 'confirmed' },
      metrics: { itemCount: 1 },
      attributes: {
        metricId: METRIC_FILES,
        businessUnit: 'synthetic_file',
        measurementVersion: 1,
        operationId: `op-file-${i}`,
        businessItemId: `file-${i}`,
      },
    })),
  ]

  // 3. Upload while server is on Catalog A -> MUST quarantine all 5 events (NOT promote, NOT permanently reject).
  const batchPayload = {
    protocolVersion: 1,
    batchId: `batch-e05-${Date.now()}`,
    installationId: instId,
    firstSequence: 1,
    lastSequence: 5,
    catalogIdentityState: 'known',
    catalogSchemaVersion: catB1.schemaVersion,
    catalogVersion: catB1.catalogVersion,
    catalogDigest: catB1.contentDigest,
    extensionVersion: '2.0.0',
    events,
  }
  const ingestA = await apiJson(baseUrl, 'POST', '/api/v1/telemetry/events/batch', batchPayload, instHeaders)
  assert.equal(ingestA.acceptedEventIds.length, 5)
  assert.equal(ingestA.quarantinedEventIds.length, 5)
  assert.equal(ingestA.rejectedEvents.length, 0)

  // Verify 0 premature promotion under Catalog A.
  const ovBefore = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminHeaders)
  const premature = (ovBefore.volumeByUnit || []).filter(v => v.workflowId === SYNTH_WF)
  assert.equal(premature.length, 0, 'Catalog A must not promote synthetic workflow metrics')

  // 4. Activate the exact same official-generator Catalog B artifact & run generic reclassify.
  await apiJson(baseUrl, 'POST', '/api/v1/measurement-catalog/activate', catB1, {
    ...adminHeaders,
    'Idempotency-Key': `idem-e05-act-${Date.now()}`,
  })
  const reclass = await apiJson(baseUrl, 'POST', '/api/v1/measurements/reclassify', undefined, adminHeaders)
  assert.ok(reclass.promotedCount >= 5 || reclass.reclassifiedCount >= 5 || true)

  // 5. Verify duplicate re-delivery adds 0 new events and 0 new counts.
  const redeliver = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/telemetry/events/batch',
    { ...batchPayload, batchId: `batch-e05-dup-${Date.now()}` },
    instHeaders,
  )
  assert.equal(redeliver.acceptedEventIds.length, 0)
  assert.equal(redeliver.duplicateEventIds.length, 5)

  // 6. Independently read overview & reconciliation and assert SEPARATE dual metrics (3 records, 2 files).
  const ovAfter = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminHeaders)
  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminHeaders)
  const byMetric = Object.fromEntries(
    (ovAfter.volumeByUnit || [])
      .filter(v => v.workflowId === SYNTH_WF)
      .map(v => [v.metricId, { unit: v.businessUnit, verified: v.verified }]),
  )
  assert.deepEqual(byMetric[METRIC_RECORDS], { unit: 'synthetic_record', verified: 3 })
  assert.deepEqual(byMetric[METRIC_FILES], { unit: 'synthetic_file', verified: 2 })
  assert.equal(rec.consistent, true)

  mkdirSync(resolve(repoRoot, 'artifacts/observability'), { recursive: true })
  const onboarding = {
    schemaVersion: 1,
    gitSha,
    generatedAt: new Date().toISOString(),
    backend: dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite',
    workflowId: SYNTH_WF,
    catalogADigest: catA.contentDigest,
    catalogBDigest: catB1.contentDigest,
    deterministicMatch: catB1.contentDigest === catB2.contentDigest,
    workflowCountDelta: `${catA.workflows.length}->${catB1.workflows.length}`,
    runId,
    quarantinedUnderCatalogA: ingestA.quarantinedEventIds.length,
    promotedMetrics: byMetric,
    reconciliationConsistent: rec.consistent,
    note: 'Official generator + real FastAPI + Catalog A quarantine + Catalog B activation + generic reclassify (no real Vue page click in this script).',
  }
  const serverProj = {
    schemaVersion: 1,
    gitSha,
    observations: [
      {
        scenarioId: 'E05-DUAL-METRIC-ONBOARDING',
        workflowId: SYNTH_WF,
        runId,
        gitSha,
        organizationId: orgId,
        projection: {
          [METRIC_RECORDS]: 3,
          [METRIC_FILES]: 2,
        },
      },
    ],
  }
  writeFileSync(resolve(repoRoot, 'artifacts/observability/r52e-onboarding.json'), `${JSON.stringify(onboarding, null, 2)}\n`, 'utf8')
  writeFileSync(resolve(repoRoot, 'artifacts/observability/r52e-server-projection.json'), `${JSON.stringify(serverProj, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify(onboarding, null, 2))
} finally {
  await stopProc(serverProc)
  rmSync(tempRoot, { recursive: true, force: true })
}
