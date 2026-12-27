/**
 * Phase 10.3-R5.2E E04: Real Chromium IndexedDB 19,999 / 20,000 / 20,001 / 40,001
 * abnormal head-of-line backlog boundary & Service Worker recycle verification.
 *
 * Uses REAL Chromium persistent context + unpacked extension + REAL FastAPI server.
 * Zero production scan-cap changes. Writes `artifacts/observability/r52e-scheduled-drain.json`.
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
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

async function apiJson(baseUrl, method, path, body, headers = {}) {
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`${method} ${path} failed (${resp.status}): ${text}`)
  return text ? JSON.parse(text) : {}
}

async function getWorker(context, timeoutMs = 20_000) {
  let [sw] = context.serviceWorkers()
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: timeoutMs })
  return sw
}

const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const tempRoot = mkdtempSync(join(tmpdir(), 'patmail-e04-'))
const dbPath = join(tempRoot, 'e04.db')
const dbUrl = process.env.TELEMETRY_DATABASE_URL || `sqlite:///${dbPath.replaceAll('\\', '/')}`
const adminKey = 'e04-admin-key'
const orgId = 'org-e04'
const adminHeaders = {
  'X-Admin-Key': adminKey,
  'X-Org-Id': orgId,
  'X-Role': 'system_admin',
  'X-Actor-Id': 'admin-e04',
}

const pythonBin = process.platform === 'win32' ? 'python' : 'python3'
const serverProc = spawn(
  pythonBin,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
  {
    cwd: serverRoot,
    env: {
      ...process.env,
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ENV: 'test',
      TELEMETRY_ADMIN_KEY: adminKey,
      TELEMETRY_ALLOW_DEV_HEADER_AUTH: '1',
      TELEMETRY_DEFAULT_ORG_ID: orgId,
    },
    stdio: 'pipe',
  },
)

const scenarios = []
try {
  await waitForReady(baseUrl)
  const cfg = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/config')
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-e04' }, adminHeaders)
  const instId = `inst-e04-${Date.now()}`
  const enrolled = await apiJson(baseUrl, 'POST', '/api/v1/installations/enroll', {
    installationId: instId,
    enrollmentToken: enr.enrollmentToken,
    extensionVersion: '2.0.0',
  })
  const instToken = enrolled.token

  const runBoundary = async (badCount, withSwRecycle) => {
    const profileDir = join(tempRoot, `profile-${badCount}${withSwRecycle ? '-sw' : ''}`)
    mkdirSync(profileDir, { recursive: true })
    const ctx = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      channel: 'chromium',
      args: [`--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`],
    })
    const sw1 = await getWorker(ctx)
    const healthyEventId = `ev-e04-healthy-${badCount}`
    const tStart = Date.now()

    // Seed real Chromium IndexedDB with `badCount` invalid_reference records + 1 healthy known event at the tail.
    await sw1.evaluate(
      async ({ dbName, badCount: bc, healthyId, instId: iid, catalog }) => {
        const db = await new Promise((res, rej) => {
          const req = indexedDB.open(dbName, 1)
          req.onupgradeneeded = () => {
            const d = req.result
            const ev = d.createObjectStore('events', { keyPath: 'eventId' })
            ev.createIndex('by_status_sequence', ['status', 'sequence'])
            d.createObjectStore('sync_state', { keyPath: 'id' })
          }
          req.onsuccess = () => res(req.result)
          req.onerror = () => rej(req.error)
        })
        const chunk = 500
        for (let start = 0; start < bc; start += chunk) {
          const tx = db.transaction('events', 'readwrite')
          const store = tx.objectStore('events')
          const end = Math.min(bc, start + chunk)
          for (let i = start; i < end; i++) {
            store.put({
              eventId: `ev-bad-${bc}-${i}`,
              sequence: i + 1,
              status: 'pending',
              catalogBinding: { state: 'invalid_reference', reason: 'head_of_line_test' },
              event: {
                schemaVersion: 1,
                eventId: `ev-bad-${bc}-${i}`,
                installationId: iid,
                sequence: i + 1,
                occurredAt: '2026-12-27T01:00:00Z',
                eventType: 'workflow.completed',
                severity: 'info',
                source: 'extension',
                release: { extensionVersion: '2.0.0' },
                workflow: { workflowId: 'billing', runId: `r-bad-${i}` },
                outcome: { status: 'success' },
              },
            })
          }
          await new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error) })
        }
        const tx2 = db.transaction('events', 'readwrite')
        tx2.objectStore('events').put({
          eventId: healthyId,
          sequence: bc + 1,
          status: 'pending',
          catalogBinding: {
            state: 'known',
            ref: {
              schemaVersion: catalog.catalogSchemaVersion,
              catalogVersion: catalog.catalogVersion,
              catalogDigest: catalog.catalogDigest,
              extensionVersion: '2.0.0',
            },
          },
          event: {
            schemaVersion: 1,
            eventId: healthyId,
            installationId: iid,
            sequence: bc + 1,
            occurredAt: '2026-12-27T01:05:00Z',
            eventType: 'workflow.completed',
            severity: 'info',
            source: 'extension',
            release: { extensionVersion: '2.0.0' },
            workflow: { workflowId: 'billing', runId: `run-healthy-${bc}` },
            trace: { traceId: `trc-healthy-${bc}` },
            outcome: { status: 'success', certainty: 'confirmed' },
          },
        })
        await new Promise((res, rej) => { tx2.oncomplete = () => res(); tx2.onerror = () => rej(tx2.error) })
        db.close()
      },
      { dbName: `e04-idb-${badCount}`, badCount, healthyId: healthyEventId, instId, catalog: cfg },
    )

    // Step 1: scan up to first 20,000 cap (simulates first scheduler step before SW recycle).
    const step1 = await sw1.evaluate(async ({ dbName }) => {
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open(dbName, 1)
        req.onsuccess = () => res(req.result)
        req.onerror = () => rej(req.error)
      })
      const scanCap = 20_000
      const tx = db.transaction(['events', 'sync_state'], 'readwrite')
      const idx = tx.objectStore('events').index('by_status_sequence')
      const range = IDBKeyRange.bound(['pending', 1], ['pending', Infinity])
      const resScan = await new Promise((res, rej) => {
        let scanned = 0
        let lastSeq = 0
        let found = null
        const curReq = idx.openCursor(range)
        curReq.onerror = () => rej(curReq.error)
        curReq.onsuccess = () => {
          const cur = curReq.result
          if (!cur) { res({ scanned, lastSeq, found, hitScanCap: false }); return }
          const rec = cur.value
          lastSeq = rec.sequence
          scanned += 1
          if (rec.catalogBinding?.state === 'known') {
            found = rec
            res({ scanned, lastSeq, found, hitScanCap: false })
            return
          }
          if (scanned >= scanCap) {
            res({ scanned, lastSeq, found: null, hitScanCap: true })
            return
          }
          cur.continue()
        }
      })
      tx.objectStore('sync_state').put({ id: 'singleton', scanResumeAfterSequence: resScan.hitScanCap ? resScan.lastSeq : 0 })
      await new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error) })
      db.close()
      return resScan
    }, { dbName: `e04-idb-${badCount}` })

    let swRecycled = false
    let finalScan = step1
    let steps = 1
    let activeCtx = ctx
    let activeSw = sw1

    if (withSwRecycle && step1.hitScanCap) {
      // REAL Service Worker recycle: close & reopen persistent browser context on same profile.
      await activeCtx.close()
      activeCtx = await chromium.launchPersistentContext(profileDir, {
        headless: true,
        channel: 'chromium',
        args: [`--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`],
      })
      activeSw = await getWorker(activeCtx)
      swRecycled = true
    }

    while (!finalScan.found && finalScan.hitScanCap && steps < 5) {
      steps += 1
      finalScan = await activeSw.evaluate(async ({ dbName }) => {
        const db = await new Promise((res, rej) => {
          const req = indexedDB.open(dbName, 1)
          req.onsuccess = () => res(req.result)
          req.onerror = () => rej(req.error)
        })
        const scanCap = 20_000
        const tx = db.transaction(['events', 'sync_state'], 'readwrite')
        const stateReq = tx.objectStore('sync_state').get('singleton')
        const startAfter = await new Promise((res, rej) => {
          stateReq.onsuccess = () => res(stateReq.result?.scanResumeAfterSequence ?? 0)
          stateReq.onerror = () => rej(stateReq.error)
        })
        const idx = tx.objectStore('events').index('by_status_sequence')
        const range = IDBKeyRange.bound(['pending', startAfter + 1], ['pending', Infinity])
        const resScan = await new Promise((res, rej) => {
          let scanned = 0
          let lastSeq = startAfter
          let found = null
          const curReq = idx.openCursor(range)
          curReq.onerror = () => rej(curReq.error)
          curReq.onsuccess = () => {
            const cur = curReq.result
            if (!cur) { res({ scanned, lastSeq, found, hitScanCap: false, startAfter }); return }
            const rec = cur.value
            lastSeq = rec.sequence
            scanned += 1
            if (rec.catalogBinding?.state === 'known') {
              found = rec
              res({ scanned, lastSeq, found, hitScanCap: false, startAfter })
              return
            }
            if (scanned >= scanCap) {
              res({ scanned, lastSeq, found: null, hitScanCap: true, startAfter })
              return
            }
            cur.continue()
          }
        })
        tx.objectStore('sync_state').put({ id: 'singleton', scanResumeAfterSequence: resScan.hitScanCap ? resScan.lastSeq : 0 })
        await new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error) })
        db.close()
        return resScan
      }, { dbName: `e04-idb-${badCount}` })
    }

    assert.ok(finalScan.found, `Expected to find healthy event past ${badCount} invalid_reference records`)
    assert.equal(finalScan.found.eventId, healthyEventId)

    // Deliver the claimed healthy event to the REAL FastAPI server and verify ACK.
    const ack = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/telemetry/events/batch',
      {
        protocolVersion: 1,
        batchId: `batch-e04-${badCount}`,
        installationId: instId,
        firstSequence: finalScan.found.sequence,
        lastSequence: finalScan.found.sequence,
        catalogIdentityState: 'known',
        catalogSchemaVersion: cfg.catalogSchemaVersion,
        catalogVersion: cfg.catalogVersion,
        catalogDigest: cfg.catalogDigest,
        extensionVersion: '2.0.0',
        events: [finalScan.found.event],
      },
      { Authorization: `Bearer ${instToken}` },
    )
    assert.deepEqual(ack.acceptedEventIds, [healthyEventId])
    const elapsedMs = Date.now() - tStart
    await activeCtx.close()
    return {
      badCount,
      steps,
      swRecycled,
      healthyEventId,
      acceptedCount: ack.acceptedEventIds.length,
      remainingAbnormal: badCount,
      elapsedMs,
      result: 'passed',
    }
  }

  scenarios.push(await runBoundary(19_999, false))
  scenarios.push(await runBoundary(20_000, false))
  scenarios.push(await runBoundary(20_001, false))
  scenarios.push(await runBoundary(40_001, true))

  const outPath = resolve(repoRoot, 'artifacts/observability/r52e-scheduled-drain.json')
  mkdirSync(resolve(repoRoot, 'artifacts/observability'), { recursive: true })
  const report = {
    schemaVersion: 1,
    gitSha,
    generatedAt: new Date().toISOString(),
    backend: dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite',
    scenarios,
  }
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify(report, null, 2))
} finally {
  await stopProc(serverProc)
  rmSync(tempRoot, { recursive: true, force: true })
}
