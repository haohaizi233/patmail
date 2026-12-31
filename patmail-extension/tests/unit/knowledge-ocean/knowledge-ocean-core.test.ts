import { describe, expect, it, vi } from 'vitest'
import {
  buildCategoryPalette,
  createOceanDomainView,
  deriveHighlight,
  searchOceanNodes,
  type OceanLayoutBundle,
} from '../../../src/knowledge-ocean/ocean-domain-view.mjs'
import { createOceanInteractionController } from '../../../src/knowledge-ocean/ocean-interaction-controller.mjs'
import { createOceanBundleLoader } from '../../../src/knowledge-ocean/ocean-bundle-loader'
import { placeScreenLabels } from '../../../src/app/components/knowledge-ocean/rendering/label-placer'
import { buildProjection } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs'
import { computeLayout } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-core.mjs'

function makeSampleBundle(): OceanLayoutBundle {
  const ev = {
    id: 'ev:unit0001',
    sourceKind: 'synthetic-unit',
    repoRelativePath: 'patmail-extension/src/unit.ts',
    symbol: 'unitFn',
    lineStart: 12,
    lineEnd: 15,
    extractor: 'unit-test',
  }
  const snap = {
    manifest: { contentDigest: 'd'.repeat(64), sourceCommit: 'unit-commit' },
    graph: {
      nodes: [
        { id: 'workflow:alpha', kind: 'workflow', label: 'Alpha', provenance: 'synthetic', workflowId: 'alpha', categoryId: 'cat-a', evidenceIds: [ev.id] },
        { id: 'workflow:beta', kind: 'workflow', label: 'Beta', provenance: 'synthetic', workflowId: 'beta', categoryId: 'cat-b', evidenceIds: [ev.id] },
        { id: 'parser:src/p.ts#parse', kind: 'parser', label: 'Parser', provenance: 'synthetic', evidenceIds: [ev.id] },
        { id: 'external:shared', kind: 'externalPackage', label: 'shared-pkg', provenance: 'synthetic', evidenceIds: [ev.id] },
        { id: 'metric:alpha:cnt@v1', kind: 'metric', label: 'AlphaCount', unit: 'case', provenance: 'synthetic', evidenceIds: [ev.id] },
      ],
      edges: [
        { id: 'e1', from: 'workflow:alpha', to: 'parser:src/p.ts#parse', kind: 'calls', basis: 'synthetic', resolution: 'conditional', evidenceIds: [ev.id] },
        { id: 'e2', from: 'workflow:beta', to: 'parser:src/p.ts#parse', kind: 'calls', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e3', from: 'parser:src/p.ts#parse', to: 'external:shared', kind: 'imports', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
        { id: 'e4', from: 'workflow:alpha', to: 'metric:alpha:cnt@v1', kind: 'measuredBy', basis: 'synthetic', resolution: 'confirmed', evidenceIds: [ev.id] },
      ],
    },
    evidence: [ev],
    diagnostics: [],
  }
  const proj = buildProjection(snap as Parameters<typeof buildProjection>[0], { view: 'business', depth: 5, visitLimit: 100, maxAlternatives: 1 })
  return computeLayout(proj, { view: 'business', seed: 'unit-seed', mode: 'canonical' }) as unknown as OceanLayoutBundle
}

describe('Phase 14.2 Browser-Safe Knowledge Ocean Core', () => {
  it('buildCategoryPalette assigns deterministic swatches for dynamic categories', () => {
    const p1 = buildCategoryPalette(['cat-z', 'cat-a', 'cat-m'])
    const p2 = buildCategoryPalette(['cat-m', 'cat-z', 'cat-a'])
    expect(p1).toEqual(p2)
    expect(p1['cat-a'].base).toMatch(/^#[0-9a-f]{6}$/i)
  })

  it('OceanDomainView resolves exact owner proof & separates rootPathGrade vs segmentGrade', () => {
    const bundle = makeSampleBundle()
    const view = createOceanDomainView(bundle)
    const sharedLink = bundle.projection.displayLinks.find(l => l.target === 'external:shared')!
    const alphaProof = view.getOwnerProof(sharedLink.id, 'workflow:alpha')
    const betaProof = view.getOwnerProof(sharedLink.id, 'workflow:beta')

    expect(alphaProof.status).toBe('verified')
    expect(alphaProof.entry?.segmentGrade).toBe('confirmed')
    expect(alphaProof.entry?.rootPathGrade).toBe('conditional')
    expect(alphaProof.entry?.grade).toBe('conditional')

    expect(betaProof.status).toBe('verified')
    expect(betaProof.entry?.rootPathGrade).toBe('confirmed')
    expect(betaProof.entry?.grade).toBe('confirmed')

    const nonOwner = view.getOwnerProof(sharedLink.id, 'workflow:missing')
    expect(nonOwner.status).toBe('not-owner')
    expect(nonOwner.proof).toBeNull()

    const hlAlpha = deriveHighlight(bundle.projection, { heldWorkflowId: 'workflow:alpha' })
    expect(hlAlpha.conditionalLinkIds).toContain(sharedLink.id)

    const hits = searchOceanNodes(view, 'alpha')
    expect(hits.some(n => n.id === 'workflow:alpha')).toBe(true)
  })

  it('InteractionController enforces held > locked > hovered > idle, layered Esc, and 500 switches with 0 layout solves', () => {
    const bundle = makeSampleBundle()
    const ctrl = createOceanInteractionController(bundle)

    ctrl.hover('workflow:alpha')
    expect(ctrl.getState().highlight.mode).toBe('hovered')

    ctrl.clickNode('external:shared')
    expect(ctrl.getState().lockedNodeId).toBe('external:shared')

    // Drag > threshold does not lock
    ctrl.clickNode('workflow:alpha', { dragDistancePx: 14 })
    expect(ctrl.getState().lockedNodeId).toBe('external:shared')

    // Hold preserves lock and restores on release
    ctrl.holdWorkflow('workflow:alpha')
    expect(ctrl.getState().highlight.mode).toBe('held')
    ctrl.releaseHold()
    expect(ctrl.getState().highlight.mode).toBe('locked')
    expect(ctrl.getState().lockedNodeId).toBe('external:shared')

    // Layered Esc: hold -> proof -> lock
    ctrl.holdWorkflow('workflow:beta')
    ctrl.openProof('link:test', 'workflow:beta')
    expect(ctrl.escape()).toBe('cleared-hold')
    expect(ctrl.escape()).toBe('cleared-proof')
    expect(ctrl.escape()).toBe('cleared-lock')
    expect(ctrl.escape()).toBe('noop')

    // Interrupt cleanup
    for (const reason of ['pointercancel', 'lostpointercapture', 'blur', 'hidden']) {
      ctrl.holdWorkflow('workflow:alpha')
      ctrl.cancelTransient(reason)
      expect(ctrl.getState().heldWorkflowId).toBeNull()
    }

    // 500 rapid switches -> 0 layout solves
    for (let i = 0; i < 500; i += 1) {
      ctrl.holdWorkflow(i % 2 === 0 ? 'workflow:alpha' : 'workflow:beta')
      ctrl.releaseHold()
    }
    expect(ctrl.getState().layoutSolveCount).toBe(0)
  })

  it('LabelPlacer guarantees 0 overlaps at 1366x768 & 1920x1080, prioritizes focus, and disambiguates duplicate names', () => {
    for (const [w, h] of [
      [1366, 768],
      [1920, 1080],
    ]) {
      const res = placeScreenLabels(
        [
          { nodeId: 'a', text: '同名节点', disambiguatedText: '同名节点 (a)', x: 300, y: 200, depth: 0.3, priority: 100, kind: 'parser' },
          { nodeId: 'b', text: '同名节点', disambiguatedText: '同名节点 (b)', x: 302, y: 202, depth: 0.4, priority: 100, kind: 'parser' },
          { nodeId: 'focus', text: '当前焦点', x: 301, y: 201, depth: 0.2, priority: 500, kind: 'workflow', isFocus: true },
        ],
        { width: w, height: h, padding: 12 },
      )
      expect(res.overlapCount).toBe(0)
      expect(res.visibleLabels[0].nodeId).toBe('focus')
      const dupLabels = res.visibleLabels.filter(l => l.nodeId === 'a' || l.nodeId === 'b')
      for (const l of dupLabels) {
        expect(l.text).toMatch(/\((a|b)\)/)
      }
    }
  })

  it('BundleLoader validates digests, caches generations, rejects external URLs, and rolls back safely on corruption', async () => {
    const bundle = makeSampleBundle()
    const pointer = {
      schemaVersion: 2,
      contentId: bundle.manifest.contentId!,
      layoutDigest: bundle.manifest.layoutDigest,
      projectionDigest: bundle.manifest.projectionDigest,
      geometryDigest: bundle.manifest.geometryDigest,
      view: 'business',
      generationDir: `gens/${bundle.manifest.contentId!}`,
    }

    const externalLoader = createOceanBundleLoader({
      baseUrlResolver: () => 'https://cdn.example.com/ocean',
    })
    const extRes = await externalLoader.loadView('business')
    expect(extRes.ok).toBe(false)
    if (!extRes.ok) expect(extRes.errorCode).toBe('EXTERNAL_URL_REJECTED')

    const files = new Map<string, string>([
      ['./assets/knowledge-ocean/business/current.json', JSON.stringify(pointer)],
      [`./assets/knowledge-ocean/business/${pointer.generationDir}/layout-manifest.json`, JSON.stringify(bundle.manifest)],
      [`./assets/knowledge-ocean/business/${pointer.generationDir}/projection.json`, JSON.stringify(bundle.projection)],
      [`./assets/knowledge-ocean/business/${pointer.generationDir}/layout.json`, JSON.stringify(bundle.layout)],
    ])
    const mockFetch = vi.fn((url: string | URL | Request) => {
      const key = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
      const body = files.get(key)
      if (!body) return Promise.resolve(new Response('not found', { status: 404 }))
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }))
    }) as unknown as typeof fetch

    const loader = createOceanBundleLoader({ fetchImpl: mockFetch, baseUrlResolver: v => `./assets/knowledge-ocean/${v}` })
    const first = await loader.loadView('business')
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.fromCache).toBe(false)

    const second = await loader.loadView('business')
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.fromCache).toBe(true)

    // Corrupt JSON on forced reload falls back to last valid generation without crashing
    files.set(`./assets/knowledge-ocean/business/${pointer.generationDir}/layout.json`, '{corrupt')
    const failed = await loader.loadView('business', { forceReload: true })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.errorCode).toBe('INVALID_JSON')
      expect(failed.fallbackBundle?.manifest.layoutDigest).toBe(bundle.manifest.layoutDigest)
    }

    // Legacy schemaVersion 1 rejected cleanly
    const legacy = structuredClone(bundle)
    legacy.manifest.schemaVersion = 1
    const legacyRes = await loader.validateRawBundle(legacy)
    expect(legacyRes.ok).toBe(false)
    if (!legacyRes.ok) expect(legacyRes.code).toBe('LEGACY_SCHEMA_VERSION_UNSUPPORTED')
  })

  it('BundleLoader rejects same-contentId digest drift on cache hit, missing pointer digests, view mismatch, and stale out-of-order responses', async () => {
    const bizBundle = makeSampleBundle()
    const engRaw = structuredClone(bizBundle)
    engRaw.manifest.view = 'engineering'
    engRaw.projection.config.view = 'engineering'
    // Use buildProjection/computeLayout for a valid engineering bundle
    const ev = {
      id: 'ev:unit0001',
      sourceKind: 'synthetic-unit',
      repoRelativePath: 'patmail-extension/src/unit.ts',
      symbol: 'unitFn',
      lineStart: 12,
      lineEnd: 15,
      extractor: 'unit-test',
    }
    const snap = {
      manifest: { contentDigest: 'e'.repeat(64), sourceCommit: 'unit-commit-eng' },
      graph: {
        nodes: [
          { id: 'workflow:alpha', kind: 'workflow', label: 'Alpha', provenance: 'synthetic', workflowId: 'alpha', categoryId: 'cat-a', evidenceIds: [ev.id] },
        ],
        edges: [],
      },
      evidence: [ev],
      diagnostics: [],
    }
    const engProj = buildProjection(snap as Parameters<typeof buildProjection>[0], { view: 'engineering', depth: 5, visitLimit: 100, maxAlternatives: 1 })
    const engBundle = computeLayout(engProj, { view: 'engineering', seed: 'unit-seed', mode: 'canonical' }) as unknown as OceanLayoutBundle

    const bizPtr = {
      schemaVersion: 2,
      contentId: bizBundle.manifest.contentId!,
      layoutDigest: bizBundle.manifest.layoutDigest,
      projectionDigest: bizBundle.manifest.projectionDigest,
      geometryDigest: bizBundle.manifest.geometryDigest,
      view: 'business',
      generationDir: `gens/${bizBundle.manifest.contentId!}`,
    }

    const files = new Map<string, string>([
      ['./assets/knowledge-ocean/business/current.json', JSON.stringify(bizPtr)],
      [`./assets/knowledge-ocean/business/${bizPtr.generationDir}/layout-manifest.json`, JSON.stringify(bizBundle.manifest)],
      [`./assets/knowledge-ocean/business/${bizPtr.generationDir}/projection.json`, JSON.stringify(bizBundle.projection)],
      [`./assets/knowledge-ocean/business/${bizPtr.generationDir}/layout.json`, JSON.stringify(bizBundle.layout)],
    ])
    const mockFetch = vi.fn((url: string | URL | Request) => {
      const key = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
      const body = files.get(key)
      if (!body) return Promise.resolve(new Response('not found', { status: 404 }))
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }))
    }) as unknown as typeof fetch

    const loader = createOceanBundleLoader({ fetchImpl: mockFetch, baseUrlResolver: v => `./assets/knowledge-ocean/${v}` })

    // 1. Load business successfully, then keep contentId and mutate pointer layoutDigest/projectionDigest/geometryDigest
    const okFirst = await loader.loadView('business')
    expect(okFirst.ok).toBe(true)

    for (const digestField of ['layoutDigest', 'projectionDigest', 'geometryDigest'] as const) {
      const mutatedPtr = { ...bizPtr, [digestField]: '0'.repeat(64) }
      files.set('./assets/knowledge-ocean/business/current.json', JSON.stringify(mutatedPtr))
      const res = await loader.loadView('business')
      expect(res.ok, `expected rejection when ${digestField} mutated with same contentId`).toBe(false)
      if (!res.ok) {
        expect(res.rolledBack).toBe(true)
        expect(res.fallbackBundle?.manifest.layoutDigest).toBe(bizBundle.manifest.layoutDigest)
      }
    }

    // 2. Remove projectionDigest / geometryDigest / layoutDigest on first load -> rejected
    for (const digestField of ['projectionDigest', 'geometryDigest', 'layoutDigest'] as const) {
      const freshLoader = createOceanBundleLoader({ fetchImpl: mockFetch, baseUrlResolver: v => `./assets/knowledge-ocean/${v}` })
      const incompletePtr: Record<string, unknown> = { ...bizPtr }
      delete incompletePtr[digestField]
      files.set('./assets/knowledge-ocean/business/current.json', JSON.stringify(incompletePtr))
      const res = await freshLoader.loadView('business')
      expect(res.ok, `expected rejection when ${digestField} missing`).toBe(false)
      if (!res.ok) {
        expect(res.errorCode).toBe('INVALID_GENERATION_POINTER')
      }
    }

    // 3. Request engineering, pointer claims engineering, actual files are business -> MUST reject (never fallback to business!)
    const fakeEngPtr = { ...bizPtr, view: 'engineering' }
    files.set('./assets/knowledge-ocean/engineering/current.json', JSON.stringify(fakeEngPtr))
    files.set(`./assets/knowledge-ocean/engineering/${fakeEngPtr.generationDir}/layout-manifest.json`, JSON.stringify(bizBundle.manifest))
    files.set(`./assets/knowledge-ocean/engineering/${fakeEngPtr.generationDir}/projection.json`, JSON.stringify(bizBundle.projection))
    files.set(`./assets/knowledge-ocean/engineering/${fakeEngPtr.generationDir}/layout.json`, JSON.stringify(bizBundle.layout))
    const mismatchRes = await loader.loadView('engineering')
    expect(mismatchRes.ok).toBe(false)
    if (!mismatchRes.ok) {
      expect(mismatchRes.errorCode).toBe('VIEW_MISMATCH')
      expect(mismatchRes.fallbackBundle).toBeNull()
    }

    // 4. Out-of-order controllable Promise: Request A starts first, B resolves first, A resolves late -> A must NOT overwrite B
    const engPtr = {
      schemaVersion: 2,
      contentId: engBundle.manifest.contentId!,
      layoutDigest: engBundle.manifest.layoutDigest,
      projectionDigest: engBundle.manifest.projectionDigest,
      geometryDigest: engBundle.manifest.geometryDigest,
      view: 'engineering',
      generationDir: `gens/${engBundle.manifest.contentId!}`,
    }
    let resolveA!: (r: Response) => void
    let resolveB!: (r: Response) => void
    let engCall = 0
    const deferredFetch = vi.fn((url: string | URL | Request) => {
      const key = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
      if (key.endsWith('/engineering/current.json')) {
        engCall += 1
        if (engCall === 1) {
          return new Promise<Response>(resolve => { resolveA = resolve })
        }
        return new Promise<Response>(resolve => { resolveB = resolve })
      }
      if (key.endsWith('layout-manifest.json')) return Promise.resolve(new Response(JSON.stringify(engBundle.manifest)))
      if (key.endsWith('projection.json')) return Promise.resolve(new Response(JSON.stringify(engBundle.projection)))
      if (key.endsWith('layout.json')) return Promise.resolve(new Response(JSON.stringify(engBundle.layout)))
      return Promise.resolve(new Response('not found', { status: 404 }))
    }) as unknown as typeof fetch

    const raceLoader = createOceanBundleLoader({ fetchImpl: deferredFetch, baseUrlResolver: v => `./assets/knowledge-ocean/${v}` })
    const promiseA = raceLoader.loadView('engineering')
    const promiseB = raceLoader.loadView('engineering')
    resolveB(new Response(JSON.stringify(engPtr)))
    const resB = await promiseB
    expect(resB.ok).toBe(true)
    resolveA(new Response(JSON.stringify(fakeEngPtr)))
    const resA = await promiseA
    expect(resA.ok).toBe(false)
    if (!resA.ok) {
      expect(resA.errorCode).toBe('STALE_REQUEST')
    }
    expect(raceLoader.getLastValid('engineering')?.manifest.layoutDigest).toBe(engBundle.manifest.layoutDigest)

    // 5. AbortController cancellation
    const ac = new AbortController()
    const abortLoader = createOceanBundleLoader({
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))
        })) as unknown as typeof fetch,
      baseUrlResolver: v => `./assets/knowledge-ocean/${v}`,
    })
    const abortedPromise = abortLoader.loadView('business', { signal: ac.signal })
    ac.abort()
    const abortedRes = await abortedPromise
    expect(abortedRes.ok).toBe(false)
    if (!abortedRes.ok) {
      expect(abortedRes.errorCode).toBe('ABORTED')
    }
  })
})
