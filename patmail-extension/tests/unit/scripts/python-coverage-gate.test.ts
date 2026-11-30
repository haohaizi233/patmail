import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

type ModuleMetrics = { covered: number; statements: number; branchesCovered: number; branches: number }

// 覆盖率门禁 CLI 故障注入（P1-07，coverage-gate v3 平台分段）：全局+逐模块防退化、
// pct 与计数一致性、分母防缩、新模块强制收录、基线 integrity 防篡改、--update 只收紧、
// 缺当前平台段 fail-closed、--platform 离线写段且保留其他平台段。
// coverage-gate.mjs 以 paths.mjs 常量定位报告与基线；夹具构造同构目录隔离运行。
describe('Python coverage gate v3（真实脚本 + 隔离目录）', () => {
  let root: string
  let workspace: string
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts/quality/coverage-gate.mjs'), ...args], { encoding: 'utf8' })

  const MODULE: ModuleMetrics = { covered: 824, statements: 932, branchesCovered: 295, branches: 372 }

  // coverage-summary.json 是 python-quality-check 派生的门禁口径：total 为结构化块，
  // files 保留 coverage.py JSON 的原始 per-file summary。
  const summaryFor = (mod: ModuleMetrics) => ({
    generatedAt: '2026-11-30T00:00:00.000Z',
    tool: 'coverage.py',
    total: {
      lines: {
        pct: Number(((mod.covered / mod.statements) * 100).toFixed(2)),
        covered: mod.covered,
        total: mod.statements,
      },
      branches: {
        pct: Number(((mod.branchesCovered / mod.branches) * 100).toFixed(2)),
        covered: mod.branchesCovered,
        total: mod.branches,
      },
      combined: {
        pct: Number((((mod.covered + mod.branchesCovered) / (mod.statements + mod.branches)) * 100).toFixed(2)),
      },
    },
    files: {
      'patmail-extension/scripts/download/bridge/stream-download-bridge.py': {
        summary: {
          covered_lines: mod.covered,
          num_statements: mod.statements,
          percent_statements_covered: (mod.covered / mod.statements) * 100,
          percent_covered: ((mod.covered + mod.branchesCovered) / (mod.statements + mod.branches)) * 100,
          num_branches: mod.branches,
          covered_branches: mod.branchesCovered,
          percent_branches_covered: (mod.branchesCovered / mod.branches) * 100,
        },
      },
    },
  })

  const writeSummary = (mod: ModuleMetrics, extraFiles: Record<string, unknown> = {}) => {
    const summary = summaryFor(mod) as { files: Record<string, unknown> }
    summary.files = { ...summary.files, ...extraFiles }
    writeFileSync(join(root, 'test-results/python/coverage-summary.json'), JSON.stringify(summary))
  }

  beforeEach(() => {
    mkdirSync('test-results', { recursive: true })
    workspace = mkdtempSync(join(process.cwd(), 'test-results/cov-gate-'))
    root = join(workspace, 'patmail-extension')
    for (const dir of ['scripts/quality', 'scripts/shared', 'ci/python', 'test-results/python'])
      mkdirSync(join(root, dir), { recursive: true })
    for (const file of ['quality/coverage-gate.mjs', 'shared/paths.mjs'])
      copyFileSync(join('scripts', file), join(root, 'scripts', file))
    writeSummary(MODULE)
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

  it('--update 显式建立基线后放行（v3 平台分段结构含逐模块数据）', () => {
    expect(run('--update').status).toBe(0)
    const result = run()
    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/逐模块 1 个全部达标/)
    const baseline = JSON.parse(readFileSync(join(root, 'ci/python/coverage-baseline.json'), 'utf8')) as {
      schemaVersion: number
      platforms: Record<
        string,
        { total: { lines: { pct: number } }; modules: Record<string, { lines: { pct: number } }> }
      >
      meta: { integrity: string }
    }
    expect(baseline.schemaVersion).toBe(3)
    const host = process.platform
    expect(Object.keys(baseline.platforms)).toEqual([host])
    expect(Object.keys(baseline.platforms[host].modules)).toContain(
      'patmail-extension/scripts/download/bridge/stream-download-bridge.py',
    )
    expect(baseline.meta.integrity).toBeTruthy()
  })

  it('pct 与 covered/total 计数不一致 fail-closed（防伪造）', () => {
    run('--update')
    const summary = JSON.parse(readFileSync(join(root, 'test-results/python/coverage-summary.json'), 'utf8')) as {
      total: { lines: { pct: number } }
    }
    summary.total.lines.pct = 95
    writeFileSync(join(root, 'test-results/python/coverage-summary.json'), JSON.stringify(summary))
    const result = run()
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/计数一致性失败/)
  })

  it('全局 pct 下降被拦截', () => {
    run('--update')
    writeSummary({ covered: 700, statements: 932, branchesCovered: 250, branches: 372 })
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/覆盖率退化/)
  })

  it('分母缩水（覆盖范围缩水）即使 pct 不变也失败', () => {
    run('--update')
    writeSummary({ covered: 707, statements: 800, branchesCovered: 253, branches: 319 })
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/分母.*缩水|覆盖范围缩水/)
  })

  it('逐模块 pct 退化失败；模块消失失败；新模块未收录失败', () => {
    run('--update')
    // 1) 模块行 pct 退化。
    writeSummary({ covered: 760, statements: 932, branchesCovered: 295, branches: 372 })
    const degraded = run()
    expect(degraded.status).toBe(1)
    expect(degraded.stderr).toMatch(
      /module patmail-extension\/scripts\/download\/bridge\/stream-download-bridge\.py\.lines/,
    )
    // 2) 模块从数据中消失（files 为空 → 结构损坏先拦）。
    const summary = JSON.parse(readFileSync(join(root, 'test-results/python/coverage-summary.json'), 'utf8')) as {
      files: Record<string, unknown>
    }
    summary.files = {}
    writeFileSync(join(root, 'test-results/python/coverage-summary.json'), JSON.stringify(summary))
    expect(run().status).toBe(2)
    // 3) 恢复正常并新增一个未收录模块。
    writeSummary(MODULE, {
      'patmail-extension/scripts/download/bridge/new-module.py': Object.values(summaryFor(MODULE).files)[0],
    })
    const added = run()
    expect(added.status).toBe(1)
    expect(added.stderr).toMatch(/新模块.*未收录/)
    // --update 收录新模块后放行（pct 未变，仅扩面）。
    expect(run('--update').status).toBe(0)
    expect(run().status).toBe(0)
  })

  it('--update 拒绝用更低的覆盖率重建现有基线', () => {
    run('--update')
    writeSummary({ ...MODULE, covered: 823 })
    const result = run('--update')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/拒绝放宽/)
    const baseline = JSON.parse(readFileSync(join(root, 'ci/python/coverage-baseline.json'), 'utf8')) as {
      platforms: Record<string, { total: { lines: { pct: number } } }>
    }
    expect(baseline.platforms[process.platform].total.lines.pct).toBe(summaryFor(MODULE).total.lines.pct)
    writeSummary({ ...MODULE, covered: 840 })
    expect(run('--update').status).toBe(0)
  })

  it('重算整个报告和每个模块的综合覆盖率', () => {
    run('--update')
    const path = join(root, 'test-results/python/coverage-summary.json')
    const summary = summaryFor(MODULE)
    summary.total.combined.pct = 99
    Object.values(summary.files)[0].summary.percent_covered = 99
    writeFileSync(path, JSON.stringify(summary))
    const result = run()
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('total.combined')
    expect(result.stderr).toContain('stream-download-bridge.py.combined')
  })

  it('基线被手工篡改（integrity 不匹配）exit 2 拒绝放行', () => {
    run('--update')
    const baselinePath = join(root, 'ci/python/coverage-baseline.json')
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
      platforms: Record<string, { total: { lines: { pct: number } } }>
    }
    baseline.platforms[process.platform].total.lines.pct = 99
    writeFileSync(baselinePath, JSON.stringify(baseline))
    const result = run()
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/integrity 摘要不匹配/)
    expect(run('--update').status).toBe(2)
  })

  it('分母为 0 时拒绝放行（防止生产模块从分母消失）', () => {
    run('--update')
    writeFileSync(
      join(root, 'test-results/python/coverage-summary.json'),
      JSON.stringify({
        total: {
          lines: { pct: 0, covered: 0, total: 0 },
          branches: { pct: 0, covered: 0, total: 0 },
        },
        files: {},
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

  it('基线缺当前平台段时 fail-closed（不接受跨平台比较）', () => {
    run('--update') // 只建宿主平台段
    // 用一个确定与宿主不同的平台探测缺段拦截（CI 宿主只有 linux/win32，互为对方）。
    const otherPlatform = process.platform === 'win32' ? 'linux' : 'win32'
    const result = run(`--platform=${otherPlatform}`)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/缺少平台/)
    expect(result.stderr).toMatch(/不接受跨段比较/)
  })

  it('--platform 离线写段且 --update 保留其他平台段（各段独立棘轮）', () => {
    // 平台选择与宿主解耦：离线写「非宿主」段（win32 宿主→linux，linux 宿主→win32），
    // 再建宿主段，两段必须共存（在任一宿主平台上语义对称）。
    const host = process.platform
    const other = host === 'win32' ? 'linux' : 'win32'
    // 1) 离线写 other 段（模拟从 CI artifact 生成）。
    expect(run('--update', `--platform=${other}`).status).toBe(0)
    // 2) 宿主平台段随后建立，other 段必须原样保留。
    expect(run('--update').status).toBe(0)
    const baseline = JSON.parse(readFileSync(join(root, 'ci/python/coverage-baseline.json'), 'utf8')) as {
      platforms: Record<string, { total: { lines: { pct: number } } }>
      meta: { integrity: string }
    }
    expect(Object.keys(baseline.platforms).sort()).toEqual([host, other].sort())
    // 3) 各段独立：宿主段 pct 下降被拒，other 段不受影响。
    writeSummary({ ...MODULE, covered: 820 })
    expect(run('--update').status).toBe(1)
    const after = JSON.parse(readFileSync(join(root, 'ci/python/coverage-baseline.json'), 'utf8')) as {
      platforms: Record<string, { total: { lines: { pct: number } } }>
    }
    expect(after.platforms[other].total.lines.pct).toBe(baseline.platforms[other].total.lines.pct)
    // 4) 两段共存时宿主门禁仍按宿主段判定。
    writeSummary(MODULE)
    expect(run().status).toBe(0)
  })
})
