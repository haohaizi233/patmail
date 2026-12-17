import { describe, expect, it } from 'vitest'
import {
  buildGeelyFilingSyncPayload,
  buildGeelyGrantExportRows,
  computeGeelyFilingDiff,
  filterExportRowsByColumns,
  geelyBusinessDeskScope,
  isGeelyFilingPayloadSatisfied,
  parseGeelyBusinessDeskSnapshot,
  parseGeelyExamineDelay,
  parseGeelyFilingMail,
  parseGeelyGenericMail,
  parseGeelyGrantMail,
  pickBestGeelyApplicantCandidate,
  pickGeelyRegistrationProc,
  resolveGeelyBusinessPreset,
  scoreGeelyApplicantCandidate,
  sortAndDedupeGeelyCandidates,
} from '../../../src/workflow/geely-business'
import type { GeelyEasyCaseSnapshot, GeelyGrantCaseSnapshot } from '../../../src/shared/geely-proposal-channel'
import { xlsxBookBytes, xlsxBytes } from '../../../src/customer/xlsx-table'

const REAL_JL263922_MAIL = `深圳市世纪恒程知识产权代理事务所:

你好，
        题述专利申请稿件已审核通过，请按照下述信息尽快完成递交，并反馈交局文件。

案卷编号： JL263922

专利名称： 感知融合算法优化专利集群-07-一种基于无人机辅助车载鸟瞰图校正与车位感知真值生成的方法及系统
专利类型：
发明

申
 请  人： 浙江吉利控股集团有限公司,吉利汽车研究院（宁波）有限公司
所有发明人： 陈曦,简守斌,陈杨,金晨
所有发明人证件信息：
陈曦(中国,身份证,230606199211292061)
简守斌(中国,身份证,330327198906130418)
陈杨(中国,身份证,340822199112163711)
金晨(中国,身份证,41132119961219291X)
提前公开： 是
费用减缓： 不减缓

加快方式： 无
审查策略： 正常审查

延迟时间：

保密审查： 否

申请时提实审： 是

是否同日申请： 否
专利工程师： 徐陆萍(13773796479,Luping.Xu1@geely.com,在职)
申请途径：
普通申请

要求优先权：`

const REAL_JL267354_MAIL = `深圳市世纪恒程知识产权代理事务所:

你好，
        题述专利申请稿件已审核通过，请按照下述信息尽快完成递交，并反馈交局文件。

案卷编号： JL267354
专利名称： 充电车
专利类型： 外观设计
申请人： 四川沃飞长空科技股份有限公司
所有发明人： 薛松柏,李清,孙滋夏
所有发明人证件信息：
薛松柏(中国,身份证,510623198509183211)
李清(中国,身份证,510724198706256119)
孙滋夏(中国,身份证,513022198807030073)
提前公开：
费用减缓： 减缓比例85%
加快方式：
审查策略： 正常审查
延迟时间：
保密审查： 否
申请时提实审：
是否同日申请： 否`

const REAL_JL262356_GRANT_MAIL = `您好，题述案件"JL262356 "授权办登处理意见如下，请及时登陆系统处理。

案卷编号：JL262356
专利名称：控制面板及其主体
专利工程师：鲍桂清(17358533041,Guiqing.Bao@aerofugia.com,在职)

是否分案：否
是否缴费：是

       缴费要求：正常缴费

决策理由：

申请号：202630377895.4

        申请国家：中国(CN)`

