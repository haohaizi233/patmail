import { CNIPA_HTTP_CHANNEL, CNIPA_INTERACTIVE_ORIGIN } from '../cnipa/session-contract'
import { isRecord } from '../shared/guards'

const MAX_BATCH_SIZE = 50
const REQUEST_TIMEOUT_MS = 25000

interface InPageFetchResult {
  ok: boolean
  httpStatus: number
  body: unknown
  observedAt: string
  error?: string
  code?: string
}

/**
 * 严格白名单只读执行函数：仅允许调用
 * `POST https://api.cponline.cnipa.gov.cn/zljffw/fycx/yjfywbl/listyjf-batchhdpage`。
 * 绝不返回 Authorization / Cookie / public-token。
 */
async function executeBatchPayableQueryInPage(
  applicationNumbers: string[],
  size: number,
  current: number,
): Promise<InPageFetchResult> {
  const observedAt = new Date().toISOString()
  if (location.origin !== 'https://interactive.cponline.cnipa.gov.cn') {
    return {
      ok: false,
      httpStatus: 0,
      body: null,
      observedAt,
      code: 'TARGET_CHANGED',
      error: '所选标签页不是专利缴费服务官方页面。',
    }
  }
  const rawTok = sessionStorage.getItem('public-token') || ''
  let tok = ''
  try {
    tok = rawTok ? String(JSON.parse(rawTok)) : ''
  } catch {
    tok = rawTok
  }
  if (!tok) {
    return {
      ok: false,
      httpStatus: 401,
      body: { code: 401, message: 'Not Authenticated' },
      observedAt,
      code: 'AUTH_REQUIRED',
      error: '缴费服务未登录或令牌缺失，请在浏览器重新登录。',
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const resp = await fetch('https://api.cponline.cnipa.gov.cn/zljffw/fycx/yjfywbl/listyjf-batchhdpage', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        Authorization: tok,
      },
      body: JSON.stringify({
        zhuanlisqhs: applicationNumbers,
        size,
        current,
      }),
      signal: controller.signal,
    })
    const text = await resp.text()
    let parsed: unknown = null
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
    return {
      ok: resp.ok,
      httpStatus: resp.status,
      body: parsed,
      observedAt,
    }
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      body: null,
      observedAt,
      code: 'NETWORK_ERROR',
      error: '请求 CNIPA 应缴费查询接口超时或网络中断。',
    }
  } finally {
    clearTimeout(timer)
  }
}

function isTrustedCaller(sender: chrome.runtime.MessageSender, extensionId: string): boolean {
  try {
    const url = new URL(sender.url ?? '')
    return sender.id === extensionId && url.protocol === 'chrome-extension:' && url.hostname === extensionId && url.pathname === '/app.html'
  } catch {
    return false
  }
}

export async function handleCnipaHttpMessage(
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  if (!isTrustedCaller(sender, chrome.runtime.id) || !isRecord(message) || message.channel !== CNIPA_HTTP_CHANNEL) {
    return { ok: false, code: 'INVALID_CALLER', error: 'CNIPA 查询通道调用方无效。' }
  }
  const operation = typeof message.operation === 'string' ? message.operation : ''
  if (operation !== 'query_batch_payable_fees') {
    return { ok: false, code: 'OPERATION_DENIED', error: '仅允许执行已登记的只读查询白名单操作。' }
  }
  const rawList = Array.isArray(message.applicationNumbers) ? message.applicationNumbers : []
  const applicationNumbers = rawList
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, MAX_BATCH_SIZE)

  if (applicationNumbers.length === 0) {
    return { ok: false, code: 'INVALID_INPUT', error: '申请号列表为空。' }
  }

  const size = Number.isSafeInteger(message.size) ? Math.min(Math.max(Number(message.size), 1), MAX_BATCH_SIZE) : 10
  const current = Number.isSafeInteger(message.current) ? Math.max(Number(message.current), 1) : 1

  try {
    let tabId = Number.isSafeInteger(message.tabId) && Number(message.tabId) >= 0 ? Number(message.tabId) : null
    if (tabId !== null) {
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      if (!tab?.url || !tab.url.startsWith(CNIPA_INTERACTIVE_ORIGIN)) tabId = null
    }
    if (tabId === null) {
      const tabs = await chrome.tabs.query({ url: `${CNIPA_INTERACTIVE_ORIGIN}/*` })
      const hit = tabs.find(t => Number.isSafeInteger(t.id))
      tabId = hit?.id ?? null
    }
    if (tabId === null) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        error: '未找到已打开的专利缴费服务标签页（interactive.cponline.cnipa.gov.cn），请先打开并登录。',
      }
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: executeBatchPayableQueryInPage,
      args: [applicationNumbers, size, current],
    })
    return (
      results[0]?.result ?? {
        ok: false,
        code: 'INJECTION_FAILED',
        error: '未收到 CNIPA 标签页执行结果。',
      }
    )
  } catch {
    return {
      ok: false,
      code: 'TAB_UNAVAILABLE',
      error: '无法连接 CNIPA 缴费服务标签页，请确认页面仍打开后重试。',
    }
  }
}
