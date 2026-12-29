#!/usr/bin/env node
import { EXTENSION_ROOT } from '../shared/paths.mjs'
/**
 * CI 报告生成器与汇总门禁（Phase 10 / Hardening 2.0）。
 *
 * 汇总 test-results/ 下各校验脚本的真实产出，生成：
 *   - test-results/ci/summary.json  机器可读
 *   - test-results/ci/summary.md   人类可读（并追加到 $GITHUB_STEP_SUMMARY）
 * 没有结果文件的指标一律标记 NOT RUN，绝不显示为 PASS。
 *
 * Hardening 2.0 关键语义：
 *   - 步骤报告必须是版本化证据（schemaVersion/identity/execution），身份（Commit/Run/Attempt/Job）
 *     与当前门禁运行不一致 → FAIL；status=pass 但 exitCode≠0 或带终止信号 → FAIL（P0-01）。
 *   - 报告读取支持命名空间布局（test-results/reports 下的 report-* 目录）与旧平铺布局；
 *     同一检查出现多个授权来源的成功证据 → 阻断（P1-05）。
 *   - Gate Profile 必需清单来自 ci/gate-profiles.json 单一真值来源（P1-04）。
 *   - profileStatus（本 Profile 必需项）与 overallAvailableEvidenceStatus（全部已见证据）分离（Phase 6.6）。
 *   - durationMs 只汇总各检查自身耗时；ci-check.totalMs 本身就是步骤耗时之和，不再重复相加（P1-09）。
 *
 * 用法：
 *   pnpm ci:report                    # 汇总当前 test-results
 *   pnpm ci:report -- --gate          # 汇总并把 FAIL/BLOCKED 作为退出码（CI 汇总门禁）
 *   pnpm ci:report -- --coverage-gate # 覆盖率防退化门禁（对照 ci/coverage-baseline.json）
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { buildEvidenceContext } from './evidence/context.mjs'
import { collectEvidence } from './evidence/collector.mjs'
import { validateEvidence } from './evidence/validator.mjs'

const root = EXTENSION_ROOT
const resultsDir = join(root, 'test-results')
const reportDir = join(resultsDir, 'ci')
const namespacedRoot = join(resultsDir, 'reports')
const args = process.argv.slice(2)
const gate = args.includes('--gate')
const coverageGate = args.includes('--coverage-gate')
const requireComplete = args.includes('--require-complete')
const allowPriorAttempts = args.includes('--allow-prior-attempts')
const profileArg = args.find(a => a.startsWith('--profile='))
const profile = profileArg ? profileArg.slice('--profile='.length).toUpperCase() : null

// ---- Gate Profile：单一真值来源（ci/gate-profiles.json），fail-closed ----
const profilesPath = join(root, 'ci', 'gate-profiles.json')
let profilesDoc
try {
  profilesDoc = JSON.parse(readFileSync(profilesPath, 'utf8'))
} catch (error) {
  console.error(`Gate Profile 配置缺失或损坏（${profilesPath}）：${error.message}`)
  process.exit(2)
}
const PROFILES = Object.fromEntries(Object.entries(profilesDoc.profiles).map(([name, def]) => [name, def.required]))
const AUTHORITY = Object.fromEntries(
  Object.entries(profilesDoc.profiles).map(([name, def]) => [name, def.authority ?? {}]),
)
// checkId → 展示名（报告行 label）。契约（schemaVersion 2）统一 checkId 单一命名空间，
// 展示名由 checks 注册表承载；未注册 checkId 视为契约漂移。
const CHECK_LABELS = Object.fromEntries(
  Object.entries(profilesDoc.checks ?? {}).map(([checkId, def]) => [checkId, def.label ?? checkId]),
)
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

// ---- 数据文件定位：旧平铺布局优先，其次命名空间布局（P1-05）----
const namespaceDirs = existsSync(namespacedRoot)
  ? readdirSync(namespacedRoot, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name.startsWith('report-'))
      .map(e => join(namespacedRoot, e.name))
  : []
const locate = relativePath => {
  // 旧布局：test-results/<rel> 与 test-results/ci/<rel>（ciRead 历史语义）。
  // 命名空间布局：<ns>/<rel> 与 <ns>/ci/<rel>（多路径上传保留子目录前缀）。
  const candidates = [join(resultsDir, relativePath), join(reportDir, relativePath)]
  for (const ns of namespaceDirs) candidates.push(join(ns, relativePath), join(ns, 'ci', relativePath))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}
const ciRead = relativePath => {
  const path = locate(relativePath)
  return path ? readJson(path) : null
}

// ---- 证据选择与校验（P0-01）----
// 门禁进程自身的身份即「期望身份」：本地执行 → local 身份；GitHub Actions → Run/Attempt/Commit。
const evidenceContext = buildEvidenceContext()
const allowedAttempts =
  allowPriorAttempts && evidenceContext.executionEnvironment === 'github-actions' && evidenceContext.runAttempt >= 1
    ? new Set(Array.from({ length: evidenceContext.runAttempt }, (_, i) => i + 1))
    : new Set([evidenceContext.runAttempt])
const observedAttemptsSet = new Set()
const recordObservedAttempt = attempt => {
  const numeric = Number(attempt)
  if (Number.isInteger(numeric) && numeric >= 0) observedAttemptsSet.add(numeric)
}
// 命名空间布局的判定标准是「reports/ 下存在 report-* 命名空间」，不是目录本身存在——
// 其他步骤会往 test-results/reports/ 写无关产物（如 E2E 面板截图），若按目录存在判定，
// 会在空命名空间模式下收集不到任何证据，导致全部检查 NOT RUN。
const collection = collectEvidence(namespaceDirs.length ? namespacedRoot : resultsDir)
for (const entry of collection.entries) recordObservedAttempt(entry.record.identity?.runAttempt)

// checkId → 允许产生证据的 job 实例（当前 profile 的 authority）。本地执行没有 GitHub Job
// 概念，authority 放宽为任意实例（身份校验仍强制 local 身份，不得冒充 CI 报告）。
const authorityFor = checkId => {
  if (!profile) return null
  if (evidenceContext.executionEnvironment !== 'github-actions') return null
  const allowed = AUTHORITY[profile]?.[checkId]
  return allowed ? new Set(allowed) : null
}

/**
 * 选取某检查的权威证据并做完整身份校验。
 * @param {string} checkId 证据的 checkId
 * @param {string[]} fileSlugs 可能的步骤文件名（不同来源命名不同时列出全部）
 * @returns {{ record: object|null, status: 'PASS'|'FAIL'|'BLOCKED'|'NOT RUN', detail: string, durationMs: number }}
 */
