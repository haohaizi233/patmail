import {
  CNIPA_CPQUERY_HOME_URL,
  CNIPA_CPQUERY_ORIGIN,
  CNIPA_FEE_PAGE_URL,
  CNIPA_INTERACTIVE_ORIGIN,
  CNIPA_SESSION_CHANNEL,
  classifyCnipaOrigin,
  type CnipaProbeErrorKind,
  type CnipaSessionState,
  type CnipaSubsystem,
  type CnipaTabInfo,
} from '../cnipa/session-contract'
import { isRecord } from '../shared/guards'
import { createSwObservedExecuteScript } from '../telemetry/network/sw-observer'

const cnipaSessionExec = createSwObservedExecuteScript(CNIPA_SESSION_CHANNEL)

export const CNIPA_SESSION_CACHE_TTL_MS = 2 * 60 * 1000
export const CNIPA_SESSION_STALE_GRACE_MS = 15 * 60 * 1000
export const CNIPA_JWT_SAFETY_MARGIN_MS = 60 * 1000

const sessionCache = new Map<CnipaSubsystem, CnipaSessionState>()
let inFlightVerify: Promise<{ interactive: CnipaSessionState; cpquery: CnipaSessionState }> | null = null

export function invalidateCnipaSessionCache(subsystem?: CnipaSubsystem): void {
  if (subsystem) {
    sessionCache.delete(subsystem)
  } else {
    sessionCache.clear()
  }
}

export interface ProbeResult {
  authenticated: boolean
  status: CnipaSessionState['status']
  message: string
  displayName?: string
  reachable?: boolean
  tokenExpiresAt?: number | null
  errorKind?: CnipaProbeErrorKind
}

/**
 * 纯函数：从 `public-token` 的原始存储值或 Cookie 值中剥离 URL 编码与 JSON 引号。
 * 供单测与文档校验；页面注入函数内部保持自包含实现。
 */
export function unwrapPublicTokenValue(raw: string): string {
  if (!raw) return ''
  let value = raw.trim()
  try {
    value = decodeURIComponent(value)
  } catch {
    // 非合法 percent-encoding 时保留原值
  }
  try {
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed === 'string') value = parsed
  } catch {
    value = value.replace(/^"|"$/g, '')
  }
  return value.trim()
}

/**
 * 纯函数：仅解析 JWT 的数字过期时间戳（毫秒），绝不返回令牌或身份声明。
 */
export function parseJwtExpiryMs(rawToken: string): number | null {
  if (!rawToken) return null
  const cleaned = rawToken.trim().replace(/^Bearer\s+/i, '').replace(/^"|"$/g, '')
  const parts = cleaned.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const decoded = atob(padded)
    const payload = JSON.parse(decoded) as { exp?: unknown }
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
      return Math.round(payload.exp * 1000)
    }
    return null
  } catch {
    return null
  }
}

/**
 * 纯函数：将单次远端探测结果与既有缓存/本地 JWT 有效期结合，
 * 确保瞬时超时不把有效登录态误报为「未连接」，而真实 401/403 立即失效。
 */
