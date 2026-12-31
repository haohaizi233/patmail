export const CNIPA_SESSION_CHANNEL = 'PATMAIL_CNIPA_SESSION'
export const CNIPA_HTTP_CHANNEL = 'PATMAIL_CNIPA_HTTP'

export const CNIPA_PORTAL_ORIGIN = 'https://cponline.cnipa.gov.cn'
export const CNIPA_CPQUERY_ORIGIN = 'https://cpquery.cponline.cnipa.gov.cn'
export const CNIPA_INTERACTIVE_ORIGIN = 'https://interactive.cponline.cnipa.gov.cn'
export const CNIPA_API_ORIGIN = 'https://api.cponline.cnipa.gov.cn'
export const CNIPA_SSO_ORIGIN = 'https://sso.cponline.cnipa.gov.cn'

export const CNIPA_FEE_PAGE_URL =
  `${CNIPA_PORTAL_ORIGIN}/to?backUrl=${CNIPA_INTERACTIVE_ORIGIN}/public-app-zljffw/feiyongcx/dangesqhcx`
export const CNIPA_CPQUERY_HOME_URL = `${CNIPA_CPQUERY_ORIGIN}/chinesepatent/index`

export const CNIPA_ALLOWED_TAB_ORIGINS: ReadonlySet<string> = new Set([
  CNIPA_PORTAL_ORIGIN,
  CNIPA_CPQUERY_ORIGIN,
  CNIPA_INTERACTIVE_ORIGIN,
  CNIPA_SSO_ORIGIN,
])

export type CnipaSubsystem = 'interactive' | 'cpquery'

export interface CnipaTabInfo {
  id: number
  title: string
  subsystem: CnipaSubsystem | 'portal' | 'sso'
  url: string
}

export type CnipaCredentialSource = 'remote' | 'cache' | 'jwt_local' | 'sso_shared'
export type CnipaProbeErrorKind = 'timeout' | 'network' | 'http' | 'auth' | 'missing_tab' | 'challenge'

export interface CnipaSessionState {
  subsystem: CnipaSubsystem
  authenticated: boolean
  tabId: number | null
  title: string
  documentId?: string
  displayName?: string
  status: 'authenticated' | 'unauthenticated' | 'auth_required' | 'unavailable' | 'unbound'
  message: string
  verifiedAt: number
  /** 目标子系统标签页当前是否已打开。 */
  tabOpen?: boolean
  /** 最近一次探测是否真正收到远端响应（超时/断网时为 false）。 */
  reachable?: boolean
  /** true 表示远端探测瞬时超时/异常，当前沿用缓存或本地未过期凭据。 */
  stale?: boolean
  /** 当前认证/就绪状态来源（不包含任何令牌内容）。 */
  credentialSource?: CnipaCredentialSource
  /** 仅保存 JWT 的数字过期时间戳（毫秒），不包含令牌或任何身份声明。 */
  tokenExpiresAt?: number | null
  /** 当前子系统页签未打开或未激活，但同账号另一子系统已登录（可免密恢复）。 */
  sharedAccountReady?: boolean
  /** 来自同账号另一已登录子系统的展示名。 */
  sharedDisplayName?: string
  /** 结构化探测异常类别，便于 UI 区分「网络超时」与「真正掉线」。 */
  probeErrorKind?: CnipaProbeErrorKind
}

export interface CnipaAccountSummary {
  accountAuthenticated: boolean
  displayName?: string
  state: 'both_ready' | 'partial_shared' | 'degraded_timeout' | 'auth_required' | 'not_open'
  headline: string
  detail: string
}

