import type { PublicationDocKind } from '../shared/publication-intake-channel'
import type { CustomerMode } from '../settings/customer-mode'
import type {
  PublicationCaseFieldKey,
  PublicationEasyCaseFields,
  PublicationEasyCaseStatusOption,
  PublicationEasyFileDescOption,
  PublicationEasyMailTypeOption,
  PublicationEasyProcRow,
} from '../shared/publication-intake-channel'

export type PublicationEventKind = 'publication' | 'grant' | 'issue' | 'certificate' | 'other'

export interface PublicationEditableSyncFields {
  caseStatusId: string
  caseStatus: string
  pubNo: string
  pubDate: string
  issueNo: string
  issueDate: string
  certificateNo: string
  expireDate: string
}

export interface PublicationSyncFieldDiff {
  key: PublicationCaseFieldKey
  label: string
  from: string
  to: string
  changed: boolean
}

export interface PublicationSyncPlan {
  diffs: PublicationSyncFieldDiff[]
  patch: Partial<Record<PublicationCaseFieldKey, string>>
  hasChanges: boolean
}

const FIELD_LABELS: Readonly<Record<PublicationCaseFieldKey, string>> = {
  case_status_id: '案件状态',
  pub_no: '公开号',
  pub_date: '公开日',
  issue_no: '公告号',
  issue_date: '公告日',
  certificate_no: '证书号',
  expire_date: '届满日',
}

const DATE_FIELDS = new Set<PublicationCaseFieldKey>(['pub_date', 'issue_date', 'expire_date'])

function isValidYmd(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2150 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(Date.UTC(year, month - 1, day))
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day
}

/** Normalize an EASY or extracted date string to YYYY-MM-DD (returns '' when empty or invalid). */
export function normalizeSyncDate(raw: string): string {
  const text = raw.trim()
  if (!text) return ''
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/.exec(text)
  if (!m) return ''
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (!isValidYmd(y, mo, d)) return ''
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** Escape text for EASY double-decoded XML Element payloads. */
export function escapeEasyXmlValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\\/g, '&quot;')
    .replace(/'/g, '&quot;')
    .replace(/&/g, '&amp;')
}

export function inferDefaultEventKind(docKind: PublicationDocKind): PublicationEventKind {
  switch (docKind) {
    case 'publication_notice':
    case 'patent_publication':
    case 'other_publication':
      return 'publication'
    default:
      return 'other'
  }
}

/** SME (44) dispatches emails to customers by default; large customer system (66) does not. */
export function shouldDispatchCustomerMail(
  systemMode: CustomerMode,
  override?: boolean
): boolean {
  if (typeof override === 'boolean') return override
  return systemMode === 'sme'
}

export function normalizeCountryCode(raw: string): string {
  const upper = raw.trim().toUpperCase()
  if (upper === 'USA' || upper === 'UNITED STATES' || upper === '美国') return 'US'
  if (upper === 'EPO' || upper === '欧洲') return 'EP'
  if (upper === 'PCT' || upper === 'WIPO' || upper === '国际') return 'WO'
  if (upper === '中国') return 'CN'
  if (upper === '日本') return 'JP'
  if (upper === '韩国') return 'KR'
  return upper
}

/**
 * Pick the target EASY case status GUID from tenant dictionaries without hardcoding IDs.
 */
export function pickTargetCaseStatus(
  statuses: readonly PublicationEasyCaseStatusOption[],
  caseTypeId: string,
  eventKind: PublicationEventKind,
  country = ''
): PublicationEasyCaseStatusOption | null {
  const normalizedType = caseTypeId.trim().toLowerCase()
  const pool = statuses.filter(s => {
    if (s.statusClass && s.statusClass.toUpperCase() !== 'CASE') return false
    if (normalizedType && s.caseTypeId && s.caseTypeId.trim().toLowerCase() !== normalizedType) return false
    return Boolean(s.id.trim())
  })
  if (pool.length === 0) return null

  const normalizedCountry = normalizeCountryCode(country)
  const candidates: string[] =
    eventKind === 'publication'
      ? normalizedCountry === 'WO'
        ? ['国际公布', '公布', '公开']
        : ['公开', '公布']
      : eventKind === 'grant' || eventKind === 'certificate'
        ? ['授权', '发证', '公告']
        : eventKind === 'issue'
          ? ['公告', '授权', '公开']
          : []

  for (const label of candidates) {
    const exact = pool.find(s => s.label.trim() === label)
    if (exact) return exact
  }
  for (const label of candidates) {
    const partial = pool.find(s => s.label.includes(label))
    if (partial) return partial
  }
  return null
}

/**
 * Pick the most suitable EASY file descriptor GUID for an extracted official document.
 */
