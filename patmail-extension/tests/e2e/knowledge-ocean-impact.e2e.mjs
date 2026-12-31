// Real-entry E2E & performance verification for Phase 14.4-B/C Knowledge Ocean Asset Impact & Reuse.
// Runs against clean production dist / dist-chrome108 (zero E2E test hooks exposed).
// Covers U01, U02, U03, U04, and P01 (20 cold + 20 warm + 500 rapid focus switches).

import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { chromium } from 'playwright'
import { extensionWorker } from './support/browser.mjs'
import { distDir, tmpPath } from './support/paths.mjs'

function nearestRankPercentile(samples, p) {
  if (!samples.length) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(3))
}

async function getExtensionUrl(context) {
  const sw = await extensionWorker(context)
  const extId = new URL(sw.url()).host
  return `chrome-extension://${extId}/app.html#/workflow`
}

async function main() {
  const target = process.env.PATMAIL_BUILD_TARGET || 'default'
  const perfOutPath = process.env.PATMAIL_OCEAN_IMPACT_PERF_OUT || ''
  const profileDir = tmpPath(`ko-impact-e2e-${target}-${Date.now()}`)
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chromium',
    headless: true,
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [
      `--disable-extensions-except=${distDir}`,
      `--load-extension=${distDir}`,
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
    ],
    viewport: { width: 1366, height: 768 },
  })
  const cleanup = async () => {
    await context.close()
    rmSync(profileDir, { recursive: true, force: true })
  }

  const pageErrors = []
  const externalRequests = []

  try {
    const page = context.pages()[0] ?? (await context.newPage())
    await page.setViewportSize({ width: 1366, height: 768 })
    page.on('pageerror', err => pageErrors.push(String(err)))
    await page.route('**/*', route => {
      const url = route.request().url()
      if (url.startsWith('chrome-extension://') || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) {
        return route.continue()
      }
      externalRequests.push(url)
      return route.abort()
    })

    const appUrl = await getExtensionUrl(context)
    const browserVersion = context.browser()?.version() ?? 'unknown'

    // U04: Replay OFF, unauthenticated, offline -> open Knowledge Ocean Explorer
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-explorer-root"]', { timeout: 15_000 })
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })

    // Verify clean production bundle exposes NO E2E test hooks
    const testApiType = await page.evaluate(() => typeof window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__)
    assert.equal(testApiType, 'undefined', 'Production bundle must NOT expose __PATMAIL_KNOWLEDGE_OCEAN_TEST_API__')

    const replayBtnCount = await page.locator('[data-testid="ko-enter-replay"]').count()
    assert.equal(replayBtnCount, 0, 'Replay must remain OFF by default during static impact analysis')

    // U01: Search PDF.js -> lock asset -> verify 3 workflows -> hold workflow -> release -> 3 tabs -> jump & return -> Esc
    const searchStart = performance.now()
    await page.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
    await page.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
    const searchMs = Number((performance.now() - searchStart).toFixed(3))

    const proofStart = performance.now()
    await page.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
    await page.waitForSelector('[data-testid="ko-impact-drawer"]', { timeout: 5_000 })
    await page.waitForSelector('[data-testid="ko-impact-wf-publicationIntake"]', { timeout: 5_000 })
    const proofMs = Number((performance.now() - proofStart).toFixed(3))
    await page.fill('[data-testid="ko-explorer-search"]', '')

    const wfCountText = (await page.locator('[data-testid="ko-impact-wf-count"]').innerText()).trim()
    assert.equal(wfCountText, '3', `Expected 3 deduplicated workflows for PDF.js, got ${wfCountText}`)
    const directCountText = (await page.locator('[data-testid="ko-impact-direct-count"]').innerText()).trim()
    assert.equal(directCountText, '3', `Expected 3 direct referrers for PDF.js, got ${directCountText}`)

    const lockedDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(lockedDiag.highlightMode, 'locked')
    assert.deepEqual(lockedDiag.reverseWorkflowIds, [
      'workflow:lawArticleRemarks',
      'workflow:publicationIntake',
      'workflow:qihu360Workspace',
    ])

    // Hold publicationIntake via keyboard Space -> ONLY that workflow path active
    const wfBtn = page.locator('[data-testid="ko-impact-wf-publicationIntake"]')
    await wfBtn.dispatchEvent('keydown', { code: 'Space', key: ' ', bubbles: true })
    await page.waitForTimeout(80)
    const heldDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(heldDiag.highlightMode, 'held', 'Holding workflow must enter held highlight mode')
    assert.equal(heldDiag.pairedWorkflowId, 'workflow:publicationIntake', 'Hold must isolate publicationIntake path')
    assert.ok(heldDiag.displayedLinkCount <= lockedDiag.displayedLinkCount, 'Isolated path must not exceed full asset links')

    // Release -> restores all 3 workflows
    await wfBtn.dispatchEvent('keyup', { code: 'Space', key: ' ', bubbles: true })
    await page.waitForTimeout(80)
    const restoredDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(restoredDiag.highlightMode, 'locked')
    assert.equal(restoredDiag.pairedWorkflowId, null)
    assert.equal(restoredDiag.displayedLinkCount, lockedDiag.displayedLinkCount)

    // Switch through all 3 drawer tabs
    await page.click('[data-testid="ko-tab-evidence"]')
    await page.waitForSelector('[data-testid="ko-panel-evidence"]', { timeout: 5_000 })
    // Click an inline node to jump & verify return button
    const inlineNodes = page.locator('[data-testid="ko-panel-evidence"] .ko-inline-node')
    if ((await inlineNodes.count()) > 0) {
      await inlineNodes.first().click()
      await page.waitForTimeout(100)
      const returnBtn = page.locator('[data-testid="ko-return-prev-asset"]')
      if (await returnBtn.isVisible()) {
        await returnBtn.click()
        await page.waitForTimeout(100)
        const backDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
        assert.equal(backDiag.focusId, 'external:pdfjs-dist/legacy/build/pdf.mjs')
      }
    }
    await page.click('[data-testid="ko-tab-reuse"]')
    await page.waitForSelector('[data-testid="ko-panel-reuse"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-tab-scope"]')
    await page.waitForSelector('[data-testid="ko-panel-scope"]', { timeout: 5_000 })

    // Esc clears lock
    await page.keyboard.press('Escape')
    await page.waitForTimeout(80)
    const escDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(escDiag.highlightMode, 'idle')

    // U03: Open「本次变更」tab -> graceful not-provided notice; rapid business -> engineering -> business
    await page.click('[data-testid="ko-sidebar-tab-changes"]')
    await page.waitForSelector('[data-testid="ko-changes-not-provided"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-sidebar-tab-assets"]')
    await page.waitForSelector('[data-testid="ko-asset-filters"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-view-engineering"]')
    await page.click('[data-testid="ko-view-business"]')
    await page.waitForSelector('[data-testid="ko-explorer-root"]', { timeout: 10_000 })
    await page.waitForTimeout(400)
    await page.click('[data-testid="ko-sidebar-tab-all"]')

    // U02: 2D fallback mode + reduced motion + 1920x1080 viewport check
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.selectOption('[data-testid="ko-quality-select"]', 'fallback')
    await page.waitForSelector('[data-testid="ko-fallback-2d"]', { timeout: 10_000 })
    await page.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
    await page.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
    await page.waitForSelector('[data-testid="ko-impact-drawer"]', { timeout: 5_000 })
    assert.equal((await page.locator('[data-testid="ko-impact-wf-count"]').innerText()).trim(), '3')
    await page.fill('[data-testid="ko-explorer-search"]', '')
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.waitForTimeout(120)
    assert.equal(await page.locator('[data-testid="ko-impact-drawer"]').isVisible(), true)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.selectOption('[data-testid="ko-quality-select"]', 'balanced')
    await page.waitForTimeout(300)

    // P01: 500 rapid focus switches with impact drawer active -> 0 layout solves, flat trackedResources
    const before500 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    const switchStart = performance.now()
    await page.evaluate(() => {
      const btnA = document.querySelector('[data-testid="ko-impact-wf-publicationIntake"]')
      const btnB = document.querySelector('[data-testid="ko-impact-wf-lawArticleRemarks"]')
      for (let i = 0; i < 500; i += 1) {
        const el = i % 2 === 0 ? btnA : btnB
        el?.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }))
        el?.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }))
      }
    })
    const switch500Ms = Number((performance.now() - switchStart).toFixed(2))
    const after500 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(after500.layoutSolveCount, 0, '500 rapid impact switches must trigger 0 layout solves')
    assert.ok(
      after500.trackedResources <= before500.trackedResources + 2,
      `Resource leak detected: before=${before500.trackedResources} after=${after500.trackedResources}`,
    )

    // P01: 20 warm same-page re-enter samples (endpoint = target name + wf count + first expandable evidence actionable)
    const warmSamplesMs = []
    for (let i = 0; i < 20; i += 1) {
      await page.keyboard.press('Escape')
      await page.waitForTimeout(20)
      const t0 = performance.now()
      await page.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
      await page.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
      await page.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
      await page.waitForSelector('[data-testid="ko-impact-wf-count"]', { timeout: 5_000 })
      await page.waitForSelector('[data-testid="ko-impact-wf-publicationIntake"]', { timeout: 5_000 })
      warmSamplesMs.push(Number((performance.now() - t0).toFixed(3)))
      await page.fill('[data-testid="ko-explorer-search"]', '')
    }

    // P01: 20 isolated-page cold-enter samples
    const coldSamplesMs = []
    for (let i = 0; i < 20; i += 1) {
      const p2 = await context.newPage()
      await p2.setViewportSize({ width: 1366, height: 768 })
      await p2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await p2.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
      await p2.click('[data-testid="workflow-ocean-explore-btn"]')
      await p2.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
      const t0 = performance.now()
      await p2.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
      await p2.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
      await p2.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
      await p2.waitForSelector('[data-testid="ko-impact-wf-count"]', { timeout: 5_000 })
      await p2.waitForSelector('[data-testid="ko-impact-wf-publicationIntake"]', { timeout: 5_000 })
      coldSamplesMs.push(Number((performance.now() - t0).toFixed(3)))
      await p2.close()
    }

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`)
    assert.equal(externalRequests.length, 0, `Unexpected external requests: ${externalRequests.join(', ')}`)

    const summary = {
      target,
      browserVersion,
      renderingMode: 'swiftshader-software-webgl',
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpus: os.cpus().length,
      totalMemGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
      searchMs,
      proofMs,
      switch500Ms,
      layoutSolveCountAfter500: after500.layoutSolveCount,
      trackedResourcesBefore500: before500.trackedResources,
      trackedResourcesAfter500: after500.trackedResources,
      coldEnter: {
        count: coldSamplesMs.length,
        p50Ms: nearestRankPercentile(coldSamplesMs, 0.5),
        p95Ms: nearestRankPercentile(coldSamplesMs, 0.95),
        maxMs: Math.max(...coldSamplesMs),
        samplesMs: coldSamplesMs,
      },
      warmReenter: {
        count: warmSamplesMs.length,
        p50Ms: nearestRankPercentile(warmSamplesMs, 0.5),
        p95Ms: nearestRankPercentile(warmSamplesMs, 0.95),
        maxMs: Math.max(...warmSamplesMs),
        samplesMs: warmSamplesMs,
      },
      externalRequests: externalRequests.length,
      pageErrors: pageErrors.length,
    }

    if (perfOutPath) {
      writeFileSync(perfOutPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
    }

    console.log(
      `KNOWLEDGE_OCEAN_IMPACT_E2E_OK target=${target} browser=${browserVersion} ` +
        `coldP50=${summary.coldEnter.p50Ms} coldP95=${summary.coldEnter.p95Ms} ` +
        `warmP50=${summary.warmReenter.p50Ms} warmP95=${summary.warmReenter.p95Ms} ` +
        `switch500Ms=${switch500Ms} externalRequests=0`,
    )
  } finally {
    await cleanup()
  }
}

main().catch(err => {
  console.error('KNOWLEDGE_OCEAN_IMPACT_E2E_FAILED:', err)
  process.exit(1)
})
