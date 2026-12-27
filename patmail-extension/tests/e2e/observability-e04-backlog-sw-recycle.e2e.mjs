/**
 * Phase 10.3-R5.2E E04: Real Chromium Production `patmail-telemetry` Outbox
 * 19,999 / 20,000 / 20,001 / 40,001 abnormal head-of-line backlog boundary &
 * Service Worker recycle verification via production `chrome.alarms` -> `TelemetrySyncScheduler`.
 *
 * ZERO custom `e04-idb-*` databases. ZERO manual cursor scans. ZERO manual `apiJson` uploads.
 * Every upload is driven strictly by the production `patmail.telemetry.sync` alarm ->
 * `TelemetrySyncScheduler` -> FastAPI -> ACK -> `patmail-telemetry.events` (`status === 'acknowledged'`).
 */
import assert from 'node:assert/strict'
import { execFileSync, execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
import { buildTargetRunsFromItems, readBrowserTargetRunsFromIdb } from './support/independent-evidence.mjs'
import { distDir } from './support/paths.mjs'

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
    } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Telemetry server did not become ready at ${baseUrl}`)
}

async function stopProc(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return
  await new Promise(res => {
    const t = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
      res()
    }, 5_000)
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

function readOutboxRecord(worker, eventId) {
  return worker.evaluate(eid => {
    return new Promise((res, rej) => {
      const req = indexedDB.open('patmail-telemetry')
      req.onerror = () => rej(req.error)
      req.onsuccess = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('events')) { db.close(); res(null); return }
        const tx = db.transaction('events', 'readonly')
        const g = tx.objectStore('events').get(eid)
        g.onsuccess = () => { db.close(); res(g.result || null) }
        g.onerror = () => { db.close(); rej(g.error) }
      }
    })
  }, eventId)
}

function readCursorState(worker) {
  return worker.evaluate(() => {
    return new Promise((res, rej) => {
      const req = indexedDB.open('patmail-telemetry')
      req.onerror = () => rej(req.error)
      req.onsuccess = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('sync_state')) { db.close(); res(null); return }
        const tx = db.transaction('sync_state', 'readonly')
        const g = tx.objectStore('sync_state').get('singleton')
        g.onsuccess = () => { db.close(); res(g.result || null) }
        g.onerror = () => { db.close(); rej(g.error) }
      }
    })
  })
}

function seedProductionOutbox(worker, badCount, healthyEventId, runId, catalog) {
  return worker.evaluate(
    async ({ bc, hid, rid, cat }) => {
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open('patmail-telemetry')
        req.onsuccess = () => res(req.result)
        req.onerror = () => rej(req.error)
      })
      const inst = await new Promise((res, rej) => {
        const tx = db.transaction('installations', 'readonly')
        const g = tx.objectStore('installations').get('singleton')
        g.onsuccess = () => res(g.result)
        g.onerror = () => rej(g.error)
      })
      if (!inst?.installationId) { db.close(); throw new Error('production installation missing in patmail-telemetry') }
      const iid = inst.installationId
      const baseSeq = Number(inst.nextSequence || 1)
      const nowMs = Date.now()
      const nowIso = new Date(nowMs).toISOString()

      // Seed head-of-line invalid_reference records matching exact OutboxRecord schema.
      const chunk = 500
      for (let start = 0; start < bc; start += chunk) {
        const tx = db.transaction('events', 'readwrite')
        const store = tx.objectStore('events')
        const end = Math.min(bc, start + chunk)
        for (let i = start; i < end; i += 1) {
          const seq = baseSeq + i
          const eid = `ev-e04-bad-${bc}-${i}`
          store.put({
            eventId: eid,
            sequence: seq,
            installationId: iid,
            status: 'pending',
            retryCount: 0,
            createdAtMs: nowMs,
            occurredAt: nowIso,
            catalogBinding: { state: 'invalid_reference', reason: 'head_of_line_test', capturedAtMs: nowMs },
            event: {
              schemaVersion: 1,
              eventId: eid,
              installationId: iid,
              sequence: seq,
              occurredAt: nowIso,
              eventType: 'workflow.completed',
              severity: 'info',
              source: 'extension',
              release: { extensionVersion: '2.0.0' },
              workflow: { workflowId: 'patent-annuity-verification', runId: `r-bad-${bc}-${i}` },
              trace: { traceId: `trc-bad-${bc}-${i}` },
              outcome: { status: 'success' },
            },
          })
        }
        await new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error) })
      }

      // Tail healthy known business event.
      const tailSeq = baseSeq + bc
      const tx2 = db.transaction(['events', 'installations', 'sync_state'], 'readwrite')
      tx2.objectStore('events').put({
        eventId: hid,
        sequence: tailSeq,
        installationId: iid,
        status: 'pending',
        retryCount: 0,
        createdAtMs: nowMs,
        occurredAt: nowIso,
        catalogBinding: {
          state: 'known',
          ref: {
            schemaVersion: cat.catalogSchemaVersion,
            catalogVersion: cat.catalogVersion,
            catalogDigest: cat.catalogDigest,
            extensionVersion: '2.0.0',
          },
          capturedAtMs: nowMs,
        },
        catalogRef: {
          schemaVersion: cat.catalogSchemaVersion,
          catalogVersion: cat.catalogVersion,
          catalogDigest: cat.catalogDigest,
          extensionVersion: '2.0.0',
        },
        event: {
          schemaVersion: 1,
          eventId: hid,
          installationId: iid,
          sequence: tailSeq,
          occurredAt: nowIso,
          eventType: 'business.item.verified',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.0.0' },
          workflow: { workflowId: 'patent-annuity-verification', runId: rid },
          trace: { traceId: `trc-${rid}` },
          outcome: { status: 'success', certainty: 'confirmed' },
          metrics: { itemCount: 1 },
          attributes: {
            metricId: 'annuity_verified',
            businessUnit: 'checked_record',
            measurementVersion: 2,
            operationId: `op-${hid}`,
            businessItemId: `op-${hid}`,
          },
        },
      })
      tx2.objectStore('events').put({
        eventId: `${hid}-start`,
        sequence: tailSeq + 1,
        installationId: iid,
        status: 'pending',
        retryCount: 0,
        createdAtMs: nowMs,
        occurredAt: nowIso,
        catalogBinding: {
          state: 'known',
          ref: {
            schemaVersion: cat.catalogSchemaVersion,
            catalogVersion: cat.catalogVersion,
            catalogDigest: cat.catalogDigest,
            extensionVersion: '2.0.0',
          },
          capturedAtMs: nowMs,
        },
        catalogRef: {
          schemaVersion: cat.catalogSchemaVersion,
          catalogVersion: cat.catalogVersion,
          catalogDigest: cat.catalogDigest,
          extensionVersion: '2.0.0',
        },
        event: {
          schemaVersion: 1,
          eventId: `${hid}-start`,
          installationId: iid,
          sequence: tailSeq + 1,
          occurredAt: nowIso,
          eventType: 'workflow.completed',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion: '2.0.0' },
          workflow: { workflowId: 'patent-annuity-verification', runId: rid },
          trace: { traceId: `trc-${rid}` },
          outcome: { status: 'success', durationMs: 120 },
        },
      })
      tx2.objectStore('installations').put({ ...inst, nextSequence: tailSeq + 2 })
      await new Promise((res, rej) => { tx2.oncomplete = () => res(); tx2.onerror = () => rej(tx2.error) })
      db.close()
      return { baseSeq, tailSeq }
    },
    { bc: badCount, hid: healthyEventId, rid: runId, cat: catalog },
  )
}

const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const tempRoot = mkdtempSync(join(tmpdir(), 'patmail-e04-'))
const dbPath = join(tempRoot, 'e04.db')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `r52e_e04_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
const dbUrl = isPg
  ? `${basePgUrl}${basePgUrl.includes('?') ? '&' : '?'}options=-csearch_path%3D${schemaName}`
  : `sqlite:///${dbPath.replaceAll('\\', '/')}`
