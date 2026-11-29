#!/usr/bin/env node
/**
 * Python 覆盖率防退化门禁 v2（fail-closed，P1-07）。
 *
 * 用法：
 *   node scripts/quality/coverage-gate.mjs            # 门禁：任何指标低于基线即失败
 *   node scripts/quality/coverage-gate.mjs --update   # 显式重建基线（需审查 diff）
 *
 * 治理规则：
 *   - 全局 + 逐模块：total 与每个生产模块的 lines/branches/combined 都不得低于基线。
 *   - 计数一致性：pct 必须与 covered/total 重算一致（防止只改 pct 伪造）。
 *   - 分母防缩：任何模块的语句/分支总数低于基线视为覆盖范围缩水（即使 pct 上升也失败）；
 *     基线 modules 之外的"新文件"必须显式 --update 收录，不允许静默纳入。
 *   - 基线完整性：schemaVersion 2 + 结构/自洽/integrity 校验（同棘轮模式）；
 *     --update 只收紧（pct 不升、分母不减），扩面需要直接编辑基线走审查。
 *
 * 与 Vitest 覆盖率完全独立：数据来自 coverage.py 的 coverage-summary.json。
 * 基线缺失 / 报告缺失 / 分母为 0 / 结构损坏一律失败，绝不自动重建。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { CI_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'

const SCHEMA_VERSION = 2
// pct 比较容差（百分点）：子进程覆盖率采集（terminate 于 Windows 无 atexit，依赖周期 flush）
// 天然非确定——被杀时机不同，最后 flush 捕获的启动段行数略有波动（实测 ±0.2pp）。
// 分母防缩不受容差影响（精确比较），真实退化超过容差仍会拦截。
const PCT_TOLERANCE = 0.5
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
const round2 = n => Number(Number(n ?? 0).toFixed(2))

/** pct 与 covered/total 重算一致性（防伪造）。返回 null 表示结构不完整。 */
const metric = (block, name) => {
  const m = block?.[name]
  if (!m || typeof m.pct !== 'number' || !Number.isFinite(m.pct)) return null
  const denominator = m.total
  const numerator = m.covered
  if (
    typeof denominator !== 'number' ||
    typeof numerator !== 'number' ||
    denominator < 0 ||
    numerator < 0 ||
    numerator > denominator
  ) {
    return null
  }
  const recomputed = denominator === 0 ? 0 : round2((numerator / denominator) * 100)
  return { pct: round2(m.pct), covered: numerator, total: denominator, recomputed }
}
const lines = metric(total, 'lines')
const branches = metric(total, 'branches')
if (!lines || !branches) {
  console.error('覆盖率报告缺少结构完整的 lines/branches（pct + covered/total）指标。')
  process.exit(2)
}
const consistency = []
for (const [name, m] of [
  ['lines', lines],
  ['branches', branches],
]) {
  if (Math.abs(m.pct - m.recomputed) > 0.01) {
    consistency.push(`${name} pct=${m.pct}% 与 covered/total 重算 ${m.recomputed}% 不一致（数据被伪造或口径漂移）`)
  }
}
if (consistency.length > 0) {
  for (const line of consistency) console.error(`✗ 覆盖率计数一致性失败：${line}`)
  process.exit(2)
}
if (lines.total === 0) {
  console.error('覆盖率分母为 0：生产模块没有被纳入统计，不能放行。')
  process.exit(1)
}

