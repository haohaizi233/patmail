import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

// 该用例使用真实 Ruff（禁止 mock 冒充）。Unit Job 不安装 Python 工具链时跳过；
// 真实端到端覆盖由 CI 的 Python Quality Job 承担（那里真实运行 ruff-ratchet）。
const ruffAvailable = spawnSync('python', ['-m', 'ruff', '--version'], { encoding: 'utf8' }).status === 0
const describeWithRuff = ruffAvailable ? describe : describe.skip

describeWithRuff('Ruff 棘轮 CLI（真实脚本 + 真实 Ruff + 隔离 git 仓库）', () => {
  let root: string
  let pyFile: string
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts/quality/ruff-ratchet.mjs'), ...args], { encoding: 'utf8' })

  let workspace: string // mkdtemp 根，用作清理边界
  beforeEach(() => {
    mkdirSync('test-results', { recursive: true })
    workspace = mkdtempSync(join(process.cwd(), 'test-results/ruff-ratchet-'))
    // paths.mjs 以三级父目录为 REPO_ROOT；构造 parent/patmail-extension/scripts/... 使 REPO_ROOT=parent。
    root = join(workspace, 'patmail-extension')
    const ext = root
    for (const dir of ['scripts/quality', 'scripts/shared', 'ci/python', 'test-results/python'])
      mkdirSync(join(ext, dir), { recursive: true })
    for (const file of ['quality/ruff-ratchet.mjs', 'quality/python-ratchet.mjs', 'shared/paths.mjs'])
      copyFileSync(join('scripts', file), join(ext, 'scripts', file))
    copyFileSync(join('..', 'pyproject.toml'), join(workspace, 'pyproject.toml'))
    pyFile = join(workspace, 'sample.py')
    writeFileSync(pyFile, 'import sys\nvalue = 1\n')
    const git = (...args: string[]) => spawnSync('git', args, { cwd: workspace, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 't@t')
    git('config', 'user.name', 't')
    git('add', 'sample.py')
    git('commit', '-qm', 'init')
  })

  afterEach(() => {
    const within = relative(join(process.cwd(), 'test-results'), workspace)
    if (!within || within.startsWith('..')) throw new Error('Unexpected fixture cleanup path')
    rmSync(workspace, { recursive: true, force: true })
  })

  it('缺少基线时拒绝放行，--update 显式建立后放行', () => {
    const before = run()
    expect(before.status).toBe(1)
    expect(before.stderr).toMatch(/缺少 Ruff 基线/)
    expect(run('--update').status).toBe(0)
    expect(run().status).toBe(0)
  })

  it('修复旧诊断并引入新诊断（总数可不变）仍被拦截', () => {
    run('--update')
    // 原 sample.py 有 F401（未使用的 sys）。修掉它，但引入一个新诊断（未使用的 os）。
    writeFileSync(pyFile, 'import os\nvalue = 1\n')
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/新增 Ruff 诊断/)
  })

  it('存量诊断放行', () => {
    run('--update')
    expect(run().status).toBe(0)
  })

  it('工具崩溃 fail-closed（PYTHON_BIN 指向不存在的解释器）', () => {
    const r = spawnSync(process.execPath, [join(root, 'scripts/quality/ruff-ratchet.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, PYTHON_BIN: join(root, 'no-such-python') },
    })
    expect(r.status).toBe(2)
  })
})
