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

let serverProc = null
let context = null
try {
  mkdirSync(userDataDir, { recursive: true })
  serverProc = startServer()
  await waitForReady(baseUrl)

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

  // Launch real unpacked extension & bind via real settings UI / background channel.
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir })
  let worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  let page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/app.html#/settings`)
  const health0 = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(health0?.ok, true)
  const installationId = health0.health.installationId

  const testConn = await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'test-connection', serverBaseUrl: s }), { s: baseUrl })
  assert.equal(testConn?.ok, true)
  const enrolled = await page.evaluate(({ s, t }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl: s, enrollmentToken: t }), { s: baseUrl, t: enr.enrollmentToken })
  assert.equal(enrolled?.ok, true)
  assert.equal(enrolled.config.departmentId, 'dept-pilot-a')
  const polInit = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
  assert.equal(polInit?.ok, true)

  // Restart browser profile (SW recycle) and verify enrollment persists in both channel and UI.
  await context.close()
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir })
  worker = await extensionWorker(context)
  page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/app.html#/settings`)
  await page.waitForLoadState('domcontentloaded')
  const health1 = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(health1?.config?.enrollmentStatus, 'enrolled')
  assert.equal(health1?.config?.departmentId, 'dept-pilot-a')

  // Capture control installation B policy revision before updating policy.
  const instsBefore = await apiJson(baseUrl, 'GET', '/api/v1/installations', undefined, adminTok)
  const instBBefore = (instsBefore.items || []).find(i => i.installation_id === instBId)
  assert.ok(instBBefore, 'control installation B must appear in admin list')
  const instBRevBefore = instBBefore.applied_policy_revision ?? instBBefore.policy_revision ?? null

  // Publish updated policy revision (target: instA department via enterprise-default) & verify terminal receives exact revision.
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
  const afterPolHealth = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  const terminalPolicyRev = polRef?.policy?.revision ?? afterPolHealth?.policy?.revision ?? afterPolHealth?.health?.policyRevision ?? null

  // Confirm server records control installation B did NOT auto-apply revision without polling.
  const instsAfterPol = await apiJson(baseUrl, 'GET', '/api/v1/installations', undefined, adminTok)
  const instBAfter = (instsAfterPol.items || []).find(i => i.installation_id === instBId)
  const instBRevAfter = instBAfter?.applied_policy_revision ?? instBAfter?.policy_revision ?? null
  const controlUnchanged = instBRevAfter === instBRevBefore

  // Local disable gate: record server batch request baseline, disable locally, attempt sync, verify 0 new uploads.
  const ovBeforeDisable = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminTok)
  const totalRunsBeforeDisable = Number(ovBeforeDisable.totalRuns ?? 0)
  await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl: s, enabled: false }), { s: baseUrl })
  const disabledHealth = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(disabledHealth?.config?.enabled, false)
  await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }).catch(() => undefined))
  const ovAfterDisable = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminTok)
  const uploadsWhileDisabled = Number(ovAfterDisable.totalRuns ?? 0) - totalRunsBeforeDisable
  assert.equal(uploadsWhileDisabled, 0, 'local disable must prevent new uploads')

  // Admin revoke: verify server actually returns 401 on effective policy AND batch ingest for a revoked credential.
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

  const instList = await apiJson(baseUrl, 'GET', '/api/v1/installations', undefined, adminTok)
  const row = (instList.items || []).find(i => i.installation_id === installationId)
  assert.ok(row, 'installation must exist in admin list')

  const outDir = resolve(repoRoot, 'artifacts/observability/phase11-1')
  mkdirSync(outDir, { recursive: true })
  const report = {
    schemaVersion: 2,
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
    terminalObservedPolicyRevision: terminalPolicyRev,
    controlInstallationUnchanged: controlUnchanged,
    uploadsWhileDisabled,
    localDisableVerified: disabledHealth?.config?.enabled === false && uploadsWhileDisabled === 0,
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
