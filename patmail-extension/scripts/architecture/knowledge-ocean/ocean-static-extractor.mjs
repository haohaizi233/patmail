import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { scanProjectDependencies } from '../architecture-check.mjs'
import { toPosixPath } from './ocean-privacy.mjs'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const { parse: parseSfc } = require('vue/compiler-sfc')

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_ID_RE = /^[0-9a-f]{16,}$/i
const PATENT_NO_RE = /^(?:CN|PCT|US|EP|WO|JP|KR)\d{6,14}(?:\.\d|[A-Z]\d?)?$/i
const CN_APP_NO_RE = /^\d{8,14}(?:\.[\dX]|X)?$/i
const LONG_DIGITS_RE = /^\d{3,}$/
const DOC_FILE_EXT_RE = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|tar|gz|tiff?|jpe?g|png|gif|webp|bmp|csv|txt|xml|eml|msg)$/i
const NON_ASCII_RE = /[^\x20-\x7E]/

function normalizePathTemplate(rawPathname) {
  const parts = String(rawPathname || '/').split('/')
  const normalized = parts.map(seg => {
    if (!seg) return ''
    let decoded = seg
    try {
      decoded = decodeURIComponent(seg)
    } catch {
      decoded = seg
    }
    if (DOC_FILE_EXT_RE.test(decoded)) return ':file'
    if (
      UUID_RE.test(decoded) ||
      HEX_ID_RE.test(decoded) ||
      PATENT_NO_RE.test(decoded) ||
      CN_APP_NO_RE.test(decoded) ||
      LONG_DIGITS_RE.test(decoded)
    ) {
      return ':id'
    }
    if (NON_ASCII_RE.test(decoded)) return ':segment'
    return seg
  })
  const joined = normalized.join('/') || '/'
  return joined.length > 160 ? joined.slice(0, 160) : joined
}

function classifySystemFromUrl(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase()
  const port = parsedUrl.port
  if (host === '183.36.43.66' || host === 'd.hiseeip.com') return 'easy-large'
  if (host === '183.36.43.44' || host === 'z.hiseeip.com') return 'easy-sme'
  if (host === '11.139.66.114') return 'qihu360-oa'
  if (host === 'ipms.tcl.com') return 'tcl-ipms'
  if (host === 'ipms.midea.com') return 'midea-ipms'
  if (host === 'exmail.qq.com') return 'exmail'
  if (host === 'ip.pcl.ac.cn') return 'pengcheng-portal'
  if (host === 'cpquery.cponline.cnipa.gov.cn' || host.endsWith('.cnipa.gov.cn')) return 'cnipa'
  if (host.includes('wipo.int') || host.includes('ehague')) return 'wipo-ehague'
  if (host === '127.0.0.1' || host === 'localhost') return port ? `local-${port}` : 'local'
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return 'internal-ip-service'
  return `external:${host}`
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

function getScriptBlocks(filePath, source) {
  if (!filePath.endsWith('.vue')) {
    return [{ content: source, lineOffset: 0, lang: filePath.endsWith('.js') || filePath.endsWith('.mjs') ? 'js' : 'ts' }]
  }
  const { descriptor } = parseSfc(source)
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

function collectExportInfo(file, sf) {
  const exportedSymbols = []
  const reExports = []
  const stringConsts = new Map()
  const localImports = new Map() // localName -> { specifier, importedName, isTypeOnly, isNamespace, line }
  const starReExports = []

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const isExported = Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          if (decl.initializer && ts.isStringLiteralLike(decl.initializer)) {
            stringConsts.set(decl.name.text, decl.initializer.text)
          }
          if (isExported) {
            exportedSymbols.push(decl.name.text)
          }
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const isExported = Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
      if (isExported) exportedSymbols.push(stmt.name.text)
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const isExported = Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
      if (isExported) exportedSymbols.push(stmt.name.text)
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
            reExports.push({ exportedName: exported, originalName: orig, specifier: spec })
            exportedSymbols.push(exported)
          }
        }
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue
          exportedSymbols.push(el.name.text)
        }
      }
    }
  }

  return { file, exportedSymbols, reExports, starReExports, stringConsts, localImports }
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

