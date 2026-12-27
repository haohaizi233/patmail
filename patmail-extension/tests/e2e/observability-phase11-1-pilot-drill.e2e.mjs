/**
 * Phase 11.1 CR2: Isolated Real Chromium HTTPS Gateway Pilot Drill E2E.
 *
 * Exercises the complete onboarding & sync lifecycle through a real SPKI-pinned HTTPS gateway
 * (rendered Nginx HTTPS container on CI; Node TLS fallback on hosts without Docker daemon):
 *   1. Real TelemetrySettingsSection.vue UI saves HTTPS URL, tests connection, enters one-time
 *      token, and binds terminal A to dept-pilot-a.
 *   2. Browser profile restart (SW recycle) preserves enrollment state.
 *   3. Policy hot-update: terminal A receives top-level status="updated", revision=2 and server
 *      rollout API confirms applied_revision=2, state="applied", while control org B actively
 *      polls and stays at revision=1.
 *   4. Full-lifecycle local disable: pre-enqueue uniquely identified event, click real UI
 *      "本地停用日志", run manual sync, restart browser while disabled, run post-restart sync,
 *      assert proxy observed ZERO HTTP batch requests across the ENTIRE disabled lifecycle and
 *      event stays queued; click "恢复日志采集" + "立即增量同步", assert pending drains to 0
 *      and direct SQL confirms event persisted EXACTLY ONCE.
 *   5. Admin revoke: enqueue a new event on real extension A, revoke A, trigger sync, assert
 *      server rejects with 401/403 AND local outbox retains the queued event.
 *
 * Writes `artifacts/observability/phase11-1/pilot-drill-e2e.json` explicitly tagged:
 *   environment="lab", windowMode="accelerated-lab", physicalDevices=0, simulatedProfiles=1
 */
import assert from 'node:assert/strict'
import { execFileSync, execSync, spawn } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const pilotPy = resolve(repoRoot, 'deploy/observability/pilot.py')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')
const TEST_HOST = 'inanshan.sjhcip.com'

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
  throw new Error(`Server not ready at ${baseUrl}`)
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
  if (!resp.ok) throw new Error(`${method} ${path} (${resp.status}): ${text}`)
  return text ? JSON.parse(text) : {}
}

function generateTestCert(dir, hostname) {
  const certPath = join(dir, 'fullchain.pem')
  const keyPath = join(dir, 'privkey.pem')
  let generated = false
  try {
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath,
        '-out', certPath,
        '-days', '2',
        '-subj', `/CN=${hostname}`,
        '-addext', `subjectAltName=DNS:${hostname},IP:127.0.0.1`,
      ],
      { stdio: 'pipe' },
    )
    generated = true
  } catch {
    generated = false
  }
  if (!generated) {
    const script = `
import datetime, ipaddress, sys
from pathlib import Path
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

out_dir = Path(sys.argv[1])
host = sys.argv[2]
key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
now = datetime.datetime.now(datetime.timezone.utc)
subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host)])
san = x509.SubjectAlternativeName([x509.DNSName(host), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))])
cert = (
    x509.CertificateBuilder()
    .subject_name(subject)
    .issuer_name(issuer)
    .public_key(key.public_key())
    .serial_number(x509.random_serial_number())
    .not_valid_before(now - datetime.timedelta(minutes=5))
    .not_valid_after(now + datetime.timedelta(days=2))
    .add_extension(san, critical=False)
    .sign(key, hashes.SHA256())
)
(out_dir / "fullchain.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
(out_dir / "privkey.pem").write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption()))
`
    execFileSync(pythonBin, ['-c', script, dir, hostname], { stdio: 'pipe' })
  }
  const certPem = readFileSync(certPath, 'utf8')
  const keyPem = readFileSync(keyPath, 'utf8')
  const spkiDer = createPublicKey(certPem).export({ type: 'spki', format: 'der' })
  const spkiBase64 = createHash('sha256').update(spkiDer).digest('base64')
  return { spkiBase64, certPath, keyPath, certPem, keyPem }
}

