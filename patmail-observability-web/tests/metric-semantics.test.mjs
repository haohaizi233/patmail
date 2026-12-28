import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completenessLabelZh,
  computeRunShareBreakdown,
  computeVerificationPassRate,
  formatIdentityCount,
  runGroupLabelZh,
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
})
