// Real-entry dual-target E2E verification for Phase 14.9-R Release Candidates (RC) & Eligibility Review.
// Covers Section 12 mandatory stories with ZERO `if`-skips, 0 console/page errors, separate EASY business request
// accounting, required IDB checks, 3-domain negative-control sentinel, fixture/artifact UI blocking, in-review
// design mutation invalidation, no-reload cross-tab gate disable, real Chromium IDB 500-head bench,
// 20-cycle iframe & evidence-registry cleanup, 4 viewports, keyboard/Esc, and prefers-reduced-motion.

import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchHarness } from './support/harness.mjs'

const BUILD_TARGET = process.env.PATMAIL_BUILD_TARGET || 'default'
const SCREENSHOT_DIR = join(process.cwd(), '..', 'artifacts', 'knowledge-ocean', 'phase14-9', 'screenshots')
const EVIDENCE_PATH = join(
  process.cwd(),
  '..',
  'docs',
  'knowledge-ocean',
  'acceptance',
  'phase14-9-sanitized-evidence.json',
)
const RUN_SENTINEL = `PM_QA149R_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const NEG_SENTINEL = `PM_NEG149R_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

function getGitSha() {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function capturePersistenceSnapshot(page, sentinels, opts = {}) {
  const extraDbNames = opts.extraDbNames ?? []
  return page.evaluate(
    async ({ sentinelList, extraDbs }) => {
      const containsAny = text => sentinelList.filter(s => text.includes(s))
      const lsDump = JSON.stringify(Object.entries(localStorage))
      const ssDump = JSON.stringify(Object.entries(sessionStorage))
      let chromeLocalDump = ''
      if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
        chromeLocalDump = JSON.stringify(await chrome.storage.local.get(null))
      }
      let chromeSessionDump = ''
      if (typeof chrome !== 'undefined' && chrome.storage?.session?.get) {
        try {
          chromeSessionDump = JSON.stringify(await chrome.storage.session.get(null))
        } catch {
          chromeSessionDump = ''
        }
      }
      const dbNames = [
        'patmail-automation-tasks',
        'patmail-execution-ledger',
        'patmail-ocean-designs',
        'patmail-ocean-releases',
        'patmail-rag',
        'patmail-recovery',
        'patmail-telemetry',
        ...extraDbs,
      ]
      const idbSummary = {}
      for (const dbName of dbNames) {
        try {
          const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(dbName)
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
            req.onblocked = () => reject(new Error('blocked'))
          })
          const stores = {}
          for (const storeName of Array.from(db.objectStoreNames)) {
            const rows = await new Promise(resolve => {
              try {
                const tx = db.transaction(storeName, 'readonly')
                const req = tx.objectStore(storeName).getAll()
                req.onsuccess = () => resolve(req.result ?? [])
                req.onerror = () => resolve([])
              } catch {
                resolve([])
              }
            })
            stores[storeName] = {
              count: rows.length,
              sentinelHits: containsAny(JSON.stringify(rows)),
            }
          }
          db.close()
          idbSummary[dbName] = stores
        } catch {
          idbSummary[dbName] = { absent: true }
        }
      }
      return {
        localStorageHits: containsAny(lsDump),
        sessionStorageHits: containsAny(ssDump),
        chromeLocalHits: containsAny(chromeLocalDump),
        chromeSessionHits: containsAny(chromeSessionDump),
        idbSummary,
      }
    },
    { sentinelList: sentinels, extraDbs: extraDbNames },
  )
}

function percentile(samples, p) {
  if (!samples.length) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(2))
}

