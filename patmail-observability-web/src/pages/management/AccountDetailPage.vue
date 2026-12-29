<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { AccountDetailResponse } from '../../models/identity'
import { fetchAccountDetail } from '../../services/identity-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { formatDateTimeInTz } from '../../utils/duration-format'
import StackedBarChart from '../../components/charts/StackedBarChart.vue'
import CopyButton from '../../components/common/CopyButton.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'

const route = useRoute()
const router = useRouter()
const { token } = useSession()
const { filters, queryParamsKey, reportTimezone } = useDashboardFilters()
const { begin } = useRequestCancellation()

const accountId = computed(() => String(route.params.accountId || ''))
const loading = ref(false)
const error = ref('')
const detail = ref<AccountDetailResponse | null>(null)

function sourceSystemLabel(source: string | null | undefined): string {
  if (source === 'large') return '大客户'
  if (source === 'sme') return '中小客户'
  if (source === 'pcl') return 'PCL'
  return source || '未知来源'
}

function sourceSystemBadgeClass(source: string | null | undefined): string {
  if (source === 'large') return 'badge info'
  if (source === 'sme') return 'badge brand'
  if (source === 'pcl') return 'badge ok'
  return 'badge neutral'
}

function historySourceLabel(src: string): string {
  if (src === 'manual_admin') return '管理员修订'
  if (src === 'directory_sync') return '目录同步'
  if (src === 'client_observed') return '终端观测'
  if (src === 'enrollment') return '设备登记'
  return src || '—'
}

function confidenceLabel(conf: string): string {
  if (conf === 'authoritative' || conf === 'high') return '高可信'
  if (conf === 'medium') return '中可信'
  if (conf === 'low') return '低可信'
  return conf || '—'
}

function historyStatusLabel(status: string): string {
  if (status === 'active' || status === 'resolved') return '生效中'
  if (status === 'superseded' || status === 'closed') return '已替代'
  if (status === 'conflict') return '冲突'
  if (status === 'reverted') return '已撤回'
  return status || '—'
}

