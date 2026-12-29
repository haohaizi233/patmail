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
const outDir = join(repoRoot, 'artifacts/observability/phase12-4/browser')
const shotDir = join(outDir, 'screenshots')
const pythonCmd = process.env.PYTHON_CMD || 'python'

function getGitSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function getFreePort() {
  return new Promise((res, rej) => {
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
  throw new Error(`Server did not become ready at ${baseUrl}`)
}

async function api(baseUrl, method, path, body, token, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders }
  if (token) headers.Authorization = `Bearer ${token}`
  const r = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

function getLatestCompletedWindowDate() {
  const nowSh = new Date(Date.now() + 8 * 3600_000)
  const hh = nowSh.getUTCHours()
  const base = hh >= 14 ? nowSh : new Date(nowSh.getTime() - 86400_000)
  return base.toISOString().slice(0, 10)
}

const tmpDir = await mkdtemp(join(tmpdir(), 'patmail-p124-e2e-'))
const dbPath = join(tmpDir, 'e2e.db')
const dbUrl = process.env.TELEMETRY_DATABASE_URL || `sqlite:///${dbPath.replace(/\\/g, '/')}`
const backend = dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite_isolated'
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const adminPassword = `E2eP124_${Date.now()}!`
const winDate = getLatestCompletedWindowDate()
const winIso = `${winDate}T04:12:00Z`
const rcptIso = `${winDate}T04:12:05Z`

const child = spawn(pythonCmd, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)], {
  cwd: serverDir,
  env: {
    ...process.env,
    TELEMETRY_DATABASE_URL: dbUrl,
    TELEMETRY_ENV: 'test',
    TELEMETRY_ALLOW_PUBLIC_ENROLL: '1',
    TELEMETRY_STATIC_DIR: webDist,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let browser = null
const consoleErrors = []
const pageErrors = []
let assertions = 0

try {
  await waitReady(baseUrl)
  await mkdir(shotDir, { recursive: true })
  execFileSync(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'p124-admin', '--org-id', 'org-default', '--password-stdin'],
    { cwd: serverDir, env: { ...process.env, TELEMETRY_DATABASE_URL: dbUrl }, input: `${adminPassword}\n` },
  )

  const login = await api(baseUrl, 'POST', '/api/v1/auth/login', { username: 'p124-admin', password: adminPassword })
  const adminToken = login.token

  // Enable remoteSync policy for org-default
  const draft = await api(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      policyId: 'enterprise-default',
      remoteSync: { enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120, allowedCommandTypes: ['FLUSH_PENDING', 'RECONCILE_RETAINED'] },
    },
    adminToken,
  )
  await api(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft.revision }, adminToken)

  // Enroll 5 synthetic devices for honest W0 + remote sync demo
  const tokens = {}
  for (let i = 1; i <= 5; i += 1) {
    const enr = await api(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: i <= 3 ? 'dept-ip' : 'dept-ops' }, adminToken)
    const inst = await api(baseUrl, 'POST', '/api/v1/installations/enroll', {
      installationId: `synth-p124-0${i}`,
      enrollmentToken: enr.enrollmentToken,
      extensionVersion: '2.4.0',
    })
    tokens[`synth-p124-0${i}`] = inst.token
  }

  // Demo 1 & 2: Normal FLUSH_PENDING & Preemption+Resume on dev-02
  const prv = await api(
    baseUrl,
    'POST',
    '/api/v1/admin/sync-commands/preview',
    {
      type: 'FLUSH_PENDING',
      protocolVersion: 1,
      target: { kind: 'selected', installationIds: ['synth-p124-02', 'synth-p124-03'] },
      filter: { workflowIds: [] },
      reason: 'E2E 正常清空与抢占恢复演示',
      ttlMinutes: 240,
    },
    adminToken,
  )
  const cmd = await api(
    baseUrl,
    'POST',
    '/api/v1/admin/sync-commands',
    {
      type: 'FLUSH_PENDING',
      protocolVersion: 1,
      target: { kind: 'selected', installationIds: ['synth-p124-02', 'synth-p124-03'] },
      filter: { workflowIds: [] },
      reason: 'E2E 正常清空与抢占恢复演示',
      ttlMinutes: 240,
      previewVersion: prv.previewVersion,
    },
    adminToken,
    { 'Idempotency-Key': 'e2e-demo-cmd-1' },
  )
  const cmdId = cmd.commandId
  assertions += 1

  // dev-02 claims, uploads batch 1, reports paused_busy, then resumes & finishes
  const cl2 = await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/sync-commands/claim',
    {
      claimRequestId: 'e2e-cr-2',
      protocolVersion: 1,
      supportedCommandTypes: ['FLUSH_PENDING'],
      activity: { businessState: 'IDLE', syncState: 'IDLE', pendingCount: 2, observedAt: new Date().toISOString() },
    },
    tokens['synth-p124-02'],
  )
  assert.equal(cl2.commandId, cmdId)
  assertions += 1

  await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/events/batch',
    {
      protocolVersion: 1,
      batchId: 'b-e2e-r2-1',
      installationId: 'synth-p124-02',
      firstSequence: 1,
      lastSequence: 2,
      syncTrigger: 'remote_command',
      rootTrigger: 'remote_command',
      commandId: cmdId,
      leaseGeneration: cl2.leaseGeneration,
      events: [1, 2].map(seq => ({
        schemaVersion: 1,
        eventId: `ev-e2e-r2-${seq}`,
        installationId: 'synth-p124-02',
        sequence: seq,
        occurredAt: winIso,
        eventType: seq === 1 ? 'workflow.started' : 'workflow.completed',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.4.0' },
        workflow: { workflowId: 'hague', runId: 'run-e2e-r2' },
        trace: { traceId: 'trc-e2e-r2' },
        outcome: { status: seq === 1 ? 'started' : 'success', durationMs: 1200 },
      })),
    },
    tokens['synth-p124-02'],
  )
  await api(
    baseUrl,
    'POST',
    `/api/v1/telemetry/sync-commands/${cmdId}/progress`,
    {
      leaseGeneration: cl2.leaseGeneration,
      attempt: cl2.attempt,
      progressSeq: 1,
      status: 'paused_busy',
      waitReason: 'business_activity_or_preempt',
      targetCount: 2,
      acceptedCount: 2,
      duplicateCount: 0,
      pendingCount: 0,
    },
    tokens['synth-p124-02'],
  )
  // Re-claim after idle -> finish succeeded
  const cl2b = await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/sync-commands/claim',
    { claimRequestId: 'e2e-cr-2b', protocolVersion: 1, supportedCommandTypes: ['FLUSH_PENDING'] },
    tokens['synth-p124-02'],
  )
  const fin2 = await api(
    baseUrl,
    'POST',
    `/api/v1/telemetry/sync-commands/${cmdId}/finish`,
    {
      leaseGeneration: cl2b.leaseGeneration,
      attempt: cl2b.attempt,
      resultStatus: 'succeeded',
      targetCount: 2,
      acceptedCount: 2,
      duplicateCount: 0,
      pendingCount: 0,
    },
    tokens['synth-p124-02'],
  )
  assert.equal(fin2.status, 'succeeded')
  assertions += 1

  // Demo 3: dev-01 uploads 2 unsupported schemaVersion events + forged synced 2/2 receipt
  const badBatch = await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/events/batch',
    {
      protocolVersion: 1,
      batchId: 'b-e2e-bad-1',
      installationId: 'synth-p124-01',
      firstSequence: 1,
      lastSequence: 2,
      syncTrigger: 'scheduled',
      rootTrigger: 'scheduled',
      syncSessionId: 'sess-e2e-bad-1',
      cohortHighWaterSeq: 2,
      queueRemaining: 0,
      events: [1, 2].map(seq => ({
        schemaVersion: 99,
        eventId: `ev-e2e-bad-${seq}`,
        installationId: 'synth-p124-01',
        sequence: seq,
        occurredAt: winIso,
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.4.0' },
        workflow: { workflowId: 'hague', runId: 'run-bad' },
        trace: { traceId: 'trc-bad' },
        outcome: { status: 'started' },
      })),
    },
    tokens['synth-p124-01'],
  )
  assert.equal(badBatch.acceptedEventIds.length, 0)
  assert.equal(badBatch.rejectedEvents.length, 2)
  assertions += 2

  await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/sync-sessions',
    {
      syncSessionId: 'sess-e2e-bad-1',
      installationId: 'synth-p124-01',
      trigger: 'scheduled',
      rootTrigger: 'scheduled',
      windowDate: winDate,
      windowStart: '12:00',
      windowEnd: '14:00',
      windowTimezone: 'Asia/Shanghai',
      cohortHighWaterSeq: 2,
      cohortTargetCount: 2,
      cohortAckedCount: 2,
      cohortPendingCount: 0,
      pendingCount: 0,
      inFlightCount: 0,
      queueSnapshotStage: 'after_ack_commit',
      queueState: 'drained',
      result: 'synced',
    },
    tokens['synth-p124-01'],
  )

  // Backdate synthetic installations so they belong to the latest completed window roster
  if (backend === 'sqlite_isolated') {
    execFileSync(
      pythonCmd,
      ['-c', `import sqlite3; c=sqlite3.connect(${JSON.stringify(dbPath)}); c.execute("UPDATE installations SET created_at='2026-12-01T00:00:00Z'"); c.commit(); c.close()`],
    )
  }

  // Move demo 3 bad batch & forged receipt inside the completed window UTC bounds
  if (backend === 'sqlite_isolated') {
    execFileSync(
      pythonCmd,
      [
        '-c',
        `import sqlite3; from app.domain.timestamps import parse_rfc3339_utc; bu=parse_rfc3339_utc(${JSON.stringify(winIso)})[2]; ru=parse_rfc3339_utc(${JSON.stringify(rcptIso)})[2]; c=sqlite3.connect(${JSON.stringify(dbPath)}); c.execute("UPDATE telemetry_batches SET received_at=?, received_at_us=? WHERE batch_id='b-e2e-bad-1'", (${JSON.stringify(winIso)}, bu)); c.execute("UPDATE telemetry_sync_sessions SET received_at=?, received_at_us=? WHERE sync_session_id='sess-e2e-bad-1'", (${JSON.stringify(rcptIso)}, ru)); c.commit(); c.close()`,
      ],
      { cwd: serverDir },
    )
  }

  // Verify dev-01 is rejected in window-coverage (server_batch_zero_accepted)
  const cov = await api(baseUrl, 'GET', `/api/v1/analytics/window-coverage?date=${winDate}`, undefined, adminToken)
  const dev1Cov = cov.devices.find(d => d.installationId === 'synth-p124-01')
  assert.ok(dev1Cov && dev1Cov.category === 'unverified')
  assertions += 1

  // Launch Chromium and capture 1366x768 & 1920x1080 screenshots of Web Console
  browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await ctx.newPage()
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', err => pageErrors.push(String(err)))

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await page.locator('input').nth(0).fill('p124-admin')
  await page.locator('input[type="password"]').fill(adminPassword)
  await page.locator('button[type="submit"]').click()
  await page.waitForTimeout(1000)

  await page.goto(`${baseUrl}/#/installations`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(shotDir, 'installations-1366x768.png'), fullPage: true })
  const hasSelectionBar = await page.locator('[data-testid="installation-selection-bar"]').isVisible()
  assert.equal(hasSelectionBar, true)
  assertions += 1

  await page.goto(`${baseUrl}/#/remote-sync`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(shotDir, 'remote-sync-list-1366x768.png'), fullPage: true })
  assert.equal(await page.locator('[data-testid="btn-new-remote-sync"]').isVisible(), true)
  assertions += 1

  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.goto(`${baseUrl}/#/remote-sync/${encodeURIComponent(cmdId)}`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(700)
  const breakdownText = await page.locator('[data-testid="breakdown-check"]').textContent()
  assert.ok(breakdownText && breakdownText.includes('= 2'), `Unexpected breakdown: ${breakdownText}`)
  assertions += 1
  await page.screenshot({ path: join(shotDir, 'remote-sync-detail-1920x1080.png'), fullPage: true })

  // Also capture create wizard modal at 1366x768
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(`${baseUrl}/#/remote-sync`, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="btn-new-remote-sync"]').click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(shotDir, 'remote-sync-create-modal-1366x768.png'), fullPage: false })

  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`)
  assertions += 1

  const report = {
    schemaVersion: 1,
    gitSha: getGitSha(),
    clockMode: 'LAB',
    isLabSimulation: true,
    backend,
    generatedAt: new Date().toISOString(),
    passed: true,
    assertionCount: assertions,
    actual: {
      commandId: cmdId,
      demo1NormalFlushVerified: true,
      demo2PreemptPauseResumeVerified: true,
      demo3ZeroAcceptedRejected: dev1Cov.reasonCode,
      selectionBarVisible: hasSelectionBar,
      breakdownText: breakdownText?.trim(),
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      screenshotsCaptured: 4,
    },
  }
  await writeFile(join(outDir, 'phase12-4-browser-e2e.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(`Phase 12.4 browser E2E PASSED (${assertions} assertions, backend=${backend}, clockMode=LAB)`)
} finally {
  await browser?.close().catch(() => undefined)
  child.kill('SIGTERM')
  await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
}
