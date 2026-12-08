import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir, reportsDir } from './support/paths.mjs'

const output = path.join(reportsDir, 'workflow-nav-flicker')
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
  await gotoWithRetry(page, url)
  await page.getByRole('button', { name: '自定义工作台', exact: true }).waitFor()

  const navOrder = ['workspace', 'classic', 'all', 'favorites']
  const baseline = await page.evaluate(ids => {
    window.__navNodes = ids.map(id => document.querySelector(`[data-nav-id="${id}"]`))
    return window.__navNodes.map(el => {
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return { left: r.left, top: r.top, width: r.width, height: r.height, fontWeight: cs.fontWeight }
    })
  }, navOrder)
  assert.equal(baseline.length, 4)

  const frameReports = []
  for (let round = 0; round < 100; round += 1) {
    const targetId = navOrder[round % 4]
    const result = await page.evaluate(async id => {
      const btn = document.querySelector(`[data-nav-id="${id}"]`)
      const frames = []
      let running = true
      const sample = () => {
        const nodes = window.__navNodes
        const sameDom = nodes.every((n, i) => n === document.querySelectorAll('.wfc-nav-btn')[i])
        const activeIds = nodes.filter(n => n.getAttribute('aria-current') === 'page').map(n => n.dataset.navId)
        const rects = nodes.map(n => {
          const r = n.getBoundingClientRect()
          const cs = getComputedStyle(n)
          return {
            left: r.left, top: r.top, width: r.width, height: r.height,
            opacity: cs.opacity, visibility: cs.visibility, fontWeight: cs.fontWeight,
          }
        })
        frames.push({ sameDom, activeIds, rects, canvasCount: document.querySelectorAll('canvas').length })
        if (running) requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
      btn.click()
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))
      running = false
      return frames
    }, targetId)

    for (const frame of result) {
      assert.equal(frame.sameDom, true, `Nav DOM recreated at round ${round}`)
      assert.equal(frame.activeIds.length, 1, `Expected exactly 1 active nav button, got ${frame.activeIds}`)
      assert.equal(frame.canvasCount, 0, 'Unexpected WebGL canvas initialization in static mode')
      frame.rects.forEach((r, idx) => {
        assert.equal(r.opacity, '1')
        assert.equal(r.visibility, 'visible')
        assert.ok(Math.abs(r.width - baseline[idx].width) <= 0.5, `Width shifted at round ${round} btn ${idx}: ${r.width} vs ${baseline[idx].width}`)
        assert.ok(Math.abs(r.height - baseline[idx].height) <= 0.5, `Height shifted at round ${round} btn ${idx}`)
        assert.ok(Math.abs(r.left - baseline[idx].left) <= 0.5, `Left shifted at round ${round} btn ${idx}: ${r.left} vs ${baseline[idx].left}`)
      })
    }
    if (round < 4) frameReports.push({ round, targetId, frames: result })
  }

  // Verify rapid consecutive clicks settle on the final clicked tab without bouncing back
  await page.evaluate(() => {
    document.querySelector('[data-nav-id="classic"]')?.click()
    document.querySelector('[data-nav-id="all"]')?.click()
    document.querySelector('[data-nav-id="favorites"]')?.click()
  })
  await page.waitForTimeout(80)
  const finalActive = await page.locator('.wfc-nav-btn[aria-current="page"]').getAttribute('data-nav-id')
  assert.equal(finalActive, 'favorites')

  await writeFile(path.join(output, 'nav-flicker-report.json'), JSON.stringify({ ok: true, switches: 100, baseline, sampleFrames: frameReports }, null, 2))
  console.log('Navigation flicker E2E passed: 100 alternating switches with 0 DOM rebuilds and <= 0.5px rect delta.')
} finally {
  await context.close()
}
