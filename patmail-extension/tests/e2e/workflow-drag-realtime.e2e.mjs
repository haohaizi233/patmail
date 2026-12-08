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
  args: [`--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`],
})

await context.route(/^https?:/, route => route.abort())

try {
  const worker = await extensionWorker(context)
  const url = `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`
  const page = await context.newPage()
  await gotoWithRetry(page, url)
  await page.getByRole('button', { name: '自定义工作台', exact: true }).waitFor()

  // Seed 4 pinned workflows so we have a multi-card grid to drag in real time
  await page.getByRole('button', { name: '全部工具', exact: true }).click()
  for (const title of ['海牙新申请', '季华实验室-文件导入', '请款', 'PCT官文下载上传']) {
    await page.getByRole('button', { name: `置顶${title}`, exact: true }).click()
  }
  await page.getByRole('button', { name: '我的工作台', exact: true }).click()
  const pinnedSection = page.getByTestId('workflow-pinned')
  await pinnedSection.locator('[data-drag-id="hague"]').waitFor()
  await page.getByRole('button', { name: '自定义工作台', exact: true }).click()

  const host = pinnedSection.locator('.wfc-grid-host')
  const firstGrip = pinnedSection.locator('[data-drag-id="hague"] .workflow-grip')
  const thirdCard = pinnedSection.locator('[data-drag-id="billing"]')
  const gripBox = await firstGrip.boundingBox()
  const targetBox = await thirdCard.boundingBox()
  assert.ok(gripBox && targetBox)

  const beforeStorage = await page.evaluate(async () => {
    const all = await chrome.storage.local.get(null)
    return JSON.stringify(all)
  })

  // Real pointer drag WITHOUT releasing mouse yet
  await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 12 })
  await page.waitForTimeout(80)

  // Assert BEFORE mouse.up:
  // 1. Drag phase is 'dragging'
  assert.equal(await host.getAttribute('data-drag-phase'), 'dragging')
  // 2. Overlay exists and is visible
  assert.equal(await page.locator('.wfc-drag-overlay').count(), 1)
  // 3. projectedOrder already moved 'hague' before mouse.up!
  const midProjected = await host.getAttribute('data-projected-order')
  assert.notEqual(midProjected?.split(',')[0], 'hague', `Expected hague to move mid-drag, got ${midProjected}`)
  // 4. Persisted storage NOT mutated during drag
  const midStorage = await page.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)))
  assert.equal(midStorage, beforeStorage, 'Storage must not be written during drag')

  await page.screenshot({ path: path.join(output, '01-mid-drag-overlay.png') })

  // Test Escape cancel rolls back
  await page.keyboard.press('Escape')
  await page.waitForTimeout(40)
  assert.equal(await page.locator('.wfc-drag-overlay').count(), 0)
  assert.equal((await host.getAttribute('data-projected-order'))?.split(',')[0], 'hague')

  // Drag again and release mouse to commit to edit draft
  const gripBox2 = await firstGrip.boundingBox()
  const targetBox2 = await thirdCard.boundingBox()
  await page.mouse.move(gripBox2.x + gripBox2.width / 2, gripBox2.y + gripBox2.height / 2)
  await page.mouse.down()
  await page.mouse.move(targetBox2.x + targetBox2.width / 2, targetBox2.y + targetBox2.height / 2, { steps: 12 })
  await page.waitForTimeout(80)
  const expectedOrder = await host.getAttribute('data-projected-order')
  await page.mouse.up()
  await page.waitForTimeout(60)

  assert.equal(await page.locator('.wfc-drag-overlay').count(), 0)
  assert.equal(await host.getAttribute('data-projected-order'), expectedOrder)

  // Save & reload to verify persistence
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await page.getByRole('button', { name: '自定义工作台', exact: true }).waitFor()
  await page.reload()
  await page.getByTestId('workflow-pinned').locator('[data-drag-id="billing"]').waitFor()
  const persistedOrder = await page.getByTestId('workflow-pinned').locator('.wfc-grid-host').getAttribute('data-projected-order')
  assert.equal(persistedOrder, expectedOrder)

  await writeFile(path.join(output, 'report.json'), JSON.stringify({ ok: true, expectedOrder, persistedOrder }, null, 2))
  console.log('Real-time 2D drag E2E passed:', expectedOrder)
} finally {
  await context.close()
}