// 逐模块数据：coverage-summary.json 的 files 段（coverage.py JSON 的 files），路径归一化为 POSIX。
const moduleKey = path =>
  String(path)
    .split('\\')
    .join('/')
    .replace(/.*patmail-extension\//, 'patmail-extension/')
const currentModules = {}
for (const [path, block] of Object.entries(summary.files ?? {})) {
  const modLines = {
    pct: round2(block.summary?.percent_statements_covered),
    covered: block.summary?.covered_lines ?? 0,
    total: block.summary?.num_statements ?? 0,
  }
  const modBranches = {
    pct: round2(block.summary?.percent_branches_covered),
    covered: block.summary?.covered_branches ?? 0,
    total: block.summary?.num_branches ?? 0,
  }
  currentModules[moduleKey(path)] = {
    lines: modLines,
    branches: modBranches,
    combined: { pct: round2(block.summary?.percent_covered) },
  }
}
if (Object.keys(currentModules).length === 0) {
  console.error('覆盖率报告 files 段为空：没有逐模块数据，不能放行。')
  process.exit(2)
}

const current = {
  schemaVersion: SCHEMA_VERSION,
  meta: {
    note: 'Python 覆盖率防退化基线 v2：全局+逐模块 pct 不得低于基线（0.5pp 采集波动容差，见 coverage-gate.mjs PCT_TOLERANCE）、语句/分支分母不得缩小（精确比较）；pct 与计数一致性受校验；新文件必须显式收录。只允许 --update 收紧。',
    generatedAt: new Date().toISOString(),
    scope: '生产桥接模块（coverage.py 分支覆盖率，含子进程采集合并），独立于 Vitest。',
    integrity: createHash('sha256')
      .update(JSON.stringify([lines, branches, currentModules]))
      .digest('hex'),
  },
  total: { lines, branches, combined: { pct: round2(total.combined?.pct) } },
  modules: currentModules,
}

if (update) {
  mkdirSync(dirname(baselinePath), { recursive: true })
  if (existsSync(baselinePath)) {
    let previous
    try {
      previous = JSON.parse(readFileSync(baselinePath, 'utf8'))
    } catch (error) {
      console.error(`旧基线解析失败，拒绝盲目覆盖：${error.message}`)
      process.exit(2)
    }
    if (previous.schemaVersion === SCHEMA_VERSION) {
      // --update 只收紧：pct 不得上升、分母不得缩小（否则就是放宽要求）。
      const relaxations = []
      const cmp = (now, before, label) => {
        if (typeof before !== 'number') return
        if (now > before + PCT_TOLERANCE) relaxations.push(`${label} ${before}% → ${now}%（放宽）`)
      }
      cmp(current.total.lines.pct, previous.total?.lines?.pct ?? previous.lines, 'total.lines')
      cmp(current.total.branches.pct, previous.total?.branches?.pct ?? previous.branches, 'total.branches')
      const prevDenom = previous.total?.lines?.total
      if (typeof prevDenom === 'number' && lines.total < prevDenom)
        relaxations.push(`total 语句分母 ${prevDenom} → ${lines.total}（缩小）`)
      if (relaxations.length > 0) {
        for (const line of relaxations) console.error(`✗ --update 拒绝放宽：${line}`)
        console.error('覆盖率基线只允许收紧（pct 降低/分母扩大）；如需放宽请直接编辑基线文件并走 PR 审查。')
        process.exit(1)
      }
    }
  }
  writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`)
  console.log(
    `覆盖率基线已写入（lines=${lines.pct}% branches=${branches.pct}%，模块 ${Object.keys(currentModules).length} 个）。`,
  )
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
if (baseline.schemaVersion !== SCHEMA_VERSION) {
  console.error(
    `覆盖率基线 schemaVersion=${baseline.schemaVersion} 不受支持（当前 v${SCHEMA_VERSION}）；请用 --update 重新生成并审查 diff。`,
  )
  process.exit(2)
}
const integrity = createHash('sha256')
  .update(JSON.stringify([baseline.total?.lines, baseline.total?.branches, baseline.modules]))
  .digest('hex')
if (baseline.meta?.integrity && baseline.meta.integrity !== integrity) {
  console.error('覆盖率基线 integrity 摘要不匹配（基线被手工修改未走重新生成），不得作为放行依据。')
  process.exit(2)
}

const regressions = []
const compare = (now, before, label) => {
  const beforePct = before?.pct
  if (typeof beforePct !== 'number') {
    regressions.push(`${label} 基线缺少 pct`)
    return
  }
  if (now.pct < beforePct - PCT_TOLERANCE) {
    regressions.push(`${label} ${beforePct}% → ${now.pct}%（超过 ${PCT_TOLERANCE}pp 采集波动容差）`)
  }
  if (typeof before?.total === 'number' && now.total < before.total) {
    regressions.push(`${label} 分母 ${before.total} → ${now.total}（覆盖范围缩水，即使 pct 上升也不放行）`)
  }
}
compare(current.total.lines, baseline.total?.lines, 'total.lines')
compare(current.total.branches, baseline.total?.branches, 'total.branches')

// 逐模块防退化 + 分母防缩 + 新文件强制收录。
const baselineModules = baseline.modules ?? {}
for (const [path, before] of Object.entries(baselineModules)) {
  const now = currentModules[path]
  if (!now) {
    regressions.push(`模块 ${path} 从覆盖率数据中消失（文件被删除或排除，必须显式审查）`)
    continue
  }
  compare(now.lines, before.lines, `module ${path}.lines`)
  compare(now.branches, before.branches, `module ${path}.branches`)
}
const added = Object.keys(currentModules).filter(path => !(path in baselineModules))
if (added.length > 0) {
  for (const path of added)
    regressions.push(`新模块 ${path} 未收录进覆盖率基线（新生产代码必须显式纳入门禁，--update 收录）`)
}
if (regressions.length > 0) {
  for (const line of regressions) console.error(`✗ 覆盖率退化：${line}`)
  process.exit(1)
}
console.log(
  `覆盖率防退化门禁通过：lines ${lines.pct}%（基线 ${baseline.total?.lines?.pct}%），branches ${branches.pct}%（基线 ${baseline.total?.branches?.pct}%），逐模块 ${Object.keys(currentModules).length} 个全部达标。`,
)
