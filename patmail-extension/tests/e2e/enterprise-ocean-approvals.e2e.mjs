// Real 3-tier dual-target Chromium E2E verification for Phase 15.0:
// PatMail Extension UI <-> Live FastAPI Control Plane (SQLite or real PG 18.6) <-> Observability Web /#/ocean-approvals UI.
// Zero real production execution (executionAllowed: false, executorInvocations: 0).

import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { launchHarness } from './support/harness.mjs'

const BUILD_TARGET = process.env.PATMAIL_BUILD_TARGET || 'default'
const REPO_ROOT = resolve(process.cwd(), '..')
const SERVER_ROOT = join(REPO_ROOT, 'patmail-telemetry-server')
const WEB_DIST_DIR = join(REPO_ROOT, 'patmail-observability-web', 'dist')
const SCREENSHOT_DIR = join(REPO_ROOT, 'docs', 'knowledge-ocean', 'acceptance', 'screenshots-phase15-0')
const EVIDENCE_PATH = join(REPO_ROOT, 'docs', 'knowledge-ocean', 'acceptance', 'phase15-0-sanitized-evidence.json')

const WRITE_ACCEPTANCE = process.env.PATMAIL_WRITE_PHASE150_ACCEPTANCE === '1'
const DB_URL_OVERRIDE = process.env.PATMAIL_P15_DATABASE_URL || ''
const RUN_SENTINEL = `PM_QA150_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

function getGitSha() {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => res(port))
    })
  })
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/healthz`)
      if (r.ok) return
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error(`FastAPI control plane failed to become ready at ${baseUrl}/healthz`)
}

