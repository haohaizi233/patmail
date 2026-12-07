#!/usr/bin/env node
/**
 * Python 资产清单（P0-02 Phase 3.2/3.3）。
 *
 * 统一资产发现、分类与检查范围裁决：
 *   - 资产发现：git ls-files -z '*.py'（确定性，不受本机临时目录干扰）。
 *   - 分类：ci/python/asset-policy.json 的规则按序匹配；未分类 fail-closed，
 *     同时命中多个不同 category 视为冲突并失败。
 *   - 检查范围：mypy / Bandit / coverage / AST 依赖检查的范围全部由本清单裁决，
 *     不再依赖各自的固定文件列表——新增生产模块自动进入必要检查。
 *   - 依赖策略：production/launcher/bridge 强制标准库-only（AST 验证）；tooling/research
 *     允许策略中显式登记的第三方依赖；未登记依赖 fail-closed。
 *
 * 用法：
 *   node scripts/quality/python-assets.mjs --check   # 门禁：未分类/冲突/依赖违约 → 失败
 *   node scripts/quality/python-assets.mjs           # 打印清单摘要
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CI_ROOT, REPO_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'

const policyPath = join(CI_ROOT, 'python', 'asset-policy.json')

/** 极简 glob 匹配：星号双星后跟斜杠匹配零或多级目录、双星匹配任意内容、单星单段（不跨 /）。无第三方依赖。 */
export function matchGlob(pattern, relPath) {
  const toSlash = value => value.split(sep).join('/')
  const normalized = toSlash(pattern)
  const target = toSlash(relPath)
  let regexSource = ''
  let i = 0
  const escape = text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  while (i < normalized.length) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // 双星后跟斜杠 → 零或多级目录；孤立双星 → 任意内容
        if (normalized[i + 2] === '/') {
          regexSource += '(?:.*/)?'
          i += 3
        } else {
          regexSource += '.*'
          i += 2
        }
      } else {
        regexSource += '[^/]*'
        i += 1
      }
    } else {
      regexSource += escape(ch)
      i += 1
    }
  }
  return new RegExp(`^${regexSource}$`).test(target)
}

const loadPolicy = () => {
  if (!existsSync(policyPath)) throw new Error(`资产策略缺失：${policyPath}`)
  const policy = JSON.parse(readFileSync(policyPath, 'utf8'))
  if (policy.schemaVersion !== 1) throw new Error(`资产策略 schemaVersion=${policy.schemaVersion} 不受支持`)
  if (!Array.isArray(policy.rules) || policy.rules.length === 0) throw new Error('资产策略缺少规则')
  return policy
}

/**
 * 检查范围裁决（P0-02）：按资产清单派生启用某项检查的文件列表。
 * 清单存在任何违规（未分类/冲突/依赖违约前置）即抛错——不允许带病缩小检查范围。
 * @param {'ruff'|'format'|'mypy'|'coverage'|'bandit'|'dependencyAudit'} checkKey
 * @param {{ repoRoot?: string }} [options]
 * @returns {string[]} POSIX 相对路径列表（相对仓库根）
 */
export function assetScope(checkKey, options = {}) {
  const inventory = resolveInventory(options)
  if (inventory.violations.length > 0) {
    throw new Error(
      `Python 资产清单存在未解决违规，拒绝确定 ${checkKey} 检查范围：\n${inventory.violations.join('\n')}`,
    )
  }
  const files = inventory.files.filter(entry => entry.checks?.[checkKey] === true).map(entry => entry.path)
  if (files.length === 0) throw new Error(`资产清单中没有任何文件启用 ${checkKey} 检查（策略配置错误）`)
  return files
}

/** 生产运行面（stdlib-only 策略）的文件列表，供 AST 依赖验证与 Bandit 范围锚定。 */
export function productionScope(options = {}) {
  const inventory = resolveInventory(options)
  if (inventory.violations.length > 0) {
    throw new Error(`Python 资产清单存在未解决违规，拒绝确定生产范围：\n${inventory.violations.join('\n')}`)
  }
  const files = inventory.files.filter(entry => entry.dependencyPolicy === 'stdlib-only').map(entry => entry.path)
  if (files.length === 0) throw new Error('资产清单中没有任何 stdlib-only 生产文件（策略配置错误）')
  return files
}

/**
 * Bandit 豁免治理校验（P1-03 同族）：path 身份必填、expires 到期自动重新失败。
 * @param {Array<{testId?: string, path?: string, expires?: string, sourceLine?: string}>} exemptions
 * @param {string} todayISO YYYY-MM-DD
 * @returns {{ violations: string[], normalized: Map<string, number> }} violations 非空即失败；
 *   normalized 键 = testId|path|sourceLine（与扫描端 normalize 对齐）
 */
