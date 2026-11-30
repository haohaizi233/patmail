#!/usr/bin/env node
/**
 * Python 覆盖率防退化门禁 v2（fail-closed，P1-07）。
 *
 * 用法：
 *   node scripts/quality/coverage-gate.mjs            # 门禁：任何指标低于基线即失败
 *   node scripts/quality/coverage-gate.mjs --update   # 显式重建基线（需审查 diff）
 *
 * 治理规则：
 *   - 平台分段（v3）：子进程覆盖率采集行为跨平台差异巨大（Windows 周期 flush 补采启动段，
 *     与 Linux 实测相差 ~8pp），基线按 process.platform 分段、各平台只与自己的历史比较；
 *     缺当前平台段 fail-closed（不接受跨段比较）。--platform=<id> 可离线为其他平台写段。
 *   - 全局 + 逐模块：total 与每个生产模块的 lines/branches/combined 都不得低于该段基线。
 *   - 计数一致性：pct 必须与 covered/total 重算一致（防止只改 pct 伪造）。
 *   - 分母防缩：任何模块的语句/分支总数低于基线视为覆盖范围缩水（即使 pct 上升也失败）；
 *     基线 modules 之外的"新文件"必须显式 --update 收录，不允许静默纳入。
 *   - 基线完整性：schemaVersion 3 + platforms 段 + integrity 校验（同棘轮模式）；
 *     --update 只收紧当前平台段（pct 不降、分母不减），可显式收录新增模块。
 *
 * 与 Vitest 覆盖率完全独立：数据来自 coverage.py 的 coverage-summary.json。
 * 基线缺失 / 报告缺失 / 分母为 0 / 结构损坏一律失败，绝不自动重建。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { CI_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'

const SCHEMA_VERSION = 3
// pct 比较容差（百分点）：子进程覆盖率采集（terminate 于 Windows 无 atexit，依赖周期 flush）
// 天然非确定。实测波动：Windows 多轮 ±0.2pp；Linux 相邻两轮相差 0.75pp（80.15→79.4），
// 波动明显大于 Windows。容差取 1.0pp 覆盖观测范围；分母防缩不受容差影响（精确比较），
// 真实退化（整块代码失去覆盖 ≫1pp）仍会被拦截。
const PCT_TOLERANCE = 1.0
const baselinePath = join(CI_ROOT, 'python', 'coverage-baseline.json')
const summaryPath = join(TEST_RESULTS_ROOT, 'python', 'coverage-summary.json')
const update = process.argv.includes('--update')
// 平台分段：子进程采集行为跨平台差异巨大（Windows 周期 flush 补采启动段，实测与 Linux
// 相差 ~8pp），单一全局基线必然一边恒红。v3 起基线按 process.platform 分段，各平台
// 只与自己的历史比较（分母两平台实测一致，不受影响）。--platform=<id> 允许离线为其他
// 平台写段（如从 CI artifact 的 coverage-summary.json 生成 linux 段）。
const platformArg = process.argv.find(a => a.startsWith('--platform='))
const platform = platformArg ? platformArg.slice('--platform='.length) : process.platform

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
const metrics = ['lines', 'branches', 'combined']
const platformIntegrity = platforms => createHash('sha256').update(JSON.stringify(platforms)).digest('hex')

function verifyIntegrity(baseline) {
  if (!baseline.platforms || typeof baseline.platforms !== 'object' ||
      baseline.meta?.integrity !== platformIntegrity(baseline.platforms)) {
    console.error('覆盖率基线 integrity 摘要不匹配或缺失，不得作为放行或重建依据。')
    process.exit(2)
  }
}

/** pct 与 covered/total 重算一致性（防伪造）。返回 null 表示结构不完整。 */
const metric = (block, name) => {
  const m = block?.[name]
  if (!m || typeof m.pct !== 'number' || !Number.isFinite(m.pct)) return null
  const denominator = m.total
  const numerator = m.covered
  if (
    !Number.isSafeInteger(denominator) ||
    !Number.isSafeInteger(numerator) ||
    denominator < 0 ||
    numerator < 0 ||
    numerator > denominator
  ) {
    return null
  }
  const recomputed = denominator === 0 ? (m.pct === 100 ? 100 : 0) : round2((numerator / denominator) * 100)
  return { pct: round2(m.pct), covered: numerator, total: denominator, recomputed }
}
const lines = metric(total, 'lines')
const branches = metric(total, 'branches')
if (!lines || !branches) {
  console.error('覆盖率报告缺少结构完整的 lines/branches（pct + covered/total）指标。')
  process.exit(2)
}
if (lines.total === 0) {
  console.error('覆盖率分母为 0：生产模块没有被纳入统计，不能放行。')
  process.exit(1)
}

