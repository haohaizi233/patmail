import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const repoRoot = resolve(import.meta.dirname, '../../..')
const serverDir = join(repoRoot, 'patmail-telemetry-server')
const webDist = join(repoRoot, 'patmail-observability-web/dist')
const outPath = join(repoRoot, 'artifacts/observability/phase12-2/22-real-api-e2e.json')
const pythonCmd = process.env.PYTHON_CMD || 'python'

function getGitSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

async function getFreePort() {
  return await new Promise((res, rej) => {
    const s = createServer()
    s.on('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      s.close(() => res(addr.port))
    })
  })
}

async function waitReady(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/readyz`)
      if (r.ok) return
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Telemetry server did not become ready at ${baseUrl}`)
}

async function api(baseUrl, method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const r = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 300)}`)
  return JSON.parse(text)
}

const tmpDir = await mkdtemp(join(tmpdir(), 'patmail-p122-e2e-'))
const dbPath = join(tmpDir, 'e2e.db')
const dbUrl = `sqlite:///${dbPath.replace(/\\/g, '/')}`
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const adminPassword = `E2ePass_${Date.now()}!`

const child = spawn(
  pythonCmd,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
  {
    cwd: serverDir,
    env: {
      ...process.env,
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ENV: 'test',
      TELEMETRY_ALLOW_PUBLIC_ENROLL: '1',
      TELEMETRY_STATIC_DIR: webDist,
      TELEMETRY_ANALYTICS_CACHE_ENABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
)

let browser = null
const consoleErrors = []
const pageErrors = []
const server5xx = []
let assertionCount = 0

try {
  await waitReady(baseUrl)

  // Bootstrap admin user in isolated SQLite DB
  execFileSync(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'p122-admin', '--org-id', 'org-default', '--password-stdin'],
    {
      cwd: serverDir,
      env: { ...process.env, TELEMETRY_DATABASE_URL: dbUrl },
      input: `${adminPassword}\n`,
    }
  )

  const login = await api(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'p122-admin',
    password: adminPassword,
  })
  const adminToken = login.token
  const enr = await api(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-ip' }, adminToken)
  const inst = await api(baseUrl, 'POST', '/api/v1/installations/enroll', {
    installationId: 'inst-p122-e2e',
    enrollmentToken: enr.enrollmentToken,
    extensionVersion: '2.2.0',
  })
  const instToken = inst.token

  // Upload batch with syncTrigger='retry', rootTrigger='manual'
  await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/events/batch',
    {
      protocolVersion: 1,
      batchId: 'batch-p122-1',
      installationId: 'inst-p122-e2e',
      firstSequence: 1,
      lastSequence: 2,
      syncTrigger: 'retry',
      rootTrigger: 'manual',
      syncSessionId: 'sync-e2e-1',
      policyRevision: 2,
      queueRemaining: 1,
      events: [
        {
          schemaVersion: 1,
          eventId: 'ev-p122-1',
          installationId: 'inst-p122-e2e',
          sequence: 1,
          occurredAt: '2026-12-28T04:05:00Z',
          eventType: 'workflow.started',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.2.0' },
          workflow: { workflowId: 'hague', categoryId: 'patent-application', runId: 'run-p122-1', attemptId: 'att-1' },
          trace: { traceId: 'trc-p122-1' },
          outcome: { status: 'started' },
        },
        {
          schemaVersion: 1,
          eventId: 'ev-p122-2',
          installationId: 'inst-p122-e2e',
          sequence: 2,
          occurredAt: '2026-12-28T04:05:05Z',
          eventType: 'workflow.completed',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.2.0' },
          workflow: { workflowId: 'hague', categoryId: 'patent-application', runId: 'run-p122-1', attemptId: 'att-1' },
          trace: { traceId: 'trc-p122-1' },
          outcome: { status: 'success', durationMs: 5000 },
        },
      ],
    },
    instToken
  )

  // Post-ACK sync session receipt
  await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/sync-sessions',
    {
      syncSessionId: 'sync-e2e-1',
      installationId: 'inst-p122-e2e',
      policyId: 'pol-e2e',
      policyRevision: 2,
      trigger: 'retry',
      rootTrigger: 'manual',
      windowDate: '2026-12-28',
      windowStart: '12:00',
      windowEnd: '14:00',
      windowTimezone: 'Asia/Shanghai',
      startedAt: '2026-12-28T04:05:00Z',
      completedAt: '2026-12-28T04:05:08Z',
      cohortHighWaterSeq: 2,
      cohortTargetCount: 2,
      cohortAckedCount: 2,
      cohortPendingCount: 0,
      cohortQuarantinedCount: 0,
      claimedCount: 2,
      acceptedCount: 2,
      duplicateCount: 0,
      permanentlyRejectedCount: 0,
      retryableRejectedCount: 0,
      pendingCount: 0,
      inFlightCount: 0,
      quarantinedCount: 0,
      deadLetterCount: 0,
      locallyAcknowledgedCount: 2,
      queueSnapshotStage: 'after_ack_commit',
      queueSnapshotAt: '2026-12-28T04:05:08Z',
      queueState: 'drained',
      result: 'synced',
    },
    instToken
  )

  // Seed failed policy state so alert evaluation triggers a real alert
  execFileSync(
    pythonCmd,
    [
      '-c',
      `import sqlite3; c=sqlite3.connect(r'${dbPath}'); c.execute("INSERT INTO installation_policy_states (organization_id, installation_id, applied_revision, target_revision, state, last_checked_at) VALUES ('org-default','inst-p122-e2e',1,2,'failed','2026-12-28T04:05:00Z')"); c.commit(); c.close()`,
    ],
    { cwd: serverDir }
  )
  const evalRes = await api(baseUrl, 'POST', '/api/v1/ops/alerts/evaluate', {}, adminToken)
  assert.ok(evalRes.triggered.includes('policy_apply_failure'), `expected policy_apply_failure, got ${JSON.stringify(evalRes)}`)
  assertionCount += 1

  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', err => pageErrors.push(err.message))
  page.on('response', res => {
    if (res.status() >= 500) server5xx.push(`${res.status()} ${res.url()}`)
  })

  await page.addInitScript(sess => {
    localStorage.setItem('patmail_obs_session_v1', JSON.stringify(sess))
  }, {
    token: adminToken,
    username: 'p122-admin',
    organizationId: 'org-default',
    roles: ['system_admin'],
    departmentIds: [],
    expiresAt: '2099-01-01T00:00:00Z',
  })

  // 1. Overview header alert bell -> drawer -> acknowledge real alert
  await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' })
  const alertBtn = page.locator('[data-testid="ops-alerts-button"]')
  await alertBtn.waitFor({ state: 'visible', timeout: 10000 })
  await alertBtn.click()
  await page.getByText('策略应用失败').waitFor({ state: 'visible', timeout: 10000 })
  assertionCount += 1
  await page.getByRole('button', { name: '确认' }).first().click()
  await page.getByText('acknowledged').waitFor({ state: 'visible', timeout: 10000 })
  assertionCount += 1
  await page.keyboard.press('Escape')

  // 2. Installations page -> detail drawer shows BOTH pre-send and post-ACK queue stages
  await page.goto(`${baseUrl}/#/installations`, { waitUntil: 'networkidle' })
  const detailBtn = page.locator('tbody tr button', { hasText: '详情' }).first()
  await detailBtn.waitFor({ state: 'visible', timeout: 10000 })
  await detailBtn.click()
  await page.getByText('ACK 提交后同步会话回执（最终队列证据）').waitFor({ state: 'visible', timeout: 10000 })
  assertionCount += 1
  await page.getByText('drained').first().waitFor({ state: 'visible', timeout: 10000 })
  assertionCount += 1
  const drawerText = await page.locator('body').innerText()
  assert.ok(drawerText.includes('retry'), 'Expected retry trigger visible in installation detail')
  assert.ok(drawerText.includes('manual'), 'Expected manual rootTrigger visible in installation detail')
  assertionCount += 2

  // 3. Reconciliation page -> 4-layer Data Quality & retention dry-run
  await page.goto(`${baseUrl}/#/reconciliation`, { waitUntil: 'networkidle' })
  await page.getByText('分层数据质量检查').waitFor({ state: 'visible', timeout: 10000 })
  await page.getByText('数据保留预演（只读 dry-run）').waitFor({ state: 'visible', timeout: 10000 })
  assertionCount += 2

  assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`)
  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`)
  assert.equal(server5xx.length, 0, `Server 5xx: ${server5xx.join('; ')}`)
  assertionCount += 3

  await mkdir(join(repoRoot, 'artifacts/observability/phase12-2'), { recursive: true })
  await writeFile(
    outPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        gitSha: getGitSha(),
        checkedAt: new Date().toISOString(),
        testType: 'real_api_e2e',
        assertionCount,
        skipped: 0,
        passed: true,
        status: 'PASS',
        expected: {
          alertTriggered: 'policy_apply_failure',
          alertAcknowledged: true,
          postAckQueueState: 'drained',
          rootTrigger: 'manual',
          consoleErrors: 0,
          server5xx: 0,
        },
        actual: {
          alertTriggered: evalRes.triggered,
          alertAcknowledged: true,
          postAckReceiptVisible: true,
          retryManualOriginVisible: true,
          reconciliationLayersVisible: true,
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length,
          server5xx: server5xx.length,
        },
      },
      null,
      2
    ) + '\n',
    'utf8'
  )
  console.log(`[phase12-2-e2e] PASS assertions=${assertionCount} -> ${outPath}`)
} finally {
  if (browser) await browser.close().catch(() => undefined)
  child.kill()
  await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
}
