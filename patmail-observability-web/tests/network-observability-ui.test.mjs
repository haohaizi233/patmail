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
  assert.doesNotMatch(src, /<RefreshingBar\b/)
  assert.doesNotMatch(src, /const endpoints\s*=\s*\[/)
  assert.doesNotMatch(src, /const hosts\s*=\s*\[/)
  assert.doesNotMatch(src, /AjaxServers/)
})
