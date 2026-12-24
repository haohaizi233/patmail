import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const webRoot = resolve(import.meta.dirname, '..')
const apiSrc = readFileSync(resolve(webRoot, 'src/services/api.ts'), 'utf8')
const appSrc = readFileSync(resolve(webRoot, 'src/App.vue'), 'utf8')

test('api.ts exposes unit-aware OverviewMetrics and ReconciliationReport contracts', () => {
  assert.match(apiSrc, /export interface VolumeByUnitItem/)
  assert.match(apiSrc, /export interface ReconciliationReport/)
  assert.match(apiSrc, /volumeByUnit\?: VolumeByUnitItem\[\]/)
  assert.match(apiSrc, /暂未配置人工处理基线/)
})

test('App.vue separates units, avoids fake saved hours, and exposes reconciliation & trace copy', () => {
  assert.match(appSrc, /按业务单位分组产量（严禁跨单位相加）/)
  assert.match(appSrc, /formatSavedHoursDisplay/)
  assert.match(appSrc, /仅终端标识/)
  assert.match(appSrc, /数据对账/)
  assert.match(appSrc, /\/api\/v1\/reconciliation/)
  assert.match(appSrc, /复制脱敏诊断 JSON/)
})
