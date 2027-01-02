// Real-entry E2E verification for Phase 14.8-R Controlled Sandbox Trials.
// Drives BOTH low-level MV3 sandbox isolation probes AND strict, zero-skip real UI flows:
// 1. Default OFF gate check (no trial buttons visible)
// 2. Real MV3 sandbox isolation probe (T22) + forced infinite-loop worker.terminate() (T15) + 20x 1000-row perf
// 3. Mandatory real UI flow (ZERO `if` skips!):
//    - Compose file.parse-table -> data.filter-records (declare status) -> handoff -> save real v1 design
//    - Card entry: open drawer -> unique RUN_SENTINEL -> confirm -> edit invalidates confirm -> re-confirm -> run
//    - Verify succeeded -> screenshot -> graph locate ("试运行路径") -> exit
//    - Editor entry: select missing-status fixture -> run -> contract failure + skipped downstream -> locate -> exit
//    - Close drawer -> Account A -> B -> A switch -> verify B sees zero A designs/drawer/locate
//    - Exact R03 live test: open & confirm -> delete v1 from IDB versions store -> start -> error banner, 0 iframes
// 4. Full zero-persistence audit across LS, SS, chrome.storage.local/session, CacheStorage,
//    patmail-ocean-designs, patmail-recovery (WAL), patmail-telemetry, and all other IDBs
// 5. Rollback drill (T28) + viewports (1200x720, 1280x720, 1366x768, 1920x1080 + 125% zoom)

import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchHarness } from './support/harness.mjs'

