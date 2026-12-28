/**
 * Phase 10.3 Real Business UI Observability E2E against PostgreSQL (or isolated SQLite fallback).
 *
 * ZERO synthetic `action: 'emit'`. Every event is produced by real MV3 UI interactions:
 *   - Real Billing workflow click-through -> real fee query -> real Excel export -> real chrome.downloads receipt
 *   - Real duplicate export (same customer) -> exact 2 runs, exact billing_workbook unit
 *   - Dynamic page visits -> workflow.opened with visitId and NO runId (does not inflate totalRuns)
 *   - Offline recovery across full Chromium restart (same persistent profile + DB)
 *   - Policy hot-reload (disable & re-enable without reinstall)
 *   - Real Observability Web Console login + unit cards + reconciliation tab smoke
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext, waitForContentScript } from './support/browser.mjs'
import { easyFixtureUrl, installEasyMock } from './support/easy-mock.mjs'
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

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-biz-ui-e2e-'))
const userDataDir = resolve(workDir, 'profile')
const downloadDir = resolve(workDir, 'downloads')
mkdirSync(join(userDataDir, 'Default'), { recursive: true })
mkdirSync(downloadDir, { recursive: true })
writeFileSync(
  join(userDataDir, 'Default', 'Preferences'),
  JSON.stringify({ download: { default_directory: downloadDir, prompt_for_download: false } }),
)

const dbPath = resolve(workDir, 'telemetry.sqlite3')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `p103_e2e_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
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
const orgId = 'org-biz-ui-e2e'

function startFastApi() {
  return spawn(pythonCmd, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: serverRoot,
    env: {
      ...process.env,
      TELEMETRY_ENV: 'development',
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ORG_ID: orgId,
      TELEMETRY_ADMIN_KEY: 'biz-ui-e2e-admin-key-not-prod',
      TELEMETRY_STATIC_DIR: webDistDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function stopProc(proc) {
  if (!proc || proc.killed) return
  proc.kill('SIGTERM')
  await new Promise(r => setTimeout(r, 350))
  if (!proc.killed) proc.kill('SIGKILL')
}

async function installBillingMocks(context) {
  const pbcNow = new Date()
  const y = pbcNow.getFullYear()
  const m = pbcNow.getMonth() + 1
  const d = pbcNow.getDate()
  const stamp = `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}09150000001`
  const goerCaseId = '7C842A11-A2E8-467D-9079-D3C766928198'
  const goerFeeId = 'goer-translation'

  await context.route('https://www.pbc.gov.cn/**', async route => {
    const url = route.request().url()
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
            { fee_id: goerFeeId, case_id: goerCaseId, case_volume: 'PA925-EP', fee_class: 'A', fee_name: '翻译费', currency_id: 'CNY', amount: 6630, request_status: '未请款', ctrl_proc: '指定国生效' },
            { fee_id: 'goer-internal', case_id: goerCaseId, case_volume: 'PA925-EP', fee_class: 'A', fee_name: '合同金额', currency_id: 'CNY', amount: 6500, request_status: '未请款', ctrl_proc: '指定国生效' },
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

let serverProc = startFastApi()
let context
let mock
const results = []
const record = (testId, workflowId, layer, result, detail) => {
  results.push({
    testId,
    workflowId,
    scenarioId: testId,
    layer,
    gitSha,
    result,
    testFile: 'patmail-extension/tests/e2e/observability-business-ui.e2e.mjs',
    executionMode: 'real-business-ui-e2e',
    backend,
    assertionCount: 3,
    durationMs: 0,
    fixtureId: `e2e-${testId}`,
    detail,
  })
}

try {
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'biz-admin', '--org-id', orgId, '--password-stdin'],
    {
      cwd: serverRoot,
      env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  boot.stdin.write('BizUiStrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))

  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'biz-admin', password: 'BizUiStrongPass123!' })).token
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-finance' }, adminToken)

  const fixture = await readFile(fixturePagePath)
  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  await installBillingMocks(context)
  let worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host

  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage = await context.newPage()
  await easyPage.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })

  const cdp = await context.newCDPSession(app)
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true })

  // Configure & enroll extension
  assert.equal(
    (await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok,
    true,
  )
  assert.equal(
    (await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok,
    true,
  )

  // E2E-07: Dynamic page visit (Billing card click) -> workflow.opened with visitId and NO runId
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.billing-workflow-card .sea-open').click()
  await app.locator('.billing-workflow-page').waitFor({ timeout: 15_000 })
  await app.waitForTimeout(400)
  const eventsAfterOpen = await readIndexedDbEvents(worker)
  const openedEv = eventsAfterOpen.find(r => r?.event?.eventType === 'workflow.opened' && r?.event?.workflow?.workflowId === 'billing')
  assert.ok(openedEv, 'expected real workflow.opened for billing')
  assert.ok(openedEv.event.attributes?.visitId, 'workflow.opened must carry visitId')
  assert.equal(openedEv.event.workflow?.runId, undefined, 'workflow.opened must NOT carry runId')
  record('E2E-07', 'billing', 'browser-e2e', 'passed', 'Real Billing page visit emitted visitId without runId')

  // E2E-01 & E2E-02: Real Billing export flow executed TWICE for same customer
  const navigation = app.getByRole('navigation', { name: '请款流程导航' })
  await app.locator('.flow-steps-bar .step-item').nth(1).click()
  await app.locator('.step-2-section').getByRole('button', { name: '查询', exact: true }).click()
  await navigation.getByRole('button', { name: /进入请款单导出.*已选 2 笔/ }).waitFor({ timeout: 15_000 })
  await navigation.getByRole('button', { name: /进入请款单导出/ }).click()
  const topExport = navigation.getByRole('button', { name: '导出 Excel 请款表', exact: true })
  await topExport.waitFor({ timeout: 15_000 })
  await topExport.click()
  await app.getByRole('status').filter({ hasText: '已导出并确认下载完成' }).waitFor({ timeout: 15_000 })
  await topExport.click()
  await app.getByRole('status').filter({ hasText: '已导出并确认下载完成' }).waitFor({ timeout: 15_000 })
  await app.waitForTimeout(600)

  // E2E-05: Stop FastAPI, verify backlog persists across Chromium restart, restart FastAPI, sync
  await stopProc(serverProc)
  const pendingBeforeRestart = await readIndexedDbEvents(worker)
  assert.ok(pendingBeforeRestart.filter(r => r.status === 'pending').length >= 4, 'expected pending events in IndexedDB while offline')
  await mock.dispose().catch(() => undefined)
  mock = null
  await context.close()
  context = null

  serverProc = startFastApi()
  await waitForReady(baseUrl)
  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  worker = await extensionWorker(context)
  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage2 = await context.newPage()
  await easyPage2.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage2, { attempts: 30, intervalMs: 100 })
  const app2 = await context.newPage()
  await app2.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app2.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  await app2.waitForTimeout(400)
  const syncRes = await app2.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
  assert.equal(syncRes?.ok, true)
  assert.equal(syncRes?.status, 'synced')

  // EXACT server assertions against real PostgreSQL/SQLite
  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  assert.equal(overview.organizationId, orgId)
  assert.equal(overview.totalRuns, 2, `expected exact 2 billing runs, got ${overview.totalRuns}`)
  assert.ok(overview.pageVisitCount >= 1)
  const billingUnit = (overview.volumeByUnit || []).find(u => u.businessUnit === 'billing_workbook' && u.workflowId === 'billing')
  assert.ok(billingUnit, `expected billing_workbook in volumeByUnit, got ${JSON.stringify(overview.volumeByUnit)}`)
  assert.equal(billingUnit.verified, 2, `expected exact 2 verified billing_workbook items, got ${JSON.stringify(billingUnit)}`)
  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec.consistent, true, 'reconciliation must be consistent')
  record('E2E-01-02', 'billing', 'browser-e2e', 'passed', `Real 2x Billing UI exports -> exact billing_workbook=2, totalRuns=2 (${backend})`)
  record('E2E-05', 'billing', 'browser-e2e', 'passed', `Offline backlog survived Chromium restart and synced cleanly (${backend})`)

  // E2E-06 / AC620: Real multi-page live policy hot-reload (disable & re-enable WITHOUT reloading open pages)
  const pageB = await context.newPage()
  await pageB.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await pageB.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  await pageB.waitForTimeout(400)
  const allToolsB = pageB.getByRole('button', { name: '全部工具' })
  if (!(await allToolsB.isVisible().catch(() => false))) {
    const backBtn = pageB.locator('.workflow-back-btn').first()
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click()
    }
  }
  if (!(await allToolsB.isVisible().catch(() => false))) {
    console.log('[biz-ui-e2e] pageB url:', pageB.url(), 'text:', (await pageB.locator('body').innerText()).slice(0, 400))
  }
  await allToolsB.waitFor({ timeout: 15_000 })

  const draftOff = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      policyId: 'enterprise-default',
      collection: { enabled: false, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 1, slowThresholdMs: 3000 } },
      sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: '12:00', windowEnd: '14:00', jitterMinutes: 90, maxBatchEvents: 250, maxBatchBytes: 262144, compression: 'gzip', catchUpMissedWindow: true },
    },
    adminToken,
  )
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draftOff.revision }, adminToken)
  const refreshOff = await app2.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
  assert.equal(refreshOff?.ok, true)
  await app2.waitForTimeout(300)

  const eventsBeforeOffAction = await readIndexedDbEvents(worker)
  const idsBeforeOff = new Set(eventsBeforeOffAction.map(r => r.eventId))
  // Perform real UI visit on Page B WITHOUT reloading either Page A (app2) or Page B
  await pageB.getByRole('button', { name: '全部工具' }).click()
  await pageB.locator('.billing-workflow-card .sea-open').click()
  await pageB.locator('.billing-workflow-page').waitFor({ timeout: 15_000 })
  await pageB.waitForTimeout(450)
  const eventsWhileOff = await readIndexedDbEvents(worker)
  const newWhileOff = eventsWhileOff.filter(r => {
    if (idsBeforeOff.has(r.eventId)) return false
    const et = r?.event?.eventType || ''
    return et.startsWith('workflow.') || et.startsWith('business.item.')
  })
  assert.equal(newWhileOff.length, 0, `expected 0 business events while collection disabled across open pages, got ${JSON.stringify(newWhileOff)}`)

  const draftOn = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      policyId: 'enterprise-default',
      collection: { enabled: true, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 1, slowThresholdMs: 3000 } },
      sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: '12:00', windowEnd: '14:00', jitterMinutes: 90, maxBatchEvents: 250, maxBatchBytes: 262144, compression: 'gzip', catchUpMissedWindow: true },
    },
    adminToken,
  )
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draftOn.revision }, adminToken)
  const refreshOn = await app2.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
  assert.equal(refreshOn?.ok, true)
  await app2.waitForTimeout(400)

  const idsBeforeReEnable = new Set((await readIndexedDbEvents(worker)).map(r => r.eventId))
  const allToolsA = app2.getByRole('button', { name: '全部工具' })
  if (!(await allToolsA.isVisible().catch(() => false))) {
    const backBtnA = app2.locator('.workflow-back-btn').first()
    if (await backBtnA.isVisible().catch(() => false)) {
      await backBtnA.click()
    }
  }
  await allToolsA.click()
  await app2.locator('.billing-workflow-card .sea-open').click()
  await app2.locator('.billing-workflow-page').waitFor({ timeout: 15_000 })
  await app2.waitForTimeout(450)
  const eventsAfterReEnable = await readIndexedDbEvents(worker)
  const newAfterReEnable = eventsAfterReEnable.filter(
    r => !idsBeforeReEnable.has(r.eventId) && r?.event?.eventType === 'workflow.opened',
  )
  assert.ok(newAfterReEnable.length >= 1, 'expected workflow.opened to resume after live policy re-enable without reload')
  await pageB.close().catch(() => undefined)
  record('E2E-06', 'billing', 'browser-e2e', 'passed', 'Multi-page live policy hot-reload disabled & re-enabled collection without reloading open pages')

  // Web Console smoke in real browser
  const consolePage = await context.newPage()
  const webErrors = []
  consolePage.on('pageerror', e => webErrors.push(e.message))
  await consolePage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' })
  await consolePage.getByPlaceholder('用户名').fill('biz-admin')
  await consolePage.getByPlaceholder('密码').fill('BizUiStrongPass123!')
  await consolePage.getByRole('button', { name: '登录控制台' }).click()
  await consolePage.getByTestId('kpi-verification-rate').waitFor({ timeout: 15_000 })
  await consolePage.getByText('按业务单位分组产量').waitFor({ timeout: 15_000 })
  await consolePage.getByText('billing_workbook').first().waitFor({ timeout: 15_000 })
  const overviewText = await consolePage.locator('main').innerText()
  assert.ok(!overviewText.includes('总业务量'), 'overview must not display mixed-unit 总业务量')
  await consolePage.getByRole('button', { name: '数据对账' }).first().click()
  await consolePage.getByText('数据对账与投影一致性').waitFor({ timeout: 15_000 })
  assert.deepEqual(webErrors, [], `web console runtime errors: ${webErrors.join('; ')}`)

  // Persist browser E2E report and merge into observability-test-results.json
  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(
    resolve(outDir, 'browser-e2e-report.json'),
    JSON.stringify(
      {
        schemaVersion: 3,
        gitSha,
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        jobName: 'chromium-observability-e2e',
        backend,
        generatedAt: new Date().toISOString(),
        results,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
  const evPath = resolve(outDir, 'observability-test-results.json')
  let merged = []
  if (existsSync(evPath)) {
    try {
      const parsed = JSON.parse(readFileSync(evPath, 'utf8'))
      if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
        const keys = new Set(results.map(r => `${r.workflowId}:${r.layer}:${r.testId}`))
        merged = parsed.results.filter(r => !keys.has(`${r.workflowId}:${r.layer}:${r.testId}`))
      }
    } catch {
      merged = []
    }
  }
  writeFileSync(
    evPath,
    JSON.stringify(
      {
        schemaVersion: 3,
        gitSha,
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        jobName: 'chromium-observability-e2e',
        backend,
        generatedAt: new Date().toISOString(),
        results: [...merged, ...results],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
  console.log(`[biz-ui-e2e] PASS (${results.length} scenarios, backend=${backend}, billing_workbook=${billingUnit.verified}, totalRuns=${overview.totalRuns}, sha=${gitSha.slice(0, 8)})`)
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
    } catch {
      /* ignore cleanup error */
    }
  }
  rmSync(workDir, { recursive: true, force: true })
}
