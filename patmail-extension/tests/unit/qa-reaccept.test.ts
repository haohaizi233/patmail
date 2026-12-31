import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createOceanBundleLoader, type OceanGenerationPointer, type OceanViewMode } from '../../src/knowledge-ocean/ocean-bundle-loader'
import type { OceanLayoutBundle } from '../../src/knowledge-ocean/ocean-domain-view.mjs'
import { buildProjection } from '../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs'
import { computeLayout } from '../../scripts/architecture/knowledge-ocean/layout/ocean-layout-core.mjs'
import { publishValidatedLayoutBundle, readLayoutBundle } from '../../scripts/architecture/knowledge-ocean/layout/ocean-layout-io.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const distOceanRoot = resolve(extRoot, 'dist/assets/knowledge-ocean')

function makeDynamicBundle(view: OceanViewMode, seed = 'qa-seed'): {
  bundle: OceanLayoutBundle
  pointer: OceanGenerationPointer
} {
  const ev = {
    id: 'ev:qa142r-01',
    sourceKind: 'synthetic-qa',
    repoRelativePath: 'patmail-extension/src/qa.ts',
    symbol: 'qaEntry',
    lineStart: 1,
    lineEnd: 3,
    extractor: 'qa-reaccept',
  }
  const snap = {
    manifest: { contentDigest: (view === 'business' ? 'a' : 'b').repeat(64), sourceCommit: `qa-${view}-${seed}` },
    graph: {
      nodes: [
        {
          id: 'workflow:publicationIntake',
          kind: 'workflow',
          label: '收文公布',
          provenance: 'synthetic',
          workflowId: 'publicationIntake',
          categoryId: 'official-sync',
          evidenceIds: [ev.id],
        },
        {
          id: 'external:pdfjs-dist/legacy/build/pdf.mjs',
          kind: 'externalPackage',
          label: 'pdfjs-dist',
          provenance: 'synthetic',
          evidenceIds: [ev.id],
        },
      ],
      edges: [
        {
          id: 'e-qa-1',
          from: 'workflow:publicationIntake',
          to: 'external:pdfjs-dist/legacy/build/pdf.mjs',
          kind: 'imports',
          basis: 'synthetic',
          resolution: 'confirmed',
          evidenceIds: [ev.id],
        },
      ],
    },
    evidence: [ev],
    diagnostics: [],
  }
  const proj = buildProjection(snap as Parameters<typeof buildProjection>[0], {
    view,
    depth: 4,
    visitLimit: 100,
    maxAlternatives: 2,
  })
  const bundle = computeLayout(proj, { view, seed, mode: 'canonical' }) as unknown as OceanLayoutBundle
  const contentId = bundle.manifest.contentId ?? `v2-${bundle.manifest.layoutDigest.slice(0, 24)}`
  const pointer: OceanGenerationPointer = {
    schemaVersion: 2,
    contentId,
    layoutDigest: bundle.manifest.layoutDigest,
    projectionDigest: bundle.manifest.projectionDigest,
    geometryDigest: bundle.manifest.geometryDigest,
    view,
    generationDir: `gens/${contentId}`,
  }
  return { bundle, pointer }
}

function registerBundleFiles(files: Map<string, string>, view: OceanViewMode, bundle: OceanLayoutBundle, pointer: OceanGenerationPointer): void {
  const base = `./assets/knowledge-ocean/${view}`
  files.set(`${base}/current.json`, JSON.stringify(pointer))
  files.set(`${base}/${pointer.generationDir}/layout-manifest.json`, JSON.stringify(bundle.manifest))
  files.set(`${base}/${pointer.generationDir}/projection.json`, JSON.stringify(bundle.projection))
  files.set(`${base}/${pointer.generationDir}/layout.json`, JSON.stringify(bundle.layout))
}

function makeMockFetch(files: Map<string, string>): typeof fetch {
  return vi.fn((url: string | URL | Request) => {
    const key = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
    const body = files.get(key)
    if (body === undefined) {
      return Promise.resolve(new Response('not found', { status: 404 }))
    }
    return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }))
  }) as unknown as typeof fetch
}

