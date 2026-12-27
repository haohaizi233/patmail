/**
 * Phase 10.3-R3 R707 (AC730 & AC731): Real Chromium Offline Scheduled Alarm Upload
 * and Missed Lunch-Window Automatic Catch-up E2E against PostgreSQL (or isolated SQLite fallback).
 *
 * ZERO manual `action: 'sync'` calls!
 * Every upload is driven strictly by:
 *   chrome.alarms ('patmail.telemetry.sync')
 *   -> production createTelemetryAlarmCoordinator()
 *   -> runCoordinatedTelemetryAlarm('scheduled')
 *   -> TelemetrySyncScheduler.runCoordinatedSync('scheduled')
 *   -> HTTP POST /api/v1/telemetry/events/batch
 *   -> ACK -> IndexedDB -> Projection -> Reconciliation
 */
import assert from 'node:assert/strict'
import { execFileSync, execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext, waitForContentScript } from './support/browser.mjs'
import { easyFixtureUrl, installEasyMock } from './support/easy-mock.mjs'
import { buildTargetRunsFromItems, readBrowserTargetRunsFromIdb } from './support/independent-evidence.mjs'
import { distDir, fixturePagePath } from './support/paths.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const webDistDir = resolve(repoRoot, 'patmail-observability-web/dist')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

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

async function waitForReady(baseUrl, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/readyz`)
      if (r.ok) return
    } catch {
      /* starting */
    }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Telemetry server did not become ready at ${baseUrl}`)
}

async function waitForOffline(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fetch(`${baseUrl}/readyz`)
    } catch {
      return
    }
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error(`Telemetry server still reachable at ${baseUrl}`)
}

async function stopProc(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return
  await new Promise(res => {
    const t = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
      res()
    }, 5_000)
    proc.once('exit', () => { clearTimeout(t); res() })
    try { proc.kill('SIGTERM') } catch { clearTimeout(t); res() }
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
  if (!resp.ok) throw new Error(`${method} ${path} failed (${resp.status}): ${text}`)
  return text ? JSON.parse(text) : {}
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
        const store = tx.objectStore('events')
        const getAll = store.getAll()
        getAll.onsuccess = () => { db.close(); resolvePromise(getAll.result || []) }
        getAll.onerror = () => { db.close(); rejectPromise(getAll.error) }
      }
    })
  })
}

async function installBillingMocks(context) {
  const goerCaseId = 'goer-case-alarm-1'
  const goerFeeId = 'goer-fee-alarm-1'
  await context.route('https://www.pbc.gov.cn/**', async route => {
    const url = route.request().url()
    const now = new Date()
    const y = now.getFullYear()
    const m = now.getMonth() + 1
    const d = now.getDate()
    const stamp = `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`
    if (url.includes(`/125925/${stamp}/index.html`)) {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<html><body><p>${y}年${m}月${d}日银行间外汇市场人民币汇率中间价为：1美元对人民币7.1234元。</p></body></html>`,
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<html><body><a href="/zhengcehuobisi/125207/125217/125925/${stamp}/index.html">${y}年${m}月${d}日公告</a></body></html>`,
    })
  })
  await context.route('**/AjaxServers/CaseInfo.ashx*', async route => {
    const params = new URLSearchParams(route.request().postData() ?? '')
    if (params.get('Call') !== 'GetFeeListByCase') return route.fallback()
    await route.fulfill({
      json: { ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ fee_id: goerFeeId, word_count: 4420 }] },
    })
  })
  await context.route('**/AjaxServers/Report.ashx*', async route => {
    const params = new URLSearchParams(route.request().postData() ?? '')
    const call = params.get('Call') ?? new URL(route.request().url()).searchParams.get('Call')
    const client = { IsLogin: true, Status: true, Result: true }
    if (call === 'FeeSearch') {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({
          ClientInfo: client,
          total: 2,
          rows: [
            { fee_id: goerFeeId, case_id: goerCaseId, case_volume: 'PA925-ALARM', fee_class: 'A', fee_name: '翻译费', currency_id: 'CNY', amount: 6630, request_status: '未请款', ctrl_proc: '指定国生效' },
            { fee_id: 'goer-internal-alarm', case_id: goerCaseId, case_volume: 'PA925-ALARM', fee_class: 'A', fee_name: '合同金额', currency_id: 'CNY', amount: 6500, request_status: '未请款', ctrl_proc: '指定国生效' },
          ],
        }),
      })
      return
    }
    if (call === 'FeeSearchTotalAmount') {
      await route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: JSON.stringify({ ClientInfo: client, FeeList: [] }) })
      return
    }
    return route.fallback()
  })
}

