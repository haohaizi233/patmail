#!/usr/bin/env node
/**
 * Python 质量统一入口（本地与 CI 共用同一实现）。
 *
 * 子命令：
 *   assets          Python 资产纳管门禁（未分类/冲突/依赖违约 fail-closed，P0-02）
 *   lint            Ruff 棘轮门禁（新增诊断失败）
 *   format:check    Ruff 格式检查（Git 跟踪的 Python 文件）
 *   typecheck       mypy 硬门禁（范围由资产清单动态派生，生产代码零错误）
 *   test            unittest 桥接测试 + 结构化报告
 *   coverage        coverage.py 分支覆盖率 + JSON/XML/summary 报告（--source 由资产清单派生）
 *   coverage:gate   覆盖率防退化门禁
 *   security        pip-audit + bandit（见 python-security.mjs，范围由资产清单派生）
 *   windows         Windows 原生兼容（启动器 + 路径专项，独立结构化报告）
 *   check           顺序执行上述全部（失败不中断，最后统一退出码）
 *
 * 全部工具从仓库根调用（pyproject.toml 是唯一配置真值来源）；
 * 范围以 git ls-files '*.py' 为准，确定性且不受本机临时目录干扰。
 * 工具未安装 / 配置缺失 / 报告损坏一律明确失败，绝不静默跳过。
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, delimiter, sep } from 'node:path'
import { EXTENSION_ROOT, REPO_ROOT, SCRIPTS_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'
import { buildEvidenceContext } from '../ci/evidence/context.mjs'
import { writeEvidenceRecord } from '../ci/evidence/writer.mjs'
import { assetScope, deriveCoverageSources, resolveInventory } from './python-assets.mjs'

const python = process.env.PYTHON_BIN || 'python'
const reportDir = join(TEST_RESULTS_ROOT, 'python')
mkdirSync(reportDir, { recursive: true })
const stepsDir = join(reportDir, 'steps')
mkdirSync(stepsDir, { recursive: true })

const trackedPy = () => {
  const r = spawnSync('git', ['ls-files', '-z', '*.py'], { cwd: REPO_ROOT, encoding: 'utf8' })
  if (r.status !== 0) throw new Error('git ls-files 失败')
  const files = r.stdout.split('\0').filter(Boolean)
  if (!files.length) throw new Error('Git 跟踪范围内没有 Python 文件')
  return files
}

function run(cmd, args, { cwd = REPO_ROOT, env = {} } = {}) {
  return new Promise(resolve => {
    // 统一 UTF-8：Windows runner 默认 cp1252 会让桥接单测的中文 print 抛 UnicodeEncodeError。
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...env },
    })
    let out = '',
      err = ''
    child.stdout?.on('data', c => {
      out += c
      process.stdout.write(c)
    })
    child.stderr?.on('data', c => {
      err += c
      process.stderr.write(c)
    })
    child.on('error', e => resolve({ exitCode: 127, signal: null, stdout: out, stderr: err, spawnError: e.message }))
    child.on('close', (exitCode, signal) => resolve({ exitCode: exitCode ?? 1, signal, stdout: out, stderr: err }))
  })
}

const script = name => join(SCRIPTS_ROOT, 'quality', name)

const COMMANDS = {
  async assets() {
    // Python 资产纳管门禁（P0-02）：未分类/分类冲突/依赖违约 fail-closed。
    const r = await run(process.execPath, [script('python-assets.mjs'), '--check'])
    if (r.exitCode === 0) {
      const inventory = resolveInventory()
      stepScope.set('assets', {
        totalFiles: inventory.files.length,
        counts: inventory.counts,
        scopeDigest: inventory.scopeDigest,
      })
    }
    return r.exitCode
  },
  async lint() {
    const r = await run(process.execPath, [script('ruff-ratchet.mjs')])
    return r.exitCode
  },
  async 'format:check'() {
    const files = trackedPy()
    const r = await run(python, ['-m', 'ruff', 'format', '--check', ...files])
    return r.exitCode
  },
  async typecheck() {
    const r = await run(process.execPath, [script('mypy-check.mjs')])
    if (r.exitCode === 0) {
      const files = assetScope('mypy')
      stepScope.set('typecheck', { checkedFiles: files, fileCount: files.length })
    }
    return r.exitCode
  },
  async test() {
    // 结构化 Runner（P1-06）：发现/执行数量、失败/错误/跳过/unexpected success 全部结构化落盘；
    // 零测试、全跳过、测试范围意外缩减（低于 test-baseline 下限）一律失败。
    const runnerPath = join(SCRIPTS_ROOT, 'quality', 'python-test-runner.py')
    const structuredReportPath = join(reportDir, 'unittest-structured.json')
    const r = await run(
      python,
      [
        runnerPath,
        '--start-dir',
        'tests',
        '--pattern',
        '*bridge_test.py',
        '--report',
        structuredReportPath,
        '--baseline',
        'ci/python/test-baseline.json',
      ],
      { cwd: EXTENSION_ROOT },
    )
    // 回填本步骤的证据 scope（供 ci-report 校验「测试类检查必须证明实际执行」）。
    let structured = null
    try {
      structured = JSON.parse(readFileSync(structuredReportPath, 'utf8'))
    } catch {
      // 报告缺失/损坏在下方显式失败，不静默。
    }
    if (!structured || typeof structured.executedTests !== 'number') {
      console.error('结构化测试报告缺失或损坏，不能放行。')
      return 1
    }
    stepScope.set('test', {
      discoveredTests: structured.discoveredTests ?? 0,
      executedTests: structured.executedTests ?? 0,
      failedTests: structured.failedTests ?? 0,
      errors: structured.errors ?? 0,
      skippedTests: structured.skippedTests ?? 0,
      unexpectedSuccesses: structured.unexpectedSuccesses ?? 0,
      reportPath: 'test-results/python/unittest-structured.json',
    })
    return r.exitCode
  },
  async coverage() {
    // 覆盖率范围由资产清单动态派生（P0-02/P1-07）：checks.coverage=true 的文件
    // 所在目录集合作为 source，新生产模块自动进入分母，固定列表无法逃逸。
    // coverage.py 的 source 只支持目录/包：仓库根单文件无法精确纳管，出现即 fail-closed，
    // 不允许静默把整个仓库根当 source（分母会吞下全部根级脚本）。
    const covFiles = assetScope('coverage')
    const { sourceDirs, rootLevel } = deriveCoverageSources(covFiles)
    if (rootLevel.length > 0) {
      console.error(
        `coverage 范围含仓库根单文件，coverage.py source 无法精确纳管（需改用子目录或子进程采集口径）：${rootLevel.join(', ')}`,
      )
      return 1
    }
    // 子进程覆盖率采集（P1-07）：launcher 子进程（start.py → python bridge.py）经由
    // sitecustomize + COVERAGE_PROCESS_START 自动启动测量，全部数据以 parallel 模式落盘，
    // 测试结束后 coverage combine 合并主进程与全部子进程数据——桥接 main 入口不再逃逸分母。
    const subprocessDir = join(reportDir, 'subprocess-coverage')
    const sitecustomizeDir = join(subprocessDir, 'sitecustomize-dir')
    mkdirSync(sitecustomizeDir, { recursive: true })
    const dataFile = join(reportDir, '.coverage').split(sep).join('/')
    const rcPath = join(subprocessDir, 'coveragerc')
    // source 必须用绝对路径：桥接子进程的 cwd 是 patmail-extension 而非仓库根，
    // 相对路径在不同 cwd 下解析成不存在的目录 → 子进程静默零数据（fail 不了，必须防）。
    const sourceAbsolute = sourceDirs.map(dir => join(REPO_ROOT, dir).split(sep).join('/')).join(',')
    writeFileSync(
      rcPath,
      ['[run]', 'parallel = true', 'branch = true', `data_file = ${dataFile}`, `source = ${sourceAbsolute}`].join('\n'),
    )
    writeFileSync(
      join(sitecustomizeDir, 'sitecustomize.py'),
      // 子进程覆盖率采集（P1-07）。coverage 7.10+ 的 a1_coverage.pth 会在解释器启动时
      // 自动 process_startup（实例挂在 coverage.process_startup.coverage 属性上）；
      // sitecustomize 复用该实例并周期性 flush。关键：桥接子进程在测试中被 terminate()
      // （Windows TerminateProcess）暴力杀死，atexit 不执行——不 flush 数据就全丢。
      [
        'import coverage',
        '',
        '_cov = coverage.process_startup()',
        'if _cov is None:',
        '    _cov = getattr(coverage.process_startup, "coverage", None)',
        'if _cov is not None:',
        '    import threading',
        '',
        '    def _periodic_save(first_delay, delay):',
        '        try:',
        '            _cov.save()',
        '        except Exception:',
        '            pass',
        '        _timer = threading.Timer(first_delay, _periodic_save, args=[delay, delay])',
        '        _timer.daemon = True',
        '        _timer.start()',
        '',
        '    _timer = threading.Timer(0.1, _periodic_save, args=[0.5, 0.5])',
        '    _timer.daemon = True',
        '    _timer.start()',
      ].join('\n'),
    )
    const measureEnv = {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      COVERAGE_FILE: join(reportDir, '.coverage'),
      COVERAGE_PROCESS_START: rcPath,
      PYTHONPATH: process.env.PYTHONPATH
        ? `${sitecustomizeDir}${delimiter}${process.env.PYTHONPATH}`
        : sitecustomizeDir,
    }
    const r = await run(
      python,
      ['-m', 'unittest', 'discover', '-s', 'patmail-extension/tests', '-p', '*bridge_test.py'],
      {
        cwd: REPO_ROOT,
        env: measureEnv,
      },
    )
    if (r.exitCode !== 0) return r.exitCode
    // 合并主进程与子进程的 parallel 数据文件（combine 失败 = 采集链路损坏，fail-closed）。
    const reportEnv = { ...measureEnv }
    delete reportEnv.COVERAGE_PROCESS_START
    reportEnv.PYTHONPATH = process.env.PYTHONPATH
    const combine = spawnSync(python, ['-m', 'coverage', 'combine', '--keep'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: reportEnv,
    })
    if (combine.status !== 0) {
      console.error(`coverage combine 失败（子进程数据合并不完整）：${combine.stderr || combine.stdout}`)
      return combine.status ?? 1
    }
    const reports = [
      ['json', 'coverage.json'],
      ['xml', 'coverage.xml'],
    ]
    for (const [format, name] of reports) {
      const gen = spawnSync(python, ['-m', 'coverage', format, '-o', join(reportDir, name)], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: reportEnv,
      })
      if (gen.status !== 0) {
        console.error(`coverage ${format} 生成失败：${gen.stderr || gen.stdout}`)
        return gen.status ?? 1
      }
    }
    // coverage.py 只提供完整 JSON（无 json-summary 子命令）；由此派生门禁用的 summary 口径。
    const covJson = JSON.parse(readFileSync(join(reportDir, 'coverage.json'), 'utf8'))
    const t = covJson.totals ?? {}
    const round2 = n => Number(Number(n ?? 0).toFixed(2))
    const summary = {
      generatedAt: new Date().toISOString(),
      tool: 'coverage.py',
      total: {
        lines: {
          pct: round2(t.percent_statements_covered),
          covered: t.covered_lines ?? 0,
          total: t.num_statements ?? 0,
        },
        branches: {
          pct: round2(t.percent_branches_covered),
          covered: t.covered_branches ?? 0,
          total: t.num_branches ?? 0,
        },
        statements: {
          pct: round2(t.percent_statements_covered),
          covered: t.covered_lines ?? 0,
          total: t.num_statements ?? 0,
        },
        combined: { pct: round2(t.percent_covered) },
        functions: { pct: 0, covered: 0, total: 0 },
      },
      totals: {
        lines: { pct: round2(t.percent_statements_covered) },
        branches: { pct: round2(t.percent_branches_covered) },
      },
      files: covJson.files ?? {},
    }
    writeFileSync(join(reportDir, 'coverage-summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
    // 子进程覆盖边界（P1-07）：launcher 子进程经 sitecustomize 采集，与主进程数据合并。
    const boundary = {
      subprocessCoverage: 'COLLECTED',
      mechanism: 'sitecustomize + COVERAGE_PROCESS_START（parallel data + coverage combine）',
      note: 'start_stream_bridge_test 通过 launcher 启动的桥接子进程覆盖与主进程数据一并合并入分母。',
      sourceDirs,
      filesInScope: covFiles,
      dataFile,
      rcPath,
    }
    writeFileSync(join(reportDir, 'coverage-boundary.json'), `${JSON.stringify(boundary, null, 2)}\n`)
    stepScope.set('coverage', { sourceDirs, fileCount: covFiles.length, filesInScope: covFiles })
    return 0
  },
  async 'coverage:gate'() {
    const r = await run(process.execPath, [script('coverage-gate.mjs')])
    return r.exitCode
  },
  async security() {
    const r = await run(process.execPath, [script('python-security.mjs')])
    if (r.exitCode === 0) {
      const banditFiles = assetScope('bandit')
      stepScope.set('security', { banditCheckedFiles: banditFiles, fileCount: banditFiles.length })
    }
    return r.exitCode
  },
  async windows() {
    // Windows 原生兼容（Phase 8.1）：启动器测试 + Windows 路径专项，独立结构化报告。
    const runnerPath = join(SCRIPTS_ROOT, 'quality', 'python-test-runner.py')
    const launcherReport = join(reportDir, 'windows-launcher-structured.json')
    const pathReport = join(reportDir, 'windows-path-structured.json')
    const launcher = await run(
      python,
      [runnerPath, '--start-dir', 'tests', '--pattern', 'start_stream_bridge_test.py', '--report', launcherReport],
      { cwd: EXTENSION_ROOT },
    )
    const paths =
      launcher.exitCode === 0
        ? await run(
            python,
            [runnerPath, '--start-dir', 'tests/windows', '--pattern', '*_test.py', '--report', pathReport],
            { cwd: EXTENSION_ROOT },
          )
        : { exitCode: launcher.exitCode }
    const readStructured = path => {
      try {
        return JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        return null
      }
    }
    const launcherStructured = readStructured(launcherReport)
    const pathStructured = paths.exitCode === 0 ? readStructured(pathReport) : null
    writeFileSync(
      join(reportDir, 'windows-summary.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          launcher: launcherStructured
            ? { executedTests: launcherStructured.executedTests, problems: launcherStructured.problems }
            : { missing: true },
          paths: pathStructured
            ? { executedTests: pathStructured.executedTests, problems: pathStructured.problems }
            : { missing: true },
          exitCode: paths.exitCode,
        },
        null,
        2,
      )}\n`,
    )
    stepScope.set('windows', {
      launcherTests: launcherStructured?.executedTests ?? 0,
      pathTests: pathStructured?.executedTests ?? 0,
    })
    return paths.exitCode
  },
}

const requested = process.argv.slice(2).filter(a => !a.startsWith('--'))
const order = [
  'assets',
  'lint',
  'format:check',
  'typecheck',
  'test',
  'coverage',
  'coverage:gate',
  'security',
  'windows',
]
const selected = requested.includes('check') || requested.length === 0 ? order : requested
const unknown = selected.filter(name => !COMMANDS[name])
if (unknown.length) {
  console.error(`未知命令：${unknown.join(', ')}（可选：${[...order, 'check'].join(', ')}）`)
  process.exit(2)
}

const results = []
// 证据身份上下文：本进程内所有子命令共享同一身份（同一 Commit / Run / Job 实例）。
const evidenceContext = buildEvidenceContext()
// 各子命令回填的检查范围摘要（scopeDigest / checkedFiles / executedTests 等）。
const stepScope = new Map()
for (const name of selected) {
  console.log(`\n=== [python:${name}] ===`)
  const startedAt = new Date().toISOString()
  const started = Date.now()
  const code = await COMMANDS[name]()
  const durationMs = Date.now() - started
  const finishedAt = new Date().toISOString()
  results.push({ name, exitCode: code, status: code === 0 ? 'pass' : 'fail', durationMs, startedAt, finishedAt })
  // 步骤名可能含 ':'（如 format:check / coverage:gate）；Artifact 上传禁止冒号，统一 slug 化。
  const slug = name.replaceAll(':', '-')
  // 版本化证据：身份（Commit/Run/Attempt/Job）+ 执行（退出码/信号/耗时）+ 范围摘要。
  writeEvidenceRecord(join(stepsDir, `python-${slug}.json`), {
    checkId: `python:${name}`,
    context: evidenceContext,
    exitCode: code,
    durationMs,
    startedAt,
    finishedAt,
    tool: 'python-quality-check',
    command: `python-quality-check.mjs ${name}`,
    scope: stepScope.get(name) ?? {},
    extra: { name },
  })
}
const failed = results.filter(r => r.status === 'fail')
const evidence = {
  generatedAt: new Date().toISOString(),
  toolVersions: {},
  results,
  failed: failed.map(r => r.name),
}
for (const [tool, args] of [
  ['ruff', ['-m', 'ruff', '--version']],
  ['mypy', ['-m', 'mypy', '--version']],
]) {
  const v = spawnSync(python, args, { cwd: REPO_ROOT, encoding: 'utf8' })
  evidence.toolVersions[tool] = v.status === 0 ? (v.stdout || '').trim() : 'UNAVAILABLE'
}
writeFileSync(join(reportDir, 'quality-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
if (failed.length) {
  console.error(`\nPython 质量检查失败：${failed.map(r => r.name).join(', ')}`)
  process.exit(1)
}
console.log(`\nPython 质量检查通过：${results.length} 项。`)
