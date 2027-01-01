// Real-entry E2E verification for Phase 14.5-R Knowledge Ocean read-only capability
// discovery, visual composition preview, R01-R08 correctness/legibility hardening,
// G3 narrow-column regression title geometry, 2D fallback, isolation checks,
// and 20 cold/warm/lifecycle measurements split by phase.
// Runs against clean production dist / dist-chrome108 (zero E2E test hooks exposed).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { canonicalJson } from '../../src/knowledge-ocean/ocean-canonical.mjs'
import { extensionWorker } from './support/browser.mjs'
import { distDir, tmpPath } from './support/paths.mjs'

function nearestRankPercentile(samples, p) {
  if (!samples.length) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(3))
}

function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex')
}

function readBundleMeta(view) {
  const viewDir = join(distDir, 'assets', 'knowledge-ocean', view)
  const ptr = JSON.parse(readFileSync(join(viewDir, 'current.json'), 'utf8'))
  const proj = JSON.parse(readFileSync(join(viewDir, ptr.generationDir, 'projection.json'), 'utf8'))
  return {
    view,
    contentId: ptr.contentId,
    projectionDigest: ptr.projectionDigest,
    sourceDigest: proj.sourceDigest,
    sourceCommit: proj.sourceCommit,
  }
}

function makeG3RegressionSummary(meta) {
  const reasons = Array.from({ length: 12 }, (_, i) => ({
    seedId: `seed:file_module_modified:patmail-extension/src/very/long/path/module-${i}.ts`,
    kind: 'file_module_modified',
    granularity: 'file_module',
    side: 'both',
    filePath: `patmail-extension/src/very/long/path/module-${i}.ts`,
    baseGrade: 'confirmed',
    headGrade: 'confirmed',
  }))
  const byWorkflow = [
    {
      workflowId: 'workflow:agentQuota',
      label: '代理人数据统计',
      priority: 'P3_file_level',
      reasonCount: 13,
      totalReasonCount: 13,
      truncatedReasonCount: 1,
      reasons,
      testStatus: '待补用例',
    },
    ...Array.from({ length: 18 }, (_, i) => ({
      workflowId: `workflow:wf-${i}`,
      label: `工作流${i + 1}`,
      priority: 'P3_file_level',
      reasonCount: 1,
      totalReasonCount: 1,
      truncatedReasonCount: 0,
      reasons: [
        {
          seedId: `seed:file_module_modified:patmail-extension/src/w${i}.ts`,
          kind: 'file_module_modified',
          granularity: 'file_module',
          side: 'both',
          filePath: `patmail-extension/src/w${i}.ts`,
          baseGrade: 'confirmed',
          headGrade: 'confirmed',
        },
      ],
      testStatus: '待补用例',
    })),
  ]
  const core = {
    schemaVersion: 2,
    analysisVersion: '14.4.1-impact-r1',
    view: meta.view,
    contentId: meta.contentId,
    projectionDigest: meta.projectionDigest,
    sourceDigest: meta.sourceDigest,
    reportDigest: 'b'.repeat(64),
    baseCommit: 'd87e8d75218b051212586117c7c7fa44a7457722',
    headCommit: meta.sourceCommit,
    fileAnalysisMode: 'manifest',
    fileAnalysisNotice: null,
    totalChangedFiles: 19,
    graphDiffSummary: null,
    seedAccounting: null,
    excludedChangesCount: 0,
    excludedChanges: [],
    removedEdges: [],
    byWorkflow,
    gaps: [],
    coverageStatus: 'complete',
    disclaimer: '静态可达范围不代表实际运行',
  }
  return { ...core, summaryDigest: sha256Hex(canonicalJson(core)) }
}

async function getExtensionUrl(context) {
  const sw = await extensionWorker(context)
  const extId = new URL(sw.url()).host
  return `chrome-extension://${extId}/app.html#/workflow`
}

