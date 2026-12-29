<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { usePolling } from '../../composables/usePolling'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { formatRelativeAge, formatDateTimeInTz } from '../../utils/duration-format'

const STORAGE_KEY = 'patmail_obs_auto_refresh_ms_v1'

const props = withDefaults(
  defineProps<{
    loading?: boolean
    timezone?: string
  }>(),
  {
    loading: false,
    timezone: 'Asia/Shanghai',
  },
)

const emit = defineEmits<{ refresh: [] }>()

const { lastRefreshedAt, lastSettledVersion, isRefreshing } = useRefreshBus()
const intervalMs = ref(0)
const nowMs = ref(Date.now())
const justUpdated = ref(false)
const userInitiated = ref(false)

let tickTimer: ReturnType<typeof setInterval> | null = null
let settledTimer: ReturnType<typeof setTimeout> | null = null

const OPTIONS = [
  { label: '手动', value: 0 },
  { label: '30秒', value: 30_000 },
  { label: '1分钟', value: 60_000 },
  { label: '5分钟', value: 300_000 },
]

usePolling(
  () => {
    emit('refresh')
  },
  { intervalMs, pauseWhenHidden: true },
)

const busy = computed(() => props.loading || isRefreshing.value)
const relativeLabel = computed(() => {
  if (!lastRefreshedAt.value) return ''
  const ts = Date.parse(lastRefreshedAt.value)
  if (Number.isNaN(ts)) return ''
  const diff = Math.max(0, Math.floor((nowMs.value - ts) / 1000))
  if (diff < 10) return '刚刚更新'
  return `${formatRelativeAge(lastRefreshedAt.value, nowMs.value)}更新`
})
const exactTitle = computed(() =>
  lastRefreshedAt.value ? `最近数据更新：${formatDateTimeInTz(lastRefreshedAt.value, props.timezone)}` : '',
)

function onClickRefresh(): void {
  userInitiated.value = true
  emit('refresh')
}

watch(lastSettledVersion, () => {
  nowMs.value = Date.now()
  if (!userInitiated.value) return
  userInitiated.value = false
  justUpdated.value = true
  if (settledTimer) clearTimeout(settledTimer)
  settledTimer = setTimeout(() => {
    justUpdated.value = false
    settledTimer = null
  }, 1800)
})

function onIntervalChange(e: Event): void {
  const val = Number((e.target as HTMLSelectElement).value) || 0
  intervalMs.value = val
  try {
    localStorage.setItem(STORAGE_KEY, String(val))
  } catch {
    /* ignore */
  }
}

onMounted(() => {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY) || '0')
    if (OPTIONS.some(o => o.value === saved)) {
      intervalMs.value = saved
    }
  } catch {
    intervalMs.value = 0
  }
  tickTimer = setInterval(() => {
    nowMs.value = Date.now()
  }, 15_000)
})

onBeforeUnmount(() => {
  if (tickTimer) clearInterval(tickTimer)
  if (settledTimer) clearTimeout(settledTimer)
})
</script>

<template>
  <div class="live-refresh">
    <span v-if="intervalMs > 0" class="live-dot" aria-hidden="true" title="自动刷新已开启" />
    <span v-if="relativeLabel" class="lr-time muted tabular" :title="exactTitle">
      {{ relativeLabel }}
    </span>
    <select
      class="field-select compact lr-select"
      :value="intervalMs"
      aria-label="自动刷新周期"
      title="自动刷新频率（默认手动）"
      @change="onIntervalChange"
    >
      <option v-for="opt in OPTIONS" :key="opt.value" :value="opt.value">
        {{ opt.value === 0 ? '自动：关' : `每 ${opt.label}` }}
      </option>
    </select>
    <button
      type="button"
      class="btn sm lr-btn"
      :class="justUpdated && !busy ? 'lr-done' : 'primary'"
      :disabled="busy"
      title="原位热更新当前页面数据（快捷键 R）"
      @click="onClickRefresh"
    >
      <svg
        v-if="justUpdated && !busy"
        class="lr-icon"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path d="M3 8.5 6.5 12 13 4.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <svg
        v-else
        class="lr-icon"
        :class="{ spinning: busy }"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.7"
        aria-hidden="true"
      >
        <path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.7L13.5 6" stroke-linecap="round" stroke-linejoin="round" />
        <path d="M13.5 2.5V6H10" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span>{{ busy ? '更新中' : justUpdated ? '已更新' : '刷新' }}</span>
    </button>
  </div>
</template>

<style scoped>
.live-refresh {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--status-success);
  box-shadow: 0 0 0 0 rgba(22, 163, 106, 0.55);
  animation: live-pulse 2s infinite;
  flex-shrink: 0;
}

@keyframes live-pulse {
  0% { box-shadow: 0 0 0 0 rgba(22, 163, 106, 0.55); }
  70% { box-shadow: 0 0 0 6px rgba(22, 163, 106, 0); }
  100% { box-shadow: 0 0 0 0 rgba(22, 163, 106, 0); }
}

.lr-time {
  font-size: 11px;
  white-space: nowrap;
}

.lr-select {
  width: auto;
  min-width: 82px;
}

.lr-btn {
  min-width: 72px;
  transition: background 180ms ease, border-color 180ms ease, color 180ms ease, transform 120ms ease;
}

.lr-btn.lr-done {
  background: var(--status-success-soft);
  border-color: var(--status-success-border);
  color: var(--status-success-text);
}

.lr-icon {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
}

.lr-icon.spinning {
  animation: lr-spin 0.8s linear infinite;
}

@keyframes lr-spin {
  to { transform: rotate(360deg); }
}

@media (max-width: 640px) {
  .lr-time {
    display: none;
  }
}
</style>
