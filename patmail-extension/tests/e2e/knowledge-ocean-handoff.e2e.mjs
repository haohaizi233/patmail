// Real-entry E2E verification for Phase 14.6-R2:
// Covers all 6 §7.2 stories:
//   1. Different sources A/B -> F, delete B (impact preview/cancel/confirm), delete A, add C, move C before F,
//      verify F stays broken, explicit rebind to C.records, discard & verify original A/B/F & b link intact.
//   2. Input type change string -> integer via real ThemeSelect, immediate blocking diagnostic on rawText,
//      back triggers exit confirm with default focus on 继续编辑, revert to string clears blocker.
//   3. Reassessment on rename, unrelated title/param edit, array fields/completeness, restore field.
//   4. Review invalidation (locate preserves checkbox, draft mutation resets) & real chrome.storage epoch wipe.
//   5. Interleaved ordinary dirty draft + write-call spy audit (positive control + negative self-check) + pagehide.
//   6. Full 4-step demo chain (parse -> filter -> dedupe -> export), locate step 2, confirm, edit, return.
// Also covers 1280x720 / 1366x768 / 1920x1080 geometry, 2D fallback / 3D toggle, reduced-motion,
// non-skipping IndexedDB/Storage audit, and 20-iteration split performance measurements.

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
    raw: samples.map(v => Number(v.toFixed(3))),
  }
}

async function getExtensionUrl(context) {
  const sw = await extensionWorker(context)
  const extId = new URL(sw.url()).host
  return `chrome-extension://${extId}/app.html#/workflow`
}

async function openExplorerFromWorkflowPage(page) {
  const btn = page
    .getByTestId('ko-enter-explorer')
    .or(page.getByRole('button', { name: /探索知识海洋|知识海洋探索/ }))
    .first()
  await btn.waitFor({ state: 'visible', timeout: 15000 })
  await btn.click()
  await page.getByTestId('ko-explorer-root').waitFor({ state: 'visible', timeout: 15000 })
}

async function installWriteCallSpy(page) {
  await page.addInitScript(() => {
    const writes = []
    const record = (channel, payload) => {
      try {
        writes.push({ channel, text: JSON.stringify(payload) })
      } catch {
        writes.push({ channel, text: String(payload) })
      }
    }
    window.__PATMAIL_R2_WRITE_SPY__ = writes

    const origSetItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (k, v) {
      record('storage.setItem', { k, v })
      return origSetItem.call(this, k, v)
    }

    if (typeof IDBObjectStore !== 'undefined') {
      const origPut = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (value, key) {
        record(`idb.put:${this.name}`, { key, value })
        return origPut.call(this, value, key)
      }
      const origAdd = IDBObjectStore.prototype.add
      IDBObjectStore.prototype.add = function (value, key) {
        record(`idb.add:${this.name}`, { key, value })
        return origAdd.call(this, value, key)
      }
    }

    if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
      const origCsSet = chrome.storage.local.set.bind(chrome.storage.local)
      chrome.storage.local.set = items => {
        record('chrome.storage.local.set', items)
        return origCsSet(items)
      }
    }

    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      const origSend = chrome.runtime.sendMessage.bind(chrome.runtime)
      chrome.runtime.sendMessage = message => {
        if (message && typeof message === 'object' && message.type === 'PATMAIL_RECOVERY_RPC') {
          if (message.request?.op === 'put') {
            record('recovery.put', message.request.payload)
          }
        }
        return origSend(message)
      }
    }
  })
}