function readStepIds(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.ko-composition-step-btn')).map(el =>
      el.dataset.testid.replace('ko-composition-step-', ''),
    ),
  )
}

async function assertMarkerGeometry(page, label) {
  const report = await page.evaluate(() => {
    const stage = document.querySelector('[data-testid="ko-stage"]')
    if (!stage) return { ok: false, reason: 'missing ko-stage' }
    const sr = stage.getBoundingClientRect()
    const markers = Array.from(document.querySelectorAll('.ko-composition-marker')).map(el => {
      const r = el.getBoundingClientRect()
      const cx = r.left + r.width / 2
      const cy = r.top + r.height / 2
      const topEl = document.elementFromPoint(cx, cy)
      return {
        id: el.dataset.testid,
        order: Number(el.dataset.stepOrder || 0),
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        cx,
        cy,
        clickable: Boolean(topEl && (topEl === el || el.contains(topEl))),
      }
    })
    const labels = Array.from(document.querySelectorAll('.ko-label')).map(el => {
      const r = el.getBoundingClientRect()
      return { text: el.textContent || '', left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    })
    const overlaps = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom)
    const markerOverlaps = []
    const labelOverlaps = []
    const outOfBounds = []
    for (let i = 0; i < markers.length; i += 1) {
      const m = markers[i]
      if (m.cx < sr.left || m.cx > sr.right || m.cy < sr.top || m.cy > sr.bottom) {
        outOfBounds.push(m.id)
      }
      for (let j = i + 1; j < markers.length; j += 1) {
        if (overlaps(m, markers[j])) markerOverlaps.push(`${m.id}<->${markers[j].id}`)
      }
      for (const lbl of labels) {
        if (overlaps(m, lbl)) labelOverlaps.push(`${m.order}:${lbl.text}`)
      }
    }
    return {
      ok: true,
      count: markers.length,
      markerOverlaps,
      labelOverlaps,
      outOfBounds,
      unclickable: markers.filter(m => !m.clickable).map(m => m.id),
    }
  })
  assert.ok(report.ok, `[${label}] stage missing`)
  assert.equal(report.count, 4, `[${label}] expected 4 step markers, got ${report.count}`)
  assert.deepEqual(report.outOfBounds, [], `[${label}] markers out of viewport: ${report.outOfBounds.join(', ')}`)
  assert.deepEqual(report.markerOverlaps, [], `[${label}] markers overlap each other: ${report.markerOverlaps.join(', ')}`)
  assert.deepEqual(report.labelOverlaps, [], `[${label}] markers overlap ordinary labels: ${report.labelOverlaps.join(', ')}`)
  assert.deepEqual(report.unclickable, [], `[${label}] markers unclickable: ${report.unclickable.join(', ')}`)
  return report
}

