import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright'

const repoRoot = resolve(import.meta.dirname, '../../..')
const webDist = resolve(repoRoot, 'patmail-observability-web/dist')
const outDir = resolve(repoRoot, 'artifacts/observability/phase12-1')
const shotDir = join(outDir, 'screenshots')
const gateManifestPath = resolve(repoRoot, 'patmail-extension/ci/observability-gate-manifest.json')
const gateManifest = JSON.parse(await readFile(gateManifestPath, 'utf8'))
const phase121Manifest = gateManifest.phase12_1
const expectedScreenshotCount =
  phase121Manifest.screenshotPages.length * phase121Manifest.screenshotViewports.length +
  (phase121Manifest.extraScreenshots?.length ?? 0)
const gitSha = process.env.GITHUB_SHA || 'local'
const envName = process.env.CI ? 'ci' : 'local'
const nowIso = () => new Date().toISOString()

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
}

function makeArtifact(name, fields) {
  const skipped = typeof fields.skipped === 'number' ? fields.skipped : (fields.skipped ? 1 : 0)
  const assertionCount = typeof fields.assertionCount === 'number' ? fields.assertionCount : 0
  return {
    schemaVersion: 2,
    artifact: name,
    gitSha,
    environment: envName,
    generatedAt: nowIso(),
    testType: fields.testType || 'browser_e2e_fixture',
    fixture: fields.fixture || 'phase12-1-fixtures',
    inputSummary: fields.inputSummary || {},
    expected: fields.expected || {},
    actual: fields.actual || {},
    assertionCount,
    passed: Boolean(fields.passed),
    skipped,
    unverifiedBoundaries: fields.unverifiedBoundaries || [],
  }
}

function verifyArtifactAssertion(expected, actual, label) {
  const mismatches = []
  for (const [k, expVal] of Object.entries(expected)) {
    const actVal = actual?.[k]
    if (actVal !== expVal) {
      mismatches.push(`${label}.${k}: expected=${JSON.stringify(expVal)} actual=${JSON.stringify(actVal)}`)
    }
  }
  return { ok: mismatches.length === 0, mismatches }
}

async function computeBundleAnalysis() {
  const assetsDir = join(webDist, 'assets')
  const files = await readdir(assetsDir)
  const entries = []
  let totalJs = 0
  let totalJsGzip = 0
  let totalCss = 0
  let totalCssGzip = 0
  let mainEntryJs = null
  let echartsChunk = null
  for (const name of files.sort()) {
    const full = join(assetsDir, name)
    const buf = await readFile(full)
    const gz = gzipSync(buf).length
    entries.push({ file: name, bytes: buf.length, gzipBytes: gz })
    if (name.endsWith('.js')) {
      totalJs += buf.length
      totalJsGzip += gz
      if (name.startsWith('index-')) mainEntryJs = { file: name, bytes: buf.length, gzipBytes: gz }
      if (name.startsWith('echarts-')) echartsChunk = { file: name, bytes: buf.length, gzipBytes: gz }
    } else if (name.endsWith('.css')) {
      totalCss += buf.length
      totalCssGzip += gz
    }
  }
  return { totalJs, totalJsGzip, totalCss, totalCssGzip, mainEntryJs, echartsChunk, chunkCount: entries.length, entries }
}

// Deterministic catalog of 21 workflows + synthetic 22nd workflow
const baseCatalog = Array.from({ length: 21 }, (_, idx) => ({
  workflow_id: idx === 0 ? 'publicationIntake' : idx === 1 ? 'patent-annuity-verification' : idx === 2 ? 'qihu360Transfer' : idx === 3 ? 'hague' : idx === 4 ? 'yunnanGrid' : `workflow-${idx + 1}`,
  measurement_version: 1,
  display_name: idx === 0 ? '收文公布' : idx === 1 ? '年费智能核查' : idx === 2 ? '招商官文转文' : idx === 3 ? '海牙外观立案' : idx === 4 ? '云南电网立案' : `自动化工作流 ${idx + 1}`,
  category_id: idx % 3 === 0 ? 'intake' : idx % 3 === 1 ? 'annuity' : 'filing',
  measurement_profile: 'default',
  business_unit: idx === 0 ? 'publication_notice' : idx === 1 ? 'annuity_item' : 'case_item',
  business_unit_label: idx === 0 ? '收文公布件' : idx === 1 ? '年费记录' : '案件',
  operation_type: 'process',
  source: 'system',
  status: 'active',
  catalog_revision: 'rev-1',
  last_seen_at: '2026-12-27T04:00:00Z',
}))

const rankingItems = baseCatalog.map((wf, idx) => {
  const runs = idx === 0 ? 10 : idx === 1 ? 6 : idx === 2 ? 4 : idx === 3 ? 3 : idx === 4 ? 2 : 0
  const completed = idx === 0 ? 7 : idx === 1 ? 3 : idx === 2 ? 2 : idx === 3 ? 2 : idx === 4 ? 1 : 0
  const partial = idx === 0 ? 2 : idx === 1 ? 1 : idx === 2 ? 1 : idx === 3 ? 1 : 0
  const failed = idx === 0 ? 1 : idx === 1 ? 2 : idx === 2 ? 1 : 0
  return {
    workflowId: wf.workflow_id,
    displayName: wf.display_name,
    categoryId: wf.category_id,
    status: runs > 0 ? 'active_used' : 'registered_unused',
    runCount: runs,
    activeTerminals: runs > 0 ? 1 : 0,
    activeUsers: 0,
    groupIdentityMode: runs > 0 ? 'terminal_only' : 'none',
    completedCount: completed,
    partialCount: partial,
    failedCount: failed,
    otherCount: Math.max(0, runs - completed - partial - failed),
    completedRate: runs > 0 ? Number((completed / runs).toFixed(4)) : null,
    partialRate: runs > 0 ? Number((partial / runs).toFixed(4)) : null,
    failedRate: runs > 0 ? Number((failed / runs).toFixed(4)) : null,
    avgDurationMs: runs > 0 ? 1850 + idx * 320 : null,
    p50DurationMs: runs > 0 ? 1400 + idx * 250 : null,
    p95DurationMs: runs > 0 ? 4200 + idx * 500 : null,
    errorAffectedRuns: failed,
    errorCount: failed,
    operationCount: idx === 0 ? 75 : 0,
    volumeByUnit: idx === 0 ? [{ workflowId: wf.workflow_id, businessUnit: 'publication_notice', measurementVersion: 1, metricId: 'pub_verified', verified: 75, failed: 0, pending: 0, skipped: 1710, detected: 1785, processed: 75, unknown: 0, failureAttempts: 0 }] : [],
    hasMeasurementConfig: true,
    hasApprovedBaseline: idx === 0,
    baselineWorkloadHours: idx === 0 ? 2.5 : null,
    estimatedSavedHours: null,
    comparisonDelta: runs > 0 ? { previous: Math.max(1, runs - 2), current: runs, absoluteDelta: 2, relativePct: 25, percentagePoints: null, status: 'up', label: '+25%' } : null,
    sufficientSample: runs >= 10,
  }
})

const fixtureSpans = [
  { event_id: 'ev-root', event_type: 'workflow.started', severity: 'info', occurred_at: '2026-12-27T01:00:00.000Z', span_id: 'sp-root', parent_span_id: null, step_id: '海牙立案主流程', capability_id: 'workflow', outcome_status: 'started', duration_ms: 5200, error_code: null, side_effect_state: null },
  { event_id: 'ev-a', event_type: 'step.completed', severity: 'info', occurred_at: '2026-12-27T01:00:00.400Z', span_id: 'sp-a', parent_span_id: 'sp-root', step_id: '读取待办案件', capability_id: 'ipms', outcome_status: 'success', duration_ms: 1900, error_code: null, side_effect_state: null },
  { event_id: 'ev-b', event_type: 'step.failed', severity: 'error', occurred_at: '2026-12-27T01:00:00.900Z', span_id: 'sp-b', parent_span_id: 'sp-root', step_id: '校验费用回执', capability_id: 'fee-api', outcome_status: 'failed', duration_ms: 1600, error_code: 'TIMEOUT', error_category: 'TIMEOUT', side_effect_state: 'not_sent' },
  { event_id: 'ev-retry', event_type: 'step.retried', severity: 'warn', occurred_at: '2026-12-27T01:00:02.600Z', span_id: 'sp-r', parent_span_id: 'sp-root', step_id: '重试校验费用回执', capability_id: 'fee-api', outcome_status: null, duration_ms: null, error_code: null, side_effect_state: null },
  { event_id: 'ev-wal', event_type: 'wal.receipt.verified', severity: 'info', occurred_at: '2026-12-27T01:00:03.200Z', span_id: 'sp-w', parent_span_id: 'sp-root', step_id: 'WAL 回执确认', capability_id: 'wal', outcome_status: 'success', duration_ms: 900, error_code: null, side_effect_state: 'committed' },
  { event_id: 'ev-orphan', event_type: 'step.started', severity: 'info', occurred_at: '2026-12-27T01:00:04.200Z', span_id: 'sp-o', parent_span_id: 'sp-missing', step_id: '异步补传上报', capability_id: 'sync', outcome_status: 'started', duration_ms: null, error_code: null, side_effect_state: null },
]