export function assertBanditExemptions(exemptions, todayISO) {
  const violations = []
  const normalized = new Map()
  for (const ex of exemptions ?? []) {
    if (!ex.path) {
      violations.push(`Bandit 豁免缺少 path 身份（testId=${ex.testId}）：请以完整相对路径重新登记`)
      continue
    }
    if (ex.expires && String(ex.expires) < todayISO) {
      violations.push(
        `Bandit 豁免已过期（testId=${ex.testId} path=${ex.path} expires=${ex.expires}）：复审后更新 expires 或删除该告警`,
      )
      continue
    }
    const key = [
      String(ex.testId ?? '').trim(),
      String(ex.path ?? '')
        .split('\\')
        .join('/'),
      String(ex.sourceLine ?? '').trim(),
    ].join('|')
    normalized.set(key, (normalized.get(key) ?? 0) + 1)
  }
  return { violations, normalized }
}

/**
 * Bandit 范围一致性校验：资产清单派生范围必须与基线 productionFiles 登记快照完全一致。
 * 任何一侧单独修改（缩小扫描面或偷偷扩面）都会失败——缩小范围必须先改 asset-policy.json
 * 的 checks 并同步登记基线理由（防篡改，A08 故障注入场景）。
 */
export function assertBanditScope(registeredFiles, derivedFiles) {
  const normalize = list => [...new Set(list ?? [])].map(f => String(f).split(sep).join('/')).sort()
  const registered = normalize(registeredFiles)
  const derived = normalize(derivedFiles)
  const sameScope = registered.length === derived.length && registered.every((f, i) => f === derived[i])
  if (sameScope) return { ok: true }
  return {
    ok: false,
    message:
      `Bandit 范围漂移：资产清单派生 [${derived.join(', ')}] 与基线 productionFiles [${registered.join(', ')}] 不一致。` +
      '缩小扫描范围必须先更新 asset-policy.json 的 checks 并同步登记基线理由，不允许只改一处。',
  }
}

/**
 * 由启用 coverage 的文件推导 coverage.py 的 --source 目录集合。
 * coverage.py 的 source 只接受目录/包：仓库根单文件无法精确纳管（把 '.' 当 source
 * 会吞下全部根级脚本扩大分母），必须由调用方 fail-closed 处理。
 */
export function deriveCoverageSources(files) {
  const posix = files.map(f => String(f).split(sep).join('/'))
  const rootLevel = posix.filter(f => !f.includes('/'))
  const sourceDirs = [...new Set(posix.filter(f => f.includes('/')).map(f => f.replace(/\/[^/]*$/, '')))].sort()
  return { sourceDirs, rootLevel }
}

export function listTrackedPythonFiles(repoRoot = REPO_ROOT) {
  const tracked = spawnSync('git', ['ls-files', '-z', '*.py'], { cwd: repoRoot, encoding: 'utf8' })
  if (tracked.status !== 0) throw new Error('git ls-files 失败，无法确定 Python 资产范围')
  const files = tracked.stdout.split('\0').filter(Boolean)
  if (files.length === 0) throw new Error('Git 跟踪范围内没有 Python 文件')
  return files
}

/**
 * 生成资产清单（分类 + 检查范围 + 依赖策略）。
 * fallback 规则只作兜底：仅当文件没有命中任何具体（非 fallback）规则时生效；
 * 多个非 fallback 规则命中不同 category 视为冲突并失败。
 * @param {{ policy?: object, files?: string[], repoRoot?: string }} [options]
 * @returns {{ files: Array<{path,category,checks,dependencyPolicy,matchedRules:string[]}>, violations: string[], scopeDigest: string, counts: Record<string, number> }}
 */
export function resolveInventory(options = {}) {
  const policy = options.policy ?? loadPolicy()
  const files = options.files ?? listTrackedPythonFiles(options.repoRoot)
  const violations = []
  const entries = []
  for (const file of files) {
    const matched = policy.rules.filter(rule => matchGlob(rule.pattern, file))
    if (matched.length === 0) {
      violations.push(
        `未分类的 Python 文件：${file}（不会进入任何质量检查；请在 ci/python/asset-policy.json 增加分类规则）`,
      )
      continue
    }
    const specific = matched.filter(rule => rule.fallback !== true)
    const effective = specific.length > 0 ? specific : matched
    const categories = [...new Set(effective.map(rule => rule.category))]
    if (categories.length > 1) {
      violations.push(
        `分类冲突：${file} 同时命中 ${categories.join(' / ')}（规则：${effective.map(rule => rule.pattern).join(', ')}）`,
      )
      continue
    }
    const rule = effective[0]
    const dependencyPolicy = policy.categoryDependencies?.[rule.category]
    if (!dependencyPolicy) violations.push(`分类 ${rule.category} 缺少依赖策略映射（categoryDependencies）：${file}`)
    entries.push({
      path: file.split(sep).join('/'),
      category: rule.category,
      checks: rule.checks,
      dependencyPolicy,
      matchedRules: matched.map(item => item.pattern),
      reason: rule.reason ?? '',
    })
  }
  const counts = {}
  for (const entry of entries) counts[entry.category] = (counts[entry.category] ?? 0) + 1
  const scopeDigest = createHash('sha256')
    .update(
      entries
        .map(entry => `${entry.path}|${entry.category}|${entry.dependencyPolicy ?? ''}`)
        .sort()
        .join('\n'),
    )
    .digest('hex')
  return { files: entries, violations, scopeDigest, counts }
}

