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
      const previousMax = Number(await rail.getAttribute('aria-valuemax'))
      await activePane.getByRole('button', { name: '展开更多条件' }).click()
      await page.waitForFunction(previous => {
        const scrollbar = document.querySelector('.workspace-scrollbar')
        return Number(scrollbar?.getAttribute('aria-valuemax')) > previous
      }, previousMax)
      await rail.press('End')
      await assertAtBottom(workflow, 'End after expanding filters')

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

  console.log('Workflow scroll passed: PCT notices, billing, Jihua')
} finally {
  await context.close()
}