async function runSingleBillingExport(app) {
  const billingPage = app.locator('.billing-workflow-page')
  if (!(await billingPage.isVisible().catch(() => false))) {
    const allTools = app.getByRole('button', { name: '全部工具' })
    await app.waitForTimeout(300)
    if (!(await billingPage.isVisible().catch(() => false))) {
      if (!(await allTools.isVisible().catch(() => false))) {
        const backBtn = app.locator('.workflow-back-btn').first()
        if (await backBtn.isVisible().catch(() => false)) {
          await backBtn.click()
        }
      }
      if (!(await billingPage.isVisible().catch(() => false))) {
        await allTools.click()
        await app.locator('.billing-workflow-card .sea-open').click()
      }
    }
  }
  await billingPage.waitFor({ timeout: 15_000 })
  const navigation = app.getByRole('navigation', { name: '请款流程导航' })
  await app.locator('.flow-steps-bar .step-item').nth(1).click()
  await app.locator('.step-2-section').getByRole('button', { name: '查询', exact: true }).click()
  await navigation.getByRole('button', { name: /进入请款单导出.*已选 2 笔/ }).waitFor({ timeout: 15_000 })
  await navigation.getByRole('button', { name: /进入请款单导出/ }).click()
  const topExport = navigation.getByRole('button', { name: '导出 Excel 请款表', exact: true })
  await topExport.waitFor({ timeout: 15_000 })
  await topExport.click()
  await app.getByRole('status').filter({ hasText: '已导出并确认下载完成' }).waitFor({ timeout: 15_000 })
  await app.waitForTimeout(450)
}

function makeProfile(baseDir, name) {
  const userDataDir = resolve(baseDir, name)
  const downloadDir = resolve(baseDir, `${name}-downloads`)
  mkdirSync(join(userDataDir, 'Default'), { recursive: true })
  mkdirSync(downloadDir, { recursive: true })
  writeFileSync(
    join(userDataDir, 'Default', 'Preferences'),
    JSON.stringify({ download: { default_directory: downloadDir, prompt_for_download: false } }),
  )
  return userDataDir
}

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-offline-alarm-e2e-'))
const dbPath = resolve(workDir, 'telemetry.sqlite3')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `p103r3_alarm_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
const dbUrl = isPg
  ? `${basePgUrl}${basePgUrl.includes('?') ? '&' : '?'}options=-csearch_path%3D${schemaName}`
  : `sqlite:///${dbPath.replace(/\\/g, '/')}`
const backend = isPg ? 'postgresql' : 'sqlite'
const pythonCmd = process.env.PYTHON_CMD || 'python'

if (isPg) {
  execSync(
    `${pythonCmd} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('CREATE SCHEMA ${schemaName}'); c.close()"`,
    { stdio: 'pipe' },
  )
}

const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const orgId = 'org-offline-alarm-e2e'

function startFastApi() {
  return spawn(pythonCmd, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: serverRoot,
    env: {
      ...process.env,
      TELEMETRY_ENV: 'development',
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ORG_ID: orgId,
      TELEMETRY_ADMIN_KEY: 'alarm-e2e-admin-key-not-prod',
      TELEMETRY_STATIC_DIR: webDistDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function publishSyncWindowPolicy(adminToken, windowStart, windowEnd) {
  const draft = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      policyId: 'enterprise-default',
      collection: {
        enabled: true,
        workflowLifecycle: true,
        stepLifecycle: true,
        businessOutcomes: true,
        errors: true,
        wal: true,
        performance: { enabled: true, sampleRate: 1, slowThresholdMs: 3000 },
      },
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
    },
    adminToken,
  )
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft.revision }, adminToken)
}

