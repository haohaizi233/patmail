import { describe, expect, it } from 'vitest'
import {
  build360PlanSheets,
  classify360Files,
  default360UpdateStart,
  derive360RequiredFields,
  determine360Branch,
  extract360ReviewRound,
  format360UploadFileName,
  is360ManualHandleDesc,
  map360GeneralNoticeType,
  numberToChineseRound,
  shouldSkip360Examination,
  shouldSkip360Task,
  type Qihu360FileRecord,
  type Qihu360IpmsMatch,
} from '../../src/workflow/qihu360-transfer'

function makeRecord(overrides: Partial<Qihu360FileRecord> & { fileId: string; fileDescription: string }): Qihu360FileRecord {
  return {
    fileNo: 'F001',
    fileName: `${overrides.fileDescription}.pdf`,
    fileStatus: 'UN',
    caseId: 'case-1',
    caseName: '360安全专利',
    caseVolume: 'PA260001CN',
    customerVolume: '360-2026-001',
    applicationNo: '202610000001.1',
    applicationType: '发明',
    customerName: '三六零',
    uploadTime: '2026-12-01',
    officialPostDate: '2026-12-01',
    ...overrides,
  }
}

describe('qihu360-transfer pure logic', () => {
  it('determines all 4 branches from file description', () => {
    expect(determine360Branch('驳回决定')).toBe('rejection')
    expect(determine360Branch('第一次审查意见通知书')).toBe('examination')
    expect(determine360Branch('第2次审查意见通知书')).toBe('examination')
    expect(determine360Branch('专利申请受理通知书')).toBe('acceptance')
    expect(determine360Branch('发明专利申请初步审查合格通知书')).toBe('general')
  })

  it('extracts Chinese and numeric review rounds and converts back to Chinese', () => {
    expect(extract360ReviewRound('第一次审查意见通知书')).toBe(1)
    expect(extract360ReviewRound('第三次审查意见通知书')).toBe(3)
    expect(extract360ReviewRound('第十二次审查意见通知书')).toBe(12)
    expect(extract360ReviewRound('第2次审查意见通知书')).toBe(2)
    expect(extract360ReviewRound('专利申请受理通知书')).toBeNull()

    expect(numberToChineseRound(1)).toBe('一')
    expect(numberToChineseRound(2)).toBe('二')
    expect(numberToChineseRound(10)).toBe('十')
    expect(numberToChineseRound(12)).toBe('十二')
    expect(numberToChineseRound(23)).toBe('二十三')
  })

  it('maps all 6 special general notice types and passes through others', () => {
    expect(map360GeneralNoticeType('国际申请进入中国国家阶段初步审查合格通知书')).toBe('发明专利申请初步审查合格通知书')
    expect(map360GeneralNoticeType('国际申请进入中国国家阶段通知书')).toBe('发明专利申请公布及进入实质审查阶段通知书')
    expect(map360GeneralNoticeType('专利权届满终止通知书')).toBe('专利权终止通知书')
    expect(map360GeneralNoticeType('外观设计专利权评价报告')).toBe('专利权评价报告')
    expect(map360GeneralNoticeType('发明专利证书(签章)')).toBe('发明专利证书')
    expect(map360GeneralNoticeType('实用新型专利证书(签章)')).toBe('实用新型专利证书')
    expect(map360GeneralNoticeType('外观设计专利证书(签章)')).toBe('外观设计专利证书')
    expect(map360GeneralNoticeType('变更著录项目手续合格通知书')).toBe('手续合格通知书')
    expect(map360GeneralNoticeType('办理登记手续通知书')).toBe('办理登记手续通知书')
  })

  it('derives required 360 form fields per branch and general notice type', () => {
    expect(derive360RequiredFields('rejection', '驳回决定', false)).toEqual(['OFFICIALSENDDATE'])
    expect(derive360RequiredFields('examination', '第二次审查意见通知书', false)).toEqual(['OFFICIALSENDDATE'])
    expect(derive360RequiredFields('acceptance', '专利申请受理通知书', false)).toEqual(['APPNO', 'APPDATE', 'CLAIMSCOUNT'])
    expect(derive360RequiredFields('acceptance', '专利申请受理通知书', true)).toEqual(['APPNO', 'APPDATE', '外观设计简要说明'])

    expect(derive360RequiredFields('general', '办理登记手续通知书', false)).toEqual(['REGPAYYEAR', 'REGISTERDATE'])
    expect(derive360RequiredFields('general', '发明专利申请初步审查合格通知书', false)).toEqual(['FIRSTSTANDARDDATE'])
    expect(derive360RequiredFields('general', '发明专利申请公布通知书', false)).toEqual(['OPENNO', 'OPENDATE'])
    expect(derive360RequiredFields('general', '发明专利申请公布及进入实质审查阶段通知书', false)).toEqual(['OPENNO', 'OPENDATE', 'ENTEREXAMDATE'])
    expect(derive360RequiredFields('general', '国际申请进入中国国家阶段通知书', false)).toEqual(['OPENNO', 'OPENDATE', 'ENTEREXAMDATE'])
    expect(derive360RequiredFields('general', '发明专利申请进入实质审查阶段通知书', false)).toEqual(['ENTEREXAMDATE'])
    expect(derive360RequiredFields('general', '发明专利证书(签章)', false)).toEqual(['REGPUBLISHDATE'])
    expect(derive360RequiredFields('general', '专利权终止通知书', false)).toEqual(['OFFICIALSENDDATE'])
  })

  it('skips N>=2 examination only when 360 status already contains N通答复', () => {
    expect(shouldSkip360Examination(1, '一通答复')).toBeNull()
    expect(shouldSkip360Examination(2, '二通答复')).toBe('360案件已处于「二通答复」，自动跳过')
    expect(shouldSkip360Examination(3, '三通答复')).toBe('360案件已处于「三通答复」，自动跳过')
    expect(shouldSkip360Examination(2, '一通答复')).toBeNull()
    expect(shouldSkip360Examination(2, '实审中')).toBeNull()
    expect(shouldSkip360Examination(null, '二通答复')).toBeNull()
  })

  it('skips manual-handle notices and 办理登记手续通知书 when status is 授权办登', () => {
    expect(is360ManualHandleDesc('办理手续补正通知书')).toBe(true)
    expect(is360ManualHandleDesc('审查业务专用函')).toBe(true)
    expect(is360ManualHandleDesc('退款审批通知书')).toBe(true)
    expect(is360ManualHandleDesc('手续合格通知书')).toBe(false)

    expect(
      shouldSkip360Task({ branch: 'general', fileDescription: '审查业务专用函', reviewRound: null }, '')
    ).toBe('属于需人工处理官文，自动跳过')
    expect(
      shouldSkip360Task({ branch: 'general', fileDescription: '办理登记手续通知书', reviewRound: null }, '授权办登')
    ).toBe('360案件已处于「授权办登」，自动跳过')
    expect(
      shouldSkip360Task({ branch: 'general', fileDescription: '办理登记手续通知书', reviewRound: null }, '实质审查')
    ).toBeNull()
  })

  it('computes default updateStart as YYYY-01-01', () => {
    expect(default360UpdateStart(new Date('2026-12-08T00:00:00Z'))).toBe('2026-01-01')
  })

  it('routes rows, attaches targetNoticeType & requiredFields, and exports IPMS matches into sheets', () => {
    const rows: Qihu360FileRecord[] = [
      makeRecord({ fileId: 'f1', fileDescription: '驳回决定', customerVolume: '360-B' }),
      makeRecord({ fileId: 'f2', fileDescription: '第二次审查意见通知书', customerVolume: '360-A' }),
      makeRecord({ fileId: 'f3', fileDescription: '专利申请受理通知书', customerVolume: '360-C', applicationType: '外观设计' }),
      makeRecord({ fileId: 'f4', fileDescription: '国际申请进入中国国家阶段通知书', customerVolume: '360-D', publicationNo: 'CN 123270501 A' }),
      makeRecord({ fileId: 'f5', fileDescription: '第一次审查意见通知书', customerVolume: '' }),
    ]

    const plan = classify360Files(rows)
    expect(plan.tasks).toHaveLength(4)
    expect(plan.missingManagerNoRows.map(r => r.fileId)).toEqual(['f5'])

    const exam = plan.tasks.find(t => t.fileId === 'f2')!
    expect(exam.branch).toBe('examination')
    expect(exam.reviewRound).toBe(2)
    expect(exam.workClass).toBe('第二次审查')
    expect(exam.targetNoticeType).toBe('第二次审查意见通知书')

    const acc = plan.tasks.find(t => t.fileId === 'f3')!
    expect(acc.branch).toBe('acceptance')
    expect(acc.isDesignCase).toBe(true)
    expect(acc.requiredFields).toContain('外观设计简要说明')

    const intl = plan.tasks.find(t => t.fileId === 'f4')!
    expect(intl.targetNoticeType).toBe('发明专利申请公布及进入实质审查阶段通知书')
    expect(intl.requiredFields).toEqual(['OPENNO', 'OPENDATE', 'ENTEREXAMDATE'])
    expect(intl.publicationNo).toBe('CN 123270501 A')

    const matches = new Map<string, Qihu360IpmsMatch>([
      [
        '360-A',
        {
          managerNo: '360-A',
          found: true,
          caseId: 'CASE-A',
          statusCode: '020400',
          statusName: '二通答复',
          workflowName: 'OA答复',
          taskName: '代理所提交答复',
          appTypeName: '发明',
          appNo: '202510000001.1',
          appDate: '2025-01-01',
        },
      ],
    ])

    const sheets = build360PlanSheets(plan, matches)
    expect(sheets.map(s => s.name)).toEqual(['360转文执行计划', '缺少客户文号'])
    expect(sheets[0].rows).toHaveLength(5)
    expect(sheets[0].rows[1]).toContain('CASE-A')
    expect(sheets[0].rows[1]).toContain('360案件已处于「二通答复」，自动跳过')
    expect(sheets[1].rows).toHaveLength(2)
  })

  it('falls back to fileName for reviewRound and applicationNo for design detection', () => {
    const plan = classify360Files([
      makeRecord({
        fileId: 'f-n',
        fileDescription: '第N次审查意见通知书',
        fileName: 'PA21124361CN-第三次审查意见通知书.pdf',
        customerVolume: 'P20210378',
      }),
      makeRecord({
        fileId: 'f-d',
        fileDescription: '专利申请受理通知书',
        fileName: 'PA26316293CND-专利申请受理通知书.pdf',
        customerVolume: 'P20260099G',
        applicationNo: '202630649388.1',
        applicationType: '',
      }),
    ])

    const exam = plan.tasks.find(t => t.fileId === 'f-n')!
    expect(exam.reviewRound).toBe(3)
    expect(exam.workClass).toBe('第三次审查')
    expect(exam.targetNoticeType).toBe('第三次审查意见通知书')

    const acc = plan.tasks.find(t => t.fileId === 'f-d')!
    expect(acc.isDesignCase).toBe(true)
    expect(acc.requiredFields).toEqual(['APPNO', 'APPDATE', '外观设计简要说明'])
  })

  it('formats 360 upload filename using EASY 360命名 template (客户文号-我方文号-文件描述)', () => {
    expect(
      format360UploadFileName({
        customerVolume: 'P2026001',
        caseVolume: 'PA260001CN',
        fileDescription: '第一次审查意见通知书',
        fileName: 'raw-guid-name.pdf',
      })
    ).toBe('P2026001-PA260001CN-第一次审查意见通知书.pdf')

    expect(
      format360UploadFileName({
        customerVolume: 'P2026/001;A',
        caseVolume: 'PA260001CN',
        fileDescription: '办理登记手续通知书',
        fileName: 'notice.PDF',
      })
    ).toBe('P2026_001_A-PA260001CN-办理登记手续通知书.pdf')

    expect(
      format360UploadFileName({
        customerVolume: '',
        caseVolume: '',
        fileDescription: '',
        fileName: 'fallback-file.pdf',
      })
    ).toBe('fallback-file.pdf')

    const longName = format360UploadFileName({
      customerVolume: 'C'.repeat(80),
      caseVolume: 'W'.repeat(80),
      fileDescription: 'D'.repeat(80),
      fileName: 'x.pdf',
    })
    expect(longName.length).toBeLessThanOrEqual(180)
    expect(longName.endsWith('.pdf')).toBe(true)
  })
})