async function auditZeroPersistence(page) {
  const audit = await page.evaluate(
    async ({ sentinel, sentinelTitle, sentinelStep }) => {
      const needles = [sentinel, sentinelTitle, sentinelStep, 'ko-temp-']
      const containsAny = text => needles.some(n => text.includes(n))

      // Negative self-check inside the exact same matcher
      const selfCheckCaught = containsAny(JSON.stringify({ id: 'ko-temp-probe-selfcheck' }))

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
      let idbAuditAvailable = false
      let idbError = null
      if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
        idbAuditAvailable = true
        const dbs = await indexedDB.databases()
        for (const info of dbs) {
          if (!info.name) continue
          const req = indexedDB.open(info.name)
          const db = await new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
          })
          try {
            for (const storeName of Array.from(db.objectStoreNames)) {
              const tx = db.transaction(storeName, 'readonly')
              const store = tx.objectStore(storeName)
              const allReq = store.getAll()
              const rows = await new Promise((resolve, reject) => {
                allReq.onsuccess = () => resolve(allReq.result || [])
                allReq.onerror = () => reject(allReq.error)
              })
              if (containsAny(JSON.stringify(rows))) {
                idbHits.push(`${info.name}.${storeName}`)
              }
            }
          } catch (err) {
            idbError = String(err)
          } finally {
            db.close()
          }
        }
      }

      const spyWrites = window.__PATMAIL_R2_WRITE_SPY__ || []
      const spyHits = []
      for (let i = 0; i < spyWrites.length; i += 1) {
        if (containsAny(spyWrites[i].text)) {
          spyHits.push(`${spyWrites[i].channel}[${i}]`)
        }
      }

      const urlHit = containsAny(window.location.href)
      return {
        selfCheckCaught,
        lsHits,
        csHits,
        idbAuditAvailable,
        idbError,
        idbHits,
        spyWriteCount: spyWrites.length,
        spyHits,
        urlHit,
      }
    },
    { sentinel: SENTINEL, sentinelTitle: SENTINEL_TITLE, sentinelStep: SENTINEL_STEP },
  )

  assert.equal(audit.selfCheckCaught, true, 'audit matcher negative self-check failed')
  assert.equal(audit.idbAuditAvailable, true, 'IndexedDB databases() audit API unavailable — cannot mark verified')
  assert.equal(audit.idbError, null, `IndexedDB audit read failed: ${audit.idbError}`)
  assert.deepEqual(audit.lsHits, [], `localStorage leaked sentinel/ko-temp-: ${audit.lsHits.join(',')}`)
  assert.deepEqual(audit.csHits, [], `chrome.storage.local leaked sentinel/ko-temp-: ${audit.csHits.join(',')}`)
  assert.deepEqual(audit.idbHits, [], `IndexedDB leaked sentinel/ko-temp-: ${audit.idbHits.join(',')}`)
  assert.deepEqual(audit.spyHits, [], `Live write spy caught temp sentinel: ${audit.spyHits.join(',')}`)
  assert.equal(audit.urlHit, false, 'URL leaked sentinel/ko-temp-')
}

