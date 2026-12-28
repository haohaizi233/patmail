import {
  defineAsyncComponent,
  defineComponent,
  h,
  ref,
  type AsyncComponentLoader,
  type Component,
} from 'vue'
import AsyncLoadError from '../components/AsyncLoadError.vue'

export const STALE_CHUNK_RELOAD_KEY = 'patmail.chunkReloadedAt'
export const STALE_CHUNK_COOLDOWN_MS = 15_000

const STALE_CHUNK_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /does not provide an export named/i,
  /chunkloaderror/i,
]

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return ''
}

export function isStaleChunkError(error: unknown): boolean {
  const message = errorMessageOf(error)
  if (!message) return false
  if (error instanceof Error && /chunkloaderror/i.test(error.name)) return true
  if (STALE_CHUNK_PATTERNS.some(pattern => pattern.test(message))) return true
  return /loading chunk/i.test(message) && /failed/i.test(message)
}

export interface StaleChunkReloadOptions {
  storage?: Storage
  now?: () => number
  reload?: () => void
  cooldownMs?: number
}

export function tryStaleChunkReloadOnce(options?: StaleChunkReloadOptions): boolean {
  const now = options?.now ?? (() => Date.now())
  const cooldownMs = options?.cooldownMs ?? STALE_CHUNK_COOLDOWN_MS
  const storage = options?.storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined)
  const reload = options?.reload ?? (() => {
    if (typeof window !== 'undefined') window.location.reload()
  })

  try {
    const raw = storage?.getItem(STALE_CHUNK_RELOAD_KEY)
    const last = raw ? Number(raw) : Number.NaN
    const current = now()
    if (Number.isFinite(last) && current - last < cooldownMs) {
      return false
    }
    storage?.setItem(STALE_CHUNK_RELOAD_KEY, String(current))
  } catch {
    return false
  }

  try {
    reload()
    return true
  } catch {
    return false
  }
}

export function installStaleChunkGuard(target?: Window): () => void {
  const win = target ?? (typeof window !== 'undefined' ? window : undefined)
  if (!win) return () => {}

  const onPreloadError = (event: Event) => {
    if (tryStaleChunkReloadOnce()) {
      event.preventDefault()
    }
  }

  win.addEventListener('vite:preloadError', onPreloadError)
  return () => {
    win.removeEventListener('vite:preloadError', onPreloadError)
  }
}

export interface ResilientAsyncComponentOptions {
  label?: string
  timeout?: number
}

export function defineResilientAsyncComponent<T extends Component = Component>(
  loader: AsyncComponentLoader<T>,
  options?: ResilientAsyncComponentOptions,
) {
  const lastError = ref<unknown>(null)
  const label = options?.label

  const ErrorFallback = defineComponent({
    name: 'ResilientAsyncErrorFallback',
    setup() {
      return () => {
        const error = lastError.value
        const stale = isStaleChunkError(error)
        const title = stale
          ? (label ? `「${label}」脚本已过期，请刷新工作台` : '插件已更新，请刷新工作台')
          : (label ? `「${label}」加载失败` : '页面模块加载失败')
        const detail = errorMessageOf(error)
        const message = stale
          ? '检测到插件版本已更新或旧页面脚本已失效。刷新工作台即可恢复正常显示。'
          : (detail || '当前模块未能正常加载，请刷新工作台页面后重试。')
        return h(AsyncLoadError, {
          title,
          message,
          stale,
          onReload: () => {
            if (typeof window !== 'undefined') window.location.reload()
          },
        })
      }
    },
  })

  return defineAsyncComponent({
    loader,
    delay: 200,
    timeout: options?.timeout ?? 15_000,
    errorComponent: ErrorFallback,
    onError(error, retry, fail, attempts) {
      lastError.value = error
      if (isStaleChunkError(error)) {
        tryStaleChunkReloadOnce()
        fail()
        return
      }
      if (attempts <= 1) {
        retry()
        return
      }
      fail()
    },
  })
}
