import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

function loadTs(relPath) {
  const srcPath = resolve(import.meta.dirname, '..', relPath)
  const transpiled = ts.transpileModule(readFileSync(srcPath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`)
}

const { computeComparisonDelta } = await loadTs('src/utils/metric-semantics.ts')
const { computeQuickDateRange } = await loadTs('src/utils/report-date.ts')
const { formatDuration } = await loadTs('src/utils/duration-format.ts')
const { formatHours, formatPercent, maskInstallationId } = await loadTs('src/utils/number-format.ts')
const { setDynamicWorkflowCatalog, workflowLabel, unitLabel } = await loadTs('src/services/api.ts')
const { CLEAR_FILTER, mergeInheritedQuery } = await loadTs('src/utils/drilldown-query.ts')

test('computeComparisonDelta handles zero denominator, new items, and pp vs % cleanly', () => {
  const zeroBoth = computeComparisonDelta(0, 0)
  assert.equal(zeroBoth.status, 'flat')
  assert.equal(zeroBoth.relativePct, null)

  const newFromZero = computeComparisonDelta(12, 0)
  assert.equal(newFromZero.status, 'new')
  assert.equal(newFromZero.label, '新增')
  assert.equal(newFromZero.relativePct, null)

  const ratioDelta = computeComparisonDelta(0.75, 0.6, { isRatio: true })
  assert.equal(ratioDelta.percentagePoints, 15)
  assert.equal(ratioDelta.label, '+15 pp')

  const relDelta = computeComparisonDelta(120, 100)
  assert.equal(relDelta.relativePct, 20)
  assert.equal(relDelta.label, '+20%')

  const unavail = computeComparisonDelta(null, 10)
  assert.equal(unavail.status, 'unavailable')
})

test('extended date presets compute correct Asia/Shanghai calendar ranges', () => {
  const now = new Date('2026-12-28T03:00:00Z') // 2026-12-28 11:00 CST (Monday)
  assert.deepEqual(computeQuickDateRange('14d', now, 'Asia/Shanghai'), {
    from: '2026-12-15',
    to: '2026-12-28',
  })
  assert.deepEqual(computeQuickDateRange('this_month', now, 'Asia/Shanghai'), {
    from: '2026-12-01',
    to: '2026-12-28',
  })
  assert.deepEqual(computeQuickDateRange('last_month', now, 'Asia/Shanghai'), {
    from: '2026-11-01',
    to: '2026-11-30',
  })
})

test('formatters distinguish null/unknown from zero', () => {
  assert.equal(formatDuration(850), '850 ms')
  assert.equal(formatDuration(2400), '2.40 s')
  assert.equal(formatDuration(95000), '1 min 35 s')
  assert.equal(formatDuration(null), '—')
  assert.equal(formatPercent(0.6), '60%')
  assert.equal(formatPercent(null), '—')
  assert.equal(formatHours(null), '暂未配置')
  assert.equal(maskInstallationId('inst-abcdefghijklmnop'), 'inst-a…mnop')
})

test('synthetic 22nd workflow integrates dynamically via catalog without code edits', () => {
  setDynamicWorkflowCatalog([
    {
      workflow_id: 'synthetic-workflow-22',
      measurement_version: 1,
      display_name: '测试第22个工作流',
      category_id: 'synthetic',
      measurement_profile: 'default',
      business_unit: 'synthetic_unit',
      business_unit_label: '测试单位',
      operation_type: 'check',
      source: 'dynamic',
      status: 'active',
      catalog_revision: 'rev-test',
      last_seen_at: '2026-12-28T00:00:00Z',
    },
  ])
  assert.equal(workflowLabel('synthetic-workflow-22'), '测试第22个工作流')
  assert.equal(unitLabel('synthetic_unit'), '测试单位')
})

test('mergeInheritedQuery preserves omitted/undefined filters and clears only on CLEAR_FILTER', () => {
  const base = {
    from: '2026-12-27',
    to: '2026-12-27',
    preset: 'custom',
    workflowId: 'hague',
    departmentId: 'dept-ip',
    category: 'cat-ip',
    weekday: '6',
    hour: '9',
  }
  const preserved = mergeInheritedQuery(base, {
    runGroup: 'counted',
    workflowId: undefined,
    from: undefined,
    to: undefined,
  })
  assert.deepEqual(preserved, {
    from: '2026-12-27',
    to: '2026-12-27',
    preset: 'custom',
    workflowId: 'hague',
    departmentId: 'dept-ip',
    category: 'cat-ip',
    weekday: '6',
    hour: '9',
    runGroup: 'counted',
  })

  const cleared = mergeInheritedQuery(base, {
    runGroup: 'counted',
    preset: CLEAR_FILTER,
    weekday: CLEAR_FILTER,
    hour: '',
    from: '2026-12-27T01:00:00Z',
    to: '2026-12-27T01:59:59Z',
  })
  assert.equal(cleared.preset, undefined)
  assert.equal(cleared.weekday, undefined)
  assert.equal(cleared.hour, undefined)
  assert.equal(cleared.workflowId, 'hague')
  assert.equal(cleared.departmentId, 'dept-ip')
  assert.equal(cleared.from, '2026-12-27T01:00:00Z')
  assert.equal(cleared.to, '2026-12-27T01:59:59Z')
})
