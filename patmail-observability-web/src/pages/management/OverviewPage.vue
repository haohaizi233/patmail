<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { CLEAR_FILTER, useDrilldown } from '../../composables/useDrilldown'
import { usePermissions } from '../../composables/usePermissions'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type {
  ActivityHeatmapResponse,
  AnalyticsOverviewResponse,
  AnalyticsTrendsResponse,
  AttentionItem,
  WorkflowRankingResponse,
} from '../../models/analytics'
import { apiGet, unitLabel, type OverviewMetrics } from '../../services/api'
import { buildQueryString } from '../../services/api-client'
import { fetchWorkflowRanking } from '../../services/analytics-api'
import { fetchWindowCoverage, type WindowCoverageResponse } from '../../services/administration-api'
import { adaptLegacyOverview, adaptLegacyWorkflowRanking, type LegacyWorkflowMetricsItem } from '../../services/legacy-adapters'
import { fetchActivityHeatmap, fetchAnalyticsOverview, fetchAnalyticsTrends } from '../../services/overview-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { summarizeMultiUnitVerification } from '../../utils/metric-semantics'
import { formatHours, formatPercent } from '../../utils/number-format'
import BusinessVolumeGrid from '../../components/BusinessVolumeGrid.vue'
import HeatmapChart from '../../components/charts/HeatmapChart.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import RefreshingBar from '../../components/common/RefreshingBar.vue'
import DataQualityBanner from '../../components/dashboard/DataQualityBanner.vue'
import InsightPanel from '../../components/dashboard/InsightPanel.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'
import WorkflowRanking from '../../components/dashboard/WorkflowRanking.vue'
import OverviewTrendSection from '../../components/overview/OverviewTrendSection.vue'
import OverviewWindowCoverageCard from '../../components/overview/OverviewWindowCoverageCard.vue'

const router = useRouter()
const { token } = useSession()
const { canReadErrors, canReadInstallations, canReadRuns, canReadEfficiency } = usePermissions()
const { filters, filterError, queryParamsKey, setReportTimezone, updateFilters } = useDashboardFilters()
const { goTo, goToRuns, goToWorkflowDetail } = useDrilldown()
const { begin } = useRequestCancellation()
const { globalVersion, topicVersion } = useRefreshBus()

const catalogVer = topicVersion('catalog')

const overview = ref<AnalyticsOverviewResponse | null>(null)
const overviewErr = ref('')
const overviewLoading = ref(false)

const trends = ref<AnalyticsTrendsResponse | null>(null)
const trendsErr = ref('')
const trendsLoading = ref(false)

const ranking = ref<WorkflowRankingResponse | null>(null)
const rankingErr = ref('')

const heatmap = ref<ActivityHeatmapResponse | null>(null)
const heatmapErr = ref('')

const windowCoverage = ref<WindowCoverageResponse | null>(null)

function commonParams() {
  const f = filters.value
  return {
    from: f.from || undefined,
    to: f.to || undefined,
    workflowId: f.workflowId || undefined,
    departmentId: f.departmentId || undefined,
    installationId: f.installationId || undefined,
    extensionVersion: f.extensionVersion || undefined,
    category: f.category || undefined,
    comparison: f.comparison,
  }
}

async function loadOverview(): Promise<void> {
  if (!token.value || filterError.value) return
  const req = begin('overview')
  overviewLoading.value = true
  overviewErr.value = ''
  try {
    const res = await fetchAnalyticsOverview(token.value, commonParams(), req.signal)
    if (!req.isCurrent()) return
    if (res && res.current) {
      overview.value = res
      if (res.reportTimezone) setReportTimezone(res.reportTimezone)
      return
    }
    const legacyQs = buildQueryString({
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      departmentId: filters.value.departmentId || undefined,
    })
    const legacy = await apiGet<OverviewMetrics>(`/api/v1/metrics/overview${legacyQs}`, token.value, req.signal)
    if (!req.isCurrent()) return
    overview.value = adaptLegacyOverview(legacy)
    if (legacy.reportTimezone) setReportTimezone(legacy.reportTimezone)
  } catch (err) {
    if (!req.isCurrent()) return
    overviewErr.value = err instanceof Error ? err.message : '总览指标加载失败'
  } finally {
    if (req.isCurrent()) overviewLoading.value = false
  }
}