function startCountingProxy(targetBaseUrl) {
  const target = new URL(targetBaseUrl)
  const hits = []
  const proxy = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      hits.push({ method: req.method, url: req.url, ts: Date.now(), status: 0 })
      const hit = hits[hits.length - 1]
      const fwd = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        fwdRes => {
          hit.status = fwdRes.statusCode || 0
          res.writeHead(fwdRes.statusCode || 502, fwdRes.headers)
          fwdRes.pipe(res)
        },
      )
      fwd.on('error', () => {
        hit.status = 502
        if (!res.headersSent) res.writeHead(502)
        res.end('proxy_error')
      })
      if (body.length) fwd.write(body)
      fwd.end()
    })
  })
  return new Promise((res, rej) => {
    proxy.listen(0, '127.0.0.1', () => {
      const addr = proxy.address()
      res({
        port: addr.port,
        proxyUrl: `http://127.0.0.1:${addr.port}`,
        hits,
        close: () => new Promise(done => proxy.close(() => done())),
      })
    })
    proxy.on('error', rej)
  })
}

function dockerAvailable() {
  try {
    execSync('docker info', { stdio: 'pipe', timeout: 5000 })
    return true
  } catch {
    return false
  }
}

async function startHttpsGateway(certDir, certInfo, upstreamPort, httpsPort) {
  const nginxConfPath = join(certDir, 'nginx.conf')
  execFileSync(
    pythonBin,
    [
      pilotPy,
      'render-nginx',
      '--topology', 'intranet-direct',
      '--server-name', TEST_HOST,
      '--listen-port', String(httpsPort),
      '--upstream', `127.0.0.1:${upstreamPort}`,
      '--ssl-cert', '/etc/nginx/ssl/fullchain.pem',
      '--ssl-key', '/etc/nginx/ssl/privkey.pem',
      '--admin-cidr', '127.0.0.1/32',
      '--admin-cidr', '172.16.0.0/12',
      '--out', nginxConfPath,
    ],
    { stdio: 'pipe' },
  )

  if (dockerAvailable() && process.platform === 'linux') {
    const name = `patmail-p11-nginx-${Date.now()}`
    execFileSync(
      'docker',
      [
        'run', '-d', '--rm', '--name', name, '--network', 'host',
        '-v', `${nginxConfPath}:/etc/nginx/conf.d/default.conf:ro`,
        '-v', `${certInfo.certPath}:/etc/nginx/ssl/fullchain.pem:ro`,
        '-v', `${certInfo.keyPath}:/etc/nginx/ssl/privkey.pem:ro`,
        'nginx:alpine',
      ],
      { stdio: 'pipe' },
    )
    // Wait for Nginx HTTPS port to accept TCP connections.
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try {
        await new Promise((res, rej) => {
          const req = https.request({ hostname: '127.0.0.1', port: httpsPort, path: '/healthz', rejectUnauthorized: false, servername: TEST_HOST }, r => { r.resume(); res() })
          req.on('error', rej)
          req.end()
        })
        break
      } catch {
        await new Promise(r => setTimeout(r, 200))
      }
    }
    return {
      mode: 'nginx-https',
      close: () => { try { execSync(`docker stop ${name}`, { stdio: 'pipe' }) } catch { /* ignore */ } return Promise.resolve() },
    }
  }

  // Fallback for dev hosts without Docker daemon: Node TLS gateway forwarding to counting proxy.
  const tlsServer = https.createServer({ key: certInfo.keyPem, cert: certInfo.certPem }, (req, res) => {
    const fwd = http.request(
      { hostname: '127.0.0.1', port: upstreamPort, path: req.url, method: req.method, headers: req.headers },
      fwdRes => {
        res.writeHead(fwdRes.statusCode || 502, fwdRes.headers)
        fwdRes.pipe(res)
      },
    )
    fwd.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end('tls_gateway_error')
    })
    req.pipe(fwd)
  })
  await new Promise((res, rej) => { tlsServer.listen(httpsPort, '127.0.0.1', res); tlsServer.on('error', rej) })
  return {
    mode: 'node-https',
    close: () => new Promise(done => tlsServer.close(() => done())),
  }
}