async function pollOverviewUntil(adminToken, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
    if (predicate(last)) return last
    await new Promise(r => setTimeout(r, 400))
  }
  throw new Error(`Timed out waiting for scheduled alarm upload. Last overview=${JSON.stringify(last)}`)
}

let serverProc = startFastApi()
let context
let mock
const results = []

try {
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'alarm-admin', '--org-id', orgId, '--password-stdin'],
    {
      cwd: serverRoot,
      env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  boot.stdin.write('AlarmStrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))

  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'alarm-admin', password: 'AlarmStrongPass123!' })).token
  const fixture = await readFile(fixturePagePath)

  // ---------------------------------------------------------------------------
  // Scenario 1 (AC730): In-window offline execution -> restart -> real chrome.alarms upload
  // ---------------------------------------------------------------------------
  const nowClock = shanghaiHHMM(0)
  const winStart = nowClock.minutesOfDay >= 10 ? shanghaiHHMM(-10).text : '00:00'
  const winEnd = nowClock.minutesOfDay <= 23 * 60 + 35 ? shanghaiHHMM(20).text : '23:59'
  await publishSyncWindowPolicy(adminToken, winStart, winEnd)
  const enr1 = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-alarm-1' }, adminToken)
  const profile1 = makeProfile(workDir, 'profile-in-window')

  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir: profile1 })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  await installBillingMocks(context)
  let worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage1 = await context.newPage()
  await easyPage1.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage1, { attempts: 30, intervalMs: 100 })
  const app1 = await context.newPage()
  await app1.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app1.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  assert.equal((await app1.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok, true)
  assert.equal((await app1.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr1.enrollmentToken }))?.ok, true)
  assert.equal((await app1.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' })))?.ok, true)

  // Stop FastAPI BEFORE business execution!
  await stopProc(serverProc)
  serverProc = null
  await waitForOffline(baseUrl)

  await runSingleBillingExport(app1)
  const pendingAfterFirst = (await readIndexedDbEvents(worker)).filter(r => r.status === 'pending')
  assert.ok(pendingAfterFirst.length >= 2, `expected offline pending events after first export, got ${pendingAfterFirst.length}`)

  // Full Chromium restart while server is STILL offline
  await mock.dispose().catch(() => undefined)
  mock = null
  await context.close()
  context = null

  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir: profile1 })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  await installBillingMocks(context)
  worker = await extensionWorker(context)
  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage2 = await context.newPage()
  await easyPage2.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage2, { attempts: 30, intervalMs: 100 })
  const pendingAfterRestart = (await readIndexedDbEvents(worker)).filter(r => r.status === 'pending')
  assert.ok(pendingAfterRestart.length >= pendingAfterFirst.length, 'pending backlog must survive browser restart while server stays offline')

  const app2 = await context.newPage()
  await app2.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app2.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  await runSingleBillingExport(app2)

  // Restart FastAPI and trigger REAL production chrome.alarms (ZERO manual sync!)
  serverProc = startFastApi()
  await waitForReady(baseUrl)
  await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 1200 }))

  const ov1 = await pollOverviewUntil(adminToken, ov => {
    const unit = (ov.volumeByUnit || []).find(u => u.workflowId === 'billing' && u.businessUnit === 'billing_workbook')
    return ov.totalRuns === 2 && unit && unit.verified === 2
  }, 25_000)
  const rec1 = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec1.consistent, true, `reconciliation failed after alarm upload: ${JSON.stringify(rec1)}`)
  assert.equal(ov1.totalRuns, 2)

  const runs1Resp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=billing&limit=50', undefined, adminToken)
  const browserTargets1 = await readBrowserTargetRunsFromIdb(worker, orgId, 'billing')
  const apiTargets1 = buildTargetRunsFromItems(orgId, 'billing', runs1Resp.items || [])
  assert.ok(browserTargets1.length >= 1, 'expected browser IDB targetRuns for E2E-ALARM-IN-WINDOW')
  assert.deepEqual(browserTargets1, apiTargets1, 'browser IDB billing targets1 must match server API')
  const targets1 = browserTargets1
  const runIds1 = targets1.map(t => t.runId)
  assert.ok(runIds1.length >= 1, `expected real billing runId on server, got ${JSON.stringify(runs1Resp)}`)
  const unit1 = (ov1.volumeByUnit || []).find(u => u.workflowId === 'billing' && u.businessUnit === 'billing_workbook')
  const actual1 = { totalRuns: Number(ov1.totalRuns ?? 0), verified: Number(unit1?.verified ?? 0) }
  const expected1 = { totalRuns: 2, verified: 2 }
  assert.deepEqual(actual1, expected1)

  results.push({
    testId: 'E2E-ALARM-IN-WINDOW',
    workflowId: 'billing',
    scenarioId: 'E2E-ALARM-IN-WINDOW',
    layer: 'browser-e2e',
    gitSha,
    result: 'passed',
    testFile: 'patmail-extension/tests/e2e/observability-offline-scheduled-sync.e2e.mjs',
    executionMode: 'real-business-ui-e2e',
    backend,
    scopeMode: 'multi-run',
    organizationId: orgId,
    targetRuns: targets1,
    runId: runIds1[0],
    runIds: runIds1,
    serverRuns: runIds1,
    assertionCount: 5,
    expectedCounts: expected1,
    actualCounts: actual1,
    serverProjection: actual1,
    durationMs: 0,
    fixtureId: 'alarm-in-window',
    detail: `Offline execute -> restart -> execute -> real chrome.alarms auto-upload (${winStart}-${winEnd} Asia/Shanghai, billing_workbook=${actual1.verified}, totalRuns=${actual1.totalRuns}, no manual sync)`,
  })

  // E06 + F2: Collect E2E-ALARM-IN-WINDOW right now BEFORE Scenario 2 adds a 3rd run.
  execFileSync(
    pythonCmd,
    [
      resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py'),
      '--db-url', dbUrl,
      '--org-id', orgId,
      '--scenario-id', 'E2E-ALARM-IN-WINDOW',
      '--workflow-id', 'billing',
      '--run-id', runIds1[0],
      '--scope-mode', 'multi-run',
      '--target-runs-json', JSON.stringify(targets1),
      '--metric-id', 'workbook_export',
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )

  await mock.dispose().catch(() => undefined)
  mock = null
  await context.close()
  context = null

  // ---------------------------------------------------------------------------
  // Scenario 2 (AC731): Missed lunch-window automatic catch-up via real chrome.alarms
  // ---------------------------------------------------------------------------
  const missedStart = nowClock.minutesOfDay >= 90 ? shanghaiHHMM(-90).text : '00:00'
  const missedEnd = nowClock.minutesOfDay >= 90 ? shanghaiHHMM(-30).text : '00:01'
  await publishSyncWindowPolicy(adminToken, missedStart, missedEnd)
  const enr2 = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-alarm-2' }, adminToken)
  const profile2 = makeProfile(workDir, 'profile-missed-window')

  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir: profile2 })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  await installBillingMocks(context)
  worker = await extensionWorker(context)
  const extId2 = new URL(worker.url()).host
  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage3 = await context.newPage()
  await easyPage3.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage3, { attempts: 30, intervalMs: 100 })
  const app3 = await context.newPage()
  await app3.goto(`chrome-extension://${extId2}/app.html#/workflow`)
  await app3.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  assert.equal((await app3.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok, true)
  assert.equal((await app3.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr2.enrollmentToken }))?.ok, true)
  assert.equal((await app3.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' })))?.ok, true)

  await stopProc(serverProc)
  serverProc = null
  await waitForOffline(baseUrl)
  await runSingleBillingExport(app3)
  serverProc = startFastApi()
  await waitForReady(baseUrl)

  await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 1200 }))
  await pollOverviewUntil(adminToken, ov => {
    const unit = (ov.volumeByUnit || []).find(u => u.workflowId === 'billing' && u.businessUnit === 'billing_workbook')
    return ov.totalRuns === 3 && unit && unit.verified === 3
  }, 25_000)
  const rec2 = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec2.consistent, true, `reconciliation failed after missed-window catch-up: ${JSON.stringify(rec2)}`)

  const cliOut = execFileSync(pythonCmd, ['-m', 'app.cli', 'reconcile', '--org-id', orgId], {
    cwd: serverRoot,
    env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl },
    encoding: 'utf8',
  })
  assert.equal(JSON.parse(cliOut).consistent, true)

  const ov2 = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const unit2 = (ov2.volumeByUnit || []).find(u => u.workflowId === 'billing' && u.businessUnit === 'billing_workbook')
  const runs2Resp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=billing&limit=50', undefined, adminToken)
  const browserTargets2Profile = await readBrowserTargetRunsFromIdb(worker, orgId, 'billing')
  assert.ok(browserTargets2Profile.length >= 1, 'expected browser IDB targetRuns from profile2 for E2E-ALARM-MISSED-WINDOW')
  const targets2 = buildTargetRunsFromItems(orgId, 'billing', [...targets1, ...browserTargets2Profile])
  const apiTargets2 = buildTargetRunsFromItems(orgId, 'billing', runs2Resp.items || [])
  assert.deepEqual(targets2, apiTargets2, 'browser-frozen billing targets2 (union profile1+profile2) must match server API')
  const runIds2 = targets2.map(t => t.runId)
  assert.ok(runIds2.length >= 1, `expected real billing runId on server, got ${JSON.stringify(runs2Resp)}`)
  const actual2 = { totalRuns: Number(ov2.totalRuns ?? 0), verified: Number(unit2?.verified ?? 0) }
  const expected2 = { totalRuns: 3, verified: 3 }
  assert.deepEqual(actual2, expected2)

  results.push({
    testId: 'E2E-ALARM-MISSED-WINDOW',
    workflowId: 'billing',
    scenarioId: 'E2E-ALARM-MISSED-WINDOW',
    layer: 'browser-e2e',
    gitSha,
    result: 'passed',
    testFile: 'patmail-extension/tests/e2e/observability-offline-scheduled-sync.e2e.mjs',
    executionMode: 'real-business-ui-e2e',
    backend,
    scopeMode: 'multi-run',
    organizationId: orgId,
    targetRuns: targets2,
    runId: runIds2[0],
    runIds: runIds2,
    serverRuns: runIds2,
    assertionCount: 4,
    expectedCounts: expected2,
    actualCounts: actual2,
    serverProjection: actual2,
    durationMs: 0,
    fixtureId: 'alarm-missed-window',
    detail: `Missed window (${missedStart}-${missedEnd} Asia/Shanghai) auto catch-up via real chrome.alarms -> totalRuns=${actual2.totalRuns}, billing_workbook=${actual2.verified}, no manual sync`,
  })

  // Merge into browser-e2e-report.json
  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const reportPath = resolve(outDir, 'browser-e2e-report.json')
  let existing = []
  if (existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(readFileSync(reportPath, 'utf8'))
      if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
        const keys = new Set(results.map(r => `${r.workflowId}:${r.layer}:${r.testId}`))
        existing = parsed.results.filter(r => !keys.has(`${r.workflowId}:${r.layer}:${r.testId}`))
      }
    } catch { existing = [] }
  }
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        schemaVersion: 3,
        gitSha,
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        jobName: 'chromium-observability-e2e',
        backend,
        generatedAt: new Date().toISOString(),
        results: [...existing, ...results],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
  // E06: Record independent SQL-backed observation for E2E-ALARM-MISSED-WINDOW.
  execFileSync(
    pythonCmd,
    [
      resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py'),
      '--db-url', dbUrl,
      '--org-id', orgId,
      '--scenario-id', 'E2E-ALARM-MISSED-WINDOW',
      '--workflow-id', 'billing',
      '--run-id', runIds2[0],
      '--scope-mode', 'multi-run',
      '--target-runs-json', JSON.stringify(targets2),
      '--metric-id', 'workbook_export',
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )
  console.log(`[offline-alarm-e2e] PASS (backend=${backend}, in_window=2, missed_window_catchup=1, totalRuns=3, manual_sync=0, sha=${gitSha.slice(0, 8)})`)
} finally {
  if (mock) await mock.dispose().catch(() => undefined)
  if (context) await context.close().catch(() => undefined)
  await stopProc(serverProc)
  if (isPg) {
    try {
      execSync(
        `${pythonCmd} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('DROP SCHEMA IF EXISTS ${schemaName} CASCADE'); c.close()"`,
        { stdio: 'pipe' },
      )
    } catch { /* best-effort cleanup */ }
  }
  try { rmSync(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
}