async function loadTrends(): Promise<void> {
  if (!token.value || filterError.value) return
  const req = begin('trends')
  trendsLoading.value = true
  trendsErr.value = ''
  try {
    const res = await fetchAnalyticsTrends(
      token.value,
      { ...commonParams(), granularity: filters.value.granularity },
      req.signal,
    )
    if (!req.isCurrent()) return
    trends.value = res && Array.isArray(res.series) ? res : null
  } catch (err) {
    if (!req.isCurrent()) return
    trendsErr.value = err instanceof Error ? err.message : '趋势数据加载失败'
  } finally {
    if (req.isCurrent()) trendsLoading.value = false
  }
}

async function loadRanking(): Promise<void> {
  if (!token.value || filterError.value) return
  const req = begin('ranking')
  rankingErr.value = ''
  try {
    const res = await fetchWorkflowRanking(token.value, commonParams(), req.signal)
    if (!req.isCurrent()) return
    const items = Array.isArray(res?.items) ? res.items : []
    // CR-03: Legitimate empty ranking response from Phase 12.1 API must stay empty (never fall back to legacy /metrics/workflows).
    if (res && Array.isArray(res.items) && (res.summary !== undefined || res.organizationId !== undefined || (items.length > 0 && 'displayName' in items[0]))) {
      ranking.value = res
      return
    }
    const legacyWfQs = buildQueryString({
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      departmentId: filters.value.departmentId || undefined,
    })
    const wfLegacy = await apiGet<{ items: LegacyWorkflowMetricsItem[] }>(`/api/v1/metrics/workflows${legacyWfQs}`, token.value, req.signal)
    if (!req.isCurrent()) return
    ranking.value = adaptLegacyWorkflowRanking(wfLegacy.items ?? [])
  } catch (err) {
    if (!req.isCurrent()) return
    rankingErr.value = err instanceof Error ? err.message : '工作流排行加载失败'
  }
}

async function loadHeatmap(): Promise<void> {
  if (!token.value || filterError.value) return
  const req = begin('heatmap')
  heatmapErr.value = ''
  try {
    const res = await fetchActivityHeatmap(token.value, commonParams(), req.signal)
    if (!req.isCurrent()) return
    heatmap.value = res && Array.isArray(res.cells) ? res : null
  } catch (err) {
    if (!req.isCurrent()) return
    heatmapErr.value = err instanceof Error ? err.message : '热力图加载失败'
  }
}

async function loadWindowCoverage(): Promise<void> {
  if (!token.value) return
  const req = begin('window-coverage')
  try {
    const res = await fetchWindowCoverage(
      token.value,
      { departmentId: filters.value.departmentId || undefined },
      req.signal,
    )
    if (!req.isCurrent()) return
    windowCoverage.value = res && typeof res.rosterCount === 'number' && typeof res.windowDate === 'string' ? res : null
  } catch {
    if (!req.isCurrent()) return
    windowCoverage.value = null
  }
}

function loadAll(): void {
  void Promise.allSettled([loadOverview(), loadTrends(), loadRanking(), loadHeatmap(), loadWindowCoverage()])
}

watch([queryParamsKey, globalVersion, catalogVer], () => loadAll())
onMounted(() => loadAll())

const cur = computed(() => overview.value?.current ?? null)
const sparkValues = computed(() => (overview.value?.sparkline ?? []).map(s => s.totalRuns))

