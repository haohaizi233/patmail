// Deterministic synthetic fixtures for Phase 14.8 controlled trials.
// All fixtures are explicitly marked synthetic/simulation and carry zero real business data.

import { TRIAL_FIXTURE_VERSION } from './contracts'
import { utf8ByteLength } from './limits'

const TRIAL_PRIVACY_PATTERNS: readonly RegExp[] = [
  /bearer\s+[a-z0-9._\-]{8,}/i,
  /(?:cookie|set-cookie|authorization)\s*[:=]/i,
  /[a-z]:\\(?:users|windows|program files)\\/i,
  /\/(?:users|home|etc|var)\/[^\s]+/i,
  /(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*[^\s]{6,}/i,
]

export interface TrialFixtureRecord {
  readonly fixtureId: string
  readonly version: string
  readonly label: string
  readonly description: string
  readonly synthetic: true
  readonly simulation: true
  readonly inputType: 'string' | 'array'
  readonly sampleValue: unknown
}

export const SYNTHETIC_CSV_BASIC_VALUE = [
  'caseVolume,customerName,status',
  'PM-DEMO-001,示例客户甲,active',
  'PM-DEMO-002,示例客户乙,archived',
  'PM-DEMO-001,示例客户甲,active',
  'PM-DEMO-003,示例客户丙,active',
].join('\n')

export const SYNTHETIC_CSV_MISSING_STATUS_VALUE = [
  'caseVolume,name',
  'PM-DEMO-001,示例件一',
  'PM-DEMO-002,示例件二',
].join('\n')

export const SYNTHETIC_EASY_RECORDS_VALUE: readonly Record<string, string>[] = [
  {
    caseVolume: 'PM-DEMO-101',
    customerName: '合成示例客户甲',
    status: 'active',
    fileName: 'PM-DEMO-101_示例通知书.pdf',
  },
  {
    caseVolume: 'PM-DEMO-102',
    customerName: '合成示例客户乙',
    status: 'pending',
    fileName: 'PM-DEMO-102_示例答复.pdf',
  },
  {
    caseVolume: 'PM-DEMO-101',
    customerName: '合成示例客户甲',
    status: 'active',
    fileName: 'PM-DEMO-101_重复件.pdf',
  },
]

export function buildSyntheticCsvLarge(rowCount = 1000): string {
  const safeCount = Math.max(1, Math.min(1000, Math.floor(rowCount)))
  const lines = ['caseVolume,customerName,status']
  for (let i = 1; i <= safeCount; i += 1) {
    const id = `PM-SYN-${String(i % 200 || 200).padStart(4, '0')}`
    const status = i % 3 === 0 ? 'archived' : 'active'
    lines.push(`${id},合成客户-${i % 10},${status}`)
  }
  return lines.join('\n')
}

export const TRIAL_FIXTURES: readonly TrialFixtureRecord[] = [
  {
    fixtureId: 'synthetic-csv-basic-v1',
    version: TRIAL_FIXTURE_VERSION,
    label: '基础合成表格（含重复与状态）',
    description: '4 行合成 CSV，包含 active/archived 与重复文号，适合 parse → filter → dedupe 演示。',
    synthetic: true,
    simulation: true,
    inputType: 'string',
    sampleValue: SYNTHETIC_CSV_BASIC_VALUE,
  },
  {
    fixtureId: 'synthetic-csv-missing-status-v1',
    version: TRIAL_FIXTURE_VERSION,
    label: '缺字段合成表格（缺少 status）',
    description: '用于演示输出契约差异检测：下游需要 status 字段时将明确阻断并定位。',
    synthetic: true,
    simulation: true,
    inputType: 'string',
    sampleValue: SYNTHETIC_CSV_MISSING_STATUS_VALUE,
  },
  {
    fixtureId: 'synthetic-easy-records-v1',
    version: TRIAL_FIXTURE_VERSION,
    label: '知易通查询模拟夹具（离线）',
    description: '3 条本地合成记录，仅供 easy.query-records 离线模拟使用，零网络请求。',
    synthetic: true,
    simulation: true,
    inputType: 'array',
    sampleValue: SYNTHETIC_EASY_RECORDS_VALUE,
  },
  {
    fixtureId: 'synthetic-large-1000-v1',
    version: TRIAL_FIXTURE_VERSION,
    label: '千行合成表格（性能基线）',
    description: '1000 行本地合成 CSV，用于验证行上限与三步算法性能。',
    synthetic: true,
    simulation: true,
    inputType: 'string',
    sampleValue: buildSyntheticCsvLarge(1000),
  },
]

export function getTrialFixtureById(fixtureId: string): TrialFixtureRecord | undefined {
  return TRIAL_FIXTURES.find(item => item.fixtureId === fixtureId)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(v => canonicalJson(v)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

/**
 * Deterministic FNV-1a 64-bit canonical digest (hex) safe in opaque sandbox & Chrome 108
 * without relying on async SubtleCrypto.
 */
export function computeCanonicalDigest(value: unknown, prefix = 'fnv64'): string {
  const text = canonicalJson(value)
  let h1 = 0xcbf29ce484222325n
  let h2 = 0x84222325cbf29ce4n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < text.length; i += 1) {
    const ch = BigInt(text.charCodeAt(i))
    h1 = ((h1 ^ ch) * prime) & mask
    h2 = ((h2 ^ (ch + BigInt(i))) * prime) & mask
  }
  return `${prefix}_${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`
}

export function computeTrialInputDigest(inputs: Readonly<Record<string, unknown>>): string {
  return computeCanonicalDigest(inputs, 'tid')
}

export interface TrialPrivacyWarning {
  readonly inputName: string
  readonly message: string
}

/**
 * Best-effort advisory privacy check on user-edited synthetic inputs.
 * Never claims to detect all real business data.
 */
export function checkTrialInputPrivacyWarnings(
  inputs: Readonly<Record<string, unknown>>,
): TrialPrivacyWarning[] {
  const warnings: TrialPrivacyWarning[] = []
  for (const [name, value] of Object.entries(inputs)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
    if (!text) continue
    for (const pat of TRIAL_PRIVACY_PATTERNS) {
      if (pat.test(text)) {
        warnings.push({
          inputName: name,
          message: `输入「${name}」疑似包含敏感信息或本机路径，请确认仅使用合成测试数据。`,
        })
        break
      }
    }
    if (utf8ByteLength(text) > 128 * 1024 && warnings.length === 0) {
      warnings.push({
        inputName: name,
        message: `输入「${name}」体积较大（超过 128 KiB），请确认未粘贴真实业务数据导出。`,
      })
    }
  }
  return warnings
}
