/**
 * Phase 10.3-R5.2B B2: 360 Transfer Real Chromium Browser UI E2E
 * Emits `E2E-QIHU360-TRANSFER-UI` with `layer: 'browser-e2e'`.
 *
 * Drives the real `Qihu360TransferWorkflowPage.vue` inside a real Chromium MV3 extension:
 * - Mocks ONLY external EASY search/download endpoints (serving real synthetic PDF 1.4 binary bytes)
 *   and external 360 IPMS IPC (`PATMAIL_QIHU360_AUTOMATION` / `check360IpmsSession`).
 * - Real browser `pdfjs-dist` worker parses real PDF bytes.
 * - Real `execute360TaskViaWal`, `mapQihu360TransferOutcome`, `handle.recordResult`,
 *   IndexedDB, Scheduler, FastAPI, and PostgreSQL/SQLite.
 * - Produces exact `document_forwarded`: verified=2, skipped=1, failed=1.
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
import { buildTargetRunsFromItems, readBrowserTargetRunsFromIdb } from './support/independent-evidence.mjs'
import { distDir, fixturePagePath } from './support/paths.mjs'
import { buildSyntheticPdfBytes } from './support/synthetic-pdf.mjs'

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

const syntheticPdfBytes = buildSyntheticPdfBytes([
  'SYNTHETIC PATENT NOTICE FOR TEST ONLY',
  'APPNO: 2026100000010',
  'OPENNO: CN123456789A',
  'DATE: 2026-12-20',
  'TITLE: Synthetic Transfer Fixture',
])
assert.equal(Buffer.from(syntheticPdfBytes.slice(0, 8)).toString('latin1'), '%PDF-1.4')

const SYNTH_FILES = [
  { fileId: 'file-360-t1', fileNo: 'FNO-1', customerVolume: '360-TR-001', caseVolume: 'EASY-T1', fileDescription: '发明专利申请公布通知书' },
  { fileId: 'file-360-t2', fileNo: 'FNO-2', customerVolume: '360-TR-002', caseVolume: 'EASY-T2', fileDescription: '发明专利申请公布通知书' },
  { fileId: 'file-360-t3', fileNo: 'FNO-3', customerVolume: '360-TR-003', caseVolume: 'EASY-T3', fileDescription: '发明专利申请公布通知书' },
  { fileId: 'file-360-t4', fileNo: 'FNO-4', customerVolume: '360-TR-004', caseVolume: 'EASY-T4', fileDescription: '发明专利申请公布通知书' },
].map((f, idx) => ({
  ...f,
  fileName: `${f.fileId}.pdf`,
  fileStatus: 'UN',
  caseId: `case-${idx + 1}`,
  caseName: `合成转文测试案 ${idx + 1}`,
  applicationNo: `20261000000${idx + 1}0`,
  publicationNo: `CN12345678${idx + 1}A`,
  applicationType: '发明',
  customerName: '360',
  uploadTime: '2026-12-20 10:00:00',
  officialPostDate: '2026-12-20',
}))

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-360-transfer-ui-'))
const userDataDir = resolve(workDir, 'profile')
mkdirSync(join(userDataDir, 'Default'), { recursive: true })
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const dbUrl = process.env.TELEMETRY_DATABASE_URL || process.env.TELEMETRY_E2E_PG_URL || `sqlite:///${resolve(workDir, 'transfer.db')}`
const backend = dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite'
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')
const orgId = 'org-r52b-transfer-ui'
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
}

let serverProc = null
let context = null
let mock = null
try {
  serverProc = spawn(
    pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: serverRoot, env: serverEnv, stdio: 'pipe' },
  )
  await waitForReady(baseUrl)

  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'tr360-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('Tr360Pass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))
  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'tr360-admin', password: 'Tr360Pass123!' })).token
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-360-tr' }, adminToken)

  const fixture = await readFile(fixturePagePath)
  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })

  // Serve real synthetic PDF 1.4 binary bytes on EASY download routes so real pdfjs-dist parses them.
  await context.route('**/AjaxServers/BaseInfo.ashx', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ClientInfo: { IsLogin: true, Status: true, Result: true },
        file_guid: 'synth-pdf-guid-001',
        file_size: syntheticPdfBytes.length,
      }),
    })
  })
  await context.route('**/AjaxServers/FileHandler.ashx**', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/pdf',
      body: Buffer.from(syntheticPdfBytes),
    })
  })
  // Mock external 360 IPMS read-only session/case lookup endpoint
  await context.route('**/common/getdataList**', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ Error: false, PMPATENTMAIN: { Count: 0, Total: 0, Data: [] } }),
    })
  })

  const worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host

  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage = await context.newPage()
  await easyPage.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  await app.addInitScript(({ files }) => {
    // Pre-seed F3 in done ledger so the real UI skips it cleanly as already_done -> skipped = 1.
    try {
      localStorage.setItem('patmail.qihu360TransferWorkflow.done.v1', JSON.stringify(['file-360-t3']))
      localStorage.setItem('patmail.qihu360Workspace.activeMode.v1', 'transfer')
    } catch { /* ignore */ }

    const origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime)
    chrome.runtime.sendMessage = (message, ...rest) => {
      const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null
      const reply = res => {
        if (cb) { setTimeout(() => cb(res), 0); return }
        return Promise.resolve(res)
      }
      const unwrap = message && message.channel === 'patmail-call' ? message.message : message

      // Mock ONLY external EASY search results
      const isSearch =
        unwrap &&
        (unwrap.type === 'SEARCH_FILES' ||
          (unwrap.type === 'WORKSPACE' && unwrap.payload?.action === 'forward' && unwrap.payload?.message?.type === 'SEARCH_FILES'))
      if (isSearch) {
        const inner = {
          type: 'SEARCH_FILES_RESULT',
          payload: {
            ok: true,
            data: { items: files, total: files.length, pageIndex: 1, pageSize: 100, totalPages: 1 },
          },
        }
        if (unwrap.type === 'WORKSPACE') {
          return reply({
            type: 'WORKSPACE_RESULT',
            payload: {
              ok: true,
              message: 'ok',
              connection: { easyOrigin: 'http://183.36.43.66:88', easyTabId: 1, operatorId: 'test', lastOperatorId: 'test', sessionStatus: 'authenticated', lastCheckedAt: '', displayName: 'test', message: '', connectionVersion: 1 },
              tabs: [], customers: [], templates: [], rules: null, tasks: [], appTab: null,
              forwarded: inner,
            },
          })
        }
        return reply(inner)
      }

      // Mock ONLY external 360 IPMS write IPC
      if (unwrap && unwrap.channel === 'PATMAIL_QIHU360_AUTOMATION' && unwrap.action === 'executeTask') {
        const mgr = unwrap.request?.managerNo
        if (mgr === '360-TR-004') {
          return reply({
            ok: true,
            result: { status: 'error', message: 'Simulated 360 IPMS rejection', steps: [] },
          })
        }
        return reply({
          ok: true,
          result: { status: 'success', message: '已模拟提交 360 IPMS', steps: [] },
        })
      }

      return origSendMessage(message, ...rest)
    }
  }, { files: SYNTH_FILES })

  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  await app.evaluate(() => chrome.storage.local.set({ 'patmail.writeSwitch.v1': true }))
  assert.equal((await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok, true)
  assert.equal((await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok, true)

  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.qihu360-workspace-workflow-card .sea-open').click()
  await app.locator('.q360w-root').waitFor({ timeout: 15_000 })
  await app.getByRole('tab', { name: /360 官文/ }).click()
  await app.getByRole('button', { name: '开始检索与分类', exact: true }).click()
  await app.getByText('360-TR-001').waitFor({ timeout: 15_000 })

  // Select all 4 tasks via header checkbox and execute via real UI button
  await app.locator('thead input[type="checkbox"]').first().click()
  const execBtn = app.getByRole('button', { name: /执行选中 \(4\)/ })
  await execBtn.waitFor({ timeout: 10_000 })
  await execBtn.click()
  await app.getByRole('dialog').getByRole('button', { name: /确认|继续|开始/ }).click().catch(() => undefined)

  // Wait for execution bar to return to idle state (button visible again)
  await app.waitForTimeout(1500)
  await app.getByRole('button', { name: /执行选中 \(4\)/ }).waitFor({ timeout: 30_000 })
  await app.waitForTimeout(600)

  const syncRes = await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
  assert.equal(syncRes?.ok, true)

  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const unit = (overview.volumeByUnit || []).find(u => u.workflowId === 'qihu360Workspace' && u.metricId === 'document_forwarded')
  assert.ok(unit, `missing document_forwarded in volumeByUnit: ${JSON.stringify(overview.volumeByUnit)}`)
  assert.equal(unit.verified, 2, `expected verified=2, got ${JSON.stringify(unit)}`)
  assert.equal(unit.skipped, 1, `expected skipped=1, got ${JSON.stringify(unit)}`)
  assert.equal(unit.failed, 1, `expected failed=1, got ${JSON.stringify(unit)}`)

  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec.consistent, true)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const reportPath = resolve(outDir, 'r5-scenario-report.json')
  let existing = []
  if (existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(readFileSync(reportPath, 'utf8'))
      existing = Array.isArray(parsed.results) ? parsed.results : []
    } catch { /* overwrite */ }
  }
  const runsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=qihu360Workspace&limit=50', undefined, adminToken)
  const browserTargets = await readBrowserTargetRunsFromIdb(worker, orgId, 'qihu360Workspace')
  const apiTargets = buildTargetRunsFromItems(orgId, 'qihu360Workspace', runsResp.items || [])
  assert.ok(browserTargets.length >= 1, 'expected browser IDB targetRuns for qihu360Workspace transfer')
  assert.deepEqual(browserTargets, apiTargets, 'browser IDB qihu360 transfer targetRuns must match server API')
  const targetRuns = browserTargets
  const realRunIds = targetRuns.map(t => t.runId)
  assert.ok(realRunIds.length >= 1, `expected real qihu360Workspace runId on server, got ${JSON.stringify(runsResp)}`)
  const actualCounts = {
    verified: Number(unit.verified ?? 0),
    skipped: Number(unit.skipped ?? 0),
    failed: Number(unit.failed ?? 0),
  }
  const expectedCounts = { verified: 2, skipped: 1, failed: 1 }
  assert.deepEqual(actualCounts, expectedCounts)

  const entry = {
    testId: 'E2E-QIHU360-TRANSFER-UI',
    workflowId: 'qihu360Workspace',
    scenarioId: 'E2E-QIHU360-TRANSFER-UI',
    layer: 'browser-e2e',
    metricIds: ['document_forwarded'],
    backend,
    scopeMode: 'single-run',
    organizationId: orgId,
    targetRuns: targetRuns.slice(0, 1),
    runId: realRunIds[0],
    runIds: realRunIds,
    serverRuns: realRunIds,
    assertionCount: 7,
    expectedCounts,
    actualCounts,
    serverProjection: actualCounts,
    gitSha,
    result: 'passed',
    executionMode: 'real-business-ui-e2e',
    timestamp: new Date().toISOString(),
  }
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        schemaVersion: 3,
        jobName: 'chromium-observability-e2e',
        gitSha,
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        results: [...existing.filter(e => e.scenarioId !== entry.scenarioId), entry],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
  const { execFileSync } = await import('node:child_process')
  execFileSync(
    pythonBin,
    [
      resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py'),
      '--db-url', dbUrl,
      '--org-id', orgId,
      '--scenario-id', 'E2E-QIHU360-TRANSFER-UI',
      '--workflow-id', 'qihu360Workspace',
      '--run-id', realRunIds[0],
      '--scope-mode', 'single-run',
      '--target-runs-json', JSON.stringify(targetRuns.slice(0, 1)),
      '--metric-id', 'document_forwarded',
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )
  console.log(`[R5.2B B2] E2E-QIHU360-TRANSFER-UI PASSED (browser-e2e, backend=${backend}, verified=2, skipped=1, failed=1)`)
} finally {
  if (mock) await mock.dispose().catch(() => undefined)
  if (context) await context.close().catch(() => undefined)
  if (serverProc) await stopProc(serverProc)
  rmSync(workDir, { recursive: true, force: true })
}
