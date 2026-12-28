<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useSession } from '../../composables/useSession'
import type { ReconciliationReport } from '../../services/api'
import { fetchReconciliation } from '../../services/administration-api'
import ReconciliationSummary from '../../components/ReconciliationSummary.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'

const { token } = useSession()
const { filters, queryParamsKey } = useDashboardFilters()

const report = ref<ReconciliationReport | null>(null)
const loading = ref(false)
const error = ref('')

async function load(): Promise<void> {
  if (!token.value) return
  loading.value = true
  error.value = ''
  try {
    report.value = await fetchReconciliation(token.value, {
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      workflowId: filters.value.workflowId || undefined,
      installationId: filters.value.installationId || undefined,
    })
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载数据对账失败'
  } finally {
    loading.value = false
  }
}

watch(queryParamsKey, () => load())
onMounted(() => load())
</script>

<template>
  <div class="page-stack">
    <ErrorState v-if="error && !report" :message="error" @retry="load" />
    <LoadingSkeleton v-else-if="loading && !report" :rows="6" />
    <template v-else-if="report">
      <!-- Visual data-flow conservation pipeline -->
      <section class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">数据流一致性链路</h3>
            <span class="card-sub">严格区分原始事件、有效运行与业务事实实体，不混淆不同粒度计数</span>
          </div>
          <span class="badge" :class="report.consistent ? 'ok' : 'warn'">
            {{ report.consistent ? '对账一致' : '存在待核对差异' }}
          </span>
        </div>
        <div class="flow-strip">
          <div class="flow-node">
            <span class="fn-label">接收事件</span>
            <strong class="tabular">{{ report.receivedEvents }}</strong>
            <small>含重复 {{ report.duplicateEvents }} · 拒收 {{ report.rejectedEvents }}</small>
          </div>
          <span class="flow-arrow" aria-hidden="true">→</span>
          <div class="flow-node">
            <span class="fn-label">唯一事件</span>
            <strong class="tabular">{{ report.uniqueEvents }}</strong>
            <small>跨日补传 {{ report.crossDayBackfillEvents ?? 0 }}</small>
          </div>
          <span class="flow-arrow" aria-hidden="true">→</span>
          <div class="flow-node">
            <span class="fn-label">工作流运行投影</span>
            <strong class="tabular">{{ report.runCount }}</strong>
            <small>缺终态 {{ report.missingTerminalRuns }}</small>
          </div>
          <span class="flow-arrow" aria-hidden="true">→</span>
          <div class="flow-node">
            <span class="fn-label">业务操作事实</span>
            <strong class="tabular">{{ report.operationCount }}</strong>
            <small>投影差异 {{ report.projectionDriftCount }}</small>
          </div>
        </div>
      </section>

      <ReconciliationSummary :reconciliation="report" />
    </template>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.flow-strip {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.flow-node {
  flex: 1;
  min-width: 170px;
  padding: 14px 16px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-default);
  background: var(--bg-subtle);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.fn-label { font-size: 12px; color: var(--text-secondary); }
.flow-node strong { font-size: 24px; font-weight: 700; color: var(--text-primary); }
.flow-node small { font-size: 11px; color: var(--text-muted); }
.flow-arrow { font-size: 20px; color: var(--text-muted); font-weight: 600; }
</style>
