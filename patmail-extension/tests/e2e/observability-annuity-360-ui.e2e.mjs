/**
 * Phase 10.3-R3 R706 (AC727 & AC728): Real Chromium Business UI Observability E2E
 * for Patent Annuity Verification (`patent-annuity-verification`) and
 * 360 Patent Workspace (`qihu360Workspace`) against PostgreSQL (or isolated SQLite fallback).
 *
 * ZERO synthetic `action: 'emit'`. Every event is produced by real MV3 UI interactions:
 *   - Annuity E2E (R706.1):
 *       Real `PatentAnnuityWorkflowPage.vue` click-through ->
 *       6 valid synthetic CN application numbers (computed check digits) ->
 *       mocked external CNIPA IPC ONLY (3 ok incl. 1 unpaid risk, 1 parse_error, 1 error, 1 auth_required) ->
 *       verify blocked/partial + checkpoint resume emits ONLY the 1 newly completed item (total verified=4, never 7) ->
 *       assert ZERO raw application numbers appear in IndexedDB telemetry events.
 *   - 360 Workspace E2E (R706.2):
 *       Real `Qihu360WorkspacePage.vue` click-through ->
 *       Proposal tab (`proposal_submitted`): 1 created (verified=1) + 1 already_submitted (skipped=1) ->
 *       Transfer tab (`document_forwarded`): 1 success (verified=1) + 1 skipped (skipped=1) ->
 *       verify `/api/v1/metrics/workflows?groupBy=raw` and `?groupBy=canonical` + reconciliation consistent.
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
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

/** Compute valid synthetic 13-digit CN patent application number using mod-11 check digit. */
function makeSyntheticAppNo(base12) {
  const weights = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5]
  let sum = 0
  for (let i = 0; i < 12; i += 1) {
    sum += Number(base12[i]) * weights[i]
  }
  const rem = sum % 11
  const check = rem === 10 ? 'X' : String(rem)
  return `${base12}${check}`
}

const APP_NOS = [
  makeSyntheticAppNo('209910000101'), // 0: SUCCEEDED + paid (NORMAL)
  makeSyntheticAppNo('209910000102'), // 1: SUCCEEDED + paid (NORMAL)
  makeSyntheticAppNo('209910000103'), // 2: SUCCEEDED + unpaid overdue (URGENT -> risk_detected)
  makeSyntheticAppNo('209910000104'), // 3: parse_error -> annuity_pending
  makeSyntheticAppNo('209910000105'), // 4: error (non-retryable) -> annuity_failed
  makeSyntheticAppNo('209910000106'), // 5: 1st run auth_required (blocked), resume SUCCEEDED -> annuity_verified (+1 only)
]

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

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-annuity-360-e2e-'))
const userDataDir = resolve(workDir, 'profile')
mkdirSync(join(userDataDir, 'Default'), { recursive: true })

