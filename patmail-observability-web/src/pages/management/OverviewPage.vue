<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { CLEAR_FILTER, useDrilldown } from '../../composables/useDrilldown'
import { usePermissions } from '../../composables/usePermissions'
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
import { fetchActivityHeatmap, fetchAnalyticsOverview, fetchAnalyticsTrends } from '../../services/overview-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { summarizeMultiUnitVerification } from '../../utils/metric-semantics'
import { formatHours, formatPercent } from '../../utils/number-format'
import BusinessVolumeGrid from '../../components/BusinessVolumeGrid.vue'
import DistributionChart, { type DistributionSlice } from '../../components/charts/DistributionChart.vue'
import HeatmapChart from '../../components/charts/HeatmapChart.vue'
import TimeSeriesChart, { type TimeSeriesDef } from '../../components/charts/TimeSeriesChart.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import DataQualityBanner from '../../components/dashboard/DataQualityBanner.vue'
import InsightPanel from '../../components/dashboard/InsightPanel.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'
import WorkflowRanking from '../../components/dashboard/WorkflowRanking.vue'

type TrendMetric = 'totalRuns' | 'completedRuns' | 'partialRuns' | 'failedRuns' | 'activeTerminals' | 'automationDurationMs'
type TrendStyle = 'line' | 'area' | 'bar'

const router = useRouter()
const { token } = useSession()
const { canReadErrors, canReadInstallations, canReadRuns, canReadEfficiency } = usePermissions()
const { filters, filterError, queryParamsKey, setReportTimezone, updateFilters } = useDashboardFilters()
const { goTo, goToRuns, goToWorkflowDetail } = useDrilldown()
const { begin } = useRequestCancellation()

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
const windowCoverageErr = ref('')

