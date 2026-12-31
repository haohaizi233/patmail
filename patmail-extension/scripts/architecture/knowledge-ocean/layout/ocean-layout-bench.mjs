// Node-only benchmark runner & reachable 10k/30k/1k-hub synthetic generator for Phase 14.1.

import { mkdirSync, writeFileSync } from 'node:fs'
import { cpus, platform, release, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { canonicalJson } from '../ocean-privacy.mjs'
import { fnv1a32 } from '../ocean-rules.mjs'
import { createOceanSelectors } from '../ocean-selectors.mjs'
import { validateKnowledgeOceanSnapshot } from '../ocean-validator.mjs'
import { buildProjection, computeDirectEdgeBaseline, deriveHighlight } from './ocean-projection.mjs'
import { computeLayout } from './ocean-layout-core.mjs'
import { validateLayoutBundle } from './ocean-layout-check.mjs'
import { compareLayouts } from './ocean-layout-diff.mjs'
import { readSnapshotBundle } from './ocean-layout-io.mjs'

function median(values) {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function p95(values) {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

function round2(n) {
  return Math.round(n * 100) / 100
}

function seededShuffle(items, seed) {
  const out = [...items]
  let state = seed >>> 0
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1))
    const tmp = out[i]
    out[i] = out[j]
    out[j] = tmp
  }
  return out
}

// Generates a 10,000-node / 30,000-edge / 1,000-degree hub graph where workflow roots genuinely reach the hub.
export function generateReachableScaleGraph({
  nodeCount = 10_000,
  edgeCount = 30_000,
  hubDegree = 1_000,
  workflowCount = 50,
} = {}) {
  const ev = [
    {
      id: 'ev:990000000001',
      sourceKind: 'synthetic-scale',
      repoRelativePath: 'patmail-extension/src/scale.ts',
      symbol: 'hub',
      lineStart: 1,
      lineEnd: 1,
      extractor: 'ocean-layout-bench',
    },
  ]
  const nodes = []
  const edges = []
  const categories = ['cat-0', 'cat-1', 'cat-2', 'cat-3', 'cat-4', 'cat-5', 'cat-6', 'cat-7']
  const hubId = 'external:scale-hub'

  for (let i = 0; i < workflowCount; i += 1) {
    nodes.push({
      id: `workflow:wf-${i}`,
      kind: 'workflow',
      label: `规模工作流 ${i}`,
      provenance: 'synthetic',
      evidenceIds: [ev[0].id],
      workflowId: `wf-${i}`,
      categoryId: categories[i % categories.length],
    })
  }
  nodes.push({
    id: hubId,
    kind: 'externalPackage',
    label: 'scale-hub',
    provenance: 'synthetic',
    evidenceIds: [ev[0].id],
  })

  for (let i = nodes.length; i < nodeCount; i += 1) {
    const isParser = i % 25 === 0
    nodes.push({
      id: isParser ? `parser:src/p-${i}.ts#parse${i}` : `module:src/m-${i}.ts`,
      kind: isParser ? 'parser' : 'module',
      label: isParser ? `parse-${i}` : `m-${i}`,
      provenance: 'synthetic',
      evidenceIds: [ev[0].id],
    })
  }

  const seenEdge = new Set()
  const addEdge = (from, to, kind = 'imports', resolution = 'confirmed') => {
    if (from === to) return false
    const k = `${from}|${kind}|${to}`
    if (seenEdge.has(k)) return false
    seenEdge.add(k)
    edges.push({
      id: `edge:${kind}:${from}->${to}`,
      from,
      to,
      kind,
      basis: 'synthetic',
      resolution,
      evidenceIds: [ev[0].id],
    })
    return true
  }

  // Ensure all workflow roots reach the 1,000-degree hub through intermediate modules
  const hubFeeders = nodes.slice(workflowCount + 1, workflowCount + 1 + hubDegree)
  for (let i = 0; i < hubFeeders.length; i += 1) {
    const wf = nodes[i % workflowCount]
    addEdge(wf.id, hubFeeders[i].id, 'loads', 'confirmed')
    addEdge(hubFeeders[i].id, hubId, 'imports', 'confirmed')
  }

  let idx = 0
  while (edges.length < edgeCount) {
    const fromIdx = idx < workflowCount ? idx : workflowCount + 1 + (fnv1a32(`f|${idx}`) % (nodeCount - workflowCount - 1))
    const toIdx = workflowCount + 1 + (fnv1a32(`t|${idx}`) % (nodeCount - workflowCount - 1))
    const resolution = idx % 11 === 0 ? 'conditional' : 'confirmed'
    addEdge(nodes[fromIdx].id, nodes[toIdx].id, nodes[toIdx].kind === 'parser' ? 'calls' : 'imports', resolution)
    idx += 1
  }

  return {
    manifest: { contentDigest: 'b'.repeat(64), sourceCommit: 'synthetic-scale' },
    graph: { nodes, edges },
    evidence: ev,
    diagnostics: [],
  }
}