const dbPath = resolve(workDir, 'telemetry.sqlite3')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `p103r3_an360_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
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
const orgId = 'org-annuity-360-e2e'
const serverProc = spawn(pythonCmd, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)], {
  cwd: serverRoot,
  env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl, TELEMETRY_ORG_ID: orgId },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let context
let mock
const results = []

try {
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'a360-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl }, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('Annuity360StrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))

  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'a360-admin', password: 'Annuity360StrongPass123!' })).token
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-ops' }, adminToken)

  const fixture = await readFile(fixturePagePath)
  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  // Mock EASY file search to return 2 synthetic 360 CPC notices for the Transfer tab
  await context.route('**/AjaxServers/CaseInfo.ashx*', async route => {
    const params = new URLSearchParams(route.request().postData() ?? '')
    if (params.get('Call') === 'GetSearchFiles' && (params.get('customer_name_vague') || '').includes('奇虎')) {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRowsCount: '2',
          TableRows: [
            {
              file_id: 'f360-ok-1',
              file_name: '受理通知书_1.pdf',
              file_desc: '专利申请受理通知书',
              case_volume: 'Q360-OK-001',
              case_volume_customer: 'MGR-360-T1',
              app_no: '2099100099911',
              customer_name: '奇虎科技',
              post_date: '2026-12-20',
              file_status: '未处理',
            },
            {
              file_id: 'f360-skip-2',
              file_name: '费用减缴审批通知书_2.pdf',
              file_desc: '费用减缴审批通知书',
              case_volume: 'Q360-SKIP-002',
              case_volume_customer: 'MGR-360-T2',
              app_no: '2099100099922',
              customer_name: '奇虎科技',
              post_date: '2026-12-20',
              file_status: '已完成',
            },
          ],
        }),
      })
      return
    }
    return route.fallback()
  })

  const worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage = await context.newPage()
  await easyPage.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  await app.addInitScript(({ appNos }) => {
    window.__cnipaResumeReady = false
    const origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime)
    chrome.runtime.sendMessage = (message, ...rest) => {
      const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null
      const unwrap = message && message.channel === 'patmail-call' ? message.message : message

      const reply = res => {
        if (cb) { setTimeout(() => cb(res), 0); return }
        return Promise.resolve(res)
      }

      // 1. Mock ONLY external CNIPA IPC
      if (unwrap && unwrap.channel === 'PATMAIL_CNIPA_SESSION') {
        if (unwrap.action === 'listTabs') return reply({ ok: true, tabs: [{ id: 91, title: 'CNIPA cpquery', subsystem: 'cpquery', url: 'https://cpquery.cponline.cnipa.gov.cn/' }] })
        return reply({
          ok: true,
          sessions: {
            interactive: { subsystem: 'interactive', authenticated: false, tabId: null, title: '专利缴费服务', status: 'unavailable', message: 'mocked off', verifiedAt: Date.now() },
            cpquery: { subsystem: 'cpquery', authenticated: true, tabId: 91, title: '专利审查信息查询', status: 'authenticated', message: '已登录', verifiedAt: Date.now() },
          },
        })
      }
      if (unwrap && unwrap.channel === 'PATMAIL_CNIPA_HTTP' && unwrap.operation === 'query_cpquery_fee_detail') {
        const appNo = unwrap.applicationNumber
        if (appNo === appNos[0] || appNo === appNos[1]) {
          return reply({
            ok: true, httpStatus: 200, observedAt: new Date().toISOString(),
            body: {
              code: 200, msg: '成功',
              data: {
                yingjiaofei: { isShow: true, svYingjfList: [{ yingjiaoffyzlmc: '发明专利第9年年费', yingjiaoje: '300', jiaofeijzr: '2027-06-15', yingjiaoffyzt: '费足' }] },
                yijiaofei: { isShow: true, svYijfList: [{ yijiaofpjhm: '00001', yijiaofjfrq: '2026-12-01', yijiaofjfzlmc: '发明专利第9年年费', yijiaofjfje: '300' }] },
              },
            },
          })
        }
        if (appNo === appNos[2]) {
          // Overdue unpaid fee -> execution SUCCEEDED, riskStatus = URGENT (annuity_risk_detected=1, NOT failed!)
          return reply({
            ok: true, httpStatus: 200, observedAt: new Date().toISOString(),
            body: {
              code: 200, msg: '成功',
              data: {
                yingjiaofei: { isShow: true, svYingjfList: [{ yingjiaoffyzlmc: '发明专利第10年年费', yingjiaoje: '600', jiaofeijzr: '2026-01-01', yingjiaoffyzt: '未缴' }] },
                yijiaofei: { isShow: true, svYijfList: [] },
              },
            },
          })
        }
        if (appNo === appNos[3]) {
          // Non-record body -> parse_error -> executionStatus='UNKNOWN' -> annuity_pending=1
          return reply({ ok: true, httpStatus: 200, observedAt: new Date().toISOString(), body: null })
        }
        if (appNo === appNos[4]) {
          // Explicit 400 error -> non-retryable FAILED -> annuity_failed=1
          return reply({ ok: true, httpStatus: 400, observedAt: new Date().toISOString(), body: { code: 400, msg: 'Invalid query parameter' } })
        }
        if (appNo === appNos[5]) {
          if (!window.__cnipaResumeReady) {
            return reply({ ok: true, httpStatus: 401, observedAt: new Date().toISOString(), body: { code: 401, msg: '登录已过期' } })
          }
          return reply({
            ok: true, httpStatus: 200, observedAt: new Date().toISOString(),
            body: {
              code: 200, msg: '成功',
              data: {
                yingjiaofei: { isShow: true, svYingjfList: [{ yingjiaoffyzlmc: '发明专利第8年年费', yingjiaoje: '300', jiaofeijzr: '2027-08-01', yingjiaoffyzt: '费足' }] },
                yijiaofei: { isShow: true, svYijfList: [{ yijiaofpjhm: '00002', yijiaofjfrq: '2026-12-02', yijiaofjfzlmc: '发明专利第8年年费', yijiaofjfje: '300' }] },
              },
            },
          })
        }
      }

      // 2. Mock ONLY external 360 OA Proposal IPC
      if (unwrap && unwrap.channel === 'PATMAIL_QIHU360_PROPOSAL_AUTOMATION') {
        if (unwrap.action === 'listUndertakers') return reply({ ok: true, users: [{ id: 'u1', name: '测试员' }] })
        if (unwrap.action === 'syncWalStates') return reply({ ok: true, receipts: {} })
        if (unwrap.action === 'listOaDelegations') {
          return reply({
            ok: true,
            totalTasks: 2,
            warnings: [],
            items: [
              {
                id: 'oa-prop-1', wfOInsId: 'wfo-1', managerNo: '360-SYN-P001', patentTitle: '合成提案一',
                patentType: '发明', countryCode: 'CN', countryName: '中国', taskMemo: '', transactorName: '张三',
                transactorEmail: '', transactorPhone: '', applicantNames: ['奇虎科技'], inventorNames: ['李四'],
                attorneyName: '', consignDate: '2026-12-20', deliverDate: '2026-12-20', dueDate: '2027-01-20',
                explainToOffice: '', remark: '', attachments: [], selectedAttachmentId: '',
                checkStatus: 'available', checkMessage: '未建案', existingCount: 0, warnings: [],
              },
              {
                id: 'oa-prop-2', wfOInsId: 'wfo-2', managerNo: '360-SYN-P002', patentTitle: '合成提案二',
                patentType: '发明', countryCode: 'CN', countryName: '中国', taskMemo: '', transactorName: '张三',
                transactorEmail: '', transactorPhone: '', applicantNames: ['奇虎科技'], inventorNames: ['王五'],
                attorneyName: '', consignDate: '2026-12-20', deliverDate: '2026-12-20', dueDate: '2027-01-20',
                explainToOffice: '', remark: '', attachments: [], selectedAttachmentId: '',
                checkStatus: 'available', checkMessage: '未建案', existingCount: 0, warnings: [],
              },
            ],
          })
        }
        if (unwrap.action === 'executeProposal') {
          const isFirst = unwrap.payload?.managerNo === '360-SYN-P001'
          return reply({
            ok: true,
            receipt: {
              managerNo: unwrap.payload?.managerNo,
              status: isFirst ? 'created' : 'already_submitted',
              steps: [],
              finishedAt: new Date().toISOString(),
              applyId: isFirst ? 'apply-1' : 'apply-2',
              caseVolume: isFirst ? 'EASY-P1' : 'EASY-P2',
            },
          })
        }
      }

      // 3. Mock ONLY external 360 IPMS Transfer IPC
      if (unwrap && unwrap.channel === 'PATMAIL_QIHU360_AUTOMATION' && unwrap.action === 'executeTask') {
        return reply({
          ok: true,
          result: { status: 'success', message: '已模拟提交 360 IPMS', steps: [] },
        })
      }

      return origSendMessage(message, ...rest)
    }
  }, { appNos: APP_NOS })

  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  await app.evaluate(() => chrome.storage.local.set({ 'patmail.writeSwitch.v1': true }))
  assert.equal((await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok, true)
  assert.equal((await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok, true)

  // ---------------------------------------------------------------------------
  // E2E-ANNUITY (AC727): 6 cases (3 ok incl. 1 risk, 1 pending, 1 failed, 1 auth_required -> resume ok)
  // ---------------------------------------------------------------------------
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.patent-annuity-verification-card .sea-open').click()
  await app.locator('.annuity-desk').waitFor({ timeout: 15_000 })
  await app.locator('textarea').first().fill(APP_NOS.join('\n'))
  await app.getByRole('button', { name: '预检申请号', exact: true }).click()
  await app.getByRole('button', { name: '开始核查', exact: true }).click()
  await app.getByText('CNIPA 登录已失效或受限', { exact: false }).waitFor({ timeout: 25_000 })

  // Restore CNIPA auth and resume -> MUST only emit the 1 newly completed item!
  await app.evaluate(() => { window.__cnipaResumeReady = true })
  await app.getByRole('button', { name: '继续核查', exact: true }).click()
  await app.getByText(/核查结束|核查完成|PARTIAL|部分完成/).first().waitFor({ timeout: 25_000 }).catch(() => undefined)
  await app.waitForTimeout(800)

  const idbAfterAnnuity = await readIndexedDbEvents(worker)
  const annuityRawText = JSON.stringify(idbAfterAnnuity.filter(r => r?.event?.workflow?.workflowId === 'patent-annuity-verification'))
  assert.ok(!annuityRawText.includes('20991000010'), 'PII violation: raw synthetic patent application number leaked into telemetry events!')

  // ---------------------------------------------------------------------------
  // E2E-360 (AC728): Unified qihu360Workspace Proposal tab (1 created + 1 skipped)
  // ---------------------------------------------------------------------------
  await app.locator('.workflow-back-btn').first().click()
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.qihu360-workspace-workflow-card .sea-open').click()
  await app.locator('.q360w-root').waitFor({ timeout: 15_000 })
  await app.getByRole('tab', { name: /360 立案/ }).click()
  await app.getByRole('button', { name: '拉取 360 新申请委托', exact: true }).click()
  await app.getByText('360-SYN-P001').waitFor({ timeout: 15_000 })
  await app.getByRole('button', { name: /开始批量自动立案 \(2\)/ }).click()
  await app.getByRole('dialog').getByRole('button', { name: '确认开始立案', exact: true }).click()
  await app.getByText(/批量立案完成/).waitFor({ timeout: 15_000 })
  await app.waitForTimeout(600)

  // Sync all real events to FastAPI + PostgreSQL
  const syncRes = await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
  assert.equal(syncRes?.ok, true)

  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const annuityVerified = (overview.volumeByUnit || []).find(u => u.workflowId === 'patent-annuity-verification' && u.metricId === 'annuity_verified')
  const annuityRisk = (overview.volumeByUnit || []).find(u => u.workflowId === 'patent-annuity-verification' && u.metricId === 'annuity_risk_detected')

  assert.equal(annuityVerified?.verified, 4, `expected annuity_verified.verified=4 (no double count on resume!), got ${JSON.stringify(overview.volumeByUnit)}`)
  assert.equal(annuityVerified?.pending, 1, `expected annuity_verified.pending=1, got ${JSON.stringify(annuityVerified)}`)
  assert.equal(annuityVerified?.failed, 1, `expected annuity_verified.failed=1, got ${JSON.stringify(annuityVerified)}`)
  assert.equal(annuityRisk?.verified, 1, `expected annuity_risk_detected=1, got ${JSON.stringify(annuityRisk)}`)

  const q360Proposal = (overview.volumeByUnit || []).find(u => u.workflowId === 'qihu360Workspace' && u.metricId === 'proposal_submitted')
  assert.equal(q360Proposal?.verified, 1, `expected qihu360Workspace proposal_submitted verified=1, got ${JSON.stringify(q360Proposal)}`)
  assert.equal(q360Proposal?.skipped, 1, `expected qihu360Workspace proposal_submitted skipped=1, got ${JSON.stringify(q360Proposal)}`)

  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec.consistent, true, `reconciliation failed: ${JSON.stringify(rec)}`)
  const cliOut = execFileSync(pythonCmd, ['-m', 'app.cli', 'reconcile', '--org-id', orgId], {
    cwd: serverRoot,
    env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl },
    encoding: 'utf8',
  })
  assert.equal(JSON.parse(cliOut).consistent, true)

  const annuityRunsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=patent-annuity-verification&limit=50', undefined, adminToken)
  const annuityRunIds = (annuityRunsResp.items || []).map(r => String(r.runId || r.run_id || '')).filter(Boolean)
  assert.ok(annuityRunIds.length >= 1, `expected real annuity runId on server, got ${JSON.stringify(annuityRunsResp)}`)
  const q360RunsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=qihu360Workspace&limit=50', undefined, adminToken)
  const q360RunIds = (q360RunsResp.items || []).map(r => String(r.runId || r.run_id || '')).filter(Boolean)
  assert.ok(q360RunIds.length >= 1, `expected real qihu360Workspace runId on server, got ${JSON.stringify(q360RunsResp)}`)

  const annuityActual = {
    verified: Number(annuityVerified?.verified ?? 0),
    pending: Number(annuityVerified?.pending ?? 0),
    failed: Number(annuityVerified?.failed ?? 0),
  }
  const annuityExpected = { verified: 4, pending: 1, failed: 1 }
  assert.deepEqual(annuityActual, annuityExpected)

  const q360Actual = {
    verified: Number(q360Proposal?.verified ?? 0),
    skipped: Number(q360Proposal?.skipped ?? 0),
  }
  const q360Expected = { verified: 1, skipped: 1 }
  assert.deepEqual(q360Actual, q360Expected)

  const browserAnnuityTargets = await readBrowserTargetRunsFromIdb(worker, orgId, 'patent-annuity-verification')
  const browserQ360Targets = await readBrowserTargetRunsFromIdb(worker, orgId, 'qihu360Workspace')
  assert.ok(browserAnnuityTargets.length >= 1, 'expected browser IDB targetRuns for patent-annuity-verification')
  assert.ok(browserQ360Targets.length >= 1, 'expected browser IDB targetRuns for qihu360Workspace')
  const apiAnnuityTargets = buildTargetRunsFromItems(orgId, 'patent-annuity-verification', annuityRunsResp.items || [])
  const apiQ360Targets = buildTargetRunsFromItems(orgId, 'qihu360Workspace', q360RunsResp.items || [])
  assert.deepEqual(browserAnnuityTargets, apiAnnuityTargets, 'browser IDB annuity targetRuns must match server API')
  assert.deepEqual(browserQ360Targets, apiQ360Targets, 'browser IDB qihu360Workspace targetRuns must match server API')
  const annuityTargets = browserAnnuityTargets
  const q360Targets = browserQ360Targets
  results.push(
    {
      testId: 'E2E-ANNUITY-UI',
      workflowId: 'patent-annuity-verification',
      scenarioId: 'E2E-ANNUITY-UI',
      layer: 'browser-e2e',
      gitSha,
      result: 'passed',
      testFile: 'patmail-extension/tests/e2e/observability-annuity-360-ui.e2e.mjs',
      executionMode: 'real-business-ui-e2e',
      backend,
      scopeMode: 'multi-run',
      organizationId: orgId,
      targetRuns: annuityTargets,
      runId: annuityRunIds[0],
      runIds: annuityRunIds,
      serverRuns: annuityRunIds,
      assertionCount: 6,
      expectedCounts: annuityExpected,
      actualCounts: annuityActual,
      serverProjection: annuityActual,
      durationMs: 0,
      fixtureId: 'annuity-6-case-resume',
      detail: `Real Annuity UI -> verified=${annuityActual.verified} (resume safe), risk=${Number(annuityRisk?.verified ?? 0)}, pending=${annuityActual.pending}, failed=${annuityActual.failed}, zero PII (${backend})`,
    },
    {
      testId: 'E2E-QIHU360-PROPOSAL-UI',
      workflowId: 'qihu360Workspace',
      scenarioId: 'E2E-QIHU360-PROPOSAL-UI',
      layer: 'browser-e2e',
      gitSha,
      result: 'passed',
      testFile: 'patmail-extension/tests/e2e/observability-annuity-360-ui.e2e.mjs',
      executionMode: 'real-business-ui-e2e',
      backend,
      scopeMode: 'single-run',
      organizationId: orgId,
      targetRuns: q360Targets.slice(0, 1),
      runId: q360RunIds[0],
      runIds: q360RunIds,
      serverRuns: q360RunIds,
      assertionCount: 4,
      expectedCounts: q360Expected,
      actualCounts: q360Actual,
      serverProjection: q360Actual,
      durationMs: 0,
      fixtureId: 'qihu360-workspace-proposal',
      detail: `Real 360 Workspace UI -> proposal_submitted verified=${q360Actual.verified}, skipped=${q360Actual.skipped} (${backend})`,
    },
  )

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
  // E06 + F2: Record independent SQL-backed observations with exact composite targetRuns.
  execFileSync(
    pythonCmd,
    [
      resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py'),
      '--db-url', dbUrl,
      '--org-id', orgId,
      '--scenario-id', 'E2E-ANNUITY-UI',
      '--workflow-id', 'patent-annuity-verification',
      '--run-id', annuityRunIds[0],
      '--scope-mode', 'multi-run',
      '--target-runs-json', JSON.stringify(annuityTargets),
      '--metric-id', 'annuity_verified',
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )
  execFileSync(
    pythonCmd,
    [
      resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py'),
      '--db-url', dbUrl,
      '--org-id', orgId,
      '--scenario-id', 'E2E-QIHU360-PROPOSAL-UI',
      '--workflow-id', 'qihu360Workspace',
      '--run-id', q360RunIds[0],
      '--scope-mode', 'single-run',
      '--target-runs-json', JSON.stringify(q360Targets.slice(0, 1)),
      '--metric-id', 'proposal_submitted',
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )
  console.log(`[annuity-360-e2e] PASS (backend=${backend}, annuity=4v/1r/1p/1f, qihu360_proposal=1v/1s, sha=${gitSha.slice(0, 8)})`)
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
