import {
  validateBundleStructure,
  verifyBundleDigestsAsync,
  type OceanValidationIssue,
} from './ocean-bundle-validator.mjs'
import type { OceanLayoutBundle } from './ocean-domain-view.mjs'

export type OceanViewMode = 'business' | 'engineering'

export interface OceanGenerationPointer {
  schemaVersion: 2
  contentId: string
  layoutDigest: string
  projectionDigest: string
  geometryDigest: string
  view: OceanViewMode
  generationDir: string
}

export interface OceanBundleLoadSuccess {
  ok: true
  view: OceanViewMode
  bundle: OceanLayoutBundle
  pointer: OceanGenerationPointer
  fromCache: boolean
  rolledBack: boolean
}

export interface OceanBundleLoadFailure {
  ok: false
  view: OceanViewMode
  errorCode: string
  errorMessage: string
  issues: OceanValidationIssue[]
  fallbackBundle: OceanLayoutBundle | null
  canRetry: true
}

export type OceanBundleLoadResult = OceanBundleLoadSuccess | OceanBundleLoadFailure

export interface OceanBundleLoaderOptions {
  fetchImpl?: typeof fetch
  baseUrlResolver?: (view: OceanViewMode) => string
  maxJsonBytes?: number
  maxVisibleNodes?: number
  maxLinks?: number
}

const CONTENT_ID_RE = /^v2-[a-f0-9]{24}$/
const GEN_DIR_RE = /^gens\/(v2-[a-f0-9]{24})$/
const DEFAULT_MAX_JSON_BYTES = 24 * 1024 * 1024

function isSafeLocalAssetUrl(url: string): boolean {
  if (!url) return false
  if (url.startsWith('./') || url.startsWith('/')) return true
  if (url.startsWith('chrome-extension://')) return true
  if (typeof globalThis.location !== 'undefined') {
    try {
      const parsed = new URL(url, globalThis.location.href)
      return parsed.origin === globalThis.location.origin
    } catch {
      return false
    }
  }
  return false
}

function defaultResolveBaseUrl(view: OceanViewMode): string {
  const path = `assets/knowledge-ocean/${view}`
  if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
    return chrome.runtime.getURL(path)
  }
  return `./${path}`
}

function isValidPointer(value: unknown, expectedView: OceanViewMode): value is OceanGenerationPointer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const p = value as Record<string, unknown>
  if (p.schemaVersion !== 2) return false
  if (typeof p.contentId !== 'string' || !CONTENT_ID_RE.test(p.contentId)) return false
  if (typeof p.generationDir !== 'string' || !GEN_DIR_RE.test(p.generationDir)) return false
  if (p.generationDir !== `gens/${p.contentId}`) return false
  if (p.view !== expectedView) return false
  return true
}

