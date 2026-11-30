import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  ignoreDefaultArgs: ['--hide-scrollbars'],
  viewport: { width: 1440, height: 700 },
  args: [`--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`]
})

try {
  const worker = await extensionWorker(context)
  const page = await context.newPage()
  await gotoWithRetry(page, `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`)
  const workspace = page.locator('.workspace')
  const rail = page.getByRole('scrollbar', { name: '工作区垂直滚动' })
  const activePane = page.locator('.route-pane:not(.is-hidden-pane)')

  async function assertAtBottom(workflow, method) {
    const { remaining, footerVisible } = await workspace.evaluate(el => ({
      remaining: el.scrollHeight - el.clientHeight - el.scrollTop,
      footerVisible: el.querySelector('.site-foot').getBoundingClientRect().bottom <=
        el.getBoundingClientRect().top + el.clientHeight + 1
    }))
    assert.ok(remaining <= 1 && footerVisible, `${workflow}: ${method} left ${remaining}px below the viewport`)
  }

  for (const workflow of ['pct-notice-workflow-card', 'billing-workflow-card', 'jihua-upload-card']) {
    await page.locator(`.${workflow} .sea-action-primary`).click()
    await activePane.locator('.workflow-use:visible').waitFor()
    await workspace.evaluate(el => { el.scrollTop = 0 })
    const { x, y, bottom } = await workspace.evaluate(el => {
      const rect = el.getBoundingClientRect()
      const gutter = el.offsetWidth - el.clientWidth
      const thumbHeight = el.clientHeight ** 2 / el.scrollHeight
      return { x: rect.right - gutter / 2, y: rect.top + thumbHeight / 2, bottom: rect.top + el.clientHeight }
    })
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y + 50, { steps: 4 })
    await page.mouse.move(x - 170, bottom - 2, { steps: 12 })
    await page.mouse.up()
    await page.evaluate(() => new Promise(requestAnimationFrame))
    await assertAtBottom(workflow, 'dragging diagonally off the rail')

    await rail.press('Home')
    assert.equal(await workspace.evaluate(el => el.scrollTop), 0)
    await rail.press('End')
    await assertAtBottom(workflow, 'End')

    await rail.press('Home')
    await rail.hover()
    await page.mouse.wheel(0, 5000)
    await page.waitForFunction(() => {
      const el = document.querySelector('.workspace')
      return el.scrollHeight - el.clientHeight - el.scrollTop <= 1
    })
    await assertAtBottom(workflow, 'wheel over the rail')

    if (workflow === 'billing-workflow-card') {
      const resizeReads = await workspace.evaluate(async el => {
        const fields = ['clientHeight', 'clientWidth', 'offsetWidth', 'scrollHeight']
        const max = el.scrollHeight - el.clientHeight
        let reads = 0
        for (const field of fields) {
          const prototype = field === 'offsetWidth' ? HTMLElement.prototype : Element.prototype
          const { get } = Object.getOwnPropertyDescriptor(prototype, field)
          Object.defineProperty(el, field, {
            configurable: true,
            get() {
              reads++
              return get.call(this)
            }
          })
        }
        try {
          for (let frame = 0; frame < 32; frame++) {
            await new Promise(requestAnimationFrame)
            el.scrollTo({ top: max * (1 - Math.abs(frame % 8 / 4 - 1)) })
          }
          await new Promise(requestAnimationFrame)
          return reads
        } finally {
          for (const field of fields) delete el[field]
        }
      })
      assert.ok(resizeReads < 16, `steady billing scroll repeatedly measured layout (${resizeReads} reads)`)
    }

    if (workflow === 'pct-notice-workflow-card') {
      await activePane.getByText('第一申请人行政区划', { exact: true }).waitFor()

      await rail.press('Home')
      const thumb = rail.locator('.workspace-scrollbar-thumb')
      await page.waitForFunction(() => document.querySelector('.workspace-scrollbar')?.getAttribute('aria-valuenow') === '0')
      const thumbRect = await thumb.boundingBox()
      const railRect = await rail.boundingBox()
      await page.mouse.move(x, thumbRect.y + thumbRect.height - 1)
      await page.mouse.down()
      await page.mouse.move(x - 170, railRect.y + railRect.height - 1)
      await page.mouse.up()
      await assertAtBottom(workflow, 'dragging from the lower edge of the thumb')
    }

    await activePane.locator('.workflow-back-btn:visible').click()
  }

  await page.locator('.fee-reduce-workflow-card .sea-action-primary').click()
  const volumes = activePane.getByRole('textbox', { name: '我方文号' })
  await volumes.fill(Array.from({ length: 1848 }, (_, index) => `PE${26115584 + index}CND`).join('\n'))
  const scrollbarCursors = await volumes.evaluate(el =>
    ['::-webkit-scrollbar', '::-webkit-scrollbar-track', '::-webkit-scrollbar-thumb'].map(part =>
      getComputedStyle(el, part).cursor))
  assert.deepEqual(scrollbarCursors, ['default', 'default', 'default'],
    'the case-number scrollbar should show the arrow cursor')
  assert.equal(await volumes.evaluate(el => getComputedStyle(el).cursor), 'text',
    'the case-number input should keep the text cursor')
  await volumes.evaluate(el => { el.scrollTop = 0 })
  const { x, y, width } = await volumes.boundingBox()
  const thumbX = x + width - 8
  await page.mouse.move(thumbX, y + 12)
  await page.mouse.down()
  await page.mouse.move(thumbX, y + 72, { steps: 6 })
  await page.mouse.up()
  await page.evaluate(() => new Promise(requestAnimationFrame))
  assert.ok(await volumes.evaluate(el => el.scrollTop > el.clientHeight * 5),
    'the case-number thumb should remain draggable with 1848 lines')

  console.log('Workflow scroll passed: PCT notices, billing, Jihua, fee reduction')
} finally {
  await context.close()
}
