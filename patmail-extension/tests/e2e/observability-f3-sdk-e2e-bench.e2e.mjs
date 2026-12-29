/**
 * Phase 10.3-R5.2F AC1203: Real Chromium `TelemetryClient.emit()` End-to-End Benchmark.
 *
 * Tiers (`--tier` or `R52F_SDK_TIER`):
 *   - `1000`, `10000`, `50000`: controlled-rate offline emission via REAL `TelemetryClient.emit()`
 *     (production `src/telemetry/core/sdk.ts`, `TelemetryOutboxStore`, `TelemetrySyncScheduler`,
 *     and `chrome.alarms` `patmail.telemetry.sync`) -> real browser profile restart (SW recycle)
 *     -> FastAPI HTTP ACK -> PostgreSQL 16 (or local SQLite) -> independent SQL sorted-ID digest
 *     set-equality check. NEVER calls `action: 'sync'` or internal drain!
 *   - `overload`: default production `maxQueueSize = 500`, rapid burst overflowing capacity ->
 *     verifies `droppedDebugCount > 0`, `droppedCriticalCount > 0`, `dataGapDetected === true`,
 *     and mutually exclusive conservation (`unattributedDiff === 0`).
 *   - `recovery`: offline emit -> SW recycle -> disabled sync (`0` HTTP requests) -> TCP dropped-ACK
 *     proxy -> retry via `chrome.alarms` -> `0` duplicates in independent SQL.
 *
 * Writes `artifacts/observability/r52f-sdk-<tier>.json`.
 */
import assert from 'node:assert/strict'
import { execFileSync, execSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')

const tierArgIdx = process.argv.indexOf('--tier')
const tier = String(
  (tierArgIdx >= 0 && process.argv[tierArgIdx + 1]) || process.env.R52F_SDK_TIER || '1000',
).trim()
const VALID_TIERS = new Set(['1000', '10000', '50000', 'overload', 'recovery'])
assert.ok(VALID_TIERS.has(tier), `Invalid --tier=${tier}; expected one of ${[...VALID_TIERS].join(', ')}`)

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

async function waitForOffline(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { await fetch(`${baseUrl}/readyz`) } catch { return }
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error(`Telemetry server still reachable at ${baseUrl}`)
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

function readIdbQueueCounts(worker) {
  return worker.evaluate(() => new Promise((res, rej) => {
    const req = indexedDB.open('patmail-telemetry')
    req.onerror = () => rej(req.error)
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('events', 'readonly')
      const idx = tx.objectStore('events').index('by_status_sequence')
      const p = idx.count(IDBKeyRange.bound(['pending', 0], ['pending', Infinity]))
      const f = idx.count(IDBKeyRange.bound(['in_flight', 0], ['in_flight', Infinity]))
      const a = idx.count(IDBKeyRange.bound(['acknowledged', 0], ['acknowledged', Infinity]))
      let pv = 0
      let fv = 0
      let av = 0
      p.onsuccess = () => { pv = Number(p.result || 0) }
      f.onsuccess = () => { fv = Number(f.result || 0) }
      a.onsuccess = () => { av = Number(a.result || 0) }
      tx.oncomplete = () => { db.close(); res({ pending: pv, inFlight: fv, acknowledged: av }) }
      tx.onerror = () => { db.close(); rej(tx.error) }
    }
  }))
}

function digestIds(ids) {
  return createHash('sha256').update([...ids].sort().join('\n')).digest('hex')
}

function checkProdDistClean(dir) {
  if (!existsSync(dir)) return true
  const marker = 'r52f-sdk-harness'
  const walk = d => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name)
      if (ent.isDirectory()) {
        if (!walk(full)) return false
      } else if (/\.(js|mjs|html|css|json)$/i.test(ent.name)) {
        if (readFileSync(full, 'utf8').includes(marker)) return false
      }
    }
    return true
  }
  return walk(dir)
}

