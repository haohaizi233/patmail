<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { AccountCoverageResponse, AccountSummaryItem } from '../../models/identity'
import { fetchAccountCoverage, fetchAccounts } from '../../services/identity-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { exportRowsToCsv } from '../../utils/csv-export'
import { dedupCapabilityLabel, sourceSystemBadgeClass, sourceSystemLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import Pagination from '../../components/common/Pagination.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'

const PAGE_SIZE = 20

const router = useRouter()
const { token } = useSession()
const { filters, queryParamsKey, reportTimezone } = useDashboardFilters()
const { begin } = useRequestCancellation()
const { globalVersion, topicVersion } = useRefreshBus()
const identityVer = topicVersion('identity')

const loading = ref(false)
const error = ref('')
const coverage = ref<AccountCoverageResponse | null>(null)
const items = ref<AccountSummaryItem[]>([])
const total = ref(0)
const page = ref(1)
const searchText = ref('')
const sourceSystemId = ref('')
const businessDepartmentId = ref('')
let searchTimer: ReturnType<typeof setTimeout> | null = null

const offset = computed(() => (page.value - 1) * PAGE_SIZE)

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—'
  return `${(v * 100).toFixed(1)}%`
}

function dedupLabel(cap: AccountSummaryItem['dedupCapability']): string {
  return dedupCapabilityLabel(cap)
}

function dedupStatus(cap: AccountSummaryItem['dedupCapability']): string {
  if (cap === 'full') return 'complete'
  if (cap === 'partial') return 'partial'
  return 'unknown'
}

function onPageChange(nextOffset: number): void {
  page.value = Math.floor(nextOffset / PAGE_SIZE) + 1
}

function resetLocalFilters(): void {
  searchText.value = ''
  sourceSystemId.value = ''
  businessDepartmentId.value = ''
  page.value = 1
}

function onExportCsv(): void {
  exportRowsToCsv('patmail-accounts', items.value, [
    { label: '账号别名', value: r => r.displayAlias },
    { label: '账号ID', value: r => r.accountId },
    { label: '来源系统', value: r => sourceSystemLabel(r.sourceSystemId) },
    { label: '发生时部门', value: r => r.departmentsInRange.map(d => r.departmentsInRangeNames?.[d] || d).join(' / ') || '待识别部门' },
    { label: '活跃终端', value: r => r.activeInstallations },
    { label: '运行次数', value: r => r.executions },
    { label: '异常运行', value: r => r.errorRuns },
    { label: '核验记录(条)', value: r => r.verifiedRecords },
    { label: '核验业务量(件)', value: r => r.verifiedItemCount ?? r.verifiedRecords },
    { label: '唯一成果', value: r => r.uniqueOutcomes ?? '不可确定' },
  ])
}

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('accounts')
  loading.value = true
  error.value = ''
  try {
    const deptFilter = businessDepartmentId.value.trim() || filters.value.departmentId || undefined
    const commonParams = {
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      timezone: reportTimezone.value,
      sourceSystemId: sourceSystemId.value || undefined,
      businessDepartmentId: deptFilter,
      workflowId: filters.value.workflowId || undefined,
    }
    const [cov, list] = await Promise.all([
      fetchAccountCoverage(token.value, commonParams, req.signal),
      fetchAccounts(
        token.value,
        {
          ...commonParams,
          q: searchText.value.trim() || undefined,
          page: page.value,
          pageSize: PAGE_SIZE,
        },
        req.signal,
      ),
    ])
    if (req.isCurrent()) {
      coverage.value = cov
      items.value = list.items
      total.value = list.total
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) {
      error.value = err instanceof Error ? err.message : '加载账号统计失败'
    }
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch(searchText, () => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    if (page.value !== 1) page.value = 1
    else void load()
  }, 300)
})

watch([sourceSystemId, businessDepartmentId], () => {
  if (page.value !== 1) {
    page.value = 1
    return
  }
  void load()
})

watch([page, queryParamsKey, globalVersion, identityVer], () => {
  void load()
})

onMounted(() => {
  void load()
})
</script>

