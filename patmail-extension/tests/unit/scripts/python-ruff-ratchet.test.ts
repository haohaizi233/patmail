import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

  it('P1-03 技术债单调递减：修复诊断必须同轮收紧基线', () => {
    run('--update')
    // 修复 F401（import sys）且不引入新诊断 → 棘轮必须失败并要求 --update 收紧，
    // 否则已修复指纹留在基线里，同一条诊断日后复活会被静默放行。
    writeFileSync(pyFile, 'value = 1\n')
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/已修复但基线未收紧/)
    // 同轮收紧后放行。
    expect(run('--update').status).toBe(0)
    expect(run().status).toBe(0)
  })

  it('P1-03 无授权复活：收紧后旧诊断重新出现一律按新增阻断', () => {
    run('--update')
    writeFileSync(pyFile, 'value = 1\n')
    run('--update') // 收紧：F401 指纹离开基线
    writeFileSync(pyFile, 'import sys\nvalue = 1\n') // 复活同一条诊断
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/新增 Ruff 诊断/)
  })

  it('P1-03 跨目录同名混淆：path 身份让同名文件的诊断互不顶替', () => {
    run('--update')
    // 新增一个不同目录的同名文件，内容同 sample.py（同样的 F401）。
    // basename 身份会把它误判为基线内存量；path 身份必须阻断为新增。
    mkdirSync(join(workspace, 'sub'), { recursive: true })
    writeFileSync(join(workspace, 'sub', 'sample.py'), 'import sys\nvalue = 1\n')
    // 范围以 git ls-files 为准：新文件必须先入 index 才进入检查范围。
    const git = (...args: string[]) => spawnSync('git', args, { cwd: workspace, encoding: 'utf8' })
    git('add', 'sub/sample.py')
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/新增 Ruff 诊断/)
    expect(result.stderr).toMatch(/sub\/sample\.py/)
  })

  it('基线防篡改：手改指纹或破坏结构一律 exit 2 拒绝放行', () => {
    run('--update')
    const baselinePath = join(root, 'ci/python/ruff-baseline.json')
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
      schemaVersion: number
      count: number
      fingerprints: string[]
      meta: { integrity: string }
    }
    // 篡改一：塞入一条任意指纹（模拟手工豁免告警）。
    baseline.fingerprints.push('a'.repeat(64))
    baseline.meta.integrity = 'b'.repeat(64)
    writeFileSync(baselinePath, JSON.stringify(baseline))
    const tampered = run()
    expect(tampered.status).toBe(2)
    expect(tampered.stderr).toMatch(/基线完整性校验失败/)
    // 篡改二：降级 schemaVersion（绕过 v2 语义）。
    const downgrade = JSON.parse(readFileSync(baselinePath, 'utf8')) as { schemaVersion: number }
    downgrade.schemaVersion = 1
    writeFileSync(baselinePath, JSON.stringify(downgrade))
    const downgraded = run()
    expect(downgraded.status).toBe(2)
    expect(downgraded.stderr).toMatch(/schemaVersion/)
  })

  it('--update 只收紧：向基线新增指纹的企图被拒绝', () => {
    run('--update')
    writeFileSync(pyFile, 'import sys\nimport os\nvalue = 1\n') // 两条诊断 > 基线 1 条
    const result = run('--update')
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/拒绝扩大技术债/)
    // 原基线未被覆盖，门禁仍以旧基线失败（新增诊断）。
    expect(run().status).toBe(1)
  })
})
