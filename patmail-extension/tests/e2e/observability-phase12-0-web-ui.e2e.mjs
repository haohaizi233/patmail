import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { chromium } from 'playwright'

const evidenceDir = resolve(import.meta.dirname, '../../../artifacts/observability/phase12-0')

const webDist = resolve(import.meta.dirname, '../../../patmail-observability-web/dist')
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
}

const server = createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0]
  const filePath = join(webDist, path === '/' ? 'index.html' : path)
  try {
    const body = await readFile(filePath)
    res.writeHead(200, { 'content-type': MIME[extname(filePath)] || 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
})

await new Promise(r => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const baseUrl = `http://127.0.0.1:${port}`
const requestedRunGroups = []
const requestedTracePaths = []

const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  await page.addInitScript(() => {
    localStorage.setItem('patmail_obs_session_v1', JSON.stringify({
      token: 'mock-tok',
      userId: 'usr-1',
      organizationId: 'org-default',
      roles: ['system_admin'],
      departmentIds: [],
      expiresAt: '2099-01-01T00:00:00Z',
    }))
  })

  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url())
    const p = url.pathname
    if (p === '/api/v1/catalog/workflows') {
      return route.fulfill({ json: { items: [{ workflowId: 'patent-annuity-verification', displayName: '年费智能核查', categoryId: 'annuity' }] } })
    }
    if (p === '/api/v1/metrics/overview') {
      return route.fulfill({
        json: {
          reportTimezone: 'Asia/Shanghai',
          totalRuns: 25,
          pageVisitCount: 29,
          workflowCompletedCount: 15,
          workflowPartialCount: 5,
          workflowFailedCount: 4,
          noOpRunCount: 0,
          activeTerminals: 1,
          activeUsers: 0,
          identityMode: 'terminal_only',
          confirmedOperationCount: 3,
          measurementFactCount: 12,
          verifiedItems: 75,
          failedItems: 0,
          unknownItems: 0,
          confirmedSuccessRate: 1,
          volumeByUnit: [
            {
              workflowId: 'annuityCheck',
              businessUnit: 'annuity_item',
              measurementVersion: 1,
              metricId: 'annuity_verified',
              verified: 0,
              failed: 0,
              skipped: 10,
              pending: 0,
              unknown: 0,
            },
            {
              workflowId: 'publicationIntake',
              businessUnit: 'publication_notice',
              measurementVersion: 1,
              metricId: 'pub_verified',
              verified: 75,
              failed: 0,
              skipped: 1710,
              pending: 0,
              unknown: 0,
            },
          ],
          baselineWorkloadHours: null,
          estimatedSavedHours: null,
          totalInstallations: 5,
          syncedInstallations: 2,
          unsyncedInstallations: 3,
          lastDataSyncedAt: '2026-12-27T04:12:00Z',
          catalogSnapshotConsistent: true,
        },
      })
    }
    if (p === '/api/v1/metrics/workflows') {
      return route.fulfill({
        json: {
          items: [{
            workflowId: 'patent-annuity-verification',
            categoryId: 'annuity',
            runCount: 25,
            activeUsers: 0,
            verifiedItems: 0,
            failedItems: 0,
            unknownItems: 0,
            volumeByUnit: [],
            confirmedSuccessRate: null,
            avgDurationMs: 1000,
            p50DurationMs: 900,
            p95DurationMs: 1500,
            errorCount: 1,
          }],
        },
      })
    }
    if (p === '/api/v1/workflow-runs') {
      const grp = url.searchParams.get('runGroup') || 'all'
      requestedRunGroups.push(grp)
      const isCounted = grp === 'counted'
      return route.fulfill({
        json: {
          total: isCounted ? 25 : 64,
          allTotal: 64,
          runGroup: grp,
          groupCounts: { counted: 25, subflow: 0, orphan: 39, uncounted: 0 },
          limit: 25,
          offset: 0,
          items: [{
            installation_id: 'inst-2',
            run_id: isCounted ? 'run-counted-1' : 'run-orphan-1',
            workflow_id: 'patent-annuity-verification',
            extension_version: '2.0.0',
            status: 'success',
            started_at: '2026-12-27T04:00:00Z',
            duration_ms: 1200,
            item_verified: 1,
            item_failed: 0,
            item_unknown: 0,
            error_count: 0,
            has_wal_pending: 0,
            data_complete: isCounted ? 1 : 0,
            completeness_status: isCounted ? 'complete' : 'missing_start',
            run_group: isCounted ? 'counted' : 'orphan',
          }],
        },
      })
    }
    if (p === '/api/v1/errors') {
      return route.fulfill({
        json: {
          items: [
            {
              fingerprint: 'fp-fee-lookup',
              workflow_id: 'patent-annuity-verification',
              error_category: 'RATE_LIMITED',
              error_code: 'RATE_LIMITED',
              component_id: 'fee-lookup',
              status: 'open',
              occurrence_count: 1,
              eventCount: 1,
              affectedRunCount: 1,
              attributionEvidence: 'exact_fingerprint',
              sampleRuns: [{ installationId: 'inst-fee', runId: 'run-fee-1', workflowId: 'patent-annuity-verification', occurredAt: '2026-12-27T04:00:00Z' }],
              first_seen_at: '2026-12-27T04:00:00Z',
              last_seen_at: '2026-12-27T04:00:00Z',
              primary_version: '2.0.0',
              sample_run_id: 'run-fee-1',
              recoverable: 1,
            },
            {
              fingerprint: 'fp-notice-parse',
              workflow_id: 'patent-annuity-verification',
              error_category: 'RATE_LIMITED',
              error_code: 'RATE_LIMITED',
              component_id: 'notice-parse',
              status: 'open',
              occurrence_count: 1,
              eventCount: 1,
              affectedRunCount: 1,
              attributionEvidence: 'exact_fingerprint',
              sampleRuns: [{ installationId: 'inst-notice', runId: 'run-notice-2', workflowId: 'patent-annuity-verification', occurredAt: '2026-12-27T04:01:00Z' }],
              first_seen_at: '2026-12-27T04:01:00Z',
              last_seen_at: '2026-12-27T04:01:00Z',
              primary_version: '2.0.0',
              sample_run_id: 'run-notice-2',
              recoverable: 1,
            },
          ],
        },
      })
    }
    if (p.includes('/workflow-runs/') && p.endsWith('/spans')) {
      requestedTracePaths.push(p)
      return route.fulfill({ json: { items: [] } })
    }
    return route.fulfill({ json: { items: [] } })
  })

  await page.goto(baseUrl, { waitUntil: 'networkidle' })
  const runCard = page.getByTestId('kpi-effective-runs')
  await runCard.waitFor({ state: 'visible' })
  const runCardText = await runCard.textContent()
  assert.match(runCardText || '', /60%/)
  assert.match(runCardText || '', /20%/)
  assert.match(runCardText || '', /16%/)
  assert.match(runCardText || '', /1 次/)

  const idText = await page.getByTestId('kpi-identity').textContent()
  assert.match(idText || '', /未采集/)

  const verText = await page.getByTestId('kpi-verification-rate').textContent()
  assert.match(verText || '', /共 1\/2 组有可核验结果/)
  assert.match(verText || '', /75\/75/)
  assert.match(verText || '', /跳过 1710/)

  // Workflow table should show 未采集 instead of raw 0 when identityMode is terminal_only
  await page.getByRole('button', { name: '工作流效能' }).click()
  const wfTableText = await page.locator('table').first().textContent()
  assert.match(wfTableText || '', /未采集/)
  await page.getByRole('button', { name: '企业自动化总览' }).click()
  await runCard.waitFor({ state: 'visible' })

  // Click effective runs card -> defaults to runGroup=counted (25)
  const countedRes = page.waitForResponse(
    res => res.url().includes('/api/v1/workflow-runs') && res.url().includes('runGroup=counted'),
    { timeout: 5000 },
  )
  await runCard.click()
  await countedRes
  await page.getByTestId('run-group-counted').filter({ hasText: '25' }).waitFor({ state: 'visible', timeout: 5000 })
  assert.ok(requestedRunGroups.includes('counted'), `expected counted runGroup, got ${requestedRunGroups}`)
  assert.match((await page.getByTestId('run-group-counted').textContent()) || '', /25/)
  assert.match((await page.getByTestId('run-group-all').textContent()) || '', /64/)
  assert.match((await page.getByTestId('run-group-orphan').textContent()) || '', /39/)

  // Switch to all diagnostics -> requests runGroup=all
  const allRes = page.waitForResponse(
    res => res.url().includes('/api/v1/workflow-runs') && res.url().includes('runGroup=all'),
    { timeout: 5000 },
  )
  await page.getByTestId('run-group-all').click()
  await allRes
  assert.ok(requestedRunGroups.includes('all'), `expected all runGroup, got ${requestedRunGroups}`)

  // Navigate to errors -> verify distinct fingerprints & exact (installationId, runId) drilldown
  await page.getByRole('button', { name: /错误(聚类)?分析/ }).click()
  const feeRow = page.getByTestId('error-row-fee-lookup')
  const noticeRow = page.getByTestId('error-row-notice-parse')
  await feeRow.waitFor({ state: 'visible' })
  await noticeRow.waitFor({ state: 'visible' })
  assert.match((await feeRow.textContent()) || '', /run-fee-1/)
  assert.doesNotMatch((await feeRow.textContent()) || '', /run-notice-2/)
  assert.match((await noticeRow.textContent()) || '', /run-notice-2/)

  const traceRes = page.waitForResponse(
    res => res.url().includes('/api/v1/installations/inst-notice/workflow-runs/run-notice-2/spans'),
    { timeout: 5000 },
  )
  await noticeRow.getByRole('button', { name: 'run-notice-2' }).click()
  await traceRes
  assert.ok(
    requestedTracePaths.includes('/api/v1/installations/inst-notice/workflow-runs/run-notice-2/spans'),
    `unexpected trace paths: ${requestedTracePaths.join(', ')}`,
  )
  await mkdir(evidenceDir, { recursive: true })
  await writeFile(
    join(evidenceDir, 'web-ui-dashboard.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        gitSha: process.env.GITHUB_SHA || 'local',
        environment: process.env.CI ? 'ci' : 'local',
        assertions: {
          overviewShareBreakdown: true,
          multiUnitOrderInvariantSummary: true,
          workflowIdentityUncollectedLabel: true,
          runGroupDrilldown: requestedRunGroups,
          errorFingerprintTracePaths: requestedTracePaths,
        },
        unverifiedBoundaries: ['uses_mocked_api_routes_for_deterministic_ui_assertions'],
        passed: true,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
  console.log('Phase 12.0 Web UI DOM/click E2E PASSED:', { requestedRunGroups, requestedTracePaths })
} finally {
  await browser.close()
  server.close()
}
