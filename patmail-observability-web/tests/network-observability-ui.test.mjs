import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

const webRoot = resolve(import.meta.dirname, '..')

function loadTsModule(relPath) {
  const src = readFileSync(resolve(webRoot, relPath), 'utf8')
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  })
  return import(`data:text/javascript;base64,${Buffer.from(outputText, 'utf8').toString('base64')}`)
}

test('waterfall-layout formats network spans with method, path, action, and HTTP status', async () => {
  const { buildWaterfallLayout } = await loadTsModule('src/utils/waterfall-layout.ts')
  const res = buildWaterfallLayout([
    {
      event_id: 'ev_1',
      event_type: 'api.request.failed',
      severity: 'error',
      occurred_at: '2026-12-30T01:00:00.000Z',
      span_id: 'spn_1',
      parent_span_id: null,
      step_id: null,
      capability_id: null,
      outcome_status: 'failed',
      duration_ms: 1450,
      error_code: 'HTTP_502',
      error_category: 'HTTP_ERROR',
      side_effect_state: null,
      api_host: 'd.hiseeip.com:88',
      api_path: '/AjaxServers/CaseInfo.ashx',
      api_action: 'GetSearchFiles',
      http_method: 'POST',
      http_status: 502,
      transport: 'content-fetch',
      attributes_json: JSON.stringify({ apiHost: 'd.hiseeip.com:88', httpStatus: 502 }),
    },
  ])
  assert.equal(res.nodes.length, 1)
  const node = res.nodes[0]
  assert.equal(node.isNetworkEvent, true)
  assert.equal(node.apiHost, 'd.hiseeip.com:88')
  assert.equal(node.httpStatus, 502)
  assert.match(node.label, /POST \/AjaxServers\/CaseInfo\.ashx · GetSearchFiles \[502\]/)
})

