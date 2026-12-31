import {
  CNIPA_CPQUERY_ORIGIN,
  CNIPA_HTTP_CHANNEL,
  CNIPA_INTERACTIVE_ORIGIN,
} from '../cnipa/session-contract'
import { isRecord } from '../shared/guards'
import { createSwObservedExecuteScript } from '../telemetry/network/sw-observer'
import { invalidateCnipaSessionCache } from './cnipa-session'

const MAX_BATCH_SIZE = 50
const cnipaHttpExec = createSwObservedExecuteScript(CNIPA_HTTP_CHANNEL)

interface InPageFetchResult {
  ok: boolean
  httpStatus: number
  body: unknown
  basicBody?: unknown
  retryAfterMs?: number | null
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
  const unwrapToken = (raw: string): string => {
    if (!raw) return ''
    let value = raw.trim()
    try {
      value = decodeURIComponent(value)
    } catch {
      // keep raw
    }
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === 'string') value = parsed
    } catch {
      value = value.replace(/^"|"$/g, '')
    }
    return value.trim()
  }
  const readCookieToken = (): string => {
    const parts = document.cookie ? document.cookie.split(';') : []
    for (const part of parts) {
      const trimmed = part.trim()
      if (trimmed.startsWith('public-token=')) {
        return unwrapToken(trimmed.slice('public-token='.length))
      }
    }
    return ''
  }
  const tok =
    unwrapToken(sessionStorage.getItem('public-token') || '') ||
    unwrapToken(localStorage.getItem('public-token') || '') ||
    readCookieToken()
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
  const timer = setTimeout(() => controller.abort(), 25000)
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
    const raRaw = resp.headers.get('Retry-After')
    let retryAfterMs: number | null = null
    if (raRaw) {
      const trimmed = raRaw.trim()
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const sec = Number(trimmed)
        if (Number.isFinite(sec) && sec > 0) retryAfterMs = Math.ceil(sec * 1000)
      } else {
        const dt = Date.parse(trimmed)
        if (Number.isFinite(dt) && dt > Date.now()) retryAfterMs = Math.ceil(dt - Date.now())
      }
    }
    return {
      ok: resp.ok,
      httpStatus: resp.status,
      body: parsed,
      retryAfterMs,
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

/**
 * 严格白名单只读执行函数：仅允许在 `cpquery.cponline.cnipa.gov.cn` 页面 MAIN world
 * 通过原生 `XMLHttpRequest` 调用 `POST /api/view/gn/fyxx`（以便 RuiShu 原生 XHR Hook 自动附带签名参数）。
 * 函数必须完全自包含，严禁引用任何模块级变量或函数，绝不返回 Token / Cookie。
 */
async function executeCpqueryFeeDetailInPage(applicationNumber: string): Promise<InPageFetchResult> {
  const observedAt = new Date().toISOString()
  if (location.origin !== 'https://cpquery.cponline.cnipa.gov.cn') {
    return {
      ok: false,
      httpStatus: 0,
      body: null,
      observedAt,
      code: 'TARGET_CHANGED',
      error: '所选标签页不是专利审查信息查询官方页面。',
    }
  }
  const token = localStorage.getItem('ACCESS_TOKEN') || sessionStorage.getItem('ACCESS_TOKEN') || ''
  const userId = localStorage.getItem('USER_ID') || sessionStorage.getItem('USER_ID') || ''
  const userType = localStorage.getItem('USER_TYPE') || sessionStorage.getItem('USER_TYPE') || ''

  const postXhr = (
    path: string,
  ): Promise<{ ok: boolean; status: number; parsed: unknown; retryAfterMs: number | null; error?: string }> =>
    new Promise(resolve => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', path, true)
      xhr.timeout = 25000
      xhr.withCredentials = true
      xhr.setRequestHeader('Accept', 'application/json, text/plain, */*')
      xhr.setRequestHeader('Content-Type', 'application/json;charset=UTF-8')
      if (token) {
        xhr.setRequestHeader('Authorization', token.startsWith('Bearer ') ? token : 'Bearer ' + token)
      }
      if (userId) xhr.setRequestHeader('userId', userId)
      if (userType) xhr.setRequestHeader('userType', userType)
      xhr.onreadystatechange = () => {
        if (xhr.readyState !== 4) return
        let parsed: unknown = null
        try {
          parsed = JSON.parse(xhr.responseText || '')
        } catch {
          parsed = null
        }
        const raRaw = xhr.getResponseHeader('Retry-After')
        let retryAfterMs: number | null = null
        if (raRaw) {
          const trimmed = raRaw.trim()
          if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
            const sec = Number(trimmed)
            if (Number.isFinite(sec) && sec > 0) retryAfterMs = Math.ceil(sec * 1000)
          } else {
            const dt = Date.parse(trimmed)
            if (Number.isFinite(dt) && dt > Date.now()) retryAfterMs = Math.ceil(dt - Date.now())
          }
        }
        resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, parsed, retryAfterMs })
      }
      xhr.ontimeout = () =>
        resolve({ ok: false, status: 0, parsed: null, retryAfterMs: null, error: '请求 CNIPA 审查信息查询超时。' })
      xhr.onerror = () =>
        resolve({ ok: false, status: 0, parsed: null, retryAfterMs: null, error: '请求 CNIPA 审查信息查询网络中断。' })
      xhr.send(JSON.stringify({ zhuanlisqh: applicationNumber }))
    })

  // 严格单次调用，不自动并发或连发 sqxx，交由上层令牌桶统一限速
  const fyxx = await postXhr('/api/view/gn/fyxx')
  return {
    ok: fyxx.ok,
    httpStatus: fyxx.status,
    body: fyxx.parsed,
    retryAfterMs: fyxx.retryAfterMs,
    observedAt,
    ...(fyxx.status === 0 ? { code: 'NETWORK_ERROR', error: fyxx.error || '请求 CNIPA 审查信息费用详情网络中断。' } : {}),
  }
}

