<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useCatalog } from '../../composables/useCatalog'
import { useConfirm } from '../../composables/useConfirm'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { usePermissions } from '../../composables/usePermissions'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { useToast } from '../../composables/useToast'
import type { EfficiencyAnalyticsResponse } from '../../models/analytics'
import { workflowLabel, type BaselineItem } from '../../services/api'
import {
  createBaseline,
  fetchBaselines,
  fetchEfficiencyAnalytics,
  updateBaselineLifecycle,
} from '../../services/analytics-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { baselineStatusLabel } from '../../utils/domain-labels'
import { formatHours, formatPercent } from '../../utils/number-format'
import { DEFAULT_REPORT_TIMEZONE, formatDateInTimeZone } from '../../utils/report-date'
import TimeSeriesChart from '../../components/charts/TimeSeriesChart.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import RefreshingBar from '../../components/common/RefreshingBar.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'
import WorkflowSelector from '../../components/filters/WorkflowSelector.vue'

const { token } = useSession()
const { canWriteBaselines } = usePermissions()
const { catalogItems } = useCatalog()
const { filters, queryParamsKey } = useDashboardFilters()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()
const { confirm } = useConfirm()
const toast = useToast()

const efficiency = ref<EfficiencyAnalyticsResponse | null>(null)
const baselines = ref<BaselineItem[]>([])
const loading = ref(false)
const error = ref('')
const msg = ref('')

const form = ref({
  workflowId: '',
  businessUnit: '',
  value: 120,
  unit: 'seconds' as 'seconds' | 'minutes',
  sampleSize: 30,
  measurementMethod: 'manual_sampling',
  sourceDescription: '',
  effectiveFrom: formatDateInTimeZone(new Date(), DEFAULT_REPORT_TIMEZONE),
  reviewStatus: 'draft' as 'draft' | 'approved',
  notes: '',
})

const selectedCatalog = computed(() =>
  catalogItems.value.find(c => c.workflow_id === form.value.workflowId) ?? null,
)

