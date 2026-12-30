import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildKnowledgeOceanSnapshot, writeKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import type { KnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import { validateKnowledgeOceanSnapshot, validateRuntimeOverlay } from '../../../scripts/architecture/knowledge-ocean/ocean-validator.mjs'
import { createOceanSelectors } from '../../../scripts/architecture/knowledge-ocean/ocean-selectors.mjs'
import { buildRuntimeOverlay } from '../../../scripts/architecture/knowledge-ocean/ocean-runtime-adapter.mjs'
import { diffKnowledgeOceanSnapshots } from '../../../scripts/architecture/knowledge-ocean/ocean-diff.mjs'
import { computeSnapshotDigest } from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'
import { publishValidatedSnapshot, resolveWorkflowQueryId } from '../../../scripts/architecture/knowledge-ocean/ocean-cli.mjs'
import { renderInventoryCsv, renderMarkdownReport } from '../../../scripts/architecture/knowledge-ocean/ocean-report.mjs'
import type { FixtureMetadataInput } from '../../../scripts/architecture/knowledge-ocean/ocean-metadata-loader.mjs'

const extRoot = resolve(import.meta.dirname, '../../..')
const repoRoot = resolve(extRoot, '..')
const cliPath = resolve(extRoot, 'scripts/architecture/knowledge-ocean/ocean-cli.mjs')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function put(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function runCli(...args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' })
}

function makeFixtureMeta(toolPageMap: Record<string, string> = { alpha: 'page.ts' }): FixtureMetadataInput {
  return {
    workflows: [
      {
        id: 'alpha',
        title: 'Demo',
        categoryId: 'test',
        source: 'system',
        entryType: 'tool',
        target: 'alpha',
        aliases: [],
        requiredCapabilities: [],
        metrics: [{ metricId: 'm', measurementVersion: 1, unit: 'u' }],
      },
    ],
    capabilities: [],
    measurementCatalog: {
      schemaVersion: 2,
      catalogVersion: 'fx-1',
      contentDigest: 'fx-digest',
      workflows: [
        {
          workflowId: 'alpha',
          displayName: 'Demo',
          categoryId: 'test',
          metrics: [{ metricId: 'm', measurementVersion: 1, unit: 'u' }],
        },
      ],
    },
    toolPageMap,
  }
}

describe('Phase 14.0-R Knowledge Ocean Regressions (R1–R7)', () => {
  let realSnap: KnowledgeOceanSnapshot

  beforeAll(async () => {
    realSnap = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot })
  }, 120_000)

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('R1: eliminates false bridge dispatches and central-registry fanout in the real repository', () => {
    const selectors = createOceanSelectors(realSnap.graph, realSnap.evidence)
    expect(
      realSnap.graph.edges.some(
        e => e.kind === 'dispatches' && e.from === 'module:src/app/services/full-page-bridge.ts' && e.to === 'bridge:ReadHagueCase',
      ),
    ).toBe(false)
    expect(
      realSnap.graph.edges.filter(e => e.kind === 'dispatches' && e.from === 'module:src/shared/message.ts'),
    ).toEqual([])
    const hagueImpact = selectors.getImpact('parser:src/background/hague-offline-pdf.ts#printOfflineHague')
    expect(hagueImpact.workflows).toEqual(['workflow:hague'])
    expect(
      realSnap.graph.edges.some(
        e => e.kind === 'handledBy' && e.from === 'bridge:channel:patmail-telemetry' && e.to === 'module:src/shared/guards.ts',
      ),
    ).toBe(false)
    const lawPaths = selectors.explainPath('workflow:lawArticleRemarks', 'parser:src/customer/xlsx-table.ts#readXlsxSheets', {
      maxDepth: 6,
      maxPaths: 5,
    })
    expect(lawPaths.paths.length).toBeGreaterThan(0)
    for (const p of lawPaths.paths) {
      expect(p.edges.every(e => e.kind !== 'contains')).toBe(true)
      expect(p.edges[p.edges.length - 1]?.kind).toBe('calls')
    }
    expect(selectors.explainPath('workflow:publicationIntake', 'bridge:ReadHagueCase', { maxDepth: 4, maxPaths: 2 }).paths).toEqual([])
  })

  it('R2: enforces Git tracked scope, symlink boundary protection, query action allowlist, and preserves prior output on failed check', async () => {
    const tmp = makeTempDir('ocean-r2-')
    const fxRepo = join(tmp, 'repo')
    const fxExt = join(fxRepo, 'patmail-extension')
    const git = (...args: string[]) => execFileSync('git', args, { cwd: fxRepo, stdio: 'pipe' })

    put(join(fxExt, 'package.json'), '{"name":"fx","version":"1.0.0"}')
    put(join(fxExt, 'tsconfig.json'), '{"compilerOptions":{"baseUrl":"."}}')
    put(join(fxExt, 'src/page.ts'), "fetch('https://service.invalid/probe?action=FAKE_OCEAN_CANARY_77')\n")
    git('init', '-q')
    git('add', 'patmail-extension')

    // Untracked file must be excluded in Git mode.
    put(join(fxExt, 'src/localOnly.ts'), "import 'synthetic-untracked';\n")
    const snap = await buildKnowledgeOceanSnapshot({
      repoRoot: fxRepo,
      extensionRoot: fxExt,
      fixtureMetadata: makeFixtureMeta(),
    })
    expect(snap.manifest.scope.rootMode).toBe('git-ls-files')
    expect(snap.graph.nodes.some(n => n.id === 'external:synthetic-untracked')).toBe(false)
    expect(JSON.stringify(snap)).not.toContain('FAKE_OCEAN_CANARY_77')
    rmSync(join(fxExt, 'src/localOnly.ts'))

    // Tracked symlink escaping outside repo must be rejected/excluded.
    const outsideMarker = join(tmp, 'outside-marker.ts')
    put(outsideMarker, "import 'controlled-outside-marker';\n")
    let symlinkCreated = false
    try {
      symlinkSync(outsideMarker, join(fxExt, 'src/ownedlink.ts'), 'file')
      symlinkCreated = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
    }
    if (symlinkCreated) {
      git('add', 'patmail-extension/src/ownedlink.ts')
      const linkSnap = await buildKnowledgeOceanSnapshot({
        repoRoot: fxRepo,
        extensionRoot: fxExt,
        fixtureMetadata: makeFixtureMeta(),
      })
      expect(linkSnap.graph.nodes.some(n => n.id === 'external:controlled-outside-marker')).toBe(false)
    }
  })

  it('R3: resolves RFC 6901 catalog pointers matching dynamic metric set, real registry lines, legacy workflow migrations, and rejects metric conflicts', async () => {
    const cat = JSON.parse(
      readFileSync(join(repoRoot, 'patmail-telemetry-server/app/catalog/measurement-catalog.json'), 'utf8'),
    ) as {
      workflows: Array<{
        workflowId: string
        measurementVersion?: number
        metrics: Array<{ metricId: string; unit: string; measurementVersion?: number }>
      }>
    }

    const expectedKeys = new Set<string>()
    for (const wf of cat.workflows) {
      for (const m of wf.metrics) {
        const version = Number(m.measurementVersion ?? wf.measurementVersion ?? 1)
        const key = `${wf.workflowId}|${m.metricId}|${m.unit}|v${version}`
        expect(expectedKeys.has(key)).toBe(false)
        expectedKeys.add(key)
      }
    }
    expect(expectedKeys.size).toBeGreaterThan(0)

    const actualMetricNodes = realSnap.graph.nodes.filter(n => n.kind === 'metric')
    const actualKeys = new Set<string>()
    for (const node of actualMetricNodes) {
      const key = `${node.workflowId}|${node.metricId}|${node.unit}|v${node.measurementVersion}`
      expect(actualKeys.has(key)).toBe(false)
      actualKeys.add(key)
    }
    expect([...actualKeys].filter(k => !expectedKeys.has(k))).toEqual([])
    expect([...expectedKeys].filter(k => !actualKeys.has(k))).toEqual([])

    const metricEvs = realSnap.evidence.filter(e => e.sourceKind === 'measurement-catalog')
    expect(metricEvs.length).toBe(expectedKeys.size)
    for (const ev of metricEvs) {
      expect(ev.jsonPointer).toMatch(/^\/workflows\/\d+\/metrics\/\d+$/)
      const parts = ev.jsonPointer!.split('/').slice(1)
      let cursor: unknown = cat
      for (const token of parts) {
        const key = token.replaceAll('~1', '/').replaceAll('~0', '~')
        if (Array.isArray(cursor)) cursor = cursor[Number(key)]
        else if (cursor && typeof cursor === 'object') cursor = (cursor as Record<string, unknown>)[key]
        else cursor = undefined
      }
      expect(cursor).toBeDefined()
      const wfParts = parts.slice(0, 2)
      const wfObj = cat.workflows[Number(wfParts[1])]
      const mObj = cursor as { metricId?: string; unit?: string; measurementVersion?: number }
      const expectedVer = Number(mObj.measurementVersion ?? wfObj?.measurementVersion ?? 1)
      expect(ev.symbol).toBe(`${wfObj?.workflowId}:${mObj.metricId}@v${expectedVer}`)
    }

    for (const kind of ['workflow-registry', 'capability-registry']) {
      const items = realSnap.evidence.filter(e => e.sourceKind === kind)
      expect(items.length).toBeGreaterThan(0)
      for (const item of items) {
        expect(item.lineStart).toBeGreaterThan(1)
        const lines = readFileSync(join(repoRoot, item.repoRelativePath), 'utf8').split(/\r?\n/)
        expect(lines[item.lineStart - 1]).toContain(item.symbol)
      }
    }

    for (const legacyId of ['qihu360Proposal', 'qihu360Transfer']) {
      const resolved = resolveWorkflowQueryId(realSnap.graph, legacyId)
      expect(resolved.ok).toBe(true)
      if (resolved.ok) {
        expect(resolved.id).toBe('workflow:qihu360Workspace')
        expect(resolved.matchKind).toBe('legacyMigration')
      }
    }

    // Metric collision (same workflowId + metricId + version, different unit) must fail validation.
    const tmp = makeTempDir('ocean-r3-dup-')
    const fxExt = join(tmp, 'patmail-extension')
    put(join(fxExt, 'package.json'), '{"name":"fx","version":"1.0.0"}')
    put(join(fxExt, 'tsconfig.json'), '{"compilerOptions":{"baseUrl":"."}}')
    put(join(fxExt, 'src/page.ts'), 'export const x = 1\n')
    const meta = makeFixtureMeta()
    meta.workflows[0].metrics!.push({ metricId: 'm', measurementVersion: 1, unit: 'other_unit' })
    const dupSnap = await buildKnowledgeOceanSnapshot({ repoRoot: tmp, extensionRoot: fxExt, fixtureMetadata: meta })
    expect(validateKnowledgeOceanSnapshot(dupSnap).ok).toBe(false)
    expect(dupSnap.diagnostics.some(d => d.code === 'METRIC_DECLARATION_CONFLICT')).toBe(true)
  })

  it('R4: guarantees closed engineering and business focus subgraphs across depths/limits and surfaces truncation in reports', () => {
    const selectors = createOceanSelectors(realSnap.graph, realSnap.evidence)
    const edgeById = new Map(realSnap.graph.edges.map(e => [e.id, e]))
    const workflows = realSnap.graph.nodes.filter(n => n.kind === 'workflow')

    for (const [depth, limit] of [
      [4, 300],
      [5, 300],
      [6, 500],
      [4, 2],
    ] as const) {
      for (const wf of workflows) {
        for (const view of ['engineering', 'business'] as const) {
          const focus = selectors.getWorkflowFocus(wf.id, { depth, limit, view })
          const ids = new Set(focus.nodeIds)
          for (const edgeId of focus.edgeIds) {
            const edge = edgeById.get(edgeId)
            expect(edge && ids.has(edge.from) && ids.has(edge.to)).toBe(true)
          }
        }
      }
    }

    const csv = renderInventoryCsv(realSnap)
    const md = renderMarkdownReport(realSnap)
    expect(csv.split('\n')[0]).toContain('focusTruncated')
    expect(md).toContain('截断')
    expect(md).toContain('maxDepth=12, limit=500, includeTypeOnly=false')
  })

  it('R5: separates page visits, scopes dedupe & parent spans, honors apiHost, and preserves incomplete run timelines', () => {
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z')
    const baseApi = {
      eventId: 'ev-1',
      organizationId: 'org1',
      installationId: 'inst1',
      occurredAt: new Date(baseMs + 4000).toISOString(),
      workflow: { workflowId: 'publicationIntake', runId: 'r1' },
      eventType: 'api.request.completed',
      trace: { traceId: 'trA', spanId: 'sp1' },
      outcome: { status: 'succeeded', durationMs: 3000 },
      attributes: { httpMethod: 'POST', transport: 'ext-fetch', requestStartedAtMs: baseMs + 1000 },
    }

    const visitOnly = buildRuntimeOverlay(realSnap, [
      {
        ...baseApi,
        eventType: 'workflow.opened',
        workflow: { workflowId: 'publicationIntake' },
        trace: undefined,
        outcome: undefined,
        attributes: { visitId: 'v1' },
      },
    ])
    expect(visitOnly.runs).toEqual([])
    expect(visitOnly.visits.length).toBe(1)

    const crossScope = buildRuntimeOverlay(realSnap, [
      baseApi,
      { ...baseApi, organizationId: 'org2', installationId: 'inst2' },
    ])
    expect(crossScope.runs.length).toBe(2)
    expect(crossScope.coverage.dedupedEvents).toBe(2)
    expect(crossScope.coverage.crossScopeEventIdConflicts).toBe(1)

    const crossTrace = buildRuntimeOverlay(realSnap, [
      baseApi,
      { ...baseApi, eventId: 'ev-2', trace: { traceId: 'trB', spanId: 'sp2', parentSpanId: 'sp1' } },
    ])
    expect(crossTrace.bindings[1]?.isOrphan).toBe(true)

    const req = realSnap.graph.nodes.find(n => n.kind === 'httpOperation' && n.httpMethod === 'POST')!
    const methodOnly = buildRuntimeOverlay(realSnap, [baseApi])
    const wrongHost = buildRuntimeOverlay(realSnap, [
      {
        ...baseApi,
        attributes: { apiHost: 'unrelated.invalid', apiPath: req.pathTemplate, httpMethod: req.httpMethod, transport: 'content-fetch' },
      },
    ])
    expect(methodOnly.bindings[0]?.bindingStatus).toBe('unmapped')
    expect(wrongHost.bindings[0]?.bindingStatus).toBe('unmapped')

    const validHost = buildRuntimeOverlay(realSnap, [
      {
        ...baseApi,
        attributes: { apiHost: 'cpquery.cponline.cnipa.gov.cn', apiPath: req.pathTemplate, httpMethod: req.httpMethod, transport: 'content-fetch' },
      },
    ])
    expect(validHost.bindings[0]?.bindingStatus).toBe('mapped')
    expect(validHost.bindings[0]?.targetNodeId).toBe(req.id)

    const outOfOrder = buildRuntimeOverlay(realSnap, [
      {
        ...baseApi,
        eventId: 'late',
        occurredAt: new Date(baseMs + 4500).toISOString(),
        outcome: { status: 'succeeded', durationMs: 2500 },
        attributes: { requestStartedAtMs: baseMs + 2000, transport: 'ext-fetch' },
      },
      { ...baseApi, eventId: 'early' },
    ])
    expect(outOfOrder.runs[0]?.incomplete).toBe(true)
    expect(outOfOrder.runs[0]?.durationSpanMs).toBe(3500)
    expect(outOfOrder.bindings.map(b => [b.offsetStartMs, b.offsetEndMs])).toEqual([
      [1000, 3500],
      [0, 3000],
    ])
  })

  it('R6: resolves second star export, ignores shadowed fetch, rejects dynamic methods, retains multi-transport, and reports syntax errors', async () => {
    const tmp = makeTempDir('ocean-r6-')
    const fxExt = join(tmp, 'patmail-extension')
    put(join(fxExt, 'package.json'), '{"name":"fx","version":"1.0.0"}')
    put(join(fxExt, 'tsconfig.json'), '{"compilerOptions":{"baseUrl":"."}}')
    put(join(fxExt, 'src/a.ts'), 'export function foo() { return 1 }\n')
    put(join(fxExt, 'src/b.ts'), 'export function bar() { return 2 }\n')
    put(join(fxExt, 'src/index.ts'), "export * from './a';\nexport * from './b';\n")
    put(
      join(fxExt, 'src/page.ts'),
      [
        "import { bar } from './index'; bar();",
        "declare const MessageType: { Ping: string }; export function checkType(t: string) { return t === MessageType.Ping }",
        "export function run(method: string) { return fetch('https://service.invalid/dynamic', { method: method }) }",
        "export function local(fetch: (s: string) => void) { fetch('https://service.invalid/local') }",
        "fetch('https://service.invalid/shared')",
      ].join('\n'),
    )
    put(join(fxExt, 'src/content/x.ts'), "fetch('https://service.invalid/shared')\n")

    const snap = await buildKnowledgeOceanSnapshot({ repoRoot: tmp, extensionRoot: fxExt, fixtureMetadata: makeFixtureMeta() })
    expect(validateKnowledgeOceanSnapshot(snap).ok).toBe(true)
    expect(snap.graph.edges.filter(e => e.kind === 'calls').map(e => e.to)).toEqual(['symbol:src/b.ts#bar'])
    expect(snap.graph.edges.filter(e => e.kind === 'dispatches')).toEqual([])
    const shared = snap.graph.nodes.find(n => n.id === 'http:external:service.invalid:GET:/shared')
    expect(shared?.transports).toEqual(['content-fetch', 'ext-fetch'])
    expect(shared?.transport).toBe('content-fetch,ext-fetch')
    expect(snap.graph.nodes.some(n => n.pathTemplate === '/dynamic')).toBe(false)
    expect(snap.graph.nodes.some(n => n.pathTemplate === '/local')).toBe(false)
    expect(snap.diagnostics.some(d => d.code === 'UNRESOLVED_HTTP_METHOD')).toBe(true)

    put(join(fxExt, 'src/broken.ts'), 'export const broken = ;\n')
    const brokenSnap = await buildKnowledgeOceanSnapshot({ repoRoot: tmp, extensionRoot: fxExt, fixtureMetadata: makeFixtureMeta() })
    expect(brokenSnap.manifest.coverage.failedFiles).toBe(1)
    expect(validateKnowledgeOceanSnapshot(brokenSnap).ok).toBe(false)
    expect(brokenSnap.diagnostics.some(d => d.code === 'SYNTAX_PARSE_ERROR')).toBe(true)
  })

  it('R7: enforces required schema fields even with recomputed digest and reports semantic edge updates in diff', async () => {
    const tmp = makeTempDir('ocean-r7-')
    const fxExt = join(tmp, 'patmail-extension')
    put(join(fxExt, 'package.json'), '{"name":"fx","version":"1.0.0"}')
    put(join(fxExt, 'tsconfig.json'), '{"compilerOptions":{"baseUrl":"."}}')
    put(join(fxExt, 'src/b.ts'), 'export function bar() { return 2 }\n')
    put(join(fxExt, 'src/page.ts'), "import { bar } from './b'; bar();\n")

    const before = await buildKnowledgeOceanSnapshot({ repoRoot: tmp, extensionRoot: fxExt, fixtureMetadata: makeFixtureMeta() })
    put(join(fxExt, 'src/page.ts'), "import { bar } from './b'; if (Math.random()) bar();\n")
    const after = await buildKnowledgeOceanSnapshot({ repoRoot: tmp, extensionRoot: fxExt, fixtureMetadata: makeFixtureMeta() })

    const diff = diffKnowledgeOceanSnapshots(before, after)
    expect(diff.semanticChanges.updatedEdges.length).toBeGreaterThan(0)
    expect(diff.semanticChanges.updatedEdges[0]?.changes.resolution).toEqual({
      from: 'confirmed',
      to: 'conditional',
    })

    const badDir = join(tmp, 'bad')
    const badSnap = structuredClone(before)
    delete (badSnap.evidence[0] as unknown as Record<string, unknown>).extractor
    const { contentDigest: _unused, ...manifestCore } = badSnap.manifest
    void _unused
    badSnap.manifest.contentDigest = computeSnapshotDigest({ ...badSnap, manifestCore })
    writeKnowledgeOceanSnapshot(badSnap, badDir)

    const checkRes = runCli('check', '--in', badDir)
    expect(checkRes.status).not.toBe(0)
    expect(checkRes.stdout).toContain('MISSING_EVIDENCE_FIELD')

    const badOverlay = buildRuntimeOverlay(before, [])
    delete (badOverlay as unknown as Record<string, unknown>).coverage
    const overlayRes = validateRuntimeOverlay(badOverlay)
    expect(overlayRes.ok).toBe(false)
    expect(overlayRes.errors.some(e => e.code === 'MISSING_OVERLAY_COVERAGE')).toBe(true)
  })

  it('CR follow-up: covers fs-walk symlink dir/cycle, failed publish preservation, CLI migration output, destructured exports, JSON AST lines, and strict schema types', async () => {
    // 1) fs-walk symlinked directory and circular directory symlink safety
    const fsTmp = makeTempDir('ocean-fswalk-')
    const fsExt = join(fsTmp, 'patmail-extension')
    put(join(fsExt, 'package.json'), '{"name":"fx","version":"1.0.0"}')
    put(join(fsExt, 'tsconfig.json'), '{"compilerOptions":{"baseUrl":"."}}')
    put(join(fsExt, 'src/page.ts'), "import { fromDir } from './real/dir'\nfromDir()\n")
    put(join(fsExt, 'src/real/dir/index.ts'), 'export function fromDir() { return 1 }\n')
    let dirLinkCreated = false
    try {
      symlinkSync(join(fsExt, 'src/real'), join(fsExt, 'src/linked-real'), 'junction')
      symlinkSync(join(fsExt, 'src'), join(fsExt, 'src/real/cycle'), 'junction')
      dirLinkCreated = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
    }
    const fsSnap = await buildKnowledgeOceanSnapshot({
      repoRoot: fsTmp,
      extensionRoot: fsExt,
      fixtureMetadata: makeFixtureMeta(),
    })
    expect(fsSnap.manifest.scope.rootMode).toBe('fs-walk')
    if (dirLinkCreated) {
      expect(fsSnap.graph.nodes.some(n => n.id === 'module:src/linked-real/dir/index.ts')).toBe(true)
    }

    // 2) Failed publish preserves previously valid snapshot byte-for-byte
    const pubDir = join(fsTmp, 'published')
    put(join(fsExt, 'src/a.ts'), 'export const { foo } = { foo: 1 }\n')
    put(join(fsExt, 'src/barrel.ts'), "export * from './a'\n")
    put(join(fsExt, 'src/page.ts'), "import { foo } from './barrel'\nfoo()\n")
    const validSnap = await buildKnowledgeOceanSnapshot({
      repoRoot: fsTmp,
      extensionRoot: fsExt,
      fixtureMetadata: makeFixtureMeta(),
    })
    expect(validSnap.graph.edges.some(e => e.kind === 'calls' && e.to === 'symbol:src/a.ts#foo')).toBe(true)
    // Verify JSON AST line index works when workflowId appears before metrics
    const validMetricEv = validSnap.evidence.find(e => e.sourceKind === 'measurement-catalog')
    expect(validMetricEv?.jsonPointer).toBe('/workflows/0/metrics/0')
    expect(validMetricEv?.lineStart).toBeGreaterThan(1)

    const okPub = publishValidatedSnapshot(validSnap, pubDir)
    expect(okPub.ok).toBe(true)
    const beforeManifest = readFileSync(join(pubDir, 'manifest.json'), 'utf8')

    const brokenPublishSnap = structuredClone(validSnap)
    brokenPublishSnap.manifest.coverage.failedFiles = 1
    const failPub = publishValidatedSnapshot(brokenPublishSnap, pubDir)
    expect(failPub.ok).toBe(false)
    expect(readFileSync(join(pubDir, 'manifest.json'), 'utf8')).toBe(beforeManifest)

    // 3) CLI query workflow qihu360Proposal returns resolvedMigration and report separates aliases vs migrations
    const realDir = join(fsTmp, 'real-snap')
    writeKnowledgeOceanSnapshot(realSnap, realDir)
    const qRes = runCli('query', 'workflow', 'qihu360Proposal', '--in', realDir, '--json')
    expect(qRes.status).toBe(0)
    const parsedQuery = JSON.parse(qRes.stdout) as {
      workflowId: string
      resolvedMigration?: { legacyWorkflowId: string; canonicalWorkflowId: string; canonicalMetricId: string; unit: string }
    }
    expect(parsedQuery.workflowId).toBe('workflow:qihu360Workspace')
    expect(parsedQuery.resolvedMigration?.legacyWorkflowId).toBe('qihu360Proposal')
    expect(parsedQuery.resolvedMigration?.canonicalWorkflowId).toBe('qihu360Workspace')
    expect(parsedQuery.resolvedMigration?.canonicalMetricId).toBeTruthy()
    expect(parsedQuery.resolvedMigration?.unit).toBeTruthy()

    const md = renderMarkdownReport(realSnap)
    expect(md).toContain('展示别名（legacyAliases）')
    expect(md).toContain('历史迁移映射（legacyWorkflowMigrations）')

    // 4) Strict schema field-type rejections
    const badNodeTypes = structuredClone(validSnap)
    ;(badNodeTypes.graph.nodes[0] as unknown as Record<string, unknown>).measurementVersion = '1'
    ;(badNodeTypes.graph.nodes[0] as unknown as Record<string, unknown>).legacyMigrations = [{ legacyWorkflowId: 'old', extra: true }]
    const badEdgeTypes = structuredClone(badNodeTypes)
    ;(badEdgeTypes.graph.edges[0] as unknown as Record<string, unknown>).lazy = 'yes'
    const nodeTypeRes = validateKnowledgeOceanSnapshot(badEdgeTypes)
    expect(nodeTypeRes.errors.some(e => e.code === 'INVALID_NODE_FIELD_TYPE')).toBe(true)
    expect(nodeTypeRes.errors.some(e => e.code === 'INVALID_LEGACY_MIGRATION')).toBe(true)
    expect(nodeTypeRes.errors.some(e => e.code === 'INVALID_EDGE_FIELD_TYPE')).toBe(true)

    const badOverlayTypes = buildRuntimeOverlay(validSnap, [])
    ;(badOverlayTypes as unknown as Record<string, unknown>).visits = [{ scopeVisitKey: 123 }]
    ;(badOverlayTypes as unknown as Record<string, unknown>).bindings = [{ bindingStatus: 'mapped', offsetStartMs: 0, offsetEndMs: 1 }]
    const overlayTypeRes = validateRuntimeOverlay(badOverlayTypes)
    expect(overlayTypeRes.errors.some(e => e.code === 'INVALID_VISIT_ENTRY')).toBe(true)
    expect(overlayTypeRes.errors.some(e => e.code === 'INVALID_BINDING_ENTRY')).toBe(true)
  })

  it('R8: keeps business focus, reverse impact, and explainPath consistent without contains leakage', () => {
    const selectors = createOceanSelectors(realSnap.graph, realSnap.evidence)
    const nodeMap = new Map(realSnap.graph.nodes.map(n => [n.id, n]))
    const edgeMap = new Map(realSnap.graph.edges.map(e => [e.id, e]))
    const workflows = realSnap.graph.nodes.filter(n => n.kind === 'workflow').map(n => n.id)

    for (const wfId of workflows) {
      const focus = selectors.getWorkflowFocus(wfId, { view: 'business', depth: 5, limit: 300 })
      for (const assetId of focus.nodeIds) {
        const kind = nodeMap.get(assetId)?.kind
        if (kind !== 'parser' && kind !== 'rule') continue
        const chain = (focus.collapsedEdgePaths[assetId] ?? []).map(eid => edgeMap.get(eid)).filter(Boolean)
        expect(chain.some(e => e!.kind === 'contains')).toBe(false)
        const impact = selectors.getImpact(assetId, {
          limit: realSnap.graph.nodes.length + 1,
          maxDepth: realSnap.graph.nodes.length + 1,
        })
        expect(impact.truncated).toBe(false)
        expect(impact.workflows).toContain(wfId)
      }
    }

    const rowsId = 'parser:src/customer/xlsx-table.ts#downloadXlsxRows'
    const sheetsId = 'parser:src/customer/xlsx-table.ts#downloadXlsxSheets'
    const aqFocused = selectors.getWorkflowFocus('workflow:agentQuota', { view: 'business', depth: 5, limit: 300 })
    const aqUncut = selectors.getWorkflowFocus('workflow:agentQuota', {
      view: 'business',
      depth: 4,
      limit: realSnap.graph.nodes.length + 1,
    })
    expect(aqFocused.nodeIds).not.toContain(rowsId)
    expect(aqUncut.nodeIds).not.toContain(rowsId)
    expect(aqUncut.nodeIds).toContain(sheetsId)

    // Baseline reverse impacts remain intact and untruncated.
    for (const [asset, expected] of [
      ['bridge:ReadHagueCase', ['workflow:hague']],
      ['parser:src/background/hague-offline-pdf.ts#printOfflineHague', ['workflow:hague']],
      [
        'external:pdfjs-dist/legacy/build/pdf.mjs',
        ['workflow:lawArticleRemarks', 'workflow:publicationIntake', 'workflow:qihu360Workspace'],
      ],
      ['bridge:channel:PATMAIL_QIHU360_AUTOMATION', ['workflow:qihu360Workspace']],
      ['bridge:channel:PATMAIL_QIHU360_PROPOSAL_AUTOMATION', ['workflow:qihu360Workspace']],
    ] as const) {
      const impact = selectors.getImpact(asset)
      expect(impact.truncated).toBe(false)
      expect([...impact.workflows].sort()).toEqual([...expected].sort())
    }

    // Ownership `contains` edges stay in the base graph for engineering browsing.
    const contained = selectors.getNeighbors('module:src/customer/xlsx-table.ts', {
      direction: 'out',
      kinds: ['contains'],
    })
    expect(contained.nodes.some(n => n.id === rowsId)).toBe(true)
  })

  it('R9: validates all evidence coordinates against repo files and keeps handler declaration/registration evidence separate', () => {
    const boundCheck = validateKnowledgeOceanSnapshot(realSnap, { repoRoot })
    expect(boundCheck.ok).toBe(true)
    expect(boundCheck.errors).toEqual([])

    const handlerKinds = new Set(['bridge-handler', 'bridge-registration', 'channel-handler', 'channel-registration'])
    const lineCache = new Map<string, string[]>()
    for (const ev of realSnap.evidence) {
      if (!handlerKinds.has(ev.sourceKind)) continue
      expect(ev.lineStart).toBeGreaterThan(1)
      let lines = lineCache.get(ev.repoRelativePath)
      if (!lines) {
        const raw = readFileSync(join(repoRoot, ev.repoRelativePath), 'utf8')
        lines = raw.length === 0 ? [] : raw.replace(/\r?\n$/, '').split(/\r?\n/)
        lineCache.set(ev.repoRelativePath, lines)
      }
      expect(ev.lineEnd).toBeLessThanOrEqual(lines.length)
      expect(lines[ev.lineStart - 1]).toContain(ev.symbol)
    }

    const hagueEdge = realSnap.graph.edges.find(
      e => e.kind === 'handledBy' && e.from === 'bridge:channel:PATMAIL_HAGUE_HTTP' && e.to === 'module:src/background/hague-http.ts',
    )
    expect(hagueEdge).toBeDefined()
    const hagueEvs = (hagueEdge?.evidenceIds ?? []).map(id => realSnap.evidence.find(e => e.id === id)).filter(Boolean)
    expect(hagueEvs.some(e => e!.repoRelativePath.endsWith('src/background/message-registry.ts') && e!.sourceKind === 'channel-registration')).toBe(true)
    expect(hagueEvs.some(e => e!.repoRelativePath.endsWith('src/background/hague-http.ts') && e!.sourceKind === 'channel-handler' && e!.symbol === 'handleHagueHttp')).toBe(true)

    for (const sym of ['checkDualSystems', 'openDualLogin']) {
      const ev = realSnap.evidence.find(e => e.sourceKind === 'bridge-handler' && e.repoRelativePath.endsWith('src/background/workspace.ts') && e.symbol === sym)
      expect(ev).toBeDefined()
      expect(ev!.lineStart).toBeGreaterThan(1)
    }
  })

  it('R10: enforces prior repository allowlist before reading measurement catalog or Vite SSR modules', async () => {
    const tmp = makeTempDir('ocean-r10-')
    const fxRepo = join(tmp, 'repo')
    const fxExt = join(fxRepo, 'patmail-extension')
    const catalog = join(fxRepo, 'patmail-telemetry-server/app/catalog/measurement-catalog.json')
    const marker = join(tmp, 'outside-catalog.json')
    const outsideMod = join(tmp, 'outside-helper.ts')
    const git = (...args: string[]) => execFileSync('git', args, { cwd: fxRepo, stdio: 'pipe' })
    const makeCatalog = (ch: string) => JSON.stringify({ workflows: [], contentDigest: ch.repeat(64) })

    put(join(fxExt, 'manifest.json'), '{"manifest_version":3,"name":"fx","version":"1.0.0"}')
    put(join(fxExt, 'package.json'), '{"name":"fx","type":"module"}')
    put(join(fxExt, 'tsconfig.json'), '{"compilerOptions":{"baseUrl":"."}}')
    put(join(fxExt, 'src/workflow/registry/helper.ts'), 'export const helperVal = 1\n')
    put(
      join(fxExt, 'src/workflow/registry/registry.ts'),
      "import { helperVal } from './helper'\nexport const buildWorkflowRegistry = () => ({ workflows: [], helperVal })\n",
    )
    put(join(fxExt, 'src/workflow/capabilities/registry.ts'), 'export const listCapabilities = () => []\n')
    put(join(fxExt, 'src/telemetry/discovery/plan-builder.ts'), 'export const placeholder = 1\n')
    put(catalog, makeCatalog('a'))
    git('init', '-q')
    git('add', '.')

    // Control: tracked catalog and tracked SSR modules succeed.
    const base = await buildKnowledgeOceanSnapshot({ repoRoot: fxRepo, extensionRoot: fxExt })
    expect(base.manifest.catalogDigest).toBe('a'.repeat(64))
    expect(validateKnowledgeOceanSnapshot(base, { repoRoot: fxRepo }).ok).toBe(true)

    // Untracked catalog in Git mode must be rejected before reading.
    git('rm', '--cached', '-q', 'patmail-telemetry-server/app/catalog/measurement-catalog.json')
    await expect(buildKnowledgeOceanSnapshot({ repoRoot: fxRepo, extensionRoot: fxExt })).rejects.toThrow(
      /OCEAN_BOUNDARY_REJECTED/,
    )
    git('add', 'patmail-telemetry-server/app/catalog/measurement-catalog.json')

    // Symlink escape on catalog must be rejected before reading.
    rmSync(catalog)
    put(marker, makeCatalog('b'))
    let symlinkCreated = false
    try {
      symlinkSync(marker, catalog, 'file')
      symlinkCreated = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
    }
    if (symlinkCreated) {
      git('add', 'patmail-telemetry-server/app/catalog/measurement-catalog.json')
      await expect(buildKnowledgeOceanSnapshot({ repoRoot: fxRepo, extensionRoot: fxExt })).rejects.toThrow(
        /OCEAN_BOUNDARY_REJECTED/,
      )
      // Restore valid catalog, then test symlink escape on a transitive SSR module.
      rmSync(catalog)
      put(catalog, makeCatalog('a'))
      git('add', 'patmail-telemetry-server/app/catalog/measurement-catalog.json')

      rmSync(join(fxExt, 'src/workflow/registry/helper.ts'))
      put(outsideMod, 'export const helperVal = 999\n')
      symlinkSync(outsideMod, join(fxExt, 'src/workflow/registry/helper.ts'), 'file')
      git('add', 'patmail-extension/src/workflow/registry/helper.ts')
      await expect(buildKnowledgeOceanSnapshot({ repoRoot: fxRepo, extensionRoot: fxExt })).rejects.toThrow(
        /OCEAN_BOUNDARY_REJECTED/,
      )
    }
  })
})