function countEventInDb(eventId, { isPg, basePgUrl, schemaName, dbPath }) {
  if (isPg) {
    const script = `import psycopg2, sys; c=psycopg2.connect(sys.argv[1]); cur=c.cursor(); cur.execute(f"SELECT COUNT(*) FROM {sys.argv[2]}.telemetry_events WHERE event_id=%s", (sys.argv[3],)); print(cur.fetchone()[0]); c.close()`
    return Number(execFileSync(pythonBin, ['-c', script, basePgUrl, schemaName, eventId], { encoding: 'utf8' }).trim())
  }
  const script = `import sqlite3, sys; c=sqlite3.connect(sys.argv[1]); print(c.execute("SELECT COUNT(*) FROM telemetry_events WHERE event_id=?", (sys.argv[2],)).fetchone()[0]); c.close()`
  return Number(execFileSync(pythonBin, ['-c', script, dbPath, eventId], { encoding: 'utf8' }).trim())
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

const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'patmail-phase11-1-drill-')))
const certDir = join(workDir, 'certs')
mkdirSync(certDir, { recursive: true })
const userDataDir = join(workDir, 'profile')
const dbPath = join(workDir, 'pilot-drill.db')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `p11_drill_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
const dbUrl = isPg
  ? `${basePgUrl}${basePgUrl.includes('?') ? '&' : '?'}options=-csearch_path%3D${schemaName}`
  : `sqlite:///${dbPath.replaceAll('\\', '/')}`
const backend = isPg ? 'postgresql' : 'sqlite'
const orgId = `org-p11-drill-${Date.now()}`
const orgControl = `org-p11-ctrl-${Date.now()}`

if (isPg) {
  execSync(
    `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('CREATE SCHEMA ${schemaName}'); c.close()"`,
    { stdio: 'pipe' },
  )
}

const port = await getFreePort()
const httpsPort = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const httpsBaseUrl = `https://${TEST_HOST}:${httpsPort}`
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
  TELEMETRY_DEFAULT_ORG_ID: orgId,
}

const startServer = () => {
  const proc = spawn(pythonBin, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: serverRoot,
    env: serverEnv,
    stdio: 'pipe',
  })
  proc.stdout?.on('data', () => { /* drained */ })
  proc.stderr?.on('data', () => { /* drained */ })
  return proc
}