export function createOceanBundleLoader(options: OceanBundleLoaderOptions = {}) {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const resolveBase = options.baseUrlResolver ?? defaultResolveBaseUrl
  const maxJsonBytes = options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES
  const generationCache = new Map<string, { pointer: OceanGenerationPointer; bundle: OceanLayoutBundle }>()
  const lastValidByView = new Map<OceanViewMode, { pointer: OceanGenerationPointer; bundle: OceanLayoutBundle }>()
  const requestSeqByView = new Map<OceanViewMode, number>()

  async function fetchBoundedJson(url: string, signal?: AbortSignal): Promise<unknown> {
    if (!isSafeLocalAssetUrl(url)) {
      throw Object.assign(new Error(`Refusing to load non-local Knowledge Ocean URL: ${url}`), {
        code: 'EXTERNAL_URL_REJECTED',
      })
    }
    const response = await fetchFn(url, { signal, cache: 'no-store' })
    if (!response.ok) {
      throw Object.assign(new Error(`HTTP ${response.status} loading ${url}`), {
        code: 'HTTP_LOAD_ERROR',
      })
    }
    const text = await response.text()
    if (text.length > maxJsonBytes) {
      throw Object.assign(new Error(`Bundle file exceeds max size (${text.length} > ${maxJsonBytes})`), {
        code: 'BUNDLE_SIZE_EXCEEDED',
      })
    }
    return JSON.parse(text)
  }

  async function validateRawBundle(
    rawBundle: unknown,
  ): Promise<{ ok: true; bundle: OceanLayoutBundle } | { ok: false; code: string; message: string; issues: OceanValidationIssue[] }> {
    const struct = validateBundleStructure(rawBundle, {
      maxNodes: options.maxVisibleNodes,
      maxLinks: options.maxLinks,
    })
    if (!struct.ok) {
      const first = struct.errors[0]
      return {
        ok: false,
        code: first?.code ?? 'BUNDLE_STRUCTURE_INVALID',
        message: first?.message ?? 'Knowledge Ocean bundle failed structure validation',
        issues: struct.errors,
      }
    }
    const typed = rawBundle as OceanLayoutBundle
    const digests = await verifyBundleDigestsAsync(typed)
    if (!digests.ok) {
      const first = digests.errors[0]
      return {
        ok: false,
        code: first?.code ?? 'BUNDLE_DIGEST_MISMATCH',
        message: first?.message ?? 'Knowledge Ocean bundle digest verification failed',
        issues: digests.errors,
      }
    }
    return { ok: true, bundle: typed }
  }

  async function loadView(
    view: OceanViewMode,
    loadOpts: { signal?: AbortSignal; forceReload?: boolean } = {},
  ): Promise<OceanBundleLoadResult> {
    const seq = (requestSeqByView.get(view) ?? 0) + 1
    requestSeqByView.set(view, seq)
    const fallback = lastValidByView.get(view)?.bundle ?? null

    try {
      const base = resolveBase(view).replace(/\/+$/, '')
      const pointerRaw = await fetchBoundedJson(`${base}/current.json`, loadOpts.signal)
      if (!isValidPointer(pointerRaw, view)) {
        return {
          ok: false,
          view,
          errorCode: 'INVALID_GENERATION_POINTER',
          errorMessage: '知识海洋代次指针格式无效或版本不兼容',
          issues: [],
          fallbackBundle: fallback,
          canRetry: true,
        }
      }

      const cacheKey = `${view}:${pointerRaw.contentId}`
      if (!loadOpts.forceReload && generationCache.has(cacheKey)) {
        const hit = generationCache.get(cacheKey)!
        lastValidByView.set(view, hit)
        return {
          ok: true,
          view,
          bundle: hit.bundle,
          pointer: hit.pointer,
          fromCache: true,
          rolledBack: false,
        }
      }

      const genBase = `${base}/${pointerRaw.generationDir}`
      const [manifest, projection, layout] = await Promise.all([
        fetchBoundedJson(`${genBase}/layout-manifest.json`, loadOpts.signal),
        fetchBoundedJson(`${genBase}/projection.json`, loadOpts.signal),
        fetchBoundedJson(`${genBase}/layout.json`, loadOpts.signal),
      ])

      const validated = await validateRawBundle({ manifest, projection, layout })
      if (!validated.ok) {
        return {
          ok: false,
          view,
          errorCode: validated.code,
          errorMessage: validated.message,
          issues: validated.issues,
          fallbackBundle: fallback,
          canRetry: true,
        }
      }

      if (validated.bundle.manifest.layoutDigest !== pointerRaw.layoutDigest) {
        return {
          ok: false,
          view,
          errorCode: 'POINTER_DIGEST_MISMATCH',
          errorMessage: '知识海洋代次指针摘要与实际包内容不一致',
          issues: [],
          fallbackBundle: fallback,
          canRetry: true,
        }
      }

      const entry = { pointer: pointerRaw, bundle: validated.bundle }
      generationCache.set(cacheKey, entry)
      lastValidByView.set(view, entry)
      return {
        ok: true,
        view,
        bundle: validated.bundle,
        pointer: pointerRaw,
        fromCache: false,
        rolledBack: false,
      }
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : err instanceof DOMException && err.name === 'AbortError'
            ? 'ABORTED'
            : err instanceof SyntaxError
              ? 'INVALID_JSON'
              : 'BUNDLE_LOAD_ERROR'
      const message = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        view,
        errorCode: code,
        errorMessage: message,
        issues: [],
        fallbackBundle: fallback,
        canRetry: true,
      }
    }
  }

  function isLatestRequest(view: OceanViewMode, seq: number): boolean {
    return (requestSeqByView.get(view) ?? 0) === seq
  }

  function clearCache(): void {
    generationCache.clear()
  }

  return {
    resolveAssetBaseUrl: resolveBase,
    loadView,
    validateRawBundle,
    isLatestRequest,
    clearCache,
    getLastValid(view: OceanViewMode): OceanLayoutBundle | null {
      return lastValidByView.get(view)?.bundle ?? null
    },
  }
}
