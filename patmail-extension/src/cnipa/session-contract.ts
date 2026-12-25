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