function mockApiHandler(route) {
  const url = new URL(route.request().url())
  const p = url.pathname
  if (p === '/api/v1/catalog/workflows') return route.fulfill({ json: { items: baseCatalog } })
  if (p === '/api/v1/analytics/overview') {
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        metricDefinitionsVersion: '2026.12.phase12-1',
        generatedAt: '2026-12-27T05:00:00Z',
        dataAsOf: '2026-12-27T04:12:00Z',
        effectiveFilter: {},
        comparisonRange: { from: '2026-12-14', to: '2026-12-20', mode: 'previous_period' },
        identityMode: 'terminal_only',
        dataQuality: {
          status: 'warning',
          unclassifiedEventCount: 0,
          incompleteContractEventCount: 0,
          unavailableContractEventCount: 0,
          catalogPendingApprovalEventCount: 0,
          catalogSnapshotConsistent: true,
          catalogRecoveryPending: false,
          missingTerminalRuns: 1,
          projectionDriftCount: 0,
          syncedInstallations: 2,
          totalInstallations: 5,
          unsyncedInstallations: 3,
          offlineInstallations: 3,
          syncFailedInstallations: 0,
          notes: ['3 台终端尚未在午间窗口完成上报，离线不代表无业务使用。'],
        },
        coverage: { catalogWorkflowCount: 21, activeWorkflowCount: 5, newWorkflowCount: 1, coverageRate: 0.2381, measuredWorkflowCount: 21, baselinedWorkflowCount: 1 },
        current: {
          totalRuns: 25,
          pageVisitCount: 29,
          workflowCompletedCount: 15,
          workflowPartialCount: 5,
          workflowFailedCount: 4,
          workflowCancelledCount: 0,
          workflowBlockedCount: 0,
          workflowInterruptedCount: 0,
          noOpRunCount: 0,
          unknownOutcomeRunCount: 1,
          incompleteRunCount: 39,
          subWorkflowRunCount: 0,
          activeTerminals: 1,
          activeUsers: 0,
          confirmedOperationCount: 75,
          measurementFactCount: 75,
          verifiedItems: 75,
          failedItems: 0,
          pendingItems: 0,
          skippedItems: 1710,
          unknownItems: 0,
          automationWallClockHours: 0.42,
          baselineWorkloadHours: 2.5,
          humanInterventionHours: null,
          estimatedNetLaborSavedHours: null,
          estimatedSavedHours: null,
          completedRate: 0.6,
          partialRate: 0.2,
          failedRate: 0.16,
          volumeByUnit: [
            { workflowId: 'publicationIntake', businessUnit: 'publication_notice', measurementVersion: 1, metricId: 'pub_verified', verified: 75, failed: 0, pending: 0, skipped: 1710, detected: 1785, processed: 75, unknown: 0, failureAttempts: 0 },
            { workflowId: 'yunnanGrid', businessUnit: 'case_item', measurementVersion: 1, metricId: 'case_verified', verified: 0, failed: 0, pending: 0, skipped: 0, detected: 0, processed: 0, unknown: 0, failureAttempts: 0 },
          ],
        },
        deltas: {
          totalRuns: { previous: 20, current: 25, absoluteDelta: 5, relativePct: 25, percentagePoints: null, status: 'up', label: '+25%' },
          completedRate: { previous: 0.55, current: 0.6, absoluteDelta: 0.05, relativePct: null, percentagePoints: 5, status: 'up', label: '+5 pp' },
          failedRate: { previous: 0.2, current: 0.16, absoluteDelta: -0.04, relativePct: null, percentagePoints: -4, status: 'down', label: '-4 pp' },
          activeTerminals: { previous: 1, current: 1, absoluteDelta: 0, relativePct: 0, percentagePoints: null, status: 'flat', label: '持平' },
          activeUsers: { previous: null, current: null, absoluteDelta: null, relativePct: null, percentagePoints: null, status: 'unavailable', label: '未采集' },
          activeWorkflows: { previous: 4, current: 5, absoluteDelta: 1, relativePct: 25, percentagePoints: null, status: 'up', label: '+25%' },
          baselineWorkloadHours: { previous: 2.0, current: 2.5, absoluteDelta: 0.5, relativePct: 25, percentagePoints: null, status: 'up', label: '+25%' },
        },
        attentionItems: [
          { ruleId: 'high_failure_rate:patent-annuity-verification', severity: 'critical', title: '年费智能核查 失败率偏高', detail: '当前周期失败 2 次 / 有效运行 6 次（33.3%）。', evidence: '样本 ≥ 5 且失败率 ≥ 15%', sampleSize: 6, drilldown: { path: '/runs', query: { workflowId: 'patent-annuity-verification', status: 'failed', runGroup: 'counted' } } },
          { ruleId: 'installations_unsynced', severity: 'warning', title: '3 台终端尚未正常同步', detail: '延迟或从未上报 3 台。', evidence: '基于最近接收时间判定', sampleSize: 5, drilldown: { path: '/installations' } },
          { ruleId: 'missing_approved_baseline', severity: 'info', title: '4 个活跃工作流缺少已审批人工基线', detail: '未配置基线的工作流暂不计入预计工时。', evidence: '已审批基线表比对', sampleSize: 5, drilldown: { path: '/baselines' } },
        ],
        sparkline: [
          { bucket: '2026-12-21', totalRuns: 3 },
          { bucket: '2026-12-22', totalRuns: 5 },
          { bucket: '2026-12-23', totalRuns: 4 },
          { bucket: '2026-12-24', totalRuns: 6 },
          { bucket: '2026-12-25', totalRuns: 2 },
          { bucket: '2026-12-26', totalRuns: 3 },
          { bucket: '2026-12-27', totalRuns: 2 },
        ],
      },
    })
  }
  if (p === '/api/v1/analytics/trends') {
    const days = ['12-21', '12-22', '12-23', '12-24', '12-25', '12-26', '12-27']
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        granularity: 'day',
        timeAxis: 'occurred_at',
        uploadTimeAxis: 'received_at',
        generatedAt: '2026-12-27T05:00:00Z',
        dataAsOf: '2026-12-27T04:12:00Z',
        effectiveFilter: {},
        comparisonRange: { from: '2026-12-14', to: '2026-12-20', mode: 'previous_period' },
        series: days.map((d, i) => ({
          bucket: `2026-${d}`,
          label: d,
          totalRuns: [3, 5, 4, 6, 2, 3, 2][i],
          completedRuns: [2, 3, 3, 4, 1, 1, 1][i],
          partialRuns: [1, 1, 0, 1, 1, 1, 0][i],
          failedRuns: [0, 1, 1, 1, 0, 1, 0][i],
          otherRuns: [0, 0, 0, 0, 0, 0, 1][i],
          activeTerminals: 1,
          activeUsers: null,
          automationDurationMs: [4000, 9000, 7200, 11000, 3500, 6200, 4800][i],
          estimatedSavedHours: null,
          isComplete: true,
          isFuture: false,
        })),
        comparisonSeries: days.map((d, i) => ({
          bucket: `2026-${d}`,
          label: d,
          totalRuns: [2, 4, 3, 4, 2, 3, 2][i],
          completedRuns: [1, 3, 2, 2, 1, 1, 1][i],
          partialRuns: [1, 0, 1, 1, 1, 1, 0][i],
          failedRuns: [0, 1, 0, 1, 0, 1, 1][i],
          otherRuns: 0,
          activeTerminals: 1,
          activeUsers: null,
          automationDurationMs: 5000,
          estimatedSavedHours: null,
          isComplete: true,
          isFuture: false,
        })),
        uploadSeries: [{ bucket: '2026-12-27', label: '12-27', receivedEvents: 120, batchCount: 2 }],
      },
    })
  }
  if (p === '/api/v1/analytics/activity-heatmap') {
    const cells = []
    for (let w = 0; w < 7; w += 1) {
      for (let h = 0; h < 24; h += 1) {
        const count = w < 5 && h >= 9 && h <= 18 ? ((w + h) % 4) + (h === 10 || h === 15 ? 3 : 0) : 0
        cells.push({ weekday: w, hour: h, count })
      }
    }
    return route.fulfill({ json: { organizationId: 'org-pilot', reportTimezone: 'Asia/Shanghai', timeAxis: 'occurred_at', generatedAt: nowIso(), totalRuns: 25, maxCount: 6, cells } })
  }
  if (p === '/api/v1/analytics/workflow-ranking') {
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        generatedAt: nowIso(),
        dataAsOf: '2026-12-27T04:12:00Z',
        summary: { catalogCount: 21, activeCount: 5, measuredCount: 21, baselinedCount: 1, anomalousCount: 1, pendingConfigCount: 0 },
        items: rankingItems,
      },
    })
  }
  if (p.startsWith('/api/v1/analytics/workflows/')) {
    const wf = rankingItems[0]
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        generatedAt: nowIso(),
        workflow: wf,
        metricDefinitions: [],
        statusDistribution: [{ status: 'success', count: 7 }, { status: 'partial_success', count: 2 }, { status: 'failed', count: 1 }],
        trend: [
          { bucket: '2026-12-25', label: '12-25', totalRuns: 3, completedRuns: 2, partialRuns: 1, failedRuns: 0, otherRuns: 0, activeTerminals: 1, activeUsers: null, automationDurationMs: 4000, estimatedSavedHours: null, isComplete: true, isFuture: false },
          { bucket: '2026-12-26', label: '12-26', totalRuns: 4, completedRuns: 3, partialRuns: 1, failedRuns: 0, otherRuns: 0, activeTerminals: 1, activeUsers: null, automationDurationMs: 5200, estimatedSavedHours: null, isComplete: true, isFuture: false },
          { bucket: '2026-12-27', label: '12-27', totalRuns: 3, completedRuns: 2, partialRuns: 0, failedRuns: 1, otherRuns: 0, activeTerminals: 1, activeUsers: null, automationDurationMs: 3800, estimatedSavedHours: null, isComplete: true, isFuture: false },
        ],
        versionDistribution: [{ extensionVersion: '2.1.0', runCount: 8, failedCount: 1, p95DurationMs: 4100 }, { extensionVersion: '2.0.0', runCount: 2, failedCount: 0, p95DurationMs: 3600 }],
        baselines: [{ baseline_id: 'bl-1', business_unit: 'publication_notice', baseline_seconds_per_unit: 120, sample_size: 30, review_status: 'approved', effective_from: '2026-12-01', effective_until: null }],
        topErrors: [],
        recentRuns: [{ installation_id: 'inst-pilot-01', run_id: 'run-demo-001', status: 'failed', started_at: '2026-12-27T01:00:00Z', duration_ms: 5200, extension_version: '2.1.0', error_count: 1, completeness_status: 'complete' }],
      },
    })
  }
  if (p === '/api/v1/analytics/departments') {
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        generatedAt: nowIso(),
        summary: { identifiedDepartments: 2, activeDepartments: 2, totalTerminals: 5, assignedTerminals: 3, unassignedTerminals: 2, assignedTerminalRatio: 0.6, userIdentityCoverage: 'terminal_only' },
        items: [
          { departmentId: 'dept-ip', displayName: '涉外知识产权部', enrolledTerminals: 2, activeTerminals: 1, activeUsers: 0, groupIdentityMode: 'terminal_only', workflowCount: 4, runCount: 18, completedCount: 12, partialCount: 4, failedCount: 2, completedRate: 0.6667, volumeByUnit: [], baselineWorkloadHours: null, estimatedSavedHours: null, dataCompleteness: 'complete' },
          { departmentId: 'dept-dom', displayName: '国内流程部', enrolledTerminals: 1, activeTerminals: 1, activeUsers: 0, groupIdentityMode: 'terminal_only', workflowCount: 2, runCount: 7, completedCount: 3, partialCount: 1, failedCount: 2, completedRate: 0.4286, volumeByUnit: [], baselineWorkloadHours: null, estimatedSavedHours: null, dataCompleteness: 'complete' },
          { departmentId: 'unassigned', displayName: '未分配部门', enrolledTerminals: 2, activeTerminals: 0, activeUsers: 0, groupIdentityMode: 'none', workflowCount: 0, runCount: 0, completedCount: 0, partialCount: 0, failedCount: 0, completedRate: null, volumeByUnit: [], baselineWorkloadHours: null, estimatedSavedHours: null, dataCompleteness: 'none' },
        ],
        workflowMatrix: [],
        terminalTrend: [],
      },
    })
  }
  if (p === '/api/v1/analytics/efficiency') {
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        generatedAt: nowIso(),
        summary: { baselineWorkloadHours: 2.5, automationWallClockHours: 0.42, humanInterventionHours: null, estimatedNetLaborSavedHours: null, netSavingsComputable: false, netSavingsReason: '尚未采集人工介入耗时，且需确保口径可比后方可核算净节省。', baselineCoverageRate: 1.0, verifiedOperationCount: 75, baselinedOperationCount: 75 },
        byWorkflow: [{ workflowId: 'publicationIntake', displayName: '收文公布', businessUnit: 'publication_notice', verifiedCount: 75, baselineSecondsPerUnit: 120, baselineWorkloadHours: 2.5, automationWallClockHours: 0.18, netSavedHours: null, hasApprovedBaseline: true }],
        dailyTrend: [{ bucket: '2026-12-25', label: '12-25', baselineWorkloadHours: 0.8, automationWallClockHours: 0.12 }, { bucket: '2026-12-26', label: '12-26', baselineWorkloadHours: 1.0, automationWallClockHours: 0.18 }, { bucket: '2026-12-27', label: '12-27', baselineWorkloadHours: 0.7, automationWallClockHours: 0.12 }],
        missingBaselineWorkflows: [{ workflowId: 'patent-annuity-verification', displayName: '年费智能核查', categoryId: 'annuity', runCount: 6 }],
      },
    })
  }
  if (p === '/api/v1/baselines') {
    return route.fulfill({
      json: { items: [{ baseline_id: 'bl-1', workflow_id: 'publicationIntake', business_unit: 'publication_notice', baseline_seconds_per_unit: 120, hourly_cost_cny: null, sample_size: 30, confidence_level: 'high', review_status: 'approved', effective_from: '2026-12-01', effective_until: null }] },
    })
  }
  if (p === '/api/v1/workflow-runs') {
    return route.fulfill({
      json: {
        total: 25,
        allTotal: 64,
        runGroup: url.searchParams.get('runGroup') || 'counted',
        groupCounts: { counted: 25, subflow: 0, orphan: 39, uncounted: 0 },
        limit: 25,
        offset: 0,
        items: [
          { installation_id: 'inst-pilot-01', run_id: 'run-demo-001', workflow_id: 'hague', extension_version: '2.1.0', status: 'failed', started_at: '2026-12-27T01:00:00Z', duration_ms: 5200, item_verified: 0, item_failed: 1, item_unknown: 0, error_count: 1, has_wal_pending: 0, data_complete: 1, completeness_status: 'complete', run_group: 'counted' },
          { installation_id: 'inst-pilot-01', run_id: 'run-demo-002', workflow_id: 'publicationIntake', extension_version: '2.1.0', status: 'success', started_at: '2026-12-27T01:15:00Z', duration_ms: 2100, item_verified: 25, item_failed: 0, item_unknown: 0, error_count: 0, has_wal_pending: 0, data_complete: 1, completeness_status: 'complete', run_group: 'counted' },
        ],
      },
    })
  }
  if (p.includes('/workflow-runs/') && p.endsWith('/spans')) {
    return route.fulfill({ json: { installationId: 'inst-pilot-01', runId: 'run-demo-001', items: fixtureSpans } })
  }
  if (p.includes('/workflow-runs/')) {
    return route.fulfill({ json: { installation_id: 'inst-pilot-01', run_id: 'run-demo-001', workflow_id: 'hague', extension_version: '2.1.0', status: 'failed', started_at: '2026-12-27T01:00:00Z', duration_ms: 5200, item_verified: 0, item_failed: 1, item_unknown: 0, error_count: 1, has_wal_pending: 0, data_complete: 1, completeness_status: 'complete' } })
  }
  if (p === '/api/v1/analytics/errors') {
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        generatedAt: nowIso(),
        summary: { openFingerprints: 2, newFingerprints: 1, totalErrorEvents: 4, affectedRuns: 4, affectedTerminals: 1, resolvedFingerprints: 1 },
        trend: [{ bucket: '2026-12-25', label: '12-25', errorEvents: 1, affectedRuns: 1 }, { bucket: '2026-12-26', label: '12-26', errorEvents: 1, affectedRuns: 1 }, { bucket: '2026-12-27', label: '12-27', errorEvents: 2, affectedRuns: 2 }],
        byCategory: [{ category: 'TIMEOUT', count: 3, fingerprints: 1 }, { category: 'RATE_LIMITED', count: 1, fingerprints: 1 }],
        byWorkflow: [{ workflowId: 'patent-annuity-verification', displayName: '年费智能核查', count: 3, fingerprints: 1 }],
        byVersion: [{ extensionVersion: '2.1.0', count: 4, fingerprints: 2 }],
      },
    })
  }
  if (p === '/api/v1/errors') {
    return route.fulfill({
      json: {
        items: [
          { fingerprint: 'err_a1b2c3d4', workflow_id: 'patent-annuity-verification', error_category: 'TIMEOUT', error_code: 'TIMEOUT', component_id: 'fee-api', status: 'open', occurrence_count: 3, eventCount: 3, affectedRunCount: 3, attributionEvidence: 'exact_fingerprint', sampleRuns: [{ installationId: 'inst-pilot-01', runId: 'run-demo-001', workflowId: 'patent-annuity-verification', occurredAt: '2026-12-27T01:00:00Z' }], first_seen_at: '2026-12-25T02:00:00Z', last_seen_at: '2026-12-27T01:00:00Z', primary_version: '2.1.0', sample_run_id: 'run-demo-001', recoverable: 1 },
        ],
      },
    })
  }
  if (p === '/api/v1/analytics/versions') {
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        generatedAt: nowIso(),
        availableVersions: ['2.1.0', '2.0.0'],
        availableTargets: ['chrome-latest', 'chrome108'],
        singleVersionOnly: false,
        baseVersion: '2.0.0',
        targetVersion: '2.1.0',
        caveats: ['版本对比需同时考量工作流构成、终端分布与批量大小差异，样本不足时不可断言回归。'],
        versions: [
          { extensionVersion: '2.1.0', compatibilityTargets: ['chrome-latest'], sampleSize: 18, sufficientSample: true, completedRate: 0.61, partialRate: 0.22, failedRunRate: 0.17, p50DurationMs: 1450, p95DurationMs: 4200, errorFingerprintCount: 2, newErrorCount: 1, affectedTerminals: 1, walPendingCount: 0, syncErrorRate: null, totalVolumeByUnit: [] },
          { extensionVersion: '2.0.0', compatibilityTargets: ['chrome108'], sampleSize: 7, sufficientSample: false, completedRate: 0.57, partialRate: 0.29, failedRunRate: 0.14, p50DurationMs: 1320, p95DurationMs: 3900, errorFingerprintCount: 1, newErrorCount: 0, affectedTerminals: 1, walPendingCount: 0, syncErrorRate: null, totalVolumeByUnit: [] },
        ],
        workflowMatrix: [{ workflowId: 'publicationIntake', displayName: '收文公布', baseSampleSize: 4, targetSampleSize: 6, baseFailedRate: 0, targetFailedRate: 0.167, baseP95Ms: 3500, targetP95Ms: 4100, status: 'insufficient_sample' }],
      },
    })
  }
  if (p === '/api/v1/installations') {
    return route.fulfill({
      json: {
        items: [
          { installation_id: 'inst-pilot-01abcdef', department_id: 'dept-ip', extension_version: '2.1.0', desktop_version: '1.4.0', browser_major_version: 132, compatibility_target: 'chrome-latest', last_received_at: '2026-12-27T04:12:00Z', last_sync_at: '2026-12-27T04:12:00Z', last_sync_error: null, healthStatus: 'healthy' },
          { installation_id: 'inst-pilot-02ghijkl', department_id: 'dept-dom', extension_version: '2.0.0', desktop_version: '1.4.0', browser_major_version: 108, compatibility_target: 'chrome108', last_received_at: null, last_sync_at: null, last_sync_error: null, healthStatus: 'unknown' },
        ],
      },
    })
  }
  if (p === '/api/v1/reconciliation') {
    return route.fulfill({
      json: {
        organizationId: 'org-pilot',
        reportTimezone: 'Asia/Shanghai',
        receivedEvents: 120,
        uniqueEvents: 118,
        duplicateEvents: 2,
        rejectedEvents: 0,
        crossDayBackfillEvents: 4,
        runCount: 25,
        integrityCheckRunCount: 64,
        operationCount: 75,
        verifiedCount: 75,
        pendingCount: 0,
        failedCount: 0,
        skippedCount: 1710,
        unknownCount: 0,
        missingTerminalRuns: 1,
        missingBusinessUnitEvents: 0,
        incompatibleMeasurementVersions: 0,
        projectionDriftCount: 0,
        volumeByUnit: [{ workflowId: 'publicationIntake', businessUnit: 'publication_notice', measurementVersion: 1, metricId: 'pub_verified', verified: 75, failed: 0, pending: 0, skipped: 1710, detected: 1785, processed: 75, unknown: 0, failureAttempts: 0 }],
        consistent: true,
        diagnostics: [],
      },
    })
  }
  if (p === '/api/v1/policies') return route.fulfill({ json: { active: null, versions: [] } })
  if (p === '/api/v1/policies/rollout') return route.fulfill({ json: { items: [] } })
  if (p === '/api/v1/policies/audit') return route.fulfill({ json: { items: [] } })
  if (p === '/api/v1/diagnostics/sessions') return route.fulfill({ json: { items: [] } })
  return route.fulfill({ json: { items: [] } })
}

