import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const webRoot = resolve(import.meta.dirname, '..')
const apiSrc = readFileSync(resolve(webRoot, 'src/services/api.ts'), 'utf8')
const appSrc = readFileSync(resolve(webRoot, 'src/App.vue'), 'utf8')
const volumeGridSrc = readFileSync(resolve(webRoot, 'src/components/BusinessVolumeGrid.vue'), 'utf8')
const reconSrc = readFileSync(resolve(webRoot, 'src/components/ReconciliationSummary.vue'), 'utf8')
const freshnessSrc = readFileSync(resolve(webRoot, 'src/components/DataFreshnessPanel.vue'), 'utf8')
const combinedUiSrc = [appSrc, volumeGridSrc, reconSrc, freshnessSrc].join('\n')

test('api.ts exposes unit-aware OverviewMetrics and ReconciliationReport contracts', () => {
  assert.match(apiSrc, /export interface VolumeByUnitItem/)
  assert.match(apiSrc, /export interface ReconciliationReport/)
  assert.match(apiSrc, /volumeByUnit\?: VolumeByUnitItem\[\]/)
  assert.match(apiSrc, /暂未配置人工处理基线/)
})

test('App.vue separates units, avoids fake saved hours, and exposes reconciliation & trace copy', () => {
  assert.match(combinedUiSrc, /按业务单位分组产量（严禁跨单位相加）/)
  assert.doesNotMatch(appSrc, /overview\.verifiedItems/)
  assert.doesNotMatch(appSrc, /wf\.verifiedItems/)
  assert.doesNotMatch(appSrc, /dm\.verifiedItems/)
  assert.match(appSrc, /wf\.volumeByUnit/)
  assert.match(appSrc, /dm\.volumeByUnit/)
  assert.match(appSrc, /confirmedOperationCount/)
  assert.match(freshnessSrc, /unclassifiedEventCount/)
  assert.match(freshnessSrc, /incompleteContractEventCount/)
  assert.match(combinedUiSrc, /formatSavedHoursDisplay/)
  assert.match(combinedUiSrc, /formatIdentityCount/)
  assert.match(combinedUiSrc, /formatGroupIdentityLabel/)
  assert.match(combinedUiSrc, /computeRunShareBreakdown/)
  assert.match(combinedUiSrc, /summarizeMultiUnitVerification/)
  assert.match(appSrc, /runGroup: runFilterGroup\.value/)
  assert.match(appSrc, /openTrace\(sr\.runId, sr\.installationId\)/)
  assert.match(combinedUiSrc, /数据对账/)
  assert.match(combinedUiSrc, /\/api\/v1\/reconciliation/)
  assert.match(combinedUiSrc, /复制脱敏诊断 JSON/)
  assert.match(reconSrc, /对账诊断明细/)
})

test('DataFreshnessPanel defaults optional catalog health booleans to undefined and App binds real overview flags', () => {
  assert.match(freshnessSrc, /withDefaults\(/)
  assert.match(freshnessSrc, /catalogSnapshotConsistent:\s*undefined/)
  assert.match(freshnessSrc, /catalogRecoveryPending:\s*undefined/)
  assert.match(appSrc, /:catalog-snapshot-consistent="overview\?\.catalogSnapshotConsistent"/)
  assert.match(appSrc, /:catalog-recovery-pending="overview\?\.catalogRecoveryPending"/)
})
