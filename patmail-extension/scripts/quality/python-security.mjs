#!/usr/bin/env node
/**
 * Python 安全治理：pip-audit（依赖漏洞）+ Bandit（生产代码静态分析）。
 *
 * 职责边界：
 *   - 生产 Python 代码（资产清单 stdlib-only 策略文件，P0-02 动态派生）经 AST 验证为
 *     标准库-only（无第三方生产依赖），pip-audit 审计 requirements-dev.txt 的开发工具链；
 *     审计服务不可访问（退出码非 0/1）明确报错，绝不把网络失败伪装成零漏洞。
 *   - Bandit 只跑资产清单 checks.bandit=true 的生产运行文件；范围与豁免基线的
 *     productionFiles 登记快照做强一致校验（缩小范围必须先改策略并登记理由，防篡改）。
 *     Ruff S 覆盖全仓（含工具/测试），两者不互相替代。
 *   - Bandit 告警必须完全被 ci/python/bandit-baseline.json 登记（按 test_id+完整相对路径+触发行源码
 *     归一化，行号无关）；出现未登记告警即失败，登记数多于实际提示可收紧。
 *
 * 用法：node scripts/quality/python-security.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CI_ROOT, REPO_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'
import { assertBanditScope, assetScope, productionScope } from './python-assets.mjs'

const python = process.env.PYTHON_BIN || 'python'
const reportDir = join(TEST_RESULTS_ROOT, 'python')
mkdirSync(reportDir, { recursive: true })

const results = { generatedAt: new Date().toISOString(), pipAudit: null, bandit: null, stdlibOnly: null, pass: true }
let failed = false

// ---- 1. 生产依赖事实：AST 验证 stdlib-only（范围由资产清单动态派生，P0-02）----
const productionFiles = productionScope()
const stdlibScript = `
import ast, sys, json
files = ${JSON.stringify(productionFiles)}
stdlib = set(sys.stdlib_module_names)
third = []
for f in files:
    try:
        tree = ast.parse(open(f, encoding="utf-8").read())
    except Exception as e:
        print(json.dumps({"error": str(e)})); sys.exit(2)
    for n in ast.walk(tree):
        if isinstance(n, ast.Import): mods = [a.name.split(".")[0] for a in n.names]
        elif isinstance(n, ast.ImportFrom) and n.level == 0 and n.module: mods = [n.module.split(".")[0]]
        else: continue
        for m in mods:
            if m not in stdlib: third.append({"file": f, "module": m})
print(json.dumps({"stdlibOnly": len(third) == 0, "checkedFiles": files, "thirdParty": sorted(third, key=lambda item: (item["file"], item["module"]))}))
`
const astRun = spawnSync(python, ['-c', stdlibScript], { cwd: REPO_ROOT, encoding: 'utf8' })
if (astRun.status !== 0) {
  console.error(`生产依赖 AST 解析失败：${astRun.stderr || astRun.stdout}`)
  failed = true
} else {
  results.stdlibOnly = JSON.parse(astRun.stdout.trim())
  if (!results.stdlibOnly.stdlibOnly) {
    console.error(`生产代码存在第三方运行依赖：${JSON.stringify(results.stdlibOnly.thirdParty)}`)
    failed = true
  } else {
    console.log(
      `生产 Python 代码：标准库-only（无第三方生产依赖，范围 ${productionFiles.length} 个文件，来自资产清单）。`,
    )
  }
}

// ---- 2. 传递依赖锁定一致性 + pip-audit ----
// 锁文件（requirements-dev-lock.txt，fresh venv freeze）是安装与审计对象（P1-08）；
// 直接依赖（requirements-dev.txt）的版本必须与锁文件完全一致，漂移即失败——防止
// 改 requirements-dev.txt 不重新生成锁文件导致 CI 实际安装版本与声明不符。
const directReqPath = join(REPO_ROOT, 'requirements-dev.txt')
const lockPath = join(REPO_ROOT, 'requirements-dev-lock.txt')
if (!existsSync(directReqPath) || !existsSync(lockPath)) {
  console.error('缺少 requirements-dev.txt 或 requirements-dev-lock.txt：无法审计开发依赖。')
  failed = true
} else {
  const parseReq = line => {
    const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*==\s*([A-Za-z0-9._+!-]+)\s*$/.exec(line)
    return m ? { name: m[1].toLowerCase().replace(/_/g, '-'), version: m[2] } : null
  }
  const directDeps = readFileSync(directReqPath, 'utf8')
    .split(/\r?\n/)
    .map(parseReq)
    .filter(Boolean)
  const locked = new Map(
    readFileSync(lockPath, 'utf8')
      .split(/\r?\n/)
      .map(parseReq)
      .filter(Boolean)
      .map(dep => [dep.name, dep.version]),
  )
  if (directDeps.length === 0) {
    console.error('requirements-dev.txt 解析不到任何 == 锁定依赖。')
    failed = true
  }
  for (const dep of directDeps) {
    const lockedVersion = locked.get(dep.name)
    if (lockedVersion === undefined) {
      console.error(`锁文件缺少直接依赖 ${dep.name}==${dep.version}（请重新生成 requirements-dev-lock.txt）。`)
      failed = true
    } else if (lockedVersion !== dep.version) {
      console.error(
        `依赖版本漂移：requirements-dev.txt 声明 ${dep.name}==${dep.version}，锁文件是 ${dep.name}==${lockedVersion}。请重新生成锁文件。`,
      )
      failed = true
    }
  }
  const audit = spawnSync(python, ['-m', 'pip_audit', '-r', 'requirements-dev-lock.txt', '--format', 'json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (audit.status !== 0 && audit.status !== 1) {
    // pip-audit：0=无漏洞，1=发现漏洞，其他=网络/基础设施/工具错误。
    console.error(`pip-audit 执行失败（退出码 ${audit.status}），不得视为零漏洞：${audit.stderr || audit.stdout}`)
    results.pipAudit = { status: 'TOOL_ERROR', exitCode: audit.status }
    failed = true
  } else {
    let data
    try {
      data = JSON.parse(audit.stdout.trim())
    } catch (error) {
      console.error(`pip-audit JSON 解析失败：${error.message}`)
      failed = true
      data = null
    }
    const dependencies = data?.dependencies
    const validReport =
      Array.isArray(dependencies) &&
      dependencies.length > 0 &&
      dependencies.every(d => d && typeof d.name === 'string' && Array.isArray(d.vulns) && !d.skip_reason)
    const vulns = validReport
      ? dependencies.flatMap(d => d.vulns.map(v => ({ name: d.name, version: d.version, id: v.id })))
      : []
    const status = vulns.length ? 'VULNS_FOUND' : audit.status === 0 && validReport ? 'PASS' : 'TOOL_ERROR'
    results.pipAudit = { status, exitCode: audit.status, vulnerabilities: vulns }
    if (vulns.length) {
      for (const v of vulns) console.error(`✗ 依赖漏洞：${v.name}@${v.version} ${v.id}`)
      failed = true
    } else if (status === 'PASS') {
      console.log('pip-audit：无已知漏洞。')
    } else {
      console.error(`pip-audit 未返回完整的审计结果（退出码 ${audit.status}）。`)
      failed = true
    }
  }
}

// ---- 3. Bandit（范围由资产清单动态派生；与基线 productionFiles 快照强一致，防篡改）----
const baselinePath = join(CI_ROOT, 'python', 'bandit-baseline.json')
if (!existsSync(baselinePath)) {
  console.error('缺少 Bandit 基线 ci/python/bandit-baseline.json。')
  failed = true
} else {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  const files = assetScope('bandit')
  const scopeCheck = assertBanditScope(baseline.productionFiles, files)
  if (!scopeCheck.ok) {
    console.error(scopeCheck.message)
    failed = true
  }
  const bandit = spawnSync(python, ['-m', 'bandit', '-q', '-f', 'json', ...files], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (bandit.status !== 0 && bandit.status !== 1) {
    console.error(`Bandit 未正常完成（退出码 ${bandit.status}）：${bandit.stderr || bandit.stdout}`)
    results.bandit = { status: 'TOOL_ERROR', exitCode: bandit.status }
    failed = true
  } else {
    let data
    try {
      data = JSON.parse(bandit.stdout.trim())
    } catch (error) {
      console.error(`Bandit JSON 解析失败：${error.message}`)
      failed = true
      data = { results: [] }
    }
    const validReport =
      Array.isArray(data?.results) &&
      Array.isArray(data?.errors) &&
      data.errors.length === 0 &&
      (bandit.status === 0 || data.results.length > 0)
    if (!validReport) {
      console.error(`Bandit 未返回完整的扫描结果（退出码 ${bandit.status}）。`)
      failed = true
    }
    const strip = t =>
      String(t ?? '')
        .replace(/\s+/g, ' ')
        .trim()
    const sourceLineOf = issue => {
      // Bandit 的 code 字段形如 "16 import signal\n17 import subprocess\n..."，每行带行号前缀。
      // 取触发行号对应的行并去掉行号前缀，得到纯源码（与基线登记一致）。
      const lines = String(issue.code ?? '').split(/\r?\n/)
      const prefix = new RegExp(`^\\s*${issue.line_number}\\s+`)
      const line = lines.find(l => prefix.test(l))
      return strip(line ? line.replace(prefix, '') : (lines[1] ?? lines[0] ?? ''))
    }
    // 指纹身份 = test_id + 完整相对路径 + 触发行源码（P1-03 同族治理：basename 跨目录同名会混淆）。
    const relPathOf = filename => {
      const rel = String(filename ?? '')
        .split('\\')
        .join('/')
      const idx = rel.indexOf('patmail-extension/')
      return idx >= 0 ? rel.slice(idx) : rel.replace(/^\.\//, '')
    }
    const normalize = issue => `${strip(issue.test_id)}|${relPathOf(issue.filename)}|${sourceLineOf(issue)}`
    const actual = new Map()
    for (const issue of validReport ? data.results : []) {
      const key = normalize(issue)
      actual.set(key, (actual.get(key) ?? 0) + 1)
    }
    const expected = new Map()
    const violations = []
    const today = new Date().toISOString().slice(0, 10)
    for (const ex of baseline.exemptions) {
      // path 身份必填（basename 登记一律视为旧格式，拒绝放行直到迁移）。
      if (!ex.path) {
        violations.push(`Bandit 豁免缺少 path 身份（testId=${ex.testId}）：请以完整相对路径重新登记`)
        continue
      }
      // expires 到期自动重新失败：豁免必须定期复审，不允许"一次登记永久豁免"。
      if (ex.expires && String(ex.expires) < today) {
        violations.push(
          `Bandit 豁免已过期（testId=${ex.testId} path=${ex.path} expires=${ex.expires}）：复审后更新 expires 或删除该告警`,
        )
        continue
      }
      const key = `${strip(ex.testId)}|${strip(ex.path).split('\\').join('/')}|${strip(ex.sourceLine)}`
      expected.set(key, (expected.get(key) ?? 0) + 1)
    }
    for (const [key, count] of actual) {
      const allowed = expected.get(key) ?? 0
      if (count > allowed) violations.push(`新增 Bandit 告警 ${key}（实际 ${count} > 登记 ${allowed}）`)
    }
    for (const [key, count] of expected) {
      const now = actual.get(key) ?? 0
      if (now > count) violations.push(`Bandit 告警超出登记 ${key}（${count} → ${now}）`)
    }
    results.bandit = {
      status: !validReport ? 'TOOL_ERROR' : violations.length ? 'FAIL' : 'PASS',
      checkedFiles: files,
      issueCount: (data.results ?? []).length,
      exempted: [...expected.values()].reduce((a, b) => a + b, 0),
      violations,
    }
    if (violations.length) {
      for (const v of violations) console.error(`✗ ${v}`)
      failed = true
    } else if (validReport) {
      console.log(`Bandit：${data.results.length} 条告警全部在基线登记内。`)
    }
    // 保留原始报告供审计。
    writeFileSync(join(reportDir, 'bandit-report.json'), `${JSON.stringify(data, null, 2)}\n`)
  }
}

results.pass = !failed
writeFileSync(join(reportDir, 'security-report.json'), `${JSON.stringify(results, null, 2)}\n`)
if (failed) {
  console.error('Python 安全治理失败。')
  process.exit(1)
}
console.log('Python 安全治理通过。')