function makeEasyCase(overrides: Partial<GeelyEasyCaseSnapshot> = {}): GeelyEasyCaseSnapshot {
  return {
    caseId: 'case-1',
    caseVolume: 'PA2610758CND',
    customerVolume: 'JL263922',
    customerId: 'cust-1',
    caseName: '感知融合算法优化专利集群-07-一种基于无人机辅助车载鸟瞰图校正与车位感知真值生成的方法及系统',
    appNo: '',
    caseStatus: '未递交',
    countryName: '中国',
    flags: {
      is_essence_exam: false,
      is_ahead_pub: false,
      is_confidential_request: false,
      is_speed_checkd: false,
      is_request_das: true,
      hearing_the_case: false,
      is_fast_services_case: false,
      is_fee_reduce: false,
      is_examine_delay: false,
    },
    feeReduceStage: 'a',
    feeReduceGrade: '',
    examineDelay: '',
    applicants: [{ applicantId: 'app-1', name: '浙江吉利控股集团有限公司' }],
    inventors: [{ inventorId: 'inv-1', name: '陈曦', idNumber: '230606199211292061', country: '中国' }],
    customerApplicants: [
      { applicantId: 'app-1', name: '浙江吉利控股集团有限公司' },
      { applicantId: 'app-2', name: '吉利汽车研究院（宁波）有限公司' },
    ],
    ...overrides,
  }
}

