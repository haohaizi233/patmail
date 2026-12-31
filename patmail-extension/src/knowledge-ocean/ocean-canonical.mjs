// Browser-safe canonical serialization, ordering, resolution grading, and async SHA-256.
// Zero Node built-ins, DOM, Vue, Three.js, or Chrome APIs.

export const RESOLUTION_RANK = Object.freeze({
  confirmed: 0,
  conditional: 1,
  candidate: 2,
  unresolved: 3,
})

export function compareStable(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  if (sa < sb) return -1
  if (sa > sb) return 1
  return 0
}

export function fnv1a32(str) {
  let hash = 0x811c9dc5
  const s = String(str ?? '')
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

export function isCredibleResolution(grade) {
  return grade === 'confirmed' || grade === 'conditional'
}

export function weakestResolution(grades) {
  let worst = 'confirmed'
  let worstRank = 0
  for (const g of grades ?? []) {
    const r = Object.hasOwn(RESOLUTION_RANK, g) ? RESOLUTION_RANK[g] : RESOLUTION_RANK.unresolved
    if (r > worstRank) {
      worstRank = r
      worst = Object.hasOwn(RESOLUTION_RANK, g) ? g : 'unresolved'
    }
  }
  return worst
}

export function normalizeZero(value) {
  return value === 0 ? 0 : value
}

export function isStrictFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
}

function canonicalizeValue(value) {
  if (value === null || value === undefined) return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  const out = {}
  const keys = Object.keys(value).sort(compareStable)
  for (const key of keys) {
    const next = value[key]
    if (next === undefined) continue
    out[key] = canonicalizeValue(next)
  }
  return out
}

export function canonicalJson(value, indent = 0) {
  const normalized = canonicalizeValue(value)
  return `${JSON.stringify(normalized, null, indent > 0 ? indent : undefined)}\n`
}

export async function sha256HexBrowser(text) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('WebCrypto SHA-256 unavailable in current environment')
  }
  const encoded = new TextEncoder().encode(String(text))
  const digest = await subtle.digest('SHA-256', encoded)
  const bytes = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}