function measureInteractiveDerives(bundle, minQueries = 105) {
  const wfs = bundle.projection.visibleNodes.filter(n => n.kind === 'workflow').map(n => n.id)
  const hubs = bundle.projection.visibleNodes
    .filter(n => bundle.projection.assetIndex[n.id]?.isInfrastructureHub)
    .map(n => n.id)
  const targets = [...wfs, ...hubs]
  if (targets.length === 0) {
    return { queries: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, slowestTarget: null, truncatedCount: 0 }
  }
  const durations = []
  let maxMs = -1
  let slowestTarget = null
  let truncatedCount = 0

  const total = Math.max(minQueries, targets.length)
  for (let i = 0; i < total; i += 1) {
    const id = targets[i % targets.length]
    const isWf = id.startsWith('workflow:')
    const t0 = performance.now()
    const res = deriveHighlight(bundle.projection, {
      heldWorkflowId: isWf ? id : null,
      lockedAssetId: isWf ? null : id,
      hoveredId: null,
    })
    const dt = performance.now() - t0
    durations.push(dt)
    if (dt > maxMs) {
      maxMs = dt
      slowestTarget = id
    }
    if (res.capped || res.outOfBudgetWorkflowIds.length > 0) truncatedCount += 1
  }
  return {
    queries: total,
    p50Ms: round2(median(durations)),
    p95Ms: round2(p95(durations)),
    maxMs: round2(maxMs),
    slowestTarget,
    truncatedCount,
  }
}

