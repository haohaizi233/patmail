import {
  CNIPA_CPQUERY_HOME_URL,
  CNIPA_CPQUERY_ORIGIN,
  CNIPA_FEE_PAGE_URL,
  CNIPA_INTERACTIVE_ORIGIN,
  CNIPA_SESSION_CHANNEL,
  classifyCnipaOrigin,
  type CnipaSessionState,
  type CnipaTabInfo,
} from '../cnipa/session-contract'
import { isRecord } from '../shared/guards'
import { createSwObservedExecuteScript } from '../telemetry/network/sw-observer'

const cnipaSessionExec = createSwObservedExecuteScript(CNIPA_SESSION_CHANNEL)

interface ProbeResult {
  authenticated: boolean
  status: CnipaSessionState['status']
  message: string
  displayName?: string
}

/**
 * 在已绑定的 CNIPA interactive 标签页的隔离/主世界内执行只读会话探测。
 * 绝不向扩展后台或日志回传 public-token 或 Cookie。
 */
export async function probeInteractiveSessionInPage(): Promise<ProbeResult> {
  if (location.origin !== 'https://interactive.cponline.cnipa.gov.cn') {
    return { authenticated: false, status: 'unavailable', message: '标签页不在专利业务办理系统域名下。' }
  }
  const rawTok = sessionStorage.getItem('public-token') || localStorage.getItem('public-token') || ''
  let tok = ''
  try {
    tok = rawTok ? String(JSON.parse(rawTok)) : ''
  } catch {
    tok = rawTok
  }
  if (!tok) {
    return { authenticated: false, status: 'auth_required', message: '专利业务办理系统尚未获取登录令牌，请刷新或重新登录。' }
  }
  const probeEndpoints = [
    'https://api.cponline.cnipa.gov.cn/current/userinfo',
    'https://api.cponline.cnipa.gov.cn/zljffw/common/get/getcurrentuser',
  ]
  let sawAuthError = false
  let lastHttpStatus = 0
  for (const endpoint of probeEndpoints) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10000)
    try {
      const resp = await fetch(endpoint, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: { Authorization: tok },
        signal: controller.signal,
      })
      lastHttpStatus = resp.status
      if (resp.status === 401 || resp.status === 403) {
        sawAuthError = true
        continue
      }
      if (!resp.ok) continue
      const json = (await resp.json().catch(() => null)) as {
        code?: number
        result?: { username?: string; yonghuzcxm?: string; account?: string }
      } | null
      if (!json || json.code !== 200) continue
      const displayName = [json.result?.username, json.result?.yonghuzcxm, json.result?.account]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
        ?.trim()
      return {
        authenticated: true,
        status: 'authenticated',
        message: '专利业务办理系统已连接',
        ...(displayName ? { displayName } : {}),
      }
    } catch {
      // 尝试下一个兜底探测地址
    } finally {
      clearTimeout(timer)
    }
  }
  if (sawAuthError) {
    return { authenticated: false, status: 'auth_required', message: '专利业务办理系统登录已失效，请重新登录。' }
  }
  if (lastHttpStatus > 0) {
    return { authenticated: false, status: 'unavailable', message: `专利业务办理系统探测暂不可用（HTTP ${lastHttpStatus}）。` }
  }
  return { authenticated: false, status: 'unavailable', message: '专利业务办理系统探测超时或网络异常。' }
}

/**
 * 在已绑定的 CNIPA cpquery 标签页内通过原生 XMLHttpRequest 执行只读会话探测
 * （让 RuiShu 原生 XHR Hook 自动附带签名参数）。兼容纯 Cookie 会话兜底。
 * 绝不回传 ACCESS_TOKEN 或 Cookie。
 */
export async function probeCpquerySessionInPage(): Promise<ProbeResult> {
  if (location.origin !== 'https://cpquery.cponline.cnipa.gov.cn') {
    return { authenticated: false, status: 'unavailable', message: '标签页不在审查信息查询域名下。' }
  }
  const token = localStorage.getItem('ACCESS_TOKEN') || sessionStorage.getItem('ACCESS_TOKEN') || ''
  const userId = localStorage.getItem('USER_ID') || sessionStorage.getItem('USER_ID') || ''
  const userType = localStorage.getItem('USER_TYPE') || sessionStorage.getItem('USER_TYPE') || ''
  const cachedName = localStorage.getItem('USER_NAME') || sessionStorage.getItem('USER_NAME') || ''

  return await new Promise<ProbeResult>(resolve => {
    const xhr = new XMLHttpRequest()
    xhr.open('GET', `/connect/user?_=${Date.now()}`, true)
    xhr.timeout = 12000
    xhr.withCredentials = true
    xhr.setRequestHeader('Accept', 'application/json, text/plain, */*')
    if (token) {
      xhr.setRequestHeader('Authorization', token.startsWith('Bearer ') ? token : `Bearer ${token}`)
    }
    if (userId) xhr.setRequestHeader('userId', userId)
    if (userType) xhr.setRequestHeader('userType', userType)

    xhr.onreadystatechange = () => {
      if (xhr.readyState !== 4) return
      if (xhr.status === 401 || xhr.status === 403) {
        resolve({ authenticated: false, status: 'auth_required', message: '审查信息查询登录已失效，请重新登录。' })
        return
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        resolve({
          authenticated: false,
          status: xhr.status === 0 ? 'unavailable' : token ? 'unavailable' : 'auth_required',
          message:
            xhr.status === 0
              ? '审查信息查询探测超时或网络异常。'
              : `审查信息查询探测暂不可用（HTTP ${xhr.status}）。`,
        })
        return
      }
      let json: { code?: number; data?: { username?: string; name?: string; userName?: string } } | null = null
      try {
        json = JSON.parse(xhr.responseText || '') as {
          code?: number
          data?: { username?: string; name?: string; userName?: string }
        }
      } catch {
        json = null
      }
      if (!json || json.code !== 200) {
        resolve({ authenticated: false, status: token ? 'unauthenticated' : 'auth_required', message: '审查信息查询会话未通过核验，请重新登录。' })
        return
      }
      const name = [json.data?.username, json.data?.userName, json.data?.name, cachedName]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
        ?.trim()
      resolve({
        authenticated: true,
        status: 'authenticated',
        message: '审查信息查询已连接',
        ...(name ? { displayName: name } : {}),
      })
    }
    xhr.ontimeout = () => {
      resolve({ authenticated: false, status: 'unavailable', message: '审查信息查询探测超时，请刷新官方页面后重试。' })
    }
    xhr.onerror = () => {
      resolve({ authenticated: false, status: 'unavailable', message: '审查信息查询探测网络异常。' })
    }
    xhr.send()
  })
}