const runSharesText = computed(() => {
  const c = cur.value
  if (!c) return ''
  const other = Math.max(0, c.totalRuns - c.workflowCompletedCount - c.workflowPartialCount - c.workflowFailedCount)
  return `完成 ${formatPercent(c.completedRate)} · 部分 ${formatPercent(c.partialRate)} · 失败 ${formatPercent(c.failedRate)}${other > 0 ? ` · 其他 ${other} 次` : ''} · 页面访问 ${c.pageVisitCount}`
})

const identityValue = computed(() => {
  const c = cur.value
  if (!c) return '—'
  if (overview.value?.identityMode === 'account_identity' || (c.activeAccounts ?? 0) > 0) {
    return `${c.activeAccounts ?? 0} 个账号 / ${c.activeTerminals} 台`
  }
  if (overview.value?.identityMode === 'pseudonymous_user') {
    return `${c.activeUsers} 人 / ${c.activeTerminals} 台`
  }
  return `${c.activeTerminals} 台终端`
})

const identitySub = computed(() => {
  const c = cur.value
  if (!c) return ''
  if (overview.value?.identityMode === 'account_identity') {
    return `已识别 ${c.activeAccounts ?? 0} 个知易通账号（不将终端数视为员工人数）`
  }
  if (overview.value?.identityMode === 'terminal_only') {
    return '用户身份未采集（不将终端数视为员工人数）'
  }
  if (overview.value?.identityMode === 'mixed') {
    if ((c.activeAccounts ?? 0) > 0) {
      return `混合身份：已识别 ${c.activeAccounts} 个账号，部分运行待归属`
    }
    return `混合身份：已识别 ${c.activeUsers} 人，部分终端未上报用户身份`
  }
  return `已识别 ${c.activeUsers} 名去重用户`
})

const workflowCoverageSub = computed(() => {
  const cov = overview.value?.coverage
  if (!cov) return ''
  const rate = cov.coverageRate !== null ? `覆盖率 ${formatPercent(cov.coverageRate)}` : '目录分母待确认'
  return `可用目录 ${cov.catalogWorkflowCount} 个 · ${rate}${cov.newWorkflowCount > 0 ? ` · 新增 ${cov.newWorkflowCount}` : ''}`
})

const verificationSummary = computed(() =>
  summarizeMultiUnitVerification(cur.value?.volumeByUnit ?? [], unitLabel),
)

const effectiveRangeText = computed(() => {
  const f = filters.value
  if (f.from && f.to) return `统计范围：${f.from} 至 ${f.to}`
  if (f.from) return `统计范围：自 ${f.from} 起`
  if (f.to) return `统计范围：截至 ${f.to}`
  return '统计范围：全部已上报数据'
})

const savingsTitle = computed(() => {
  const c = cur.value
  if (c && c.estimatedNetLaborSavedHours === null && c.baselineWorkloadHours !== null) {
    return '人工等效工作量'
  }
  return '预计节省工时'
})

const savingsDisplay = computed(() => {
  const c = cur.value
  if (!c) return '—'
  if (c.estimatedNetLaborSavedHours !== null) return formatHours(c.estimatedNetLaborSavedHours)
  if (c.baselineWorkloadHours !== null) return formatHours(c.baselineWorkloadHours)
  return '暂未配置基线'
})

const savingsSub = computed(() => {
  const c = cur.value
  if (!c) return ''
  const wall = `自动化耗时 ${c.automationWallClockHours} h`
  if (c.baselineWorkloadHours === null) return `${wall} · 点击前往配置人工基线`
  return `${wall} · 尚未采集人工介入时间，暂不核算净节省`
})

function onTrendPointClick(_label: string, idx: number): void {
  const pt = trends.value?.series[idx]
  if (!pt) return
  const from = pt.drilldownFrom ?? pt.bucketStart ?? (pt.bucket.length === 10 ? pt.bucket : undefined)
  const to = pt.drilldownTo ?? pt.bucketEnd ?? (pt.bucket.length === 10 ? pt.bucket : undefined)
  if (!from || !to) return
  goToRuns({ from, to, preset: CLEAR_FILTER, weekday: CLEAR_FILTER, hour: CLEAR_FILTER, runGroup: 'counted' })
}

