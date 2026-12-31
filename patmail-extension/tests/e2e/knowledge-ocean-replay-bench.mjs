// Isolated 20-round cold/warm benchmark for PatMail Phase 14.3 Knowledge Ocean Runtime Replay.
// Runs 20 independent cold starts (fresh mkdtemp browser contexts), 20 warm same-page re-entries,
// static baseline comparison, and 20 pure semantic replay interactions.
// Measures strictly to first interactive selector with ZERO fixed waits.
// Uses exact zero-based nearest-rank percentile: ceil(n * p) - 1.

import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker } from './support/browser.mjs'
import { distDir, tmpPath } from './support/paths.mjs'

const isChrome108 = process.env.PATMAIL_BUILD_TARGET === 'chrome108'
const ROUNDS = Number(process.env.KO_BENCH_ROUNDS || 20)
const repoRoot = path.resolve(import.meta.dirname, '../../..')
const outPath = path.join(repoRoot, 'docs/knowledge-ocean/acceptance/phase14-3-perf-samples.json')
mkdirSync(path.dirname(outPath), { recursive: true })

function nearestRank(values, p) {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(s.length - 1, Math.ceil(s.length * p) - 1))
  return Number(s[idx].toFixed(2))
}

function summarize(values) {
  if (!values.length) return { n: 0, p50: 0, p95: 0, max: 0, samples: [] }
  const rounded = values.map(v => Number(v.toFixed(2)))
  const s = [...rounded].sort((a, b) => a - b)
  return {
    n: s.length,
    p50: nearestRank(s, 0.5),
    p95: nearestRank(s, 0.95),
    max: s[s.length - 1],
    samples: rounded,
  }
}

function launchContext(profileDir) {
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

async function getExtUrl(context) {
  const sw = await extensionWorker(context)
  return `chrome-extension://${new URL(sw.url()).host}/app.html#/workflow`
}

async function seedSmallDb(page) {
  await page.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('patmail-telemetry', 3)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('events')) {
          const ev = db.createObjectStore('events', { keyPath: 'eventId' })
          ev.createIndex('by_status', 'status', { unique: false })
          ev.createIndex('by_sequence', 'sequence', { unique: true })
          ev.createIndex('by_status_sequence', ['status', 'sequence'], { unique: false })
          ev.createIndex('by_acknowledged_at', 'acknowledgedAtMs', { unique: false })
          ev.createIndex('by_subject_status_seq', ['event.actor.subjectRef', 'status', 'sequence'], { unique: false })
        }
        if (!db.objectStoreNames.contains('installations')) db.createObjectStore('installations', { keyPath: 'id' })
        if (!db.objectStoreNames.contains('storage_health')) db.createObjectStore('storage_health', { keyPath: 'id' })
      }
      req.onerror = () => reject(req.error)
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['installations', 'events', 'storage_health'], 'readwrite')
        tx.objectStore('installations').put({
          id: 'singleton',
          installationId: 'term-bench-01',
          organizationId: 'org-bench',
          enrollmentGeneration: 1,
          scopeRef: 'sr-bench',
          lastOrgSwitchAtMs: 0,
          actorEpoch: 1,
          createdAtMs: Date.now() - 5000,
          nextSequence: 10,
          extensionVersion: '2.14.3',
          compatibilityTarget: 'chrome114+',
          enrolled: true,
        })
        tx.objectStore('storage_health').put({
          id: 'singleton',
          dbVersion: 3,
          dataGapDetected: false,
          droppedDebugCount: 0,
          droppedCriticalCount: 0,
          updatedAtMs: Date.now(),
        })
        const actor = { subjectRef: 'subj-bench', bindingVersion: 1, sourceSystemId: 'easy', attributionState: 'resolved' }
        const evStore = tx.objectStore('events')
        for (let i = 1; i <= 6; i += 1) {
          evStore.put({
            eventId: `bench-${i}`,
            sequence: i,
            installationId: 'term-bench-01',
            organizationId: 'org-bench',
            enrollmentGeneration: 1,
            status: 'pending',
            byteSize: 200,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
            retryCount: 0,
            event: {
              schemaVersion: 1,
              eventId: `bench-${i}`,
              installationId: 'term-bench-01',
              sequence: i,
              occurredAt: new Date(Date.UTC(2026, 11, 31, 6, 0, i)).toISOString(),
              eventType: i === 1 ? 'workflow.started' : i === 6 ? 'workflow.completed' : i === 3 ? 'step.failed' : 'step.completed',
              severity: i === 3 ? 'error' : 'info',
              source: 'extension',
              release: { extensionVersion: '2.14.3' },
              actor,
              workflow: { workflowId: 'publicationIntake', runId: 'run-bench-1', attemptId: i >= 4 ? 'att-2' : 'att-1' },
              trace: { traceId: 'trc-bench' },
              outcome: { status: i === 1 ? 'started' : i === 3 ? 'failed' : 'success', errorCategory: i === 3 ? 'TIMEOUT' : undefined },
              attributes: i === 3 || i === 4 ? { assetNodeId: 'external:pdfjs-dist/legacy/build/pdf.mjs' } : undefined,
            },
          })
        }
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => { db.close(); reject(tx.error) }
      }
    })
  })
}