function startControlPlaneServer(port, dbUrl, webDistDir) {
  const pyCode = `
import json, os, sys
from pathlib import Path
import uvicorn
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient as _TC

sys.path.insert(0, r"${SERVER_ROOT.replaceAll('\\', '\\\\')}")
from app.core.config import Settings
from app.main import create_app
from app.ocean_control.crypto import generate_es256_keypair_pem

priv_pem, pub_pem = generate_es256_keypair_pem()
cfg = Settings(
    database_url=os.environ["P15_E2E_DB_URL"],
    environment="test",
    admin_api_key="e2e-admin-key-phase15",
    max_batch_events=100,
    max_batch_bytes=2 * 1024 * 1024,
    max_decompressed_bytes=4 * 1024 * 1024,
    default_org_id="org-e2e",
    ocean_control_enabled=True,
    ocean_submission_enabled=True,
    ocean_synthetic_auth_enabled=True,
    ocean_production_execution_enabled=False,
    ocean_signing_key_pem=priv_pem,
    ocean_signing_key_id="kid_e2e_p15_01",
    ocean_signing_key_is_test=True,
)
app = create_app(cfg)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
repo = app.state.repo
ocean = app.state.ocean_service

org_id = "org-e2e"
specs = [
    ("e2e_gov", ["ocean_governance_admin"], [], True),
    ("e2e_steward", ["ocean_registry_steward"], [], True),
    ("e2e_submit", ["ocean_submitter"], ["dept-ip"], False),
    ("e2e_review", ["ocean_reviewer"], ["dept-ip"], False),
    ("e2e_auth", ["ocean_authorizer"], [], True),
    ("e2e_audit", ["ocean_auditor"], [], True),
]
users = {}
for uname, roles, depts, org_wide in specs:
    u = repo.create_admin_user(
        username=uname,
        password=f"E2ePass-{uname}-123!",
        organization_id=org_id,
        department_ids=depts,
        roles=["enterprise_manager"],
    )
    ocean.upsert_membership(
        org_id=org_id,
        actor_id=u["userId"],
        roles=roles,
        department_ids=depts,
        is_org_wide=org_wide,
        granted_by="e2e-bootstrap",
    )
    users[uname] = u["userId"]

inst_id = "inst_e2e_0001"
_tc = _TC(app)
repo.create_admin_user(
    username="e2e_sysadmin",
    password="E2ePass-e2e_sysadmin-123!",
    organization_id=org_id,
    department_ids=[],
    roles=["system_admin"],
)
_sys_tok = _tc.post("/api/v1/auth/login", json={"username": "e2e_sysadmin", "password": "E2ePass-e2e_sysadmin-123!"}).json()["token"]
_gov_tok = _tc.post("/api/v1/auth/login", json={"username": "e2e_gov", "password": "E2ePass-e2e_gov-123!"}).json()["token"]
_enroll_tok = _tc.post(
    "/api/v1/enrollment-tokens",
    headers={"Authorization": f"Bearer {_sys_tok}"},
    json={"departmentId": "dept-ip", "purpose": "terminal_enroll", "expiresInHours": 2},
).json()["enrollmentToken"]
_enr = _tc.post(
    "/api/v1/installations/enroll",
    json={"installationId": inst_id, "enrollmentToken": _enroll_tok, "extensionVersion": "2.1.0"},
)
assert _enr.status_code == 200, _enr.text
assert _tc.post(
    "/api/v1/ocean-control/gate/configure",
    headers={"Authorization": f"Bearer {_gov_tok}"},
    json={"controlEnabled": True, "submissionEnabled": True, "syntheticAuthEnabled": True},
).status_code == 200
assert _tc.post(
    "/api/v1/ocean-control/keys/register",
    headers={"Authorization": f"Bearer {_gov_tok}"},
    json={"kid": "kid_e2e_p15_01", "publicKeyPem": pub_pem, "isTestKey": True},
).status_code == 200
assert _tc.post(
    "/api/v1/ocean-control/device-bindings",
    headers={"Authorization": f"Bearer {_gov_tok}"},
    json={"actorId": users["e2e_submit"], "installationId": inst_id},
).status_code == 200

web_dir = Path(os.environ["P15_E2E_WEB_DIST"])
if web_dir.is_dir():
    app.mount("/", StaticFiles(directory=str(web_dir), html=True), name="web")

print("P15_E2E_SEED_JSON=" + json.dumps({"backend": "postgresql" if app.state.db.is_postgres else "sqlite", "installationId": inst_id, "users": users}), flush=True)
uvicorn.run(app, host="127.0.0.1", port=int(os.environ["P15_E2E_PORT"]), log_level="warning")
`
  const proc = spawn('python', ['-c', pyCode], {
    cwd: SERVER_ROOT,
    env: {
      ...process.env,
      P15_E2E_DB_URL: dbUrl,
      P15_E2E_WEB_DIST: webDistDir,
      P15_E2E_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const seedPromise = new Promise((res, rej) => {
    let stdoutBuf = ''
    let stderrBuf = ''
    proc.stdout.on('data', chunk => {
      stdoutBuf += chunk.toString('utf8')
      const m = stdoutBuf.match(/P15_E2E_SEED_JSON=(\{.*\})/)
      if (m) res(JSON.parse(m[1]))
    })
    proc.stderr.on('data', chunk => {
      stderrBuf += chunk.toString('utf8')
    })
    proc.on('exit', code => {
      rej(new Error(`Control plane exited early with code ${code}: ${stderrBuf}`))
    })
  })
  return { proc, seedPromise }
}

async function apiLoginSession(baseUrl, username) {
  const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: `E2ePass-${username}-123!` }),
  })
  assert.equal(r.status, 200, `Login failed for ${username}`)
  const sess = await r.json()
  const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
    headers: { authorization: `Bearer ${sess.token}` },
  })
  if (meRes.ok) {
    const me = await meRes.json()
    sess.oceanPermissions = Array.isArray(me.oceanPermissions) ? me.oceanPermissions : []
  }
  return sess
}