function onHeatmapCellClick(weekday: number, hour: number): void {
  goToRuns({ runGroup: 'counted', weekday: String(weekday), hour: String(hour) })
}

function onDistributionClick(key: string): void {
  const map: Record<string, string> = {
    completed: 'success',
    partial: 'partial_success',
    failed: 'failed',
    cancelled: 'cancelled',
    blocked: 'blocked',
    interrupted: 'interrupted',
    no_op: 'no_op',
    unknown: 'unknown',
  }
  goToRuns({ status: map[key] ?? '', runGroup: 'counted' })
}

const visibleAttentionItems = computed(() => {
  const raw = overview.value?.attentionItems ?? []
  return raw.map(item => {
    const path = item.drilldown?.path ?? ''
    let allowed = true
    if (path.startsWith('/errors') && !canReadErrors.value) allowed = false
    else if (path.startsWith('/installations') && !canReadInstallations.value) allowed = false
    else if (path.startsWith('/runs') && !canReadRuns.value) allowed = false
    else if (path.startsWith('/baselines') && !canReadEfficiency.value) allowed = false
    return allowed ? item : { ...item, drilldown: undefined }
  })
})

function onInsightNavigate(item: AttentionItem): void {
  if (!item.drilldown) return
  void router.push({ path: item.drilldown.path, query: item.drilldown.query })
}
</script>

