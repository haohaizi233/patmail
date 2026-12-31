#!/usr/bin/env node
/**
 * Chrome 108 / 360 兼容构建静态审计（pnpm verify:chrome108）。
 *
 * 针对 dist-chrome108/ 校验：
 *   1. manifest.json 存在、manifest_version === 3、minimum_chrome_version === '108'、不含 Chrome 109+ 键（如 side_panel）；
 *   2. 必需入口文件及 manifest 引用的全部资源均存在；
 *   3. 所有 JS 文件（跳过 Emscripten fallback 汇编脚本）经 @babel/parser 解析，拒绝 Chrome 109+ 语法
 *      （RegExp /v 标志、using / await using 声明）；
 *   4. 扫描未经特性检测的 Chrome 109+ API 调用（Object.groupBy / Map.groupBy / .toSorted / .toReversed /
 *      .toSpliced / URL.canParse / AbortSignal.any / RegExp.escape）；
 *   5. 若产物引用 Promise.withResolvers，确认产物内同时包含 withResolvers polyfill 守卫。
 *
 * 产出：test-results/ci/dist-chrome108-report.json
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from '@babel/parser'
import { EXTENSION_ROOT } from '../shared/paths.mjs'

const REQUIRED_FILES = ['background.js', 'content.js', 'app.html', 'popup.js', 'manifest.json']
const FORBIDDEN_MANIFEST_KEYS = ['side_panel']
const VUE_PROXY_ARRAY_WRAPPER_RE = /to(Sorted|Reversed|Spliced)\s*\([^)]*\)\s*\{\s*return\s+[\w$]+\(this\)\.to\1\s*\(/
const STRICT_POST_108_API_PATTERNS = [
  { name: 'Object.groupBy', pattern: /\bObject\.groupBy\s*\(/g },
  { name: 'Map.groupBy', pattern: /\bMap\.groupBy\s*\(/g },
  { name: 'Array.prototype.toSorted', pattern: /\.toSorted\s*\(/g, allowVueProxyWrapper: true },
  { name: 'Array.prototype.toReversed', pattern: /\.toReversed\s*\(/g, allowVueProxyWrapper: true },
  { name: 'URL.canParse', pattern: /\bURL\.canParse\s*\(/g },
  { name: 'RegExp.escape', pattern: /\bRegExp\.escape\s*\(/g },
]
const TO_SPLICED_RE = /\.toSpliced\s*\(/g
const ABORT_SIGNAL_ANY_RE = /\bAbortSignal\.any\s*\(/g
const WITH_RESOLVERS_POLYFILL_RE = /defineProperty\s*\([^)]*["']withResolvers["']|typeof\s+[^;]{0,80}\.withResolvers\b/
const TO_SPLICED_POLYFILL_RE = /defineProperty\s*\([^)]*["']toSpliced["']|typeof\s+[^;]{0,80}\.toSpliced\b/
const ABORT_SIGNAL_ANY_POLYFILL_RE =
  /defineProperty\s*\([^)]*AbortSignal[^)]*["']any["']|typeof\s+[^;]{0,80}AbortSignal[^;]{0,40}\.any\b/

function walkFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return
  if (typeof node.type === 'string') visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, visit)
    } else if (value && typeof value === 'object') {
      walkAst(value, visit)
    }
  }
}

function isFeatureDetected(source, matchIndex, apiName) {
  const windowStart = Math.max(0, matchIndex - 200)
  const windowEnd = Math.min(source.length, matchIndex + 120)
  const snippet = source.slice(windowStart, windowEnd)
  const prop = apiName.includes('.') ? apiName.split('.').pop() : apiName
  if (new RegExp(`typeof\\s+[^\\n;]{0,80}${prop}\\b`).test(snippet)) return true
  if (new RegExp(`['"]${prop}['"]\\s+in\\b`).test(snippet)) return true
  return false
}

function isVueProxyArrayWrapper(source, matchIndex) {
  const snippet = source.slice(Math.max(0, matchIndex - 60), Math.min(source.length, matchIndex + 30))
  return VUE_PROXY_ARRAY_WRAPPER_RE.test(snippet)
}

export function verifyChrome108Dist(distDir) {
  const problems = []
  const records = []
  let minimumChromeVersion = null
  let checkedFiles = 0

  if (!existsSync(distDir)) {
    return {
      ok: false,
      generatedAt: new Date().toISOString(),
      distDir,
      minimumChromeVersion,
      checkedFiles,
      problems: [`dist 目录不存在：${distDir}（先执行 pnpm build:chrome108）`],
      records,
    }
  }

  const allFiles = walkFiles(distDir).sort()
  const relSet = new Set(allFiles.map(file => relative(distDir, file).replaceAll('\\', '/')))

  const manifestPath = join(distDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    problems.push('缺少 manifest.json')
  } else {
    let manifest
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      problems.push(`manifest.json 解析失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (manifest) {
      minimumChromeVersion = manifest.minimum_chrome_version ?? null
      if (manifest.manifest_version !== 3) {
        problems.push(`manifest_version 必须为 3，实际为 ${String(manifest.manifest_version)}`)
      }
      if (manifest.minimum_chrome_version !== '108') {
        problems.push(`minimum_chrome_version 必须为 "108"，实际为 ${JSON.stringify(manifest.minimum_chrome_version)}`)
      }
      for (const key of FORBIDDEN_MANIFEST_KEYS) {
        if (Object.prototype.hasOwnProperty.call(manifest, key)) {
          problems.push(`manifest.json 包含 Chrome 108 不支持的字段：${key}`)
        }
      }
      const referenced = [
        manifest.background?.service_worker,
        ...(manifest.content_scripts ?? []).flatMap(item => [...(item.js ?? []), ...(item.css ?? [])]),
        ...Object.values(manifest.icons ?? {}),
        ...(manifest.action?.default_icon ? Object.values(manifest.action.default_icon) : []),
        ...(manifest.web_accessible_resources ?? []).flatMap(item =>
          (item.resources ?? []).filter(name => !name.includes('*')),
        ),
      ].filter(Boolean)
      for (const name of referenced) {
        if (!relSet.has(name.replaceAll('\\', '/'))) {
          problems.push(`manifest 引用的文件缺失：${name}`)
        }
      }
      records.push(
        `manifest 校验完成：minimum_chrome_version=${String(minimumChromeVersion)}，引用 ${referenced.length} 个资源`,
      )
    }
  }

  for (const required of REQUIRED_FILES) {
    if (!relSet.has(required)) {
      problems.push(`缺少关键产物文件：${required}`)
    }
  }

  let withResolversRefCount = 0
  let withResolversPolyfillFound = false
  let toSplicedPolyfillFound = false
  let abortSignalAnyPolyfillFound = false
  const toSplicedCallFiles = []
  const toSplicedWorkerCallFiles = []
  const abortSignalAnyCallFiles = []

  for (const file of allFiles) {
    const rel = relative(distDir, file).replaceAll('\\', '/')
    if (!/\.(?:[cm]?js)$/i.test(rel)) continue
    if (/pdfjs-wasm\/.+_nowasm_fallback\.js$/i.test(rel)) {
      records.push(`跳过 Emscripten asm 回退脚本 AST 检查：${rel}`)
      continue
    }
    checkedFiles += 1
    const source = readFileSync(file, 'utf8')
    const isWorkerBundle = /worker.*\.js$/i.test(rel)
    const fileHasToSplicedPolyfill = TO_SPLICED_POLYFILL_RE.test(source)
    const fileHasAbortSignalAnyPolyfill = /\bAbortSignal\b/.test(source) && ABORT_SIGNAL_ANY_POLYFILL_RE.test(source)

    if (/Promise\.withResolvers|\bwithResolvers\b/.test(source)) {
      withResolversRefCount += 1
      if (WITH_RESOLVERS_POLYFILL_RE.test(source)) {
        withResolversPolyfillFound = true
      }
    }
    if (fileHasToSplicedPolyfill) {
      toSplicedPolyfillFound = true
    }
    if (fileHasAbortSignalAnyPolyfill) {
      abortSignalAnyPolyfillFound = true
    }
    if (process.env.PATMAIL_ENABLE_E2E_TEST_HOOKS !== '1') {
      if (source.includes('configureReplayReaderForTest') || source.includes('__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__')) {
        problems.push(
          `Chrome 108 产物包含 E2E 测试钩子（configureReplayReaderForTest / __PATMAIL_KNOWLEDGE_OCEAN_TEST_API__）：${rel}`,
        )
      }
    }

    for (const rule of STRICT_POST_108_API_PATTERNS) {
      rule.pattern.lastIndex = 0
      let match
      while ((match = rule.pattern.exec(source)) !== null) {
        if (rule.allowVueProxyWrapper && isVueProxyArrayWrapper(source, match.index)) continue
        if (!isFeatureDetected(source, match.index, rule.name)) {
          problems.push(`检测到未经特性检测的 Chrome 109+ API（${rule.name}）：${rel}`)
          break
        }
      }
    }

    TO_SPLICED_RE.lastIndex = 0
    let tsMatch
    while ((tsMatch = TO_SPLICED_RE.exec(source)) !== null) {
      if (isVueProxyArrayWrapper(source, tsMatch.index)) continue
      if (isFeatureDetected(source, tsMatch.index, 'Array.prototype.toSpliced')) continue
      toSplicedCallFiles.push(rel)
      if (isWorkerBundle && !fileHasToSplicedPolyfill) {
        toSplicedWorkerCallFiles.push(rel)
      }
      break
    }

    ABORT_SIGNAL_ANY_RE.lastIndex = 0
    let asMatch
    while ((asMatch = ABORT_SIGNAL_ANY_RE.exec(source)) !== null) {
      if (isFeatureDetected(source, asMatch.index, 'AbortSignal.any')) continue
      abortSignalAnyCallFiles.push(rel)
      break
    }

    let ast
    try {
      ast = parse(source, {
        sourceType: 'unambiguous',
        plugins: ['importAttributes'],
      })
    } catch (error) {
      problems.push(`JS 语法解析失败：${rel}（${error instanceof Error ? error.message : String(error)}）`)
      continue
    }

    walkAst(ast, node => {
      if (node.type === 'RegExpLiteral' && typeof node.flags === 'string' && node.flags.includes('v')) {
        problems.push(`检测到 Chrome 108 不支持的 RegExp /v 标志：${rel}`)
      }
      if (
        node.type === 'UsingDeclaration' ||
        (node.type === 'VariableDeclaration' && (node.kind === 'using' || node.kind === 'await using'))
      ) {
        problems.push(`检测到 Chrome 108 不支持的 using 声明：${rel}`)
      }
    })
  }

  if (withResolversRefCount > 0 && !withResolversPolyfillFound) {
    problems.push('产物引用了 Promise.withResolvers，但未发现 withResolvers polyfill 守卫')
  } else if (withResolversRefCount > 0) {
    records.push(`检测到 ${withResolversRefCount} 个文件引用 withResolvers，已确认包含 polyfill 守卫`)
  }
  if (toSplicedWorkerCallFiles.length > 0) {
    problems.push(
      `独立 Worker 产物调用了 Array.prototype.toSpliced 但自身未包含 polyfill：${toSplicedWorkerCallFiles.join(', ')}`,
    )
  } else if (toSplicedCallFiles.length > 0 && !toSplicedPolyfillFound) {
    problems.push(
      `检测到未经特性检测的 Chrome 109+ API（Array.prototype.toSpliced）且未发现 polyfill 守卫：${toSplicedCallFiles.join(', ')}`,
    )
  } else if (toSplicedCallFiles.length > 0) {
    records.push(`检测到 ${toSplicedCallFiles.length} 个文件调用 toSpliced，已确认包含 polyfill 守卫`)
  }
  if (abortSignalAnyCallFiles.length > 0 && !abortSignalAnyPolyfillFound) {
    problems.push(
      `检测到未经特性检测的 Chrome 109+ API（AbortSignal.any）且未发现 polyfill 守卫：${abortSignalAnyCallFiles.join(', ')}`,
    )
  } else if (abortSignalAnyCallFiles.length > 0) {
    records.push(`检测到 ${abortSignalAnyCallFiles.length} 个文件调用 AbortSignal.any，已确认包含 polyfill 守卫`)
  }

  return {
    ok: problems.length === 0,
    generatedAt: new Date().toISOString(),
    distDir,
    minimumChromeVersion,
    checkedFiles,
    problems,
    records,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const distArgIdx = process.argv.indexOf('--dist')
  const distDir =
    distArgIdx >= 0 && process.argv[distArgIdx + 1]
      ? resolve(process.argv[distArgIdx + 1])
      : resolve(EXTENSION_ROOT, 'dist-chrome108')
  const reportDir = resolve(EXTENSION_ROOT, 'test-results', 'ci')
  mkdirSync(reportDir, { recursive: true })
  const report = verifyChrome108Dist(distDir)
  writeFileSync(resolve(reportDir, 'dist-chrome108-report.json'), `${JSON.stringify(report, null, 2)}\n`)
  for (const note of report.records) console.log(`  · ${note}`)
  if (!report.ok) {
    for (const problem of report.problems) console.error(`✗ ${problem}`)
    console.error(`Chrome 108 兼容校验失败：${report.problems.length} 个问题。`)
    process.exit(1)
  }
  console.log(
    `Chrome 108 兼容校验通过（检查 ${report.checkedFiles} 个 JS 文件，minimum_chrome_version=${report.minimumChromeVersion}）。`,
  )
}
