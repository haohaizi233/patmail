import { describe, expect, it } from 'vitest'
import {
  bilingualCandidateTier,
  buildInventorAlertDialogPayload,
  hasChineseCharacters,
  inventorCompletenessScore,
  inventorRowMatchesName,
  isEnglishInventorName,
  normalizeInventorNameKey,
  rankInventorCandidates,
} from '../../../src/workflow/geely-inventor-matching'

describe('geely-inventor-matching', () => {
  it('normalizes names and detects Chinese vs English inventor names', () => {
    expect(normalizeInventorNameKey('  lu   jianbo ')).toBe('LU JIANBO')
    expect(hasChineseCharacters('吕健波')).toBe(true)
    expect(hasChineseCharacters('LU JIANBO')).toBe(false)
    expect(isEnglishInventorName('LU JIANBO')).toBe(true)
    expect(isEnglishInventorName('吕健波')).toBe(false)
    expect(isEnglishInventorName('吕健波 LU JIANBO')).toBe(false)
  })

  it('matches against both Chinese and English fields case-insensitively', () => {
    expect(inventorRowMatchesName('lu  jianbo', { nameCn: '吕健波', nameEn: 'LU JIANBO' })).toBe(true)
    expect(inventorRowMatchesName('吕健波', { nameCn: '吕健波', nameEn: 'LU JIANBO' })).toBe(true)
    expect(inventorRowMatchesName('ZHANG SAN', { nameCn: '吕健波', nameEn: 'LU JIANBO' })).toBe(false)
  })

  it('ranks bilingual > Chinese-only > English-only, then completeness, sn, original order', () => {
    const candidates = [
      { id: 'en-only', nameCn: 'LU JIANBO', nameEn: '', idNumber: '', sn: 1 },
      { id: 'cn-only', nameCn: '吕健波', nameEn: '', idNumber: '', sn: 2 },
      { id: 'bilingual-empty', nameCn: '吕健波', nameEn: 'LU JIANBO', idNumber: '', sn: 3 },
      { id: 'bilingual-id', nameCn: '吕健波', nameEn: 'LU JIANBO', idNumber: 'A23337679', sn: 4 },
    ]
    expect(bilingualCandidateTier(candidates[3])).toBe(2)
    expect(bilingualCandidateTier(candidates[1])).toBe(1)
    expect(bilingualCandidateTier(candidates[0])).toBe(0)
    expect(inventorCompletenessScore(candidates[3])).toBe(8)
    const ranked = rankInventorCandidates(candidates, c => c)
    expect(ranked.map(c => c.id)).toEqual(['bilingual-id', 'bilingual-empty', 'cn-only', 'en-only'])
  })

  it('builds alert dialog payload for all 4 notice reasons', () => {
    expect(buildInventorAlertDialogPayload([])).toBeNull()
    const payload = buildInventorAlertDialogPayload([
      {
        caseNumber: 'JL266606',
        notices: [
          {
            inventorName: 'LU JIANBO',
            matchCount: 0,
            selectedId: '',
            isEnglish: true,
            selectedSummary: '美国 / 护照 / A23337679',
            reason: 'created_new',
          },
          {
            inventorName: 'LU JIANBO',
            matchCount: 1,
            selectedId: 'b-1',
            selectedNameCn: '吕健波',
            isEnglish: true,
            reason: 'replaced_with_bilingual',
          },
          {
            inventorName: 'LU JIANBO',
            matchCount: 2,
            selectedId: 'b-1',
            selectedNameCn: '吕健波',
            selectedSummary: '证件:A23337679',
            isEnglish: true,
            reason: 'ambiguous',
          },
          {
            inventorName: '程磊磊',
            matchCount: 2,
            selectedId: 'c-1',
            reason: 'deduplicated',
          },
        ],
      },
    ])
    expect(payload).not.toBeNull()
    expect(payload?.rows).toHaveLength(4)
    expect(payload?.rows[0][2]).toBe('新建发明人')
    expect(payload?.rows[0][3]).toContain('英文名请核对库中是否已有中文名档案')
    expect(payload?.rows[1][2]).toBe('已换中文名档案')
    expect(payload?.rows[1][3]).toContain('吕健波')
    expect(payload?.rows[2][3]).toContain('已优先选中英文档案「吕健波」')
    expect(payload?.rows[3][3]).toContain('原站重复记录已优先选第 1 条')
  })
})
