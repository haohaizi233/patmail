import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  GH_ENV,
  contextFor,
  copyCiReportRuntime,
  writePassEvidence,
  writeE2EReport,
} from '../../helpers/evidence-fixture.mjs'

/**
 * CI Evidence Profile 门禁（真实 ci-report + 隔离证据 + GitHub Actions 语义模拟）。
 * 证据全部为版本化记录（identity/execution），并模拟 GITHUB_* 环境保证 ci-report
 * 进程与夹具写入的身份一致；authority 按 gate-profiles.json 的 job 实例执行。
 */
describe('CI Evidence Profile 门禁（真实 ci-report + 隔离证据）', () => {
  let workspace: string
  let root: string
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts/ci/ci-report.mjs'), ...args], {
      encoding: 'utf8',
      cwd: root,
      env: { ...process.env, ...GH_ENV, GITHUB_STEP_SUMMARY: '' },
    })
  const ctx = () => contextFor(root, { jobInstanceId: 'python-quality' })

  const junit = (tests: number) =>
    `<?xml version="1.0"?><testsuite name="s" tests="${tests}" failures="0" errors="0" skipped="0"></testsuite>`

  // 全命名空间布局（与 CI gate 的 merge-multiple:false 下载一致）：每个授权实例的证据
  // 位于以 artifact 名命名的独立目录，杜绝同名覆盖。
  const writeFASTEvidence = () => {
    const ns = (name: string) => `test-results/reports/report-${name}`
    mkdirSync(join(root, ns('unit'), 'junit'), { recursive: true })
    mkdirSync(join(root, ns('regression'), 'junit'), { recursive: true })
    const staticCtx = contextFor(root, { jobInstanceId: 'static' })
    for (const name of ['typecheck', 'lint', 'format'])
      writePassEvidence({ root, relPath: `${ns('static')}/steps/${name}.json`, checkId: name, context: staticCtx })
    const unitCtx = contextFor(root, { jobInstanceId: 'unit-integration' })
    for (const name of ['unit', 'integration']) {
      writePassEvidence({ root, relPath: `${ns('unit')}/steps/${name}.json`, checkId: name, context: unitCtx })
      writeFileSync(join(root, `${ns('unit')}/junit/${name}.xml`), junit(10))
    }
    const regCtx = contextFor(root, { jobInstanceId: 'regression' })
    writePassEvidence({ root, relPath: `${ns('regression')}/steps/regression.json`, checkId: 'regression', context: regCtx })
    writeFileSync(join(root, `${ns('regression')}/junit/regression.xml`), junit(10))
    // secrets/licenses 在两种工作流里都有授权实例：ci.yml security Job 与 security.yml 专用 Job。
    // 两个授权实例各持一份成功证据是合法的（重复判定只针对同一实例内多份）。
    const secCiCtx = contextFor(root, { jobInstanceId: 'security' })
    writePassEvidence({ root, relPath: `${ns('security')}/steps/secrets.json`, checkId: 'secrets', context: secCiCtx })
    writePassEvidence({ root, relPath: `${ns('security')}/steps/licenses.json`, checkId: 'licenses', context: secCiCtx })
    writeFileSync(join(root, `${ns('security')}/secret-scan.json`), JSON.stringify({ totals: { errors: 0, warnings: 0, allowlisted: 0 } }))
    writeFileSync(join(root, `${ns('security')}/license-report.json`), JSON.stringify({ results: [], problems: [] }))
    writePassEvidence({ root, relPath: `${ns('secret-scan')}/steps/secrets.json`, checkId: 'secrets', context: contextFor(root, { jobInstanceId: 'secret-scan' }) })
    writePassEvidence({ root, relPath: `${ns('dependency-audit')}/steps/licenses.json`, checkId: 'licenses', context: contextFor(root, { jobInstanceId: 'dependency-audit' }) })
    const buildCtx = contextFor(root, { jobInstanceId: 'build' })
    for (const name of ['build', 'manifest', 'dist'])
      writePassEvidence({ root, relPath: `${ns('build')}/steps/${name}.json`, checkId: name, context: buildCtx })
    writeFileSync(join(root, `${ns('build')}/dist-report.json`), JSON.stringify({ problems: [], fileCount: 10, combinedDigest: 'abc123' }))
    writeE2EReport({ root, relPath: `${ns('e2e-smoke')}/e2e-smoke.json`, group: 'smoke', context: contextFor(root, { jobInstanceId: 'e2e-smoke' }) })
    const pyCtx = contextFor(root, { jobInstanceId: 'python-quality' })
    for (const name of ['lint', 'format:check', 'typecheck', 'test']) {
      const scope = name === 'test' ? { discoveredTests: 34, executedTests: 34, failedTests: 0, skippedTests: 0 } : {}
      writePassEvidence({
        root,
        relPath: `${ns('python')}/steps/python-${name.replaceAll(':', '-')}.json`,
        checkId: `python:${name}`,
        context: pyCtx,
        scope,
      })
    }
    // python:security 由 Security Profile 的专用 Job 产生（authority 要求独立实例）。
    writePassEvidence({
      root,
      relPath: `${ns('python-security')}/steps/python-security.json`,
      checkId: 'python:security',
      context: contextFor(root, { jobInstanceId: 'python-security' }),
    })
    writeFileSync(join(root, `${ns('python-security')}/security-report.json`), JSON.stringify({ pass: true }))
  }

  beforeEach(() => {
    // 夹具进程与 ci-report 子进程必须持有同一 GitHub 身份：直接注入进程环境。
    Object.assign(process.env, GH_ENV)
    mkdirSync('test-results', { recursive: true })
    workspace = mkdtempSync(join(process.cwd(), 'test-results/evidence-'))
    root = join(workspace, 'patmail-extension')
    copyCiReportRuntime(process.cwd(), root)
    writeFASTEvidence()
  })

  afterEach(() => {
    const within = relative(join(process.cwd(), 'test-results'), workspace)
    if (!within || within.startsWith('..')) throw new Error('Unexpected fixture cleanup path')
    rmSync(workspace, { recursive: true, force: true })
  })

  it('FAST 必需项齐全时放行', () => {
    const result = run('--gate', '--profile=FAST')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/Profile FAST/)
  })

  it('保留与截图同在的平铺步骤证据', () => {
    const results = join(root, 'test-results')
    rmSync(join(results, 'reports'), { recursive: true })
    mkdirSync(join(results, 'reports'))
    writeFileSync(join(results, 'reports/panel.png'), '')
    writePassEvidence({
      root,
      relPath: 'test-results/ci/steps/typecheck.json',
      checkId: 'typecheck',
      context: contextFor(root, { jobInstanceId: 'static' }),
    })
    expect(run().status).toBe(0)
    const summary = JSON.parse(readFileSync(join(results, 'ci/summary.json'), 'utf8')) as {
      rows: Record<string, { status: string }>
    }
    expect(summary.rows.typecheck.status).toBe('PASS')
  })

  it('summary.json 含 profileStatus 与 overallAvailableEvidenceStatus（Phase 6.6）', () => {
    run('--gate', '--profile=FAST')
    const summary = JSON.parse(readFileSync(join(root, 'test-results/ci/summary.json'), 'utf8')) as {
      profile: string
      profileStatus: string
      overallAvailableEvidenceStatus: string
      overall: string
      durationBreakdown: { aggregateComputeMs: number; workflowWallClockMs: string }
    }
    expect(summary.profileStatus).toBe('PASS')
    expect(summary.overall).toBe('PASS')
    // 全部已见证据状态：FAST 运行未执行 Coverage/Windows 等项 → PARTIAL 是正确语义
    expect(summary.overallAvailableEvidenceStatus).toBe('PARTIAL')
    // 耗时审计：aggregate-compute 不再叠加 ci-check.totalMs（P1-09）
    expect(summary.durationBreakdown.aggregateComputeMs).toBeGreaterThan(0)
    expect(summary.durationBreakdown.workflowWallClockMs).toBe('unavailable')
  })

  it('Python 必需检查报告缺失时 FAST 门禁阻断（fail-closed）', () => {
    rmSync(join(root, 'test-results/reports/report-python/steps/python-typecheck.json'))
    const result = run('--gate', '--profile=FAST')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/python:typecheck/)
  })

  it('Python Tests 零测试证据不得放行（P1-06）', () => {
    // 覆盖 scope：把 executedTests 抹为 0
    const path = join(root, 'test-results/reports/report-python/steps/python-test.json')
    const record = JSON.parse(readFileSync(path, 'utf8')) as { scope: Record<string, number> }
    record.scope.executedTests = 0
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`)
    const result = run('--gate', '--profile=FAST')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/python:test/)
  })

  it('SECURITY profile 合法不要求 Unit/E2E，缺失也不阻断', () => {
    // 删除 FAST 独有证据（E2E/测试类），SECURITY 仍应只看 Security + Python Security
    rmSync(join(root, 'test-results/reports/report-e2e-smoke/e2e-smoke.json'))
    rmSync(join(root, 'test-results/reports/report-unit/junit'), { recursive: true, force: true })
    const result = run('--gate', '--profile=SECURITY')
    expect(result.status, result.stderr).toBe(0)
  })

  it('SECURITY profile 的证据来自授权 Job（python-security 实例）', () => {
    // 把 python:security 证据的 jobInstanceId 改成未授权实例 → 身份漂移阻断
    const path = join(root, 'test-results/reports/report-python-security/steps/python-security.json')
    const record = JSON.parse(readFileSync(path, 'utf8')) as { identity: { jobInstanceId: string } }
    record.identity.jobInstanceId = 'rogue-job'
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`)
    const result = run('--gate', '--profile=SECURITY')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/python:security/)
  })

  it('未知 profile 直接失败', () => {
    expect(run('--gate', '--profile=BOGUS').status).toBe(2)
  })

  it('报告 status 为 FAIL 时即使存在也阻断', () => {
    const ci = join(root, 'test-results/ci/steps')
    writePassEvidence({ root, relPath: 'test-results/reports/report-static/steps/typecheck.json', checkId: 'typecheck', context: contextFor(root, { jobInstanceId: 'static' }), exitCode: 1 })
    expect(ci).toBeTruthy()
    expect(run('--gate', '--profile=FAST').status).toBe(1)
  })

  it('PASS 与 exitCode=1 矛盾的证据被身份校验阻断（P0-01）', () => {
    // 伪造 status=pass 但 exitCode=1：ci-report 的证据校验必须拒绝
    const now = new Date().toISOString()
    const forged = {
      schemaVersion: 1,
      checkId: 'typecheck',
      jobInstanceId: 'static',
      status: 'pass',
      exitCode: 1,
      signal: null,
      durationMs: 100,
      startedAt: now,
      finishedAt: now,
      identity: { ...ctx(), jobInstanceId: 'static' },
      execution: { tool: 'forged', startedAt: now, finishedAt: now, durationMs: 100, exitCode: 1, signal: null, status: 'pass' },
      scope: {},
      artifacts: [],
    }
    writeFileSync(join(root, 'test-results/reports/report-static/steps/typecheck.json'), `${JSON.stringify(forged, null, 2)}\n`)
    const result = run('--gate', '--profile=FAST')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/虚假成功|exitCode/)
  })

  it('旧 Commit 的证据不得放行（E14）', () => {
    const path = join(root, 'test-results/reports/report-static/steps/typecheck.json')
    const record = JSON.parse(readFileSync(path, 'utf8')) as { identity: { commitSha: string } }
    record.identity.commitSha = 'b'.repeat(40)
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`)
    const result = run('--gate', '--profile=FAST')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/typecheck/)
  })

  it('同一检查出现两份成功证据（同名覆盖）不得放行（E09/P1-05）', () => {
    // 复制 typecheck 证据到第二个授权命名目录（模拟 merge-multiple 覆盖后的重复）
    const source = readFileSync(join(root, 'test-results/reports/report-static/steps/typecheck.json'), 'utf8')
    const dupDir = join(root, 'test-results/reports/report-static-clone/steps')
    mkdirSync(dupDir, { recursive: true })
    writeFileSync(join(dupDir, 'typecheck.json'), source)
    const result = run('--gate', '--profile=FAST')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/typecheck/)
  })

  it('损坏的证据 JSON 阻断门禁（E03）', () => {
    writeFileSync(join(root, 'test-results/reports/report-static/steps/typecheck.json'), '{ "schemaVersion": 1, broken')
    const result = run('--gate', '--profile=FAST')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/typecheck|损坏/)
  })

  it('不同 Run ID 的历史证据即使启用 --allow-prior-attempts 也必须阻断', () => {
    const path = join(root, 'test-results/reports/report-static/steps/typecheck.json')
    const record = JSON.parse(readFileSync(path, 'utf8')) as { identity: { runId: string; runAttempt: number } }
    record.identity.runId = '9999999999'
    record.identity.runAttempt = 1
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`)
    const result = spawnSync(
      process.execPath,
      [join(root, 'scripts/ci/ci-report.mjs'), '--gate', '--profile=FAST', '--allow-prior-attempts'],
      {
        encoding: 'utf8',
        cwd: root,
        env: { ...process.env, ...GH_ENV, GITHUB_RUN_ATTEMPT: '2', GITHUB_STEP_SUMMARY: '' },
      },
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/runId/)
  })
})
