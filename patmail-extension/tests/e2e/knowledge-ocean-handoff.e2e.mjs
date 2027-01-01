// Real-entry E2E verification for Phase 14.6-R:
// Complete demo story (A0 pure-inspect negative + input-only confirm, 4-step tableText chain,
// Chinese binding sentences, non-zero visible rects after fonts.ready, auto-select located step-2,
// editable draft/step titles, live diagnostics, 5 evidence screenshots, low-res 1280x720 +
// reduced-motion, blocked review, real chrome.storage account-switch wipe, zero-persistence audit,
// and 20-iteration split performance measurements).
// Runs against clean production dist / dist-chrome108 (zero E2E test hooks).

import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker } from './support/browser.mjs'
import { distDir, tmpPath } from './support/paths.mjs'

const SENTINEL = 'SENTINEL_HANDOFF_146'
const SENTINEL_TITLE = 'SENTINEL_HANDOFF_146_TITLE'
const SENTINEL_STEP = 'SENTINEL_HANDOFF_146_STEP'
const BUILD_TARGET = process.env.PATMAIL_BUILD_TARGET || 'default'
const SCREENSHOT_DIR = join(process.cwd(), '..', 'artifacts', 'knowledge-ocean', 'phase14-6', 'screenshots')

function nearestRankPercentile(samples, p) {
  if (!samples.length) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(3))
}

function summarize(samples) {
  return {
    n: samples.length,
    p50: nearestRankPercentile(samples, 0.5),
    p95: nearestRankPercentile(samples, 0.95),
    max: samples.length ? Number(Math.max(...samples).toFixed(3)) : 0,
  }
}

async function getExtensionUrl(context) {
  const sw = await extensionWorker(context)
  const extId = new URL(sw.url()).host
  return `chrome-extension://${extId}/app.html#/workflow`
}

async function openExplorerFromWorkflowPage(page) {
  const btn = page.getByTestId('ko-enter-explorer').or(page.getByRole('button', { name: /探索知识海洋|知识海洋探索/ })).first()
  await btn.waitFor({ state: 'visible', timeout: 15000 })
  await btn.click()
  await page.getByTestId('ko-explorer-root').waitFor({ state: 'visible', timeout: 15000 })
}

async function auditZeroPersistence(page) {
  const audit = await page.evaluate(
    async ({ sentinel, sentinelTitle, sentinelStep }) => {
      const needles = [sentinel, sentinelTitle, sentinelStep, 'ko-temp-']
      const containsAny = text => needles.some(n => text.includes(n))

      const lsHits = []
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i)
        const v = k ? localStorage.getItem(k) || '' : ''
        if (containsAny(v)) lsHits.push(k)
      }

      const csHits = []
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        const all = await chrome.storage.local.get(null)
        for (const [k, v] of Object.entries(all || {})) {
          if (containsAny(JSON.stringify(v))) csHits.push(k)
        }
      }

      const idbHits = []
      if (indexedDB?.databases) {
        const dbs = await indexedDB.databases()
        for (const info of dbs) {
          if (!info.name) continue
          try {
            const req = indexedDB.open(info.name)
            const db = await new Promise((resolve, reject) => {
              req.onsuccess = () => resolve(req.result)
              req.onerror = () => reject(req.error)
            })
            for (const storeName of Array.from(db.objectStoreNames)) {
              const tx = db.transaction(storeName, 'readonly')
              const store = tx.objectStore(storeName)
              const allReq = store.getAll()
              const rows = await new Promise(resolve => {
                allReq.onsuccess = () => resolve(allReq.result || [])
                allReq.onerror = () => resolve([])
              })
              if (containsAny(JSON.stringify(rows))) {
                idbHits.push(`${info.name}.${storeName}`)
              }
            }
            db.close()
          } catch {
            // ignore unreadable db
          }
        }
      }

      const urlHit = containsAny(window.location.href)
      return { lsHits, csHits, idbHits, urlHit }
    },
    { sentinel: SENTINEL, sentinelTitle: SENTINEL_TITLE, sentinelStep: SENTINEL_STEP },
  )

  assert.deepEqual(audit.lsHits, [], `localStorage leaked sentinel/ko-temp-: ${audit.lsHits.join(',')}`)
  assert.deepEqual(audit.csHits, [], `chrome.storage.local leaked sentinel/ko-temp-: ${audit.csHits.join(',')}`)
  assert.deepEqual(audit.idbHits, [], `IndexedDB leaked sentinel/ko-temp-: ${audit.idbHits.join(',')}`)
  assert.equal(audit.urlHit, false, 'URL leaked sentinel/ko-temp-')
}

