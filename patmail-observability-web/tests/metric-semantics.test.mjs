import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completenessLabelZh,
  computeRunShareBreakdown,
  computeVerificationPassRate,
  formatGroupIdentityLabel,
  formatIdentityCount,
  runGroupLabelZh,
  summarizeMultiUnitVerification,
} from '../src/utils/metric-semantics.ts'

test('Phase 12.0 W6 exact run share breakdown matches 15/25, 5/25, 4/25, remaining 1', () => {
  const res = computeRunShareBreakdown({
    totalRuns: 25,
    workflowCompletedCount: 15,
    workflowPartialCount: 5,
    workflowFailedCount: 4,
  })
  assert.equal(res.completedPct, '60%')
  assert.equal(res.partialPct, '20%')
  assert.equal(res.failedPct, '16%')
  assert.equal(res.remainingCount, 1)
})

test('Phase 12.0 W6 verification pass rate excludes skipped and avoids 0%/100% on zero denominator', () => {
  // 75 verified, 0 failed (1710 skipped excluded) => 100%
  const ok = computeVerificationPassRate(75, 0)
  assert.equal(ok.denominator, 75)
  assert.equal(ok.label, '100%')

  const zero = computeVerificationPassRate(0, 0)
  assert.equal(zero.denominator, 0)
  assert.equal(zero.ratio, null)
  assert.equal(zero.label, '暂无可核验结果')
})

test('Phase 12.0 W6 labels handle terminal_only identity and completeness enums', () => {
  assert.equal(formatIdentityCount('terminal_only', 1, 1), '未采集（活跃安装 1 台）')
  assert.equal(completenessLabelZh('missing_start'), '缺少启动事件')
  assert.equal(completenessLabelZh('missing_terminal'), '缺少终态事件')
  assert.equal(runGroupLabelZh('counted'), '有效执行')
  assert.equal(runGroupLabelZh('orphan'), '孤立请求')
  assert.equal(formatGroupIdentityLabel('terminal_only', 0), '未采集')
  assert.equal(formatGroupIdentityLabel('terminal_only', 0, 3), '未采集（活跃终端 3 台）')
  assert.equal(formatGroupIdentityLabel('mixed', 2), '已识别 2 人（部分终端未上报）')
  assert.equal(formatGroupIdentityLabel('pseudonymous', 5), '5 人')
})

test('Phase 12.0 R3 multi-unit verification summary is order-invariant and never truncates', () => {
  const zeroUnit = { workflowId: 'a-wf', businessUnit: 'annuity_item', measurementVersion: 1, metricId: 'm0', verified: 0, failed: 0, skipped: 10 }
  const okUnit = { workflowId: 'b-wf', businessUnit: 'publication_notice', measurementVersion: 1, metricId: 'm1', verified: 75, failed: 0, skipped: 1710 }
  const labelFn = u => ({ annuity_item: '年费记录', publication_notice: '收文公布' }[u] ?? u)

  const order1 = summarizeMultiUnitVerification([zeroUnit, okUnit], labelFn)
  const order2 = summarizeMultiUnitVerification([okUnit, zeroUnit], labelFn)
  assert.equal(order1.primary, order2.primary)
  assert.equal(order1.detail, order2.detail)
  assert.equal(order1.primary, '共 1/2 组有可核验结果')
  assert.match(order1.detail, /年费记录 v1: 暂无可核验结果/)
  assert.match(order1.detail, /收文公布 v1: 75\/75 \(100%\)/)
  assert.match(order1.detail, /跳过 1710/)

  const allZero = summarizeMultiUnitVerification([zeroUnit, { ...zeroUnit, metricId: 'm2', workflowId: 'c-wf' }], labelFn)
  assert.equal(allZero.primary, '0/2 组有可核验结果（暂无可核验结果）')

  const fourUnits = [
    { workflowId: 'w1', businessUnit: 'u1', measurementVersion: 1, metricId: 'm1', verified: 1, failed: 0, skipped: 0 },
    { workflowId: 'w2', businessUnit: 'u2', measurementVersion: 1, metricId: 'm2', verified: 2, failed: 0, skipped: 0 },
    { workflowId: 'w3', businessUnit: 'u3', measurementVersion: 2, metricId: 'm3', verified: 3, failed: 1, skipped: 0 },
    { workflowId: 'w4', businessUnit: 'u4', measurementVersion: 1, metricId: 'm4', verified: 0, failed: 0, skipped: 5 },
  ]
  const s4 = summarizeMultiUnitVerification(fourUnits, u => `单位${u}`)
  assert.equal(s4.entries.length, 4)
  for (const k of ['u1', 'u2', 'u3', 'u4']) {
    assert.match(s4.detail, new RegExp(`单位${k}`))
  }
})
