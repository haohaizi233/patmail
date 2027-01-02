import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { projectRoot } from '../helpers/project'
import {
  GH_ENV,
  contextFor,
  copyCiReportRuntime,
  writePassEvidence,
  writeE2EReport,
} from '../helpers/evidence-fixture.mjs'

interface E2eReport {
  status: string
  suites: Array<{ name: string; status: string }>
}

function runCommandAsync(command: string, args: string[], cwd: string): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', status => resolve({ status, stderr }))
  })
}

it('partitions full into disjoint runner groups and preserves failures in shard reports', async () => {
  const root = mkdtempSync(join(tmpdir(), 'patmail-shards-'))
  try {
    mkdirSync(join(root, 'scripts/ci'), { recursive: true })
    mkdirSync(join(root, 'scripts/shared'))
    cpSync(join(projectRoot, 'scripts/shared/paths.mjs'), join(root, 'scripts/shared/paths.mjs'))
    // run-e2e 现在携带证据身份与步骤写入（P0-01），需要复制完整 scripts/ci/evidence 模块。
    cpSync(join(projectRoot, 'scripts/ci/evidence'), join(root, 'scripts/ci/evidence'), { recursive: true })
    mkdirSync(join(root, 'dist'))
    mkdirSync(join(root, 'tests/e2e'), { recursive: true })
    cpSync(join(projectRoot, 'scripts/ci/run-e2e.mjs'), join(root, 'scripts/ci/run-e2e.mjs'))
    writeFileSync(join(root, 'dist/manifest.json'), '{}')
    const files = [
      'extension', 'workspace', 'limit-query', 'download', 'native-browser-download', 'file-pages',
      'download-editor', 'prewarm-pagination', 'jihua-upload', 'billing', 'browser-download-store',
      'native-stream-lifetime', 'native-pipeline-fault', 'resume-protocol', 'docs', 'workflow-ocean',
      'knowledge-ocean-explorer', 'knowledge-ocean-impact', 'knowledge-ocean-composition', 'knowledge-ocean-handoff', 'knowledge-ocean-designs', 'knowledge-ocean-trials', 'knowledge-ocean-releases', 'knowledge-ocean-runtime-replay', 'workflow-scroll', 'workflow-center-v3', 'workflow-drag-realtime', 'workflow-nav-flicker',
      'workflow-custom-capabilities', 'law-remarks', 'qihu360-pdf-compat', 'workspace-template-v21',
      'dedupe-selection', 'diy-dedupe', 'document-export', 'hague-draft-ui', 'hague-diagnostics-ui',
      'limit-mail-fallback'
    ]
    for (const file of files) writeFileSync(join(root, `tests/e2e/${file}.e2e.mjs`), '')
    const run = async (group: string) => {
      const result = await runCommandAsync(process.execPath, ['scripts/ci/run-e2e.mjs', group], root)
      if (result.status === 2) throw new Error(result.stderr)
      return { result, report: JSON.parse(readFileSync(join(root, `test-results/ci/e2e-${group}.json`), 'utf8')) as E2eReport & { identity?: { commitSha?: string } } }
    }
    const [full, functional, functional1, functional2, functional3, lifetime] = await Promise.all([
      run('full'),
      run('full-functional'),
      run('full-functional-1'),
      run('full-functional-2'),
      run('full-functional-3'),
      run('full-lifetime'),
    ])
    expect(functional.result.status, functional.result.stderr).toBe(0)
    expect(functional1.result.status, functional1.result.stderr).toBe(0)
    expect(functional2.result.status, functional2.result.stderr).toBe(0)
    expect(functional3.result.status, functional3.result.stderr).toBe(0)
    expect(lifetime.result.status, lifetime.result.stderr).toBe(0)
    // 每份组报告携带证据身份（P0-01）
    expect(functional1.report.identity?.commitSha).toBeTruthy()
    expect(functional2.report.identity?.commitSha).toBeTruthy()
    expect(functional3.report.identity?.commitSha).toBeTruthy()
    const names = (report: E2eReport) => report.suites.map(suite => suite.name)
    const functionalCombined = [
      ...names(functional1.report),
      ...names(functional2.report),
      ...names(functional3.report),
    ]
    expect(functionalCombined.sort()).toEqual(names(functional.report).sort())
    expect(new Set(functionalCombined).size).toBe(functionalCombined.length)
    const combined = [...functionalCombined, ...names(lifetime.report)]
    expect(combined.sort()).toEqual(names(full.report).sort())
    expect(new Set(combined).size).toBe(combined.length)
    expect(names(lifetime.report)).toEqual(['native-stream-lifetime'])
    writeFileSync(join(root, 'tests/e2e/native-stream-lifetime.e2e.mjs'), 'process.exit(1)')
    const failed = await run('full-lifetime')
    expect(failed.result.status).toBe(1)
    expect(failed.report.status).toBe('fail')
    expect(failed.report.suites[0].status).toBe('fail')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('aggregates both shard reports and rejects failed or blocked shards', () => {
  Object.assign(process.env, GH_ENV)
  const root = mkdtempSync(join(tmpdir(), 'patmail-shard-report-'))
  try {
    copyCiReportRuntime(projectRoot, root)
    const lifetimeContext = contextFor(root, { jobInstanceId: 'e2e-full-lifetime' })
    const reports = join(root, 'test-results/ci')
    mkdirSync(reports, { recursive: true })
    for (const shard of [1, 2, 3]) {
      const group = `full-functional-${shard}`
      writeE2EReport({
        root,
        relPath: `test-results/ci/e2e-${group}.json`,
        group,
        context: contextFor(root, { jobInstanceId: `e2e-${group}` }),
      })
    }
    for (const status of ['pass', 'fail', 'blocked']) {
      writeE2EReport({
        root,
        relPath: 'test-results/ci/e2e-full-lifetime.json',
        group: 'full-lifetime',
        status,
        suites: status === 'blocked' ? [] : [{ name: 'native-stream-lifetime', status }],
        context: lifetimeContext,
      })
      const result = spawnSync(process.execPath, ['scripts/ci/ci-report.mjs', '--gate'], {
        cwd: root, encoding: 'utf8', env: { ...process.env, ...GH_ENV, GITHUB_STEP_SUMMARY: '' },
      })
      const summary = JSON.parse(readFileSync(join(reports, 'summary.json'), 'utf8')) as { rows: { e2e: { status: string; detail: string; suites: number } } }
      expect(result.status).toBe(status === 'pass' ? 0 : 1)
      expect(summary.rows.e2e.status).toBe(status === 'pass' ? 'PASS' : status === 'blocked' ? 'BLOCKED' : 'FAIL')
      expect(summary.rows.e2e.detail).toContain('full-functional-1+full-functional-2+full-functional-3+full-lifetime')
      expect(summary.rows.e2e.suites).toBe(status === 'blocked' ? 3 : 4)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('FULL Profile：vitest 分层报告 + 完整多语言命名空间证据 + 身份/授权校验', () => {
  Object.assign(process.env, GH_ENV)
  const root = mkdtempSync(join(tmpdir(), 'patmail-full-gate-'))
  const ns = (name: string) => `test-results/reports/report-${name}`
  try {
    copyCiReportRuntime(projectRoot, root)
    // ---- coverage Job：三分片合并报告 + vitest:full / vitest:coverage-gate 证据 ----
    const covCtx = contextFor(root, { jobInstanceId: 'coverage' })
    mkdirSync(join(root, ns('coverage'), 'coverage'), { recursive: true })
    mkdirSync(join(root, ns('coverage'), 'steps'), { recursive: true })
    writeFileSync(join(root, ns('coverage'), 'coverage', 'coverage-summary.json'), JSON.stringify({ total: { lines: { pct: 30, covered: 300, total: 1000 } } }))
    writeFileSync(join(root, ns('coverage'), 'vitest-full.json'), JSON.stringify({
      testResults: [
        { name: '/repo/tests/unit/a.test.ts', status: 'passed', assertionResults: [{ status: 'passed' }, { status: 'pending' }] },
        { name: '/repo/tests/integration/b.test.ts', status: 'passed', assertionResults: [{ status: 'passed' }] },
        { name: '/repo/tests/regression/c.test.ts', status: 'passed', assertionResults: [{ status: 'passed' }] },
      ],
    }))
    writePassEvidence({ root, relPath: `${ns('coverage')}/steps/vitest-full.json`, checkId: 'vitest:full', context: covCtx, scope: { shardIndexes: [1, 2, 3], shardTotal: 3, executedTests: 4 } })
    writePassEvidence({ root, relPath: `${ns('coverage')}/steps/vitest-coverage-gate.json`, checkId: 'vitest:coverage-gate', context: covCtx, scope: { gate: 'vitest-coverage' } })
    // ---- checks Job（matrix 实例）：静态与安全 ----
    const staticCtx = contextFor(root, { jobInstanceId: 'checks-static' })
    for (const name of ['typecheck', 'lint', 'format'])
      writePassEvidence({ root, relPath: `${ns('full-static')}/steps/${name}.json`, checkId: name, context: staticCtx })
    const secCtx = contextFor(root, { jobInstanceId: 'checks-security' })
    for (const name of ['secrets', 'licenses'])
      writePassEvidence({ root, relPath: `${ns('full-security')}/steps/${name}.json`, checkId: name, context: secCtx })
    writeFileSync(join(root, ns('full-security'), 'secret-scan.json'), JSON.stringify({ totals: { errors: 0, warnings: 0, allowlisted: 0 } }))
    writeFileSync(join(root, ns('full-security'), 'license-report.json'), JSON.stringify({ results: [], problems: [] }))
    // ---- build Job ----
    const buildCtx = contextFor(root, { jobInstanceId: 'build' })
    for (const name of ['build', 'manifest', 'dist'])
      writePassEvidence({ root, relPath: `${ns('full-build')}/steps/${name}.json`, checkId: name, context: buildCtx })
    writeFileSync(join(root, ns('full-build'), 'dist-report.json'), JSON.stringify({ fileCount: 1, problems: [], combinedDigest: 'abcd' }))
    // ---- E2E 五组（身份块 + 授权实例名）----
    for (const shard of [1, 2, 3]) {
      const group = `full-functional-${shard}`
      writeE2EReport({
        root,
        relPath: `${ns(`e2e-${group}`)}/e2e-${group}.json`,
        group,
        context: contextFor(root, { jobInstanceId: `e2e-${group}` }),
      })
    }
    writeE2EReport({ root, relPath: `${ns('e2e-full-lifetime')}/e2e-full-lifetime.json`, group: 'full-lifetime', context: contextFor(root, { jobInstanceId: 'e2e-full-lifetime' }) })
    writeE2EReport({ root, relPath: `${ns('e2e-legacy')}/e2e-legacy.json`, group: 'legacy', context: contextFor(root, { jobInstanceId: 'e2e-legacy' }) })
    // ---- Windows Smoke 与 Chrome 108 兼容证据（FULL 必需）----
    writePassEvidence({
      root,
      relPath: `${ns('e2e-windows-smoke')}/steps/e2e-windows-smoke.json`,
      checkId: 'e2e:windows-smoke',
      context: contextFor(root, { jobInstanceId: 'e2e-windows-smoke' }),
    })
    writePassEvidence({
      root,
      relPath: `${ns('e2e-chrome108')}/steps/e2e-chrome108.json`,
      checkId: 'e2e:chrome108',
      context: contextFor(root, { jobInstanceId: 'e2e-chrome108' }),
    })
    // ---- python-full：Python 全质量 ----
    const pyCtx = contextFor(root, { jobInstanceId: 'python-full' })
    for (const name of ['lint', 'format:check', 'typecheck', 'test', 'coverage', 'coverage:gate', 'security']) {
      const scope = name === 'test' ? { discoveredTests: 34, executedTests: 34, failedTests: 0, skippedTests: 0 } : {}
      writePassEvidence({ root, relPath: `${ns('python-full')}/steps/python-${name.replaceAll(':', '-')}.json`, checkId: `python:${name}`, context: pyCtx, scope })
    }
    // ---- python-windows：Windows 兼容独立证据 ----
    const winCtx = contextFor(root, { jobInstanceId: 'python-windows' })
    writePassEvidence({ root, relPath: `${ns('python-windows')}/steps/windows.json`, checkId: 'windows:tests', context: winCtx, scope: { launcherTests: 1, pathTests: 4 } })
    for (const name of ['lint', 'format:check', 'typecheck'])
      writePassEvidence({ root, relPath: `${ns('python-windows')}/steps/python-${name.replaceAll(':', '-')}.json`, checkId: `python:${name}`, context: winCtx })

    // ---- 缺失证据时 fail-closed：先跑一次（缺 Security 之外的项应当仍因其他缺失而阻断）----
    const runGate = () => spawnSync(process.execPath, ['scripts/ci/ci-report.mjs', '--gate', '--require-complete', '--profile=FULL'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, ...GH_ENV, GITHUB_STEP_SUMMARY: '' },
    })
    const first = runGate()
    // 全部证据已就位 → FULL Profile PASS（overallAvailableEvidenceStatus 允许 PARTIAL）
    expect(first.status, first.stderr).toBe(0)
    const summary = JSON.parse(readFileSync(join(root, 'test-results/ci/summary.json'), 'utf8')) as {
      overall: string
      profileStatus: string
      rows: Record<string, { status: string; tests?: number; skipped?: number }>
    }
    expect(summary.profileStatus).toBe('PASS')
    expect(summary.rows.unit).toMatchObject({ status: 'PASS', tests: 2, skipped: 1 })
    expect(summary.rows.integration).toMatchObject({ status: 'PASS', tests: 1 })
    expect(summary.rows.regression).toMatchObject({ status: 'PASS', tests: 1 })
    expect(summary.rows['vitest:full'].status).toBe('PASS')
    expect(summary.rows['e2e:windows-smoke'].status).toBe('PASS')
    expect(summary.rows['e2e:chrome108'].status).toBe('PASS')
    expect(summary.rows['windows:tests'].status).toBe('PASS')

    // ---- 身份/授权故障注入：vitest:full 记录来自未授权实例 → FULL 门禁阻断 ----
    const vitestFullPath = join(root, ns('coverage'), 'steps', 'vitest-full.json')
    const vitestRecord = JSON.parse(readFileSync(vitestFullPath, 'utf8')) as { identity: { jobInstanceId: string } }
    vitestRecord.identity.jobInstanceId = 'rogue-coverage'
    writeFileSync(vitestFullPath, `${JSON.stringify(vitestRecord, null, 2)}\n`)
    const tampered = runGate()
    expect(tampered.status).toBe(1)
    expect(tampered.stderr).toMatch(/Unit|vitest:full|授权/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('支持 rerun-failed-jobs（--allow-prior-attempts）：仅接受同 Run 同 Commit 的 1..N attempt', () => {
  Object.assign(process.env, GH_ENV)
  const root = mkdtempSync(join(tmpdir(), 'patmail-rerun-attempts-'))
  const ns = (name: string) => `test-results/reports/report-${name}`
  try {
    copyCiReportRuntime(projectRoot, root)
    const staticCtx = contextFor(root, { jobInstanceId: 'static' })
    for (const name of ['typecheck', 'lint', 'format']) {
      writePassEvidence({ root, relPath: `${ns('static')}/steps/${name}.json`, checkId: name, context: staticCtx })
    }
    const unitCtx = contextFor(root, { jobInstanceId: 'unit-integration' })
    unitCtx.runAttempt = 2
    mkdirSync(join(root, ns('unit'), 'junit'), { recursive: true })
    for (const name of ['unit', 'integration']) {
      writePassEvidence({ root, relPath: `${ns('unit')}/steps/${name}.json`, checkId: name, context: unitCtx })
      writeFileSync(join(root, `${ns('unit')}/junit/${name}.xml`), '<?xml version="1.0"?><testsuite name="s" tests="1" failures="0" errors="0" skipped="0"></testsuite>')
    }
    const regCtx = contextFor(root, { jobInstanceId: 'regression' })
    mkdirSync(join(root, ns('regression'), 'junit'), { recursive: true })
    writePassEvidence({ root, relPath: `${ns('regression')}/steps/regression.json`, checkId: 'regression', context: regCtx })
    writeFileSync(join(root, `${ns('regression')}/junit/regression.xml`), '<?xml version="1.0"?><testsuite name="s" tests="1" failures="0" errors="0" skipped="0"></testsuite>')
    const secCtx = contextFor(root, { jobInstanceId: 'security' })
    writePassEvidence({ root, relPath: `${ns('security')}/steps/secrets.json`, checkId: 'secrets', context: secCtx })
    writePassEvidence({ root, relPath: `${ns('security')}/steps/licenses.json`, checkId: 'licenses', context: secCtx })
    const buildCtx = contextFor(root, { jobInstanceId: 'build' })
    writePassEvidence({ root, relPath: `${ns('build')}/steps/dist.json`, checkId: 'dist', context: buildCtx })
    writeFileSync(join(root, `${ns('build')}/dist-report.json`), JSON.stringify({ fileCount: 1, problems: [] }))
    writeE2EReport({ root, relPath: `${ns('e2e-smoke')}/e2e-smoke.json`, group: 'smoke', context: contextFor(root, { jobInstanceId: 'e2e-smoke' }) })
    const pyCtx = contextFor(root, { jobInstanceId: 'python-quality' })
    for (const name of ['lint', 'format:check', 'typecheck', 'test']) {
      const scope = name === 'test' ? { discoveredTests: 1, executedTests: 1 } : {}
      writePassEvidence({ root, relPath: `${ns('python')}/steps/python-${name.replaceAll(':', '-')}.json`, checkId: `python:${name}`, context: pyCtx, scope })
    }

    const envAttempt2 = { ...process.env, ...GH_ENV, GITHUB_RUN_ATTEMPT: '2', GITHUB_STEP_SUMMARY: '' }
    // 默认严格模式：attempt 1 的旧证据被拒绝
    const strict = spawnSync(process.execPath, ['scripts/ci/ci-report.mjs', '--gate', '--profile=FAST'], {
      cwd: root,
      encoding: 'utf8',
      env: envAttempt2,
    })
    expect(strict.status).toBe(1)

    // 显式 --allow-prior-attempts：同 Run 同 Commit 的 attempt 1 + 2 放行
    const rerun = spawnSync(
      process.execPath,
      ['scripts/ci/ci-report.mjs', '--gate', '--profile=FAST', '--allow-prior-attempts'],
      { cwd: root, encoding: 'utf8', env: envAttempt2 },
    )
    expect(rerun.status, rerun.stderr).toBe(0)
    const summary = JSON.parse(readFileSync(join(root, 'test-results/ci/summary.json'), 'utf8')) as {
      evidence: { attemptPolicy: string; allowedAttempts: number[]; observedAttempts: number[] }
    }
    expect(summary.evidence.attemptPolicy).toBe('same-run-prior-attempts')
    expect(summary.evidence.allowedAttempts).toEqual([1, 2])
    expect(summary.evidence.observedAttempts).toEqual([1, 2])

    // 未来 attempt=3 即使开启 --allow-prior-attempts 也必须拒绝
    const futureCtx = contextFor(root, { jobInstanceId: 'static' })
    futureCtx.runAttempt = 3
    writePassEvidence({ root, relPath: `${ns('static')}/steps/typecheck.json`, checkId: 'typecheck', context: futureCtx })
    const future = spawnSync(
      process.execPath,
      ['scripts/ci/ci-report.mjs', '--gate', '--profile=FAST', '--allow-prior-attempts'],
      { cwd: root, encoding: 'utf8', env: envAttempt2 },
    )
    expect(future.status).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
