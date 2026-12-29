import { computed, ref } from 'vue'
import { setRequestActivityHooks } from '../services/api-client'

export type RefreshTopic =
  | 'all'
  | 'policy'
  | 'catalog'
  | 'baselines'
  | 'identity'
  | 'remote-sync'
  | 'alerts'
  | 'installations'

const MIN_VISUAL_MS = 350

const globalVersion = ref(0)
const topicVersions = ref<Record<RefreshTopic, number>>({
  all: 0,
  policy: 0,
  catalog: 0,
  baselines: 0,
  identity: 0,
  'remote-sync': 0,
  alerts: 0,
  installations: 0,
})
const lastRefreshedAt = ref<string | null>(null)
const lastSettledVersion = ref(0)
const inFlightCount = ref(0)
const visualBusy = ref(false)

let busyStartedAt = 0
let hideTimer: ReturnType<typeof setTimeout> | null = null
let hooksInstalled = false

function onRequestStart(): void {
  inFlightCount.value += 1
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
  if (!visualBusy.value) {
    busyStartedAt = Date.now()
    visualBusy.value = true
  }
}

function onRequestEnd(): void {
  inFlightCount.value = Math.max(0, inFlightCount.value - 1)
  if (inFlightCount.value > 0) return

  const elapsed = Date.now() - busyStartedAt
  const remaining = Math.max(0, MIN_VISUAL_MS - elapsed)
  if (hideTimer) clearTimeout(hideTimer)
  hideTimer = setTimeout(() => {
    hideTimer = null
    if (inFlightCount.value === 0) {
      visualBusy.value = false
      lastRefreshedAt.value = new Date().toISOString()
      lastSettledVersion.value += 1
    }
  }, remaining)
}

function installHooks(): void {
  if (hooksInstalled) return
  hooksInstalled = true
  setRequestActivityHooks({ onStart: onRequestStart, onEnd: onRequestEnd })
  if (typeof window !== 'undefined') {
    window.addEventListener('patmail:req-start', onRequestStart)
    window.addEventListener('patmail:req-end', onRequestEnd)
  }
}

installHooks()

export function emitRefresh(topic: RefreshTopic = 'all'): void {
  const next = { ...topicVersions.value }
  if (topic === 'all') {
    globalVersion.value += 1
    next.all = globalVersion.value
  } else {
    next[topic] = (next[topic] ?? 0) + 1
  }
  topicVersions.value = next
}

export function getTopicVersion(topic: RefreshTopic): number {
  return topicVersions.value[topic] ?? 0
}

export function resetRefreshBusForTests(): void {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
  globalVersion.value = 0
  topicVersions.value = {
    all: 0,
    policy: 0,
    catalog: 0,
    baselines: 0,
    identity: 0,
    'remote-sync': 0,
    alerts: 0,
    installations: 0,
  }
  lastRefreshedAt.value = null
  lastSettledVersion.value = 0
  inFlightCount.value = 0
  visualBusy.value = false
}

export function useRefreshBus() {
  installHooks()

  function topicVersion(topic: RefreshTopic) {
    return computed(() => `${globalVersion.value}:${topicVersions.value[topic] ?? 0}`)
  }

  async function trackRequest<T>(fn: () => Promise<T>): Promise<T> {
    onRequestStart()
    try {
      return await fn()
    } finally {
      onRequestEnd()
    }
  }

  return {
    globalVersion,
    topicVersion,
    emitRefresh,
    lastRefreshedAt,
    lastSettledVersion,
    inFlightCount,
    isRefreshing: computed(() => visualBusy.value || inFlightCount.value > 0),
    trackRequest,
  }
}
