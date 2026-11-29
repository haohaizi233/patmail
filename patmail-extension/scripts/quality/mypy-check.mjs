#!/usr/bin/env node
/**
 * mypy 静态类型硬门禁（当前零错误，无需基线）。
 *
 * 用法：node scripts/quality/mypy-check.mjs
 * 依赖 pyproject.toml 的 [tool.mypy]（唯一配置真值来源）；检查范围由 Python 资产清单
 * （ci/python/asset-policy.json）动态裁决：checks.mypy=true 的文件全部进入检查，
 * 新增生产模块自动纳管，不存在固定列表逃逸（P0-02）。
 * mypy 崩溃 / 配置错误 / 任何 error 都失败；不解析失败时绝不静默放行。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'
import { assetScope } from './python-assets.mjs'

const python = process.env.PYTHON_BIN || 'python'
const reportDir = join(TEST_RESULTS_ROOT, 'python')
mkdirSync(reportDir, { recursive: true })

// 范围裁决 fail-closed：清单违规（未分类/冲突）直接终止，不静默缩小检查面。
const files = assetScope('mypy')
const run = spawnSync(python, ['-m', 'mypy', '--no-error-summary', ...files], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
})
const stdout = run.stdout ?? ''
const stderr = run.stderr ?? ''
const errors = (stdout + stderr).split(/\r?\n/).filter(line => /error:/.test(line))

const report = {
  generatedAt: new Date().toISOString(),
  tool: 'mypy',
  command: `python -m mypy --no-error-summary ${files.length} file(s)`,
  checkedFiles: files,
  exitCode: run.status,
  errorCount: errors.length,
  errors,
}
writeFileSync(join(reportDir, 'mypy-report.json'), `${JSON.stringify(report, null, 2)}\n`)

if (run.status !== 0 && run.status !== 1) {
  console.error(stderr || stdout)
  console.error(`mypy 未正常完成（退出码 ${run.status}，信号 ${run.signal ?? '无'}）。`)
  process.exit(2)
}
if (errors.length > 0) {
  for (const line of errors) console.error(line)
  console.error(`mypy 硬门禁失败：${errors.length} 个类型错误（生产代码必须零错误）。`)
  process.exit(1)
}
// mypy 退出码语义明确：0=无错误（增量缓存命中时可能不输出 "Success:" 文本）。
if (run.status !== 0) {
  console.error('mypy 退出码非 0，不能放行。')
  process.exit(2)
}
console.log(
  `mypy 硬门禁通过：0 类型错误（范围 ${files.length} 个文件，来自资产清单）${/Success:/.test(stdout) ? '' : '（缓存命中）'}`,
)
