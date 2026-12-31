import {
  validateBundleStructure,
  validateGenerationPointer,
  validatePointerBundleConsistency,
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
  rolledBack: boolean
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

function pointerCacheKey(view: OceanViewMode, pointer: OceanGenerationPointer): string {
  return `${view}:${pointer.contentId}:${pointer.layoutDigest}:${pointer.projectionDigest}:${pointer.geometryDigest}`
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
    const fallback = (): OceanLayoutBundle | null => lastValidByView.get(view)?.bundle ?? null

    const fail = (
      errorCode: string,
      errorMessage: string,
      issues: OceanValidationIssue[] = [],
      allowFallback = true,
    ): OceanBundleLoadFailure => {
      const fb = allowFallback ? fallback() : null
      return {
        ok: false,
        view,
        errorCode,
        errorMessage,
        issues,
        fallbackBundle: fb,
        rolledBack: fb !== null,
        canRetry: true,
      }
    }

    try {
      const base = resolveBase(view).replace(/\/+$/, '')
      const pointerRaw = await fetchBoundedJson(`${base}/current.json`, loadOpts.signal)
      if (!isLatestRequest(view, seq)) {
        return fail('STALE_REQUEST', '过期加载请求已丢弃', [], false)
      }

      const ptrCheck = validateGenerationPointer(pointerRaw, view)
      if (!ptrCheck.ok) {
        const first = ptrCheck.errors[0]
        return fail(
          first?.code ?? 'INVALID_GENERATION_POINTER',
          first?.message ?? '知识海洋代次指针格式无效或版本不兼容',
          ptrCheck.errors,
        )
      }
      const pointer = pointerRaw as OceanGenerationPointer
      const cacheKey = pointerCacheKey(view, pointer)

      if (!loadOpts.forceReload && generationCache.has(cacheKey)) {
        const hit = generationCache.get(cacheKey)!
        const consistency = validatePointerBundleConsistency({
          pointer,
          bundle: hit.bundle,
          expectedView: view,
          generationDirName: pointer.contentId,
        })
        if (!consistency.ok) {
          generationCache.delete(cacheKey)
          const first = consistency.errors[0]
          return fail(
            first?.code ?? 'POINTER_DIGEST_MISMATCH',
            first?.message ?? '缓存包与当前代次指针不一致',
            consistency.errors,
          )
        }
        if (!isLatestRequest(view, seq)) {
          return fail('STALE_REQUEST', '过期加载请求已丢弃', [], false)
        }
        lastValidByView.set(view, { pointer, bundle: hit.bundle })
        return {
          ok: true,
          view,
          bundle: hit.bundle,
          pointer,
          fromCache: true,
          rolledBack: false,
        }
      }

      const genBase = `${base}/${pointer.generationDir}`
      const [manifest, projection, layout] = await Promise.all([
        fetchBoundedJson(`${genBase}/layout-manifest.json`, loadOpts.signal),
        fetchBoundedJson(`${genBase}/projection.json`, loadOpts.signal),
        fetchBoundedJson(`${genBase}/layout.json`, loadOpts.signal),
      ])
      if (!isLatestRequest(view, seq)) {
        return fail('STALE_REQUEST', '过期加载请求已丢弃', [], false)
      }

      const validated = await validateRawBundle({ manifest, projection, layout })
      if (!isLatestRequest(view, seq)) {
        return fail('STALE_REQUEST', '过期加载请求已丢弃', [], false)
      }
      if (!validated.ok) {
        return fail(validated.code, validated.message, validated.issues)
      }

      const consistency = validatePointerBundleConsistency({
        pointer,
        bundle: validated.bundle,
        expectedView: view,
        generationDirName: pointer.contentId,
      })
      if (!consistency.ok) {
        const first = consistency.errors[0]
        return fail(
          first?.code ?? 'POINTER_DIGEST_MISMATCH',
          first?.message ?? '知识海洋代次指针与实际包内容不一致',
          consistency.errors,
        )
      }

      const entry = { pointer, bundle: validated.bundle }
      generationCache.set(cacheKey, entry)
      lastValidByView.set(view, entry)
      return {
        ok: true,
        view,
        bundle: validated.bundle,
        pointer,
        fromCache: false,
        rolledBack: false,
      }
    } catch (err) {
      if (!isLatestRequest(view, seq)) {
        return fail('STALE_REQUEST', '过期加载请求已丢弃', [], false)
      }
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : err instanceof DOMException && err.name === 'AbortError'
            ? 'ABORTED'
            : err instanceof SyntaxError
              ? 'INVALID_JSON'
              : 'BUNDLE_LOAD_ERROR'
      const message = err instanceof Error ? err.message : String(err)
      return fail(code, message, [], code !== 'ABORTED')
    }
  }

  function isLatestRequest(view: OceanViewMode, seq: number): boolean {
    return (requestSeqByView.get(view) ?? 0) === seq
  }

  function invalidatePendingRequests(view?: OceanViewMode): void {
    const views: OceanViewMode[] = view ? [view] : ['business', 'engineering']
    for (const v of views) {
      requestSeqByView.set(v, (requestSeqByView.get(v) ?? 0) + 1)
    }
  }

  function clearCache(view?: OceanViewMode): void {
    invalidatePendingRequests(view)
    if (view) {
      const prefix = `${view}:`
      for (const key of [...generationCache.keys()]) {
        if (key.startsWith(prefix)) generationCache.delete(key)
      }
      return
    }
    generationCache.clear()
  }

  return {
    resolveAssetBaseUrl: resolveBase,
    loadView,
    validateRawBundle,
    isLatestRequest,
    invalidatePendingRequests,
    clearCache,
    getLastValid(view: OceanViewMode): OceanLayoutBundle | null {
      return lastValidByView.get(view)?.bundle ?? null
    },
  }
}