async function main() {
  const coldStaticSamples = []
  const warmReenterSamples = []
  const semanticInteractionSamples = []
  let chromiumVersion = ''
  let webglRenderer = 'unknown'

  // 20 independent cold starts
  for (let i = 0; i < ROUNDS; i += 1) {
    const profileDir = tmpPath(`ko-bench-cold-${i}-${Date.now()}`)
    const context = await launchContext(profileDir)
    try {
      const page = await context.newPage()
      if (!chromiumVersion) chromiumVersion = context.browser()?.version?.() ?? 'chromium'
      await page.goto(await getExtUrl(context), { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
      const t0 = performance.now()
      await page.click('[data-testid="workflow-ocean-explore-btn"]')
      await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
      coldStaticSamples.push(performance.now() - t0)
      if (i === 0) {
        webglRenderer = await page.evaluate(() => {
          try {
            const c = document.createElement('canvas')
            const gl = c.getContext('webgl2') || c.getContext('webgl')
            if (!gl) return 'unavailable'
            const dbg = gl.getExtension('WEBGL_debug_renderer_info')
            return dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER))
          } catch {
            return 'error'
          }
        })
      }
    } finally {
      await context.close()
    }
  }

  // 20 warm re-entries + 20 pure semantic replay interactions in one isolated browser
  const warmProfile = tmpPath(`ko-bench-warm-${Date.now()}`)
  const context = await launchContext(warmProfile)
  try {
    const page = await context.newPage()
    await page.goto(await getExtUrl(context), { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 15_000 })
    await seedSmallDb(page)

    for (let i = 0; i < ROUNDS; i += 1) {
      const t0 = performance.now()
      await page.click('[data-testid="workflow-ocean-explore-btn"]')
      await page.waitForSelector('[data-testid="ko-wf-publicationIntake"]', { timeout: 15_000 })
      warmReenterSamples.push(performance.now() - t0)
      if (i < ROUNDS - 1) {
        await page.click('[data-testid="ko-back-workbench"]')
        await page.waitForSelector('[data-testid="workflow-ocean-explore-btn"]', { timeout: 10_000 })
      }
    }

    // Enable replay and measure 20 pure semantic interactions (prev/next/jump-failure)
    await page.evaluate(() => {
      localStorage.setItem('patmail.knowledgeOcean.runtimeReplay.enabled', '1')
      window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.refreshReplayEnabled()
      window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.configureReplayReaderForTest({
        getOrganizationId: () => 'org-bench',
        getIdentitySnapshot: () => ({
          version: 1,
          state: 'resolved',
          subjectRef: 'subj-bench',
          bindingVersion: 1,
          sourceSystemId: 'easy',
          capturedAt: new Date().toISOString(),
          evidenceSource: 'none',
        }),
      })
    })
    await page.click('[data-testid="ko-pin-publicationIntake"]')
    await page.click('[data-testid="ko-enter-replay"]')
    await page.waitForFunction(() => window.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__.getReplayState().firstFailureStepIndex >= 0, undefined, { timeout: 5_000 })

    for (let i = 0; i < ROUNDS; i += 1) {
      const selector = i % 3 === 0 ? '[data-testid="ko-replay-jump-failure"]' : i % 2 === 0 ? '[data-testid="ko-replay-next"]' : '[data-testid="ko-replay-prev"]'
      const t0 = performance.now()
      await page.click(selector)
      semanticInteractionSamples.push(performance.now() - t0)
    }
  } finally {
    await context.close()
  }

  const report = {
    schema: 'patmail.knowledge-ocean.perf-samples.v1',
    generatedAt: new Date().toISOString(),
    target: isChrome108 ? 'chrome108' : 'default',
    percentileFormula: 'nearest-rank zero-based index = ceil(n * p) - 1',
    environment: {
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      node: process.version,
      chromium: chromiumVersion,
      webglRenderer,
      softwareRenderingNotice: 'Chromium headless with SwiftShader ANGLE software rendering; NOT representative of physical GPU performance.',
      viewport: '1366x768',
      rounds: ROUNDS,
    },
    metrics: {
      coldStartFirstInteractiveMs: summarize(coldStaticSamples),
      warmReenterFirstInteractiveMs: summarize(warmReenterSamples),
      semanticReplayInteractionMs: summarize(semanticInteractionSamples),
    },
  }

  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(
    `KO_REPLAY_BENCH_OK rounds=${ROUNDS} coldP50=${report.metrics.coldStartFirstInteractiveMs.p50} ` +
      `coldP95=${report.metrics.coldStartFirstInteractiveMs.p95} coldMax=${report.metrics.coldStartFirstInteractiveMs.max} ` +
      `warmP50=${report.metrics.warmReenterFirstInteractiveMs.p50} warmP95=${report.metrics.warmReenterFirstInteractiveMs.p95} ` +
      `semP95=${report.metrics.semanticReplayInteractionMs.p95} semMax=${report.metrics.semanticReplayInteractionMs.max}`,
  )
}

main().catch(err => {
  console.error('KO_REPLAY_BENCH_FAILED:', err)
  process.exit(1)
})
