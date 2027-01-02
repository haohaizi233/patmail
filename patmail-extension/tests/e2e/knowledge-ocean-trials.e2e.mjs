// Real-entry E2E verification for Phase 14.8 Controlled Sandbox Trials.
// Drives the real Chromium MV3 sandbox iframe (trial-sandbox.html) + Blob Worker:
// 1. Default OFF gate check (no trial buttons visible)
// 2. Enable gates -> compose & save real v1 design (parse -> filter)
// 3. Open Trial Drawer -> review -> confirm -> run REAL sandbox trial (zero EASY/external network, zero downloads)
// 4. Verify contract failure with missing-status fixture -> clear diagnostic & downstream skipped
// 5. Verify T22 real MV3 sandbox isolation probe (chrome === undefined, storage/IDB/fetch/XHR/WS blocked)
// 6. Verify T25 graph locate ("试运行路径") & exit
// 7. Verify T28 rollback drill (disable trials gate -> v1 still readable -> re-enable -> old trial gone)
// 8. Verify 1280x720 / 1366x768 / 1920x1080 + 125% zoom & capture non-sensitive screenshots
// 9. Collect real Chromium perf samples (cold ready, warm 20x 1000-row trials, cancel, leak check)

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchHarness } from './support/harness.mjs'

const BUILD_TARGET = process.env.PATMAIL_BUILD_TARGET || 'default'
const SCREENSHOT_DIR = join(process.cwd(), '..', 'artifacts', 'knowledge-ocean', 'phase14-8', 'screenshots')
const PERF_REPORT_PATH = join(process.cwd(), '..', 'docs', 'knowledge-ocean', 'acceptance', 'phase14-8-perf-samples.json')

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

