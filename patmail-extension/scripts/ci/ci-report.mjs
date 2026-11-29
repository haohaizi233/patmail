#!/usr/bin/env node
import { EXTENSION_ROOT } from '../shared/paths.mjs'
/**
 * CI 报告生成器（Phase 10）。
 *
 * 汇总 test-results/ 下各校验脚本的真实产出，生成：
 *   - test-results/ci/summary.json  机器可读
 *   - test-results/ci/summary.md   人类可读（并追加到 $GITHUB_STEP_SUMMARY）
 * 没有结果文件的指标一律标记 NOT RUN，绝不显示为 PASS。
 *
 * 用法：
 *   pnpm ci:report                    # 汇总当前 test-results
 *   pnpm ci:report -- --gate          # 汇总并把 FAIL/BLOCKED 作为退出码（CI 汇总门禁）
 *   pnpm ci:report -- --coverage-gate # 覆盖率防退化门禁（对照 ci/coverage-baseline.json）
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const root = EXTENSION_ROOT
const resultsDir = join(root, 'test-results')
const reportDir = join(resultsDir, 'ci')
const args = process.argv.slice(2)
const gate = args.includes('--gate')
const coverageGate = args.includes('--coverage-gate')
const requireComplete = args.includes('--require-complete')
const profileArg = args.find(a => a.startsWith('--profile='))
const profile = profileArg ? profileArg.slice('--profile='.length).toUpperCase() : null

// Gate Profile：每个门禁定义必需检查项（fail-closed）。Not-applicable 项由 profile 显式排除，
// 不得通过把失败重分类为 NOT_APPLICABLE 放行。
const PROFILES = {
  FAST: [
    'Typecheck',
    'Lint',
    'Format',
    'Unit',
    'Integration',
    'Regression',
    'Security',
    'Artifacts',
    'Python Ruff',
    'Python Format',
    'Python Typecheck',
    'Python Tests',
  ],
  FULL: [
    'Typecheck',
    'Lint',
    'Format',
    'Unit',
    'Integration',
    'Regression',
    'E2E',
    'Coverage',
    'Build',
    'Security',
    'Artifacts',
    'Python Ruff',
    'Python Format',
    'Python Typecheck',
    'Python Tests',
    'Python Coverage',
    'Python Coverage Gate',
  ],
  SECURITY: ['Security', 'Python Security'],
  RELEASE: [
    'Typecheck',
    'Lint',
    'Format',
    'Unit',
    'Integration',
    'Regression',
    'E2E',
    'Coverage',
    'Build',
    'Security',
    'Artifacts',
    'Python Ruff',
    'Python Format',
    'Python Typecheck',
    'Python Tests',
    'Python Security',
  ],
}
if (profile && !PROFILES[profile]) {
  console.error(`未知 Gate Profile：${profile}（可选：${Object.keys(PROFILES).join(', ')}）`)
  process.exit(2)
}

const readJson = path => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

// ---- 环境信息 ----
const git = command => spawnSync(command, { cwd: root, encoding: 'utf8', shell: true }).stdout?.trim() ?? ''
const chromiumVersion = (() => {
  const browsers = readJson(join(root, 'node_modules', 'playwright-core', 'browsers.json'))
  return browsers?.browsers?.find(item => item.name === 'chromium')?.browserVersion ?? 'unknown'
})()
const environment = {
  commit: git('git rev-parse HEAD') || 'unknown',
  branch: git('git rev-parse --abbrev-ref HEAD') || 'unknown',
  node: process.version,
  pnpm: git('pnpm -v') || 'unknown',
  chromium: chromiumVersion,
  platform: `${process.platform} ${process.arch}`,
}

// ---- 各分项 ----
// CI merge-multiple 下载时：上传单路径（test-results/ci）的 artifact 内部是扁平文件，
// 落在 test-results/ 根；上传多路径的 artifact 保留 ci/ 前缀。两种布局都支持，不依赖上传顺序。
const ciRead = relativePath => readJson(join(reportDir, relativePath)) ?? readJson(join(resultsDir, relativePath))
const step = name => ciRead(join('steps', `${name}.json`))
const stepStatus = name => {
  const record = step(name)
  if (!record) return { status: 'NOT RUN', detail: '缺少本次运行的报告' }
  return {
    status: record.status === 'pass' ? 'PASS' : 'FAIL',
    detail: `${record.command}（${(record.durationMs / 1000).toFixed(1)}s，exit=${record.exitCode}）`,
    durationMs: record.durationMs,
  }
}

const junit = level => {
  const path = join(resultsDir, 'junit', `${level}.xml`)
  if (!existsSync(path)) return null
  const text = readFileSync(path, 'utf8')
  const totals = { tests: 0, failures: 0, errors: 0, skipped: 0 }
  for (const match of text.matchAll(/<testsuite\b[^>]*>/g)) {
    const tag = match[0]
    for (const key of Object.keys(totals)) {
      const value = new RegExp(`${key}="(\\d+)"`).exec(tag)
      if (value) totals[key] += Number(value[1])
    }
  }
  return totals
}
const fullVitest = ciRead('vitest-full.json')
const fullTestTotals = level => {
  if (!Array.isArray(fullVitest?.testResults)) return null
  const files = fullVitest.testResults.filter(file => file.name.replaceAll('\\', '/').includes(`/tests/${level}/`))
  if (!files.length) return null
  const totals = { tests: 0, failures: 0, errors: 0, skipped: 0 }
  for (const file of files) {
    const assertions = file.assertionResults
    const failures = assertions.filter(test => test.status === 'failed').length
    totals.tests += assertions.length
    totals.failures += failures
    totals.skipped += assertions.filter(test => !['passed', 'failed'].includes(test.status)).length
    if (file.status === 'failed' && failures === 0) totals.errors += 1
  }
  return totals
}
const testRow = level => {
  const totals = fullTestTotals(level) ?? junit(level)
  if (!totals) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  const failed = totals.failures + totals.errors
  return {
    status: failed > 0 ? 'FAIL' : 'PASS',
    detail:
      `${totals.tests} 用例：${totals.tests - totals.failures - totals.skipped} 通过 / ${totals.failures} 失败 / ${totals.skipped} 跳过` +
      (totals.errors ? ` / ${totals.errors} 套件错误` : ''),
    ...totals,
  }
}

const e2eReport = () => {
  const requiredGroups = ['full-functional', 'full-lifetime', 'legacy']
  const groups = (requireComplete ? requiredGroups : ['smoke', 'full', ...requiredGroups, 'all'])
    .map(group => ciRead(`e2e-${group}.json`))
    .filter(Boolean)
  const suites = groups.flatMap(item => item.suites ?? [])
  if (groups.length === 0) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  const blocked = groups.filter(item => item.status === 'blocked')
  const failed = suites.filter(item => item.status === 'fail')
  const missing = requireComplete ? requiredGroups.filter(group => !groups.some(item => item.group === group)) : []
  return {
    status: blocked.length > 0 ? 'BLOCKED' : failed.length > 0 ? 'FAIL' : missing.length > 0 ? 'NOT RUN' : 'PASS',
    detail:
      `${groups.map(item => item.group).join('+')}：${suites.filter(item => item.status === 'pass').length}/${suites.length} 场景通过` +
      (blocked.length > 0 ? `（${blocked.length} 组被前置条件阻断）` : '') +
      (missing.length > 0 ? `（缺少 ${missing.join('、')} 报告）` : ''),
    suites: suites.length,
  }
}

const coverageReport = () => {
  const summary = readJson(join(resultsDir, 'coverage', 'coverage-summary.json'))
  if (!summary) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  const total = summary.total ?? {}
  const pick = key => ({ pct: total[key]?.pct ?? 0, covered: total[key]?.covered ?? 0, total: total[key]?.total ?? 0 })
  // 核心业务模块独立口径（任务书 Phase 2.3：mail/ workflow/ automation/ background/ browser-download）。
  const core = {}
  for (const module of ['mail', 'workflow', 'automation', 'background', 'browser-download']) {
    const files = Object.entries(summary).filter(
      ([file]) => file !== 'total' && file.replaceAll('\\', '/').includes(`/src/${module}/`),
    )
    const aggregate = key => {
      const covered = files.reduce((sum, [, data]) => sum + (data[key]?.covered ?? 0), 0)
      const totalValue = files.reduce((sum, [, data]) => sum + (data[key]?.total ?? 0), 0)
      return {
        covered,
        total: totalValue,
        pct: totalValue === 0 ? 100 : Number(((covered / totalValue) * 100).toFixed(2)),
      }
    }
    core[module] = { lines: aggregate('lines'), branches: aggregate('branches'), functions: aggregate('functions') }
  }
  return {
    status: 'PASS',
    detail: `Lines ${pick('lines').pct}% / Branches ${pick('branches').pct}% / Functions ${pick('functions').pct}%`,
    total: {
      lines: pick('lines'),
      branches: pick('branches'),
      functions: pick('functions'),
      statements: pick('statements'),
    },
    core,
  }
}

const eslintReport = (() => {
  const files = ciRead('eslint.json')
  if (!Array.isArray(files)) return null
  return files.reduce(
    (sum, file) => ({ errors: sum.errors + file.errorCount, warnings: sum.warnings + file.warningCount }),
    { errors: 0, warnings: 0 },
  )
})()
const lintRow = () => {
  const base = stepStatus('lint')
  return eslintReport
    ? { ...base, detail: `${base.detail}；存量 ${eslintReport.errors} errors / ${eslintReport.warnings} warnings` }
    : base
}

const manifestReport = ciRead('manifest-report.json')
const distReport = ciRead('dist-report.json')
const reproReport = ciRead('repro-report.json')
const secretReport = ciRead('secret-scan.json')
const licenseReport = ciRead('license-report.json')

const securityRow = () => {
  const parts = []
  let status = 'NOT RUN'
  if (secretReport) {
    parts.push(
      `密钥扫描：${secretReport.totals.errors} error / ${secretReport.totals.warnings} warn / ${secretReport.totals.allowlisted} 例外`,
    )
    status = secretReport.totals.errors > 0 ? 'FAIL' : 'PASS'
  }
  if (licenseReport) {
    parts.push(`许可：${licenseReport.results.length} 直接依赖，${licenseReport.problems.length} 问题`)
    status = licenseReport.problems.length > 0 ? 'FAIL' : status === 'NOT RUN' ? 'PASS' : status
  }
  if (manifestReport)
    parts.push(`Manifest：${manifestReport.problems.length} 问题 / ${manifestReport.warnings} 审计记录`)
  if (distReport) parts.push(`产物：${distReport.fileCount} 文件，组合摘要 ${distReport.combinedDigest.slice(0, 16)}…`)
  if (reproReport) parts.push(`可复现：${reproReport.reproducible ? '一致' : '不一致'}`)
  if (requireComplete && (!secretReport || !licenseReport) && status !== 'FAIL') {
    return { status: 'NOT RUN', detail: '缺少密钥扫描或许可检查报告' }
  }
  return { status, detail: parts.join('；') || '本次运行没有执行' }
}

const artifactRow = () => {
  if (!distReport) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  return {
    status: distReport.problems.length > 0 ? 'FAIL' : 'PASS',
    detail: `${distReport.fileCount} 文件，SHA-256 清单见 test-results/ci/artifact-manifest.json`,
  }
}

// ---- Python 质量证据（独立于 Vitest）----
// 本地布局 test-results/python/steps/python-*.json；CI merge-multiple 下载会把
// report-python artifact 根内容平铺到 test-results/，故兼容扁平布局（不依赖上传顺序）。
const pythonDir = join(resultsDir, 'python')
const pyRead = relativePath => readJson(join(pythonDir, relativePath)) ?? readJson(join(resultsDir, relativePath))
// 步骤报告文件名 slug 化：冒号（如 format:check）在 Artifact 路径中非法。
const pyStep = name => pyRead(join('steps', `python-${name.replaceAll(':', '-')}.json`))
const pyStepRow = name => {
  const record = pyStep(name)
  if (!record) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  return {
    status: record.status === 'pass' ? 'PASS' : 'FAIL',
    detail: `${(record.durationMs / 1000).toFixed(1)}s，exit=${record.exitCode}`,
    durationMs: record.durationMs,
  }
}
const pythonRows = () => ({
  'Python Ruff': pyStepRow('lint'),
  'Python Format': pyStepRow('format:check'),
  'Python Typecheck': pyStepRow('typecheck'),
  'Python Tests': pyStepRow('test'),
  'Python Coverage': pyStepRow('coverage'),
  'Python Coverage Gate': pyStepRow('coverage:gate'),
  'Python Security': pyStepRow('security'),
})

const rows = {
  Typecheck: stepStatus('typecheck'),
  Lint: lintRow(),
  Format: stepStatus('format'),
  Unit: testRow('unit'),
  Integration: testRow('integration'),
  Regression: testRow('regression'),
  E2E: e2eReport(),
  Coverage: coverageReport(),
  Build: stepStatus('build'),
  Security: securityRow(),
  Artifacts: artifactRow(),
  ...pythonRows(),
}
const durationMs =
  Object.values(rows).reduce((sum, row) => sum + (row.durationMs ?? 0), 0) + (ciRead('ci-check.json')?.totalMs ?? 0)

const summary = {
  generatedAt: new Date().toISOString(),
  environment,
  profile: profile ?? 'LEGACY',
  rows,
  // durationMs 是各检查/步骤耗时的累加（aggregate compute duration），不是流水线墙钟等待时间；
  // 并行 Job 的耗时不可直接相加当作 CI 实际等待（见 docs/ci/ci-evidence-contract.md）。
  durationModel: 'aggregate-compute',
  durationMs,
  overall: Object.values(rows).some(row => row.status === 'FAIL')
    ? 'FAIL'
    : Object.values(rows).some(row => row.status === 'BLOCKED')
      ? 'BLOCKED'
      : Object.values(rows).some(row => row.status === 'NOT RUN')
        ? 'PARTIAL'
        : 'PASS',
}

mkdirSync(reportDir, { recursive: true })
writeFileSync(join(reportDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)

const markdown = [
  '# PatMail CI 报告',
  '',
  `| 项目 | 值 |`,
  `| --- | --- |`,
  `| Commit | \`${summary.environment.commit.slice(0, 12)}\` |`,
  `| Branch | \`${summary.environment.branch}\` |`,
  `| Node | ${summary.environment.node} |`,
  `| pnpm | ${summary.environment.pnpm} |`,
  `| Chromium | ${summary.environment.chromium} |`,
  `| 总耗时 | ${(durationMs / 1000).toFixed(1)}s |`,
  `| 总体 | **${summary.overall}** |`,
  '',
  '| 指标 | 状态 | 内容 |',
  '| --- | --- | --- |',
  ...Object.entries(rows).map(([name, row]) => `| ${name} | ${row.status} | ${row.detail.replace(/\|/g, '\\|')} |`),
  '',
  '> 状态口径：PASS=已执行且通过；FAIL=已执行且失败；NOT RUN=缺少本次执行报告；BLOCKED=前置条件缺失被阻断。',
  '',
].join('\n')
writeFileSync(join(reportDir, 'summary.md'), markdown)

if (process.env.GITHUB_STEP_SUMMARY && !coverageGate) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
}
console.log(markdown)

// ---- 覆盖率防退化门禁 ----
if (coverageGate) {
  const coverage = rows.Coverage
  const baselinePath = join(root, 'ci', 'coverage-baseline.json')
  if (coverage.status === 'NOT RUN') {
    console.error('覆盖率门禁：本次没有覆盖率数据，不能放行。')
    process.exit(1)
  }
  const current = coverage.total
  if (!existsSync(baselinePath)) {
    mkdirSync(dirname(baselinePath), { recursive: true })
    writeFileSync(
      baselinePath,
      `${JSON.stringify({ meta: { note: '覆盖率防退化基线：低于基线即失败；只允许在明确说明后上调。' }, total: current, core: coverage.core }, null, 2)}\n`,
    )
    console.log(`覆盖率基线已写入 ${baselinePath}。`)
    process.exit(0)
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  const regressions = []
  for (const key of ['lines', 'branches', 'functions']) {
    const before = baseline.total?.[key]?.pct ?? 0
    const now = current[key].pct
    if (now < before) regressions.push(`${key} ${before}% → ${now}%`)
    for (const [module, data] of Object.entries(baseline.core ?? {})) {
      const coreBefore = data[key]?.pct ?? 0
      const coreNow = coverage.core?.[module]?.[key]?.pct ?? 0
      if (coreNow < coreBefore) regressions.push(`${module} ${key} ${coreBefore}% → ${coreNow}%`)
    }
  }
  if (regressions.length > 0) {
    for (const line of regressions) console.error(`✗ 覆盖率退化：${line}`)
    process.exit(1)
  }
  console.log('覆盖率防退化门禁通过。')
  process.exit(0)
}

// ---- 汇总门禁 ----
if (gate) {
  // 有 profile 时，NOT RUN 只由下面的 required 检查判定：不属于该 profile 的项（如 FULL 下的
  // Python Security，属于 SECURITY profile）是合法不适用，不能因 requireComplete 被误判为失败。
  const failing = Object.entries(rows).filter(
    ([, row]) =>
      row.status === 'FAIL' || row.status === 'BLOCKED' || (!profile && requireComplete && row.status === 'NOT RUN'),
  )
  if (failing.length > 0) {
    for (const [name, row] of failing) console.error(`✗ ${name}：${row.status}（${row.detail}）`)
    process.exit(1)
  }
  // Gate Profile：必需检查项缺失（NOT RUN / NOT_APPLICABLE）或未通过一律阻断（fail-closed）。
  // NOT_APPLICABLE 只能由 profile 定义排除，不得由单项自行声明来放行失败。
  if (profile) {
    const required = PROFILES[profile]
    const missing = required.filter(name => !rows[name] || rows[name].status !== 'PASS')
    if (missing.length) {
      for (const name of missing)
        console.error(`✗ [${profile}] 必需检查未通过：${name}（${rows[name]?.status ?? 'MISSING'}）`)
      process.exit(1)
    }
    console.log(`CI 汇总门禁通过（Profile ${profile}，${required.length} 项必需检查全部 PASS）。`)
  } else {
    console.log('CI 汇总门禁通过。')
  }
}
