import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { scanProjectDependencies } from '../architecture-check.mjs'
import { assertWithinRoot, scanTextForSensitivePatterns, toPosixPath } from './ocean-privacy.mjs'
import { classifySystemFromHost, normalizePathTemplate } from './ocean-schema.mjs'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const { parse: parseSfc } = require('vue/compiler-sfc')

const SAFE_QUERY_ACTION_KEYS = ['Call', 'call', 'funcCode', 'FuncCode']
const ROUTE_QUERY_ACTION_DICT = [
  {
    host: 'exmail.qq.com',
    pathExact: '/cgi-bin/readmail',
    key: 't',
    values: new Set(['readmail', 'readmail_group', 'attach']),
  },
  {
    host: 'exmail.qq.com',
    pathExact: '/cgi-bin/mail_list',
    key: 's',
    values: new Set(['search', 'list', 'inbox', 'sent', 'draft']),
  },
  {
    pathSuffix: '.ashx',
    key: 'flag',
    values: new Set(['file', 'upload', 'download', 'image', 'attach']),
  },
]

const SAFE_ACTION_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,80}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PURE_NUMBER_RE = /^\d+(?:\.\d+)?$/
const LONG_DIGITS_RE = /^\d{6,}$/
const OPAQUE_TOKEN_RE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{24,}$/

function isSafeActionValue(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 80) return false
  if (!SAFE_ACTION_TOKEN_RE.test(trimmed)) return false
  if (UUID_RE.test(trimmed) || PURE_NUMBER_RE.test(trimmed) || LONG_DIGITS_RE.test(trimmed)) return false
  if (OPAQUE_TOKEN_RE.test(trimmed)) return false
  if (scanTextForSensitivePatterns(trimmed).length > 0) return false
  return true
}

function extractSafeQueryAction(parsedUrl, systemId) {
  const hostname = parsedUrl.hostname.toLowerCase().replace(/\.+$/, '')
  const pathname = parsedUrl.pathname.toLowerCase()
  const isKnownSystem = Boolean(systemId && !systemId.startsWith('external:'))
  if (isKnownSystem || pathname.endsWith('.ashx')) {
    for (const key of SAFE_QUERY_ACTION_KEYS) {
      const val = parsedUrl.searchParams.get(key)
      if (isSafeActionValue(val)) return val.trim()
    }
  }
  for (const rule of ROUTE_QUERY_ACTION_DICT) {
    if (rule.host && hostname !== rule.host) continue
    if (rule.pathExact && pathname !== rule.pathExact) continue
    if (rule.pathSuffix && !pathname.endsWith(rule.pathSuffix)) continue
    const val = parsedUrl.searchParams.get(rule.key)
    if (isSafeActionValue(val) && rule.values.has(val.trim().toLowerCase())) {
      return val.trim()
    }
  }
  return ''
}

function isParserFile(relPath) {
  return /(?:parser|pdf|laws|docx|extract|xml|xlsx)/i.test(relPath) && !relPath.endsWith('.vue')
}

function isRuleFile(relPath) {
  return /(?:^|\/)rules\/|(?:^|\/)mail\/(?:planner|assemble|bill-detector|deduplicate)\.ts$/i.test(relPath)
}

function inferProcessBoundary(relPath) {
  if (relPath.startsWith('background/')) return 'service-worker'
  if (relPath.startsWith('content/')) return 'content-script'
  if (relPath.startsWith('floating/')) return 'content-script'
  if (relPath.startsWith('app/') || relPath.startsWith('popup/') || relPath.startsWith('shell/')) return 'extension-page'
  if (relPath.includes('page-world')) return 'page-world'
  return 'shared-runtime'
}

function scriptKindForLang(lang) {
  switch (String(lang ?? 'ts').toLowerCase()) {
    case 'tsx':
      return ts.ScriptKind.TSX
    case 'jsx':
      return ts.ScriptKind.JSX
    case 'js':
    case 'mjs':
    case 'cjs':
      return ts.ScriptKind.JS
    default:
      return ts.ScriptKind.TS
  }
}

function langForFile(relPath) {
  if (relPath.endsWith('.tsx')) return 'tsx'
  if (relPath.endsWith('.jsx')) return 'jsx'
  if (/\.[cm]?js$/.test(relPath)) return 'js'
  return 'ts'
}

function getScriptBlocks(filePath, source, parseFailures) {
  if (!filePath.endsWith('.vue')) {
    return [{ content: source, lineOffset: 0, lang: langForFile(filePath) }]
  }
  const { descriptor, errors } = parseSfc(source)
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0]
    const line = first?.loc?.start?.line ?? 1
    parseFailures.push({
      file: filePath,
      line,
      code: 'SFC_PARSE_ERROR',
      reason: String(first?.message ?? 'Vue SFC parse error').slice(0, 200),
    })
  }
  const blocks = []
  for (const block of [descriptor.script, descriptor.scriptSetup]) {
    if (!block || block.src) continue
    blocks.push({
      content: block.content,
      lineOffset: block.loc.start.line - 1,
      lang: block.lang ?? 'ts',
    })
  }
  return blocks
}

function getLine(sf, node, lineOffset) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 + lineOffset
}

function isConditionalNode(node) {
  return (
    ts.isIfStatement(node) ||
    ts.isSwitchStatement(node) ||
    ts.isConditionalExpression(node) ||
    (ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken))
  )
}

function collectBindingNames(binding, out) {
  if (ts.isIdentifier(binding)) out.add(binding.text)
  else if (ts.isObjectBindingPattern(binding)) {
    for (const el of binding.elements) collectBindingNames(el.name, out)
  } else if (ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
    }
  }
}

function collectBindingNodes(binding, out) {
  if (ts.isIdentifier(binding)) out.push(binding)
  else if (ts.isObjectBindingPattern(binding)) {
    for (const el of binding.elements) collectBindingNodes(el.name, out)
  } else if (ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNodes(el.name, out)
    }
  }
}

function hasDefaultModifier(stmt) {
  return Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword))
}

function hasExportModifier(stmt) {
  return Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
}