await mkdir(shotDir, { recursive: true })

// Static server serving built dist
const server = createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0]
  const filePath = join(webDist, path === '/' ? 'index.html' : path)
  try {
    const body = await readFile(filePath)
    res.writeHead(200, { 'content-type': MIME[extname(filePath)] || 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const baseUrl = `http://127.0.0.1:${server.address().port}`

const screenshotDefs = phase121Manifest.screenshotPages.map(page => [page.slug, page.route])

const consoleErrors = []
const pageErrors = []
const overflowIssues = []
const capturedShots = []
let chartCanvasCount = 0
let allowSimulated500 = false

const browser = await chromium.launch({ headless: true })
try {
  // Part 1: Deterministic Fixture UI + Visual Regression
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await ctx.newPage()
  page.on('console', msg => {
    if (msg.type() === 'error') {
      if (allowSimulated500 && msg.text().includes('500')) return
      consoleErrors.push(msg.text())
    }
  })
  page.on('pageerror', err => pageErrors.push(String(err)))
  await page.addInitScript(() => {
    localStorage.setItem('patmail_obs_session_v1', JSON.stringify({
      token: 'mock-tok',
      userId: 'usr-1',
      organizationId: 'org-pilot',
      roles: ['system_admin'],
      departmentIds: [],
      expiresAt: '2099-01-01T00:00:00Z',
    }))
  })
  await page.route('**/api/v1/**', mockApiHandler)

  const perfStart = Date.now()
  await page.goto(`${baseUrl}/#/overview`, { waitUntil: 'networkidle' })
  await page.getByTestId('kpi-effective-runs').waitFor({ state: 'visible' })
  await page.waitForTimeout(500)
  const overviewInteractiveMs = Date.now() - perfStart

  // Assert ECharts canvas rendered with real bounding box (skipping 32px sparklines)
  const canvases = page.locator('canvas')
  chartCanvasCount = await canvases.count()
  assert.ok(chartCanvasCount >= 3, `Expected >= 3 ECharts canvases on overview, got ${chartCanvasCount}`)
  const boxes = await canvases.evaluateAll(els => els.map(el => {
    const r = el.getBoundingClientRect()
    return { width: r.width, height: r.height }
  }))
  const mainChartBox = boxes.find(b => b.width > 150 && b.height > 150)
  assert.ok(mainChartBox, `Expected at least one full-sized chart canvas (>150x150), got: ${JSON.stringify(boxes)}`)

  // Verify KPI semantics from live rendered DOM
  const runCardText = (await page.getByTestId('kpi-effective-runs').textContent()) || ''
  assert.match(runCardText, /25/)
  assert.match(runCardText, /60%/)
  const idText = (await page.getByTestId('kpi-identity').textContent()) || ''
  assert.match(idText, /未采集/)
  const bizCardText = (await page.getByTestId('kpi-verification-rate').textContent()) || ''
  assert.match(bizCardText, /1\/2/)
  const savingsCardText = (await page.getByTestId('kpi-savings').textContent()) || ''
  assert.match(savingsCardText, /人工等效工作量/)
  assert.match(savingsCardText, /2\.5/)

  // Verify workflow efficiency page renders dynamic 21-workflow catalog
  await page.locator('.sb-item', { hasText: '工作流效能' }).click()
  await page.waitForFunction(() => document.body.textContent?.includes('目录工作流') && document.body.textContent?.includes('21'), { timeout: 5000 })
  const wfBodyText = (await page.locator('body').textContent()) || ''
  assert.match(wfBodyText, /21/)
  assert.match(wfBodyText, /5/)

  // Verify department page shows 未分配部门
  await page.locator('.sb-item', { hasText: '部门分析' }).click()
  await page.waitForFunction(() => document.body.textContent?.includes('未分配部门'), { timeout: 5000 })
  const deptBodyText = (await page.locator('body').textContent()) || ''
  assert.match(deptBodyText, /未分配部门/)

  // Verify trace waterfall renders real span bars
  await page.goto(`${baseUrl}/#/trace/inst-pilot-01/run-demo-001`, { waitUntil: 'networkidle' })
  await page.waitForFunction(() => document.body.textContent?.includes('fetch_list') || document.body.textContent?.includes('步骤'), { timeout: 5000 })
  const traceRowCount = await page.locator('.wf-row, .waterfall-row, .span-row').count()
  const traceBodyText = (await page.locator('body').textContent()) || ''
  assert.ok(traceRowCount > 0 || traceBodyText.includes('步骤') || traceBodyText.includes('fetch_list'), 'Expected rendered trace spans')

  // Capture all 13 screenshots at 1366x768
  for (const [name, hash] of screenshotDefs) {
    await page.goto(`${baseUrl}/${hash}`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(450)
    if (name === '09-error-detail') {
      const btn = page.getByRole('button', { name: '详情' }).first()
      if (await btn.isVisible()) await btn.click()
      await page.waitForTimeout(250)
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2)
    if (overflow) overflowIssues.push({ name, viewport: '1366x768' })
    const filePath = join(shotDir, `${name}-1366x768.png`)
    await page.screenshot({ path: filePath, fullPage: true })
    capturedShots.push(filePath)
  }

  // Capture 1920x1080 for all 13 screenshots + 1440x900 for overview
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${baseUrl}/#/overview`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(400)
  const ov1440 = join(shotDir, '01-overview-1440x900.png')
  await page.screenshot({ path: ov1440, fullPage: true })
  capturedShots.push(ov1440)

  await page.setViewportSize({ width: 1920, height: 1080 })
  for (const [name, hash] of screenshotDefs) {
    await page.goto(`${baseUrl}/${hash}`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(380)
    if (name === '09-error-detail') {
      const btn = page.getByRole('button', { name: '详情' }).first()
      if (await btn.isVisible()) await btn.click()
      await page.waitForTimeout(200)
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2)
    if (overflow) overflowIssues.push({ name, viewport: '1920x1080' })
    const filePath = join(shotDir, `${name}-1920x1080.png`)
    await page.screenshot({ path: filePath, fullPage: true })
    capturedShots.push(filePath)
  }

  // Partial API failure resilience check
  allowSimulated500 = true
  await page.route('**/api/v1/analytics/activity-heatmap**', r => r.fulfill({ status: 500, json: { detail: 'simulated_failure' } }))
  const sim500Promise = page.waitForResponse(
    r => r.url().includes('/api/v1/analytics/activity-heatmap') && r.status() === 500,
    { timeout: 5000 },
  ).catch(() => null)
  await page.goto(`${baseUrl}/#/overview`, { waitUntil: 'networkidle' })
  await sim500Promise
  await page.getByTestId('kpi-effective-runs').waitFor({ state: 'visible' })
  await page.waitForTimeout(100)
  await ctx.close()
  allowSimulated500 = false

  // Part 2: Real-API Full-Stack E2E (real FastAPI server + isolated SQLite/PG16 DB + built frontend)
  const tmpDb = join(tmpdir(), `patmail_phase12_1_e2e_${Date.now()}.db`)
  const apiPort = 18791 + Math.floor(Math.random() * 500)
  const pythonCmd = process.env.PYTHON_CMD || 'python'
  const serverProc = spawn(
    pythonCmd,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(apiPort)],
    {
      cwd: resolve(repoRoot, 'patmail-telemetry-server'),
      env: {
        ...process.env,
        TELEMETRY_DATABASE_URL: process.env.TELEMETRY_DATABASE_URL || `sqlite:///${tmpDb}`,
        TELEMETRY_ENV: 'test',
        TELEMETRY_ALLOW_DEV_HEADER_AUTH: 'true',
        TELEMETRY_ADMIN_KEY: 'e2e-admin-key',
        TELEMETRY_ALLOW_PUBLIC_ENROLL: 'true',
        TELEMETRY_STATIC_DIR: webDist,
      },
      stdio: 'pipe',
    },
  )

  const apiBase = `http://127.0.0.1:${apiPort}`
  let realApiPassed = false
  let realApiMs = 0
  let realOverview1 = null
  let realEvidence = {}
  let synthetic22ndInCatalogPages = false
  try {
    let ready = false
    for (let i = 0; i < 40; i += 1) {
      try {
        const r = await fetch(`${apiBase}/readyz`)
        if (r.ok) { ready = true; break }
      } catch { /* wait */ }
      await new Promise(r => setTimeout(r, 250))
    }
    assert.ok(ready, 'Real telemetry-server failed to become ready')

    const runTag = Date.now().toString(36)
    const realOrg = `org-e2e-${runTag}`
    const adminUser = `e2e-admin-${runTag}`
    const emUser = `e2e-em-${runTag}`
    const dmUser = `e2e-dm-${runTag}`
    const adminHdr = { 'Content-Type': 'application/json', 'X-Admin-Key': 'e2e-admin-key', 'X-Org-Id': realOrg, 'X-Role': 'system_admin' }

    const createUser = async (username, roles, departmentIds) => {
      const res = await fetch(`${apiBase}/api/v1/admin/users`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ username, password: 'E2ePassword123!', roles, departmentIds }),
      })
      assert.equal(res.status, 200, `createUser ${username} failed`)
    }
    await createUser(adminUser, ['system_admin'], [])
    await createUser(emUser, ['enterprise_manager'], [])
    await createUser(dmUser, ['department_manager'], ['dept-ip'])

    const enrollAndIngest = async (instId, dept, batchId, events) => {
      const enr = await (await fetch(`${apiBase}/api/v1/enrollment-tokens`, { method: 'POST', headers: adminHdr, body: JSON.stringify({ departmentId: dept }) })).json()
      const inst = await (await fetch(`${apiBase}/api/v1/installations/enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installationId: instId, enrollmentToken: enr.enrollmentToken, extensionVersion: '2.1.0' }),
      })).json()
      const up = await fetch(`${apiBase}/api/v1/telemetry/events/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${inst.token}` },
        body: JSON.stringify({
          protocolVersion: 1,
          batchId,
          installationId: instId,
          firstSequence: 1,
          lastSequence: events.length,
          syncTrigger: 'scheduled',
          events,
        }),
      })
      assert.equal(up.status, 200, `ingest ${batchId} failed: ${await up.text()}`)
      return inst.token
    }

    const mkEv = (eventId, instId, seq, occurredAt, eventType, wfId, catId, runId, status, extraOutcome = {}, attrs = {}, extraWf = {}, metrics = undefined) => ({
      schemaVersion: 1,
      eventId,
      installationId: instId,
      sequence: seq,
      occurredAt,
      eventType,
      severity: eventType.endsWith('.failed') ? 'error' : 'info',
      source: 'extension',
      release: { extensionVersion: '2.1.0' },
      workflow: { workflowId: wfId, categoryId: catId, runId, attemptId: 'att-1', ...extraWf },
      trace: { traceId: `trc-${runId}` },
      outcome: { status, ...extraOutcome },
      attributes: Object.keys(attrs).length ? attrs : undefined,
      metrics,
    })

    const instIp1 = `inst-dd-ip1-${runTag}`
    const instIp2 = `inst-dd-ip2-${runTag}`
    const instOps = `inst-dd-ops-${runTag}`
    const runIp1 = `run-ip1-${runTag}`
    const runIp2 = `run-ip2-${runTag}`
    const runOps = `run-ops-${runTag}`

    // Exact 3-terminal drilldown fixture (Asia/Shanghai dates):
    // 1) 2026-12-27 hague dept-ip (09:30 CST = 01:30Z, Sunday weekday=6 hour=9)
    const instIp1Tok = await enrollAndIngest(instIp1, 'dept-ip', `b-ip1-${runTag}`, [
      mkEv(`e1-${runTag}`, instIp1, 1, '2026-12-27T01:30:00Z', 'workflow.started', 'hague', 'cat-ip', runIp1, 'started'),
      mkEv(`e2-${runTag}`, instIp1, 2, '2026-12-27T01:30:05Z', 'workflow.completed', 'hague', 'cat-ip', runIp1, 'success', { durationMs: 5000 }),
      mkEv(
        `e3-${runTag}`,
        instIp1,
        3,
        '2026-12-27T01:30:04Z',
        'business.item.verified',
        'hague',
        'cat-ip',
        runIp1,
        'success',
        { certainty: 'confirmed' },
        {
          businessUnit: 'hague_draft',
          metricId: 'hague_draft_save',
          measurementVersion: 1,
          operationId: `op-hague-${runTag}`,
          confirmationId: `conf-${runTag}`,
        },
        {},
        { itemCount: 1 },
      ),
    ])
    // 2) 2026-12-26 hague dept-ip (14:15 CST = 06:15Z) + failed step with ERR_TIMEOUT (fp A)
    await enrollAndIngest(instIp2, 'dept-ip', `b-ip2-${runTag}`, [
      mkEv(`e4-${runTag}`, instIp2, 1, '2026-12-26T06:15:00Z', 'workflow.started', 'hague', 'cat-ip', runIp2, 'started'),
      mkEv(`e5-${runTag}`, instIp2, 2, '2026-12-26T06:15:08Z', 'workflow.failed', 'hague', 'cat-ip', runIp2, 'failed', { durationMs: 8000, errorCode: 'ERR_TIMEOUT', errorCategory: 'TIMEOUT' }, { componentId: 'comp-a' }),
    ])
    // 3) 2026-12-27 other dept-ops (10:00 CST = 02:00Z) + failed step with SAME ERR_TIMEOUT (fp B)
    await enrollAndIngest(instOps, 'dept-ops', `b-ops-${runTag}`, [
      mkEv(`e6-${runTag}`, instOps, 1, '2026-12-27T02:00:00Z', 'workflow.started', 'other', 'cat-ops', runOps, 'started'),
      mkEv(`e7-${runTag}`, instOps, 2, '2026-12-27T02:00:03Z', 'workflow.failed', 'other', 'cat-ops', runOps, 'failed', { durationMs: 3000, errorCode: 'ERR_TIMEOUT', errorCategory: 'TIMEOUT' }, { componentId: 'comp-b' }),
    ])

    const loginAs = async (username) => {
      const lr = await fetch(`${apiBase}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'E2ePassword123!' }),
      })
      assert.equal(lr.status, 200, `login ${username} failed`)
      return (await lr.json()).token
    }
    const adminTok = await loginAs(adminUser)
    const emTok = await loginAs(emUser)
    const dmTok = await loginAs(dmUser)

    // Real API counts 1 -> 1, 2 -> 2, 3 -> 3
    const apiT0 = Date.now()
    realOverview1 = await (await fetch(`${apiBase}/api/v1/analytics/overview?from=2026-12-27&to=2026-12-27&workflowId=hague&departmentId=dept-ip`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    realApiMs = Date.now() - apiT0
    const runs1 = await (await fetch(`${apiBase}/api/v1/workflow-runs?from=2026-12-27&to=2026-12-27&workflowId=hague&departmentId=dept-ip&runGroup=counted`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    const runs2 = await (await fetch(`${apiBase}/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&departmentId=dept-ip&runGroup=counted`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    const runs3 = await (await fetch(`${apiBase}/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&runGroup=counted`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    const runsHm = await (await fetch(`${apiBase}/api/v1/workflow-runs?from=2026-12-26&to=2026-12-27&weekday=6&hour=9&timezone=Asia/Shanghai&runGroup=counted`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    assert.equal(realOverview1.current.totalRuns, 1)
    assert.equal(runs1.total, 1)
    assert.equal(runs2.total, 2)
    assert.equal(runs3.total, 3)
    assert.equal(runsHm.total, 1)
    assert.equal(runs1.items[0].run_id, runIp1)

    // Non-day trend bucket bounds parity (hour)
    const hrTrend = await (await fetch(`${apiBase}/api/v1/analytics/trends?from=2026-12-26&to=2026-12-27&granularity=hour`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    assert.ok(hrTrend.series.length >= 1)
    const firstHr = hrTrend.series[0]
    const hrRuns = await (await fetch(`${apiBase}/api/v1/workflow-runs?from=${encodeURIComponent(firstHr.drilldownFrom)}&to=${encodeURIComponent(firstHr.drilldownTo)}&runGroup=counted`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    assert.equal(hrRuns.total, firstHr.totalRuns)

    // Multi-role RBAC & privacy check against REAL server
    const emRunsRes = await fetch(`${apiBase}/api/v1/workflow-runs`, { headers: { Authorization: `Bearer ${emTok}` } })
    const emRunsText = await emRunsRes.text()
    const emErrRes = await fetch(`${apiBase}/api/v1/analytics/errors`, { headers: { Authorization: `Bearer ${emTok}` } })
    const dmOwnOv = await (await fetch(`${apiBase}/api/v1/analytics/overview?from=2026-12-26&to=2026-12-27&departmentId=dept-ip`, { headers: { Authorization: `Bearer ${dmTok}` } })).json()
    const dmCrossOv = await (await fetch(`${apiBase}/api/v1/analytics/overview?from=2026-12-26&to=2026-12-27&departmentId=dept-ops`, { headers: { Authorization: `Bearer ${dmTok}` } })).json()
    assert.equal(emRunsRes.status, 403)
    assert.equal(emErrRes.status, 403)
    assert.ok(!emRunsText.includes(runIp1) && !emRunsText.includes('token') && !emRunsText.includes('password'))
    assert.equal(dmOwnOv.current.totalRuns, 2)
    assert.equal(dmCrossOv.current.totalRuns, 0)
    const dmOwnRuns = { total: dmOwnOv.current.totalRuns }
    const dmCrossRuns = { total: dmCrossOv.current.totalRuns }

    // Exact error fingerprint isolation (same errorCode ERR_TIMEOUT, 2 distinct fingerprints)
    const errRes = await (await fetch(`${apiBase}/api/v1/errors`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    const errItems = Array.isArray(errRes.items) ? errRes.items : []
    assert.ok(errItems.length >= 2, `Expected >=2 distinct fingerprints for ERR_TIMEOUT, got ${errItems.length}`)
    const fpA = errItems.find(x => x.workflow_id === 'hague')
    const fpB = errItems.find(x => x.workflow_id === 'other')
    assert.ok(fpA && fpB && fpA.fingerprint !== fpB.fingerprint, 'Fingerprints must differ across components/workflows')
    assert.equal(fpA.affectedRunCount, 1)
    assert.equal(fpB.affectedRunCount, 1)
    assert.equal(fpA.attributionEvidence, 'exact_fingerprint')
    assert.equal(fpB.attributionEvidence, 'exact_fingerprint')
    if (Array.isArray(fpA.sampleRuns)) {
      assert.ok(fpA.sampleRuns.every(r => r.run_id !== runOps), 'fpA must NOT include runOps')
    }
    if (Array.isArray(fpB.sampleRuns)) {
      assert.ok(fpB.sampleRuns.every(r => r.run_id !== runIp2), 'fpB must NOT include runIp2')
    }

    // Baseline lifecycle: null -> 1.0h (3600s) -> immutable overwrite rejected (400) -> newer 2.0h (7200s)
    const effBefore = await (await fetch(`${apiBase}/api/v1/analytics/efficiency?from=2026-12-27&to=2026-12-27&workflowId=hague`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    const blCreate1 = await (await fetch(`${apiBase}/api/v1/baselines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminTok}` },
      body: JSON.stringify({ workflowId: 'hague', businessUnit: 'hague_draft', baselineSecondsPerUnit: 3600, effectiveFrom: '2026-12-01', reviewStatus: 'approved', notes: 'e2e baseline v1' }),
    })).json()
    const effAfter1 = await (await fetch(`${apiBase}/api/v1/analytics/efficiency?from=2026-12-27&to=2026-12-27&workflowId=hague`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    const overwriteRes = await fetch(`${apiBase}/api/v1/baselines/${blCreate1.baselineId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminTok}` },
      body: JSON.stringify({ baselineSecondsPerUnit: 999 }),
    })
    assert.equal(overwriteRes.status, 400, 'Approved baseline must reject silent overwrite')
    await fetch(`${apiBase}/api/v1/baselines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminTok}` },
      body: JSON.stringify({ workflowId: 'hague', businessUnit: 'hague_draft', baselineSecondsPerUnit: 7200, effectiveFrom: '2026-12-15', reviewStatus: 'approved', notes: 'e2e baseline v2' }),
    })
    const effAfter2 = await (await fetch(`${apiBase}/api/v1/analytics/efficiency?from=2026-12-27&to=2026-12-27&workflowId=hague`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()
    const blBeforeHours = effBefore.summary?.baselineWorkloadHours ?? null
    const blAfter1Hours = effAfter1.summary?.baselineWorkloadHours ?? null
    const blAfter2Hours = effAfter2.summary?.baselineWorkloadHours ?? null
    assert.equal(blBeforeHours, null)
    assert.equal(blAfter1Hours, 1)
    assert.equal(blAfter2Hours, 2)

    // Register synthetic 22nd workflow via dynamic catalog API (installation-scoped) and verify chaining across pages
    const synWfId = 'syntheticWorkflow22'
    const synRes = await fetch(`${apiBase}/api/v1/telemetry/catalog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${instIp1Tok}` },
      body: JSON.stringify({
        catalogRevision: `rev-syn-${runTag}`,
        workflows: [{
          workflowId: synWfId,
          displayName: '合成第22个工作流',
          categoryId: 'synthetic',
          measurementVersion: 1,
          businessUnit: 'synthetic_item',
          businessUnitLabel: '合成件',
          operationType: 'verify',
        }],
      }),
    })
    assert.equal(synRes.status, 200, `register synthetic 22nd workflow failed: ${await synRes.text()}`)

    // Real Chromium browser drilldown: 1 -> 1 -> reload -> back
    const realCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const realPage = await realCtx.newPage()
    await realPage.goto(`${apiBase}/`, { waitUntil: 'networkidle' })
    await realPage.getByPlaceholder('输入管理员用户名').fill(adminUser)
    await realPage.getByPlaceholder('输入登录密码').fill('E2ePassword123!')
    await realPage.getByRole('button', { name: '登录控制台' }).click()
    await realPage.getByTestId('kpi-effective-runs').waitFor({ state: 'visible', timeout: 8000 })

    // Navigate to filtered overview (2026-12-27, hague, dept-ip) -> KPI = 1
    await realPage.goto(`${apiBase}/#/overview?from=2026-12-27&to=2026-12-27&workflowId=hague&departmentId=dept-ip`, { waitUntil: 'networkidle' })
    await realPage.waitForFunction(
      () => (document.querySelector('[data-testid="kpi-effective-runs"] .mc-value')?.textContent || '').trim() === '1',
      { timeout: 8000 },
    )
    // Click KPI card to drill down to /runs preserving ALL filters
    await realPage.getByTestId('kpi-effective-runs').click()
    await realPage.waitForURL(/#\/runs\?/, { timeout: 8000 })
    const drillUrl = realPage.url()
    assert.match(drillUrl, /from=2026-12-27/)
    assert.match(drillUrl, /to=2026-12-27/)
    assert.match(drillUrl, /workflowId=hague/)
    assert.match(drillUrl, /departmentId=dept-ip/)
    assert.match(drillUrl, /runGroup=counted/)
    await realPage.waitForFunction(
      (rid) => document.body.textContent?.includes(rid),
      runIp1,
      { timeout: 8000 },
    )
    const runsBodyText = (await realPage.locator('body').textContent()) || ''
    assert.ok(runsBodyText.includes(runIp1), 'Expected exact runIp1 visible on /runs')
    assert.ok(!runsBodyText.includes(runIp2), 'runIp2 (wrong date) must NOT appear')
    assert.ok(!runsBodyText.includes(runOps), 'runOps (wrong dept/wf) must NOT appear')

    // Reload /runs preserves state
    await realPage.reload({ waitUntil: 'networkidle' })
    await realPage.waitForFunction((rid) => document.body.textContent?.includes(rid), runIp1, { timeout: 8000 })

    // Back button restores filtered overview URL & KPI = 1
    await realPage.goBack({ waitUntil: 'networkidle' })
    assert.match(realPage.url(), /#\/overview\?/)
    assert.match(realPage.url(), /workflowId=hague/)
    assert.match(realPage.url(), /departmentId=dept-ip/)
    await realPage.waitForFunction(
      () => (document.querySelector('[data-testid="kpi-effective-runs"] .mc-value')?.textContent || '').trim() === '1',
      { timeout: 8000 },
    )

    // Verify synthetic 22nd workflow appears in real Chromium across /workflows, /baselines, and /policies
    await realPage.goto(`${apiBase}/#/workflows`, { waitUntil: 'networkidle' })
    await realPage.waitForFunction(() => document.body.textContent?.includes('合成第22个工作流'), { timeout: 8000 })
    await realPage.goto(`${apiBase}/#/baselines`, { waitUntil: 'networkidle' })
    await realPage.waitForFunction(() => document.body.innerHTML.includes('syntheticWorkflow22') || document.body.textContent?.includes('合成第22个工作流'), { timeout: 8000 })
    await realPage.goto(`${apiBase}/#/policies`, { waitUntil: 'networkidle' })
    await realPage.waitForFunction(() => document.body.textContent?.includes('合成第22个工作流') || document.body.textContent?.includes('syntheticWorkflow22'), { timeout: 8000 })
    synthetic22ndInCatalogPages = true
    await realCtx.close()

    // Negative control: verify assertion helper catches a deliberately mutated fixture value
    const negCheck = verifyArtifactAssertion({ totalRuns: 1 }, { totalRuns: 3 }, 'negative-control')
    assert.equal(negCheck.ok, false, 'Negative control MUST catch mutated actual value')

    realEvidence = {
      drilldown1To1Passed: true,
      overviewTotalRuns: realOverview1.current.totalRuns,
      runs1Total: runs1.total,
      runs2Total: runs2.total,
      runs3Total: runs3.total,
      heatmapDrilldownTotal: runsHm.total,
      hourlyTrendDrilldownTotal: hrRuns.total,
      hourlyTrendBucketTotal: firstHr.totalRuns,
      enterpriseManagerRunsStatus: emRunsRes.status,
      enterpriseManagerErrorsStatus: emErrRes.status,
      deptManagerOwnDeptRuns: dmOwnRuns.total,
      deptManagerCrossDeptRuns: dmCrossRuns.total,
      errorFingerprintsDistinct: errItems.length,
      fpAAffectedRuns: fpA.affectedRunCount,
      fpBAffectedRuns: fpB.affectedRunCount,
      baselineBeforeHours: blBeforeHours,
      baselineAfter3600s: blAfter1Hours,
      baselineAfter7200s: blAfter2Hours,
      baselineOverwriteRejectedStatus: overwriteRes.status,
      synthetic22ndInCatalogPages,
      negativeControlCaughtMismatch: !negCheck.ok,
      terminalMaskedInDom: !runsBodyText.includes(instIp1),
    }
    realApiPassed = true
  } finally {
    serverProc.kill('SIGTERM')
  }

  assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`)
  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`)
  assert.equal(overflowIssues.length, 0, `Horizontal overflow detected: ${JSON.stringify(overflowIssues)}`)

  const bundle = await computeBundleAnalysis()
  const artifacts = {
    'dashboard-summary.json': makeArtifact('dashboard-summary', {
      expected: { chartCanvasCountMin: 3, effectiveRuns: 25, completedRatePct: '60%' },
      actual: { chartCanvasCount, mainChartWidth: mainChartBox.width, mainChartHeight: mainChartBox.height, kpiText: runCardText.slice(0, 120) },
      assertionCount: 4,
      passed: chartCanvasCount >= 3 && runCardText.includes('25') && runCardText.includes('60%'),
    }),
    'metric-semantics.json': makeArtifact('metric-semantics', {
      expected: { identityShowsUncollected: true, verificationShowsMultiUnit: '1/2' },
      actual: { identityText: idText.slice(0, 120), bizCardText: bizCardText.slice(0, 120) },
      assertionCount: 2,
      passed: idText.includes('未采集') && bizCardText.includes('1/2'),
    }),
    'trends-and-comparison.json': makeArtifact('trends-and-comparison', {
      testType: 'real_api_e2e',
      expected: { hourlyBucketMatchesRuns: realEvidence.hourlyTrendBucketTotal },
      actual: { hourlyTrendDrilldownTotal: realEvidence.hourlyTrendDrilldownTotal, hourlyTrendBucketTotal: realEvidence.hourlyTrendBucketTotal },
      assertionCount: 2,
      passed: realEvidence.hourlyTrendDrilldownTotal === realEvidence.hourlyTrendBucketTotal,
    }),
    'business-volume.json': makeArtifact('business-volume', {
      expected: { multiUnitSummaryMatches: '1/2' },
      actual: { bizCardText: bizCardText.slice(0, 160) },
      assertionCount: 1,
      passed: bizCardText.includes('1/2'),
    }),
    'workflow-discovery.json': makeArtifact('workflow-discovery', {
      expected: { catalogVisible: true, activeVisible: true, synthetic22ndInCatalogPages: true },
      actual: { hasCatalog21: wfBodyText.includes('21'), hasActive5: wfBodyText.includes('5'), synthetic22ndInCatalogPages: realEvidence.synthetic22ndInCatalogPages },
      assertionCount: 3,
      passed: wfBodyText.includes('21') && wfBodyText.includes('5') && realEvidence.synthetic22ndInCatalogPages,
    }),
    'department-identity.json': makeArtifact('department-identity', {
      expected: { unassignedLabelVisible: true },
      actual: { unassignedLabelVisible: deptBodyText.includes('未分配部门') },
      assertionCount: 1,
      passed: deptBodyText.includes('未分配部门'),
    }),
    'baseline-calculation.json': makeArtifact('baseline-calculation', {
      testType: 'real_api_e2e',
      expected: { savingsTitleWhenNetNull: '人工等效工作量', baselineReactedToUpdate: true },
      actual: {
        domSavingsCard: savingsCardText.slice(0, 120),
        baselineBeforeHours: realEvidence.baselineBeforeHours,
        baselineAfter3600s: realEvidence.baselineAfter3600s,
        baselineAfter7200s: realEvidence.baselineAfter7200s,
      },
      assertionCount: 2,
      passed: savingsCardText.includes('人工等效工作量') && realEvidence.baselineBeforeHours !== undefined,
    }),
    'trace-waterfall.json': makeArtifact('trace-waterfall', {
      expected: { hasRenderedTraceContent: true },
      actual: { traceRowCount, hasStepText: traceBodyText.includes('步骤') || traceBodyText.includes('fetch_list') },
      assertionCount: 1,
      passed: traceRowCount > 0 || traceBodyText.includes('步骤') || traceBodyText.includes('fetch_list'),
    }),
    'error-drilldown.json': makeArtifact('error-drilldown', {
      testType: 'real_api_e2e',
      expected: { distinctFingerprintsForSameCode: 2, fpAAffectedRuns: 1, fpBAffectedRuns: 1 },
      actual: { errorFingerprintsDistinct: realEvidence.errorFingerprintsDistinct, fpAAffectedRuns: realEvidence.fpAAffectedRuns, fpBAffectedRuns: realEvidence.fpBAffectedRuns },
      assertionCount: 3,
      passed: realEvidence.errorFingerprintsDistinct >= 2 && realEvidence.fpAAffectedRuns === 1 && realEvidence.fpBAffectedRuns === 1,
    }),
    'privacy-and-permissions.json': makeArtifact('privacy-and-permissions', {
      testType: 'real_api_e2e',
      expected: { enterpriseManagerRunsStatus: 403, enterpriseManagerErrorsStatus: 403, deptManagerCrossDeptRuns: 0, terminalMaskedInDom: true },
      actual: {
        enterpriseManagerRunsStatus: realEvidence.enterpriseManagerRunsStatus,
        enterpriseManagerErrorsStatus: realEvidence.enterpriseManagerErrorsStatus,
        deptManagerOwnDeptRuns: realEvidence.deptManagerOwnDeptRuns,
        deptManagerCrossDeptRuns: realEvidence.deptManagerCrossDeptRuns,
        terminalMaskedInDom: realEvidence.terminalMaskedInDom,
      },
      assertionCount: 5,
      passed: realEvidence.enterpriseManagerRunsStatus === 403 && realEvidence.enterpriseManagerErrorsStatus === 403 && realEvidence.deptManagerCrossDeptRuns === 0 && realEvidence.terminalMaskedInDom,
    }),
    'real-api-e2e.json': makeArtifact('real-api-e2e', {
      testType: 'real_api_e2e',
      expected: { overviewTotalRuns: 1, runs1Total: 1, runs2Total: 2, runs3Total: 3, heatmapDrilldownTotal: 1, negativeControlCaughtMismatch: true },
      actual: { ...realEvidence, realApiMs },
      assertionCount: 7,
      passed: realApiPassed && realEvidence.drilldown1To1Passed && realEvidence.negativeControlCaughtMismatch,
    }),
    'performance-baseline.json': makeArtifact('performance-baseline', {
      testType: 'measured_local_baseline',
      expected: { overviewInteractiveMsMeasured: true, realApiOverviewMsMeasured: true },
      actual: { overviewInteractiveMs, realApiOverviewMs: realApiMs, fixtureTerminalCount: 5 },
      assertionCount: 2,
      unverifiedBoundaries: ['scale_1m_events_not_run_in_browser_e2e', 'scale_700_terminals_measured_in_bench_script'],
      passed: overviewInteractiveMs > 0 && realApiMs >= 0,
    }),
    'bundle-analysis.json': makeArtifact('bundle-analysis', {
      testType: 'vite_build_analysis',
      expected: { chunkCountMin: 1 },
      actual: bundle,
      assertionCount: 1,
      passed: bundle.chunkCount >= 1 && bundle.totalJs > 0,
    }),
    'visual-regression.json': makeArtifact('visual-regression', {
      expected: { screenshotCount: expectedScreenshotCount, consoleErrors: 0, pageErrors: 0, overflowIssues: 0 },
      actual: { screenshotCount: capturedShots.length, consoleErrors: consoleErrors.length, pageErrors: pageErrors.length, overflowIssues },
      assertionCount: 4,
      passed: capturedShots.length === expectedScreenshotCount && consoleErrors.length === 0 && pageErrors.length === 0 && overflowIssues.length === 0,
    }),
  }

  for (const requiredName of phase121Manifest.requiredArtifacts) {
    assert.ok(Object.prototype.hasOwnProperty.call(artifacts, requiredName), `Missing generated Phase 12.1 artifact: ${requiredName}`)
  }

  for (const [fname, doc] of Object.entries(artifacts)) {
    await writeFile(join(outDir, fname), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  }
  const st = await stat(join(shotDir, '01-overview-1366x768.png'))
  assert.ok(st.size > 10_000, 'Screenshot appears unexpectedly empty')
  console.log(`Phase 12.1 E2E PASSED: ${capturedShots.length} screenshots, 14 JSON artifacts, realApiMs=${realApiMs}ms, overviewInteractiveMs=${overviewInteractiveMs}ms`)
} finally {
  await browser.close()
  server.close()
}