export function pickTargetFileDesc(
  fileDescs: readonly PublicationEasyFileDescOption[],
  country: string,
  docKind: PublicationDocKind,
  fileName = ''
): PublicationEasyFileDescOption | null {
  if (fileDescs.length === 0) return null
  const c = normalizeCountryCode(country)
  const lowerName = fileName.toLowerCase()
  const isNotice = docKind === 'publication_notice' || /notice\s+of\s+publication|ntc\.pub/i.test(lowerName)

  const score = (d: PublicationEasyFileDescOption): number => {
    let s = 0
    const dc = normalizeCountryCode(d.countryId)
    const zh = d.label.trim()
    const en = d.enLabel.trim().toLowerCase()
    const code = d.code.trim().toUpperCase()

    if (c && dc === c) s += 40
    else if (dc === 'ALL') s += 15
    else if (c && dc && dc !== c) s -= 20

    if (isNotice) {
      if (code === 'NTC.PUB') s += 60
      if (zh === '公开通知书') s += 45
      else if (zh.includes('公开通知') || zh.includes('公布通知')) s += 25
      if (en.includes('notice of publication')) s += 40
      if (zh.includes('提前公布') || zh.includes('不公布')) s -= 60
      if (zh.includes('签章')) s -= 15
      if (zh.includes('进入实质审查') || zh.includes('进入实审')) s -= 15
    } else if (docKind === 'patent_publication') {
      if (zh.includes('公开文本') || zh.includes('公布文本')) s += 45
      if (en.includes('patent application publication') || en.includes('publication')) s += 30
      if (zh.includes('公开通知书')) s += 20
      if (zh.includes('提前公布') || zh.includes('不公布')) s -= 60
    } else if (zh.includes('公开') || zh.includes('公布') || en.includes('publication')) {
      s += 20
      if (zh.includes('提前公布') || zh.includes('不公布')) s -= 60
    }

    if (zh.includes('无效') || zh.includes('复审') || zh.includes('委托书') || zh.includes('缴费')) {
      s -= 40
    }
    return s
  }

  const ranked = [...fileDescs]
    .map(item => ({ item, score: score(item) }))
    .filter(x => x.score > 10)
    .sort((a, b) => b.score - a.score)

  return ranked[0]?.item ?? null
}

/**
 * Pick default EASY mail type GUID for customer dispatch.
 * Large customer system (66) intentionally returns null unless user selects manually.
 */
export function pickTargetMailType(
  mailTypes: readonly PublicationEasyMailTypeOption[],
  systemMode: CustomerMode,
  eventKind: PublicationEventKind,
  country = ''
): PublicationEasyMailTypeOption | null {
  if (systemMode === 'large') return null
  if (mailTypes.length === 0) return null

  const normalizedCountry = normalizeCountryCode(country)
  const isEp = normalizedCountry === 'EP'

  const preferredKeywords =
    eventKind === 'publication'
      ? isEp
        ? ['涉外公开-欧洲', '涉外-【公开】', '涉外公开', '【公开】', '公开通知', '公布通知', '公开', '公布']
        : ['涉外-【公开】', '涉外公开', '【公开】', '公开通知', '公布通知', '公开', '公布']
      : eventKind === 'grant' || eventKind === 'certificate'
        ? ['涉外-【确认授权】', '涉外-授权通知转文', '电子证书', '证书转达', '授权通知', '授权', '证书']
        : ['涉外公开', '公开', '公布']

  for (const kw of preferredKeywords) {
    const exact = mailTypes.find(m => m.name.trim() === kw)
    if (exact) return exact
  }
  for (const kw of preferredKeywords) {
    const hit = mailTypes.find(
      m =>
        m.name.includes(kw) &&
        !m.name.includes('实审') &&
        !m.name.includes('提前') &&
        !m.name.includes('商标') &&
        (isEp || !m.name.includes('欧洲'))
    )
    if (hit) return hit
  }
  return null
}

/**
 * Pick default process row (`proc_id` + `ctrl_proc_id`) for file upload and finish_ctrl_proc control.
 * Prefers unfinished publication-related process items; falls back to the latest unfinished item.
 */
export function pickDefaultProcess(
  procs: readonly PublicationEasyProcRow[],
  eventKind: PublicationEventKind
): PublicationEasyProcRow | null {
  if (procs.length === 0) return null
  const isUnfinished = (p: PublicationEasyProcRow): boolean => !p.finishDate.trim()
  const unfinished = procs.filter(isUnfinished)
  const pool = unfinished.length > 0 ? unfinished : procs

  const patterns =
    eventKind === 'publication'
      ? [/公开|公布|publication/i]
      : eventKind === 'grant' || eventKind === 'certificate'
        ? [/证书|授权|办登|issue|grant/i]
        : [/公开|公布|授权|证书/i]

  for (const re of patterns) {
    const matched = pool.find(p => re.test(p.ctrlProc))
    if (matched) return matched
  }
  return unfinished[0] ?? pool[0] ?? null
}

/**
 * Compute minimal diff between current EASY case fields and desired target values.
 * Safety rule: never overwrite an existing EASY value with an empty string.
 */