/**
 * 严格白名单只读执行函数：仅调用 `POST /api/view/gn/sqxx`（独立受令牌桶限速）。
 */
async function executeCpqueryBasicInfoInPage(applicationNumber: string): Promise<InPageFetchResult> {
  const observedAt = new Date().toISOString()
  if (location.origin !== 'https://cpquery.cponline.cnipa.gov.cn') {
    return {
      ok: false,
      httpStatus: 0,
      body: null,
      observedAt,
      code: 'TARGET_CHANGED',
      error: '所选标签页不是专利审查信息查询官方页面。',
    }
  }
  const token = localStorage.getItem('ACCESS_TOKEN') || sessionStorage.getItem('ACCESS_TOKEN') || ''
  const userId = localStorage.getItem('USER_ID') || sessionStorage.getItem('USER_ID') || ''
  const userType = localStorage.getItem('USER_TYPE') || sessionStorage.getItem('USER_TYPE') || ''

  return await new Promise<InPageFetchResult>(resolve => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/view/gn/sqxx', true)
    xhr.timeout = 25000
    xhr.withCredentials = true
    xhr.setRequestHeader('Accept', 'application/json, text/plain, */*')
    xhr.setRequestHeader('Content-Type', 'application/json;charset=UTF-8')
    if (token) {
      xhr.setRequestHeader('Authorization', token.startsWith('Bearer ') ? token : 'Bearer ' + token)
    }
    if (userId) xhr.setRequestHeader('userId', userId)
    if (userType) xhr.setRequestHeader('userType', userType)
    xhr.onreadystatechange = () => {
      if (xhr.readyState !== 4) return
      let parsed: unknown = null
      try {
        parsed = JSON.parse(xhr.responseText || '')
      } catch {
        parsed = null
      }
      const raRaw = xhr.getResponseHeader('Retry-After')
      let retryAfterMs: number | null = null
      if (raRaw) {
        const trimmed = raRaw.trim()
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const sec = Number(trimmed)
          if (Number.isFinite(sec) && sec > 0) retryAfterMs = Math.ceil(sec * 1000)
        } else {
          const dt = Date.parse(trimmed)
          if (Number.isFinite(dt) && dt > Date.now()) retryAfterMs = Math.ceil(dt - Date.now())
        }
      }
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        httpStatus: xhr.status,
        body: parsed,
        retryAfterMs,
        observedAt,
      })
    }
    xhr.ontimeout = () =>
      resolve({ ok: false, httpStatus: 0, body: null, retryAfterMs: null, observedAt, code: 'NETWORK_ERROR', error: '请求 CNIPA 著录项目超时。' })
    xhr.onerror = () =>
      resolve({ ok: false, httpStatus: 0, body: null, retryAfterMs: null, observedAt, code: 'NETWORK_ERROR', error: '请求 CNIPA 著录项目网络中断。' })
    xhr.send(JSON.stringify({ zhuanlisqh: applicationNumber }))
  })
}

