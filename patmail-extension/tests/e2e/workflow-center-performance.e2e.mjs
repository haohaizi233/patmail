import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir, reportsDir } from './support/paths.mjs'

const reportDir = path.join(reportsDir, 'workflow-center-v3')
await mkdir(reportDir, { recursive: true })
const baseline = process.env.PATMAIL_BASELINE_DIST
const sizes = [13, 50, 100, 200, 500]
const p95 = samples => samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]

async function sample(dist, isBaseline) {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--enable-precise-memory-info']
  })
  await context.route(/^https?:/, route => route.abort())
  try {
    const worker = await extensionWorker(context)
    const url = `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`
    const page = await context.newPage()
    await page.addInitScript(() => {
      window.longTasks = []
      window.webglInit = 0
      const getContext = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function(type, ...options) {
        if (type === 'webgl' || type === 'webgl2') window.webglInit++
        return getContext.call(this, type, ...options)
      }
      new PerformanceObserver(list => window.longTasks.push(...list.getEntries().map(entry => entry.duration)))
        .observe({ type: 'longtask', buffered: true })
    })
    await gotoWithRetry(page, url)
    const metrics = []
    for (const size of sizes) {
      const workflowId = index => `perf-${index}`
      await page.evaluate(({ size, custom }) => chrome.storage.local.set({ 'patmail.workflowCatalog.v1': {
        workflows: Array.from({ length: size - 13 }, (_, index) => ({
          id: custom[index], label: `Perf ${index} 专案`, summary: '仅用于测量的模拟目录',
          steps: [], workspace: { categoryId: 'official-transfer', customerNames: ['合成客户'], aliases: ['Scale'] }
        }))
      } }), { size, custom: Array.from({ length: size - 13 }, (_, index) => workflowId(index)) })
      console.log(`${isBaseline ? 'baseline' : 'v3'} · ${size} workflows`)
      const loadStarted = performance.now()
      await page.reload()
      const initial = isBaseline ? 'article[data-workflow-id]' : '[data-category-id]'
      await page.locator(initial).first().waitFor()
      const firstVisibleMs = performance.now() - loadStarted
      const initialCounters = await page.evaluate(() => ({
        domNodes: document.querySelectorAll('*').length,
        heapBytes: performance.memory?.usedJSHeapSize ?? null,
        canvasCount: document.querySelectorAll('canvas').length,
        webglInit: window.webglInit
      }))
      assert.equal(initialCounters.canvasCount, 0)
      assert.equal(initialCounters.webglInit, 0)

      const categorySamples = []
      if (!isBaseline) {
        const category = page.locator('[data-category-id="official-transfer"]')
        for (let index = 0; index < (size === 500 ? 50 : 5); index++) {
          categorySamples.push(await category.evaluate(async element => {
            const start = performance.now()
            element.click()
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            return performance.now() - start
          }))
          await page.getByRole('button', { name: '返回工作台' }).click()
        }
        await page.getByRole('button', { name: '全部工具' }).click()
      }
      await page.waitForFunction(({ size, isBaseline }) => isBaseline
        ? document.querySelectorAll('article[data-workflow-id]').length === size
        : [...document.querySelectorAll('[data-workflow-result-total]')]
            .reduce((total, grid) => total + Number(grid.dataset.workflowResultTotal), 0) === size, { size, isBaseline })
      const input = page.getByRole('searchbox', { name: '搜索工作流' })
      const searchSamples = []
      for (let index = 0; index < 20; index++) {
        const query = index % 2 ? (size > 13 ? 'Perf' : 'PCT') : (size > 13 ? `Perf ${size - 14} 专案` : 'PCT 官文')
        searchSamples.push(await input.evaluate(async (element, query) => {
          const start = performance.now()
          element.value = query
          element.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          return performance.now() - start
        }, query))
        const count = await page.locator('article[data-workflow-id]').count()
        assert.ok(count > 0 && count < size)
        if (!isBaseline) assert.ok(count <= 12)
      }
      const finalCounters = await page.evaluate(() => ({
        domNodes: document.querySelectorAll('*').length,
        heapBytes: performance.memory?.usedJSHeapSize ?? null,
        canvasCount: document.querySelectorAll('canvas').length,
        webglInit: window.webglInit, longTasks: window.longTasks.length,
        longestTaskMs: Math.max(0, ...window.longTasks)
      }))
      assert.equal(finalCounters.canvasCount, 0)
      assert.equal(finalCounters.webglInit, 0)
      if (!isBaseline) {
        await page.getByRole('button', { name: '我的工作台', exact: true }).click()
        await page.waitForTimeout(120)
      }
      metrics.push({ size, firstVisibleMs, categoryP95Ms: categorySamples.length ? p95(categorySamples) : null,
        searchP95Ms: p95(searchSamples), initialCounters, finalCounters })
    }
    return { browserVersion: context.browser()?.version() ?? await page.evaluate(() => navigator.userAgent), metrics }
  } finally {
    await context.close()
  }
}

const before = baseline ? await sample(baseline, true) : null
const after = await sample(distDir, false)
const report = {
  mode: 'static', viewport: '1440x900', os: os.release(), cpu: os.cpus()[0]?.model,
  methodology: 'First visible includes Playwright reload/wait. Category and search measure from dispatched event to two animation frames, including DOM and browser frame scheduling. Heap is an instantaneous sample.',
  before, after
}
await writeFile(path.join(reportDir, 'performance.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
