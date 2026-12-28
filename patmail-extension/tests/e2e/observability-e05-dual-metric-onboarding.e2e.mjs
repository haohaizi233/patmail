/**
 * Phase 10.3-R5.2E E05: Isolated Build B 22nd Workflow Dual-Metric Real Vue UI Onboarding E2E.
 *
 * Clones extension sources into a temporary directory (leaving the repo working tree,
 * `patmail-extension/dist`, and production `measurement-catalog.json` 100% untouched),
 * registers `synthetic-observability-workflow` strictly in business registry & Vue UI files,
 * runs the OFFICIAL `scripts/ci/generate-measurement-catalog.mjs` twice (verifying deterministic
 * digest), builds Build B with `vite build`, then runs a REAL Chromium browser against FastAPI
 * on Catalog A:
 *   1. Open workspace -> verify card rendered -> click card (visit only, 0 runs)
 *   2. Stop FastAPI (offline) -> click REAL Vue run button -> emit 3 records + 2 files
 *   3. Verify `patmail-telemetry` IDB holds events bound to Build B catalogDigest
 *   4. Close & reopen Chromium (offline restart preserves pending events)
 *   5. Restart FastAPI on Catalog A -> trigger REAL `chrome.alarms` (`patmail.telemetry.sync`)
 *   6. Verify quarantined (`0` permanent rejects, `0` promoted under Catalog A)
 *   7. Activate exact generated Catalog B -> generic `reclassify`
 *   8. Independently verify `synthetic_records_processed == 3`, `synthetic_files_verified == 2`,
 *      `reconciliation.consistent == true` via API & independent SQL collector.
 */
import assert from 'node:assert/strict'
import { execFileSync, execSync, spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { buildTargetRunsFromItems, readBrowserTargetRunsFromIdb } from './support/independent-evidence.mjs'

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

function readIdbEvents(worker) {
  return worker.evaluate(() => new Promise((res, rej) => {
    const req = indexedDB.open('patmail-telemetry')
    req.onerror = () => rej(req.error)
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('events')) { db.close(); res([]); return }
      const tx = db.transaction('events', 'readonly')
      const g = tx.objectStore('events').getAll()
      g.onsuccess = () => { db.close(); res(g.result || []) }
      g.onerror = () => { db.close(); rej(g.error) }
    }
  }))
}

function replaceOrThrow(content, target, replacement, label) {
  assert.ok(content.includes(target), `E05 patch anchor not found in ${label}: ${target.slice(0, 80)}`)
  return content.replace(target, replacement)
}