function collectExportInfo(file, sf, isVue = false) {
  const exportedSymbols = []
  const exportDeclLines = new Map()
  const localDeclLines = new Map()
  const reExports = []
  const stringConsts = new Map()
  const localImports = new Map() // localName -> { specifier, importedName, isTypeOnly, isNamespace, line }
  const starReExports = []
  const topLevelDecls = new Set()
  let hasDefaultExport = isVue

  const declLineOf = node => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const isExported = hasExportModifier(stmt)
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, topLevelDecls)
        if (ts.isIdentifier(decl.name) && decl.initializer && ts.isStringLiteralLike(decl.initializer)) {
          stringConsts.set(decl.name.text, decl.initializer.text)
        }
        const nodes = []
        collectBindingNodes(decl.name, nodes)
        for (const idNode of nodes) {
          const line = declLineOf(idNode)
          if (!localDeclLines.has(idNode.text)) localDeclLines.set(idNode.text, line)
          if (isExported) {
            exportedSymbols.push(idNode.text)
            if (!exportDeclLines.has(idNode.text)) exportDeclLines.set(idNode.text, line)
          }
        }
      }
    } else if (ts.isFunctionDeclaration(stmt)) {
      if (stmt.name) {
        topLevelDecls.add(stmt.name.text)
        const line = declLineOf(stmt.name)
        if (!localDeclLines.has(stmt.name.text)) localDeclLines.set(stmt.name.text, line)
        if (hasExportModifier(stmt)) {
          exportedSymbols.push(stmt.name.text)
          if (!exportDeclLines.has(stmt.name.text)) exportDeclLines.set(stmt.name.text, line)
        }
      }
      if (hasExportModifier(stmt) && hasDefaultModifier(stmt)) hasDefaultExport = true
    } else if (ts.isClassDeclaration(stmt)) {
      if (stmt.name) {
        topLevelDecls.add(stmt.name.text)
        const line = declLineOf(stmt.name)
        if (!localDeclLines.has(stmt.name.text)) localDeclLines.set(stmt.name.text, line)
        if (hasExportModifier(stmt)) {
          exportedSymbols.push(stmt.name.text)
          if (!exportDeclLines.has(stmt.name.text)) exportDeclLines.set(stmt.name.text, line)
        }
      }
      if (hasExportModifier(stmt) && hasDefaultModifier(stmt)) hasDefaultExport = true
    } else if (ts.isEnumDeclaration(stmt)) {
      if (stmt.name) {
        topLevelDecls.add(stmt.name.text)
        const line = declLineOf(stmt.name)
        if (!localDeclLines.has(stmt.name.text)) localDeclLines.set(stmt.name.text, line)
        if (hasExportModifier(stmt)) {
          exportedSymbols.push(stmt.name.text)
          if (!exportDeclLines.has(stmt.name.text)) exportDeclLines.set(stmt.name.text, line)
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      hasDefaultExport = true
    } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1
      const clause = stmt.importClause
      if (!clause) continue
      const stmtTypeOnly = Boolean(clause.isTypeOnly)
      if (clause.name) {
        localImports.set(clause.name.text, { specifier: spec, importedName: 'default', isTypeOnly: stmtTypeOnly, isNamespace: false, line })
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          localImports.set(clause.namedBindings.name.text, {
            specifier: spec,
            importedName: '*',
            isTypeOnly: stmtTypeOnly,
            isNamespace: true,
            line,
          })
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const isTypeOnly = stmtTypeOnly || Boolean(el.isTypeOnly)
            const importedName = el.propertyName ? el.propertyName.text : el.name.text
            localImports.set(el.name.text, { specifier: spec, importedName, isTypeOnly, isNamespace: false, line })
          }
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      if (stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text
        if (!stmt.exportClause) {
          starReExports.push(spec)
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            if (el.isTypeOnly) continue
            const orig = el.propertyName ? el.propertyName.text : el.name.text
            const exported = el.name.text
            if (exported === 'default') hasDefaultExport = true
            reExports.push({ exportedName: exported, originalName: orig, specifier: spec })
            exportedSymbols.push(exported)
          }
        }
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue
          const localName = el.propertyName ? el.propertyName.text : el.name.text
          const exported = el.name.text
          if (exported === 'default') hasDefaultExport = true
          exportedSymbols.push(exported)
          const line = localDeclLines.get(localName) ?? declLineOf(el)
          if (!exportDeclLines.has(exported)) exportDeclLines.set(exported, line)
        }
      }
    }
  }

  return { file, exportedSymbols, exportDeclLines, hasDefaultExport, reExports, starReExports, stringConsts, localImports, topLevelDecls }
}

function buildShadowedSet(node, parentShadows) {
  const next = new Set(parentShadows)
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  ) {
    for (const param of node.parameters) {
      collectBindingNames(param.name, next)
    }
  }
  if (ts.isBlock(node)) {
    for (const stmt of node.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          collectBindingNames(decl.name, next)
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        next.add(stmt.name.text)
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        next.add(stmt.name.text)
      }
    }
  }
  if (ts.isVariableDeclaration(node)) {
    collectBindingNames(node.name, next)
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    collectBindingNames(node.variableDeclaration.name, next)
  }
  return next
}

function isDirectSendCall(callee, shadowed) {
  if (ts.isIdentifier(callee) && callee.text === 'sendToBackground' && !shadowed.has('sendToBackground')) {
    return { kind: 'sendToBackground', argIndex: 0 }
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === 'sendMessage' &&
    ts.isPropertyAccessExpression(callee.expression) &&
    ts.isIdentifier(callee.expression.expression) &&
    callee.expression.expression.text === 'chrome' &&
    ts.isIdentifier(callee.expression.name)
  ) {
    if (callee.expression.name.text === 'runtime') {
      return { kind: 'chrome.runtime.sendMessage', argIndex: 0 }
    }
    if (callee.expression.name.text === 'tabs') {
      return { kind: 'chrome.tabs.sendMessage', argIndex: 1 }
    }
  }
  return null
}

function findLocalSenderWrappers(sf) {
  const wrappers = new Set()
  const inspectBody = (fnName, paramName, body) => {
    if (!fnName || !paramName || !body) return
    let forwards = false
    const walk = node => {
      if (forwards) return
      if (ts.isCallExpression(node)) {
        const direct = isDirectSendCall(node.expression, new Set())
        if (direct) {
          const arg = node.arguments[direct.argIndex]
          if (arg && ts.isIdentifier(arg) && arg.text === paramName) {
            forwards = true
            return
          }
        }
      }
      ts.forEachChild(node, walk)
    }
    walk(body)
    if (forwards) wrappers.add(fnName)
  }

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.parameters.length > 0 && stmt.body) {
      const p0 = stmt.parameters[0].name
      if (ts.isIdentifier(p0)) inspectBody(stmt.name.text, p0.text, stmt.body)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) &&
          decl.initializer.parameters.length > 0
        ) {
          const p0 = decl.initializer.parameters[0].name
          if (ts.isIdentifier(p0)) inspectBody(decl.name.text, p0.text, decl.initializer.body)
        }
      }
    }
  }
  return wrappers
}

function collectObjectConstBindings(sf) {
  const map = new Map()
  const walk = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (ts.isObjectLiteralExpression(node.initializer)) {
        map.set(node.name.text, node.initializer)
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return map
}

function getPropertyAssignment(objLit, keyName) {
  if (!objLit || !ts.isObjectLiteralExpression(objLit)) return undefined
  for (const prop of objLit.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : null
      if (name === keyName) return prop.initializer
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === keyName) {
      return prop.name
    }
  }
  return undefined
}

