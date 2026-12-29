<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRuntimeConfig } from '../../composables/useRuntimeConfig'
import type { DataQualityMeta } from '../../models/metrics'
import { formatDateTimeInTz } from '../../utils/duration-format'

const props = defineProps<{
  dataAsOf: string | null
  quality: DataQualityMeta | null
  timezone?: string
  effectiveRangeText?: string
}>()

const { windowLabel } = useRuntimeConfig()

const emit = defineEmits<{
  openInstallations: []
  openReconciliation: []
}>()

const expanded = ref(false)

const hasCatalogIssue = computed(
  () => props.quality?.catalogSnapshotConsistent === false || props.quality?.catalogRecoveryPending === true,
)

const hasWarning = computed(() => {
  const q = props.quality
  if (!q) return false
  return (
    q.status === 'warning' ||
    q.status === 'degraded' ||
    q.syncFailedInstallations > 0 ||
    q.missingTerminalRuns > 0 ||
    (q.projectionDriftCount !== null && q.projectionDriftCount > 0) ||
    q.unclassifiedEventCount > 0
  )
})
</script>

<template>
  <div class="dq-stack">
    <div class="dq-bar" :class="{ warn: hasWarning && !hasCatalogIssue, err: hasCatalogIssue }">
      <div class="dq-left">
        <span
          class="dq-dot"
          :class="{ err: hasCatalogIssue, warn: hasWarning && !hasCatalogIssue, ok: !hasWarning && !hasCatalogIssue }"
          aria-hidden="true"
        />
        <span v-if="effectiveRangeText">
          <strong>{{ effectiveRangeText }}</strong>
        </span>
        <span v-if="effectiveRangeText" class="dq-sep">·</span>
        <span>
          数据截至：<strong>{{ dataAsOf ? formatDateTimeInTz(dataAsOf, timezone) : '尚未上报' }}</strong>
        </span>
        <span class="dq-sep">·</span>
        <span>
          已上报终端
          <strong>{{ quality?.syncedInstallations ?? 0 }} / {{ quality?.totalInstallations ?? 0 }}</strong>
        </span>
        <template v-if="(quality?.offlineInstallations ?? 0) > 0">
          <span class="dq-sep">·</span>
          <span class="text-warn">离线/延迟 <strong>{{ quality?.offlineInstallations }}</strong> 台</span>
        </template>
        <template v-if="(quality?.syncFailedInstallations ?? 0) > 0">
          <span class="dq-sep">·</span>
          <span class="text-error">同步异常 <strong>{{ quality?.syncFailedInstallations }}</strong> 台</span>
        </template>
        <span class="dq-sep">·</span>
        <span class="muted">离线增量同步（默认午间 {{ windowLabel }} 窗口上报，离线不代表未使用）</span>
      </div>
      <div class="dq-actions">
        <button v-if="hasWarning" type="button" class="btn ghost sm" @click="expanded = !expanded">
          {{ expanded ? '收起明细' : '查看详情' }}
        </button>
        <button type="button" class="btn ghost sm" @click="emit('openInstallations')">终端健康</button>
        <button type="button" class="btn ghost sm" @click="emit('openReconciliation')">数据对账</button>
      </div>
    </div>

    <div
      v-if="hasCatalogIssue"
      data-testid="catalog-consistency-warning"
      class="alert-banner err"
    >
      <strong>计量目录一致性告警：</strong>服务端运行快照与数据库活动版本不一致或正在等待恢复，新到达事件将继续可靠暂存，暂不计入正式管理统计。
    </div>

    <div v-if="expanded && quality" class="dq-detail">
      <div class="dq-kv">
        <span>缺失终态运行：<strong>{{ quality.missingTerminalRuns }}</strong></span>
        <span>投影差异数：<strong>{{ quality.projectionDriftCount === null ? '待对账' : quality.projectionDriftCount }}</strong></span>
        <span>未分类历史事件：<strong>{{ quality.unclassifiedEventCount }}</strong></span>
        <span>契约不完整事件：<strong>{{ quality.incompleteContractEventCount }}</strong></span>
        <span>待目录恢复事件：<strong>{{ quality.unavailableContractEventCount }}</strong></span>
      </div>
      <ul v-if="quality.notes.length" class="dq-notes">
        <li v-for="(note, idx) in quality.notes" :key="idx">{{ note }}</li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.dq-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dq-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-default);
  background: var(--bg-card);
  font-size: 12px;
  color: var(--text-secondary);
  flex-wrap: wrap;
}

.dq-bar.warn {
  border-color: var(--status-warn-border);
  background: #fffdf8;
}

.dq-bar.err {
  border-color: var(--status-error-border);
  background: var(--status-error-soft);
}

.dq-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.dq-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.dq-dot.ok { background: var(--status-success); }
.dq-dot.warn { background: var(--status-warn); }
.dq-dot.err { background: var(--status-error); }

.dq-sep { color: var(--border-strong); }

.dq-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.dq-detail {
  padding: 10px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-default);
  background: var(--bg-subtle);
  font-size: 12px;
}

.dq-kv {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  color: var(--text-secondary);
}

.dq-kv strong {
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.dq-notes {
  margin: 6px 0 0;
  padding-left: 18px;
  color: var(--text-secondary);
}
</style>
