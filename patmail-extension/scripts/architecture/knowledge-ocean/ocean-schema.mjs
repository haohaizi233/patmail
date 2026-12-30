import { canonicalJson, sha256Hex } from './ocean-privacy.mjs'

export const GRAPH_SCHEMA_VERSION = 1
export const OVERLAY_SCHEMA_VERSION = 1
export const GENERATOR_VERSION = '14.0.0'

export const NODE_KINDS = new Set([
  'workflow',
  'entry',
  'capability',
  'module',
  'symbol',
  'parser',
  'rule',
  'bridgeMessage',
  'system',
  'httpOperation',
  'metric',
  'externalPackage',
  'runtimeBoundary',
])

export const EDGE_KINDS = new Set([
  'opensEntry',
  'requires',
  'loads',
  'imports',
  'importsType',
  'reExports',
  'calls',
  'dispatches',
  'handledBy',
  'requests',
  'measuredBy',
  'contains',
  'observed',
  'crossesBoundary',
])

export const EDGE_RULES = Object.freeze({
  opensEntry: { affectsImpact: true, fromKinds: ['workflow'], toKinds: ['entry'] },
  requires: { affectsImpact: true, fromKinds: ['workflow'], toKinds: ['capability'] },
  loads: { affectsImpact: true, fromKinds: ['entry', 'module'], toKinds: ['module', 'externalPackage'] },
  imports: { affectsImpact: true, fromKinds: ['module', 'parser', 'rule', 'symbol'], toKinds: ['module', 'externalPackage'] },
  importsType: { affectsImpact: false, fromKinds: ['module', 'parser', 'rule', 'symbol'], toKinds: ['module', 'externalPackage'] },
  reExports: { affectsImpact: true, fromKinds: ['module'], toKinds: ['module', 'externalPackage', 'symbol', 'parser', 'rule'] },
  calls: { affectsImpact: true, fromKinds: ['module', 'symbol', 'parser', 'rule', 'entry'], toKinds: ['symbol', 'parser', 'rule', 'capability'] },
  dispatches: { affectsImpact: true, fromKinds: ['module', 'entry', 'symbol'], toKinds: ['bridgeMessage'] },
  handledBy: { affectsImpact: true, fromKinds: ['bridgeMessage'], toKinds: ['module', 'symbol'] },
  requests: { affectsImpact: true, fromKinds: ['module', 'entry', 'symbol', 'parser'], toKinds: ['httpOperation'] },
  measuredBy: { affectsImpact: false, fromKinds: ['workflow'], toKinds: ['metric'] },
  contains: { affectsImpact: false, fromKinds: ['module', 'workflow', 'system', 'runtimeBoundary'], toKinds: ['symbol', 'parser', 'rule', 'entry', 'module', 'httpOperation'] },
  crossesBoundary: { affectsImpact: true, fromKinds: ['module', 'bridgeMessage', 'httpOperation'], toKinds: ['runtimeBoundary', 'system'] },
  observed: { affectsImpact: false, fromKinds: ['workflow', 'module', 'symbol'], toKinds: ['httpOperation', 'bridgeMessage', 'capability'] },
})

export const workflowNodeId = id => `workflow:${id}`
export const entryNodeId = id => `entry:${id}`
export const capabilityNodeId = id => `capability:${id}`
export const moduleNodeId = relPath => `module:${relPath}`
export const symbolNodeId = (relPath, symbol) => `symbol:${relPath}#${symbol}`
export const parserNodeId = (relPath, symbol) => `parser:${relPath}#${symbol}`
export const ruleNodeId = (relPath, symbol) => `rule:${relPath}#${symbol}`
export const metricNodeId = (workflowId, metricId, version) => `metric:${workflowId}:${metricId}@v${version}`
export const externalNodeId = specifier => `external:${specifier}`
export const bridgeNodeId = msgType => `bridge:${msgType}`
export const systemNodeId = systemId => `system:${systemId}`
export const boundaryNodeId = boundaryId => `boundary:${boundaryId}`
export const httpOpNodeId = (systemId, method, pathTemplate, action = '') =>
  `http:${systemId}:${method.toUpperCase()}:${pathTemplate}${action ? `:${action}` : ''}`

export function makeEdgeId(from, kind, to, qualifier = '') {
  return qualifier ? `edge:${kind}:${from}->${to}|${qualifier}` : `edge:${kind}:${from}->${to}`
}

export function makeEvidenceId(sourceKind, repoRelativePath, lineStart, symbol = '') {
  const hash = sha256Hex(`${sourceKind}|${repoRelativePath}|${lineStart}|${symbol}`).slice(0, 12)
  return `ev:${hash}`
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_ID_RE = /^[0-9a-f]{16,}$/i
const PATENT_NO_RE = /^(?:CN|PCT|US|EP|WO|JP|KR)\d{6,14}(?:\.\d|[A-Z]\d?)?$/i
const CN_APP_NO_RE = /^\d{8,14}(?:\.[\dX]|X)?$/i
const LONG_DIGITS_RE = /^\d{3,}$/
const DOC_FILE_EXT_RE = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|tar|gz|tiff?|jpe?g|png|gif|webp|bmp|csv|txt|xml|eml|msg)$/i
const NON_ASCII_RE = /[^\x20-\x7E]/

export function normalizePathTemplate(rawPathname) {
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

export function classifySystemFromHost(rawHost, port = '') {
  const hostInput = String(rawHost ?? '').trim().toLowerCase().replace(/\.+$/, '')
  if (!hostInput) return ''
  let host = hostInput
  let resolvedPort = String(port ?? '').trim()
  if (!resolvedPort && hostInput.includes(':') && !hostInput.startsWith('[')) {
    const colonIdx = hostInput.lastIndexOf(':')
    const maybePort = hostInput.slice(colonIdx + 1)
    if (/^\d+$/.test(maybePort)) {
      host = hostInput.slice(0, colonIdx)
      resolvedPort = maybePort
    }
  }
  if (host === '183.36.43.66' || host === 'd.hiseeip.com') return 'easy-large'
  if (host === '183.36.43.44' || host === 'z.hiseeip.com') return 'easy-sme'
  if (host === '11.139.66.114') return 'qihu360-oa'
  if (host === 'ipms.tcl.com') return 'tcl-ipms'
  if (host === 'ipms.midea.com') return 'midea-ipms'
  if (host === 'exmail.qq.com') return 'exmail'
  if (host === 'ip.pcl.ac.cn') return 'pengcheng-portal'
  if (host === 'cpquery.cponline.cnipa.gov.cn' || host.endsWith('.cnipa.gov.cn')) return 'cnipa'
  if (host.includes('wipo.int') || host.includes('ehague')) return 'wipo-ehague'
  if (host === '127.0.0.1' || host === 'localhost') return resolvedPort ? `local-${resolvedPort}` : 'local'
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return 'internal-ip-service'
  return `external:${host}`
}

export function computeSnapshotDigest({ manifestCore, graph, evidence, diagnostics }) {
  const payload = {
    manifestCore,
    graph,
    evidence,
    diagnostics,
  }
  return sha256Hex(canonicalJson(payload))
}
