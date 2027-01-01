// Real-entry E2E verification for Phase 14.6:
// Reviewable handoff from Knowledge Ocean read-only composition preview
// to an isolated, in-memory temporary draft in the original workflow editor.
// Runs against clean production dist / dist-chrome108 (zero E2E test hooks).

import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker } from './support/browser.mjs'
import { distDir, tmpPath } from './support/paths.mjs'

const SENTINEL = 'SENTINEL_HANDOFF_146'
const BUILD_TARGET = process.env.PATMAIL_BUILD_TARGET || 'default'
const SCREENSHOT_DIR = join(process.cwd(), '..', 'artifacts', 'knowledge-ocean', 'phase14-6', 'screenshots')

function nearestRankPercentile(samples, p) {
  if (!samples.length) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(3))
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
  const audit = await page.evaluate(async sentinel => {
    const lsHits = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      const v = k ? localStorage.getItem(k) || '' : ''
      if (v.includes(sentinel) || v.includes('ko-temp-')) lsHits.push(k)
    }

    const csHits = []
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const all = await chrome.storage.local.get(null)
      for (const [k, v] of Object.entries(all || {})) {
        const s = JSON.stringify(v)
        if (s.includes(sentinel) || s.includes('ko-temp-')) csHits.push(k)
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
            const str = JSON.stringify(rows)
            if (str.includes(sentinel) || str.includes('ko-temp-')) {
              idbHits.push(`${info.name}.${storeName}`)
            }
          }
          db.close()
        } catch {
          // ignore unreadable db
        }
      }
    }

    const urlHit = window.location.href.includes(sentinel) || window.location.href.includes('ko-temp-')
    return { lsHits, csHits, idbHits, urlHit }
  }, SENTINEL)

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

    // Measure cold open once + warm opens
    const coldSamples = []
    const warmSamples = []
    const handoffCycleSamples = []

    const tCold0 = Date.now()
    await openExplorerFromWorkflowPage(page)
    await page.getByTestId('ko-sidebar-tab-capabilities').waitFor({ state: 'visible' })
    coldSamples.push(Date.now() - tCold0)

    // A0: 0-step input-only draft triggers exit confirmation on top 返回工作台
    await page.getByTestId('ko-sidebar-tab-capabilities').click()
    await page.getByTestId('ko-composition-inspect-file.parse-table').click()
    await page.getByTestId('ko-composition-input-name').fill('onlyInputDraft')
    await page.getByTestId('ko-composition-add-input').click()
    await page.getByTestId('ko-back-workbench').click()
    await page.getByTestId('ko-composition-exit-confirm').waitFor({ state: 'visible', timeout: 5000 })
    // Cancel preserves draft
    await page.getByTestId('ko-composition-continue-edit').click()
    assert.equal(await page.getByTestId('ko-explorer-root').isVisible(), true)

    // Build 4-step pure chain: file.parse-table -> data.filter-records -> data.deduplicate-records -> excel.export-sheet
    await page.getByTestId('ko-composition-add-file.parse-table').click()
    await page.getByTestId('ko-composition-bind-parse-table-1-rawText-input-onlyInputDraft').click()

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

    // Open review drawer
    const tCycle0 = Date.now()
    const openHandoffBtn = page.getByTestId('ko-composition-open-handoff')
    await openHandoffBtn.waitFor({ state: 'visible' })
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible', timeout: 5000 })

    // Verify honest status grid
    const statusText = await page.getByTestId('ko-handoff-status-grid').innerText()
    assert.ok(statusText.includes('已通过结构检查'), `Expected 已通过结构检查 in ${statusText}`)
    assert.ok(statusText.includes('否'), `Expected 已保存/可执行 否 in ${statusText}`)

    // Screenshot 1: Review drawer at 1366x768
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-review-${BUILD_TARGET}-1366.png`) })

    // Verify click-to-locate inside review drawer highlights step/path
    await page.getByTestId('ko-handoff-steps').getByRole('button', { name: '定位步骤' }).first().click()
    const heldStepAfterLocate = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.compositionHeldStepId ?? null)
    assert.ok(heldStepAfterLocate, 'Expected click-to-locate to set compositionHeldStepId')

    // Verify Esc closes only review drawer (1 layer)
    await page.keyboard.press('Escape')
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'hidden', timeout: 3000 })
    assert.equal(await page.getByTestId('ko-composition-bar').isVisible(), true)

    // Re-open review drawer, check confirm checkbox, submit to temporary editor
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
    const submitBtn = page.getByTestId('ko-handoff-submit')
    assert.equal(await submitBtn.isDisabled(), true, 'submit must stay disabled until human confirms')
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    assert.equal(await submitBtn.isDisabled(), false)
    await submitBtn.click()

    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible', timeout: 8000 })
    handoffCycleSamples.push(Date.now() - tCycle0)

    // Verify permanent banner & absence of Save/Run/JSON/Copy/Templates
    const bannerText = await page.getByTestId('workflow-handoff-banner').innerText()
    assert.ok(bannerText.includes('来自知识海洋 · 仅本次会话 · 未保存 · 未执行'))
    assert.equal(await page.getByRole('button', { name: /JSON 高级模式/ }).count(), 0)
    assert.equal(await page.getByRole('button', { name: /立即运行工作流/ }).count(), 0)
    assert.equal(await page.getByRole('button', { name: /保存/ }).count(), 0)

    // Select filter step (step-2) and edit field param with SENTINEL
    await page.getByTestId('workflow-handoff-step-step-2').click()
    const fieldInput = page.getByTestId('wfc-param-const-field')
    await fieldInput.fill(SENTINEL)

    // Verify live diagnostic recomputation & honest unsaved/non-executable pill
    const pillText = await page.getByTestId('wfc-handoff-status-pill').innerText()
    assert.ok(pillText.includes('未保存 · 未执行'), `Expected unsaved/non-executable pill, got: ${pillText}`)
    const diagText = await page.getByTestId('wfc-handoff-diag-list').innerText()
    assert.ok(diagText.includes(SENTINEL), `Expected live diagnostic list to mention ${SENTINEL}, got: ${diagText}`)

    // Screenshot 2: Temporary editor at 1366x768
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-temp-editor-${BUILD_TARGET}-1366.png`) })

    // Geometry checks at 1280x800, 1366x768, 1920x1080
    for (const vp of [
      { width: 1280, height: 800 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(vp)
      const box = await page.getByTestId('workflow-handoff-banner').boundingBox()
      assert.ok(box && box.width > 200 && box.x >= 0 && box.x + box.width <= vp.width + 2, `banner clipped at ${vp.width}x${vp.height}`)
    }
    await page.setViewportSize({ width: 1366, height: 768 })

    // Click back -> dirty exit confirm dialog appears
    await page.getByTestId('workflow-handoff-back').click()
    await page.getByTestId('workflow-handoff-exit-confirm').waitFor({ state: 'visible' })
    await page.getByTestId('workflow-handoff-keep-editing').click()
    assert.equal(await page.getByTestId('workflow-handoff-editor').isVisible(), true)

    // Now discard and return to preserved ocean preview
    await page.getByTestId('workflow-handoff-back').click()
    await page.getByTestId('workflow-handoff-discard-exit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden' })
    assert.equal(await page.getByTestId('ko-explorer-root').isVisible(), true)
    assert.equal(await page.getByTestId('ko-composition-bar').isVisible(), true)

    // Zero-persistence audit BEFORE account-switch wipe
    await auditZeroPersistence(page)

    // T06: Adding readonly capability blocks handoff submit
    await page.getByTestId('ko-composition-add-easy.query-records').click()
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
    assert.equal(await page.getByTestId('ko-handoff-submit').isDisabled(), true, 'readonly cap must block submit')
    await page.getByTestId('ko-handoff-close').click()

    // Remove readonly cap (0 downstream consumers -> immediate removal without confirm banner)
    await page.getByTestId('ko-composition-remove-query-records-1').click()

    // 20-iteration warm review-open + temp-editor-open + clean-close perf & resource stability loop
    const resourcesBefore = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.trackedResources ?? 0)
    for (let i = 0; i < 20; i += 1) {
      const tWarm0 = Date.now()
      await openHandoffBtn.click()
      await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
      warmSamples.push(Date.now() - tWarm0)

      const tCycle = Date.now()
      await page.getByTestId('ko-handoff-confirm-checkbox').check()
      await page.getByTestId('ko-handoff-submit').click()
      await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible' })
      await page.getByTestId('workflow-handoff-back').click()
      await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden' })
      handoffCycleSamples.push(Date.now() - tCycle)
    }
    const resourcesAfter = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.trackedResources ?? 0)
    assert.ok(resourcesAfter <= resourcesBefore, `trackedResources leaked across 20 cycles: ${resourcesBefore} -> ${resourcesAfter}`)

    // Open temp editor again and test real chrome.storage.local account-switch wipe (no confirm!)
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
    assert.deepEqual(consoleErrors, [], `Unexpected page errors: ${consoleErrors.join('; ')}`)

    const metrics = {
      buildTarget: BUILD_TARGET,
      coldOpenP95Ms: nearestRankPercentile(coldSamples, 0.95),
      warmReviewOpen: {
        n: warmSamples.length,
        p50: nearestRankPercentile(warmSamples, 0.5),
        p95: nearestRankPercentile(warmSamples, 0.95),
        max: Math.max(...warmSamples),
      },
      handoffCycle: {
        n: handoffCycleSamples.length,
        p50: nearestRankPercentile(handoffCycleSamples, 0.5),
        p95: nearestRankPercentile(handoffCycleSamples, 0.95),
        max: Math.max(...handoffCycleSamples),
      },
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
