import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export const DEFAULT_EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-chrome108',
  'dist-e2e',
  'dist-e2e-chrome108',
  'coverage',
  'test-results',
  'artifacts',
  'log',
  '.vite',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '__pycache__',
  '_diag',
  '_diff_tmp',
  '.idea',
  '.workbuddy',
])

export const SENSITIVE_ROOT_DIRS = new Set(['HAR', 'DOM', 'API', 'UI', 'data', 'log', '_diag', '_diff_tmp'])

export const SENSITIVE_FILE_PATTERNS = [
  /^\.env(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|crt|cer|har|eml|msg|png|jpe?g|webp|gif|pdf|xlsx?|docx?|pptx?|zip|rar|7z)$/i,
]

const BUILTIN_SENSITIVE_PATTERNS = [
  { code: 'PRIVATE_KEY_HEADER', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { code: 'BEARER_TOKEN', pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}/i },
  { code: 'API_KEY_LITERAL', pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { code: 'INTERNAL_EASY_IP', pattern: /\b183\.36\.43\.(?:66|44)\b/ },
  { code: 'INTERNAL_OA_IP', pattern: /\b11\.139\.66\.114\b/ },
  { code: 'EMAIL_ADDRESS', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
]

export function toPosixPath(value) {
  return String(value).replaceAll('\\', '/').normalize('NFC')
}

export function normalizeRelPath(rootDir, absPath) {
  const rel = relative(rootDir, absPath)
  if (!rel || rel === '.') return ''
  return toPosixPath(rel).replace(/^\.\//, '')
}

export function assertWithinRoot(rootDir, targetPath) {
  const resolvedRoot = resolve(rootDir)
  const resolvedTarget = resolve(targetPath)
  const rel = relative(resolvedRoot, resolvedTarget)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path traversal rejected (outside root): ${toPosixPath(rel || targetPath)}`)
  }
  const realRoot = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot
  if (existsSync(resolvedTarget)) {
    const realTarget = realpathSync(resolvedTarget)
    const realRel = relative(realRoot, realTarget)
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error(`Symlink escape rejected (outside root): ${toPosixPath(rel)}`)
    }
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      throw new Error(`Symlink escape rejected (outside root): ${toPosixPath(rel)}`)
    }
    return realTarget
  }
  return resolvedTarget
}

export function isSensitiveFileName(fileName) {
  return SENSITIVE_FILE_PATTERNS.some(re => re.test(fileName))
}

export function scanTextForSensitivePatterns(text, extraSentinels = []) {
  const hits = []
  const value = String(text ?? '')
  for (const rule of BUILTIN_SENSITIVE_PATTERNS) {
    if (rule.pattern.test(value)) hits.push({ code: rule.code })
  }
  for (const sentinel of extraSentinels) {
    if (sentinel && value.includes(sentinel)) hits.push({ code: 'SENTINEL_LEAK' })
  }
  return hits
}

export function escapeCsvCell(value) {
  if (value === null || value === undefined) return ''
  let s = String(value).replace(/\r/g, ' ').replace(/\n/g, ' ')
  if (s && /^[=+\-@\t]/.test(s)) s = `'${s}`
  if (/[",]/.test(s)) s = `"${s.replaceAll('"', '""')}"`
  return s
}

export function escapeMarkdownCell(value) {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/\r?\n/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

export function canonicalizeValue(value) {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map(item => canonicalizeValue(item))
  if (typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalizeValue(value[key])
    }
    return out
  }
  return value
}

export function canonicalJson(value, indent = 0) {
  return `${JSON.stringify(canonicalizeValue(value), null, indent)}\n`
}

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