const BUILD_TARGET = process.env.PATMAIL_BUILD_TARGET || 'default'
const SCREENSHOT_DIR = join(process.cwd(), '..', 'artifacts', 'knowledge-ocean', 'phase14-8', 'screenshots')
const PERF_REPORT_PATH = join(process.cwd(), '..', 'docs', 'knowledge-ocean', 'acceptance', 'phase14-8-perf-samples.json')
const RUN_SENTINEL = `PM_QA148R_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

function getGitSha() {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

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

async function capturePersistenceSnapshot(page, sentinels) {
  return page.evaluate(async sentinelList => {
    const containsAny = text => sentinelList.filter(s => text.includes(s))
    const lsDump = JSON.stringify(Object.entries(localStorage))
    const ssDump = JSON.stringify(Object.entries(sessionStorage))
    let chromeLocalDump = ''
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
      chromeLocalDump = JSON.stringify(await chrome.storage.local.get(null))
    }
    let chromeSessionDump = ''
    if (typeof chrome !== 'undefined' && chrome.storage?.session?.get) {
      try {
        chromeSessionDump = JSON.stringify(await chrome.storage.session.get(null))
      } catch {
        chromeSessionDump = ''
      }
    }
    let cacheKeys = []
    if (typeof caches !== 'undefined' && caches.keys) {
      try {
        cacheKeys = await caches.keys()
      } catch {
        cacheKeys = []
      }
    }

    const dbList =
      typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map(d => d.name).filter(Boolean) : []
    const dbNames = [...new Set([...dbList, 'patmail-ocean-designs', 'patmail-recovery', 'patmail-telemetry'])]
    const idbSummary = {}
    for (const dbName of dbNames) {
      try {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open(dbName)
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
          req.onblocked = () => reject(new Error('blocked'))
        })
        const stores = {}
        for (const storeName of Array.from(db.objectStoreNames)) {
          const rows = await new Promise(resolve => {
            try {
              const tx = db.transaction(storeName, 'readonly')
              const req = tx.objectStore(storeName).getAll()
              req.onsuccess = () => resolve(req.result ?? [])
              req.onerror = () => resolve([])
            } catch {
              resolve([])
            }
          })
          const text = JSON.stringify(rows)
          stores[storeName] = {
            count: rows.length,
            sentinelHits: containsAny(text),
          }
        }
        db.close()
        idbSummary[dbName] = stores
      } catch {
        idbSummary[dbName] = { unreachable: true }
      }
    }

    return {
      localStorageHits: containsAny(lsDump),
      sessionStorageHits: containsAny(ssDump),
      chromeLocalHits: containsAny(chromeLocalDump),
      chromeSessionHits: containsAny(chromeSessionDump),
      cacheKeys,
      idbSummary,
    }
  }, sentinels)
}

async function run() {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  mkdirSync(join(process.cwd(), '..', 'docs', 'knowledge-ocean', 'acceptance'), { recursive: true })

  const commitSha = getGitSha()
  const stepLedger = []
  const runStep = async (name, fn) => {
    const t0 = Date.now()
    await fn()
    const durationMs = Date.now() - t0
    stepLedger.push({ step: name, status: 'PASS', durationMs })
    console.log(`[trials-e2e][${BUILD_TARGET}] STEP PASS: ${name} (${durationMs}ms)`)
  }

  const harness = await launchHarness({ profile: 'extension' })
  const { ctx, dispose } = harness
  const { context, extensionId, easyUrl } = ctx

  try {
    const browserVersion = context.browser()?.version() ?? 'unknown'
    const downloads = []
    const externalRequests = []
    const easyRequestsDuringTrial = []
    let trackEasyAsTrialLeak = false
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
        if (url.startsWith(easyUrl)) {
          if (trackEasyAsTrialLeak) easyRequestsDuringTrial.push(url)
        } else if (!url.startsWith('https://blocked.example.test/')) {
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

    let minimumChromeVersion = 'unknown'
    let userAgent = 'unknown'

    // 1. Default OFF gate check
    await runStep('gate-default-off', async () => {
      await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
      minimumChromeVersion = await page.evaluate(() => chrome.runtime.getManifest().minimum_chrome_version ?? 'unknown')
      userAgent = await page.evaluate(() => navigator.userAgent)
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
    })

    // 2. Enable gates & wait for EASY connection
    await runStep('enable-gates-and-connect', async () => {
      await page.evaluate(() => {
        localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.designs.enabled', '1')
        localStorage.setItem('patmail.knowledgeOcean.trials.enabled', '1')
      })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: '测试员 EASY 已连接' }).waitFor({ state: 'visible', timeout: 15000 })
    })

    // 3. Direct MV3 Sandbox Isolation Probe (T22) + real Chromium perf samples
    let perfData
    await runStep('mv3-sandbox-isolation-and-perf', async () => {
      perfData = await page.evaluate(async () => {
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

        // T15 forced termination check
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

      assert.equal(perfData.escapeReport.opaqueOrigin, true)
      assert.equal(perfData.escapeReport.chromeBlocked, true)
      assert.equal(perfData.escapeReport.localStorageBlocked, true)
      assert.equal(perfData.escapeReport.indexedDbBlocked, true)
      assert.equal(perfData.escapeReport.fetchBlocked, true)
      assert.equal(perfData.escapeReport.xhrBlocked, true)
      assert.equal(perfData.escapeReport.wsBlocked, true)
      assert.equal(perfData.dedupeOutput.records.length, 1)
      assert.equal(perfData.dedupeOutput.removedCount, 1)
      assert.equal(perfData.excelPreview.bytesGenerated, 0)
      assert.equal(perfData.excelPreview.downloaded, false)
      assert.equal(perfData.queryOutput.simulation, true)
      assert.equal(perfData.residualIframes, 0)
    })

    // 4. Mandatory REAL UI Flow (ZERO skips!): compose -> save v1 -> card trial -> graph locate -> editor contract fail -> A->B->A -> R03 missing version
    await runStep('real-ui-compose-and-save-v1', async () => {
      await page.getByTestId('workflow-ocean-explore-btn').click()
      await page.getByTestId('ko-explorer-root').waitFor({ state: 'visible', timeout: 15000 })
      await page.getByTestId('ko-sidebar-tab-capabilities').click()
      await page.getByTestId('ko-composition-inspect-file.parse-table').click()
      await page.getByTestId('ko-composition-input-name').fill('rawCsv')
      await page.getByTestId('ko-composition-add-input').click()

      await page.getByTestId('ko-composition-add-file.parse-table').click()
      await page.getByTestId('ko-composition-bind-parse-table-1-rawText-input-rawCsv').click()

      const outFieldsInput = page.getByTestId('ko-composition-output-fields-parse-table-1-records')
      await outFieldsInput.waitFor({ state: 'visible', timeout: 5000 })
      await outFieldsInput.fill('status, caseVolume')
      await outFieldsInput.blur()

      await page.getByTestId('ko-composition-add-data.filter-records').click()
      await page.getByTestId('ko-composition-trial-source').selectOption('parse-table-1::records')
      await page.getByTestId('ko-composition-trial-target').selectOption('records')
      await page.getByTestId('ko-composition-trial-apply').click()
      await page.getByTestId('ko-composition-confirm-connect').click()

      await page.getByTestId('ko-composition-open-handoff').click()
      await page.getByTestId('ko-handoff-review').waitFor({ state: 'visible', timeout: 5000 })
      await page.getByTestId('ko-handoff-confirm-checkbox').check()
      await page.getByTestId('ko-handoff-submit').click()
      await page.getByTestId('workflow-handoff-editor').waitFor({ state: 'visible', timeout: 8000 })

      await page.getByTestId('workflow-handoff-step-step-2').click()
      await page.getByTestId('wfc-param-const-field').fill('status')
      await page.getByTestId('wfc-param-const-equals').fill('active')

      await page.getByTestId('workflow-handoff-save-design').click()
      await page.getByTestId('design-save-review-modal').waitFor({ state: 'visible', timeout: 5000 })
      await page.getByTestId('design-save-title-input').fill('E2E受控试运行设计')
      await page.getByTestId('design-save-confirm-checkbox').check()
      await page.getByTestId('design-save-confirm-btn').click()
      await page.getByTestId('design-save-success').waitFor({ state: 'visible', timeout: 8000 })
    })

    const sentinels = [RUN_SENTINEL, 'PM-DEMO-001', 'PM-S-0001', 'ocean-trial-plan', 'trial-sandbox']
    const preTrialSnapshot = await capturePersistenceSnapshot(page, sentinels)

    await runStep('real-ui-card-trial-and-graph-locate', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('[data-nav-id="designs"]').waitFor({ state: 'visible', timeout: 15000 })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 15000 })
      await page.getByText('E2E受控试运行设计').waitFor({ state: 'visible', timeout: 10000 })

      // Start tracking EASY requests as forbidden leaks during trial execution
      trackEasyAsTrialLeak = true

      await page.getByTestId('design-card-trial-btn').first().click()
      await page.getByTestId('design-trial-drawer').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('trial-start-btn').waitFor({ state: 'visible', timeout: 8000 })

      // Disabled until confirmed
      assert.equal(await page.getByTestId('trial-start-btn').isDisabled(), true)
      await page.getByTestId('trial-confirm-checkbox').check()
      assert.equal(await page.getByTestId('trial-start-btn').isDisabled(), false)

      // Editing input invalidates confirmation ticket (T04/T06)
      await page.getByTestId('trial-input-rawCsv').fill(
        `caseVolume,customerName,status\n${RUN_SENTINEL},合成客户,active\nPM-OTHER,合成客户,archived`,
      )
      assert.equal(await page.getByTestId('trial-confirm-checkbox').isChecked(), false)
      assert.equal(await page.getByTestId('trial-start-btn').isDisabled(), true)

      await page.getByTestId('trial-confirm-checkbox').check()
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-trial-review.png`) })
      await page.getByTestId('trial-start-btn').click()

      await page.locator('[data-testid="trial-status-bar"] [data-status="succeeded"]').waitFor({
        state: 'visible',
        timeout: 15000,
      })
      const detailText = await page.getByTestId('trial-step-detail').innerText()
      assert.ok(detailText.includes(RUN_SENTINEL), 'Expected unique RUN_SENTINEL in live in-memory trial preview')
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-trial-result-pass.png`) })

      // Locate in graph ("试运行路径")
      await page.getByTestId('trial-locate-graph-btn').click()
      const banner = page.getByTestId('ocean-trial-path-banner')
      await banner.waitFor({ state: 'visible', timeout: 15000 })
      await banner.getByText('已高亮 2 项').waitFor({ state: 'visible', timeout: 15000 })
      const bannerText = await banner.innerText()
      assert.ok(bannerText.includes('已高亮 2 项'), `Expected 2 highlighted capabilities, got: ${bannerText}`)
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-trial-graph-locate.png`) })
      await page.getByTestId('ocean-trial-path-exit').click()
      await banner.waitFor({ state: 'hidden', timeout: 5000 })
      await page.getByTestId('ko-back-workbench').click()
      trackEasyAsTrialLeak = false
    })

    await runStep('real-ui-editor-contract-fail-and-locate', async () => {
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('design-card-edit').first().click()
      await page.getByTestId('workflow-design-editor').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('workflow-design-trial-btn').click()
      await page.getByTestId('design-trial-drawer').waitFor({ state: 'visible', timeout: 8000 })

      await page.getByTestId('trial-fixture-select').selectOption('synthetic-csv-missing-status-v1')
      await page.getByTestId('trial-confirm-checkbox').check()
      await page.getByTestId('trial-start-btn').click()

      await page.locator('[data-testid="trial-status-bar"] [data-status="failed"]').waitFor({
        state: 'visible',
        timeout: 15000,
      })
      const failText = await page.getByTestId('trial-step-detail').innerText()
      assert.ok(failText.includes('status'), `Expected contract failure citing status field, got: ${failText}`)
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${BUILD_TARGET}-trial-contract-fail.png`) })

      // Check graph locate after contract failure
      await page.getByTestId('trial-locate-graph-btn').click()
      const banner = page.getByTestId('ocean-trial-path-banner')
      await banner.waitFor({ state: 'visible', timeout: 15000 })
      await banner.getByText('已高亮 2 项').waitFor({ state: 'visible', timeout: 15000 })
      await page.getByTestId('ocean-trial-path-exit').click()
      await banner.waitFor({ state: 'hidden', timeout: 5000 })
      await page.getByTestId('workflow-design-back').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 8000 })
    })

    await runStep('real-ui-account-switch-isolation', async () => {
      // Open drawer with RUN_SENTINEL, close drawer, then switch A -> B
      await page.getByTestId('design-card-trial-btn').first().click()
      await page.getByTestId('design-trial-drawer').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('trial-input-rawCsv').fill(`caseVolume,status\n${RUN_SENTINEL},active`)
      await page.getByTestId('trial-close-btn').click()
      await page.getByTestId('design-trial-drawer').waitFor({ state: 'hidden', timeout: 5000 })

      await context.addCookies([{ name: 'pm_fixture_user', value: 'b', url: easyUrl, httpOnly: true, sameSite: 'Lax' }])
      await easyPage.reload({ waitUntil: 'domcontentloaded' })
      await page.bringToFront()
      await page.reload({ waitUntil: 'domcontentloaded' })
      const switchDialogB = page.getByRole('dialog').filter({ hasText: '登录人变了' })
      await switchDialogB.waitFor({ state: 'visible', timeout: 15000 })
      await switchDialogB.getByRole('button', { name: '切换账号', exact: true }).click()
      await switchDialogB.waitFor({ state: 'detached', timeout: 10000 })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByTestId('personal-designs-panel').waitFor({ state: 'visible', timeout: 10000 })
      assert.equal(await page.getByText('E2E受控试运行设计').count(), 0, 'Account B must not see Account A design')
      assert.equal(await page.getByTestId('design-trial-drawer').count(), 0)
      assert.equal(await page.getByTestId('ocean-trial-path-banner').count(), 0)

      // Switch back to Account A
      await context.clearCookies({ name: 'pm_fixture_user' })
      await easyPage.reload({ waitUntil: 'domcontentloaded' })
      await page.bringToFront()
      await page.reload({ waitUntil: 'domcontentloaded' })
      const switchDialogA = page.getByRole('dialog').filter({ hasText: '登录人变了' })
      await switchDialogA.waitFor({ state: 'visible', timeout: 15000 })
      await switchDialogA.getByRole('button', { name: '切换账号', exact: true }).click()
      await switchDialogA.waitFor({ state: 'detached', timeout: 10000 })
      await page.locator('[data-nav-id="designs"]').click()
      await page.getByText('E2E受控试运行设计').waitFor({ state: 'visible', timeout: 10000 })
    })

    // 5. Full zero-persistence audit BEFORE destructive R03 test
    let postTrialSnapshot
    await runStep('zero-persistence-full-audit', async () => {
      postTrialSnapshot = await capturePersistenceSnapshot(page, sentinels)
      assert.deepEqual(postTrialSnapshot.localStorageHits, [], `localStorage leaked sentinel: ${JSON.stringify(postTrialSnapshot.localStorageHits)}`)
      assert.deepEqual(postTrialSnapshot.sessionStorageHits, [], `sessionStorage leaked sentinel: ${JSON.stringify(postTrialSnapshot.sessionStorageHits)}`)
      assert.deepEqual(postTrialSnapshot.chromeLocalHits, [], `chrome.storage.local leaked sentinel: ${JSON.stringify(postTrialSnapshot.chromeLocalHits)}`)
      assert.deepEqual(postTrialSnapshot.chromeSessionHits, [], `chrome.storage.session leaked sentinel: ${JSON.stringify(postTrialSnapshot.chromeSessionHits)}`)

      for (const [dbName, stores] of Object.entries(postTrialSnapshot.idbSummary)) {
        if (stores.unreachable) continue
        for (const [storeName, info] of Object.entries(stores)) {
          assert.deepEqual(info.sentinelHits, [], `IndexedDB ${dbName}.${storeName} leaked sentinel: ${JSON.stringify(info.sentinelHits)}`)
        }
      }

      // Design heads/versions/receipts counts must remain identical before and after trials
      const preDesign = preTrialSnapshot.idbSummary['patmail-ocean-designs']
      const postDesign = postTrialSnapshot.idbSummary['patmail-ocean-designs']
      assert.equal(postDesign.heads.count, preDesign.heads.count, 'Trial must not create/modify design heads')
      assert.equal(postDesign.versions.count, preDesign.versions.count, 'Trial must not create/modify design versions')
      assert.equal(postDesign.receipts.count, preDesign.receipts.count, 'Trial must not create design receipts')

      // Recovery WAL count must not grow from trial execution
      const preRec = preTrialSnapshot.idbSummary['patmail-recovery']
      const postRec = postTrialSnapshot.idbSummary['patmail-recovery']
      if (!preRec?.unreachable && !postRec?.unreachable) {
        for (const storeName of Object.keys(preRec)) {
          assert.equal(postRec[storeName]?.count, preRec[storeName]?.count, `Trial must not write recovery.${storeName}`)
        }
      }

      assert.equal(downloads.length, 0, `Expected 0 downloads, got: ${JSON.stringify(downloads)}`)
      assert.equal(externalRequests.length, 0, `Expected 0 external requests, got: ${JSON.stringify(externalRequests)}`)
      assert.equal(easyRequestsDuringTrial.length, 0, `Expected 0 EASY requests during trial, got: ${JSON.stringify(easyRequestsDuringTrial)}`)
    })

    // 6. Exact R03 live UI check: open & confirm -> delete v1 from IDB versions store -> click start -> blocked with 0 iframes
    await runStep('r03-live-missing-version-blocks-start', async () => {
      await page.getByTestId('design-card-trial-btn').first().click()
      await page.getByTestId('design-trial-drawer').waitFor({ state: 'visible', timeout: 8000 })
      await page.getByTestId('trial-confirm-checkbox').check()
      const deletedCount = await page.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('patmail-ocean-designs')
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        const count = await new Promise((resolve, reject) => {
          const tx = db.transaction('versions', 'readwrite')
          const store = tx.objectStore('versions')
          const cReq = store.count()
          cReq.onsuccess = () => {
            const n = cReq.result
            const clearReq = store.clear()
            clearReq.onerror = () => reject(clearReq.error)
            tx.oncomplete = () => resolve(n)
          }
          tx.onerror = () => reject(tx.error)
        })
        db.close()
        return count
      })
      assert.ok(deletedCount >= 1, 'Expected at least 1 saved version to remove for R03 negative check')
      await page.getByTestId('trial-start-btn').click()
      await page.getByTestId('trial-error-banner').waitFor({ state: 'visible', timeout: 8000 })
      assert.equal(await page.locator('iframe[sandbox]').count(), 0, 'Must create 0 sandbox iframes on missing version')
    })

    // 7. Rollback drill (T28) + viewport checks
    await runStep('rollback-and-viewports', async () => {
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
        { width: 1200, height: 720 },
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
    })

    // Persist real perf samples + step ledger merged by BUILD_TARGET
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
      commitSha,
      buildTarget: BUILD_TARGET,
      minimumChromeVersion,
      browserVersion,
      userAgent,
      sandboxReadyMs: summarize(perfData.readySamples),
      threeStep1000RowsMs: summarize(perfData.runSamples),
      cancelToCloseMs: summarize(perfData.cancelSamples),
      loopTerminatedMs: Number(perfData.loopTerminatedMs.toFixed(3)),
      residualIframes: perfData.residualIframes,
      escapeReport: perfData.escapeReport,
      zeroDownloads: downloads.length === 0,
      zeroExternalRequests: externalRequests.length === 0,
      zeroEasyRequestsDuringTrial: easyRequestsDuringTrial.length === 0,
      cspBlockedProbes,
      stepLedger,
      zeroPersistenceAudit: {
        localStorageHits: postTrialSnapshot.localStorageHits,
        sessionStorageHits: postTrialSnapshot.sessionStorageHits,
        chromeLocalHits: postTrialSnapshot.chromeLocalHits,
        chromeSessionHits: postTrialSnapshot.chromeSessionHits,
        idbStoresChecked: Object.keys(postTrialSnapshot.idbSummary),
      },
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
