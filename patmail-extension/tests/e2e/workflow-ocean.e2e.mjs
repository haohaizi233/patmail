import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir, reportsDir } from './support/paths.mjs'

const resultDir = path.join(reportsDir, 'workflow-ocean-v3')
const shotsDir = process.env.OCEAN_SHOTS_DIR || path.join(resultDir, 'screenshots')

await mkdir(resultDir, { recursive: true })
await mkdir(shotsDir, { recursive: true })

const viewports = [
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '2560x1440', width: 2560, height: 1440 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1366x768', width: 1366, height: 768 },
  { name: '1280x720', width: 1280, height: 720 },
  { name: '1024x768', width: 1024, height: 768 }
]

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  ignoreDefaultArgs: ['--hide-scrollbars'],
  viewport: { width: 1920, height: 1080 },
  ...(process.env.OCEAN_RECORD_VIDEO === '1'
    ? { recordVideo: { dir: resultDir, size: { width: 1280, height: 720 } } }
    : {}),
  args: [
    `--disable-extensions-except=${distDir}`,
    `--load-extension=${distDir}`,
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader'
  ]
})

try {
  const worker = await extensionWorker(context)
  const extensionId = new URL(worker.url()).host
  const page = await context.newPage()

  const consoleErrors = []
  const pageErrors = []
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', err => {
    pageErrors.push(String(err))
  })

  await page.addInitScript(() => {
    window.__oceanLongTasks = []
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__oceanLongTasks.push({ duration: entry.duration, startTime: entry.startTime })
          }
        })
        obs.observe({ entryTypes: ['longtask'] })
      } catch {
        // ignore unsupported PerformanceObserver
      }
    }
  })

  const t0 = Date.now()
  await gotoWithRetry(page, `chrome-extension://${extensionId}/app.html#/workflow`)
  await page.locator('[data-testid="workflow-ocean-scene"]').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.sea-card').first().waitFor({ state: 'visible', timeout: 15000 })
  const loadMs = Date.now() - t0

  assert.equal(await page.locator('[data-category-id]').count(), 9)
  assert.equal(await page.locator('article[data-workflow-id]').count(), 0)
  const allTools = page.getByRole('button', { name: '全部工具' })
  const workbench = page.getByRole('button', { name: '我的工作台', exact: true })
  await allTools.click()

  // Search narrows the actual entry cards as each character is typed.
  const originalViewport = page.viewportSize()
  await page.setViewportSize({ width: 1920, height: 820 })
  const search = page.getByRole('searchbox', { name: '搜索工作流' })
  const cardTitles = page.locator('.sea-card .ocean-card-title-row b')
  const measureWorkspace = () => page.locator('.workspace').evaluate(el => ({
    width: el.clientWidth,
    scrollable: el.scrollHeight > el.clientHeight
  }))
  const initialTitles = await cardTitles.allTextContents()
  const initialWorkspace = await measureWorkspace()
  assert.equal(initialWorkspace.scrollable, true)
  await search.waitFor({ timeout: 5000 })
  const searchBox = await page.getByRole('search', { name: '工作流' }).boundingBox()
  const qualityBox = await page.getByRole('group', { name: '渲染画质' }).boundingBox()
  assert.ok(searchBox.y >= qualityBox.y + qualityBox.height)
  assert.ok(Math.abs(searchBox.x + searchBox.width - qualityBox.x - qualityBox.width) < 2)
  await search.pressSequentially('pct')
  const partialMatchCount = await cardTitles.count()
  assert.ok(partialMatchCount > 1 && partialMatchCount < initialTitles.length)
  await search.pressSequentially(' 官文')
  assert.deepEqual(await cardTitles.allTextContents(), ['PCT官文下载上传'])
  assert.equal((await measureWorkspace()).width, initialWorkspace.width)
  assert.deepEqual(await page.getByRole('search', { name: '工作流' }).boundingBox(), searchBox)
  await search.fill('  官文同步  ')
  assert.deepEqual((await cardTitles.allTextContents()).sort(), ['PCT官文下载上传', '收文公布', '引用法条自动备注'].sort())
  await search.fill('没有这样的工作流 139782')
  assert.equal(await cardTitles.count(), 0)
  assert.equal(await page.getByTestId('workflow-ocean-add-card').count(), 0)
  await page.getByText('未找到匹配的工作流').waitFor()
  await page.getByRole('button', { name: '清空搜索' }).click()
  assert.equal(await search.inputValue(), '')
  assert.deepEqual(await cardTitles.allTextContents(), initialTitles)
  assert.deepEqual(await measureWorkspace(), initialWorkspace)
  await page.getByTestId('workflow-ocean-add-card').waitFor()
  await search.blur()
  await page.setViewportSize(originalViewport)

  // 1. Default quality is 'static' (0 WebGL init)
  assert.equal(await page.locator('article[data-workflow-id]').count(), 20)
  await workbench.click()
  assert.equal(await page.locator('.workflow-page-root').getAttribute('data-ocean-mode'), 'sea')
  assert.equal(await page.locator('[data-testid="workflow-ocean-scene"]').getAttribute('data-ocean-quality'), 'static')
  assert.equal(await page.locator('[data-testid="workflow-ocean-scene"]').getAttribute('data-ocean-3d'), 'false')
  assert.equal(await page.locator('[data-testid="workflow-ocean-canvas"]').count(), 0)
  await page.screenshot({ path: path.join(shotsDir, 'after-static.png') })

  // The builder shares the selected ocean background and keeps the scene mounted.
  const scene = page.getByTestId('workflow-ocean-scene')
  const addCard = page.getByTestId('workflow-ocean-add-card')
  const builder = page.locator('.ocean-builder')
  const workspace = page.locator('.workspace')
  const backgroundImage = () => workspace.evaluate(el => getComputedStyle(el).backgroundImage)
  assert.match(await backgroundImage(), /workflow-bg\.jpg/)
  for (const quality of ['static', 'eco']) {
    await page.locator(`[data-quality-option="${quality}"]`).click()
    if (quality === 'eco') {
      await page.waitForFunction(
        () => document.querySelector('[data-testid="workflow-ocean-scene"]')?.getAttribute('data-ocean-3d') === 'true',
        null,
        { timeout: 15000 }
      )
    }
    const sceneNode = await scene.elementHandle()
    const canvas = await scene.getByTestId('workflow-ocean-canvas').elementHandles()
    const listBackground = await backgroundImage()
    await addCard.click()
    await builder.waitFor()
    assert.equal(await backgroundImage(), listBackground, `${quality} background must match the list`)
    assert.equal(await scene.count(), 1)
    assert.equal(await scene.evaluate((el, previous) => el === previous, sceneNode), true)
    assert.equal(await scene.getAttribute('data-ocean-quality'), quality)
    if (canvas.length) {
      assert.equal(await scene.getByTestId('workflow-ocean-canvas').evaluate((el, previous) => el === previous, canvas[0]), true)
    }
    const builderName = builder.getByRole('textbox', { name: '给这条起个名字' })
    await builderName.fill('背景回归')
    assert.equal(await builderName.inputValue(), '背景回归')
    await builder.getByRole('button', { name: '回到工作流' }).click()
    await addCard.waitFor()
    assert.equal(await backgroundImage(), listBackground)
    assert.equal(await scene.evaluate((el, previous) => el === previous, sceneNode), true)
    await sceneNode.dispose()
    for (const handle of canvas) await handle.dispose()
  }
  await page.locator('[data-quality-option="static"]').click()

  // Sample route changes from the first rendered frame through WebGL startup.
  const workflowNav = page.locator('.sidebar nav button', { hasText: '工作流' })
  const homeNav = page.locator('.sidebar nav button', { hasText: '首页' })
  const sampleNavigation = () => page.evaluate(() => {
    const workspace = document.querySelector('.workspace')
    const nav = [...document.querySelectorAll('.sidebar nav button')]
      .find(button => button.textContent.trim() === '工作流')
    const frames = []
    function sample() {
      const root = workspace.querySelector('.route-pane:not(.is-hidden-pane) > .workflow-page-root')
      const scene = root?.querySelector('[data-testid="workflow-ocean-scene"]')
      const canvas = scene?.querySelector('canvas')
      frames.push({
        mode: root?.dataset.oceanMode ?? null,
        canvasReady: scene?.getAttribute('data-ocean-3d') === 'true',
        wallpaper: getComputedStyle(workspace).backgroundImage.includes('workflow-bg.jpg'),
        active: nav.classList.contains('active'),
        navWidth: nav.getBoundingClientRect().width,
        navTransition: nav.getAnimations().some(animation => animation instanceof CSSTransition),
        canvasClip: canvas ? getComputedStyle(canvas).clipPath : null
      })
      window.__oceanSampleFrame = requestAnimationFrame(sample)
    }
    window.__oceanNavigationFrames = frames
    window.__oceanSampleFrame = requestAnimationFrame(sample)
  })
  const readNavigation = () => page.evaluate(() => {
    cancelAnimationFrame(window.__oceanSampleFrame)
    return window.__oceanNavigationFrames
  })
  await homeNav.click()
  await page.waitForURL('**#/')
  await page.evaluate(() => localStorage.setItem('patmail.workflow.ocean-quality.v1', 'eco'))
  await page.reload()
  await workflowNav.hover()
  await page.waitForTimeout(180)
  const navWidthBefore = await workflowNav.evaluate(nav => nav.getBoundingClientRect().width)
  await sampleNavigation()
  await workflowNav.click()
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-ocean-scene"]')?.getAttribute('data-ocean-3d') === 'true',
    null, { timeout: 15000 }
  )
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const entering = (await readNavigation()).filter(frame => frame.mode === 'sea')

  const oceanCanvas = scene.getByTestId('workflow-ocean-canvas')
  const retainedCanvas = await oceanCanvas.elementHandle()
  await allTools.click()
  await sampleNavigation()
  await page.locator('.fee-reduce-workflow-card .sea-action-primary').click()
  await page.locator('.fee-reduce-page').waitFor()
  assert.equal(await scene.getAttribute('data-ocean-rendering'), 'false')
  await page.locator('.workflow-fee-reduce .workflow-back-btn').click()
  await scene.waitFor()
  const keptCanvas = await oceanCanvas.evaluate((canvas, previous) => canvas === previous, retainedCanvas)
  await retainedCanvas.dispose()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const returning = (await readNavigation()).filter(frame => frame.mode === 'sea')

  await sampleNavigation()
  await homeNav.click()
  await page.waitForURL('**#/')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const leaving = await readNavigation()
  const navigationFailures = []
  if (!entering.length || entering.some(frame => !frame.active || frame.navTransition || frame.navWidth !== navWidthBefore)) navigationFailures.push('sidebar selection transitioned or shifted during entry')
  if (!entering.some(frame => frame.canvasReady && frame.canvasClip && frame.canvasClip !== 'none')) navigationFailures.push('WebGL canvas paints beyond the workspace')
  if (entering.some(frame => frame.wallpaper)) navigationFailures.push('static wallpaper appeared during dynamic startup')
  if (!keptCanvas || !returning.length || returning.some(frame => !frame.canvasReady || frame.wallpaper)) navigationFailures.push('dynamic frame was lost when returning from the workbench')
  if (!leaving.some(frame => frame.mode === null && !frame.active) || leaving.some(frame => frame.wallpaper)) navigationFailures.push('a stale workflow background appeared while leaving the route')
  assert.deepEqual(navigationFailures, [])
  await workflowNav.click()
  await scene.waitFor()
  await page.locator('[data-quality-option="static"]').click()

  await workbench.click()
  // Verify all 3D WebP icons loaded (naturalWidth > 0)
  await page.waitForFunction(expectedCount => {
    const imgs = [...document.querySelectorAll('.workflow-category-card .ocean-icon-img')]
    return imgs.length === expectedCount && imgs.every(img => img.complete && img.naturalWidth > 0)
  }, 9, { timeout: 10000 })

  // 2. Switch to 'balanced' -> verify WebGL 3D ready, sidebar hit-testable, diagnostics non-null
  await page.locator('[data-quality-option="balanced"]').click()
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-ocean-scene"]')?.getAttribute('data-ocean-3d') === 'true',
    { timeout: 10000 }
  )
  await page.waitForTimeout(500)
  assert.equal(await page.locator('[data-testid="workflow-ocean-scene"]').getAttribute('data-ocean-state'), 'ready')

  const sidebarHitTest = await page.evaluate(() => {
    const sidebar = document.querySelector('.sidebar')
    const btn = document.querySelector('.sidebar nav button')
    if (!sidebar || !btn) return { ok: false }
    const rect = btn.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return { ok: Boolean(hit && sidebar.contains(hit)), zIndex: getComputedStyle(sidebar).zIndex }
  })
  assert.equal(sidebarHitTest.ok, true, `sidebar must remain above 3D canvas: ${JSON.stringify(sidebarHitTest)}`)

  const categoryCanvas = await oceanCanvas.elementHandle()
  await page.locator('[data-category-id="official-transfer"]').click()
  assert.equal(await page.locator('article[data-workflow-id]').count(), 2)
  await page.getByRole('button', { name: '返回工作台' }).click()
  assert.equal(await oceanCanvas.evaluate((canvas, previous) => canvas === previous, categoryCanvas), true)
  await categoryCanvas.dispose()

  await page.screenshot({ path: path.join(shotsDir, 'after-balanced.png') })
  await page.screenshot({ path: path.join(shotsDir, 'after-1920x1080.png') })

  const balancedDiag = await page.evaluate(() => ({
    diag: window.__patmailOceanDiagnostics?.() ?? null,
    domNodes: document.querySelectorAll('*').length,
    jsHeapUsedBytes: performance.memory?.usedJSHeapSize ?? null,
    dpr: window.devicePixelRatio,
    glRenderer: (() => {
      const c = document.createElement('canvas')
      const gl = c.getContext('webgl2') || c.getContext('webgl')
      const ext = gl?.getExtension('WEBGL_debug_renderer_info')
      return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown'
    })()
  }))
  assert.ok(balancedDiag.diag && balancedDiag.diag.drawCalls > 0, 'balanced diagnostics must report drawCalls > 0')
  assert.equal(balancedDiag.diag.activeRenderers, 1, 'must have exactly 1 active renderer')

  // 3. Cinema & Eco screenshots + Eco idle RAF stop verification
  await page.locator('[data-quality-option="cinema"]').click()
  await page.waitForTimeout(500)
  await page.screenshot({ path: path.join(shotsDir, 'after-cinema.png') })

  await page.locator('[data-quality-option="eco"]').click()
  await page.waitForTimeout(1200)
  await page.screenshot({ path: path.join(shotsDir, 'after-eco.png') })
  // 慢速 CI 上相机收敛可能晚于固定等待：先轮询到 RAF 真正停住（连续 3 次采样不变），再验证空闲窗口不续跑
  await page.waitForFunction(() => {
    const count = window.__patmailOceanDiagnostics?.()?.rafCallbacks ?? -1
    if (count !== window.__ecoRafPrev) {
      window.__ecoRafPrev = count
      window.__ecoRafStable = 0
    } else {
      window.__ecoRafStable = (window.__ecoRafStable ?? 0) + 1
    }
    return count >= 0 && window.__ecoRafStable >= 3
  }, null, { polling: 300, timeout: 20000 })
  const ecoRafBefore = await page.evaluate(() => window.__patmailOceanDiagnostics?.()?.rafCallbacks ?? -1)
  await page.waitForTimeout(900)
  const ecoRafAfter = await page.evaluate(() => window.__patmailOceanDiagnostics?.()?.rafCallbacks ?? -1)
  assert.ok(ecoRafBefore >= 0 && ecoRafAfter - ecoRafBefore <= 1, `eco idle must stop RAF (before=${ecoRafBefore}, after=${ecoRafAfter})`)

  // 4. 100x quality switch stress (balanced <-> eco) -> zero resource growth
  await page.locator('[data-quality-option="balanced"]').click()
  await page.waitForTimeout(150)
  const stressBefore = await page.evaluate(() => window.__patmailOceanDiagnostics?.() ?? null)
  assert.ok(stressBefore, 'diagnostics must be present before 100x stress')
  for (let i = 0; i < 100; i++) {
    await page.locator(`[data-quality-option="${i % 2 === 0 ? 'eco' : 'balanced'}"]`).click()
  }
  await page.waitForTimeout(250)
  const stressAfter = await page.evaluate(() => window.__patmailOceanDiagnostics?.() ?? null)
  assert.ok(stressAfter, 'diagnostics must be present after 100x stress')
  assert.equal(stressAfter.activeRenderers, 1)
  assert.ok(
    stressAfter.trackedResources <= stressBefore.trackedResources + 2,
    `100x quality switch must not leak trackedResources: before=${stressBefore.trackedResources}, after=${stressAfter.trackedResources}`
  )
  await writeFile(
    path.join(resultDir, 'quality-switch-stress.json'),
    JSON.stringify({ switches: 100, before: stressBefore, after: stressAfter }, null, 2)
  )

  // 5. Responsive viewports (including 2560x1440 and 1366x768)
  const layoutChecks = []
  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    await page.waitForTimeout(180)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    assert.equal(overflow, false, `${vp.name} should have no horizontal overflow`)
    layoutChecks.push({ viewport: vp.name, overflow })
    if (vp.name === '2560x1440' || vp.name === '1366x768') {
      await page.screenshot({ path: path.join(shotsDir, `after-${vp.name}.png`) })
    }
  }
  await page.setViewportSize({ width: 1920, height: 1080 })

  await allTools.click()
  // 6. Fault injection A: WEBGL_lose_context simulation & recovery
  const loseCtxResult = await page.evaluate(() => {
    const canvas = document.querySelector('[data-testid="workflow-ocean-canvas"]')
    const gl = canvas?.getContext('webgl2') || canvas?.getContext('webgl')
    const ext = gl?.getExtension('WEBGL_lose_context')
    if (!ext) return { supported: false }
    window.__oceanLoseExt = ext
    ext.loseContext()
    return { supported: true }
  })
  let contextRecoveryReport = { supported: loseCtxResult.supported }
  if (loseCtxResult.supported) {
    await page.waitForFunction(
      () => document.querySelector('[data-testid="workflow-ocean-scene"]')?.getAttribute('data-ocean-3d') === 'false',
      { timeout: 5000 }
    )
    const lostState = await page.locator('[data-testid="workflow-ocean-scene"]').getAttribute('data-ocean-state')
    assert.equal(lostState, 'context-lost')
    // Workflow buttons stay clickable while context is lost
    assert.equal(await page.locator('.fee-reduce-workflow-card .sea-action-primary').isEnabled(), true)

    await page.evaluate(() => window.__oceanLoseExt?.restoreContext())
    await page.waitForFunction(
      () => document.querySelector('[data-testid="workflow-ocean-scene"]')?.getAttribute('data-ocean-3d') === 'true',
      { timeout: 5000 }
    )
    const restoredState = await page.locator('[data-testid="workflow-ocean-scene"]').getAttribute('data-ocean-state')
    contextRecoveryReport = { supported: true, lostState, restoredState }
  }

  // 7. Fault injection B: forced WebGL init failure -> static fallback + manual retry recovery
  await page.locator('[data-quality-option="static"]').click()
  await page.waitForTimeout(100)
  await page.evaluate(() => { window.__patmailOceanTestHooks = { forceInitError: true } })
  await page.locator('[data-quality-option="cinema"]').click()
  await page.locator('[data-testid="ocean-fallback-banner"]').waitFor({ state: 'visible', timeout: 5000 })
  assert.equal(await page.locator('[data-testid="workflow-ocean-scene"]').getAttribute('data-ocean-3d'), 'false')
  assert.match(await backgroundImage(), /workflow-bg\.jpg/)
  assert.equal(await page.locator('.fee-reduce-workflow-card .sea-action-primary').isEnabled(), true)

  await page.evaluate(() => { delete window.__patmailOceanTestHooks })
  await page.locator('[data-testid="ocean-retry-3d"]').click()
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-ocean-scene"]')?.getAttribute('data-ocean-3d') === 'true',
    { timeout: 5000 }
  )
  await writeFile(
    path.join(resultDir, 'context-recovery.json'),
    JSON.stringify({ contextRecoveryReport, forcedInitRecovery: true }, null, 2)
  )

  // 8. Verify SVG fallback when an icon image fails
  const svgFallbackCount = await page.evaluate(async () => {
    const firstImg = document.querySelector('.ocean-icon-img')
    if (!firstImg) return 0
    firstImg.dispatchEvent(new Event('error'))
    await new Promise(r => setTimeout(r, 80))
    return document.querySelectorAll('.ocean-icon-svg').length
  })
  assert.ok(svgFallbackCount >= 1, 'broken 3D icon image must fall back to inline SVG')

  // 9. Start with reduced motion, then resume the mounted scene.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.reload()
  await scene.waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForFunction(
    () => document.querySelector('.workflow-page-root')?.getAttribute('data-ocean-mode') === 'sea',
    null,
    { timeout: 15000 }
  )
  await scene.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }))
  try {
    await page.waitForFunction(
      () => {
        const scene = document.querySelector('[data-testid="workflow-ocean-scene"]')
        return scene?.dataset.oceanRouteActive === 'true' &&
          scene.dataset.oceanScreenActive === 'true' &&
          scene.dataset.oceanDocumentVisible === 'true' &&
          scene.dataset.oceanSceneVisible === 'true'
      },
      null,
      { timeout: 15000 }
    )
  } catch (error) {
    console.error('Ocean lifecycle diagnostics:', await page.evaluate(() => {
      const scene = document.querySelector('[data-testid="workflow-ocean-scene"]')
      const rect = scene?.getBoundingClientRect()
      return {
        viewport: { width: innerWidth, height: innerHeight },
        documentVisible: document.visibilityState,
        sceneRect: rect ? { top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height } : null,
        scroll: { windowY: scrollY, top: document.documentElement.scrollTop },
        scene: scene ? Object.fromEntries([...scene.attributes].map(attr => [attr.name, attr.value])) : null
      }
    }))
    throw error
  }
  assert.equal(await scene.getAttribute('data-ocean-reduced-motion'), 'true')
  assert.equal(await scene.getAttribute('data-ocean-rendering'), 'false')
  assert.match(await backgroundImage(), /workflow-bg\.jpg/)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  try {
    await page.waitForFunction(
      () => {
        const scene = document.querySelector('[data-testid="workflow-ocean-scene"]')
        return scene?.dataset.oceanReducedMotion === 'false' &&
          scene.dataset.oceanSceneVisible === 'true' &&
          scene.dataset.oceanRendering === 'true' &&
          scene.getAttribute('data-ocean-3d') === 'true'
      },
      null,
      { timeout: 15000 }
    )
  } catch (error) {
    console.error('Ocean resume diagnostics:', await page.evaluate(() => {
      const scene = document.querySelector('[data-testid="workflow-ocean-scene"]')
      return {
        reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
        mode: document.querySelector('.workflow-page-root')?.getAttribute('data-ocean-mode') ?? null,
        appReducedMotion: scene?.getAttribute('data-ocean-reduced-motion') ?? null,
        scene: scene ? Object.fromEntries([...scene.attributes].map(attr => [attr.name, attr.value])) : null,
        quality: localStorage.getItem('patmail.workflow.ocean-quality.v1'),
        diagnostics: window.__patmailOceanDiagnostics?.() ?? null
      }
    }))
    throw error
  }

  // 10. Business workflow enter/exit & 20x route switches stability
  await allTools.click()
  await page.locator('.fee-reduce-workflow-card .sea-action-primary').click()
  await page.locator('.fee-reduce-page').waitFor({ state: 'visible', timeout: 10000 })
  assert.equal(await page.locator('.workflow-page-root').getAttribute('data-ocean-mode'), 'workbench')
  await page.locator('.workflow-fee-reduce .workflow-back-btn').click()
  await page.locator('[data-testid="workflow-ocean-scene"]').waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-ocean-scene"]')?.getAttribute('data-ocean-3d') === 'true',
    null,
    { timeout: 10000 }
  )

  // 慢速软渲染首帧未必已把全部几何体上传；等资源计数稳定后再采样，避免把首帧进程误判成泄漏。
  const waitResourceStable = () => page.waitForFunction(() => {
    const d = window.__patmailOceanDiagnostics?.()
    if (!d) return false
    const key = `${d.geometries}/${d.textures}`
    const w = window
    if (w.__oceanResourceSample?.key === key) w.__oceanResourceSample.count += 1
    else w.__oceanResourceSample = { key, count: 1 }
    return w.__oceanResourceSample.count >= 3
  }, null, { polling: 300, timeout: 20000 })
  const switchWorkflowRoute = async () => {
    await homeNav.click()
    await workflowNav.click()
  }
  // Sample both sides from the same navigation path and pointer position.
  await switchWorkflowRoute()
  await waitResourceStable()
  const loopBefore = await page.evaluate(() => window.__patmailOceanDiagnostics?.() ?? null)
  for (let i = 0; i < 20; i++) {
    await switchWorkflowRoute()
  }
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-ocean-scene"]')?.getAttribute('data-ocean-3d') === 'true',
    null,
    { timeout: 10000 }
  )
  await page.evaluate(() => { window.__oceanResourceSample = undefined })
  await waitResourceStable()
  const loopAfter = await page.evaluate(() => window.__patmailOceanDiagnostics?.() ?? null)
  assert.ok(loopBefore && loopAfter, 'diagnostics must be present around 20x route switch')
  assert.equal(loopAfter.geometries, loopBefore.geometries, '20x route switches must not leak geometries')
  assert.equal(loopAfter.textures, loopBefore.textures, '20x route switches must not leak textures')
  assert.equal(loopAfter.activeRenderers, 1)

  await writeFile(
    path.join(resultDir, 'resource-stability.json'),
    JSON.stringify({ routeSwitch20Before: loopBefore, routeSwitch20After: loopAfter }, null, 2)
  )

  // Reset stored quality back to default 'static' cleanly
  await page.locator('[data-quality-option="static"]').click()
  await page.waitForTimeout(100)

  assert.deepEqual(consoleErrors, [], `unexpected console errors: ${JSON.stringify(consoleErrors)}`)
  assert.deepEqual(pageErrors, [], `unexpected page errors: ${JSON.stringify(pageErrors)}`)

  const afterReport = {
    passed: true,
    os: `${os.platform()} ${os.release()}`,
    browser: 'Chromium (Playwright)',
    renderBackend: balancedDiag.glRenderer,
    note: 'Headless software rendering (SwiftShader) — not discrete GPU performance',
    viewport: '1920x1080',
    dpr: balancedDiag.dpr,
    loadMs,
    domNodes: balancedDiag.domNodes,
    jsHeapUsedBytes: balancedDiag.jsHeapUsedBytes,
    balanced: balancedDiag.diag,
    ecoIdleRafDelta800ms: ecoRafAfter - ecoRafBefore,
    layoutChecks,
    contextRecoveryReport
  }
  await writeFile(path.join(resultDir, 'performance-after.json'), JSON.stringify(afterReport, null, 2))
  console.log(JSON.stringify(afterReport))
} finally {
  await context.close()
}
