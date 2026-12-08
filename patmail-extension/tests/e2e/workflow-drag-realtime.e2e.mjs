import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir, reportsDir } from './support/paths.mjs'

const output = path.join(reportsDir, 'workflow-drag-realtime')
await mkdir(output, { recursive: true })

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
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) window.__dragLongTasks.push(entry.duration)
        }).observe({ entryTypes: ['longtask'] })
      } catch {
        // ignore unsupported
      }
    }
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

  const beforeStorage = await page.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)))
  const startPtr = { x: gripRect.x + gripRect.width / 2, y: gripRect.y + gripRect.height / 2 }
  const ptrOffset = { x: startPtr.x - originRect.x, y: startPtr.y - originRect.y }

  // 1. Start drag & verify Visual + Tracking + Neighbor displacement BEFORE mouse.up
  await page.mouse.move(startPtr.x, startPtr.y)
  await page.mouse.down()

  // Slow move to third slot (horizontal)
  const targetPtr = { x: thirdRect.x + thirdRect.width / 2, y: thirdRect.y + thirdRect.height / 2 }
  await page.mouse.move(targetPtr.x, targetPtr.y, { steps: 16 })
  await page.waitForTimeout(90)

  assert.equal(await host.getAttribute('data-drag-phase'), 'dragging')
  const overlay = page.locator('.wfc-drag-overlay')
  assert.equal(await overlay.count(), 1)

  // A. Visual checks: opacity === '1', exact dimensions, full card content, origin hidden
  const visualCheck = await page.evaluate(() => {
    const ov = document.querySelector('.wfc-drag-overlay')
    const card = ov?.querySelector('.wfc-drag-overlay-card')
    const originCard = document.querySelector('.wfc-drag-slot.is-drag-origin > .sea-card')
    const ovCs = ov ? getComputedStyle(ov) : null
    const cardCs = card ? getComputedStyle(card) : null
    const originCs = originCard ? getComputedStyle(originCard) : null
    return {
      ovOpacity: ovCs?.opacity,
      cardOpacity: cardCs?.opacity,
      cardText: card?.textContent ?? '',
      originVisibility: originCs?.visibility,
    }
  })
  assert.equal(visualCheck.ovOpacity, '1', 'DragOverlay opacity must be 1')
  assert.equal(visualCheck.cardOpacity, '1', 'DragOverlay inner card opacity must be 1')
  assert.equal(visualCheck.originVisibility, 'hidden', 'Origin slot must be blank placeholder')
  assert.match(visualCheck.cardText, /海牙新申请/, 'DragOverlay must render full card title')
  assert.match(visualCheck.cardText, /批量申报/, 'DragOverlay must render full card badge')

  // B. Tracking check: relative pointer offset preserved and dimensions match origin slot
  const ovRect = await overlay.boundingBox()
  assert.ok(ovRect)
  assert.ok(Math.abs(ovRect.width - originRect.width) <= 2, `Overlay width mismatch: ${ovRect.width} vs ${originRect.width}`)
  const actualCenterOffset = {
    x: targetPtr.x - ovRect.x,
    y: targetPtr.y - ovRect.y,
  }
  assert.ok(Math.abs(actualCenterOffset.x - ptrOffset.x) <= 6, `Pointer X offset drifted: ${actualCenterOffset.x} vs ${ptrOffset.x}`)
  assert.ok(Math.abs(actualCenterOffset.y - ptrOffset.y) <= 6, `Pointer Y offset drifted: ${actualCenterOffset.y} vs ${ptrOffset.y}`)

  // D. Neighbor displacement check BEFORE mouse.up: sibling 'jihua' has active translate3d transform
  const siblingTransform = await pinnedSection.locator('[data-drag-id="jihua"]').evaluate(el => getComputedStyle(el).transform)
  assert.notEqual(siblingTransform, 'none', 'Displaced sibling must have active CSS transform mid-drag')

  // E. Zero storage writes during drag
  const midStorage = await page.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)))
  assert.equal(midStorage, beforeStorage, 'Storage must not be written mid-drag')

  await page.screenshot({ path: path.join(output, '01-mid-drag-full-overlay.png') })

  // C. Cross-row diagonal move + reversal + out-of-container clamp
  await page.mouse.move(row2Rect.x + row2Rect.width / 2, row2Rect.y + row2Rect.height / 2, { steps: 14 })
  await page.waitForTimeout(80)
  const crossRowOrder = await host.getAttribute('data-projected-order')
  assert.equal(crossRowOrder?.split(',')[5], 'hague', `Expected hague at row 2 slot 5, got ${crossRowOrder}`)

  // Out-of-container move should clamp and NOT jump to random card
  await page.mouse.move(1420, 880, { steps: 6 })
  await page.waitForTimeout(60)
  assert.equal(await host.getAttribute('data-projected-order'), crossRowOrder)

  // F. Escape cancel -> cancelled phase -> smooth rollback -> zero storage change
  await page.keyboard.press('Escape')
  await page.waitForTimeout(40)
  const cancelPhase = await host.getAttribute('data-drag-phase')
  assert.ok(cancelPhase === 'cancelled' || cancelPhase === 'idle')
  await page.waitForTimeout(300)
  assert.equal(await overlay.count(), 0)
  assert.equal((await host.getAttribute('data-projected-order'))?.split(',')[0], 'hague')

  // 2. Real drag + release -> genuine asynchronous 'settling' phase -> commit -> persist
  const grip2 = await firstGrip.boundingBox()
  const third2 = await thirdSlot.boundingBox()
  await page.mouse.move(grip2.x + grip2.width / 2, grip2.y + grip2.height / 2)
  await page.mouse.down()
  await page.mouse.move(third2.x + third2.width / 2, third2.y + third2.height / 2, { steps: 14 })
  await page.waitForTimeout(80)
  const expectedOrder = await host.getAttribute('data-projected-order')

  await page.mouse.up()
  // Immediately observe genuine 'settling' phase while overlay glides to destination slot
  const settleObserved = await page.evaluate(() => ({
    phase: document.querySelector('[data-testid="workflow-pinned"] .wfc-grid-host')?.getAttribute('data-drag-phase'),
    overlayCount: document.querySelectorAll('.wfc-drag-overlay').length,
  }))
  assert.equal(settleObserved.phase, 'settling', 'Expected genuine settling phase immediately after mouseup')
  assert.equal(settleObserved.overlayCount, 1, 'Overlay must stay mounted during settling animation')

  await page.waitForTimeout(320)
  assert.equal(await overlay.count(), 0, 'Overlay must be destroyed after settling')
  assert.equal(await host.getAttribute('data-drag-phase'), 'idle')
  assert.equal(await host.getAttribute('data-projected-order'), expectedOrder)

  // Save & reload
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await page.getByRole('button', { name: '自定义工作台', exact: true }).waitFor()
  await page.reload()
  await pinnedSection.locator('[data-drag-id="billing"]').waitFor()
  const persistedOrder = await host.getAttribute('data-projected-order')
  assert.equal(persistedOrder, expectedOrder)

  // 3. Narrow viewport (1024x768) drag check
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.getByRole('button', { name: '自定义工作台', exact: true }).click()
  const narrowGrip = await pinnedSection.locator('[data-drag-id="billing"] .workflow-grip').boundingBox()
  const narrowTarget = await pinnedSection.locator('[data-drag-id="hague"]').boundingBox()
  await page.mouse.move(narrowGrip.x + narrowGrip.width / 2, narrowGrip.y + narrowGrip.height / 2)
  await page.mouse.down()
  await page.mouse.move(narrowTarget.x + narrowTarget.width / 2, narrowTarget.y + narrowTarget.height / 2, { steps: 10 })
  await page.waitForTimeout(60)
  await page.mouse.up()
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: '取消编辑', exact: true }).click()

  const longTasks = await page.evaluate(() => window.__dragLongTasks)
  await writeFile(
    path.join(output, 'report.json'),
    JSON.stringify({ ok: true, expectedOrder, persistedOrder, longTasksCount: longTasks.length, maxLongTaskMs: Math.max(0, ...longTasks) }, null, 2)
  )
  console.log('Real-time 2D drag E2E passed:', { expectedOrder, persistedOrder, longTasksCount: longTasks.length })
} finally {
  await context.close()
}
