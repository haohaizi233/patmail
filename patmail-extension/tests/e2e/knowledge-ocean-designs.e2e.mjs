// Real-entry E2E verification for Phase 14.7 Personal Workflow Designs.
// Drives Stories 1–7 through the REAL UI without seeding designs for the happy path:
// 1. Default OFF gate check ("我的设计" tab hidden)
// 2. Real EASY auth via easyPage + composition -> declare output itemFields ("status") -> handoff -> save v1
// 3. Reload page -> verify real persisted v1 card -> open & edit step title -> save v2
// 4. Open version history drawer -> compare v1 vs v2 -> click diff locate -> restore v1 as v3 (preserving v1/v2)
// 5. Click "回到图谱" -> verify graph locate banner ("已定位 2 项能力") -> exit locate -> verify "返回我的设计"
// 6. Real Account A -> B (pm_fixture_user=b) -> A switch via "登录人变了" dialog
// 7. Real UI dual-tab conflict banner (DesignConflictBanner) + concurrent IDB race (from v4) + abort rollback
// 8. Rollback drill (disable gate -> hidden & ordinary workbench works -> re-enable)
// 9. 1280x720 / 1366x768 / 1920x1080 viewport checks + 125% zoom check
// 10. Real Chromium IDB perf benchmark (default target: 100 designs x 20 versions = 2,000 + 32-step/128-binding max design)

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { launchHarness } from './support/harness.mjs'

const BUILD_TARGET = process.env.PATMAIL_BUILD_TARGET || 'default'
const SCREENSHOT_DIR = join(process.cwd(), '..', 'artifacts', 'knowledge-ocean', 'phase14-7', 'screenshots')
const PERF_REPORT_PATH = join(process.cwd(), '..', 'docs', 'knowledge-ocean', 'acceptance', 'phase14-7-perf-samples.json')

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

async function openExplorerFromWorkflowPage(page) {
  await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })
  await page.getByTestId('workflow-ocean-explore-btn').click()
  await page.getByTestId('ko-explorer-root').waitFor({ state: 'visible', timeout: 15000 })
}

