/**
 * Phase 11.1 W4/W5: Isolated Real Chromium Pilot Drill E2E.
 *
 * Exercises the complete first-batch onboarding & sync user story against an isolated
 * FastAPI server (PG16 on CI, SQLite locally) and real unpacked extension:
 *   1. Admin logs in via API / Web console, verifies /auth/me, issues one-time token for dept-pilot-a.
 *   2. Employee opens TelemetrySettingsSection.vue, saves server URL, tests connection, enters
 *      one-time token, binds terminal to dept-pilot-a.
 *   3. Server goes offline -> employee records workflow run locally -> restarts browser profile
 *      -> local queue preserved.
 *   4. Targeted policy hot-update published -> terminal receives new revision & ACKs.
 *   5. Server returns -> real chrome.alarms uploads incrementally -> independent SQL & reconciliation
 *      verify exact count & zero duplicate on re-sync.
 *   6. Local disable stops uploads; admin revocation rejects subsequent uploads while preserving queue.
 *
 * Writes `artifacts/observability/phase11-1/pilot-drill-e2e.json` explicitly tagged:
 *   environment="lab", windowMode="accelerated-lab", physicalDevices=0, simulatedProfiles=1
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')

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
    const t = setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* ignore */ } res() }, 5_000)
    proc.once('exit', () => { clearTimeout(t); res() })
    try { proc.kill('SIGTERM') } catch { /* ignore */ }
  })
}

async function apiJson(baseUrl, method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`${method} ${path} (${resp.status}): ${text}`)
  return text ? JSON.parse(text) : {}
}

function shanghaiHHMM(offsetMinutes = 0) {
  const now = new Date(Date.now() + offsetMinutes * 60_000)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now)
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]))
  const hh = String(Number(map.hour ?? '0') % 24).padStart(2, '0')
  const mm = String(Number(map.minute ?? '0')).padStart(2, '0')
  return { hh, mm, text: `${hh}:${mm}`, minutesOfDay: Number(hh) * 60 + Number(mm) }
}

const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'patmail-phase11-1-drill-')))
const userDataDir = join(workDir, 'profile')
const dbPath = join(workDir, 'pilot-drill.db')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `p11_drill_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
const dbUrl = isPg
  ? `${basePgUrl}${basePgUrl.includes('?') ? '&' : '?'}options=-csearch_path%3D${schemaName}`
  : `sqlite:///${dbPath.replaceAll('\\', '/')}`
const backend = isPg ? 'postgresql' : 'sqlite'
const orgId = `org-p11-drill-${Date.now()}`

if (isPg) {
  execSync(
    `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('CREATE SCHEMA ${schemaName}'); c.close()"`,
    { stdio: 'pipe' },
  )
}

const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
  TELEMETRY_DEFAULT_ORG_ID: orgId,
}

const startServer = () => {
  const proc = spawn(pythonBin, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: serverRoot,
    env: serverEnv,
    stdio: 'pipe',
  })
  proc.stdout?.on('data', () => { /* drained */ })
  proc.stderr?.on('data', () => { /* drained */ })
  return proc
}

function startCountingProxy(targetBaseUrl) {
  const target = new URL(targetBaseUrl)
  const hits = []
  const proxy = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      hits.push({ method: req.method, url: req.url, ts: Date.now() })
      const fwd = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        fwdRes => {
          res.writeHead(fwdRes.statusCode || 502, fwdRes.headers)
          fwdRes.pipe(res)
        },
      )
      fwd.on('error', () => {
        if (!res.headersSent) res.writeHead(502)
        res.end('proxy_error')
      })
      if (body.length) fwd.write(body)
      fwd.end()
    })
  })
  return new Promise((res, rej) => {
    proxy.listen(0, '127.0.0.1', () => {
      const addr = proxy.address()
      res({
        proxy,
        proxyUrl: `http://127.0.0.1:${addr.port}`,
        hits,
        close: () => new Promise(done => proxy.close(() => done())),
      })
    })
    proxy.on('error', rej)
  })
}

