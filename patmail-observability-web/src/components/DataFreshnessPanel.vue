<script setup lang="ts">
import { computed } from 'vue'
import type { OverviewMetrics } from '../services/api'

const props = withDefaults(
  defineProps<{
    overview: OverviewMetrics | null
    formatTime: (iso: string | null | undefined) => string
    catalogSnapshotConsistent?: boolean
    catalogRecoveryPending?: boolean
  }>(),
  {
    catalogSnapshotConsistent: undefined,
    catalogRecoveryPending: undefined,
  },
)

const effectiveConsistent = computed(
  () => props.catalogSnapshotConsistent ?? props.overview?.catalogSnapshotConsistent,
)
const effectiveRecoveryPending = computed(
  () => props.catalogRecoveryPending ?? props.overview?.catalogRecoveryPending,
)
const showCatalogConsistencyWarning = computed(
  () => effectiveConsistent.value === false || effectiveRecoveryPending.value === true,
)
</script>

<template>
  <div class="freshness">
    数据新鲜度：最近收到日志 {{ formatTime(overview?.lastDataSyncedAt) }} ·
    已同步终端 {{ overview?.syncedInstallations ?? 0 }} / {{ overview?.totalInstallations ?? 0 }} ·
    未同步终端 {{ overview?.unsyncedInstallations ?? 0 }} ·
    待确认业务项 {{ overview?.pendingItems ?? 0 }}（午休窗口 12:00–14:00 分散上报，未同步不代表今日无业务使用）
  </div>
  <div
    v-if="showCatalogConsistencyWarning"
    data-testid="catalog-consistency-warning"
    style="margin-bottom: 12px; padding: 10px 14px; border-radius: 8px; border: 1px solid #f5b5b5; background: #fff2f2; color: #8a1f1f; font-size: 13px;"
  >
    计量目录一致性告警：服务端运行快照与数据库活动版本不一致或正在等待恢复，新到达事件将继续可靠暂存，暂不计入正式管理统计。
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
