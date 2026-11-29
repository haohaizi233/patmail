import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

describe('Python coverage gate CLI（真实脚本 + 隔离目录）', () => {
  let root: string
  let workspace: string
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts/quality/coverage-gate.mjs'), ...args], { encoding: 'utf8' })

  beforeEach(() => {
    mkdirSync('test-results', { recursive: true })
    workspace = mkdtempSync(join(process.cwd(), 'test-results/cov-gate-'))
    root = join(workspace, 'patmail-extension')
    for (const dir of ['scripts/quality', 'scripts/shared', 'ci/python', 'test-results/python'])
      mkdirSync(join(root, dir), { recursive: true })
    for (const file of ['quality/coverage-gate.mjs', 'shared/paths.mjs'])
      copyFileSync(join('scripts', file), join(root, 'scripts', file))
    writeFileSync(
      join(root, 'test-results/python/coverage-summary.json'),
      JSON.stringify({
        total: {
          lines: { pct: 80, covered: 80, total: 100 },
          branches: { pct: 70, covered: 70, total: 100 },
        },
      }),
    )
  })

  afterEach(() => {
    const within = relative(join(process.cwd(), 'test-results'), workspace)
    if (!within || within.startsWith('..')) throw new Error('Unexpected fixture cleanup path')
    rmSync(workspace, { recursive: true, force: true })
  })

  it('没有基线时拒绝放行，且不会自动重建', () => {
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/缺少覆盖率基线/)
  })

  it('--update 显式建立基线后放行', () => {
    expect(run('--update').status).toBe(0)
    expect(run().status).toBe(0)
  })

  it('覆盖率下降被拦截', () => {
    run('--update')
    writeFileSync(
      join(root, 'test-results/python/coverage-summary.json'),
      JSON.stringify({
        total: {
          lines: { pct: 80, covered: 80, total: 100 },
          branches: { pct: 60, covered: 60, total: 100 },
        },
      }),
    )
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/覆盖率退化/)
  })

  it('行覆盖率与分支覆盖率达标时仍拦截综合覆盖率下降', () => {
    writeFileSync(join(root, 'ci/python/coverage-baseline.json'), JSON.stringify({
      lines: 80, branches: 70, combined: 76,
    }))
    writeFileSync(join(root, 'test-results/python/coverage-summary.json'), JSON.stringify({
      total: {
        lines: { pct: 80, covered: 80, total: 100 },
        branches: { pct: 70, covered: 70, total: 100 },
        combined: { pct: 75 },
      },
    }))
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('combined 76% → 75%')
  })

  it('分母为 0 时拒绝放行（防止生产模块从分母消失）', () => {
    run('--update')
    writeFileSync(
      join(root, 'test-results/python/coverage-summary.json'),
      JSON.stringify({
        total: {
          lines: { pct: 100, covered: 0, total: 0 },
          branches: { pct: 100, covered: 0, total: 0 },
        },
      }),
    )
    expect(run().status).toBe(1)
  })

  it('报告缺失时拒绝放行', () => {
    run('--update')
    rmSync(join(root, 'test-results/python/coverage-summary.json'))
    expect(run().status).toBe(1)
  })

  it('报告损坏时拒绝放行', () => {
    run('--update')
    writeFileSync(join(root, 'test-results/python/coverage-summary.json'), '{ broken json')
    expect(run().status).toBe(2)
  })
})