const backend = isPg ? 'postgresql' : 'sqlite'
const orgId = `org-e04-${Date.now()}`
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')
if (isPg) {
  execSync(
    `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('CREATE SCHEMA ${schemaName}'); c.close()"`,
    { stdio: 'pipe' },
  )
}
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
  TELEMETRY_DEFAULT_ORG_ID: orgId,
}

const serverProc = spawn(
  pythonBin,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
  { cwd: serverRoot, env: serverEnv, stdio: 'pipe' },
)

const scenarios = []
const collectedBrowserTargets = []
try {
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'e04-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('E04StrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))

  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'e04-admin',
    password: 'E04StrongPass123!',
  })).token

  const nowClock = shanghaiHHMM(0)
  const winStart = nowClock.minutesOfDay >= 10 ? shanghaiHHMM(-10).text : '00:00'
  const winEnd = nowClock.minutesOfDay <= 23 * 60 + 35 ? shanghaiHHMM(20).text : '23:59'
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
        windowStart: winStart,
        windowEnd: winEnd,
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
  const cfg = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/config')

  const runBoundary = async (badCount, withSwRecycle, checkDisabledGate) => {
    const profileDir = join(tempRoot, `profile-${badCount}${withSwRecycle ? '-sw' : ''}`)
    mkdirSync(profileDir, { recursive: true })
    const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-e04' }, adminToken)
    let ctx = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir: profileDir })
    let worker = await extensionWorker(ctx)
    const extId = new URL(worker.url()).host
    const app = await ctx.newPage()
    await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
    await app.waitForTimeout(300)

    assert.equal(
      (await app.evaluate(
        ({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }),
        { serverBaseUrl: baseUrl },
      ))?.ok,
      true,
    )
    assert.equal(
      (await app.evaluate(
        ({ serverBaseUrl, enrollmentToken }) =>
          chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }),
        { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken },
      ))?.ok,
      true,
    )
    assert.equal((await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' })))?.ok, true)

    const healthyEventId = `ev-e04-healthy-${badCount}`
    const runId = `run-e04-${badCount}`
    const tStart = Date.now()
    const { baseSeq } = await seedProductionOutbox(worker, badCount, healthyEventId, runId, cfg)

    // Optional unauthorized / upload-disabled gate check: alarm MUST send zero batches and preserve pending status.
    if (checkDisabledGate) {
      await app.evaluate(
        ({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: false }),
        { serverBaseUrl: baseUrl },
      )
      await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 400 }))
      await new Promise(r => setTimeout(r, 1500))
      const recStillPending = await readOutboxRecord(worker, healthyEventId)
      assert.equal(recStillPending?.status, 'pending', 'upload-disabled alarm must leave pending events untouched')
      const runsDisabled = await apiJson(baseUrl, 'GET', `/api/v1/workflow-runs?workflowId=patent-annuity-verification&limit=50`, undefined, adminToken)
      assert.ok(!(runsDisabled.items || []).some(r => r.runId === runId), 'disabled upload must not reach server')
      await app.evaluate(
        ({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }),
        { serverBaseUrl: baseUrl },
      )
      await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
    }

    // Trigger REAL production alarm -> TelemetrySyncScheduler.
    let swRecycled = false
    let cursorMidScan = 0
    await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 500 }))

    // Wait for first alarm sweep to either acknowledge (<=20,000) or persist scanResumeAfterSequence (>20,000).
    const firstDeadline = Date.now() + 30_000
    let acked = false
    while (Date.now() < firstDeadline) {
      const rec = await readOutboxRecord(worker, healthyEventId)
      if (rec?.status === 'acknowledged') {
        acked = true
        break
      }
      const cur = await readCursorState(worker)
      const resumeSeq = Number(cur?.scanResumeAfterSequence || 0)
      if (resumeSeq >= baseSeq + 19_999) {
        cursorMidScan = resumeSeq
        break
      }
      await new Promise(r => setTimeout(r, 25))
    }

    if (withSwRecycle && !acked) {
      assert.ok(cursorMidScan >= baseSeq + 19_999, `expected persisted scanResumeAfterSequence near 20k before SW recycle, got ${cursorMidScan} (base=${baseSeq})`)
      // REAL Chromium browser context close & reopen on identical userDataDir -> forces MV3 SW cold start!
      await ctx.close()
      ctx = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir: profileDir })
      worker = await extensionWorker(ctx)
      swRecycled = true
      const curAfter = await readCursorState(worker)
      const resumeAfter = Number(curAfter?.scanResumeAfterSequence || 0)
      assert.ok(resumeAfter >= cursorMidScan, `persisted scanResumeAfterSequence must survive SW recycle (before=${cursorMidScan}, after=${resumeAfter})`)
      await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 500 }))
    }
    if (withSwRecycle) {
      assert.equal(swRecycled, true, '40,001 boundary test MUST recycle Service Worker mid-scan')
    }

    // Continue alarm sweeps until tail healthy event is ACKed by FastAPI (20k cap per sweep).
    const drainDeadline = Date.now() + 60_000
    while (!acked && Date.now() < drainDeadline) {
      const rec = await readOutboxRecord(worker, healthyEventId)
      if (rec?.status === 'acknowledged') {
        acked = true
        break
      }
      await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 400 }))
      await new Promise(r => setTimeout(r, 1200))
    }
    assert.equal(acked, true, `healthy tail event ${healthyEventId} was not ACKed via production scheduler`)

    const elapsedMs = Date.now() - tStart
    const badSample = await readOutboxRecord(worker, `ev-e04-bad-${badCount}-0`)
    assert.equal(badSample?.status, 'pending', 'invalid_reference head-of-line record must remain preserved locally')
    collectedBrowserTargets.push(
      ...(await readBrowserTargetRunsFromIdb(worker, orgId, 'patent-annuity-verification', { runIds: [runId] })),
    )
    await ctx.close()

    scenarios.push({
      badCount,
      withSwRecycle,
      swRecycled,
      cursorMidScan,
      healthyEventId,
      runId,
      acknowledgedInProductionIdb: acked,
      elapsedMs,
    })
    console.log(`[e04-prod] badCount=${badCount} swRecycled=${swRecycled} cursorMidScan=${cursorMidScan} acked=${acked} ms=${elapsedMs}`)
  }

  await runBoundary(19_999, false, true)
  await runBoundary(20_000, false, false)
  await runBoundary(20_001, false, false)
  await runBoundary(40_001, true, false)

  // Verify ALL 4 healthy runs independently arrived on server & reconciliation holds.
  const ov = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const annUnit = (ov.volumeByUnit || []).find(u => u.workflowId === 'patent-annuity-verification' && u.metricId === 'annuity_verified')
  assert.ok(annUnit && annUnit.verified === 4, `expected 4 verified annuity items across E04 boundaries, got ${JSON.stringify(ov.volumeByUnit)}`)
  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec.consistent, true)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(
    resolve(outDir, 'r52e-scheduled-drain.json'),
    JSON.stringify({ schemaVersion: 2, gitSha, backend, mode: 'production-patmail-telemetry-idb-alarm', scenarios }, null, 2) + '\n',
    'utf8',
  )

  // Append browser-e2e scenario evidence to r5-scenario-report.json.
  const reportPath = resolve(outDir, 'r5-scenario-report.json')
  let existing = []
  if (existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(readFileSync(reportPath, 'utf8'))
      existing = Array.isArray(parsed.results) ? parsed.results : []
    } catch { /* overwrite */ }
  }
  const serverRunsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=patent-annuity-verification&limit=50', undefined, adminToken)
  const browserTargets = buildTargetRunsFromItems(orgId, 'patent-annuity-verification', collectedBrowserTargets)
  const apiTargets = buildTargetRunsFromItems(orgId, 'patent-annuity-verification', serverRunsResp.items || [])
  assert.deepEqual(browserTargets, apiTargets, 'browser IDB E04 targetRuns must match server API')
  const targetRuns = browserTargets
  const serverRunIds = targetRuns.map(t => t.runId)
  const runId40k = 'run-e04-40001'
  assert.ok(serverRunIds.includes(runId40k), `server missing ${runId40k}`)

  const nextResults = existing.filter(e => e.scenarioId !== 'E2E-IDB-SW-RECYCLE-CURSOR')
  nextResults.push({
    testId: 'E2E-IDB-SW-RECYCLE-CURSOR',
    workflowId: 'patent-annuity-verification',
    scenarioId: 'E2E-IDB-SW-RECYCLE-CURSOR',
    layer: 'browser-e2e',
    gitSha,
    result: 'passed',
    testFile: 'patmail-extension/tests/e2e/observability-e04-backlog-sw-recycle.e2e.mjs',
    executionMode: 'real-production-idb-alarm-e2e',
    backend,
    scopeMode: 'multi-run',
    organizationId: orgId,
    targetRuns,
    runId: runId40k,
    runIds: serverRunIds,
    serverRuns: serverRunIds,
    assertionCount: 10,
    expectedCounts: { verified: 4 },
    actualCounts: { verified: Number(annUnit.verified) },
    serverProjection: { verified: Number(annUnit.verified) },
    detail: '19,999/20,000/20,001/40,001 invalid_reference head-of-line backlog + disabled upload gate + real Chromium SW recycle via production patmail-telemetry IDB & chrome.alarms',
  })
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        schemaVersion: 3,
        jobName: process.env.GITHUB_JOB_NAME || 'chromium-observability-e2e',
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || '1'),
        gitSha,
        results: nextResults,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )

  // Write independent SQL-backed server observation.
  execFileSync(
    pythonBin,
    [
      resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py'),
      '--db-url', dbUrl,
      '--org-id', orgId,
      '--scenario-id', 'E2E-IDB-SW-RECYCLE-CURSOR',
      '--workflow-id', 'patent-annuity-verification',
      '--run-id', runId40k,
      '--metric-id', 'annuity_verified',
      '--scope-mode', 'multi-run',
      '--target-runs-json', JSON.stringify(targetRuns),
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )
} finally {
  await stopProc(serverProc)
  if (isPg) {
    try {
      execSync(
        `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('DROP SCHEMA IF EXISTS ${schemaName} CASCADE'); c.close()"`,
        { stdio: 'pipe' },
      )
    } catch { /* best-effort cleanup */ }
  }
  rmSync(tempRoot, { recursive: true, force: true })
}
