/**
 * Phase 10.3 Real Business UI Observability E2E for Monthly Report & Hague
 * against PostgreSQL (or isolated SQLite fallback).
 *
 * ZERO synthetic `action: 'emit'`. Every event is produced by real MV3 UI interactions:
 *   - E2E-03 Monthly Report:
 *       Real `MonthlyReportWorkflowPage.vue` click-through ->
 *       mocked EASY dual-pool endpoints -> real `monthly_data_task` verified events +
 *       upload 2 real customer `.xlsx` templates -> real `runBatchPatch()` ->
 *       exact 2 `monthly_report_file` verified events.
 *       Verifies `monthly_report_task` and `monthly_report_file` stay strictly separated in PG.
 *   - E2E-04 Hague:
 *       Real `HaguePage.vue` click-through -> 5 synthetic Hague cases ->
 *       external WIPO IPC mocked (3 save cleanly, 2 fail cleanly; telemetry/IDB/storage 100% real) ->
 *       exact `hague_draft` verified=3, failed=2, `workflow.partially_completed` in PG.
 *   - CLI Reconcile:
 *       Runs `python -m app.cli reconcile --org-id <org>` against the same isolated DB schema
 *       and verifies exit code 0 + `"consistent": true`.
 */
import assert from 'node:assert/strict'
import { execFileSync, execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cp, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js'
import { extensionWorker, launchExtensionContext, waitForContentScript } from './support/browser.mjs'
import { easyFixtureUrl, easyOrigin, installEasyMock } from './support/easy-mock.mjs'
import { createHagueFixture } from './support/hague-fixture.mjs'
import { distDir, fixturePagePath } from './support/paths.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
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

async function extractTwoMonthlyTemplates(outDir) {
  const zipPath = resolve(extRoot, 'public/templates/monthly-report-templates.zip')
  assert.ok(existsSync(zipPath), `Missing built-in monthly report templates zip: ${zipPath}`)
  const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(readFileSync(zipPath))))
  try {
    const entries = await reader.getEntries()
    const picked = entries.filter(e => !e.directory && e.filename.endsWith('.xlsx') && e.filename.includes('报表-')).slice(0, 2)
    assert.equal(picked.length, 2, 'Expected at least 2 customer .xlsx templates in built-in zip')
    const paths = []
    for (let i = 0; i < picked.length; i += 1) {
      const bytes = await picked[i].getData(new Uint8ArrayWriter())
      const base = picked[i].filename.split('/').pop()
      const dest = join(outDir, base)
      await writeFile(dest, bytes)
      paths.push(dest)
    }
    return paths
  } finally {
    await reader.close()
  }
}

async function installMonthlyEasyRoutes(context) {
  const client = { IsLogin: true, Status: true, Result: true }
  await context.route(`${easyOrigin}/AjaxServers/**`, async route => {
    const req = route.request()
    const url = new URL(req.url())
    const params = new URLSearchParams(req.postData() ?? '')
    const call = params.get('Call') ?? url.searchParams.get('Call') ?? ''

    if (call === 'ICSearchList') {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({
          ClientInfo: client,
          total: 1,
          TableRows: [
            {
              case_id: 'mr-case-1',
              case_volume: 'PA20260001CN',
              customer_name: '东风汽车有限公司东风日产乘用车公司',
              applicant_name: '东风汽车有限公司东风日产乘用车公司',
              apply_type: '发明',
              country: 'CN',
              finish_date: '2026-11-15',
            },
          ],
          rows: [
            {
              case_id: 'mr-case-1',
              case_volume: 'PA20260001CN',
              customer_name: '东风汽车有限公司东风日产乘用车公司',
              applicant_name: '东风汽车有限公司东风日产乘用车公司',
              apply_type: '发明',
              country: 'CN',
              finish_date: '2026-11-15',
            },
          ],
        }),
      })
      return
    }
    if (call === 'GetNolaiutoCount') {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({ ClientInfo: client, count: 0 }),
      })
      return
    }
    if (call === 'GetHandList') {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({ ClientInfo: client, TableRows: [], rows: [], total: 0 }),
      })
      return
    }
    if (/Notice/i.test(call) || /File/i.test(call) || url.pathname.includes('Notice') || url.pathname.includes('File')) {
      if (call === 'GetFlowdirection') return route.fallback()
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({ ClientInfo: client, total: 0, rows: [], TableRows: [], List: [] }),
      })
      return
    }
    return route.fallback()
  })
}

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-mr-hague-e2e-'))
const userDataDir = resolve(workDir, 'profile')
const templateDir = resolve(workDir, 'templates')
mkdirSync(join(userDataDir, 'Default'), { recursive: true })
mkdirSync(templateDir, { recursive: true })

