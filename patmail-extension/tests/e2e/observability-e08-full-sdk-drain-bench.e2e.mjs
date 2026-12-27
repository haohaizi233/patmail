/**
 * Phase 10.3-R5.2E E08: Pre-seeded Outbox Queue Drain Benchmark (1k / 10k / 50k).
 *
 * NOTE: This script pre-seeds `patmail-telemetry` IndexedDB via `store.put()` and triggers
 * `action: 'sync'`. It is explicitly retained as a pre-seeded queue-drain benchmark, NOT as
 * the AC1203 end-to-end `TelemetryClient.emit()` benchmark (see `observability-f3-sdk-e2e-bench.e2e.mjs`).
 * Writes `artifacts/observability/r52e-queue-load.json`.
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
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

function percentile(values, pct) {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.round((pct / 100) * (s.length - 1)))
  return Number(s[idx].toFixed(2))
}

const tiersArg = process.env.E08_TIERS || '1000,10000,50000'
const tiers = tiersArg.split(',').map(v => Number(v.trim())).filter(n => Number.isFinite(n) && n > 0)
const tempRoot = mkdtempSync(join(tmpdir(), 'patmail-e08-drain-'))
const dbPath = join(tempRoot, 'e08-drain.db')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `r52e_e08_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
const dbUrl = isPg
  ? `${basePgUrl}${basePgUrl.includes('?') ? '&' : '?'}options=-csearch_path%3D${schemaName}`
  : `sqlite:///${dbPath.replaceAll('\\', '/')}`
const backend = isPg ? 'postgresql' : 'sqlite'
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')
if (isPg) {
  execSync(
    `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('CREATE SCHEMA ${schemaName}'); c.close()"`,
    { stdio: 'pipe' },
  )
}
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const orgId = `org-e08-drain-${Date.now()}`
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
  TELEMETRY_DEFAULT_ORG_ID: orgId,
  TELEMETRY_MAX_BATCH_EVENTS: '500',
}

const serverProc = spawn(
  pythonBin,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
  { cwd: serverRoot, env: serverEnv, stdio: 'pipe' },
)

const tierResults = []
try {
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'e08-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('E08StrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))

  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'e08-admin',
    password: 'E08StrongPass123!',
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
        maxBatchEvents: 500,
        maxBatchBytes: 524288,
        compression: 'gzip',
        catchUpMissedWindow: true,
      },
    },
    adminToken,
  )
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft.revision }, adminToken)
  const cfg = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/config')

  let cumulativeVerified = 0
  for (const count of tiers) {
    const profileDir = join(tempRoot, `profile-${count}`)
    mkdirSync(profileDir, { recursive: true })
    const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-e08' }, adminToken)
    const ctx = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir: profileDir })
    const worker = await extensionWorker(ctx)
    const extId = new URL(worker.url()).host
    const app = await ctx.newPage()
    await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
    await app.waitForTimeout(250)

    assert.equal((await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok, true)
    assert.equal((await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok, true)
    assert.equal((await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' })))?.ok, true)

    const tWrite0 = Date.now()
    const persisted = await worker.evaluate(
      async ({ n, cat }) => {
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
        const iid = inst.installationId
        const baseSeq = Number(inst.nextSequence || 1)
        const nowMs = Date.now()
        const nowIso = new Date(nowMs).toISOString()
        const ref = {
          schemaVersion: cat.catalogSchemaVersion,
          catalogVersion: cat.catalogVersion,
          catalogDigest: cat.catalogDigest,
          extensionVersion: '2.0.0',
        }
        const chunk = 500
        for (let start = 0; start < n; start += chunk) {
          const tx = db.transaction('events', 'readwrite')
          const store = tx.objectStore('events')
          const end = Math.min(n, start + chunk)
          for (let i = start; i < end; i += 1) {
            const seq = baseSeq + i
            const eid = `ev-e08-drain-${n}-${i}`
            store.put({
              eventId: eid,
              sequence: seq,
              installationId: iid,
              status: 'pending',
              retryCount: 0,
              createdAtMs: nowMs,
              occurredAt: nowIso,
              catalogBinding: { state: 'known', ref, capturedAtMs: nowMs },
              catalogRef: ref,
              event: {
                schemaVersion: 1,
                eventId: eid,
                installationId: iid,
                sequence: seq,
                occurredAt: nowIso,
                eventType: 'business.item.verified',
                severity: 'info',
                source: 'extension',
                release: { extensionVersion: '2.0.0' },
                workflow: { workflowId: 'patent-annuity-verification', runId: `run-e08-drain-${n}` },
                trace: { traceId: `trc-e08-drain-${n}` },
                outcome: { status: 'success', certainty: 'confirmed' },
                metrics: { itemCount: 1 },
                attributes: {
                  metricId: 'annuity_verified',
                  businessUnit: 'checked_record',
                  measurementVersion: 2,
                  operationId: `op-e08-drain-${n}-${i}`,
                  businessItemId: `op-e08-drain-${n}-${i}`,
                },
              },
            })
          }
          await new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error) })
        }
        const txInst = db.transaction('installations', 'readwrite')
        txInst.objectStore('installations').put({ ...inst, nextSequence: baseSeq + n })
        await new Promise((res, rej) => { txInst.oncomplete = () => res(); txInst.onerror = () => rej(txInst.error) })
        db.close()
        return n
      },
      { n: count, cat: cfg },
    )
    const writeMs = Date.now() - tWrite0

    const tDrain0 = Date.now()
    const syncLatenciesMs = []
    let acked = 0
    const drainTimeoutMs = Math.max(60_000, count * 6)
    const deadline = Date.now() + drainTimeoutMs
    while (acked < count && Date.now() < deadline) {
      const t0 = Date.now()
      await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
      syncLatenciesMs.push(Date.now() - t0)
      acked = await worker.evaluate(() => new Promise((res, rej) => {
        const req = indexedDB.open('patmail-telemetry')
        req.onsuccess = () => {
          const db = req.result
          const tx = db.transaction('events', 'readonly')
          const c = tx.objectStore('events').index('by_status_sequence').count(IDBKeyRange.bound(['acknowledged', 0], ['acknowledged', Infinity]))
          c.onsuccess = () => { db.close(); res(Number(c.result || 0)) }
          c.onerror = () => { db.close(); rej(c.error) }
        }
        req.onerror = () => rej(req.error)
      }))
    }
    const drainMs = Date.now() - tDrain0
    assert.equal(acked, count, `tier ${count} did not fully drain: acked=${acked}`)

    cumulativeVerified += count
    const ov = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
    const annUnit = (ov.volumeByUnit || []).find(u => u.workflowId === 'patent-annuity-verification' && u.metricId === 'annuity_verified')
    assert.equal(Number(annUnit?.verified || 0), cumulativeVerified, `server verified mismatch at tier ${count}`)

    const item = {
      tier: count,
      generated: count,
      persisted,
      acknowledged: acked,
      serverCumulativeVerified: Number(annUnit?.verified || 0),
      writeMs,
      drainMs,
      syncCalls: syncLatenciesMs.length,
      throughputEventsPerSec: drainMs > 0 ? Number(((count / drainMs) * 1000).toFixed(1)) : 0,
      syncLatencyP50Ms: percentile(syncLatenciesMs, 50),
      syncLatencyP95Ms: percentile(syncLatenciesMs, 95),
      syncLatencyP99Ms: percentile(syncLatenciesMs, 99),
    }
    tierResults.push(item)
    console.log(`[e08-drain] ${JSON.stringify(item)}`)
    await ctx.close()
  }

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(
    resolve(outDir, 'r52e-queue-load.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        benchmarkKind: 'preseeded-outbox-queue-drain',
        notAc1203FullSdkEmit: true,
        gitSha,
        backend,
        tiers: tierResults,
      },
      null,
      2,
    ) + '\n',
    'utf8',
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