const consistency = []
function checkedMetrics(block, label) {
  const lines = metric(block, 'lines')
  const branches = metric(block, 'branches')
  if (!lines || !branches) {
    consistency.push(`${label} 缺少结构完整的 lines/branches`)
    return null
  }
  const combined = metric({ combined: {
    pct: block.combined?.pct,
    covered: lines.covered + branches.covered,
    total: lines.total + branches.total,
  } }, 'combined')
  const values = { lines, branches, combined }
  for (const [name, value] of Object.entries(values)) {
    if (!value) consistency.push(`${label}.${name} 缺少有效指标`)
    else if (Math.abs(value.pct - value.recomputed) > 0.01) {
      consistency.push(`${label}.${name} pct=${value.pct}% 与 covered/total 重算 ${value.recomputed}% 不一致`)
    }
  }
  return values
}

// 逐模块数据：coverage-summary.json 的 files 段（coverage.py JSON 的 files），路径归一化为 POSIX。
const moduleKey = path =>
  String(path)
    .split('\\')
    .join('/')
    .replace(/.*patmail-extension\//, 'patmail-extension/')
const currentModules = Object.create(null)
for (const [path, block] of Object.entries(summary.files ?? {})) {
  const key = moduleKey(path)
  if (Object.hasOwn(currentModules, key)) consistency.push(`模块 ${key} 重复`)
  const data = block?.summary
  currentModules[key] = checkedMetrics({
    lines: { pct: data?.percent_statements_covered, covered: data?.covered_lines, total: data?.num_statements },
    branches: { pct: data?.percent_branches_covered, covered: data?.covered_branches, total: data?.num_branches },
    combined: { pct: data?.percent_covered },
  }, key)
}
if (Object.keys(currentModules).length === 0) {
  console.error('覆盖率报告 files 段为空：没有逐模块数据，不能放行。')
  process.exit(2)
}
const currentTotal = checkedMetrics(total, 'total')
if (consistency.length > 0) {
  for (const line of consistency) console.error(`✗ 覆盖率计数一致性失败：${line}`)
  process.exit(2)
}

// 当前平台的基线段（v3 顶层按 platforms 分段；integrity 覆盖全部平台段）。
const currentSection = {
  generatedAt: new Date().toISOString(),
  scope: '生产桥接模块（coverage.py 分支覆盖率，含子进程采集合并），独立于 Vitest。',
  total: currentTotal,
  modules: currentModules,
}

if (update) {
  mkdirSync(dirname(baselinePath), { recursive: true })
  let previousPlatforms = {}
  if (existsSync(baselinePath)) {
    let previous
    try {
      previous = JSON.parse(readFileSync(baselinePath, 'utf8'))
    } catch (error) {
      console.error(`旧基线解析失败，拒绝盲目覆盖：${error.message}`)
      process.exit(2)
    }
    if (previous.schemaVersion === SCHEMA_VERSION) {
      verifyIntegrity(previous)
      previousPlatforms = previous.platforms
    } else if (previous.schemaVersion !== undefined) {
      console.error(
        `覆盖率基线 schemaVersion=${previous.schemaVersion} 不受支持（当前 v${SCHEMA_VERSION}）；请人工迁移后重试。`,
      )
      process.exit(2)
    }
    // 持久化基线时不使用运行容差，避免连续重建逐步降低阈值。
    const previousSection = previousPlatforms[platform]
    const relaxations = []
    const compareBaseline = (now, before, label) => {
      for (const metric of metrics) {
        const old = before?.[metric]
        if (Number.isFinite(old?.pct) && now[metric].pct < old.pct)
          relaxations.push(`${label}.${metric} ${old.pct}% → ${now[metric].pct}%（阈值降低）`)
        if (Number.isSafeInteger(old?.total) && now[metric].total < old.total)
          relaxations.push(`${label}.${metric} 分母 ${old.total} → ${now[metric].total}（缩小）`)
      }
    }
    compareBaseline(currentSection.total, previousSection?.total, 'total')
    for (const [path, before] of Object.entries(previousSection?.modules ?? {})) {
      if (!currentModules[path]) relaxations.push(`模块 ${path} 从覆盖率数据中消失`)
      else compareBaseline(currentModules[path], before, path)
    }
    if (relaxations.length > 0) {
      for (const line of relaxations) console.error(`✗ --update 拒绝放宽：${line}`)
      console.error('覆盖率基线只允许收紧（pct 不降、分母不减）。')
      process.exit(1)
    }
  }
  const platforms = { ...previousPlatforms, [platform]: currentSection }
  const doc = {
    schemaVersion: SCHEMA_VERSION,
    meta: {
      note: `Python 覆盖率防退化基线 v3（按平台分段）。运行门禁允许 ${PCT_TOLERANCE}pp 采集波动，覆盖范围不得缩小。--update 仅允许提高阈值或扩展覆盖范围。`,
      generatedAt: new Date().toISOString(),
      integrity: platformIntegrity(platforms),
    },
    platforms,
  }
  writeFileSync(baselinePath, `${JSON.stringify(doc, null, 2)}\n`)
  console.log(
    `覆盖率基线段 [${platform}] 已写入（lines=${lines.pct}% branches=${branches.pct}%，模块 ${Object.keys(currentModules).length} 个；平台段 ${Object.keys(platforms).join('/')}）。`,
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
verifyIntegrity(baseline)
const section = baseline.platforms?.[platform]
if (!section || typeof section !== 'object') {
  console.error(
    `覆盖率基线缺少平台 [${platform}] 的分段（现有：${Object.keys(baseline.platforms ?? {}).join(', ') || '无'}）；` +
      '子进程采集行为跨平台差异大，不接受跨段比较。请在该平台运行 coverage:gate --update 生成该段（或用 --platform=<id> 离线写入 CI 产物数据）。' +
      `当前 --platform=${platform}。`,
  )
  process.exit(1)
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
compare(currentSection.total.lines, section.total?.lines, 'total.lines')
compare(currentSection.total.branches, section.total?.branches, 'total.branches')
compare(currentSection.total.combined, section.total?.combined, 'total.combined')

// 逐模块防退化 + 分母防缩 + 新文件强制收录。
const baselineModules = section.modules ?? {}
for (const [path, before] of Object.entries(baselineModules)) {
  const now = currentModules[path]
  if (!now) {
    regressions.push(`模块 ${path} 从覆盖率数据中消失（文件被删除或排除，必须显式审查）`)
    continue
  }
  compare(now.lines, before.lines, `module ${path}.lines`)
  compare(now.branches, before.branches, `module ${path}.branches`)
  compare(now.combined, before.combined, `module ${path}.combined`)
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
  `覆盖率防退化门禁通过 [${platform}]：lines ${lines.pct}%（基线 ${section.total?.lines?.pct}%），branches ${branches.pct}%（基线 ${section.total?.branches?.pct}%），逐模块 ${Object.keys(currentModules).length} 个全部达标。`,
)