const trendMetric = ref<TrendMetric>('totalRuns')
const trendStyle = ref<TrendStyle>('area')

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
    // Backward-compatible fallback for Phase 12.0 servers/mocks returning /metrics/overview shape
    const legacyQs = buildQueryString({
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      departmentId: filters.value.departmentId || undefined,
    })
    const legacy = await apiGet<OverviewMetrics>(`/api/v1/metrics/overview${legacyQs}`, token.value, req.signal)
    if (!req.isCurrent()) return
    const total = Math.max(0, Number(legacy.totalRuns) || 0)
    const completed = Math.max(0, Number(legacy.workflowCompletedCount) || 0)
    const partial = Math.max(0, Number(legacy.workflowPartialCount) || 0)
    const failed = Math.max(0, Number(legacy.workflowFailedCount) || 0)
    overview.value = {
      organizationId: legacy.organizationId || '',
      reportTimezone: legacy.reportTimezone || 'Asia/Shanghai',
      metricDefinitionsVersion: 'legacy-fallback',
      generatedAt: new Date().toISOString(),
      dataAsOf: legacy.lastDataSyncedAt ?? null,
      effectiveFilter: {},
      comparisonRange: null,
      identityMode: legacy.identityMode ?? ((legacy.activeUsers ?? 0) > 0 ? 'pseudonymous_user' : 'terminal_only'),
      dataQuality: {
        status: legacy.catalogSnapshotConsistent === false ? 'degraded' : 'good',
        unclassifiedEventCount: legacy.unclassifiedEventCount ?? 0,
        incompleteContractEventCount: legacy.incompleteContractEventCount ?? 0,
        unavailableContractEventCount: legacy.unavailableContractEventCount ?? 0,
        catalogPendingApprovalEventCount: 0,
        catalogSnapshotConsistent: legacy.catalogSnapshotConsistent ?? true,
        catalogRecoveryPending: legacy.catalogRecoveryPending ?? false,
        missingTerminalRuns: 0,
        projectionDriftCount: 0,
        syncedInstallations: legacy.syncedInstallations ?? 0,
        totalInstallations: legacy.totalInstallations ?? 0,
        unsyncedInstallations: legacy.unsyncedInstallations ?? 0,
        offlineInstallations: legacy.unsyncedInstallations ?? 0,
        syncFailedInstallations: 0,
        notes: [],
      },
      coverage: {
        catalogWorkflowCount: 0,
        activeWorkflowCount: 0,
        newWorkflowCount: 0,
        coverageRate: null,
        measuredWorkflowCount: 0,
        baselinedWorkflowCount: 0,
      },
      current: {
        totalRuns: total,
        pageVisitCount: legacy.pageVisitCount ?? 0,
        workflowCompletedCount: completed,
        workflowPartialCount: partial,
        workflowFailedCount: failed,
        workflowCancelledCount: legacy.workflowCancelledCount ?? 0,
        workflowBlockedCount: legacy.workflowBlockedCount ?? 0,
        workflowInterruptedCount: legacy.workflowInterruptedCount ?? 0,
        noOpRunCount: legacy.noOpRunCount ?? 0,
        unknownOutcomeRunCount: legacy.unknownOutcomeRunCount ?? 0,
        incompleteRunCount: 0,
        subWorkflowRunCount: 0,
        activeTerminals: legacy.activeTerminals ?? 0,
        activeUsers: legacy.activeUsers ?? 0,
        confirmedOperationCount: legacy.confirmedOperationCount ?? 0,
        measurementFactCount: legacy.measurementFactCount ?? 0,
        verifiedItems: legacy.verifiedItems ?? 0,
        failedItems: legacy.failedItems ?? 0,
        pendingItems: legacy.pendingItems ?? 0,
        skippedItems: legacy.skippedItems ?? 0,
        unknownItems: legacy.unknownItems ?? 0,
        automationWallClockHours: legacy.automationWallClockHours ?? 0,
        baselineWorkloadHours: legacy.baselineWorkloadHours ?? null,
        humanInterventionHours: legacy.humanInterventionHours ?? null,
        estimatedNetLaborSavedHours: legacy.estimatedNetLaborSavedHours ?? null,
        estimatedSavedHours: legacy.estimatedSavedHours ?? null,
        completedRate: total > 0 ? completed / total : null,
        partialRate: total > 0 ? partial / total : null,
        failedRate: total > 0 ? failed / total : null,
        volumeByUnit: legacy.volumeByUnit ?? [],
      },
      deltas: null,
      attentionItems: [],
      sparkline: [],
    }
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
    if (res && Array.isArray(res.series)) {
      trends.value = res
    } else {
      trends.value = null
    }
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
    const wfLegacy = await apiGet<{ items: Array<{ workflowId: string; categoryId: string; runCount: number; activeUsers: number; confirmedSuccessRate: number | null; avgDurationMs: number; p50DurationMs: number; p95DurationMs: number; errorCount: number }> }>(`/api/v1/metrics/workflows${legacyWfQs}`, token.value, req.signal)
    if (!req.isCurrent()) return
    ranking.value = {
      organizationId: '',
      reportTimezone: 'Asia/Shanghai',
      generatedAt: new Date().toISOString(),
      dataAsOf: null,
      summary: { catalogCount: wfLegacy.items.length, activeCount: wfLegacy.items.filter(w => w.runCount > 0).length, measuredCount: 0, baselinedCount: 0, anomalousCount: 0, pendingConfigCount: 0 },
      items: (wfLegacy.items ?? []).map(w => ({
        workflowId: w.workflowId,
        displayName: w.workflowId,
        categoryId: w.categoryId,
        status: w.runCount > 0 ? 'active_used' : 'registered_unused',
        runCount: w.runCount,
        activeTerminals: 0,
        activeUsers: w.activeUsers,
        groupIdentityMode: w.activeUsers > 0 ? 'pseudonymous_user' : 'terminal_only',
        completedCount: 0,
        partialCount: 0,
        failedCount: 0,
        otherCount: w.runCount,
        completedRate: w.confirmedSuccessRate,
        partialRate: null,
        failedRate: null,
        avgDurationMs: w.avgDurationMs,
        p50DurationMs: w.p50DurationMs,
        p95DurationMs: w.p95DurationMs,
        errorAffectedRuns: w.errorCount,
        errorCount: w.errorCount,
        operationCount: 0,
        volumeByUnit: [],
        hasMeasurementConfig: false,
        hasApprovedBaseline: false,
        baselineWorkloadHours: null,
        estimatedSavedHours: null,
        comparisonDelta: null,
        sufficientSample: w.runCount >= 10,
      })),
    }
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
    if (res && Array.isArray(res.cells)) {
      heatmap.value = res
    } else {
      heatmap.value = null
    }
  } catch (err) {
    if (!req.isCurrent()) return
    heatmapErr.value = err instanceof Error ? err.message : '热力图加载失败'
  }
}

