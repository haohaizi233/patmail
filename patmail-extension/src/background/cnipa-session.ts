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
    return { authenticated: false, status: 'unavailable', message: '标签页不在专利缴费服务域名下。' }
  }
  const rawTok = sessionStorage.getItem('public-token') || ''
  let tok = ''
  try {
    tok = rawTok ? String(JSON.parse(rawTok)) : ''
  } catch {
    tok = rawTok
  }
  if (!tok) {
    return { authenticated: false, status: 'auth_required', message: '缴费服务尚未获取登录令牌，请刷新或重新登录。' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  try {
    const resp = await fetch('https://api.cponline.cnipa.gov.cn/zljffw/common/get/getcurrentuser', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { Authorization: tok },
      signal: controller.signal,
    })
    if (resp.status === 401 || resp.status === 403) {
      return { authenticated: false, status: 'auth_required', message: '缴费服务登录已失效，请重新登录。' }
    }
    if (!resp.ok) {
      return { authenticated: false, status: 'unavailable', message: `缴费服务探测暂不可用（HTTP ${resp.status}）。` }
    }
    const json = (await resp.json().catch(() => null)) as { code?: number; result?: { yonghuzcxm?: string } } | null
    if (!json || json.code !== 200) {
      return { authenticated: false, status: 'unauthenticated', message: '缴费服务会话未通过核验。' }
    }
    return {
      authenticated: true,
      status: 'authenticated',
      message: '专利缴费服务已连接',
      ...(typeof json.result?.yonghuzcxm === 'string' && json.result.yonghuzcxm.trim()
        ? { displayName: json.result.yonghuzcxm.trim() }
        : {}),
    }
  } catch {
    return { authenticated: false, status: 'unavailable', message: '缴费服务探测超时或网络异常。' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 在已绑定的 CNIPA cpquery 标签页内执行只读会话探测。
 * 绝不回传 ACCESS_TOKEN 或 Cookie。
 */
export async function probeCpquerySessionInPage(): Promise<ProbeResult> {
  if (location.origin !== 'https://cpquery.cponline.cnipa.gov.cn') {
    return { authenticated: false, status: 'unavailable', message: '标签页不在审查信息查询域名下。' }
  }
  const token = localStorage.getItem('ACCESS_TOKEN') || ''
  if (!token) {
    return { authenticated: false, status: 'auth_required', message: '审查信息查询尚未获取登录令牌，请重新登录。' }
  }
  const userId = localStorage.getItem('USER_ID') || ''
  const userType = localStorage.getItem('USER_TYPE') || ''
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
  if (userId) headers.userId = userId
  if (userType) headers.userType = userType

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  try {
    const resp = await fetch(`/connect/user?_=${Date.now()}`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers,
      signal: controller.signal,
    })
    if (resp.status === 401 || resp.status === 403) {
      return { authenticated: false, status: 'auth_required', message: '审查信息查询登录已失效，请重新登录。' }
    }
    if (!resp.ok) {
      return { authenticated: false, status: 'unavailable', message: `审查信息查询探测暂不可用（HTTP ${resp.status}）。` }
    }
    const json = (await resp.json().catch(() => null)) as { code?: number; data?: { name?: string; userName?: string } } | null
    if (!json || json.code !== 200) {
      return { authenticated: false, status: 'unauthenticated', message: '审查信息查询会话未通过核验。' }
    }
    const name = typeof json.data?.userName === 'string'
      ? json.data.userName.trim()
      : typeof json.data?.name === 'string'
        ? json.data.name.trim()
        : undefined
    return {
      authenticated: true,
      status: 'authenticated',
      message: '审查信息查询已连接',
      ...(name ? { displayName: name } : {}),
    }
  } catch {
    return { authenticated: false, status: 'unavailable', message: '审查信息查询探测超时或网络异常。' }
  } finally {
    clearTimeout(timer)
  }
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
      const interactiveTab = cnipaTabs.find(t => t.subsystem === 'interactive' && t.url.startsWith(CNIPA_INTERACTIVE_ORIGIN))
      const cpqueryTab = cnipaTabs.find(t => t.subsystem === 'cpquery' && t.url.startsWith(CNIPA_CPQUERY_ORIGIN))

      const interactive: CnipaSessionState = interactiveTab
        ? await cnipaSessionExec({
              target: { tabId: interactiveTab.id, frameIds: [0] },
              world: 'MAIN',
              func: probeInteractiveSessionInPage,
            })
            .then(results => {
              const probe = results[0]?.result
              const documentId = results[0]?.documentId
              return {
                subsystem: 'interactive' as const,
                authenticated: probe?.authenticated === true,
                tabId: interactiveTab.id,
                title: interactiveTab.title,
                ...(documentId ? { documentId } : {}),
                ...(probe?.displayName ? { displayName: probe.displayName } : {}),
                status: probe?.status ?? 'unavailable',
                message: probe?.message ?? '无法读取专利缴费服务状态。',
                verifiedAt: Date.now(),
              }
            })
            .catch(() => emptySession('interactive', '无法检测专利缴费服务标签页，请刷新该页面后重试。'))
        : emptySession('interactive', '未检测到已打开的专利缴费服务标签页（interactive.cponline.cnipa.gov.cn）。')

      const cpquery: CnipaSessionState = cpqueryTab
        ? await cnipaSessionExec({
              target: { tabId: cpqueryTab.id, frameIds: [0] },
              world: 'MAIN',
              func: probeCpquerySessionInPage,
            })
            .then(results => {
              const probe = results[0]?.result
              const documentId = results[0]?.documentId
              return {
                subsystem: 'cpquery' as const,
                authenticated: probe?.authenticated === true,
                tabId: cpqueryTab.id,
                title: cpqueryTab.title,
                ...(documentId ? { documentId } : {}),
                ...(probe?.displayName ? { displayName: probe.displayName } : {}),
                status: probe?.status ?? 'unavailable',
                message: probe?.message ?? '无法读取审查信息查询状态。',
                verifiedAt: Date.now(),
              }
            })
            .catch(() => emptySession('cpquery', '无法检测审查信息查询标签页，请刷新该页面后重试。'))
        : emptySession('cpquery', '未检测到已打开的审查信息查询标签页（cpquery.cponline.cnipa.gov.cn）。')

      return { ok: true, sessions: { interactive, cpquery } }
    }

    return { ok: false, error: `不支持的 CNIPA 会话操作：${action}` }
  } catch {
    return { ok: false, error: '连接 CNIPA 标签页失败，请确认官方页面已打开。' }
  }
}
