import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildKnowledgeOceanSnapshot } from '../../../scripts/architecture/knowledge-ocean/ocean-graph-builder.mjs'
import { buildProjection } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs'
import { computeLayout } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-core.mjs'
import { publishValidatedLayoutBundle } from '../../../scripts/architecture/knowledge-ocean/layout/ocean-layout-io.mjs'
import type { OceanGraph, OceanEvidence } from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'

const extRoot = resolve(import.meta.dirname, '../../..')
const repoRoot = resolve(extRoot, '..')
const snapshotDir = resolve(repoRoot, 'artifacts/knowledge-ocean/phase14-1/input-a')

type RealSnapshot = {
  manifest: { contentDigest: string; sourceCommit: string }
  graph: OceanGraph
  evidence: OceanEvidence[]
  diagnostics: unknown[]
}

let cachedRealBundle: { snap: RealSnapshot; bundle: ReturnType<typeof computeLayout> } | null = null

async function loadRealBundle() {
  if (cachedRealBundle) return cachedRealBundle
  let snap: RealSnapshot
  if (existsSync(resolve(snapshotDir, 'manifest.json'))) {
    snap = {
      manifest: JSON.parse(readFileSync(resolve(snapshotDir, 'manifest.json'), 'utf8')) as {
        contentDigest: string
        sourceCommit: string
      },
      graph: JSON.parse(readFileSync(resolve(snapshotDir, 'graph.json'), 'utf8')) as OceanGraph,
      evidence: JSON.parse(readFileSync(resolve(snapshotDir, 'evidence.json'), 'utf8')) as OceanEvidence[],
      diagnostics: JSON.parse(readFileSync(resolve(snapshotDir, 'diagnostics.json'), 'utf8')) as unknown[],
    }
  } else {
    const built = await buildKnowledgeOceanSnapshot({ repoRoot, extensionRoot: extRoot })
    snap = {
      manifest: { contentDigest: built.manifest.contentDigest, sourceCommit: built.manifest.sourceCommit },
      graph: built.graph,
      evidence: built.evidence,
      diagnostics: built.diagnostics,
    }
  }
  const proj = buildProjection(snap, { view: 'business', depth: 5, visitLimit: 300, maxAlternatives: 4 })
  const bundle = computeLayout(proj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
  cachedRealBundle = { snap, bundle }
  return cachedRealBundle
}

async function importPreviewModules() {
  const load = async (rel: string): Promise<unknown> =>
    import(/* @vite-ignore */ pathToFileURL(resolve(extRoot, 'scripts/architecture/knowledge-ocean/layout/preview', rel)).href)
  const ctrlMod = (await load('ocean-preview-controller.mjs')) as typeof import('../../../scripts/architecture/knowledge-ocean/layout/preview/ocean-preview-controller.mjs')
  const appMod = (await load('ocean-preview-app.mjs')) as typeof import('../../../scripts/architecture/knowledge-ocean/layout/preview/ocean-preview-app.mjs')
  const serverMod = (await load('ocean-preview-server.mjs')) as typeof import('../../../scripts/architecture/knowledge-ocean/layout/preview/ocean-preview-server.mjs')
  return { ...ctrlMod, ...appMod, ...serverMod }
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) collectSourceFiles(abs, out)
    else if (/\.(?:ts|tsx|js|mjs|vue)$/.test(entry.name)) out.push(abs)
  }
  return out
}