export function resolveCnipaProbeOutcome(options: {
  subsystem: CnipaSubsystem
  tab: CnipaTabInfo
  documentId?: string
  probe: ProbeResult | undefined
  previous: CnipaSessionState | undefined
  errorMsg: string
  now: number
}): CnipaSessionState {
  const { subsystem, tab, documentId, probe, previous, errorMsg, now } = options
  const sameTab = Boolean(previous && previous.tabId === tab.id)
  const freshPrevious =
    sameTab && previous?.authenticated && now - previous.verifiedAt <= CNIPA_SESSION_STALE_GRACE_MS
      ? previous
      : null

  if (probe?.authenticated === true) {
    return {
      subsystem,
      authenticated: true,
      tabId: tab.id,
      title: tab.title,
      ...(documentId ? { documentId } : {}),
      ...(probe.displayName ? { displayName: probe.displayName } : {}),
      status: 'authenticated',
      message: probe.message,
      verifiedAt: now,
      tabOpen: true,
      reachable: true,
      stale: false,
      credentialSource: 'remote',
      ...(probe.tokenExpiresAt !== undefined ? { tokenExpiresAt: probe.tokenExpiresAt } : {}),
    }
  }

  // 真实认证失效（401/403/令牌缺失/明确未通过）：绝不使用缓存或本地 JWT 兜底
  const isHardAuthFailure = probe?.status === 'auth_required' || probe?.errorKind === 'auth'
  if (isHardAuthFailure) {
    return {
      subsystem,
      authenticated: false,
      tabId: tab.id,
      title: tab.title,
      ...(documentId ? { documentId } : {}),
      status: 'auth_required',
      message: probe?.message || errorMsg,
      verifiedAt: now,
      tabOpen: true,
      reachable: probe?.reachable ?? true,
      stale: false,
      credentialSource: 'remote',
      ...(probe?.tokenExpiresAt !== undefined ? { tokenExpiresAt: probe.tokenExpiresAt } : {}),
      probeErrorKind: 'auth',
    }
  }

  const isTransientFailure =
    !probe || probe.errorKind === 'timeout' || probe.errorKind === 'network'

  if (isTransientFailure) {
    const label = subsystem === 'interactive' ? '专利业务办理系统' : '审查信息查询'
    const tokenExp = probe?.tokenExpiresAt ?? (sameTab ? previous?.tokenExpiresAt : null) ?? null
    const hasValidLocalJwt =
      subsystem === 'cpquery' && typeof tokenExp === 'number' && tokenExp > now + CNIPA_JWT_SAFETY_MARGIN_MS

    if (freshPrevious || hasValidLocalJwt) {
      const displayName = probe?.displayName || freshPrevious?.displayName
      return {
        subsystem,
        authenticated: true,
        tabId: tab.id,
        title: tab.title,
        ...(documentId ? { documentId } : freshPrevious?.documentId ? { documentId: freshPrevious.documentId } : {}),
        ...(displayName ? { displayName } : {}),
        status: 'authenticated',
        message: `${label}响应较慢，暂保留当前有效会话（可点击刷新重测）。`,
        verifiedAt: freshPrevious?.verifiedAt ?? now,
        tabOpen: true,
        reachable: false,
        stale: true,
        credentialSource: freshPrevious ? 'cache' : 'jwt_local',
        ...(tokenExp !== null ? { tokenExpiresAt: tokenExp } : {}),
        probeErrorKind: probe?.errorKind ?? 'timeout',
      }
    }
  }

  return {
    subsystem,
    authenticated: false,
    tabId: tab.id,
    title: tab.title,
    ...(documentId ? { documentId } : {}),
    status: probe?.status ?? 'unavailable',
    message: probe?.message ?? errorMsg,
    verifiedAt: now,
    tabOpen: true,
    reachable: probe?.reachable ?? false,
    stale: false,
    ...(probe?.tokenExpiresAt !== undefined ? { tokenExpiresAt: probe.tokenExpiresAt } : {}),
    probeErrorKind: probe?.errorKind ?? 'network',
  }
}

/**
 * 纯函数：为两个共享同一 CNIPA SSO 会话的子系统建立账号关联提示。
 * 注意：绝不把已关闭标签页的 `authenticated` 伪造为 `true`，确保业务请求诚实校验通道可用性。
 */
export function applySharedAccountContext(
  interactive: CnipaSessionState,
  cpquery: CnipaSessionState,
): { interactive: CnipaSessionState; cpquery: CnipaSessionState } {
  const link = (self: CnipaSessionState, sibling: CnipaSessionState): CnipaSessionState => {
    if (self.authenticated || !sibling.authenticated) return self
    const sharedName = sibling.displayName || sibling.sharedDisplayName
    const who = sharedName ? `（${sharedName}）` : ''
    const pageLabel = self.subsystem === 'interactive' ? '业务页' : '查询页'
    const message =
      self.probeErrorKind === 'challenge'
        ? `共享 CNIPA 账号仍在线${who}；刷新${pageLabel}完成安全校验即可恢复。`
        : self.status === 'auth_required' && self.tabOpen
          ? `共享 CNIPA 账号仍在线${who}；打开${pageLabel}将尝试自动免密续期。`
          : `共享 CNIPA 账号已登录${who}；需要时打开${pageLabel}即可自动免密恢复。`
    return {
      ...self,
      sharedAccountReady: true,
      ...(sharedName ? { sharedDisplayName: sharedName } : {}),
      credentialSource: 'sso_shared',
      message,
    }
  }
  return {
    interactive: link(interactive, cpquery),
    cpquery: link(cpquery, interactive),
  }
}