async function run() {
  assert.ok(existsSync(join(WEB_DIST_DIR, 'index.html')), `Web dist missing at ${WEB_DIST_DIR}`)
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  mkdirSync(join(REPO_ROOT, 'docs', 'knowledge-ocean', 'acceptance'), { recursive: true })

  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const tmpSqlitePath = join(REPO_ROOT, 'docs', 'knowledge-ocean', 'acceptance', `.tmp-p15-e2e-${port}.db`)
  const dbUrl = DB_URL_OVERRIDE || `sqlite:///${tmpSqlitePath.replaceAll('\\', '/')}`

  const { proc, seedPromise } = startControlPlaneServer(port, dbUrl, WEB_DIST_DIR)
  let seed
  let harness
  let dispose
  const stepLedger = []
  const runStep = async (name, fn) => {
    const t0 = Date.now()
    const out = await fn()
    const durationMs = Date.now() - t0
    stepLedger.push({ name, status: 'pass', durationMs })
    console.log(`[p15-e2e][${BUILD_TARGET}] PASS: ${name} (${durationMs}ms)`)
    return out
  }

  try {
    seed = await seedPromise
    await waitForHealth(baseUrl)
    console.log(`[INFO] Live FastAPI control plane ready at ${baseUrl} (backend=${seed.backend})`)

    const sessions = {
      steward: await apiLoginSession(baseUrl, 'e2e_steward'),
      submit: await apiLoginSession(baseUrl, 'e2e_submit'),
      review: await apiLoginSession(baseUrl, 'e2e_review'),
      auth: await apiLoginSession(baseUrl, 'e2e_auth'),
    }

    const cfgRes = await fetch(`${baseUrl}/api/v1/telemetry/config`)
    assert.equal(cfgRes.status, 200)
    assert.equal((await cfgRes.json()).oceanControlEnabled, true)

    harness = await launchHarness({ profile: 'extension' })
    dispose = harness.dispose
    const { context, extensionId, easyUrl } = harness.ctx
    const browserVersion = context.browser()?.version() ?? 'unknown'
    const appUrl = `chrome-extension://${extensionId}/app.html#/workflow`

    await context.addCookies([
      { name: 'pm_fixture_session', value: 'active', url: easyUrl, httpOnly: true, sameSite: 'Lax' },
    ])
    await context.clearCookies({ name: 'pm_fixture_user' })
    const easyPage = await context.newPage()
    await easyPage.goto(easyUrl, { waitUntil: 'domcontentloaded' })

    const page = await context.newPage()
    await page.setViewportSize({ width: 1440, height: 900 })
    const consoleErrors = []
    const pageErrors = []
    const controlPlaneRequestsDuringOff = []
    const easyBusinessRequestsDuringControlOps = []
    let trackDefaultOff = true
    let controlOpsActive = false
    let expectRevokedConflict409 = false

    page.on('console', msg => {
      if (msg.type() === 'error') {
        const text = msg.text()
        if (expectRevokedConflict409 && text.includes('409 (Conflict)')) return
        if (!text.includes('favicon') && !text.includes('502')) consoleErrors.push(text)
      }
    })
    page.on('pageerror', err => pageErrors.push(String(err)))
    page.on('request', req => {
      const url = req.url()
      if (trackDefaultOff && url.includes('/api/v1/ocean-control/')) {
        controlPlaneRequestsDuringOff.push(url)
      }
      if (controlOpsActive && url.startsWith(easyUrl)) {
        easyBusinessRequestsDuringControlOps.push(url)
      }
    })

    // Step 1: Default-OFF verification
    let minimumChromeVersion = 'unknown'
    await runStep('default_off_gate_hidden', async () => {
      await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
      minimumChromeVersion = await page.evaluate(() => chrome.runtime.getManifest().minimum_chrome_version ?? 'unknown')
      if (BUILD_TARGET === 'chrome108') assert.equal(minimumChromeVersion, '108')
      await page.evaluate(() => {
        for (const k of [
          'patmail.knowledgeOcean.enterpriseApproval.enabled',
          'patmail.knowledgeOcean.enterpriseApproval.disabled',
          'patmail.knowledgeOcean.syntheticAuth.enabled',
          'patmail.knowledgeOcean.syntheticAuth.disabled',
        ]) {
          localStorage.removeItem(k)
        }
      })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })
      assert.equal(await page.getByTestId('release-open-enterprise-approval-btn').count(), 0)
      assert.equal(controlPlaneRequestsDuringOff.length, 0)
      trackDefaultOff = false
    })

    // Step 2: Enable gates & execute boundary defenses probe
    const boundaryStats = await runStep('enable_gates_and_boundary_defenses', async () => {
      await page.evaluate(() => {
        localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.designs.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.trials.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.releases.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.enterpriseApproval.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.syntheticAuth.enabled', '1')
        localStorage.removeItem('patmail.knowledgeOcean.enterpriseApproval.disabled')
        localStorage.removeItem('patmail.knowledgeOcean.syntheticAuth.disabled')
      })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: '测试员 EASY 已连接' }).waitFor({ state: 'visible', timeout: 15000 })
      const res = await page.evaluate(() => {
        const probe = window.__patmailReleaseBoundaryProbe
        if (!probe || !probe.testEnterpriseBoundaryDefenses) {
          throw new Error('Missing __patmailReleaseBoundaryProbe.testEnterpriseBoundaryDefenses (use dist-e2e)')
        }
        return probe.testEnterpriseBoundaryDefenses()
      })
      assert.equal(res.allDenied, true)
      assert.equal(res.executorInvocations, 0)
      assert.equal(res.productionExecutionEnabled, false)
      return res
    })

    // Step 3: Compose -> Handoff -> Save pure design -> Trial -> Freeze REAL RC
    await runStep('compose_trial_and_freeze_real_rc', async () => {
      await page.getByTestId('workflow-ocean-explore-btn').click()
      await page.getByTestId('ko-explorer-root').waitFor({ state: 'visible', timeout: 15000 })
      await page.getByTestId('ko-sidebar-tab-capabilities').click()
      await page.getByTestId('ko-composition-inspect-file.parse-table').click()
      await page.getByTestId('ko-composition-input-name').fill('rawCsv')
      await page.getByTestId('ko-composition-add-input').click()

      await page.getByTestId('ko-composition-add-file.parse-table').click()
      await page.getByTestId('ko-composition-bind-parse-table-1-rawText-input-rawCsv').click()
      const outFieldsInput = page.getByTestId('ko-composition-output-fields-parse-table-1-records')
      await outFieldsInput.waitFor({ state: 'visible', timeout: 5000 })
      await outFieldsInput.fill('status, caseVolume')
      await outFieldsInput.blur()

      await page.getByTestId('ko-composition-add-data.filter-records').click()
      await page.getByTestId('ko-composition-trial-source').selectOption('parse-table-1::records')
      await page.getByTestId('ko-composition-trial-target').selectOption('records')
      await page.getByTestId('ko-composition-trial-apply').click()
      await page.getByTestId('ko-composition-confirm-connect').click()

      await page.getByTestId('ko-composition-open-handoff').click()
      await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible', timeout: 5000 })
      await page.getByTestId('ko-handoff-confirm-checkbox').check()
      await page.getByTestId('ko-handoff-submit').click()
      await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible', timeout: 8000 })

      await page.getByTestId('workflow-handoff-step-step-2').click()
      await page.getByTestId('wfc-param-const-field').fill('status')
      await page.getByTestId('wfc-param-const-equals').fill('active')

      await page.getByTestId('workflow-handoff-save-design').click()
      await page.getByTestId('design-save-review-modal').waitFor({ state: 'visible', timeout: 5000 })
      await page.getByTestId('design-save-title-input').fill('E2E企业审批纯链')
      await page.getByTestId('design-save-confirm-checkbox').check()
      await page.getByTestId('design-save-confirm-btn').click()
      await page.getByTestId('design-save-success').waitFor({ state: 'visible', timeout: 8000 })

      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E企业审批纯链' }).first()
      await pureCard.waitFor({ state: 'visible', timeout: 10000 })

      await pureCard.getByTestId('design-card-trial-btn').click()
      await page.getByTestId('design-trial-drawer').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('trial-input-rawCsv').fill(
        `caseVolume,customerName,status\n${RUN_SENTINEL},合成客户,active\nPM-OTHER,合成客户,archived`,
      )
      await page.getByTestId('trial-confirm-checkbox').check()
      await page.getByTestId('trial-start-btn').click()
      await page.locator('[data-testid="trial-status-bar"] [data-status="succeeded"]').waitFor({
        state: 'visible',
        timeout: 15000,
      })

      await page.getByTestId('trial-open-release-review-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-confirm-checkbox').check()
      await page.getByTestId('release-freeze-btn').click()
      await page.getByTestId('release-result-banner').waitFor({ state: 'visible', timeout: 10000 })
      await page.getByTestId('release-review-close-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'hidden', timeout: 5000 })
    })

    // Step 4: Open EnterpriseApprovalDrawer.vue via Release History, register exact artifact, submit via REAL UI
    const subId = await runStep('extension_drawer_submit_real_ui', async () => {
      controlOpsActive = true
      await page.evaluate(
        ({ apiBase, submitTok }) => {
          window.__patmailReleaseBoundaryProbe.configureEnterpriseControlForE2e({
            baseUrl: apiBase,
            clientToken: submitTok,
            departmentId: 'dept-ip',
          })
        },
        { apiBase: baseUrl, submitTok: sessions.submit.token },
      )

      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E企业审批纯链' }).first()
      await pureCard.getByTestId('design-card-release-history-btn').click()
      await page.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-open-enterprise-approval-btn').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-open-enterprise-approval-btn').click()
      await page.getByTestId('enterprise-approval-drawer').waitFor({ state: 'visible', timeout: 8000 })

      const preview = await page.evaluate(() => window.__patmailReleaseBoundaryProbe.getEnterpriseArtifactPreview())
      assert.ok(preview && preview.ok === true, `Expected valid artifact preview, got: ${JSON.stringify(preview)}`)

      // Register the exact server-verified artifact as steward
      const rReg = await fetch(`${baseUrl}/api/v1/ocean-control/artifacts/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sessions.steward.token}` },
        body: JSON.stringify({ idempotencyKey: `k_e2e_reg_${Date.now()}`, artifact: preview.artifact }),
      })
      assert.equal(rReg.status, 200, await rReg.text())

      await page.getByTestId('enterprise-department-input').fill('dept-ip')
      await page.getByTestId('enterprise-submit-confirm-checkbox').check()
      await page.getByTestId('enterprise-submit-btn').click()
      await page.getByTestId('enterprise-status-banner').waitFor({ state: 'visible', timeout: 10000 })
      const bannerText = await page.getByTestId('enterprise-status-banner').innerText()
      const match = bannerText.match(/(ers_[a-zA-Z0-9_-]+)/)
      assert.ok(match, `Expected submissionId ers_* in banner, got: ${bannerText}`)
      return match[1]
    })

    // Step 5: Real Observability Web /#/ocean-approvals review, approve, issue & revoke grants + 4 screenshots
    const { issuedJws, revokedJws, revokedGrantId } = await runStep('observability_web_real_ui_workflow', async () => {
      const webPage = await context.newPage()
      await webPage.setViewportSize({ width: 1440, height: 900 })
      await webPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' })
      await webPage.evaluate(sess => {
        localStorage.setItem('patmail_obs_session_v1', JSON.stringify(sess))
      }, sessions.review)
      await webPage.reload({ waitUntil: 'networkidle' })
      await webPage.waitForTimeout(500)
      await webPage.evaluate(() => { window.location.hash = '#/ocean-approvals' })
      await webPage.waitForTimeout(400)
      const row = webPage.getByTestId(`ocean-submission-row-${subId}`)
      await row.waitFor({ state: 'visible', timeout: 15000 })
      await webPage.screenshot({ path: join(SCREENSHOT_DIR, `01-pending-list-${BUILD_TARGET}.png`), fullPage: true })

      await row.getByRole('button', { name: '详情' }).click()
      await webPage.getByTestId('ocean-approve-btn').waitFor({ state: 'visible', timeout: 10000 })
      await webPage.screenshot({ path: join(SCREENSHOT_DIR, `02-approval-detail-${BUILD_TARGET}.png`), fullPage: true })

      await webPage.getByTestId('ocean-approve-btn').click()
      await webPage.locator('.oa-drawer-body').getByText('APPROVED').first().waitFor({ state: 'visible', timeout: 10000 })
      await webPage.screenshot({ path: join(SCREENSHOT_DIR, `03-approved-unauthorized-${BUILD_TARGET}.png`), fullPage: true })

      // Switch Web session to authorizer & issue 2 synthetic ES256 grants via REAL UI
      await webPage.evaluate(sess => {
        localStorage.setItem('patmail_obs_session_v1', JSON.stringify(sess))
        window.location.hash = '#/overview'
      }, sessions.auth)
      await webPage.reload({ waitUntil: 'networkidle' })
      await webPage.waitForTimeout(500)
      await webPage.evaluate(() => { window.location.hash = '#/ocean-approvals' })
      await webPage.waitForTimeout(400)
      const authRow = webPage.getByTestId(`ocean-submission-row-${subId}`)
      await authRow.waitFor({ state: 'visible', timeout: 15000 })
      await authRow.getByRole('button', { name: '详情' }).click()

      const issueBtn = webPage.getByRole('button', { name: '签发（仅合成）' })
      await issueBtn.waitFor({ state: 'visible', timeout: 10000 })
      const subjInput = webPage.getByPlaceholder('主体 Actor ID')
      const instInput = webPage.getByPlaceholder('安装实例 ID')
      await subjInput.fill(seed.users.e2e_submit)
      await instInput.fill(seed.installationId)

      const resp1Promise = webPage.waitForResponse(
        r => r.url().includes(`/submissions/${subId}/authorizations`) && r.request().method() === 'POST',
      )
      await issueBtn.click()
      const resp1 = await resp1Promise
      assert.equal(resp1.status(), 200)
      const json1 = await resp1.json()
      const jws1 = json1.token
      assert.ok(jws1 && jws1.split('.').length === 3)
      // Raw JWS must NOT be rendered in DOM text
      const bodyAfterIssue = await webPage.evaluate(() => document.body.innerText)
      assert.ok(!bodyAfterIssue.includes(jws1), 'Raw JWS leaked into Web DOM!')

      const resp2Promise = webPage.waitForResponse(
        r => r.url().includes(`/submissions/${subId}/authorizations`) && r.request().method() === 'POST',
      )
      await issueBtn.click()
      const resp2 = await resp2Promise
      assert.equal(resp2.status(), 200)
      const json2 = await resp2.json()
      const jws2 = json2.token
      const grantId2 = json2.authorization.grantId

      // Close detail drawer, switch to Authorizations tab, revoke grantId2 in REAL UI
      await webPage.keyboard.press('Escape')
      await webPage.waitForTimeout(250)
      await webPage.getByTestId('ocean-tab-authorizations').click()
      const grantRow2 = webPage.locator('tr').filter({ hasText: grantId2 }).first()
      await grantRow2.waitFor({ state: 'visible', timeout: 10000 })
      await grantRow2.getByRole('button', { name: '撤销' }).click()
      await grantRow2.getByText('REVOKED').waitFor({ state: 'visible', timeout: 10000 })
      await webPage.screenshot({ path: join(SCREENSHOT_DIR, `04-synthetic-auth-revoked-${BUILD_TARGET}.png`), fullPage: true })

      await webPage.close()
      return { issuedJws: jws1, revokedJws: jws2, revokedGrantId: grantId2 }
    })

    // Step 6: Real Extension Drawer synthetic redemption & revoked block
    const receiptText = await runStep('extension_drawer_redeem_and_revoked_block', async () => {
      await page.getByTestId('enterprise-install-id-input').fill(seed.installationId)
      await page.getByTestId('enterprise-synth-token-input').fill(issuedJws)
      await page.getByTestId('enterprise-redeem-confirm-checkbox').check()
      await page.getByTestId('enterprise-redeem-btn').click()
      await page.getByTestId('enterprise-receipt-banner').waitFor({ state: 'visible', timeout: 10000 })
      const text = await page.getByTestId('enterprise-receipt-banner').innerText()
      assert.ok(text.includes('synthetic_authorization_validation'), text)
      assert.ok(text.includes('executionOccurred: false'), text)
      assert.ok(text.includes('executorInvocations: 0'), text)

      // Revoked grant MUST fail closed in drawer UI (expected HTTP 409 Conflict)
      expectRevokedConflict409 = true
      await page.getByTestId('enterprise-synth-token-input').fill(revokedJws)
      await page.getByTestId('enterprise-redeem-confirm-checkbox').check()
      await page.getByTestId('enterprise-redeem-btn').click()
      await page.getByTestId('enterprise-error-banner').waitFor({ state: 'visible', timeout: 10000 })
      expectRevokedConflict409 = false
      return text
    })

    // Step 7: Zero-leak persistence audit + negative control (JWS, tokens, RUN_SENTINEL)
    await runStep('zero_leak_persistence_audit', async () => {
      const secrets = [issuedJws, revokedJws, sessions.submit.token, RUN_SENTINEL]
      const hits = await page.evaluate(async list => {
        const check = s => list.filter(item => s.includes(item))
        const ls = JSON.stringify(Object.entries(localStorage))
        const ss = JSON.stringify(Object.entries(sessionStorage))
        let cl = ''
        if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
          cl = JSON.stringify(await chrome.storage.local.get(null))
        }
        return {
          lsHits: check(ls),
          ssHits: check(ss),
          clHits: check(cl),
          negControlOk: check(`${ls} ${list[0]}`).length > 0,
        }
      }, secrets)
      assert.deepEqual(hits.lsHits, [])
      assert.deepEqual(hits.ssHits, [])
      assert.deepEqual(hits.clHits, [])
      assert.equal(hits.negControlOk, true)
    })

    // Step 8: Escape close, 20-cycle open/close, 4 viewports + reduced motion + cross-tab gate disable
    await runStep('escape_20_cycles_viewports_and_crosstab_disable', async () => {
      await page.keyboard.press('Escape')
      await page.getByTestId('enterprise-approval-drawer').waitFor({ state: 'hidden', timeout: 5000 })

      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E企业审批纯链' }).first()
      for (let i = 0; i < 20; i += 1) {
        await pureCard.getByTestId('design-card-release-history-btn').click()
        await page.getByTestId('release-open-enterprise-approval-btn').click()
        await page.getByTestId('enterprise-approval-drawer').waitFor({ state: 'visible', timeout: 5000 })
        await page.keyboard.press('Escape')
        await page.getByTestId('enterprise-approval-drawer').waitFor({ state: 'hidden', timeout: 5000 })
      }

      // 4 required viewports & no horizontal overflow
      await pureCard.getByTestId('design-card-release-history-btn').click()
      await page.getByTestId('release-open-enterprise-approval-btn').click()
      await page.getByTestId('enterprise-approval-drawer').waitFor({ state: 'visible', timeout: 5000 })
      for (const vp of [
        { width: 1440, height: 900 },
        { width: 1280, height: 720 },
        { width: 1024, height: 768 },
        { width: 768, height: 900 },
      ]) {
        await page.setViewportSize(vp)
        await page.waitForTimeout(80)
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
        assert.ok(overflow <= 2, `Horizontal overflow ${overflow}px at ${vp.width}x${vp.height}`)
      }
      await page.emulateMedia({ reducedMotion: 'reduce' })

      // Cross-tab no-reload gate disable closes drawer immediately
      const tab2 = await context.newPage()
      await tab2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await tab2.evaluate(() => {
        localStorage.setItem('patmail.knowledgeOcean.enterpriseApproval.disabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.syntheticAuth.disabled', '1')
      })
      await tab2.close()
      await page.getByTestId('enterprise-approval-drawer').waitFor({ state: 'hidden', timeout: 8000 })
      controlOpsActive = false
    })

    assert.equal(easyBusinessRequestsDuringControlOps.length, 0, `Unexpected EASY requests: ${easyBusinessRequestsDuringControlOps.join(', ')}`)
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`)
    assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`)

    const evidence = {
      phase: '15.0',
      commitSha: getGitSha(),
      buildTarget: BUILD_TARGET,
      minimumChromeVersion,
      browserVersion,
      backend: seed.backend,
      generatedAt: new Date().toISOString(),
      status: 'pass',
      submissionId: subId,
      revokedGrantId,
      steps: stepLedger,
      boundaryStats,
      receiptBannerSummary: receiptText.replaceAll(/\s+/g, ' ').trim(),
      easyBusinessRequestsDuringControlOps: easyBusinessRequestsDuringControlOps.length,
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      screenshots: [
        `docs/knowledge-ocean/acceptance/screenshots-phase15-0/01-pending-list-${BUILD_TARGET}.png`,
        `docs/knowledge-ocean/acceptance/screenshots-phase15-0/02-approval-detail-${BUILD_TARGET}.png`,
        `docs/knowledge-ocean/acceptance/screenshots-phase15-0/03-approved-unauthorized-${BUILD_TARGET}.png`,
        `docs/knowledge-ocean/acceptance/screenshots-phase15-0/04-synthetic-auth-revoked-${BUILD_TARGET}.png`,
      ],
    }
    if (WRITE_ACCEPTANCE) {
      writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
    }
    console.log(JSON.stringify(evidence, null, 2))
  } finally {
    if (dispose) await dispose().catch(() => {})
    proc.kill('SIGTERM')
    if (!DB_URL_OVERRIDE && existsSync(tmpSqlitePath)) {
      try {
        unlinkSync(tmpSqlitePath)
      } catch {
        // ignore Windows temp file lock
      }
    }
  }
}

run().catch(err => {
  console.error(err)
  process.exit(1)
})