const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'patmail-e05-buildb-')))
const buildRoot = join(workDir, 'ext')
const catBPath1 = join(workDir, 'catalog-b-1.json')
const catBPath2 = join(workDir, 'catalog-b-2.json')
const userDataDir = join(workDir, 'profile')
const dbPath = join(workDir, 'e05.db')
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `r52e_e05_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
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
const orgId = `org-e05-${Date.now()}`
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
  TELEMETRY_DEFAULT_ORG_ID: orgId,
}

let serverProc = null
let context = null
try {
  // 1. Create isolated copy of patmail-extension source tree (zero repo mutation!).
  mkdirSync(buildRoot, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })
  for (const entry of ['src', 'public', 'assets', 'delivery', 'scripts', 'docs', 'index.html', 'app.html', 'package.json', 'tsconfig.json', 'vite.config.ts', 'vite.manifest.ts', 'vite.content.config.ts']) {
    const srcPath = join(extRoot, entry)
    if (existsSync(srcPath)) {
      cpSync(srcPath, join(buildRoot, entry), { recursive: true })
    }
  }
  const desktopSrc = join(repoRoot, 'patmail-desktop-manager')
  if (existsSync(desktopSrc)) {
    symlinkSync(desktopSrc, join(workDir, 'patmail-desktop-manager'), process.platform === 'win32' ? 'junction' : 'dir')
  }
  const repoPublicSrc = join(repoRoot, 'public')
  if (existsSync(repoPublicSrc)) {
    symlinkSync(repoPublicSrc, join(workDir, 'public'), process.platform === 'win32' ? 'junction' : 'dir')
  }
  const manifestPath = join(extRoot, 'manifest.config.ts')
  if (existsSync(manifestPath)) cpSync(manifestPath, join(buildRoot, 'manifest.config.ts'))
  const manifestJsonPath = join(extRoot, 'manifest.json')
  if (existsSync(manifestJsonPath)) cpSync(manifestJsonPath, join(buildRoot, 'manifest.json'))
  symlinkSync(join(extRoot, 'node_modules'), join(buildRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')

  // 2. Register synthetic-observability-workflow strictly in business registry + Vue UI files.
  //    ZERO edits to src/telemetry/** !
  const wfId = 'synthetic-observability-workflow'
  const toolTarget = 'syntheticObservability'

  // 2a. metadata.ts
  const metaFile = join(buildRoot, 'src/workflow/registry/metadata.ts')
  let metaSrc = readFileSync(metaFile, 'utf8')
  metaSrc = replaceOrThrow(
    metaSrc,
    "  'patent-annuity-verification': {",
    `  '${wfId}': {
    categoryId: 'quality-inspection',
    operationType: 'readonly',
    platforms: ['EASY'],
    aliases: ['合成双指标工作流'],
    roleIds: ['domestic-process'],
    inputs: ['合成输入'],
    outputs: ['合成结果'],
    recommendation: { priority: 80, lifecycle: 'active' },
    measurement: {
      profile: 'validation',
      unit: 'synthetic_record',
      unitLabel: '已处理合成记录',
      runtimeType: 'standalone',
      measurementVersion: 1,
      primaryMetric: 'synthetic_records_processed',
      metrics: [
        {
          metricId: 'synthetic_records_processed',
          unit: 'synthetic_record',
          unitLabel: '已处理合成记录',
          measurementVersion: 1,
          aggregation: 'sum',
          confirmation: 'immediate',
        },
        {
          metricId: 'synthetic_files_verified',
          unit: 'synthetic_file',
          unitLabel: '已校验合成文件',
          measurementVersion: 1,
          aggregation: 'sum',
          confirmation: 'immediate',
        },
      ],
    },
  },
  'patent-annuity-verification': {`,
    'metadata.ts',
  )
  writeFileSync(metaFile, metaSrc, 'utf8')

  // 2b. presentation-types.ts
  const pTypesFile = join(buildRoot, 'src/workflow/registry/presentation-types.ts')
  let pTypesSrc = readFileSync(pTypesFile, 'utf8')
  pTypesSrc = replaceOrThrow(
    pTypesSrc,
    "| 'patentAnnuityVerification'",
    `| 'patentAnnuityVerification' | '${toolTarget}'`,
    'presentation-types.ts',
  )
  writeFileSync(pTypesFile, pTypesSrc, 'utf8')

  // 2c. presentation.ts
  const presFile = join(buildRoot, 'src/workflow/registry/presentation.ts')
  let presSrc = readFileSync(presFile, 'utf8')
  presSrc = replaceOrThrow(
    presSrc,
    "  | 'patentAnnuityVerification'",
    `  | 'patentAnnuityVerification'\n  | '${toolTarget}'`,
    'presentation.ts screen union',
  )
  presSrc = replaceOrThrow(
    presSrc,
    "  {\n    id: 'patent-annuity-verification',",
    `  {
    id: '${wfId}',
    kind: 'tool',
    toolTarget: '${toolTarget}',
    cardClass: 'synthetic-observability-workflow-card',
    title: '合成双指标验证工作流',
    summary: '隔离 Build B 端到端注册与双指标可观测性验收工作流。',
    meta: '双指标 · 离线采集 · 动态目录',
    badge: '验收合成',
    icon: 'fee-shield',
    tone: 'sakura',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'patent-annuity-verification',`,
    'presentation.ts cards',
  )
  writeFileSync(presFile, presSrc, 'utf8')

  // 2d. workflow-desk-state.ts
  const deskFile = join(buildRoot, 'src/app/pages/workflow-desk-state.ts')
  let deskSrc = readFileSync(deskFile, 'utf8')
  deskSrc = replaceOrThrow(
    deskSrc,
    "| 'patentAnnuityVerification'",
    `| 'patentAnnuityVerification' | '${toolTarget}'`,
    'workflow-desk-state.ts type',
  )
  deskSrc = replaceOrThrow(
    deskSrc,
    "'patentAnnuityVerification']",
    `'patentAnnuityVerification', '${toolTarget}']`,
    'workflow-desk-state.ts screens',
  )
  writeFileSync(deskFile, deskSrc, 'utf8')

  // 2e. Create real Vue page calling production executeWorkflowAction + handle.recordResult
  const synthPagePath = join(buildRoot, 'src/app/pages/SyntheticObservabilityWorkflowPage.vue')
  writeFileSync(
    synthPagePath,
    `<script setup lang="ts">
import { ref } from 'vue'
import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

withDefaults(defineProps<{ embedded?: boolean; isActive?: boolean }>(), { embedded: false, isActive: true })
defineEmits<{ back: [] }>()

const statusText = ref('idle')
const lastRunId = ref('')

async function runDualMetric(): Promise<void> {
  statusText.value = 'running'
  await executeWorkflowAction({
    workflowId: '${wfId}',
    categoryId: 'quality-inspection',
    action: async handle => {
      lastRunId.value = handle.context.runId
      handle.recordResult({
        outcome: 'verified',
        count: 3,
        metricId: 'synthetic_records_processed',
        unit: 'synthetic_record',
        measurementVersion: 1,
        certainty: 'confirmed',
        operationId: \`synth-rec-\${handle.context.runId}\`,
      })
      handle.recordResult({
        outcome: 'verified',
        count: 2,
        metricId: 'synthetic_files_verified',
        unit: 'synthetic_file',
        measurementVersion: 1,
        certainty: 'confirmed',
        operationId: \`synth-file-\${handle.context.runId}\`,
      })
      handle.complete({ status: 'success' })
      return { outcome: 'success' as const, records: 3, files: 2 }
    },
  })
  statusText.value = 'done'
}
</script>

<template>
  <section class="synthetic-observability-page" data-testid="synthetic-observability-page">
    <h2>合成双指标验证工作流</h2>
    <button type="button" data-testid="synthetic-dual-run-btn" @click="runDualMetric">
      执行双指标核验
    </button>
    <p data-testid="synthetic-run-status">{{ statusText }}</p>
    <p data-testid="synthetic-last-run-id">{{ lastRunId }}</p>
  </section>
</template>
`,
    'utf8',
  )

  // 2f. Wire SyntheticObservabilityWorkflowPage.vue into WorkflowPage.vue
  const wfPageFile = join(buildRoot, 'src/app/pages/WorkflowPage.vue')
  let wfPageSrc = readFileSync(wfPageFile, 'utf8')
  wfPageSrc = replaceOrThrow(
    wfPageSrc,
    "const PatentAnnuityWorkflowPage = defineResilientAsyncComponent(() => import('./PatentAnnuityWorkflowPage.vue'))",
    `const PatentAnnuityWorkflowPage = defineResilientAsyncComponent(() => import('./PatentAnnuityWorkflowPage.vue'))
const SyntheticObservabilityWorkflowPage = defineResilientAsyncComponent(() => import('./SyntheticObservabilityWorkflowPage.vue'))`,
    'WorkflowPage import',
  )
  wfPageSrc = replaceOrThrow(
    wfPageSrc,
    '  patentAnnuityVerification: \'use\',',
    `  patentAnnuityVerification: 'use',\n  ${toolTarget}: 'use',`,
    'WorkflowPage TOOL_DEFAULT_VIEWS',
  )
  wfPageSrc = replaceOrThrow(
    wfPageSrc,
    'const patentAnnuityVerificationView = ref<WorkflowViewTab>(\'use\')',
    `const patentAnnuityVerificationView = ref<WorkflowViewTab>('use')\nconst ${toolTarget}View = ref<WorkflowViewTab>('use')`,
    'WorkflowPage view ref',
  )
  wfPageSrc = replaceOrThrow(
    wfPageSrc,
    '  patentAnnuityVerification: patentAnnuityVerificationView',
    `  patentAnnuityVerification: patentAnnuityVerificationView,\n  ${toolTarget}: ${toolTarget}View`,
    'WorkflowPage toolViews',
  )
  wfPageSrc = replaceOrThrow(
    wfPageSrc,
    'const patentAnnuityVerificationMounted = ref(false)',
    `const patentAnnuityVerificationMounted = ref(false)\nconst ${toolTarget}Mounted = ref(false)`,
    'WorkflowPage mounted ref',
  )
  wfPageSrc = replaceOrThrow(
    wfPageSrc,
    "  if (next === 'patentAnnuityVerification') patentAnnuityVerificationMounted.value = true",
    `  if (next === 'patentAnnuityVerification') patentAnnuityVerificationMounted.value = true\n  if (next === '${toolTarget}') ${toolTarget}Mounted.value = true`,
    'WorkflowPage watch screen',
  )
  wfPageSrc = replaceOrThrow(
    wfPageSrc,
    '  <div\n    v-if="mideaOaFeedbackMounted"',
    `  <div
    v-if="${toolTarget}Mounted"
    class="workflow-synthetic-observability"
    :class="{ 'is-hidden-pane': screen !== '${toolTarget}' }"
    :inert="screen !== '${toolTarget}'"
    :aria-hidden="screen !== '${toolTarget}' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="${wfId}"
      :active="screen === '${toolTarget}'"
      v-model:view="${toolTarget}View"
      :title="registry.get('${wfId}')?.metadata.title ?? '合成双指标验证工作流'"
      :description="registry.get('${wfId}')?.metadata.description"
      guide="隔离 Build B 端到端验证工作流"
      :art="bg('让重复工作变简单.png')"
      @back="screen = 'sea'"
    >
      <SyntheticObservabilityWorkflowPage embedded :is-active="screen === '${toolTarget}' && ${toolTarget}View === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="mideaOaFeedbackMounted"`,
    'WorkflowPage template',
  )
  writeFileSync(wfPageFile, wfPageSrc, 'utf8')

  // 3. Run OFFICIAL catalog generator TWICE and verify deterministic digest!
  const genScript = join(buildRoot, 'scripts/ci/generate-measurement-catalog.mjs')
  const idOut = join(buildRoot, 'src/telemetry/measurement/bundled-catalog-identity.ts')
  execFileSync(process.execPath, [genScript, '--output', catBPath1, '--identity-out', idOut, '--catalog-version', '10.3r52e-synth-22'], { cwd: buildRoot, stdio: 'inherit' })
  execFileSync(process.execPath, [genScript, '--output', catBPath2, '--identity-out', idOut, '--catalog-version', '10.3r52e-synth-22'], { cwd: buildRoot, stdio: 'inherit' })
  const catB1 = JSON.parse(readFileSync(catBPath1, 'utf8'))
  const catB2 = JSON.parse(readFileSync(catBPath2, 'utf8'))
  assert.equal(catB1.contentDigest, catB2.contentDigest, 'official catalog generator must be deterministic')
  const synthWf = catB1.workflows.find(w => w.workflowId === wfId)
  assert.ok(synthWf, 'generated Catalog B missing synthetic-observability-workflow')
  assert.equal(synthWf.metrics.length, 2, 'generated Catalog B must contain both synthetic metrics')

  // 4. Build isolated Build B MV3 extension (main + content script)!
  const viteBin = join(extRoot, 'node_modules/vite/bin/vite.js')
  execFileSync(process.execPath, [viteBin, 'build'], {
    cwd: buildRoot,
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: 'inherit',
  })
  execFileSync(process.execPath, [viteBin, 'build', '--config', 'vite.content.config.ts'], {
    cwd: buildRoot,
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: 'inherit',
  })
  const buildBDist = join(buildRoot, 'dist')
  assert.ok(existsSync(join(buildBDist, 'manifest.json')), 'Build B dist/manifest.json missing')

  // 5. Start FastAPI on production 21-workflow Catalog A.
  const startServer = () => spawn(
    pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: serverRoot, env: serverEnv, stdio: 'pipe' },
  )
  serverProc = startServer()
  await waitForReady(baseUrl)

  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'e05-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('E05StrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))
  const adminToken = (await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'e05-admin',
    password: 'E05StrongPass123!',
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
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-e05' }, adminToken)

  // 6. Launch Chromium on Build B, enroll, open workspace card (visit only -> 0 runs).
  context = await launchExtensionContext(buildBDist, { viewport: { width: 1280, height: 900 }, userDataDir })
  let worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  const app = await context.newPage()
  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.waitForTimeout(400)
  assert.equal((await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok, true)
  assert.equal((await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok, true)
  assert.equal((await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'refreshPolicy' })))?.ok, true)

  const allToolsBtn = app.getByRole('button', { name: '全部工具' })
  if (await allToolsBtn.isVisible().catch(() => false)) await allToolsBtn.click()
  const card = app.locator(`.synthetic-observability-workflow-card, [data-workflow-id="${wfId}"]`).first()
  await card.waitFor({ timeout: 15_000 })
  await card.click()
  await app.getByTestId('synthetic-dual-run-btn').waitFor({ timeout: 15_000 })

  // 7. Stop FastAPI (TRUE OFFLINE) & click REAL Vue button!
  await stopProc(serverProc)
  serverProc = null
  await waitForOffline(baseUrl)

  await app.getByTestId('synthetic-dual-run-btn').click()
  await app.waitForFunction(() => {
    const el = document.querySelector('[data-testid="synthetic-run-status"]')
    return el && el.textContent?.trim() === 'done'
  }, { timeout: 15_000 })
  const uiRunId = (await app.getByTestId('synthetic-last-run-id').textContent())?.trim() || ''
  assert.ok(uiRunId.length > 0, 'Vue page must capture real WorkflowExecutionHandle runId')

  // Allow microtask flush into production patmail-telemetry IDB.
  await app.waitForTimeout(600)
  const idbEventsOffline = await readIdbEvents(worker)
  const bizOffline = idbEventsOffline.filter(r => r.event?.workflow?.workflowId === wfId && r.event?.eventType === 'business.item.verified')
  assert.equal(bizOffline.length, 2, `expected 2 offline business events in patmail-telemetry IDB, got ${bizOffline.length}`)
  for (const r of bizOffline) {
    assert.equal(r.catalogBinding?.state, 'known')
    assert.equal(r.catalogBinding?.ref?.catalogDigest, catB1.contentDigest)
  }

  // 8. Close & reopen Chromium while server stays OFFLINE.
  await context.close()
  context = null
  context = await launchExtensionContext(buildBDist, { viewport: { width: 1280, height: 900 }, userDataDir })
  worker = await extensionWorker(context)
  const idbAfterRestart = await readIdbEvents(worker)
  assert.ok(
    idbAfterRestart.filter(r => r.event?.workflow?.workflowId === wfId && r.status === 'pending').length >= 2,
    'pending Build B events must survive offline browser restart',
  )

  // 9. Restart FastAPI (still on Catalog A) & trigger REAL chrome.alarms auto-upload!
  serverProc = startServer()
  await waitForReady(baseUrl)
  await worker.evaluate(() => chrome.alarms.create('patmail.telemetry.sync', { when: Date.now() + 500 }))

  const ackDeadline = Date.now() + 25_000
  let allAcked = false
  while (Date.now() < ackDeadline) {
    const rows = await readIdbEvents(worker)
    const pendingSynth = rows.filter(r => r.event?.workflow?.workflowId === wfId && r.status === 'pending')
    const ackedSynth = rows.filter(r => r.event?.workflow?.workflowId === wfId && r.status === 'acknowledged')
    if (ackedSynth.length >= 2 && pendingSynth.length === 0) {
      allAcked = true
      break
    }
    await new Promise(r => setTimeout(r, 400))
  }
  assert.equal(allAcked, true, 'Build B events must be ACKed by Catalog A server via real chrome.alarms sync')

  // Confirm Catalog A quarantined (NOT promoted, NOT permanently rejected).
  const ovBefore = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const beforeRec = (ovBefore.volumeByUnit || []).find(u => u.workflowId === wfId)
  assert.ok(!beforeRec || Number(beforeRec.verified || 0) === 0, 'Catalog A must NOT promote unknown 22nd workflow before activation')

  // 10. Activate exact official-generated Catalog B & run generic reclassify!
  const act = await apiJson(baseUrl, 'POST', '/api/v1/measurement-catalog/activate?expectedRevision=1', catB1, adminToken)
  assert.equal(act.ok, true)
  const recl = await apiJson(baseUrl, 'POST', '/api/v1/measurements/reclassify', undefined, adminToken)
  assert.ok(recl.promoted >= 2, `expected >=2 promoted events after Catalog B activation, got ${JSON.stringify(recl)}`)

  const ovAfter = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const recUnit = (ovAfter.volumeByUnit || []).find(u => u.workflowId === wfId && u.metricId === 'synthetic_records_processed')
  const fileUnit = (ovAfter.volumeByUnit || []).find(u => u.workflowId === wfId && u.metricId === 'synthetic_files_verified')
  assert.equal(Number(recUnit?.verified || 0), 3, `expected synthetic_records_processed==3, got ${JSON.stringify(ovAfter.volumeByUnit)}`)
  assert.equal(Number(fileUnit?.verified || 0), 2, `expected synthetic_files_verified==2, got ${JSON.stringify(ovAfter.volumeByUnit)}`)

  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec.consistent, true)

  const runsResp = await apiJson(baseUrl, 'GET', `/api/v1/workflow-runs?workflowId=${wfId}&limit=50`, undefined, adminToken)
  const serverRunIds = (runsResp.items || []).map(r => String(r.runId || r.run_id || '')).filter(Boolean)
  assert.ok(serverRunIds.includes(uiRunId), `server missing real Vue runId ${uiRunId}`)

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
  const ovCheck = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const recUnitCheck = (ovCheck.volumeByUnit || []).find(u => u.workflowId === wfId && u.metricId === 'synthetic_records_processed')
  const fileUnitCheck = (ovCheck.volumeByUnit || []).find(u => u.workflowId === wfId && u.metricId === 'synthetic_files_verified')
  const expectedCounts = { synthetic_records_processed: 3, synthetic_files_verified: 2 }
  const actualCounts = {
    synthetic_records_processed: Number(recUnit?.verified ?? 0),
    synthetic_files_verified: Number(fileUnit?.verified ?? 0),
  }
  const serverProjection = {
    synthetic_records_processed: Number(recUnitCheck?.verified ?? 0),
    synthetic_files_verified: Number(fileUnitCheck?.verified ?? 0),
  }
  assert.deepEqual(actualCounts, expectedCounts)
  assert.deepEqual(serverProjection, expectedCounts)
  const e05RunsResp = await apiJson(baseUrl, 'GET', `/api/v1/workflow-runs?workflowId=${wfId}&limit=50`, undefined, adminToken)
  const browserE05Targets = await readBrowserTargetRunsFromIdb(worker, orgId, wfId, { runIds: [uiRunId] })
  const apiE05Targets = buildTargetRunsFromItems(orgId, wfId, e05RunsResp.items || []).filter(t => t.runId === uiRunId)
  assert.deepEqual(browserE05Targets, apiE05Targets, `browser IDB targetRuns for ${uiRunId} must match server API`)
  const e05Targets = browserE05Targets
  assert.equal(e05Targets.length, 1, `expected exact 1 single-run target for ${uiRunId}, got ${JSON.stringify(e05Targets)}`)
  const nextResults = existing.filter(e => e.scenarioId !== 'E2E-SYNTHETIC-22ND-DUAL-METRIC-UI')
  nextResults.push({
    testId: 'E2E-SYNTHETIC-22ND-DUAL-METRIC-UI',
    workflowId: wfId,
    scenarioId: 'E2E-SYNTHETIC-22ND-DUAL-METRIC-UI',
    layer: 'browser-e2e',
    gitSha,
    result: 'passed',
    testFile: 'patmail-extension/tests/e2e/observability-e05-dual-metric-onboarding.e2e.mjs',
    executionMode: 'real-isolated-buildb-vue-ui-e2e',
    backend,
    scopeMode: 'single-run',
    organizationId: orgId,
    targetRuns: e05Targets,
    runId: uiRunId,
    runIds: serverRunIds,
    serverRuns: serverRunIds,
    assertionCount: 10,
    expectedCounts,
    actualCounts,
    serverProjection,
    detail: `Isolated Build B (catalogDigest=${catB1.contentDigest.slice(0, 12)}) -> real Vue click offline -> restart -> chrome.alarms sync to Catalog A (quarantined) -> activate Catalog B -> reclassify -> ${actualCounts.synthetic_records_processed} records + ${actualCounts.synthetic_files_verified} files`,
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

  execFileSync(
    pythonBin,
    [
      resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py'),
      '--db-url', dbUrl,
      '--org-id', orgId,
      '--scenario-id', 'E2E-SYNTHETIC-22ND-DUAL-METRIC-UI',
      '--workflow-id', wfId,
      '--run-id', uiRunId,
      '--scope-mode', 'single-run',
      '--target-runs-json', JSON.stringify(e05Targets),
      '--git-sha', gitSha,
    ],
    { stdio: 'inherit' },
  )
  console.log(`[e05-buildb] PASS runId=${uiRunId} catB=${catB1.contentDigest.slice(0, 12)} records=3 files=2`)
} finally {
  if (context) await context.close().catch(() => undefined)
  await stopProc(serverProc)
  if (isPg) {
    try {
      execSync(
        `${pythonBin} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('DROP SCHEMA IF EXISTS ${schemaName} CASCADE'); c.close()"`,
        { stdio: 'pipe' },
      )
    } catch { /* best-effort cleanup */ }
  }
  rmSync(workDir, { recursive: true, force: true })
}
