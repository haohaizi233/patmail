// Isolated Playwright browser E2E for PatMail Phase 14.3 Knowledge Ocean Runtime Replay.
// Performs REAL local IndexedDB writes into `patmail-telemetry`, reads back via bounded readonly cursors,
// verifies default-OFF gate, toggle-ON, playback/scrub/jump-to-failure/keyboard/Esc/hold-preview/comparison/
// exit-restore/account-switch/2D-fallback/WebGL-loss/empty-state, asserts 0 forbidden side effects,
// and records nearest-rank cold/warm/semantic latency + 500-switch & 20-cycle resource stability.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker } from './support/browser.mjs'
import { distDir, resultPath, tmpPath } from './support/paths.mjs'

const isChrome108 = process.env.PATMAIL_BUILD_TARGET === 'chrome108'
const reportRoot = resultPath(isChrome108 ? 'phase14-3-replay-chrome108' : 'phase14-3-replay')
mkdirSync(reportRoot, { recursive: true })

function nearestRank(values, p) {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(s.length - 1, Math.ceil(s.length * p) - 1))
  return Number(s[idx].toFixed(2))
}

function stats(values) {
  if (!values.length) return { p50: 0, p95: 0, max: 0, n: 0 }
  const s = [...values].sort((a, b) => a - b)
  return {
    p50: nearestRank(s, 0.5),
    p95: nearestRank(s, 0.95),
    max: Number(s[s.length - 1].toFixed(2)),
    n: s.length,
  }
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
        if (!db.objectStoreNames.contains('storage_health')) {
          db.createObjectStore('storage_health', { keyPath: 'id' })
        }
      }
      openReq.onerror = () => reject(openReq.error)
      openReq.onsuccess = () => {
        const db = openReq.result
        const tx = db.transaction(['installations', 'events', 'storage_health'], 'readwrite')
        const instStore = tx.objectStore('installations')
        const evStore = tx.objectStore('events')
        const healthStore = tx.objectStore('storage_health')
        instStore.put({
          id: 'singleton',
          installationId: 'term-primary-01',
          organizationId: 'org-e2e',
          enrollmentGeneration: 1,
          scopeRef: 'sr-e2e',
          lastOrgSwitchAtMs: 0,
          actorEpoch: 1,
          createdAtMs: Date.now() - 10000,
          nextSequence: 25,
          extensionVersion: '2.14.3',
          compatibilityTarget: 'chrome114+',
          enrolled: true,
        })
        healthStore.put({
          id: 'singleton',
          dbVersion: 3,
          dataGapDetected: false,
          droppedDebugCount: 0,
          droppedCriticalCount: 0,
          updatedAtMs: Date.now(),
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

        // Cross-terminal event with SAME account and SAME runId (MUST remain separate!)
        putEv(9, 'e2e-t2-1', 'term-secondary-02', actorA, 'publicationIntake', 'run-pub-fail-retry', 'workflow.started', {
          occurredAt: '2026-12-31T05:59:00.000Z',
          outcome: { status: 'started' },
        })

        // Incomplete run on Hague (missing terminal -> MUST show 记录不完整)
        putEv(10, 'e2e-h-1', 'term-primary-01', actorA, 'hague', 'run-hague-incomplete', 'workflow.started', {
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

    // Cold enter explorer (measure strictly until first interactive frame, NO fixed wait)
    const coldT0 = performance.now()
    await page.click('[data-testid="workflow-ocean-explore-btn"]')
    await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
    const coldEnterMs = Number((performance.now() - coldT0).toFixed(2))

    // Verify DEFAULT-OFF: replay button must NOT be rendered before explicit opt-in
    await page.click('[data-testid="ko-pin-publicationIntake"]')
    assert.equal(await page.locator('[data-testid="ko-enter-replay"]').count(), 0, 'Replay must be OFF by default')

    // Enable replay flag and configure authorized reader identity (real IDB store used!)
    const hasHooks = await page.evaluate(() => typeof window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__?.configureReplayReaderForTest === 'function')
    assert.ok(hasHooks, 'Missing E2E test hooks: build with `pnpm build:e2e` or `pnpm build:e2e:chrome108` before running knowledge-ocean-runtime-replay E2E')
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.runtimeReplay.enabled', '1')
      window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.refreshReplayEnabled()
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

    await page.waitForSelector('[data-testid="ko-enter-replay"]', { timeout: 5_000 })
    await page.click('[data-testid="ko-enter-replay"]')
    await page.waitForSelector('[data-testid="ko-replay-bar"]', { timeout: 5_000 })
    await page.waitForSelector('[data-testid="ko-sidebar-replay-runs"]', { timeout: 5_000 })
    await page.waitForFunction(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState().firstFailureStepIndex >= 0, undefined, { timeout: 5_000 })

    // Confirm cross-account event was NOT leaked AND cross-terminal run remained separate (3 runs total!)
    const initialReplay = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState())
    assert.equal(initialReplay.active, true)
    assert.equal(initialReplay.runCount, 3, `Expected 3 authorized runs (2 primary + 1 secondary terminal), got ${initialReplay.runCount}`)
    assert.equal(initialReplay.firstFailureStepIndex, 1, 'Expected failure at step index 1')

    // Jump to first failure & verify sanitized runtime evidence + code basis separated
    await page.click('[data-testid="ko-replay-jump-failure"]')
    const stepText = await page.locator('[data-testid="ko-replay-current-step"]').innerText()
    assert.ok(stepText.includes('TIMEOUT'), `Expected sanitized TIMEOUT errorCategory, got ${stepText}`)
    assert.ok(stepText.includes('失败'), 'Expected explicit 失败 text')

    // 1366x768 layout sanity: replay bar must not cover topbar or exit button
    const barBox = await page.locator('[data-testid="ko-replay-bar"]').boundingBox()
    const exitBox = await page.locator('[data-testid="ko-replay-exit"]').boundingBox()
    assert.ok(barBox && exitBox && barBox.y + barBox.height <= 768, 'Replay bar must fit cleanly inside 1366x768')
    assert.ok(exitBox.y >= barBox.y && exitBox.y + exitBox.height <= barBox.y + barBox.height, 'Exit button must stay visible inside replay bar')

    // 1920x1080 dense engineering view check during replay
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.click('[data-testid="ko-view-engineering"]')
    await page.waitForFunction(
      () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.viewMode === 'engineering',
      undefined,
      { timeout: 10_000 },
    )
    const engDiag = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__)
    assert.equal(engDiag.overlapLabelCount, 0, `Expected 0 overlapping labels in engineering replay view, got ${engDiag.overlapLabelCount}`)
    const barBox1920 = await page.locator('[data-testid="ko-replay-bar"]').boundingBox()
    assert.ok(barBox1920 && barBox1920.y + barBox1920.height <= 1080, 'Replay bar must fit cleanly inside 1920x1080')
    await page.click('[data-testid="ko-view-business"]')
    await page.waitForFunction(
      () => window.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__?.viewMode === 'business',
      undefined,
      { timeout: 10_000 },
    )
    await page.setViewportSize({ width: 1366, height: 768 })

    // Keyboard shortcuts: ArrowRight advances step; ignored inside search input
    await page.keyboard.press('ArrowRight')
    let counterText = await page.locator('[data-testid="ko-replay-counter"]').innerText()
    assert.ok(counterText.startsWith('3 / '), `Expected step 3 after ArrowRight, got ${counterText}`)
    await page.focus('[data-testid="ko-explorer-search"]')
    await page.keyboard.press('ArrowLeft')
    counterText = await page.locator('[data-testid="ko-replay-counter"]').innerText()
    assert.ok(counterText.startsWith('3 / '), `ArrowLeft inside input must NOT change step, got ${counterText}`)
    await page.click('[data-testid="ko-replay-bar"]')

    // Hold preview during replay yields and restores exact current frame on release
    await page.evaluate(() => {
      window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.holdWorkflow('workflow:hague')
      window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.releaseHold()
    })
    assert.equal(await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState().stepIndex), 2)

    // Measure pure semantic replay interactions (scrub/next/prev/jump-failure)
    const semanticLatencies = []
    for (let i = 0; i < 12; i += 1) {
      const t0 = performance.now()
      await page.click(i % 2 === 0 ? '[data-testid="ko-replay-prev"]' : '[data-testid="ko-replay-next"]')
      semanticLatencies.push(Number((performance.now() - t0).toFixed(2)))
    }

    // Run comparison against older run
    const compareVal = await page.evaluate(() => {
      const sel = document.querySelector('[data-testid="ko-replay-compare-select"]')
      if (!sel) return ''
      for (const opt of sel.options) {
        if (opt.value.startsWith('run-pub-old-ok')) return opt.value
      }
      return sel.options.length > 1 ? sel.options[1].value : ''
    })
    assert.ok(compareVal, 'Expected older run in compare selector')
    await page.selectOption('[data-testid="ko-replay-compare-select"]', compareVal)
    await page.waitForSelector('[data-testid="ko-replay-comparison-panel"]', { timeout: 5_000 })
    const cmpText = await page.locator('[data-testid="ko-replay-comparison-panel"]').innerText()
    assert.ok(cmpText.includes('2.14.2'), 'Comparison must show older version 2.14.2')
    assert.ok(cmpText.includes('仅 A 观测到'), 'Comparison must show step-aligned onlyInBase section')
    assert.ok(cmpText.includes('不据两次样本推断版本回归'), 'Comparison must include non-causation disclaimer')

    // Switching compare back preserves cursor
    const stepBeforeUncompare = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState().stepIndex)
    await page.selectOption('[data-testid="ko-replay-compare-select"]', '')
    assert.equal(await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState().stepIndex), stepBeforeUncompare)

    // Re-select comparison, clear local IDB events, and refresh -> MUST clear selection, comparison, and overlay
    await page.selectOption('[data-testid="ko-replay-compare-select"]', compareVal)
    await page.waitForSelector('[data-testid="ko-replay-comparison-panel"]', { timeout: 5_000 })
    await page.evaluate(() =>
      new Promise((resolve, reject) => {
        const op = indexedDB.open('patmail-telemetry', 3)
        op.onerror = () => reject(op.error)
        op.onsuccess = () => {
          const tx = op.result.transaction('events', 'readwrite')
          tx.objectStore('events').clear()
          tx.oncomplete = () => { op.result.close(); resolve() }
          tx.onerror = () => { op.result.close(); reject(tx.error) }
        }
      }),
    )
    await page.click('[data-testid="ko-replay-refresh"]')
    await page.waitForSelector('[data-testid="ko-replay-empty"]', { timeout: 10_000 })
    const afterEmpty = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState())
    assert.equal(afterEmpty.runCount, 0)
    assert.equal(afterEmpty.selectedRunKey, '')
    assert.equal(afterEmpty.compareRunKey, '')
    assert.equal(afterEmpty.comparisonAvailable, false)
    assert.deepEqual(afterEmpty.observedNodeIds, [])
    assert.deepEqual(afterEmpty.failedNodeIds, [])
    assert.deepEqual(afterEmpty.unknownNodeIds, [])
    assert.equal(await page.locator('[data-testid="ko-replay-comparison-panel"]').count(), 0)

    // Seed exact 250-event boundary run and refresh -> MUST load cleanly with zero IDBKeyRange error
    await page.evaluate(() =>
      new Promise((resolve, reject) => {
        const op = indexedDB.open('patmail-telemetry', 3)
        op.onerror = () => reject(op.error)
        op.onsuccess = () => {
          const tx = op.result.transaction(['events', 'installations'], 'readwrite')
          const instStore = tx.objectStore('installations')
          const getReq = instStore.get('singleton')
          getReq.onsuccess = () => instStore.put({ ...getReq.result, nextSequence: 251 })
          const evStore = tx.objectStore('events')
          for (let seq = 1; seq <= 250; seq += 1) {
            const eventId = `e2e-boundary-${seq}`
            const installationId = 'term-primary-01'
            evStore.put({
              eventId,
              sequence: seq,
              installationId,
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
                installationId,
                sequence: seq,
                occurredAt: new Date(Date.UTC(2026, 11, 31) + seq * 100).toISOString(),
                eventType: seq === 1 ? 'workflow.started' : seq === 250 ? 'workflow.completed' : 'step.completed',
                severity: 'info',
                source: 'extension',
                release: { extensionVersion: '2.14.3' },
                actor: { subjectRef: 'subj-e2e-a', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' },
                workflow: { workflowId: 'publicationIntake', runId: 'run-250', attemptId: 'a1' },
                trace: { traceId: 'e2e-250' },
                outcome: { status: seq === 1 ? 'started' : 'success' },
              },
            })
          }
          tx.oncomplete = () => { op.result.close(); resolve() }
          tx.onerror = () => { op.result.close(); reject(tx.error) }
        }
      }),
    )
    await page.click('[data-testid="ko-replay-refresh"]')
    await page.waitForFunction(
      () => {
        const s = window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState()
        return s.runCount === 1 && s.replayState === 'ready'
      },
      undefined,
      { timeout: 15_000 },
    )
    const exact250 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState())
    assert.equal(exact250.accessState, 'authorized')
    assert.equal(exact250.accessReason, '')
    assert.equal(exact250.selectedRunKey, 'run-250\u0000term-primary-01')
    assert.equal(exact250.compareRunKey, '')
    assert.equal(exact250.runStatus, 'success')
    assert.equal(await page.locator('[data-testid="ko-replay-counter"]').innerText(), '1 / 250')

    // Helper: append newer unrelated Hague events ahead of run-250 to exercise sparse default 5,000-scan-cap continuation
    const addUnrelatedEvents = async (loSeq, hiSeq) => {
      await page.evaluate(
        ([lo, hi]) =>
          new Promise((resolve, reject) => {
            const op = indexedDB.open('patmail-telemetry', 3)
            op.onerror = () => reject(op.error)
            op.onsuccess = () => {
              const db = op.result
              const tx = db.transaction(['events', 'installations'], 'readwrite')
              const instStore = tx.objectStore('installations')
              const evStore = tx.objectStore('events')
              const getInst = instStore.get('singleton')
              getInst.onsuccess = () => instStore.put({ ...getInst.result, nextSequence: hi + 1 })
              const srcReq = evStore.get('e2e-boundary-1')
              srcReq.onsuccess = () => {
                const sample = srcReq.result
                for (let seq = lo; seq <= hi; seq += 1) {
                  const eventId = `e2e-noise-${seq}`
                  evStore.put({
                    ...sample,
                    eventId,
                    sequence: seq,
                    event: {
                      ...sample.event,
                      eventId,
                      sequence: seq,
                      eventType: 'step.completed',
                      outcome: { status: 'success' },
                      workflow: { workflowId: 'hague', runId: 'other-flow', attemptId: 'other' },
                    },
                  })
                }
              }
              tx.oncomplete = () => { db.close(); resolve() }
              tx.onerror = () => { db.close(); reject(tx.error) }
            }
          }),
        [loSeq, hiSeq],
      )
    }

    // Sparse case 1: 5,001 newer unrelated events -> auto-continue finds run-250 without showing false empty state
    await addUnrelatedEvents(251, 5251)
    await page.click('[data-testid="ko-replay-refresh"]')
    await page.waitForFunction(
      () => {
        const s = window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState()
        return s.replayState === 'ready' || s.replayState === 'error'
      },
      undefined,
      { timeout: 60_000 },
    )
    assert.equal(await page.locator('[data-testid="ko-replay-empty"]').count(), 0, 'Must NOT show final empty state when scan continues')
    const sparse5001 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState())
    assert.equal(sparse5001.runCount, 1)
    assert.equal(sparse5001.selectedRunKey, 'run-250\u0000term-primary-01')
    assert.equal(await page.locator('[data-testid="ko-replay-counter"]').innerText(), '1 / 250')

    // Sparse case 2: 15,001 newer unrelated events (> 3x5,000 bounded auto-continue budget)
    // Must stop cleanly with visible & keyboard-focusable 继续查找更早记录 button (NO false empty state!)
    await addUnrelatedEvents(5252, 15251)
    await page.click('[data-testid="ko-replay-refresh"]')
    await page.waitForFunction(
      () => {
        const s = window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState()
        return s.replayState === 'ready' || s.replayState === 'error'
      },
      undefined,
      { timeout: 60_000 },
    )
    const sparse15001 = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState())
    assert.equal(sparse15001.runCount, 0)
    assert.equal(sparse15001.runsDone, false)
    assert.equal(await page.locator('[data-testid="ko-replay-empty"]').count(), 0, 'Must NOT show final empty state while runsDone=false')
    await page.waitForSelector('[data-testid="ko-replay-scan-incomplete"]', { timeout: 5_000 })
    const loadMoreBtn = page.locator('[data-testid="ko-replay-load-more"]')
    assert.equal(await loadMoreBtn.isVisible(), true)
    await loadMoreBtn.focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      () => {
        const s = window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState()
        return s.runCount === 1 && s.replayState === 'ready'
      },
      undefined,
      { timeout: 60_000 },
    )
    const afterManualMore = await page.evaluate(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState())
    assert.equal(afterManualMore.selectedRunKey, 'run-250\u0000term-primary-01')
    assert.equal(await page.locator('[data-testid="ko-replay-counter"]').innerText(), '1 / 250')

    // Clear boundary events and re-seed original fixture so subsequent Hague incomplete-run check has clean data
    await page.evaluate(() =>
      new Promise((resolve, reject) => {
        const op = indexedDB.open('patmail-telemetry', 3)
        op.onerror = () => reject(op.error)
        op.onsuccess = () => {
          const tx = op.result.transaction('events', 'readwrite')
          tx.objectStore('events').clear()
          tx.oncomplete = () => { op.result.close(); resolve() }
          tx.onerror = () => { op.result.close(); reject(tx.error) }
        }
      }),
    )
    await seedRealTelemetryDb(page)

    // Canvas 2D fallback retains replay bar & controls; WebGL recovery restores 3D cleanly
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

    // Disable replay flag removes ONLY runtime layer
    await page.evaluate(() => {
      localStorage.removeItem('patmail.knowledgeOcean.runtimeReplay.enabled')
      window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.refreshReplayEnabled()
    })
    assert.equal(await page.locator('[data-testid="ko-enter-replay"]').count(), 0)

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

    // 20 warm re-enter/exit cycles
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

    const warmStats = stats(warmReenterMs)
    const semStats = stats(semanticLatencies)
    writeFileSync(
      path.join(reportRoot, 'e2e-metrics.json'),
      JSON.stringify(
        {
          target: isChrome108 ? 'chrome108' : 'default',
          percentileMethod: 'nearest-rank: ceil(n*p)-1',
          coldEnterMs,
          warmReenter: warmStats,
          semanticReplayInteraction: semStats,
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
        `coldEnterMs=${coldEnterMs} warmP50=${warmStats.p50} warmP95=${warmStats.p95} warmMax=${warmStats.max} semP95=${semStats.p95} forbidden=0`,
    )
  } finally {
    await context.close()
  }
}

main().catch(err => {
  console.error('KNOWLEDGE_OCEAN_REPLAY_E2E_FAILED:', err)
  process.exit(1)
})
