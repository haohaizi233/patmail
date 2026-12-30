import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import { validateKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-validator.mjs'
import { createFocusState, createOceanSelectors } from '../../../scripts/architecture/knowledge-ocean/ocean-selectors.mjs'
import { diffKnowledgeOceanSnapshots } from '../../../scripts/architecture/knowledge-ocean/ocean-diff.mjs'
import { renderInventoryCsv, renderMarkdownReport } from '../../../scripts/architecture/knowledge-ocean/ocean-report.mjs'
import { assertWithinRoot, escapeCsvCell, escapeMarkdownCell, scanTextForSensitivePatterns } from '../../../scripts/architecture/knowledge-ocean/ocean-privacy.mjs'
import { resolveWorkflowQueryId } from '../../../scripts/architecture/knowledge-ocean/ocean-cli.mjs'
import type { FixtureMetadataInput } from '../../../scripts/architecture/knowledge-ocean/ocean-metadata-loader.mjs'
import type { OceanGraph } from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
}

function baseTsConfig(): string {
  return JSON.stringify({
    compilerOptions: {
      baseUrl: '.',
      paths: {
        '@/*': ['src/*'],
      },
    },
  })
}

function makeSimpleFixtureMetadata(overrides?: Partial<FixtureMetadataInput>): FixtureMetadataInput {
  return {
    workflows: [
      {
        id: 'alphaFlow',
        title: 'Alpha 工作流',
        categoryId: 'official-sync',
        source: 'system',
        entryType: 'tool',
        target: 'alphaFlow',
        aliases: ['alpha-alias'],
        requiredCapabilities: ['file.parse-table'],
        metrics: [{ metricId: 'default', unit: 'alpha_item', measurementVersion: 1 }],
      },
      {
        id: 'betaFlow',
        title: 'Beta 工作流',
        categoryId: 'official-sync',
        source: 'system',
        entryType: 'tool',
        target: 'betaFlow',
        aliases: ['beta-alias'],
        requiredCapabilities: ['file.parse-table'],
        metrics: [{ metricId: 'default', unit: 'beta_item', measurementVersion: 1 }],
      },
    ],
    capabilities: [
      {
        id: 'file.parse-table',
        title: '解析文本/表格记录',
        categoryId: 'quality-inspection',
        version: 1,
        executorId: 'exec.file-parse-table',
      },
    ],
    measurementCatalog: {
      schemaVersion: 2,
      catalogVersion: 'fixture-1',
      contentDigest: 'fixture-digest',
      workflows: [
        {
          workflowId: 'alphaFlow',
          displayName: 'Alpha 工作流',
          categoryId: 'official-sync',
          metrics: [{ metricId: 'default', unit: 'alpha_item', measurementVersion: 1 }],
        },
        {
          workflowId: 'betaFlow',
          displayName: 'Beta 工作流',
          categoryId: 'official-sync',
          metrics: [{ metricId: 'default', unit: 'beta_item', measurementVersion: 1 }],
        },
      ],
    },
    toolPageMap: {
      alphaFlow: 'app/pages/AlphaPage.vue',
      betaFlow: 'app/pages/BetaPage.vue',
    },
    ...overrides,
  }
}

