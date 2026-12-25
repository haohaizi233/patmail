<script setup lang="ts">
import type { OverviewMetrics } from '../services/api'

defineProps<{
  overview: OverviewMetrics | null
  formatTime: (iso: string | null | undefined) => string
}>()
</script>

<template>
  <div class="freshness">
    数据新鲜度：最近收到日志 {{ formatTime(overview?.lastDataSyncedAt) }} ·
    已同步终端 {{ overview?.syncedInstallations ?? 0 }} / {{ overview?.totalInstallations ?? 0 }} ·
    未同步终端 {{ overview?.unsyncedInstallations ?? 0 }} ·
    待确认业务项 {{ overview?.pendingItems ?? 0 }}（午休窗口 12:00–14:00 分散上报，未同步不代表今日无业务使用）
  </div>
</template>
