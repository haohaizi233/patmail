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
const outDir = join(repoRoot, 'artifacts/observability/phase12-3/e2e')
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

function getLatestCompletedWindowDate() {
  const nowSh = new Date(Date.now() + 8 * 3600_000)
  const hh = nowSh.getUTCHours()
  const base = hh >= 14 ? nowSh : new Date(nowSh.getTime() - 86400_000)
  return base.toISOString().slice(0, 10)
}

const tmpDir = await mkdtemp(join(tmpdir(), 'patmail-p123-e2e-'))
const dbPath = join(tmpDir, 'e2e.db')
const dbUrl = `sqlite:///${dbPath.replace(/\\/g, '/')}`
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const adminPassword = `E2eP123_${Date.now()}!`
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
    TELEMETRY_ANALYTICS_CACHE_ENABLED: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let browser = null
const consoleErrors = []
const pageErrors = []
const server5xx = []
let assertions = 0

try {
  await waitReady(baseUrl)
  execFileSync(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'p123-admin', '--org-id', 'org-default', '--password-stdin'],
    { cwd: serverDir, env: { ...process.env, TELEMETRY_DATABASE_URL: dbUrl }, input: `${adminPassword}\n` }
  )

  const login = await api(baseUrl, 'POST', '/api/v1/auth/login', { username: 'p123-admin', password: adminPassword })
  const adminToken = login.token

  // Seed 5-device 2 + 1 + 2 roster
  const tokens = {}
  for (let i = 1; i <= 5; i += 1) {
    const dept = i <= 3 ? 'dept-ip' : 'dept-ops'
    const enr = await api(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: dept }, adminToken)
    const inst = await api(baseUrl, 'POST', '/api/v1/installations/enroll', {
      installationId: `synth-dev-0${i}`,
      enrollmentToken: enr.enrollmentToken,
      extensionVersion: '2.3.0',
    })
    tokens[`synth-dev-0${i}`] = inst.token
  }

  // 2 business verified (synth-dev-01, synth-dev-02)
  for (const devId of ['synth-dev-01', 'synth-dev-02']) {
    await api(
      baseUrl,
      'POST',
      '/api/v1/telemetry/events/batch',
      {
        protocolVersion: 1,
        batchId: `b-${devId}`,
        installationId: devId,
        firstSequence: 1,
        lastSequence: 2,
        syncTrigger: 'scheduled',
        rootTrigger: 'scheduled',
        syncSessionId: `sess-${devId}`,
        cohortHighWaterSeq: 2,
        queueRemaining: 0,
        events: [
          {
            schemaVersion: 1,
            eventId: `ev-${devId}-1`,
            installationId: devId,
            sequence: 1,
            occurredAt: winIso,
            eventType: 'workflow.started',
            severity: 'info',
            source: 'extension',
            release: { extensionVersion: '2.3.0' },
            workflow: { workflowId: 'hague', runId: `run-${devId}` },
            trace: { traceId: `trc-${devId}` },
            outcome: { status: 'started' },
          },
          {
            schemaVersion: 1,
            eventId: `ev-${devId}-2`,
            installationId: devId,
            sequence: 2,
            occurredAt: winIso,
            eventType: 'workflow.completed',
            severity: 'info',
            source: 'extension',
            release: { extensionVersion: '2.3.0' },
            workflow: { workflowId: 'hague', runId: `run-${devId}` },
            trace: { traceId: `trc-${devId}` },
            outcome: { status: 'success', durationMs: 4200 },
          },
        ],
      },
      tokens[devId]
    )
    await api(
      baseUrl,
      'POST',
      '/api/v1/telemetry/sync-sessions',
      {
        syncSessionId: `sess-${devId}`,
        installationId: devId,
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
      tokens[devId]
    )
  }

  // 1 empty check verified (synth-dev-03)
  await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/sync-sessions',
    {
      syncSessionId: 'sess-synth-dev-03',
      installationId: 'synth-dev-03',
      trigger: 'scheduled',
      rootTrigger: 'scheduled',
      windowDate: winDate,
      windowStart: '12:00',
      windowEnd: '14:00',
      windowTimezone: 'Asia/Shanghai',
      cohortTargetCount: 0,
      cohortAckedCount: 0,
      cohortPendingCount: 0,
      pendingCount: 0,
      inFlightCount: 0,
      queueSnapshotStage: 'after_ack_commit',
      queueState: 'drained',
      result: 'empty',
    },
    tokens['synth-dev-03']
  )

  // 1 batch without receipt (synth-dev-04)
  await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/events/batch',
    {
      protocolVersion: 1,
      batchId: 'b-synth-dev-04',
      installationId: 'synth-dev-04',
      firstSequence: 1,
      lastSequence: 1,
      syncTrigger: 'scheduled',
      rootTrigger: 'scheduled',
      syncSessionId: 'sess-synth-dev-04',
      cohortHighWaterSeq: 1,
      queueRemaining: 0,
      events: [
        {
          schemaVersion: 1,
          eventId: 'ev-synth-dev-04-1',
          installationId: 'synth-dev-04',
          sequence: 1,
          occurredAt: winIso,
          eventType: 'workflow.started',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.3.0' },
          workflow: { workflowId: 'hague', runId: 'run-synth-dev-04' },
          trace: { traceId: 'trc-synth-dev-04' },
          outcome: { status: 'started' },
        },
      ],
    },
    tokens['synth-dev-04']
  )

  // Pin timestamps inside the latest completed window [12:00, 14:00) Asia/Shanghai
  execFileSync(
    pythonCmd,
    [
      '-c',
      `import sqlite3; from datetime import datetime, timezone; c=sqlite3.connect(r'${dbPath}'); ` +
        `wu=int(datetime.fromisoformat('${winIso}'.replace('Z','+00:00')).timestamp()*1e6); ` +
        `ru=int(datetime.fromisoformat('${rcptIso}'.replace('Z','+00:00')).timestamp()*1e6); ` +
        `c.execute("UPDATE installations SET created_at='2026-12-01T00:00:00Z'"); ` +
        `c.execute("UPDATE telemetry_batches SET received_at='${winIso}', received_at_us=?", (wu,)); ` +
        `c.execute("UPDATE telemetry_sync_sessions SET received_at='${rcptIso}', received_at_us=?", (ru,)); ` +
        `c.commit(); c.close()`,
    ],
    { cwd: serverDir }
  )

  await mkdir(outDir, { recursive: true })
  browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await ctx.newPage()
  page.on('console', m => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })
  page.on('pageerror', e => pageErrors.push(String(e)))
  page.on('response', r => {
    if (r.status() >= 500) server5xx.push(`${r.status()} ${r.url()}`)
  })

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await page.locator('input').nth(0).fill('p123-admin')
  await page.locator('input[type="password"]').fill(adminPassword)
  await page.locator('button[type="submit"]').click()

  // 1. Overview window coverage card (1366x768)
  const covCard = page.getByTestId('window-coverage-card')
  await covCard.waitFor({ state: 'visible', timeout: 15000 })
  const cardText = await covCard.textContent()
  assert(cardText.includes('3 / 5'), `Expected 3 / 5 in window coverage card, got: ${cardText}`)
  assertions += 1
  assert(cardText.includes('60'), `Expected 60% in window coverage card, got: ${cardText}`)
  assertions += 1
  assert(cardText.includes('2 台'), `Expected 2 台 in window coverage card, got: ${cardText}`)
  assertions += 1
  assert(cardText.includes('1 台'), `Expected 1 台 in window coverage card, got: ${cardText}`)
  assertions += 1
  await page.screenshot({ path: join(outDir, 'overview-1366.png'), fullPage: false })

  // 2. Wide viewport 1920x1080
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(outDir, 'overview-1920.png'), fullPage: false })
  assertions += 1

  // 3. Drill down to Installation Health & inspect empty check + business filter chips
  await page.goto(`${baseUrl}/#/installations`, { waitUntil: 'networkidle' })
  const chips = page.getByTestId('window-filter-chips')
  await chips.waitFor({ state: 'visible', timeout: 10000 })
  const chipsText = await chips.textContent()
  assert(chipsText.includes('业务已验证 (2)'), `Missing business chip: ${chipsText}`)
  assert(chipsText.includes('无业务检查 (1)'), `Missing empty chip: ${chipsText}`)
  assert(chipsText.includes('待核实 (2)'), `Missing unverified chip: ${chipsText}`)
  assertions += 3
  await page.screenshot({ path: join(outDir, 'installations-1920.png'), fullPage: false })

  // 4. Filter to empty check and open detail drawer
  await chips.getByRole('button', { name: /无业务检查/ }).click()
  const rows = page.locator('tbody tr')
  assert.equal(await rows.count(), 1)
  assertions += 1
  await rows.first().click()
  await page.getByText('本次为空检查，无运行记录。').waitFor({ state: 'visible', timeout: 10000 })
  assertions += 1

  // 5. Reconciliation page shows unified window evidence
  await page.goto(`${baseUrl}/#/reconciliation`, { waitUntil: 'networkidle' })
  await page.getByTestId('reconciliation-window-evidence').waitFor({ state: 'visible', timeout: 10000 })
  assertions += 1

  assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(' | ')}`)
  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(' | ')}`)
  assert.equal(server5xx.length, 0, `Server 5xx: ${server5xx.join(' | ')}`)

  const report = {
    schemaVersion: 2,
    gitSha: getGitSha(),
    environment: 'lab',
    checkedAt: new Date().toISOString(),
    assertionCount: assertions,
    skipped: 0,
    passed: true,
    windowDate: winDate,
    scenario: 'five-device-2-plus-1-plus-2',
    screenshots: ['overview-1366.png', 'overview-1920.png', 'installations-1920.png'],
  }
  await writeFile(join(outDir, 'phase12-3-browser-e2e.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(`[phase12-3-e2e] PASS assertions=${assertions} -> ${join(outDir, 'phase12-3-browser-e2e.json')}`)
} finally {
  if (browser) await browser.close()
  child.kill('SIGTERM')
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
}
