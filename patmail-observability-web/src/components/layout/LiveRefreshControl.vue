<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { usePolling } from '../../composables/usePolling'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { formatShortTime } from '../../utils/duration-format'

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

const { lastRefreshedAt, isRefreshing } = useRefreshBus()
const intervalMs = ref(0)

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
const updatedLabel = computed(() =>
  lastRefreshedAt.value ? formatShortTime(lastRefreshedAt.value, props.timezone) : '',
)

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
})
</script>

<template>
  <div class="live-refresh">
    <span v-if="updatedLabel" class="lr-time muted tabular" :title="`最近刷新时间：${updatedLabel}`">
      {{ updatedLabel }}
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
      class="btn sm primary"
      :disabled="busy"
      title="刷新当前页面数据（快捷键 R）"
      @click="emit('refresh')"
    >
      {{ busy ? '刷新中…' : '刷新' }}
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

.lr-time {
  font-size: 11px;
  white-space: nowrap;
}

.lr-select {
  width: auto;
  min-width: 82px;
}

@media (max-width: 640px) {
  .lr-time {
    display: none;
  }
}
</style>