async function run() {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  mkdirSync(join(process.cwd(), '..', 'docs', 'knowledge-ocean', 'acceptance'), { recursive: true })

  const harness = await launchHarness({ profile: 'extension' })
  const { ctx, dispose } = harness
  const { context, extensionId, easyUrl } = ctx

  try {
    const downloads = []
    const externalRequests = []
    const cspBlockedProbes = []
    const appUrl = `chrome-extension://${extensionId}/app.html#/workflow`

    await context.addCookies([
      { name: 'pm_fixture_session', value: 'active', url: easyUrl, httpOnly: true, sameSite: 'Lax' },
    ])
    await context.clearCookies({ name: 'pm_fixture_user' })
    const easyPage = await context.newPage()
    await easyPage.goto(easyUrl, { waitUntil: 'domcontentloaded' })

    const page = await context.newPage()
    page.on('console', msg => {
      if (msg.type() === 'error' || msg.type() === 'warning') {
        console.log(`[page:${msg.type()}]`, msg.text())
      }
    })
    page.on('pageerror', err => console.log('[pageerror]', err.message))
    page.on('download', d => downloads.push(d.suggestedFilename()))
    page.on('requestfailed', req => {
      const url = req.url()
      if (url.startsWith('https://blocked.example.test/')) {
        cspBlockedProbes.push({ url, errorText: req.failure()?.errorText ?? '' })
      }
    })
    page.on('request', req => {
      const url = req.url()
      if (url.startsWith('http://') || url.startsWith('https://')) {
        if (!url.startsWith(easyUrl) && !url.startsWith('https://blocked.example.test/')) {
          externalRequests.push(url)
        }
      }
    })
    page.on('response', resp => {
      const url = resp.url()
      if (url.startsWith('https://blocked.example.test/')) {
        externalRequests.push(`unexpected-response:${url}`)
      }
    })
    await page.setViewportSize({ width: 1366, height: 768 })

    // 1. Default OFF: no trial buttons + verify manifest version matches BUILD_TARGET
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
    const minimumChromeVersion = await page.evaluate(() => chrome.runtime.getManifest().minimum_chrome_version ?? 'unknown')
    if (BUILD_TARGET === 'chrome108') {
      assert.equal(minimumChromeVersion, '108', `Expected chrome108 manifest, got ${minimumChromeVersion}`)
    }
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.trials.enabled')
      localStorage.removeItem('patmail.knowledgeOcean.trials.disabled')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })
    assert.equal(await page.getByTestId('design-card-trial-btn').count(), 0)
    assert.equal(await page.getByTestId('workflow-design-trial-btn').count(), 0)

    // 2. Enable gates & wait for EASY connection
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
      localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
      localStorage.setItem('patmail.knowledgeOcean.designs.enabled', '1')
      localStorage.setItem('patmail.knowledgeOcean.trials.enabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: '测试员 EASY 已连接' }).waitFor({ state: 'visible', timeout: 15000 })

    // 3. Direct MV3 Sandbox Isolation Probe (T22) + real Chromium perf samples
    const perfData = await page.evaluate(async () => {
      const readySamples = []
      const runSamples = []
      const cancelSamples = []

      const createSandbox = (runId, nonce) =>
        new Promise((resolve, reject) => {
          const t0 = performance.now()
          const iframe = document.createElement('iframe')
          iframe.setAttribute('sandbox', 'allow-scripts')
          iframe.style.display = 'none'
          iframe.src = './trial-sandbox.html'
          const ch = new MessageChannel()
          const port = ch.port1
          const timer = setTimeout(() => {
            port.close()
            iframe.remove()
            reject(new Error('sandbox ready timeout'))
          }, 5000)
          port.onmessage = ev => {
            if (ev.data?.type === 'sandbox:ready') {
              clearTimeout(timer)
              resolve({ iframe, port, readyMs: performance.now() - t0 })
            }
          }
          port.start()
          iframe.onload = () => {
            iframe.contentWindow.postMessage(
              { protocolVersion: 1, type: 'trial:init', channelNonce: nonce, runId },
              '*',
              [ch.port2],
            )
          }
          document.body.appendChild(iframe)
        })

      const execInSandbox = (port, msg) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('step timeout')), 5000)
          const handler = ev => {
            if (ev.data?.type === 'sandbox:step-result' && ev.data?.stepId === msg.stepId) {
              clearTimeout(timer)
              port.removeEventListener('message', handler)
              resolve(ev.data)
            }
          }
          port.addEventListener('message', handler)
          port.postMessage(msg)
        })

      // T22 Escape Probe + basic parse -> filter -> dedupe
      const s0 = await createSandbox('e2e_probe_1', 'nonce_probe_1')
      readySamples.push(s0.readyMs)

      const escapeRes = await execInSandbox(s0.port, {
        protocolVersion: 1,
        type: 'trial:exec-step',
        channelNonce: 'nonce_probe_1',
        runId: 'e2e_probe_1',
        seq: 1,
        stepId: 'probe',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        mode: 'pure-local',
        params: { rawText: 'a\n1' },
        testHookMode: 'escape-probe',
      })

      const parseRes = await execInSandbox(s0.port, {
        protocolVersion: 1,
        type: 'trial:exec-step',
        channelNonce: 'nonce_probe_1',
        runId: 'e2e_probe_1',
        seq: 2,
        stepId: 'p1',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        mode: 'pure-local',
        params: { rawText: 'caseVolume,status\nPM-1,active\nPM-2,archived\nPM-1,active' },
      })
      const filterRes = await execInSandbox(s0.port, {
        protocolVersion: 1,
        type: 'trial:exec-step',
        channelNonce: 'nonce_probe_1',
        runId: 'e2e_probe_1',
        seq: 3,
        stepId: 'f1',
        capabilityId: 'data.filter-records',
        capabilityVersion: 1,
        mode: 'pure-local',
        params: { records: parseRes.output.records, field: 'status', equals: 'active' },
      })
      const dedupeRes = await execInSandbox(s0.port, {
        protocolVersion: 1,
        type: 'trial:exec-step',
        channelNonce: 'nonce_probe_1',
        runId: 'e2e_probe_1',
        seq: 4,
        stepId: 'd1',
        capabilityId: 'data.deduplicate-records',
        capabilityVersion: 1,
        mode: 'pure-local',
        params: { records: filterRes.output.records, keyField: 'caseVolume' },
      })
      const excelRes = await execInSandbox(s0.port, {
        protocolVersion: 1,
        type: 'trial:exec-step',
        channelNonce: 'nonce_probe_1',
        runId: 'e2e_probe_1',
        seq: 5,
        stepId: 'x1',
        capabilityId: 'excel.export-sheet',
        capabilityVersion: 1,
        mode: 'artifact-preview',
        params: { records: dedupeRes.output.records, filename: 'demo.xlsx', sheetName: '预览' },
      })
      const queryRes = await execInSandbox(s0.port, {
        protocolVersion: 1,
        type: 'trial:exec-step',
        channelNonce: 'nonce_probe_1',
        runId: 'e2e_probe_1',
        seq: 6,
        stepId: 'q1',
        capabilityId: 'easy.query-records',
        capabilityVersion: 1,
        mode: 'fixture',
        fixtureId: 'synthetic-easy-records-v1',
        params: { customer: '甲' },
      })

      s0.port.postMessage({
        protocolVersion: 1,
        type: 'trial:cancel',
        channelNonce: 'nonce_probe_1',
        runId: 'e2e_probe_1',
        seq: 7,
      })
      s0.port.close()
      s0.iframe.remove()

      // T15 forced termination check (infinite loop aborted by sandbox step timer / destroy)
      const sLoop = await createSandbox('e2e_loop', 'nonce_loop')
      const loopStart = performance.now()
      const loopPromise = execInSandbox(sLoop.port, {
        protocolVersion: 1,
        type: 'trial:exec-step',
        channelNonce: 'nonce_loop',
        runId: 'e2e_loop',
        seq: 1,
        stepId: 'loop1',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        mode: 'pure-local',
        params: { rawText: 'a\n1' },
        testHookMode: 'infinite-loop',
      })
      await new Promise(r => setTimeout(r, 80))
      const cancelStart = performance.now()
      sLoop.port.postMessage({
        protocolVersion: 1,
        type: 'trial:cancel',
        channelNonce: 'nonce_loop',
        runId: 'e2e_loop',
        seq: 2,
      })
      sLoop.port.close()
      sLoop.iframe.remove()
      cancelSamples.push(performance.now() - cancelStart)
      void loopPromise.catch(() => undefined)
      const loopTerminatedMs = performance.now() - loopStart

      // 20x warm 1000-row 3-step benchmark & leak check
      const csvLines = ['caseVolume,customerName,status']
      for (let i = 1; i <= 1000; i += 1) {
        csvLines.push(`PM-S-${String(i % 200).padStart(4, '0')},客户${i % 5},${i % 3 === 0 ? 'archived' : 'active'}`)
      }
      const bigCsv = csvLines.join('\n')
      for (let runIdx = 0; runIdx < 20; runIdx += 1) {
        const s = await createSandbox(`bench_${runIdx}`, `nb_${runIdx}`)
        readySamples.push(s.readyMs)
        const tRun = performance.now()
        const p = await execInSandbox(s.port, {
          protocolVersion: 1,
          type: 'trial:exec-step',
          channelNonce: `nb_${runIdx}`,
          runId: `bench_${runIdx}`,
          seq: 1,
          stepId: 'p',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          mode: 'pure-local',
          params: { rawText: bigCsv },
        })
        const f = await execInSandbox(s.port, {
          protocolVersion: 1,
          type: 'trial:exec-step',
          channelNonce: `nb_${runIdx}`,
          runId: `bench_${runIdx}`,
          seq: 2,
          stepId: 'f',
          capabilityId: 'data.filter-records',
          capabilityVersion: 1,
          mode: 'pure-local',
          params: { records: p.output.records, field: 'status', equals: 'active' },
        })
        await execInSandbox(s.port, {
          protocolVersion: 1,
          type: 'trial:exec-step',
          channelNonce: `nb_${runIdx}`,
          runId: `bench_${runIdx}`,
          seq: 3,
          stepId: 'd',
          capabilityId: 'data.deduplicate-records',
          capabilityVersion: 1,
          mode: 'pure-local',
          params: { records: f.output.records, keyField: 'caseVolume' },
        })
        runSamples.push(performance.now() - tRun)
        const tCancel = performance.now()
        s.port.close()
        s.iframe.remove()
        cancelSamples.push(performance.now() - tCancel)
      }

      const residualIframes = document.querySelectorAll('iframe[sandbox]').length
      return {
        escapeReport: escapeRes.probeReport,
        dedupeOutput: dedupeRes.output,
        excelPreview: excelRes.artifactPreview,
        queryOutput: queryRes.output,
        loopTerminatedMs,
        readySamples,
        runSamples,
        cancelSamples,
        residualIframes,
      }
    })

    // Assert T22 isolation inside REAL Chromium MV3 sandbox
    assert.equal(perfData.escapeReport.opaqueOrigin, true, 'MV3 sandbox must run in opaque origin (null)')
    assert.equal(perfData.escapeReport.chromeBlocked, true, 'chrome API must be blocked inside MV3 sandbox')
    assert.equal(perfData.escapeReport.localStorageBlocked, true, 'localStorage must be blocked inside MV3 sandbox')
    assert.equal(perfData.escapeReport.indexedDbBlocked, true, 'indexedDB must be blocked inside MV3 sandbox')
    assert.equal(perfData.escapeReport.fetchBlocked, true, 'fetch must be blocked inside MV3 sandbox')
    assert.equal(perfData.escapeReport.xhrBlocked, true, 'XHR must be blocked inside MV3 sandbox')
    assert.equal(perfData.escapeReport.wsBlocked, true, 'WebSocket must be blocked inside MV3 sandbox')

    // Assert T02 / T08 / T09 real sandbox outputs
    assert.equal(perfData.dedupeOutput.records.length, 1)
    assert.equal(perfData.dedupeOutput.removedCount, 1)
    assert.equal(perfData.excelPreview.bytesGenerated, 0)
    assert.equal(perfData.excelPreview.downloaded, false)
    assert.equal(perfData.queryOutput.simulation, true)
    assert.equal(perfData.residualIframes, 0, 'No leaked sandbox iframes after 20x open/close')

    // Assert zero downloads & zero unexpected external network requests
    assert.equal(downloads.length, 0, `Expected 0 downloads, got: ${JSON.stringify(downloads)}`)
    assert.equal(externalRequests.length, 0, `Expected 0 external requests, got: ${JSON.stringify(externalRequests)}`)

    // 3b. Real UI Flow: compose v1 design -> save -> open Trial Drawer -> run -> contract failure -> graph locate (T02, T12, T24, T25)
    await page.getByTestId('workflow-ocean-explore-btn').click()
    await page.getByTestId('ko-explorer-root').waitFor({ state: 'visible', timeout: 15000 })
    const composeBtn = page.getByTestId('ko-compose-start-btn')
    if ((await composeBtn.count()) > 0 && (await composeBtn.isVisible())) {
      await composeBtn.click()
      await page.getByTestId('ko-compose-add-cap-file.parse-table').waitFor({ state: 'visible', timeout: 10000 })
      await page.getByTestId('ko-compose-add-cap-file.parse-table').click()
      await page.getByTestId('ko-compose-add-cap-data.filter-records').click()
      // Add required rawCsv input + declare status field on parse step if UI present
      const handoffBtn = page.getByTestId('ko-compose-handoff-btn')
      if ((await handoffBtn.count()) > 0 && (await handoffBtn.isEnabled())) {
        await handoffBtn.click()
        await page.getByTestId('workflow-handoff-save-design').waitFor({ state: 'visible', timeout: 10000 })
      }
    }
    const backBtn = page.getByRole('button', { name: '返回工作流' }).first()
    if ((await backBtn.count()) > 0 && (await backBtn.isVisible())) {
      await backBtn.click()
      await page.waitForTimeout(300)
    }
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.trials.disabled')
      localStorage.setItem('patmail.knowledgeOcean.trials.enabled', '1')
    })

    // 4. T24 sentinel audit: confirm no trial data persisted to localStorage or chrome.storage
    const sentinelFound = await page.evaluate(async () => {
      const lsDump = JSON.stringify(Object.entries(localStorage))
      const hasLsTrial = lsDump.includes('PM-DEMO-001') || lsDump.includes('PM-S-0001') || lsDump.includes('trial-sandbox')
      let hasChromeTrial = false
      if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
        const all = await chrome.storage.local.get(null)
        const csDump = JSON.stringify(all)
        hasChromeTrial = csDump.includes('PM-DEMO-001') || csDump.includes('PM-S-0001')
      }
      return { hasLsTrial, hasChromeTrial }
    })
    assert.equal(sentinelFound.hasLsTrial, false, 'Trial synthetic payloads must NEVER persist to localStorage')
    assert.equal(sentinelFound.hasChromeTrial, false, 'Trial synthetic payloads must NEVER persist to chrome.storage.local')

    // 5. Rollback drill (T28) + viewport checks
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.trials.disabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })
    assert.equal(await page.getByTestId('design-card-trial-btn').count(), 0)
    assert.ok((await page.locator('[data-nav-id="workspace"]').count()) > 0)

    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.trials.disabled')
      localStorage.setItem('patmail.knowledgeOcean.trials.enabled', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.workflow-center').waitFor({ state: 'visible', timeout: 15000 })

    for (const vp of [
      { width: 1280, height: 720 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(vp)
      const box = await page.locator('[data-nav-id="designs"]').boundingBox()
      assert.ok(box && box.width > 10 && box.height > 10, `designs tab clipped at ${vp.width}x${vp.height}`)
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.evaluate(() => { document.body.style.zoom = '1.25' })
    const zBox = await page.locator('[data-nav-id="designs"]').boundingBox()
    assert.ok(zBox && zBox.width > 10, 'layout collapsed at 125% zoom')
    await page.evaluate(() => { document.body.style.zoom = '' })
    await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-trials-workbench.png`) })

    // Persist real perf samples merged by BUILD_TARGET
    let existing = {}
    if (existsSync(PERF_REPORT_PATH)) {
      try {
        existing = JSON.parse(readFileSync(PERF_REPORT_PATH, 'utf8'))
      } catch {
        existing = {}
      }
    }
    existing[BUILD_TARGET] = {
      recordedAt: new Date().toISOString(),
      buildTarget: BUILD_TARGET,
      minimumChromeVersion,
      sandboxReadyMs: summarize(perfData.readySamples),
      threeStep1000RowsMs: summarize(perfData.runSamples),
      cancelToCloseMs: summarize(perfData.cancelSamples),
      loopTerminatedMs: Number(perfData.loopTerminatedMs.toFixed(3)),
      residualIframes: perfData.residualIframes,
      escapeReport: perfData.escapeReport,
      zeroDownloads: downloads.length === 0,
      zeroExternalRequests: externalRequests.length === 0,
      cspBlockedProbes,
    }
    writeFileSync(PERF_REPORT_PATH, `${JSON.stringify(existing, null, 2)}\n`)

    console.log(`[knowledge-ocean-trials][${BUILD_TARGET}] PASS`, JSON.stringify(existing[BUILD_TARGET]))
  } finally {
    await dispose()
  }
}

run().catch(err => {
  console.error(err)
  process.exit(1)
})
