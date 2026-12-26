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
const showQualityWarning = computed(
  () =>
    (props.overview?.unclassifiedEventCount ?? 0) > 0 ||
    (props.overview?.incompleteContractEventCount ?? 0) > 0 ||
    (props.overview?.unavailableContractEventCount ?? 0) > 0,
)
</script>

<template>
  <div class="freshness">
    <span class="freshness-dot" aria-hidden="true" />
    <div class="freshness-items">
      <span><strong>数据新鲜度：</strong>最近收到日志 {{ formatTime(overview?.lastDataSyncedAt) }}</span>
      <span>·</span>
      <span>已同步终端 <strong>{{ overview?.syncedInstallations ?? 0 }} / {{ overview?.totalInstallations ?? 0 }}</strong></span>
      <span>·</span>
      <span>未同步终端 <strong>{{ overview?.unsyncedInstallations ?? 0 }}</strong></span>
      <span>·</span>
      <span>待确认业务项 <strong>{{ overview?.pendingItems ?? 0 }}</strong></span>
      <span class="freshness-note">（午休窗口 12:00–14:00 分散上报，未同步不代表今日无业务使用）</span>
    </div>
  </div>
  <div
    v-if="showCatalogConsistencyWarning"
    data-testid="catalog-consistency-warning"
    class="alert-banner err"
  >
    <strong>计量目录一致性告警：</strong>服务端运行快照与数据库活动版本不一致或正在等待恢复，新到达事件将继续可靠暂存，暂不计入正式管理统计。
  </div>
  <div v-if="showQualityWarning" class="alert-banner warn">
    <strong>数据质量提示：</strong>已隔离未进入正式统计的事件 —
    未分类历史事件 <strong>{{ overview?.unclassifiedEventCount ?? 0 }}</strong> 条 ·
    契约不完整事件 <strong>{{ overview?.incompleteContractEventCount ?? 0 }}</strong> 条 ·
    待目录恢复重分类 <strong>{{ overview?.unavailableContractEventCount ?? 0 }}</strong> 条。
  </div>
</template>
