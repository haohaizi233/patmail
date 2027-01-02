// Real-entry dual-target E2E verification for Phase 14.9 Release Candidates (RC) & Eligibility Review.
// Covers Section 12 mandatory stories with ZERO `if`-skips, full storage/sentinel/negative-control audit,
// 4 viewports (1024x768, 1280x720, 1366x768, 1920x1080), keyboard/Esc, prefers-reduced-motion, and 20x drawer cleanup.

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
const RUN_SENTINEL = `PM_QA149_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const NEG_SENTINEL = `PM_NEG149_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

function getGitSha() {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function capturePersistenceSnapshot(page, sentinels) {
  return page.evaluate(async sentinelList => {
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
  }, sentinels)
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
    const appUrl = `chrome-extension://${extensionId}/app.html#/workflow`

    await context.addCookies([
      { name: 'pm_fixture_session', value: 'active', url: easyUrl, httpOnly: true, sameSite: 'Lax' },
    ])
    await context.clearCookies({ name: 'pm_fixture_user' })
    const easyPage = await context.newPage()
    await easyPage.goto(easyUrl, { waitUntil: 'domcontentloaded' })

    const page = await context.newPage()
    page.on('download', d => downloads.push(d.suggestedFilename()))
    page.on('request', req => {
      const url = req.url()
      if ((url.startsWith('http://') || url.startsWith('https://')) && !url.startsWith(easyUrl)) {
        externalRequests.push(url)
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

    // 4. Open release review WITHOUT trial => blocked
    await runStep('release-review-without-trial-blocked', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      await page.getByText('E2E发布候选纯链').waitFor({ state: 'visible', timeout: 10000 })

      await page.getByTestId('design-card-release-btn').first().click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      const blockText = await page.getByTestId('release-blocking-list').innerText()
      assert.ok(blockText.includes('RELEASE_EVIDENCE_MISSING'), `Expected missing evidence block, got: ${blockText}`)
      assert.equal(await page.getByTestId('release-freeze-btn').isDisabled(), true)
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-release-blocked-no-trial.png`) })
      await page.getByTestId('release-review-close-btn').click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'hidden', timeout: 5000 })
    })

    // 5-8. Run real trial -> open release review -> freeze RC (once) -> reload & verify history
    let rcSnapshotAfterFreeze = null
    await runStep('trial-to-release-review-and-freeze-once', async () => {
      await page.getByTestId('design-card-trial-btn').first().click()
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

      // Locate step in graph then reopen? First test locate button on step inside review!
      await page.getByTestId('release-freeze-btn').click()
      await page.getByTestId('release-result-banner').waitFor({ state: 'visible', timeout: 10000 })
      const bannerText = await page.getByTestId('release-result-banner').innerText()
      assert.ok(bannerText.includes('资格已通过 · 未授权执行'), `Unexpected banner: ${bannerText}`)

      // Reload & check history
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      await page.getByTestId('design-card-release-history-btn').first().click()
      await page.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-history-dialog').getByText('资格已通过 · 未授权执行').waitFor({ state: 'visible', timeout: 8000 })
      const histText = await page.getByTestId('release-history-dialog').innerText()
      assert.ok(histText.includes('资格已通过 · 未授权执行'), `Expected qualified status in history: ${histText}`)
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-release-history.png`) })

      rcSnapshotAfterFreeze = await capturePersistenceSnapshot(page, [RUN_SENTINEL])
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.heads?.count, 1)
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.versions?.count, 1)
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.receipts?.count, 1)
      assert.equal(rcSnapshotAfterFreeze.idbSummary['patmail-ocean-releases']?.transitions?.count, 1)
      await page.getByTestId('release-history-close-btn').click()
    })

    // 10. Production execution boundary probe (E2E-only hook)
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
      assert.equal(boundaryProbeResult.executorCalls, 0)
      assert.equal(boundaryProbeResult.positiveControlSucceeded, true)
    })

    // 11. Policy upgrade => historical qualified RC becomes stale
    await runStep('policy-upgrade-marks-stale', async () => {
      await page.evaluate(() => {
        window.__patmailReleaseBoundaryProbe.setPolicyVersionOverride('release-eligibility-policy-v2')
      })
      await page.getByTestId('design-card-release-history-btn').first().click()
      await page.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-history-dialog').getByText('历史审核通过 · 当前已失效').waitFor({ state: 'visible', timeout: 8000 })
      const staleText = await page.getByTestId('release-history-dialog').innerText()
      assert.ok(staleText.includes('历史审核通过 · 当前已失效'), `Expected stale status, got: ${staleText}`)
      await page.getByTestId('release-history-close-btn').click()
      await page.evaluate(() => {
        window.__patmailReleaseBoundaryProbe.setPolicyVersionOverride(null)
      })
    })

    // 12. Graph locate from Release Review + exit cleanup
    await runStep('release-step-graph-locate-and-exit', async () => {
      await page.getByTestId('design-card-release-btn').first().click()
      await page.getByTestId('release-review-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('release-step-locate-btn').first().click()
      const banner = page.getByTestId('ocean-release-locate-banner')
      await banner.waitFor({ state: 'visible', timeout: 15000 })
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-release-graph-locate.png`) })
      await page.getByTestId('ocean-release-locate-exit').click()
      await banner.waitFor({ state: 'hidden', timeout: 5000 })
      await page.getByTestId('ko-back-workbench').click()
    })

    // 13. Real two-tab cross-tab revocation & Account A -> B isolation
    await runStep('revoke-cross-tab-and-account-isolation', async () => {
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('design-card-release-history-btn').first().click()
      await page.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })

      const page2 = await context.newPage()
      await page2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await page2.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })
      await page2.locator('[data-nav-id="designs"]').click()
      await page2.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      await page2.getByTestId('design-card-release-history-btn').first().click()
      await page2.getByTestId('release-history-dialog').waitFor({ state: 'visible', timeout: 8000 })
      await page2.getByTestId('release-revoke-open-btn').first().click()
      await page2.getByTestId('release-revoke-confirm-btn').click()
      await page2.getByTestId('release-history-dialog').getByText('已撤销（不可恢复执行）').waitFor({ state: 'visible', timeout: 8000 })
      await page2.close()

      // Tab 1 should receive BroadcastChannel invalidation & refresh to revoked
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

    // 14. Rollback drill (releases.disabled = '1')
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

    // 15. Viewports, prefers-reduced-motion, 20-cycle open/close cleanup, negative-control sentinel audit & zero-leak check
    let finalAudit = null
    const drawerCloseSamples = []
    await runStep('viewports-cleanup-and-sentinel-audit', async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })

      // 20-cycle drawer open/close cleanup & latency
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

      // 4 viewports screenshot & zero horizontal overflow check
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

      // Negative control: confirm sentinel auditor detects injected sentinel
      await page.evaluate(neg => localStorage.setItem('pm_e2e_neg_probe', neg), NEG_SENTINEL)
      const negSnap = await capturePersistenceSnapshot(page, [NEG_SENTINEL])
      assert.ok(negSnap.localStorageHits.includes(NEG_SENTINEL), 'Negative control failed to detect injected sentinel')
      await page.evaluate(() => localStorage.removeItem('pm_e2e_neg_probe'))

      finalAudit = await capturePersistenceSnapshot(page, [RUN_SENTINEL, NEG_SENTINEL])
      assert.deepEqual(finalAudit.localStorageHits, [])
      assert.deepEqual(finalAudit.sessionStorageHits, [])
      assert.deepEqual(finalAudit.chromeLocalHits, [])
      assert.deepEqual(finalAudit.chromeSessionHits, [])
      for (const [dbName, stores] of Object.entries(finalAudit.idbSummary)) {
        if (stores.absent) continue
        for (const [storeName, info] of Object.entries(stores)) {
          assert.deepEqual(info.sentinelHits, [], `Sentinel leaked into ${dbName}.${storeName}`)
        }
      }
      assert.equal(downloads.length, 0, `Unexpected downloads: ${downloads.join(', ')}`)
      assert.equal(externalRequests.length, 0, `Unexpected external requests: ${externalRequests.join(', ')}`)
    })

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
      boundaryProbeResult,
      downloadsCount: downloads.length,
      externalRequestsCount: externalRequests.length,
      rcCountsAfterFreeze: rcSnapshotAfterFreeze?.idbSummary['patmail-ocean-releases'] ?? null,
      sentinelZeroVerified: true,
      negativeControlDetected: true,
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