/**
 * 在已绑定的 CNIPA interactive 标签页的 MAIN world 内执行只读会话探测。
 * 兜底从 `.cponline.cnipa.gov.cn` 共享 `public-token` Cookie 读取（与官网 `initCookieToken()` 一致）。
 * 绝不向扩展后台或日志回传 public-token 或 Cookie。
 */
export async function probeInteractiveSessionInPage(): Promise<ProbeResult> {
  if (location.origin !== 'https://interactive.cponline.cnipa.gov.cn') {
    return { authenticated: false, status: 'unavailable', message: '标签页不在专利业务办理系统域名下。', reachable: false, errorKind: 'network' }
  }
  const unwrap = (raw: string): string => {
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
        return unwrap(trimmed.slice('public-token='.length))
      }
    }
    return ''
  }
  const tok =
    unwrap(sessionStorage.getItem('public-token') || '') ||
    unwrap(localStorage.getItem('public-token') || '') ||
    readCookieToken()

  if (!tok) {
    return {
      authenticated: false,
      status: 'auth_required',
      message: '专利业务办理系统尚未获取登录令牌，请刷新或重新登录。',
      reachable: true,
      errorKind: 'auth',
    }
  }
  const probeEndpoints = [
    'https://api.cponline.cnipa.gov.cn/current/userinfo',
    'https://api.cponline.cnipa.gov.cn/zljffw/common/get/getcurrentuser',
  ]
  let sawAuthError = false
  let sawTimeout = false
  let lastHttpStatus = 0
  for (const endpoint of probeEndpoints) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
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
        reachable: true,
        ...(displayName ? { displayName } : {}),
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        sawTimeout = true
      }
    } finally {
      clearTimeout(timer)
    }
  }
  if (sawAuthError) {
    return {
      authenticated: false,
      status: 'auth_required',
      message: '专利业务办理系统登录已失效，请重新登录。',
      reachable: true,
      errorKind: 'auth',
    }
  }
  if (lastHttpStatus > 0) {
    return {
      authenticated: false,
      status: 'unavailable',
      message: `专利业务办理系统探测暂不可用（HTTP ${lastHttpStatus}）。`,
      reachable: true,
      errorKind: 'http',
    }
  }
  return {
    authenticated: false,
    status: 'unavailable',
    message: sawTimeout ? '专利业务办理系统探测超时，可点击刷新重试。' : '专利业务办理系统探测网络异常。',
    reachable: false,
    errorKind: sawTimeout ? 'timeout' : 'network',
  }
}

/**
 * 在已绑定的 CNIPA cpquery 标签页内通过原生 XMLHttpRequest 执行只读会话探测
 * （让 RuiShu 原生 XHR Hook 自动附带签名参数）。单次 5s 超时 + 瞬时失败自动重试 1 次。
 * 同时仅解析本地 `ACCESS_TOKEN` JWT 的数字过期时间戳，绝不回传令牌或 Cookie。
 */