describe('Phase 14.1 Milestone C — Offline Preview Interactions, Lifecycle & Isolation', () => {
  beforeAll(async () => {
    await loadRealBundle()
  }, 120_000)

  it('A12 & A13: enforces full state table, 500 switches with 0 layout solves, and generationId async guard', async () => {
    const { snap, bundle } = await loadRealBundle()
    const { createPreviewController } = await importPreviewModules()
    const origDigest = snap.manifest.contentDigest
    const origCoords = JSON.stringify(bundle.layout.placements)

    const ctrl = createPreviewController(bundle, { reducedMotion: false })

    // Idle hover does not hijack lock
    ctrl.hover('workflow:hague')
    expect(ctrl.getState().highlight.mode).toBe('hovered')
    ctrl.hover(null)
    expect(ctrl.getState().highlight.mode).toBe('idle')

    // Lock shared PDF.js asset -> hold Hague -> release restores PDF.js lock
    const pdfId = 'external:pdfjs-dist/legacy/build/pdf.mjs'
    ctrl.clickNode(pdfId)
    expect(ctrl.getState().lockedAssetId).toBe(pdfId)
    expect(ctrl.getState().highlight.reverseWorkflowIds).toEqual([
      'workflow:lawArticleRemarks',
      'workflow:publicationIntake',
      'workflow:qihu360Workspace',
    ])

    ctrl.holdWorkflow('workflow:hague')
    expect(ctrl.getState().highlight.mode).toBe('held')
    expect(ctrl.getState().highlight.focusId).toBe('workflow:hague')
    // Leave canvas and release still clears temporary hold and restores lock
    ctrl.releaseHold()
    expect(ctrl.getState().highlight.mode).toBe('locked')
    expect(ctrl.getState().lockedAssetId).toBe(pdfId)

    // Drag threshold prevents accidental lock on click
    ctrl.clickNode('workflow:agentQuota', { dragDistancePx: 14 })
    expect(ctrl.getState().lockedAssetId).toBe(pdfId)

    // Two-stage Escape: clears temporary hold first, then lock
    ctrl.holdWorkflow('workflow:agentQuota')
    ctrl.escape()
    expect(ctrl.getState().heldWorkflowId).toBeNull()
    expect(ctrl.getState().lockedAssetId).toBe(pdfId)
    ctrl.escape()
    expect(ctrl.getState().lockedAssetId).toBeNull()

    // Interrupt cleanup (pointercancel / lostpointercapture / blur / hidden)
    for (const reason of ['pointercancel', 'lostpointercapture', 'blur', 'hidden'] as const) {
      ctrl.holdWorkflow('workflow:hague')
      expect(ctrl.getState().heldWorkflowId).toBe('workflow:hague')
      ctrl.cancelTransient(reason)
      expect(ctrl.getState().heldWorkflowId).toBeNull()
    }

    // DOM keyboard Space / Enter / Escape transitions on mounted preview
    const { mountOceanPreview } = await importPreviewModules()
    const kbHost = document.createElement('div')
    document.body.appendChild(kbHost)
    try {
      const kbHandle = mountOceanPreview(kbHost, bundle)
      const aqBtn = kbHost.querySelector<HTMLButtonElement>('[data-testid="ko-wf-agentQuota"]')
      expect(aqBtn).not.toBeNull()
      aqBtn!.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }))
      expect(kbHandle.controller.getState().heldWorkflowId).toBe('workflow:agentQuota')
      aqBtn!.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', bubbles: true }))
      expect(kbHandle.controller.getState().heldWorkflowId).toBeNull()
      aqBtn!.dispatchEvent(new KeyboardEvent('keydown', { code: 'Enter', bubbles: true }))
      expect(kbHandle.controller.getState().lockedAssetId).toBe('workflow:agentQuota')
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(kbHandle.controller.getState().lockedAssetId).toBeNull()
      kbHandle.dispose()
    } finally {
      kbHost.remove()
    }

    // Reduced motion preserves full highlight information
    ctrl.setReducedMotion(true)
    ctrl.clickNode(pdfId)
    expect(ctrl.getState().reducedMotion).toBe(true)
    expect(ctrl.getState().highlight.reverseWorkflowIds.length).toBe(3)
    ctrl.escape()

    // A13: 500 rapid focus switches -> 0 layout solves, zero coord mutations
    const wfs = bundle.projection.visibleNodes.filter(n => n.kind === 'workflow').map(n => n.id)
    for (let i = 0; i < 500; i += 1) {
      const wf = wfs[i % wfs.length]
      ctrl.holdWorkflow(wf)
      ctrl.releaseHold()
    }
    expect(ctrl.getState().layoutSolveCount).toBe(0)
    expect(ctrl.getState().heldWorkflowId).toBeNull()
    expect(snap.manifest.contentDigest).toBe(origDigest)
    expect(JSON.stringify(bundle.layout.placements)).toBe(origCoords)

    // Generation guard: stale async task cannot overwrite newer snapshot
    const gen1 = ctrl.nextGeneration()
    const staleAllowed = ctrl.isCurrentGeneration(gen1)
    expect(staleAllowed).toBe(true)
    ctrl.loadBundle(bundle, { keepLockIfPresent: false })
    expect(ctrl.isCurrentGeneration(gen1)).toBe(false)
  })

  it('A14: 10 mount/dispose cycles return active listeners, observers, timers, and RAFs to 0 with readable no-WebGL fallback', async () => {
    const { bundle } = await loadRealBundle()
    const { mountOceanPreview } = await importPreviewModules()
    const container = document.createElement('div')
    document.body.appendChild(container)
    try {
      for (let i = 0; i < 10; i += 1) {
        const handle = mountOceanPreview(container, bundle)
        expect(container.textContent).toContain('代理人数据统计')
        expect(container.textContent).toContain('静态依赖方向')
        const diag = handle.getDiagnostics()
        expect(diag.activeListeners).toBeGreaterThan(0)
        handle.dispose()
        const after = handle.getDiagnostics()
        expect(after.activeListeners).toBe(0)
        expect(after.activeObservers).toBe(0)
        expect(after.activeTimers).toBe(0)
        expect(after.activeRafs).toBe(0)
      }
    } finally {
      container.remove()
    }
  })

  it('A15: preview controller and app Vite chrome108 builds have zero node built-ins or external URLs, and src/ does not import knowledge-ocean', async () => {
    const req = createRequire(resolve(extRoot, 'package.json'))
    const viteMod = (await import(/* @vite-ignore */ pathToFileURL(req.resolve('vite')).href)) as {
      build: (cfg: Record<string, unknown>) => Promise<unknown>
    }
    for (const rel of [
      'scripts/architecture/knowledge-ocean/layout/preview/ocean-preview-controller.mjs',
      'scripts/architecture/knowledge-ocean/layout/preview/ocean-preview-app.mjs',
    ]) {
      const warnings: string[] = []
      const entry = resolve(extRoot, rel)
      const result = await viteMod.build({
        configFile: false,
        envDir: false,
        publicDir: false,
        logLevel: 'silent',
        onwarn(w: { message?: string; code?: string }) {
          warnings.push(w.message ?? w.code ?? 'rollup-warning')
        },
        build: {
          target: 'chrome108',
          write: false,
          minify: false,
          lib: { entry, formats: ['es'], fileName: 'preview-mod' },
        },
      })
      const parts = Array.isArray(result) ? result : [result]
      const chunk = (parts[0] as { output: Array<{ type: string; code: string; imports: string[] }> }).output.find(
        x => x.type === 'chunk',
      )!
      expect(warnings).toEqual([])
      expect(chunk.imports.filter(i => i.startsWith('node:'))).toEqual([])
      expect(chunk.code).not.toMatch(/node:(?:fs|crypto|path)|__vite-browser-external|externalized for browser/)
      expect(chunk.code).not.toMatch(/https?:\/\/(?:cdn|fonts|unpkg|jsdelivr)/i)
    }

    // Phase 14.2 boundary: src/ may consume browser-safe shared pure core (src/knowledge-ocean/*),
    // but MUST NOT import Node built-ins, scanners, CLIs, preview servers, or raw workspace artifacts.
    const srcFiles = collectSourceFiles(resolve(extRoot, 'src'))
    for (const file of srcFiles) {
      const content = readFileSync(file, 'utf8')
      expect(content, file).not.toMatch(/from\s+['"]node:|require\(\s*['"]node:/)
      expect(content, file).not.toMatch(
        /ocean-static-extractor|ocean-graph-builder|ocean-cli|ocean-preview-server|artifacts\/knowledge-ocean/,
      )
    }
  }, 30_000)

  it('C1/C2: enforces high-degree highlight cap, OOB expand button, unverified/unbound toggle, empty state, and missing-lock cleanup on reload', async () => {
    const { bundle } = await loadRealBundle()
    const { mountOceanPreview } = await importPreviewModules()

    // Missing-lock cleanup on bundle reload
    const host = document.createElement('div')
    document.body.appendChild(host)
    try {
      const handle = mountOceanPreview(host, bundle, { maxHighlightLinks: 5 })
      // High-degree cap on external:vue
      handle.controller.clickNode('external:vue')
      expect(handle.controller.getState().highlight.capped).toBe(true)
      expect(host.querySelector('[data-testid="ko-inspector"]')?.textContent).toContain('当前展示 5 / 已知 21')

      // Out-of-budget expand button on external:@zip.js/zip.js (workflow:billing)
      handle.controller.clickNode('external:@zip.js/zip.js')
      const oobBtn = host.querySelector<HTMLButtonElement>('[data-testid="ko-expand-oob-workflow:billing|external:@zip.js/zip.js"]')
      expect(oobBtn).not.toBeNull()
      oobBtn!.click()
      expect(host.querySelector('[data-testid="ko-oob-proof-workflow:billing|external:@zip.js/zip.js"]')?.textContent).toContain('edge:')

      // Unverified / unbound layer toggle
      const unvBtn = host.querySelector<HTMLButtonElement>('[data-testid="ko-toggle-unverified"]')
      expect(unvBtn).not.toBeNull()
      unvBtn!.click()
      const unvPanel = host.querySelector('[data-testid="ko-unverified-panel"]')?.textContent ?? ''
      expect(unvPanel).toContain('未绑定能力：8 项')
      expect(unvPanel).toContain('capability:proposal.parse-geely')

      // Reload with updated workflow label immediately refreshes sidebar list without leaking listeners
      const renamedBundle = structuredClone(bundle)
      const aqNode = renamedBundle.projection.visibleNodes.find(n => n.id === 'workflow:agentQuota')
      if (aqNode) aqNode.label = 'TemporaryLabel'
      handle.controller.loadBundle(renamedBundle)
      expect(host.querySelector('[data-testid="ko-wf-agentQuota"]')?.textContent).toBe('TemporaryLabel')

      // 500 hold/release cycles keep activeListeners flat and coalesce RAFs (<= 1)
      const baseDiag = handle.getDiagnostics()
      for (let i = 0; i < 500; i += 1) {
        handle.controller.holdWorkflow('workflow:agentQuota')
        handle.controller.releaseHold()
      }
      const after500 = handle.getDiagnostics()
      expect(after500.activeListeners).toBe(baseDiag.activeListeners)
      expect(after500.activeRafs).toBeLessThanOrEqual(1)

      // Reload with empty bundle clears missing lock and renders explicit empty state
      handle.controller.clickNode('external:vue')
      const emptyProj = buildProjection({ graph: { nodes: [], edges: [] }, evidence: [] }, { view: 'business' })
      const emptyBundle = computeLayout(emptyProj, { view: 'business', seed: 'patmail-v1', mode: 'canonical' })
      handle.controller.loadBundle(emptyBundle, { keepLockIfPresent: true })
      expect(handle.controller.getState().lockedAssetId).toBeNull()
      expect(handle.controller.getState().notice).toContain('切换快照后原锁定目标已移除')
      expect(host.querySelector('[data-testid="ko-inspector"]')?.textContent).toContain('当前快照为空')
      handle.dispose()
    } finally {
      host.remove()
    }
  })

  it('A16: loopback preview server rejects non-loopback bind, serves CSP headers & data, and rejects path traversal', async () => {
    const { bundle } = await loadRealBundle()
    const { startPreviewServer } = await importPreviewModules()
    const tmpDir = mkdtempSync(join(tmpdir(), 'ocean-preview-a16-'))
    let srv: Awaited<ReturnType<typeof startPreviewServer>> | null = null
    try {
      const pub = publishValidatedLayoutBundle(bundle, tmpDir)
      expect(pub.ok).toBe(true)
      await expect(startPreviewServer({ layoutDir: tmpDir, host: '0.0.0.0', port: 0 })).rejects.toThrow(/loopback/i)

      srv = await startPreviewServer({ layoutDir: tmpDir, host: '127.0.0.1', port: 0 })
      const homeRes = await fetch(srv.url)
      expect(homeRes.status).toBe(200)
      expect(homeRes.headers.get('content-security-policy')).toContain("default-src 'self'")

      const manifestRes = await fetch(`${srv.url}data/layout-manifest.json`)
      expect(manifestRes.status).toBe(200)

      for (const badPath of ['../package.json', '%2e%2e/package.json']) {
        const res = await fetch(`${srv.url}${badPath}`)
        expect([400, 404]).toContain(res.status)
      }
    } finally {
      if (srv) await srv.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