async function main() {
  const target = process.env.PATMAIL_BUILD_TARGET || 'default'
  const perfOutPath = process.env.PATMAIL_OCEAN_COMPOSITION_PERF_OUT || ''
  const screenshotDir = process.env.PATMAIL_OCEAN_SCREENSHOT_DIR || ''
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true })
  const profileDir = tmpPath(`ko-composition-e2e-${target}-${Date.now()}`)
  const bizMeta = readBundleMeta('business')

  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chromium',
    headless: true,
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [
      `--disable-extensions-except=${distDir}`,
      `--load-extension=${distDir}`,
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
    ],
    viewport: { width: 1366, height: 768 },
  })
  const cleanup = async () => {
    await context.close()
    rmSync(profileDir, { recursive: true, force: true })
  }

  const pageErrors = []
  const externalRequests = []
  const downloads = []
  const g3Summary = makeG3RegressionSummary(bizMeta)

  try {
    const page = context.pages()[0] ?? (await context.newPage())
    await page.setViewportSize({ width: 1366, height: 768 })
    page.on('pageerror', err => pageErrors.push(String(err)))
    page.on('download', dl => downloads.push(dl.suggestedFilename()))
    await page.route('**/*', route => {
      const url = route.request().url()
      if (url.startsWith('chrome-extension://')) {
        if (url.endsWith('/impact-summary.json')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(g3Summary) })
        }
        return route.continue()
      }
      if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) {
        return route.continue()
      }
      externalRequests.push(url)
      return route.abort()
    })

    const appUrl = await getExtensionUrl(context)
    const browserVersion = context.browser()?.version() ?? 'unknown'

    // 1. Default OFF check
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
    assert.equal(await page.evaluate(() => typeof window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__), 'undefined')
    assert.equal(await page.locator('[data-testid="ko-sidebar-tab-capabilities"]').count(), 0, 'Composition tab must stay OFF by default')

    // 2. G3 narrow-column regression title geometry check at 1280x720, 1366x768, 1920x1080
    await page.click('[data-testid="ko-sidebar-tab-changes"]')
    await page.waitForSelector('[data-testid="ko-regression-list"]', { timeout: 10_000 })
    const g3Results = {}
    for (const [w, h] of [
      [1280, 720],
      [1366, 768],
      [1920, 1080],
    ]) {
      await page.setViewportSize({ width: w, height: h })
      await page.waitForTimeout(100)
      const metrics = await page.evaluate(() => {
        const titleEl = Array.from(document.querySelectorAll('.ko-regression-row-title')).find(el =>
          el.textContent?.includes('代理人数据统计'),
        )
        if (!titleEl) return null
        const rect = titleEl.getBoundingClientRect()
        const range = document.createRange()
        range.selectNodeContents(titleEl)
        const lineRects = Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1)
        const distinctTops = new Set(lineRects.map(r => Math.round(r.top / 4)))
        return { width: Math.round(rect.width), height: Math.round(rect.height), lineCount: distinctTops.size }
      })
      assert.ok(metrics, `G3 title element missing at ${w}x${h}`)
      assert.ok(metrics.lineCount <= 2, `G3 title wrapped to ${metrics.lineCount} lines at ${w}x${h}`)
      assert.ok(metrics.width >= 80, `G3 title squeezed to ${metrics.width}px at ${w}x${h}`)
      g3Results[`${w}x${h}`] = metrics
    }
    await page.setViewportSize({ width: 1366, height: 768 })

    // 3. Explicit enable & disable precedence
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
      localStorage.setItem('patmail.knowledgeOcean.composition.disabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
    assert.equal(await page.locator('[data-testid="ko-sidebar-tab-capabilities"]').count(), 0, 'Disable flag must override enable')

    // Enable cleanly & inject read-only write spy (reset before composition ops)
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.composition.disabled')
      localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
    await page.evaluate(() => {
      window.__koIoWrites = []
      for (const [obj, keys] of [
        [Storage.prototype, ['setItem', 'removeItem', 'clear']],
        [IDBObjectStore.prototype, ['add', 'put', 'clear', 'delete']],
      ]) {
        for (const k of keys) {
          const orig = obj[k]
          obj[k] = function (...args) {
            window.__koIoWrites.push(k)
            return orig.apply(this, args)
          }
        }
      }
    })

    // Start from 'assets' tab so we can verify R07 snapshot restoration!
    await page.click('[data-testid="ko-sidebar-tab-assets"]')
    await page.click('[data-testid="ko-sidebar-tab-capabilities"]')
    await page.waitForSelector('[data-testid="ko-composition-catalog"]', { timeout: 5_000 })

    // 4. Full 4-step demo flow (reading actual step IDs from DOM)
    await page.fill('[data-testid="ko-composition-search"]', '表格')
    await page.waitForSelector('[data-testid="ko-composition-card-file.parse-table"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-composition-add-file.parse-table"]')
    await page.waitForSelector('[data-testid="ko-composition-bar"]', { timeout: 5_000 })
    assert.ok((await page.locator('[data-testid="ko-composition-legend"]').innerText()).includes('组合预演 · 未执行'))
    const [parseId] = await readStepIds(page)

    // Declare tableText input & bind to parse.rawText
    await page.fill('[data-testid="ko-composition-input-name"]', 'tableText')
    await page.click('[data-testid="ko-composition-add-input"]')
    await page.click(`[data-testid="ko-composition-bind-${parseId}-rawText-input-tableText"]`)

    // Add filter -> dedup -> export via atomic "加入并连接"
    await page.click('[data-testid="ko-composition-output-records"]')
    await page.click('[data-testid="ko-composition-connect-data.filter-records-records"]')
    await page.click('[data-testid="ko-composition-output-records"]')
    await page.click('[data-testid="ko-composition-connect-data.deduplicate-records-records"]')
    await page.click('[data-testid="ko-composition-output-records"]')
    await page.click('[data-testid="ko-composition-connect-excel.export-sheet-records"]')

    const [pId, fId, dId, eId] = await readStepIds(page)
    const fourStepDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(fourStepDiag.compositionStepCount, 4)
    assert.equal(fourStepDiag.compositionLinkCount, 3)

    // R05: 1 Undo after "加入并连接" restores 3 steps / 2 links + no orphan export!
    await page.click('[data-testid="ko-composition-undo"]')
    const afterUndoR05 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(afterUndoR05.compositionStepCount, 3, 'R05: single Undo must remove joined export step')
    assert.equal(afterUndoR05.compositionLinkCount, 2, 'R05: single Undo must restore 2 links')
    await page.click('[data-testid="ko-composition-redo"]')
    const afterRedoR05 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(afterRedoR05.compositionStepCount, 4)
    assert.equal(afterRedoR05.compositionLinkCount, 3)

    // R08: Verify 3D step marker geometry at 1366x768, 1280x720, 1920x1080 + Focus toggle
    const geometryReport = { mode3d: {}, mode2d: {} }
    for (const [w, h] of [
      [1366, 768],
      [1280, 720],
      [1920, 1080],
    ]) {
      await page.setViewportSize({ width: w, height: h })
      await page.waitForTimeout(350)
      geometryReport.mode3d[`${w}x${h}`] = await assertMarkerGeometry(page, `${target}-3d-${w}x${h}`)
      if (screenshotDir && w === 1366) {
        await page.screenshot({ path: join(screenshotDir, `${target}-3d-1366.png`) })
      }
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.click('[data-testid="ko-composition-focus-toggle"]')
    await page.waitForTimeout(200)
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)).compositionCameraFocused, true)
    await page.click('[data-testid="ko-composition-focus-toggle"]')
    await page.waitForTimeout(200)
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)).compositionCameraFocused, false)

    // R08: Hold step 2 via Space -> ONLY 2 adjacent links highlighted, release restores 3!
    const preHold = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHighlightedLinkIds)
    assert.equal(preHold.length, 3)
    const filterStepBtn = page.locator(`[data-testid="ko-composition-step-${fId}"]`)
    await filterStepBtn.focus()
    await page.keyboard.down('Space')
    await page.waitForFunction(
      id => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHeldStepId === id,
      fId,
      { timeout: 5_000 },
    )
    const duringHold = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHighlightedLinkIds)
    assert.equal(duringHold.length, 2, `Expected 2 adjacent links while holding filter, got ${duringHold.length}`)
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, `${target}-3d-hold-1366.png`) })
    }
    await page.keyboard.up('Space')
    await page.waitForFunction(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHeldStepId === null, undefined, { timeout: 5_000 })
    const postHold = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHighlightedLinkIds)
    assert.equal(postHold.length, 3)

    // R07: Trigger trial error on filter -> switch to export -> error MUST clear!
    await filterStepBtn.click()
    await page.selectOption('[data-testid="ko-composition-trial-source"]', `${pId}::total`)
    await page.selectOption('[data-testid="ko-composition-trial-target"]', 'records')
    await page.click('[data-testid="ko-composition-trial-apply"]')
    await page.waitForSelector('[data-testid="ko-composition-trial-error"]', { timeout: 5_000 })
    const errText = await page.locator('[data-testid="ko-composition-trial-error"]').innerText()
    assert.ok(errText.includes('整数') && errText.includes('数组'))
    await page.click(`[data-testid="ko-composition-step-${eId}"]`)
    assert.equal(await page.locator('[data-testid="ko-composition-trial-error"]').count(), 0, 'R07: stale trial error leaked to export step')

    // R03: Trial parse.records -> export.records opens replace confirmation without mutating draft
    await page.selectOption('[data-testid="ko-composition-trial-source"]', `${pId}::records`)
    await page.selectOption('[data-testid="ko-composition-trial-target"]', 'records')
    await page.click('[data-testid="ko-composition-trial-apply"]')
    await page.waitForSelector('[data-testid="ko-composition-replace-confirm"]', { timeout: 5_000 })
    const replaceText = await page.locator('[data-testid="ko-composition-replace-confirm"]').innerText()
    assert.ok(replaceText.includes('跳过'), 'R03: expected skipped-steps impact warning')
    await page.click('[data-testid="ko-composition-cancel-replace"]')
    // Cancel kept dedup binding intact
    const inspectorAfterCancel = await page.locator('[data-testid="ko-composition-inspector"]').innerText()
    assert.ok(inspectorAfterCancel.includes(`${dId}.records`))
    // Trial again and confirm replace, then 1 Undo restores dedup
    await page.selectOption('[data-testid="ko-composition-trial-source"]', `${pId}::records`)
    await page.selectOption('[data-testid="ko-composition-trial-target"]', 'records')
    await page.click('[data-testid="ko-composition-trial-apply"]')
    await page.click('[data-testid="ko-composition-confirm-replace"]')
    assert.ok((await page.locator('[data-testid="ko-composition-inspector"]').innerText()).includes(`${pId}.records`))
    await page.click('[data-testid="ko-composition-undo"]')
    await page.click(`[data-testid="ko-composition-step-${eId}"]`)
    assert.ok((await page.locator('[data-testid="ko-composition-inspector"]').innerText()).includes(`${dId}.records`))

    // R04: Click 绑 tableText on filter.records -> rejected, original parse.records binding preserved!
    await filterStepBtn.click()
    await page.click(`[data-testid="ko-composition-bind-${fId}-records-input-tableText"]`)
    await page.waitForSelector('[data-testid="ko-composition-trial-error"]', { timeout: 5_000 })
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)).compositionLinkCount, 3)
    assert.ok((await page.locator('[data-testid="ko-composition-inspector"]').innerText()).includes(`${pId}.records`))
    await page.click('[data-testid="ko-composition-trial-cancel"]')

    // R06: Illegal move filter left before parse (button AND keyboard Alt+ArrowLeft) -> rejected BEFORE mutating!
    await page.click(`[data-testid="ko-composition-move-left-${fId}"]`)
    await page.waitForSelector('[data-testid="ko-composition-move-error"]', { timeout: 5_000 })
    assert.deepEqual(await readStepIds(page), [pId, fId, dId, eId])
    await filterStepBtn.focus()
    await page.keyboard.press('Alt+ArrowLeft')
    await page.waitForSelector('[data-testid="ko-composition-move-error"]', { timeout: 5_000 })
    assert.deepEqual(await readStepIds(page), [pId, fId, dId, eId])

    // R07: Space hold released cleanly by Tab / blur
    await filterStepBtn.focus()
    await page.keyboard.down('Space')
    await page.waitForFunction(id => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHeldStepId === id, fId, { timeout: 5_000 })
    await page.keyboard.press('Tab')
    await page.waitForFunction(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHeldStepId === null, undefined, { timeout: 5_000 })
    await page.keyboard.up('Space')
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHighlightedLinkIds)).length, 3)

    // R08: prefers-reduced-motion: reduce keeps markers clear & non-overlapping
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.waitForTimeout(200)
    await assertMarkerGeometry(page, `${target}-3d-reduced-motion`)
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    // R06: Removing referenced filter shows impact preview; cancel keeps 4 steps / 3 links
    await page.click(`[data-testid="ko-composition-remove-${fId}"]`)
    await page.waitForSelector('[data-testid="ko-composition-remove-confirm"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-composition-cancel-remove"]')
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)).compositionStepCount, 4)

    // R08: 2D fallback geometry assertions at 1366x768, 1280x720, 1920x1080
    await page.selectOption('[data-testid="ko-quality-select"]', 'fallback')
    await page.waitForSelector('[data-testid="ko-fallback-2d"]', { timeout: 10_000 })
    for (const [w, h] of [
      [1366, 768],
      [1280, 720],
      [1920, 1080],
    ]) {
      await page.setViewportSize({ width: w, height: h })
      await page.waitForTimeout(350)
      geometryReport.mode2d[`${w}x${h}`] = await assertMarkerGeometry(page, `${target}-2d-${w}x${h}`)
      if (screenshotDir && w === 1366) {
        await page.screenshot({ path: join(screenshotDir, `${target}-2d-1366.png`) })
      }
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.selectOption('[data-testid="ko-quality-select"]', 'balanced')
    await page.waitForTimeout(200)

    // R07: Top 返回工作台 opens dirty-draft exit confirm (Explorer stays mounted), 继续编辑 keeps draft
    await page.click('[data-testid="ko-back-workbench"]')
    await page.waitForSelector('[data-testid="ko-composition-exit-confirm"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-composition-continue-edit"]')
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)).compositionStepCount, 4)

    // Exit confirm & discard restores prior 'assets' tab!
    await page.click('[data-testid="ko-composition-exit"]')
    await page.waitForSelector('[data-testid="ko-composition-exit-confirm"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-composition-confirm-discard"]')
    await page.waitForTimeout(150)
    const afterExit = await page.evaluate(() => ({
      diag: window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__,
      assetsSelected: document.querySelector('[data-testid="ko-sidebar-tab-assets"]')?.getAttribute('aria-selected'),
    }))
    assert.equal(afterExit.diag.compositionActive, false)
    assert.equal(afterExit.diag.compositionStepCount, 0)
    assert.equal(afterExit.assetsSelected, 'true', 'R07: exiting composition must restore prior sidebarTab=assets')

    // R02: Fresh draft rows:array with otherOnly -> review warning (NOT structurally_valid)
    await page.click('[data-testid="ko-sidebar-tab-capabilities"]')
    await page.fill('[data-testid="ko-composition-search"]', '')
    await page.click('[data-testid="ko-composition-add-data.filter-records"]')
    const [soloF] = await readStepIds(page)
    await page.fill('[data-testid="ko-composition-input-name"]', 'rows')
    await page.getByLabel('输入符号类型').selectOption('array')
    await page.getByLabel('可选行内字段声明').fill('otherOnly')
    await page.click('[data-testid="ko-composition-add-input"]')
    await page.click(`[data-testid="ko-composition-bind-${soloF}-records-input-rows"]`)
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)).compositionState, 'review')

    // R01: Two distinct inputs (tableText / otherTable) delete-B -> copy-A -> never recycles B!
    await page.click('[data-testid="ko-composition-exit"]')
    await page.click('[data-testid="ko-composition-confirm-discard"]')
    await page.click('[data-testid="ko-sidebar-tab-capabilities"]')
    await page.click('[data-testid="ko-composition-add-file.parse-table"]')
    const [aId] = await readStepIds(page)
    await page.fill('[data-testid="ko-composition-input-name"]', 'tableText')
    await page.getByLabel('输入符号类型').selectOption('string')
    await page.getByLabel('可选行内字段声明').fill('')
    await page.click('[data-testid="ko-composition-add-input"]')
    await page.click(`[data-testid="ko-composition-bind-${aId}-rawText-input-tableText"]`)
    await page.click(`[data-testid="ko-composition-dup-${aId}"]`)
    const afterDup = await readStepIds(page)
    const bId = afterDup.find(x => x !== aId)
    await page.fill('[data-testid="ko-composition-input-name"]', 'otherTable')
    await page.click('[data-testid="ko-composition-add-input"]')
    await page.click(`[data-testid="ko-composition-bind-${bId}-rawText-input-otherTable"]`)
    await page.click('[data-testid="ko-composition-output-records"]')
    await page.click('[data-testid="ko-composition-connect-data.filter-records-records"]')
    await page.click(`[data-testid="ko-composition-remove-${bId}"]`)
    await page.click('[data-testid="ko-composition-confirm-remove"]')
    await page.click(`[data-testid="ko-composition-dup-${aId}"]`)
    const afterCopyC = await readStepIds(page)
    assert.ok(!afterCopyC.includes(bId), `R01: deleted step ID ${bId} was recycled! got ${afterCopyC.join(',')}`)
    const r01Diag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.ok(r01Diag.compositionErrorCodes.includes('MISSING_UPSTREAM_STEP'))
    assert.equal(r01Diag.compositionLinkCount, 0)
    assert.equal(r01Diag.compositionBrokenLinkCount, 1)

    // Verify 0 storage/IDB writes during all composition operations
    const ioWrites = await page.evaluate(() => window.__koIoWrites)
    assert.deepEqual(ioWrites, [], `Expected 0 storage/IDB writes during composition, got: ${ioWrites.join(', ')}`)

    // R07: Real account scope epoch change via chrome.storage.local wipes search query & draft WITHOUT confirmation
    await page.fill('[data-testid="ko-composition-search"]', 'filter')
    await page.evaluate(() => chrome.storage.local.set({ patmail_telemetry_scope_epoch_v1: Date.now() }))
    await page.waitForFunction(
      () => document.querySelector('[data-testid="ko-composition-bar"]') === null,
      undefined,
      { timeout: 5_000 },
    )
    assert.equal(await page.locator('[data-testid="ko-composition-exit-confirm"]').count(), 0)
    assert.equal(await page.locator('[data-testid="ko-composition-search"]').inputValue(), '')

    // 5. 20 cold opens (isolated pages) + 20 warm capability-panel opens & 20 enter/exit lifecycle cycles
    const coldPageLoadMs = []
    const coldExplorerOpenMs = []
    const coldPanelOpenMs = []
    for (let i = 0; i < 20; i += 1) {
      const p2 = await context.newPage()
      await p2.setViewportSize({ width: 1366, height: 768 })
      const tPage = performance.now()
      await p2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await p2.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
      coldPageLoadMs.push(Number((performance.now() - tPage).toFixed(3)))
      const tExp = performance.now()
      await p2.click('[data-testid="workflow-ocean-explore-btn"]')
      await p2.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
      coldExplorerOpenMs.push(Number((performance.now() - tExp).toFixed(3)))
      const tPanel = performance.now()
      await p2.click('[data-testid="ko-sidebar-tab-capabilities"]')
      await p2.waitForSelector('[data-testid="ko-composition-card-file.parse-table"]', { timeout: 5_000 })
      coldPanelOpenMs.push(Number((performance.now() - tPanel).toFixed(3)))
      await p2.close()
    }

    const beforeCycles = await page.evaluate(() => ({
      resources: window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.trackedResources,
      canvases: document.querySelectorAll('canvas').length,
    }))
    const warmSamplesMs = []
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now()
      await page.click('[data-testid="ko-sidebar-tab-capabilities"]')
      await page.waitForSelector('[data-testid="ko-composition-catalog"]', { timeout: 5_000 })
      warmSamplesMs.push(Number((performance.now() - t0).toFixed(3)))
      await page.click('[data-testid="ko-composition-add-file.parse-table"]')
      await page.click('[data-testid="ko-composition-exit"]')
      await page.click('[data-testid="ko-composition-confirm-discard"]')
    }
    const afterCycles = await page.evaluate(() => ({
      resources: window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.trackedResources,
      canvases: document.querySelectorAll('canvas').length,
    }))
    assert.equal(afterCycles.canvases, beforeCycles.canvases, 'Canvas count must remain constant across 20 cycles')
    assert.ok(afterCycles.resources <= beforeCycles.resources + 4, `Resource leak across 20 cycles: ${beforeCycles.resources} -> ${afterCycles.resources}`)

    // Reload leaves 0 draft
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)).compositionStepCount, 0)

    // 6. Disable composition rollback check: capability tab gone, PDF.js static lookup still returns 3 owners
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.composition.disabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
    assert.equal(await page.locator('[data-testid="ko-sidebar-tab-capabilities"]').count(), 0)
    await page.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
    await page.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
    await page.waitForSelector('[data-testid="ko-impact-wf-count"]', { timeout: 5_000 })
    assert.equal((await page.locator('[data-testid="ko-impact-wf-count"]').innerText()).trim(), '3')

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`)
    assert.equal(externalRequests.length, 0, `Unexpected external requests: ${externalRequests.join(', ')}`)
    assert.equal(downloads.length, 0, `Unexpected downloads during preview: ${downloads.join(', ')}`)

    const summary = {
      target,
      browserVersion,
      renderingMode: 'swiftshader-software-webgl',
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      g3Results,
      geometryReport,
      coldPageLoad: {
        count: coldPageLoadMs.length,
        p50Ms: nearestRankPercentile(coldPageLoadMs, 0.5),
        p95Ms: nearestRankPercentile(coldPageLoadMs, 0.95),
        maxMs: Math.max(...coldPageLoadMs),
      },
      coldExplorerOpen: {
        count: coldExplorerOpenMs.length,
        p50Ms: nearestRankPercentile(coldExplorerOpenMs, 0.5),
        p95Ms: nearestRankPercentile(coldExplorerOpenMs, 0.95),
        maxMs: Math.max(...coldExplorerOpenMs),
      },
      coldOpen: {
        count: coldPanelOpenMs.length,
        p50Ms: nearestRankPercentile(coldPanelOpenMs, 0.5),
        p95Ms: nearestRankPercentile(coldPanelOpenMs, 0.95),
        maxMs: Math.max(...coldPanelOpenMs),
        samplesMs: coldPanelOpenMs,
      },
      warmOpen: {
        count: warmSamplesMs.length,
        p50Ms: nearestRankPercentile(warmSamplesMs, 0.5),
        p95Ms: nearestRankPercentile(warmSamplesMs, 0.95),
        maxMs: Math.max(...warmSamplesMs),
        samplesMs: warmSamplesMs,
      },
      lifecycleCycles20: { before: beforeCycles, after: afterCycles },
      ioWrites: 0,
      externalRequests: externalRequests.length,
      downloads: downloads.length,
      pageErrors: pageErrors.length,
    }
    if (perfOutPath) writeFileSync(perfOutPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
    console.log(
      `KNOWLEDGE_OCEAN_COMPOSITION_E2E_OK target=${target} browser=${browserVersion} ` +
        `coldP50=${summary.coldOpen.p50Ms} coldP95=${summary.coldOpen.p95Ms} ` +
        `warmP50=${summary.warmOpen.p50Ms} warmP95=${summary.warmOpen.p95Ms} ` +
        `g3_1280=${g3Results['1280x720'].lineCount}L g3_1366=${g3Results['1366x768'].lineCount}L g3_1920=${g3Results['1920x1080'].lineCount}L ` +
        `ioWrites=0 downloads=0 externalRequests=0`,
    )
  } finally {
    await cleanup()
  }
}

main().catch(err => {
  console.error('KNOWLEDGE_OCEAN_COMPOSITION_E2E_FAILED:', err)
  process.exit(1)
})
