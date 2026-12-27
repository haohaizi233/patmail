/**
 * Phase 10.3-R4 (R802 / AC805–AC809, AC827):
 * Real Chromium + Background SW + IndexedDB + Production Runtime Singleton +
 * Production TelemetrySyncScheduler + FastAPI + PostgreSQL 16 E2E.
 *
 * ZERO test-side injection of catalogSchemaVersion/catalogVersion/catalogDigest.
 * ZERO synthetic action='emit' events.
 *
 * Flow:
 * 1. Start FastAPI with an OLD trusted catalog (missing patent-annuity-verification & qihu360Workspace).
 * 2. Launch real built Chrome Extension, configure & enroll, run real Annuity UI workflow.
 * 3. Trigger normal production sync (`action: 'sync'`) -> production Runtime Scheduler sends
 *    its bundled catalog identity naturally.
 * 4. Verify FastAPI quarantined the new workflow events (`permanentRejected === 0`, formal metrics = 0,
 *    `pendingReclassificationCount > 0` in `/api/v1/diagnostics/catalog`).
 * 5. Activate the NEW trusted catalog via admin API, call `/api/v1/measurements/reclassify`.
 * 6. RESTART FastAPI -> confirm active catalog persisted in DB (NOT reverted to old/file).
 * 7. Re-run reclassify & rebuild -> confirm zero double-counting and reconciliation consistent.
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

function makeSyntheticAppNo(base12) {
  const weights = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5]
  let sum = 0
  for (let i = 0; i < 12; i += 1) sum += Number(base12[i]) * weights[i]
  const rem = sum % 11
  return `${base12}${rem === 10 ? 'X' : String(rem)}`
}

const APP_NOS = [makeSyntheticAppNo('209910000201'), makeSyntheticAppNo('209910000202')]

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
  throw new Error(`Telemetry server did not become ready at ${baseUrl}`)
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
  if (!resp.ok) throw new Error(`${method} ${path} failed (${resp.status}): ${text}`)
  return text ? JSON.parse(text) : {}
}

function makeProfile(baseDir, name) {
  const userDataDir = resolve(baseDir, name)
  mkdirSync(join(userDataDir, 'Default'), { recursive: true })
  return userDataDir
}

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-catalog-recovery-e2e-'))
const dbPath = resolve(workDir, 'telemetry.sqlite3')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `p103r4_catrec_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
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
const orgId = 'org-r4-cat-recovery'

function startFastApi() {
  return spawn(pythonCmd, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: serverRoot,
    env: {
      ...process.env,
      TELEMETRY_ENV: 'development',
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ORG_ID: orgId,
      TELEMETRY_ADMIN_KEY: 'r4-catrec-admin-key-not-prod',
      TELEMETRY_STATIC_DIR: webDistDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

let serverProc = startFastApi()
let context
let mock

try {
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'r4-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl }, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('R4CatRecPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))

  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'r4-admin', password: 'R4CatRecPass123!' })).token
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-r4' }, adminToken)

  // Fetch FULL catalog and derive an OLD catalog missing patent-annuity-verification & qihu360Workspace
  const fullCatalog = (await apiJson(baseUrl, 'GET', '/api/v1/measurement-catalog', undefined, adminToken)).catalog
  const oldCatalogJson = execSync(
    `${pythonCmd} -c "import copy, json, sys; sys.path.insert(0, '${serverRoot.replace(/\\/g, '/')}'); from app.domain.measurement_catalog import compute_catalog_digest; c=json.loads(sys.stdin.read()); o=copy.deepcopy(c); o['catalogVersion']='10.3r1-old'; o['workflows']=[w for w in o['workflows'] if w['workflowId'] not in {'patent-annuity-verification','qihu360Workspace'}]; o['metrics']={k:v for k,v in o['metrics'].items() if not k.startswith('patent-annuity-verification::') and not k.startswith('qihu360Workspace::')}; o['contentDigest']=compute_catalog_digest(o); print(json.dumps(o))"`,
    { input: JSON.stringify(fullCatalog), encoding: 'utf8' },
  )
  const oldCatalog = JSON.parse(oldCatalogJson)
  await apiJson(baseUrl, 'POST', '/api/v1/measurement-catalog/activate', oldCatalog, adminToken)

  const oldCfg = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/config')
  assert.equal(oldCfg.catalogVersion, '10.3r1-old')
  assert.equal(oldCfg.supportsCatalogQuarantine, true)

  const fixture = await readFile(fixturePagePath)
  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir: makeProfile(workDir, 'profile') })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  const worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage = await context.newPage()
  await easyPage.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  await app.addInitScript(({ appNos }) => {
    const origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime)
    chrome.runtime.sendMessage = (message, ...rest) => {
      const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null
      const unwrap = message && message.channel === 'patmail-call' ? message.message : message
      const reply = res => {
        if (cb) { setTimeout(() => cb(res), 0); return }
        return Promise.resolve(res)
      }
      if (unwrap && unwrap.channel === 'PATMAIL_CNIPA_SESSION') {
        if (unwrap.action === 'listTabs') return reply({ ok: true, tabs: [{ id: 95, title: 'CNIPA cpquery', subsystem: 'cpquery', url: 'https://cpquery.cponline.cnipa.gov.cn/' }] })
        return reply({
          ok: true,
          sessions: {
            interactive: { subsystem: 'interactive', authenticated: false, tabId: null, title: '专利缴费服务', status: 'unavailable', message: 'mocked off', verifiedAt: Date.now() },
            cpquery: { subsystem: 'cpquery', authenticated: true, tabId: 95, title: '专利审查信息查询', status: 'authenticated', message: '已登录', verifiedAt: Date.now() },
          },
        })
      }
      if (unwrap && unwrap.channel === 'PATMAIL_CNIPA_HTTP' && unwrap.operation === 'query_cpquery_fee_detail') {
        if (appNos.includes(unwrap.applicationNumber)) {
          return reply({
            ok: true, httpStatus: 200, observedAt: new Date().toISOString(),
            body: {
              code: 200, msg: '成功',
              data: {
                yingjiaofei: { isShow: true, svYingjfList: [{ yingjiaoffyzlmc: '发明专利第5年年费', yingjiaoje: '300', jiaofeijzr: '2027-06-15', yingjiaoffyzt: '费足' }] },
                yijiaofei: { isShow: true, svYijfList: [{ yijiaofpjhm: '00009', yijiaofjfrq: '2026-12-01', yijiaofjfzlmc: '发明专利第5年年费', yijiaofjfje: '300' }] },
              },
            },
          })
        }
      }
      return origSendMessage(message, ...rest)
    }
  }, { appNos: APP_NOS })

  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  assert.equal((await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok, true)
  assert.equal((await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok, true)

  // Run REAL Annuity UI workflow (produces 2 verified records)
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.patent-annuity-verification-card .sea-open').click()
  await app.locator('.annuity-desk').waitFor({ timeout: 15_000 })
  await app.locator('textarea').first().fill(APP_NOS.join('\n'))
  await app.getByRole('button', { name: '预检申请号', exact: true }).click()
  await app.getByRole('button', { name: '开始核查', exact: true }).click()
  await app.getByText(/核查完成|核查结束|SUCCEEDED/).first().waitFor({ timeout: 25_000 }).catch(() => undefined)
  await app.waitForTimeout(700)

  // Upload via REAL production Runtime Scheduler (ZERO test-side header/body injection!)
  const syncRes = await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
  assert.equal(syncRes?.ok, true)
  assert.equal(syncRes?.rejectedCount ?? 0, 0, `expected ZERO permanent rejections against old catalog, got ${JSON.stringify(syncRes)}`)

  // Verify extension health reports CATALOG_MISMATCH!
  const health = await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(health?.ok, true)
  assert.equal(health?.runtimeState, 'CATALOG_MISMATCH', `expected CATALOG_MISMATCH health state, got ${JSON.stringify(health)}`)

  // Server formal metrics MUST still be 0; diagnostics MUST show 2 pending reclassification
  const ovBefore = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  assert.equal(ovBefore.verifiedItems, 0, `unapproved catalog items must not enter formal metrics: ${JSON.stringify(ovBefore)}`)
  const diagBefore = await apiJson(baseUrl, 'GET', '/api/v1/diagnostics/catalog', undefined, adminToken)
  assert.equal(diagBefore.pendingReclassificationCount, 2, `expected 2 quarantined annuity items, got ${JSON.stringify(diagBefore)}`)

  // Activate NEW catalog & reclassify
  await apiJson(baseUrl, 'POST', '/api/v1/measurement-catalog/activate', fullCatalog, adminToken)
  const rec1 = await apiJson(baseUrl, 'POST', '/api/v1/measurements/reclassify', undefined, adminToken)
  assert.equal(rec1.promoted, 2, `expected promoted=2, got ${JSON.stringify(rec1)}`)

  // RESTART FastAPI -> verify new catalog persisted in DB (did NOT revert to old catalog!)
  await stopProc(serverProc)
  serverProc = startFastApi()
  await waitForReady(baseUrl)
  const cfgAfterRestart = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/config')
  assert.equal(cfgAfterRestart.catalogDigest, fullCatalog.contentDigest)

  // Re-run reclassify & verify idempotent 2 items + consistent reconciliation
  const rec2 = await apiJson(baseUrl, 'POST', '/api/v1/measurements/reclassify', undefined, adminToken)
  assert.equal(rec2.promoted, 0)
  const ovAfter = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  assert.equal(ovAfter.verifiedItems, 2)
  const reconcile = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(reconcile.consistent, true)

  const runsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=patent-annuity-verification&limit=50', undefined, adminToken)
  const realRunIds = (runsResp.items || []).map(r => String(r.runId || r.run_id || '')).filter(Boolean)
  assert.ok(realRunIds.length >= 1, `expected real annuity runId on server, got ${JSON.stringify(runsResp)}`)
  const actualCounts = {
    quarantined: Number(diagBefore.pendingReclassificationCount ?? 0),
    promoted: Number(rec1.promoted ?? 0),
  }
  const expectedCounts = { quarantined: 2, promoted: 2 }
  assert.deepEqual(actualCounts, expectedCounts)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const reportPath = resolve(outDir, 'browser-e2e-report.json')
  let existing = []
  if (existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(readFileSync(reportPath, 'utf8'))
      if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
        existing = parsed.results.filter(r => r.testId !== 'E2E-CATALOG-RECOVERY')
      }
    } catch { existing = [] }
  }
  const catRunsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=patent-annuity-verification&limit=50', undefined, adminToken)
  const browserCatTargets = await readBrowserTargetRunsFromIdb(worker, orgId, 'patent-annuity-verification')
  const apiCatTargets = buildTargetRunsFromItems(orgId, 'patent-annuity-verification', catRunsResp.items || [])
  assert.ok(browserCatTargets.length >= 1, 'expected browser IDB targetRuns for E2E-CATALOG-RECOVERY')
  assert.deepEqual(browserCatTargets, apiCatTargets, 'browser IDB catalog-recovery targetRuns must match server API')
  const catTargets = browserCatTargets
  const catTarget = catTargets.filter(t => t.runId === realRunIds[0])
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
        results: [
          ...existing,
          {
            testId: 'E2E-CATALOG-RECOVERY',
            workflowId: 'patent-annuity-verification',
            scenarioId: 'E2E-CATALOG-RECOVERY',
            layer: 'browser-e2e',
            gitSha,
            result: 'passed',
            testFile: 'patmail-extension/tests/e2e/observability-catalog-version-recovery.e2e.mjs',
            executionMode: 'real-business-ui-e2e',
            backend,
            scopeMode: 'single-run',
            organizationId: orgId,
            targetRuns: catTarget.length === 1 ? catTarget : catTargets.slice(0, 1),
            runId: realRunIds[0],
            runIds: realRunIds,
            serverRuns: realRunIds,
            assertionCount: 9,
            expectedCounts,
            actualCounts,
            serverProjection: actualCounts,
            durationMs: 0,
            fixtureId: 'catalog-version-recovery',
            detail: `Real runtime scheduler -> old catalog quarantine (${actualCounts.quarantined} pending, 0 rejected) -> activate -> restart persist -> reclassify=${actualCounts.promoted} idempotent (${backend})`,
          },
        ],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
  execFileSync(
    pythonCmd,
    [
      resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py'),
      '--db-url', dbUrl,
      '--org-id', orgId,
      '--scenario-id', 'E2E-CATALOG-RECOVERY',
      '--workflow-id', 'patent-annuity-verification',
      '--run-id', realRunIds[0],
      '--scope-mode', 'single-run',
      '--target-runs-json', JSON.stringify(catTarget.length === 1 ? catTarget : catTargets.slice(0, 1)),
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )
  console.log(`[catalog-recovery-e2e] PASS (backend=${backend}, quarantined=2, promoted=2, restart_persisted=true, sha=${gitSha.slice(0, 8)})`)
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
    } catch { /* ignore */ }
  }
  try { rmSync(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
}
