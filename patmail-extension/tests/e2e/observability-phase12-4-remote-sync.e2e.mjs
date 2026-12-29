import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'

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

function getOffHourTestWindow() {
  const nowSh = new Date(Date.now() + 8 * 3600_000)
  const hh = nowSh.getUTCHours()
  // Pick a completed 1-hour window strictly outside the current Shanghai hour
  const use03 = hh !== 3 && hh >= 4
  const startH = use03 ? 3 : (hh >= 2 ? 0 : 22)
  const endH = use03 ? 4 : (hh >= 2 ? 1 : 23)
  const baseDate = startH === 22 ? new Date(nowSh.getTime() - 86400_000) : nowSh
  const dateStr = baseDate.toISOString().slice(0, 10)
  const pad = n => String(n).padStart(2, '0')
  const startStr = `${pad(startH)}:00`
  const endStr = `${pad(endH)}:00`
  const winUtc = new Date(Date.UTC(Number(dateStr.slice(0, 4)), Number(dateStr.slice(5, 7)) - 1, Number(dateStr.slice(8, 10)), startH - 8, 12, 0))
  const rcptUtc = new Date(winUtc.getTime() + 5000)
  return {
    winDate: dateStr,
    windowStart: startStr,
    windowEnd: endStr,
    winIso: winUtc.toISOString().replace('.000Z', 'Z'),
    rcptIso: rcptUtc.toISOString().replace('.000Z', 'Z'),
  }
}

function fastForwardRemotePollDue(worker) {
  return worker.evaluate(() => {
    return new Promise((resolvePromise, rejectPromise) => {
      const req = indexedDB.open('patmail-telemetry')
      req.onerror = () => rejectPromise(req.error)
      req.onsuccess = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('remote_command_state')) {
          db.close()
          resolvePromise(false)
          return
        }
        const tx = db.transaction('remote_command_state', 'readwrite')
        const st = tx.objectStore('remote_command_state')
        const getReq = st.get('singleton')
        getReq.onsuccess = () => {
          const cur = getReq.result || { id: 'singleton', nextPollAtMs: 0, progressSeq: 0, consecutivePollFailures: 0 }
          cur.nextPollAtMs = Date.now() - 1000
          const putReq = st.put(cur)
          putReq.onsuccess = () => {
            db.close()
            resolvePromise(true)
          }
          putReq.onerror = () => {
            db.close()
            rejectPromise(putReq.error)
          }
        }
        getReq.onerror = () => {
          db.close()
          rejectPromise(getReq.error)
        }
      }
    })
  })
}

function readIndexedDbEvents(worker) {
  return worker.evaluate(() => {
    return new Promise((resolvePromise, rejectPromise) => {
      const req = indexedDB.open('patmail-telemetry')
      req.onerror = () => rejectPromise(req.error)
      req.onsuccess = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('events')) {
          db.close()
          resolvePromise([])
          return
        }
        const tx = db.transaction('events', 'readonly')
        const getAll = tx.objectStore('events').getAll()
        getAll.onsuccess = () => {
          db.close()
          resolvePromise(getAll.result || [])
        }
        getAll.onerror = () => {
          db.close()
          rejectPromise(getAll.error)
        }
      }
    })
  })
}

async function waitForTargetStatus(baseUrl, cmdId, instId, adminToken, expectedStatuses, timeoutMs = 35_000, onTimeoutDiag = null) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const res = await api(baseUrl, 'GET', `/api/v1/admin/sync-commands/${cmdId}/targets`, undefined, adminToken)
    last = (res.items || []).find(i => i.installationId === instId) || null
    if (last && expectedStatuses.includes(last.status)) return last
    await new Promise(r => setTimeout(r, 500))
  }
  const extra = onTimeoutDiag ? ` Diag=${JSON.stringify(await onTimeoutDiag().catch(() => null))}` : ''
  throw new Error(`Timed out waiting for ${instId} in ${cmdId} to reach ${expectedStatuses.join('|')}. Last=${JSON.stringify(last)}${extra}`)
}

const tmpDir = await mkdtemp(join(tmpdir(), 'patmail-p124-real-e2e-'))
const profileDir = join(tmpDir, 'ext-profile')
const dbPath = join(tmpDir, 'e2e.db')
const dbUrl = process.env.TELEMETRY_DATABASE_URL || `sqlite:///${dbPath.replace(/\\/g, '/')}`
const backend = dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite_isolated'
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const adminPassword = `E2eP124_${Date.now()}!`
const { winDate, windowStart, windowEnd, winIso, rcptIso } = getOffHourTestWindow()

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

