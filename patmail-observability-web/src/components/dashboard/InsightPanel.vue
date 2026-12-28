<script setup lang="ts">
import type { AttentionItem } from '../../models/analytics'
import EmptyState from '../common/EmptyState.vue'
import StatusBadge from '../common/StatusBadge.vue'

defineProps<{
  items: readonly AttentionItem[]
}>()

const emit = defineEmits<{ navigate: [item: AttentionItem] }>()
</script>

<template>
  <section class="card insight-card">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">
          需要关注
          <span class="badge neutral">{{ items.length }}</span>
        </h3>
        <span class="card-sub">基于透明确定性规则生成，附带数据依据与样本数量</span>
      </div>
    </div>

    <div v-if="items.length" class="insight-list">
      <div
        v-for="item in items"
        :key="item.ruleId + item.title"
        class="insight-item"
        :class="item.severity"
      >
        <div class="ins-top">
          <StatusBadge
            :status="item.severity"
            :label="item.severity === 'critical' ? '严重' : item.severity === 'warning' ? '关注' : '提示'"
          />
          <strong class="ins-title">{{ item.title }}</strong>
        </div>
        <p class="ins-detail">{{ item.detail }}</p>
        <div class="ins-foot">
          <span class="ins-meta tabular">
            依据：{{ item.evidence }} · 样本 {{ item.sampleSize }}
          </span>
          <button
            v-if="item.drilldown"
            type="button"
            class="btn ghost sm"
            @click="emit('navigate', item)"
          >
            前往查看 →
          </button>
        </div>
      </div>
    </div>
    <EmptyState
      v-else
      title="当前无显著异常提示"
      description="在当前统计周期内未触发失败突增、同步滞后或投影差异规则。"
    />
  </section>
</template>

<style scoped>
.insight-card {
  display: flex;
  flex-direction: column;
}

.insight-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.insight-item {
  border: 1px solid var(--border-default);
  border-left-width: 3px;
  border-radius: var(--radius-lg);
  padding: 10px 12px;
  background: var(--bg-card);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.insight-item.critical { border-left-color: var(--status-error); }
.insight-item.warning { border-left-color: var(--status-warn); }
.insight-item.info { border-left-color: var(--data-blue); }

.ins-top {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ins-title {
  font-size: 13px;
  color: var(--text-primary);
}

.ins-detail {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.45;
}

.ins-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ins-meta {
  font-size: 11px;
  color: var(--text-muted);
}
</style>