/**
 * 严格白名单只读执行函数：仅允许在 `interactive.cponline.cnipa.gov.cn` 页面调用
 * `POST https://api.cponline.cnipa.gov.cn/zlswfw/fjba/fjbagzcx/list`（费减备案公共查询）。
 * 绝不返回 Authorization / Cookie / public-token。
 */
async function executeFeeReductionFilingQueryInPage(
  filerName: string,
  idNumber: string,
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
      error: '所选标签页不是专利业务办理系统官方页面。',
    }
  }
  const unwrapToken = (raw: string): string => {
    if (!raw) return ''
    let value = raw.trim()
    try {
      value = decodeURIComponent(value)
    } catch {
      // keep raw
    }
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === 'string') value = parsed
    } catch {
      value = value.replace(/^"|"$/g, '')
    }
    return value.trim()
  }
  const readCookieToken = (): string => {
    const parts = document.cookie ? document.cookie.split(';') : []
    for (const part of parts) {
      const trimmed = part.trim()
      if (trimmed.startsWith('public-token=')) {
        return unwrapToken(trimmed.slice('public-token='.length))
      }
    }
    return ''
  }
  const tok =
    unwrapToken(sessionStorage.getItem('public-token') || '') ||
    unwrapToken(localStorage.getItem('public-token') || '') ||
    readCookieToken()
  if (!tok) {
    return {
      ok: false,
      httpStatus: 401,
      body: { code: 401, message: 'Not Authenticated' },
      observedAt,
      code: 'AUTH_REQUIRED',
      error: '专利业务办理系统未登录或令牌缺失，请在浏览器重新登录。',
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25000)
  try {
    const resp = await fetch('https://api.cponline.cnipa.gov.cn/zlswfw/fjba/fjbagzcx/list', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        Authorization: tok,
      },
      body: JSON.stringify({
        beianrmc: filerName,
        zhengjianhm: idNumber,
        current,
        size,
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
    const raRaw = resp.headers.get('Retry-After')
    let retryAfterMs: number | null = null
    if (raRaw) {
      const trimmed = raRaw.trim()
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const sec = Number(trimmed)
        if (Number.isFinite(sec) && sec > 0) retryAfterMs = Math.ceil(sec * 1000)
      } else {
        const dt = Date.parse(trimmed)
        if (Number.isFinite(dt) && dt > Date.now()) retryAfterMs = Math.ceil(dt - Date.now())
      }
    }
    return {
      ok: resp.ok,
      httpStatus: resp.status,
      body: parsed,
      retryAfterMs,
      observedAt,
    }
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      body: null,
      observedAt,
      code: 'NETWORK_ERROR',
      error: '请求 CNIPA 费减备案公共查询超时或网络中断。',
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

function isRetryableTabPayload(payload: unknown): boolean {
  if (!isRecord(payload)) return false
  return payload.code === 'TARGET_CHANGED' || payload.code === 'AUTH_REQUIRED' || payload.httpStatus === 401
}

export async function handleCnipaHttpMessage(
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  if (!isTrustedCaller(sender, chrome.runtime.id) || !isRecord(message) || message.channel !== CNIPA_HTTP_CHANNEL) {
    return { ok: false, code: 'INVALID_CALLER', error: 'CNIPA 查询通道调用方无效。' }
  }
  const operation = typeof message.operation === 'string' ? message.operation : ''
  if (operation === 'query_cpquery_fee_detail' || operation === 'query_cpquery_basic_info') {
    const appNo = typeof message.applicationNumber === 'string' ? message.applicationNumber.trim() : ''
    if (!appNo) {
      return { ok: false, code: 'INVALID_INPUT', error: '申请号为空。' }
    }
    const targetFunc = operation === 'query_cpquery_basic_info' ? executeCpqueryBasicInfoInPage : executeCpqueryFeeDetailInPage
    try {
      const candidates: number[] = []
      if (Number.isSafeInteger(message.tabId) && Number(message.tabId) >= 0) {
        const requested = Number(message.tabId)
        const tab = await chrome.tabs.get(requested).catch(() => null)
        if (tab?.url && tab.url.startsWith(CNIPA_CPQUERY_ORIGIN)) candidates.push(requested)
      }
      const allTabs = await chrome.tabs.query({ url: `${CNIPA_CPQUERY_ORIGIN}/*` })
      for (const tab of allTabs) {
        if (Number.isSafeInteger(tab.id) && !candidates.includes(tab.id!)) {
          candidates.push(tab.id!)
        }
      }
      if (candidates.length === 0) {
        return {
          ok: false,
          code: 'AUTH_REQUIRED',
          error: '未找到已打开的专利审查信息查询标签页（cpquery.cponline.cnipa.gov.cn），请先打开并登录。',
        }
      }
      let fallbackPayload: unknown = null
      for (const tabId of candidates) {
        try {
          const results = await cnipaHttpExec({
            target: { tabId, frameIds: [0] },
            world: 'MAIN',
            func: targetFunc,
            args: [appNo],
          })
          const payload = results[0]?.result
          if (!payload) continue
          if (isRetryableTabPayload(payload)) {
            fallbackPayload = fallbackPayload ?? payload
            continue
          }
          return payload
        } catch {
          // 单个标签页可能已关闭/休眠，继续尝试下一个可用标签页
        }
      }
      if (fallbackPayload) {
        if (isRecord(fallbackPayload) && (fallbackPayload.httpStatus === 401 || fallbackPayload.code === 'AUTH_REQUIRED')) {
          invalidateCnipaSessionCache('cpquery')
        }
        return fallbackPayload
      }
      return {
        ok: false,
        code: 'TAB_UNAVAILABLE',
        error: '所有 CNIPA 审查信息查询标签页均无法注入执行，请刷新官方页面后重试。',
      }
    } catch {
      return {
        ok: false,
        code: 'TAB_UNAVAILABLE',
        error: '无法连接 CNIPA 审查信息查询标签页，请确认页面仍打开后重试。',
      }
    }
  }

  if (operation === 'query_fee_reduction_filing') {
    const filerName = typeof message.filerName === 'string' ? message.filerName.trim() : ''
    const idNumber = typeof message.idNumber === 'string' ? message.idNumber.trim() : ''
    if (!filerName || !idNumber) {
      return { ok: false, code: 'INVALID_INPUT', error: '备案人名称与备案证件号码均为必填。' }
    }
    const size = Number.isSafeInteger(message.size) ? Math.min(Math.max(Number(message.size), 1), 100) : 20
    const current = Number.isSafeInteger(message.current) ? Math.max(Number(message.current), 1) : 1
    try {
      const candidates: number[] = []
      if (Number.isSafeInteger(message.tabId) && Number(message.tabId) >= 0) {
        const requested = Number(message.tabId)
        const tab = await chrome.tabs.get(requested).catch(() => null)
        if (tab?.url && tab.url.startsWith(CNIPA_INTERACTIVE_ORIGIN)) candidates.push(requested)
      }
      const allTabs = await chrome.tabs.query({ url: `${CNIPA_INTERACTIVE_ORIGIN}/*` })
      for (const tab of allTabs) {
        if (Number.isSafeInteger(tab.id) && !candidates.includes(tab.id!)) {
          candidates.push(tab.id!)
        }
      }
      if (candidates.length === 0) {
        return {
          ok: false,
          code: 'AUTH_REQUIRED',
          error: '未找到已打开的专利业务办理系统标签页（interactive.cponline.cnipa.gov.cn），请先打开并登录。',
        }
      }
      let fallbackPayload: unknown = null
      for (const tabId of candidates) {
        try {
          const results = await cnipaHttpExec({
            target: { tabId, frameIds: [0] },
            world: 'MAIN',
            func: executeFeeReductionFilingQueryInPage,
            args: [filerName, idNumber, size, current],
          })
          const payload = results[0]?.result
          if (!payload) continue
          if (isRetryableTabPayload(payload)) {
            fallbackPayload = fallbackPayload ?? payload
            continue
          }
          return payload
        } catch {
          // 继续尝试下一个可用标签页
        }
      }
      if (fallbackPayload) {
        if (isRecord(fallbackPayload) && (fallbackPayload.httpStatus === 401 || fallbackPayload.code === 'AUTH_REQUIRED')) {
          invalidateCnipaSessionCache('interactive')
        }
        return fallbackPayload
      }
      return {
        ok: false,
        code: 'TAB_UNAVAILABLE',
        error: '所有专利业务办理系统标签页均无法注入执行，请刷新官方页面后重试。',
      }
    } catch {
      return {
        ok: false,
        code: 'TAB_UNAVAILABLE',
        error: '无法连接专利业务办理系统标签页，请确认页面仍打开后重试。',
      }
    }
  }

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
    const candidates: number[] = []
    if (Number.isSafeInteger(message.tabId) && Number(message.tabId) >= 0) {
      const requested = Number(message.tabId)
      const tab = await chrome.tabs.get(requested).catch(() => null)
      if (tab?.url && tab.url.startsWith(CNIPA_INTERACTIVE_ORIGIN)) candidates.push(requested)
    }
    const allTabs = await chrome.tabs.query({ url: `${CNIPA_INTERACTIVE_ORIGIN}/*` })
    for (const tab of allTabs) {
      if (Number.isSafeInteger(tab.id) && !candidates.includes(tab.id!)) {
        candidates.push(tab.id!)
      }
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        error: '未找到已打开的专利缴费服务标签页（interactive.cponline.cnipa.gov.cn），请先打开并登录。',
      }
    }
    let fallbackPayload: unknown = null
    for (const tabId of candidates) {
      try {
        const results = await cnipaHttpExec({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: executeBatchPayableQueryInPage,
          args: [applicationNumbers, size, current],
        })
        const payload = results[0]?.result
        if (!payload) continue
        if (isRetryableTabPayload(payload)) {
          fallbackPayload = fallbackPayload ?? payload
          continue
        }
        return payload
      } catch {
        // 单个标签页可能已关闭/休眠，继续尝试下一个可用标签页
      }
    }
    if (fallbackPayload) {
      if (isRecord(fallbackPayload) && (fallbackPayload.httpStatus === 401 || fallbackPayload.code === 'AUTH_REQUIRED')) {
        invalidateCnipaSessionCache('interactive')
      }
      return fallbackPayload
    }
    return {
      ok: false,
      code: 'TAB_UNAVAILABLE',
      error: '所有 CNIPA 缴费服务标签页均无法注入执行，请刷新官方页面后重试。',
    }
  } catch {
    return {
      ok: false,
      code: 'TAB_UNAVAILABLE',
      error: '无法连接 CNIPA 缴费服务标签页，请确认页面仍打开后重试。',
    }
  }
}