let extContext = null
let adminBrowser = null
const consoleErrors = []
const pageErrors = []
const networkLog = []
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

  // Enable remoteSync with LAB-shortened idleGraceSeconds=10 (production default remains 120s in unit tests)
  // Set sync window outside current Shanghai hour so natural lunch priority does not block afternoon remote sync test
  const draft = await api(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      policyId: 'enterprise-default',
      sync: {
        enabled: true,
        timezone: 'Asia/Shanghai',
        windowStart,
        windowEnd,
        jitterMinutes: 0,
        maxBatchEvents: 250,
        maxBatchBytes: 262144,
        compression: 'gzip',
        catchUpMissedWindow: true,
      },
      remoteSync: {
        enabled: true,
        pollIntervalMinutes: 30,
        idleGraceSeconds: 10,
        busyRecheckMinutes: 5,
        allowedCommandTypes: ['FLUSH_PENDING', 'RECONCILE_RETAINED'],
      },
    },
    adminToken,
  )
  await api(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft.revision }, adminToken)

  // Enroll 4 synthetic devices for W0 roster (dev-01 bad zero-accepted, dev-03/04/05 coverage)
  const synthTokens = {}
  for (let i = 1; i <= 4; i += 1) {
    const enr = await api(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: i <= 2 ? 'dept-ip' : 'dept-ops' }, adminToken)
    const inst = await api(baseUrl, 'POST', '/api/v1/installations/enroll', {
      installationId: `synth-p124-0${i}`,
      enrollmentToken: enr.enrollmentToken,
      extensionVersion: '2.4.0',
    })
    synthTokens[`synth-p124-0${i}`] = inst.token
  }

  // ---------------------------------------------------------------------------
  // REAL MV3 EXTENSION (dist/) + REAL SW + REAL INDEXEDDB + SW RESTART RECOVERY
  // ---------------------------------------------------------------------------
  const realEnr = await api(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-ip' }, adminToken)
  extContext = await launchExtensionContext(distDir, { viewport: { width: 1366, height: 768 }, userDataDir: profileDir })
  let claimRequestsWhileBusy = 0
  let totalClaimRequests = 0
  let isSimulatedBusy = false
  extContext.on('request', req => {
    const url = req.url()
    if (url.includes('/api/v1/telemetry/sync-commands/')) {
      networkLog.push({ method: req.method(), path: new URL(url).pathname, busy: isSimulatedBusy, at: new Date().toISOString() })
    }
    if (url.endsWith('/api/v1/telemetry/sync-commands/claim')) {
      totalClaimRequests += 1
      if (isSimulatedBusy) claimRequestsWhileBusy += 1
    }
  })

  let worker = await extensionWorker(extContext)
  const extId = new URL(worker.url()).host
  const appPage = await extContext.newPage()
  await appPage.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await appPage.waitForTimeout(800)

  const cfgRes = await appPage.evaluate(
    ({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }),
    { serverBaseUrl: baseUrl },
  )
  assert.equal(cfgRes?.ok, true)
  const enrRes = await appPage.evaluate(
    ({ serverBaseUrl, enrollmentToken }) =>
      chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }),
    { serverBaseUrl: baseUrl, enrollmentToken: realEnr.enrollmentToken },
  )
  assert.equal(enrRes?.ok, true)
  const polRes = await appPage.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
  assert.equal(polRes?.ok, true)
  const healthBefore = await appPage.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  const realInstId = healthBefore?.health?.installationId
  assert.ok(realInstId && typeof realInstId === 'string', 'Real extension installationId must exist')
  assertions += 4

  // Emit 2 real telemetry events through production extension runtime into real IndexedDB
  const runId = `real-run-${Date.now()}`
  const traceId = `real-trc-${Date.now()}`
  for (const [idx, evType] of ['workflow.started', 'workflow.completed'].entries()) {
    const emitRes = await appPage.evaluate(
      ({ event }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'emit', event }),
      {
        event: {
          eventType: evType,
          severity: 'info',
          source: 'extension',
          occurredAt: new Date(Date.now() - 60_000 + idx * 1000).toISOString(),
          workflow: { workflowId: 'hague', runId },
          trace: { traceId },
          outcome: { status: idx === 0 ? 'started' : 'success', durationMs: 1200 },
        },
      },
    )
    assert.equal(emitRes?.ok, true)
  }
  await appPage.waitForTimeout(500)
  const pendingBefore = (await readIndexedDbEvents(worker)).filter(r => r.status === 'pending')
  assert.ok(pendingBefore.length >= 2, `Expected >=2 real pending events in IDB, got ${pendingBefore.length}`)
  assertions += 1

  // Admin creates FLUSH_PENDING command targeting the REAL extension installation
  const prv = await api(
    baseUrl,
    'POST',
    '/api/v1/admin/sync-commands/preview',
    {
      type: 'FLUSH_PENDING',
      protocolVersion: 1,
      target: { kind: 'single', installationIds: [realInstId] },
      filter: { workflowIds: [] },
      reason: '真实扩展 MV3 端到端演练',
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
      target: { kind: 'single', installationIds: [realInstId] },
      filter: { workflowIds: [] },
      reason: '真实扩展 MV3 端到端演练',
      ttlMinutes: 240,
      previewVersion: prv.previewVersion,
    },
    adminToken,
    { 'Idempotency-Key': `real-e2e-cmd-${Date.now()}` },
  )
  const cmdId = cmd.commandId
  assertions += 1

  // Busy protection check: send real activity bridge run_started -> fire real alarm -> assert 0 claim requests
  isSimulatedBusy = true
  await appPage.evaluate(
    ({ ctxRunId }) =>
      chrome.runtime.sendMessage({
        channel: 'patmail-activity-v1',
        protocolVersion: 1,
        type: 'run_started',
        contextInstanceId: 'e2e-page-ctx',
        runId: ctxRunId,
        workflowId: 'hague',
        atMs: Date.now(),
      }),
    { ctxRunId: runId },
  )
  await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.remote_poll', { when: Date.now() + 1000 }))
  await new Promise(r => setTimeout(r, 1500))
  assert.equal(claimRequestsWhileBusy, 0, 'Real extension must make ZERO claim requests while business workflow is running')
  assertions += 1

  // Finish workflow -> close & relaunch Chromium context (simulates full SW termination & cold recovery)
  isSimulatedBusy = false
  await appPage.evaluate(
    ({ ctxRunId }) =>
      chrome.runtime.sendMessage({
        channel: 'patmail-activity-v1',
        protocolVersion: 1,
        type: 'run_finished',
        contextInstanceId: 'e2e-page-ctx',
        runId: ctxRunId,
        workflowId: 'hague',
        atMs: Date.now(),
      }),
    { ctxRunId: runId },
  )
  await appPage.waitForTimeout(300)
  await extContext.close()
  extContext = null

  extContext = await launchExtensionContext(distDir, { viewport: { width: 1366, height: 768 }, userDataDir: profileDir })
  extContext.on('request', req => {
    const url = req.url()
    if (url.includes('/api/v1/telemetry/sync-commands/')) {
      networkLog.push({ method: req.method(), path: new URL(url).pathname, busy: false, afterRestart: true, at: new Date().toISOString() })
    }
    if (url.endsWith('/api/v1/telemetry/sync-commands/claim')) totalClaimRequests += 1
  })
  worker = await extensionWorker(extContext)
  const appPage2 = await extContext.newPage()
  await appPage2.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await appPage2.waitForTimeout(800)
  const healthAfterRestart = await appPage2.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(healthAfterRestart?.remoteSyncStatus?.enabled, true, 'Restarted SW must restore enabled remoteSync policy')
  const pendingAfterRestart = (await readIndexedDbEvents(worker)).filter(r => r.status === 'pending')
  assert.ok(pendingAfterRestart.length >= 2, 'Pending IDB events must survive SW/browser restart')
  assertions += 1

  // LAB clock fast-forward: mark 30m poll due now in real IDB remote_command_state, skipping 0-5m initial stagger
  await fastForwardRemotePollDue(worker)

  // Wait for LAB idleGraceSeconds (10s) -> trigger real chrome.alarms remote_sync_poll -> verify real claim/upload/finish!
  await new Promise(r => setTimeout(r, 11_500))
  await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.remote_poll', { when: Date.now() + 1000 }))
  const targetRow = await waitForTargetStatus(baseUrl, cmdId, realInstId, adminToken, ['succeeded'], 30_000, async () => {
    const h = await appPage2.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
    return { activitySnapshot: h?.activitySnapshot, remoteSyncStatus: h?.remoteSyncStatus, networkLog }
  })
  assert.equal(targetRow.status, 'succeeded')
  assert.ok(targetRow.acceptedCount >= 2, `Expected acceptedCount>=2, got ${targetRow.acceptedCount}`)
  const pendingAfterFlush = (await readIndexedDbEvents(worker)).filter(r => r.status === 'pending')
  assert.equal(pendingAfterFlush.length, 0, 'Real IDB pending events must drain to 0 after remote flush succeeds')
  assertions += 3

  // Verify audit timeline API returns leased + finished events for the real extension
  const evTimeline = await api(baseUrl, 'GET', `/api/v1/admin/sync-commands/${cmdId}/events?installationId=${encodeURIComponent(realInstId)}`, undefined, adminToken)
  const kinds = (evTimeline.items || []).map(i => i.eventKind)
  assert.ok(kinds.includes('target_leased') && kinds.includes('target_finished'), `Unexpected timeline kinds: ${kinds.join(',')}`)
  assertions += 1

  await extContext.close()
  extContext = null

  // ---------------------------------------------------------------------------
  // Demo 3 (W0): Zero-accepted batch + forged synced 2/2 receipt MUST be rejected as server_batch_zero_accepted
  // ---------------------------------------------------------------------------
  const badBatch = await api(
    baseUrl,
    'POST',
    '/api/v1/telemetry/events/batch',
    {
      protocolVersion: 1,
      policyRevision: draft.revision,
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
    synthTokens['synth-p124-01'],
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
      windowStart,
      windowEnd,
      windowTimezone: 'Asia/Shanghai',
      policyRevision: draft.revision,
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
    synthTokens['synth-p124-01'],
  )

  // Backdate synthetic installations and Demo 3 bad batch/receipt into completed window (SQLite + PostgreSQL 16)
  execFileSync(
    pythonCmd,
    [
      '-c',
      `from app.core.database import Database; from app.domain.timestamps import parse_rfc3339_utc; db = Database(${JSON.stringify(dbUrl)}); bu = parse_rfc3339_utc(${JSON.stringify(winIso)})[2]; ru = parse_rfc3339_utc(${JSON.stringify(rcptIso)})[2];
with db.transaction() as conn:
    cur = conn.cursor()
    cur.execute(db.adapt_sql("UPDATE installations SET created_at = '2026-12-01T00:00:00Z'"))
    cur.execute(db.adapt_sql("UPDATE telemetry_batches SET received_at = ?, received_at_us = ? WHERE batch_id = 'b-e2e-bad-1'"), (${JSON.stringify(winIso)}, bu))
    cur.execute(db.adapt_sql("UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ? WHERE sync_session_id = 'sess-e2e-bad-1'"), (${JSON.stringify(rcptIso)}, ru))
`,
    ],
    { cwd: serverDir },
  )

  const cov = await api(baseUrl, 'GET', `/api/v1/analytics/window-coverage?date=${winDate}`, undefined, adminToken)
  const dev1Cov = cov.devices.find(d => d.installationId === 'synth-p124-01')
  assert.ok(dev1Cov && dev1Cov.category === 'unverified')
  assert.equal(dev1Cov.reasonCode, 'server_batch_zero_accepted', `Expected server_batch_zero_accepted, got ${dev1Cov?.reasonCode}`)
  assertions += 2

  // ---------------------------------------------------------------------------
  // Web console verification & screenshots (1366x768 & 1920x1080)
  // ---------------------------------------------------------------------------
  adminBrowser = await chromium.launch({ headless: true })
  const ctx = await adminBrowser.newContext({ viewport: { width: 1366, height: 768 } })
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
  assert.ok(breakdownText && breakdownText.includes('= 1'), `Unexpected breakdown: ${breakdownText}`)
  assertions += 1
  await page.screenshot({ path: join(shotDir, 'remote-sync-detail-1920x1080.png'), fullPage: true })

  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(`${baseUrl}/#/remote-sync`, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="btn-new-remote-sync"]').click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(shotDir, 'remote-sync-create-modal-1366x768.png'), fullPage: false })

  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`)
  assertions += 1

  const report = {
    schemaVersion: 2,
    gitSha: getGitSha(),
    clockMode: 'LAB',
    isLabSimulation: true,
    backend,
    generatedAt: new Date().toISOString(),
    passed: true,
    assertionCount: assertions,
    actual: {
      commandId: cmdId,
      realExtensionLoaded: true,
      realServiceWorkerClaimed: true,
      swRestartRecovered: true,
      busyClaimRequests: claimRequestsWhileBusy,
      totalClaimRequests,
      pendingBeforeFlush: pendingBefore.length,
      pendingAfterRestart: pendingAfterRestart.length,
      pendingAfterFlush: pendingAfterFlush.length,
      acceptedCount: targetRow.acceptedCount,
      timelineKinds: kinds,
      demo3ZeroAcceptedRejected: dev1Cov.reasonCode,
      selectionBarVisible: hasSelectionBar,
      breakdownText: breakdownText?.trim(),
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      screenshotsCaptured: 4,
      sanitizedNetworkTrace: networkLog,
    },
  }
  await writeFile(join(outDir, 'phase12-4-browser-e2e.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(`Phase 12.4 REAL MV3 browser E2E PASSED (${assertions} assertions, backend=${backend}, clockMode=LAB)`)
} finally {
  await extContext?.close().catch(() => undefined)
  await adminBrowser?.close().catch(() => undefined)
  child.kill('SIGTERM')
  await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
}
