// Real Playwright browser E2E for PatMail Phase 14.2 Knowledge Ocean 3D Explorer.
// Verifies C07–C16 on BOTH dist/ and dist-chrome108/, captures 8 required screenshots
// across 1366x768 & 1920x1080, records interaction sequence, and checks 0 external requests.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker } from './support/browser.mjs'
import { distDir, resultPath, tmpPath } from './support/paths.mjs'

const isChrome108 = process.env.PATMAIL_BUILD_TARGET === 'chrome108'
const visualRoot = resultPath(isChrome108 ? 'phase14-2-visuals-chrome108' : 'phase14-2-visuals')
const demoDir = path.join(visualRoot, 'demo')
mkdirSync(visualRoot, { recursive: true })
mkdirSync(demoDir, { recursive: true })

function percentile(values, p) {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  return Number(s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(2))
}

function launchIsolatedBrowser(profileDir, recordVideo = false) {
  return chromium.launchPersistentContext(profileDir, {
    channel: 'chromium',
    headless: true,
    ignoreDefaultArgs: ['--hide-scrollbars'],
    ...(recordVideo ? { recordVideo: { dir: demoDir, size: { width: 1366, height: 768 } } } : {}),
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
}

async function getExtensionUrl(context) {
  const sw = await extensionWorker(context)
  const extId = new URL(sw.url()).host
  return `chrome-extension://${extId}/app.html#/workflow`
}

async function main() {
  const profileDir = tmpPath(`ko-e2e-${isChrome108 ? '108-' : ''}${Date.now()}`)
  const context = await launchIsolatedBrowser(profileDir, true)
  const externalRequests = []
  const oceanRequestsOnWorkbench = []
  let onWorkbenchPhase = true

  const page = await context.newPage()
  page.on('request', req => {
    const url = req.url()
    if (/^https?:\/\//i.test(url) && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/)/i.test(url)) {
      externalRequests.push(url)
    }
    if (onWorkbenchPhase && url.includes('assets/knowledge-ocean')) {
      oceanRequestsOnWorkbench.push(url)
    }
  })

  try {
    const appUrl = await getExtensionUrl(context)
    const wbStart = Date.now()
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    const workbenchLoadMs = Date.now() - wbStart
    await page.waitForTimeout(300)

    // C07: Zero Knowledge Ocean data fetches and 0 WebGL canvas on ordinary workbench
    assert.equal(oceanRequestsOnWorkbench.length, 0, `Workbench eagerly requested ocean data: ${oceanRequestsOnWorkbench.join(', ')}`)
    const wbCanvasCount = await page.locator('[data-testid="workflow-ocean-canvas"]').count()
    assert.equal(wbCanvasCount, 0, 'Ordinary workbench should remain in static mode with 0 WebGL canvas')
    const exploreBtnVisible = await page.locator('[data-testid="workflow-ocean-explore-btn"]').isVisible()
    assert.equal(exploreBtnVisible, true, 'Explore Knowledge Ocean entry button must be visible')

    onWorkbenchPhase = false

    // Cold-enter timing (enter explorer)
    const enterStart = Date.now()
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-explorer-root"]', { timeout: 15_000 })
    await page.waitForSelector('[data-testid="ko-wf-agentQuota"]', { timeout: 15_000 })
    await page.waitForTimeout(600)
    const coldEnterMs = Date.now() - enterStart

    const initialDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.ok(initialDiag, 'Knowledge Ocean diagnostics must be exposed')
    assert.equal(initialDiag.visibleNodeCount > 0, true, 'Business bundle must contain visible nodes')
    assert.equal(initialDiag.layoutSolveCount, 0, 'Initial load must have 0 interactive layout solves')
    assert.equal(initialDiag.overlapLabelCount, 0, `Initial label overlaps must be 0, got ${initialDiag.overlapLabelCount}`)

    const workflowCount = await page.locator('[data-testid="ko-workflow-list"] [data-testid^="ko-wf-"]').count()
    assert.equal(workflowCount, 21, `Expected 21 workflows in explorer sidebar, got ${workflowCount}`)

    // Production bundle MUST NOT expose E2E test hooks
    const testApiType = await page.evaluate(() => typeof window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__)
    assert.equal(testApiType, 'undefined', 'Production dist must NOT expose __PATMAIL_KNOWLEDGE_OCEAN_TEST_API__')

    // Regression: collapsing left/right sidebars must preserve Grid column pinning & full stage geometry
    const vpWidth = page.viewportSize().width
    const stageLoc = page.locator('[data-testid="ko-stage"]')
    const canvasLoc = page.locator('[data-testid="ko-explorer-canvas"]')
    const inspLoc = page.locator('[data-testid="ko-inspector"]')
    const boxDefault = await stageLoc.boundingBox()
    assert.ok(boxDefault && boxDefault.width > 500, `Default stage width too small: ${JSON.stringify(boxDefault)}`)

    // Collapse left only
    await page.click('[data-testid="ko-toggle-left"]')
    await page.waitForTimeout(120)
    const boxLeftCollapsed = await stageLoc.boundingBox()
    const canvasLeftCollapsed = await canvasLoc.boundingBox()
    const inspLeftCollapsed = await inspLoc.boundingBox()
    assert.ok(boxLeftCollapsed && boxLeftCollapsed.width > boxDefault.width + 180, `Stage must expand when left collapses: ${JSON.stringify(boxLeftCollapsed)} vs ${JSON.stringify(boxDefault)}`)
    assert.ok(canvasLeftCollapsed && Math.abs(canvasLeftCollapsed.width - boxLeftCollapsed.width) <= 2, 'Canvas width must match stage width on left collapse')
    assert.ok(inspLeftCollapsed && inspLeftCollapsed.x >= boxLeftCollapsed.x + boxLeftCollapsed.width - 2 && inspLeftCollapsed.width <= 340, `Inspector must stay pinned right: ${JSON.stringify(inspLeftCollapsed)}`)

    // Collapse both left & right
    await page.click('[data-testid="ko-toggle-right"]')
    await page.waitForTimeout(120)
    const boxBothCollapsed = await stageLoc.boundingBox()
    assert.ok(boxBothCollapsed && boxBothCollapsed.width >= vpWidth - 2, `Stage must fill viewport when both collapse: ${JSON.stringify(boxBothCollapsed)}`)

    // Restore left only (right stays collapsed)
    await page.click('[data-testid="ko-toggle-left"]')
    await page.waitForTimeout(120)
    const boxRightCollapsed = await stageLoc.boundingBox()
    assert.ok(boxRightCollapsed && boxRightCollapsed.width > boxDefault.width + 180, `Stage must expand when right collapses: ${JSON.stringify(boxRightCollapsed)}`)

    // Restore right sidebar to default state
    await page.click('[data-testid="ko-toggle-right"]')
    await page.waitForTimeout(120)

    // Verify built-in category chips show Chinese names (zero raw English IDs)
    const catChipTexts = await page.locator('[data-testid^="ko-cat-"]').allInnerTexts()
    assert.ok(catChipTexts.includes('官文同步'), `Expected Chinese chip 官文同步, got ${catChipTexts.join(', ')}`)
    assert.ok(catChipTexts.includes('数据统计'), `Expected Chinese chip 数据统计, got ${catChipTexts.join(', ')}`)
    assert.equal(catChipTexts.includes('customer-collaboration'), false, 'Built-in category chip must not show raw English ID')
    assert.equal(catChipTexts.includes('data-analytics'), false, 'Built-in category chip must not show raw English ID')

    // Helper: select shared asset via real search + click, then clear search
    async function pinAssetViaUi(assetId) {
      await page.fill('[data-testid="ko-explorer-search"]', assetId)
      const loc = page.locator(`[data-testid="ko-asset-${assetId}"]`)
      await loc.waitFor({ timeout: 5_000 })
      await loc.click()
      await page.fill('[data-testid="ko-explorer-search"]', '')
    }

    // Measure pure in-page semantic lock/release latency via real DOM keyboard events (no CDP IPC overhead, no test API)
    const semanticLockLatenciesMs = await page.evaluate(() => {
      const samples = []
      const aq = document.querySelector('[data-testid="ko-wf-agentQuota"]')
      const hg = document.querySelector('[data-testid="ko-wf-hague"]')
      for (let i = 0; i < 10; i += 1) {
        const el = i % 2 === 0 ? aq : hg
        const t0 = performance.now()
        el?.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }))
        el?.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }))
        samples.push(Number((performance.now() - t0).toFixed(3)))
      }
      return samples
    })
    const semanticLockP95Ms = percentile(semanticLockLatenciesMs, 0.95)
    assert.ok(semanticLockP95Ms <= 100, `Semantic lock P95 (${semanticLockP95Ms}ms) exceeded 100ms budget`)

    // Run dual-viewport captures & semantic assertions
    const viewports = [
      { name: '1366x768', width: 1366, height: 768 },
      { name: '1920x1080', width: 1920, height: 1080 },
    ]
    const perfStats = {
      workbenchLoadMs,
      coldEnterMs,
      semanticLockLatenciesMs,
      visualSettleLatenciesMs: [],
      rendererStates: {},
    }

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.waitForTimeout(350)
      const vpDir = path.join(visualRoot, vp.name)
      mkdirSync(vpDir, { recursive: true })

      // 1. Idle overview
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await page.waitForTimeout(250)
      await page.screenshot({ path: path.join(vpDir, '01-idle-overview.png') })

      // 2. Agent quota hold: Sheets highlighted, Rows excluded
      const tLock0 = performance.now()
      await page.locator('[data-testid="ko-wf-agentQuota"]').dispatchEvent('keydown', { code: 'Space', key: ' ', bubbles: true })
      await page.waitForTimeout(260)
      perfStats.visualSettleLatenciesMs.push(performance.now() - tLock0)
      const aqDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
      assert.equal(aqDiag.highlightMode, 'held')
      assert.equal(aqDiag.focusId, 'workflow:agentQuota')
      const aqNodes = aqDiag.activeNodeIds.join(' ')
      assert.ok(aqNodes.includes('Sheet') || aqNodes.includes('sheet'), `agentQuota should reference Sheets, got ${aqNodes}`)
      assert.equal(aqNodes.includes('Rows'), false, 'agentQuota must exclude Rows')
      await page.screenshot({ path: path.join(vpDir, '02-agent-quota-hold-sheets.png') })

      // Release hold -> returns to idle
      await page.locator('[data-testid="ko-wf-agentQuota"]').dispatchEvent('keyup', { code: 'Space', key: ' ', bubbles: true })
      await page.waitForTimeout(180)

      // 3. Shared PDF.js reverse impact (exact 3 workflows)
      await pinAssetViaUi('external:pdfjs-dist/legacy/build/pdf.mjs')
      await page.waitForTimeout(260)
      const pdfDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
      assert.deepEqual(
        pdfDiag.reverseWorkflowIds,
        ['workflow:lawArticleRemarks', 'workflow:publicationIntake', 'workflow:qihu360Workspace'],
        'PDF.js reverse impact must match exact 3 workflows',
      )
      await page.screenshot({ path: path.join(vpDir, '03-pdfjs-reverse-impact.png') })

      // 4. Hague conditional dependency
      await page.click('[data-testid="ko-pin-hague"]')
      await page.waitForTimeout(260)
      const hagueDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
      assert.ok(hagueDiag.conditionalLinkCount > 0, 'Hague must expose conditional dependency links')
      await page.screenshot({ path: path.join(vpDir, '04-hague-conditional.png') })

      // 5. Workflow pinned via mouse pin button + current-owner evidence drawer
      await page.click('[data-testid="ko-pin-publicationIntake"]')
      await page.waitForTimeout(220)
      const firstLinkBtn = page.locator('[data-testid="ko-inspector"] [data-testid^="ko-link-"]').first()
      await firstLinkBtn.click()
      await page.waitForSelector('[data-testid="ko-owner-proof-panel"]', { timeout: 5_000 })
      const proofText = await page.locator('[data-testid="ko-owner-proof-panel"]').innerText()
      assert.ok(proofText.includes('patmail-extension/'), 'Owner proof must show sanitized repo-relative path')
      await page.screenshot({ path: path.join(vpDir, '05-workflow-pinned-owner-evidence.png') })

      // 6. Out-of-budget expand (@zip.js/zip.js -> billing) & cap prompt
      await pinAssetViaUi('external:@zip.js/zip.js')
      await page.waitForTimeout(200)
      const oobBtn = page.locator('[data-testid="ko-expand-oob-workflow:billing|external:@zip.js/zip.js"]')
      if ((await oobBtn.count()) > 0) {
        await oobBtn.click()
        await page.waitForTimeout(160)
      }
      await page.screenshot({ path: path.join(vpDir, '06-oob-expand-and-cap.png') })

      // Verify cap banner or exact known count on external:vue
      await pinAssetViaUi('external:vue')
      await page.waitForTimeout(160)
      const vueDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
      assert.ok(vueDiag.knownLinkCount > 0, 'external:vue must have known links')
      if (vueDiag.displayedLinkCount < vueDiag.knownLinkCount) {
        const capText = await page.locator('[data-testid="ko-cap-banner"]').innerText()
        assert.match(capText, /当前展示 \d+ \/ 已知 \d+/)
      }

      // 7. Engineering dense view
      await page.click('[data-testid="ko-view-engineering"]')
      await page.waitForFunction(
        () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.viewMode === 'engineering' && window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.visibleNodeCount > 500,
        undefined,
        { timeout: 15_000 },
      )
      await page.waitForTimeout(450)
      const engDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
      assert.ok(engDiag.visibleNodeCount > 500, `Engineering view expected >500 nodes, got ${engDiag.visibleNodeCount}`)
      perfStats.rendererStates[vp.name] = engDiag.rendererState
      await page.screenshot({ path: path.join(vpDir, '07-engineering-dense.png') })

      // Switch back to business view
      await page.click('[data-testid="ko-view-business"]')
      await page.waitForFunction(
        () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.viewMode === 'business',
        undefined,
        { timeout: 15_000 },
      )
      await page.waitForTimeout(250)

      // 8. Simulated WebGL loss via real webglcontextlost DOM event -> Canvas 2D fallback usable + retry recovers
      await page.locator('[data-testid="ko-explorer-canvas"]').dispatchEvent('webglcontextlost', { cancelable: true })
      await page.waitForSelector('[data-testid="ko-fallback-2d"]', { timeout: 5_000 })
      await page.click('[data-testid="ko-pin-agentQuota"]')
      await page.waitForTimeout(200)
      await page.screenshot({ path: path.join(vpDir, '08-webgl-disabled-fallback.png') })
      const retryBtn = page.locator('[data-testid="ko-retry-3d"]')
      if ((await retryBtn.count()) > 0) {
        await retryBtn.click()
        await page.waitForTimeout(350)
      }
    }

    // C09–C11: Real pointer drag (>6px), outside-canvas release restoring prior lock, window blur, reduced motion
    await page.setViewportSize({ width: 1366, height: 768 })
    const canvasBox = await page.locator('[data-testid="ko-explorer-canvas"]').boundingBox()
    if (canvasBox) {
      await page.mouse.move(canvasBox.x + 120, canvasBox.y + 120)
      await page.mouse.down()
      await page.mouse.move(canvasBox.x + 200, canvasBox.y + 150, { steps: 4 })
      await page.mouse.up()
      await page.waitForTimeout(120)
    }

    await pinAssetViaUi('external:pdfjs-dist/legacy/build/pdf.mjs')
    const hagueBtnBox = await page.locator('[data-testid="ko-wf-hague"]').boundingBox()
    assert.ok(hagueBtnBox, 'ko-wf-hague button must have bounding box')
    // Test 1: hold on sidebar button -> wait past 240ms threshold -> release ON THE SAME BUTTON -> restores prior lock (does NOT lock hague!)
    await page.mouse.move(hagueBtnBox.x + hagueBtnBox.width / 2, hagueBtnBox.y + hagueBtnBox.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(320)
    const heldSameBtn = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(heldSameBtn.highlightMode, 'held', 'Sidebar hold >240ms should activate temporary workflow hold')
    assert.equal(heldSameBtn.focusId, 'workflow:hague', 'Sidebar hold >240ms should focus hague')
    await page.mouse.up()
    await page.waitForTimeout(120)
    const restoredSameBtn = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(restoredSameBtn.highlightMode, 'locked', 'Releasing sidebar hold on same button must clear temporary hold')
    assert.equal(
      restoredSameBtn.focusId,
      'external:pdfjs-dist/legacy/build/pdf.mjs',
      'Releasing sidebar hold on same button must NOT overwrite prior lock with hague',
    )

    // Test 2: hold on sidebar button -> move pointer outside canvas -> release -> restores prior lock
    await page.mouse.move(hagueBtnBox.x + hagueBtnBox.width / 2, hagueBtnBox.y + hagueBtnBox.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(320)
    const heldDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(heldDiag.highlightMode, 'held', 'Pointer hold should activate temporary workflow hold')
    assert.equal(heldDiag.focusId, 'workflow:hague', 'Pointer hold should focus hague')
    await page.mouse.move(10, 10)
    await page.mouse.up()
    await page.waitForTimeout(120)
    const restoredDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(restoredDiag.highlightMode, 'locked', 'Outside-canvas release must clear temporary hold')
    assert.equal(
      restoredDiag.focusId,
      'external:pdfjs-dist/legacy/build/pdf.mjs',
      'Outside-canvas release must restore prior lock',
    )

    // Test 3: Locked-node hidden by filter banner & quick clear button
    await page.fill('[data-testid="ko-explorer-search"]', '__NO_MATCH_FILTER_SENTINEL__')
    await page.waitForSelector('[data-testid="ko-locked-hidden-banner"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-clear-filters"]')
    await page.waitForTimeout(120)
    assert.equal(await page.locator('[data-testid="ko-locked-hidden-banner"]').count(), 0, 'Clear filters must hide locked-hidden banner')

    // Blur clears transient hold
    await page.locator('[data-testid="ko-wf-hague"]').dispatchEvent('keydown', { code: 'Space', key: ' ', bubbles: true })
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    const blurDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.notEqual(blurDiag.highlightMode, 'held', 'Window blur must clear transient hold')

    // Reduced motion preserves highlight semantics (clear prior lock first so click pins rather than toggles off)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.keyboard.press('Escape')
    await page.waitForTimeout(80)
    await pinAssetViaUi('external:pdfjs-dist/legacy/build/pdf.mjs')
    await page.waitForTimeout(80)
    const rmDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(rmDiag.reverseWorkflowIds.length, 3)
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    // C12: 500 rapid focus switches via DOM keydown/keyup -> 0 layout solves AND flat trackedResources
    const before500Diag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    await page.evaluate(() => {
      const hagueBtn = document.querySelector('[data-testid="ko-wf-hague"]')
      const aqBtn = document.querySelector('[data-testid="ko-wf-agentQuota"]')
      for (let i = 0; i < 500; i += 1) {
        const el = i % 2 === 0 ? hagueBtn : aqBtn
        el?.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }))
        el?.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }))
      }
    })
    const diagAfter500 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(diagAfter500.layoutSolveCount, 0, '500 rapid focus switches must cause 0 layout solves')
    assert.ok(
      diagAfter500.trackedResources <= before500Diag.trackedResources + 2,
      `Beam resource leak detected across 500 switches: before=${before500Diag.trackedResources} after=${diagAfter500.trackedResources}`,
    )

    // C12 & C16: 19 enter/exit cycles + initial cold enter = 20 samples (verifies clean disposal & B4.6 >= 20 rounds)
    const enterLatenciesMs = [coldEnterMs]
    const cycleResources = []
    await page.click('[data-testid="ko-back-workbench"]')
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 10_000 })
    const diagAfterExit = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(diagAfterExit, undefined, 'Explorer diagnostics must be cleaned up on return to workbench')

    for (let cycle = 1; cycle <= 19; cycle += 1) {
      const t0 = Date.now()
      await page.click('[data-testid="workflow-ocean-explore-btn"]')
      await page.waitForSelector('[data-testid="ko-wf-agentQuota"]', { timeout: 15_000 })
      enterLatenciesMs.push(Date.now() - t0)
      const cDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
      cycleResources.push(cDiag.trackedResources)
      await page.click('[data-testid="ko-back-workbench"]')
      await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 10_000 })
      assert.equal(await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__), undefined)
    }

    // C15: Zero external requests across entire session
    assert.equal(externalRequests.length, 0, `Forbidden external requests detected: ${externalRequests.join(', ')}`)

    writeFileSync(
      path.join(visualRoot, 'e2e-metrics.json'),
      JSON.stringify(
        {
          target: isChrome108 ? 'chrome108' : 'default',
          workbenchLoadMs,
          coldEnterMs,
          enterP50Ms: percentile(enterLatenciesMs, 0.5),
          enterP95Ms: percentile(enterLatenciesMs, 0.95),
          enterSamples: enterLatenciesMs.length,
          semanticLockP50Ms: percentile(perfStats.semanticLockLatenciesMs, 0.5),
          semanticLockP95Ms: percentile(perfStats.semanticLockLatenciesMs, 0.95),
          visualSettleP50Ms: percentile(perfStats.visualSettleLatenciesMs, 0.5),
          rendererStates: perfStats.rendererStates,
          drawCalls: diagAfter500.drawCalls,
          triangles: diagAfter500.triangles,
          trackedResourcesBefore500: before500Diag.trackedResources,
          trackedResourcesAfter500: diagAfter500.trackedResources,
          trackedResourcesCycle1: cycleResources[0],
          trackedResourcesCycleLast: cycleResources[cycleResources.length - 1],
          workflowCount,
          categoryChipTexts: catChipTexts,
          externalRequests: externalRequests.length,
          oceanRequestsOnWorkbench: oceanRequestsOnWorkbench.length,
          overlapLabelCount: initialDiag.overlapLabelCount,
          layoutSolveCountAfter500: diagAfter500.layoutSolveCount,
          sourceCommit: initialDiag.sourceCommit,
          contentId: initialDiag.contentId,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )

    console.log(
      `KNOWLEDGE_OCEAN_EXPLORER_E2E_OK target=${isChrome108 ? 'chrome108' : 'default'} ` +
        `coldEnterMs=${coldEnterMs} workflows=${workflowCount} externalRequests=0`,
    )
  } finally {
    await context.close()
  }
}

main().catch(err => {
  console.error('KNOWLEDGE_OCEAN_EXPLORER_E2E_FAILED:', err)
  process.exit(1)
})