async function assertRectVisibleInViewport(locator, vp, label) {
  const box = await locator.boundingBox()
  assert.ok(box && box.width > 10 && box.height > 10, `${label} collapsed at ${vp.width}x${vp.height}: ${JSON.stringify(box)}`)
  assert.ok(box.x >= -2 && box.x + box.width <= vp.width + 2, `${label} horizontally clipped at ${vp.width}x${vp.height}: ${JSON.stringify(box)}`)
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
    await installWriteCallSpy(page)

    const consoleErrors = []
    const downloads = []
    page.on('pageerror', err => consoleErrors.push(`pageerror: ${err.message}`))
    page.on('download', d => downloads.push(d.suggestedFilename()))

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

    // ------------------------------------------------------------------
    // Story 5 setup (R2-07/R2-08): Create an ordinary custom workflow and make a dirty edit
    // so WorkflowPage schedules its real 120ms recovery.put flush!
    // ------------------------------------------------------------------
    const ORDINARY_WORKFLOW_SENTINEL = 'ORDINARY_DRAFT_R2_SENTINEL'
    const ORDINARY_DIRTY_SENTINEL = 'ORDINARY_DIRTY_EDIT_R2'
    await page.getByTestId('workflow-ocean-add-card').click()
    await page.locator('.skill-bubble').first().click()
    await page.getByPlaceholder('我的工作流').fill(ORDINARY_WORKFLOW_SENTINEL)
    await page.getByRole('button', { name: '放进我的工作流', exact: true }).click()
    const summaryInput = page.locator('.flow-head-fields input').nth(1)
    await summaryInput.waitFor({ state: 'visible', timeout: 8000 })
    await summaryInput.fill(ORDINARY_DIRTY_SENTINEL)
    await page.waitForTimeout(300)
    const ordSpyOk = await page.evaluate(needle => {
      const writes = window.__PATMAIL_R2_WRITE_SPY__ || []
      return writes.some(w => w.channel === 'recovery.put' && w.text.includes(needle))
    }, ORDINARY_DIRTY_SENTINEL)
    assert.equal(ordSpyOk, true, 'Expected live write spy to capture real recovery.put with ordinary dirty draft sentinel')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.waitForTimeout(150)
    await page.getByRole('button', { name: '回到工作流', exact: true }).first().click()
    await page.waitForTimeout(150)

    // ------------------------------------------------------------------
    // Story 1 (R2-01): Different sources A/B -> F, delete B/A, add C, move C before F
    // ------------------------------------------------------------------
    await openExplorerFromWorkflowPage(page)
    await page.getByTestId('ko-sidebar-tab-capabilities').click()
    await page.getByTestId('ko-composition-inspect-file.parse-table').click()
    await page.getByTestId('ko-composition-input-name').fill('symA')
    await page.getByTestId('ko-composition-add-input').click()
    await page.getByTestId('ko-composition-input-name').fill('symB')
    await page.getByTestId('ko-composition-add-input').click()

    await page.getByTestId('ko-composition-add-file.parse-table').click()
    await page.getByTestId('ko-composition-bind-parse-table-1-rawText-input-symA').click()

    await page.getByTestId('ko-composition-add-file.parse-table').click()
    await page.getByTestId('ko-composition-bind-parse-table-2-rawText-input-symB').click()

    await page.getByTestId('ko-composition-add-data.filter-records').click()
    await page.getByTestId('ko-composition-trial-source').selectOption('parse-table-2::records')
    await page.getByTestId('ko-composition-trial-target').selectOption('records')
    await page.getByTestId('ko-composition-trial-apply').click()
    await page.getByTestId('ko-composition-confirm-connect').click()

    await page.getByTestId('ko-composition-open-handoff').click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    await page.getByTestId('ko-handoff-submit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible', timeout: 8000 })

    // Select step-2 (B), request delete -> impact dialog appears, cancel keeps B
    await page.getByTestId('workflow-handoff-step-step-2').click()
    await page.getByTestId('workflow-handoff-remove-step').click()
    await page.getByTestId('workflow-handoff-remove-confirm').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('workflow-handoff-remove-cancel').click()
    assert.equal(await page.getByTestId('workflow-handoff-step-step-2').count(), 1, 'canceling remove must keep step-2')

    // Confirm remove B -> F (step-3) shows explicit broken source box
    await page.getByTestId('workflow-handoff-remove-step').click()
    await page.getByTestId('workflow-handoff-remove-confirm-btn').click()
    await page.getByTestId('workflow-handoff-step-step-3').click()
    await page.getByTestId('wfc-handoff-broken-step-3-records').waitFor({ state: 'visible', timeout: 5000 })
    const brokenText = await page.getByTestId('wfc-handoff-broken-step-3-records').innerText()
    assert.ok(brokenText.includes('原来源已删除，需重新选择'), `Expected broken source prompt, got: ${brokenText}`)

    // 3-viewport geometry check on broken-link callout & confirm rebind button
    for (const vp of [
      { width: 1280, height: 720 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(vp)
      await assertRectVisibleInViewport(page.getByTestId('wfc-handoff-broken-step-3-records'), vp, 'broken-source-box')
      await assertRectVisibleInViewport(page.getByTestId('wfc-handoff-rebind-confirm-step-3-records'), vp, 'rebind-confirm-btn')
    }
    await page.setViewportSize({ width: 1366, height: 768 })

    // Delete A (step-1)
    await page.getByTestId('workflow-handoff-step-step-1').click()
    await page.getByTestId('workflow-handoff-remove-step').click()

    // Add C -> must get fresh ID step-4, NOT step-2!
    await page.getByRole('button', { name: /\+ 解析文本\/表格记录/ }).click()
    await page.getByTestId('workflow-handoff-step-step-4').waitFor({ state: 'visible', timeout: 5000 })
    assert.equal(await page.getByTestId('workflow-handoff-step-step-2').count(), 0, 'step-2 must NOT be recycled')

    // Bind C (step-4) rawText to input symA before moving C before F
    const cRawSrc = page.locator('[data-handoff-param-key="step-4:rawText"] [role="combobox"]').first()
    await cRawSrc.click()
    await page.getByRole('option', { name: '运行时输入', exact: true }).click()
    const cRawInput = page.locator('[data-handoff-param-key="step-4:rawText"] [aria-label="绑定工作流输入"]')
    await cRawInput.click()
    await page.getByRole('option', { name: /symA/ }).click()

    // Move C (step-4) up before F (step-3) -> F MUST STILL be broken!
    await page.getByRole('button', { name: '上移' }).click()
    await page.getByTestId('workflow-handoff-step-step-3').click()
    await page.getByTestId('wfc-handoff-broken-step-3-records').waitFor({ state: 'visible', timeout: 5000 })

    // Explicit rebind F.records -> C.records clears broken box
    await page.getByTestId('wfc-handoff-rebind-select-step-3-records').selectOption('step::step-4::records')
    await page.getByTestId('wfc-handoff-rebind-confirm-step-3-records').click()
    await page.getByTestId('wfc-handoff-broken-step-3-records').waitFor({ state: 'hidden', timeout: 5000 })

    // Return to Ocean & verify original A/B/F intact
    await page.getByTestId('workflow-handoff-back').click()
    await page.getByTestId('workflow-handoff-discard-exit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden' })
    await page.getByTestId('ko-composition-step-parse-table-2').waitFor({ state: 'visible', timeout: 5000 })

    // Clear composition preview for Story 6 / full 4-step demo
    await page.getByTestId('ko-composition-exit').click()
    await page.getByTestId('ko-composition-confirm-discard').click()

    // ------------------------------------------------------------------
    // Story 6 + Story 2 + Story 3 + Story 5: Full 4-step chain demo
    // ------------------------------------------------------------------
    await page.getByTestId('ko-sidebar-tab-capabilities').click()
    await page.getByTestId('ko-composition-inspect-file.parse-table').click()
    await page.getByTestId('ko-composition-input-name').fill('tableText')
    await page.getByTestId('ko-composition-add-input').click()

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

    // Open review drawer & verify summary, counts, fonts & locate preserves checkbox (Story 4)
    const openHandoffBtn = page.getByTestId('ko-composition-open-handoff')
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible', timeout: 5000 })
    await page.evaluate(() => document.fonts.ready)
    const countsText = await page.getByTestId('ko-handoff-counts').innerText()
    assert.ok(countsText.includes('4 个步骤 · 3 条连接 · 1 个输入'), `Expected summary counts line, got: ${countsText}`)
    for (const vp of [
      { width: 1280, height: 720 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(vp)
      await assertRectVisibleInViewport(page.getByTestId('ko-handoff-counts'), vp, 'review-counts')
      await assertRectVisibleInViewport(page.getByTestId('ko-handoff-steps'), vp, 'review-steps')
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-review-${BUILD_TARGET}-1366.png`) })

    // Story 4: Check confirm checkbox, then locate step 2 -> checkbox MUST stay checked!
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    const locateBtns = page.getByTestId('ko-handoff-steps').getByRole('button', { name: '定位步骤' })
    await locateBtns.nth(1).click()
    assert.equal(await page.getByTestId('ko-handoff-confirm-checkbox').isChecked(), true, 'locating within same content must keep checkbox checked')

    // Mutate draft while review is open (add then remove a step) -> checkbox MUST reset to unchecked!
    await page.getByTestId('ko-composition-add-file.parse-table').click()
    await page.waitForTimeout(100)
    assert.equal(await page.getByTestId('ko-handoff-confirm-checkbox').isChecked(), false, 'draft mutation must reset confirm checkbox')
    await page.getByTestId('ko-composition-remove-parse-table-2').click()
    await page.waitForTimeout(100)

    // Esc closes only review drawer (1 layer)
    await page.keyboard.press('Escape')
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'hidden', timeout: 3000 })

    // Re-open, confirm, submit -> auto-selects step-2
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
    await locateBtns.nth(1).click()
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    await page.getByTestId('ko-handoff-submit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible', timeout: 8000 })

    const step2Classes = await page.getByTestId('workflow-handoff-step-step-2').getAttribute('class')
    assert.ok(step2Classes?.includes('on'), `Expected step-2 auto-selected, got class=${step2Classes}`)

    // Story 2 (R2-02): ONLY change input type string -> integer via real ThemeSelect!
    const typeCombo = page.locator('.wfc-cap-input-row [role="combobox"]').first()
    await typeCombo.click()
    await page.getByRole('option', { name: '整数', exact: true }).click()
    await page.getByTestId('wfc-handoff-diag-list').waitFor({ state: 'visible', timeout: 5000 })
    const typeDiagText = await page.getByTestId('wfc-handoff-diag-list').innerText()
    assert.ok(typeDiagText.includes('阻断') && typeDiagText.includes('tableText'), `Expected immediate type mismatch blocker on tableText, got: ${typeDiagText}`)

    // Back triggers exit confirm with default focus on 继续编辑
    await page.getByTestId('workflow-handoff-back').click()
    await page.getByTestId('workflow-handoff-exit-confirm').waitFor({ state: 'visible' })
    const focusedTestId = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
    assert.equal(focusedTestId, 'workflow-handoff-keep-editing', 'default focus must be on 继续编辑')
    await page.getByTestId('workflow-handoff-keep-editing').click()

    // Revert type back to 文本 -> TYPE_MISMATCH blocker disappears
    await typeCombo.click()
    await page.getByRole('option', { name: '文本', exact: true }).click()
    const diagAfterRevert = await page.getByTestId('wfc-handoff-diag-list').innerText()
    assert.ok(!diagAfterRevert.includes('阻断'), `Expected blocker cleared after reverting to 文本, got: ${diagAfterRevert}`)

    // Story 3 (R2-03): Edit temp title, step title, rename input, edit filter field with sentinel, then restore
    await page.getByTestId('workflow-handoff-title-input').fill(SENTINEL_TITLE)
    await page.getByTestId('workflow-handoff-step-title-input').fill(SENTINEL_STEP)
    const nameInput0 = page.getByTestId('wfc-input-name-0')
    await nameInput0.fill('tableTextRenamed')
    await nameInput0.blur()
    await page.waitForTimeout(100)
    assert.equal(await nameInput0.inputValue(), 'tableTextRenamed', 'renamed input should persist')
    await nameInput0.fill('tableText')
    await nameInput0.blur()

    await page.getByTestId('wfc-param-const-field').fill(SENTINEL)
    await page.waitForTimeout(500)
    const diagLive = await page.getByTestId('wfc-handoff-diag-list').innerText()
    assert.ok(diagLive.includes(SENTINEL), `Expected live diagnostic list to mention ${SENTINEL}`)

    // Restore filter field back to status -> sentinel diagnostic clears
    await page.getByTestId('wfc-param-const-field').fill('status')
    await page.waitForTimeout(150)
    const diagRestored = await page.getByTestId('wfc-handoff-diag-list').innerText()
    assert.ok(!diagRestored.includes(SENTINEL), `Expected restored field to clear ${SENTINEL}`)
    await page.getByTestId('wfc-param-const-field').fill(SENTINEL)
    await page.waitForTimeout(150)

    // Diagnostic click scroll-into-view target check
    await page.getByTestId('wfc-handoff-diag-item').first().click()
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-temp-editor-${BUILD_TARGET}-1366.png`) })

    // Geometry checks at 1280x720, 1366x768, 1920x1080 (including exit confirm & scroll-located param)
    for (const vp of [
      { width: 1280, height: 720 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(vp)
      await assertRectVisibleInViewport(page.getByTestId('workflow-handoff-banner'), vp, 'banner')
      await assertRectVisibleInViewport(typeCombo, vp, 'input-type-combobox')
      await assertRectVisibleInViewport(page.getByTestId('workflow-handoff-back'), vp, 'back-button')
      await assertRectVisibleInViewport(page.locator('[data-handoff-param-key="step-2:records"]'), vp, 'located-param')
    }
    await page.getByTestId('workflow-handoff-back').click()
    await page.getByTestId('workflow-handoff-exit-confirm').waitFor({ state: 'visible' })
    for (const vp of [
      { width: 1280, height: 720 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(vp)
      await assertRectVisibleInViewport(page.getByTestId('workflow-handoff-exit-confirm'), vp, 'exit-confirm')
      await assertRectVisibleInViewport(page.getByTestId('workflow-handoff-keep-editing'), vp, 'keep-editing-btn')
    }
    await page.getByTestId('workflow-handoff-keep-editing').click()
    await page.setViewportSize({ width: 1366, height: 768 })

    // Simulate pagehide while temp editor is dirty
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
    await page.waitForTimeout(150)

    // Discard and return to preserved ocean preview
    await page.getByTestId('workflow-handoff-back').click()
    await page.getByTestId('workflow-handoff-discard-exit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden' })
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-returned-ocean-${BUILD_TARGET}-1366.png`) })

    // Toggle 2D fallback & back to 3D balanced + reduced-motion screenshot
    await page.getByTestId('ko-quality-select').selectOption('fallback')
    await page.waitForTimeout(150)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.waitForTimeout(150)
    await page.screenshot({ path: join(SCREENSHOT_DIR, `handoff-lowres-${BUILD_TARGET}-1280x720.png`) })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.getByTestId('ko-quality-select').selectOption('balanced')

    // Zero-persistence + live write-call audit BEFORE account-switch wipe
    await auditZeroPersistence(page)

    // Blocked review check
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

    // Same-tab gate disable event wipe (no confirm!) — MUST run BEFORE account switch wipes the preview draft
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    await page.getByTestId('ko-handoff-submit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible' })
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.handoff.disabled', '1')
      window.dispatchEvent(new CustomEvent('patmail:knowledge-ocean-gate-change'))
    })
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden', timeout: 5000 })
    assert.equal(await page.getByTestId('ko-composition-open-handoff').count(), 0, 'handoff button must hide after same-tab disable event')

    // Re-enable for cross-tab storage event test
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.handoff.disabled')
      localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
      window.dispatchEvent(new CustomEvent('patmail:knowledge-ocean-gate-change'))
    })
    await openHandoffBtn.waitFor({ state: 'visible', timeout: 5000 })

    // Cross-tab storage event disable wipe
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.handoff.disabled', '1')
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'patmail.knowledgeOcean.handoff.disabled', newValue: '1' }),
      )
    })
    await page.waitForTimeout(100)
    assert.equal(await page.getByTestId('ko-composition-open-handoff').count(), 0, 'handoff button must hide after disable storage event')

    // Re-enable for account-switch wipe test
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.handoff.disabled')
      localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
      window.dispatchEvent(new CustomEvent('patmail:knowledge-ocean-gate-change'))
    })
    await openHandoffBtn.waitFor({ state: 'visible', timeout: 5000 })

    // Story 4 (R2-07): Real chrome.storage.local account-switch wipe (no confirm! clears BOTH temp editor AND preview)
    await openHandoffBtn.click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible' })
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    await page.getByTestId('ko-handoff-submit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible' })
    await page.evaluate(async () => {
      await chrome.storage.local.set({ patmail_telemetry_scope_epoch_v1: Date.now() })
    })
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'hidden', timeout: 5000 })
    assert.equal(await page.getByTestId('ko-composition-open-handoff').count(), 0, 'account switch must clear composition preview as well')

    // Final zero-persistence audit + zero downloads
    await auditZeroPersistence(page)
    assert.deepEqual(downloads, [], `Unexpected downloads during handoff E2E: ${downloads.join(',')}`)

    // Story 5 positive control: verify live write spy captured the real ordinary workflow recovery.put
    const spyCheck = await page.evaluate(needle => {
      const writes = window.__PATMAIL_R2_WRITE_SPY__ || []
      return {
        total: writes.length,
        hasOrdinaryRecoveryPut: writes.some(w => w.channel === 'recovery.put' && w.text.includes(needle)),
      }
    }, ORDINARY_DIRTY_SENTINEL)
    assert.equal(spyCheck.hasOrdinaryRecoveryPut, true, `Expected write spy to capture ordinary workflow recovery.put, got: ${JSON.stringify(spyCheck)}`)

    // 20-iteration split cold open measurement
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.handoff.disabled')
      localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
    })
    const coldPageLoadMs = []
    const coldEnterOceanMs = []
    for (let i = 0; i < 20; i += 1) {
      const p2 = await context.newPage()
      await p2.setViewportSize({ width: 1366, height: 768 })
      const tP = performance.now()
      await p2.goto(extUrl, { waitUntil: 'domcontentloaded' })
      const enterBtn = p2
        .getByTestId('ko-enter-explorer')
        .or(p2.getByRole('button', { name: /探索知识海洋|知识海洋探索/ }))
        .first()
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