/** 依赖策略校验：对资产策略纳入扩展依赖审计的文件做 AST 分析。 */
export function checkDependencies(inventory, repoRoot = REPO_ROOT) {
  const policy = loadPolicy()
  const policies = policy.dependencyPolicies ?? {}
  const script = `
import ast, json, sys
stdlib = set(sys.stdlib_module_names)
out = {}
for f in sys.argv[1:]:
    try:
        tree = ast.parse(open(f, encoding="utf-8").read())
    except Exception as e:
        out[f] = {"error": str(e)}
        continue
    mods = {}
    dynamic = []
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            for a in n.names:
                top = a.name.split(".")[0]
                mods[top] = top in stdlib
        elif isinstance(n, ast.ImportFrom):
            if n.level > 0:
                dynamic.append(f"relative-import(level={n.level})")
            elif n.module:
                top = n.module.split(".")[0]
                mods[top] = top in stdlib
        elif isinstance(n, ast.Call):
            # Python 3 的 exec/eval 是内建函数调用；动态导入还有 __import__ 与
            # importlib.import_module。这些都无法静态解析目标模块，一律 fail-closed。
            func = n.func
            name = func.id if isinstance(func, ast.Name) else (func.attr if isinstance(func, ast.Attribute) else None)
            if name in ("exec", "eval", "__import__", "import_module"):
                dynamic.append(name)
    out[f] = {"modules": mods, "dynamic": sorted(set(dynamic))}
print(json.dumps(out))
`
  const auditedFiles = inventory.files.filter(entry => entry.checks?.dependencyAudit !== false)
  const targets = auditedFiles.map(entry => entry.path)
  const run = spawnSync('python', ['-c', script, ...targets], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  const violations = []
  if (run.status !== 0) {
    violations.push(`依赖 AST 分析失败（exit=${run.status}）：${(run.stderr || run.stdout || '').slice(0, 400)}`)
    return { violations, thirdParty: [], analyzed: 0 }
  }
  let parsed
  try {
    parsed = JSON.parse(run.stdout.trim())
  } catch (error) {
    violations.push(`依赖 AST 输出解析失败：${error.message}`)
    return { violations, thirdParty: [], analyzed: 0 }
  }
  const thirdParty = []
  for (const entry of auditedFiles) {
    const info = parsed[entry.path]
    if (!info) violations.push(`依赖分析缺少结果：${entry.path}`)
    else if (info.error) violations.push(`AST 解析失败：${entry.path}（${info.error}）`)
    else {
      const allowed = Object.keys(policies[entry.dependencyPolicy]?.allowedThirdParty ?? {})
      for (const [module, isStdlib] of Object.entries(info.modules ?? {})) {
        if (isStdlib) continue
        const internal = auditedFiles.some(other => other.path.split('/').pop().replace(/\.py$/, '') === module)
        if (internal) continue
        if (module === 'python') continue
        if (allowed.includes(module)) continue
        thirdParty.push({ file: entry.path, module, policy: entry.dependencyPolicy })
        violations.push(
          `未声明依赖：${entry.path} import ${module}（策略 ${entry.dependencyPolicy}；如需使用请在 asset-policy.json dependencyPolicies.${entry.dependencyPolicy}.allowedThirdParty 登记）`,
        )
      }
      for (const dynamic of info.dynamic ?? []) {
        violations.push(`无法静态验证的动态导入：${entry.path}（${dynamic}）；请改为显式 import 或在审查后移除`)
      }
    }
  }
  return { violations, thirdParty, analyzed: auditedFiles.length }
}

const main = () => {
  const check = process.argv.includes('--check')
  const inventory = resolveInventory()
  const dependency = checkDependencies(inventory)
  const violations = [...inventory.violations, ...dependency.violations]
  const reportDir = join(TEST_RESULTS_ROOT, 'python')
  mkdirSync(reportDir, { recursive: true })
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    scopeDigest: inventory.scopeDigest,
    counts: inventory.counts,
    files: inventory.files,
    thirdParty: dependency.thirdParty,
    violations,
  }
  writeFileSync(join(reportDir, 'asset-inventory.json'), `${JSON.stringify(report, null, 2)}\n`)
  const summary = Object.entries(inventory.counts)
    .map(([category, n]) => `${category}=${n}`)
    .join(' / ')
  console.log(
    `Python 资产清单：${inventory.files.length} 个文件（${summary}），scopeDigest=${inventory.scopeDigest.slice(0, 16)}…`,
  )
  if (check && violations.length > 0) {
    for (const violation of violations) console.error(`✗ ${violation}`)
    process.exit(1)
  }
  if (!check && violations.length > 0) {
    for (const violation of violations) console.warn(`⚠ ${violation}`)
  }
}

// CLI 执行（被 import 时不执行）：import.meta.url 与入口脚本路径一致的才是主入口。
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) main()

export { loadPolicy, policyPath }
