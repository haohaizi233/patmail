// Lightweight read-only authoritative graph pointer provider (Phase 14.9-R, R03).
// Fetches ONLY `assets/knowledge-ocean/business/current.json` with `cache: 'no-store'`.
// Zero Three.js imports, zero full-graph downloads, strictly fail-closed on errors/placeholders.

import { ref, type Ref } from 'vue'
import { isValidAuthoritativeGraphContentId } from '../workflow/releases/contracts'
import { validateGenerationPointer } from './ocean-bundle-validator.mjs'

export const DEFAULT_OCEAN_POINTER_PATH = 'assets/knowledge-ocean/business/current.json'

export type AuthoritativeGraphPointerStatus = 'loading' | 'ready' | 'unavailable'

export interface FetchAuthoritativeGraphOptions {
  readonly pointerUrl?: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
}

export type FetchAuthoritativeGraphResult =
  | { readonly ok: true; readonly contentId: string; readonly generationId: string }
  | { readonly ok: false; readonly reason: string }

function resolvePointerUrl(path: string): string {
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function') {
      return chrome.runtime.getURL(path)
    }
  } catch {
    // Fallback to relative URL in unit/web contexts
  }
  return path.startsWith('/') ? path : `/${path}`
}

export async function fetchAuthoritativeGraphContentId(
  options: FetchAuthoritativeGraphOptions = {},
): Promise<FetchAuthoritativeGraphResult> {
  const fetchFn = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!fetchFn) {
    return { ok: false, reason: '当前环境不可用 fetch，无法核验图谱指针。' }
  }
  const url = options.pointerUrl ?? resolvePointerUrl(DEFAULT_OCEAN_POINTER_PATH)
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (!res.ok) {
      return { ok: false, reason: `读取图谱指针失败（HTTP ${res.status}）。` }
    }
    const raw: unknown = await res.json()
    const ptr = validateGenerationPointer(raw)
    if (!ptr.ok) {
      return { ok: false, reason: ptr.errors[0]?.message ?? '图谱指针校验失败。' }
    }
    const contentId = (raw as { contentId?: unknown }).contentId
    if (!isValidAuthoritativeGraphContentId(contentId)) {
      return { ok: false, reason: '图谱指针中的 contentId 非法或为占位值。' }
    }
    const generationDir = (raw as { generationDir?: unknown }).generationDir
    return { ok: true, contentId, generationId: typeof generationDir === 'string' ? generationDir : contentId }
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : '读取图谱指针发生未知错误。',
    }
  }
}

export interface AuthoritativeGraphPointerProvider {
  readonly graphContentId: Ref<string>
  readonly status: Ref<AuthoritativeGraphPointerStatus>
  readonly lastError: Ref<string>
  refresh: () => Promise<string>
  setOverrideForE2e?: (contentId: string | null) => void
  dispose: () => void
}

export function createAuthoritativeGraphPointerProvider(
  options: FetchAuthoritativeGraphOptions & { readonly allowE2eOverride?: boolean } = {},
): AuthoritativeGraphPointerProvider {
  const graphContentId = ref('')
  const status = ref<AuthoritativeGraphPointerStatus>('loading')
  const lastError = ref('')
  let disposed = false
  let requestSeq = 0
  let e2eOverride: string | null = null
  let inFlightAbort: AbortController | null = null

  async function refresh(): Promise<string> {
    if (disposed) return ''
    if (e2eOverride !== null) {
      if (isValidAuthoritativeGraphContentId(e2eOverride)) {
        graphContentId.value = e2eOverride
        status.value = 'ready'
        lastError.value = ''
        return e2eOverride
      }
      graphContentId.value = ''
      status.value = 'unavailable'
      lastError.value = 'E2E 覆盖图谱 ID 为不可用占位值。'
      return ''
    }

    requestSeq += 1
    const seq = requestSeq
    if (inFlightAbort) {
      inFlightAbort.abort()
      inFlightAbort = null
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    inFlightAbort = controller
    if (status.value !== 'ready') {
      status.value = 'loading'
    }

    const res = await fetchAuthoritativeGraphContentId({
      ...options,
      ...(controller ? { signal: controller.signal } : {}),
    })
    if (disposed || seq !== requestSeq) {
      return graphContentId.value
    }
    inFlightAbort = null

    if (res.ok) {
      graphContentId.value = res.contentId
      status.value = 'ready'
      lastError.value = ''
      return res.contentId
    }
    // Fail-closed: never retain stale or placeholder graphContentId on refresh failure.
    graphContentId.value = ''
    status.value = 'unavailable'
    lastError.value = res.reason
    return ''
  }

  function dispose(): void {
    disposed = true
    requestSeq += 1
    if (inFlightAbort) {
      inFlightAbort.abort()
      inFlightAbort = null
    }
  }

  const provider: AuthoritativeGraphPointerProvider = {
    graphContentId,
    status,
    lastError,
    refresh,
    dispose,
  }
  if (options.allowE2eOverride) {
    provider.setOverrideForE2e = (contentId: string | null) => {
      e2eOverride = contentId
      if (contentId === null) {
        void refresh()
      } else if (isValidAuthoritativeGraphContentId(contentId)) {
        graphContentId.value = contentId
        status.value = 'ready'
        lastError.value = ''
      } else {
        graphContentId.value = ''
        status.value = 'unavailable'
        lastError.value = 'E2E 覆盖图谱 ID 为不可用占位值。'
      }
    }
  }

  return provider
}