test('NetworkApisPage stays dynamic with zero hardcoded workflow/endpoint lists and zero in-flow RefreshingBar', () => {
  const src = readFileSync(resolve(webRoot, 'src/pages/diagnostics/NetworkApisPage.vue'), 'utf8')
  assert.match(src, /useRefreshBus/)
  assert.match(src, /fetchNetworkApis/)
  assert.match(src, /workflowFacetOptions/)
  assert.match(src, /extensionVersion/)
  assert.match(src, /data\?\.truncated/)
  assert.match(src, /categoryColor/)
  assert.match(src, /@slice-click/)
  assert.match(src, /<Pagination\b/)
  assert.match(src, /slowThresholdMs/)
  assert.match(src, /resetLocalFilters/)
  assert.doesNotMatch(src, /<RefreshingBar\b/)
  assert.doesNotMatch(src, /const endpoints\s*=\s*\[/)
  assert.doesNotMatch(src, /const hosts\s*=\s*\[/)
  assert.doesNotMatch(src, /AjaxServers/)

  const traceSrc = readFileSync(resolve(webRoot, 'src/pages/diagnostics/RunTracePage.vue'), 'utf8')
  assert.match(traceSrc, /formatDateTimeInTz\(n\.raw\.occurred_at\)/)
  assert.match(traceSrc, /formatDateTimeInTz\(s\.occurred_at\)/)

  const wfSrc = readFileSync(resolve(webRoot, 'src/pages/management/WorkflowDetailPage.vue'), 'utf8')
  assert.match(wfSrc, /<TruncatedText[^>]*:text="api\.apiPath"/)
  assert.match(wfSrc, /<TruncatedText[^>]*:text="api\.apiHost"/)
})

test('policy-draft-mapper previews diffs for all 5 networkRequests policy fields', async () => {
  const { computePolicyChangeSummary } = await loadTsModule('src/components/policy/policy-draft-mapper.ts')
  const base = {
    collection: {
      enabled: true,
      networkRequests: {
        enabled: true,
        sampleRate: 1.0,
        recordUnscoped: true,
        slowThresholdMs: 3000,
        excludeHosts: ['a.local'],
      },
    },
    sync: { enabled: true, windowStart: '12:00', windowEnd: '14:00', maxBatchEvents: 250 },
    retention: { acknowledgedDays: 7 },
    remoteSync: { enabled: false },
    workflowOverrides: {},
  }
  const col = {
    enabled: true,
    workflowLifecycle: true,
    stepLifecycle: true,
    businessOutcomes: true,
    errors: true,
    wal: true,
    sampleRate: 0.25,
    slowThresholdMs: 3000,
    networkEnabled: false,
    networkSampleRate: 0.5,
    networkRecordUnscoped: false,
    networkSlowThresholdMs: 5000,
    networkExcludeHosts: 'b.local, a.local',
  }
  const sync = {
    syncEnabled: true,
    windowStart: '12:00',
    windowEnd: '14:00',
    maxBatchEvents: 250,
    acknowledgedDays: 7,
    remoteSyncEnabled: false,
  }
  const diffs = computePolicyChangeSummary(base, col, sync, {})
  assert.ok(diffs.some(d => d.includes('网络接口采集')))
  assert.ok(diffs.some(d => d.includes('接口采样率')))
  assert.ok(diffs.some(d => d.includes('含未绑定请求')))
  assert.ok(diffs.some(d => d.includes('慢接口阈值')))
  assert.ok(diffs.some(d => d.includes('接口排除域名')))
})

test('network-api-format maps known transports and falls back cleanly on unknown values', async () => {
  const fmt = await loadTsModule('src/utils/network-api-format.ts')
  assert.equal(fmt.transportLabelZh('page-world-fetch'), '页内 Fetch')
  assert.equal(fmt.transportLabelZh('content-xhr'), '脚本 XHR')
  assert.equal(fmt.transportLabelZh('llm-fetch'), '大模型 Fetch')
  assert.equal(fmt.transportLabelZh('extension-bridge'), '桥接 RPC')
  assert.equal(fmt.transportLabelZh('custom-ws'), 'custom-ws')
  assert.equal(fmt.transportLabelZh(''), '未知')
  assert.equal(fmt.methodBadgeClass('GET'), 'ok')
  assert.equal(fmt.methodBadgeClass('POST'), 'info')
  assert.equal(fmt.methodBadgeClass('DELETE'), 'err')
  assert.equal(fmt.statusCodeClass('200'), 'ok')
  assert.equal(fmt.statusCodeClass('404'), 'warn')
  assert.equal(fmt.statusCodeClass('502'), 'err')
  assert.ok(fmt.buildNetworkApiCsvColumns(id => id).length >= 10)
})

test('NetworkApisPage uses decoupled drawer, server-side sortDir, debounced search, and filter chips', () => {
  const src = readFileSync(resolve(webRoot, 'src/pages/diagnostics/NetworkApisPage.vue'), 'utf8')
  assert.match(src, /<NetworkApiDetailDrawer\b/)
  assert.match(src, /sortDir/)
  assert.match(src, /debouncedSearch/)
  assert.match(src, /setTimeout\(/)
  assert.match(src, /activeFilterChips/)
  assert.match(src, /na-refetching/)
  assert.match(src, /transportLabelZh/)
  assert.match(src, /isDataStale/)
  assert.match(src, /canExportCsv/)
  assert.match(src, /isSampled/)
  assert.match(src, /backfillIncomplete/)
  assert.match(src, /value="cancelled"/)
})

test('network-api-format maps cancelled status class to neutral and formats subtext cleanly', async () => {
  const fmt = await loadTsModule('src/utils/network-api-format.ts')
  assert.equal(fmt.statusCodeClass('cancelled'), 'neutral')
  assert.equal(fmt.formatSuccessSubtext({ failedCount: 1, timeoutCount: 2, cancelledCount: 3 }), '异常 1 · 超时 2 · 取消 3')
  assert.equal(fmt.formatSuccessSubtext({ failedCount: 0, timeoutCount: 0, cancelledCount: 0 }), '异常 0 · 超时 0')
})

test('NetworkApisPage binds KPI cards, charts, and sampling banner to displayData so stale error state never leaks', () => {
  const src = readFileSync(resolve(webRoot, 'src/pages/diagnostics/NetworkApisPage.vue'), 'utf8')
  assert.match(src, /const displayData = computed\(\(\) => \(isDataStale\.value && error\.value \? null : data\.value\)\)/)
  assert.match(src, /const isSampled = computed\(\(\) => Boolean\(displayData\.value\?\.summary\.isSampled\)\)/)
  assert.match(src, /displayData\?\.summary\.totalRequests/)
  assert.match(src, /displayData\?\.summary\.uniqueHosts/)
  assert.match(src, /displayData\?\.summary\.effectiveSampleRate/)
  assert.doesNotMatch(src, /:value="data\?\.summary\./)
})