<template>
  <div class="page-stack">
    <ErrorState v-if="error && !coverage && !items.length" :message="error" @retry="load" />

    <KpiGrid :columns="6">
      <MetricCard
        title="活跃知易通账号"
        :value="coverage?.activeAccounts ?? '—'"
        :subtext="coverage ? `页面访问 ${coverage.pageVisits} 次` : ''"
        :accent-color="CHART_COLORS.blue"
        definition="统计周期内产生有效工作流运行的唯一知易通账号数量。"
        note="账号数不等于自然人数，同一账号可能在多台终端登录。"
        :loading="loading && !coverage"
      />
      <MetricCard
        title="活跃终端"
        :value="coverage?.activeInstallations ?? '—'"
        subtext="已产生业务运行的安装实例"
        :accent-color="CHART_COLORS.cyan"
        definition="统计周期内上报过有效业务运行的插件安装实例数。"
        :loading="loading && !coverage"
      />
      <MetricCard
        title="有效运行次数"
        :value="coverage?.executions ?? '—'"
        :subtext="coverage ? `已识别账号 ${coverage.identifiedRuns} 次` : ''"
        :accent-color="CHART_COLORS.purple"
        definition="纳入统计口径的工作流执行总次数。"
        :loading="loading && !coverage"
      />
      <MetricCard
        title="账号识别率"
        :value="fmtPct(coverage?.identityCoverage)"
        :subtext="coverage ? `${coverage.identifiedRuns} / ${coverage.executions} 次运行` : ''"
        :accent-color="CHART_COLORS.success"
        definition="能够明确归属到唯一知易通账号的有效运行占比。"
        denominator="有效运行次数"
        :loading="loading && !coverage"
      />
      <MetricCard
        title="业务部门识别率"
        :value="fmtPct(coverage?.departmentCoverage)"
        :subtext="coverage ? `${coverage.departmentResolvedRuns} / ${coverage.executions} 次运行` : ''"
        :accent-color="CHART_COLORS.warn"
        definition="按发生时刻历史部门关系成功解析业务部门的运行占比。"
        denominator="有效运行次数"
        :loading="loading && !coverage"
      />
      <MetricCard
        title="核验记录 / 业务量 / 唯一成果"
        :value="coverage ? `${coverage.verifiedRecords}条 / ${coverage.verifiedItemCount ?? coverage.verifiedRecords}件 / ${coverage.uniqueOutcomes === null ? '不可确定' : coverage.uniqueOutcomes}` : '—'"
        :subtext="coverage && coverage.repeatedVerifications !== null ? `跨端重复核验 ${coverage.repeatedVerifications} 条` : '记录数、业务件数与去重成果分列展示'"
        :accent-color="CHART_COLORS.brand"
        definition="核验记录数（条）、核验业务量（件，按 itemCount 累加）与按跨设备去重键聚合的唯一成果数。"
        :loading="loading && !coverage"
      />
    </KpiGrid>

    <div
      v-if="coverage && coverage.identifiedRuns === 0 && coverage.executions > 0 && (coverage.observedAccountsCount ?? 0) > 0"
      class="alert-banner warn"
    >
      已同步到 <strong>{{ coverage.observedAccountsCount }}</strong> 个知易通账号（可在「终端管理」查看），但当前日期范围内的
      <strong>{{ coverage.executions }}</strong> 次历史运行均发生在身份归属启用前，未附带运行级账号/部门快照。升级插件并产生新运行同步后，此处识别率与账号明细会自动更新。
    </div>

    <div class="alert-banner info">
      口径说明：知易通账号数不等于自然人数；同一账号可在多台终端使用，业务成果按跨设备去重键聚合；跨部门活跃账号不可直接相加。
    </div>

    <section class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">
            账号明细
            <span class="badge neutral tabular">{{ total }}</span>
          </h3>
          <span class="card-sub">点击任意账号行查看工作流分布、历史部门变更与关联终端</span>
        </div>
        <div class="filter-bar" style="margin-bottom: 0">
          <input
            v-model="searchText"
            class="field-input compact"
            placeholder="搜索账号名称、ID 或部门"
            style="width: 180px"
            @keyup.enter="load"
          />
          <select v-model="sourceSystemId" class="field-select compact" aria-label="来源系统">
            <option value="">全部来源系统</option>
            <option value="large">大客户 (large)</option>
            <option value="sme">中小客户 (sme)</option>
            <option value="pcl">PCL (pcl)</option>
          </select>
          <input
            v-model="businessDepartmentId"
            class="field-input compact"
            placeholder="按业务部门 ID 筛选"
            style="width: 170px"
            @keyup.enter="load"
          />
          <button
            v-if="searchText || sourceSystemId || businessDepartmentId"
            type="button"
            class="btn sm ghost"
            @click="resetLocalFilters"
          >
            重置
          </button>
          <button v-if="items.length" type="button" class="btn sm ghost" @click="onExportCsv">导出 CSV</button>
          <button type="button" class="btn sm ghost" :disabled="loading" @click="load">刷新</button>
        </div>
      </div>

      <div v-if="error && items.length" class="alert-banner err" style="margin-bottom: 12px">{{ error }}</div>

      <LoadingSkeleton v-if="loading && !items.length" :rows="6" height="22px" />
      <div v-else-if="items.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>账号别名</th>
              <th>来源</th>
              <th>发生时部门</th>
              <th>活跃终端</th>
              <th>运行次数</th>
              <th>异常运行</th>
              <th>核验记录（条）</th>
              <th>核验业务量（件）</th>
              <th>唯一成果（去重）</th>
              <th>去重状态</th>
              <th>最近业务时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in items"
              :key="row.accountId"
              class="row-clickable"
              @click="router.push(`/accounts/${encodeURIComponent(row.accountId)}`)"
            >
              <td>
                <div class="wf-cell">
                  <strong>{{ row.displayAlias }}</strong>
                  <small>{{ row.accountId }}</small>
                </div>
              </td>
              <td>
                <span :class="sourceSystemBadgeClass(row.sourceSystemId)">
                  {{ sourceSystemLabel(row.sourceSystemId) }}
                </span>
              </td>
              <td>
                <div v-if="row.departmentsInRange.length" class="unit-badges">
                  <span v-for="dept in row.departmentsInRange" :key="dept" class="badge neutral" :title="dept">
                    {{ row.departmentsInRangeNames?.[dept] || dept }}
                  </span>
                </div>
                <span v-else class="badge warn">待识别部门</span>
              </td>
              <td class="tabular">{{ row.activeInstallations }}</td>
              <td class="tabular"><strong>{{ row.executions }}</strong></td>
              <td class="tabular" :class="{ 'err-num': row.errorRuns > 0 }">{{ row.errorRuns }}</td>
              <td class="tabular">{{ row.verifiedRecords }}</td>
              <td class="tabular">{{ row.verifiedItemCount ?? row.verifiedRecords }}</td>
              <td class="tabular">
                <strong>{{ row.uniqueOutcomes === null ? '不可确定' : row.uniqueOutcomes }}</strong>
              </td>
              <td><StatusBadge :status="dedupStatus(row.dedupCapability)" :label="dedupLabel(row.dedupCapability)" /></td>
              <td class="nowrap muted">
                <span v-if="row.lastBusinessAt">{{ formatDateTimeInTz(row.lastBusinessAt, reportTimezone, '—') }}</span>
                <span v-else-if="row.lastObservedAt" title="暂无运行级业务记录，显示最近在线观测时间">
                  最近在线：{{ formatDateTimeInTz(row.lastObservedAt, reportTimezone, '—') }}
                </span>
                <span v-else>—</span>
              </td>
              <td>
                <button
                  type="button"
                  class="btn sm ghost"
                  @click.stop="router.push(`/accounts/${encodeURIComponent(row.accountId)}`)"
                >
                  详情
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState
        v-else
        title="当前范围尚无已识别账号"
        description="请尝试放宽日期范围、来源系统或业务部门筛选条件。"
        :action-label="sourceSystemId || businessDepartmentId ? '清空筛选' : ''"
        @action="resetLocalFilters"
      />

      <Pagination
        v-if="total > 0"
        :total="total"
        :limit="PAGE_SIZE"
        :offset="offset"
        @change="onPageChange"
      />
    </section>
  </div>
</template>

<style scoped>
.err-num {
  color: var(--status-error-text);
  font-weight: 600;
}

.nowrap {
  white-space: nowrap;
}
</style>