export function extractStaticSemantics(extensionRoot) {
  const startMs = performance.now()
  const baseInventory = scanProjectDependencies(extensionRoot)
  const srcRoot = join(extensionRoot, 'src')

  // Map (fromFile, specifier) -> resolved target file from architecture-check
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

  // Pass 1: collect exports, re-exports, imports, and string constants
  for (const item of baseInventory.files) {
    const rel = item.file
    const abs = join(srcRoot, rel)
    if (!existsSync(abs)) continue
    let source
    try {
      source = readFileSync(abs, 'utf8')
    } catch (err) {
      parseFailures.push({ file: rel, reason: err instanceof Error ? err.message : 'read_failed' })
      continue
    }
    const blocks = getScriptBlocks(rel, source)
    const merged = {
      file: rel,
      exportedSymbols: new Set(),
      reExports: [],
      starReExports: [],
      stringConsts: new Map(),
      localImports: new Map(),
      blocks,
    }
    for (const block of blocks) {
      const sf = ts.createSourceFile(`${rel}.${block.lang}`, block.content, ts.ScriptTarget.Latest, true)
      const info = collectExportInfo(rel, sf)
      for (const s of info.exportedSymbols) merged.exportedSymbols.add(s)
      for (const r of info.reExports) merged.reExports.push(r)
      for (const s of info.starReExports) merged.starReExports.push(s)
      for (const [k, v] of info.stringConsts.entries()) merged.stringConsts.set(k, v)
      for (const [k, v] of info.localImports.entries()) {
        merged.localImports.set(k, { ...v, line: v.line + block.lineOffset })
      }
    }
    moduleMeta.set(rel, merged)
    stringConstsByFile.set(rel, merged.stringConsts)
  }

  // Helper: resolve imported symbol through barrels (with visited guard)
  function resolveSymbolTarget(fromFile, specifier, symbolName, visited = new Set()) {
    const visitKey = `${fromFile}|${specifier}|${symbolName}`
    if (visited.has(visitKey)) return { external: false, targetFile: null, symbol: symbolName }
    visited.add(visitKey)
    const targetFile = edgeTargetMap.get(`${fromFile}|${specifier}`) ?? null
    if (!targetFile) {
      const isInternal = specifier.startsWith('.') || specifier.startsWith('@/')
      return { external: !isInternal, targetFile: null, symbol: symbolName }
    }
    const meta = moduleMeta.get(targetFile)
    if (!meta) return { external: false, targetFile, symbol: symbolName }

    // Named re-export narrowing: follow exact exported name
    const namedRe = meta.reExports.find(r => r.exportedName === symbolName)
    if (namedRe) {
      return resolveSymbolTarget(targetFile, namedRe.specifier, namedRe.originalName, visited)
    }
    if (meta.exportedSymbols.has(symbolName) || symbolName === 'default' || symbolName === '*') {
      return { external: false, targetFile, symbol: symbolName }
    }
    // Star re-export fallback
    for (const starSpec of meta.starReExports) {
      const res = resolveSymbolTarget(targetFile, starSpec, symbolName, visited)
      if (res.targetFile) return res
    }
    return { external: false, targetFile, symbol: symbolName }
  }

  // Helper: resolve a string constant expression (direct literal or imported const)
  function resolveStringExpr(relFile, expr) {
    if (!expr) return null
    if (ts.isStringLiteralLike(expr)) return expr.text
    if (ts.isIdentifier(expr)) {
      const local = stringConstsByFile.get(relFile)?.get(expr.text)
      if (local !== undefined) return local
      const imp = moduleMeta.get(relFile)?.localImports.get(expr.text)
      if (imp && !imp.isTypeOnly) {
        const resolved = resolveSymbolTarget(relFile, imp.specifier, imp.importedName)
        if (resolved.targetFile) {
          return stringConstsByFile.get(resolved.targetFile)?.get(resolved.symbol) ?? null
        }
      }
    }
    return null
  }

  // Pass 2: extract WorkflowPage tool-target component mappings, calls, bridges, HTTP ops, unresolved
  for (const [rel, meta] of moduleMeta.entries()) {
    const abs = join(srcRoot, rel)
    const isWorkflowPage = rel === 'app/pages/WorkflowPage.vue'
    const isBgFile = rel.startsWith('background/')
    const isBgHandlerFile = rel === 'background/index.ts' || rel === 'background/message-registry.ts'
    const processBoundary = inferProcessBoundary(rel)

    function resolveChannelConst(relFile, identName) {
      if (!/^[A-Z0-9_]+_CHANNEL$/.test(identName)) return null
      const local = stringConstsByFile.get(relFile)?.get(identName)
      if (local !== undefined) return local
      const imp = moduleMeta.get(relFile)?.localImports.get(identName)
      if (imp && !imp.isTypeOnly) {
        const resolved = resolveSymbolTarget(relFile, imp.specifier, imp.importedName)
        if (resolved.targetFile) {
          return stringConstsByFile.get(resolved.targetFile)?.get(resolved.symbol) ?? null
        }
      }
      return null
    }

    for (const block of meta.blocks) {
      const sf = ts.createSourceFile(`${rel}.${block.lang}`, block.content, ts.ScriptTarget.Latest, true)
      const bridgeVarNames = new Set()

      function visit(node, shadowed, conditionalDepth, branchLabel) {
        const nextShadow = buildShadowedSet(node, shadowed)
        const condNow = isConditionalNode(node)
        const nextCondDepth = conditionalDepth + (condNow ? 1 : 0)
        const nextBranch = condNow ? (ts.isIfStatement(node) ? 'conditional-branch' : ts.isSwitchStatement(node) ? 'switch-branch' : 'conditional-expr') : branchLabel

        // Record MessageType.<X> handled in background/message-registry.ts
        if (
          rel === 'background/message-registry.ts' &&
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'MessageType' &&
          node.name.text !== 'Error' &&
          node.name.text !== 'Pong'
        ) {
          messageHandlers.push({
            file: rel,
            messageType: node.name.text,
            line: getLine(sf, node, block.lineOffset),
          })
        }

        // Detect channel dispatches & handlers for *_CHANNEL constants
        if (
          ts.isPropertyAssignment(node) &&
          ((ts.isIdentifier(node.name) && node.name.text === 'channel') ||
            (ts.isStringLiteralLike(node.name) && node.name.text === 'channel')) &&
          ts.isIdentifier(node.initializer)
        ) {
          const channelConst = node.initializer.text
          const channelValue = resolveChannelConst(rel, channelConst)
          if (channelValue) {
            const line = getLine(sf, node, block.lineOffset)
            if (isBgFile) {
              channelHandlers.push({
                file: rel,
                channelConst,
                channelValue,
                line,
                usesPageWorld: rel.includes('page-world'),
              })
            } else {
              channelDispatches.push({
                fromFile: rel,
                channelConst,
                channelValue,
                line,
                boundary: processBoundary,
              })
            }
          }
        }
        if (
          isBgFile &&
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

        // Call expressions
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

          // 2) bridge.request({ type: MessageType.X | '...' })
          if (
            ts.isPropertyAccessExpression(callee) &&
            callee.name.text === 'request' &&
            ts.isIdentifier(callee.expression) &&
            (bridgeVarNames.has(callee.expression.text) || callee.expression.text === 'bridge')
          ) {
            const arg0 = node.arguments[0]
            if (arg0 && ts.isObjectLiteralExpression(arg0)) {
              const typeProp = arg0.properties.find(
                p => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'type',
              )
              if (typeProp && ts.isPropertyAssignment(typeProp)) {
                const msgText = typeProp.initializer.getText(sf).replace(/^['"]|['"]$/g, '')
                const msgKey = msgText.replace(/^MessageType\./, '')
                if (/^[A-Za-z0-9_.-]+$/.test(msgKey)) {
                  messageTypesDispatched.push({ fromFile: rel, messageType: msgKey, line, boundary: processBoundary })
                }
              }
            }
          }

          // 3) fetch(urlExpr, init?)
          if (ts.isIdentifier(callee) && callee.text === 'fetch') {
            const urlExpr = node.arguments[0]
            const urlStr = resolveStringExpr(rel, urlExpr)
            let method = 'GET'
            const initExpr = node.arguments[1]
            if (initExpr && ts.isObjectLiteralExpression(initExpr)) {
              const mProp = initExpr.properties.find(
                p => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'method',
              )
              if (mProp && ts.isPropertyAssignment(mProp)) {
                const mVal = resolveStringExpr(rel, mProp.initializer)
                if (mVal) method = mVal.toUpperCase()
              }
            }
            if (urlStr) {
              try {
                const parsed = new URL(urlStr)
                const systemId = classifySystemFromUrl(parsed)
                const pathTemplate = normalizePathTemplate(parsed.pathname)
                const action =
                  parsed.searchParams.get('Call') ??
                  parsed.searchParams.get('call') ??
                  parsed.searchParams.get('funcCode') ??
                  parsed.searchParams.get('action') ??
                  ''
                httpOps.push({
                  fromFile: rel,
                  line,
                  systemId,
                  method,
                  pathTemplate,
                  action: action && /^[A-Za-z0-9_.-]{1,80}$/.test(action) ? action : '',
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
            } else {
              unresolved.push({
                code: 'UNRESOLVED_HTTP_TARGET',
                file: rel,
                line,
                reason: 'Dynamic fetch() URL expression cannot be resolved statically',
              })
            }
          }

          // 4) Resolved direct call to an imported symbol (honoring local shadowing!)
          if (ts.isIdentifier(callee) && !nextShadow.has(callee.text)) {
            const imp = meta.localImports.get(callee.text)
            if (imp && !imp.isTypeOnly) {
              const target = resolveSymbolTarget(rel, imp.specifier, imp.importedName)
              if (!target.external && target.targetFile) {
                calls.push({
                  fromFile: rel,
                  toFile: target.targetFile,
                  symbol: target.symbol,
                  line,
                  conditional: nextCondDepth > 0,
                  branch: nextBranch || undefined,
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
              if (!target.external && target.targetFile) {
                calls.push({
                  fromFile: rel,
                  toFile: target.targetFile,
                  symbol: target.symbol,
                  line,
                  conditional: nextCondDepth > 0,
                  branch: nextBranch || undefined,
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

        // Extract WorkflowPage.vue tool-target -> component mappings from `const X = defineResilientAsyncComponent(() => import('./Y.vue'))`
        if (isWorkflowPage && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const text = node.initializer.getText(sf)
          const match = /import\(\s*['"]([^'"]+\.vue)['"]\s*\)/.exec(text)
          if (match) {
            const spec = match[1]
            const resolved = edgeTargetMap.get(`${rel}|${spec}`)
            if (resolved) {
              const compName = node.name.text
              const line = getLine(sf, node, block.lineOffset)
              // Derive tool key by naming convention matching WorkflowPage.vue `<compName>View`
              toolPageBindings.set(compName, { file: resolved, line })
            }
          }
        }

        // Also capture MessageType.X property accesses inside any file (for bridge dispatch discovery)
        if (
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'MessageType' &&
          !isBgHandlerFile
        ) {
          const msgKey = node.name.text
          if (msgKey !== 'Workspace' && msgKey !== 'Error') {
            messageTypesDispatched.push({
              fromFile: rel,
              messageType: msgKey,
              line: getLine(sf, node, block.lineOffset),
              boundary: processBoundary,
            })
          }
        }

        ts.forEachChild(node, child => visit(child, nextShadow, nextCondDepth, nextBranch))
      }

      // Collect WorkflowPage block-level shadowing only inside functions/blocks
      visit(sf, new Set(), 0, '')
      void abs
    }
  }

  // Pass 3: dynamically extract workflow entry bindings from Vue templates (zero hardcoding)
  const workflowPageAbs = join(srcRoot, 'app/pages/WorkflowPage.vue')
  if (existsSync(workflowPageAbs) && moduleMeta.has('app/pages/WorkflowPage.vue')) {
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
  }

  const mailEntryAbs = join(srcRoot, 'app/components/WorkflowMailEntry.vue')
  if (existsSync(mailEntryAbs) && moduleMeta.has('app/components/WorkflowMailEntry.vue')) {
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
            if (symTarget.targetFile) {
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
  }

  // Record base architecture-check unresolved internal imports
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
    isParserFile,
    isRuleFile,
    inferProcessBoundary,
    resolveSymbolTarget,
    durationMs,
  }
}
