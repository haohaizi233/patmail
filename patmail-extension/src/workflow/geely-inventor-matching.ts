import type { GeelyMultipleInventorNotice } from '../shared/geely-proposal-channel'

export interface InventorCandidateFields {
  nameCn?: string
  nameEn?: string
  idNumber?: string
  code?: string
  email?: string
  mobile?: string
  sn?: unknown
}

export function normalizeInventorNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toUpperCase()
}

export function hasChineseCharacters(name: string): boolean {
  return /[\u4e00-\u9fff]/.test(name)
}

export function isEnglishInventorName(name: string): boolean {
  return /[A-Za-z]/.test(name) && !hasChineseCharacters(name)
}

export function inventorRowMatchesName(
  targetName: string,
  row: Pick<InventorCandidateFields, 'nameCn' | 'nameEn'>
): boolean {
  const target = normalizeInventorNameKey(targetName)
  if (!target) return false
  const cn = normalizeInventorNameKey(row.nameCn ?? '')
  const en = normalizeInventorNameKey(row.nameEn ?? '')
  return target === cn || target === en
}

export function bilingualCandidateTier(
  row: Pick<InventorCandidateFields, 'nameCn' | 'nameEn'>
): number {
  const hasCn = hasChineseCharacters(row.nameCn ?? '')
  const hasEn = Boolean((row.nameEn ?? '').trim())
  if (hasCn && hasEn) return 2
  if (hasCn) return 1
  return 0
}

export function inventorCompletenessScore(
  row: Pick<InventorCandidateFields, 'idNumber' | 'code' | 'email' | 'mobile'>
): number {
  let score = 0
  if ((row.idNumber ?? '').trim()) score += 8
  if ((row.code ?? '').trim()) score += 4
  if ((row.email ?? '').trim()) score += 2
  if ((row.mobile ?? '').trim()) score += 1
  return score
}

function parseSortableNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) {
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return Number.POSITIVE_INFINITY
}

export function rankInventorCandidates<T>(
  candidates: readonly T[],
  extract: (item: T) => InventorCandidateFields
): T[] {
  return candidates
    .map((item, index) => ({ item, index, fields: extract(item) }))
    .sort((a, b) => {
      const tierDiff = bilingualCandidateTier(b.fields) - bilingualCandidateTier(a.fields)
      if (tierDiff !== 0) return tierDiff
      const scoreDiff = inventorCompletenessScore(b.fields) - inventorCompletenessScore(a.fields)
      if (scoreDiff !== 0) return scoreDiff
      const snA = parseSortableNumber(a.fields.sn)
      const snB = parseSortableNumber(b.fields.sn)
      if (Number.isFinite(snA) && Number.isFinite(snB) && snA !== snB) return snA - snB
      return a.index - b.index
    })
    .map(entry => entry.item)
}

export interface InventorAlertDialogPayload {
  title: string
  message: string
  headers: string[]
  rows: string[][]
}

export function buildInventorAlertDialogPayload(
  entries: Array<{ caseNumber: string; notices: GeelyMultipleInventorNotice[] }>
): InventorAlertDialogPayload | null {
  const rows: string[][] = []
  for (const entry of entries) {
    for (const notice of entry.notices) {
      const isEng = notice.isEnglish ?? isEnglishInventorName(notice.inventorName)
      let tag = `${notice.matchCount} 条`
      let detail = ''
      if (notice.reason === 'created_new') {
        tag = '新建发明人'
        detail = `EASY 客户库未查到，已用已知信息新建${notice.selectedSummary ? `（${notice.selectedSummary}）` : ''}${isEng ? '；英文名请核对库中是否已有中文名档案' : '，请到 EASY 核对'}`
      } else if (notice.reason === 'replaced_with_bilingual') {
        tag = '已换中文名档案'
        detail = `已用库中带中文名及证件号的完整档案${notice.selectedNameCn ? `（${notice.selectedNameCn}）` : ''}替换原空证件英文名记录，请核对`
      } else if (notice.reason === 'ambiguous') {
        detail = `${notice.selectedNameCn && isEng ? `已优先选中英文档案「${notice.selectedNameCn}」` : '已默认选第 1 条'}${notice.selectedSummary ? `（${notice.selectedSummary}）` : ''}，请到 EASY 核对`
      } else {
        detail = `${notice.selectedNameCn && isEng ? `已优先选中英文档案「${notice.selectedNameCn}」` : '原站重复记录已优先选第 1 条'}${notice.selectedSummary ? `（${notice.selectedSummary}）` : ''}，建议核对`
      }
      rows.push([entry.caseNumber, notice.inventorName, tag, detail])
    }
  }
  if (rows.length === 0) return null
  return {
    title: `提醒：${rows.length} 处发明人需要核对（同名/英文名/新建）`,
    message:
      '以下提案在 EASY 处理发明人时遇到多条同名记录、英文名映射或库中无记录已自动新建的情况。请务必前往 EASY 核对是否为正确发明人（特别是英文名是否已有中文名档案），如有误请手动调整。',
    headers: ['客户文号', '发明人', '情况', '处理与核对说明'],
    rows,
  }
}
