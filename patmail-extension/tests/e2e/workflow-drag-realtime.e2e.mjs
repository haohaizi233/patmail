import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir, reportsDir } from './support/paths.mjs'

const output = path.join(reportsDir, 'workflow-drag-realtime')
await mkdir(output, { recursive: true })

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(2))
}

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  ignoreDefaultArgs: ['--hide-scrollbars'],
  viewport: { width: 1440, height: 900 },
  recordVideo: { dir: output, size: { width: 1440, height: 900 } },
  args: [`--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`],
})

await context.route(/^https?:/, route => route.abort())

try {
  const worker = await extensionWorker(context)
  const url = `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`
  const page = await context.newPage()
  await page.addInitScript(() => {
    window.__dragLongTasks = []
    window.__dragFrameDeltas = []
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) window.__dragLongTasks.push(entry.duration)
        }).observe({ entryTypes: ['longtask'] })
      } catch {
        // ignore unsupported
      }
    }
    let lastTs = performance.now()
    const tick = now => {
      window.__dragFrameDeltas.push(now - lastTs)
      lastTs = now
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })

  await gotoWithRetry(page, url)
  await page.getByRole('button', { name: '自定义工作台', exact: true }).waitFor()

  // Seed 6 pinned workflows across 2 rows (5 cols at 1440px)
  await page.getByRole('button', { name: '全部工具', exact: true }).click()
  for (const title of ['海牙新申请', '季华实验室-文件导入', '请款', 'PCT官文下载上传', '请求费用减缓', '货不对板筛查']) {
    await page.getByRole('button', { name: `置顶${title}`, exact: true }).click()
  }
  await page.getByRole('button', { name: '我的工作台', exact: true }).click()

  const pinnedSection = page.getByTestId('workflow-pinned')
  await pinnedSection.locator('[data-drag-id="hague"]').waitFor()
  await page.getByRole('button', { name: '自定义工作台', exact: true }).click()

  const host = pinnedSection.locator('.wfc-grid-host')
  const firstSlot = pinnedSection.locator('[data-drag-id="hague"]')
  const firstGrip = firstSlot.locator('.workflow-grip')
  const thirdSlot = pinnedSection.locator('[data-drag-id="billing"]')
  const row2Slot = pinnedSection.locator('[data-drag-id="mismatchCheck"]')

  const originRect = await firstSlot.boundingBox()
  const gripRect = await firstGrip.boundingBox()
  const thirdRect = await thirdSlot.boundingBox()
  const row2Rect = await row2Slot.boundingBox()
  assert.ok(originRect && gripRect && thirdRect && row2Rect)

  const readWorkspaceStorage = () =>
    page.evaluate(async () => {
      const all = await chrome.storage.local.get(null)
      const filtered = Object.fromEntries(
        Object.entries(all)
          .filter(([k]) => !k.startsWith('patmail_telemetry_'))
          .sort(([a], [b]) => a.localeCompare(b))
      )
      return JSON.stringify(filtered)
    })

  const beforeStorage = await readWorkspaceStorage()

  // Deterministic tooltip host for Tooltip B & C (never conditionally skipped)
  await page.evaluate(() => {
    const existing = document.getElementById('wfc-e2e-hint-probe')
    if (existing) return
    const probe = document.createElement('button')
    probe.id = 'wfc-e2e-hint-probe'
    probe.type = 'button'
    probe.textContent = '提示探针'
    probe.setAttribute('title', 'V3.1.3 Tooltip 探针')
    probe.style.cssText = 'position:fixed;top:12px;left:12px;z-index:9999;padding:4px 8px;'
    document.body.appendChild(probe)
  })
  const hintProbe = page.locator('#wfc-e2e-hint-probe')
  await page.waitForFunction(() => document.getElementById('wfc-e2e-hint-probe')?.hasAttribute('data-patmail-hint'))

  // 1. Tooltip A: hovering .workflow-grip must NEVER show .patmail-hint, while keeping aria-label
  assert.match((await firstGrip.getAttribute('aria-label')) ?? '', /拖动.*排序/)
  assert.equal(await firstGrip.getAttribute('title'), null)
  assert.equal(await firstGrip.getAttribute('data-patmail-hint'), null)
  const startPtr = { x: gripRect.x + gripRect.width / 2, y: gripRect.y + gripRect.height / 2 }
  const ptrOffset = { x: startPtr.x - originRect.x, y: startPtr.y - originRect.y }
  await page.mouse.move(startPtr.x, startPtr.y)
  await page.waitForTimeout(360)
  assert.equal(await page.evaluate(() => document.querySelectorAll('.patmail-hint:not([hidden])').length), 0)

  // Tooltip B: hover hintProbe -> visible .patmail-hint -> pointerdown on grip synchronously dismisses it
  const probeBox = await hintProbe.boundingBox()
  assert.ok(probeBox)
  await page.mouse.move(probeBox.x + probeBox.width / 2, probeBox.y + probeBox.height / 2)
  await page.waitForFunction(() => document.querySelectorAll('.patmail-hint:not([hidden])').length >= 1)

  await page.mouse.move(startPtr.x, startPtr.y)
  await page.mouse.down()
  assert.equal(
    await page.evaluate(() => document.querySelectorAll('.patmail-hint:not([hidden])').length),
    0,
    'Active .patmail-hint must dismiss synchronously on pointerdown'
  )

  // 2. Normal drag: Visual (opacity: 1), Tracking, real DOMMatrix displacement, zero storage writes
  const targetPtr = { x: thirdRect.x + thirdRect.width / 2, y: thirdRect.y + thirdRect.height / 2 }
  await page.mouse.move(targetPtr.x, targetPtr.y, { steps: 16 })
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-drag-phase') === 'dragging'
  )
  assert.equal(await page.evaluate(() => document.querySelectorAll('.patmail-hint:not([hidden])').length), 0)

  const visualCheck = await page.evaluate(() => {
    const ov = document.querySelector('.wfc-drag-overlay')
    const card = ov?.querySelector('.wfc-drag-overlay-card')
    const originCard = document.querySelector('.wfc-drag-slot.is-drag-origin > .sea-card')
    const sibling = document.querySelector('[data-testid="workflow-pinned"] [data-drag-id="jihua"]')
    const sibMatrix = sibling ? new DOMMatrixReadOnly(getComputedStyle(sibling).transform) : null
    return {
      ovCount: document.querySelectorAll('.wfc-drag-overlay').length,
      ovOpacity: ov ? getComputedStyle(ov).opacity : '',
      cardOpacity: card ? getComputedStyle(card).opacity : '',
      cardText: card?.textContent ?? '',
      originVisibility: originCard ? getComputedStyle(originCard).visibility : '',
      sibDx: sibMatrix?.m41 ?? 0,
      sibDy: sibMatrix?.m42 ?? 0,
    }
  })
  assert.equal(visualCheck.ovCount, 1)
  assert.equal(visualCheck.ovOpacity, '1')
  assert.equal(visualCheck.cardOpacity, '1')
  assert.equal(visualCheck.originVisibility, 'hidden')
  assert.match(visualCheck.cardText, /海牙新申请/)
  assert.ok(Math.abs(visualCheck.sibDx) > 20 || Math.abs(visualCheck.sibDy) > 20, `Expected real matrix displacement, got (${visualCheck.sibDx}, ${visualCheck.sibDy})`)

  const ovRect = await page.locator('.wfc-drag-overlay').boundingBox()
  assert.ok(ovRect)
  assert.ok(Math.abs(ovRect.width - originRect.width) <= 2)
  assert.ok(Math.abs(targetPtr.x - ovRect.x - ptrOffset.x) <= 6)
  assert.ok(Math.abs(targetPtr.y - ovRect.y - ptrOffset.y) <= 6)
  assert.equal(await readWorkspaceStorage(), beforeStorage)
  await page.screenshot({ path: path.join(output, '01-mid-drag-full-overlay.png') })

  // 3. Cross-row move + Out-of-container drop cancels with 0 commits
  await page.mouse.move(row2Rect.x + row2Rect.width / 2, row2Rect.y + row2Rect.height / 2, { steps: 14 })
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-projected-order')?.split(',')[5] === 'hague'
  )
  await page.screenshot({ path: path.join(output, '02-cross-row-drag.png') })

  // Drag well outside container (top-left sidebar area x=40, y=40) & release -> cancels and restores original order!
  await page.mouse.move(40, 40, { steps: 8 })
  await page.waitForTimeout(40)
  await page.mouse.up()
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-drag-phase') === 'idle'
  )
  assert.equal((await host.getAttribute('data-projected-order'))?.split(',')[0], 'hague', 'Out-of-container drop must cancel and restore original order')

  // 4. Escape cancel rollback + Tooltip C restore on fresh hover
  const gripEsc = await firstGrip.boundingBox()
  await page.mouse.move(gripEsc.x + gripEsc.width / 2, gripEsc.y + gripEsc.height / 2)
  await page.mouse.down()
  await page.mouse.move(thirdRect.x + thirdRect.width / 2, thirdRect.y + thirdRect.height / 2, { steps: 12 })
  await page.keyboard.press('Escape')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-drag-phase') === 'idle'
  )
  assert.equal((await host.getAttribute('data-projected-order'))?.split(',')[0], 'hague')

  // Tooltip C: fresh hover on hintProbe works again after drag ends
  await page.mouse.move(probeBox.x + probeBox.width / 2, probeBox.y + probeBox.height / 2)
  await page.waitForFunction(() => document.querySelectorAll('.patmail-hint:not([hidden])').length >= 1)
  await page.mouse.move(10, 10)
  await page.evaluate(() => document.getElementById('wfc-e2e-hint-probe')?.remove())

  // 5. Button swap animation + mid-flight sampling + rapid consecutive clicks (5x & reversal)
  const startHagueRect = await firstSlot.boundingBox()
  const startJihuaRect = await pinnedSection.locator('[data-drag-id="jihua"]').boundingBox()
  const startBillingRect = await thirdSlot.boundingBox()
  assert.ok(startHagueRect && startJihuaRect && startBillingRect)

  const samplerPromise = page.evaluate(startX => {
    return new Promise(resolve => {
      const samples = []
      const hostEl = document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')
      const hagueEl = document.querySelector('[data-testid="workflow-pinned"] [data-drag-id="hague"]')
      const billingEl = document.querySelector('[data-testid="workflow-pinned"] [data-drag-id="billing"]')
      const deadline = performance.now() + 1500
      let sawActive = false
      let postActiveFrames = 0
      const step = () => {
        if (hagueEl && billingEl) {
          const x = hagueEl.getBoundingClientRect().left
          samples.push({ x, billingX: billingEl.getBoundingClientRect().left })
          if (hostEl?.getAttribute('data-reorder-animating') === 'true' || Math.abs(x - startX) > 3) {
            sawActive = true
          }
        }
        if (sawActive && hostEl?.getAttribute('data-reorder-animating') === 'false') {
          postActiveFrames += 1
          if (postActiveFrames >= 2) {
            resolve(samples)
            return
          }
        }
        if (performance.now() < deadline) requestAnimationFrame(step)
        else resolve(samples)
      }
      requestAnimationFrame(step)
    })
  }, startHagueRect.x)
  await firstSlot.getByRole('button', { name: /下移/ }).click()
  const samples = await samplerPromise
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-reorder-animating') === 'false'
  )
  const endHagueRect = await firstSlot.boundingBox()
  assert.ok(endHagueRect && Math.abs(endHagueRect.x - startJihuaRect.x) <= 2)
  assert.ok(samples.some(s => Math.abs(s.x - startHagueRect.x) > 3 && Math.abs(s.x - endHagueRect.x) > 3))
  assert.equal(samples.some(s => Math.abs(s.billingX - startBillingRect.x) > 2), false)

  // Rapid consecutive clicks (上移 -> 下移 -> 下移 -> 上移 -> 上移) settles cleanly at slot 0
  for (const dir of ['上移', '下移', '下移', '上移', '上移']) {
    await firstSlot.getByRole('button', { name: new RegExp(dir) }).click()
    await page.waitForTimeout(30)
  }
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-reorder-animating') === 'false'
  )
  assert.equal((await host.getAttribute('data-projected-order'))?.split(',')[0], 'hague')

  // 6. Keyboard sorting (Space pickup, ArrowRight FLIP intermediate frame, Escape cancel, Enter confirm, focus retention)
  await firstGrip.focus()
  await page.keyboard.press('Space')
  assert.equal(await host.getAttribute('data-interaction-mode'), 'keyboard-sorting')
  const kbSampler = page.evaluate(startX => {
    return new Promise(resolve => {
      const xs = []
      const hostEl = document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')
      const el = document.querySelector('[data-testid="workflow-pinned"] [data-drag-id="hague"]')
      const deadline = performance.now() + 1500
      let sawActive = false
      let postActiveFrames = 0
      const step = () => {
        if (el) {
          const x = el.getBoundingClientRect().left
          xs.push(x)
          if (hostEl?.getAttribute('data-reorder-animating') === 'true' || Math.abs(x - startX) > 3) {
            sawActive = true
          }
        }
        if (sawActive && hostEl?.getAttribute('data-reorder-animating') === 'false') {
          postActiveFrames += 1
          if (postActiveFrames >= 2) {
            resolve(xs)
            return
          }
        }
        if (performance.now() < deadline) requestAnimationFrame(step)
        else resolve(xs)
      }
      requestAnimationFrame(step)
    })
  }, startHagueRect.x)
  await page.keyboard.press('ArrowRight')
  const kbSamples = await kbSampler
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-reorder-animating') === 'false'
  )
  assert.ok(kbSamples.some(x => Math.abs(x - startHagueRect.x) > 3 && Math.abs(x - startJihuaRect.x) > 3), 'Keyboard ArrowRight must animate via FLIP')
  assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-drag-id]')?.getAttribute('data-drag-id')), 'hague')
  await page.keyboard.press('Escape')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-interaction-mode') === 'idle'
  )
  assert.equal((await host.getAttribute('data-projected-order'))?.split(',')[0], 'hague')

  // Keyboard confirm with Enter
  await firstGrip.focus()
  await page.keyboard.press('Space')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-interaction-mode') === 'idle'
  )
  assert.equal((await host.getAttribute('data-projected-order'))?.split(',')[1], 'hague')

  // 7. Business category drag check
  const catSection = page.getByRole('region', { name: '业务分类' })
  const catHost = catSection.locator('.wfc-grid-host')
  const catInitialFirst = (await catHost.getAttribute('data-projected-order'))?.split(',')[0]
  const catFirstGrip = catSection.locator('.workflow-grip').first()
  await catFirstGrip.scrollIntoViewIfNeeded()
  const catSecondBox = await catSection.locator('.wfc-drag-slot').nth(1).boundingBox()
  const catGripBox = await catFirstGrip.boundingBox()
  assert.ok(catSecondBox && catGripBox)
  await page.mouse.move(catGripBox.x + catGripBox.width / 2, catGripBox.y + catGripBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(catSecondBox.x + catSecondBox.width / 2, catSecondBox.y + catSecondBox.height / 2, { steps: 12 })
  await page.waitForFunction(
    () => document.querySelector('section[aria-label="业务分类"] .wfc-grid-host')?.getAttribute('data-drag-phase') === 'dragging'
  )
  await page.waitForTimeout(40)
  await page.mouse.up()
  await page.waitForFunction(
    () => document.querySelector('section[aria-label="业务分类"] .wfc-grid-host')?.getAttribute('data-drag-phase') === 'idle'
  )
  assert.notEqual((await catHost.getAttribute('data-projected-order'))?.split(',')[0], catInitialFirst)

  // 8. P0 Race A: Release drag -> click 完成 within 0-20ms -> reload -> verify persisted!
  await pinnedSection.scrollIntoViewIfNeeded()
  const hagueSlotNow = pinnedSection.locator('[data-drag-id="hague"]')
  const hagueGripNow = await hagueSlotNow.locator('.workflow-grip').boundingBox()
  const billingNow = await pinnedSection.locator('[data-drag-id="billing"]').boundingBox()
  assert.ok(hagueGripNow && billingNow)
  await page.mouse.move(hagueGripNow.x + hagueGripNow.width / 2, hagueGripNow.y + hagueGripNow.height / 2)
  await page.mouse.down()
  await page.mouse.move(billingNow.x + billingNow.width / 2, billingNow.y + billingNow.height / 2, { steps: 12 })
  const raceExpectedOrder = await host.getAttribute('data-projected-order')
  await page.mouse.up()
  // Click 完成 IMMEDIATELY (0-20ms during settling!)
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await page.getByRole('button', { name: '自定义工作台', exact: true }).waitFor()
  await page.reload()
  await pinnedSection.locator('[data-drag-id="billing"]').waitFor()
  const racePersistedOrder = await host.getAttribute('data-projected-order')
  assert.equal(racePersistedOrder, raceExpectedOrder, 'Immediate 完成 after pointerup must NEVER lose final sort')
  await page.screenshot({ path: path.join(output, '03-persisted-after-immediate-finish.png') })

  // 9. P0 Race B: Cross-row settle + 取消编辑 discards draft; view switch during settling cleans overlay
  await page.getByRole('button', { name: '自定义工作台', exact: true }).click()
  const cancelGrip = await pinnedSection.locator('[data-drag-id="hague"] .workflow-grip').boundingBox()
  const cancelTarget = await pinnedSection.locator('[data-drag-id="mismatchCheck"]').boundingBox()
  await page.mouse.move(cancelGrip.x + cancelGrip.width / 2, cancelGrip.y + cancelGrip.height / 2)
  await page.mouse.down()
  await page.mouse.move(cancelTarget.x + cancelTarget.width / 2, cancelTarget.y + cancelTarget.height / 2, { steps: 10 })
  await page.mouse.up()
  await page.getByRole('button', { name: '取消编辑', exact: true }).click()
  assert.equal(await page.locator('.wfc-drag-overlay').count(), 0)
  await page.reload()
  await pinnedSection.locator('[data-drag-id="billing"]').waitFor()
  assert.equal(await host.getAttribute('data-projected-order'), raceExpectedOrder, '取消编辑 must discard draft')

  // 10. Narrow viewport (1024x768) drag + view switch during settling + resource cleanup verification
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.getByRole('button', { name: '自定义工作台', exact: true }).click()
  const nGrip = await pinnedSection.locator('[data-drag-id="billing"] .workflow-grip').boundingBox()
  const nTarget = await pinnedSection.locator('[data-drag-id="hague"]').boundingBox()
  await page.mouse.move(nGrip.x + nGrip.width / 2, nGrip.y + nGrip.height / 2)
  await page.mouse.down()
  await page.mouse.move(nTarget.x + nTarget.width / 2, nTarget.y + nTarget.height / 2, { steps: 10 })
  await page.mouse.up()
  await page.getByRole('button', { name: '全部工具', exact: true }).click()
  assert.equal(await page.locator('.wfc-drag-overlay').count(), 0, 'View switch during settling must clean overlay')
  assert.equal(await page.evaluate(() => document.querySelectorAll('.patmail-hint:not([hidden])').length), 0)

  const perf = await page.evaluate(() => {
    const deltas = [...window.__dragFrameDeltas].sort((a, b) => a - b)
    return {
      deltas,
      longTasksCount: window.__dragLongTasks.length,
      maxLongTaskMs: Math.max(0, ...window.__dragLongTasks),
    }
  })

  await writeFile(
    path.join(output, 'report.json'),
    JSON.stringify(
      {
        ok: true,
        expectedOrder: raceExpectedOrder,
        persistedOrder: racePersistedOrder,
        frameDeltaP50Ms: percentile(perf.deltas, 0.5),
        frameDeltaP95Ms: percentile(perf.deltas, 0.95),
        frameDeltaP99Ms: percentile(perf.deltas, 0.99),
        longTasksCount: perf.longTasksCount,
        maxLongTaskMs: perf.maxLongTaskMs,
      },
      null,
      2
    )
  )
  console.log('Real-time 2D drag V3.1.3 E2E passed:', {
    expectedOrder: raceExpectedOrder,
    persistedOrder: racePersistedOrder,
    longTasksCount: perf.longTasksCount,
  })
} finally {
  await context.close()
}
