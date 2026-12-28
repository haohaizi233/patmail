import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const webRoot = resolve(import.meta.dirname, '..')
const apiSrc = readFileSync(resolve(webRoot, 'src/services/api.ts'), 'utf8')
const adminApiSrc = readFileSync(resolve(webRoot, 'src/services/administration-api.ts'), 'utf8')
const appSrc = readFileSync(resolve(webRoot, 'src/App.vue'), 'utf8')
const overviewSrc = readFileSync(resolve(webRoot, 'src/pages/management/OverviewPage.vue'), 'utf8')
const wfEffSrc = readFileSync(resolve(webRoot, 'src/pages/management/WorkflowEfficiencyPage.vue'), 'utf8')
const deptSrc = readFileSync(resolve(webRoot, 'src/pages/management/DepartmentAnalyticsPage.vue'), 'utf8')
const runsSrc = readFileSync(resolve(webRoot, 'src/pages/diagnostics/WorkflowRunsPage.vue'), 'utf8')
const errorsSrc = readFileSync(resolve(webRoot, 'src/pages/diagnostics/ErrorAnalyticsPage.vue'), 'utf8')
const waterfallSrc = readFileSync(resolve(webRoot, 'src/components/charts/RunWaterfallChart.vue'), 'utf8')
const dqBannerSrc = readFileSync(resolve(webRoot, 'src/components/dashboard/DataQualityBanner.vue'), 'utf8')
const navSrc = readFileSync(resolve(webRoot, 'src/app/navigation.ts'), 'utf8')
const volumeGridSrc = readFileSync(resolve(webRoot, 'src/components/BusinessVolumeGrid.vue'), 'utf8')
const reconSrc = readFileSync(resolve(webRoot, 'src/components/ReconciliationSummary.vue'), 'utf8')
const freshnessSrc = readFileSync(resolve(webRoot, 'src/components/DataFreshnessPanel.vue'), 'utf8')

const combinedUiSrc = [
  appSrc,
  overviewSrc,
  wfEffSrc,
  deptSrc,
  runsSrc,
  errorsSrc,
  waterfallSrc,
  dqBannerSrc,
  navSrc,
  volumeGridSrc,
  reconSrc,
  freshnessSrc,
  adminApiSrc,
].join('\n')

test('api.ts exposes unit-aware OverviewMetrics and ReconciliationReport contracts', () => {
  assert.match(apiSrc, /export interface VolumeByUnitItem/)
  assert.match(apiSrc, /export interface ReconciliationReport/)
  assert.match(apiSrc, /volumeByUnit\?: VolumeByUnitItem\[\]/)
  assert.match(apiSrc, /暂未配置人工处理基线/)
})

test('modular dashboard separates units, avoids fake saved hours, and exposes reconciliation & trace copy', () => {
  assert.match(combinedUiSrc, /按业务单位分组产量（严禁跨单位相加）/)
  assert.doesNotMatch(overviewSrc, /overview\.verifiedItems/)
  assert.doesNotMatch(wfEffSrc, /wf\.verifiedItems/)
  assert.doesNotMatch(deptSrc, /dm\.verifiedItems/)
  assert.match(wfEffSrc, /wf\.volumeByUnit/)
  assert.match(deptSrc, /dm\.volumeByUnit/)
  assert.match(freshnessSrc, /unclassifiedEventCount/)
  assert.match(freshnessSrc, /incompleteContractEventCount/)
  assert.match(overviewSrc, /summarizeMultiUnitVerification/)
  assert.match(wfEffSrc, /formatGroupIdentityLabel/)
  assert.match(deptSrc, /formatGroupIdentityLabel/)
  assert.match(runsSrc, /runGroup: f\.runGroup \|\| 'counted'/)
  assert.match(errorsSrc, /goToTrace\(sr\.installationId, sr\.runId\)/)
  assert.match(combinedUiSrc, /数据对账/)
  assert.match(combinedUiSrc, /\/api\/v1\/reconciliation/)
  assert.match(combinedUiSrc, /复制脱敏诊断 JSON/)
  assert.match(reconSrc, /对账诊断明细/)
})

test('DataFreshnessPanel and DataQualityBanner expose catalog consistency warning accurately', () => {
  assert.match(freshnessSrc, /withDefaults\(/)
  assert.match(freshnessSrc, /catalogSnapshotConsistent:\s*undefined/)
  assert.match(freshnessSrc, /catalogRecoveryPending:\s*undefined/)
  assert.match(dqBannerSrc, /catalog-consistency-warning/)
  assert.match(dqBannerSrc, /catalogSnapshotConsistent/)
  assert.match(dqBannerSrc, /catalogRecoveryPending/)
})

test('App.vue stays thin shell without hardcoded 21-workflow list', () => {
  assert.ok(appSrc.split('\n').length < 100, 'App.vue should stay concise after refactoring')
  assert.doesNotMatch(combinedUiSrc, /const workflows\s*=\s*\[/)
})