describe('Phase 14.0 Knowledge Ocean — Synthetic Fixtures (A03, A04, A07–A12, A15, A16)', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('proves core 3 guarantees: entry evidence, shared dependency reverse lookup, and page visit != workflow run', async () => {
    const repoRoot = makeTempDir('ocean-core-')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/workflow/shared-parser.ts': [
        "export async function parseSharedDoc(raw: string): Promise<string[]> {",
        "  const mod = await import('pdfjs-dist/legacy/build/pdf.mjs')",
        '  return mod ? [raw] : []',
        '}',
      ].join('\n'),
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script setup lang="ts">',
        "import { parseSharedDoc } from '@/workflow/shared-parser'",
        'async function runAlpha() {',
        "  return await parseSharedDoc('a')",
        '}',
        'void runAlpha',
        '</script>',
      ].join('\n'),
      'patmail-extension/src/app/pages/BetaPage.vue': [
        '<script setup lang="ts">',
        "import { parseSharedDoc } from '../../workflow/shared-parser'",
        'async function runBeta() {',
        "  return await parseSharedDoc('b')",
        '}',
        'void runBeta',
        '</script>',
      ].join('\n'),
    })

    const bundle = await buildKnowledgeOceanSnapshot({
      repoRoot,
      extensionRoot: join(repoRoot, 'patmail-extension'),
      fixtureMetadata: makeSimpleFixtureMetadata(),
    })
    const validation = validateKnowledgeOceanSnapshot(bundle)
    expect(validation.ok).toBe(true)

    const selectors = createOceanSelectors(bundle.graph, bundle.evidence)
    const impact = selectors.getImpact('pdfjs-dist/legacy/build/pdf.mjs')
    expect(impact.workflows).toEqual(['workflow:alphaFlow', 'workflow:betaFlow'])
    expect(impact.directCount).toBeGreaterThanOrEqual(1)
    expect(impact.transitiveWorkflowCount).toBe(2)

    const alphaFocus = selectors.getWorkflowFocus('alphaFlow', { view: 'engineering', depth: 5 })
    expect(alphaFocus.nodeIds).toContain('workflow:alphaFlow')
    expect(alphaFocus.nodeIds).toContain('entry:alphaFlow')
    // Static graph never fabricates an observed workflow run edge from merely opening a page.
    expect(alphaFocus.edgeIds.some(id => id.includes(':observed:'))).toBe(false)
  })

  it('A03: adding a synthetic N+1 workflow reusing an existing capability updates graph & impact with zero generator edits', async () => {
    const repoRoot = makeTempDir('ocean-a03-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/app/pages/AlphaPage.vue': '<script setup lang="ts">\nconst ok = true\nvoid ok\n</script>\n',
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst ok = true\nvoid ok\n</script>\n',
      'patmail-extension/src/app/pages/GammaPage.vue': '<script setup lang="ts">\nconst ok = true\nvoid ok\n</script>\n',
    })

    const baseMeta = makeSimpleFixtureMetadata()
    const baseBundle = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: baseMeta })
    const extendedMeta = makeSimpleFixtureMetadata({
      workflows: [
        ...baseMeta.workflows,
        {
          id: 'gammaFlow',
          title: 'Gamma 工作流',
          categoryId: 'official-sync',
          source: 'custom',
          entryType: 'tool',
          target: 'gammaFlow',
          aliases: [],
          requiredCapabilities: ['file.parse-table'],
          metrics: [{ metricId: 'default', unit: 'gamma_item', measurementVersion: 1 }],
        },
      ],
      measurementCatalog: {
        ...baseMeta.measurementCatalog!,
        workflows: [
          ...baseMeta.measurementCatalog!.workflows,
          {
            workflowId: 'gammaFlow',
            displayName: 'Gamma 工作流',
            categoryId: 'official-sync',
            metrics: [{ metricId: 'default', unit: 'gamma_item', measurementVersion: 1 }],
          },
        ],
      },
      toolPageMap: {
        ...baseMeta.toolPageMap,
        gammaFlow: 'app/pages/GammaPage.vue',
      },
    })
    const extBundle = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: extendedMeta })
    const restoredBundle = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: baseMeta })

    const baseImpact = createOceanSelectors(baseBundle.graph, baseBundle.evidence).getImpact('capability:file.parse-table')
    const extImpact = createOceanSelectors(extBundle.graph, extBundle.evidence).getImpact('capability:file.parse-table')
    expect(baseImpact.workflows).toEqual(['workflow:alphaFlow', 'workflow:betaFlow'])
    expect(extImpact.workflows).toEqual(['workflow:alphaFlow', 'workflow:betaFlow', 'workflow:gammaFlow'])
    expect(restoredBundle.manifest.contentDigest).toBe(baseBundle.manifest.contentDigest)
  })

  it('A04: rejects duplicate canonical IDs, keeps normalized bridge matches as candidates, and flags ambiguous aliases', async () => {
    const repoRoot = makeTempDir('ocean-a04-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/app/services/full-page-bridge.ts': 'export function createWorkflowBridge(_id: string) { return { request: async () => null } }\n',
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script setup lang="ts">',
        "import { createWorkflowBridge } from '../services/full-page-bridge'",
        "const b = createWorkflowBridge('alpha-flow')",
        'void b',
        '</script>',
      ].join('\n'),
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nexport {}\n</script>\n',
    })

    // Duplicate canonical ID must fail validation / throw
    const dupMeta = makeSimpleFixtureMetadata()
    dupMeta.workflows.push({ ...dupMeta.workflows[0], title: 'Alpha Duplicate' })
    await expect(
      buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: dupMeta }),
    ).rejects.toThrow(/Duplicate workflow ID/i)

    // Same Chinese title and shared alias remain separate entities; ambiguous query returns candidates
    const ambMeta = makeSimpleFixtureMetadata()
    ambMeta.workflows[1].title = '共享名称'
    ambMeta.workflows[0].title = '共享名称'
    ambMeta.workflows[0].aliases = ['shared-key']
    ambMeta.workflows[1].aliases = ['shared-key']
    const bundle = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: ambMeta })
    expect(bundle.graph.nodes.filter(n => n.kind === 'workflow').map(n => n.id)).toEqual([
      'workflow:alphaFlow',
      'workflow:betaFlow',
    ])
    // Bridge ID 'alpha-flow' normalized to 'alphaFlow' must stay candidate, not confirmed
    expect(bundle.diagnostics.some(d => d.code === 'BRIDGE_ID_CANDIDATE_NORMALIZED')).toBe(true)

    const resolved = resolveWorkflowQueryId(bundle.graph, 'shared-key')
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) {
      expect(resolved.code).toBe('AMBIGUOUS_QUERY')
      expect(resolved.candidates).toContain('workflow:alphaFlow')
      expect(resolved.candidates).toContain('workflow:betaFlow')
    }
  })

  it('A07: handles Vue <script>+<script setup>, aliases, barrel narrowing, type-only exclusion, and local shadowing', async () => {
    const repoRoot = makeTempDir('ocean-a07-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/workflow/used-parser.ts': 'export function usedFn() { return 1 }\n',
      'patmail-extension/src/workflow/unused-parser.ts': 'export function unusedFn() { return 2 }\n',
      'patmail-extension/src/workflow/types-only.ts': 'export interface SecretShape { id: string }\n',
      'patmail-extension/src/workflow/barrel.ts': [
        "export { usedFn } from './used-parser'",
        "export { unusedFn } from './unused-parser'",
      ].join('\n'),
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script lang="ts">',
        'export const pageMarker = true',
        '</script>',
        '<script setup lang="ts">',
        "import type { SecretShape } from '@/workflow/types-only'",
        "import { usedFn as aliasedUsed } from '@/workflow/barrel'",
        'function shadow(aliasedUsed: () => number) {',
        '  return aliasedUsed()',
        '}',
        'function blockShadow() {',
        '  const aliasedUsed = () => 999',
        '  return aliasedUsed()',
        '}',
        'function realCaller(): SecretShape {',
        '  aliasedUsed()',
        "  return { id: 'x' }",
        '}',
        'void shadow',
        'void blockShadow',
        'void realCaller',
        '</script>',
      ].join('\n'),
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst b = 1\nvoid b\n</script>\n',
    })

    const bundle = await buildKnowledgeOceanSnapshot({
      repoRoot,
      extensionRoot: extRoot,
      fixtureMetadata: makeSimpleFixtureMetadata(),
    })
    const selectors = createOceanSelectors(bundle.graph, bundle.evidence)
    const typesImpact = selectors.getImpact('module:src/workflow/types-only.ts', { includeTypeOnly: false })
    expect(typesImpact.workflows).toEqual([])
    const typesImpactWithTypes = selectors.getImpact('module:src/workflow/types-only.ts', { includeTypeOnly: true })
    expect(typesImpactWithTypes.workflows).toContain('workflow:alphaFlow')

    // Barrel narrowing: used-parser is reached, unused-parser is NOT reached via alphaFlow
    const alphaEng = selectors.getWorkflowFocus('alphaFlow', { view: 'engineering', depth: 5 })
    expect(alphaEng.nodeIds.some(id => id.includes('used-parser.ts'))).toBe(true)
    expect(alphaEng.nodeIds.some(id => id.includes('unused-parser.ts'))).toBe(false)

    // Only the unshadowed call site at line 15 should produce a call edge, not param/block shadowed calls.
    const callEdges = bundle.graph.edges.filter(
      e => e.kind === 'calls' && e.from === 'module:src/app/pages/AlphaPage.vue' && e.to.includes('used-parser.ts'),
    )
    expect(callEdges.length).toBe(1)
    const ev = bundle.evidence.find(item => item.id === callEdges[0].evidenceIds[0])
    expect(ev?.lineStart).toBe(15)
  })

  it('A08: records unresolved diagnostics for non-literal dynamic import and dynamic URL without guessing edges', async () => {
    const repoRoot = makeTempDir('ocean-a08-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script setup lang="ts">',
        'async function loadDyn(name: string, url: string) {',
        '  const m = await import(name)',
        '  await fetch(url)',
        '  return m',
        '}',
        'void loadDyn',
        '</script>',
      ].join('\n'),
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst b = 1\nvoid b\n</script>\n',
    })

    const bundle = await buildKnowledgeOceanSnapshot({
      repoRoot,
      extensionRoot: extRoot,
      fixtureMetadata: makeSimpleFixtureMetadata(),
    })
    const dynDiag = bundle.diagnostics.find(d => d.code === 'UNRESOLVED_DYNAMIC_IMPORT')
    const urlDiag = bundle.diagnostics.find(d => d.code === 'UNRESOLVED_HTTP_TARGET')
    expect(dynDiag?.safeLocation).toContain('AlphaPage.vue:3')
    expect(urlDiag?.safeLocation).toContain('AlphaPage.vue:4')
    expect(bundle.graph.nodes.filter(n => n.kind === 'httpOperation')).toEqual([])
  })

  it('A09: terminates cleanly and deduplicates on 2-node cycle, diamond DAG, and aggregator hub', async () => {
    const repoRoot = makeTempDir('ocean-a09-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/workflow/cyc-a.ts': "import { cycB } from './cyc-b'\nexport function cycA() { return cycB() }\n",
      'patmail-extension/src/workflow/cyc-b.ts': "import { cycA } from './cyc-a'\nexport function cycB() { return cycA }\n",
      'patmail-extension/src/workflow/leaf.ts': 'export function leaf() { return 1 }\n',
      'patmail-extension/src/workflow/left.ts': "import { leaf } from './leaf'\nexport function left() { return leaf() }\n",
      'patmail-extension/src/workflow/right.ts': "import { leaf } from './leaf'\nexport function right() { return leaf() }\n",
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script setup lang="ts">',
        "import { cycA } from '../../workflow/cyc-a'",
        "import { left } from '../../workflow/left'",
        "import { right } from '../../workflow/right'",
        'void cycA',
        'void left',
        'void right',
        '</script>',
      ].join('\n'),
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst b = 1\nvoid b\n</script>\n',
    })

    const bundle = await buildKnowledgeOceanSnapshot({
      repoRoot,
      extensionRoot: extRoot,
      fixtureMetadata: makeSimpleFixtureMetadata(),
    })
    expect(bundle.diagnostics.some(d => d.code === 'RUNTIME_CYCLE_DETECTED')).toBe(true)
    const selectors = createOceanSelectors(bundle.graph, bundle.evidence)
    const impact = selectors.getImpact('module:src/workflow/leaf.ts', { limit: 20 })
    expect(impact.workflows).toEqual(['workflow:alphaFlow'])
    const paths = selectors.explainPath('workflow:alphaFlow', 'module:src/workflow/leaf.ts', { maxDepth: 6, maxPaths: 5 })
    expect(paths.paths.length).toBeGreaterThanOrEqual(2)
  })

  it('A10: separates HTTP operations by method, action, and system while keeping bridge RPC distinct', async () => {
    const repoRoot = makeTempDir('ocean-a10-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/app/services/full-page-bridge.ts': 'export function createWorkflowBridge(_id: string) { return { request: async (_m: unknown) => null } }\n',
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script setup lang="ts">',
        "import { createWorkflowBridge } from '../services/full-page-bridge'",
        'const b = createWorkflowBridge("alphaFlow")',
        'async function ops() {',
        "  await b.request({ type: 'ALPHA_READ' })",
        "  await fetch('https://api.example.test/items/123', { method: 'GET' })",
        "  await fetch('https://api.example.test/items/456', { method: 'GET' })",
        "  await fetch('https://api.example.test/items/123', { method: 'POST' })",
        "  await fetch('http://183.36.43.66:88/AjaxServers/Case.ashx?Call=GetList', { method: 'POST' })",
        "  await fetch('http://183.36.43.66:88/AjaxServers/Case.ashx?Call=SaveItem', { method: 'POST' })",
        "  await fetch('http://183.36.43.44:88/AjaxServers/Case.ashx?Call=GetList', { method: 'POST' })",
        '}',
        'void ops',
        '</script>',
      ].join('\n'),
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst b = 1\nvoid b\n</script>\n',
    })

    const bundle = await buildKnowledgeOceanSnapshot({
      repoRoot,
      extensionRoot: extRoot,
      fixtureMetadata: makeSimpleFixtureMetadata(),
    })
    const httpNodes = bundle.graph.nodes.filter(n => n.kind === 'httpOperation')
    // 1) GET /items/:id (2 callsites merged into 1 node with >=2 evidenceIds)
    // 2) POST /items/:id
    // 3) easy-large POST /AjaxServers/Case.ashx Call=GetList
    // 4) easy-large POST /AjaxServers/Case.ashx Call=SaveItem
    // 5) easy-sme POST /AjaxServers/Case.ashx Call=GetList
    expect(httpNodes.length).toBe(5)
    const mergedGet = httpNodes.find(n => n.label.includes('GET') && n.label.includes('/items/:id'))
    expect(mergedGet).toBeDefined()
    expect(mergedGet!.evidenceIds.length).toBeGreaterThanOrEqual(2)
    // Raw internal IP address must NOT leak into node labels or evidence.
    expect(JSON.stringify(bundle.graph)).not.toContain('183.36.43.66')
  })

  it('A11: diff distinguishes display-only, location-only, and semantic changes', async () => {
    const repoRoot = makeTempDir('ocean-a11-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/workflow/p.ts': 'export function helper() { return 1 }\n',
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script setup lang="ts">',
        "import { helper } from '../../workflow/p'",
        'helper()',
        '</script>',
      ].join('\n'),
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst b = 1\nvoid b\n</script>\n',
    })
    const meta1 = makeSimpleFixtureMetadata()
    const snap1 = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: meta1 })

    // Move line numbers and change Chinese display label only
    writeFiles(repoRoot, {
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script setup lang="ts">',
        '',
        '',
        "import { helper } from '../../workflow/p'",
        'helper()',
        '</script>',
      ].join('\n'),
    })
    const meta2 = makeSimpleFixtureMetadata()
    meta2.workflows[0].title = 'Alpha 改名工作流'
    const snap2 = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: meta2 })

    const diffDisplayLoc = diffKnowledgeOceanSnapshots(snap1, snap2)
    expect(diffDisplayLoc.semanticChanges.addedEdges).toEqual([])
    expect(diffDisplayLoc.semanticChanges.removedEdges).toEqual([])
    expect(diffDisplayLoc.semanticChanges.addedNodes).toEqual([])
    expect(diffDisplayLoc.semanticChanges.removedNodes).toEqual([])
    expect(diffDisplayLoc.displayChanges.length).toBeGreaterThanOrEqual(1)
    expect(diffDisplayLoc.locationChanges.length).toBeGreaterThanOrEqual(1)

    // Now add a real dependency edge -> semantic change detected
    writeFiles(repoRoot, {
      'patmail-extension/src/workflow/extra.ts': 'export function extra() { return 2 }\n',
      'patmail-extension/src/app/pages/AlphaPage.vue': [
        '<script setup lang="ts">',
        "import { helper } from '../../workflow/p'",
        "import { extra } from '../../workflow/extra'",
        'helper()',
        'extra()',
        '</script>',
      ].join('\n'),
    })
    const snap3 = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: meta2 })
    const diffSemantic = diffKnowledgeOceanSnapshots(snap2, snap3)
    expect(diffSemantic.semanticChanges.addedNodes.some(n => n.includes('extra.ts'))).toBe(true)
    expect(diffSemantic.semanticChanges.addedEdges.length).toBeGreaterThan(0)
  })

  it('A12: validator catches unknown major schemaVersion, dangling edges, self-loops, duplicate IDs, and bad digest', async () => {
    const repoRoot = makeTempDir('ocean-a12-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/app/pages/AlphaPage.vue': '<script setup lang="ts">\nconst a = 1\nvoid a\n</script>\n',
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst b = 1\nvoid b\n</script>\n',
    })
    const valid = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: makeSimpleFixtureMetadata() })
    expect(validateKnowledgeOceanSnapshot(valid).ok).toBe(true)

    const badSchema = structuredClone(valid)
    badSchema.manifest.schemaVersion = 99
    expect(validateKnowledgeOceanSnapshot(badSchema).errors.some(e => e.code === 'SCHEMA_VERSION_UNSUPPORTED')).toBe(true)

    const dangling = structuredClone(valid)
    dangling.graph.edges.push({
      id: 'edge:dangling',
      from: 'workflow:alphaFlow',
      to: 'module:src/does-not-exist.ts',
      kind: 'imports',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: ['ev:missing'],
    })
    const dRes = validateKnowledgeOceanSnapshot(dangling)
    expect(dRes.errors.some(e => e.code === 'DANGLING_EDGE_TARGET')).toBe(true)
    expect(dRes.errors.some(e => e.code === 'DANGLING_EVIDENCE_REF')).toBe(true)

    const selfLoop = structuredClone(valid)
    selfLoop.graph.edges.push({
      id: 'edge:self',
      from: 'workflow:alphaFlow',
      to: 'workflow:alphaFlow',
      kind: 'imports',
      basis: 'static-ast',
      resolution: 'confirmed',
      evidenceIds: [valid.evidence[0].id],
    })
    expect(validateKnowledgeOceanSnapshot(selfLoop).errors.some(e => e.code === 'SELF_LOOP_EDGE')).toBe(true)

    const dupNode = structuredClone(valid)
    dupNode.graph.nodes.push({ ...dupNode.graph.nodes[0] })
    expect(validateKnowledgeOceanSnapshot(dupNode).errors.some(e => e.code === 'DUPLICATE_NODE_ID')).toBe(true)

    const badDigest = structuredClone(valid)
    badDigest.manifest.contentDigest = '0'.repeat(64)
    expect(validateKnowledgeOceanSnapshot(badDigest).errors.some(e => e.code === 'DIGEST_MISMATCH')).toBe(true)

    const forbiddenAttr = structuredClone(valid)
    ;(forbiddenAttr.graph.nodes[0] as unknown as Record<string, unknown>).attributes = { raw: 'x' }
    expect(validateKnowledgeOceanSnapshot(forbiddenAttr).errors.some(e => e.code === 'FORBIDDEN_RAW_ATTRIBUTE')).toBe(true)

    const badEvPath = structuredClone(valid)
    badEvPath.evidence[0].repoRelativePath = '../escape.ts'
    expect(validateKnowledgeOceanSnapshot(badEvPath).errors.some(e => e.code === 'INVALID_EVIDENCE_PATH')).toBe(true)

    // Verify repo contract examples
    const examplesDir = resolve(import.meta.dirname, '../../../../docs/knowledge-ocean/contracts/examples')
    const validExampleGraph = JSON.parse(readFileSync(join(examplesDir, 'valid-minimal.json'), 'utf8')) as OceanGraph
    const invalidExampleGraph = JSON.parse(readFileSync(join(examplesDir, 'invalid-dangling-edge.json'), 'utf8')) as OceanGraph
    const validExampleCheck = validateKnowledgeOceanSnapshot({
      ...structuredClone(valid),
      graph: validExampleGraph,
      evidence: [
        {
          id: 'ev:0123456789ab',
          sourceKind: 'workflow-registry',
          repoRelativePath: 'patmail-extension/src/workflow/registry/registry.ts',
          symbol: 'alphaFlow',
          lineStart: 1,
          lineEnd: 1,
          extractor: 'example',
        },
      ],
    })
    expect(validExampleCheck.errors.filter(e => e.code !== 'DIGEST_MISMATCH' && e.code !== 'MANIFEST_COUNTS_MISMATCH')).toEqual([])

    const invalidExampleCheck = validateKnowledgeOceanSnapshot({
      ...structuredClone(valid),
      graph: invalidExampleGraph,
      evidence: [
        {
          id: 'ev:0123456789ab',
          sourceKind: 'workflow-registry',
          repoRelativePath: 'patmail-extension/src/workflow/registry/registry.ts',
          symbol: 'alphaFlow',
          lineStart: 1,
          lineEnd: 1,
          extractor: 'example',
        },
      ],
    })
    expect(invalidExampleCheck.errors.some(e => e.code === 'DANGLING_EDGE_TARGET')).toBe(true)
    expect(invalidExampleCheck.errors.some(e => e.code === 'DANGLING_EVIDENCE_REF')).toBe(true)
  })

  it('A15: focus state supports hold, release, lock without mutating source graph', async () => {
    const repoRoot = makeTempDir('ocean-a15-')
    const extRoot = join(repoRoot, 'patmail-extension')
    writeFiles(repoRoot, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/app/pages/AlphaPage.vue': '<script setup lang="ts">\nconst a = 1\nvoid a\n</script>\n',
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst b = 1\nvoid b\n</script>\n',
    })
    const bundle = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot, fixtureMetadata: makeSimpleFixtureMetadata() })
    const beforeDigest = JSON.stringify(bundle.graph)
    const selectors = createOceanSelectors(bundle.graph, bundle.evidence)
    const focus = createFocusState(selectors)

    const held = focus.holdWorkflow('alphaFlow', { view: 'business', depth: 3 })
    expect(held.nodeIds).toContain('workflow:alphaFlow')
    expect(held.collapsedCount).toBeGreaterThanOrEqual(0)
    for (const [nid, chain] of Object.entries(held.collapsedEdgePaths)) {
      expect(nid).not.toBe('workflow:alphaFlow')
      expect(chain.length).toBeGreaterThan(0)
      expect(chain.every(eid => eid.startsWith('edge:'))).toBe(true)
    }
    expect(focus.getState().held?.nodeIds).toContain('workflow:alphaFlow')
    expect(focus.getState().locked).toBeNull()

    focus.lockAsset('capability:file.parse-table')
    focus.releaseWorkflow()
    expect(focus.getState().held).toBeNull()
    expect(focus.getState().locked?.id).toBe('capability:file.parse-table')
    expect(JSON.stringify(bundle.graph)).toBe(beforeDigest)
  })

  it('A16: blocks symlink/path traversal, neutralizes CSV formulas & markdown injection, and rejects sensitive sentinels', async () => {
    const root = makeTempDir('ocean-a16-root-')
    const outside = makeTempDir('ocean-a16-outside-')
    writeFiles(outside, { 'secret.txt': 'TOP_SECRET_SENTINEL_9911' })
    expect(() => assertWithinRoot(root, join(outside, 'secret.txt'))).toThrow(/traversal|outside/i)
    expect(() => assertWithinRoot(root, join(root, '..', 'escape.txt'))).toThrow(/traversal|outside/i)

    const linkPath = join(root, 'escape-link')
    let linkCreated = false
    try {
      symlinkSync(outside, linkPath, 'junction')
      linkCreated = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
    }
    if (linkCreated) {
      expect(() => assertWithinRoot(root, join(linkPath, 'secret.txt'))).toThrow(/traversal|outside/i)
    }

    expect(escapeCsvCell('=CMD|"/C calc"!A0')).toBe('"\'=CMD|""/C calc""!A0"')
    expect(escapeCsvCell('+1+1')).toBe("'+1+1")
    expect(escapeMarkdownCell('a|b\nc')).toBe('a\\|b c')

    const sentinel = 'SENTINEL_PRIVATE_KEY_XYZ_42'
    const hits = scanTextForSensitivePatterns(`ok ${sentinel}`, [sentinel])
    expect(hits.length).toBeGreaterThan(0)

    const extRoot = join(root, 'patmail-extension')
    writeFiles(root, {
      'patmail-extension/package.json': JSON.stringify({ name: 'fx', version: '1.0.0' }),
      'patmail-extension/tsconfig.json': baseTsConfig(),
      'patmail-extension/src/app/pages/AlphaPage.vue': `<script setup lang="ts">\nconst secret = '${sentinel}'\nvoid secret\n</script>\n`,
      'patmail-extension/src/app/pages/BetaPage.vue': '<script setup lang="ts">\nconst b = 1\nvoid b\n</script>\n',
    })
    const bundle = await buildKnowledgeOceanSnapshot({ repoRoot: root, extensionRoot: extRoot, fixtureMetadata: makeSimpleFixtureMetadata() })
    const csv = renderInventoryCsv(bundle)
    const md = renderMarkdownReport(bundle)
    const combined = JSON.stringify(bundle) + csv + md
    expect(combined).not.toContain(sentinel)
  })
})