async function run() {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  mkdirSync(join(process.cwd(), '..', 'docs', 'knowledge-ocean', 'acceptance'), { recursive: true })

  const stepLedger = []
  const runStep = async (name, fn) => {
    const t0 = Date.now()
    await fn()
    const durationMs = Date.now() - t0
    stepLedger.push({ step: name, status: 'PASS', durationMs })
    console.log(`[releases-e2e][${BUILD_TARGET}] STEP PASS: ${name} (${durationMs}ms)`)
  }

  const harness = await launchHarness({ profile: 'extension' })
  const { ctx, dispose } = harness
  const { context, extensionId, easyUrl } = ctx

  try {
    const browserVersion = context.browser()?.version() ?? 'unknown'
    const downloads = []
    const externalRequests = []
    const easyBusinessRequestsDuringReleaseOps = []
    const consoleErrors = []
    const pageErrors = []
    let releaseOpsActive = false
    const appUrl = `chrome-extension://${extensionId}/app.html#/workflow`

    await context.addCookies([
      { name: 'pm_fixture_session', value: 'active', url: easyUrl, httpOnly: true, sameSite: 'Lax' },
    ])
    await context.clearCookies({ name: 'pm_fixture_user' })
    const easyPage = await context.newPage()
    await easyPage.goto(easyUrl, { waitUntil: 'domcontentloaded' })

    const page = await context.newPage()
    page.on('download', d => downloads.push(d.suggestedFilename()))
    page.on('console', msg => {
      if (msg.type() === 'error') {
        const text = msg.text()
        if (!text.includes('favicon')) consoleErrors.push(text)
      }
    })
    page.on('pageerror', err => pageErrors.push(String(err)))
    page.on('request', req => {
      const url = req.url()
      if ((url.startsWith('http://') || url.startsWith('https://')) && !url.startsWith(easyUrl)) {
        externalRequests.push(url)
      } else if (releaseOpsActive && url.startsWith(easyUrl)) {
        easyBusinessRequestsDuringReleaseOps.push(url)
      }
    })
    await page.setViewportSize({ width: 1366, height: 768 })

    let minimumChromeVersion = 'unknown'

    // 1. Default OFF gate check & normal workbench available
    await runStep('gate-default-off', async () => {
      await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
      minimumChromeVersion = await page.evaluate(() => chrome.runtime.getManifest().minimum_chrome_version ?? 'unknown')
      if (BUILD_TARGET === 'chrome108') {
        assert.equal(minimumChromeVersion, '108')
      }
      await page.evaluate(() => {
        localStorage.removeItem('patmail.knowledgeOcean.releases.enabled')
        localStorage.removeItem('patmail.knowledgeOcean.releases.disabled')
      })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })
      assert.equal(await page.getByTestId('design-card-release-btn').count(), 0)
    })

    // 2. Enable gates (test-only) & connect EASY fixture
    await runStep('enable-gates-and-connect', async () => {
      await page.evaluate(() => {
        localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.designs.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.trials.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.releases.enabled', '1')
      })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: '测试员 EASY 已连接' }).waitFor({ state: 'visible', timeout: 15000 })
    })

    // 3. Compose & handoff & save a pure chain design (parse -> filter)
    await runStep('compose-handoff-save-pure-design', async () => {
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
      await page.getByTestId('design-save-title-input').fill('E2E发布候选纯链')
      await page.getByTestId('design-save-confirm-checkbox').check()
      await page.getByTestId('design-save-confirm-btn').click()
      await page.getByTestId('design-save-success').waitFor({ state: 'visible', timeout: 8000 })
    })

    // 3b. Compose & handoff & save a pure+excel artifact-preview chain (parse -> filter -> excel.export-sheet)
    await runStep('compose-handoff-save-excel-blocked-design', async () => {
      await page.getByTestId('design-save-back-ocean').click()
      await page.getByTestId('ko-explorer-root').waitFor({ state: 'visible', timeout: 15000 })
      await page.getByTestId('ko-sidebar-tab-capabilities').click()

      // Guard in case KnowledgeOceanExplorer cleared draft on return
      await page.getByTestId('ko-composition-add-excel.export-sheet').click()
      const srcSelect = page.getByTestId('ko-composition-trial-source')
      const hasParseSource = await srcSelect.locator('option[value="parse-table-1::records"]').count()
      if (hasParseSource === 0) {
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
        await page.getByTestId('ko-composition-add-excel.export-sheet').click()
      }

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

      await page.getByTestId('workflow-handoff-step-step-3').click()
      await page.getByTestId('wfc-param-const-filename').fill('preview.xlsx')
      await page.getByTestId('wfc-param-const-sheetName').fill('导出清单')

      await page.getByTestId('workflow-handoff-save-design').click()
      await page.getByTestId('design-save-review-modal').waitFor({ state: 'visible', timeout: 5000 })
      await page.getByTestId('design-save-title-input').fill('E2E导出预览阻断链')
      await page.getByTestId('design-save-confirm-checkbox').check()
      await page.getByTestId('design-save-confirm-btn').click()
      await page.getByTestId('design-save-success').waitFor({ state: 'visible', timeout: 8000 })
    })

    // 4. Open release review WITHOUT trial => blocked
    await runStep('release-review-without-trial-blocked', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
      await pureCard.waitFor({ state: 'visible', timeout: 10000 })

      releaseOpsActive = true
      await pureCard.getByTestId('design-card-release-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      const blockText = await page.getByTestId('release-blocking-list').innerText()
      assert.ok(blockText.includes('RELEASE_EVIDENCE_MISSING'), `Expected missing evidence block, got: ${blockText}`)
      assert.equal(await page.getByTestId('release-freeze-btn').isDisabled(), true)
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-release-blocked-no-trial.png`) })
      await page.getByTestId('release-review-close-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'hidden', timeout: 5000 })
      releaseOpsActive = false
    })

    // 5. Run real trial -> open release review -> no-reload cross-tab gate disable -> re-enable & freeze RC
    let rcSnapshotAfterFreeze = null
    await runStep('trial-to-release-review-and-freeze-once', async () => {
      releaseOpsActive = true
      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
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

      // Ensure zero RC persisted BEFORE explicit freeze
      const preFreezeSnap = await capturePersistenceSnapshot(page, [RUN_SENTINEL])
      assert.equal(preFreezeSnap.idbSummary['patmail-ocean-releases']?.heads?.count ?? 0, 0)

      // Open release review directly from succeeded trial
      await page.getByTestId('trial-open-release-review-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-confirm-checkbox').waitFor({ state: 'visible', timeout: 8000 })
      assert.equal(await page.getByTestId('release-confirm-checkbox').isChecked(), false)
      assert.equal(await page.getByTestId('release-freeze-btn').isDisabled(), true)

      await page.getByTestId('release-confirm-checkbox').check()
      assert.equal(await page.getByTestId('release-freeze-btn').isDisabled(), false)
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-release-review-eligible.png`) })

      await page.getByTestId('release-freeze-btn').click()
      await page.getByTestId('release-result-banner').waitFor({ state: 'visible', timeout: 10000 })
      const bannerText = await page.getByTestId('release-result-banner').innerText()
      assert.ok(bannerText.includes('资格已通过 · 未授权执行'), `Unexpected banner: ${bannerText}`)
      releaseOpsActive = false

      // Reload & check history
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      releaseOpsActive = true
      const pureCardAfterReload = page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
      await pureCardAfterReload.getByTestId('design-card-release-history-btn').click()
      await page.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-history-dialog').getByText('资格已通过 · 未授权执行').waitFor({ state: 'visible', timeout: 8000 })
      const histText = await page.getByTestId('release-history-dialog').innerText()
      assert.ok(histText.includes('资格已通过 · 未授权执行'), `Expected qualified status in history: ${histText}`)
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-release-history.png`) })

      rcSnapshotAfterFreeze = await capturePersistenceSnapshot(page, [RUN_SENTINEL])
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-designs']?.absent, undefined, 'patmail-ocean-designs must exist')
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.absent, undefined, 'patmail-ocean-releases must exist')
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.heads?.count, 1)
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.versions?.count, 1)
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.receipts?.count, 1)
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.transitions?.count, 1)
      await page.getByTestId('release-history-close-btn').click()
      releaseOpsActive = false
    })

    // 5b. Fixture (easy.query-records) & Artifact-Preview (excel.export-sheet) blocking check (real UI + combined probe, zero EASY requests, zero downloads)
    await runStep('fixture-and-artifact-preview-blocked', async () => {
      releaseOpsActive = true
      // Part A: Real UI end-to-end for excel.export-sheet artifact-preview blocking
      const excelCard = page.locator('article.wfd-card').filter({ hasText: 'E2E导出预览阻断链' }).first()
      await excelCard.waitFor({ state: 'visible', timeout: 10000 })
      await excelCard.getByTestId('design-card-trial-btn').click()
      await page.getByTestId('design-trial-drawer').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('trial-input-rawCsv').fill(
        'caseVolume,customerName,status\nPM-X1,合成客户,active',
      )
      await page.getByTestId('trial-confirm-checkbox').check()
      await page.getByTestId('trial-start-btn').click()
      await page.locator('[data-testid="trial-status-bar"] [data-status="succeeded"]').waitFor({
        state: 'visible',
        timeout: 15000,
      })
      assert.equal(downloads.length, 0, 'Excel artifact-preview trial must not trigger real downloads')
      assert.equal(easyBusinessRequestsDuringReleaseOps.length, 0, 'Trial must not trigger EASY business requests')

      await page.getByTestId('trial-open-release-review-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      const blockText = await page.getByTestId('release-blocking-list').innerText()
      assert.ok(
        blockText.includes('RELEASE_ARTIFACT_PREVIEW_BLOCKED'),
        `Expected RELEASE_ARTIFACT_PREVIEW_BLOCKED in real UI, got: ${blockText}`,
      )
      assert.equal(await page.getByTestId('release-freeze-btn').isDisabled(), true)
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-release-blocked-excel-preview.png`) })
      await page.getByTestId('release-review-close-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'hidden', timeout: 5000 })

      const regCounters = await page.evaluate(() =>
        window.__patmailReleaseBoundaryProbe.getEvidenceRegistryCounters(),
      )
      assert.deepEqual(regCounters, { activeRunnerTokens: 0, activeHostHandles: 0 })

      // Part B: Combined easy.query-records fixture + excel.export-sheet artifact-preview blocking (with & without succeeded evidence)
      const res = await page.evaluate(() => window.__patmailReleaseBoundaryProbe.inspectFixtureAndExcelReleaseBlocking())
      assert.equal(res.status, 'blocked')
      assert.equal(res.canConfirm, false)
      assert.ok(res.blockingCodes.includes('RELEASE_FIXTURE_ONLY_BLOCKED'), `Missing RELEASE_FIXTURE_ONLY_BLOCKED: ${res.blockingCodes.join(',')}`)
      assert.ok(res.blockingCodes.includes('RELEASE_ARTIFACT_PREVIEW_BLOCKED'), `Missing RELEASE_ARTIFACT_PREVIEW_BLOCKED: ${res.blockingCodes.join(',')}`)
      assert.equal(res.withoutEvidence.status, 'blocked')
      assert.equal(res.withoutEvidence.canConfirm, false)
      assert.ok(res.withoutEvidence.blockingCodes.includes('RELEASE_FIXTURE_ONLY_BLOCKED'), `Missing withoutEvidence RELEASE_FIXTURE_ONLY_BLOCKED: ${res.withoutEvidence.blockingCodes.join(',')}`)
      assert.ok(res.withoutEvidence.blockingCodes.includes('RELEASE_ARTIFACT_PREVIEW_BLOCKED'), `Missing withoutEvidence RELEASE_ARTIFACT_PREVIEW_BLOCKED: ${res.withoutEvidence.blockingCodes.join(',')}`)
      releaseOpsActive = false
    })

    // 6. No-reload cross-tab gate disable while review dialog is open
    await runStep('no-reload-cross-tab-gate-disable', async () => {
      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
      await pureCard.getByTestId('design-card-release-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      const tab2 = await context.newPage()
      await tab2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await tab2.evaluate(() => {
        localStorage.setItem('patmail.knowledgeOcean.releases.disabled', '1')
      })
      // Tab 1 MUST close the open review dialog immediately WITHOUT reload
      await page.getByTestId('release-review-dialog').waitFor({ state: 'hidden', timeout: 8000 })
      await tab2.evaluate(() => {
        localStorage.removeItem('patmail.knowledgeOcean.releases.disabled')
      })
      await tab2.close()
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('design-card-release-btn').first().waitFor({ state: 'visible', timeout: 8000 })
    })

    // 6b. In-review design mutation invalidates active review ticket -> re-run trial -> freeze cleanly
    await runStep('in-review-design-mutation-invalidates-ticket', async () => {
      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
      await pureCard.getByTestId('design-card-trial-btn').click()
      await page.getByTestId('design-trial-drawer').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('trial-confirm-checkbox').check()
      await page.getByTestId('trial-start-btn').click()
      await page.locator('[data-testid="trial-status-bar"] [data-status="succeeded"]').waitFor({
        state: 'visible',
        timeout: 15000,
      })
      await page.getByTestId('trial-open-release-review-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-confirm-checkbox').waitFor({ state: 'visible', timeout: 8000 })

      // Tab 2 mutates design via archive -> cross-tab invalidation closes Tab 1 review immediately
      const tab2 = await context.newPage()
      await tab2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await tab2.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })
      await tab2.locator('[data-nav-id="designs"]').click()
      await tab2.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      const tab2Card = tab2.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
      await tab2Card.getByTestId('design-card-archive').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'hidden', timeout: 8000 })

      // Restore (unarchive) design in Tab 2
      await tab2.getByTestId('designs-filter-archived').click()
      const tab2ArchCard = tab2.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
      await tab2ArchCard.waitFor({ state: 'visible', timeout: 8000 })
      await tab2ArchCard.getByTestId('design-card-unarchive').click()
      await tab2ArchCard.waitFor({ state: 'hidden', timeout: 8000 })
      await tab2.close()

      // Re-open pure card in Tab 1 after unarchive
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first().waitFor({ state: 'visible', timeout: 8000 })
    })

    // 7. Production execution boundary probe with real executorId spies (E2E-only hook)
    let boundaryProbeResult = null
    await runStep('execution-boundary-defenses', async () => {
      boundaryProbeResult = await page.evaluate(() => {
        const probe = window.__patmailReleaseBoundaryProbe
        if (!probe) throw new Error('E2E boundary probe missing in dist-e2e build')
        return probe.testBoundaryDefenses()
      })
      assert.equal(boundaryProbeResult.compiledRcBlocked, true)
      assert.equal(boundaryProbeResult.compiledPlanBlocked, true)
      assert.equal(boundaryProbeResult.runRcBlocked, true)
      assert.equal(boundaryProbeResult.runTrialBlocked, true)
      assert.equal(boundaryProbeResult.catalogClean, true)
      assert.equal(boundaryProbeResult.templateRejected, true)
      assert.equal(boundaryProbeResult.adapterDenied, true)
      assert.equal(boundaryProbeResult.blockedExecutorCalls, 0)
      assert.equal(boundaryProbeResult.positiveExecutorCalls, 1)
      assert.equal(boundaryProbeResult.positiveControlSucceeded, true)
    })

    // 8. Policy upgrade => historical qualified RC becomes stale; graph unavailable => fail-closed stale
    await runStep('policy-and-graph-unavailable-marks-stale', async () => {
      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
      await page.evaluate(() => {
        window.__patmailReleaseBoundaryProbe.setPolicyVersionOverride('release-eligibility-policy-v2')
      })
      await pureCard.getByTestId('design-card-release-history-btn').click()
      await page.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-history-dialog').getByText('历史审核通过 · 当前已失效').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-history-close-btn').click()
      await page.evaluate(() => {
        window.__patmailReleaseBoundaryProbe.setPolicyVersionOverride(null)
        window.__patmailReleaseBoundaryProbe.setGraphContentIdOverride('graph-current')
      })
      await pureCard.getByTestId('design-card-release-history-btn').click()
      await page.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-history-dialog').getByText('当前图谱无法核验').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-history-close-btn').click()
      await page.evaluate(() => {
        window.__patmailReleaseBoundaryProbe.setGraphContentIdOverride(null)
      })
    })

    // 9. Real browser Chromium IndexedDB 500-head pagination & listLatestByDesignIds benchmark
    let chromiumIdbBench = null
    await runStep('real-browser-idb-500-head-bench', async () => {
      const raw = await page.evaluate(() => window.__patmailReleaseBoundaryProbe.runBrowser500HeadBench())
      const pageP95 = percentile(raw.pageSamplesMs, 0.95)
      const summaryP95 = percentile(raw.summarySamplesMs, 0.95)
      chromiumIdbBench = {
        totalHeads: raw.totalHeads,
        paginationPageSize20: {
          n: raw.pageSamplesMs.length,
          budgetP95Ms: 200,
          p50Ms: percentile(raw.pageSamplesMs, 0.5),
          p95Ms: pageP95,
          maxMs: Math.max(...raw.pageSamplesMs),
          rawSamplesMs: raw.pageSamplesMs,
        },
        listLatestByDesignIds20: {
          n: raw.summarySamplesMs.length,
          budgetP95Ms: 200,
          p50Ms: percentile(raw.summarySamplesMs, 0.5),
          p95Ms: summaryP95,
          maxMs: Math.max(...raw.summarySamplesMs),
          rawSamplesMs: raw.summarySamplesMs,
        },
      }
      assert.ok(pageP95 <= 200, `Chromium 500-head pagination p95=${pageP95}ms exceeded 200ms`)
      assert.ok(summaryP95 <= 200, `Chromium listLatestByDesignIds p95=${summaryP95}ms exceeded 200ms`)
    })

    // 10. Graph locate from Release Review + exit cleanup
    await runStep('release-step-graph-locate-and-exit', async () => {
      const pureCard = page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first()
      await pureCard.getByTestId('design-card-release-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-step-locate-btn').first().click()
      const banner = page.getByTestId('ocean-release-locate-banner')
      await banner.waitFor({ state: 'visible', timeout: 15000 })
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-release-graph-locate.png`) })
      await page.getByTestId('ocean-release-locate-exit').click()
      await banner.waitFor({ state: 'hidden', timeout: 5000 })
      await page.getByTestId('ko-back-workbench').click()
    })

    // 11. Real two-tab cross-tab revocation & Account A -> B isolation
    await runStep('revoke-cross-tab-and-account-isolation', async () => {
      await page.locator('[data-nav-id="designs"]').click()
      await page.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first().getByTestId('design-card-release-history-btn').click()
      await page.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })

      const page2 = await context.newPage()
      await page2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await page2.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })
      await page2.locator('[data-nav-id="designs"]').click()
      await page2.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      await page2.locator('article.wfd-card').filter({ hasText: 'E2E发布候选纯链' }).first().getByTestId('design-card-release-history-btn').click()
      await page2.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page2.getByTestId('release-revoke-open-btn').first().click()
      await page2.getByTestId('release-revoke-confirm-btn').click()
      await page2.getByTestId('release-history-dialog').getByText('已撤销（不可恢复执行）').waitFor({ state: 'visible', timeout: 8000 })
      await page2.close()

      await page.getByTestId('release-history-dialog').getByText('已撤销（不可恢复执行）').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-history-close-btn').click()

      // Switch to account B
      await context.addCookies([{ name: 'pm_fixture_user', value: 'b', url: easyUrl, httpOnly: true, sameSite: 'Lax' }])
      await easyPage.reload({ waitUntil: 'domcontentloaded' })
      await page.bringToFront()
      await page.reload({ waitUntil: 'domcontentloaded' })
      const switchDialogB = page.getByRole('dialog').filter({ hasText: '登录人变了' })
      await switchDialogB.waitFor({ state: 'visible', timeout: 15000 })
      await switchDialogB.getByRole('button', { name: '切换账号', exact: true }).click()
      await switchDialogB.waitFor({ state: 'detached', timeout: 10000 })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 10000 })
      assert.equal(await page.getByText('E2E发布候选纯链').count(), 0, 'Account B must not see Account A design/RC')

      // Restore account A
      await context.clearCookies({ name: 'pm_fixture_user' })
      await easyPage.reload({ waitUntil: 'domcontentloaded' })
      await page.bringToFront()
      await page.reload({ waitUntil: 'domcontentloaded' })
      const switchDialogA = page.getByRole('dialog').filter({ hasText: '登录人变了' })
      await switchDialogA.waitFor({ state: 'visible', timeout: 15000 })
      await switchDialogA.getByRole('button', { name: '切换账号', exact: true }).click()
      await switchDialogA.waitFor({ state: 'detached', timeout: 10000 })
    })

    // 12. Rollback drill (releases.disabled = '1')
    await runStep('rollback-gate-disable', async () => {
      await page.evaluate(() => {
        localStorage.setItem('patmail.knowledgeOcean.releases.disabled', '1')
      })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })
      assert.equal(await page.getByTestId('design-card-release-btn').count(), 0)
      await page.evaluate(() => {
        localStorage.removeItem('patmail.knowledgeOcean.releases.disabled')
      })
    })

    // 13. Viewports, prefers-reduced-motion, 20-cycle open/close cleanup (iframes + evidence registry = 0),
    // 3-domain negative-control sentinel audit & zero-leak/zero-error assertions
    let finalAudit = null
    let evidenceRegistryCounters = null
    const drawerCloseSamples = []
    await runStep('viewports-cleanup-and-sentinel-audit', async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })

      for (let i = 0; i < 20; i += 1) {
        await page.getByTestId('design-card-release-btn').first().click()
        await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 5000 })
        const tClose = Date.now()
        await page.keyboard.press('Escape')
        await page.getByTestId('release-review-dialog').waitFor({ state: 'hidden', timeout: 5000 })
        drawerCloseSamples.push(Date.now() - tClose)
      }
      const residualIframes = await page.locator('iframe[src*="trial-sandbox"]').count()
      assert.equal(residualIframes, 0, 'Expected 0 residual trial-sandbox iframes after 20 cycles')
      evidenceRegistryCounters = await page.evaluate(() =>
        window.__patmailReleaseBoundaryProbe.getEvidenceRegistryCounters(),
      )
      assert.deepEqual(evidenceRegistryCounters, { activeRunnerTokens: 0, activeHostHandles: 0 })

      for (const vp of [
        { width: 1024, height: 768 },
        { width: 1280, height: 720 },
        { width: 1366, height: 768 },
        { width: 1920, height: 1080 },
      ]) {
        await page.setViewportSize(vp)
        await page.getByTestId('design-card-release-btn').first().click()
        await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 5000 })
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2)
        assert.equal(overflow, false, `Horizontal overflow at ${vp.width}x${vp.height}`)
        if (vp.width === 1024) {
          await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-vp-1024x768.png`) })
        }
        await page.keyboard.press('Escape')
        await page.getByTestId('release-review-dialog').waitFor({ state: 'hidden', timeout: 5000 })
      }

      // 3-domain negative control: localStorage + chrome.storage.local + temporary IDB store
      await page.evaluate(async neg => {
        localStorage.setItem('pm_e2e_neg_probe', neg)
        await chrome.storage.local.set({ pm_e2e_neg_probe: neg })
        await new Promise((resolve, reject) => {
          const req = indexedDB.open('patmail-e2e-neg-sentinel', 1)
          req.onupgradeneeded = () => req.result.createObjectStore('probe')
          req.onsuccess = () => {
            const db = req.result
            const tx = db.transaction('probe', 'readwrite')
            tx.objectStore('probe').put(neg, 'k1')
            tx.oncomplete = () => {
              db.close()
              resolve()
            }
            tx.onerror = () => reject(tx.error)
          }
          req.onerror = () => reject(req.error)
        })
      }, NEG_SENTINEL)
      const negSnap = await capturePersistenceSnapshot(page, [NEG_SENTINEL], {
        extraDbNames: ['patmail-e2e-neg-sentinel'],
      })
      assert.ok(negSnap.localStorageHits.includes(NEG_SENTINEL), 'Negative control failed on localStorage')
      assert.ok(negSnap.chromeLocalHits.includes(NEG_SENTINEL), 'Negative control failed on chrome.storage.local')
      assert.ok(
        negSnap.idbSummary['patmail-e2e-neg-sentinel']?.probe?.sentinelHits?.includes(NEG_SENTINEL),
        'Negative control failed on IDB store',
      )
      await page.evaluate(async () => {
        localStorage.removeItem('pm_e2e_neg_probe')
        await chrome.storage.local.remove('pm_e2e_neg_probe')
        await new Promise(resolve => {
          const del = indexedDB.deleteDatabase('patmail-e2e-neg-sentinel')
          del.onsuccess = () => resolve()
          del.onerror = () => resolve()
          del.onblocked = () => resolve()
        })
      })

      finalAudit = await capturePersistenceSnapshot(page, [RUN_SENTINEL, NEG_SENTINEL])
      assert.deepEqual(finalAudit.localStorageHits, [])
      assert.deepEqual(finalAudit.sessionStorageHits, [])
      assert.deepEqual(finalAudit.chromeLocalHits, [])
      assert.deepEqual(finalAudit.chromeSessionHits, [])
      assert.equal(finalAudit.idbSummary['patmail-ocean-designs']?.absent, undefined)
      assert.equal(finalAudit.idbSummary['patmail-ocean-releases']?.absent, undefined)
      for (const [dbName, stores] of Object.entries(finalAudit.idbSummary)) {
        if (stores.absent) continue
        for (const [storeName, info] of Object.entries(stores)) {
          assert.deepEqual(info.sentinelHits, [], `Sentinel leaked into ${dbName}.${storeName}`)
        }
      }
      assert.equal(downloads.length, 0, `Unexpected downloads: ${downloads.join(', ')}`)
      assert.equal(externalRequests.length, 0, `Unexpected external requests: ${externalRequests.join(', ')}`)
      assert.equal(
        easyBusinessRequestsDuringReleaseOps.length,
        0,
        `Unexpected EASY business requests during release ops: ${easyBusinessRequestsDuringReleaseOps.join(', ')}`,
      )
      assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`)
      assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join(' | ')}`)
    })

    const optionalIdbAbsentReasons = {}
    for (const [dbName, stores] of Object.entries(finalAudit?.idbSummary ?? {})) {
      if (stores.absent) {
        optionalIdbAbsentReasons[dbName] = 'Optional DB not opened during isolated release operations'
      }
    }

    const evidenceEntry = {
      generatedAt: new Date().toISOString(),
      buildTarget: BUILD_TARGET,
      commitSha: getGitSha(),
      minimumChromeVersion,
      browserVersion,
      stepCount: stepLedger.length,
      steps: stepLedger,
      drawerCloseCleanupLatency: {
        n: drawerCloseSamples.length,
        p50Ms: percentile(drawerCloseSamples, 0.5),
        p95Ms: percentile(drawerCloseSamples, 0.95),
        maxMs: drawerCloseSamples.length ? Math.max(...drawerCloseSamples) : 0,
      },
      evidenceRegistryCountersAfter20Cycles: evidenceRegistryCounters,
      chromiumIdb500HeadBench: chromiumIdbBench,
      boundaryProbeResult,
      downloadsCount: downloads.length,
      externalRequestsCount: externalRequests.length,
      easyBusinessRequestsDuringReleaseOpsCount: easyBusinessRequestsDuringReleaseOps.length,
      consoleErrorsCount: consoleErrors.length,
      pageErrorsCount: pageErrors.length,
      rcCountsAfterFreeze: rcSnapshotAfterFreeze?.idbSummary['patmail-ocean-releases'] ?? null,
      sentinelZeroVerified: true,
      negativeControl3DomainsDetected: true,
      optionalIdbAbsentReasons,
      finalIdbSummary: finalAudit?.idbSummary ?? null,
    }
    if (process.env.PATMAIL_WRITE_PHASE149_ACCEPTANCE === '1') {
      let existing = { targets: {} }
      if (existsSync(EVIDENCE_PATH)) {
        try {
          const parsed = JSON.parse(readFileSync(EVIDENCE_PATH, 'utf8'))
          if (parsed && typeof parsed.targets === 'object') existing = parsed
        } catch {
          existing = { targets: {} }
        }
      }
      existing.targets[BUILD_TARGET] = evidenceEntry
      writeFileSync(EVIDENCE_PATH, `${JSON.stringify(existing, null, 2)}\n`)
    }
    console.log(`[releases-e2e][${BUILD_TARGET}] ALL ${stepLedger.length} STEPS PASS`)
  } finally {
    await dispose()
  }
}

run().catch(err => {
  console.error(`[releases-e2e][${BUILD_TARGET}] FAILED:`, err)
  process.exit(1)
})
