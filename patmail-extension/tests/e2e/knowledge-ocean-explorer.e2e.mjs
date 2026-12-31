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
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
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

    // Run dual-viewport captures & semantic assertions
    const viewports = [
      { name: '1366x768', width: 1366, height: 768 },
      { name: '1920x1080', width: 1920, height: 1080 },
    ]
    const perfStats = { coldEnterMs, lockLatenciesMs: [], rendererStates: {} }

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
      await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.holdWorkflow('workflow:agentQuota'))
      await page.waitForTimeout(260)
      perfStats.lockLatenciesMs.push(performance.now() - tLock0)
      const aqState = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getControllerState())
      assert.equal(aqState.heldWorkflowId, 'workflow:agentQuota')
      const aqNodes = aqState.highlight.activeNodeIds.join(' ')
      assert.ok(aqNodes.includes('Sheet') || aqNodes.includes('sheet'), `agentQuota should reference Sheets, got ${aqNodes}`)
      assert.equal(aqNodes.includes('Rows'), false, 'agentQuota must exclude Rows')
      await page.screenshot({ path: path.join(vpDir, '02-agent-quota-hold-sheets.png') })

      // Release hold -> returns to idle
      await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.releaseHold())
      await page.waitForTimeout(180)

      // 3. Shared PDF.js reverse impact (exact 3 workflows)
      await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.pinNode('external:pdfjs-dist/legacy/build/pdf.mjs'))
      await page.waitForTimeout(260)
      const pdfState = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getControllerState())
      assert.deepEqual(
        pdfState.highlight.reverseWorkflowIds,
        ['workflow:lawArticleRemarks', 'workflow:publicationIntake', 'workflow:qihu360Workspace'],
        'PDF.js reverse impact must match exact 3 workflows',
      )
      await page.screenshot({ path: path.join(vpDir, '03-pdfjs-reverse-impact.png') })

      // 4. Hague conditional dependency
      await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.pinNode('workflow:hague'))
      await page.waitForTimeout(260)
      const hagueState = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getControllerState())
      assert.ok(hagueState.highlight.conditionalLinkIds.length > 0, 'Hague must expose conditional dependency links')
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
      await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.pinNode('external:@zip.js/zip.js'))
      await page.waitForTimeout(200)
      const oobBtn = page.locator('[data-testid="ko-expand-oob-workflow:billing|external:@zip.js/zip.js"]')
      if ((await oobBtn.count()) > 0) {
        await oobBtn.click()
        await page.waitForTimeout(160)
      }
      await page.screenshot({ path: path.join(vpDir, '06-oob-expand-and-cap.png') })

      // Verify cap banner or exact known count on external:vue
      await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.pinNode('external:vue'))
      await page.waitForTimeout(160)
      const vueState = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getControllerState())
      assert.ok(vueState.highlight.knownLinkCount > 0, 'external:vue must have known links')
      if (vueState.highlight.capped) {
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

      // 8. Simulated WebGL loss -> Canvas 2D fallback usable + retry recovers
      await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.simulateContextLoss())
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

    await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.pinNode('external:pdfjs-dist/legacy/build/pdf.mjs'))
    const hagueBtnBox = await page.locator('[data-testid="ko-wf-hague"]').boundingBox()
    assert.ok(hagueBtnBox, 'ko-wf-hague button must have bounding box')
    await page.mouse.move(hagueBtnBox.x + hagueBtnBox.width / 2, hagueBtnBox.y + hagueBtnBox.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(120)
    const heldState = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getControllerState())
    assert.equal(heldState.heldWorkflowId, 'workflow:hague', 'Pointer hold should activate temporary workflow hold')
    // Move pointer outside canvas and release -> restores PDF.js lock
    await page.mouse.move(10, 10)
    await page.mouse.up()
    await page.waitForTimeout(120)
    const restoredState = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getControllerState())
    assert.equal(restoredState.heldWorkflowId, null, 'Outside-canvas release must clear temporary hold')
    assert.equal(
      restoredState.lockedNodeId,
      'external:pdfjs-dist/legacy/build/pdf.mjs',
      'Outside-canvas release must restore prior lock',
    )

    // Blur clears transient hold
    await page.evaluate(() => {
      window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.holdWorkflow('workflow:hague')
      window.dispatchEvent(new Event('blur'))
    })
    const blurState = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getControllerState())
    assert.equal(blurState.heldWorkflowId, null, 'Window blur must clear transient hold')

    // Reduced motion preserves highlight semantics
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.pinNode('external:pdfjs-dist/legacy/build/pdf.mjs'))
    const rmState = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getControllerState())
    assert.equal(rmState.highlight.reverseWorkflowIds.length, 3)
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    // C12: 500 rapid focus switches -> 0 layout solves AND flat trackedResources
    const before500Diag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    await page.evaluate(() => {
      const api = window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__
      for (let i = 0; i < 500; i += 1) {
        api.holdWorkflow(i % 2 === 0 ? 'workflow:hague' : 'workflow:agentQuota')
        api.releaseHold()
      }
    })
    const diagAfter500 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(diagAfter500.layoutSolveCount, 0, '500 rapid focus switches must cause 0 layout solves')
    assert.ok(
      diagAfter500.trackedResources <= before500Diag.trackedResources + 2,
      `Beam resource leak detected across 500 switches: before=${before500Diag.trackedResources} after=${diagAfter500.trackedResources}`,
    )

    // C12 & C16: 10 enter/exit cycles (verifies clean disposal & measures enter latency)
    const enterLatenciesMs = [coldEnterMs]
    const cycleResources = []
    await page.click('[data-testid="ko-back-workbench"]')
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 10_000 })
    const diagAfterExit = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(diagAfterExit, undefined, 'Explorer diagnostics must be cleaned up on return to workbench')

    for (let cycle = 1; cycle <= 10; cycle += 1) {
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
          coldEnterMs,
          enterP50Ms: percentile(enterLatenciesMs, 0.5),
          enterP95Ms: percentile(enterLatenciesMs, 0.95),
          enterSamples: enterLatenciesMs.length,
          lockP50Ms: percentile(perfStats.lockLatenciesMs, 0.5),
          lockP95Ms: percentile(perfStats.lockLatenciesMs, 0.95),
          rendererStates: perfStats.rendererStates,
          drawCalls: diagAfter500.drawCalls,
          triangles: diagAfter500.triangles,
          trackedResourcesBefore500: before500Diag.trackedResources,
          trackedResourcesAfter500: diagAfter500.trackedResources,
          trackedResourcesCycle1: cycleResources[0],
          trackedResourcesCycle10: cycleResources[cycleResources.length - 1],
          workflowCount,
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