export function deriveCnipaAccountSummary(
  interactive: CnipaSessionState | null | undefined,
  cpquery: CnipaSessionState | null | undefined,
): CnipaAccountSummary {
  const intOk = Boolean(interactive?.authenticated)
  const cpqOk = Boolean(cpquery?.authenticated)
  const displayName = [
    interactive?.displayName,
    cpquery?.displayName,
    interactive?.sharedDisplayName,
    cpquery?.sharedDisplayName,
  ]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
    ?.trim()

  if (intOk && cpqOk) {
    if (interactive?.stale || cpquery?.stale) {
      return {
        accountAuthenticated: true,
        ...(displayName ? { displayName } : {}),
        state: 'degraded_timeout',
        headline: displayName ? `CNIPA 已登录 · ${displayName}（探测波动）` : 'CNIPA 已登录（探测波动）',
        detail: '远端心跳偶发超时，已保留当前有效会话；可正常查询或稍后点击刷新。',
      }
    }
    return {
      accountAuthenticated: true,
      ...(displayName ? { displayName } : {}),
      state: 'both_ready',
      headline: displayName ? `CNIPA 双通道已就绪 · ${displayName}` : 'CNIPA 双通道已就绪',
      detail: '业务办理系统与审查信息查询共享同一账号，会话已联通。',
    }
  }

  if (intOk || cpqOk) {
    const activeLabel = intOk ? '业务办理' : '审查查询'
    const standbyLabel = intOk ? '审查查询' : '业务办理'
    const standby = intOk ? cpquery : interactive
    if (standby?.probeErrorKind === 'challenge') {
      return {
        accountAuthenticated: true,
        ...(displayName ? { displayName } : {}),
        state: 'partial_shared',
        headline: displayName ? `CNIPA 账号已登录 · ${displayName}` : 'CNIPA 账号已登录',
        detail: `${activeLabel}通道正常；${standbyLabel}页签安全校验未完成，点击刷新该页即可恢复。`,
      }
    }
    if (standby?.status === 'auth_required' && standby.tabOpen) {
      return {
        accountAuthenticated: true,
        ...(displayName ? { displayName } : {}),
        state: 'partial_shared',
        headline: displayName ? `CNIPA 账号已登录 · ${displayName}` : 'CNIPA 账号已登录',
        detail: `${activeLabel}通道正常；${standbyLabel}页签令牌待续期，打开该页将自动尝试免密换票。`,
      }
    }
    return {
      accountAuthenticated: true,
      ...(displayName ? { displayName } : {}),
      state: 'partial_shared',
      headline: displayName ? `CNIPA 账号已登录 · ${displayName}` : 'CNIPA 账号已登录',
      detail: `${activeLabel}通道正常，${standbyLabel}通道未打开（未掉线，按需打开即可免密恢复）。`,
    }
  }

  const hasChallenge =
    interactive?.probeErrorKind === 'challenge' || cpquery?.probeErrorKind === 'challenge'
  if (hasChallenge) {
    return {
      accountAuthenticated: false,
      state: 'degraded_timeout',
      headline: 'CNIPA 待刷新校验',
      detail: '审查信息查询页安全校验未完成（HTTP 400/412），点击「刷新查询页」即可恢复。',
    }
  }

  const hasTimeout =
    interactive?.probeErrorKind === 'timeout' ||
    interactive?.probeErrorKind === 'network' ||
    cpquery?.probeErrorKind === 'timeout' ||
    cpquery?.probeErrorKind === 'network'
  if (hasTimeout && (interactive?.tabOpen || cpquery?.tabOpen)) {
    return {
      accountAuthenticated: false,
      state: 'degraded_timeout',
      headline: 'CNIPA 探测超时',
      detail: '官方页面已打开，但探测接口响应超时，不代表已掉线；请稍后点击刷新连接。',
    }
  }

  const hasAuthRequired = interactive?.status === 'auth_required' || cpquery?.status === 'auth_required'
  if (hasAuthRequired) {
    return {
      accountAuthenticated: false,
      state: 'auth_required',
      headline: 'CNIPA 需重新登录',
      detail: '检测到登录已失效，请打开任一官方页面完成登录（两个子系统共享同一账号）。',
    }
  }

  return {
    accountAuthenticated: false,
    state: 'not_open',
    headline: 'CNIPA 未打开',
    detail: '打开并登录任一 CNIPA 官方页面即可，另一页面可共享同一账号免密连接。',
  }
}

export function classifyCnipaOrigin(rawUrl: string | undefined): CnipaTabInfo['subsystem'] | null {
  if (!rawUrl) return null
  try {
    const origin = new URL(rawUrl).origin
    if (origin === CNIPA_INTERACTIVE_ORIGIN) return 'interactive'
    if (origin === CNIPA_CPQUERY_ORIGIN) return 'cpquery'
    if (origin === CNIPA_PORTAL_ORIGIN) return 'portal'
    if (origin === CNIPA_SSO_ORIGIN) return 'sso'
    return null
  } catch {
    return null
  }
}