async function run() {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const userDataDir = tmpPath('ko-handoff-profile')
  mkdirSync(userDataDir, { recursive: true })

  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1366, height: 768 },
    args: [
      `--disable-extensions-except=${distDir}`,
      `--load-extension=${distDir}`,
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader-webgl',
      '--enable-unsafe-swiftshader',
    ],
  })

  try {
    const extUrl = await getExtensionUrl(context)
    const page = await context.newPage()
    const consoleErrors = []
    page.on('pageerror', err => consoleErrors.push(`pageerror: ${err.message}`))

    // T01: Default OFF (only composition enabled -> handoff button MUST be hidden)
    await page.goto(extUrl, { waitUntil: 'domcontentloaded' })
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
      localStorage.removeItem('patmail.knowledgeOcean.handoff.enabled')
      localStorage.removeItem('patmail.knowledgeOcean.handoff.disabled')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await openExplorerFromWorkflowPage(page)
    await page.getByTestId('ko-sidebar-tab-capabilities').click()
    await page.getByTestId('ko-composition-add-file.parse-table').click()
    assert.equal(await page.getByTestId('ko-composition-open-handoff').count(), 0, 'handoff button must be hidden when default OFF')

    // Enable handoff gate and reload
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })

    // A0 pure-inspect negative check: view ports with 0 edits -> top back returns cleanly with 0 dialogs
    await openExplorerFromWorkflowPage(page)
    await page.getByTestId('ko-sidebar-tab-capabilities').click()
    await page.getByTestId('ko-composition-inspect-file.parse-table').click()
    await page.getByTestId('ko-composition-handoff-disabled-reason').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('ko-back-workbench').click()
    assert.equal(await page.getByTestId('ko-composition-exit-confirm').count(), 0, 'pure inspect must NOT show exit confirm')
    await page.getByTestId('ko-explorer-root').waitFor({ state: 'hidden', timeout: 5000 })

    // A0: 0-step input-only draft triggers exit confirmation on top 返回工作台
    await openExplorerFromWorkflowPage(page)
    await page.getByTestId('ko-sidebar-tab-capabilities').click()
    await page.getByTestId('ko-composition-inspect-file.parse-table').click()
    await page.getByTestId('ko-composition-input-name').fill('tableText')
    await page.getByTestId('ko-composition-add-input').click()
    await page.getByTestId('ko-back-workbench').click()
    await page.getByTestId('ko-composition-exit-confirm').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('ko-composition-continue-edit').click()
    assert.equal(await page.getByTestId('ko-explorer-root').isVisible(), true)

    // Build 4-step pure chain: file.parse-table -> data.filter-records -> data.deduplicate-records -> excel.export-sheet
    await page.getByTestId('ko-composition-add-file.parse-table').click()
    await page.getByTestId('ko-composition-bind-parse-table-1-rawText-input-tableText').click()

    await page.getByTestId('ko-composition-add-data.filter-records').click()
    await page.getByTestId('ko-composition-trial-source').selectOption('parse-table-1::records')
    await page.getByTestId('ko-composition-trial-target').selectOption('records')
    await page.getByTestId('ko-composition-trial-apply').click()
    await page.getByTestId('ko-composition-confirm-connect').click()

    await page.getByTestId('ko-composition-add-data.deduplicate-records').click()
    await page.getByTestId('ko-composition-trial-source').selectOption('filter-records-1::records')
    await page.getByTestId('ko-composition-trial-target').selectOption('records')
    await page.getByTestId('ko-composition-trial-apply').click()
    await page.getByTestId('ko-composition-confirm-connect').click()

    await page.getByTestId('ko-composition-add-excel.export-sheet').click()
    await page.getByTestId('ko-composition-trial-source').selectOption('deduplicate-records-1::records')
    await page.getByTestId('ko-composition-trial-target').selectOption('records')
    await page.getByTestId('ko-composition-trial-apply').click()
    await page.getByTestId('ko-composition-confirm-connect').click()

    // Open review drawer & verify Chinese summary, counts, fonts & non-zero rects
    const openHandoffBtn = page.getByTestId('ko-composition-open-handoff')
    await openHandoffBtn.waitFor({ state: 'visible' })
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible', timeout: 5000 })

    await page.evaluate(() => document.fonts.ready)
    const statusText = await page.getByTestId('ko-handoff-status-grid').innerText()
    assert.ok(statusText.includes('已通过结构检查'), `Expected 已通过结构检查 in ${statusText}`)
    assert.ok(statusText.includes('否'), `Expected 已保存/可执行 否 in ${statusText}`)

    const countsText = await page.getByTestId('ko-handoff-counts').innerText()
    assert.ok(countsText.includes('4 个步骤 · 3 条连接 · 1 个输入'), `Expected summary counts line, got: ${countsText}`)

    const stepsText = await page.getByTestId('ko-handoff-steps').innerText()
    assert.ok(stepsText.includes('第 2 步'), `Expected Chinese step binding sentence, got: ${stepsText}`)

    // Verify non-zero bounding box of review panel counts & steps (no 0x0 text collapse)
    const countsBox = await page.getByTestId('ko-handoff-counts').boundingBox()
    assert.ok(countsBox && countsBox.width > 50 && countsBox.height > 10, `ko-handoff-counts collapsed: ${JSON.stringify(countsBox)}`)

    // Screenshot 1: Review drawer at 1366x768
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-review-${BUILD_TARGET}-1366.png`) })

    // Verify Esc closes only review drawer (1 layer)
    await page.keyboard.press('Escape')
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'hidden', timeout: 3000 })
    assert.equal(await page.getByTestId('ko-composition-bar').isVisible(), true)

    // Re-open review drawer, locate step 2 (data.filter-records), confirm, submit -> MUST auto-select step-2!
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
    const locateBtns = page.getByTestId('ko-handoff-steps').getByRole('button', { name: '定位步骤' })
    await locateBtns.nth(1).click()
    const heldStepAfterLocate = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.compositionHeldStepId ?? null)
    assert.equal(heldStepAfterLocate, 'filter-records-1', `Expected located step to be filter-records-1, got ${heldStepAfterLocate}`)

    const submitBtn = page.getByTestId('ko-handoff-submit')
    assert.equal(await submitBtn.isDisabled(), true, 'submit must stay disabled until human confirms')
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    assert.equal(await submitBtn.isDisabled(), false)
    await submitBtn.click()

    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible', timeout: 8000 })

    // Verify auto-selection of located step-2
    const step2Classes = await page.getByTestId('workflow-handoff-step-step-2').getAttribute('class')
    assert.ok(step2Classes?.includes('on'), `Expected step-2 to be auto-selected after locate, got class=${step2Classes}`)

    // Verify permanent banner & absence of Save/Run/JSON
    const bannerText = await page.getByTestId('workflow-handoff-banner').innerText()
    assert.ok(bannerText.includes('来自知识海洋 · 仅本次会话 · 未保存 · 未执行'))
    assert.equal(await page.getByRole('button', { name: /JSON 高级模式/ }).count(), 0)
    assert.equal(await page.getByRole('button', { name: /立即运行工作流/ }).count(), 0)
    assert.equal(await page.getByRole('button', { name: /保存/ }).count(), 0)

    // Edit temp draft title, step title, and filter field with unique sentinels
    await page.getByTestId('workflow-handoff-title-input').fill(SENTINEL_TITLE)
    await page.getByTestId('workflow-handoff-step-title-input').fill(SENTINEL_STEP)
    await page.getByTestId('wfc-param-const-field').fill(SENTINEL)

    // Wait 500ms (>120ms desk debounce) and verify live diagnostic recomputation
    await page.waitForTimeout(500)
    const pillText = await page.getByTestId('wfc-handoff-status-pill').innerText()
    assert.ok(pillText.includes('未保存 · 未执行'), `Expected unsaved/non-executable pill, got: ${pillText}`)
    const diagText = await page.getByTestId('wfc-handoff-diag-list').innerText()
    assert.ok(diagText.includes(SENTINEL), `Expected live diagnostic list to mention ${SENTINEL}, got: ${diagText}`)

    // Screenshot 3: Temporary editor at 1366x768
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-temp-editor-${BUILD_TARGET}-1366.png`) })

    // Geometry checks at 1280x720, 1366x768, 1920x1080
    for (const vp of [
      { width: 1280, height: 720 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(vp)
      const box = await page.getByTestId('workflow-handoff-banner').boundingBox()
      assert.ok(box && box.width > 200 && box.x >= 0 && box.x + box.width <= vp.width + 2, `banner clipped at ${vp.width}x${vp.height}`)
    }
    await page.setViewportSize({ width: 1366, height: 768 })

    // Click back -> dirty exit confirm dialog appears with exact phrasing
    await page.getByTestId('workflow-handoff-back').click()
    await page.getByTestId('workflow-handoff-exit-confirm').waitFor({ state: 'visible' })
    const exitText = await page.getByTestId('workflow-handoff-exit-confirm').innerText()
    assert.ok(exitText.includes('放弃临时编辑并返回原预演？原预演会保留，在这里的修改将丢失。'))
    await page.getByTestId('workflow-handoff-keep-editing').click()
    assert.equal(await page.getByTestId('workflow-handoff-editor').isVisible(), true)

    // Discard and return to preserved ocean preview
    await page.getByTestId('workflow-handoff-back').click()
    await page.getByTestId('workflow-handoff-discard-exit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden' })
    assert.equal(await page.getByTestId('ko-explorer-root').isVisible(), true)
    assert.equal(await page.getByTestId('ko-composition-bar').isVisible(), true)

    // Screenshot 4: Returned to ocean preview with original 4-step path intact
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-returned-ocean-${BUILD_TARGET}-1366.png`) })

    // Low-res 1280x720 + reduced motion check & Screenshot 5
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.waitForTimeout(200)
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-lowres-${BUILD_TARGET}-1280x720.png`) })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.setViewportSize({ width: 1366, height: 768 })

    // Zero-persistence audit BEFORE account-switch wipe
    await auditZeroPersistence(page)

    // T06: Adding readonly capability blocks handoff submit + Screenshot 2 (blocked)
    await page.getByTestId('ko-composition-add-easy.query-records').click()
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
    assert.equal(await page.getByTestId('ko-handoff-submit').isDisabled(), true, 'readonly cap must block submit')
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-blocked-${BUILD_TARGET}-1366.png`) })
    await page.getByTestId('ko-handoff-close').click()
    await page.getByTestId('ko-composition-remove-query-records-1').click()

    // 20-iteration warm review-open + open-temp-editor + return-to-ocean perf & resource stability loop
    const warmReviewOpenMs = []
    const handoffOpenEditorMs = []
    const handoffReturnOceanMs = []
    const resourcesBefore = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.trackedResources ?? 0)
    for (let i = 0; i < 20; i += 1) {
      const tW = performance.now()
      await openHandoffBtn.click()
      await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
      warmReviewOpenMs.push(performance.now() - tW)

      await page.getByTestId('ko-handoff-confirm-checkbox').check()
      const tO = performance.now()
      await page.getByTestId('ko-handoff-submit').click()
      await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible' })
      handoffOpenEditorMs.push(performance.now() - tO)

      const tR = performance.now()
      await page.getByTestId('workflow-handoff-back').click()
      await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden' })
      handoffReturnOceanMs.push(performance.now() - tR)
    }
    const resourcesAfter = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.trackedResources ?? 0)
    assert.ok(resourcesAfter <= resourcesBefore, `trackedResources leaked across 20 cycles: ${resourcesBefore} -> ${resourcesAfter}`)

    // T16: Real chrome.storage.local account-switch wipe (no confirm!)
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    await page.getByTestId('ko-handoff-submit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible' })
    await page.evaluate(async () => {
      await chrome.storage.local.set({ patmail_telemetry_scope_epoch_v1: Date.now() })
    })
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden', timeout: 5000 })

    // Final zero-persistence audit
    await auditZeroPersistence(page)

    // 20-iteration split cold open measurement (page load + enter ocean)
    const coldPageLoadMs = []
    const coldEnterOceanMs = []
    for (let i = 0; i < 20; i += 1) {
      const p2 = await context.newPage()
      await p2.setViewportSize({ width: 1366, height: 768 })
      const tP = performance.now()
      await p2.goto(extUrl, { waitUntil: 'domcontentloaded' })
      const enterBtn = p2.getByTestId('ko-enter-explorer').or(p2.getByRole('button', { name: /探索知识海洋|知识海洋探索/ })).first()
      await enterBtn.waitFor({ state: 'visible', timeout: 15000 })
      coldPageLoadMs.push(performance.now() - tP)

      const tE = performance.now()
      await enterBtn.click()
      await p2.getByTestId('ko-explorer-root').waitFor({ state: 'visible', timeout: 15000 })
      coldEnterOceanMs.push(performance.now() - tE)
      await p2.close()
    }

    assert.deepEqual(consoleErrors, [], `Unexpected page errors: ${consoleErrors.join('; ')}`)

    const metrics = {
      buildTarget: BUILD_TARGET,
      coldPageLoad: summarize(coldPageLoadMs),
      coldEnterOcean: summarize(coldEnterOceanMs),
      warmReviewOpen: summarize(warmReviewOpenMs),
      handoffOpenEditor: summarize(handoffOpenEditorMs),
      handoffReturnOcean: summarize(handoffReturnOceanMs),
      resourcesBefore,
      resourcesAfter,
      zeroPersistence: true,
      consoleErrors: consoleErrors.length,
    }
    const outPath = join(os.tmpdir(), `patmail-ko-handoff-metrics-${BUILD_TARGET}.json`)
    writeFileSync(outPath, JSON.stringify(metrics, null, 2))
    console.log(`[ko-handoff-e2e] PASS (${BUILD_TARGET}): ${JSON.stringify(metrics)}`)
  } finally {
    await context.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
}

run().catch(err => {
  console.error('[ko-handoff-e2e] FAIL:', err)
  process.exit(1)
})
