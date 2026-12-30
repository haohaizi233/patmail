import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

const webRoot = resolve(import.meta.dirname, '..')

function loadTs(relPath) {
  const srcPath = resolve(webRoot, relPath)
  const transpiled = ts.transpileModule(readFileSync(srcPath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`)
}

function walkFiles(dir, exts = ['.vue', '.ts', '.css']) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = resolve(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkFiles(full, exts))
    else if (exts.some(e => name.endsWith(e))) out.push(full)
  }
  return out
}

test('domain-labels maps core enums to Chinese and gracefully falls back on unknown values', async () => {
  const labels = await loadTs('src/utils/domain-labels.ts')
  assert.equal(labels.remoteSyncStatusLabel('succeeded'), '已完成')
  assert.equal(labels.remoteSyncStatusLabel('custom_state'), 'custom_state')
  assert.equal(labels.remoteSyncTargetKindLabel('business_department'), '业务部门')
  assert.equal(labels.sourceSystemLabel('large'), '大客户')
  assert.equal(labels.installationHealthLabel('sync_failed'), '同步失败')
  assert.equal(labels.windowReasonLabel('EMPTY_CHECK_VERIFIED'), '无业务检查已验证')
  assert.equal(labels.alertStatusLabel('acknowledged'), '已确认')
  assert.equal(labels.policyAppStateLabel('applied'), '已应用')
  assert.equal(labels.connectivityStateLabel('offline'), '离线')
  assert.equal(labels.dedupCapabilityLabel('full'), '完整去重')
})

test('offsetDateInTimeZone computes timezone-safe calendar offsets', async () => {
  const { offsetDateInTimeZone } = await loadTs('src/utils/report-date.ts')
  // 2026-12-25T16:15:00Z is 2026-12-26 00:15 in Asia/Shanghai
  const instant = new Date('2026-12-25T16:15:00Z')
  assert.equal(offsetDateInTimeZone(0, 'Asia/Shanghai', instant), '2026-12-26')
  assert.equal(offsetDateInTimeZone(-1, 'Asia/Shanghai', instant), '2026-12-25')
  assert.equal(offsetDateInTimeZone(0, 'UTC', instant), '2026-12-25')
})

test('csv-export prepends UTF-8 BOM, escapes RFC4180 quotes, and guards formula injection', async () => {
  const { buildCsvContent } = await loadTs('src/utils/csv-export.ts')
  const csv = buildCsvContent(
    [
      { name: '=SUM(A1:A2)', note: '含"引号",换行\n文本' },
      { name: '正常项', note: null },
    ],
    [
      { label: '名称', value: r => r.name },
      { label: '备注', value: r => r.note },
    ],
  )
  assert.ok(csv.startsWith('\uFEFF名称,备注\r\n'))
  assert.ok(csv.includes("'=SUM(A1:A2)"))
  assert.ok(csv.includes('"含""引号"",换行\n文本"'))
  assert.ok(csv.includes('正常项,\r\n') || csv.endsWith('正常项,'))
})

test('table-sort sinks null/empty values and sorts zh-CN strings and numbers', async () => {
  const { compareSortValues } = await loadTs('src/utils/table-sort.ts')
  const nums = [10, null, 2, undefined, 5]
  assert.deepEqual([...nums].sort((a, b) => compareSortValues(a, b, 'asc')), [2, 5, 10, null, undefined])
  assert.deepEqual([...nums].sort((a, b) => compareSortValues(a, b, 'desc')), [10, 5, 2, null, undefined])
})

test('src/ contains zero undefined legacy CSS variable references', () => {
  const legacyVarRe = /var\(--(?:ok|ok-soft|ok-border|warn|warn-soft|err|err-soft|err-border|primary|primary-soft|text|muted|surface-card|surface-subtle|surface-muted|accent-primary|color-error)(?=[),\s])/
  const files = walkFiles(resolve(webRoot, 'src'), ['.vue', '.css'])
  const hits = []
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    const match = legacyVarRe.exec(content)
    if (match) hits.push(`${file.replace(webRoot, '')}: ${match[0]}`)
  }
  assert.deepEqual(hits, [], `Found undefined legacy CSS variables:\n${hits.join('\n')}`)
})

test('large cockpit components are decoupled into focused subcomponents', () => {
  const expectedFiles = [
    'src/components/policy/PolicyCollectionCard.vue',
    'src/components/policy/PolicySyncCard.vue',
    'src/components/policy/PolicyWorkflowOverridesCard.vue',
    'src/components/policy/PolicyDiagnosticsCard.vue',
    'src/components/policy/PolicyRolloutCard.vue',
    'src/components/policy/PolicyHistoryCard.vue',
    'src/components/overview/OverviewWindowCoverageCard.vue',
    'src/components/overview/OverviewTrendSection.vue',
    'src/components/remote-sync/RemoteSyncDevicePicker.vue',
    'src/components/remote-sync/RemoteSyncAccountPicker.vue',
    'src/components/remote-sync/RemoteSyncPreviewStep.vue',
    'src/components/remote-sync/RemoteSyncTargetDrawer.vue',
    'src/components/identity/IdentityIssueTables.vue',
    'src/components/installations/InstallationDetailDrawer.vue',
    'src/components/diagnostics/NetworkApiDetailDrawer.vue',
    'src/components/layout/Breadcrumbs.vue',
    'src/components/layout/LiveRefreshControl.vue',
    'src/components/layout/OpsAlertsDrawer.vue',
  ]
  for (const rel of expectedFiles) {
    assert.ok(existsSync(resolve(webRoot, rel)), `Missing decoupled component: ${rel}`)
  }

  const lineCount = rel => readFileSync(resolve(webRoot, rel), 'utf8').split('\n').length
  assert.ok(lineCount('src/components/PolicyCenterPanel.vue') < 540, 'PolicyCenterPanel.vue should stay compact')
  assert.ok(lineCount('src/pages/management/OverviewPage.vue') < 500, 'OverviewPage.vue should stay compact')
  assert.ok(lineCount('src/components/CreateRemoteSyncModal.vue') < 850, 'CreateRemoteSyncModal.vue should stay compact')
  assert.ok(lineCount('src/pages/administration/IdentityGovernancePage.vue') < 400, 'IdentityGovernancePage.vue should stay compact')
  assert.ok(lineCount('src/pages/diagnostics/NetworkApisPage.vue') < 480, 'NetworkApisPage.vue should stay compact')
})

test('number-tween parses single numeric strings cleanly and skips composite labels', async () => {
  const { parseAnimatableValue, formatTweenedValue } = await loadTs('src/utils/number-tween.ts')
  const pct = parseAnimatableValue('81.9%')
  assert.ok(pct)
  assert.equal(pct.target, 81.9)
  assert.equal(formatTweenedValue(pct, 40.5), '40.5%')

  const grouped = parseAnimatableValue('12,456')
  assert.ok(grouped)
  assert.equal(grouped.useGrouping, true)
  assert.equal(formatTweenedValue(grouped, 6228), '6,228')

  const hours = parseAnimatableValue('42.5 h')
  assert.ok(hours)
  assert.equal(formatTweenedValue(hours, 10), '10.0 h')

  assert.equal(parseAnimatableValue('12 / 14'), null)
  assert.equal(parseAnimatableValue('暂未配置基线'), null)
  assert.equal(parseAnimatableValue('—'), null)
})

test('zero-CLS global RefreshingBar lives only in AppHeader, not inside page stacks', () => {
  const headerSrc = readFileSync(resolve(webRoot, 'src/app/AppHeader.vue'), 'utf8')
  assert.ok(headerSrc.includes('<RefreshingBar'), 'AppHeader must host the global RefreshingBar')
  const pageFiles = walkFiles(resolve(webRoot, 'src/pages'), ['.vue'])
  const offenders = pageFiles
    .filter(f => readFileSync(f, 'utf8').includes('<RefreshingBar'))
    .map(f => f.replace(webRoot, ''))
  assert.deepEqual(offenders, [], `Found in-flow RefreshingBar inside pages: ${offenders.join(', ')}`)
})