watch(selectedCatalog, entry => {
  if (entry && entry.business_unit && !form.value.businessUnit) {
    form.value.businessUnit = entry.business_unit
  }
})

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('baselines')
  loading.value = true
  error.value = ''
  try {
    const [eff, bl] = await Promise.all([
      fetchEfficiencyAnalytics(token.value, {
        from: filters.value.from || undefined,
        to: filters.value.to || undefined,
        workflowId: filters.value.workflowId || undefined,
      }, req.signal),
      fetchBaselines(token.value, req.signal),
    ])
    if (!req.isCurrent()) return
    efficiency.value = eff
    baselines.value = bl.items
    if (!form.value.workflowId && catalogItems.value.length) {
      form.value.workflowId = catalogItems.value[0].workflow_id
      form.value.businessUnit = catalogItems.value[0].business_unit || ''
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载效能基线失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

async function onCreate(): Promise<void> {
  if (!token.value || !form.value.workflowId) return
  msg.value = ''
  error.value = ''
  const sec = form.value.unit === 'minutes' ? form.value.value * 60 : form.value.value
  try {
    await createBaseline(token.value, {
      workflowId: form.value.workflowId,
      businessUnit: form.value.businessUnit.trim() || 'default_unit',
      baselineSecondsPerUnit: sec,
      sampleSize: form.value.sampleSize,
      effectiveFrom: form.value.effectiveFrom,
      measurementMethod: form.value.measurementMethod,
      sourceDescription: form.value.sourceDescription,
      reviewStatus: form.value.reviewStatus,
      notes: form.value.notes,
    })
    msg.value = '已创建基线版本'
    await load()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '创建基线失败'
  }
}

async function setStatus(baselineId: string, status: string): Promise<void> {
  if (!token.value) return
  if (status === 'deprecated') {
    const ok = await confirm({
      title: '确认停用效能基线',
      message: '停用后该基线将不再用于新产生的工时核算，历史核算保留不变。',
      confirmText: '确认停用',
      variant: 'danger',
    })
    if (!ok) return
  }
  error.value = ''
  try {
    await updateBaselineLifecycle(token.value, baselineId, { reviewStatus: status })
    toast.success(status === 'approved' ? '已审批生效' : '已停用基线')
    await load()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '更新基线状态失败'
  }
}

watch([queryParamsKey, globalVersion], () => load())
onMounted(() => load())

const sum = computed(() => efficiency.value?.summary ?? null)
</script>

<template>
  <div class="page-stack">
    <RefreshingBar :active="loading && Boolean(efficiency)" />
    <ErrorState v-if="error && !efficiency" :message="error" @retry="load" />
    <div v-if="error && efficiency" class="alert-banner err">{{ error }}</div>
    <div v-if="msg" class="alert-banner info">{{ msg }}</div>

    <KpiGrid :columns="5">
      <MetricCard title="人工等效工作量" :value="formatHours(sum?.baselineWorkloadHours, '暂未配置基线')" :accent-color="CHART_COLORS.brand" :loading="loading && !efficiency" />
      <MetricCard title="自动化执行耗时" :value="sum ? `${sum.automationWallClockHours} h` : '—'" :accent-color="CHART_COLORS.blue" :loading="loading && !efficiency" />
      <MetricCard
        title="可核算净节省工时"
        :value="sum?.estimatedNetLaborSavedHours !== null && sum?.estimatedNetLaborSavedHours !== undefined ? formatHours(sum.estimatedNetLaborSavedHours) : '暂不可计算'"
        :subtext="sum?.netSavingsReason || ''"
        :accent-color="CHART_COLORS.warn"
        :loading="loading && !efficiency"
      />
      <MetricCard title="基线覆盖率" :value="formatPercent(sum?.baselineCoverageRate)" :subtext="sum ? `${sum.baselinedOperationCount} / ${sum.verifiedOperationCount} 项已核验操作` : ''" :accent-color="CHART_COLORS.success" :loading="loading && !efficiency" />
      <MetricCard title="待补充基线工作流" :value="efficiency?.missingBaselineWorkflows.length ?? '—'" :loading="loading && !efficiency" />
    </KpiGrid>

    <div class="grid-12">
      <section class="card col-span-7">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">工时等效趋势</h3>
            <span class="card-sub">仅展示已审批基线匹配到的等效人工工作量与自动化耗时，不默认换算工资</span>
          </div>
        </div>
        <TimeSeriesChart
          v-if="efficiency && efficiency.dailyTrend.length"
          :labels="efficiency.dailyTrend.map(d => d.label)"
          :series="[
            { name: '人工等效 (h)', data: efficiency.dailyTrend.map(d => d.baselineWorkloadHours), color: CHART_COLORS.brand },
            { name: '自动化耗时 (h)', data: efficiency.dailyTrend.map(d => d.automationWallClockHours), color: CHART_COLORS.blue, type: 'bar' },
          ]"
          unit="h"
          height="240px"
        />
        <EmptyState v-else title="暂无工时趋势数据" />
      </section>

      <section class="card col-span-5">
        <div class="card-head">
          <h3 class="card-title">新增基线版本</h3>
          <span v-if="!canWriteBaselines" class="badge neutral">只读权限</span>
        </div>
        <form v-if="canWriteBaselines" class="bl-form" @submit.prevent="onCreate">
          <label class="field-label">
            <span>工作流（动态目录）</span>
            <WorkflowSelector v-model="form.workflowId" :items="catalogItems" :allow-all="false" />
          </label>
          <div class="bl-row">
            <label class="field-label" style="flex: 1">
              <span>业务单位</span>
              <input v-model="form.businessUnit" class="field-input compact" placeholder="如 publication_notice" required />
            </label>
            <label class="field-label" style="width: 110px">
              <span>单件人工耗时</span>
              <input v-model.number="form.value" type="number" min="0.1" step="0.1" class="field-input compact" required />
            </label>
            <label class="field-label" style="width: 82px">
              <span>单位</span>
              <select v-model="form.unit" class="field-select compact">
                <option value="seconds">秒</option>
                <option value="minutes">分钟</option>
              </select>
            </label>
          </div>
          <div class="bl-row">
            <label class="field-label" style="width: 96px">
              <span>样本量</span>
              <input v-model.number="form.sampleSize" type="number" min="1" class="field-input compact" />
            </label>
            <label class="field-label" style="flex: 1">
              <span>生效日期</span>
              <input v-model="form.effectiveFrom" type="date" class="field-input compact" required />
            </label>
            <label class="field-label" style="width: 108px">
              <span>初始状态</span>
              <select v-model="form.reviewStatus" class="field-select compact">
                <option value="draft">草稿</option>
                <option value="approved">已审批</option>
              </select>
            </label>
          </div>
          <label class="field-label">
            <span>测量依据/备注</span>
            <input v-model="form.notes" class="field-input compact" placeholder="说明人工抽样方式或来源" />
          </label>
          <button type="submit" class="btn primary sm">保存基线版本</button>
        </form>
        <EmptyState v-else title="仅系统管理员可修改基线" description="如需调整人工处理基线，请联系系统管理员。" />
      </section>
    </div>

    <section class="card">
      <div class="card-head">
        <h3 class="card-title">
          历史与当前基线版本
          <span class="badge neutral">{{ baselines.length }}</span>
        </h3>
        <span class="card-sub">已审批历史基线不可静默覆盖，变更需创建新版本或标记停用</span>
      </div>
      <div v-if="baselines.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>工作流</th>
              <th>业务单位</th>
              <th>单件耗时 (秒)</th>
              <th>样本量</th>
              <th>审核状态</th>
              <th>生效区间</th>
              <th v-if="canWriteBaselines">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="bl in baselines" :key="bl.baseline_id">
              <td>
                <div class="wf-cell">
                  <strong>{{ workflowLabel(bl.workflow_id) }}</strong>
                  <small>{{ bl.workflow_id }}</small>
                </div>
              </td>
              <td><code>{{ bl.business_unit }}</code></td>
              <td class="tabular"><strong>{{ bl.baseline_seconds_per_unit }}</strong></td>
              <td class="tabular">{{ bl.sample_size }}</td>
              <td><StatusBadge :status="bl.review_status" :label="baselineStatusLabel(bl.review_status)" /></td>
              <td class="mono muted nowrap">{{ bl.effective_from }} ~ {{ bl.effective_until || '长期' }}</td>
              <td v-if="canWriteBaselines" class="nowrap">
                <button v-if="bl.review_status === 'draft'" type="button" class="btn sm ghost" @click="setStatus(bl.baseline_id, 'approved')">审批生效</button>
                <button v-if="bl.review_status === 'approved'" type="button" class="btn sm ghost" @click="setStatus(bl.baseline_id, 'deprecated')">停用</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="尚未配置人工效能基线" description="系统不会自动填补猜测值（如 120 秒/件）。" />
    </section>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.bl-form { display: flex; flex-direction: column; gap: 10px; }
.bl-row { display: flex; gap: 8px; flex-wrap: wrap; }
</style>
