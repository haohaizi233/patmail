import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { projectRoot } from '../helpers/project'

interface E2eReport {
  status: string
  suites: Array<{ name: string; status: string }>
}

it('partitions full into disjoint runner groups and preserves failures in shard reports', () => {
  const root = mkdtempSync(join(tmpdir(), 'patmail-shards-'))
  try {
    mkdirSync(join(root, 'scripts/ci'), { recursive: true })
    mkdirSync(join(root, 'scripts/shared'))
    cpSync(join(projectRoot, 'scripts/shared/paths.mjs'), join(root, 'scripts/shared/paths.mjs'))
    mkdirSync(join(root, 'dist'))
    mkdirSync(join(root, 'tests/e2e'), { recursive: true })
    cpSync(join(projectRoot, 'scripts/ci/run-e2e.mjs'), join(root, 'scripts/ci/run-e2e.mjs'))
    writeFileSync(join(root, 'dist/manifest.json'), '{}')
    const files = ['extension', 'workspace', 'limit-query', 'download', 'native-browser-download', 'file-pages', 'download-editor', 'prewarm-pagination', 'jihua-upload', 'billing', 'browser-download-store', 'native-stream-lifetime', 'native-pipeline-fault', 'resume-protocol', 'docs', 'workflow-ocean', 'workflow-scroll']
    for (const file of files) writeFileSync(join(root, `tests/e2e/${file}.e2e.mjs`), '')
    const run = (group: string) => {
      const result = spawnSync(process.execPath, ['scripts/ci/run-e2e.mjs', group], { cwd: root, encoding: 'utf8' })
      if (result.status === 2) throw new Error(result.stderr)
      return { result, report: JSON.parse(readFileSync(join(root, `test-results/ci/e2e-${group}.json`), 'utf8')) as E2eReport }
    }
    const full = run('full')
    const functional = run('full-functional')
    const lifetime = run('full-lifetime')
    expect(functional.result.status, functional.result.stderr).toBe(0)
    expect(lifetime.result.status, lifetime.result.stderr).toBe(0)
    const names = (report: E2eReport) => report.suites.map(suite => suite.name)
    const combined = [...names(functional.report), ...names(lifetime.report)]
    expect(combined.sort()).toEqual(names(full.report).sort())
    expect(new Set(combined).size).toBe(combined.length)
    expect(names(lifetime.report)).toEqual(['native-stream-lifetime'])
    writeFileSync(join(root, 'tests/e2e/native-stream-lifetime.e2e.mjs'), 'process.exit(1)')
    const failed = run('full-lifetime')
    expect(failed.result.status).toBe(1)
    expect(failed.report.status).toBe('fail')
    expect(failed.report.suites[0].status).toBe('fail')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('aggregates both shard reports and rejects failed or blocked shards', () => {
  const root = mkdtempSync(join(tmpdir(), 'patmail-shard-report-'))
  try {
    mkdirSync(join(root, 'scripts/ci'), { recursive: true })
    mkdirSync(join(root, 'scripts/shared'))
    cpSync(join(projectRoot, 'scripts/shared/paths.mjs'), join(root, 'scripts/shared/paths.mjs'))
    const reports = join(root, 'test-results/ci')
    mkdirSync(reports, { recursive: true })
    cpSync(join(projectRoot, 'scripts/ci/ci-report.mjs'), join(root, 'scripts/ci/ci-report.mjs'))
    writeFileSync(join(reports, 'e2e-full-functional.json'), JSON.stringify({ group: 'full-functional', status: 'pass', suites: [{ name: 'workspace', status: 'pass' }] }))
    for (const status of ['pass', 'fail', 'blocked']) {
      writeFileSync(join(reports, 'e2e-full-lifetime.json'), JSON.stringify({ group: 'full-lifetime', status, suites: status === 'blocked' ? [] : [{ name: 'native-stream-lifetime', status }] }))
      const result = spawnSync(process.execPath, ['scripts/ci/ci-report.mjs', '--gate'], { cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } })
      const summary = JSON.parse(readFileSync(join(reports, 'summary.json'), 'utf8')) as { rows: { E2E: { status: string; detail: string; suites: number } } }
      expect(result.status).toBe(status === 'pass' ? 0 : 1)
      expect(summary.rows.E2E.status).toBe(status === 'pass' ? 'PASS' : status === 'blocked' ? 'BLOCKED' : 'FAIL')
      expect(summary.rows.E2E.detail).toContain('full-functional+full-lifetime')
      expect(summary.rows.E2E.suites).toBe(status === 'blocked' ? 1 : 2)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('reports Vitest layers from the merged shards and requires complete Full Gate evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'patmail-full-gate-'))
  try {
    for (const file of ['scripts/ci/ci-report.mjs', 'scripts/shared/paths.mjs']) {
      mkdirSync(join(root, file, '..'), { recursive: true })
      cpSync(join(projectRoot, file), join(root, file))
    }
    const reports = join(root, 'test-results/ci')
    mkdirSync(reports, { recursive: true })
    writeFileSync(join(reports, 'vitest-full.json'), JSON.stringify({
      testResults: [
        { name: '/repo/tests/unit/a.test.ts', status: 'passed', assertionResults: [{ status: 'passed' }, { status: 'pending' }] },
        { name: '/repo/tests/integration/b.test.ts', status: 'passed', assertionResults: [{ status: 'passed' }] },
        { name: '/repo/tests/regression/c.test.ts', status: 'passed', assertionResults: [{ status: 'passed' }] }
      ]
    }))
    const runGate = () => spawnSync(process.execPath, ['scripts/ci/ci-report.mjs', '--gate', '--require-complete'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '' }
    })
    expect(runGate().status).toBe(1)
    const summary = JSON.parse(readFileSync(join(reports, 'summary.json'), 'utf8')) as {
      overall: string
      rows: Record<string, { status: string; tests?: number; skipped?: number }>
    }
    expect(summary.rows.Unit).toMatchObject({ status: 'PASS', tests: 2, skipped: 1 })
    expect(summary.rows.Integration).toMatchObject({ status: 'PASS', tests: 1 })
    expect(summary.rows.Regression).toMatchObject({ status: 'PASS', tests: 1 })
    expect(summary.rows.Build.status).toBe('NOT RUN')
    expect(summary.overall).toBe('PARTIAL')
    mkdirSync(join(reports, 'steps'))
    for (const step of ['typecheck', 'lint', 'format', 'build']) {
      writeFileSync(join(reports, `steps/${step}.json`), JSON.stringify({ status: 'pass', durationMs: 1, exitCode: 0 }))
    }
    for (const group of ['full-functional', 'full-lifetime', 'legacy']) {
      writeFileSync(join(reports, `e2e-${group}.json`), JSON.stringify({ group, suites: [{ status: 'pass' }] }))
    }
    writeFileSync(join(reports, 'secret-scan.json'), JSON.stringify({ totals: { errors: 0, warnings: 0, allowlisted: 0 } }))
    writeFileSync(join(reports, 'license-report.json'), JSON.stringify({ results: [], problems: [] }))
    writeFileSync(join(reports, 'dist-report.json'), JSON.stringify({ fileCount: 1, problems: [], combinedDigest: 'abcd' }))
    mkdirSync(join(root, 'test-results/coverage'))
    writeFileSync(join(root, 'test-results/coverage/coverage-summary.json'), JSON.stringify({ total: {} }))
    // 多语言证据完整性：Full Gate 现在还要求 Python 各检查报告（见 ci-evidence-contract.md）。
    const pySteps = join(root, 'test-results/python/steps')
    mkdirSync(pySteps, { recursive: true })
    for (const name of ['lint', 'format:check', 'typecheck', 'test', 'coverage', 'coverage:gate', 'security']) {
      writeFileSync(join(pySteps, `python-${name.replaceAll(':', '-')}.json`), JSON.stringify({ status: 'pass', durationMs: 1, exitCode: 0 }))
    }
    const complete = runGate()
    expect(complete.status, complete.stderr).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
