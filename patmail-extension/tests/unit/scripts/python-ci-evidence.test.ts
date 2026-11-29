import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

describe('CI Evidence Profile 门禁（真实 ci-report + 隔离证据）', () => {
  let workspace: string
  let root: string
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts/ci/ci-report.mjs'), ...args], { encoding: 'utf8', cwd: root })

  const step = (name: string, status: string) => ({ name, status, command: `cmd ${name}`, exitCode: 0, durationMs: 100 })
  const junit = (tests: number) =>
    `<?xml version="1.0"?><testsuite name="s" tests="${tests}" failures="0" errors="0" skipped="0"></testsuite>`

  const writeFASTEvidence = () => {
    const ci = join(root, 'test-results/ci')
    const pySteps = join(root, 'test-results/python/steps')
    for (const name of ['typecheck', 'lint', 'format']) writeFileSync(join(ci, 'steps', `${name}.json`), JSON.stringify(step(name, 'pass')))
    for (const name of ['unit', 'integration', 'regression']) writeFileSync(join(root, 'test-results/junit', `${name}.xml`), junit(10))
    writeFileSync(join(ci, 'secret-scan.json'), JSON.stringify({ totals: { errors: 0, warnings: 0, allowlisted: 0 } }))
    writeFileSync(join(ci, 'license-report.json'), JSON.stringify({ results: [], problems: [] }))
    writeFileSync(join(ci, 'dist-report.json'), JSON.stringify({ problems: [], fileCount: 10, combinedDigest: 'abc123' }))
    for (const name of ['lint', 'format:check', 'typecheck', 'test', 'security'])
      writeFileSync(join(pySteps, `python-${name.replaceAll(':', '-')}.json`), JSON.stringify(step(name, 'pass')))
    // Python Security 仅供 SECURITY profile；FAST 不要求。
    writeFileSync(join(root, 'test-results/python/security-report.json'), JSON.stringify({ pass: true }))
  }

  beforeEach(() => {
    mkdirSync('test-results', { recursive: true })
    workspace = mkdtempSync(join(process.cwd(), 'test-results/evidence-'))
    root = join(workspace, 'patmail-extension')
    for (const dir of ['scripts/ci', 'scripts/shared', 'test-results/ci/steps', 'test-results/junit', 'test-results/python/steps'])
      mkdirSync(join(root, dir), { recursive: true })
    for (const file of ['ci/ci-report.mjs', 'shared/paths.mjs'])
      copyFileSync(join('scripts', file), join(root, 'scripts', file))
    writeFASTEvidence()
  })

  afterEach(() => {
    const within = relative(join(process.cwd(), 'test-results'), workspace)
    if (!within || within.startsWith('..')) throw new Error('Unexpected fixture cleanup path')
    rmSync(workspace, { recursive: true, force: true })
  })

  it('FAST 必需项齐全时放行', () => {
    const result = run('--gate', '--profile=FAST')
    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/Profile FAST/)
  })

  it('Python 必需检查报告缺失时 FAST 门禁阻断（fail-closed）', () => {
    rmSync(join(root, 'test-results/python/steps/python-typecheck.json'))
    const result = run('--gate', '--profile=FAST')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/Python Typecheck/)
  })

  it('SECURITY profile 合法不要求 Unit/E2E，缺失也不阻断', () => {
    const result = run('--gate', '--profile=SECURITY')
    // SECURITY 需要 Security + Python Security；FAST 证据里有 secret/license 报告与 Python Security 报告。
    expect(result.status).toBe(0)
  })

  it('未知 profile 直接失败', () => {
    expect(run('--gate', '--profile=BOGUS').status).toBe(2)
  })

  it('报告 status 为 FAIL 时即使存在也阻断', () => {
    const ci = join(root, 'test-results/ci/steps')
    writeFileSync(join(ci, 'typecheck.json'), JSON.stringify(step('typecheck', 'fail')))
    expect(run('--gate', '--profile=FAST').status).toBe(1)
  })
})