function hasObjectSpread(objLit) {
  return Boolean(objLit && ts.isObjectLiteralExpression(objLit) && objLit.properties.some(ts.isSpreadAssignment))
}

function extractMessageTypeFromExpr(expr, sf) {
  if (!expr) return null
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'MessageType'
  ) {
    return { key: expr.name.text, fromEnum: true }
  }
  if (ts.isStringLiteralLike(expr)) {
    const cleaned = expr.text.trim()
    if (/^[A-Za-z0-9_.-]+$/.test(cleaned)) {
      return { key: cleaned.replace(/^MessageType\./, ''), fromEnum: false }
    }
  }
  void sf
  return null
}

function extractPayloadAction(objLit, sf) {
  const payloadExpr = getPropertyAssignment(objLit, 'payload')
  if (!payloadExpr || !ts.isObjectLiteralExpression(payloadExpr)) return ''
  const actionExpr = getPropertyAssignment(payloadExpr, 'action')
  if (actionExpr && ts.isStringLiteralLike(actionExpr)) {
    return actionExpr.text.trim()
  }
  void sf
  return ''
}

function isResultOrControlMessage(msgKey) {
  return msgKey === 'Error' || msgKey === 'Pong' || msgKey.endsWith('Result')
}

export function extractStaticSemantics(extensionRoot, options = {}) {
  const startMs = performance.now()
  const repoRoot = resolve(options.repoRoot ?? join(extensionRoot, '..'))
  const scanOptions = { repoRoot }
  if (Array.isArray(options.allowedRelFiles)) {
    scanOptions.allowedRelFiles = options.allowedRelFiles
  }
  const baseInventory = scanProjectDependencies(extensionRoot, scanOptions)
  const srcRoot = join(extensionRoot, 'src')

  const edgeTargetMap = new Map()
  for (const edge of baseInventory.edges) {
    if (edge.to) {
      edgeTargetMap.set(`${edge.from}|${edge.specifier}`, edge.to)
    }
  }

  const moduleMeta = new Map()
  const stringConstsByFile = new Map()
  const calls = []
  const bridgeCalls = []
  const httpOps = []
  const unresolved = []
  const toolPageBindings = new Map()
  const workflowEntryBindings = new Map()
  let catalogDefaultEntry = null
  const catalogBranchBindings = new Map()
  const messageTypesDispatched = []
  const messageHandlers = []
  const channelDispatches = []
  const channelHandlers = []
  const backgroundHandlers = []
  const walUsages = []
  const parseFailures = []
  const failedFilesSet = new Set()

  // Pass 1: collect exports, re-exports, imports, string constants, and syntax/SFC diagnostics
  for (const item of baseInventory.files) {
    const rel = item.file
    const abs = join(srcRoot, rel)
    if (!existsSync(abs)) continue
    try {
      assertWithinRoot(repoRoot, abs)
    } catch (err) {
      failedFilesSet.add(rel)
      parseFailures.push({
        file: rel,
        line: 1,
        code: 'BOUNDARY_VIOLATION',
        reason: err instanceof Error ? err.message : 'outside_root',
      })
      continue
    }
    let source
    try {
      source = readFileSync(abs, 'utf8')
    } catch (err) {
      failedFilesSet.add(rel)
      parseFailures.push({
        file: rel,
        line: 1,
        code: 'SOURCE_READ_ERROR',
        reason: err instanceof Error ? err.message : 'read_failed',
      })
      continue
    }
    const beforeSfcFail = parseFailures.length
    const blocks = getScriptBlocks(rel, source, parseFailures)
    if (parseFailures.length > beforeSfcFail) {
      failedFilesSet.add(rel)
    }

    const merged = {
      file: rel,
      exportedSymbols: new Set(),
      exportDeclLines: new Map(),
      hasDefaultExport: rel.endsWith('.vue'),
      reExports: [],
      starReExports: [],
      stringConsts: new Map(),
      localImports: new Map(),
      topLevelDecls: new Set(),
      blocks: [],
    }
    for (const block of blocks) {
      const sf = ts.createSourceFile(
        `${rel}.${block.lang}`,
        block.content,
        ts.ScriptTarget.Latest,
        true,
        scriptKindForLang(block.lang),
      )
      const diags = sf.parseDiagnostics ?? []
      if (diags.length > 0) {
        const first = diags[0]
        const pos = typeof first.start === 'number' ? first.start : 0
        const diagLine = sf.getLineAndCharacterOfPosition(pos).line + 1 + block.lineOffset
        const msg = ts.flattenDiagnosticMessageText(first.messageText, ' ').slice(0, 200)
        failedFilesSet.add(rel)
        parseFailures.push({
          file: rel,
          line: diagLine,
          code: 'SYNTAX_PARSE_ERROR',
          reason: msg,
        })
        continue
      }
      merged.blocks.push({ ...block, sf })
      const info = collectExportInfo(rel, sf, rel.endsWith('.vue'))
      if (info.hasDefaultExport) merged.hasDefaultExport = true
      for (const s of info.exportedSymbols) merged.exportedSymbols.add(s)
      for (const [sym, declLine] of info.exportDeclLines.entries()) {
        if (!merged.exportDeclLines.has(sym)) {
          merged.exportDeclLines.set(sym, declLine + block.lineOffset)
        }
      }
      for (const r of info.reExports) merged.reExports.push(r)
      for (const s of info.starReExports) merged.starReExports.push(s)
      for (const d of info.topLevelDecls) merged.topLevelDecls.add(d)
      for (const [k, v] of info.stringConsts.entries()) merged.stringConsts.set(k, v)
      for (const [k, v] of info.localImports.entries()) {
        merged.localImports.set(k, { ...v, line: v.line + block.lineOffset })
      }
    }
    moduleMeta.set(rel, merged)
    stringConstsByFile.set(rel, merged.stringConsts)
  }

  // Exact symbol resolution through barrels & star re-exports without guessing first candidate.
  function resolveSymbolTarget(fromFile, specifier, symbolName, visited = new Set()) {
    const visitKey = `${fromFile}|${specifier}|${symbolName}`
    if (visited.has(visitKey)) {
      return { found: false, external: false, targetFile: null, symbol: symbolName }
    }
    visited.add(visitKey)
    const targetFile = edgeTargetMap.get(`${fromFile}|${specifier}`) ?? null
    if (!targetFile) {
      const isInternal = specifier.startsWith('.') || specifier.startsWith('@/')
      return { found: false, external: !isInternal, targetFile: null, symbol: symbolName }
    }
    const meta = moduleMeta.get(targetFile)
    if (!meta) {
      return { found: false, external: false, targetFile: null, symbol: symbolName }
    }

    const namedRe = meta.reExports.find(r => r.exportedName === symbolName)
    if (namedRe) {
      return resolveSymbolTarget(targetFile, namedRe.specifier, namedRe.originalName, visited)
    }
    if (
      meta.exportedSymbols.has(symbolName) ||
      (symbolName === 'default' && meta.hasDefaultExport) ||
      symbolName === '*'
    ) {
      return { found: true, external: false, targetFile, symbol: symbolName }
    }

    if (meta.starReExports.length > 0) {
      const hits = new Map()
      let ambiguousHits = null
      for (const starSpec of meta.starReExports) {
        const branchVisited = new Set(visited)
        const res = resolveSymbolTarget(targetFile, starSpec, symbolName, branchVisited)
        if (res.ambiguous) {
          ambiguousHits = res.candidates ?? []
          break
        }
        if (res.found && res.targetFile) {
          hits.set(`${res.targetFile}#${res.symbol}`, res)
        }
      }
      if (ambiguousHits) {
        return { found: false, external: false, targetFile: null, symbol: symbolName, ambiguous: true, candidates: ambiguousHits }
      }
      if (hits.size === 1) {
        return hits.values().next().value
      }
      if (hits.size > 1) {
        return {
          found: false,
          external: false,
          targetFile: null,
          symbol: symbolName,
          ambiguous: true,
          candidates: [...hits.keys()].sort(),
        }
      }
    }

    return { found: false, external: false, targetFile: null, symbol: symbolName }
  }

  function resolveStringExpr(relFile, expr) {
    if (!expr) return null
    if (ts.isStringLiteralLike(expr)) return expr.text
    if (ts.isIdentifier(expr)) {
      const local = stringConstsByFile.get(relFile)?.get(expr.text)
      if (local !== undefined) return local
      const imp = moduleMeta.get(relFile)?.localImports.get(expr.text)
      if (imp && !imp.isTypeOnly) {
        const resolved = resolveSymbolTarget(relFile, imp.specifier, imp.importedName)
        if (resolved.found && resolved.targetFile) {
          return stringConstsByFile.get(resolved.targetFile)?.get(resolved.symbol) ?? null
        }
      }
    }
    return null
  }

  function resolveChannelConst(relFile, identName) {
    if (!/^[A-Z0-9_]+_CHANNEL$/.test(identName)) return null
    const local = stringConstsByFile.get(relFile)?.get(identName)
    if (local !== undefined) return local
    const imp = moduleMeta.get(relFile)?.localImports.get(identName)
    if (imp && !imp.isTypeOnly) {
      const resolved = resolveSymbolTarget(relFile, imp.specifier, imp.importedName)
      if (resolved.found && resolved.targetFile) {
        return stringConstsByFile.get(resolved.targetFile)?.get(resolved.symbol) ?? null
      }
    }
    return null
  }

  // Pass 1b: Build exact background handler routing tables from message-registry.ts & background/index.ts
  const channelDepMap = new Map() // channelValue -> { depName, channelConst, line }
  const depTargetMap = new Map() // depName -> Map<file#symbol, { file, symbol, declLine }>
  const appHandlerLines = new Map() // msgKey -> { file, symbol, line }

  const regMeta = moduleMeta.get('background/message-registry.ts')
  if (regMeta) {
    for (const block of regMeta.blocks) {
      const sf = block.sf

      const walkRegistry = node => {
        // Channel entries inside createChannelHandlers: { channel: X_CHANNEL, handle(...) { ... deps.handleY(...) } }
        if (ts.isObjectLiteralExpression(node)) {
          const chExpr = getPropertyAssignment(node, 'channel')
          if (chExpr && ts.isIdentifier(chExpr)) {
            const channelValue = resolveChannelConst('background/message-registry.ts', chExpr.text)
            if (channelValue) {
              const handleMethod = node.properties.find(
                p => (ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p)) && ts.isIdentifier(p.name) && p.name.text === 'handle',
              )
              if (handleMethod) {
                const depsCalled = new Set()
                const findDepCalls = inner => {
                  if (
                    ts.isPropertyAccessExpression(inner) &&
                    ts.isIdentifier(inner.expression) &&
                    inner.expression.text === 'deps'
                  ) {
                    depsCalled.add(inner.name.text)
                  }
                  ts.forEachChild(inner, findDepCalls)
                }
                findDepCalls(handleMethod)
                for (const depName of depsCalled) {
                  if (depName === 'connectionReady') continue
                  channelDepMap.set(channelValue, {
                    depName,
                    channelConst: chExpr.text,
                    line: getLine(sf, chExpr, block.lineOffset),
                  })
                  break
                }
              }
            }
          }
        }

        // App handlers inside createAppMessageHandlers: const <name>Handler = { ... canHandle: ... MessageType.X ... }
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text.endsWith('Handler') &&
          node.initializer &&
          ts.isObjectLiteralExpression(node.initializer)
        ) {
          const handlerName = node.name.text
          const canHandleProp = node.initializer.properties.find(
            p => (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && ts.isIdentifier(p.name) && p.name.text === 'canHandle',
          )
          if (canHandleProp) {
            const findMsgTypes = inner => {
              if (
                ts.isPropertyAccessExpression(inner) &&
                ts.isIdentifier(inner.expression) &&
                inner.expression.text === 'MessageType'
              ) {
                const key = inner.name.text
                if (!isResultOrControlMessage(key)) {
                  appHandlerLines.set(key, {
                    file: 'background/message-registry.ts',
                    handlerSymbol: `handler:${handlerName}`,
                    line: getLine(sf, inner, block.lineOffset),
                  })
                }
              }
              ts.forEachChild(inner, findMsgTypes)
            }
            findMsgTypes(canHandleProp)
          }
        }

        // AUTHORITY_WRITES / AUTHORITY_READS sets
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          (node.name.text === 'AUTHORITY_WRITES' || node.name.text === 'AUTHORITY_READS') &&
          node.initializer &&
          ts.isNewExpression(node.initializer)
        ) {
          const findAuthTypes = inner => {
            if (
              ts.isPropertyAccessExpression(inner) &&
              ts.isIdentifier(inner.expression) &&
              inner.expression.text === 'MessageType'
            ) {
              const key = inner.name.text
              if (!isResultOrControlMessage(key)) {
                appHandlerLines.set(key, {
                  file: 'background/message-registry.ts',
                  handlerSymbol: 'handler:authorityHandler',
                  line: getLine(sf, inner, block.lineOffset),
                })
              }
            }
            ts.forEachChild(inner, findAuthTypes)
          }
          findAuthTypes(node.initializer)
        }

        ts.forEachChild(node, walkRegistry)
      }
      walkRegistry(sf)
    }
  }

  const bgIndexMeta = moduleMeta.get('background/index.ts')
  if (bgIndexMeta) {
    const localHandlerFactories = new Map() // localHandlerVar -> Map<file#symbol, { file, symbol, declLine }>
    const mergeTargets = (dest, src) => {
      for (const [k, v] of src.entries()) {
        if (!dest.has(k)) dest.set(k, v)
      }
    }
    const resolveCalleeToTargets = expr => {
      const targets = new Map()
      if (!expr) return targets
      if (ts.isIdentifier(expr)) {
        const directImp = bgIndexMeta.localImports.get(expr.text)
        if (directImp && !directImp.isTypeOnly) {
          const resolved = resolveSymbolTarget('background/index.ts', directImp.specifier, directImp.importedName)
          if (resolved.found && resolved.targetFile) {
            const declLine = moduleMeta.get(resolved.targetFile)?.exportDeclLines?.get(resolved.symbol) ?? null
            targets.set(`${resolved.targetFile}#${resolved.symbol}`, {
              file: resolved.targetFile,
              symbol: resolved.symbol,
              declLine,
            })
          }
        }
        const factoryTargets = localHandlerFactories.get(expr.text)
        if (factoryTargets) mergeTargets(targets, factoryTargets)
      }
      return targets
    }

    for (const block of bgIndexMeta.blocks) {
      const sf = block.sf

      // First pass: local factory bindings: const handleX = createXHandler(...)
      for (const stmt of sf.statements) {
        if (!ts.isVariableStatement(stmt)) continue
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer && ts.isCallExpression(decl.initializer)) {
            const targets = resolveCalleeToTargets(decl.initializer.expression)
            if (targets.size > 0) {
              localHandlerFactories.set(decl.name.text, targets)
            }
          }
        }
      }

      // Second pass: createBackgroundMessageRegistry({ ... })
      const walkBgIndex = node => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'createBackgroundMessageRegistry' &&
          node.arguments[0] &&
          ts.isObjectLiteralExpression(node.arguments[0])
        ) {
          for (const prop of node.arguments[0].properties) {
            if (ts.isShorthandPropertyAssignment(prop)) {
              const name = prop.name.text
              const targets = resolveCalleeToTargets(prop.name)
              if (targets.size > 0) depTargetMap.set(name, targets)
            } else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
              const name = prop.name.text
              const targets = new Map()
              if (ts.isIdentifier(prop.initializer)) {
                mergeTargets(targets, resolveCalleeToTargets(prop.initializer))
              } else {
                const walkInit = inner => {
                  if (
                    ts.isCallExpression(inner) &&
                    ts.isIdentifier(inner.expression) &&
                    (/^handle[A-Z]/.test(inner.expression.text) || localHandlerFactories.has(inner.expression.text))
                  ) {
                    mergeTargets(targets, resolveCalleeToTargets(inner.expression))
                  }
                  ts.forEachChild(inner, walkInit)
                }
                walkInit(prop.initializer)
              }
              if (targets.size > 0) depTargetMap.set(name, targets)
            }
          }
        }
        ts.forEachChild(node, walkBgIndex)
      }
      walkBgIndex(sf)
    }
  }

  for (const [channelValue, info] of channelDepMap.entries()) {
    const targets = depTargetMap.get(info.depName)
    if (targets && targets.size > 0) {
      for (const target of targets.values()) {
        channelHandlers.push({
          file: target.file,
          declSymbol: target.symbol,
          line: target.declLine,
          registrationFile: 'background/message-registry.ts',
          registrationSymbol: info.channelConst,
          registrationLine: info.line,
          channelConst: info.channelConst,
          channelValue,
          usesPageWorld: target.file.includes('page-world'),
        })
      }
    } else {
      channelHandlers.push({
        file: 'background/message-registry.ts',
        handlerSymbol: `channel:${info.depName}`,
        declSymbol: info.channelConst,
        line: info.line,
        channelConst: info.channelConst,
        channelValue,
        usesPageWorld: false,
      })
    }
  }

  for (const [msgKey, info] of appHandlerLines.entries()) {
    const targets = msgKey === 'AgentChat' ? depTargetMap.get('agentChat') : null
    if (targets && targets.size === 1) {
      const target = [...targets.values()][0]
      messageHandlers.push({
        file: target.file,
        declSymbol: target.symbol,
        line: target.declLine,
        registrationFile: info.file,
        registrationSymbol: `MessageType.${msgKey}`,
        registrationLine: info.line,
        messageType: msgKey,
      })
    } else {
      messageHandlers.push({
        file: info.file,
        handlerSymbol: info.handlerSymbol,
        declSymbol: `MessageType.${msgKey}`,
        line: info.line,
        messageType: msgKey,
      })
    }
  }

  // Pass 2: extract calls, real bridge dispatches, channel dispatches/handlers, HTTP ops, unresolved
  for (const [rel, meta] of moduleMeta.entries()) {
    const isWorkflowPage = rel === 'app/pages/WorkflowPage.vue'
    const isBgFile = rel.startsWith('background/')
    const isBgRegistry = rel === 'background/message-registry.ts' || rel === 'background/index.ts'
    const isBgHandlerFile = isBgRegistry
    const isFullPageBridge = rel === 'app/services/full-page-bridge.ts'
    const isContentIndex = rel === 'content/index.ts'
    const processBoundary = inferProcessBoundary(rel)

    for (const block of meta.blocks) {
      const sf = block.sf
      const bridgeVarNames = new Set()
      const localSendWrappers = findLocalSenderWrappers(sf)
      const objectConstBindings = collectObjectConstBindings(sf)

      const resolveObjArg = arg => {
        if (!arg) return null
        if (ts.isObjectLiteralExpression(arg)) return arg
        if (ts.isIdentifier(arg)) return objectConstBindings.get(arg.text) ?? null
        return null
      }

      const recordDispatchFromObject = (objLit, line, isBridgeCall) => {
        if (!objLit) return
        const typeExpr = getPropertyAssignment(objLit, 'type')
        if (typeExpr) {
          const msgInfo = extractMessageTypeFromExpr(typeExpr, sf)
          if (msgInfo && (msgInfo.fromEnum || isBridgeCall)) {
            const msgKey = msgInfo.key
            if (!isResultOrControlMessage(msgKey)) {
              const payloadAction = extractPayloadAction(objLit, sf)
              if (isFullPageBridge && msgKey === 'Workspace') {
                if (payloadAction && payloadAction !== 'forward') {
                  messageTypesDispatched.push({
                    fromFile: rel,
                    messageType: `Workspace:${payloadAction}`,
                    line,
                    boundary: processBoundary,
                  })
                }
              } else {
                messageTypesDispatched.push({
                  fromFile: rel,
                  messageType: msgKey,
                  line,
                  boundary: processBoundary,
                })
              }
            }
          }
        }
        if (!isBgFile) {
          const chExpr = getPropertyAssignment(objLit, 'channel')
          if (chExpr && ts.isIdentifier(chExpr)) {
            const channelValue = resolveChannelConst(rel, chExpr.text)
            if (channelValue) {
              channelDispatches.push({
                fromFile: rel,
                channelConst: chExpr.text,
                channelValue,
                line,
                boundary: processBoundary,
              })
            }
          }
        }
      }

      function visit(node, shadowed, conditionalDepth, branchLabel) {
        const nextShadow = buildShadowedSet(node, shadowed)
        const condNow = isConditionalNode(node)
        const nextCondDepth = conditionalDepth + (condNow ? 1 : 0)
        const nextBranch = condNow
          ? ts.isIfStatement(node)
            ? 'conditional-branch'
            : ts.isSwitchStatement(node)
              ? 'switch-branch'
              : 'conditional-expr'
          : branchLabel

        // Content script message switch handlers: case MessageType.X:
        if (
          isContentIndex &&
          ts.isCaseClause(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'MessageType'
        ) {
          const msgKey = node.expression.name.text
          if (!isResultOrControlMessage(msgKey)) {
            messageHandlers.push({
              file: rel,
              handlerSymbol: `handle:${msgKey}`,
              declSymbol: `MessageType.${msgKey}`,
              messageType: msgKey,
              line: getLine(sf, node, block.lineOffset),
            })
          }
        }

        // Direct channel checks inside dedicated background handlers (excluding generic registry/index)
        if (
          isBgFile &&
          !isBgRegistry &&
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
        ) {
          const checkSide = (expr, other) => {
            if (
              ts.isPropertyAccessExpression(expr) &&
              expr.name.text === 'channel' &&
              ts.isIdentifier(other)
            ) {
              const channelConst = other.text
              const channelValue = resolveChannelConst(rel, channelConst)
              if (channelValue) {
                channelHandlers.push({
                  file: rel,
                  channelConst,
                  channelValue,
                  line: getLine(sf, node, block.lineOffset),
                  usesPageWorld: rel.includes('page-world'),
                })
              }
            }
          }
          checkSide(node.left, node.right)
          checkSide(node.right, node.left)
        }

        // Detect const foo = createWorkflowBridge(...)
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.initializer &&
          ts.isCallExpression(node.initializer) &&
          ts.isIdentifier(node.initializer.expression) &&
          node.initializer.expression.text === 'createWorkflowBridge'
        ) {
          bridgeVarNames.add(node.name.text)
        }

        // Non-literal dynamic import(expr)
        if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length > 0 &&
          !ts.isStringLiteralLike(node.arguments[0])
        ) {
          const line = getLine(sf, node, block.lineOffset)
          unresolved.push({
            code: 'UNRESOLVED_DYNAMIC_IMPORT',
            file: rel,
            line,
            reason: 'Non-literal dynamic import expression cannot be resolved statically',
          })
        }

        if (ts.isCallExpression(node)) {
          const line = getLine(sf, node, block.lineOffset)
          const callee = node.expression

          // 1) createWorkflowBridge(workflowIdExpr, modeExpr?)
          if (ts.isIdentifier(callee) && callee.text === 'createWorkflowBridge') {
            const rawWfId = resolveStringExpr(rel, node.arguments[0])
            const modeVal = resolveStringExpr(rel, node.arguments[1])
            if (rawWfId) {
              bridgeCalls.push({ fromFile: rel, rawWorkflowId: rawWfId, targetMode: modeVal ?? undefined, line })
            } else {
              unresolved.push({
                code: 'UNRESOLVED_BRIDGE_WORKFLOW_ID',
                file: rel,
                line,
                reason: 'createWorkflowBridge() workflowId argument is dynamic',
              })
            }
          }

          // 2a) <bridge>.request({ type: MessageType.X | '...' })
          if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'request') {
            const receiver = callee.expression
            const receiverIsBridge =
              (ts.isIdentifier(receiver) &&
                (bridgeVarNames.has(receiver.text) ||
                  receiver.text === 'b' ||
                  /bridge/i.test(receiver.text))) ||
              (ts.isPropertyAccessExpression(receiver) && /bridge/i.test(receiver.name.text))
            const objLit = resolveObjArg(node.arguments[0])
            recordDispatchFromObject(objLit, line, receiverIsBridge)
          }

          // 2b) sendToBackground / chrome.runtime.sendMessage / chrome.tabs.sendMessage
          const directSend = isDirectSendCall(callee, nextShadow)
          if (directSend) {
            const objLit = resolveObjArg(node.arguments[directSend.argIndex])
            recordDispatchFromObject(objLit, line, false)
          }

          // 2c) Same-file thin sender wrappers (e.g. sendRequest(payload) -> chrome.runtime.sendMessage(payload))
          if (ts.isIdentifier(callee) && localSendWrappers.has(callee.text) && !nextShadow.has(callee.text)) {
            const objLit = resolveObjArg(node.arguments[0])
            recordDispatchFromObject(objLit, line, false)
          }

          // 3) fetch(urlExpr, init?) — honor parameter, block, import, and top-level shadowing!
          if (
            ts.isIdentifier(callee) &&
            callee.text === 'fetch' &&
            !nextShadow.has('fetch') &&
            !meta.localImports.has('fetch') &&
            !meta.topLevelDecls.has('fetch')
          ) {
            const urlExpr = node.arguments[0]
            const urlStr = resolveStringExpr(rel, urlExpr)
            const initExpr = node.arguments[1]
            let method = 'GET'
            let methodResolved = true

            if (initExpr && !(ts.isIdentifier(initExpr) && initExpr.text === 'undefined')) {
              if (!ts.isObjectLiteralExpression(initExpr)) {
                methodResolved = false
              } else {
                const mExpr = getPropertyAssignment(initExpr, 'method')
                if (mExpr !== undefined) {
                  const mVal = resolveStringExpr(rel, mExpr)
                  if (mVal && mVal.trim()) {
                    method = mVal.trim().toUpperCase()
                  } else {
                    methodResolved = false
                  }
                } else if (hasObjectSpread(initExpr)) {
                  methodResolved = false
                }
              }
            }

            if (!urlStr) {
              unresolved.push({
                code: 'UNRESOLVED_HTTP_TARGET',
                file: rel,
                line,
                reason: 'Dynamic fetch() URL expression cannot be resolved statically',
              })
            } else if (!methodResolved) {
              unresolved.push({
                code: 'UNRESOLVED_HTTP_METHOD',
                file: rel,
                line,
                reason: 'Dynamic fetch() HTTP method cannot be resolved statically',
              })
            } else {
              try {
                const parsed = new URL(urlStr)
                const systemId = classifySystemFromHost(parsed.hostname, parsed.port)
                const pathTemplate = normalizePathTemplate(parsed.pathname)
                const action = extractSafeQueryAction(parsed, systemId)
                httpOps.push({
                  fromFile: rel,
                  line,
                  systemId,
                  method,
                  pathTemplate,
                  action,
                  transport: rel.startsWith('background/') ? 'sw-fetch' : rel.startsWith('content/') ? 'content-fetch' : 'ext-fetch',
                  conditional: nextCondDepth > 0,
                  branch: nextBranch || undefined,
                })
              } catch {
                unresolved.push({
                  code: 'UNRESOLVED_HTTP_TARGET',
                  file: rel,
                  line,
                  reason: 'fetch() URL literal could not be parsed as an absolute URL',
                })
              }
            }
          }

          // 4) Resolved direct call to an imported symbol (honoring local shadowing and exact re-export lookup!)
          if (ts.isIdentifier(callee) && !nextShadow.has(callee.text)) {
            const imp = meta.localImports.get(callee.text)
            if (imp && !imp.isTypeOnly) {
              const target = resolveSymbolTarget(rel, imp.specifier, imp.importedName)
              if (target.found && target.targetFile) {
                calls.push({
                  fromFile: rel,
                  toFile: target.targetFile,
                  symbol: target.symbol,
                  line,
                  conditional: nextCondDepth > 0,
                  branch: nextBranch || undefined,
                })
              } else if (!target.external) {
                unresolved.push({
                  code: target.ambiguous ? 'AMBIGUOUS_STAR_REEXPORT' : 'UNRESOLVED_SYMBOL_TARGET',
                  file: rel,
                  line,
                  reason: target.ambiguous
                    ? `Ambiguous re-export for symbol "${imp.importedName}"`
                    : `Could not resolve symbol "${imp.importedName}" from "${toPosixPath(imp.specifier)}"`,
                })
              }
            }
          }

          // 5) Namespace call ns.fn()
          if (
            ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            !nextShadow.has(callee.expression.text)
          ) {
            const imp = meta.localImports.get(callee.expression.text)
            if (imp && imp.isNamespace && !imp.isTypeOnly) {
              const target = resolveSymbolTarget(rel, imp.specifier, callee.name.text)
              if (target.found && target.targetFile) {
                calls.push({
                  fromFile: rel,
                  toFile: target.targetFile,
                  symbol: target.symbol,
                  line,
                  conditional: nextCondDepth > 0,
                  branch: nextBranch || undefined,
                })
              } else if (!target.external) {
                unresolved.push({
                  code: target.ambiguous ? 'AMBIGUOUS_STAR_REEXPORT' : 'UNRESOLVED_SYMBOL_TARGET',
                  file: rel,
                  line,
                  reason: target.ambiguous
                    ? `Ambiguous re-export for symbol "${callee.name.text}"`
                    : `Could not resolve namespace symbol "${callee.name.text}" from "${toPosixPath(imp.specifier)}"`,
                })
              }
            }
          }

          // 6) Record background handlers in message registry / index
          if (isBgHandlerFile && ts.isIdentifier(callee) && /^handle[A-Z]/.test(callee.text)) {
            backgroundHandlers.push({ file: rel, handler: callee.text, line })
          }

          // 7) Detect WorkflowWal / runWorkflowWrite
          if (ts.isIdentifier(callee) && (callee.text === 'runWorkflowWrite' || callee.text === 'workflowWriteStep')) {
            walUsages.push({ file: rel, symbol: callee.text, line })
          }
        }

        // Extract WorkflowPage.vue tool-target -> component mappings
        if (isWorkflowPage && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const text = node.initializer.getText(sf)
          const match = /import\(\s*['"]([^'"]+\.vue)['"]\s*\)/.exec(text)
          if (match) {
            const spec = match[1]
            const resolved = edgeTargetMap.get(`${rel}|${spec}`)
            if (resolved) {
              const compName = node.name.text
              const line = getLine(sf, node, block.lineOffset)
              toolPageBindings.set(compName, { file: resolved, line })
            }
          }
        }

        ts.forEachChild(node, child => visit(child, nextShadow, nextCondDepth, nextBranch))
      }

      visit(sf, new Set(), 0, '')
    }
  }

  // Record Workspace action handlers with AST-located branches (never placeholder line 1)
  const wsActions = new Set(
    messageTypesDispatched
      .filter(m => m.messageType.startsWith('Workspace:'))
      .map(m => m.messageType.slice('Workspace:'.length)),
  )
  const wsMeta = moduleMeta.get('background/workspace.ts')
  if (wsActions.size > 0 && wsMeta) {
    const workspaceActionLines = new Map()
    for (const block of wsMeta.blocks) {
      const sf = block.sf
      const walkWs = node => {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        ) {
          const checkActionEq = (propSide, litSide) => {
            if (
              ts.isPropertyAccessExpression(propSide) &&
              propSide.name.text === 'action' &&
              ts.isStringLiteralLike(litSide) &&
              !workspaceActionLines.has(litSide.text)
            ) {
              workspaceActionLines.set(litSide.text, getLine(sf, node, block.lineOffset))
            }
          }
          checkActionEq(node.left, node.right)
          checkActionEq(node.right, node.left)
        } else if (ts.isCaseClause(node) && ts.isStringLiteralLike(node.expression)) {
          if (!workspaceActionLines.has(node.expression.text)) {
            workspaceActionLines.set(node.expression.text, getLine(sf, node, block.lineOffset))
          }
        }
        ts.forEachChild(node, walkWs)
      }
      walkWs(sf)
    }
    const wsReg = appHandlerLines.get('Workspace') ?? null
    for (const action of wsActions) {
      const actionLine = workspaceActionLines.get(action) ?? null
      if (actionLine !== null) {
        messageHandlers.push({
          file: 'background/workspace.ts',
          handlerSymbol: `action:${action}`,
          declSymbol: action,
          line: actionLine,
          ...(wsReg
            ? {
                registrationFile: wsReg.file,
                registrationSymbol: 'MessageType.Workspace',
                registrationLine: wsReg.line,
              }
            : {}),
          messageType: `Workspace:${action}`,
        })
      } else {
        messageHandlers.push({
          file: wsReg ? wsReg.file : 'background/workspace.ts',
          handlerSymbol: `action:${action}`,
          line: null,
          ...(wsReg
            ? {
                registrationFile: wsReg.file,
                registrationSymbol: 'MessageType.Workspace',
                registrationLine: wsReg.line,
              }
            : {}),
          messageType: `Workspace:${action}`,
          degraded: true,
        })
        unresolved.push({
          code: 'UNRESOLVED_HANDLER_DECLARATION',
          file: 'background/workspace.ts',
          line: wsReg?.line ?? 1,
          reason: `Could not locate Workspace action handler branch for "${action}"`,
        })
      }
    }
  }

  // Pass 3: dynamically extract workflow entry bindings from Vue templates (zero hardcoding)
  const workflowPageAbs = join(srcRoot, 'app/pages/WorkflowPage.vue')
  if (existsSync(workflowPageAbs) && moduleMeta.has('app/pages/WorkflowPage.vue')) {
    try {
      assertWithinRoot(repoRoot, workflowPageAbs)
      const wfPageMeta = moduleMeta.get('app/pages/WorkflowPage.vue')
      const wfSource = readFileSync(workflowPageAbs, 'utf8')
      const { descriptor } = parseSfc(wfSource)
      const tpl = descriptor.template
      if (tpl && !tpl.src) {
        const tplContent = tpl.content
        const tplLineOffset = tpl.loc.start.line - 1
        const lineOfOffset = offset => tplLineOffset + tplContent.slice(0, offset).split('\n').length

        const workspaceRe = /<WorkflowWorkspace\b([\s\S]*?)>([\s\S]*?)<\/WorkflowWorkspace>/g
        for (const match of tplContent.matchAll(workspaceRe)) {
          const attrs = match[1] ?? ''
          const body = match[2] ?? ''
          const line = lineOfOffset(match.index ?? 0)
          const wfIdMatch = /workflow-id="([^"]+)"/.exec(attrs)
          const screenMatch = /:active="screen === '([^']+)'"/.exec(attrs)
          const wfId = wfIdMatch ? wfIdMatch[1] : null
          const screenId = screenMatch ? screenMatch[1] : null

          for (const tagMatch of body.matchAll(/<([A-Z][A-Za-z0-9]+)\b/g)) {
            const compName = tagMatch[1]
            if (toolPageBindings.has(compName)) {
              const bound = toolPageBindings.get(compName)
              const entry = { file: bound.file, line, component: compName }
              if (wfId && !wfId.includes('.')) workflowEntryBindings.set(wfId, entry)
              if (screenId) workflowEntryBindings.set(screenId, entry)
              break
            }
          }
        }

        const mailEntryMatch = /<WorkflowMailEntry\b/.exec(tplContent)
        if (mailEntryMatch) {
          const imp = wfPageMeta.localImports.get('WorkflowMailEntry')
          if (imp && !imp.isTypeOnly) {
            const resolved = edgeTargetMap.get(`app/pages/WorkflowPage.vue|${imp.specifier}`) ?? null
            if (resolved) {
              catalogDefaultEntry = {
                file: resolved,
                line: lineOfOffset(mailEntryMatch.index ?? 0),
                sourceFile: 'app/pages/WorkflowPage.vue',
              }
            }
          }
        }
      }
    } catch (err) {
      failedFilesSet.add('app/pages/WorkflowPage.vue')
      parseFailures.push({
        file: 'app/pages/WorkflowPage.vue',
        line: 1,
        code: 'BOUNDARY_VIOLATION',
        reason: err instanceof Error ? err.message : 'template_read_failed',
      })
    }
  }

  const mailEntryAbs = join(srcRoot, 'app/components/WorkflowMailEntry.vue')
  if (existsSync(mailEntryAbs) && moduleMeta.has('app/components/WorkflowMailEntry.vue')) {
    try {
      assertWithinRoot(repoRoot, mailEntryAbs)
      const meMeta = moduleMeta.get('app/components/WorkflowMailEntry.vue')
      const meSource = readFileSync(mailEntryAbs, 'utf8')
      const { descriptor } = parseSfc(meSource)
      const tpl = descriptor.template
      if (tpl && !tpl.src) {
        const tplContent = tpl.content
        const tplLineOffset = tpl.loc.start.line - 1
        const lineOfOffset = offset => tplLineOffset + tplContent.slice(0, offset).split('\n').length
        const branchRe = /<([A-Z][A-Za-z0-9]+)\s+v-(?:else-)?if="workflowId\s*===\s*([A-Za-z0-9_]+)"/g
        for (const match of tplContent.matchAll(branchRe)) {
          const compName = match[1]
          const idIdent = match[2]
          const line = lineOfOffset(match.index ?? 0)

          let resolvedWfId = stringConstsByFile.get('app/components/WorkflowMailEntry.vue')?.get(idIdent) ?? null
          if (resolvedWfId === null) {
            const idImp = meMeta.localImports.get(idIdent)
            if (idImp && !idImp.isTypeOnly) {
              const symTarget = resolveSymbolTarget('app/components/WorkflowMailEntry.vue', idImp.specifier, idImp.importedName)
              if (symTarget.found && symTarget.targetFile) {
                resolvedWfId = stringConstsByFile.get(symTarget.targetFile)?.get(symTarget.symbol) ?? null
              }
            }
          }

          const compImp = meMeta.localImports.get(compName)
          const compFile = compImp && !compImp.isTypeOnly
            ? (edgeTargetMap.get(`app/components/WorkflowMailEntry.vue|${compImp.specifier}`) ?? null)
            : null

          if (resolvedWfId && compFile) {
            catalogBranchBindings.set(resolvedWfId, {
              file: compFile,
              line,
              sourceFile: 'app/components/WorkflowMailEntry.vue',
              branch: `workflowId===${idIdent}`,
            })
          }
        }
      }
    } catch (err) {
      failedFilesSet.add('app/components/WorkflowMailEntry.vue')
      parseFailures.push({
        file: 'app/components/WorkflowMailEntry.vue',
        line: 1,
        code: 'BOUNDARY_VIOLATION',
        reason: err instanceof Error ? err.message : 'template_read_failed',
      })
    }
  }

  for (const u of baseInventory.unresolvedImports ?? []) {
    unresolved.push({
      code: 'UNRESOLVED_INTERNAL_IMPORT',
      file: u.from,
      line: u.line,
      reason: `Internal import specifier could not be resolved: ${toPosixPath(u.specifier)}`,
    })
  }

  const durationMs = Math.round((performance.now() - startMs) * 100) / 100
  return {
    baseInventory,
    moduleMeta,
    calls,
    bridgeCalls,
    httpOps,
    unresolved,
    toolPageBindings,
    workflowEntryBindings,
    catalogDefaultEntry,
    catalogBranchBindings,
    messageTypesDispatched,
    messageHandlers,
    channelDispatches,
    channelHandlers,
    backgroundHandlers,
    walUsages,
    parseFailures,
    failedFileCount: failedFilesSet.size,
    isParserFile,
    isRuleFile,
    inferProcessBoundary,
    resolveSymbolTarget,
    durationMs,
  }
}
