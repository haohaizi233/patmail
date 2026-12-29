import { computed, ref } from 'vue'

export type RefreshTopic =
  | 'all'
  | 'policy'
  | 'catalog'
  | 'baselines'
  | 'identity'
  | 'remote-sync'
  | 'alerts'
  | 'installations'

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
const inFlightCount = ref(0)

export function emitRefresh(topic: RefreshTopic = 'all'): void {
  const next = { ...topicVersions.value }
  if (topic === 'all') {
    globalVersion.value += 1
    next.all = globalVersion.value
  } else {
    next[topic] = (next[topic] ?? 0) + 1
  }
  topicVersions.value = next
  lastRefreshedAt.value = new Date().toISOString()
}

export function getTopicVersion(topic: RefreshTopic): number {
  return topicVersions.value[topic] ?? 0
}

export function resetRefreshBusForTests(): void {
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
  inFlightCount.value = 0
}

export function useRefreshBus() {
  function topicVersion(topic: RefreshTopic) {
    return computed(() => `${globalVersion.value}:${topicVersions.value[topic] ?? 0}`)
  }

  async function trackRequest<T>(fn: () => Promise<T>): Promise<T> {
    inFlightCount.value += 1
    try {
      return await fn()
    } finally {
      inFlightCount.value = Math.max(0, inFlightCount.value - 1)
    }
  }

  return {
    globalVersion,
    topicVersion,
    emitRefresh,
    lastRefreshedAt,
    inFlightCount,
    isRefreshing: computed(() => inFlightCount.value > 0),
    trackRequest,
  }
}
