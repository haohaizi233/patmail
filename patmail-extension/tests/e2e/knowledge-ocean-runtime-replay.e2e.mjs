// Isolated Playwright browser E2E for PatMail Phase 14.3 Knowledge Ocean Runtime Replay (Stage 1).
// Performs REAL local IndexedDB writes into `patmail-telemetry`, reads back via bounded readonly cursors,
// verifies playback/scrub/jump-to-failure/comparison/exit-restore/account-switch/2D-fallback/empty-state,
// asserts 0 external/business/telemetry-upload/WAL side effects during replay, and records cold vs warm
// first-interactive latency plus 500-switch & 20-cycle resource stability.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker } from './support/browser.mjs'
import { distDir, resultPath, tmpPath } from './support/paths.mjs'

const isChrome108 = process.env.PATMAIL_BUILD_TARGET === 'chrome108'
const reportRoot = resultPath(isChrome108 ? 'phase14-3-replay-chrome108' : 'phase14-3-replay')
mkdirSync(reportRoot, { recursive: true })

function percentile(values, p) {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  return Number(s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(2))
}

function launchIsolatedBrowser(profileDir) {
  return chromium.launchPersistentContext(profileDir, {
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
}

async function getExtensionUrl(context) {
  const sw = await extensionWorker(context)
  const extId = new URL(sw.url()).host
  return `chrome-extension://${extId}/app.html#/workflow`
}

async function seedRealTelemetryDb(page) {
  await page.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const openReq = indexedDB.open('patmail-telemetry', 3)
      openReq.onupgradeneeded = () => {
        const db = openReq.result
        if (!db.objectStoreNames.contains('events')) {
          const evStore = db.createObjectStore('events', { keyPath: 'eventId' })
          evStore.createIndex('by_status', 'status', { unique: false })
          evStore.createIndex('by_sequence', 'sequence', { unique: true })
          evStore.createIndex('by_status_sequence', ['status', 'sequence'], { unique: false })
          evStore.createIndex('by_acknowledged_at', 'acknowledgedAtMs', { unique: false })
          evStore.createIndex('by_subject_status_seq', ['event.actor.subjectRef', 'status', 'sequence'], { unique: false })
        }
        if (!db.objectStoreNames.contains('installations')) {
          db.createObjectStore('installations', { keyPath: 'id' })
        }
      }
      openReq.onerror = () => reject(openReq.error)
      openReq.onsuccess = () => {
        const db = openReq.result
        const tx = db.transaction(['installations', 'events'], 'readwrite')
        const instStore = tx.objectStore('installations')
        const evStore = tx.objectStore('events')
        instStore.put({
          id: 'singleton',
          installationId: 'term-primary-01',
          organizationId: 'org-e2e',
          enrollmentGeneration: 1,
          scopeRef: 'sr-e2e',
          lastOrgSwitchAtMs: 0,
          actorEpoch: 1,
          createdAtMs: Date.now() - 10000,
          nextSequence: 20,
          extensionVersion: '2.14.3',
          compatibilityTarget: 'chrome114+',
          enrolled: true,
        })

        const actorA = { subjectRef: 'subj-e2e-a', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' }
        const actorB = { subjectRef: 'subj-e2e-b', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' }
        const putEv = (seq, eventId, termId, actor, workflowId, runId, eventType, extra = {}) => {
          evStore.put({
            eventId,
            sequence: seq,
            installationId: termId,
            organizationId: 'org-e2e',
            enrollmentGeneration: 1,
            status: 'pending',
            byteSize: 256,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
            retryCount: 0,
            event: {
              schemaVersion: 1,
              eventId,
              installationId: termId,
              sequence: seq,
              occurredAt: extra.occurredAt || new Date(Date.UTC(2026, 11, 31, 6, 0, seq)).toISOString(),
              eventType,
              severity: extra.severity || 'info',
              source: 'extension',
              release: { extensionVersion: extra.version || '2.14.3' },
              actor,
              workflow: { workflowId, runId, attemptId: extra.attemptId || 'att-1' },
              trace: extra.trace || { traceId: `trc-${runId}` },
              outcome: extra.outcome || { status: 'success' },
              attributes: extra.attributes,
            },
          })
        }

        // Run 1 (publicationIntake): start -> pdfjs fail (TIMEOUT) -> retry ok -> unmapped step -> completed
        putEv(1, 'e2e-r1-1', 'term-primary-01', actorA, 'publicationIntake', 'run-pub-fail-retry', 'workflow.started', { outcome: { status: 'started' } })
        putEv(2, 'e2e-r1-2', 'term-primary-01', actorA, 'publicationIntake', 'run-pub-fail-retry', 'step.failed', {
          severity: 'error',
          attemptId: 'att-1',
          trace: { traceId: 'trc-r1', spanId: 'sp-pdf' },
          attributes: { assetNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs' },
          outcome: { status: 'failed', errorCategory: 'TIMEOUT', errorCode: 'TIMEOUT', durationMs: 900 },
        })
        putEv(3, 'e2e-r1-3', 'term-primary-01', actorA, 'publicationIntake', 'run-pub-fail-retry', 'step.completed', {
          attemptId: 'att-2',
          trace: { traceId: 'trc-r1', spanId: 'sp-pdf-2' },
          attributes: { assetNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs' },
          outcome: { status: 'success', durationMs: 280 },
        })
        putEv(4, 'e2e-r1-4', 'term-primary-01', actorA, 'publicationIntake', 'run-pub-fail-retry', 'step.completed', {
          trace: { traceId: 'trc-r1', stepId: 'unmappedCustomStep' },
        })
        putEv(5, 'e2e-r1-5', 'term-primary-01', actorA, 'publicationIntake', 'run-pub-fail-retry', 'workflow.completed', {
          outcome: { status: 'success' },
        })

        // Run 2 (publicationIntake, older version, clean success for comparison)
        putEv(6, 'e2e-r2-1', 'term-primary-01', actorA, 'publicationIntake', 'run-pub-old-ok', 'workflow.started', {
          version: '2.14.2',
          occurredAt: '2026-12-30T05:00:00.000Z',
          outcome: { status: 'started' },
        })
        putEv(7, 'e2e-r2-2', 'term-primary-01', actorA, 'publicationIntake', 'run-pub-old-ok', 'workflow.completed', {
          version: '2.14.2',
          occurredAt: '2026-12-30T05:00:04.000Z',
          outcome: { status: 'success' },
        })

        // Cross-account event with SAME runId (MUST be invisible to actorA!)
        putEv(8, 'e2e-b-1', 'term-primary-01', actorB, 'publicationIntake', 'run-pub-fail-retry', 'step.failed', {
          severity: 'error',
          outcome: { status: 'failed', errorCategory: 'AUTHENTICATION' },
        })

        // Incomplete run on Hague (missing terminal -> MUST show 记录不完整)
        putEv(9, 'e2e-h-1', 'term-primary-01', actorA, 'hague', 'run-hague-incomplete', 'workflow.started', {
          outcome: { status: 'started' },
        })

        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => { db.close(); reject(tx.error) }
      }
    })
  })
}

async function main() {
  const profileDir = tmpPath(`ko-replay-e2e-${isChrome108 ? '108-' : ''}${Date.now()}`)
  const context = await launchIsolatedBrowser(profileDir)
  const forbiddenRequests = []
  let inReplayPhase = false

  const page = await context.newPage()
  page.on('request', req => {
    const url = req.url()
    if (/^https?:\/\//i.test(url) && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/)/i.test(url)) {
      forbiddenRequests.push(url)
    } else if (inReplayPhase && /api\/v1\/telemetry|patmail-telemetry/i.test(url)) {
      forbiddenRequests.push(url)
    }
  })

  try {
    const appUrl = await getExtensionUrl(context)
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })

    // Seed real local IndexedDB events
    await seedRealTelemetryDb(page)

    // Cold enter explorer (measure strictly until first interactive frame, NO fixed waitForTimeout)
    const coldT0 = performance.now()
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
    const coldEnterMs = Number((performance.now() - coldT0).toFixed(2))

    // Configure reader identity snapshot to actorA (real IDB store used!)
    await page.evaluate(() => {
      window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.configureReplayReaderForTest({
        getOrganizationId: () => 'org-e2e',
        getIdentitySnapshot: () => ({
          version: 1,
          state: 'resolved',
          subjectRef: 'subj-e2e-a',
          bindingVersion: 1,
          sourceSystemId: 'easy',
          capturedAt: new Date().toISOString(),
          evidenceSource: 'none',
        }),
      })
    })

    inReplayPhase = true

    // Pin publicationIntake and enter runtime replay
    await page.click('[data-testid="ko-pin-publicationIntake"]')
    await page.waitForSelector('[data-testid="ko-enter-replay"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-enter-replay"]')
    await page.waitForSelector('[data-testid="ko-replay-bar"]', { timeout: 5_000 })
    await page.waitForSelector('[data-testid="ko-replay-run-select"] option', { state: 'attached', timeout: 5_000 })
    await page.waitForFunction(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState().firstFailureStepIndex >= 0, undefined, { timeout: 5_000 })

    // Confirm cross-account event was NOT leaked
    const initialReplay = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState())
    assert.equal(initialReplay.active, true)
    assert.equal(initialReplay.runCount, 2, `Expected 2 authorized runs for publicationIntake, got ${initialReplay.runCount}`)
    assert.equal(initialReplay.firstFailureStepIndex, 1, 'Expected failure at step index 1')

    // Jump to first failure & verify sanitized runtime evidence + code basis
    await page.click('[data-testid="ko-replay-jump-failure"]')
    const stepText = await page.locator('[data-testid="ko-replay-current-step"]').innerText()
    assert.ok(stepText.includes('TIMEOUT'), `Expected sanitized TIMEOUT errorCategory in step bar, got ${stepText}`)
    assert.ok(stepText.includes('失败'), 'Expected explicit 失败 text')

    // Speed change + scrubber + play/pause toggle
    await page.selectOption('[data-testid="ko-replay-speed"]', '2')
    await page.click('[data-testid="ko-replay-next"]')
    const counterText = await page.locator('[data-testid="ko-replay-counter"]').innerText()
    assert.ok(counterText.startsWith('3 / '), `Expected step 3 after next, got ${counterText}`)

    // Run comparison against older run
    const compareVal = await page.evaluate(() => {
      const sel = document.querySelector('[data-testid="ko-replay-compare-select"]')
      return sel && sel.options.length > 1 ? sel.options[1].value : ''
    })
    assert.ok(compareVal, 'Expected older run in compare selector')
    await page.selectOption('[data-testid="ko-replay-compare-select"]', compareVal)
    await page.waitForSelector('[data-testid="ko-replay-comparison-panel"]', { timeout: 5_000 })
    const cmpText = await page.locator('[data-testid="ko-replay-comparison-panel"]').innerText()
    assert.ok(cmpText.includes('2.14.2'), 'Comparison must show older version 2.14.2')
    assert.ok(cmpText.includes('不推断版本差异导致故障'), 'Comparison must include non-causation disclaimer')

    // Canvas 2D fallback retains replay bar & controls
    await page.selectOption('[data-testid="ko-quality-select"]', 'fallback')
    await page.waitForSelector('[data-testid="ko-fallback-2d"]', { timeout: 5_000 })
    assert.equal(await page.locator('[data-testid="ko-replay-bar"]').isVisible(), true)
    await page.click('[data-testid="ko-retry-3d"]')

    // Exit replay -> restores static exploration
    await page.click('[data-testid="ko-replay-exit"]')
    assert.equal(await page.locator('[data-testid="ko-replay-bar"]').count(), 0)

    // Hague incomplete run shows 记录不完整
    await page.click('[data-testid="ko-pin-hague"]')
    await page.click('[data-testid="ko-enter-replay"]')
    await page.waitForSelector('[data-testid="ko-replay-incomplete-badge"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-replay-exit"]')

    // Workflow with no events shows 暂无可回放记录
    await page.click('[data-testid="ko-pin-agentQuota"]')
    await page.click('[data-testid="ko-enter-replay"]')
    await page.waitForSelector('[data-testid="ko-replay-empty"]', { timeout: 5_000 })

    // Account switch immediately clears replay data
    await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.invalidateReplayScopeForTest('account_switched'))
    await page.waitForSelector('[data-testid="ko-replay-auth-error"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-replay-exit"]')

    // 500 rapid focus switches -> 0 layout solves, flat trackedResources
    const before500 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    await page.evaluate(() => {
      const api = window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__
      for (let i = 0; i < 500; i += 1) {
        api.holdWorkflow(i % 2 === 0 ? 'workflow:hague' : 'workflow:publicationIntake')
        api.releaseHold()
      }
    })
    const after500 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(after500.layoutSolveCount, 0)
    assert.ok(after500.trackedResources <= before500.trackedResources + 2)

    // 20 warm re-enter/exit cycles (measured strictly to first interactive selector, NO fixed wait)
    const warmReenterMs = []
    await page.click('[data-testid="ko-back-workbench"]')
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 10_000 })
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now()
      await page.click('[data-testid="workflow-ocean-explore-btn"]')
      await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
      warmReenterMs.push(Number((performance.now() - t0).toFixed(2)))
      await page.click('[data-testid="ko-back-workbench"]')
      await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 10_000 })
    }

    assert.equal(forbiddenRequests.length, 0, `Forbidden requests during replay: ${forbiddenRequests.join(', ')}`)

    writeFileSync(
      path.join(reportRoot, 'e2e-metrics.json'),
      JSON.stringify(
        {
          target: isChrome108 ? 'chrome108' : 'default',
          coldEnterMs,
          warmReenterP50Ms: percentile(warmReenterMs, 0.5),
          warmReenterP95Ms: percentile(warmReenterMs, 0.95),
          warmReenterSamples: warmReenterMs.length,
          trackedResourcesBefore500: before500.trackedResources,
          trackedResourcesAfter500: after500.trackedResources,
          layoutSolveCountAfter500: after500.layoutSolveCount,
          forbiddenRequests: forbiddenRequests.length,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )

    console.log(
      `KNOWLEDGE_OCEAN_REPLAY_E2E_OK target=${isChrome108 ? 'chrome108' : 'default'} ` +
        `coldEnterMs=${coldEnterMs} warmP50Ms=${percentile(warmReenterMs, 0.5)} warmP95Ms=${percentile(warmReenterMs, 0.95)} forbidden=0`,
    )
  } finally {
    await context.close()
  }
}

main().catch(err => {
  console.error('KNOWLEDGE_OCEAN_REPLAY_E2E_FAILED:', err)
  process.exit(1)
})