describe('geely-business domain logic', () => {
  it('keeps the same inventor when the mail uses the English name and the document number matches', () => {
    const mail = parseGeelyFilingMail('JL263922_代理机构递交',
      '申请人：甲公司\n所有发明人：Alex Chen、甲\n所有发明人证件信息：\nAlex Chen(美国,护照,TEST-PASS)\n甲(中国,身份证,TEST-A)')
    const bilingual = { inventorId: 'i1', name: '陈某', nameEn: 'ALEX  CHEN', idNumber: 'test-pass', country: '美国' }
    const live = makeEasyCase({
      applicants: [{ applicantId: 'a1', name: '甲公司' }],
      inventors: [bilingual, { inventorId: 'i2', name: '甲', idNumber: 'TEST-A', country: '中国' }],
    })
    const diff = computeGeelyFilingDiff(mail, live)
    expect(diff.missingInventors).toEqual([])
    expect(diff.inventorRemovals).toEqual([])
    expect(diff.hasActionableChanges).toBe(false)
    const payload = buildGeelyFilingSyncPayload(mail, live, diff)
    expect(isGeelyFilingPayloadSatisfied(payload, live)).toBe(true)
    const conflict = { ...live, inventors: [{ ...bilingual, idNumber: 'ANOTHER-PASS' }, live.inventors[1]] }
    expect(isGeelyFilingPayloadSatisfied(payload, conflict)).toBe(false)
    const oldCache = { ...live, inventors: [{ ...bilingual, nameEn: '' }, live.inventors[1]] }
    const unresolved = computeGeelyFilingDiff(mail, oldCache)
    expect(unresolved.inventorRemovals).toEqual([])
    expect(unresolved.hasActionableChanges).toBe(false)
    expect(unresolved.summaryTags.join(' ')).toContain('待核对')
  })

  it('treats removal and order as changes and rejects a readback containing extra parties', () => {
    const mail = parseGeelyFilingMail('JL263922_代理机构递交',
      '申请人：甲公司、乙公司\n所有发明人：乙、甲\n所有发明人证件信息：\n乙(中国,身份证,TEST-B)\n甲(中国,身份证,TEST-A)')
    const live = makeEasyCase({
      applicants: [{ applicantId: 'a2', name: '乙公司' }, { applicantId: 'a1', name: '甲公司' }, { applicantId: 'a3', name: '旧公司' }],
      inventors: [
        { inventorId: 'i1', name: '甲', country: '中国', idNumber: 'TEST-A' },
        { inventorId: 'i2', name: '乙', country: '中国', idNumber: 'TEST-B' },
        { inventorId: 'i3', name: '旧人', country: '中国', idNumber: '' },
      ],
    })
    const diff = computeGeelyFilingDiff(mail, live)
    expect(diff.hasActionableChanges).toBe(true)
    const payload = buildGeelyFilingSyncPayload(mail, live, diff)
    expect(payload.exactApplicants).toEqual(['甲公司', '乙公司'])
    expect(payload.exactInventors?.map(i => i.name)).toEqual(['乙', '甲'])
    expect(isGeelyFilingPayloadSatisfied(payload, live)).toBe(false)
    expect(isGeelyFilingPayloadSatisfied(payload, {
      ...live, applicants: [live.applicants[1], live.applicants[0]], inventors: [live.inventors[1], live.inventors[0]],
    })).toBe(true)
  })

  it('requires a nonempty explicit list before permitting removal and uses the explicit inventor order', () => {
    const mail = parseGeelyFilingMail('JL263922_代理机构递交',
      '申请人：\n所有发明人：甲\n所有发明人证件信息：\n旧人(中国,身份证,TEST-X)\n甲(中国,身份证,TEST-A)')
    const live = makeEasyCase()
    const payload = buildGeelyFilingSyncPayload(mail, live, computeGeelyFilingDiff(mail, live))
    expect(payload.exactApplicants).toBeUndefined()
    expect(payload.exactInventors?.map(i => i.name)).toEqual(['甲'])
    expect(payload.inventorsToAdd.map(i => i.name)).toEqual(['甲'])
  })
  it('resolves business presets accurately including custom keyword fallback', () => {
    expect(resolveGeelyBusinessPreset('代理机构确认收到委托').mode).toBe('proposal-create')
    expect(resolveGeelyBusinessPreset('代理机构递交').mode).toBe('filing-sync')
    expect(resolveGeelyBusinessPreset('授权办登意见').mode).toBe('grant-export')
    expect(resolveGeelyBusinessPreset('某个自定义主题').id).toBe('__custom__')
  })

  it('parses JL263922 filing mail with broken applicant label and 4 inventors', () => {
    const mail = parseGeelyFilingMail('JL263922_代理机构递交', REAL_JL263922_MAIL)
    expect(mail.caseNumber).toBe('JL263922')
    expect(mail.patentType).toBe('发明')
    expect(mail.applicants).toEqual(['浙江吉利控股集团有限公司', '吉利汽车研究院（宁波）有限公司'])
    expect(mail.inventors).toHaveLength(4)
    expect(mail.inventors[0]).toEqual({
      name: '陈曦',
      country: '中国',
      idType: '身份证',
      idNumber: '230606199211292061',
    })
    expect(mail.aheadPub).toBe(true)
    expect(mail.essenceExam).toBe(true)
    expect(mail.confidentialRequest).toBe(false)
    expect(mail.feeReduce.enabled).toBe(false)
  })

  it('parses JL267354 fee reduction 85% and computes strictly additive diff', () => {
    const mail = parseGeelyFilingMail('JL267354_代理机构递交', REAL_JL267354_MAIL)
    expect(mail.feeReduce).toMatchObject({ enabled: true, stage: 'a', grade: 'm', percent: 85 })

    const easyCase = makeEasyCase({
      customerVolume: 'JL267354',
      caseName: '充电车',
      flags: {
        is_essence_exam: true,
        is_ahead_pub: true,
        is_confidential_request: false,
        is_speed_checkd: false,
        is_request_das: true,
        hearing_the_case: false,
        is_fast_services_case: false,
        is_fee_reduce: false,
        is_examine_delay: false,
      },
      applicants: [{ applicantId: 'app-x', name: '四川沃飞长空科技股份有限公司' }],
      inventors: [],
    })
    const diff = computeGeelyFilingDiff(mail, easyCase)
    // Must NEVER uncheck existing true flags (is_essence_exam / is_ahead_pub)
    expect(diff.basicFields).toEqual({
      is_fee_reduce: 'true',
      fee_reduce_stage: 'a',
      fee_reduce_grade: 'm',
    })
    expect(diff.missingApplicants).toHaveLength(0)
    expect(diff.missingInventors).toHaveLength(3)
    expect(diff.summaryTags).toEqual(['+费减85%', '+发明人(3)'])
  })

  it('maps 70% fee reduction to grade s and builds incremental sync payload', () => {
    const mail = parseGeelyFilingMail('JL263922_代理机构递交', REAL_JL263922_MAIL)
    mail.feeReduce = { enabled: true, stage: 'a', grade: 's', percent: 70, rawText: '减缓比例70%' }
    const easyCase = makeEasyCase()
    const diff = computeGeelyFilingDiff(mail, easyCase)
    expect(diff.basicFields.fee_reduce_grade).toBe('s')
    expect(diff.missingApplicants).toEqual([
      { name: '吉利汽车研究院（宁波）有限公司', status: 'matched', applicantId: 'app-2' },
    ])
    expect(diff.missingInventors.map(i => i.name)).toEqual(['简守斌', '陈杨', '金晨'])
    const payload = buildGeelyFilingSyncPayload(mail, easyCase, diff)
    expect(payload.applicantsToAdd).toEqual([{ applicantId: 'app-2', name: '吉利汽车研究院（宁波）有限公司' }])
    expect(payload.inventorsToAdd).toHaveLength(3)
  })

  it('parses JL262356 grant mail and combines with EASY 办理登记手续 proc row', () => {
    const mail = parseGeelyGrantMail('JL262356_授权办登意见', REAL_JL262356_GRANT_MAIL)
    expect(mail.caseNumber).toBe('JL262356')
    expect(mail.applicationNo).toBe('202630377895.4')
    expect(mail.shouldPay).toBe('是')
    expect(mail.payRequirement).toBe('正常缴费')

    const easy: GeelyGrantCaseSnapshot = {
      caseId: 'c-2356',
      caseVolume: 'PA2634231CND',
      customerVolume: 'JL262356',
      caseName: '控制面板及其主体',
      appNo: '202630377895.4',
      caseStatus: '授权',
      countryName: '中国',
      isFeeReduce: true,
      feeReduceGrade: 'm',
      procs: [
        {
          procId: 'p-1',
          ctrlProc: '开卷',
          reviewStage: '',
          procStatus: '完成',
          intDueDate: '',
          cusDueDate: '',
          legalDueDate: '',
          finishDate: '2026-05-07',
          pics: '胡鑫',
          foreignPics: '',
          reviseUser: '',
          procNote: '',
        },
        {
          procId: 'p-4',
          ctrlProc: '办理登记手续',
          reviewStage: '第1年年费',
          procStatus: '',
          intDueDate: '2027-01-03',
          cusDueDate: '',
          legalDueDate: '2027-02-03',
          finishDate: '',
          pics: '方乐奕',
          foreignPics: '',
          reviseUser: '',
          procNote: '费减85%',
        },
      ],
    }

    expect(pickGeelyRegistrationProc(easy.procs)?.procId).toBe('p-4')
    const rows = buildGeelyGrantExportRows([{ mail, easy }])
    expect(rows[0]).toMatchObject({
      客户文号: 'JL262356',
      我方文号: 'PA2634231CND',
      是否缴费: '是',
      缴费要求: '正常缴费',
      处理事项: '办理登记手续',
      案件阶段: '第1年年费',
      内控期限: '2027-01-03',
      官方期限: '2027-02-03',
      处理人: '方乐奕',
      费减比例: '85%',
      事项备注: '费减85%',
    })
  })

  it('parses generic Geely mail types cleanly without boilerplate or disclaimer', () => {
    const reply = parseGeelyGenericMail(
      'JL237557_答复意见',
      `主题：JL237557_答复意见\n您好，题述案件审查意见答复处理意见如下，请及时登陆系统处理。\n案卷编号：JL237557\n专利名称：代码下载方法、装置、设备及存储介质\n专利工程师：张园园(0317546)\n是否答复：是\n是否分案：否\n申请号：202410027593.4\n申请国家：中国(CN)\n请点击此链接【查看详情】进行办理，谢谢！\n免责声明：本邮件所包含信息发给指定个人或机构`
    )
    expect(reply).toMatchObject({
      caseNumber: 'JL237557',
      mailType: '答复意见',
      patentName: '代码下载方法、装置、设备及存储介质',
      applicationNo: '202410027593.4',
      country: '中国(CN)',
      engineer: '张园园(0317546)',
      summary: '是否答复：是 · 是否分案：否',
    })
    expect(reply.summary).not.toContain('免责声明')
    expect(reply.summary).not.toContain('查看详情')

    const revise = parseGeelyGenericMail(
      'JL266387_审核后需要修改',
      `您好，您代理的"JL266387/一种基于车载分布式算力的AI模型推理方法"的专利申请，经我方IPR审核后需要修改，请您及时登陆系统处理任务。\n请点击此链接【查看详情】`
    )
    expect(revise.caseNumber).toBe('JL266387')
    expect(revise.patentName).toBe('一种基于车载分布式算力的AI模型推理方法')
    expect(revise.summary).toBe('经我方 IPR 审核后需要修改')

    const terminate = parseGeelyGenericMail(
      'JL231758_专利权终止通知书结案',
      `本案的"JL231758/无人机收纳包"专利权终止通知书，已通过复核，请结案。\n请点击此链接【查看详情】`
    )
    expect(terminate.caseNumber).toBe('JL231758')
    expect(terminate.patentName).toBe('无人机收纳包')
    expect(terminate.summary).toBe('专利权终止通知书已复核，请结案')

    const reexam = parseGeelyGenericMail(
      'JL231891_复审请求意见',
      `案卷编号：JL231891\n专利名称：一种泊车控制方法、装置及电子设备\n专利工程师：岳力(0177591)\n是否复审：否\n免责声明：xxx`
    )
    expect(reexam.decisions).toEqual([{ label: '是否复审', value: '否' }])
    expect(reexam.summary).toBe('是否复审：否')
  })

  it('validates GeelyBusinessDeskSnapshot and builds stable per-preset WAL scopes', () => {
    const scope = geelyBusinessDeskScope('http://183.36.43.66:88:op-1', 'filing-sync')
    expect(scope).toBe('geely-biz:http://183.36.43.66:88:op-1:filing-sync')
    expect(parseGeelyBusinessDeskSnapshot(null)).toBeNull()
    expect(parseGeelyBusinessDeskSnapshot({ version: 2, presetId: 'filing-sync', savedAt: 1 })).toBeNull()
    const valid = parseGeelyBusinessDeskSnapshot({
      version: 1,
      presetId: 'reply-opinion',
      savedAt: 123456,
      statusMessage: 'ok',
      genericMailRows: [{ caseNumber: 'JL237557', subject: 'JL237557_答复意见', mailType: '答复意见', patentName: '', applicationNo: '', country: '', engineer: '', decisions: [], summary: '' }],
    })
    expect(valid?.genericMailRows).toHaveLength(1)
  })

  it('checks whether a filing sync payload is already satisfied on live EASY', () => {
    const payload = {
      caseNumber: 'JL263922',
      caseId: 'case-1',
      caseVolume: 'PA2610758CND',
      customerId: 'cust-1',
      basicFields: { is_fee_reduce: 'true', fee_reduce_stage: 'a', fee_reduce_grade: 'm' },
      advanceFields: { examine_delay: '2' },
      applicantsToAdd: [{ applicantId: 'app-2', name: '吉利汽车研究院（宁波）有限公司' }],
      inventorsToAdd: [{ name: '金晨', country: '中国', idType: '身份证', idNumber: '41132119961219291X' }],
    }
    const before = makeEasyCase()
    expect(isGeelyFilingPayloadSatisfied(payload, before)).toBe(false)

    const after = makeEasyCase({
      flags: { ...before.flags, is_fee_reduce: true, is_examine_delay: true },
      feeReduceStage: 'a',
      feeReduceGrade: 'm',
      examineDelay: '2',
      applicants: [
        { applicantId: 'app-1', name: '浙江吉利控股集团有限公司' },
        { applicantId: 'app-2', name: '吉利汽车研究院（宁波）有限公司' },
      ],
      inventors: [
        { inventorId: 'inv-1', name: '陈曦', idNumber: '230606199211292061', country: '中国' },
        { inventorId: 'inv-2', name: '金晨', idNumber: '41132119961219291X', country: '中国' },
      ],
    })
    expect(isGeelyFilingPayloadSatisfied(payload, after)).toBe(true)
  })

  it('filters export matrix rows strictly to selected columns in order', () => {
    const rows = [
      { 客户文号: 'JL263922', 专利名称: '方法A', 费减: '85%' },
      { 客户文号: 'JL263923', 专利名称: '方法B', 费减: '不减缓' },
    ]
    const matrix = filterExportRowsByColumns(rows, ['客户文号', '费减'])
    expect(matrix).toEqual([
      ['客户文号', '费减'],
      ['JL263922', '85%'],
      ['JL263923', '不减缓'],
    ])
    expect(filterExportRowsByColumns(rows, [])).toEqual([])
  })

  it('defaults xlsx exports to frozen header row and best-fit column widths', () => {
    const defaultXml = new TextDecoder().decode(
      xlsxBytes([
        ['客户文号', '多行备注'],
        ['JL263922', '短行\n较长的说明内容ABCD'],
      ])
    )
    expect(defaultXml).toContain('state="frozen"')
    expect(defaultXml).toContain('ySplit="1"')
    expect(defaultXml).toContain('bestFit="1" customWidth="1"')

    const colMatches = [...defaultXml.matchAll(/<col min="(\d+)" max="\d+" width="(\d+)" bestFit="1" customWidth="1"\/>/g)]
    expect(colMatches).toHaveLength(2)
    const remarkWidth = Number(colMatches[1][2])
    // Widest line is "较长的说明内容ABCD" (7 CJK * 2.15 + 4 ASCII * 1.05 = 19.25 -> ceil+3 = 23)
    expect(remarkWidth).toBe(23)

    const unfrozenXml = new TextDecoder().decode(
      xlsxBookBytes([
        {
          name: '不冻结',
          freezeHeader: false,
          rows: [['列A'], ['值A']],
        },
      ])
    )
    expect(unfrozenXml).not.toContain('<sheetViews>')
  })

  it('marks unmatched applicants as actionable (+新建申请人) and queues missing inventor ID updates', () => {
    const mail = parseGeelyFilingMail('JL267033_代理机构递交', REAL_JL263922_MAIL)
    mail.applicants = ['全新未入池科技有限公司']
    mail.inventors = [
      { name: '陈曦', country: '中国', idType: '身份证', idNumber: '230606199211292061' },
      { name: '简守斌', country: '中国', idType: '身份证', idNumber: '330327198906130418' },
    ]
    const easyCase = makeEasyCase({
      customerVolume: 'JL267033',
      flags: {
        is_essence_exam: true,
        is_ahead_pub: true,
        is_confidential_request: false,
        is_speed_checkd: false,
        is_request_das: true,
        hearing_the_case: false,
        is_fast_services_case: false,
        is_fee_reduce: false,
        is_examine_delay: false,
      },
      applicants: [],
      inventors: [
        // Existing inventor on case, missing idNumber on EASY
        { inventorId: 'inv-cx', name: '陈曦', idNumber: '', country: '中国' },
      ],
    })

    const diff = computeGeelyFilingDiff(mail, easyCase)
    expect(diff.hasActionableChanges).toBe(true)
    expect(diff.summaryTags).toEqual(['+新建申请人(1)', '+发明人(1)', '+补发明人证件(1)'])
    expect(diff.inventorsToUpdateId).toEqual([
      {
        inventorId: 'inv-cx',
        name: '陈曦',
        country: '中国',
        idType: '身份证',
        idNumber: '230606199211292061',
      },
    ])

    const payload = buildGeelyFilingSyncPayload(mail, easyCase, diff)
    expect(payload.applicantsToCreate).toEqual(['全新未入池科技有限公司'])
    expect(payload.inventorsToUpdateId).toHaveLength(1)

    // Pool-only bind where idNumber is still empty on live EASY must NOT count as satisfied
    const partialAfter = makeEasyCase({
      flags: { ...easyCase.flags },
      applicants: [{ applicantId: 'new-app', name: '全新未入池科技有限公司' }],
      inventors: [
        { inventorId: 'inv-cx', name: '陈曦', idNumber: '', country: '中国' },
        { inventorId: 'inv-jsb', name: '简守斌', idNumber: '', country: '中国' },
      ],
    })
    expect(isGeelyFilingPayloadSatisfied(payload, partialAfter)).toBe(false)

    const fullAfter = makeEasyCase({
      flags: { ...easyCase.flags },
      applicants: [{ applicantId: 'new-app', name: '全新未入池科技有限公司' }],
      inventors: [
        { inventorId: 'inv-cx', name: '陈曦', idNumber: '230606199211292061', country: '中国' },
        { inventorId: 'inv-jsb', name: '简守斌', idNumber: '330327198906130418', country: '中国' },
      ],
    })
    expect(isGeelyFilingPayloadSatisfied(payload, fullAfter)).toBe(true)
  })

  it('parses patent-type-aware examine_delay (发明年 / 实用新型1年 / 外观设计月) and verifies readback', () => {
    // 1. 实用新型 12个月 -> examine_delay = '1' (1年), matching JL266873
    const umMail = parseGeelyFilingMail(
      'JL266873_代理机构递交',
      `案卷编号： JL266873\n专利名称： 多挡位纵置双离合混动变速器\n专利类型： 实用新型\n审查策略： 延迟审查\n延迟时间： 12个月\n`
    )
    expect(umMail.examineDelay).toEqual({ enabled: true, value: '1', unit: '年', displayText: '延迟1年' })
    const umBefore = makeEasyCase({
      customerVolume: 'JL266873',
      flags: {
        is_essence_exam: false,
        is_ahead_pub: false,
        is_confidential_request: false,
        is_speed_checkd: false,
        is_request_das: false,
        hearing_the_case: false,
        is_fast_services_case: false,
        is_fee_reduce: false,
        is_examine_delay: false,
      },
    })
    const umDiff = computeGeelyFilingDiff(umMail, umBefore)
    expect(umDiff.basicFields).toEqual({ is_examine_delay: 'true' })
    expect(umDiff.advanceFields).toEqual({ examine_delay: '1' })
    expect(umDiff.summaryTags).toEqual(['+延迟1年'])
    const umPayload = buildGeelyFilingSyncPayload(umMail, umBefore, umDiff)
    expect(
      isGeelyFilingPayloadSatisfied(umPayload, makeEasyCase({ flags: { ...umBefore.flags, is_examine_delay: true }, examineDelay: '1' }))
    ).toBe(true)

    // 2. 发明 24个月 -> '2' (2年), 3年 -> '3'
    expect(parseGeelyExamineDelay('24个月', '发明', '延迟审查')).toEqual({
      enabled: true,
      value: '2',
      unit: '年',
      displayText: '延迟2年',
    })
    expect(parseGeelyExamineDelay('3年', '发明', '延迟审查')).toEqual({
      enabled: true,
      value: '3',
      unit: '年',
      displayText: '延迟3年',
    })

    // 3. 外观设计 6个月 -> '6', 18个月 -> '18', 2年 -> '24'
    expect(parseGeelyExamineDelay('6个月', '外观设计', '延迟审查')).toEqual({
      enabled: true,
      value: '6',
      unit: '个月',
      displayText: '延迟6个月',
    })
    expect(parseGeelyExamineDelay('18个月', '外观设计', '延迟审查')).toEqual({
      enabled: true,
      value: '18',
      unit: '个月',
      displayText: '延迟18个月',
    })
    expect(parseGeelyExamineDelay('2年', '外观设计', '延迟审查')).toEqual({
      enabled: true,
      value: '24',
      unit: '个月',
      displayText: '延迟24个月',
    })
  })

  it('picks complete applicant record over empty shell and distinguishes regular vs pre-exam/PCT', () => {
    const emptyShell = {
      applicantId: 'app-shell',
      name: '重庆睿蓝汽车研究院有限公司',
      customerId: 'cust-geely',
    }
    const fullRecord = {
      applicantId: 'app-full',
      name: '重庆睿蓝汽车研究院有限公司',
      customerId: 'cust-geely',
      applicantNameEn: 'CHONGQING LIVAN AUTOMOTIVE RESEARCH INSTITUTE CO., LTD.',
      contactAddressCn: '重庆市两江新区',
      tel: '15105818940',
      proxyNo: 'ZW0021260001',
      idNumber: '91500000MA60000000',
      postcode: '401120',
      applicantCode: 'A14324',
    }
    expect(scoreGeelyApplicantCandidate(fullRecord, { customerId: 'cust-geely' })).toBeGreaterThan(
      scoreGeelyApplicantCandidate(emptyShell, { customerId: 'cust-geely' })
    )
    expect(pickBestGeelyApplicantCandidate([emptyShell, fullRecord], { customerId: 'cust-geely' })?.applicantId).toBe(
      'app-full'
    )

    const regularNb = {
      applicantId: 'app-regular-nb',
      name: '吉利汽车研究院（宁波）有限公司',
      customerId: 'cust-geely',
      applicantNameEn: 'GEELY AUTOMOBILE RESEARCH INSTITUTE (NINGBO) CO., LTD.',
      contactAddressCn: '杭州湾新区滨海二路818号',
      tel: '15105818940',
      proxyNo: 'ZW0021262134',
      idNumber: '91330201MA282YTKXA',
      postcode: '315336',
      applicantCode: 'A6857',
    }
    const preExamNb = {
      ...regularNb,
      applicantId: 'app-preexam-nb',
      tel: '17376596208',
      applicantCode: 'A14900（预审专用）',
    }
    expect(pickBestGeelyApplicantCandidate([preExamNb, regularNb], { customerId: 'cust-geely', isPreExam: false })?.applicantId).toBe(
      'app-regular-nb'
    )
    expect(pickBestGeelyApplicantCandidate([regularNb, preExamNb], { customerId: 'cust-geely', isPreExam: true })?.applicantId).toBe(
      'app-preexam-nb'
    )

    const regularKf = {
      applicantId: 'app-regular-kf',
      name: '宁波吉利汽车研究开发有限公司',
      customerId: 'cust-geely',
      contactAddressCn: '宁波市',
      tel: '15105818940',
      proxyNo: 'ZW0021261111',
      idNumber: '913302010000000000',
      applicantCode: 'A6915',
    }
    const pctKf = {
      ...regularKf,
      applicantId: 'app-pct-kf',
      applicantNameEn: 'NINGBO GEELY AUTOMOBILE R&D CO., LTD.',
      applicantCode: 'A7696（PCT用）',
    }
    expect(pickBestGeelyApplicantCandidate([pctKf, regularKf], { customerId: 'cust-geely', isPct: false })?.applicantId).toBe(
      'app-regular-kf'
    )
    expect(pickBestGeelyApplicantCandidate([regularKf, pctKf], { customerId: 'cust-geely', isPct: true })?.applicantId).toBe(
      'app-pct-kf'
    )

    const mail = parseGeelyFilingMail('JL263922_代理机构递交', REAL_JL263922_MAIL)
    const easyCase = makeEasyCase()
    easyCase.customerId = 'cust-geely'
    easyCase.customerApplicants = [preExamNb, regularNb]
    const diff = computeGeelyFilingDiff(mail, easyCase)
    expect(diff.missingApplicants).toEqual([
      { name: '吉利汽车研究院（宁波）有限公司', status: 'matched', applicantId: 'app-regular-nb' },
    ])
  })

  it('sorts candidates chronologically (newest first) and keeps latest per caseNumber when deduping', () => {
    const raw = [
      { caseNumber: 'JL267076', mailid: 'm-old', subject: 'JL267076_代理机构递交(延迟12个月)', sentAt: 1000 },
      { caseNumber: 'JL267077', mailid: 'm-mid', subject: 'JL267077_代理机构递交', sentAt: 2000 },
      { caseNumber: 'JL267076', mailid: 'm-new', subject: 'JL267076_代理机构递交(延迟24个月)', sentAt: 3000 },
    ]
    const deduped = sortAndDedupeGeelyCandidates(raw, { dedupeByCaseNumber: true })
    expect(deduped.dedupedCount).toBe(1)
    expect(deduped.items.map(i => i.mailid)).toEqual(['m-new', 'm-mid'])

    const viewer = sortAndDedupeGeelyCandidates(raw, { dedupeByCaseNumber: false })
    expect(viewer.dedupedCount).toBe(0)
    expect(viewer.items.map(i => i.mailid)).toEqual(['m-new', 'm-mid', 'm-old'])
  })
})
