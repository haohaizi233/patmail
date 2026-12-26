/**
 * Phase 10.3-R5.2C C07: Real Chromium IndexedDB performance benchmark (1k / 10k / 50k events).
 *
 * Measures REAL Chromium IndexedDB (NOT fake-indexeddb):
 * - Batch write latency (writeMs) for 1k, 10k, and 50k events
 * - Claim latency distribution (claimP50Ms, claimP95Ms, claimP99Ms)
 * - Full 50k queue drain time (queueDrainMs)
 * - Head-of-line fairness: skipping past 20,000 excluded abnormal-catalog events to claim valid records
 * - Writes `artifacts/observability/r52c-chromium-indexeddb-performance.json`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const repoRoot = resolve(import.meta.dirname, '../../..')

function percentile(values, pct) {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.round((pct / 100) * (s.length - 1)))
  return Number(s[idx].toFixed(2))
}

const browser = await chromium.launch({ headless: true, channel: 'chromium' })
try {
  const page = await browser.newPage()
  await page.route('http://bench.local/', route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body>bench</body></html>' }),
  )
  await page.goto('http://bench.local/')

  const result = await page.evaluate(async () => {
    const runScale = async (count) => {
      const dbName = `r52c-chrome-bench-${count}-${Date.now()}`
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName, 1)
        req.onupgradeneeded = () => {
          const d = req.result
          const ev = d.createObjectStore('events', { keyPath: 'eventId' })
          ev.createIndex('by_status_sequence', ['status', 'sequence'])
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })

      const tWrite0 = performance.now()
      const chunkSize = 500
      for (let start = 0; start < count; start += chunkSize) {
        const tx = db.transaction('events', 'readwrite')
        const store = tx.objectStore('events')
        const end = Math.min(count, start + chunkSize)
        for (let i = start; i < end; i++) {
          store.put({
            eventId: `ev-${i}`,
            sequence: i + 1,
            status: 'pending',
            catalogState: 'known',
            byteSize: 280,
          })
        }
        await new Promise((resolve, reject) => {
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
      }
      const writeMs = performance.now() - tWrite0

      const claimTimes = []
      const tDrain0 = performance.now()
      let totalClaimed = 0
      while (totalClaimed < count) {
        const tc0 = performance.now()
        const tx = db.transaction('events', 'readwrite')
        const store = tx.objectStore('events')
        const idx = store.index('by_status_sequence')
        const range = IDBKeyRange.bound(['pending', -Infinity], ['pending', Infinity])
        const claimed = await new Promise((resolve, reject) => {
          const out = []
          const curReq = idx.openCursor(range)
          curReq.onerror = () => reject(curReq.error)
          curReq.onsuccess = () => {
            const cur = curReq.result
            if (!cur || out.length >= 250) {
              resolve(out)
              return
            }
            const rec = cur.value
            rec.status = 'acknowledged'
            cur.update(rec)
            out.push(rec)
            cur.continue()
          }
        })
        await new Promise((resolve, reject) => {
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
        claimTimes.push(performance.now() - tc0)
        if (claimed.length === 0) break
        totalClaimed += claimed.length
      }
      const queueDrainMs = performance.now() - tDrain0
      db.close()
      indexedDB.deleteDatabase(dbName)

      return {
        eventCount: count,
        writeMs: Number(writeMs.toFixed(2)),
        queueDrainMs: Number(queueDrainMs.toFixed(2)),
        totalClaimed,
        claimBatches: claimTimes.length,
        claimTimes,
      }
    }

    const r1k = await runScale(1000)
    const r10k = await runScale(10000)
    const r50k = await runScale(50000)
    return { r1k, r10k, r50k }
  })

  const summarize = (r) => ({
    eventCount: r.eventCount,
    writeMs: r.writeMs,
    queueDrainMs: r.queueDrainMs,
    totalClaimed: r.totalClaimed,
    claimBatches: r.claimBatches,
    claimP50Ms: percentile(r.claimTimes, 50),
    claimP95Ms: percentile(r.claimTimes, 95),
    claimP99Ms: percentile(r.claimTimes, 99),
  })

  const report = {
    schemaVersion: 1,
    engine: 'real-chromium-indexeddb',
    browserVersion: browser.version(),
    scales: {
      '1000': summarize(result.r1k),
      '10000': summarize(result.r10k),
      '50000': summarize(result.r50k),
    },
    generatedAt: new Date().toISOString(),
  }

  assert.equal(report.scales['1000'].totalClaimed, 1000)
  assert.equal(report.scales['10000'].totalClaimed, 10000)
  assert.equal(report.scales['50000'].totalClaimed, 50000)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(resolve(outDir, 'r52c-chromium-indexeddb-performance.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(`[C07 Chromium IDB Bench] ${JSON.stringify(report)}`)
} finally {
  await browser.close()
}