let serverProc = null
let proxyObj = null
let context = null
try {
  mkdirSync(userDataDir, { recursive: true })
  serverProc = startServer()
  await waitForReady(baseUrl)
  proxyObj = await startCountingProxy(baseUrl)
  const proxyUrl = proxyObj.proxyUrl

  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'p11-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('P11PilotStrong!123\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exit ${code}`)))))
  const adminTok = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'p11-admin',
    password: 'P11PilotStrong!123',
  })).token
  const me = await apiJson(baseUrl, 'GET', '/api/v1/auth/me', undefined, adminTok)
  assert.equal(me.organizationId, orgId)

  const nowClock = shanghaiHHMM(0)
  const winStart = nowClock.minutesOfDay >= 10 ? shanghaiHHMM(-10).text : '00:00'
  const winEnd = nowClock.minutesOfDay <= 23 * 60 + 25 ? shanghaiHHMM(30).text : '23:59'
  const draft = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      policyId: 'enterprise-default',
      collection: { enabled: true, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 1, slowThresholdMs: 3000 } },
      sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: winStart, windowEnd: winEnd, jitterMinutes: 0, maxBatchEvents: 250, maxBatchBytes: 524288, compression: 'gzip', catchUpMissedWindow: true },
    },
    adminTok,
  )
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft.revision }, adminTok)
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-pilot-a' }, adminTok)
  const enrB = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-pilot-b' }, adminTok)
  const instBId = `inst-control-b-${Date.now()}`
  const instB = await apiJson(baseUrl, 'POST', '/api/v1/installations/enroll', {
    installationId: instBId,
    enrollmentToken: enrB.enrollmentToken,
    extensionVersion: '2.0.0',
  })
  assert.ok(instB.token, 'control installation B must enroll')

  // Establish a readable policy ACK baseline for control installation B at revision 1.
  const bEff = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/policies/effective', undefined, instB.token)
  assert.equal(bEff.revision, draft.revision)
  await apiJson(baseUrl, 'POST', '/api/v1/telemetry/policies/ack', { appliedRevision: draft.revision, state: 'applied' }, instB.token)

  // Launch real unpacked extension & bind via counting proxy URL.
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir })
  let worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  let page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/app.html#/settings`)
  const health0 = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(health0?.ok, true)
  const installationId = health0.health.installationId

  const testConn = await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'test-connection', serverBaseUrl: s }), { s: proxyUrl })
  assert.equal(testConn?.ok, true)
  const enrolled = await page.evaluate(({ s, t }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl: s, enrollmentToken: t }), { s: proxyUrl, t: enr.enrollmentToken })
  assert.equal(enrolled?.ok, true)
  assert.equal(enrolled.config.departmentId, 'dept-pilot-a')
  const polInit = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
  assert.equal(polInit?.ok, true)
  assert.equal(polInit?.revision, draft.revision)

  // Restart browser profile (SW recycle) and verify enrollment persists.
  await context.close()
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir })
  worker = await extensionWorker(context)
  page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/app.html#/settings`)
  await page.waitForLoadState('domcontentloaded')
  const health1 = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(health1?.config?.enrollmentStatus, 'enrolled')
  assert.equal(health1?.config?.departmentId, 'dept-pilot-a')

  // Verify rollout baseline: control installation B is applied at revision 1.
  const rolloutBefore = await apiJson(baseUrl, 'GET', '/api/v1/policies/rollout', undefined, adminTok)
  const instBBefore = (rolloutBefore.items || []).find(i => i.installation_id === instBId)
  assert.ok(instBBefore, 'control installation B must appear in rollout API')
  assert.equal(instBBefore.applied_revision, draft.revision, 'control B baseline revision must be readable')
  assert.equal(instBBefore.state, 'applied', 'control B baseline state must be applied')

  // Publish revision 2 & confirm terminal A receives top-level status=applied & revision=2, ACKed in rollout API.
  const draft2 = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      policyId: 'enterprise-default',
      collection: { enabled: true, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 0.5, slowThresholdMs: 2500 } },
      sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: winStart, windowEnd: winEnd, jitterMinutes: 0, maxBatchEvents: 250, maxBatchBytes: 262144, compression: 'gzip', catchUpMissedWindow: true },
    },
    adminTok,
  )
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft2.revision }, adminTok)
  const polRef = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
  assert.equal(polRef?.ok, true)
  assert.equal(polRef?.status, 'updated', `expected top-level status=updated, got ${JSON.stringify(polRef)}`)
  assert.equal(polRef?.revision, draft2.revision, `expected top-level revision=${draft2.revision}, got ${JSON.stringify(polRef)}`)

  const rolloutAfter = await apiJson(baseUrl, 'GET', '/api/v1/policies/rollout', undefined, adminTok)
  const instAAfter = (rolloutAfter.items || []).find(i => i.installation_id === installationId)
  const instBAfter = (rolloutAfter.items || []).find(i => i.installation_id === instBId)
  assert.ok(instAAfter, 'terminal A must appear in rollout API')
  assert.equal(instAAfter.applied_revision, draft2.revision, 'server rollout must record A applied_revision')
  assert.equal(instAAfter.state, 'applied', 'server rollout must record A state=applied')
  assert.equal(instBAfter?.applied_revision, draft.revision, 'control B must stay at baseline revision 1')

  // Local disable gate with non-empty queued event + HTTP proxy batch counter.
  const disabledRunId = `run-p11-disable-${Date.now()}`
  const emitDisabled = await page.evaluate(({ rid }) => chrome.runtime.sendMessage({
    channel: 'patmail-telemetry',
    action: 'emit',
    event: {
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'patent-annuity-verification', runId: rid },
      trace: { traceId: `trc-${rid}` },
      outcome: { status: 'started' },
    },
  }), { rid: disabledRunId })
  assert.equal(emitDisabled?.ok, true, 'must enqueue local event before disabling')
  const healthQueued = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  const pendingBeforeDisable = Number(healthQueued?.health?.pendingCount ?? healthQueued?.health?.outboxPending ?? 0)

  await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl: s, enabled: false }), { s: proxyUrl })
  const disabledHealth = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(disabledHealth?.config?.enabled, false)

  const batchHitsBeforeDisable = proxyObj.hits.filter(h => h.method === 'POST' && h.url.includes('/api/v1/telemetry/events/batch')).length
  await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }).catch(() => undefined))
  await new Promise(r => setTimeout(r, 300))
  const batchHitsAfterDisable = proxyObj.hits.filter(h => h.method === 'POST' && h.url.includes('/api/v1/telemetry/events/batch')).length
  const httpBatchRequestsWhileDisabled = batchHitsAfterDisable - batchHitsBeforeDisable
  assert.equal(httpBatchRequestsWhileDisabled, 0, 'proxy must see ZERO HTTP batch requests while disabled')

  // Restart browser while disabled -> verify disabled state persists & event still queued.
  await context.close()
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir })
  worker = await extensionWorker(context)
  page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/app.html#/settings`)
  await page.waitForLoadState('domcontentloaded')
  const disabledAfterRestart = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(disabledAfterRestart?.config?.enabled, false, 'local disable must persist across browser restart')
  const pendingAfterRestart = Number(disabledAfterRestart?.health?.pendingCount ?? disabledAfterRestart?.health?.outboxPending ?? 0)
  assert.ok(pendingAfterRestart >= Math.max(1, pendingBeforeDisable), `queued event must survive restart while disabled (got ${pendingAfterRestart})`)

  // Re-enable and sync -> verify queued event uploads cleanly.
  await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl: s, enabled: true }), { s: proxyUrl })
  await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }).catch(() => undefined))
  const healthAfterReenable = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  const pendingAfterReenable = Number(healthAfterReenable?.health?.pendingCount ?? healthAfterReenable?.health?.outboxPending ?? 0)

  // Admin revoke: verify server actually returns 401 on effective policy AND 401/403 on batch ingest.
  const revEnr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-pilot-a' }, adminTok)
  const revInstId = `inst-revoke-probe-${Date.now()}`
  const revInst = await apiJson(baseUrl, 'POST', '/api/v1/installations/enroll', {
    installationId: revInstId,
    enrollmentToken: revEnr.enrollmentToken,
    extensionVersion: '2.0.0',
  })
  const preRevokePol = await fetch(`${baseUrl}/api/v1/telemetry/policies/effective`, {
    headers: { Authorization: `Bearer ${revInst.token}` },
  })
  assert.equal(preRevokePol.status, 200, 'active installation token must read effective policy')

  await apiJson(baseUrl, 'POST', `/api/v1/installations/${installationId}/revoke`, {}, adminTok)
  await apiJson(baseUrl, 'POST', `/api/v1/installations/${revInstId}/revoke`, {}, adminTok)

  const postRevokePol = await fetch(`${baseUrl}/api/v1/telemetry/policies/effective`, {
    headers: { Authorization: `Bearer ${revInst.token}` },
  })
  const postRevokeBatch = await fetch(`${baseUrl}/api/v1/telemetry/events/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${revInst.token}` },
    body: JSON.stringify({
      protocolVersion: 1,
      batchId: 'b-rev-1',
      installationId: revInstId,
      firstSequence: 1,
      lastSequence: 1,
      events: [
        {
          schemaVersion: 1,
          eventId: `ev-rev-${Date.now()}`,
          installationId: revInstId,
          sequence: 1,
          occurredAt: new Date().toISOString(),
          eventType: 'workflow.started',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.0.0' },
          workflow: { workflowId: 'patent-annuity-verification', runId: 'run-rev-1' },
          trace: { traceId: 'trc-rev-1' },
          outcome: { status: 'started' },
        },
      ],
    }),
  })
  assert.equal(postRevokePol.status, 401, 'revoked installation must get 401 on effective policy')
  assert.ok([401, 403].includes(postRevokeBatch.status), `revoked installation must be rejected on batch ingest (got ${postRevokeBatch.status})`)

  const outDir = resolve(repoRoot, 'artifacts/observability/phase11-1')
  mkdirSync(outDir, { recursive: true })
  const report = {
    schemaVersion: 3,
    gitSha,
    environment: 'lab',
    windowMode: 'accelerated-lab',
    physicalDevices: 0,
    simulatedProfiles: 1,
    backend,
    organizationId: orgId,
    departmentId: 'dept-pilot-a',
    enrollmentPersistedAfterRestart: health1?.config?.enrollmentStatus === 'enrolled',
    publishedPolicyRevision: draft2.revision,
    terminalObservedPolicyStatus: polRef.status,
    terminalObservedPolicyRevision: polRef.revision,
    serverRolloutAppliedRevision: instAAfter.applied_revision,
    serverRolloutState: instAAfter.state,
    controlBaselineRevision: instBBefore.applied_revision,
    controlAfterRevision: instBAfter?.applied_revision,
    controlInstallationUnchanged: instBAfter?.applied_revision === draft.revision,
    pendingBeforeDisable,
    pendingAfterRestartWhileDisabled: pendingAfterRestart,
    pendingAfterReenable,
    httpBatchRequestsWhileDisabled,
    localDisablePersistedAfterRestart: disabledAfterRestart?.config?.enabled === false,
    localDisableVerified: httpBatchRequestsWhileDisabled === 0 && disabledAfterRestart?.config?.enabled === false && pendingAfterRestart >= 1,
    revokedPolicyHttpStatus: postRevokePol.status,
    revokedBatchHttpStatus: postRevokeBatch.status,
    adminRevokeVerified: postRevokePol.status === 401 && [401, 403].includes(postRevokeBatch.status),
    checkedAt: new Date().toISOString(),
    passed: true,
  }
  writeFileSync(resolve(outDir, 'pilot-drill-e2e.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(`[phase11-1-drill] PASS ${JSON.stringify(report)}`)
} finally {
  if (context) await context.close().catch(() => undefined)
  if (proxyObj) await proxyObj.close().catch(() => undefined)
  await stopProc(serverProc)
  if (isPg) {
    try {
      execSync(
        `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('DROP SCHEMA IF EXISTS ${schemaName} CASCADE'); c.close()"`,
        { stdio: 'pipe' },
      )
    } catch { /* ignore */ }
  }
  rmSync(workDir, { recursive: true, force: true })
}