const selectEvidence = (checkId, fileSlugs, { pinJobInstance = null } = {}) => {
  const allowed = authorityFor(checkId)
  const matches = collection.entries.filter(entry => entry.record.checkId === checkId)
  let scoped = allowed ? matches.filter(entry => allowed.has(entry.record.identity?.jobInstanceId)) : matches
  if (pinJobInstance) scoped = scoped.filter(entry => entry.record.identity?.jobInstanceId === pinJobInstance)
  if (allowed && scoped.length === 0 && matches.length > 0) {
    return {
      record: null,
      status: 'FAIL',
      detail: `存在 checkId=${checkId} 的证据，但都不来自授权 Job 实例（${[...allowed].join(',')}）：${matches.map(m => m.record.identity?.jobInstanceId ?? '?').join(',')}（身份漂移或旧 Job 报告混入）`,
      durationMs: 0,
    }
  }
  if (scoped.length === 0) {
    // 命名空间布局下按文件名兜底判定「该 Job 是否上传过该步骤」：文件缺失即 NOT RUN。
    const fileSeen = fileSlugs.some(slug => namespaceDirs.some(ns => existsSync(join(ns, 'steps', `${slug}.json`))))
    return {
      record: null,
      status: 'NOT RUN',
      detail: fileSeen ? '步骤文件存在但不是合法证据记录' : '缺少本次运行的报告',
      durationMs: 0,
    }
  }
  // 同一 job 实例的同名检查只能有一份成功证据；多份 → 未经授权的重复。
  const byInstance = new Map()
  for (const entry of scoped) {
    const key = entry.record.identity?.jobInstanceId ?? '(unknown)'
    byInstance.set(key, (byInstance.get(key) ?? 0) + 1)
  }
  const duplicates = [...byInstance.entries()].filter(([, n]) => n > 1)
  const passRecords = scoped.filter(entry => entry.record.execution?.status === 'pass')
  const passInstances = new Set(passRecords.map(entry => entry.record.identity?.jobInstanceId))
  // 同一 checkId 在不同授权实例各有一份成功是合法的（如 python:lint 同时来自 python-full 与 python-windows）；
  // 同一实例内出现两份成功证据才是覆盖/混入。
  const expectedEnv = evidenceContext.executionEnvironment
  const problems = []
  for (const entry of scoped) {
    const result = validateEvidence(entry.record, {
      environment: expectedEnv,
      repository: evidenceContext.repository,
      commitSha: evidenceContext.commitSha,
      runId: evidenceContext.runId,
      runAttempt: evidenceContext.runAttempt,
      allowedAttempts,
      checkId,
      jobInstanceIds: allowed ?? undefined,
    })
    for (const v of result.violations) problems.push(`[${entry.sourcePath.replace(resultsDir, '')}] ${v}`)
  }
  if (duplicates.length > 0) {
    problems.push(`同一检查存在多份证据：${duplicates.map(([k, n]) => `${k}×${n}`).join(', ')}（同名覆盖或旧报告混入）`)
  }
  const authoritative = passRecords.find(() => passInstances.size > 0) ?? scoped[0]
  if (problems.length > 0) {
    return {
      record: authoritative?.record ?? null,
      status: 'FAIL',
      detail: problems.join('；').slice(0, 600),
      durationMs: authoritative?.record?.execution?.durationMs ?? 0,
    }
  }
  if (!authoritative) {
    return { record: null, status: 'NOT RUN', detail: '缺少本次运行的报告', durationMs: 0 }
  }
  const execution = authoritative.record.execution
  return {
    record: authoritative.record,
    status: execution.status === 'pass' ? 'PASS' : execution.status === 'blocked' ? 'BLOCKED' : 'FAIL',
    detail: `${execution.tool}（${(execution.durationMs / 1000).toFixed(1)}s，exit=${execution.exitCode}${execution.signal ? `，signal=${execution.signal}` : ''}）`,
    durationMs: execution.durationMs,
  }
}