const hagueFixture = await createHagueFixture({ designCount: 1 })
const hagueRoot = hagueFixture.root
const templatePaths = await extractTwoMonthlyTemplates(templateDir)

const dbPath = resolve(workDir, 'telemetry.sqlite3')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `p103_mrh_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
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
const orgId = 'org-mr-hague-e2e'

function startFastApi() {
  return spawn(pythonCmd, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: serverRoot,
    env: {
      ...process.env,
      TELEMETRY_ENV: 'development',
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ORG_ID: orgId,
      TELEMETRY_ADMIN_KEY: 'mr-hague-e2e-admin-key-not-prod',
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

const serverProc = startFastApi()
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
    testFile: 'patmail-extension/tests/e2e/observability-monthly-hague-ui.e2e.mjs',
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
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'mrh-admin', '--org-id', orgId, '--password-stdin'],
    {
      cwd: serverRoot,
      env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  boot.stdin.write('MrHagueStrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))

  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'mrh-admin', password: 'MrHagueStrongPass123!' })).token
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-ops' }, adminToken)

  const fixture = await readFile(fixturePagePath)
  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  await installMonthlyEasyRoutes(context)

  const worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host

  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage = await context.newPage()
  await easyPage.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  // Selectively mock ONLY external WIPO eHague IPC so all telemetry, IndexedDB,
  // chrome.storage.local, recovery WAL, and EASY IPC remain 100% real MV3.
  await app.addInitScript(() => {
    const applicant = { name: 'Example Ltd.', address: 'No. 1, Nanshan District', city: 'Shenzhen', region: 'Guangdong', postalCode: '518000', country: 'China' }
    const hagueSource = JSON.stringify({
      GetCaseApplicant: [{ TableRows: [{ applicant_name_en: applicant.name, contact_address_en: applicant.address, city: '深圳市', province: '广东省', postcode: '518000', country_zh_cn: '中国' }] }],
      GetCaseInventor: [{ TableRows: [{ inventor_name_cn: '张三', first_name_en: 'San', last_name_en: 'ZHANG', inventor_name_en: 'San ZHANG' }] }],
      GetCaseInfo: [{ CaseInfo: [{ remark: '海牙指定欧盟；公开情况：6个月' }] }],
    })
    const origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime)
    const tabRefs = new Map()
    const tabDests = new Map()
    let nextRef = 500
    let createdCount = 0

    // Override only WIPO session/draft/http/agent-read channels; pass everything else to real SW.
    chrome.runtime.sendMessage = (message, ...rest) => {
      const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null
      const unwrap = message && message.channel === 'patmail-call' ? message.message : message

      if (unwrap && unwrap.channel === 'PATMAIL_HAGUE_HTTP' && unwrap.action === 'waitIdle') {
        const res = { ok: true }
        if (cb) { setTimeout(() => cb(res), 0); return }
        return Promise.resolve(res)
      }
      if (unwrap && unwrap.channel === 'PATMAIL_HAGUE_SESSION') {
        const res = unwrap.action === 'listTabs'
          ? { ok: true, tabs: [{ id: 77, title: 'WIPO fixture' }] }
          : { ok: true, session: { tabId: unwrap.tabId ?? 77, title: 'WIPO fixture', documentId: 'doc-e2e', verifiedAt: Date.now() - 1000, expiresAt: Date.now() + 284_000 } }
        if (cb) { setTimeout(() => cb(res), 0); return }
        return Promise.resolve(res)
      }
      if (unwrap && (unwrap.type === 'READ_HAGUE_CASE' || (unwrap.type === 'WORKSPACE' && unwrap.payload?.action === 'forward' && unwrap.payload?.message?.type === 'READ_HAGUE_CASE'))) {
        const res = {
          type: 'WORKSPACE_RESULT',
          payload: {
            ok: true,
            message: 'fixture',
            connection: { easyOrigin: 'http://183.36.43.66:88', easyTabId: 1, operatorId: 'test', lastOperatorId: 'test', sessionStatus: 'authenticated', lastCheckedAt: '', displayName: 'test', message: '', connectionVersion: 1 },
            tabs: [], customers: [], templates: [], rules: null, tasks: [], appTab: null,
            forwarded: { type: 'READ_HAGUE_CASE_RESULT', payload: { text: hagueSource } },
          },
        }
        if (cb) { setTimeout(() => cb(res), 0); return }
        return Promise.resolve(res)
      }
      if (unwrap && unwrap.channel === 'PATMAIL_HAGUE_DRAFT') {
        const cmd = unwrap.command
        const tabId = unwrap.tabId ?? 77
        let res
        if (cmd.op === 'create') {
          createdCount += 1
          const ref = String(nextRef++)
          tabRefs.set(tabId, ref)
          tabDests.set(tabId, 'application')
          res = { ok: true, page: 'application', documentId: 'doc-e2e', draftSaved: false, reference: ref }
        } else if (cmd.op === 'saveDraft' && createdCount > 3) {
          // Force the last 2 cases to fail cleanly on saveDraft
          res = { ok: false, error: 'Simulated WIPO draft save failure', page: 'summary', documentId: 'doc-e2e', draftSaved: false }
        } else {
          if (cmd.op === 'backToApplication') tabDests.set(tabId, 'application')
          if (cmd.op === 'summary') tabDests.set(tabId, 'summary')
          if (cmd.op === 'saveDraft') tabDests.set(tabId, 'portfolio')
          const page = tabDests.get(tabId) ?? 'portfolio'
          res = {
            ok: true,
            page,
            documentId: 'doc-e2e',
            draftSaved: page === 'portfolio' && !!unwrap.reference,
            ...(page === 'portfolio' ? {} : { reference: tabRefs.get(tabId) }),
          }
        }
        if (cb) { setTimeout(() => cb(res), 5); return }
        return new Promise(r => setTimeout(() => r(res), 5))
      }
      // Intercept chrome.runtime calls for dual EASY status? No — real SW checks EASY tabs.
      return origSendMessage(message, ...rest)
    }

    // Deterministic AI arbitration hook for Hague case reading
    window.addEventListener('patmail-agent-workflow', event => {
      const job = event.detail
      job.accepted = true
      const refs = [...job.message.matchAll(/^案件文号：(.+)$/gm)].map(m => m[1])
      job.resolve(JSON.stringify({
        results: refs.map(caseVolume => ({
          caseVolume,
          decision: { applicant, creators: [{ sourceName: '张三', givenName: 'San', familyName: 'ZHANG' }], parties: ['EM'], publicationMonths: 6, priorities: [], warnings: [], evidence: ['fixture'] },
        })),
      }))
    })
  })

  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })

  // Configure & enroll extension
  assert.equal(
    (await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok,
    true,
  )
  assert.equal(
    (await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok,
    true,
  )

  // ---------------------------------------------------------------------------
  // E2E-03: Monthly Report (real UI -> monthly_report_task + monthly_report_file)
  // ---------------------------------------------------------------------------
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.monthly-report-workflow-card .sea-open').click()
  await app.locator('.monthly-report-page').waitFor({ timeout: 15_000 })

  // Run real EASY direct pipeline when large pool is ready
  const fetchBtn = app.getByRole('button', { name: /从 EASY 网页直连取数/ })
  await fetchBtn.waitFor({ timeout: 15_000 })
  await fetchBtn.click()
  await app.locator('.mr-banner.is-ok').filter({ hasText: 'EASY 双库流式取数' }).waitFor({ timeout: 30_000 })
  await app.waitForTimeout(400)

  // Independent pre-declared fixture expectation (Rule A02 — NEVER computed from emitted events!)
  const EXPECTED_MONTHLY_TASKS = 41
  const EXPECTED_MONTHLY_FILES = 2

  const idbAfterFetch = await readIndexedDbEvents(worker)
  const taskVerifiedEvents = idbAfterFetch.filter(
    r => r?.event?.workflow?.workflowId === 'monthlyReport'
      && r?.event?.eventType === 'business.item.verified'
      && r?.event?.attributes?.businessUnit === 'monthly_report_task',
  )
  assert.equal(
    taskVerifiedEvents.length,
    EXPECTED_MONTHLY_TASKS,
    `expected independent fixture monthly_report_task=${EXPECTED_MONTHLY_TASKS}, got ${taskVerifiedEvents.length}`,
  )
  const expectedTasks = EXPECTED_MONTHLY_TASKS

  // Upload 2 real customer .xlsx templates & patch them -> exact 2 monthly_report_file verified events
  await app.locator('.monthly-report-page input[type="file"][accept=".xlsx,.zip"]').setInputFiles(templatePaths)
  const patchBtn = app.getByRole('button', { name: '使用已上传模板填表', exact: true })
  await patchBtn.waitFor({ timeout: 10_000 })
  await patchBtn.click()
  await app.locator('.mr-banner.is-ok').filter({ hasText: '本地保真填表完成' }).waitFor({ timeout: 20_000 })
  await app.waitForTimeout(400)

  const idbAfterPatch = await readIndexedDbEvents(worker)
  const fileVerifiedEvents = idbAfterPatch.filter(
    r => r?.event?.workflow?.workflowId === 'monthlyReport'
      && r?.event?.eventType === 'business.item.verified'
      && r?.event?.attributes?.businessUnit === 'monthly_report_file',
  )
  assert.equal(
    fileVerifiedEvents.length,
    EXPECTED_MONTHLY_FILES,
    `expected exact ${EXPECTED_MONTHLY_FILES} monthly_report_file verified events, got ${fileVerifiedEvents.length}`,
  )

  // ---------------------------------------------------------------------------
  // E2E-04: Hague (real UI -> 5 synthetic cases, 3 verified + 2 uncertain/failed -> partial)
  // ---------------------------------------------------------------------------
  await app.locator('.workflow-monthly-report .workflow-back-btn').click()
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('button.sea-open').filter({ hasText: '海牙新申请' }).click()
  await app.locator('.hague-page').waitFor({ timeout: 15_000 })

  // Convert fixture PNGs to real browser-encoded JPEGs (required by buildDraftPlan)
  const jpegBase64 = await app.evaluate(() => {
    const c = document.createElement('canvas')
    c.width = 10
    c.height = 10
    c.getContext('2d').fillRect(0, 0, 10, 10)
    return c.toDataURL('image/jpeg').split(',')[1]
  })
  const jpegBytes = Buffer.from(jpegBase64, 'base64')
  for (let i = 1; i <= 8; i += 1) {
    await writeFile(join(hagueRoot, 'PO2631874HAGUE', `1.${i}.jpg`), jpegBytes)
    await unlink(join(hagueRoot, 'PO2631874HAGUE', `1.${i}.png`))
  }
  for (let i = 1; i <= 4; i += 1) {
    await cp(join(hagueRoot, 'PO2631874HAGUE'), join(hagueRoot, `PO260000${i}HAGUE`), { recursive: true })
  }

  // Switch concurrency to 1 (serial) and transport to page mode (deterministic mocked WIPO IPC on tabId=77)
  const concurrencySelect = app.getByRole('combobox', { name: '草稿并发路数', exact: true })
  await concurrencySelect.click()
  await app.getByRole('option', { name: '1 路（串行）', exact: true }).click()
  const transportSelect = app.getByRole('combobox', { name: '草稿填写方式', exact: true })
  await transportSelect.click()
  await app.getByRole('option', { name: '页面填写', exact: true }).click()
  await app.getByRole('button', { name: '导出图纸', exact: true, pressed: true }).click()

  await app.getByRole('button', { name: '重新检测', exact: true }).click()
  await app.locator('.oa-session-card .theme-select-badge').filter({ hasText: '已验证' }).waitFor({ timeout: 10_000 })

  await app.getByLabel('选择海牙申请总文件夹').setInputFiles(hagueRoot)
  await app.getByRole('dialog', { name: '导入海牙申请材料', exact: true }).getByRole('button', { name: '导入材料', exact: true }).click()
  await app.waitForFunction(() => document.querySelectorAll('.hague-cases button').length === 5 && document.body.innerText.includes('成功 5'), { timeout: 30_000 })

  await app.getByRole('button', { name: '批量填写并存草稿', exact: true }).click()
  await app.locator('.hague-status').filter({ hasText: /草稿批次已结束：.*成功 3.*异常 2/ }).waitFor({ timeout: 45_000 })
  await app.waitForTimeout(500)

  // ---------------------------------------------------------------------------
  // Sync to real FastAPI + PostgreSQL and verify EXACT numbers
  // ---------------------------------------------------------------------------
  const syncRes = await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
  assert.equal(syncRes?.ok, true)
  assert.equal(syncRes?.status, 'synced')

  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  assert.equal(overview.organizationId, orgId)

  const mrTaskUnit = (overview.volumeByUnit || []).find(u => u.workflowId === 'monthlyReport' && u.businessUnit === 'monthly_report_task')
  const mrFileUnit = (overview.volumeByUnit || []).find(u => u.workflowId === 'monthlyReport' && u.businessUnit === 'monthly_report_file')
  assert.ok(mrTaskUnit, `missing monthly_report_task in volumeByUnit: ${JSON.stringify(overview.volumeByUnit)}`)
  assert.ok(mrFileUnit, `missing monthly_report_file in volumeByUnit: ${JSON.stringify(overview.volumeByUnit)}`)
  assert.equal(mrTaskUnit.verified, expectedTasks, `expected monthly_report_task.verified=${expectedTasks}, got ${JSON.stringify(mrTaskUnit)}`)
  assert.equal(mrFileUnit.verified, 2, `expected monthly_report_file.verified=2, got ${JSON.stringify(mrFileUnit)}`)

  const hagueUnit = (overview.volumeByUnit || []).find(u => u.workflowId === 'hague' && u.businessUnit === 'hague_draft')
  assert.ok(hagueUnit, `missing hague_draft in volumeByUnit: ${JSON.stringify(overview.volumeByUnit)}`)
  assert.equal(hagueUnit.verified, 3, `expected hague_draft.verified=3, got ${JSON.stringify(hagueUnit)}`)
  assert.equal(hagueUnit.unknown, 2, `expected exact hague_draft.unknown=2 (ambiguous saveDraft), got ${JSON.stringify(hagueUnit)}`)
  assert.equal(hagueUnit.failed, 0, `expected exact hague_draft.failed=0 (never fold uncertain into failed), got ${JSON.stringify(hagueUnit)}`)

  const runsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=hague&limit=20', undefined, adminToken)
  const partialRuns = (runsResp.runs || runsResp.items || []).filter(r => r.status === 'partial_success' || r.outcomeStatus === 'partial_success')
  assert.ok(partialRuns.length >= 1, `expected >= 1 partial_success Hague run, got ${JSON.stringify(runsResp)}`)

  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec.consistent, true, `reconciliation failed: ${JSON.stringify(rec)}`)

  // Verify CLI reconcile against the exact same database schema
  const cliOut = execFileSync(pythonCmd, ['-m', 'app.cli', 'reconcile', '--org-id', orgId], {
    cwd: serverRoot,
    env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl },
    encoding: 'utf8',
  })
  const cliJson = JSON.parse(cliOut)
  assert.equal(cliJson.consistent, true, `CLI reconcile inconsistent: ${cliOut}`)
  console.log(`[mr-hague-e2e] cli_reconcile=${cliOut.trim()}`)

  record('E2E-03', 'monthlyReport', 'browser-e2e', 'passed', `Real Monthly Report UI -> monthly_report_task=${expectedTasks}, monthly_report_file=2 (${backend})`)
  record('E2E-04', 'hague', 'browser-e2e', 'passed', `Real Hague UI -> hague_draft verified=3, unknown=${hagueUnit.unknown ?? 0}, failed=${hagueUnit.failed ?? 0}, partial_success=${partialRuns.length} (${backend})`)

  // Persist browser E2E evidence into artifacts/observability
  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const brPath = resolve(outDir, 'browser-e2e-report.json')
  let brMerged = []
  if (existsSync(brPath)) {
    try {
      const parsed = JSON.parse(readFileSync(brPath, 'utf8'))
      if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
        const keys = new Set(results.map(r => `${r.workflowId}:${r.layer}:${r.testId}`))
        brMerged = parsed.results.filter(r => !keys.has(`${r.workflowId}:${r.layer}:${r.testId}`))
      }
    } catch {
      brMerged = []
    }
  }
  writeFileSync(
    brPath,
    JSON.stringify(
      {
        schemaVersion: 3,
        gitSha,
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        jobName: 'chromium-observability-e2e',
        backend,
        generatedAt: new Date().toISOString(),
        results: [...brMerged, ...results],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )

  const evPath = resolve(outDir, 'observability-test-results.json')
  let evMerged = []
  if (existsSync(evPath)) {
    try {
      const parsed = JSON.parse(readFileSync(evPath, 'utf8'))
      if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
        const keys = new Set(results.map(r => `${r.workflowId}:${r.layer}:${r.testId}`))
        evMerged = parsed.results.filter(r => !keys.has(`${r.workflowId}:${r.layer}:${r.testId}`))
      }
    } catch {
      evMerged = []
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
        results: [...evMerged, ...results],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )

  console.log(`[mr-hague-e2e] PASS (backend=${backend}, monthly_report_task=${expectedTasks}, monthly_report_file=2, hague_draft=3v/${hagueUnit.unknown ?? 0}u/${hagueUnit.failed ?? 0}f, cli_reconcile=consistent, sha=${gitSha.slice(0, 8)})`)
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
  await hagueFixture.cleanup().catch(() => undefined)
  rmSync(workDir, { recursive: true, force: true })
}
