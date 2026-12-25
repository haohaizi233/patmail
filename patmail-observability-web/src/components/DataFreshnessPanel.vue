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
  <div
    v-if="
      (overview?.unclassifiedEventCount ?? 0) > 0 ||
      (overview?.incompleteContractEventCount ?? 0) > 0 ||
      (overview?.unavailableContractEventCount ?? 0) > 0
    "
    style="margin-bottom: 12px; padding: 10px 14px; border-radius: 8px; border: 1px solid #f0c987; background: #fff8e8; color: #7a4b00; font-size: 13px;"
  >
    数据质量提示：已隔离未进入正式统计的事件 —
    未分类历史事件 {{ overview?.unclassifiedEventCount ?? 0 }} 条 ·
    契约不完整事件 {{ overview?.incompleteContractEventCount ?? 0 }} 条 ·
    待目录恢复重分类 {{ overview?.unavailableContractEventCount ?? 0 }} 条。
  </div>
</template>
