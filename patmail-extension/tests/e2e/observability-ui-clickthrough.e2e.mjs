/**
 * Real UI Click-Through Observability E2E (no synthetic `action: 'emit'`).
 *
 * Opens the REAL PatMail extension workbench in Chromium, clicks the REAL
 * Billing workflow card to mount `BillingWorkflowPage.vue`, verifies the real
 * Vue page emits `workflow.opened` into real IndexedDB (`patmail-telemetry`),
 * syncs over real HTTP to a real FastAPI subprocess, and verifies server metrics.
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { extensionWorker, launchExtensionContext, waitForContentScript } from './support/browser.mjs'
import { easyFixtureUrl, installEasyMock } from './support/easy-mock.mjs'
import { distDir, fixturePagePath } from './support/paths.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const gitSha = execSync('git rev-parse --short HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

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

async function waitForReady(baseUrl, timeoutMs = 20_000) {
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

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-ui-obs-e2e-'))
const userDataDir = resolve(workDir, 'profile')
const dbPath = resolve(workDir, 'telemetry.sqlite3')
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const dbUrl = `sqlite:///${dbPath.replace(/\\/g, '/')}`
const pythonCmd = process.env.PYTHON_CMD || 'python'

const serverProc = spawn(
  pythonCmd,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
  {
    cwd: serverRoot,
    env: {
      ...process.env,
      TELEMETRY_ENV: 'development',
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ORG_ID: 'org-ui-e2e',
      TELEMETRY_ADMIN_KEY: 'ui-e2e-admin-key-not-prod',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
)

let context
let mock
try {
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'ui-admin', '--org-id', 'org-ui-e2e', '--password-stdin'],
    {
      cwd: serverRoot,
      env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  )
  boot.stdin.write('UiE2eStrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => {
    boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap-admin exited ${code}`))))
  })

  const login = await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'ui-admin',
    password: 'UiE2eStrongPass123!',
  })
  const adminToken = login.token
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-ui' }, adminToken)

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
  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })

  // Configure & enroll real extension against real FastAPI
  const cfgRes = await app.evaluate(
    ({ serverBaseUrl }) =>
      chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }),
    { serverBaseUrl: baseUrl }
  )
  assert.equal(cfgRes?.ok, true)
  const enrollRes = await app.evaluate(
    ({ serverBaseUrl, enrollmentToken }) =>
      chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }),
    { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }
  )
  assert.equal(enrollRes?.ok, true)

  // Real DOM click-through into BillingWorkflowPage.vue (ZERO synthetic action: 'emit')
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.billing-workflow-card .sea-open').click()
  await app.locator('.billing-workflow-page').waitFor({ timeout: 15_000 })
  await app.waitForTimeout(800)

  // Verify real Vue page persisted billing event into real IndexedDB
  const events = await readIndexedDbEvents(worker)
  assert.ok(events.length >= 1, `expected real UI events in IndexedDB, got ${events.length}`)
  const billingOpened = events.find(r => {
    const ev = r?.event ?? r
    return ev?.eventType === 'workflow.opened' && (ev?.workflow?.workflowId === 'billing' || r?.workflowId === 'billing')
  })
  assert.ok(
    billingOpened,
    `expected real workflow.opened for billing, got: ${JSON.stringify(events.slice(0, 5))}`
  )

  // Sync over real HTTP to real FastAPI and verify overview pageVisitCount
  const syncRes = await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
  assert.equal(syncRes?.ok, true)
  assert.equal(syncRes?.status, 'synced', `expected synced, got ${JSON.stringify(syncRes)}`)
  assert.ok((syncRes?.acceptedCount ?? 0) >= 1)

  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  assert.ok(overview.pageVisitCount >= 1, `expected pageVisitCount >= 1, got ${overview.pageVisitCount}`)
  console.log(`[ui-obs-e2e] PASS (real Billing UI click-through -> IndexedDB -> FastAPI pageVisitCount=${overview.pageVisitCount}, sha=${gitSha})`)
} finally {
  if (mock) await mock.dispose().catch(() => undefined)
  if (context) await context.close().catch(() => undefined)
  serverProc.kill('SIGTERM')
  await new Promise(r => setTimeout(r, 300))
  if (!serverProc.killed) serverProc.kill('SIGKILL')
  rmSync(workDir, { recursive: true, force: true })
}
