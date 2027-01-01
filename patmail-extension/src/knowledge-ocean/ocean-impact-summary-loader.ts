// On-demand, local-origin-only loader for optional Knowledge Ocean Phase 14.4
// impact-summary.json artifacts. Bound strictly to active view, contentId,
// projectionDigest, and sourceDigest with AbortController & sequence guards.

import type { OceanGenerationPointer, OceanViewMode } from './ocean-bundle-loader'
import {
  MAX_IMPACT_SUMMARY_BYTES,
  getUtf8ByteLength,
  isSummarySourceMismatchError,
  validateImpactSummaryPayload,
  verifyImpactSummaryDigestAsync,
  type OceanImpactSummaryPayload,
} from './ocean-impact-view.mjs'

export type ImpactSummaryLoadStatus = 'ok' | 'not_provided' | 'mismatch' | 'invalid' | 'aborted'

export interface ImpactSummaryLoadResult {
  status: ImpactSummaryLoadStatus
  summary: OceanImpactSummaryPayload | null
  errorCode?: string
  errorMessage?: string
}

export interface OceanImpactSummaryLoaderOptions {
  fetchImpl?: typeof fetch
  baseUrlResolver?: (view: OceanViewMode) => string
  maxBytes?: number
}

function isSafeLocalUrl(url: string): boolean {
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

export function createOceanImpactSummaryLoader(options: OceanImpactSummaryLoaderOptions = {}) {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const resolveBase = options.baseUrlResolver ?? defaultResolveBaseUrl
  const maxBytes = options.maxBytes ?? MAX_IMPACT_SUMMARY_BYTES
  const seqByView = new Map<OceanViewMode, number>()

  function isLatest(view: OceanViewMode, seq: number): boolean {
    return (seqByView.get(view) ?? 0) === seq
  }

  function invalidate(view?: OceanViewMode): void {
    const views: OceanViewMode[] = view ? [view] : ['business', 'engineering']
    for (const v of views) {
      seqByView.set(v, (seqByView.get(v) ?? 0) + 1)
    }
  }

  async function loadImpactSummary(
    view: OceanViewMode,
    pointer: Pick<OceanGenerationPointer, 'contentId' | 'generationDir' | 'projectionDigest'>,
    sourceDigest: string,
    loadOpts: { signal?: AbortSignal; expectedHeadCommit?: string } = {},
  ): Promise<ImpactSummaryLoadResult> {
    const seq = (seqByView.get(view) ?? 0) + 1
    seqByView.set(view, seq)
    const base = resolveBase(view).replace(/\/+$/, '')
    const url = `${base}/${pointer.generationDir}/impact-summary.json`

    if (!isSafeLocalUrl(url)) {
      return {
        status: 'invalid',
        summary: null,
        errorCode: 'EXTERNAL_URL_REJECTED',
        errorMessage: '拒绝从非本地来源加载变更摘要',
      }
    }

    try {
      const response = await fetchFn(url, { signal: loadOpts.signal, cache: 'no-store' })
      if (!isLatest(view, seq)) {
        return { status: 'aborted', summary: null }
      }
      if (response.status === 404) {
        return { status: 'not_provided', summary: null }
      }
      if (!response.ok) {
        return {
          status: 'invalid',
          summary: null,
          errorCode: 'HTTP_LOAD_ERROR',
          errorMessage: `加载变更摘要失败（HTTP ${response.status}）`,
        }
      }
      const contentLengthHeader = response.headers?.get?.('content-length')
      if (contentLengthHeader) {
        const declaredBytes = Number(contentLengthHeader)
        if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
          return {
            status: 'invalid',
            summary: null,
            errorCode: 'SUMMARY_SIZE_EXCEEDED',
            errorMessage: '变更摘要体积超出允许上限（按 UTF-8 字节计算）',
          }
        }
      }
      const text = await response.text()
      if (!isLatest(view, seq)) {
        return { status: 'aborted', summary: null }
      }
      if (getUtf8ByteLength(text) > maxBytes) {
        return {
          status: 'invalid',
          summary: null,
          errorCode: 'SUMMARY_SIZE_EXCEEDED',
          errorMessage: '变更摘要体积超出允许上限（按 UTF-8 字节计算）',
        }
      }
      const parsed: unknown = JSON.parse(text)
      const struct = validateImpactSummaryPayload(parsed, {
        view,
        contentId: pointer.contentId,
        projectionDigest: pointer.projectionDigest,
        sourceDigest: sourceDigest || undefined,
        headCommit: loadOpts.expectedHeadCommit || undefined,
      })
      if (!struct.ok) {
        const mismatchErr = struct.errors.find(e => isSummarySourceMismatchError(e.code))
        if (mismatchErr) {
          return {
            status: 'mismatch',
            summary: null,
            errorCode: mismatchErr.code,
            errorMessage: `报告与当前图谱不匹配：${mismatchErr.message}`,
          }
        }
        const first = struct.errors[0]
        return {
          status: 'invalid',
          summary: null,
          errorCode: first?.code ?? 'SUMMARY_INVALID',
          errorMessage: first?.message ?? '变更摘要校验失败',
        }
      }
      const digest = await verifyImpactSummaryDigestAsync(parsed)
      if (!isLatest(view, seq)) {
        return { status: 'aborted', summary: null }
      }
      if (!digest.ok) {
        return {
          status: 'invalid',
          summary: null,
          errorCode: digest.code ?? 'SUMMARY_DIGEST_MISMATCH',
          errorMessage: digest.message ?? '变更摘要内容校验失败',
        }
      }
      return {
        status: 'ok',
        summary: parsed as OceanImpactSummaryPayload,
      }
    } catch (err) {
      if (!isLatest(view, seq) || (err instanceof DOMException && err.name === 'AbortError')) {
        return { status: 'aborted', summary: null }
      }
      if (err instanceof SyntaxError) {
        return {
          status: 'invalid',
          summary: null,
          errorCode: 'INVALID_JSON',
          errorMessage: '变更摘要 JSON 解析失败',
        }
      }
      return {
        status: 'not_provided',
        summary: null,
      }
    }
  }

  return {
    loadImpactSummary,
    invalidate,
    isLatest,
  }
}
