import { describe, expect, it } from 'vitest'
import {
  isLawRemarkPdfLaws,
  isLawRemarkPdfRef,
  isPatentLawCitation,
} from '../../../src/shared/law-remarks'
import {
  extractCheckedConclusionLaws,
  extractPatentLawCitations,
} from '../../../src/workflow/oa-pdf-laws'

describe('oa-pdf-laws citation normalization and section-6 filtering', () => {
  it('normalizes patent law citations including omitted 第 before 款 and compound lines', () => {
    expect(extractPatentLawCitations('本申请不符合专利法第9条1款的规定。')).toEqual(['专利法第9条第1款'])
    expect(extractPatentLawCitations('权利要求 1-10 不具备专利法第 22 条第 3 款规定的创造性。')).toEqual(['专利法第22条第3款'])
    expect(extractPatentLawCitations('说明书不符合专利法第 26 条第 3 款的规定。')).toEqual(['专利法第26条第3款'])
    expect(extractPatentLawCitations('申请不符合专利法第 26 条第 5 款或者实施细则第 29 条的规定。')).toEqual([
      '专利法第26条第5款',
      '专利法实施细则第29条',
    ])
    expect(extractPatentLawCitations('权利要求 不符合专利法实施细则第 22 条的规定。')).toEqual(['专利法实施细则第22条'])
    expect(extractPatentLawCitations('申请的内容属于专利法第 5 条规定的不授予专利权的范围。')).toEqual(['专利法第5条'])
  })

  it('extracts only checked lines inside section 6 and ignores procedural sections 1-5 and 7+', () => {
    const laws = extractCheckedConclusionLaws([
      { text: '1.应申请人提出的实质审查请求，根据专利法第 35 条第 1 款的规定', checked: true },
      { text: '5.本通知书是在进行了检索的情况下作出的。', checked: true },
      { text: '6.审查的结论性意见：', checked: false },
      { text: '关于说明书：', checked: false },
      { text: '说明书不符合专利法第 26 条第 3 款的规定。', checked: true },
      { text: '说明书不符合专利法第 33 条的规定。', checked: false },
      { text: '关于权利要求书：', checked: false },
      { text: '权利要求 不符合专利法第 22 条第 2 款的规定。', checked: false },
      { text: '本申请不符合专利法第9条1款的规定。', checked: true },
      { text: '申请不符合专利法第 26 条第 5 款或者实施细则第 29 条的规定。', checked: true },
      { text: '7.基于上述结论性意见，审查员认为：', checked: false },
      { text: '专利法第 37 条的规定逾期不答复视为撤回', checked: true },
    ])
    expect(laws).toEqual([
      '专利法第26条第3款',
      '专利法第9条第1款',
      '专利法第26条第5款',
      '专利法实施细则第29条',
    ])
  })

  it('handles wrapped continuation lines inside section 6 without pulling subsequent checked rows', () => {
    const laws = extractCheckedConclusionLaws([
      { text: '6.审查的结论性意见：', checked: false },
      { text: '本申请不符合专利法第 26 条第 5 款或者', checked: true },
      { text: '实施细则第 29 条的规定。', checked: false },
      { text: '权利要求 1-3 不具备专利法第 22 条第 3 款规定的创造性。', checked: true },
      { text: '上述结论性意见的具体分析见本通知书的正文部分。', checked: false },
    ])
    expect(laws).toEqual([
      '专利法第26条第5款',
      '专利法实施细则第29条',
      '专利法第22条第3款',
    ])
  })

  it('validates shared PDF law guards strictly', () => {
    expect(isPatentLawCitation('专利法第9条第1款')).toBe(true)
    expect(isPatentLawCitation('专利法实施细则第29条')).toBe(true)
    expect(isPatentLawCitation('专利法第9条1款')).toBe(false)
    expect(isPatentLawCitation('任意备注')).toBe(false)
    expect(isLawRemarkPdfLaws(['专利法第9条第1款', '专利法第22条第3款'])).toBe(true)
    expect(isLawRemarkPdfLaws([])).toBe(false)
    expect(isLawRemarkPdfLaws(['bad'])).toBe(false)
    expect(isLawRemarkPdfRef({
      caseId: '11111111-1111-1111-1111-111111111111',
      procId: '22222222-2222-2222-2222-222222222222',
      fileNo: 'A00110943732',
      fileName: 'PA2313668CN-第一次审查意见通知书.pdf',
    })).toBe(true)
    expect(isLawRemarkPdfRef({
      caseId: '11111111-1111-1111-1111-111111111111',
      procId: '22222222-2222-2222-2222-222222222222',
      fileNo: 'A001;BAD',
      fileName: 'x.pdf',
    })).toBe(false)
  })
})
