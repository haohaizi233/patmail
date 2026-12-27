/**
 * Phase 10.3-R5.2F AC1178: Real Chromium IndexedDB Dead-Letter & Uncertain Commit Fault Injection.
 *
 * Clones `patmail-extension` into an isolated temp directory (ZERO edits to repo sources or
 * production `patmail-extension/dist`), adds a test-only harness HTML/TS entry importing the
 * REAL production `TelemetryClient`, `TelemetryOutboxStore`, `EventIdConflictError`,
 * `sanitizeTelemetryEvent`, and `validateEventSize`, builds the isolated extension, verifies
 * production `dist/` is completely free of harness references, and executes 4 scenarios in
 * real Chromium against a live FastAPI server:
 *   1. Normal commit + upload: 5 valid + 1 genuinely oversized (>8,192 B AFTER sanitize, NO mocks)
 *   2. Pre-commit IDB tx.abort(): rollback with zero orphans + production retry succeeds
 *   3. Post-complete lost completion signal: production retry with frozen eventId/occurredAt/semantics -> 0 duplicates
 *   4. Conflicting semantic replay on same eventId -> throws real EventIdConflictError
 *
 * Writes `artifacts/observability/r52f-chromium-idb.json`.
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
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')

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

function digestIds(ids) {
  return createHash('sha256').update([...ids].sort().join('\n')).digest('hex')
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

function checkProdDistClean(dir) {
  if (!existsSync(dir)) return true
  const marker = 'r52f-idb-fault-harness'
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

const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'patmail-r52f-idb-')))
const buildRoot = join(workDir, 'ext')
const userDataDir = join(workDir, 'profile')
const dbPath = join(workDir, 'r52f-idb.db')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `r52f_idb_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
const dbUrl = isPg
  ? `${basePgUrl}${basePgUrl.includes('?') ? '&' : '?'}options=-csearch_path%3D${schemaName}`
  : `sqlite:///${dbPath.replaceAll('\\', '/')}`
const backend = isPg ? 'postgresql' : 'sqlite'
const orgId = `org-r52f-idb-${Date.now()}`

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
}

let serverProc = null
let context = null
let serverStderrTail = ''
try {
  // 1. Clone extension tree to isolated tmpdir (zero repo mutation).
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

  // 2. Inject test-only harness page strictly inside isolated copy.
  const harnessHtml = `<!doctype html><html><head><meta charset="utf-8"><title>R52F IDB Harness</title></head><body><script type="module" src="/src/app/r52f-idb-fault-harness.ts"></script></body></html>\n`
  writeFileSync(join(buildRoot, 'r52f-idb-fault-harness.html'), harnessHtml, 'utf8')

  const harnessTs = `
import { TelemetryClient } from '../telemetry/core/sdk'
import { getTelemetryStore } from '../telemetry/core/runtime-singleton'
import { EventIdConflictError, TelemetryOutboxStore } from '../telemetry/persistence/indexed-db'
import { sanitizeTelemetryEvent, validateEventSize } from '../telemetry/redaction/sanitizer'
import { ALLOWED_ATTRIBUTE_KEYS } from '../telemetry/redaction/sanitizer'
import type { EventCatalogBinding, TelemetryEventInput } from '../telemetry/contracts/events'

function makeOversizedInput(eventId: string, runId: string, binding: EventCatalogBinding): TelemetryEventInput {
  const keys = Array.from(ALLOWED_ATTRIBUTE_KEYS).slice(0, 32)
  const bigVal = '超'.repeat(160) // 480 UTF-8 bytes per attr -> ~15.4 KB across 32 attrs (> 8,192 B limit)
  const attributes: Record<string, string | number | boolean> = {
    operationId: 'op-oversized-' + eventId,
    metricId: 'annuity_verified',
    businessUnit: 'checked_record',
    measurementVersion: 2,
  }
  for (const k of keys) {
    if (!(k in attributes)) attributes[k] = bigVal
  }
  return {
    eventId,
    eventType: 'business.item.verified',
    severity: 'info',
    source: 'extension',
    occurredAt: '2026-12-26T10:00:00.000Z',
    workflow: { workflowId: 'patent-annuity-verification', runId },
    trace: { traceId: 'trc-' + runId },
    outcome: { status: 'success', certainty: 'confirmed' },
    metrics: { itemCount: 1 },
    attributes,
    catalogBinding: binding,
  }
}

function makeNormalInput(idx: number, prefix: string, binding: EventCatalogBinding): TelemetryEventInput {
  return {
    eventId: \`ev-\${prefix}-\${idx}\`,
    eventType: 'business.item.verified',
    severity: 'info',
    source: 'extension',
    occurredAt: '2026-12-26T10:00:00.000Z',
    workflow: { workflowId: 'patent-annuity-verification', runId: \`run-\${prefix}-\${idx}\` },
    trace: { traceId: \`trc-\${prefix}-\${idx}\` },
    outcome: { status: 'success', certainty: 'confirmed' },
    metrics: { itemCount: 1 },
    attributes: {
      operationId: \`op-\${prefix}-\${idx}\`,
      metricId: 'annuity_verified',
      businessUnit: 'checked_record',
      measurementVersion: 2,
    },
    catalogBinding: binding,
  }
}

;(window as any).__r52fIdbHarness = {
  async verifyOversizedCheck(binding: EventCatalogBinding) {
    const raw = makeOversizedInput('ev-size-probe', 'run-size-probe', binding)
    const sanitized = sanitizeTelemetryEvent({
      ...raw,
      schemaVersion: 1,
      eventId: raw.eventId!,
      installationId: 'probe',
      sequence: 1,
      occurredAt: raw.occurredAt!,
      release: { extensionVersion: '2.0.0' },
    })
    return validateEventSize(sanitized)
  },

  async runNormalCase(dbName: string, binding: EventCatalogBinding) {
    const store = new TelemetryOutboxStore({ dbName, release: { extensionVersion: '2.0.0' } })
    const client = new TelemetryClient({ store, maxBatchPersistSize: 10, release: { extensionVersion: '2.0.0' } })
    const expectedIds: string[] = []
    for (let i = 1; i <= 5; i++) {
      const ev = makeNormalInput(i, 'norm', binding)
      expectedIds.push(ev.eventId!)
      client.emit(ev)
    }
    const big = makeOversizedInput('ev-norm-big', 'run-norm-big', binding)
    client.emit(big)
    await client.flush()
    const pending = await store.listPendingEvents(50)
    const dead = await store.listDeadLetters()
    const runs = await store.listWorkflowRuns(50)
    await store.close()
    return {
      expectedIds,
      pendingIds: pending.map(p => p.eventId).sort(),
      deadIds: dead.map(d => d.eventId).sort(),
      runVerified: Object.fromEntries(runs.map(r => [r.runId, r.itemVerified])),
    }
  },

  async runPreCommitAbortCase(dbName: string, binding: EventCatalogBinding) {
    const store = new TelemetryOutboxStore({ dbName, release: { extensionVersion: '2.0.0' } })
    const rawOpen = (store as any).open.bind(store)
    let abortHits = 0
    ;(store as any).open = async () => {
      const db: IDBDatabase = await rawOpen()
      const origTx = db.transaction.bind(db)
      db.transaction = ((storeNames: string | string[], mode?: IDBTransactionMode) => {
        const tx = origTx(storeNames, mode)
        const names = Array.isArray(storeNames) ? storeNames : [storeNames]
        if (abortHits === 0 && mode === 'readwrite' && names.includes('events') && names.includes('dead_letter_events')) {
          abortHits += 1
          const origPut = tx.objectStore('events').put.bind(tx.objectStore('events'))
          let putCount = 0
          tx.objectStore('events').put = (val: any, key?: IDBValidKey) => {
            putCount += 1
            const req = origPut(val, key)
            if (putCount === 1) {
              // Abort real IDB transaction BEFORE commit.
              queueMicrotask(() => { try { tx.abort() } catch { /* already done */ } })
            }
            return req
          }
        }
        return tx
      }) as typeof db.transaction
      return db
    }
    const client = new TelemetryClient({ store, maxBatchPersistSize: 10, release: { extensionVersion: '2.0.0' } })
    const expectedIds: string[] = []
    for (let i = 1; i <= 5; i++) {
      const ev = makeNormalInput(i, 'abort', binding)
      expectedIds.push(ev.eventId!)
      client.emit(ev)
    }
    client.emit(makeOversizedInput('ev-abort-big', 'run-abort-big', binding))
    await client.flush()
    const pending = await store.listPendingEvents(50)
    const dead = await store.listDeadLetters()
    const runs = await store.listWorkflowRuns(50)
    await store.close()
    return {
      abortHits,
      expectedIds,
      pendingIds: pending.map(p => p.eventId).sort(),
      deadIds: dead.map(d => d.eventId).sort(),
      runVerified: Object.fromEntries(runs.map(r => [r.runId, r.itemVerified])),
    }
  },

  async runLostCompleteSignalCase(dbName: string, binding: EventCatalogBinding) {
    const store = new TelemetryOutboxStore({ dbName, release: { extensionVersion: '2.0.0' } })
    const origBatch = store.appendEventsBatch.bind(store)
    let lostCompleteHits = 0
    store.appendEventsBatch = async (inputs: readonly TelemetryEventInput[]) => {
      const committed = await origBatch(inputs) // Real IDB tx ACTUALLY completes & commits!
      if (lostCompleteHits === 0) {
        lostCompleteHits += 1
        throw new Error('simulated_post_complete_lost_signal')
      }
      return committed
    }
    const client = new TelemetryClient({ store, maxBatchPersistSize: 10, release: { extensionVersion: '2.0.0' } })
    const expectedIds: string[] = []
    for (let i = 1; i <= 5; i++) {
      const ev = makeNormalInput(i, 'lost', binding)
      expectedIds.push(ev.eventId!)
      client.emit(ev)
    }
    client.emit(makeOversizedInput('ev-lost-big', 'run-lost-big', binding))
    await client.flush()
    const pending = await store.listPendingEvents(50)
    const dead = await store.listDeadLetters()
    const runs = await store.listWorkflowRuns(50)
    await store.close()
    return {
      lostCompleteHits,
      expectedIds,
      pendingIds: pending.map(p => p.eventId).sort(),
      deadIds: dead.map(d => d.eventId).sort(),
      runVerified: Object.fromEntries(runs.map(r => [r.runId, r.itemVerified])),
    }
  },

  async runSemanticConflictCase(dbName: string, binding: EventCatalogBinding) {
    const store = new TelemetryOutboxStore({ dbName, release: { extensionVersion: '2.0.0' } })
    const base = makeNormalInput(1, 'conflict', binding)
    await store.appendEvent(base)
    const variants: Array<{ label: string; mod: Partial<TelemetryEventInput> }> = [
      { label: 'metricId', mod: { attributes: { ...base.attributes, metricId: 'other_metric' } } },
      { label: 'businessUnit', mod: { attributes: { ...base.attributes, businessUnit: 'other_unit' } } },
      { label: 'occurredAt', mod: { occurredAt: '2026-12-26T12:00:00.000Z' } },
    ]
    const rejectedLabels: string[] = []
    for (const v of variants) {
      try {
        await store.appendEvent({ ...base, ...v.mod })
      } catch (err) {
        if (err instanceof EventIdConflictError || (err instanceof Error && /EVENT_ID_CONFLICT/.test(err.message))) {
          rejectedLabels.push(v.label)
        }
      }
    }
    const pending = await store.listPendingEvents(10)
    await store.close()
    return { rejectedLabels, keptMetricId: pending[0]?.event.attributes?.metricId, totalPending: pending.length }
  },

  async runUploadClosureSeed(binding: EventCatalogBinding) {
    const store = getTelemetryStore()
    const inputs = [
      ...Array.from({ length: 5 }, (_, i) => makeNormalInput(i + 1, 'upload', binding)),
      makeOversizedInput('ev-upload-big', 'run-upload-big', binding),
    ]
    await store.appendEventsBatch(inputs)
    const pending = await store.listPendingEvents(50)
    const dead = await store.listDeadLetters()
    return {
      expectedIds: ['ev-upload-1', 'ev-upload-2', 'ev-upload-3', 'ev-upload-4', 'ev-upload-5'].sort(),
      pendingIds: pending.map(p => p.eventId).sort(),
      deadIds: dead.map(d => d.eventId).sort(),
    }
  },

  async readProductionIdbState() {
    const store = getTelemetryStore()
    const counts = await store.getCounts()
    const dead = await store.listDeadLetters()
    return { counts, deadIds: dead.map(d => d.eventId).sort() }
  },
}
`
  writeFileSync(join(buildRoot, 'src/app/r52f-idb-fault-harness.ts'), harnessTs, 'utf8')

  const viteCfgPath = join(buildRoot, 'vite.config.ts')
  let viteCfg = readFileSync(viteCfgPath, 'utf8')
  const anchor = "app: resolve(root, 'app.html')"
  assert.ok(viteCfg.includes(anchor), 'vite.config.ts input anchor missing')
  viteCfg = viteCfg.replace(anchor, `${anchor},\n          r52fIdbHarness: resolve(root, 'r52f-idb-fault-harness.html')`)
  writeFileSync(viteCfgPath, viteCfg, 'utf8')

  const viteBin = join(extRoot, 'node_modules/vite/bin/vite.js')
  execFileSync(process.execPath, [viteBin, 'build'], { cwd: buildRoot, stdio: 'pipe' })
  execFileSync(process.execPath, [viteBin, 'build', '--config', 'vite.content.config.ts'], { cwd: buildRoot, stdio: 'pipe' })

  const prodDistClean = checkProdDistClean(distDir)
  assert.equal(prodDistClean, true, 'Production dist MUST NOT contain r52f-idb-fault-harness!')

  // 3. Start isolated FastAPI server to verify normal events upload cleanly & dead-letter doesn't block.
  serverProc = spawn(
    pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: serverRoot, env: serverEnv, stdio: 'pipe' },
  )
  serverProc.stdout?.on('data', () => { /* drained */ })
  serverProc.stderr?.on('data', chunk => {
    serverStderrTail += chunk.toString('utf8')
    if (serverStderrTail.length > 4096) serverStderrTail = serverStderrTail.slice(-4096)
  })
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'r52f-idb-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('R52fStrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))
  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'r52f-idb-admin',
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
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-r52f-idb' }, adminToken)
  const cfg = await (await fetch(`${baseUrl}/api/v1/telemetry/config`)).json()
  const binding = {
    state: 'known',
    ref: {
      schemaVersion: cfg.catalogSchemaVersion,
      catalogVersion: cfg.catalogVersion,
      catalogDigest: cfg.catalogDigest,
      extensionVersion: '2.0.0',
    },
  }

  context = await launchExtensionContext(join(buildRoot, 'dist'), {
    viewport: { width: 1280, height: 800 },
    userDataDir,
  })
  const worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  const page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/r52f-idb-fault-harness.html`)
  await page.waitForFunction(() => Boolean(window.__r52fIdbHarness), null, { timeout: 15_000 })
  const browserVersion = context.browser()?.version() || 'chromium'

  // Confirm oversized event genuinely exceeds 8,192 bytes AFTER sanitizeTelemetryEvent (no mock!).
  const sizeCheck = await page.evaluate(b => window.__r52fIdbHarness.verifyOversizedCheck(b), binding)
  assert.equal(sizeCheck.ok, false, `Expected genuinely oversized sanitized event, got ${JSON.stringify(sizeCheck)}`)
  assert.ok(sizeCheck.byteSize > 8192, `byteSize=${sizeCheck.byteSize} must exceed 8192`)

  const norm = await page.evaluate(b => window.__r52fIdbHarness.runNormalCase('patmail-telemetry-r52f-norm', b), binding)
  assert.equal(norm.pendingIds.length, 5)
  assert.deepEqual(norm.deadIds, ['ev-norm-big'])
  for (let i = 1; i <= 5; i += 1) assert.equal(norm.runVerified[`run-norm-${i}`], 1)

  const aborted = await page.evaluate(b => window.__r52fIdbHarness.runPreCommitAbortCase('patmail-telemetry-r52f-abort', b), binding)
  assert.equal(aborted.abortHits, 1, 'Pre-commit tx.abort() injection point MUST be hit once')
  assert.equal(aborted.pendingIds.length, 5)
  assert.deepEqual(aborted.deadIds, ['ev-abort-big'])
  for (let i = 1; i <= 5; i += 1) assert.equal(aborted.runVerified[`run-abort-${i}`], 1)

  const lost = await page.evaluate(b => window.__r52fIdbHarness.runLostCompleteSignalCase('patmail-telemetry-r52f-lost', b), binding)
  assert.equal(lost.lostCompleteHits, 1, 'Post-complete lost signal injection point MUST be hit once')
  assert.equal(lost.pendingIds.length, 5)
  assert.deepEqual(lost.deadIds, ['ev-lost-big'])
  for (let i = 1; i <= 5; i += 1) assert.equal(lost.runVerified[`run-lost-${i}`], 1)

  const conflict = await page.evaluate(b => window.__r52fIdbHarness.runSemanticConflictCase('patmail-telemetry-r52f-conflict', b), binding)
  assert.deepEqual(conflict.rejectedLabels.sort(), ['businessUnit', 'metricId', 'occurredAt'])
  assert.equal(conflict.keptMetricId, 'annuity_verified')
  assert.equal(conflict.totalPending, 1)

  // 5. Upload closure (AC1178 CR): 5 normal + 1 oversized dead-letter -> real chrome.alarms upload
  //    -> independent SQL verifies ONLY the 5 normal event_ids landed and dead-letter stayed local.
  assert.equal((await page.evaluate(({ s }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl: s, enabled: true }), { s: baseUrl }))?.ok, true)
  assert.equal((await page.evaluate(({ s, t }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl: s, enrollmentToken: t }), { s: baseUrl, t: enr.enrollmentToken }))?.ok, true)
  assert.equal((await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' })))?.ok, true)
  const seeded = await page.evaluate(b => window.__r52fIdbHarness.runUploadClosureSeed(b), binding)
  assert.deepEqual(seeded.pendingIds, seeded.expectedIds)
  assert.deepEqual(seeded.deadIds, ['ev-upload-big'])

  const deadline = Date.now() + 60_000
  let idbAfter = null
  let alarmTick = 0
  while (Date.now() < deadline) {
    alarmTick += 1
    await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 250 }))
    await new Promise(r => setTimeout(r, 1200))
    const q = await worker.evaluate(() => new Promise((res, rej) => {
      const req = indexedDB.open('patmail-telemetry')
      req.onerror = () => rej(req.error)
      req.onsuccess = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('events')) { db.close(); res({ pending: -1, inFlight: -1, acknowledged: 0 }); return }
        const tx = db.transaction('events', 'readonly')
        const idx = tx.objectStore('events').index('by_status_sequence')
        const p = idx.count(IDBKeyRange.bound(['pending', 0], ['pending', Infinity]))
        const f = idx.count(IDBKeyRange.bound(['in_flight', 0], ['in_flight', Infinity]))
        const a = idx.count(IDBKeyRange.bound(['acknowledged', 0], ['acknowledged', Infinity]))
        let pv = 0; let fv = 0; let av = 0
        p.onsuccess = () => { pv = Number(p.result || 0) }
        f.onsuccess = () => { fv = Number(f.result || 0) }
        a.onsuccess = () => { av = Number(a.result || 0) }
        tx.oncomplete = () => { db.close(); res({ pending: pv, inFlight: fv, acknowledged: av }) }
        tx.onerror = () => { db.close(); rej(tx.error) }
      }
    }))
    if (q.pending === 0 && q.inFlight === 0 && q.acknowledged === 5) {
      idbAfter = await page.evaluate(() => window.__r52fIdbHarness.readProductionIdbState())
      break
    }
    if (alarmTick % 5 === 0) {
      console.log(`[ac1178] upload tick=${alarmTick} counts=${JSON.stringify(q)}`)
    }
  }
  if (!idbAfter) {
    idbAfter = await page.evaluate(() => window.__r52fIdbHarness.readProductionIdbState())
  }
  assert.equal(idbAfter.counts.pendingCount, 0, `expected 0 pending after upload, got ${JSON.stringify(idbAfter)}`)
  assert.equal(idbAfter.counts.inFlightCount, 0, `expected 0 inFlight after upload, got ${JSON.stringify(idbAfter)}`)
  assert.equal(idbAfter.counts.acknowledgedCount, 5, `expected 5 acknowledged after upload, got ${JSON.stringify(idbAfter)}`)
  assert.deepEqual(idbAfter.deadIds, ['ev-upload-big'], 'dead-letter MUST remain locally preserved')

  const sqlVerifyPy = `
import json, sys
sys.path.insert(0, ${JSON.stringify(serverRoot)})
from app.core.database import Database
db = Database(${JSON.stringify(dbUrl)})
with db.transaction() as conn:
    cur = conn.cursor()
    cur.execute(db.adapt_sql("SELECT event_id FROM telemetry_events WHERE organization_id = ? AND event_id LIKE ? ORDER BY event_id ASC"), (${JSON.stringify(orgId)}, "ev-upload-%"))
    ids = [str(r["event_id"] if hasattr(r, "keys") else r[0]) for r in cur.fetchall()]
    cur.execute(db.adapt_sql("SELECT COALESCE(SUM(CASE WHEN effective_outcome = 'verified' THEN item_count ELSE 0 END), 0) AS vsum FROM business_operation_states WHERE organization_id = ? AND operation_id LIKE ?"), (${JSON.stringify(orgId)}, "op-upload-%"))
    row = cur.fetchone()
    vsum = int(row["vsum"] if hasattr(row, "keys") else row[0])
print(json.dumps({"eventIds": ids, "verifiedSum": vsum}))
`
  const sqlUpload = JSON.parse(execFileSync(pythonBin, ['-c', sqlVerifyPy], { cwd: serverRoot, encoding: 'utf8' }).trim())
  assert.deepEqual(sqlUpload.eventIds, seeded.expectedIds, `server SQL MUST contain only the 5 normal IDs, got ${JSON.stringify(sqlUpload)}`)
  assert.equal(sqlUpload.verifiedSum, 5, `server verifiedSum must be 5, got ${sqlUpload.verifiedSum}`)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const report = {
    schemaVersion: 1,
    gitSha,
    workflowRunId: process.env.GITHUB_RUN_ID || '',
    runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || '1'),
    environment: process.env.CI ? 'ci' : 'local',
    browserVersion,
    backend,
    prodDistClean,
    oversizedSanitizedByteSize: sizeCheck.byteSize,
    scenarios: {
      normal: { pendingCount: 5, deadLetterCount: 1, idsDigest: digestIds(norm.pendingIds) },
      preCommitAbort: { abortHits: aborted.abortHits, pendingCount: 5, deadLetterCount: 1, idsDigest: digestIds(aborted.pendingIds) },
      lostCompleteSignal: { lostCompleteHits: lost.lostCompleteHits, pendingCount: 5, deadLetterCount: 1, idsDigest: digestIds(lost.pendingIds) },
      semanticConflict: conflict,
      uploadClosure: {
        localPendingRemaining: idbAfter.counts.pendingCount,
        localInFlightRemaining: idbAfter.counts.inFlightCount,
        localAcknowledged: idbAfter.counts.acknowledgedCount,
        localDeadIds: idbAfter.deadIds,
        sqlEventIds: sqlUpload.eventIds,
        sqlIdsDigest: digestIds(sqlUpload.eventIds),
        sqlDeadLetterCount: 0,
        sqlVerifiedSum: sqlUpload.verifiedSum,
      },
    },
    passed: true,
  }
  writeFileSync(resolve(outDir, 'r52f-chromium-idb.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(`[ac1178] PASS oversizedBytes=${sizeCheck.byteSize} abortHits=${aborted.abortHits} lostHits=${lost.lostCompleteHits} sqlUploaded=${sqlUpload.eventIds.length}`)
} catch (err) {
  if (serverStderrTail) console.error(`[ac1178] uvicorn stderr tail:\n${serverStderrTail}`)
  throw err
} finally {
  if (context) await context.close().catch(() => undefined)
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
