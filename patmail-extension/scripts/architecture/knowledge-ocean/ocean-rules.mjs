// Browser-safe shared rules, ordering, hashing, and canonical serialization for Knowledge Ocean.
// Zero Node built-ins, DOM globals, network, timers, or filesystem access.

export const GRAPH_SCHEMA_VERSION = 1
export const OVERLAY_SCHEMA_VERSION = 1
export const GENERATOR_VERSION = '14.0.0'
export const LAYOUT_SCHEMA_VERSION = 2
export const LAYOUT_ALGORITHM_VERSION = '14.2.0-layered-ocean-v2'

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

export const BUSINESS_VISIBLE_KINDS = new Set([
  'workflow',
  'capability',
  'parser',
  'rule',
  'httpOperation',
  'system',
  'metric',
  'externalPackage',
])

export const RESOLUTION_ORDER = Object.freeze(['confirmed', 'conditional', 'candidate', 'unresolved'])

export const RESOLUTION_RANK = Object.freeze({
  confirmed: 0,
  conditional: 1,
  candidate: 2,
  unresolved: 3,
})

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

export function compareStable(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  if (sa < sb) return -1
  if (sa > sb) return 1
  return 0
}

export function edgeAffectsImpact(edge, includeTypeOnly = false) {
  if (!edge) return false
  if (edge.kind === 'importsType') return includeTypeOnly === true
  const rule = EDGE_RULES[edge.kind]
  return rule ? rule.affectsImpact : true
}

export function isTraversableDependencyEdge(edge, includeTypeOnly = false) {
  if (!edge) return false
  if (edge.kind === 'reExports') return false
  return edgeAffectsImpact(edge, includeTypeOnly)
}

export function worstResolution(resolutions) {
  let worstRank = 0
  for (const res of resolutions) {
    const rank = Object.hasOwn(RESOLUTION_RANK, res) ? RESOLUTION_RANK[res] : RESOLUTION_RANK.unresolved
    if (rank > worstRank) worstRank = rank
  }
  return RESOLUTION_ORDER[worstRank] ?? 'unresolved'
}

export function canonicalizeValue(value) {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map(item => canonicalizeValue(item))
  if (typeof value === 'object') {
    const out = {}
    const keys = Object.keys(value).sort(compareStable)
    for (const key of keys) {
      if (value[key] !== undefined) out[key] = canonicalizeValue(value[key])
    }
    return out
  }
  return value
}

export function canonicalJson(value, indent = 0) {
  return `${JSON.stringify(canonicalizeValue(value), null, indent)}\n`
}

export function fnv1a32(text) {
  const input = String(text ?? '')
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

export function hashUnitInterval(key) {
  return fnv1a32(key) / 0x100000000
}

// Pure JS RFC 6234 SHA-256 (UTF-8 encoded) — matches node:crypto createHash('sha256') byte-for-byte.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function encodeUtf8Bytes(text) {
  const input = String(text ?? '')
  const out = []
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        i += 1
      }
    }
    if (code <= 0x7f) {
      out.push(code)
    } else if (code <= 0x7ff) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code <= 0xffff) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      )
    }
  }
  return out
}

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n))
}

export function sha256HexPure(text) {
  const bytes = encodeUtf8Bytes(text)
  const bitLen = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  const hiBits = Math.floor(bitLen / 0x100000000)
  const loBits = bitLen >>> 0
  bytes.push(
    (hiBits >>> 24) & 0xff,
    (hiBits >>> 16) & 0xff,
    (hiBits >>> 8) & 0xff,
    hiBits & 0xff,
    (loBits >>> 24) & 0xff,
    (loBits >>> 16) & 0xff,
    (loBits >>> 8) & 0xff,
    loBits & 0xff,
  )

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const idx = offset + i * 4
      w[i] = ((bytes[idx] << 24) | (bytes[idx + 1] << 16) | (bytes[idx + 2] << 8) | bytes[idx + 3]) >>> 0
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => (v >>> 0).toString(16).padStart(8, '0')).join('')
}
