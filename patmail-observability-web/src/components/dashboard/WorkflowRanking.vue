<script setup lang="ts">
import { computed, ref } from 'vue'
import type { WorkflowRankingItem } from '../../models/analytics'
import { formatDuration } from '../../utils/duration-format'
import { formatPercent } from '../../utils/number-format'
import EmptyState from '../common/EmptyState.vue'
import MetricTrend from './MetricTrend.vue'

type SortKey = 'runCount' | 'activeTerminals' | 'completedRate' | 'failedCount' | 'avgDurationMs'

const props = withDefaults(
  defineProps<{
    items: readonly WorkflowRankingItem[]
    limit?: number
  }>(),
  {
    limit: 8,
  },
)

const emit = defineEmits<{
  select: [workflowId: string]
  viewAll: []
}>()

const sortKey = ref<SortKey>('runCount')

const ranked = computed(() => {
  const list = props.items.filter(i => i.runCount > 0 || sortKey.value === 'failedCount')
  const sorted = [...list].sort((a, b) => {
    const va = (a[sortKey.value] ?? -1) as number
    const vb = (b[sortKey.value] ?? -1) as number
    return vb - va
  })
  return sorted.slice(0, props.limit)
})

const maxVal = computed(() => {
  if (!ranked.value.length) return 1
  if (sortKey.value === 'completedRate') return 1
  return Math.max(1, ...ranked.value.map(i => Number(i[sortKey.value] ?? 0)))
})

function barWidth(item: WorkflowRankingItem): string {
  const v = Number(item[sortKey.value] ?? 0)
  return `${Math.max(2, Math.min(100, (v / maxVal.value) * 100))}%`
}

function displayVal(item: WorkflowRankingItem): string {
  if (sortKey.value === 'completedRate') return formatPercent(item.completedRate)
  if (sortKey.value === 'avgDurationMs') return formatDuration(item.avgDurationMs)
  if (sortKey.value === 'activeTerminals') return `${item.activeTerminals} 台`
  if (sortKey.value === 'failedCount') return `${item.failedCount} 次`
  return `${item.runCount} 次`
}
</script>

<template>
  <section class="card">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">工作流使用排行</h3>
        <span class="card-sub">仅统计工作流维度，不含个人工作量排名</span>
      </div>
      <div class="card-actions">
        <select v-model="sortKey" class="field-select compact" aria-label="排序维度">
          <option value="runCount">按执行次数</option>
          <option value="activeTerminals">按活跃终端</option>
          <option value="completedRate">按完整完成率</option>
          <option value="failedCount">按失败次数</option>
          <option value="avgDurationMs">按平均耗时</option>
        </select>
        <button type="button" class="btn sm ghost" @click="emit('viewAll')">查看全部 →</button>
      </div>
    </div>

    <div v-if="ranked.length" class="rank-list">
      <div
        v-for="(item, idx) in ranked"
        :key="item.workflowId"
        class="rank-row"
        @click="emit('select', item.workflowId)"
      >
        <div class="rank-meta">
          <span class="rank-idx tabular">{{ idx + 1 }}</span>
          <div class="rank-names">
            <strong class="truncate" :title="item.displayName" style="max-width: 240px;">{{ item.displayName }}</strong>
            <span class="badge neutral">{{ item.categoryId }}</span>
            <span v-if="item.failedCount > 0" class="badge err">失败 {{ item.failedCount }}</span>
            <span v-if="!item.sufficientSample" class="badge warn">样本较少</span>
          </div>
          <div class="rank-val-group">
            <strong class="tabular">{{ displayVal(item) }}</strong>
            <MetricTrend v-if="item.comparisonDelta" :delta="item.comparisonDelta" />
          </div>
        </div>
        <div class="rank-bar-bg">
          <div
            class="rank-bar-fill"
            :class="{ err: sortKey === 'failedCount', ok: sortKey === 'completedRate' }"
            :style="{ width: barWidth(item) }"
          />
        </div>
      </div>
    </div>
    <EmptyState v-else title="暂无活跃工作流记录" description="当前周期内未产生可排行的有效工作流执行。" />
  </section>
</template>

<style scoped>
.rank-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.rank-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard);
}

.rank-row:hover {
  background: var(--bg-hover);
}

.rank-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  justify-content: space-between;
}

.rank-idx {
  width: 18px;
  font-size: 12px;
  font-weight: 700;
  color: var(--text-muted);
  text-align: center;
  flex-shrink: 0;
}

.rank-names {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  flex-wrap: wrap;
}

.rank-names strong {
  font-size: 13px;
  color: var(--text-primary);
}

.rank-val-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  font-size: 13px;
}

.rank-bar-bg {
  width: 100%;
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-subtle);
  overflow: hidden;
}

.rank-bar-fill {
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--data-blue);
  transition: width var(--motion-chart) var(--ease-standard);
}

.rank-bar-fill.ok { background: var(--status-success); }
.rank-bar-fill.err { background: var(--status-error); }
</style>