<template>
  <div class="page-stack">
    <RefreshingBar :active="overviewLoading && Boolean(overview)" />

    <DataQualityBanner
      :data-as-of="overview?.dataAsOf ?? null"
      :quality="overview?.dataQuality ?? null"
      :timezone="overview?.reportTimezone"
      :effective-range-text="effectiveRangeText"
      @open-installations="goTo('/installations')"
      @open-reconciliation="goTo('/reconciliation')"
    />

    <OverviewWindowCoverageCard
      v-if="windowCoverage"
      :coverage="windowCoverage"
      @reason-click="code => router.push({ path: '/installations', query: { windowReason: code } })"
    />

    <ErrorState v-if="overviewErr && !overview" :message="overviewErr" @retry="loadOverview" />

    <KpiGrid :columns="6">
      <MetricCard
        title="有效执行次数"
        :value="cur ? cur.totalRuns : '—'"
        :subtext="runSharesText"
        :delta="overview?.deltas?.totalRuns"
        :sparkline="sparkValues"
        :sparkline-color="CHART_COLORS.blue"
        :accent-color="CHART_COLORS.blue"
        :loading="overviewLoading && !overview"
        clickable
        test-id="kpi-effective-runs"
        definition="经 RunEligibilityPolicy 校验后的有效顶级工作流执行次数，不含页面访问与孤立请求。"
        note="点击下钻至对应筛选条件下的有效运行列表。"
        @click="goToRuns({ runGroup: 'counted' })"
      />
      <MetricCard
        title="自动化使用范围"
        :value="identityValue"
        :subtext="identitySub"
        :delta="overview?.identityMode === 'terminal_only' ? overview?.deltas?.activeTerminals : overview?.deltas?.activeUsers"
        :accent-color="CHART_COLORS.purple"
        :loading="overviewLoading && !overview"
        test-id="kpi-identity"
        definition="统计周期内产生有效执行的活跃终端与去重用户身份。"
        note="当无身份信息时严格展示未采集，绝不将终端数当作员工人数。"
      />
      <MetricCard
        title="活跃工作流"
        :value="overview ? `${overview.coverage.activeWorkflowCount} / ${overview.coverage.catalogWorkflowCount}` : '—'"
        :subtext="workflowCoverageSub"
        :delta="overview?.deltas?.activeWorkflows"
        :accent-color="CHART_COLORS.cyan"
        :loading="overviewLoading && !overview"
        clickable
        definition="当前周期产生有效运行的工作流数量，对比动态目录中的可用工作流总数。"
        note="目录数量动态读取，不含硬编码常量。"
        @click="goTo('/workflows')"
      />
      <MetricCard
        title="完整完成率"
        :value="cur ? formatPercent(cur.completedRate) : '—'"
        :subtext="cur ? `${cur.workflowCompletedCount} / ${cur.totalRuns} 次（不含部分完成）` : ''"
        :delta="overview?.deltas?.completedRate"
        :accent-color="CHART_COLORS.success"
        :loading="overviewLoading && !overview"
        clickable
        definition="完整完成运行数 ÷ 有效运行总数。"
        denominator="有效运行总数（totalRuns）"
        note="部分完成、未知结果均不并入完整完成。"
        @click="goToRuns({ status: 'success', runGroup: 'counted' })"
      />
      <MetricCard
        title="业务产出（分单位）"
        :value="verificationSummary.primary"
        :subtext="verificationSummary.detail"
        :accent-color="CHART_COLORS.brand"
        :loading="overviewLoading && !overview"
        test-id="kpi-verification-rate"
        definition="按 (workflowId, metricId, businessUnit, measurementVersion) 分组核验，严禁跨单位相加。"
        denominator="已核验 + 业务失败（跳过项不进入分母）"
      />
      <MetricCard
        :title="savingsTitle"
        :value="savingsDisplay"
        :subtext="savingsSub"
        :accent-color="CHART_COLORS.warn"
        :loading="overviewLoading && !overview"
        clickable
        test-id="kpi-savings"
        definition="仅在存在已审批且时间有效的人工基线与可比口径时核算节省工时。"
        note="未配置基线时显示暂未配置，不展示虚假 0 小时。"
        @click="goTo('/baselines')"
      />
    </KpiGrid>

    <OverviewTrendSection
      :trends="trends"
      :trends-loading="trendsLoading"
      :trends-err="trendsErr"
      :granularity="filters.granularity"
      :current="cur"
      @granularity-change="g => updateFilters({ granularity: g })"
      @retry-trends="loadTrends"
      @trend-point-click="onTrendPointClick"
      @distribution-click="onDistributionClick"
    />

    <div class="grid-12">
      <div class="col-span-6">
        <ErrorState v-if="rankingErr && !ranking" :message="rankingErr" @retry="loadRanking" />
        <WorkflowRanking
          v-else
          :items="ranking?.items ?? []"
          :limit="8"
          @select="goToWorkflowDetail"
          @view-all="goTo('/workflows')"
        />
      </div>

      <div class="col-span-6">
        <BusinessVolumeGrid v-if="cur?.volumeByUnit?.length" :items="cur.volumeByUnit" />
        <section v-else class="card">
          <div class="card-head">
            <div class="card-title-group">
              <h3 class="card-title">业务产量分析</h3>
              <span class="card-sub">按工作流与业务单位分组统计</span>
            </div>
          </div>
          <div class="empty">当前周期暂无分单位业务产量记录</div>
        </section>
      </div>
    </div>

    <div class="grid-12">
      <section class="card col-span-7">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">工作日与小时使用规律</h3>
            <span class="card-sub">严格按事件发生时间（occurredAt）统计，避免午间集中上传造成虚假高峰</span>
          </div>
          <span class="badge neutral tabular">样本 {{ heatmap?.totalRuns ?? 0 }}</span>
        </div>
        <ErrorState v-if="heatmapErr && !heatmap" :message="heatmapErr" @retry="loadHeatmap" />
        <HeatmapChart
          v-else-if="heatmap && heatmap.cells?.length"
          :cells="heatmap.cells"
          :max-count="heatmap.maxCount"
          height="250px"
          @cell-click="(wd, hr) => onHeatmapCellClick(wd, hr)"
        />
        <div v-else class="empty">暂无足够的时间分布数据</div>
      </section>

      <div class="col-span-5">
        <InsightPanel :items="visibleAttentionItems" @navigate="onInsightNavigate" />
      </div>
    </div>
  </div>
</template>