async function loadWindowCoverage(): Promise<void> {
  if (!token.value) return
  const req = begin('window-coverage')
  windowCoverageErr.value = ''
  try {
    const res = await fetchWindowCoverage(
      token.value,
      {
        departmentId: filters.value.departmentId || undefined,
      },
      req.signal,
    )
    if (!req.isCurrent()) return
    if (res && typeof res.rosterCount === 'number' && typeof res.windowDate === 'string') {
      windowCoverage.value = res
    } else {
      windowCoverage.value = null
    }
  } catch (err) {
    if (!req.isCurrent()) return
    windowCoverage.value = null
    windowCoverageErr.value = err instanceof Error ? err.message : '同步窗口覆盖加载失败'
  }
}

function loadAll(): void {
  void Promise.allSettled([loadOverview(), loadTrends(), loadRanking(), loadHeatmap(), loadWindowCoverage()])
}

watch(queryParamsKey, () => loadAll())
onMounted(() => loadAll())

const cur = computed(() => overview.value?.current ?? null)
const sparkValues = computed(() => (overview.value?.sparkline ?? []).map(s => s.totalRuns))

const runSharesText = computed(() => {
  const c = cur.value
  if (!c) return ''
  const other = Math.max(
    0,
    c.totalRuns - c.workflowCompletedCount - c.workflowPartialCount - c.workflowFailedCount,
  )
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
    return `用户身份未采集（不将终端数视为员工人数）`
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

const trendLabels = computed(() => (trends.value?.series ?? []).map(p => p.label))

const trendSeriesDefs = computed<TimeSeriesDef[]>(() => {
  const t = trends.value
  if (!t) return []
  const meta: Record<TrendMetric, { label: string; color: string }> = {
    totalRuns: { label: '有效执行次数', color: CHART_COLORS.blue },
    completedRuns: { label: '完整完成次数', color: CHART_COLORS.success },
    partialRuns: { label: '部分完成次数', color: CHART_COLORS.cyan },
    failedRuns: { label: '失败次数', color: CHART_COLORS.error },
    activeTerminals: { label: '活跃终端数', color: CHART_COLORS.purple },
    automationDurationMs: { label: '累计耗时 (s)', color: CHART_COLORS.brand },
  }
  const m = meta[trendMetric.value]
  const pick = (p: AnalyticsTrendsResponse['series'][number]) => {
    const v = p[trendMetric.value]
    if (v === null || v === undefined) return null
    return trendMetric.value === 'automationDurationMs' ? Math.round((v / 1000) * 10) / 10 : v
  }
  const mainSeries: TimeSeriesDef = {
    name: m.label,
    data: t.series.map(pick),
    color: m.color,
    type: trendStyle.value === 'bar' ? 'bar' : 'line',
    area: trendStyle.value === 'area',
  }
  const out: TimeSeriesDef[] = [mainSeries]
  if (t.comparisonSeries.length > 0 && trendStyle.value !== 'bar') {
    const compData = t.series.map((_, idx) => {
      const cp = t.comparisonSeries[idx]
      return cp ? pick(cp) : null
    })
    out.push({
      name: '上周期对比',
      data: compData,
      color: CHART_COLORS.slate,
      type: 'line',
      dashed: true,
    })
  }
  return out
})

const distributionSlices = computed<DistributionSlice[]>(() => {
  const c = cur.value
  if (!c) return []
  return [
    { key: 'completed', label: '完整完成', value: c.workflowCompletedCount, color: CHART_COLORS.success },
    { key: 'partial', label: '部分完成', value: c.workflowPartialCount, color: CHART_COLORS.cyan },
    { key: 'failed', label: '失败', value: c.workflowFailedCount, color: CHART_COLORS.error },
    { key: 'cancelled', label: '已取消', value: c.workflowCancelledCount, color: CHART_COLORS.slate },
    { key: 'blocked', label: '已阻塞', value: c.workflowBlockedCount, color: CHART_COLORS.warn },
    { key: 'interrupted', label: '已中断', value: c.workflowInterruptedCount, color: '#D97706' },
    { key: 'no_op', label: '无业务操作', value: c.noOpRunCount, color: '#A3B1C6' },
    { key: 'unknown', label: '未知/其他', value: c.unknownOutcomeRunCount, color: '#7C8BA1' },
  ]
})

function onTrendPointClick(_label: string, idx: number): void {
  const pt = trends.value?.series[idx]
  if (!pt) return
  const from = pt.drilldownFrom ?? pt.bucketStart ?? (pt.bucket.length === 10 ? pt.bucket : undefined)
  const to = pt.drilldownTo ?? pt.bucketEnd ?? (pt.bucket.length === 10 ? pt.bucket : undefined)
  if (!from || !to) return
  goToRuns({
    from,
    to,
    preset: CLEAR_FILTER,
    weekday: CLEAR_FILTER,
    hour: CLEAR_FILTER,
    runGroup: 'counted',
  })
}

function onHeatmapCellClick(weekday: number, hour: number): void {
  goToRuns({
    runGroup: 'counted',
    weekday: String(weekday),
    hour: String(hour),
  })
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
  <div class="overview-page">
    <DataQualityBanner
      :data-as-of="overview?.dataAsOf ?? null"
      :quality="overview?.dataQuality ?? null"
      :timezone="overview?.reportTimezone"
      :effective-range-text="effectiveRangeText"
      @open-installations="goTo('/installations')"
      @open-reconciliation="goTo('/reconciliation')"
    />

    <section v-if="windowCoverage" class="card" data-testid="window-coverage-card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">午间同步窗口覆盖（{{ windowCoverage.windowDate }}）</h3>
          <span class="card-sub">
            [{{ windowCoverage.windowStart }}, {{ windowCoverage.windowEnd }}) {{ windowCoverage.timezone }} · 策略 rev {{ windowCoverage.policyRevision }}
          </span>
        </div>
        <span class="badge" :class="windowCoverage.inProgress ? 'info' : windowCoverage.unverifiedCount === 0 && windowCoverage.rosterCount > 0 ? 'ok' : 'warn'">
          {{ windowCoverage.inProgress ? '窗口进行中' : '窗口已闭合' }}
        </span>
      </div>
      <div v-if="windowCoverage.rosterCount === 0" class="muted" style="font-size: 13px">暂无适用终端</div>
      <div v-else class="window-cov-grid">
        <div class="wc-stat">
          <span class="wc-label">按时检查覆盖</span>
          <strong class="tabular">{{ windowCoverage.checkExecutedCount }} / {{ windowCoverage.rosterCount }}（{{ formatPercent(windowCoverage.checkCoverageRate) }}）</strong>
        </div>
        <div class="wc-stat">
          <span class="wc-label">已验证业务上传</span>
          <strong class="tabular">{{ windowCoverage.businessUploadVerifiedCount }} 台</strong>
          <small class="muted">占名单 {{ formatPercent(windowCoverage.businessUploadShare) }}</small>
        </div>
        <div class="wc-stat">
          <span class="wc-label">无业务检查已验证</span>
          <strong class="tabular">{{ windowCoverage.emptyCheckVerifiedCount }} 台</strong>
        </div>
        <div class="wc-stat">
          <span class="wc-label">待核实</span>
          <strong class="tabular">{{ windowCoverage.unverifiedCount }} 台</strong>
        </div>
      </div>
      <div v-if="windowCoverage.unverifiedByReason && Object.keys(windowCoverage.unverifiedByReason).length" class="wc-reasons">
        <button
          v-for="(cnt, code) in windowCoverage.unverifiedByReason"
          :key="code"
          type="button"
          class="wc-chip"
          @click="router.push({ path: '/installations', query: { windowReason: code } })"
        >
          {{ code }}：{{ cnt }}
        </button>
      </div>
    </section>

    <ErrorState v-if="overviewErr && !overview" :message="overviewErr" @retry="loadOverview" />

    <!-- Row 1: 6 Core KPI Cards -->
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

    <!-- Row 2: Execution Trend (8) + Outcome Distribution (4) -->
    <div class="grid-12">
      <section class="card col-span-8">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">自动化执行趋势</h3>
            <span class="card-sub">按业务发生时间（occurredAt）聚合 · 与午间批次上传时间严格分离</span>
          </div>
          <div class="card-actions">
            <select v-model="trendMetric" class="field-select compact" aria-label="趋势指标">
              <option value="totalRuns">有效执行</option>
              <option value="completedRuns">完整完成</option>
              <option value="partialRuns">部分完成</option>
              <option value="failedRuns">失败次数</option>
              <option value="activeTerminals">活跃终端</option>
              <option value="automationDurationMs">自动化耗时</option>
            </select>
            <div class="segmented" role="group" aria-label="时间粒度">
              <button
                v-for="g in (['auto', 'hour', 'day', 'week'] as const)"
                :key="g"
                type="button"
                class="seg-btn"
                :class="{ active: filters.granularity === g }"
                @click="updateFilters({ granularity: g })"
              >
                {{ g === 'auto' ? '自动' : g === 'hour' ? '时' : g === 'day' ? '天' : '周' }}
              </button>
            </div>
            <div class="segmented" role="group" aria-label="图表样式">
              <button type="button" class="seg-btn" :class="{ active: trendStyle === 'area' }" @click="trendStyle = 'area'">面积</button>
              <button type="button" class="seg-btn" :class="{ active: trendStyle === 'line' }" @click="trendStyle = 'line'">折线</button>
              <button type="button" class="seg-btn" :class="{ active: trendStyle === 'bar' }" @click="trendStyle = 'bar'">柱状</button>
            </div>
          </div>
        </div>
        <LoadingSkeleton v-if="trendsLoading && !trends" :rows="6" height="24px" />
        <ErrorState v-else-if="trendsErr && !trends" :message="trendsErr" @retry="loadTrends" />
        <TimeSeriesChart
          v-else-if="trendLabels.length"
          :labels="trendLabels"
          :series="trendSeriesDefs"
          :unit="trendMetric === 'automationDurationMs' ? 's' : ''"
          height="250px"
          show-zoom
          @point-click="onTrendPointClick"
        />
        <div v-else class="empty">当前筛选范围内暂无趋势数据</div>
      </section>

      <section class="card col-span-4">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">运行结果分布</h3>
            <span class="card-sub">点击任意状态直接下钻至对应运行记录</span>
          </div>
        </div>
        <DistributionChart
          v-if="cur && cur.totalRuns > 0"
          :slices="distributionSlices"
          center-label="有效执行"
          :center-value="cur.totalRuns"
          height="190px"
          @slice-click="onDistributionClick"
        />
        <div v-else class="empty">当前周期暂无有效运行记录</div>
      </section>
    </div>

    <!-- Row 3: Workflow Ranking (6) + Business Volume Grid (6) -->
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
        <BusinessVolumeGrid
          v-if="cur?.volumeByUnit?.length"
          :items="cur.volumeByUnit"
        />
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

    <!-- Row 4: Activity Heatmap (7) + Attention Insights (5) -->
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

<style scoped>
.overview-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.window-cov-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
}
.wc-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-default);
}
.wc-label { font-size: 12px; color: var(--text-secondary); }
.wc-stat strong { font-size: 18px; color: var(--text-primary); }
.wc-reasons { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.wc-chip {
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--text-secondary);
  cursor: pointer;
}
.wc-chip:hover { border-color: var(--brand-primary); color: var(--brand-primary); }
</style>
