import { computed, ref } from 'vue'
import { apiLogin, apiLogout, clearCatalogCache, type SessionAuth } from '../services/api'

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
  }
}