export async function probeCpquerySessionInPage(): Promise<ProbeResult> {
  if (location.origin !== 'https://cpquery.cponline.cnipa.gov.cn') {
    return { authenticated: false, status: 'unavailable', message: '标签页不在审查信息查询域名下。', reachable: false, errorKind: 'network' }
  }
  const token = localStorage.getItem('ACCESS_TOKEN') || sessionStorage.getItem('ACCESS_TOKEN') || ''
  const userId = localStorage.getItem('USER_ID') || sessionStorage.getItem('USER_ID') || ''
  const userType = localStorage.getItem('USER_TYPE') || sessionStorage.getItem('USER_TYPE') || ''
  const cachedName = (localStorage.getItem('USER_NAME') || sessionStorage.getItem('USER_NAME') || '').trim()

  const extractExpMs = (raw: string): number | null => {
    if (!raw) return null
    const cleaned = raw.trim().replace(/^Bearer\s+/i, '').replace(/^"|"$/g, '')
    const parts = cleaned.split('.')
    if (parts.length !== 3 || !parts[1]) return null
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
      const payload = JSON.parse(atob(padded)) as { exp?: unknown }
      return typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0
        ? Math.round(payload.exp * 1000)
        : null
    } catch {
      return null
    }
  }
  const tokenExpiresAt = extractExpMs(token)

  const hasAppRoot = Boolean(document.getElementById('q-app') || document.getElementById('app'))
  const hasBodyText = (document.body?.innerText || '').trim().length > 0
  if (!hasAppRoot && !hasBodyText) {
    return {
      authenticated: false,
      status: 'unavailable',
      message: '审查信息查询页安全校验未完成或为空白页，请点击「刷新查询页」。',
      reachable: true,
      tokenExpiresAt,
      errorKind: 'challenge',
    }
  }

  const runOnce = (): Promise<ProbeResult> =>
    new Promise<ProbeResult>(resolve => {
      const xhr = new XMLHttpRequest()
      xhr.open('GET', `/connect/user?_=${Date.now()}`, true)
      xhr.timeout = 5000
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
          resolve({
            authenticated: false,
            status: 'auth_required',
            message: '审查信息查询登录已失效，请重新登录。',
            reachable: true,
            tokenExpiresAt,
            errorKind: 'auth',
          })
          return
        }
        if (xhr.status === 400 || xhr.status === 412) {
          resolve({
            authenticated: false,
            status: 'unavailable',
            message: `审查信息查询页触发安全校验（HTTP ${xhr.status}），请点击「刷新查询页」。`,
            reachable: true,
            tokenExpiresAt,
            errorKind: 'challenge',
          })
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
            reachable: xhr.status !== 0,
            tokenExpiresAt,
            errorKind: xhr.status === 0 ? 'timeout' : token ? 'http' : 'auth',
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
          resolve({
            authenticated: false,
            status: token ? 'unauthenticated' : 'auth_required',
            message: '审查信息查询会话未通过核验，请重新登录。',
            reachable: true,
            tokenExpiresAt,
            errorKind: 'auth',
          })
          return
        }
        const name = [json.data?.username, json.data?.userName, json.data?.name, cachedName]
          .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
          ?.trim()
        resolve({
          authenticated: true,
          status: 'authenticated',
          message: '审查信息查询已连接',
          reachable: true,
          tokenExpiresAt,
          ...(name ? { displayName: name } : {}),
        })
      }
      xhr.ontimeout = () => {
        resolve({
          authenticated: false,
          status: 'unavailable',
          message: '审查信息查询探测超时，请刷新官方页面后重试。',
          reachable: false,
          tokenExpiresAt,
          ...(cachedName ? { displayName: cachedName } : {}),
          errorKind: 'timeout',
        })
      }
      xhr.onerror = () => {
        resolve({
          authenticated: false,
          status: 'unavailable',
          message: '审查信息查询探测网络异常。',
          reachable: false,
          tokenExpiresAt,
          ...(cachedName ? { displayName: cachedName } : {}),
          errorKind: 'network',
        })
      }
      xhr.send()
    })

  const first = await runOnce()
  if (first.authenticated || first.errorKind === 'auth' || first.reachable) {
    return first
  }
  await new Promise<void>(r => setTimeout(r, 400))
  return runOnce()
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
    tabOpen: false,
    reachable: false,
    probeErrorKind: 'missing_tab',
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
      const targetOrigin = target === 'cpquery' ? CNIPA_CPQUERY_ORIGIN : CNIPA_INTERACTIVE_ORIGIN
      const activate = message.activate !== false
      const reload = message.reload === true
      const existing = cnipaTabs.find(t => t.subsystem === target && t.url.startsWith(targetOrigin))
      if (existing) {
        if (reload) {
          invalidateCnipaSessionCache(target)
          await chrome.tabs.reload(existing.id).catch(() => null)
        }
        if (activate) {
          const updatedTab = await chrome.tabs.update(existing.id, { active: true }).catch(() => null)
          if (updatedTab?.windowId !== undefined && chrome.windows?.update) {
            await chrome.windows.update(updatedTab.windowId, { focused: true }).catch(() => null)
          }
        }
        return { ok: true, reused: true, ...(reload ? { reloaded: true } : {}), tabId: existing.id }
      }
      const created = await chrome.tabs.create({
        url: target === 'cpquery' ? CNIPA_CPQUERY_HOME_URL : CNIPA_FEE_PAGE_URL,
        active: activate,
      })
      return { ok: true, reused: false, ...(created?.id !== undefined ? { tabId: created.id } : {}) }
    }

    if (action === 'verify') {
      const force = message.force === true
      const interactiveTabs = cnipaTabs.filter(t => t.subsystem === 'interactive' && t.url.startsWith(CNIPA_INTERACTIVE_ORIGIN))
      const cpqueryTabs = cnipaTabs.filter(t => t.subsystem === 'cpquery' && t.url.startsWith(CNIPA_CPQUERY_ORIGIN))

      if (!force && inFlightVerify) {
        const sessions = await inFlightVerify
        return { ok: true, sessions }
      }

      const probeFirstAuthenticated = async (
        tabs: CnipaTabInfo[],
        subsystem: CnipaSubsystem,
        probeFunc: () => Promise<ProbeResult>,
        missingMsg: string,
        errorMsg: string,
      ): Promise<CnipaSessionState> => {
        if (tabs.length === 0) {
          sessionCache.delete(subsystem)
          return emptySession(subsystem, missingMsg)
        }

        const now = Date.now()
        const cached = sessionCache.get(subsystem)
        const cachedTab = cached?.tabId !== null && cached?.tabId !== undefined
          ? tabs.find(t => t.id === cached.tabId)
          : undefined

        // 短时缓存命中：避免切回窗口时高频刷 /connect/user 与 /current/userinfo
        if (!force && cached?.authenticated && !cached.stale && cachedTab && now - cached.verifiedAt <= CNIPA_SESSION_CACHE_TTL_MS) {
          const jwtStillValid =
            subsystem !== 'cpquery' ||
            typeof cached.tokenExpiresAt !== 'number' ||
            cached.tokenExpiresAt > now + CNIPA_JWT_SAFETY_MARGIN_MS
          if (jwtStillValid) {
            return {
              ...cached,
              title: cachedTab.title,
              tabOpen: true,
              credentialSource: 'cache',
            }
          }
        }

        let firstFallback: CnipaSessionState | null = null
        for (const tab of tabs) {
          const prevForTab = cached && cached.tabId === tab.id ? cached : undefined
          const state: CnipaSessionState = await cnipaSessionExec({
            target: { tabId: tab.id, frameIds: [0] },
            world: 'MAIN',
            func: probeFunc,
          })
            .then(results =>
              resolveCnipaProbeOutcome({
                subsystem,
                tab,
                documentId: results[0]?.documentId,
                probe: results[0]?.result,
                previous: prevForTab,
                errorMsg,
                now: Date.now(),
              }),
            )
            .catch(() =>
              resolveCnipaProbeOutcome({
                subsystem,
                tab,
                probe: undefined,
                previous: prevForTab,
                errorMsg,
                now: Date.now(),
              }),
            )

          if (state.authenticated) {
            if (!state.stale) {
              sessionCache.set(subsystem, state)
            }
            return state
          }
          if (!firstFallback) firstFallback = state
        }
        const finalState = firstFallback ?? emptySession(subsystem, missingMsg)
        if (finalState.status === 'auth_required' || finalState.probeErrorKind === 'challenge') {
          sessionCache.delete(subsystem)
        }
        return finalState
      }

      const verifyPromise = (async () => {
        const [rawInteractive, rawCpquery] = await Promise.all([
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
        return applySharedAccountContext(rawInteractive, rawCpquery)
      })()

      if (!force) {
        inFlightVerify = verifyPromise
      }
      try {
        const sessions = await verifyPromise
        return { ok: true, sessions }
      } finally {
        if (inFlightVerify === verifyPromise) {
          inFlightVerify = null
        }
      }
    }

    return { ok: false, error: `不支持的 CNIPA 会话操作：${action}` }
  } catch {
    return { ok: false, error: '连接 CNIPA 标签页失败，请确认官方页面已打开。' }
  }
}
