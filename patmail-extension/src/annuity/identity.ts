export type PatentInputSource = 'manual' | 'excel' | 'csv' | 'easy_large' | 'easy_sme' | 'history'

export type IdentityValidationStatus =
  | 'VALID'
  | 'INVALID_FORMAT'
  | 'INVALID_CHECK_DIGIT'
  | 'EXCEL_NUMBER_PRECISION_LOSS'
  | 'EMPTY'

export interface PatentIdentity {
  recordKey: string
  rawInput: string
  normalizedApplicationNumber: string | null
  validationStatus: IdentityValidationStatus
  source: PatentInputSource
  sourceRowIndex?: number
  easyCaseId?: string
  caseVolume?: string
  clientId?: string
  clientName?: string
  patentTitle?: string
  patentType?: string
  internalStatus?: string
  internalDueDate?: string | null
  internalFeeAmount?: string | null
  internalFeeStatus?: string | null
  warnings: string[]
}

const CHECK_WEIGHTS = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5] as const

export function toHalfWidth(input: string): string {
  return input.replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ')
}

export function computeCnCheckDigit(digits12: string): string | null {
  if (!/^\d{12}$/.test(digits12)) return null
  let sum = 0
  for (let i = 0; i < 12; i += 1) {
    sum += Number(digits12[i]) * CHECK_WEIGHTS[i]
  }
  const rem = sum % 11
  return rem === 10 ? 'X' : String(rem)
}

export interface NormalizedAppNoResult {
  normalized: string | null
  status: IdentityValidationStatus
  warnings: string[]
}

/**
 * 申请号标准化（严禁通过截断字符强行修复不合法输入）。
 */
export function normalizeApplicationNumber(rawInput: string): NormalizedAppNoResult {
  const warnings: string[] = []
  const cleaned = toHalfWidth(rawInput ?? '').trim()
  if (!cleaned) {
    return { normalized: null, status: 'EMPTY', warnings }
  }

  // 检测 Excel 科学计数法或浮点数格式异常
  if (/^\d+(?:\.\d+)?[eE][+-]?\d+$/.test(cleaned)) {
    warnings.push('检测到 Excel 科学计数法格式，可能已丢失校验位精度，请改为文本格式重新导入。')
    return { normalized: null, status: 'EXCEL_NUMBER_PRECISION_LOSS', warnings }
  }
  if (/^\d{13,}\.0+$/.test(cleaned)) {
    warnings.push('检测到数值型尾缀 .0，已拒绝自动截断，请检查原始表格格式。')
    return { normalized: null, status: 'EXCEL_NUMBER_PRECISION_LOSS', warnings }
  }

  let body = cleaned.replace(/\s+/g, '')
  if (/^(ZL|CN)/i.test(body)) {
    const prefix = body.slice(0, 2).toUpperCase()
    body = body.slice(2)
    warnings.push(`已识别并去除 ${prefix} 前缀`)
  }

  // 允许点号分隔校验位
  const dotRemoved = body.replace(/\./g, '').toUpperCase()

  // 2003 年前 8 位数字 + 校验位（9 位）
  if (/^\d{8}[0-9X]$/.test(dotRemoved)) {
    return { normalized: dotRemoved, status: 'VALID', warnings }
  }

  // 2003 年后 12 位数字 + 校验位（13 位）
  if (/^\d{12}[0-9X]$/.test(dotRemoved)) {
    const expected = computeCnCheckDigit(dotRemoved.slice(0, 12))
    const actual = dotRemoved[12]
    if (expected && actual !== expected) {
      warnings.push(`校验位不匹配（期望 ${expected}，实际 ${actual}），已拒绝静默修正。`)
      return { normalized: null, status: 'INVALID_CHECK_DIGIT', warnings }
    }
    return { normalized: dotRemoved, status: 'VALID', warnings }
  }

  warnings.push('申请号格式无法识别（应为 13 位或 9 位含校验位格式，支持带点/ZL/CN 前缀）。')
  return { normalized: null, status: 'INVALID_FORMAT', warnings }
}

export interface IdentityBatchSummary {
  totalRaw: number
  validUniqueCount: number
  duplicateCount: number
  invalidCount: number
  multiCaseAppNoCount: number
  items: PatentIdentity[]
  uniqueValidAppNumbers: string[]
  duplicateAppNumbers: string[]
  ambiguousAppNumbers: string[]
}

export function buildIdentityBatch(
  entries: ReadonlyArray<Omit<PatentIdentity, 'recordKey' | 'normalizedApplicationNumber' | 'validationStatus' | 'warnings'>>,
): IdentityBatchSummary {
  const items: PatentIdentity[] = []
  const seenAppNos = new Set<string>()
  const duplicateSet = new Set<string>()
  const appNoToCaseVolumes = new Map<string, Set<string>>()

  let invalidCount = 0
  let duplicateCount = 0

  entries.forEach((entry, idx) => {
    const { normalized, status, warnings } = normalizeApplicationNumber(entry.rawInput)
    const rowWarnings = [...warnings]

    if (normalized && status === 'VALID') {
      if (seenAppNos.has(normalized)) {
        duplicateCount += 1
        duplicateSet.add(normalized)
        rowWarnings.push('与批内其他记录申请号重复')
      } else {
        seenAppNos.add(normalized)
      }
      const vol = (entry.caseVolume || entry.easyCaseId || '').trim()
      if (vol) {
        const set = appNoToCaseVolumes.get(normalized) ?? new Set<string>()
        set.add(`${entry.source}:${vol}`)
        appNoToCaseVolumes.set(normalized, set)
      }
    } else {
      invalidCount += 1
    }

    items.push({
      ...entry,
      recordKey: `${entry.source}:${entry.sourceRowIndex ?? idx}:${normalized ?? 'invalid'}:${idx}`,
      normalizedApplicationNumber: normalized,
      validationStatus: status,
      warnings: rowWarnings,
    })
  })

  const ambiguousAppNumbers: string[] = []
  for (const [appNo, cases] of appNoToCaseVolumes.entries()) {
    if (cases.size > 1) ambiguousAppNumbers.push(appNo)
  }

  if (ambiguousAppNumbers.length > 0) {
    const ambiguousSet = new Set(ambiguousAppNumbers)
    for (const item of items) {
      if (item.normalizedApplicationNumber && ambiguousSet.has(item.normalizedApplicationNumber)) {
        item.warnings.push('同一申请号对应多个内部案卷，对账时将标记身份歧义（R009）。')
      }
    }
  }

  return {
    totalRaw: entries.length,
    validUniqueCount: seenAppNos.size,
    duplicateCount,
    invalidCount,
    multiCaseAppNoCount: ambiguousAppNumbers.length,
    items,
    uniqueValidAppNumbers: [...seenAppNos],
    duplicateAppNumbers: [...duplicateSet],
    ambiguousAppNumbers,
  }
}

export function splitManualInput(rawText: string): string[] {
  return rawText
    .split(/[\r\n,，;；\t]+/)
    .map(part => part.trim())
    .filter(Boolean)
}