function startDropAckProxy(backendPort) {
  let droppedFirstBatch = false
  let requestCount = 0
  let batchRequestCount = 0
  const activeSockets = new Set()
  const trackSocket = sock => {
    activeSockets.add(sock)
    sock.once('close', () => activeSockets.delete(sock))
  }
  const proxy = createServer(clientSock => {
    const upstream = createConnection({ host: '127.0.0.1', port: backendPort })
    trackSocket(clientSock)
    trackSocket(upstream)
    let pendingBatchOnSocket = false
    let firstRespSent = false
    clientSock.on('data', chunk => {
      const text = chunk.toString('latin1')
      if (/^(GET|POST|PUT|PATCH|DELETE)\s+\//m.test(text)) {
        requestCount += 1
        if (text.includes('/api/v1/telemetry/events/batch')) {
          batchRequestCount += 1
          pendingBatchOnSocket = true
        }
      }
      // Rewrite keep-alive to close so each request maps 1:1 to a fresh socket & response boundary.
      const patched = text.includes('POST /api/v1/telemetry/events/batch') && /connection:\s*keep-alive/i.test(text)
        ? Buffer.from(text.replace(/connection:\s*keep-alive/i, 'Connection: close'), 'latin1')
        : chunk
      upstream.write(patched)
    })
    upstream.on('data', chunk => {
      if (pendingBatchOnSocket && !droppedFirstBatch) {
        droppedFirstBatch = true
        pendingBatchOnSocket = false
        firstRespSent = true
        clientSock.destroy()
        upstream.destroy()
        return
      }
      firstRespSent = true
      if (!clientSock.destroyed) clientSock.write(chunk)
    })
    clientSock.on('error', () => upstream.destroy())
    upstream.on('error', () => clientSock.destroy())
    clientSock.on('end', () => upstream.end())
    upstream.on('end', () => clientSock.end())
    void firstRespSent
  })
  return new Promise((res, rej) => {
    proxy.on('error', rej)
    proxy.listen(0, '127.0.0.1', () => {
      const addr = proxy.address()
      res({
        port: typeof addr === 'object' && addr ? addr.port : 0,
        stats: () => ({ requestCount, batchRequestCount, droppedFirstBatch }),
        close: () => {
          for (const sock of activeSockets) {
            try { sock.destroy() } catch { /* ignore */ }
          }
          activeSockets.clear()
          return new Promise(r => proxy.close(() => r()))
        },
      })
    })
  })
}

function independentSqlDigest(dbUrl, orgId, prefix) {
  const py = `
import hashlib, json, sys
sys.path.insert(0, ${JSON.stringify(serverRoot)})
from app.core.database import Database
db = Database(${JSON.stringify(dbUrl)})
with db.transaction() as conn:
    cur = conn.cursor()
    cur.execute(db.adapt_sql("SELECT event_id FROM telemetry_events WHERE organization_id = ? AND event_id LIKE ? ORDER BY event_id ASC"), (${JSON.stringify(orgId)}, ${JSON.stringify(prefix + '%')}))
    ids = [str(r["event_id"] if hasattr(r, "keys") else r[0]) for r in cur.fetchall()]
    cur.execute(db.adapt_sql("SELECT COUNT(*) AS cnt, COALESCE(SUM(CASE WHEN effective_outcome = 'verified' THEN item_count ELSE 0 END), 0) AS vsum FROM business_operation_states WHERE organization_id = ? AND operation_id LIKE ?"), (${JSON.stringify(orgId)}, ${JSON.stringify('op-' + prefix + '%')}))
    row = cur.fetchone()
    op_cnt = int(row["cnt"] if hasattr(row, "keys") else row[0])
    vsum = int(row["vsum"] if hasattr(row, "keys") else row[1])
digest = hashlib.sha256("\\n".join(sorted(ids)).encode("utf-8")).hexdigest()
print(json.dumps({"count": len(ids), "digest": digest, "opCount": op_cnt, "verifiedSum": vsum}))
`
  return JSON.parse(execFileSync(pythonBin, ['-c', py], { cwd: serverRoot, encoding: 'utf8' }).trim())
}