// ---- 环境信息 ----
const git = command => spawnSync(command, { cwd: root, encoding: 'utf8', shell: true }).stdout?.trim() ?? ''
const chromiumVersion = (() => {
  const browsers = readJson(join(root, 'node_modules', 'playwright-core', 'browsers.json'))
  return browsers?.browsers?.find(item => item.name === 'chromium')?.browserVersion ?? 'unknown'
})()
const environment = {
  commit: evidenceContext.commitSha,
  branch: git('git rev-parse --abbrev-ref HEAD') || 'unknown',
  node: process.version,
  pnpm: git('pnpm -v') || 'unknown',
  chromium: chromiumVersion,
  platform: `${process.platform} ${process.arch}`,
  runId: evidenceContext.runId,
  runAttempt: evidenceContext.runAttempt,
}

// ---- 各分项 ----
// 步骤证据：checkId 与文件 slug 对应（ci 步骤文件名=checkId；python 步骤 slug 化）。
const ciStep = name => selectEvidence(name, [name])
const pyStep = name => selectEvidence(`python:${name}`, [`python-${name.replaceAll(':', '-')}`])

const junitTotals = level => {
  const path = locate(join('junit', `${level}.xml`))
  if (!path) return null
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
const fullVitest = ciRead(join('ci', 'vitest-full.json')) ?? ciRead('vitest-full.json')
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

// 测试类检查：PASS 必须证明实际执行了测试（零执行阻断，P1-06 同语义）。
// FULL Profile 下单测证据来自 coverage Job 的 vitest:full 合并记录（三分片证据链）；
// FAST/RELEASE 下是各测试 Job 的 ci-check 步骤证据；LEGACY 模式允许 vitest:full 兜底。
const testRow = level => {
  let base = ciStep(level)
  if (base.status !== 'PASS' && (profile === 'FULL' || !profile)) {
    const merged = selectEvidence('vitest:full', ['vitest-full'])
    if (merged.status === 'PASS') base = merged
  }
  const totals = fullTestTotals(level) ?? junitTotals(level)
  if (base.status !== 'PASS')
    return { ...base, detail: totals ? `${base.detail}（报告 ${totals.tests} 用例）` : base.detail }
  if (!totals || totals.tests === 0) {
    return { ...base, status: 'FAIL', detail: `${base.detail}；未证明实际执行测试（0 用例）` }
  }
  const failed = totals.failures + totals.errors
  if (failed > 0) {
    return { ...base, status: 'FAIL', detail: `${base.detail}；${totals.failures} 失败 / ${totals.errors} 套件错误` }
  }
  return {
    ...base,
    detail: `${base.detail}；${totals.tests} 用例：${totals.tests - totals.failures - totals.skipped} 通过 / ${totals.skipped} 跳过`,
    ...totals,
  }
}

const e2eReport = () => {
  const requiredGroups = ['full-functional-1', 'full-functional-2', 'full-functional-3', 'full-lifetime', 'legacy']
  const groups = (requireComplete ? requiredGroups : ['smoke', 'full', 'full-functional', ...requiredGroups, 'all'])
    .map(group => {
      const record = ciRead(`e2e-${group}.json`)
      return record ? { group, record } : null
    })
    .filter(Boolean)
  if (groups.length === 0) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  // e2e 组报告必须携带证据身份：env/repo/commit/run/attempt 与当前门禁一致（P0-01）。
  const identityProblems = []
  for (const { group, record } of groups) {
    const identity = record.identity
    if (!identity) {
      identityProblems.push(`${group} 缺少证据身份（旧格式报告）`)
      continue
    }
    recordObservedAttempt(identity.runAttempt)
    if (identity.executionEnvironment && identity.executionEnvironment !== evidenceContext.executionEnvironment) {
      identityProblems.push(`${group} executionEnvironment 不一致`)
    }
    if (identity.repository && identity.repository !== evidenceContext.repository) {
      identityProblems.push(`${group} repository 不一致`)
    }
    if (identity.commitSha !== evidenceContext.commitSha) identityProblems.push(`${group} commitSha 不一致`)
    if (identity.runId !== evidenceContext.runId) identityProblems.push(`${group} runId 不一致`)
    const attemptNum = Number(identity.runAttempt)
    if (!Number.isInteger(attemptNum) || !allowedAttempts.has(attemptNum)) {
      identityProblems.push(
        `${group} runAttempt=${identity.runAttempt} 不在允许集合 ${[...allowedAttempts].sort((a, b) => a - b).join(',')}`,
      )
    }
  }
  const suites = groups.flatMap(({ record }) => record.suites ?? [])
  const blocked = groups.filter(({ record }) => record.status === 'blocked')
  const failed = suites.filter(item => item.status === 'fail')
  const missing = requireComplete
    ? requiredGroups.filter(group => !groups.some(({ record }) => record.group === group))
    : []
  let status = blocked.length > 0 ? 'BLOCKED' : failed.length > 0 ? 'FAIL' : missing.length > 0 ? 'NOT RUN' : 'PASS'
  if (status === 'PASS' && identityProblems.length > 0) status = 'FAIL'
  return {
    status,
    detail:
      `${groups.map(({ record }) => record.group).join('+')}：${suites.filter(item => item.status === 'pass').length}/${suites.length} 场景通过` +
      (blocked.length > 0 ? `（${blocked.length} 组被前置条件阻断）` : '') +
      (missing.length > 0 ? `（缺少 ${missing.join('、')} 报告）` : '') +
      (identityProblems.length > 0 ? `（身份校验失败：${identityProblems.join('；')}）` : ''),
    suites: suites.length,
  }
}

const coverageReport = () => {
  const summary = readJson(locate(join('coverage', 'coverage-summary.json')) ?? '')
  if (!summary) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  const total = summary.total ?? {}
  const pick = key => ({ pct: total[key]?.pct ?? 0, covered: total[key]?.covered ?? 0, total: total[key]?.total ?? 0 })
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

// Coverage 行：数据文件 + Coverage Gate 证据记录共同裁决。FULL Profile 下缺少
// vitest:coverage-gate 证据记录时不得放行（防旧覆盖率数据混入）。
const coverageRow = () => {
  const data = coverageReport()
  if (data.status !== 'PASS') return data
  const gate = selectEvidence('vitest:coverage-gate', ['vitest-coverage-gate'])
  if (gate.status === 'FAIL') return { ...data, status: 'FAIL', detail: `${data.detail}；${gate.detail}` }
  if (gate.status === 'PASS') return { ...data, detail: `${data.detail}；${gate.detail}` }
  if (profile === 'FULL')
    return { ...data, status: 'FAIL', detail: `${data.detail}；缺少 Coverage Gate 证据记录（防旧数据混入）` }
  return data
}

const eslintReport = ciRead('eslint.json')
const lintRow = base => {
  if (!eslintReport || base.status !== 'PASS') return base
  const errors = eslintReport.reduce((sum, file) => sum + file.errorCount, 0)
  const warnings = eslintReport.reduce((sum, file) => sum + file.warningCount, 0)
  const status = errors > 0 || warnings > 0 ? 'FAIL' : base.status
  return { ...base, status, detail: `${base.detail}；存量 ${errors} errors / ${warnings} warnings` }
}

const manifestReport = ciRead('manifest-report.json')
const distReport = ciRead('dist-report.json')
const reproReport = ciRead('repro-report.json')
const secretReport = ciRead('secret-scan.json')
const licenseReport = ciRead('license-report.json')

// 密钥行：报告数据 + 步骤证据（secrets）都可信才 PASS。
const secretsRow = () => {
  const base = ciStep('secrets')
  const parts = []
  let status = base.status
  if (secretReport) {
    parts.push(
      `密钥扫描：${secretReport.totals.errors} error / ${secretReport.totals.warnings} warn / ${secretReport.totals.allowlisted} 例外`,
    )
    status = secretReport.totals.errors > 0 ? 'FAIL' : base.status
  }
  if (base.status === 'FAIL') return { status: 'FAIL', detail: `${parts.join('；') || base.detail}；${base.detail}` }
  if (requireComplete && !secretReport && status !== 'FAIL') {
    return { status: 'NOT RUN', detail: '缺少密钥扫描报告' }
  }
  return { status, detail: parts.join('；') || base.detail }
}

// 许可行：报告数据 + 步骤证据（licenses）都可信才 PASS。
const licensesRow = () => {
  const base = ciStep('licenses')
  const parts = []
  let status = base.status
  if (licenseReport) {
    parts.push(`许可：${licenseReport.results.length} 直接依赖，${licenseReport.problems.length} 问题`)
    status = licenseReport.problems.length > 0 ? 'FAIL' : base.status
  }
  if (base.status === 'FAIL') return { status: 'FAIL', detail: `${parts.join('；') || base.detail}；${base.detail}` }
  if (requireComplete && !licenseReport && status !== 'FAIL') {
    return { status: 'NOT RUN', detail: '缺少许可检查报告' }
  }
  return { status, detail: parts.join('；') || base.detail }
}

const artifactRow = () => {
  if (!distReport) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  const step = ciStep('dist')
  return {
    status:
      distReport.problems.length > 0 || step.status === 'FAIL' ? 'FAIL' : step.status === 'PASS' ? 'PASS' : 'NOT RUN',
    detail:
      step.status === 'PASS'
        ? `${distReport.fileCount} 文件，SHA-256 清单见 artifact-manifest.json` +
          (manifestReport ? `（${manifestReport.problems.length} 问题 / ${manifestReport.warnings} 审计记录）` : '')
        : step.detail,
  }
}

// ---- Python 质量证据（键 = 证据 checkId，与 gate-profiles.json 契约一致）----
const pythonRows = () => ({
  'python:lint': pyStep('lint'),
  'python:format:check': pyStep('format:check'),
  'python:typecheck': pyStep('typecheck'),
  'python:test': pyStep('test'),
  'python:coverage': pyStep('coverage'),
  'python:coverage:gate': pyStep('coverage:gate'),
  'python:security': pyStep('security'),
})

// Python Tests 必须证明实际执行（scope.executedTests>0），零测试不得放行（P1-06）。
const pythonTestsRow = () => {
  const base = pyStep('test')
  if (base.status !== 'PASS') return base
  const scope = base.record?.scope ?? {}
  const executed = scope.executedTests ?? 0
  const discovered = scope.discoveredTests ?? 0
  if (!(discovered > 0) || !(executed > 0)) {
    return {
      ...base,
      status: 'FAIL',
      detail: `${base.detail}；零测试/全跳过不得放行（discovered=${discovered}, executed=${executed}）`,
    }
  }
  return {
    ...base,
    detail: `${base.detail}；${executed}/${discovered} 项测试执行（${scope.failed ?? 0} 失败 / ${scope.skipped ?? 0} 跳过）`,
  }
}

// Windows 兼容行：python-windows Job 的独立证据（launcher/path 测试 + Windows 解释器下的 Ruff/Format/mypy）。
// 仅 FULL Profile 要求 Windows 兼容证据；其他 Profile 下该项合法不适用（NOT RUN，不阻断）。
const windowsRow = () => {
  if (profile && profile !== 'FULL') {
    return { status: 'NOT RUN', detail: `不适用（${profile} Profile 不要求 Windows 兼容证据）` }
  }
  const requiredChecks = [
    ['Windows Launcher/Path Tests', 'windows:tests', 'windows'],
    ['Windows Ruff', 'python:lint', `python-lint`],
    ['Windows Format', 'python:format:check', 'python-format-check'],
    ['Windows Typecheck', 'python:typecheck', 'python-typecheck'],
  ]
  const parts = []
  let status = 'NOT RUN'
  for (const [label, checkId, slug] of requiredChecks) {
    // Windows 行必须钉住 python-windows 实例：FULL 下 python:lint 的 authority 同时
    // 允许 python-full（Linux），不钉住会把 Linux 证据冒充 Windows 兼容证据。
    const evidence = selectEvidence(checkId, [slug], { pinJobInstance: 'python-windows' })
    parts.push(`${label} ${evidence.status}`)
    if (evidence.status === 'FAIL' || evidence.status === 'BLOCKED') {
      return { status: 'FAIL', detail: `${parts.join('；')}；${evidence.detail}` }
    }
    if (evidence.status === 'PASS') status = 'PASS'
  }
  if (status === 'NOT RUN') return { status: 'NOT RUN', detail: '本次运行没有执行' }
  return { status, detail: parts.join('；') }
}

// 可复现构建独立行（RELEASE 必需）。
const reproRow = () => {
  if (!reproReport) return { status: 'NOT RUN', detail: '本次运行没有执行' }
  // verify-reproducible 的 combinedDigest 是 { first, second }（两次构建各自的摘要）；
  // 旧格式是字符串。reproducible=true 意味着两者一致，展示任一即可。
  const digest =
    typeof reproReport.combinedDigest === 'string' ? reproReport.combinedDigest : reproReport.combinedDigest?.first
  return {
    status: reproReport.reproducible ? 'PASS' : 'FAIL',
    detail: reproReport.reproducible ? `两次独立构建一致（${String(digest ?? '').slice(0, 16)}…）` : '两次构建不一致',
  }
}

// 报告行键 = 证据 checkId（契约唯一命名空间）；展示名由 CHECK_LABELS 承载。
const rows = {
  typecheck: ciStep('typecheck'),
  lint: lintRow(ciStep('lint')),
  format: ciStep('format'),
  unit: testRow('unit'),
  integration: testRow('integration'),
  regression: testRow('regression'),
  e2e: e2eReport(),
  'e2e:windows-smoke': selectEvidence('e2e:windows-smoke', ['e2e-windows-smoke']),
  'e2e:chrome108': selectEvidence('e2e:chrome108', ['e2e-chrome108']),
  // Vitest 三分片合并证据独立成行（FULL 必需）：unit/integration/regression 行在 FULL
  // 下会兜底消费同一证据，但契约要求它本身可被单独裁决（防分片覆盖/旧数据混入）。
  'vitest:full': selectEvidence('vitest:full', ['vitest-full']),
  'vitest:coverage-gate': coverageRow(),
  build: ciStep('build'),
  secrets: secretsRow(),
  licenses: licensesRow(),
  dist: artifactRow(),
  repro: reproRow(),
  'windows:tests': windowsRow(),
  ...pythonRows(),
  'python:test': pythonTestsRow(),
}

// ---- 耗时审计（P1-09）----
// durationMs 只累加各检查自身耗时（aggregate-compute 口径）。
// ci-check.json 的 totalMs 本身就是其步骤耗时之和，直接相加会双重计数，此处不再叠加。
// Workflow 墙钟 / Runner 排队时间在汇总侧不可可靠获取，如实标注 unavailable，不估算伪装。
const durationModel = 'aggregate-compute'
const durationMs = Object.values(rows).reduce((sum, row) => sum + (row.durationMs ?? 0), 0)
const durationBreakdown = {
  model: durationModel,
  aggregateComputeMs: durationMs,
  workflowWallClockMs: 'unavailable',
  jobDurationMs: 'unavailable',
  runnerQueueMs: 'unavailable',
  note: 'aggregate-compute 为并行步骤耗时的累计值，不是流水线墙钟等待；墙钟与排队耗时需从 GitHub Runs API 获取，汇总侧不估算。',
}

// ---- Profile 状态与整体证据状态分离（Phase 6.6）----
const profileRequired = profile ? PROFILES[profile] : null
const profileStatus = (() => {
  if (!profile) return null
  const missing = profileRequired.filter(name => !rows[name] || rows[name].status !== 'PASS')
  return missing.length === 0 ? 'PASS' : 'FAIL'
})()
const overallAvailableEvidenceStatus = Object.values(rows).some(row => row.status === 'FAIL')
  ? 'FAIL'
  : Object.values(rows).some(row => row.status === 'BLOCKED')
    ? 'BLOCKED'
    : Object.values(rows).some(row => row.status === 'NOT RUN')
      ? 'PARTIAL'
      : 'PASS'

const summary = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  environment,
  profile: profile ?? 'LEGACY',
  profileStatus,
  overallAvailableEvidenceStatus,
  rows,
  durationModel,
  durationMs,
  durationBreakdown,
  evidence: {
    layout: namespaceDirs.length > 0 ? 'namespaced' : 'flat',
    collected: collection.entries.length,
    corrupted: collection.corrupted.length,
    attemptPolicy: allowPriorAttempts ? 'same-run-prior-attempts' : 'exact-attempt',
    allowedAttempts: [...allowedAttempts].sort((a, b) => a - b),
    observedAttempts: [...observedAttemptsSet].sort((a, b) => a - b),
  },
}
// 兼容旧字段：overall 语义 = 当前 Profile（或无 Profile 时全部证据）的通过状态。
summary.overall = profileStatus ?? overallAvailableEvidenceStatus

mkdirSync(reportDir, { recursive: true })
writeFileSync(join(reportDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)

const markdown = [
  '# PatMail CI 报告',
  '',
  `| 项目 | 值 |`,
  `| --- | --- |`,
  `| Commit | \`${summary.environment.commit.slice(0, 12)}\` |`,
  `| Branch | \`${summary.environment.branch}\` |`,
  `| Run | \`${summary.environment.runId}\`（attempt ${summary.environment.runAttempt}${allowPriorAttempts && evidenceContext.executionEnvironment === 'github-actions' ? `; 允许同 Run 历史 attempt 1..${summary.environment.runAttempt}` : ''}） |`,
  `| Node | ${summary.environment.node} |`,
  `| pnpm | ${summary.environment.pnpm} |`,
  `| Chromium | ${summary.environment.chromium} |`,
  `| 累计计算耗时 | ${(durationMs / 1000).toFixed(1)}s（aggregate-compute，非墙钟） |`,
  `| Profile | ${summary.profile}${profileStatus ? `（**${profileStatus}**）` : ''} |`,
  `| 全部证据状态 | **${overallAvailableEvidenceStatus}** |`,
  `| 总体 | **${summary.overall}** |`,
  '',
  '| 指标 | 状态 | 内容 |',
  '| --- | --- | --- |',
  ...Object.entries(rows).map(
    ([checkId, row]) => `| ${CHECK_LABELS[checkId] ?? checkId} | ${row.status} | ${row.detail.replace(/\|/g, '\\|')} |`,
  ),
  '',
  '> 状态口径：PASS=已执行且通过（含身份校验）；FAIL=已执行但失败或证据身份矛盾；NOT RUN=缺少本次执行报告；BLOCKED=工具被信号终止或前置条件缺失。',
  '> 证据身份：Commit / Run ID / Job 实例与当前门禁运行不一致的证据一律 FAIL；默认仅接受当前 attempt，启用 `--allow-prior-attempts` 时仅允许同一 Run ID 且同一 Commit 的历史 attempt（1..N）。',
  '',
].join('\n')
writeFileSync(join(reportDir, 'summary.md'), markdown)

if (process.env.GITHUB_STEP_SUMMARY && !coverageGate) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
}
console.log(markdown)

// ---- 覆盖率防退化门禁 ----
if (coverageGate) {
  const coverage = rows['vitest:coverage-gate']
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
  // 数据损坏 / 格式不明的证据文件一律显式阻断（fail-closed，不允许静默忽略）。
  if (collection.corrupted.length > 0) {
    for (const item of collection.corrupted) console.error(`✗ 证据损坏或格式不明：${item}`)
    process.exit(1)
  }
  // Profile 模式：门禁只由本 Profile 必需项裁决（Security Gate 不被无关 Unit 失败阻断），
  // 非必需项的 FAIL 仍完整呈现在报告里；LEGACY 模式（无 profile）：任何 FAIL/BLOCKED 阻断。
  const requiredSet = profile ? new Set(PROFILES[profile]) : null
  const failing = Object.entries(rows).filter(([name, row]) =>
    row.status === 'FAIL' || row.status === 'BLOCKED'
      ? !profile || requiredSet.has(name)
      : !profile && requireComplete && row.status === 'NOT RUN',
  )
  if (failing.length > 0) {
    for (const [name, row] of failing) console.error(`✗ ${name}：${row.status}（${row.detail}）`)
    process.exit(1)
  }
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
