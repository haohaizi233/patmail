// Real-entry E2E verification for Phase 14.5 Knowledge Ocean read-only capability
// discovery, visual composition preview, G3 narrow-column regression title geometry,
// 2D fallback, isolation checks, and 20 cold/warm/lifecycle measurements.
// Runs against clean production dist / dist-chrome108 (zero E2E test hooks exposed).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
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

async function main() {
  const target = process.env.PATMAIL_BUILD_TARGET || 'default'
  const perfOutPath = process.env.PATMAIL_OCEAN_COMPOSITION_PERF_OUT || ''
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

    // Enable cleanly
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.composition.disabled')
      localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
    await page.click('[data-testid="ko-sidebar-tab-capabilities"]')
    await page.waitForSelector('[data-testid="ko-composition-catalog"]', { timeout: 5_000 })

    // 4. Full Section 01 4-step demo flow
    await page.fill('[data-testid="ko-composition-search"]', '表格')
    await page.waitForSelector('[data-testid="ko-composition-card-file.parse-table"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-composition-add-file.parse-table"]')
    await page.waitForSelector('[data-testid="ko-composition-bar"]', { timeout: 5_000 })
    assert.ok((await page.locator('[data-testid="ko-composition-legend"]').innerText()).includes('组合预演 · 未执行'))

    // Declare tableText input & bind to parse.rawText
    await page.fill('[data-testid="ko-composition-input-name"]', 'tableText')
    await page.click('[data-testid="ko-composition-add-input"]')
    await page.click('[data-testid="ko-composition-bind-parse-table-1-rawText-input-tableText"]')

    // Add filter -> dedup -> export via candidate recommendation
    await page.click('[data-testid="ko-composition-output-records"]')
    await page.click('[data-testid="ko-composition-connect-data.filter-records-records"]')
    await page.click('[data-testid="ko-composition-output-records"]')
    await page.click('[data-testid="ko-composition-connect-data.deduplicate-records-records"]')
    await page.click('[data-testid="ko-composition-output-records"]')
    await page.click('[data-testid="ko-composition-connect-excel.export-sheet-records"]')

    const fourStepDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(fourStepDiag.compositionStepCount, 4)
    assert.equal(fourStepDiag.compositionLinkCount, 3)

    // Verify unconfirmed array item field warning is displayed on the filter step
    const filterStepBtn = page.locator('[data-testid="ko-composition-step-filter-records-1"]')
    await filterStepBtn.click()
    await page.waitForSelector('[data-testid="ko-composition-diagnostics"]', { timeout: 5_000 })
    const diagText = await page.locator('[data-testid="ko-composition-diagnostics"]').innerText()
    assert.ok(diagText.includes('status') || diagText.includes('尚未确认'))

    // Hold「过滤」via Space -> highlights upstream/downstream, release restores
    await filterStepBtn.focus()
    await page.keyboard.down('Space')
    await page.waitForFunction(
      () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHeldStepId === 'filter-records-1',
      undefined,
      { timeout: 5_000 },
    )
    await page.keyboard.up('Space')
    await page.waitForFunction(
      () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.compositionHeldStepId === null,
      undefined,
      { timeout: 5_000 },
    )

    // Incompatible trial: parse.total -> filter.records
    await filterStepBtn.click()
    await page.selectOption('[data-testid="ko-composition-trial-source"]', 'parse-table-1::total')
    await page.selectOption('[data-testid="ko-composition-trial-target"]', 'records')
    await page.click('[data-testid="ko-composition-trial-apply"]')
    await page.waitForSelector('[data-testid="ko-composition-trial-error"]', { timeout: 5_000 })
    const errText = await page.locator('[data-testid="ko-composition-trial-error"]').innerText()
    assert.ok(errText.includes('整数') && errText.includes('数组'), `Expected Chinese mismatch message, got: ${errText}`)
    await page.click('[data-testid="ko-composition-trial-cancel"]')

    // Undo / redo
    await page.click('[data-testid="ko-composition-undo"]')
    const afterUndo = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(afterUndo.compositionLinkCount, 2)
    await page.click('[data-testid="ko-composition-redo"]')
    const afterRedo = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(afterRedo.compositionLinkCount, 3)

    // 2D fallback & view switch preserve valid draft
    await page.selectOption('[data-testid="ko-quality-select"]', 'fallback')
    await page.waitForSelector('[data-testid="ko-fallback-2d"]', { timeout: 10_000 })
    await page.click('[data-testid="ko-view-engineering"]')
    await page.waitForTimeout(300)
    assert.equal((await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)).compositionStepCount, 4)
    await page.selectOption('[data-testid="ko-quality-select"]', 'balanced')
    await page.click('[data-testid="ko-view-business"]')
    await page.waitForTimeout(300)

    // Exit confirm & discard
    await page.click('[data-testid="ko-composition-exit"]')
    await page.waitForSelector('[data-testid="ko-composition-exit-confirm"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-composition-confirm-discard"]')
    await page.waitForTimeout(100)
    const afterExit = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(afterExit.compositionActive, false)
    assert.equal(afterExit.compositionStepCount, 0)

    // 5. 20 cold opens (isolated pages) + 20 warm capability-panel opens & 20 enter/exit lifecycle cycles
    const coldSamplesMs = []
    for (let i = 0; i < 20; i += 1) {
      const p2 = await context.newPage()
      await p2.setViewportSize({ width: 1366, height: 768 })
      await p2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await p2.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
      await p2.click('[data-testid="workflow-ocean-explore-btn"]')
      await p2.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
      const t0 = performance.now()
      await p2.click('[data-testid="ko-sidebar-tab-capabilities"]')
      await p2.waitForSelector('[data-testid="ko-composition-card-file.parse-table"]', { timeout: 5_000 })
      coldSamplesMs.push(Number((performance.now() - t0).toFixed(3)))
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
      coldOpen: {
        count: coldSamplesMs.length,
        p50Ms: nearestRankPercentile(coldSamplesMs, 0.5),
        p95Ms: nearestRankPercentile(coldSamplesMs, 0.95),
        maxMs: Math.max(...coldSamplesMs),
        samplesMs: coldSamplesMs,
      },
      warmOpen: {
        count: warmSamplesMs.length,
        p50Ms: nearestRankPercentile(warmSamplesMs, 0.5),
        p95Ms: nearestRankPercentile(warmSamplesMs, 0.95),
        maxMs: Math.max(...warmSamplesMs),
        samplesMs: warmSamplesMs,
      },
      lifecycleCycles20: { before: beforeCycles, after: afterCycles },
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
        `downloads=0 externalRequests=0`,
    )
  } finally {
    await cleanup()
  }
}

main().catch(err => {
  console.error('KNOWLEDGE_OCEAN_COMPOSITION_E2E_FAILED:', err)
  process.exit(1)
})