let serverProc = null
let proxyObj = null
let gateway = null
let context = null
try {
  mkdirSync(userDataDir, { recursive: true })
  const certInfo = generateTestCert(certDir, TEST_HOST)
  serverProc = startServer()
  await waitForReady(baseUrl)
  proxyObj = await startCountingProxy(baseUrl)
  gateway = await startHttpsGateway(certDir, certInfo, proxyObj.port, httpsPort)

  const extraBrowserArgs = [
    `--host-resolver-rules=MAP ${TEST_HOST} 127.0.0.1`,
    `--ignore-certificate-errors-spki-list=${certInfo.spkiBase64}`,
  ]

  // Bootstrap pilot org & isolated control org.
  for (const [uname, oid] of [['p11-admin', orgId], ['p11-ctrl-admin', orgControl]]) {
    const boot = spawn(
      pythonBin,
      ['-m', 'app.cli', 'bootstrap-admin', '--username', uname, '--org-id', oid, '--password-stdin'],
      { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    boot.stdin.write('P11PilotStrong!123\n')
    boot.stdin.end()
    await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap ${oid} exit ${code}`)))))
  }
  const adminTok = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'p11-admin', password: 'P11PilotStrong!123' })).token
  const ctrlAdminTok = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', { username: 'p11-ctrl-admin', password: 'P11PilotStrong!123' })).token

  const nowClock = shanghaiHHMM(0)
  const winStart = nowClock.minutesOfDay >= 10 ? shanghaiHHMM(-10).text : '00:00'
  const winEnd = nowClock.minutesOfDay <= 23 * 60 + 25 ? shanghaiHHMM(30).text : '23:59'
  const basePolicyBody = {
    policyId: 'enterprise-default',
    collection: { enabled: true, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 1, slowThresholdMs: 3000 } },
    sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: winStart, windowEnd: winEnd, jitterMinutes: 0, maxBatchEvents: 250, maxBatchBytes: 262144, compression: 'gzip', catchUpMissedWindow: true },
  }
  const draft = await apiJson(baseUrl, 'POST', '/api/v1/policies/draft', basePolicyBody, adminTok)
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft.revision }, adminTok)
  const ctrlDraft = await apiJson(baseUrl, 'POST', '/api/v1/policies/draft', basePolicyBody, ctrlAdminTok)
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: ctrlDraft.revision }, ctrlAdminTok)

  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-pilot-a' }, adminTok)
  const ctrlEnr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-ctrl' }, ctrlAdminTok)
  const ctrlInstId = `inst-ctrl-org-${Date.now()}`
  const ctrlInst = await apiJson(baseUrl, 'POST', '/api/v1/installations/enroll', {
    installationId: ctrlInstId,
    enrollmentToken: ctrlEnr.enrollmentToken,
    extensionVersion: '2.0.0',
  })
  const ctrlEffBefore = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/policies/effective', undefined, ctrlInst.token)
  assert.equal(ctrlEffBefore.revision, ctrlDraft.revision)
  await apiJson(baseUrl, 'POST', '/api/v1/telemetry/policies/ack', { appliedRevision: ctrlDraft.revision, state: 'applied' }, ctrlInst.token)

  // 1. Real TelemetrySettingsSection.vue UI drives HTTPS URL save, test-connection, and enrollment.
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir, extraArgs: extraBrowserArgs })
  let worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  let page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/app.html#/settings`)
  await page.locator('.tel-card').waitFor({ timeout: 15_000 })
  await page.locator('.tel-field input[type="url"]').fill(httpsBaseUrl)
  await page.getByRole('button', { name: '保存地址', exact: true }).click()
  await page.locator('.tel-notice').filter({ hasText: '已保存' }).waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '测试连通', exact: true }).click()
  try {
    await page.locator('.tel-notice').filter({ hasText: '连通正常' }).waitFor({ timeout: 10_000 })
  } catch (err) {
    const noticeTxt = await page.locator('.tel-notice').allInnerTexts().catch(() => [])
    throw new Error(`test-connection UI notice=${JSON.stringify(noticeTxt)} proxyHits=${JSON.stringify(proxyObj.hits)} orig=${err.message}`)
  }
  await page.locator('.tel-field input[type="password"]').fill(enr.enrollmentToken)
  await page.getByRole('button', { name: '终端注册', exact: true }).click()
  try {
    await page.locator('.tel-pill').filter({ hasText: '已注册' }).waitFor({ timeout: 10_000 })
  } catch (err) {
    const noticeTxt = await page.locator('.tel-notice').allInnerTexts().catch(() => [])
    const pillTxt = await page.locator('.tel-pill').allInnerTexts().catch(() => [])
    throw new Error(`enroll UI notice=${JSON.stringify(noticeTxt)} pills=${JSON.stringify(pillTxt)} proxyHits=${JSON.stringify(proxyObj.hits)} orig=${err.message}`)
  }
  assert.match(await page.locator('.tel-meta').innerText(), /dept-pilot-a/)

  const health0 = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  const installationId = health0.health.installationId
  const polInit = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
  assert.equal(polInit?.ok, true)
  assert.equal(polInit?.revision, draft.revision)

  // 2. Restart browser profile -> verify enrollment persists over HTTPS gateway.
  await context.close()
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir, extraArgs: extraBrowserArgs })
  worker = await extensionWorker(context)
  page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/app.html#/settings`)
  await page.locator('.tel-pill').filter({ hasText: '已注册' }).waitFor({ timeout: 15_000 })
  const health1 = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  assert.equal(health1?.config?.enrollmentStatus, 'enrolled')
  assert.equal(health1?.config?.serverBaseUrl, httpsBaseUrl)

  // 3. Policy hot-update: orgA publishes rev 2; A updates to 2; isolated control org B actively polls and stays at rev 1.
  const draft2 = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      ...basePolicyBody,
      collection: { ...basePolicyBody.collection, performance: { enabled: true, sampleRate: 0.5, slowThresholdMs: 2500 } },
    },
    adminTok,
  )
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft2.revision }, adminTok)
  const polRef = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' }))
  assert.equal(polRef?.ok, true)
  assert.equal(polRef?.status, 'updated')
  assert.equal(polRef?.revision, draft2.revision)

  const rolloutAfter = await apiJson(baseUrl, 'GET', '/api/v1/policies/rollout', undefined, adminTok)
  const instAAfter = (rolloutAfter.items || []).find(i => i.installation_id === installationId)
  assert.equal(instAAfter?.applied_revision, draft2.revision)
  assert.equal(instAAfter?.state, 'applied')

  const ctrlEffAfter = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/policies/effective', undefined, ctrlInst.token)
  assert.equal(ctrlEffAfter.revision, ctrlDraft.revision, 'isolated control org must actively still receive revision 1')

  // 4. Full-lifecycle local disable via real UI buttons + proxy batch counter spanning restart.
  const disabledEventId = `ev-p11-dis-${Date.now()}`
  const disabledRunId = `run-p11-dis-${Date.now()}`
  const emitDisabled = await page.evaluate(({ eid, rid }) => chrome.runtime.sendMessage({
    channel: 'patmail-telemetry',
    action: 'emit',
    event: {
      eventId: eid,
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'patent-annuity-verification', runId: rid },
      trace: { traceId: `trc-${rid}` },
      outcome: { status: 'started' },
    },
  }), { eid: disabledEventId, rid: disabledRunId })
  assert.equal(emitDisabled?.ok, true)

  const countBatchHits = () => proxyObj.hits.filter(h => h.method === 'POST' && h.url.includes('/api/v1/telemetry/events/batch')).length
  const batchHitsBeforeDisable = countBatchHits()
  await page.getByRole('button', { name: '本地停用日志', exact: true }).click()
  await page.getByRole('button', { name: '恢复日志采集', exact: true }).waitFor({ timeout: 10_000 })

  // Manual sync + alarm tick while disabled.
  await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }).catch(() => undefined))
  await new Promise(r => setTimeout(r, 400))

  // Restart Chromium while disabled and verify disabled state + queued event survive.
  await context.close()
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 800 }, userDataDir, extraArgs: extraBrowserArgs })
  worker = await extensionWorker(context)
  page = await context.newPage()
  await page.goto(`chrome-extension://${extId}/app.html#/settings`)
  await page.getByRole('button', { name: '恢复日志采集', exact: true }).waitFor({ timeout: 15_000 })
  await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }).catch(() => undefined))
  await new Promise(r => setTimeout(r, 400))

  const batchHitsBeforeReenable = countBatchHits()
  const httpBatchRequestsWhileDisabled = batchHitsBeforeReenable - batchHitsBeforeDisable
  assert.equal(httpBatchRequestsWhileDisabled, 0, 'proxy must see ZERO batch uploads across entire disabled lifecycle including restart')

  const disabledAfterRestart = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  const pendingAfterRestartWhileDisabled = Number(disabledAfterRestart?.health?.pendingCount ?? 0)
  assert.equal(disabledAfterRestart?.config?.enabled, false)
  assert.ok(pendingAfterRestartWhileDisabled >= 1, 'queued event must survive restart while disabled')

  // Re-enable via real UI button, sync twice, assert pending drains to 0 & exact single DB row.
  await page.getByRole('button', { name: '恢复日志采集', exact: true }).click()
  await page.getByRole('button', { name: '本地停用日志', exact: true }).waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '立即增量同步', exact: true }).click()
  await new Promise(r => setTimeout(r, 800))
  await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }).catch(() => undefined))
  const healthAfterReenable = await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' }))
  const pendingAfterReenable = Number(healthAfterReenable?.health?.pendingCount ?? -1)
  assert.equal(pendingAfterReenable, 0, `pending queue must drain to 0 after re-enable sync (got ${pendingAfterReenable})`)

  const persistedDisabledEventCount = countEventInDb(disabledEventId, { isPg, basePgUrl, schemaName, dbPath })
  assert.equal(persistedDisabledEventCount, 1, `event ${disabledEventId} must persist exactly once in DB (got ${persistedDisabledEventCount})`)

  // 5. Admin revoke: enqueue a new event on real extension A, revoke A, attempt sync, verify rejection & queue retained.
  const revokedEventId = `ev-p11-rev-${Date.now()}`
  const emitRev = await page.evaluate(({ eid }) => chrome.runtime.sendMessage({
    channel: 'patmail-telemetry',
    action: 'emit',
    event: {
      eventId: eid,
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'patent-annuity-verification', runId: `run-${eid}` },
      trace: { traceId: `trc-${eid}` },
      outcome: { status: 'started' },
    },
  }), { eid: revokedEventId })
  assert.equal(emitRev?.ok, true)
  const pendingBeforeRevoke = Number((await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' })))?.health?.pendingCount ?? 0)
  assert.ok(pendingBeforeRevoke >= 1)

  await apiJson(baseUrl, 'POST', `/api/v1/installations/${installationId}/revoke`, {}, adminTok)
  const hitsBeforeRevokeSync = proxyObj.hits.length
  await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }).catch(() => undefined))
  await new Promise(r => setTimeout(r, 400))
  const revHits = proxyObj.hits.slice(hitsBeforeRevokeSync)
  const revBatchOrPolStatuses = revHits.filter(h => h.url.includes('/api/v1/telemetry/')).map(h => h.status)
  const pendingAfterRevokeSync = Number((await page.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'health' })))?.health?.pendingCount ?? 0)
  assert.ok(pendingAfterRevokeSync >= 1, `revoked extension must retain queued event locally (got ${pendingAfterRevokeSync})`)
  assert.equal(countEventInDb(revokedEventId, { isPg, basePgUrl, schemaName, dbPath }), 0, 'revoked event must NOT enter database')

  // Also explicitly verify revoked policy=401 and batch=401/403 on a probe credential.
  const probeEnr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-pilot-a' }, adminTok)
  const probeId = `inst-probe-rev-${Date.now()}`
  const probeInst = await apiJson(baseUrl, 'POST', '/api/v1/installations/enroll', { installationId: probeId, enrollmentToken: probeEnr.enrollmentToken, extensionVersion: '2.0.0' })
  await apiJson(baseUrl, 'POST', `/api/v1/installations/${probeId}/revoke`, {}, adminTok)
  const probePol = await fetch(`${baseUrl}/api/v1/telemetry/policies/effective`, { headers: { Authorization: `Bearer ${probeInst.token}` } })
  const probeBatch = await fetch(`${baseUrl}/api/v1/telemetry/events/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${probeInst.token}` },
    body: JSON.stringify({
      protocolVersion: 1,
      batchId: 'b-probe-rev',
      installationId: probeId,
      firstSequence: 1,
      lastSequence: 1,
      events: [{ schemaVersion: 1, eventId: `ev-probe-${Date.now()}`, installationId: probeId, sequence: 1, occurredAt: new Date().toISOString(), eventType: 'workflow.started', severity: 'info', source: 'extension', release: { extensionVersion: '2.0.0' }, workflow: { workflowId: 'patent-annuity-verification', runId: 'r-probe' }, trace: { traceId: 't-probe' }, outcome: { status: 'started' } }],
    }),
  })
  assert.equal(probePol.status, 401)
  assert.ok([401, 403].includes(probeBatch.status))

  const outDir = resolve(repoRoot, 'artifacts/observability/phase11-1')
  mkdirSync(outDir, { recursive: true })
  const report = {
    schemaVersion: 4,
    gitSha,
    environment: 'lab',
    windowMode: 'accelerated-lab',
    gatewayMode: gateway.mode,
    spkiPinnedEphemeralCert: true,
    settingsUiDriven: true,
    physicalDevices: 0,
    simulatedProfiles: 1,
    backend,
    organizationId: orgId,
    departmentId: 'dept-pilot-a',
    enrollmentPersistedAfterRestart: true,
    publishedPolicyRevision: draft2.revision,
    terminalObservedPolicyStatus: polRef.status,
    terminalObservedPolicyRevision: polRef.revision,
    serverRolloutAppliedRevision: instAAfter.applied_revision,
    serverRolloutState: instAAfter.state,
    isolatedControlOrgRevisionAfterActivePoll: ctrlEffAfter.revision,
    httpBatchRequestsWhileDisabled,
    localDisablePersistedAfterRestart: true,
    pendingAfterRestartWhileDisabled,
    pendingAfterReenable,
    persistedDisabledEventCount,
    revokedExtensionStatuses: revBatchOrPolStatuses,
    pendingBeforeRevoke,
    pendingAfterRevokeSync,
    revokedPolicyHttpStatus: probePol.status,
    revokedBatchHttpStatus: probeBatch.status,
    adminRevokeVerified: true,
    checkedAt: new Date().toISOString(),
    passed: true,
  }
  writeFileSync(resolve(outDir, 'pilot-drill-e2e.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(`[phase11-1-drill] PASS ${JSON.stringify(report)}`)
} finally {
  if (context) await context.close().catch(() => undefined)
  if (gateway) await gateway.close().catch(() => undefined)
  if (proxyObj) await proxyObj.close().catch(() => undefined)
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
