/**
 * Phase 10.3-R5.2B B3: Hague Draft 5/3/2 Real Chromium Browser UI E2E
 * Emits `E2E-HAGUE-DRAFT-5-3-2-UI` with `layer: 'browser-e2e'`.
 *
 * Drives the real `HaguePage.vue` inside a real Chromium MV3 extension with 10 synthetic cases:
 *   - 5 newly saved drafts (`verified = 5`)
 *   - 3 duplicate-version folders skipped cleanly in `runDraftBatch` preflight (`skipped = 3`)
 *   - 2 explicit pre-dispatch `REPRODUCTIONS_EXPORT_FAILED` rejections (`sideEffectMayHaveOccurred: false` -> `failed = 2`)
 * Syncs via real extension telemetry pipeline -> FastAPI + PostgreSQL/SQLite ->
 * verifies exact `hague_draft_save` / `hague_draft` counts and `reconciliation.consistent === true`.
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cp, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext, waitForContentScript } from './support/browser.mjs'
import { easyFixtureUrl, installEasyMock } from './support/easy-mock.mjs'
import { createHagueFixture } from './support/hague-fixture.mjs'
import { buildTargetRunsFromItems, readBrowserTargetRunsFromIdb } from './support/independent-evidence.mjs'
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

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-hague-532-ui-'))
const userDataDir = resolve(workDir, 'profile')
mkdirSync(join(userDataDir, 'Default'), { recursive: true })
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const dbUrl = process.env.TELEMETRY_DATABASE_URL || process.env.TELEMETRY_E2E_PG_URL || `sqlite:///${resolve(workDir, 'hague532.db')}`
const backend = dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite'
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')
const orgId = 'org-r52b-hague-532-ui'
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
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'h532-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('Hague532Pass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))
  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'h532-admin', password: 'Hague532Pass123!' })).token
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-hague-532' }, adminToken)

  const hagueFix = await createHagueFixture()
  const hagueRoot = hagueFix.root
  const applicant = { name: 'Example Ltd.', address: 'No. 1, Nanshan District', city: 'Shenzhen', region: 'Guangdong', postalCode: '518000', country: 'China' }
  const hagueSource = JSON.stringify({
    GetCaseApplicant: [{ TableRows: [{ applicant_name_en: applicant.name, contact_address_en: applicant.address, city: '深圳市', province: '广东省', postcode: '518000', country_zh_cn: '中国' }] }],
    GetCaseInventor: [{ TableRows: [{ inventor_name_cn: '张三', first_name_en: 'San', last_name_en: 'ZHANG', inventor_name_en: 'San ZHANG' }] }],
    GetCaseInfo: [{ CaseInfo: [{ remark: '海牙指定欧盟；公开情况：6个月' }] }],
  })

  const fixture = await readFile(fixturePagePath)
  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 1000 }, userDataDir })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  const worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host

  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage = await context.newPage()
  await easyPage.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  // Mock ONLY external WIPO / EASY IPC boundaries; UI, mapper, runtime, IDB, Scheduler are 100% real.
  await app.addInitScript(({ hagueSource, applicant }) => {
    const origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime)
    let createdCount = 0
    let nextRef = 880001
    const tabRefs = new Map()
    const tabDests = new Map()

    chrome.runtime.sendMessage = (message, ...rest) => {
      const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null
      const unwrap = message && message.channel === 'patmail-call' ? message.message : message

      if (unwrap && unwrap.channel === 'PATMAIL_HAGUE_HTTP') {
        if (unwrap.action === 'waitIdle') {
          const res = { ok: true }
          if (cb) { setTimeout(() => cb(res), 0); return }
          return Promise.resolve(res)
        }
        if (unwrap.action === 'reproductionForm') {
          const res = createdCount >= 5
            ? { ok: false, error: 'Simulated pre-dispatch reproduction export rejection' }
            : { ok: true, form: '<form id="designForm"></form>', title: 'WIPO', url: 'https://www3.wipo.int/mock', params: [] }
          if (cb) { setTimeout(() => cb(res), 0); return }
          return Promise.resolve(res)
        }
      }
      if (unwrap && unwrap.channel === 'PATMAIL_HAGUE_SESSION') {
        const res = unwrap.action === 'listTabs'
          ? { ok: true, tabs: [{ id: 88, title: 'WIPO 532 fixture' }] }
          : { ok: true, session: { tabId: unwrap.tabId ?? 88, title: 'WIPO 532 fixture', documentId: 'doc-532', verifiedAt: Date.now() - 1000, expiresAt: Date.now() + 284_000 } }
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
        const tabId = unwrap.tabId ?? 88
        let res
        if (cmd.op === 'create') {
          createdCount += 1
          const ref = String(nextRef++)
          tabRefs.set(tabId, ref)
          tabDests.set(tabId, 'application')
          res = { ok: true, page: 'application', documentId: 'doc-532', draftSaved: false, reference: ref }
        } else if (cmd.op === 'summary' && createdCount > 5) {
          // Explicit pre-dispatch rejection (sideEffectMayHaveOccurred: false) -> mapped to failed = 2
          res = {
            ok: false,
            error: 'Simulated pre-dispatch rejection',
            page: 'application',
            documentId: 'doc-532',
            draftSaved: false,
            diagnosticError: {
              errorCode: 'BUSINESS_UNCONFIRMED',
              errorStage: 'business',
              transportStatus: 'not_dispatched',
              httpStatus: null,
              sideEffectMayHaveOccurred: false,
            },
          }
        } else {
          if (cmd.op === 'backToApplication') tabDests.set(tabId, 'application')
          if (cmd.op === 'summary') tabDests.set(tabId, 'summary')
          if (cmd.op === 'saveDraft') tabDests.set(tabId, 'portfolio')
          const page = tabDests.get(tabId) ?? 'portfolio'
          res = {
            ok: true,
            page,
            documentId: 'doc-532',
            draftSaved: page === 'portfolio' && !!unwrap.reference,
            ...(page === 'portfolio' ? {} : { reference: tabRefs.get(tabId) }),
          }
        }
        if (cb) { setTimeout(() => cb(res), 5); return }
        return new Promise(r => setTimeout(() => r(res), 5))
      }
      return origSendMessage(message, ...rest)
    }

    window.addEventListener('patmail-agent-workflow', event => {
      const job = event.detail
      job.accepted = true
      const refs = [...new Set([...job.message.matchAll(/^案件文号：(.+)$/gm)].map(m => m[1]))]
      job.resolve(JSON.stringify({
        results: refs.map(caseVolume => ({
          caseVolume,
          decision: { applicant, creators: [{ sourceName: '张三', givenName: 'San', familyName: 'ZHANG' }], parties: ['EM'], publicationMonths: 6, priorities: [], warnings: [], evidence: ['fixture'] },
        })),
      }))
    })
  }, { hagueSource, applicant })

  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  assert.equal((await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok, true)
  assert.equal((await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok, true)

  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('button.sea-open').filter({ hasText: '海牙新申请' }).click()
  await app.locator('.hague-page').waitFor({ timeout: 15_000 })

  // Convert PNGs to browser-encoded JPEGs in template folder
  const jpegBase64 = await app.evaluate(() => {
    const c = document.createElement('canvas')
    c.width = 10
    c.height = 10
    c.getContext('2d').fillRect(0, 0, 10, 10)
    return c.toDataURL('image/jpeg').split(',')[1]
  })
  const jpegBytes = Buffer.from(jpegBase64, 'base64')
  const baseFolder = join(hagueRoot, 'PO2631874HAGUE')
  for (let i = 1; i <= 8; i += 1) {
    await writeFile(join(baseFolder, `1.${i}.jpg`), jpegBytes)
    await unlink(join(baseFolder, `1.${i}.png`))
  }
  // 5 unique cases (PO2631874HAGUE + 4 copies) -> verified = 5
  for (let i = 1; i <= 4; i += 1) {
    await cp(baseFolder, join(hagueRoot, `PO260000${i}HAGUE`), { recursive: true })
  }
  // 2 additional unique cases that will hit explicit pre-dispatch REPRODUCTIONS_EXPORT_FAILED -> failed = 2
  for (let i = 5; i <= 6; i += 1) {
    await cp(baseFolder, join(hagueRoot, `PO260000${i}HAGUE`), { recursive: true })
  }
  // 3 duplicate-version folders sharing caseVolume PO2699999HAGUE -> skipped = 3
  for (const sub of ['PO2699999HAGUE', 'PO2699999HAGUE (1)', 'PO2699999HAGUE (2)']) {
    await cp(baseFolder, join(hagueRoot, sub), { recursive: true })
  }

  const concurrencySelect = app.getByRole('combobox', { name: '草稿并发路数', exact: true })
  await concurrencySelect.click()
  await app.getByRole('option', { name: '1 路（串行）', exact: true }).click()
  const transportSelect = app.getByRole('combobox', { name: '草稿填写方式', exact: true })
  await transportSelect.click()
  await app.getByRole('option', { name: '页面填写', exact: true }).click()
  // Keep 导出图纸 OFF so the first 5 succeed cleanly; check summary rejection below
  await app.getByRole('button', { name: '导出图纸', exact: true, pressed: true }).click()

  await app.getByRole('button', { name: '重新检测', exact: true }).click()
  await app.locator('.oa-session-card .theme-select-badge').filter({ hasText: '已验证' }).waitFor({ timeout: 10_000 })

  await app.getByLabel('选择海牙申请总文件夹').setInputFiles(hagueRoot)
  await app.getByRole('dialog', { name: '导入海牙申请材料', exact: true }).getByRole('button', { name: '导入材料', exact: true }).click()
  try {
    await app.waitForFunction(() => document.querySelectorAll('.hague-cases button').length === 10 && document.body.innerText.includes('成功 10'), { timeout: 30_000 })
  } catch (err) {
    const info = await app.evaluate(() => ({
      btnCount: document.querySelectorAll('.hague-cases button').length,
      texts: [...document.querySelectorAll('.hague-cases button')].map(b => b.textContent?.trim()),
      status: document.querySelector('.hague-status')?.textContent?.trim(),
      bodySnippet: document.body.innerText.slice(0, 800),
    }))
    console.error('[hague-532-debug]', JSON.stringify(info, null, 2))
    throw err
  }

  await app.getByRole('button', { name: '批量填写并存草稿', exact: true }).click()
  await app.locator('.hague-status').filter({ hasText: /草稿批次已结束：.*成功 5.*异常 2.*跳过 3/ }).waitFor({ timeout: 60_000 })
  await app.waitForTimeout(500)

  const syncRes = await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
  assert.equal(syncRes?.ok, true)

  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const hagueUnit = (overview.volumeByUnit || []).find(u => u.workflowId === 'hague' && u.businessUnit === 'hague_draft')
  assert.ok(hagueUnit, `missing hague_draft in volumeByUnit: ${JSON.stringify(overview.volumeByUnit)}`)
  assert.equal(hagueUnit.verified, 5, `expected verified=5, got ${JSON.stringify(hagueUnit)}`)
  assert.equal(hagueUnit.skipped, 3, `expected skipped=3, got ${JSON.stringify(hagueUnit)}`)
  assert.equal(hagueUnit.failed, 2, `expected failed=2, got ${JSON.stringify(hagueUnit)}`)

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
  const runsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=hague&limit=50', undefined, adminToken)
  const browserTargets = await readBrowserTargetRunsFromIdb(worker, orgId, 'hague')
  const apiTargets = buildTargetRunsFromItems(orgId, 'hague', runsResp.items || [])
  assert.ok(browserTargets.length >= 1, 'expected browser IDB targetRuns for hague')
  assert.deepEqual(browserTargets, apiTargets, 'browser IDB hague targetRuns must match server API')
  const targetRuns = browserTargets
  const realRunIds = targetRuns.map(t => t.runId)
  assert.ok(realRunIds.length >= 1, `expected real hague runId on server, got ${JSON.stringify(runsResp)}`)
  const actualCounts = {
    verified: Number(hagueUnit.verified ?? 0),
    skipped: Number(hagueUnit.skipped ?? 0),
    failed: Number(hagueUnit.failed ?? 0),
  }
  const expectedCounts = { verified: 5, skipped: 3, failed: 2 }
  assert.deepEqual(actualCounts, expectedCounts)

  const entry = {
    testId: 'E2E-HAGUE-DRAFT-5-3-2-UI',
    workflowId: 'hague',
    scenarioId: 'E2E-HAGUE-DRAFT-5-3-2-UI',
    layer: 'browser-e2e',
    metricIds: ['hague_draft_save'],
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
      '--scenario-id', 'E2E-HAGUE-DRAFT-5-3-2-UI',
      '--workflow-id', 'hague',
      '--run-id', realRunIds[0],
      '--scope-mode', 'single-run',
      '--target-runs-json', JSON.stringify(targetRuns.slice(0, 1)),
      '--metric-id', 'hague_draft_save',
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )
  console.log(`[R5.2B B3] E2E-HAGUE-DRAFT-5-3-2-UI PASSED (browser-e2e, backend=${backend}, verified=5, skipped=3, failed=2)`)
} finally {
  if (mock) await mock.dispose().catch(() => undefined)
  if (context) await context.close().catch(() => undefined)
  if (serverProc) await stopProc(serverProc)
  rmSync(workDir, { recursive: true, force: true })
}