function isTrustedExtensionPage(sender: chrome.runtime.MessageSender, extensionId: string): boolean {
  try {
    const url = new URL(sender.url ?? '')
    return sender.id === extensionId && url.protocol === 'chrome-extension:' && url.hostname === extensionId && url.pathname === '/app.html'
  } catch {
    return false
  }
}

function emptySession(subsystem: CnipaSessionState['subsystem'], message: string): CnipaSessionState {
  return {
    subsystem,
    authenticated: false,
    tabId: null,
    title: subsystem === 'interactive' ? '专利缴费服务' : '专利审查信息查询',
    status: 'unbound',
    message,
    verifiedAt: Date.now(),
  }
}

export async function handleCnipaSessionMessage(
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  if (!isTrustedExtensionPage(sender, chrome.runtime.id) || !isRecord(message) || message.channel !== CNIPA_SESSION_CHANNEL) {
    return { ok: false, error: 'CNIPA 会话调用方无效。' }
  }
  const action = typeof message.action === 'string' ? message.action : ''
  try {
    const allTabs = await chrome.tabs.query({})
    const cnipaTabs: CnipaTabInfo[] = []
    for (const tab of allTabs) {
      if (!Number.isSafeInteger(tab.id) || !tab.url) continue
      const subsystem = classifyCnipaOrigin(tab.url)
      if (!subsystem) continue
      cnipaTabs.push({
        id: tab.id!,
        title: tab.title || 'CNIPA',
        subsystem,
        url: tab.url,
      })
    }

    if (action === 'listTabs') {
      return { ok: true, tabs: cnipaTabs }
    }

    if (action === 'open') {
      const target = message.target === 'cpquery' ? 'cpquery' : 'interactive'
      await chrome.tabs.create({
        url: target === 'cpquery' ? CNIPA_CPQUERY_HOME_URL : CNIPA_FEE_PAGE_URL,
      })
      return { ok: true }
    }

    if (action === 'verify') {
      const interactiveTabs = cnipaTabs.filter(t => t.subsystem === 'interactive' && t.url.startsWith(CNIPA_INTERACTIVE_ORIGIN))
      const cpqueryTabs = cnipaTabs.filter(t => t.subsystem === 'cpquery' && t.url.startsWith(CNIPA_CPQUERY_ORIGIN))

      const probeFirstAuthenticated = async (
        tabs: CnipaTabInfo[],
        subsystem: CnipaSessionState['subsystem'],
        probeFunc: () => Promise<ProbeResult>,
        missingMsg: string,
        errorMsg: string,
      ): Promise<CnipaSessionState> => {
        if (tabs.length === 0) return emptySession(subsystem, missingMsg)
        let firstFallback: CnipaSessionState | null = null
        for (const tab of tabs) {
          const state: CnipaSessionState = await cnipaSessionExec({
            target: { tabId: tab.id, frameIds: [0] },
            world: 'MAIN',
            func: probeFunc,
          })
            .then(results => {
              const probe = results[0]?.result
              const documentId = results[0]?.documentId
              return {
                subsystem,
                authenticated: probe?.authenticated === true,
                tabId: tab.id,
                title: tab.title,
                ...(documentId ? { documentId } : {}),
                ...(probe?.displayName ? { displayName: probe.displayName } : {}),
                status: probe?.status ?? 'unavailable',
                message: probe?.message ?? errorMsg,
                verifiedAt: Date.now(),
              }
            })
            .catch(() => emptySession(subsystem, errorMsg))
          if (state.authenticated) return state
          if (!firstFallback) firstFallback = state
        }
        return firstFallback ?? emptySession(subsystem, missingMsg)
      }

      const [interactive, cpquery] = await Promise.all([
        probeFirstAuthenticated(
          interactiveTabs,
          'interactive',
          probeInteractiveSessionInPage,
          '未检测到已打开的专利业务办理系统标签页（interactive.cponline.cnipa.gov.cn）。',
          '无法检测专利业务办理系统标签页，请刷新该页面后重试。',
        ),
        probeFirstAuthenticated(
          cpqueryTabs,
          'cpquery',
          probeCpquerySessionInPage,
          '未检测到已打开的审查信息查询标签页（cpquery.cponline.cnipa.gov.cn）。',
          '无法检测审查信息查询标签页，请刷新该页面后重试。',
        ),
      ])

      return { ok: true, sessions: { interactive, cpquery } }
    }

    return { ok: false, error: `不支持的 CNIPA 会话操作：${action}` }
  } catch {
    return { ok: false, error: '连接 CNIPA 标签页失败，请确认官方页面已打开。' }
  }
}