async function load(): Promise<void> {
  if (!token.value || !accountId.value) return
  const req = begin('account-detail')
  loading.value = true
  error.value = ''
  try {
    const res = await fetchAccountDetail(
      token.value,
      accountId.value,
      {
        from: filters.value.from || undefined,
        to: filters.value.to || undefined,
        timezone: reportTimezone.value,
      },
      req.signal,
    )
    if (req.isCurrent()) detail.value = res
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载账号详情失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch([accountId, queryParamsKey], () => {
  void load()
})

onMounted(() => {
  void load()
})
</script>

<template>
  <div class="page-stack">
    <ErrorState v-if="error && !detail" :message="error" @retry="load" />

    <section class="card">
      <div class="card-head" style="margin-bottom: 0">
        <div class="card-title-group">
          <div class="detail-head-row">
            <h3 class="card-title">{{ detail?.displayAlias || '账号详情' }}</h3>
            <span v-if="detail" :class="sourceSystemBadgeClass(detail.sourceSystemId)">
              {{ sourceSystemLabel(detail.sourceSystemId) }}
            </span>
            <span v-if="detail" class="badge neutral">
              {{ detail.currentDepartmentId || '待识别 / 不在授权范围' }}
            </span>
          </div>
          <div class="detail-id-row">
            <span class="muted">账号 ID：</span>
            <code class="mono">{{ accountId }}</code>
            <CopyButton :value="accountId" />
          </div>
        </div>
        <div class="card-actions">
          <button type="button" class="btn sm ghost" @click="router.push('/accounts')">返回账号列表</button>
          <button type="button" class="btn sm ghost" :disabled="loading" @click="load">刷新</button>
        </div>
      </div>
    </section>

    <LoadingSkeleton v-if="loading && !detail" :rows="5" height="22px" />

    <template v-else-if="detail">
      <KpiGrid :columns="6">
        <MetricCard
          title="活跃终端"
          :value="detail.activeInstallations"
          subtext="统计范围内关联安装实例"
          :accent-color="CHART_COLORS.cyan"
        />
        <MetricCard
          title="有效运行次数"
          :value="detail.executions"
          :subtext="`涉及 ${detail.workflowBreakdown.length} 个工作流`"
          :accent-color="CHART_COLORS.blue"
        />
        <MetricCard
          title="核验记录（条）"
          :value="detail.verifiedRecords"
          :subtext="detail.repeatedVerifications !== null ? `重复核验 ${detail.repeatedVerifications} 条` : '按原始核验记录汇总'"
          :accent-color="CHART_COLORS.purple"
        />
        <MetricCard
          title="核验业务量（件）"
          :value="detail.verifiedItemCount ?? detail.verifiedRecords"
          subtext="按事件 itemCount 汇总"
          :accent-color="CHART_COLORS.brand"
        />
        <MetricCard
          title="唯一成果"
          :value="detail.uniqueOutcomes === null ? '不可确定' : detail.uniqueOutcomes"
          :subtext="detail.dedupCapability === 'full' ? '完整去重口径' : detail.dedupCapability === 'partial' ? '部分可去重' : '暂无去重键'"
          :accent-color="CHART_COLORS.success"
        />
        <MetricCard
          title="范围内部门数"
          :value="detail.departmentsInRange.length"
          :subtext="detail.departmentsInRange.length ? detail.departmentsInRange.join('、') : '待识别部门'"
          :accent-color="CHART_COLORS.brand"
        />
      </KpiGrid>

      <div class="grid-12">
        <section class="card col-span-6">
          <div class="card-head">
            <div class="card-title-group">
              <h3 class="card-title">
                工作流分布
                <span class="badge neutral tabular">{{ detail.workflowBreakdown.length }}</span>
              </h3>
              <span class="card-sub">按有效运行与异常运行拆解</span>
            </div>
          </div>
          <template v-if="detail.workflowBreakdown.length">
            <div class="chart-box">
              <StackedBarChart
                :labels="detail.workflowBreakdown.map(w => w.workflowId)"
                :series="[
                  { name: '正常完成/其他', data: detail.workflowBreakdown.map(w => Math.max(0, w.executions - w.errorRuns)), color: CHART_COLORS.blue },
                  { name: '异常运行', data: detail.workflowBreakdown.map(w => w.errorRuns), color: CHART_COLORS.error },
                ]"
                height="220px"
              />
            </div>
            <div class="table-wrap" style="margin-top: 12px">
              <table>
                <thead>
                  <tr>
                    <th>工作流</th>
                    <th>运行次数</th>
                    <th>异常次数</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="wf in detail.workflowBreakdown" :key="wf.workflowId">
                    <td class="mono">{{ wf.workflowId }}</td>
                    <td class="tabular"><strong>{{ wf.executions }}</strong></td>
                    <td class="tabular" :class="{ 'err-num': wf.errorRuns > 0 }">{{ wf.errorRuns }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
          <EmptyState v-else title="暂无工作流记录" description="当前日期范围内该账号尚未产生工作流执行记录。" />
        </section>

        <section class="card col-span-6">
          <div class="card-head">
            <div class="card-title-group">
              <h3 class="card-title">
                授权范围内历史部门变更
                <span class="badge neutral tabular">{{ detail.departmentHistory.length }}</span>
              </h3>
              <span class="card-sub">事件按发生时刻匹配当时的归属部门</span>
            </div>
          </div>
          <div v-if="detail.departmentHistory.length" class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>部门</th>
                  <th>生效时段</th>
                  <th>来源</th>
                  <th>可信度</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(h, idx) in detail.departmentHistory" :key="idx">
                  <td><strong>{{ h.department_id || '未分配' }}</strong></td>
                  <td class="nowrap muted">
                    {{ formatDateTimeInTz(h.valid_from, reportTimezone, h.valid_from) }}
                    →
                    {{ h.valid_to ? formatDateTimeInTz(h.valid_to, reportTimezone, h.valid_to) : '至今' }}
                  </td>
                  <td>{{ historySourceLabel(h.source) }}</td>
                  <td>{{ confidenceLabel(h.confidence) }}</td>
                  <td><StatusBadge :status="h.status" :label="historyStatusLabel(h.status)" /></td>
                </tr>
              </tbody>
            </table>
          </div>
          <EmptyState v-else title="暂无历史部门记录" description="当前授权范围内未查到该账号的部门变更历史。" />
        </section>
      </div>

      <section v-if="detail.installations.length" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              关联终端
              <span class="badge neutral tabular">{{ detail.installations.length }}</span>
            </h3>
            <span class="card-sub">仅授权运维 / 管理员可见</span>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>安装实例 ID</th>
                <th>运行次数</th>
                <th>最近业务时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="inst in detail.installations" :key="inst.installationId">
                <td>
                  <div class="id-inline">
                    <code class="mono">{{ inst.installationId }}</code>
                    <CopyButton :value="inst.installationId" />
                  </div>
                </td>
                <td class="tabular"><strong>{{ inst.executions }}</strong></td>
                <td class="nowrap muted">{{ formatDateTimeInTz(inst.lastBusinessAt, reportTimezone, '—') }}</td>
                <td>
                  <button
                    type="button"
                    class="btn sm ghost"
                    @click="router.push({ path: '/runs', query: { installationId: inst.installationId } })"
                  >
                    查看运行记录
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.detail-head-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.detail-id-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 12px;
}

.id-inline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.chart-box {
  width: 100%;
  min-width: 0;
}

.err-num {
  color: var(--status-error-text);
  font-weight: 600;
}

.nowrap {
  white-space: nowrap;
}
</style>