const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), `patmail-r52f-sdk-${tier}-`)))
const buildRoot = join(workDir, 'ext')
const userDataDir = join(workDir, 'profile')
const dbPath = join(workDir, `r52f-sdk-${tier}.db`)
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `r52f_sdk_${tier}_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
const dbUrl = isPg
  ? `${basePgUrl}${basePgUrl.includes('?') ? '&' : '?'}options=-csearch_path%3D${schemaName}`
  : `sqlite:///${dbPath.replaceAll('\\', '/')}`
const backend = isPg ? 'postgresql' : 'sqlite'
const orgId = `org-r52f-sdk-${tier}-${Date.now()}`

if (isPg) {
  execSync(
    `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('CREATE SCHEMA ${schemaName}'); c.close()"`,
    { stdio: 'pipe' },
  )
}

const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
  TELEMETRY_DEFAULT_ORG_ID: orgId,
  TELEMETRY_MAX_BATCH_EVENTS: '500',
}

let serverStderrTail = ''
const startServer = () => {
  serverStderrTail = ''
  const proc = spawn(
    pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: serverRoot, env: serverEnv, stdio: 'pipe' },
  )
  // Drain stdout/stderr continuously so Linux's 64 KB pipe buffer cannot stall uvicorn across 100+ batches.
  proc.stdout?.on('data', () => { /* drained */ })
  proc.stderr?.on('data', chunk => {
    serverStderrTail += chunk.toString('utf8')
    if (serverStderrTail.length > 4096) serverStderrTail = serverStderrTail.slice(-4096)
  })
  return proc
}