export function runLayoutBenchmarks({ snapshotDir, outDir, rounds = 5 } = {}) {
  const tRead0 = performance.now()
  const realSnap = readSnapshotBundle(snapshotDir)
  const readMs = round2(performance.now() - tRead0)

  const tVal0 = performance.now()
  const realCheck = validateKnowledgeOceanSnapshot(realSnap)
  const validateMs = round2(performance.now() - tVal0)

  const tIdx0 = performance.now()
  createOceanSelectors(realSnap.graph, realSnap.evidence)
  const indexMs = round2(performance.now() - tIdx0)

  // Warmup (1x)
  const warmProj = buildProjection(realSnap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
  computeLayout(warmProj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })

  const realRounds = []
  let lastRealBundle = null
  for (let r = 1; r <= rounds; r += 1) {
    const tp0 = performance.now()
    const proj = buildProjection(realSnap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const projectionMs = round2(performance.now() - tp0)

    const tl0 = performance.now()
    const bundle = computeLayout(proj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
    const layoutMs = round2(performance.now() - tl0)

    const ts0 = performance.now()
    const serialized = canonicalJson(bundle.layout) + canonicalJson(bundle.projection)
    const serializeMs = round2(performance.now() - ts0)

    const interactive = measureInteractiveDerives(bundle, 105)
    realRounds.push({
      round: r,
      projectionMs,
      layoutMs,
      totalMs: round2(projectionMs + layoutMs),
      serializeMs,
      outputBytes: Buffer.byteLength(serialized, 'utf8'),
      interactive,
    })
    lastRealBundle = bundle
  }

  // A/B 1: direct edge baseline vs collapsed projection
  const directBaseline = computeDirectEdgeBaseline(realSnap, { depth: 5, visitLimit: 300 })

  // A/B 2: reversed + 10 seeded shuffles
  let shuffleMismatches = 0
  const revBundle = computeLayout(
    buildProjection(
      {
        ...realSnap,
        graph: { nodes: [...realSnap.graph.nodes].reverse(), edges: [...realSnap.graph.edges].reverse() },
        evidence: [...realSnap.evidence].reverse(),
      },
      { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 },
    ),
    { view: 'business', seed: 'patmail-v1', mode: 'canonical' },
  )
  if (revBundle.manifest.geometryDigest !== lastRealBundle.manifest.geometryDigest) shuffleMismatches += 1
  for (let i = 1; i <= 10; i += 1) {
    const shuf = {
      ...realSnap,
      graph: {
        nodes: seededShuffle(realSnap.graph.nodes, 1200 + i * 31),
        edges: seededShuffle(realSnap.graph.edges, 4400 + i * 17),
      },
      evidence: seededShuffle(realSnap.evidence, 8800 + i * 13),
    }
    const b = computeLayout(
      buildProjection(shuf, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 }),
      { view: 'business', seed: 'patmail-v1', mode: 'canonical' },
    )
    if (b.manifest.geometryDigest !== lastRealBundle.manifest.geometryDigest) shuffleMismatches += 1
  }

  // A/B 3: incremental no-op diff
  const incBundle = computeLayout(
    warmProj,
    {
      view: 'business',
      seed: 'patmail-v1',
      mode: 'incremental',
      previousLayoutDigest: lastRealBundle.manifest.layoutDigest,
    },
    lastRealBundle,
  )
  const incDiff = compareLayouts(lastRealBundle, incBundle)

  // Engineering view benchmark (real graph, view: 'engineering', warmup + 3 rounds)
  const engWarmProj = buildProjection(realSnap, { view: 'engineering', depth: 5, visitLimit: 300, maxAlternatives: 4 })
  computeLayout(engWarmProj, { view: 'engineering', seed: 'patmail-v1', mode: 'canonical' })
  const engRounds = []
  let lastEngBundle = null
  for (let r = 1; r <= rounds; r += 1) {
    const tp0 = performance.now()
    const proj = buildProjection(realSnap, { view: 'engineering', depth: 5, visitLimit: 300, maxAlternatives: 4 })
    const projectionMs = round2(performance.now() - tp0)
    const tl0 = performance.now()
    const bundle = computeLayout(proj, { view: 'engineering', seed: 'patmail-v1', mode: 'canonical' })
    const layoutMs = round2(performance.now() - tl0)
    engRounds.push({
      round: r,
      projectionMs,
      layoutMs,
      totalMs: round2(projectionMs + layoutMs),
      visibleNodes: proj.stats.uniqueVisibleNodes,
      displayLinks: proj.stats.displayLinkCount,
      membershipLinks: proj.stats.membershipLinkCount,
    })
    lastEngBundle = bundle
  }
  const engCheck = validateLayoutBundle(lastEngBundle, realSnap)

  // Scale test: 10,000 nodes / 30,000 edges / 1,000-degree reachable hub
  const scaleSnap = generateReachableScaleGraph({ nodeCount: 10_000, edgeCount: 30_000, hubDegree: 1_000, workflowCount: 50 })
  const hubInDegree = scaleSnap.graph.edges.filter(e => e.to === 'external:scale-hub').length
  const scaleSelectors = createOceanSelectors(scaleSnap.graph, scaleSnap.evidence)
  const scaleVisitedCounts = scaleSnap.graph.nodes
    .filter(n => n.kind === 'workflow')
    .map(w => scaleSelectors.getWorkflowFocus(w.id, { view: 'business', depth: 4, limit: 250 }).nodeIds.length)
  const scaleWarm = buildProjection(scaleSnap, { view: 'business', depth: 4, visitLimit: 250, maxAlternatives: 2 })
  computeLayout(scaleWarm, { view: 'business', seed: 'patmail-scale', mode: 'canonical' })

  const scaleRounds = []
  let hubReachedCount = 0
  for (let r = 1; r <= rounds; r += 1) {
    const tp0 = performance.now()
    const proj = buildProjection(scaleSnap, { view: 'business', depth: 4, visitLimit: 250, maxAlternatives: 2 })
    const projectionMs = round2(performance.now() - tp0)

    const tl0 = performance.now()
    const bundle = computeLayout(proj, { view: 'business', seed: 'patmail-scale', mode: 'canonical' })
    const layoutMs = round2(performance.now() - tl0)

    hubReachedCount = proj.assetIndex['external:scale-hub']?.reverseWorkflowIds.length ?? 0
    const interactive = measureInteractiveDerives(bundle, 105)
    scaleRounds.push({
      round: r,
      projectionMs,
      layoutMs,
      totalMs: round2(projectionMs + layoutMs),
      visibleNodes: proj.stats.uniqueVisibleNodes,
      displayLinks: proj.stats.displayLinkCount,
      truncatedWorkflows: proj.stats.truncatedWorkflowCount,
      interactive,
    })
  }

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: `${platform()} ${release()}`,
      cpuModel: cpus()[0]?.model ?? 'unknown',
      cpuCores: cpus().length,
      totalMemoryMB: Math.round(totalmem() / (1024 * 1024)),
      peakRssKiB: process.resourceUsage().maxRSS,
    },
    realGraph: {
      readMs,
      validateMs,
      indexMs,
      snapshotValid: realCheck.ok,
      stats: lastRealBundle.projection.stats,
      qualityMetrics: lastRealBundle.layout.qualityMetrics,
      medianProjectionLayoutMs: round2(median(realRounds.map(r => r.totalMs))),
      medianInteractiveP95Ms: round2(median(realRounds.map(r => r.interactive.p95Ms))),
      rounds: realRounds,
      comparisons: {
        directEdgeBaseline: directBaseline,
        collapsedUnexplainedGaps: lastRealBundle.projection.stats.unexplainedGaps,
        shuffleMismatches,
        incrementalNoOpMaxDisplacement: incDiff.allCommonStats.maxNormalized,
      },
    },
    engineeringGraph: {
      view: 'engineering',
      depth: 5,
      visitLimit: 300,
      checkOk: engCheck.ok,
      visibleNodes: lastEngBundle.projection.stats.uniqueVisibleNodes,
      displayLinks: lastEngBundle.projection.stats.displayLinkCount,
      membershipLinks: lastEngBundle.projection.stats.membershipLinkCount,
      medianProjectionLayoutMs: round2(median(engRounds.map(r => r.totalMs))),
      rounds: engRounds,
    },
    scaleGraph10k: {
      nodeCount: scaleSnap.graph.nodes.length,
      edgeCount: scaleSnap.graph.edges.length,
      hubDegree: 1000,
      hubInDegree,
      hubReachedWorkflowCount: hubReachedCount,
      minVisitedPerWorkflow: Math.min(...scaleVisitedCounts),
      medianVisitedPerWorkflow: round2(median(scaleVisitedCounts)),
      maxVisitedPerWorkflow: Math.max(...scaleVisitedCounts),
      totalVisitedAcrossWorkflows: scaleVisitedCounts.reduce((a, b) => a + b, 0),
      medianProjectionLayoutMs: round2(median(scaleRounds.map(r => r.totalMs))),
      medianInteractiveP95Ms: round2(median(scaleRounds.map(r => r.interactive.p95Ms))),
      rounds: scaleRounds,
    },
  }

  if (outDir) {
    const absOut = resolve(outDir)
    mkdirSync(absOut, { recursive: true })
    writeFileSync(join(absOut, 'bench.json'), canonicalJson(report, 2), 'utf8')
  }
  return report
}