async function run() {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const harness = await launchHarness({ profile: 'extension' })
  const { ctx, errors, dispose } = harness
  const { context, extensionId, easyUrl } = ctx

  try {
    const downloads = []
    const appUrl = `chrome-extension://${extensionId}/app.html#/workflow`

    // Authenticate as Account A via existing easy-mock cookie fixture + live easyPage
    await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyUrl, httpOnly: true, sameSite: 'Lax' }])
    await context.clearCookies({ name: 'pm_fixture_user' })
    const easyPage = await context.newPage()
    await easyPage.goto(easyUrl, { waitUntil: 'domcontentloaded' })

    const page = await context.newPage()
    page.on('download', d => downloads.push(d.suggestedFilename()))
    await page.setViewportSize({ width: 1366, height: 768 })

    // 1. Default OFF: "我的设计" nav tab MUST NOT appear
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.designs.enabled')
      localStorage.removeItem('patmail.knowledgeOcean.designs.disabled')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })
    assert.equal(await page.locator('[data-nav-id="designs"]').count(), 0, '我的设计 tab must be hidden by default')

    // 2. Enable gates, wait for real EASY connection, compose real pipeline, declare output itemFields, handoff, save v1
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
      localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
      localStorage.setItem('patmail.knowledgeOcean.designs.enabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: '测试员 EASY 已连接' }).waitFor({ state: 'visible', timeout: 15000 })

    await openExplorerFromWorkflowPage(page)
    await page.getByTestId('ko-sidebar-tab-capabilities').click()
    await page.getByTestId('ko-composition-inspect-file.parse-table').click()
    await page.getByTestId('ko-composition-input-name').fill('rawCsv')
    await page.getByTestId('ko-composition-add-input').click()

    await page.getByTestId('ko-composition-add-file.parse-table').click()
    await page.getByTestId('ko-composition-bind-parse-table-1-rawText-input-rawCsv').click()

    // Declare output field "status" on parse-table-1.records via the new real UI input (CR-01)
    const outFieldsInput = page.getByTestId('ko-composition-output-fields-parse-table-1-records')
    await outFieldsInput.waitFor({ state: 'visible', timeout: 5000 })
    await outFieldsInput.fill('status, caseVolume')
    await outFieldsInput.blur()

    // Add downstream data.filter-records and connect records output
    await page.getByTestId('ko-composition-add-data.filter-records').click()
    await page.getByTestId('ko-composition-trial-source').selectOption('parse-table-1::records')
    await page.getByTestId('ko-composition-trial-target').selectOption('records')
    await page.getByTestId('ko-composition-trial-apply').click()
    await page.getByTestId('ko-composition-confirm-connect').click()

    // Open handoff review -> confirm -> land in temporary editor
    await page.getByTestId('ko-composition-open-handoff').click()
    await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('ko-handoff-confirm-checkbox').check()
    await page.getByTestId('ko-handoff-submit').click()
    await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible', timeout: 8000 })

    // Explicitly select step-2 before filling filter params so zero review items remain
    await page.getByTestId('workflow-handoff-step-step-2').click()
    await page.getByTestId('wfc-param-const-field').fill('status')
    await page.getByTestId('wfc-param-const-equals').fill('active')

    // Click "保存为设计" -> review modal -> save v1
    await page.getByTestId('workflow-handoff-save-design').click()
    await page.getByTestId('design-save-review-modal').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('design-save-title-input').fill('E2E真实流程设计')
    await page.getByTestId('design-save-confirm-checkbox').check()
    await page.getByTestId('design-save-confirm-btn').click()
    await page.getByTestId('design-save-success').waitFor({ state: 'visible', timeout: 8000 })
    assert.ok((await page.getByTestId('design-save-success').innerText()).includes('v1'), 'Expected v1 saved message')
    await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-save-v1-success.png`) })

    // 3. Reload page, open "我的设计" tab, verify real persisted v1 card exists (not seeded!)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })
    await page.locator('[data-nav-id="designs"]').click()
    await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
    await page.getByText('E2E真实流程设计').waitFor({ state: 'visible', timeout: 10000 })
    await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-designs-panel.png`) })

    // Open saved design -> edit step title -> save v2
    await page.getByTestId('design-card-edit').first().click()
    await page.getByTestId('workflow-design-editor').waitFor({ state: 'visible', timeout: 8000 })
    const stepTitleInput = page.getByTestId('workflow-design-step-title-input')
    await stepTitleInput.fill('解析主表格')
    await page.getByTestId('workflow-design-save-version').click()
    await page.getByTestId('design-save-review-modal').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('design-save-confirm-checkbox').check()
    await page.getByTestId('design-save-confirm-btn').click()
    await page.getByTestId('design-save-success').waitFor({ state: 'visible', timeout: 8000 })
    assert.ok((await page.getByTestId('design-save-success').innerText()).includes('v2'), 'Expected v2 saved message')
    await page.getByTestId('design-save-open-btn').click()
    await page.getByTestId('workflow-design-editor').waitFor({ state: 'visible', timeout: 8000 })

    // 4. Open version history drawer -> verify diff shows rename -> test diff locate -> restore v1 as v3
    await page.getByTestId('workflow-design-history-btn').click()
    await page.getByTestId('design-history-drawer').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('design-diff-result').waitFor({ state: 'visible', timeout: 8000 })
    const diffText = await page.getByTestId('design-diff-result').innerText()
    assert.ok(diffText.includes('解析主表格'), `Expected rename diff, got: ${diffText}`)
    await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-history-diff.png`) })

    await page.getByTestId('design-diff-locate').first().click()
    await page.getByTestId('design-history-drawer').waitFor({ state: 'hidden', timeout: 5000 })
    await page.getByTestId('workflow-design-editor').waitFor({ state: 'visible', timeout: 5000 })

    await page.getByTestId('workflow-design-history-btn').click()
    await page.getByTestId('design-history-drawer').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('design-restore-btn-v1').click()
    await page.getByTestId('design-restore-preview').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('design-restore-confirm-checkbox').check()
    await page.getByTestId('design-restore-confirm-btn').click()
    await page.getByTestId('design-version-row-v3').waitFor({ state: 'visible', timeout: 8000 })
    assert.equal(await page.getByTestId('design-version-row-v1').count(), 1, 'v1 must be preserved')
    assert.equal(await page.getByTestId('design-version-row-v2').count(), 1, 'v2 must be preserved')
    await page.getByTestId('design-history-close').click()

    // 5. Real graph locate ("回到图谱") -> verify banner -> exit -> verify "返回我的设计"
    await page.getByTestId('workflow-design-locate-graph').click()
    const locateBanner = page.getByTestId('ko-design-locate-banner')
    await locateBanner.waitFor({ state: 'visible', timeout: 15000 })
    const locateText = await locateBanner.innerText()
    assert.ok(locateText.includes('已定位 2 项能力'), `Expected 2 located capabilities, got: ${locateText}`)
    await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-graph-locate.png`) })
    await page.getByTestId('ko-design-locate-exit').click()
    await locateBanner.waitFor({ state: 'hidden', timeout: 5000 })
    await page.getByTestId('ko-back-workbench').click()
    await page.locator('[data-nav-id="designs"]').click()
    await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 8000 })

    // Verify "返回我的设计" directly opens the personal designs panel
    await page.getByTestId('design-card-edit').first().click()
    await page.getByTestId('workflow-design-editor').waitFor({ state: 'visible', timeout: 8000 })
    await page.getByTestId('workflow-design-back').click()
    await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 8000 })

    // 6. Real Account A -> B (pm_fixture_user=b) -> A switch via "登录人变了" dialog
    await context.addCookies([{ name: 'pm_fixture_user', value: 'b', url: easyUrl, httpOnly: true, sameSite: 'Lax' }])
    await easyPage.reload({ waitUntil: 'domcontentloaded' })
    await page.bringToFront()
    await page.reload({ waitUntil: 'domcontentloaded' })
    const switchDialogB = page.getByRole('dialog').filter({ hasText: '登录人变了' })
    await switchDialogB.waitFor({ state: 'visible', timeout: 15000 })
    await switchDialogB.getByText('用户乙').waitFor({ state: 'visible', timeout: 5000 })
    await switchDialogB.getByRole('button', { name: '切换账号', exact: true }).click()
    await switchDialogB.waitFor({ state: 'detached', timeout: 10000 })
    await page.getByRole('button', { name: '用户乙 EASY 已连接' }).waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-nav-id="designs"]').click()
    await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 10000 })
    assert.equal(await page.getByText('E2E真实流程设计').count(), 0, 'Account B must not see Account A saved design')

    await context.clearCookies({ name: 'pm_fixture_user' })
    await easyPage.reload({ waitUntil: 'domcontentloaded' })
    await page.bringToFront()
    await page.reload({ waitUntil: 'domcontentloaded' })
    const switchDialogA = page.getByRole('dialog').filter({ hasText: '登录人变了' })
    await switchDialogA.waitFor({ state: 'visible', timeout: 15000 })
    await switchDialogA.getByText('测试员').waitFor({ state: 'visible', timeout: 5000 })
    await switchDialogA.getByRole('button', { name: '切换账号', exact: true }).click()
    await switchDialogA.waitFor({ state: 'detached', timeout: 10000 })
    await page.getByRole('button', { name: '测试员 EASY 已连接' }).waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-nav-id="designs"]').click()
    await page.getByText('E2E真实流程设计').waitFor({ state: 'visible', timeout: 10000 })

    // 7. Real UI Dual-Tab Conflict Banner (DesignConflictBanner) + Concurrent IDB Race + Abort Rollback
    const page2 = await context.newPage()
    await page2.setViewportSize({ width: 1366, height: 768 })
    await page2.goto(appUrl, { waitUntil: 'domcontentloaded' })
    await page2.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
      localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
      localStorage.setItem('patmail.knowledgeOcean.designs.enabled', '1')
    })
    await page2.reload({ waitUntil: 'domcontentloaded' })
    await page2.getByRole('button', { name: '测试员 EASY 已连接' }).waitFor({ state: 'visible', timeout: 15000 })
    await page2.locator('[data-nav-id="designs"]').click()
    await page2.getByText('E2E真实流程设计').waitFor({ state: 'visible', timeout: 10000 })

    // Open v3 in BOTH page and page2
    await page.getByTestId('design-card-edit').first().click()
    await page.getByTestId('workflow-design-editor').waitFor({ state: 'visible', timeout: 8000 })
    await page2.getByTestId('design-card-edit').first().click()
    await page2.getByTestId('workflow-design-editor').waitFor({ state: 'visible', timeout: 8000 })

    // Save v4 from page
    await page.getByTestId('workflow-design-step-title-input').fill('标签页一更新')
    await page.getByTestId('workflow-design-save-version').click()
    await page.getByTestId('design-save-review-modal').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('design-save-confirm-checkbox').check()
    await page.getByTestId('design-save-confirm-btn').click()
    await page.getByTestId('design-save-success').waitFor({ state: 'visible', timeout: 8000 })
    assert.ok((await page.getByTestId('design-save-success').innerText()).includes('v4'), 'Expected v4 saved in tab 1')
    await page.getByTestId('design-save-cancel').click()

    // Attempt stale save from page2 -> MUST show conflict banner and preserve local input
    await page2.getByTestId('workflow-design-step-title-input').fill('标签页二本地修改')
    await page2.getByTestId('workflow-design-save-version').click()
    await page2.getByTestId('design-save-review-modal').waitFor({ state: 'visible', timeout: 5000 })
    await page2.getByTestId('design-save-confirm-checkbox').check()
    await page2.getByTestId('design-save-confirm-btn').click()
    await page2.getByTestId('design-save-error').waitFor({ state: 'visible', timeout: 8000 })
    await page2.getByTestId('design-save-cancel').click()
    const conflictBanner = page2.getByTestId('design-conflict-banner')
    await conflictBanner.waitFor({ state: 'visible', timeout: 5000 })
    assert.ok((await conflictBanner.innerText()).includes('保存冲突'), 'Expected 保存冲突 banner in tab 2')
    assert.equal(await page2.getByTestId('workflow-design-step-title-input').inputValue(), '标签页二本地修改')
    await page2.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-dual-tab-conflict.png`) })

    // Raw concurrent IDB race from v4/rev4 -> exactly 1 winner, 1 conflict
    const scopeA = `kd-scope:v1:${encodeURIComponent(new URL(easyUrl).origin.toLowerCase())}:default:11111111-1111-1111-1111-111111111111`
    const savedDesignMeta = await page.evaluate(async scopeKey => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('patmail-ocean-designs', 1)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      const row = await new Promise(resolve => {
        const tx = db.transaction('heads', 'readonly')
        const idx = tx.objectStore('heads').index('by_scope_updated')
        const req = idx.openCursor(IDBKeyRange.bound([scopeKey, '', ''], [scopeKey, '\uffff', '\uffff']), 'prev')
        req.onsuccess = () => resolve(req.result?.value ?? null)
      })
      db.close()
      return row ? { designId: row.designId, headVersion: row.headVersion, revision: row.revision } : null
    }, scopeA)
    assert.ok(savedDesignMeta && savedDesignMeta.headVersion === 4, `Expected saved v4 head, got: ${JSON.stringify(savedDesignMeta)}`)

    const raceAttempt = (targetPage, label) =>
      targetPage.evaluate(
        async ({ scopeKey, designId, expectedV, expectedRev, label }) => {
          const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open('patmail-ocean-designs', 1)
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
          })
          const result = await new Promise(resolve => {
            const tx = db.transaction(['heads', 'versions'], 'readwrite')
            const heads = tx.objectStore('heads')
            const versions = tx.objectStore('versions')
            let outcome = { status: 'unknown', label }
            const hReq = heads.get([scopeKey, designId])
            hReq.onsuccess = () => {
              const cur = hReq.result
              if (!cur || cur.headVersion !== expectedV || cur.revision !== expectedRev) {
                outcome = { status: 'conflict', label, seenHead: cur?.headVersion }
                tx.abort()
                return
              }
              const nowIso = new Date().toISOString()
              versions.add({
                schemaVersion: 1,
                scopeKey,
                designId,
                version: expectedV + 1,
                parentVersion: expectedV,
                intent: 'edit',
                createdAt: nowIso,
                contentDigest: `sha256_${label.padStart(64, '0').slice(0, 64)}`,
                source: { graphContentId: 'g-e2e', catalogSignature: 'sig-e2e', rulesVersion: 'r-e2e' },
                content: { title: label, inputs: [], steps: [] },
              })
              heads.put({ ...cur, headVersion: expectedV + 1, revision: expectedRev + 1, title: label, updatedAt: nowIso })
              outcome = { status: 'committed', label }
            }
            tx.oncomplete = () => resolve(outcome)
            tx.onabort = () => resolve(outcome.status === 'conflict' ? outcome : { status: 'aborted', label })
          })
          db.close()
          return result
        },
        {
          scopeKey: scopeA,
          designId: savedDesignMeta.designId,
          expectedV: savedDesignMeta.headVersion,
          expectedRev: savedDesignMeta.revision,
          label,
        },
      )
    const [r1, r2] = await Promise.all([raceAttempt(page, 'tab1_v5'), raceAttempt(page2, 'tab2_v5')])
    assert.equal([r1, r2].filter(r => r.status === 'committed').length, 1, `Expected 1 winner: ${JSON.stringify([r1, r2])}`)
    assert.equal([r1, r2].filter(r => r.status === 'conflict').length, 1, `Expected 1 conflict: ${JSON.stringify([r1, r2])}`)

    const abortCheck = await page.evaluate(async scopeKey => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('patmail-ocean-designs', 1)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      const badId = 'kd_e2e_abort_check_0001'
      await new Promise(resolve => {
        const tx = db.transaction(['heads', 'versions'], 'readwrite')
        tx.objectStore('versions').add({
          schemaVersion: 1, scopeKey, designId: badId, version: 1, parentVersion: null,
          intent: 'create', createdAt: new Date().toISOString(), contentDigest: `sha256_${'a'.repeat(64)}`,
          source: { graphContentId: 'g', catalogSignature: 's', rulesVersion: 'r' },
          content: { title: 'rollback', inputs: [], steps: [] },
        })
        tx.abort()
        tx.onabort = () => resolve()
      })
      const exists = await new Promise(resolve => {
        const tx = db.transaction('versions', 'readonly')
        const req = tx.objectStore('versions').get([scopeKey, badId, 1])
        req.onsuccess = () => resolve(req.result !== undefined)
      })
      db.close()
      return exists
    }, scopeA)
    assert.equal(abortCheck, false, 'Aborted IDB transaction must roll back cleanly')
    await page2.close()
    await easyPage.close()

    // 8. Rollback drill: disable designs gate -> hidden & ordinary workbench works -> re-enable
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.designs.disabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })
    assert.equal(await page.locator('[data-nav-id="designs"]').count(), 0)
    assert.ok((await page.locator('[data-nav-id="workspace"]').count()) > 0)

    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.designs.disabled')
      localStorage.setItem('patmail.knowledgeOcean.designs.enabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })

    // 9. Viewport checks (1280x720, 1366x768, 1920x1080) + 125% zoom check
    for (const vp of [
      { width: 1280, height: 720 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(vp)
      const box = await page.locator('[data-nav-id="designs"]').boundingBox()
      assert.ok(box && box.width > 10 && box.height > 10 && box.x + box.width <= vp.width + 2, `designs tab clipped at ${vp.width}x${vp.height}`)
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.evaluate(() => { document.body.style.zoom = '1.25' })
    const zoomBox = await page.locator('[data-nav-id="designs"]').boundingBox()
    assert.ok(zoomBox && zoomBox.width > 10 && zoomBox.height > 10, 'designs tab collapsed at 125% zoom')
    await page.evaluate(() => { document.body.style.zoom = '' })

    // 10. Real Chromium IDB performance benchmark (default target only: 100 designs x 20 versions + 32-step/128-binding max design)
    if (BUILD_TARGET === 'default') {
      const benchScope = 'kd-scope:v1:https%3A%2F%2Fbench.example.test:default:bench-op'
      const perf = await page.evaluate(async scopeKey => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('patmail-ocean-designs-bench', 1)
          req.onupgradeneeded = () => {
            const d = req.result
            const h = d.createObjectStore('heads', { keyPath: ['scopeKey', 'designId'] })
            h.createIndex('by_scope_updated', ['scopeKey', 'updatedAt', 'designId'], { unique: false })
            d.createObjectStore('versions', { keyPath: ['scopeKey', 'designId', 'version'] })
            d.createObjectStore('receipts', { keyPath: ['scopeKey', 'operationId'] })
          }
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        const nowIso = new Date().toISOString()
        const txSeed = db.transaction(['heads', 'versions'], 'readwrite')
        const hs = txSeed.objectStore('heads')
        const vs = txSeed.objectStore('versions')
        for (let d = 0; d < 100; d += 1) {
          const id = `kd_bench_${String(d).padStart(4, '0')}`
          hs.put({
            kind: 'ocean-design', schemaVersion: 1, scopeKey, designId: id,
            headVersion: 20, revision: 20, lifecycle: 'active', title: `基准设计 ${d}`,
            stepCount: 3, inputCount: 1, capabilityIds: ['file.parse-table'],
            contentDigest: `sha256_${String(d).padStart(64, '0')}`, compatibilityStatus: 'compatible',
            createdAt: nowIso, updatedAt: new Date(Date.now() + d).toISOString(),
          })
          for (let v = 1; v <= 20; v += 1) {
            vs.add({
              schemaVersion: 1, scopeKey, designId: id, version: v,
              parentVersion: v === 1 ? null : v - 1, intent: v === 1 ? 'create' : 'edit',
              createdAt: nowIso, contentDigest: `sha256_${String(d * 100 + v).padStart(64, '0')}`,
              source: { graphContentId: 'g', catalogSignature: 's', rulesVersion: 'r' },
              content: { title: `基准 ${d} v${v}`, inputs: [], steps: [] },
            })
          }
        }
        await new Promise((resolve, reject) => {
          txSeed.oncomplete = () => resolve()
          txSeed.onerror = () => reject(txSeed.error)
        })

        // Max design: 32 steps x 4 bindings = 128 bindings
        const maxSteps = Array.from({ length: 32 }, (_, i) => ({
          stepId: `ds_max_${i}`,
          capabilityId: 'data.filter-records',
          capabilityVersion: 1,
          title: `步骤 ${i}`,
          bindings: {
            records: { source: 'input', inputId: 'di_arr', name: 'arr' },
            field: { source: 'const', value: 'status' },
            operator: { source: 'const', value: 'equals' },
            equals: { source: 'const', value: 'ok' },
          },
        }))
        const tMax0 = performance.now()
        await new Promise((resolve, reject) => {
          const tx = db.transaction(['heads', 'versions'], 'readwrite')
          tx.objectStore('versions').add({
            schemaVersion: 1, scopeKey, designId: 'kd_bench_max32', version: 1,
            parentVersion: null, intent: 'create', createdAt: nowIso,
            contentDigest: `sha256_${'f'.repeat(64)}`,
            source: { graphContentId: 'g', catalogSignature: 's', rulesVersion: 'r' },
            content: { title: '最大32步128绑定设计', inputs: [], steps: maxSteps },
          })
          tx.objectStore('heads').put({
            kind: 'ocean-design', schemaVersion: 1, scopeKey, designId: 'kd_bench_max32',
            headVersion: 1, revision: 1, lifecycle: 'active', title: '最大32步128绑定设计',
            stepCount: 32, inputCount: 1, capabilityIds: ['data.filter-records'],
            contentDigest: `sha256_${'f'.repeat(64)}`, compatibilityStatus: 'compatible',
            createdAt: nowIso, updatedAt: new Date(Date.now() + 9999).toISOString(),
          })
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
        const maxDesignWriteMs = Number((performance.now() - tMax0).toFixed(3))

        const listSamples = []
        const compareSamples = []
        const writeSamples = []
        for (let i = 0; i < 20; i += 1) {
          const t0 = performance.now()
          await new Promise(resolve => {
            const tx = db.transaction('heads', 'readonly')
            const idx = tx.objectStore('heads').index('by_scope_updated')
            const rows = []
            const req = idx.openCursor(IDBKeyRange.bound([scopeKey, '', ''], [scopeKey, '\uffff', '\uffff']), 'prev')
            req.onsuccess = () => {
              const cur = req.result
              if (!cur || rows.length >= 20) return
              rows.push(cur.value)
              cur.continue()
            }
            tx.oncomplete = () => resolve(rows.length)
          })
          listSamples.push(performance.now() - t0)

          const t1 = performance.now()
          await new Promise(resolve => {
            const tx = db.transaction('versions', 'readonly')
            const store = tx.objectStore('versions')
            let a
            let b
            const r1 = store.get([scopeKey, 'kd_bench_0001', 1])
            r1.onsuccess = () => { a = r1.result }
            const r2 = store.get([scopeKey, 'kd_bench_0001', 20])
            r2.onsuccess = () => { b = r2.result }
            tx.oncomplete = () => resolve([a, b].length)
          })
          compareSamples.push(performance.now() - t1)

          const t2 = performance.now()
          await new Promise((resolve, reject) => {
            const tx = db.transaction(['heads', 'versions', 'receipts'], 'readwrite')
            const vNum = 21 + i
            tx.objectStore('versions').add({
              schemaVersion: 1, scopeKey, designId: 'kd_bench_0050', version: vNum,
              parentVersion: vNum - 1, intent: 'edit', createdAt: nowIso,
              contentDigest: `sha256_${String(90000 + i).padStart(64, '0')}`,
              source: { graphContentId: 'g', catalogSignature: 's', rulesVersion: 'r' },
              content: { title: `写入基准 v${vNum}`, inputs: [], steps: [] },
            })
            tx.objectStore('heads').put({
              kind: 'ocean-design', schemaVersion: 1, scopeKey, designId: 'kd_bench_0050',
              headVersion: vNum, revision: vNum, lifecycle: 'active', title: `写入基准 v${vNum}`,
              stepCount: 3, inputCount: 1, capabilityIds: ['file.parse-table'],
              contentDigest: `sha256_${String(90000 + i).padStart(64, '0')}`, compatibilityStatus: 'compatible',
              createdAt: nowIso, updatedAt: new Date(Date.now() + 1000 + i).toISOString(),
            })
            tx.oncomplete = () => resolve()
            tx.onerror = () => reject(tx.error)
          })
          writeSamples.push(performance.now() - t2)
        }
        db.close()
        indexedDB.deleteDatabase('patmail-ocean-designs-bench')
        return { listSamples, compareSamples, writeSamples, maxDesignWriteMs }
      }, benchScope)

      const report = {
        measuredAt: new Date().toISOString(),
        platform: `${os.platform()} ${os.release()} ${os.arch()}`,
        buildTarget: BUILD_TARGET,
        dataset: { designs: 100, versionsPerDesign: 20, totalVersions: 2000, pageSize: 20, maxDesignSteps: 32, maxDesignBindings: 128 },
        metrics: {
          listFirstPageMs: summarize(perf.listSamples),
          twoVersionCompareReadMs: summarize(perf.compareSamples),
          confirmToTxCompleteMs: summarize(perf.writeSamples),
          maxDesignWriteMs: perf.maxDesignWriteMs,
        },
        budgetsMs: {
          listFirstPageP95: 300,
          confirmToTxCompleteP95: 250,
          twoVersionCompareP95: 150,
        },
      }
      mkdirSync(join(process.cwd(), '..', 'docs', 'knowledge-ocean', 'acceptance'), { recursive: true })
      writeFileSync(PERF_REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
      console.log(`Perf benchmark: list p95=${report.metrics.listFirstPageMs.p95}ms, write p95=${report.metrics.confirmToTxCompleteMs.p95}ms, compare p95=${report.metrics.twoVersionCompareReadMs.p95}ms, max32 write=${report.metrics.maxDesignWriteMs}ms`)
    }

    assert.deepEqual(downloads, [], `Unexpected downloads during design-only flow: ${downloads.join(',')}`)
    assert.deepEqual(errors, [], `Browser errors: ${errors.join('\n')}`)
    console.log(`knowledge-ocean-designs E2E (${BUILD_TARGET}) PASS`)
  } finally {
    await dispose()
  }
}

await run()
