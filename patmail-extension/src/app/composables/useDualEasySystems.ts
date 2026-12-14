import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { isEasyOrigin } from '../../api/config'
import { customerMode, originsForMode, type CustomerMode } from '../../settings/customer-mode'
import { scopeFromConnection, tabOrigin, type ExpectedAccountScope } from '../../shared/connection'
import type { DualSystemStatusSnapshot } from '../../shared/message'
import { checkDualEasySystems, openDualEasyLogin } from '../services/full-page-bridge'
import { useWorkspace } from './useWorkspace'

export function useDualEasySystems(options: {
  isActive?: () => boolean
  isBusy?: () => boolean
  initialMode?: CustomerMode
  storageKey?: string
} = {}) {
  const { connection } = useWorkspace()
  const dualStatus = ref<DualSystemStatusSnapshot | null>(null)
  const checkingSystems = ref(false)
  const readStoredMode = (): CustomerMode | null => {
    if (!options.storageKey || typeof localStorage === 'undefined') return null
    try {
      const raw = localStorage.getItem(options.storageKey)
      return raw === 'large' || raw === 'sme' ? raw : null
    } catch {
      return null
    }
  }
  const initialOrigin = connection.value.easyOrigin
  const resolvedInitialMode: CustomerMode = readStoredMode() ?? options.initialMode ??
    (initialOrigin && originsForMode('sme').includes(initialOrigin)
      ? 'sme'
      : initialOrigin && originsForMode('large').includes(initialOrigin)
        ? 'large'
        : customerMode())
  const selectedMode = ref<CustomerMode>(resolvedInitialMode)

  let disposed = false
  let checkTimer: ReturnType<typeof setTimeout> | undefined
  let checkPending = false
  const browserTabs = typeof chrome === 'undefined' ? undefined : chrome.tabs

  function isModeReady(mode: CustomerMode): boolean {
    if (dualStatus.value?.[mode]?.ready === true) return true
    const connScope = scopeFromConnection(connection.value)
    return !!connScope && originsForMode(mode).includes(connScope.easyOrigin)
  }

  function modeDisplayName(mode: CustomerMode): string {
    const info = dualStatus.value?.[mode]
    if (info?.ready) return info.displayName || info.loginName || ''
    const connScope = scopeFromConnection(connection.value)
    if (connScope && originsForMode(mode).includes(connScope.easyOrigin)) {
      return connection.value.displayName || ''
    }
    return ''
  }

  function scopeForMode(mode: CustomerMode): ExpectedAccountScope | null {
    const info = dualStatus.value?.[mode]
    if (info?.ready && info.tabId != null && info.origin && info.operatorId) {
      const connScope = scopeFromConnection(connection.value)
      const connectionVersion = connScope && connScope.easyOrigin === info.origin && connScope.easyTabId === info.tabId
        ? connScope.connectionVersion
        : Math.max(1, connection.value.connectionVersion || 1)
      return {
        easyOrigin: info.origin,
        operatorId: info.operatorId,
        easyTabId: info.tabId,
        connectionVersion,
      }
    }
    const connScope = scopeFromConnection(connection.value)
    if (connScope && originsForMode(mode).includes(connScope.easyOrigin)) {
      return connScope
    }
    return null
  }

  function modeStatusText(mode: CustomerMode): string {
    const info = dualStatus.value?.[mode]
    if (!info) {
      const connScope = scopeFromConnection(connection.value)
      if (connScope && originsForMode(mode).includes(connScope.easyOrigin)) {
        return connection.value.displayName ? `已登录（${connection.value.displayName}）` : '已登录'
      }
      return checkingSystems.value ? '自动检测中…' : '待检测'
    }
    if (info.ready) {
      const who = info.displayName || info.loginName
      return who ? `已登录（${who}）` : '已登录'
    }
    return info.message || '未登录或未连接'
  }

  async function silentCheck(): Promise<DualSystemStatusSnapshot | null> {
    if (checkingSystems.value || options.isBusy?.() || disposed) return null
    checkingSystems.value = true
    try {
      const snap = await checkDualEasySystems()
      if (!disposed) dualStatus.value = snap
      return snap
    } finally {
      if (!disposed) checkingSystems.value = false
    }
  }

  function flushCheck(): void {
    if (!checkPending || options.isActive?.() === false || checkingSystems.value || options.isBusy?.() || disposed) return
    checkPending = false
    void silentCheck()
  }

  function scheduleCheck(): void {
    if (options.isActive?.() === false || disposed || checkTimer !== undefined) return
    checkTimer = setTimeout(() => {
      checkTimer = undefined
      checkPending = true
      flushCheck()
    }, 200)
  }

  function onVisibilityChange(): void {
    if (document.visibilityState === 'visible') scheduleCheck()
  }

  function onEasyTabRemoved(tabId: number): void {
    if (dualStatus.value?.large.tabId === tabId || dualStatus.value?.sme.tabId === tabId) scheduleCheck()
  }

  const onEasyTabUpdated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (tabId, change, tab) => {
    if (change.status !== 'complete') return
    const origin = tabOrigin(tab.url)
    if (origin && isEasyOrigin(origin)) scheduleCheck()
    else onEasyTabRemoved(tabId)
  }

  watch(
    [checkingSystems, () => Boolean(options.isBusy?.())],
    ([c, b]) => {
      if (!c && !b) flushCheck()
    }
  )

  watch(
    () => options.isActive?.() ?? true,
    active => {
      if (active) scheduleCheck()
    }
  )

  watch(
    [
      () => connection.value.sessionStatus,
      () => connection.value.connectionVersion,
      () => connection.value.operatorId,
    ],
    scheduleCheck
  )

  async function switchMode(mode: CustomerMode): Promise<void> {
    if (options.isBusy?.()) return
    selectedMode.value = mode
    if (options.storageKey && typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(options.storageKey, mode)
      } catch {
        // ignore storage errors
      }
    }
    if (!isModeReady(mode)) {
      await silentCheck()
    }
  }

  async function openLogin(mode: CustomerMode): Promise<void> {
    await openDualEasyLogin(mode)
    scheduleCheck()
  }

  onMounted(() => {
    void silentCheck()
    document.addEventListener('visibilitychange', onVisibilityChange)
    browserTabs?.onUpdated?.addListener(onEasyTabUpdated)
    browserTabs?.onRemoved?.addListener(onEasyTabRemoved)
  })

  onBeforeUnmount(() => {
    disposed = true
    if (checkTimer !== undefined) {
      clearTimeout(checkTimer)
      checkTimer = undefined
    }
    document.removeEventListener('visibilitychange', onVisibilityChange)
    browserTabs?.onUpdated?.removeListener(onEasyTabUpdated)
    browserTabs?.onRemoved?.removeListener(onEasyTabRemoved)
  })

  return {
    dualStatus,
    checkingSystems,
    selectedMode,
    isModeReady,
    modeDisplayName,
    scopeForMode,
    modeStatusText,
    silentCheck,
    switchMode,
    openLogin,
  }
}
