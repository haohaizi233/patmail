/**
 * Release Review Closure E2E (P0 + P1):
 * Real built MV3 extension (`dist/`), real Chromium persistent context, real `content.js`
 * calling real same-origin `fetch` via `CALL_EASY` (zero `executeScript` suppression),
 * real MV3 Service Worker termination & cold restart via CDP, and real FastAPI telemetry server
 * with two isolated synthetic organizations (`org-p0-o1`, `org-p0-o2`).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'
import { buildActiveSyncWindow } from './support/sync-window.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')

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
      /* server starting */
    }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Telemetry server did not become ready at ${baseUrl}`)
}

async function stopProc(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return
  await new Promise(res => {
    const t = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      res()
    }, 5_000)
    proc.once('exit', () => {
      clearTimeout(t)
      res()
    })
    try {
      proc.kill('SIGTERM')
    } catch {
      /* ignore */
    }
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

function readIdbAll(worker, storeName) {
  return worker.evaluate(name => {
    return new Promise((res, rej) => {
      const req = indexedDB.open('patmail-telemetry')
      req.onerror = () => rej(req.error)
      req.onsuccess = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(name)) {
          db.close()
          res([])
          return
        }
        const tx = db.transaction(name, 'readonly')
        const g = tx.objectStore(name).getAll()
        g.onsuccess = () => {
          db.close()
          res(g.result || [])
        }
        g.onerror = () => {
          db.close()
          rej(g.error)
        }
      }
    })
  }, storeName)
}

async function stopMv3ServiceWorker(ctx, extId) {
  const browser = ctx.browser()
  assert.ok(browser, 'browser handle required for browser-level CDP session')
  const cdp = await browser.newBrowserCDPSession()
  try {
    const { targetInfos } = await cdp.send('Target.getTargets')
    const swTargets = (targetInfos || []).filter(
      t => t.type === 'service_worker' && String(t.url || '').includes(extId),
    )
    assert.ok(swTargets.length >= 1, `expected active MV3 service worker target for ${extId}`)
    const oldIds = new Set(swTargets.map(t => t.targetId))
    for (const t of swTargets) {
      await cdp.send('Target.closeTarget', { targetId: t.targetId })
    }
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const after = await cdp.send('Target.getTargets')
      if (!(after.targetInfos || []).some(t => oldIds.has(t.targetId))) return true
      await new Promise(r => setTimeout(r, 100))
    }
    return false
  } finally {
    await cdp.detach().catch(() => undefined)
  }
}

async function waitForContentPing(page, worker, tabId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const pong = await worker.evaluate(id => chrome.tabs.sendMessage(id, { type: 'PING' }), tabId)
      if (pong?.type === 'PONG') return
    } catch {
      /* content.js still initializing */
    }
    await page.waitForTimeout(150)
  }
  throw new Error('content.js did not respond to PING')
}

async function waitForHttpCondition(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function main() {
  assert.ok(existsSync(resolve(distDir, 'manifest.json')), 'dist/manifest.json missing; run pnpm build first')
  const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-rel-closure-'))
  const userDataDir = resolve(workDir, 'chrome-profile')
  const dbPathO1 = resolve(workDir, 'telemetry-o1.sqlite3')
  const dbPathO2 = resolve(workDir, 'telemetry-o2.sqlite3')
  const serverPortO1 = await getFreePort()
  const serverPortO2 = await getFreePort()
  const baseUrlO1 = `http://127.0.0.1:${serverPortO1}`
  const baseUrlO2 = `http://127.0.0.1:${serverPortO2}`

  const heldResponses = new Map()
  const receivedCalls = []
  const mockSite = createHttpServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://183.36.43.66:88')
    if (req.method === 'GET' && urlObj.pathname === '/target') {
      receivedCalls.push('GET /target')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>PatMail P0/P1 Synthetic Target</title></head><body>ok</body></html>')
      return
    }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      const params = new URLSearchParams(bodyStr)
      const callName = params.get('Call') || urlObj.searchParams.get('Call') || ''
      receivedCalls.push(`${req.method} ${urlObj.pathname}${callName ? `?Call=${callName}` : ''}`)
      if (callName === 'GetUserModel') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ClientInfo: { IsLogin: true, Status: true, Result: false, Message: '' },
            UserModel: { user_id: '11111111-1111-4111-8111-111111111111', user_name: 'fixture', Name: 'Fixture' },
          }),
        )
        return
      }
      if (callName === 'GetApplyTags' || callName === 'GetFlowdirection') {
        heldResponses.set(callName, () => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, call: callName }))
        })
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, call: callName || urlObj.pathname }))
    })
  })
  await new Promise(res => mockSite.listen(0, '127.0.0.1', res))
  const mockAddr = mockSite.address()
  const mockPort = typeof mockAddr === 'object' && mockAddr ? mockAddr.port : 0
  const targetOrigin = 'http://183.36.43.66:88'

  const pyBin = process.platform === 'win32' ? 'python' : 'python3'
  const envO1 = {
    ...process.env,
    TELEMETRY_DATABASE_URL: `sqlite:///${dbPathO1.replace(/\\/g, '/')}`,
    TELEMETRY_ENV: 'development',
    TELEMETRY_DEFAULT_ORG_ID: 'org-p0-o1',
    TELEMETRY_ALLOW_INSECURE_HTTP: 'true',
  }
  const envO2 = {
    ...process.env,
    TELEMETRY_DATABASE_URL: `sqlite:///${dbPathO2.replace(/\\/g, '/')}`,
    TELEMETRY_ENV: 'development',
    TELEMETRY_DEFAULT_ORG_ID: 'org-p0-o2',
    TELEMETRY_ALLOW_INSECURE_HTTP: 'true',
  }
  const bootstrapAdmin = (envForServer, username, orgId, password) =>
    new Promise((resBoot, rejBoot) => {
      const p = spawn(
        pyBin,
        ['-m', 'app.cli', 'bootstrap-admin', '--username', username, '--org-id', orgId, '--password-stdin'],
        { cwd: serverRoot, env: envForServer, stdio: ['pipe', 'pipe', 'pipe'] },
      )
      let errOut = ''
      p.stderr.on('data', d => {
        errOut += String(d)
      })
      p.stdin.write(`${password}\n`)
      p.stdin.end()
      p.on('exit', code =>
        code === 0 ? resBoot() : rejBoot(new Error(`bootstrap-admin ${username} failed (${code}): ${errOut}`)),
      )
    })
  const serverProcO1 = spawn(
    pyBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(serverPortO1)],
    { cwd: serverRoot, env: envO1, stdio: 'pipe' },
  )
  const serverProcO2 = spawn(
    pyBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(serverPortO2)],
    { cwd: serverRoot, env: envO2, stdio: 'pipe' },
  )
  let serverLogs = ''
  for (const sp of [serverProcO1, serverProcO2]) {
    sp.stdout?.on('data', d => {
      serverLogs += String(d)
    })
    sp.stderr?.on('data', d => {
      serverLogs += String(d)
    })
  }

  let ctx = null
  try {
    await Promise.all([waitForReady(baseUrlO1), waitForReady(baseUrlO2)])

    // Bootstrap two isolated synthetic test organizations (O1 and O2) on separate isolated servers
    await bootstrapAdmin(envO1, 'p0-admin-o1', 'org-p0-o1', 'P0StrongPassword1!')
    const adminO1 = (
      await apiJson(baseUrlO1, 'POST', '/api/v1/auth/login', {
        username: 'p0-admin-o1',
        password: 'P0StrongPassword1!',
      })
    ).token
    const enrO1 = await apiJson(baseUrlO1, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-o1' }, adminO1)
    const syncWin = buildActiveSyncWindow({ beforeMinutes: 10, afterMinutes: 30 })

    const publishNetPolicy = async (serverBase, token, networkEnabled) => {
      const draft = await apiJson(
        serverBase,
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
            networkRequests: {
              enabled: networkEnabled,
              sampleRate: 1,
              recordUnscoped: true,
              slowThresholdMs: 3000,
              excludeHosts: [],
            },
          },
          sync: {
            enabled: true,
            timezone: syncWin.timezone,
            windowStart: syncWin.windowStart,
            windowEnd: syncWin.windowEnd,
            jitterMinutes: 0,
            maxBatchEvents: 250,
            maxBatchBytes: 262144,
            compression: 'gzip',
            catchUpMissedWindow: true,
          },
        },
        token,
      )
      await apiJson(serverBase, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft.revision }, token)
    }

    await publishNetPolicy(baseUrlO1, adminO1, true)

    await bootstrapAdmin(envO2, 'p0-admin-o2', 'org-p0-o2', 'P0StrongPassword2!')
    const adminO2 = (
      await apiJson(baseUrlO2, 'POST', '/api/v1/auth/login', {
        username: 'p0-admin-o2',
        password: 'P0StrongPassword2!',
      })
    ).token
    await publishNetPolicy(baseUrlO2, adminO2, true)
    const enrO2 = await apiJson(baseUrlO2, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-o2' }, adminO2)

    // Launch REAL packaged MV3 extension with offline proxy for synthetic EASY origin
    ctx = await launchExtensionContext(distDir, {
      viewport: { width: 1280, height: 800 },
      userDataDir,
      extraArgs: [`--proxy-server=http://127.0.0.1:${mockPort}`, '--proxy-bypass-list=127.0.0.1,localhost'],
    })
    let worker = await extensionWorker(ctx)
    const extId = new URL(worker.url()).host
    const appPage = await ctx.newPage()
    await appPage.goto(`chrome-extension://${extId}/app.html#/workflow`)
    await appPage.waitForTimeout(300)

    const sendTel = (action, payload = {}) =>
      appPage.evaluate(
        ({ a, p }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: a, ...p }),
        { a: action, p: payload },
      )

    assert.equal((await sendTel('configure', { serverBaseUrl: baseUrlO1, enabled: true }))?.ok, true)
    assert.equal(
      (await sendTel('enroll', { serverBaseUrl: baseUrlO1, enrollmentToken: enrO1.enrollmentToken }))?.ok,
      true,
    )
    assert.equal((await sendTel('refreshPolicy'))?.ok, true)

    // Open target page so real content.js injects and hydrates scope epoch
    const targetPage = await ctx.newPage()
    await targetPage.goto(`${targetOrigin}/target`)
    const tabs = await worker.evaluate(() => chrome.tabs.query({}))
    const targetTab = tabs.find(t => t.url === `${targetOrigin}/target`)
    assert.ok(targetTab?.id, 'target tab must exist')
    await waitForContentPing(targetPage, worker, targetTab.id)
    // Wait briefly for content.js storage hydration
    await targetPage.waitForTimeout(300)

    // Fire REAL held in-flight Fetch from content.js via raw O1 worker (never auto-retry after SW stop!)
    const rawSwO1 = ctx.serviceWorkers().find(w => w.url().includes(extId))
    assert.ok(rawSwO1, 'raw O1 service worker must exist')
    const heldPromise = rawSwO1
      .evaluate(
        tabId =>
          chrome.tabs.sendMessage(tabId, {
            type: 'CALL_EASY',
            payload: { handler: 'CaseInfo.ashx', call: 'GetApplyTags', fields: {} },
          }),
        targetTab.id,
      )
      .catch(() => null)
    await waitForHttpCondition(() => heldResponses.has('GetApplyTags'), 'GetApplyTags request')

    // Switch extension enrollment to O2 while O1 fetch is still in flight
    const enrollO2Res = await sendTel('enroll', { serverBaseUrl: baseUrlO2, enrollmentToken: enrO2.enrollmentToken })
    assert.equal(enrollO2Res?.ok, true, `O2 enrollment failed: ${JSON.stringify(enrollO2Res)}`)
    assert.equal(enrollO2Res?.config?.organizationId, 'org-p0-o2')

    // Stamp in-memory SW sentinel before stopping so cold restart is verified irrefutably
    const oldBootTag = `boot-${Date.now()}`
    await worker.evaluate(tag => {
      globalThis.__pmE2eSwBootTag = tag
    }, oldBootTag)
    assert.equal(await worker.evaluate(() => globalThis.__pmE2eSwBootTag), oldBootTag)

    // Stop the live MV3 Service Worker via browser-level CDP while keeping target tab open!
    const stopped = await stopMv3ServiceWorker(ctx, extId)
    assert.equal(stopped, true, 'MV3 Service Worker must stop via CDP')

    // Release held O1 response while old SW is dead
    heldResponses.get('GetApplyTags')()
    await heldPromise
    await targetPage.waitForTimeout(600)

    // Wake fresh MV3 Service Worker from cold start immediately via appPage telemetry health message
    await sendTel('health')
    await new Promise(r => setTimeout(r, 200))
    const nextSw = ctx.serviceWorkers().find(w => w.url().includes(extId)) ?? (await ctx.waitForEvent('serviceworker'))
    const afterBootTag = await nextSw.evaluate(() => globalThis.__pmE2eSwBootTag ?? null)
    const swColdRestarted = afterBootTag !== oldBootTag
    assert.equal(swColdRestarted, true, `expected fresh SW isolate without sentinel, got ${String(afterBootTag)}`)
    worker = await extensionWorker(ctx)

    const freshO2Resp = await worker.evaluate(
      tabId =>
        chrome.tabs.sendMessage(tabId, {
          type: 'CALL_EASY',
          payload: { handler: 'CaseInfo.ashx', call: 'GetZLLanguage', fields: {} },
        }),
      targetTab.id,
    )
    assert.equal(freshO2Resp?.type, 'CALL_EASY_RESULT')
    await targetPage.waitForTimeout(1000)

    // Trigger real sync under O2
    const syncO2 = await sendTel('sync')
    assert.equal(syncO2?.ok, true)

    const o2Apis = await apiJson(baseUrlO2, 'GET', '/api/v1/analytics/network-apis', undefined, adminO2)
    const o2Actions = (o2Apis.items || []).map(i => i.apiAction).filter(Boolean)
    const idbRowsDiag = await readIdbAll(worker, 'events')
    const storageSnapshot = await appPage.evaluate(() => chrome.storage.local.get(null))
    const diagSummary = {
      receivedCalls,
      freshO2Resp,
      syncO2,
      o2Actions,
      storageKeys: Object.keys(storageSnapshot || {}),
      scopeEpoch: storageSnapshot?.patmail_telemetry_scope_epoch_v1 ?? null,
      policyNet: storageSnapshot?.patmail_telemetry_policy_v1?.collection?.networkRequests ?? null,
      idbActions: idbRowsDiag.map(r => ({
        org: r.organizationId,
        gen: r.enrollmentGeneration,
        status: r.status,
        action: r.event?.attributes?.apiAction,
        err: r.lastErrorCode,
      })),
    }
    assert.equal(
      receivedCalls.filter(c => c.includes('GetApplyTags')).length,
      1,
      `GetApplyTags must be sent exactly once under O1: ${JSON.stringify(receivedCalls.filter(c => c.includes('GetApplyTags')))}`,
    )
    assert.ok(!o2Actions.includes('GetApplyTags'), `O1 in-flight leaked into O2: ${JSON.stringify(diagSummary)}`)
    assert.ok(o2Actions.includes('GetZLLanguage'), `Fresh O2 call missing in O2 analytics: ${JSON.stringify(diagSummary)}`)

    const idbRows = await readIdbAll(worker, 'events')
    const leakedLocal = idbRows.filter(
      r => r.organizationId === 'org-p0-o2' && r.event?.attributes?.apiAction === 'GetApplyTags',
    )
    assert.equal(leakedLocal.length, 0, 'O1 in-flight must never be persisted under O2 in IndexedDB')

    // P1: Publish remote policy disabling networkRequests -> refreshPolicy -> verify zero relays & positive control
    await publishNetPolicy(baseUrlO2, adminO2, false)
    assert.equal((await sendTel('refreshPolicy'))?.ok, true)
    await targetPage.waitForTimeout(300)

    const pausedHeldPromise = worker
      .evaluate(
        tabId =>
          chrome.tabs.sendMessage(tabId, {
            type: 'CALL_EASY',
            payload: { handler: 'CaseInfo.ashx', call: 'GetFlowdirection', fields: {} },
          }),
        targetTab.id,
      )
      .catch(() => null)
    await waitForHttpCondition(() => heldResponses.has('GetFlowdirection'), 'GetFlowdirection request')

    // Re-enable remote policy BEFORE held request settles
    await publishNetPolicy(baseUrlO2, adminO2, true)
    assert.equal((await sendTel('refreshPolicy'))?.ok, true)
    await targetPage.waitForTimeout(250)
    heldResponses.get('GetFlowdirection')()
    await pausedHeldPromise
    await targetPage.waitForTimeout(450)

    // Positive control after resume
    const resumedResp = await worker.evaluate(
      tabId =>
        chrome.tabs.sendMessage(tabId, {
          type: 'CALL_EASY',
          payload: { handler: 'CaseInfo.ashx', call: 'IPGetBasicData', fields: {} },
        }),
      targetTab.id,
    )
    assert.equal(resumedResp?.type, 'CALL_EASY_RESULT')
    await targetPage.waitForTimeout(1000)

    assert.equal((await sendTel('sync'))?.ok, true)
    const o2ApisAfter = await apiJson(baseUrlO2, 'GET', '/api/v1/analytics/network-apis', undefined, adminO2)
    const o2ActionsAfter = (o2ApisAfter.items || []).map(i => i.apiAction).filter(Boolean)
    assert.ok(
      !o2ActionsAfter.includes('GetFlowdirection'),
      `paused-initiation request leaked after resume: ${JSON.stringify(o2ActionsAfter)}`,
    )
    assert.ok(
      o2ActionsAfter.includes('IPGetBasicData'),
      `positive control after resume missing: ${JSON.stringify(o2ActionsAfter)}`,
    )

    console.log(
      JSON.stringify({
        passed: true,
        o2ActionsBeforePolicyToggle: o2Actions,
        o2ActionsAfterPolicyToggle: o2ActionsAfter,
        swStoppedViaCdp: stopped,
        swColdRestarted,
        receivedCallsCount: receivedCalls.length,
      }),
    )
  } finally {
    if (ctx) await ctx.close().catch(() => undefined)
    mockSite.close()
    await Promise.all([stopProc(serverProcO1), stopProc(serverProcO2)])
    rmSync(workDir, { recursive: true, force: true })
    if (serverLogs && process.env.DEBUG_SERVER === '1') console.error(serverLogs)
  }
}

await main()
