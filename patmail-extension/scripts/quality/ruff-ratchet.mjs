#!/usr/bin/env node
/**
 * Ruff 诊断棘轮门禁。
 *
 * 用法：
 *   node scripts/quality/ruff-ratchet.mjs             # 门禁：新增诊断失败
 *   node scripts/quality/ruff-ratchet.mjs --update    # 显式重写基线（需审查 diff）
 *
 * 依赖 python-quality-check.mjs 已安装的 Ruff；本脚本只负责解析 JSON、生成稳定指纹与比对。
 * Ruff 崩溃 / 配置缺失 / JSON 损坏 / 报告为空一律失败，绝不静默放行。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { CI_ROOT, REPO_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'
import {
  RATCHET_SCHEMA_VERSION,
  baselineIntegrity,
  compareFingerprints,
  describe,
  fingerprintSet,
  verifyBaselineIntegrity,
} from './python-ratchet.mjs'

const baselinePath = join(CI_ROOT, 'python', 'ruff-baseline.json')
const reportDir = join(TEST_RESULTS_ROOT, 'python')
const reportPath = join(reportDir, 'ruff-report.json')
const update = process.argv.includes('--update')
const python = process.env.PYTHON_BIN || 'python'

mkdirSync(reportDir, { recursive: true })

// 范围以 Git 跟踪的 Python 文件为准，避免本机临时目录干扰（确定性）。
const tracked = spawnSync('git', ['ls-files', '-z', '*.py'], { cwd: REPO_ROOT, encoding: 'utf8' })
if (tracked.status !== 0) {
  console.error('无法确定 Python 文件范围（git ls-files 失败）。')
  process.exit(2)
}
const files = tracked.stdout.split('\0').filter(Boolean)
if (files.length === 0) {
  console.error('Git 跟踪范围内没有 Python 文件。')
  process.exit(2)
}
const pyprojectPath = join(REPO_ROOT, 'pyproject.toml')
if (!existsSync(pyprojectPath)) {
  console.error('缺少 pyproject.toml：Ruff 唯一配置真值来源不存在。')
  process.exit(2)
}

// Ruff JSON 输出：退出码 0=无诊断，1=有诊断，其他=运行/配置错误。
const run = spawnSync(python, ['-m', 'ruff', 'check', '--output-format', 'json', ...files], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
})
if (run.status !== 0 && run.status !== 1) {
  console.error(run.stderr || run.stdout)
  console.error(`Ruff 未正常完成（退出码 ${run.status}，信号 ${run.signal ?? '无'}）。`)
  process.exit(2)
}
let raw
try {
  raw = JSON.parse(run.stdout)
} catch (error) {
  console.error(`Ruff JSON 报告解析失败：${error.message}`)
  process.exit(2)
}
if (!Array.isArray(raw)) {
  console.error('Ruff JSON 报告结构异常（应为数组）。')
  process.exit(2)
}

// 规范化诊断：sourceLine 从原始文件读取，避免行号进入指纹。
const lineCache = new Map()
const sourceLineOf = (absPath, row) => {
  const key = `${absPath}:${row}`
  if (lineCache.has(key)) return lineCache.get(key)
  let line = ''
  try {
    const content = readFileSync(absPath, 'utf8')
    line = content.split(/\r?\n/)[row - 1] ?? ''
  } catch {
    line = '(unreadable-source)'
  }
  lineCache.set(key, line)
  return line
}
const diagnostics = raw.map(item => {
  const absPath = item.filename
  const rel = relative(REPO_ROOT, absPath).split('\\').join('/')
  return {
    code: item.code ?? '(config)',
    message: item.message ?? '',
    basename: basename(rel),
    path: rel,
    row: item.location?.row ?? 0,
    column: item.location?.column ?? 0,
    sourceLine: sourceLineOf(absPath, item.location?.row ?? 0),
  }
})

const currentSet = fingerprintSet(diagnostics)
const current = {
  schemaVersion: RATCHET_SCHEMA_VERSION,
  meta: {
    note: 'Ruff 存量诊断基线（指纹 v2）：身份 = code+message+完整相对路径+源码行（不含行号，basename 不参与身份）。新增诊断阻断；已修复诊断必须同轮 --update 收紧（技术债单调递减）；复活已修复诊断会被再次阻断。基线受 verifyBaselineIntegrity 自洽校验保护。',
    generatedAt: new Date().toISOString(),
    integrity: baselineIntegrity(currentSet),
  },
  tool: 'ruff',
  count: diagnostics.length,
  fingerprints: [...currentSet].sort(),
  details: diagnostics.map(d => ({ ...d, description: describe(d) })),
}
writeFileSync(reportPath, `${JSON.stringify(current, null, 2)}\n`)

if (!existsSync(baselinePath) && !update) {
  console.error('缺少 Ruff 基线；不会自动接受当前诊断。请显式运行 ruff-ratchet --update。')
  process.exit(1)
}
if (update) {
  mkdirSync(join(CI_ROOT, 'python'), { recursive: true })
  // v2 基线 --update 永远只收紧；v1（basename 指纹）或更早语义的基线允许一次性迁移重写
  //（人工显式操作，变更在 PR diff 中审查），避免语义升级死锁。
  if (existsSync(baselinePath)) {
    try {
      const previous = JSON.parse(readFileSync(baselinePath, 'utf8'))
      if (previous.schemaVersion === RATCHET_SCHEMA_VERSION) {
        const previousSet = new Set(previous.fingerprints ?? [])
        const expanded = [...currentSet].filter(fp => !previousSet.has(fp))
        if (expanded.length > 0) {
          console.error(`--update 将向基线新增 ${expanded.length} 条诊断指纹（拒绝扩大技术债）。`)
          console.error(
            '如确需新增豁免，请在 PR 描述中逐条给出理由并直接编辑基线文件供审查；棘轮 --update 仅用于收紧。',
          )
          process.exit(1)
        }
      } else {
        console.log(`检测到旧语义基线（schemaVersion=${previous.schemaVersion}），执行一次性迁移重写（请审查 diff）。`)
      }
    } catch (error) {
      console.error(`旧基线解析失败，拒绝盲目覆盖：${error.message}`)
      process.exit(2)
    }
  }
  writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`)
  console.log(
    `Ruff 基线已写入 ${relative(REPO_ROOT, baselinePath)}（${diagnostics.length} 条存量诊断，schemaVersion ${RATCHET_SCHEMA_VERSION}）。`,
  )
  process.exit(0)
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
const integrityProblems = verifyBaselineIntegrity(baseline)
if (integrityProblems.length > 0) {
  for (const problem of integrityProblems) console.error(`✗ Ruff 基线完整性校验失败：${problem}`)
  console.error('基线不可信，不得作为放行依据；请用 --update 重新生成并走代码审查。')
  process.exit(2)
}
const result = compareFingerprints(currentSet, new Set(baseline.fingerprints))
console.log(`Ruff 棘轮：本次 ${diagnostics.length} 条诊断，基线 ${baseline.fingerprints.length} 条。`)
// 新增与未收紧可以同时发生（修一条旧、增一条新）：两类问题全部列出后统一失败。
if (!result.pass) {
  for (const fp of result.newDiagnostics) {
    const detail = diagnostics.find(d => fingerprintSet([d]).has(fp))
    console.error(`  ✗ 新增 Ruff 诊断：${detail ? describe(detail) : fp}`)
  }
  console.error('Ruff 棘轮失败：新增诊断不得进入仓库。')
  process.exit(1)
}
if (result.fixedDiagnostics.length) {
  // 技术债单调递减（P1-03）：修复必须同轮收紧基线，否则已修复指纹留在基线里，
  // 同一条诊断日后"复活"会被静默放行。这里强制同轮收紧，杜绝无授权复活窗口。
  for (const fp of result.fixedDiagnostics) {
    const detail = baseline.details?.find(item => fingerprintSet([item]).has(fp))
    console.error(`  ↓ 已修复未收紧：${detail ? describe(detail) : fp}`)
  }
  console.error(`Ruff 棘轮失败：${result.fixedDiagnostics.length} 条诊断已修复但基线未收紧。`)
  console.error('请运行 ruff-ratchet --update 收紧基线并随本次修改一并提交（技术债只能单调递减）。')
  process.exit(1)
}
console.log('Ruff 棘轮通过（基线自洽，技术债无新增）。')
