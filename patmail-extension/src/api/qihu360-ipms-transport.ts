import { QIHU360_AUTOMATION_CHANNEL } from '../shared/qihu360-channel'
import { createSwObservedExecuteScript } from '../telemetry/network/sw-observer'

// 定义在传输层：transport 不得反向依赖 client（架构门禁禁止运行时循环依赖），
// client 侧 re-export 该常量保持既有导入路径不变。
export const QIHU360_IPMS_ORIGIN = 'https://11.139.66.114:8080'
const qihu360Exec = createSwObservedExecuteScript(QIHU360_AUTOMATION_CHANNEL)

export type Qihu360RequestPath = '/common/getdataList' | '/Common/invoke' | '/Common/SaveData' | '/uploadHandler.ashx?flag=file'
export type Qihu360RequestBody = string | {
  fields: [string, string][]
  file: { name: string; base64: string; mime: string }
}
type IpmsPost = { path: Qihu360RequestPath; body: Qihu360RequestBody }
type IpmsReply = { status: number; text: string } | { failure: 'network' | 'timeout' | 'aborted' | 'tab-changed' }

const REQUEST_TIMEOUT_MS = 25_000
const RETRY_DELAYS_MS = [600, 1500] as const

// Also executed in an IPMS tab by chrome.scripting. Keep all dependencies in this function.
async function postIpms(
  request: IpmsPost, origin: string, timeoutMs: number, requireIpmsTab: boolean, callerSignal?: AbortSignal,
): Promise<IpmsReply> {
  if (requireIpmsTab && location.origin !== origin) return { failure: 'tab-changed' }
  if (callerSignal?.aborted) return { failure: 'aborted' }

  let body: BodyInit
  let headers: HeadersInit | undefined
  if (typeof request.body === 'string') {
    body = request.body
    headers = { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' }
  } else {
    const form = new FormData()
    for (const [key, value] of request.body.fields) form.append(key, value)
    const { name, base64, mime } = request.body.file
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    form.append('qqfile', new Blob([bytes], { type: mime }), name)
    body = form
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  callerSignal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(`${origin}${request.path}`, {
      method: 'POST', credentials: 'include', headers, body, signal: controller.signal,
    })
    return { status: response.status, text: await response.text() }
  } catch (error) {
    if (callerSignal?.aborted) return { failure: 'aborted' }
    if (controller.signal.aborted) return { failure: 'timeout' }
    if (error instanceof TypeError) return { failure: 'network' }
    throw error
  } finally {
    clearTimeout(timeout)
    callerSignal?.removeEventListener('abort', onAbort)
  }
}

function isIpmsTab(tab: chrome.tabs.Tab): tab is chrome.tabs.Tab & { id: number } {
  return tab.id !== undefined && tab.url?.startsWith(`${QIHU360_IPMS_ORIGIN}/`) === true
}

async function postFromTab(tabId: number, request: IpmsPost, callerSignal?: AbortSignal): Promise<IpmsReply> {
  if (callerSignal?.aborted) return { failure: 'aborted' }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const execPromise = qihu360Exec({
      target: { tabId, frameIds: [0] }, world: 'ISOLATED', func: postIpms,
      args: [request, QIHU360_IPMS_ORIGIN, REQUEST_TIMEOUT_MS, true],
    }).then(
      ([injection]) => injection?.result ?? ({ failure: 'tab-changed' } as const),
      () => ({ failure: 'network' } as const),
    )
    const guardPromise = new Promise<IpmsReply>(resolve => {
      timer = setTimeout(() => resolve({ failure: 'timeout' }), REQUEST_TIMEOUT_MS + 3_000)
      onAbort = () => resolve({ failure: 'aborted' })
      callerSignal?.addEventListener('abort', onAbort, { once: true })
    })
    return await Promise.race([execPromise, guardPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) callerSignal?.removeEventListener('abort', onAbort)
  }
}

function readReply(reply: IpmsReply, label: string, route: '后台' | '站内'): unknown {
  if ('failure' in reply) {
    if (reply.failure === 'aborted') throw new Error('已停止执行')
    if (reply.failure === 'tab-changed') throw new Error(`360 IPMS 标签页已变化（${label}）`)
    throw new Error(`360 IPMS ${route}请求${reply.failure === 'timeout' ? '超时' : '连接失败'}（${label}）`)
  }
  if (reply.status < 200 || reply.status >= 300) throw new Error(`360 IPMS 接口 ${label} 失败 (HTTP ${reply.status})`)
  let result: unknown
  try {
    result = JSON.parse(reply.text) as unknown
  } catch {
    throw new Error(`360 IPMS 会话未登录或已过期（${label}），请在 360 浏览器登录原站。`)
  }
  if (result && typeof result === 'object' && 'Error' in result && result.Error === true) {
    throw new Error('Msg' in result && typeof result.Msg === 'string' && result.Msg ? result.Msg : `360 IPMS 接口 ${label} 返回错误`)
  }
  return result
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('已停止执行'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

export function createQihu360Requester(onTabFallback: () => void) {
  let tabId: number | undefined
  return async (path: Qihu360RequestPath, body: Qihu360RequestBody, signal?: AbortSignal, retrySafe = true): Promise<unknown> => {
    const request = { path, body }
    const rpc = typeof body === 'string' && path === '/Common/invoke' ? new URLSearchParams(body).get('funcCode') : null
    const label = rpc ? `${path} ${rpc}` : path
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new Error('已停止执行')
      try {
        if (tabId !== undefined) {
          const reply = await postFromTab(tabId, request, signal)
          if (signal?.aborted) throw new Error('已停止执行')
          if (retrySafe && 'failure' in reply && (reply.failure === 'tab-changed' || reply.failure === 'network' || reply.failure === 'timeout')) {
            tabId = undefined
            if (RETRY_DELAYS_MS[attempt] !== undefined) continue
          }
          return readReply(reply, label, '站内')
        }
        const reply = await postIpms(request, QIHU360_IPMS_ORIGIN, REQUEST_TIMEOUT_MS, false, signal)
        if (retrySafe && 'failure' in reply && (reply.failure === 'network' || reply.failure === 'timeout') &&
            typeof chrome !== 'undefined' && typeof chrome.tabs?.query === 'function' && typeof chrome.scripting?.executeScript === 'function') {
          try {
            const tabs = (await chrome.tabs.query({})).filter(isIpmsTab)
            const tab = tabs.find(item => item.active) ?? tabs[0]
            if (tab) {
              if (signal?.aborted) throw new Error('已停止执行')
              const fallback = await postFromTab(tab.id, request, signal)
              if (signal?.aborted) throw new Error('已停止执行')
              const value = readReply(fallback, label, '站内')
              tabId = tab.id
              onTabFallback()
              return value
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : '站内通道不可用'
            throw new Error(`360 IPMS 后台连接中断，站内核验失败：${reason}`)
          }
        }
        return readReply(reply, label, '后台')
      } catch (error) {
        const delay = RETRY_DELAYS_MS[attempt]
        if (!retrySafe || delay === undefined || signal?.aborted ||
            (error instanceof Error && /登录|会话|参数|HTTP 4\d\d|主键|PRIMARY KEY|未找到|校验|标签页已变化|已停止/.test(error.message))) throw error
        await delayWithAbort(delay, signal)
      }
    }
  }
}

export type Qihu360Requester = ReturnType<typeof createQihu360Requester>
