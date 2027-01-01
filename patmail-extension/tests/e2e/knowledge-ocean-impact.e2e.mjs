// Real-entry E2E & performance verification for Phase 14.4-R Knowledge Ocean Asset Impact & Reuse.
// Runs against clean production dist / dist-chrome108 (zero E2E test hooks exposed).
// Covers:
// - PDF.js static lookup (3 owners), real DOM keyboard hold/release (1 <-> 3), 3 tabs, jump & return, Esc
// - All 8 optional change-summary scenarios (not_provided, valid_non_empty w/ 13 reasons & truncation,
//   valid_empty, stale_mismatch, corrupt_tampered, oversized_utf8, same_graph_different_base, aborted_late_response)
// - 2D fallback mode, reduced motion, 1920x1080 viewport check
// - 500-cycle sync dispatch AND 500-cycle frame-verified interaction checks (resource/canvas/solve flatness)
// - 20 cold + 20 warm re-enter performance samples (P50 / P95 / max / full sample arrays)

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

async function getExtensionUrl(context) {
  const sw = await extensionWorker(context)
  const extId = new URL(sw.url()).host
  return `chrome-extension://${extId}/app.html#/workflow`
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

function makeSignedSummaryV2(meta, overrides = {}) {
  const core = {
    schemaVersion: 2,
    analysisVersion: '14.4.1-impact-r1',
    view: meta.view,
    contentId: meta.contentId,
    projectionDigest: meta.projectionDigest,
    sourceDigest: meta.sourceDigest,
    reportDigest: 'a'.repeat(64),
    baseCommit: 'd87e8d75218b051212586117c7c7fa44a7457722',
    headCommit: meta.sourceCommit,
    fileAnalysisMode: 'manifest',
    fileAnalysisNotice: null,
    totalChangedFiles: 2,
    graphDiffSummary: null,
    seedAccounting: null,
    excludedChangesCount: 0,
    excludedChanges: [],
    removedEdges: [],
    byWorkflow: [],
    gaps: [],
    coverageStatus: 'complete',
    disclaimer: '静态可达范围不代表实际运行',
    ...overrides,
  }
  const summaryDigest = sha256Hex(canonicalJson(core))
  return { ...core, summaryDigest }
}

function makeValidNonEmptySummary(meta) {
  const reasons = []
  reasons.push({
    seedId: 'seed:edge_removed:e-old-pdf',
    kind: 'edge_removed',
    granularity: 'semantic_edge',
    side: 'base_only',
    nodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs',
    edgeId: 'e-old-pdf',
    baseGrade: 'confirmed',
    headGrade: null,
  })
  reasons.push({
    seedId: 'seed:node_modified:ghost',
    kind: 'node_updated',
    granularity: 'semantic_node',
    side: 'head_only',
    nodeId: 'module:src/does-not-exist-in-business-view.ts',
    baseGrade: null,
    headGrade: 'conditional',
  })
  for (let i = 1; i <= 10; i += 1) {
    reasons.push({
      seedId: `seed:file_module_modified:patmail-extension/src/m${i}.ts`,
      kind: 'file_module_modified',
      granularity: 'file_module',
      side: 'both',
      filePath: `patmail-extension/src/m${i}.ts`,
      baseGrade: 'confirmed',
      headGrade: 'confirmed',
    })
  }
  return makeSignedSummaryV2(meta, {
    totalChangedFiles: 13,
    coverageStatus: 'partial',
    gaps: ['部分动态调用点尚未建立静态证据，请结合人工核对。'],
    byWorkflow: [
      {
        workflowId: 'workflow:publicationIntake',
        label: '收文公布',
        priority: 'P1_callsite_change',
        reasonCount: 13,
        totalReasonCount: 13,
        truncatedReasonCount: 1,
        reasons,
        testStatus: '待补用例',
      },
    ],
  })
}

async function main() {
  const target = process.env.PATMAIL_BUILD_TARGET || 'default'
  const perfOutPath = process.env.PATMAIL_OCEAN_IMPACT_PERF_OUT || ''
  const profileDir = tmpPath(`ko-impact-e2e-${target}-${Date.now()}`)
  const bizMeta = readBundleMeta('business')
  const engMeta = readBundleMeta('engineering')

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
  let activeSummaryHandler = route => route.fulfill({ status: 404, body: 'missing' })

  try {
    const page = context.pages()[0] ?? (await context.newPage())
    await page.setViewportSize({ width: 1366, height: 768 })
    page.on('pageerror', err => pageErrors.push(String(err)))
    await page.route('**/*', route => {
      const url = route.request().url()
      if (url.startsWith('chrome-extension://')) {
        if (url.endsWith('/impact-summary.json')) {
          return activeSummaryHandler(route)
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

    // U04: Replay OFF, unauthenticated, offline -> open Knowledge Ocean Explorer
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-explorer-root"]', { timeout: 15_000 })
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })

    // Verify clean production bundle exposes NO E2E test hooks
    const testApiType = await page.evaluate(() => typeof window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__)
    assert.equal(testApiType, 'undefined', 'Production bundle must NOT expose __PATMAIL_KNOWLEDGE_OCEAN_TEST_API__')

    const replayBtnCount = await page.locator('[data-testid="ko-enter-replay"]').count()
    assert.equal(replayBtnCount, 0, 'Replay must remain OFF by default during static impact analysis')

    // U01: Search PDF.js -> lock asset -> verify 3 workflows -> REAL DOM hold/release -> 3 tabs -> jump & return -> Esc
    const searchStart = performance.now()
    await page.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
    await page.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
    const searchMs = Number((performance.now() - searchStart).toFixed(3))

    const proofStart = performance.now()
    await page.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
    await page.waitForSelector('[data-testid="ko-impact-drawer"]', { timeout: 5_000 })
    await page.waitForSelector('[data-testid="ko-impact-wf-publicationIntake"]', { timeout: 5_000 })
    const proofMs = Number((performance.now() - proofStart).toFixed(3))
    await page.fill('[data-testid="ko-explorer-search"]', '')

    const wfCountText = (await page.locator('[data-testid="ko-impact-wf-count"]').innerText()).trim()
    assert.equal(wfCountText, '3', `Expected 3 deduplicated workflows for PDF.js, got ${wfCountText}`)
    const directCountText = (await page.locator('[data-testid="ko-impact-direct-count"]').innerText()).trim()
    assert.equal(directCountText, '3', `Expected 3 direct referrers for PDF.js, got ${directCountText}`)

    const lockedDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(lockedDiag.highlightMode, 'locked')
    assert.deepEqual(lockedDiag.reverseWorkflowIds, [
      'workflow:lawArticleRemarks',
      'workflow:publicationIntake',
      'workflow:qihu360Workspace',
    ])

    // Real DOM keyboard hold/release on publicationIntake (1 <-> 3 links)
    const wfBtn = page.locator('[data-testid="ko-impact-wf-publicationIntake"]')
    await wfBtn.focus()
    await page.keyboard.down('Space')
    await page.waitForFunction(
      () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.pairedWorkflowId === 'workflow:publicationIntake',
      undefined,
      { timeout: 5_000 },
    )
    const heldDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(heldDiag.highlightMode, 'held', 'Holding workflow must enter held highlight mode')
    assert.equal(heldDiag.displayedLinkCount, 1, 'Hold must isolate publicationIntake to 1 link')

    await page.keyboard.up('Space')
    await page.waitForFunction(
      () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__.pairedWorkflowId === null,
      undefined,
      { timeout: 5_000 },
    )
    const restoredDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(restoredDiag.highlightMode, 'locked')
    assert.equal(restoredDiag.displayedLinkCount, lockedDiag.displayedLinkCount)

    // Switch through all 3 drawer tabs
    await page.click('[data-testid="ko-tab-evidence"]')
    await page.waitForSelector('[data-testid="ko-panel-evidence"]', { timeout: 5_000 })
    const inlineNodes = page.locator('[data-testid="ko-panel-evidence"] .ko-inline-node')
    if ((await inlineNodes.count()) > 0) {
      await inlineNodes.first().click()
      await page.waitForTimeout(100)
      const returnBtn = page.locator('[data-testid="ko-return-prev-asset"]')
      if (await returnBtn.isVisible()) {
        await returnBtn.click()
        await page.waitForTimeout(100)
        const backDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
        assert.equal(backDiag.focusId, 'external:pdfjs-dist/legacy/build/pdf.mjs')
      }
    }
    await page.click('[data-testid="ko-tab-reuse"]')
    await page.waitForSelector('[data-testid="ko-panel-reuse"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-tab-scope"]')
    await page.waitForSelector('[data-testid="ko-panel-scope"]', { timeout: 5_000 })

    // Esc clears lock
    await page.keyboard.press('Escape')
    await page.waitForTimeout(80)
    const escDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(escDiag.highlightMode, 'idle')

    // === 8 Change Summary Scenarios ===
    const summaryScenarios = []
    const reloadBizAndOpenChanges = async () => {
      await page.click('[data-testid="ko-view-business"]')
      await page.waitForSelector('[data-testid="ko-explorer-root"]', { timeout: 10_000 })
      await page.waitForTimeout(150)
      await page.click('[data-testid="ko-sidebar-tab-changes"]')
    }

    // 1. not_provided (404)
    activeSummaryHandler = route => route.fulfill({ status: 404, body: 'missing' })
    await reloadBizAndOpenChanges()
    await page.waitForSelector('[data-testid="ko-changes-not-provided"]', { timeout: 5_000 })
    assert.equal(await page.locator('[data-testid="ko-copy-regression-summary"]').count(), 0)
    summaryScenarios.push('not_provided')

    // 2. valid_non_empty (13 reasons -> 12 shown + truncation notice, Chinese labels, base-only, missing node, partial gap, copy enabled)
    const nonEmptyPayload = makeValidNonEmptySummary(bizMeta)
    activeSummaryHandler = route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(nonEmptyPayload) })
    await reloadBizAndOpenChanges()
    await page.waitForSelector('[data-testid="ko-regression-list"]', { timeout: 5_000 })
    await page.waitForSelector('[data-testid="ko-changes-partial-banner"]', { timeout: 5_000 })
    assert.equal(await page.locator('[data-testid="ko-copy-regression-summary"]').isEnabled(), true)
    const rowText = await page.locator('[data-testid="ko-regression-list"]').innerText()
    assert.ok(rowText.includes('高 · 调用关系有变'), `Expected Chinese priority label, got: ${rowText}`)
    assert.ok(rowText.includes('已显示 12 / 13 条'), `Expected truncated count label, got: ${rowText}`)
    // Expand row to inspect truncation notice, base-only item, and missing node item
    await page.locator('[data-testid="ko-regression-list"] button').first().click()
    await page.waitForSelector('[data-testid="ko-reason-truncated-notice"]', { timeout: 5_000 })
    assert.ok((await page.locator('[data-testid="ko-reason-truncated-notice"]').innerText()).includes('已显示 12 / 13 条原因'))
    assert.ok((await page.locator('[data-testid="ko-reason-base-only"]').count()) >= 1)
    assert.ok((await page.locator('[data-testid="ko-reason-node-missing"]').count()) >= 1)
    summaryScenarios.push('valid_non_empty')

    // 3. valid_empty
    const emptyPayload = makeSignedSummaryV2(bizMeta, { totalChangedFiles: 0, byWorkflow: [], gaps: [] })
    activeSummaryHandler = route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(emptyPayload) })
    await reloadBizAndOpenChanges()
    await page.waitForSelector('[data-testid="ko-changes-empty"]', { timeout: 5_000 })
    const emptyText = await page.locator('[data-testid="ko-changes-empty"]').innerText()
    assert.ok(emptyText.includes('当前范围未发现可证实的工作流'))
    assert.ok(!emptyText.includes('无需回归。'))
    summaryScenarios.push('valid_empty')

    // 4. stale_mismatch (wrong headCommit)
    const stalePayload = makeSignedSummaryV2(bizMeta, { headCommit: 'f'.repeat(40) })
    activeSummaryHandler = route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stalePayload) })
    await reloadBizAndOpenChanges()
    await page.waitForSelector('[data-testid="ko-changes-mismatch"]', { timeout: 5_000 })
    assert.equal(await page.locator('[data-testid="ko-copy-regression-summary"]').count(), 0)
    assert.equal(await page.locator('[data-testid="ko-regression-list"]').count(), 0)
    summaryScenarios.push('stale_mismatch')

    // 5. corrupt_tampered (bad digest)
    const corruptPayload = { ...emptyPayload, totalChangedFiles: 999 }
    activeSummaryHandler = route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(corruptPayload) })
    await reloadBizAndOpenChanges()
    await page.waitForSelector('[data-testid="ko-changes-invalid"]', { timeout: 5_000 })
    assert.equal(await page.locator('[data-testid="ko-copy-regression-summary"]').count(), 0)
    assert.equal(await page.locator('[data-testid="ko-regression-list"]').count(), 0)
    summaryScenarios.push('corrupt_tampered')

    // 6. oversized_utf8 (Chinese chars > 2MB UTF-8 bytes even with < 2M UTF-16 code units)
    const oversizedUtf8 = JSON.stringify({ disclaimer: '中'.repeat(750_000) })
    activeSummaryHandler = route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: oversizedUtf8 })
    await reloadBizAndOpenChanges()
    await page.waitForSelector('[data-testid="ko-changes-invalid"]', { timeout: 5_000 })
    assert.equal(await page.locator('[data-testid="ko-copy-regression-summary"]').count(), 0)
    summaryScenarios.push('oversized_utf8')

    // 7. same_graph_different_base
    const diffBasePayload = makeSignedSummaryV2(bizMeta, {
      baseCommit: '1111111122222222333333334444444455555555',
      totalChangedFiles: 1,
      byWorkflow: [
        {
          workflowId: 'workflow:lawArticleRemarks',
          label: '法条批注',
          priority: 'P3_file_level',
          reasonCount: 1,
          totalReasonCount: 1,
          truncatedReasonCount: 0,
          reasons: [
            {
              seedId: 'seed:file_module_modified:patmail-extension/src/x.ts',
              kind: 'file_module_modified',
              granularity: 'file_module',
              side: 'both',
              filePath: 'patmail-extension/src/x.ts',
              baseGrade: 'confirmed',
              headGrade: 'confirmed',
            },
          ],
          testStatus: '待补用例',
        },
      ],
    })
    activeSummaryHandler = route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(diffBasePayload) })
    await reloadBizAndOpenChanges()
    await page.waitForSelector('[data-testid="ko-regression-list"]', { timeout: 5_000 })
    const diffBaseText = await page.locator('[data-testid="ko-regression-list"]').innerText()
    assert.ok(diffBaseText.includes('11111111'))
    assert.ok(diffBaseText.includes('法条批注'))
    summaryScenarios.push('same_graph_different_base')

    // 8. aborted_late_response (delay biz A, switch to eng, then resolve stale biz A -> MUST NOT pollute eng)
    let releaseStaleRoute = null
    const engPayload = makeSignedSummaryV2(engMeta, {
      baseCommit: '9999999988888888777777776666666655555555',
      byWorkflow: [],
    })
    activeSummaryHandler = async route => {
      const u = route.request().url()
      if (u.includes('/business/')) {
        await new Promise(resolve => {
          releaseStaleRoute = resolve
        })
        try {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(nonEmptyPayload) })
        } catch {
          // already aborted
        }
        return
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(engPayload) })
    }
    await page.click('[data-testid="ko-view-business"]')
    await page.waitForTimeout(80)
    await page.click('[data-testid="ko-view-engineering"]')
    await page.waitForSelector('[data-testid="ko-changes-empty"]', { timeout: 10_000 })
    if (releaseStaleRoute) releaseStaleRoute()
    await page.waitForTimeout(150)
    const afterLateText = await page.locator('[data-testid="ko-changes-panel"]').innerText()
    assert.ok(afterLateText.includes('99999999'), 'Late stale business response must not overwrite engineering summary')
    summaryScenarios.push('aborted_late_response')

    // Reset back to business & 404 summary for clean 2D/500-cycle/perf checks
    activeSummaryHandler = route => route.fulfill({ status: 404, body: 'missing' })
    await page.click('[data-testid="ko-view-business"]')
    await page.click('[data-testid="ko-sidebar-tab-all"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 10_000 })

    // U02: 2D fallback mode + reduced motion + 1920x1080 viewport check
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.selectOption('[data-testid="ko-quality-select"]', 'fallback')
    await page.waitForSelector('[data-testid="ko-fallback-2d"]', { timeout: 10_000 })
    await page.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
    await page.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
    await page.waitForSelector('[data-testid="ko-impact-drawer"]', { timeout: 5_000 })
    assert.equal((await page.locator('[data-testid="ko-impact-wf-count"]').innerText()).trim(), '3')
    await page.fill('[data-testid="ko-explorer-search"]', '')
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.waitForTimeout(120)
    assert.equal(await page.locator('[data-testid="ko-impact-drawer"]').isVisible(), true)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.selectOption('[data-testid="ko-quality-select"]', 'balanced')
    await page.waitForFunction(
      () => {
        const d = window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__
        return d && d.rendererState === 'ready' && d.trackedResources > 0
      },
      undefined,
      { timeout: 10_000 },
    )
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))

    // P01a: 500 rapid synchronous dispatches (asserting buttons exist!)
    const before500 = await page.evaluate(() => ({
      ...window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__,
      canvases: document.querySelectorAll('canvas').length,
    }))
    const syncStart = performance.now()
    await page.evaluate(() => {
      const btnA = document.querySelector('[data-testid="ko-impact-wf-publicationIntake"]')
      const btnB = document.querySelector('[data-testid="ko-impact-wf-lawArticleRemarks"]')
      if (!btnA || !btnB) throw new Error('Missing workflow buttons for 500-cycle sync check')
      for (let i = 0; i < 500; i += 1) {
        const el = i % 2 === 0 ? btnA : btnB
        el.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }))
        el.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }))
      }
    })
    const switch500SyncMs = Number((performance.now() - syncStart).toFixed(2))
    const after500Sync = await page.evaluate(() => ({
      ...window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__,
      canvases: document.querySelectorAll('canvas').length,
    }))
    assert.equal(after500Sync.layoutSolveCount, 0, '500 rapid sync switches must trigger 0 layout solves')
    assert.equal(after500Sync.canvases, before500.canvases, 'Canvas count must remain constant')
    assert.ok(
      after500Sync.trackedResources <= before500.trackedResources + 2,
      `Resource leak detected in sync 500: before=${before500.trackedResources} after=${after500Sync.trackedResources}`,
    )

    // P01b: 500 frame-verified hold/release cycles (1 rAF per hold AND 1 rAF per release, verifying owner & link count)
    const frameVerified = await page.evaluate(async () => {
      const api = () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__
      const stats = () => ({
        resources: api().trackedResources,
        solves: api().layoutSolveCount,
        links: api().displayedLinkCount,
        canvases: document.querySelectorAll('canvas').length,
      })
      const tick = () => new Promise(r => requestAnimationFrame(r))
      const start = performance.now()
      const before = stats()
      let maxResources = before.resources
      for (let k = 0; k < 500; k += 1) {
        const owner = k % 2 === 0 ? 'publicationIntake' : 'lawArticleRemarks'
        const btn = document.querySelector(`[data-testid="ko-impact-wf-${owner}"]`)
        if (!btn) throw new Error(`Missing workflow button at iteration ${k}: ${owner}`)
        btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))
        await tick()
        if (api().pairedWorkflowId !== `workflow:${owner}` || api().displayedLinkCount !== 1) {
          throw new Error(`Hold verify failed at k=${k}: paired=${api().pairedWorkflowId} links=${api().displayedLinkCount}`)
        }
        btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }))
        await tick()
        if (api().pairedWorkflowId !== null || api().displayedLinkCount !== 3) {
          throw new Error(`Release verify failed at k=${k}: paired=${api().pairedWorkflowId} links=${api().displayedLinkCount}`)
        }
        maxResources = Math.max(maxResources, api().trackedResources)
      }
      return {
        before,
        after: stats(),
        maxResources,
        iterations: 500,
        elapsedMs: Number((performance.now() - start).toFixed(2)),
      }
    })
    assert.equal(frameVerified.after.solves, 0, '500 frame-verified switches must trigger 0 layout solves')
    assert.equal(frameVerified.after.canvases, frameVerified.before.canvases, 'Canvas count must remain constant')
    assert.ok(
      frameVerified.maxResources <= frameVerified.before.resources + 2,
      `Resource leak detected in frame-verified 500: before=${frameVerified.before.resources} max=${frameVerified.maxResources} after=${frameVerified.after.resources}`,
    )

    // P01c: 20 warm same-page re-enter samples
    const warmSamplesMs = []
    for (let i = 0; i < 20; i += 1) {
      await page.keyboard.press('Escape')
      await page.waitForTimeout(20)
      const t0 = performance.now()
      await page.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
      await page.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
      await page.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
      await page.waitForSelector('[data-testid="ko-impact-wf-count"]', { timeout: 5_000 })
      await page.waitForSelector('[data-testid="ko-impact-wf-publicationIntake"]', { timeout: 5_000 })
      warmSamplesMs.push(Number((performance.now() - t0).toFixed(3)))
      await page.fill('[data-testid="ko-explorer-search"]', '')
    }

    // P01d: 20 isolated-page cold-enter samples
    const coldSamplesMs = []
    for (let i = 0; i < 20; i += 1) {
      const p2 = await context.newPage()
      await p2.setViewportSize({ width: 1366, height: 768 })
      await p2.goto(appUrl, { waitUntil: 'domcontentloaded' })
      await p2.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
      await p2.click('[data-testid="workflow-ocean-explore-btn"]')
      await p2.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
      const t0 = performance.now()
      await p2.fill('[data-testid="ko-explorer-search"]', 'pdfjs')
      await p2.waitForSelector('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]', { timeout: 5_000 })
      await p2.click('[data-testid="ko-asset-external:pdfjs-dist/legacy/build/pdf.mjs"]')
      await p2.waitForSelector('[data-testid="ko-impact-wf-count"]', { timeout: 5_000 })
      await p2.waitForSelector('[data-testid="ko-impact-wf-publicationIntake"]', { timeout: 5_000 })
      coldSamplesMs.push(Number((performance.now() - t0).toFixed(3)))
      await p2.close()
    }

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`)
    assert.equal(externalRequests.length, 0, `Unexpected external requests: ${externalRequests.join(', ')}`)

    const summary = {
      target,
      browserVersion,
      renderingMode: 'swiftshader-software-webgl',
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpus: os.cpus().length,
      totalMemGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
      searchMs,
      proofMs,
      summaryScenarios,
      switch500SyncMs,
      switch500FrameVerified: frameVerified,
      layoutSolveCountAfter500: after500Sync.layoutSolveCount,
      trackedResourcesBefore500: before500.trackedResources,
      trackedResourcesAfter500: after500Sync.trackedResources,
      coldEnter: {
        count: coldSamplesMs.length,
        p50Ms: nearestRankPercentile(coldSamplesMs, 0.5),
        p95Ms: nearestRankPercentile(coldSamplesMs, 0.95),
        maxMs: Math.max(...coldSamplesMs),
        samplesMs: coldSamplesMs,
      },
      warmReenter: {
        count: warmSamplesMs.length,
        p50Ms: nearestRankPercentile(warmSamplesMs, 0.5),
        p95Ms: nearestRankPercentile(warmSamplesMs, 0.95),
        maxMs: Math.max(...warmSamplesMs),
        samplesMs: warmSamplesMs,
      },
      externalRequests: externalRequests.length,
      pageErrors: pageErrors.length,
    }

    if (perfOutPath) {
      writeFileSync(perfOutPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
    }

    console.log(
      `KNOWLEDGE_OCEAN_IMPACT_E2E_OK target=${target} browser=${browserVersion} ` +
        `scenarios=${summaryScenarios.length}/8 ` +
        `coldP50=${summary.coldEnter.p50Ms} coldP95=${summary.coldEnter.p95Ms} ` +
        `warmP50=${summary.warmReenter.p50Ms} warmP95=${summary.warmReenter.p95Ms} ` +
        `sync500Ms=${switch500SyncMs} frame500Ms=${frameVerified.elapsedMs} externalRequests=0`,
    )
  } finally {
    await cleanup()
  }
}

main().catch(err => {
  console.error('KNOWLEDGE_OCEAN_IMPACT_E2E_FAILED:', err)
  process.exit(1)
})
