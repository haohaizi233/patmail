#!/usr/bin/env node
/**
 * Python 覆盖率防退化门禁（fail-closed）。
 *
 * 用法：
 *   node scripts/quality/coverage-gate.mjs            # 门禁：任何指标低于基线即失败
 *   node scripts/quality/coverage-gate.mjs --update   # 显式重建基线（需审查 diff）
 *
 * 与 Vitest 覆盖率完全独立：数据来自 coverage.py 的 coverage-summary.json，
 * 口径为生产桥接模块 stream-download-bridge.py（分支覆盖率）。
 * 基线缺失 / 报告缺失 / 分母为 0 / 结构损坏一律失败，绝不自动重建。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CI_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'

const baselinePath = join(CI_ROOT, 'python', 'coverage-baseline.json')
const summaryPath = join(TEST_RESULTS_ROOT, 'python', 'coverage-summary.json')
const update = process.argv.includes('--update')

if (!existsSync(summaryPath)) {
  console.error(`缺少覆盖率报告 ${summaryPath}，不能放行。`)
  process.exit(1)
}
let summary
try {
  summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
} catch (error) {
  console.error(`覆盖率报告解析失败：${error.message}`)
  process.exit(2)
}
const total = summary.total ?? summary.totals
if (!total || typeof total !== 'object') {
  console.error('覆盖率报告缺少 totals。')
  process.exit(2)
}
const metric = (name) => {
  const pct = total[name]?.pct
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return null
  return pct
}
const lines = metric('lines')
const branches = metric('branches')
if (lines === null || branches === null) {
  console.error('覆盖率报告缺少 lines/branches 百分比。')
  process.exit(2)
}
if ((total.lines?.total ?? 0) === 0) {
  console.error('覆盖率分母为 0：生产模块没有被纳入统计，不能放行。')
  process.exit(1)
}

const current = {
  meta: {
    note: 'Python 覆盖率防退化基线：任何指标低于基线即失败；只允许显式 --update 调整。',
    generatedAt: new Date().toISOString(),
    scope: '生产桥接模块 stream-download-bridge.py（coverage.py 分支覆盖率），独立于 Vitest。',
  },
  lines,
  branches,
  combined: metric('combined'),
  statements: metric('statements'),
  functions: metric('functions'),
  total,
  tests: summary.tests ?? null,
}

if (update) {
  mkdirSync(dirname(baselinePath), { recursive: true })
  const { combined, ...legacyMetrics } = current
  writeFileSync(baselinePath, `${JSON.stringify(combined === null ? legacyMetrics : current, null, 2)}\n`)
  console.log(`覆盖率基线已写入（lines=${lines}% branches=${branches}%）。`)
  process.exit(0)
}
if (!existsSync(baselinePath)) {
  console.error('缺少覆盖率基线；不会自动接受当前数字。请显式运行 coverage:gate --update。')
  process.exit(1)
}
let baseline
try {
  baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
} catch (error) {
  console.error(`覆盖率基线解析失败：${error.message}`)
  process.exit(2)
}
const regressions = []
const metrics = ['lines', 'branches']
if (baseline.combined !== undefined) metrics.push('combined')
for (const key of metrics) {
  const before = baseline[key]
  const now = current[key]
  if (typeof before !== 'number') {
    console.error(`覆盖率基线缺少 ${key} 指标。`)
    process.exit(2)
  }
  if (now === null) {
    console.error(`覆盖率报告缺少 ${key} 指标。`)
    process.exit(2)
  }
  if (now < before) regressions.push(`${key} ${before}% → ${now}%`)
}
if (regressions.length) {
  for (const line of regressions) console.error(`✗ 覆盖率退化：${line}`)
  process.exit(1)
}
console.log(`覆盖率防退化门禁通过：lines ${lines}%（基线 ${baseline.lines}%），branches ${branches}%（基线 ${baseline.branches}%）。`)
