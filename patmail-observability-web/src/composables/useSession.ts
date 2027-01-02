import { computed, ref } from 'vue'
import { apiLogin, apiLogout, clearCatalogCache, type SessionAuth } from '../services/api'
import { setUnauthorizedHandler } from '../services/api-client'
import { fetchAuthMe } from '../services/runtime-config-api'
import { clearRuntimeConfigCache } from './useRuntimeConfig'

const SESSION_KEY = 'patmail_obs_session_v1'

const session = ref<SessionAuth | null>(null)
const loginError = ref('')
const loginLoading = ref(false)
let initialized = false

function hydrateSession(): void {
  if (initialized) return
  initialized = true
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (raw) {
      session.value = JSON.parse(raw) as SessionAuth
    }
  } catch {
    session.value = null
  }
  const handleUnauthorized = () => {
    if (!session.value) return
    clearCatalogCache()
    clearRuntimeConfigCache()
    session.value = null
    localStorage.removeItem(SESSION_KEY)
    loginError.value = '登录态已过期，请重新登录'
  }
  setUnauthorizedHandler(handleUnauthorized)
  if (typeof window !== 'undefined') {
    window.addEventListener('patmail:unauthorized', handleUnauthorized)
  }
  if (session.value?.token) {
    void refreshMe()
  }
}

let refreshMeInflight: Promise<void> | null = null

async function refreshMe(): Promise<void> {
  const tok = session.value?.token
  if (!tok || refreshMeInflight) return
  refreshMeInflight = fetchAuthMe(tok)
    .then(me => {
      if (!session.value || session.value.token !== tok) return
      const next: SessionAuth = {
        ...session.value,
        userId: me.userId || session.value.userId,
        organizationId: me.organizationId || session.value.organizationId,
        roles: Array.isArray(me.roles) ? me.roles : session.value.roles,
        departmentIds: Array.isArray(me.departmentIds) ? me.departmentIds : session.value.departmentIds,
        permissions: Array.isArray(me.permissions) ? me.permissions : session.value.permissions,
        oceanPermissions: Array.isArray(me.oceanPermissions) ? me.oceanPermissions : [],
      }
      session.value = next
      try {
        localStorage.setItem(SESSION_KEY, JSON.stringify(next))
      } catch {
        /* ignore storage quota errors */
      }
    })
    .catch(() => {
      // Non-blocking: 401 is handled centrally by setUnauthorizedHandler; transient network errors keep session.
    })
    .finally(() => {
      refreshMeInflight = null
    })
  await refreshMeInflight
}

export function useSession() {
  hydrateSession()

  const token = computed(() => session.value?.token ?? '')
  const isAuthenticated = computed(() => Boolean(session.value?.token))

  async function login(username: string, password: string): Promise<boolean> {
    loginError.value = ''
    loginLoading.value = true
    try {
      const res = await apiLogin(username.trim(), password)
      session.value = res
      localStorage.setItem(SESSION_KEY, JSON.stringify(res))
      return true
    } catch (err) {
      loginError.value = err instanceof Error ? err.message : '登录失败'
      return false
    } finally {
      loginLoading.value = false
    }
  }

  function logout(): void {
    const tok = session.value?.token
    clearCatalogCache()
    clearRuntimeConfigCache()
    if (tok) void apiLogout(tok)
    session.value = null
    localStorage.removeItem(SESSION_KEY)
  }

  return {
    session,
    token,
    isAuthenticated,
    loginError,
    loginLoading,
    login,
    logout,
    refreshMe,
  }
}