describe('generation coherence', () => {
  it('O1: valid v2 bundle validates on first read and hits cache on second read (browser + Node)', async () => {
    const { bundle, pointer } = makeDynamicBundle('business', 'o1')
    const files = new Map<string, string>()
    registerBundleFiles(files, 'business', bundle, pointer)

    const loader = createOceanBundleLoader({
      fetchImpl: makeMockFetch(files),
      baseUrlResolver: v => `./assets/knowledge-ocean/${v}`,
    })

    const r1 = await loader.loadView('business')
    expect(r1.ok).toBe(true)
    if (r1.ok) {
      expect(r1.fromCache).toBe(false)
      expect(r1.pointer.layoutDigest).toBe(pointer.layoutDigest)
    }

    const r2 = await loader.loadView('business')
    expect(r2.ok).toBe(true)
    if (r2.ok) {
      expect(r2.fromCache).toBe(true)
      expect(r2.bundle.manifest.contentId).toBe(pointer.contentId)
    }

    const tmp = mkdtempSync(join(tmpdir(), 'qa-o1-'))
    try {
      const pub = publishValidatedLayoutBundle(bundle as unknown as Parameters<typeof publishValidatedLayoutBundle>[0], tmp)
      expect(pub.ok).toBe(true)
      const readBack = readLayoutBundle(tmp, { expectedView: 'business' })
      expect(readBack.manifest.layoutDigest).toBe(pointer.layoutDigest)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('O2: keeps contentId but mutates layoutDigest/projectionDigest/geometryDigest -> fails and never returns cache hit', async () => {
    const { bundle, pointer } = makeDynamicBundle('business', 'o2')
    const files = new Map<string, string>()
    registerBundleFiles(files, 'business', bundle, pointer)

    const loader = createOceanBundleLoader({
      fetchImpl: makeMockFetch(files),
      baseUrlResolver: v => `./assets/knowledge-ocean/${v}`,
    })

    const first = await loader.loadView('business')
    expect(first.ok).toBe(true)

    const tmp = mkdtempSync(join(tmpdir(), 'qa-o2-'))
    try {
      expect(publishValidatedLayoutBundle(bundle as unknown as Parameters<typeof publishValidatedLayoutBundle>[0], tmp).ok).toBe(true)
      const ptrPath = join(tmp, 'current.json')

      for (const field of ['layoutDigest', 'projectionDigest', 'geometryDigest'] as const) {
        const tampered: OceanGenerationPointer = { ...pointer, [field]: '0'.repeat(64) }
        files.set('./assets/knowledge-ocean/business/current.json', JSON.stringify(tampered))
        const res = await loader.loadView('business')
        expect(res.ok, `browser loader must reject mutated ${field}`).toBe(false)
        if (!res.ok) {
          expect(res.rolledBack).toBe(true)
          expect(res.fallbackBundle?.manifest.layoutDigest).toBe(bundle.manifest.layoutDigest)
        }

        writeFileSync(ptrPath, JSON.stringify(tampered), 'utf8')
        expect(() => readLayoutBundle(tmp, { expectedView: 'business' })).toThrow(/POINTER_DIGEST_MISMATCH/)
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('O3: first read missing projectionDigest/geometryDigest/layoutDigest is rejected', async () => {
    const { bundle, pointer } = makeDynamicBundle('business', 'o3')
    const tmp = mkdtempSync(join(tmpdir(), 'qa-o3-'))
    try {
      expect(publishValidatedLayoutBundle(bundle as unknown as Parameters<typeof publishValidatedLayoutBundle>[0], tmp).ok).toBe(true)
      const ptrPath = join(tmp, 'current.json')

      for (const field of ['projectionDigest', 'geometryDigest', 'layoutDigest'] as const) {
        const files = new Map<string, string>()
        const broken: Record<string, unknown> = { ...pointer }
        delete broken[field]
        files.set('./assets/knowledge-ocean/business/current.json', JSON.stringify(broken))

        const freshLoader = createOceanBundleLoader({
          fetchImpl: makeMockFetch(files),
          baseUrlResolver: v => `./assets/knowledge-ocean/${v}`,
        })
        const res = await freshLoader.loadView('business')
        expect(res.ok, `browser must reject missing ${field}`).toBe(false)
        if (!res.ok) {
          expect(res.errorCode).toBe('INVALID_GENERATION_POINTER')
          expect(res.fallbackBundle).toBeNull()
        }

        writeFileSync(ptrPath, JSON.stringify(broken), 'utf8')
        expect(() => readLayoutBundle(tmp, { expectedView: 'business' })).toThrow(/INVALID_GENERATION_POINTER/)
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('O4: engineering request/pointer pointing to business manifest is rejected with zero business fallback', async () => {
    const { bundle: bizBundle, pointer: bizPtr } = makeDynamicBundle('business', 'o4')
    const fakeEngPtr: OceanGenerationPointer = { ...bizPtr, view: 'engineering' }
    const files = new Map<string, string>()
    registerBundleFiles(files, 'engineering', bizBundle, fakeEngPtr)

    const loader = createOceanBundleLoader({
      fetchImpl: makeMockFetch(files),
      baseUrlResolver: v => `./assets/knowledge-ocean/${v}`,
    })
    const res = await loader.loadView('engineering')
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errorCode).toBe('VIEW_MISMATCH')
      expect(res.fallbackBundle).toBeNull()
      expect(res.rolledBack).toBe(false)
    }

    const tmp = mkdtempSync(join(tmpdir(), 'qa-o4-'))
    try {
      expect(publishValidatedLayoutBundle(bizBundle as unknown as Parameters<typeof publishValidatedLayoutBundle>[0], tmp).ok).toBe(true)
      writeFileSync(join(tmp, 'current.json'), JSON.stringify(fakeEngPtr), 'utf8')
      expect(() => readLayoutBundle(tmp, { expectedView: 'engineering' })).toThrow(/VIEW_MISMATCH/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('O5: controllable promise race — A sent before B, B resolves first, A resolves late, then corrupt bundle -> lastValid stays B', async () => {
    const { bundle: bundleA, pointer: ptrA } = makeDynamicBundle('business', 'o5-a')
    const { bundle: bundleB, pointer: ptrB } = makeDynamicBundle('business', 'o5-b')

    let resolvePtrA!: (r: Response) => void
    let resolvePtrB!: (r: Response) => void
    let resolvePtrBad!: (r: Response) => void
    let ptrCalls = 0

    const raceFetch = vi.fn((url: string | URL | Request) => {
      const key = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
      if (key.endsWith('/business/current.json')) {
        ptrCalls += 1
        if (ptrCalls === 1) return new Promise<Response>(r => { resolvePtrA = r })
        if (ptrCalls === 2) return new Promise<Response>(r => { resolvePtrB = r })
        return new Promise<Response>(r => { resolvePtrBad = r })
      }
      if (key.includes(ptrA.generationDir)) {
        if (key.endsWith('layout-manifest.json')) return Promise.resolve(new Response(JSON.stringify(bundleA.manifest)))
        if (key.endsWith('projection.json')) return Promise.resolve(new Response(JSON.stringify(bundleA.projection)))
        if (key.endsWith('layout.json')) return Promise.resolve(new Response(JSON.stringify(bundleA.layout)))
      }
      if (key.includes(ptrB.generationDir)) {
        if (key.endsWith('layout-manifest.json')) return Promise.resolve(new Response(JSON.stringify(bundleB.manifest)))
        if (key.endsWith('projection.json')) return Promise.resolve(new Response(JSON.stringify(bundleB.projection)))
        if (key.endsWith('layout.json')) return Promise.resolve(new Response(JSON.stringify(bundleB.layout)))
      }
      return Promise.resolve(new Response('not found', { status: 404 }))
    }) as unknown as typeof fetch

    const loader = createOceanBundleLoader({
      fetchImpl: raceFetch,
      baseUrlResolver: v => `./assets/knowledge-ocean/${v}`,
    })

    const pA = loader.loadView('business')
    const pB = loader.loadView('business')

    resolvePtrB(new Response(JSON.stringify(ptrB)))
    const resB = await pB
    expect(resB.ok).toBe(true)
    expect(loader.getLastValid('business')?.manifest.contentId).toBe(ptrB.contentId)

    resolvePtrA(new Response(JSON.stringify(ptrA)))
    const resA = await pA
    expect(resA.ok).toBe(false)
    if (!resA.ok) {
      expect(resA.errorCode).toBe('STALE_REQUEST')
      expect(resA.rolledBack).toBe(false)
      expect(resA.fallbackBundle).toBeNull()
    }
    expect(loader.getLastValid('business')?.manifest.contentId).toBe(ptrB.contentId)

    // Subsequent corrupt pointer rolls back ONLY to B (never A)
    const pBad = loader.loadView('business')
    resolvePtrBad(new Response('{bad-json'))
    const resBad = await pBad
    expect(resBad.ok).toBe(false)
    if (!resBad.ok) {
      expect(resBad.rolledBack).toBe(true)
      expect(resBad.fallbackBundle?.manifest.contentId).toBe(ptrB.contentId)
    }
  })

  it('O6: clearCache() and AbortController invalidate late in-flight responses with zero cache contamination', async () => {
    const { bundle, pointer } = makeDynamicBundle('business', 'o6')
    let resolveDelayed!: (r: Response) => void
    const delayedFetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const key = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
      if (key.endsWith('/business/current.json')) {
        return new Promise<Response>((resolve, reject) => {
          resolveDelayed = resolve
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
      }
      if (key.endsWith('layout-manifest.json')) return Promise.resolve(new Response(JSON.stringify(bundle.manifest)))
      if (key.endsWith('projection.json')) return Promise.resolve(new Response(JSON.stringify(bundle.projection)))
      if (key.endsWith('layout.json')) return Promise.resolve(new Response(JSON.stringify(bundle.layout)))
      return Promise.resolve(new Response('not found', { status: 404 }))
    }) as unknown as typeof fetch

    const loader = createOceanBundleLoader({
      fetchImpl: delayedFetch,
      baseUrlResolver: v => `./assets/knowledge-ocean/${v}`,
    })

    // 1. Late response resolving after clearCache() must be dropped as STALE_REQUEST
    const inFlight = loader.loadView('business')
    loader.clearCache('business')
    resolveDelayed(new Response(JSON.stringify(pointer)))
    const res = await inFlight
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errorCode).toBe('STALE_REQUEST')
      expect(res.rolledBack).toBe(false)
    }
    expect(loader.getLastValid('business')).toBeNull()

    // 2. Aborted request returns ABORTED with no false rollback
    const ac = new AbortController()
    const aborted = loader.loadView('business', { signal: ac.signal })
    ac.abort()
    const abortedRes = await aborted
    expect(abortedRes.ok).toBe(false)
    if (!abortedRes.ok) {
      expect(abortedRes.errorCode).toBe('ABORTED')
      expect(abortedRes.rolledBack).toBe(false)
    }
  })

  it('O1-O4 (built dist integration): verifies real dist/assets/knowledge-ocean bundles when built', async () => {
    const bizCurrent = join(distOceanRoot, 'business', 'current.json')
    const engCurrent = join(distOceanRoot, 'engineering', 'current.json')
    if (!existsSync(bizCurrent) || !existsSync(engCurrent)) {
      return
    }

    const bizPtr = JSON.parse(readFileSync(bizCurrent, 'utf8')) as OceanGenerationPointer
    const bizGenDir = join(distOceanRoot, 'business', bizPtr.generationDir)
    const files = new Map<string, string>([
      ['./assets/knowledge-ocean/business/current.json', JSON.stringify(bizPtr)],
      [`./assets/knowledge-ocean/business/${bizPtr.generationDir}/layout-manifest.json`, readFileSync(join(bizGenDir, 'layout-manifest.json'), 'utf8')],
      [`./assets/knowledge-ocean/business/${bizPtr.generationDir}/projection.json`, readFileSync(join(bizGenDir, 'projection.json'), 'utf8')],
      [`./assets/knowledge-ocean/business/${bizPtr.generationDir}/layout.json`, readFileSync(join(bizGenDir, 'layout.json'), 'utf8')],
    ])

    const loader = createOceanBundleLoader({
      fetchImpl: makeMockFetch(files),
      baseUrlResolver: v => `./assets/knowledge-ocean/${v}`,
    })

    // O1 against real dist
    const r1 = await loader.loadView('business')
    expect(r1.ok).toBe(true)
    if (r1.ok) expect(r1.fromCache).toBe(false)
    const r2 = await loader.loadView('business')
    expect(r2.ok).toBe(true)
    if (r2.ok) expect(r2.fromCache).toBe(true)

    // O2 against real dist
    files.set('./assets/knowledge-ocean/business/current.json', JSON.stringify({ ...bizPtr, layoutDigest: 'f'.repeat(64) }))
    const rO2 = await loader.loadView('business')
    expect(rO2.ok).toBe(false)

    // O4 against real dist copy
    const tmp = mkdtempSync(join(tmpdir(), 'qa-dist-o4-'))
    try {
      cpSync(join(distOceanRoot, 'business'), tmp, { recursive: true })
      expect(readLayoutBundle(tmp, { expectedView: 'business' }).manifest.view).toBe('business')
      writeFileSync(join(tmp, 'current.json'), JSON.stringify({ ...bizPtr, view: 'engineering' }), 'utf8')
      expect(() => readLayoutBundle(tmp, { expectedView: 'engineering' })).toThrow(/VIEW_MISMATCH/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