let serverProc = null
let context = null
let proxy = null
try {
  // 1. Build isolated extension copy with thin harness invoking REAL TelemetryClient.emit().
  mkdirSync(buildRoot, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })
  for (const entry of ['src', 'public', 'assets', 'delivery', 'scripts', 'docs', 'index.html', 'app.html', 'package.json', 'tsconfig.json', 'vite.config.ts', 'vite.manifest.ts', 'vite.content.config.ts']) {
    const srcPath = join(extRoot, entry)
    if (existsSync(srcPath)) cpSync(srcPath, join(buildRoot, entry), { recursive: true })
  }
  const desktopSrc = join(repoRoot, 'patmail-desktop-manager')
  if (existsSync(desktopSrc)) {
    symlinkSync(desktopSrc, join(workDir, 'patmail-desktop-manager'), process.platform === 'win32' ? 'junction' : 'dir')
  }
  const repoPublicSrc = join(repoRoot, 'public')
  if (existsSync(repoPublicSrc)) {
    symlinkSync(repoPublicSrc, join(workDir, 'public'), process.platform === 'win32' ? 'junction' : 'dir')
  }
  for (const mf of ['manifest.config.ts', 'manifest.json']) {
    const p = join(extRoot, mf)
    if (existsSync(p)) cpSync(p, join(buildRoot, mf))
  }
  symlinkSync(join(extRoot, 'node_modules'), join(buildRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')

  writeFileSync(
    join(buildRoot, 'r52f-sdk-harness.html'),
    '<!doctype html><html><head><meta charset="utf-8"><title>R52F SDK Harness</title></head><body><script type="module" src="/src/app/r52f-sdk-harness.ts"></script></body></html>\n',
    'utf8',
  )
  writeFileSync(
    join(buildRoot, 'src/app/r52f-sdk-harness.ts'),
    `
import { TelemetryClient } from '../telemetry/core/sdk'
import { getTelemetryStore } from '../telemetry/core/runtime-singleton'
import type { EventCatalogBinding } from '../telemetry/contracts/events'

;(window as any).__r52fSdkHarness = {
  async emitControlled(count: number, prefix: string, binding: EventCatalogBinding) {
    const store = getTelemetryStore()
    const client = new TelemetryClient({
      store,
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      maxQueueSize: 500,
      maxBatchPersistSize: 50,
      getCatalogBinding: () => binding,
    })
    const t0 = performance.now()
    let watermarkWaits = 0
    const burst = 200
    const runId = \`run-\${prefix}\`
    const nowIso = new Date().toISOString()
    for (let i = 0; i < count; i += 1) {
      client.emit({
        eventId: \`\${prefix}-\${i}\`,
        occurredAt: nowIso,
        eventType: 'business.item.verified',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'patent-annuity-verification', runId },
        trace: { traceId: \`trc-\${prefix}\` },
        outcome: { status: 'success', certainty: 'confirmed' },
        metrics: { itemCount: 1 },
        attributes: {
          metricId: 'annuity_verified',
          businessUnit: 'checked_record',
          measurementVersion: 2,
          operationId: \`op-\${prefix}-\${i}\`,
          businessItemId: \`op-\${prefix}-\${i}\`,
        },
        catalogBinding: binding,
      })
      if ((i + 1) % burst === 0) {
        watermarkWaits += 1
        await client.flush()
      }
    }
    const emitMs = Math.round(performance.now() - t0)
    const tp0 = performance.now()
    await client.flush()
    const flushWaitMs = Math.round(performance.now() - tp0)
    const health = await client.getHealth()
    const counts = await store.getCounts()
    return {
      emitMs,
      flushWaitMs,
      watermarkWaits,
      droppedDebugCount: health.droppedDebugCount ?? 0,
      droppedCriticalCount: health.droppedCriticalCount ?? 0,
      pendingCount: counts.pendingCount,
      inFlightCount: counts.inFlightCount,
      acknowledgedCount: counts.acknowledgedCount,
      deadLetterCount: (await store.listDeadLetters()).length,
    }
  },

  async emitOverloadBurst(binding: EventCatalogBinding) {
    const store = getTelemetryStore()
    // Production default maxQueueSize=500!
    const client = new TelemetryClient({
      store,
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      maxQueueSize: 500,
      maxBatchPersistSize: 50,
      getCatalogBinding: () => binding,
    })
    // Enable diagnostic mode so debug events actually enter the bounded queue before overflow evicts them.
    client.enableDiagnosticMode(60_000)
    const debugCount = 400
    const criticalCount = 700
    const total = debugCount + criticalCount
    const nowIso = new Date().toISOString()
    for (let i = 0; i < debugCount; i += 1) {
      client.emit({
        eventId: \`ovl-dbg-\${i}\`,
        occurredAt: nowIso,
        eventType: 'step.started',
        severity: 'debug',
        source: 'extension',
        workflow: { workflowId: 'patent-annuity-verification', runId: 'run-ovl-dbg' },
        trace: { traceId: 'trc-ovl-dbg' },
        catalogBinding: binding,
      })
    }
    for (let i = 0; i < criticalCount; i += 1) {
      client.emit({
        eventId: \`ovl-crit-\${i}\`,
        occurredAt: nowIso,
        eventType: 'business.item.verified',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'patent-annuity-verification', runId: 'run-ovl-crit' },
        trace: { traceId: 'trc-ovl-crit' },
        outcome: { status: 'success', certainty: 'confirmed' },
        metrics: { itemCount: 1 },
        attributes: {
          metricId: 'annuity_verified',
          businessUnit: 'checked_record',
          measurementVersion: 2,
          operationId: \`op-ovl-\${i}\`,
        },
        catalogBinding: binding,
      })
    }
    await client.flush()
    await new Promise(r => setTimeout(r, 150))
    const health = await client.getHealth()
    const storageHealth = await store.getStorageHealth()
    const counts = await store.getCounts()
    const deadLetterCount = (await store.listDeadLetters()).length
    const persisted = counts.pendingCount + counts.inFlightCount + counts.acknowledgedCount
    const droppedDebug = Math.max(Number(health.droppedDebugCount || 0), Number(storageHealth?.droppedDebugCount || 0))
    const droppedCritical = Math.max(Number(health.droppedCriticalCount || 0), Number(storageHealth?.droppedCriticalCount || 0))
    return {
      generated: total,
      debugGenerated: debugCount,
      criticalGenerated: criticalCount,
      persisted,
      droppedDebug,
      droppedCritical,
      deadLetterCount,
      dataGapDetected: Boolean(storageHealth?.dataGapDetected),
      dataGapReason: storageHealth?.dataGapReason || null,
      unattributedDiff: total - (persisted + droppedDebug + droppedCritical + deadLetterCount),
    }
  },
}
`,
    'utf8',
  )

  const viteCfgPath = join(buildRoot, 'vite.config.ts')
  let viteCfg = readFileSync(viteCfgPath, 'utf8')
  const anchor = "app: resolve(root, 'app.html')"
  assert.ok(viteCfg.includes(anchor), 'vite.config.ts input anchor missing')
  viteCfg = viteCfg.replace(anchor, `${anchor},\n          r52fSdkHarness: resolve(root, 'r52f-sdk-harness.html')`)
  writeFileSync(viteCfgPath, viteCfg, 'utf8')

  const viteBin = join(extRoot, 'node_modules/vite/bin/vite.js')
  execFileSync(process.execPath, [viteBin, 'build'], { cwd: buildRoot, stdio: 'pipe' })
  execFileSync(process.execPath, [viteBin, 'build', '--config', 'vite.content.config.ts'], { cwd: buildRoot, stdio: 'pipe' })
  assert.equal(checkProdDistClean(distDir), true, 'Production dist MUST NOT contain r52f-sdk-harness!')

  // 2. Start live FastAPI server, bootstrap admin, publish near-now lunch sync window policy.
  serverProc = startServer()
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'r52f-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('R52fStrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))
  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'r52f-admin',
    password: 'R52fStrongPass123!',
  })).token

  const nowClock = shanghaiHHMM(0)
  const winStart = nowClock.minutesOfDay >= 10 ? shanghaiHHMM(-10).text : '00:00'
  const winEnd = nowClock.minutesOfDay <= 23 * 60 + 25 ? shanghaiHHMM(30).text : '23:59'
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
  const binding = {
    state: 'known',
    ref: {
      schemaVersion: cfg.catalogSchemaVersion,
      catalogVersion: cfg.catalogVersion,
      catalogDigest: cfg.catalogDigest,
      extensionVersion: '2.0.0',
    },
  }
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-r52f' }, adminToken)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const outPath = resolve(outDir, `r52f-sdk-${tier}.json`)

  if (tier === 'overload') {
    context = await launchExtensionContext(join(buildRoot, 'dist'), { viewport: { width: 1280, height: 800 }, userDataDir })
    const worker = await extensionWorker(context)
    const extId = new URL(worker.url()).host
    const page = await context.newPage()
    await page.goto(`chrome-extension://${extId}/r52f-sdk-harness.html`)
    await page.waitForFunction(() => Boolean(window.__r52fSdkHarness), null, { timeout: 15_000 })
    const ovl = await page.evaluate(b => window.__r52fSdkHarness.emitOverloadBurst(b), binding)
    assert.ok(ovl.droppedDebug > 0, `expected droppedDebug > 0, got ${JSON.stringify(ovl)}`)
    assert.ok(ovl.droppedCritical > 0, `expected droppedCritical > 0, got ${JSON.stringify(ovl)}`)
    assert.equal(ovl.dataGapDetected, true)
    assert.equal(ovl.dataGapReason, 'queue_overflow')
    assert.equal(ovl.unattributedDiff, 0, `unattributedDiff must be 0, got ${JSON.stringify(ovl)}`)
    const report = { schemaVersion: 1, tier, gitSha, workflowRunId: process.env.GITHUB_RUN_ID || '', runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || '1'), backend, prodDistClean: true, overload: ovl, passed: true }
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
    console.log(`[ac1203-overload] PASS ${JSON.stringify(ovl)}`)
  } else if (tier === 'recovery') {
    context = await launchExtensionContext(join(buildRoot, 'dist'), { viewport: { width: 1280, height: 800 }, userDataDir })
    let worker = await extensionWorker(context)
    const extId = new URL(worker.url()).host
    let page = await context.newPage()
    await page.goto(`chrome-extension://${extId}/r52f-sdk-harness.html`)
    await page.waitForFunction(() => Boolean(window.__r52fSdkHarness), null, { timeout: 15_000 })
    proxy = await startDropAckProxy(port)
    const proxyBaseUrl = `http://127.0.0.1:${proxy.port}`
    assert.equal((await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl: s, enabled: true }), { s: proxyBaseUrl }))?.ok, true)
    assert.equal((await page.evaluate(({ s, t }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl: s, enrollmentToken: t }), { s: proxyBaseUrl, t: enr.enrollmentToken }))?.ok, true)
    assert.equal((await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' })))?.ok, true)

    const prefix = 'r52f-rec'
    const count = 250
    const emitRes = await page.evaluate(({ n, p, b }) => window.__r52fSdkHarness.emitControlled(n, p, b), { n: count, p: prefix, b: binding })
    assert.equal(emitRes.pendingCount, count)
    assert.equal(emitRes.droppedDebugCount, 0)
    assert.equal(emitRes.droppedCriticalCount, 0)

    // Restart browser (SW recycle) and verify disabled sync sends ZERO batch requests.
    await context.close()
    context = await launchExtensionContext(join(buildRoot, 'dist'), { viewport: { width: 1280, height: 800 }, userDataDir })
    worker = await extensionWorker(context)
    page = await context.newPage()
    await page.goto(`chrome-extension://${extId}/r52f-sdk-harness.html`)
    await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl: s, enabled: false }), { s: proxyBaseUrl })
    const beforeDisabled = proxy.stats().batchRequestCount
    await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 250 }))
    await new Promise(r => setTimeout(r, 1500))
    assert.equal(proxy.stats().batchRequestCount, beforeDisabled, 'disabled sync MUST send 0 batch requests')

    // Re-enable sync -> first ACK dropped post-commit -> retry via real chrome.alarms -> 0 duplicates
    // AND verify client-side IDB converges to pending=0, inFlight=0, acknowledged=count (AC1203 CR).
    await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl: s, enabled: true }), { s: proxyBaseUrl })
    const deadline = Date.now() + 60_000
    let clientQueueFinal = { pending: count, inFlight: 0, acknowledged: 0 }
    while (Date.now() < deadline) {
      await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 250 }))
      await new Promise(r => setTimeout(r, 1500))
      const sql = independentSqlDigest(dbUrl, orgId, prefix)
      clientQueueFinal = await readIdbQueueCounts(worker)
      if (
        sql.count === count &&
        sql.verifiedSum === count &&
        clientQueueFinal.pending === 0 &&
        clientQueueFinal.inFlight === 0 &&
        clientQueueFinal.acknowledged === count
      ) {
        break
      }
    }
    const sqlFinal = independentSqlDigest(dbUrl, orgId, prefix)
    const expectedIds = Array.from({ length: count }, (_, i) => `${prefix}-${i}`)
    assert.equal(clientQueueFinal.pending, 0, `recovery left pending=${clientQueueFinal.pending}`)
    assert.equal(clientQueueFinal.inFlight, 0, `recovery left inFlight=${clientQueueFinal.inFlight}`)
    assert.equal(clientQueueFinal.acknowledged, count, `recovery acknowledged=${clientQueueFinal.acknowledged} != ${count}`)
    assert.equal(sqlFinal.count, count)
    assert.equal(sqlFinal.verifiedSum, count)
    assert.equal(sqlFinal.digest, digestIds(expectedIds))
    assert.equal(proxy.stats().droppedFirstBatch, true, 'TCP proxy MUST have dropped first batch ACK post-commit')
    const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
    assert.equal(rec.consistent, true)
    const report = { schemaVersion: 1, tier, gitSha, workflowRunId: process.env.GITHUB_RUN_ID || '', runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || '1'), backend, prodDistClean: true, proxyStats: proxy.stats(), clientQueueFinal, sql: sqlFinal, reconciliationConsistent: true, passed: true }
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
    console.log(`[ac1203-recovery] PASS ${JSON.stringify(report.proxyStats)} client=${JSON.stringify(clientQueueFinal)} sqlCount=${sqlFinal.count}`)
  } else {
    const count = Number(tier)
    const prefix = `r52f-${count}`
    context = await launchExtensionContext(join(buildRoot, 'dist'), { viewport: { width: 1280, height: 800 }, userDataDir })
    let worker = await extensionWorker(context)
    const extId = new URL(worker.url()).host
    let page = await context.newPage()
    await page.goto(`chrome-extension://${extId}/r52f-sdk-harness.html`)
    await page.waitForFunction(() => Boolean(window.__r52fSdkHarness), null, { timeout: 15_000 })

    assert.equal((await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl: s, enabled: true }), { s: baseUrl }))?.ok, true)
    assert.equal((await page.evaluate(({ s, t }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl: s, enrollmentToken: t }), { s: baseUrl, t: enr.enrollmentToken }))?.ok, true)
    assert.equal((await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' })))?.ok, true)

    // Real offline phase!
    await stopProc(serverProc)
    serverProc = null
    await waitForOffline(baseUrl)

    const emitRes = await page.evaluate(({ n, p, b }) => window.__r52fSdkHarness.emitControlled(n, p, b), { n: count, p: prefix, b: binding })
    assert.equal(emitRes.pendingCount, count, `expected ${count} pending in IDB, got ${emitRes.pendingCount}`)
    assert.equal(emitRes.acknowledgedCount, 0, 'offline phase MUST have 0 uploads')
    assert.equal(emitRes.droppedDebugCount, 0)
    assert.equal(emitRes.droppedCriticalCount, 0)
    assert.equal(emitRes.deadLetterCount, 0)

    // Real SW recycle / profile restart on offline backlog!
    const tRec0 = Date.now()
    await context.close()
    serverProc = startServer()
    await waitForReady(baseUrl)
    context = await launchExtensionContext(join(buildRoot, 'dist'), { viewport: { width: 1280, height: 800 }, userDataDir })
    worker = await extensionWorker(context)
    page = await context.newPage()
    await page.goto(`chrome-extension://${extId}/r52f-sdk-harness.html`)
    const recoveryMs = Date.now() - tRec0

    // Drive incremental drain STRICTLY via real chrome.alarms ('patmail.telemetry.sync').
    const tDrain0 = Date.now()
    let alarmTicks = 0
    const drainTimeoutMs = Math.max(120_000, count * 20)
    const deadline = Date.now() + drainTimeoutMs
    let pendingLeft = count
    let inFlightLeft = 0
    let inFlightOnlyStallMs = 0
    while ((pendingLeft > 0 || inFlightLeft > 0) && Date.now() < deadline) {
      if (pendingLeft > 0 || inFlightOnlyStallMs >= 5000) {
        alarmTicks += 1
        await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 250 }))
        inFlightOnlyStallMs = 0
        await new Promise(r => setTimeout(r, count >= 50000 ? 1500 : 1200))
      } else {
        await new Promise(r => setTimeout(r, 500))
        inFlightOnlyStallMs += 500
      }
      const counts = await readIdbQueueCounts(worker)
      pendingLeft = counts.pending
      inFlightLeft = counts.inFlight
      if (alarmTicks % 5 === 0 || (pendingLeft === 0 && inFlightLeft === 0)) {
        console.log(`[ac1203-${tier}] tick=${alarmTicks} pending=${pendingLeft} inFlight=${inFlightLeft} elapsedMs=${Date.now() - tDrain0}`)
      }
    }
    const transportMs = Date.now() - tDrain0
    const finalClientCounts = await readIdbQueueCounts(worker)
    assert.equal(finalClientCounts.pending, 0, `tier=${tier} did not finish draining: pending=${finalClientCounts.pending}`)
    assert.equal(finalClientCounts.inFlight, 0, `tier=${tier} left inFlight=${finalClientCounts.inFlight}`)
    assert.equal(finalClientCounts.acknowledged, count, `tier=${tier} IDB acknowledged=${finalClientCounts.acknowledged} != ${count}`)

    const tSql0 = Date.now()
    const expectedIds = Array.from({ length: count }, (_, i) => `${prefix}-${i}`)
    const expectedDigest = digestIds(expectedIds)
    const sql = independentSqlDigest(dbUrl, orgId, prefix)
    const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
    const sqlConvergeMs = Date.now() - tSql0

    assert.equal(sql.count, count, `SQL event count mismatch: ${sql.count} != ${count}`)
    assert.equal(sql.digest, expectedDigest, 'SQL sorted event_id digest mismatch')
    assert.equal(sql.opCount, count)
    assert.equal(sql.verifiedSum, count)
    assert.equal(rec.consistent, true)

    const report = {
      schemaVersion: 1,
      tier: count,
      trafficMode: 'controlled-paced-sdk-emit',
      alarmCadenceMode: 'accelerated-250ms-rearm',
      prodAlarmPeriodMinutes: 15,
      policyTimezone: 'Asia/Shanghai',
      windowStart: winStart,
      windowEnd: winEnd,
      gitSha,
      workflowRunId: process.env.GITHUB_RUN_ID || '',
      runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || '1'),
      backend,
      prodDistClean: true,
      generated: count,
      persisted: emitRes.pendingCount,
      acknowledged: finalClientCounts.acknowledged,
      inFlightRemaining: finalClientCounts.inFlight,
      pendingRemaining: finalClientCounts.pending,
      droppedDebug: emitRes.droppedDebugCount,
      droppedCritical: emitRes.droppedCriticalCount,
      deadLetter: emitRes.deadLetterCount,
      alarmTicks,
      watermarkWaits: emitRes.watermarkWaits,
      expectedDigest,
      sql,
      setDiffCount: Math.abs(sql.count - count),
      reconciliationConsistent: true,
      timings: {
        emitMs: emitRes.emitMs,
        offlinePersistMs: emitRes.flushWaitMs,
        recoveryMs,
        transportMs,
        sqlConvergeMs,
      },
      passed: true,
    }
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
    console.log(`[ac1203-${tier}] PASS transportMs=${transportMs} alarmTicks=${alarmTicks} sqlCount=${sql.count}`)
  }
} catch (err) {
  if (serverStderrTail) console.error(`[ac1203-${tier}] uvicorn stderr tail:\n${serverStderrTail}`)
  throw err
} finally {
  if (context) await context.close().catch(() => undefined)
  if (proxy) await proxy.close().catch(() => undefined)
  await stopProc(serverProc)
  if (isPg) {
    try {
      execSync(
        `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('DROP SCHEMA IF EXISTS ${schemaName} CASCADE'); c.close()"`,
        { stdio: 'pipe' },
      )
    } catch { /* ignore */ }
  }
  rmSync(workDir, { recursive: true, force: true })
}