export function buildCaseFieldDiff(
  current: PublicationEasyCaseFields,
  target: Partial<PublicationEditableSyncFields>
): PublicationSyncPlan {
  const entries: Array<{
    key: PublicationCaseFieldKey
    fromRaw: string
    toRaw: string
    fromDisplay: string
    toDisplay: string
  }> = [
    {
      key: 'case_status_id',
      fromRaw: current.caseStatusId.trim(),
      toRaw: (target.caseStatusId ?? '').trim(),
      fromDisplay: current.caseStatus.trim() || current.caseStatusId.trim(),
      toDisplay: (target.caseStatus ?? '').trim() || (target.caseStatusId ?? '').trim(),
    },
    {
      key: 'pub_no',
      fromRaw: current.pubNo.trim(),
      toRaw: (target.pubNo ?? '').trim(),
      fromDisplay: current.pubNo.trim(),
      toDisplay: (target.pubNo ?? '').trim(),
    },
    {
      key: 'pub_date',
      fromRaw: normalizeSyncDate(current.pubDate),
      toRaw: normalizeSyncDate(target.pubDate ?? ''),
      fromDisplay: normalizeSyncDate(current.pubDate) || current.pubDate.trim(),
      toDisplay: normalizeSyncDate(target.pubDate ?? ''),
    },
    {
      key: 'issue_no',
      fromRaw: current.issueNo.trim(),
      toRaw: (target.issueNo ?? '').trim(),
      fromDisplay: current.issueNo.trim(),
      toDisplay: (target.issueNo ?? '').trim(),
    },
    {
      key: 'issue_date',
      fromRaw: normalizeSyncDate(current.issueDate),
      toRaw: normalizeSyncDate(target.issueDate ?? ''),
      fromDisplay: normalizeSyncDate(current.issueDate) || current.issueDate.trim(),
      toDisplay: normalizeSyncDate(target.issueDate ?? ''),
    },
    {
      key: 'certificate_no',
      fromRaw: current.certificateNo.trim(),
      toRaw: (target.certificateNo ?? '').trim(),
      fromDisplay: current.certificateNo.trim(),
      toDisplay: (target.certificateNo ?? '').trim(),
    },
    {
      key: 'expire_date',
      fromRaw: normalizeSyncDate(current.expireDate),
      toRaw: normalizeSyncDate(target.expireDate ?? ''),
      fromDisplay: normalizeSyncDate(current.expireDate) || current.expireDate.trim(),
      toDisplay: normalizeSyncDate(target.expireDate ?? ''),
    },
  ]

  const patch: Partial<Record<PublicationCaseFieldKey, string>> = {}
  const diffs: PublicationSyncFieldDiff[] = entries.map(entry => {
    const compareFrom = entry.key === 'case_status_id' ? entry.fromRaw.toLowerCase() : entry.fromRaw
    const compareTo = entry.key === 'case_status_id' ? entry.toRaw.toLowerCase() : entry.toRaw
    const validTarget = Boolean(entry.toRaw)
    const changed = validTarget && compareFrom !== compareTo
    if (changed) {
      patch[entry.key] = entry.toRaw
    }
    return {
      key: entry.key,
      label: FIELD_LABELS[entry.key],
      from: entry.fromDisplay,
      to: validTarget ? entry.toDisplay : entry.fromDisplay,
      changed,
    }
  })

  return {
    diffs,
    patch,
    hasChanges: Object.keys(patch).length > 0,
  }
}

/**
 * Build EASY PatentAction.ashx Element XML containing case_id and ONLY changed fields.
 */
export function buildCaseInfoUpdateElement(
  caseId: string,
  patch: Partial<Record<PublicationCaseFieldKey, string>>
): string {
  const safeCaseId = caseId.trim()
  const parts: string[] = [`&lt;case_id&gt;${escapeEasyXmlValue(safeCaseId)}&lt;/case_id&gt;`]

  for (const key of Object.keys(FIELD_LABELS) as PublicationCaseFieldKey[]) {
    const raw = patch[key]
    if (raw === undefined || !raw.trim()) continue
    const normalized = DATE_FIELDS.has(key) ? normalizeSyncDate(raw) : raw.trim()
    if (!normalized) continue
    parts.push(`&lt;${key}&gt;${escapeEasyXmlValue(normalized)}&lt;/${key}&gt;`)
  }

  return `&lt;p_case_info&gt;${parts.join('')}&lt;/p_case_info&gt;`
}

export function buildPublicationWalScope(params: {
  easyOrigin: string
  operatorId: string
  step: 'upload-file' | 'update-case' | 'create-dispatch'
  caseId: string
  businessKey: string
}): string {
  return JSON.stringify([
    'publication-intake',
    params.easyOrigin,
    params.operatorId.trim().toLowerCase(),
    params.step,
    params.caseId.trim().toLowerCase(),
    params.businessKey.trim(),
  ])
}

/** Deterministic short key for WAL idempotency without pulling crypto dependencies into pure domain. */
export function computeSyncKey(parts: readonly string[]): string {
  const input = parts.join('|')
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
