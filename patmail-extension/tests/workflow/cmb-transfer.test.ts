import { describe, expect, it } from 'vitest'
import { workflowWriteStep } from '../../src/background/workflow-write'
import { MessageType } from '../../src/shared/message'
import {
  buildCmbLinkedMailGroups,
  buildCmbPlanSheets,
  buildCmbRecipients,
  classifyCmbFiles,
  CMB_BUILTIN_DESCRIPTION_MAPPINGS,
  CMB_MAIL_DEFAULTS,
  CMB_PAIR_LEFT,
  CMB_PAIR_RIGHT,
  CMB_SEND_BRANCHES,
  formatCmbAttachmentName,
  formatCmbEasyRecipients,
  parseCmbDeskSnapshot,
  resolveCmbBuiltinDescriptionLeaf,
  resolveCmbCrossVerifyTaskHit,
  transformCmbMailBody,
  type CmbFileRecord,
} from '../../src/workflow/cmb-transfer'
import {
  DEFAULT_EASY_FLOW_URGENCY_ID,
  EASY_FLOW_URGENCY_OPTIONS,
  formatEasyFlowUrgencyLabel,
} from '../../src/workflow/submit-flow'

function makeFile(overrides: Partial<CmbFileRecord> & { fileId: string; fileDescription: string }): CmbFileRecord {
  return {
    fileName: `${overrides.fileDescription}.pdf`,
    caseVolume: 'PA260001CN',
    customerVolume: 'CMB-001',
    applicationNo: '202610000001.1',
    caseName: '测试专利',
    customerName: '招商银行',
    uploadTime: '2026-12-01',
    ...overrides,
  }
}

describe('cmb-transfer pure logic', () => {
  it('classifies FN rows, 8 branches, Branch 3 pairs, unpaired halves, and unmatched rows', () => {
    const rows: CmbFileRecord[] = [
      makeFile({ fileId: 'fn-1', fileDescription: '缴纳申请费通知书', caseVolume: 'PA01' }),
      makeFile({ fileId: 'fn-2', fileDescription: '第N次审查意见通知书', caseVolume: 'PA02' }),
      makeFile({ fileId: 'b1', fileDescription: '专利申请受理通知书', caseVolume: 'PA03' }),
      makeFile({ fileId: 'b2', fileDescription: '发明专利申请初步审查合格通知书', caseVolume: 'PA04' }),
      makeFile({ fileId: 'b3-l', fileDescription: CMB_PAIR_LEFT, caseVolume: 'PA05' }),
      makeFile({ fileId: 'b3-r', fileDescription: CMB_PAIR_RIGHT, caseVolume: 'PA05' }),
      makeFile({ fileId: 'b3-single', fileDescription: CMB_PAIR_LEFT, caseVolume: 'PA06' }),
      makeFile({ fileId: 'b4', fileDescription: '发明专利证书(签章)', caseVolume: 'PA07' }),
      makeFile({ fileId: 'b5', fileDescription: '专利权届满终止通知书', caseVolume: 'PA08' }),
      makeFile({ fileId: 'b6', fileDescription: '办理登记手续通知书', caseVolume: 'PA09' }),
      makeFile({ fileId: 'b7', fileDescription: '复审决定书', caseVolume: 'PA10' }),
      makeFile({ fileId: 'b8', fileDescription: '手续合格通知书', caseVolume: 'PA11' }),
      makeFile({ fileId: 'other', fileDescription: '其他未知通知书', caseVolume: 'PA12' }),
    ]

    const plan = classifyCmbFiles(rows)
    expect(plan.markFnRows.map(r => r.fileId)).toEqual(['fn-1', 'fn-2'])
    expect(plan.sendTasks).toHaveLength(8)

    const b1 = plan.sendTasks.find(t => t.branchIndex === 1)!
    expect(b1.needAttachments).toBe(true)
    expect(b1.attachmentKeyword).toBe('递交文件合并档')

    const b3 = plan.sendTasks.find(t => t.branchIndex === 3)!
    expect(b3.paired).toBe(true)
    expect(b3.files.map(f => f.fileId)).toEqual(['b3-l', 'b3-r'])

    const b6 = plan.sendTasks.find(t => t.branchIndex === 6)!
    expect(b6.replaceReplyText).toBe(true)

    expect(plan.unpairedNoticeRows.map(r => r.fileId)).toEqual(['b3-single'])
    expect(plan.unmatchedRows.map(r => r.fileId)).toEqual(['other'])
  })

  it('keeps fixedTo, prepends fixedCcFirst, appends deduplicated case contacts, and sets bcc', () => {
    const res = buildCmbRecipients(
      [
        { name: '苗洋', email: 'miaoyang_sz@cmbchina.com' },
        { name: '严有强', email: 'yanyouqiang@cmbchina.com' },
        { name: '严有强重复', email: 'YANYOUQIANG@cmbchina.com' },
      ],
      CMB_MAIL_DEFAULTS
    )

    expect(res.to).toEqual(['zhangmihao2@cmbchina.com<zhangmihao2@cmbchina.com>'])
    expect(res.cc).toEqual([
      'miaoyang_sz@cmbchina.com<miaoyang_sz@cmbchina.com>',
      '严有强<yanyouqiang@cmbchina.com>',
    ])
    expect(res.bcc).toEqual([
      'csm24@centips.com<csm24@centips.com>',
      'sjhcip23@centips.com<sjhcip23@centips.com>',
    ])
  })

  it('replaces salutation, prunes completely empty HTML table columns, and replaces reply text', () => {
    const html = '<p>敬启者：</p><table><tr><td>文号</td><td></td><td>备注</td></tr><tr><td>PA01</td><td>&nbsp;</td><td>无</td></tr></table><p>请于规定期限前回复我所。</p>'
    const result = transformCmbMailBody(html, { replaceReplyText: true })

    expect(result).toContain('张老师：')
    expect(result).not.toContain('敬启者')
    expect(result).toContain('<tr><td>文号</td><td>备注</td></tr>')
    expect(result).toContain('<tr><td>PA01</td><td>无</td></tr>')
    expect(result).toContain(CMB_MAIL_DEFAULTS.replyReplacement)
  })

  it('builds 3 workbook sheets from transfer plan', () => {
    const plan = classifyCmbFiles([
      makeFile({ fileId: 'fn-1', fileDescription: '补正通知书', caseVolume: 'PA01' }),
      makeFile({ fileId: 'b1', fileDescription: '专利申请受理通知书', caseVolume: 'PA02' }),
      makeFile({ fileId: 'unp', fileDescription: CMB_PAIR_RIGHT, caseVolume: 'PA03' }),
    ])
    const sheets = buildCmbPlanSheets(plan)
    expect(sheets.map(s => s.name)).toEqual(['待标FN清单', '8分支发文计划', '未配对及其他'])
    expect(sheets[0].rows).toHaveLength(2)
    expect(sheets[1].rows).toHaveLength(2)
    expect(sheets[2].rows).toHaveLength(2)
  })

  it('formats recipients into EASY name(email); syntax and deduplicates by email', () => {
    expect(
      formatCmbEasyRecipients([
        'zhangmihao2@cmbchina.com<zhangmihao2@cmbchina.com>',
        '苗洋<miaoyang_sz@cmbchina.com>',
        'MIAOYANG_SZ@cmbchina.com',
        '张老师(zhang@example.com)',
      ])
    ).toBe('zhangmihao2@cmbchina.com(zhangmihao2@cmbchina.com);苗洋(miaoyang_sz@cmbchina.com);张老师(zhang@example.com);')
  })

  it('parses valid desk snapshots and rejects forgotten or invalid versions', () => {
    expect(parseCmbDeskSnapshot(null)).toBeNull()
    expect(parseCmbDeskSnapshot({ version: 1, forgotten: true, files: [] })).toBeNull()
    expect(parseCmbDeskSnapshot({ version: 2, files: [] })).toBeNull()
    const parsed = parseCmbDeskSnapshot({
      version: 1,
      savedAt: 100,
      customerName: '招商银行',
      updateStart: '2025-07-01',
      updateEnd: '2026-12-14',
      submitFlow: true,
      files: [{ fileId: 'f-1', fileName: 'a.pdf', fileDescription: '专利证书', caseVolume: 'PA01' }],
      selectedFnIds: [],
      selectedTaskKeys: ['branch-4-certificate:f-1'],
      fnReceiptsByFileId: {},
      sendReceiptsByTaskKey: {},
      statusMessage: 'ok',
    })
    expect(parsed?.files).toHaveLength(1)
    expect(parsed?.submitFlow).toBe(true)
    expect(parsed?.selectedTaskKeys).toEqual(['branch-4-certificate:f-1'])
  })

  it('round-trips toolbar filter, activeTab, keyword, and mailConfig in parseCmbDeskSnapshot', () => {
    const parsed = parseCmbDeskSnapshot({
      version: 1,
      savedAt: 123,
      customerName: '招商银行',
      updateStart: '2025-07-01',
      updateEnd: '2026-12-14',
      submitFlow: false,
      activeTab: 'fn',
      branchFilter: 'branch-2-preliminary',
      keyword: 'PA26111534',
      mailConfig: {
        fixedSender: 'sjhcip23@centips.com',
        fixedTo: 'zhangmihao2@cmbchina.com',
        fixedCcFirst: 'miaoyang_sz@cmbchina.com',
        fixedBcc: ['csm24@centips.com'],
        signatureName: '张志梅',
      },
      files: [],
      selectedFnIds: ['f-1'],
      selectedTaskKeys: ['branch-2-preliminary:f-2'],
      fnReceiptsByFileId: {},
      sendReceiptsByTaskKey: {},
      statusMessage: '',
    })
    expect(parsed?.activeTab).toBe('fn')
    expect(parsed?.branchFilter).toBe('branch-2-preliminary')
    expect(parsed?.keyword).toBe('PA26111534')
    expect(parsed?.selectedFnIds).toEqual(['f-1'])
    expect(parsed?.selectedTaskKeys).toEqual(['branch-2-preliminary:f-2'])
    expect(parsed?.mailConfig?.fixedBcc).toEqual(['csm24@centips.com'])
    expect(parsed?.mailConfig?.signatureName).toBe('张志梅')
  })

  it('uses CDP-verified Branch 6 GUID, excludes receipts & non-PDFs, computes consistency, and formats names', () => {
    const b6 = CMB_SEND_BRANCHES.find(b => b.index === 6)!
    expect(b6.mailTypeId).toBe('f5e9386b-7b7c-4d23-aff8-b27e206596a3')
    expect(b6.mailTypeName).toBe('办登授权转达-我所代缴（可先交费）')
    expect(CMB_BUILTIN_DESCRIPTION_MAPPINGS).toHaveLength(9)
    expect(CMB_BUILTIN_DESCRIPTION_MAPPINGS.find(m => m.fileDescriptionText === '办理登记手续通知书')?.mailTypeId).toBe(
      'f5e9386b-7b7c-4d23-aff8-b27e206596a3'
    )

    const plan = classifyCmbFiles([
      makeFile({ fileId: 'acc', fileDescription: '专利申请受理通知书', caseVolume: 'PA01' }),
      makeFile({ fileId: 'fee', fileDescription: '缴纳申请费通知书', caseVolume: 'PA01' }),
      makeFile({ fileId: 'rcpt', fileDescription: '缴费收据', fileName: 'receipt.pdf', caseVolume: 'PA02' }),
      makeFile({ fileId: 'zip', fileDescription: '专利证书', fileName: 'cert.zip', caseVolume: 'PA03' }),
      makeFile({ fileId: 'pub', fileDescription: CMB_PAIR_LEFT, caseVolume: 'PA04' }),
    ])
    expect(plan.unmatchedRows.map(r => r.fileId)).toEqual(['rcpt', 'zip'])
    expect(plan.consistency).toEqual({
      acceptanceCount: 1,
      filingFeeNoticeCount: 1,
      acceptanceFeeMatch: true,
      publicationCount: 1,
      substantiveCount: 0,
      pubSubstantiveMatch: false,
    })
    expect(formatCmbAttachmentName('PA2613869CND', '专利申请受理通知书', '100001.pdf')).toBe(
      'PA2613869CND-专利申请受理通知书.pdf'
    )
  })

  it('resolves all 9 built-in CMB description presets to unique official leaf nodes', () => {
    const ROOT_ID = '00000000-0000-4000-8000-000000000001'
    const OFFICIAL_ID = '00000000-0000-4000-8000-000000000002'
    const tree = [
      { value: ROOT_ID, label: '专利', selectable: false },
      { value: OFFICIAL_ID, label: '官方来文', parent: ROOT_ID, selectable: false },
      { value: '16B0B3D3-20F6-4206-86E2-2C852702D929', label: '专利申请受理通知书(200101)', parent: OFFICIAL_ID },
      { value: '97099AF0-88B1-456C-B90A-96D800D3DC0C', label: '发明专利申请初步审查合格通知书(210304)', parent: OFFICIAL_ID },
      { value: 'A34A473E-0F2F-4DAB-8932-8F5EE4629A7D', label: '发明专利申请公布通知书(210305)', parent: OFFICIAL_ID },
      { value: '4F787240-298C-4887-BDFE-1BE9EBE0B360', label: '发明专利申请进入实质审查阶段通知书(210307)', parent: OFFICIAL_ID },
      { value: '603CA943-A07A-4894-9461-29DFF2D60C4B', label: '专利证书(CERT)', parent: OFFICIAL_ID },
      { value: '1F30F5D0-4C89-4577-80B3-3D672D715C3B', label: '发明专利证书(签章)(400001CA)', parent: OFFICIAL_ID },
      { value: '1E2740F1-BA9D-4F3B-9483-1F5842B86952', label: '专利权届满终止通知书(20070201)', parent: OFFICIAL_ID },
      { value: '9A43DB04-D06E-4433-BEDF-DECCD48889A9', label: '专利权终止通知书(200702)', parent: OFFICIAL_ID },
      { value: '09800D39-D585-49F3-B9DE-50AC689DE9AB', label: '办理登记手续通知书(200602)', parent: OFFICIAL_ID },
      { value: '5A3206CF-8BFA-4373-8C9D-8A7C5523BA5D', label: '复审决定书(200912)', parent: OFFICIAL_ID },
      { value: '8F4BE4BD-2B70-4823-901E-890A91868948', label: '手续合格通知书(200028)', parent: OFFICIAL_ID },
    ]
    for (const preset of CMB_BUILTIN_DESCRIPTION_MAPPINGS) {
      const leaf = resolveCmbBuiltinDescriptionLeaf(preset, tree)
      expect(leaf).not.toBeNull()
      expect(leaf?.label).toBe(preset.preferredLeafLabel)
    }

    // Non-leaf parent node must never be matched as a leaf
    const parentOnly = [
      { value: ROOT_ID, label: '专利证书', selectable: true },
      { value: OFFICIAL_ID, label: '其他子节点', parent: ROOT_ID },
    ]
    expect(resolveCmbBuiltinDescriptionLeaf({ fileDescriptionText: '专利证书', preferredLeafLabel: '专利证书(CERT)' }, parentOnly)).toBeNull()
  })

  it('treats ReadCustomerDirectory as read-only under workflow WAL', () => {
    expect(
      workflowWriteStep(
        { type: MessageType.ReadCustomerDirectory, payload: { customerId: '00000000-0000-0000-0000-000000000001' } },
        false,
        'cmb-transfer'
      )
    ).toBeNull()
  })

  it('prunes columns like 贵方案号 when data rows are empty even if header has text, and keeps them when populated', () => {
    const emptyColHtml =
      '<table><colgroup><col style="width:10%"><col style="width:20%"><col style="width:70%"></colgroup>' +
      '<tr><th>序号</th><th>贵方案号</th><th>我方案号</th></tr>' +
      '<tr><td>1</td><td>&nbsp;</td><td>PA26111250CND</td></tr></table>'
    const pruned = transformCmbMailBody(emptyColHtml)
    expect(pruned).not.toContain('贵方案号')
    expect(pruned).not.toContain('width:20%')
    expect(pruned).toContain('我方案号')
    expect(pruned).toContain('PA26111250CND')

    const populatedColHtml =
      '<table><tr><th>序号</th><th>贵方案号</th><th>我方案号</th></tr>' +
      '<tr><td>1</td><td>CMB-001</td><td>PA26111250CND</td></tr></table>'
    const kept = transformCmbMailBody(populatedColHtml)
    expect(kept).toContain('贵方案号')
    expect(kept).toContain('CMB-001')
  })

  it('preserves submit urgency, remark, and reviewer in parseCmbDeskSnapshot', () => {
    const snap = parseCmbDeskSnapshot({
      version: 1,
      savedAt: 123456,
      customerName: '招商银行',
      updateStart: '2026-01-01',
      updateEnd: '2026-12-22',
      submitFlow: true,
      submitUrgencyId: '20C0ABE7-EE1D-4679-BA7E-6EC5FBAA45BD',
      submitRemark: '加急核对',
      mailConfig: {
        ...CMB_MAIL_DEFAULTS,
        reviewerId: '11111111-2222-3333-4444-555555555555',
        reviewerName: '李复核',
      },
      files: [],
      selectedFnIds: [],
      selectedTaskKeys: [],
      fnReceiptsByFileId: {},
      sendReceiptsByTaskKey: {},
      statusMessage: '',
    })
    expect(snap).not.toBeNull()
    expect(snap?.submitUrgencyId).toBe('20C0ABE7-EE1D-4679-BA7E-6EC5FBAA45BD')
    expect(snap?.submitRemark).toBe('加急核对')
    expect(snap?.mailConfig?.reviewerId).toBe('11111111-2222-3333-4444-555555555555')
    expect(snap?.mailConfig?.reviewerName).toBe('李复核')
  })

  it('exposes shared EASY flow urgency options and formats labels', () => {
    expect(EASY_FLOW_URGENCY_OPTIONS).toHaveLength(3)
    expect(formatEasyFlowUrgencyLabel(DEFAULT_EASY_FLOW_URGENCY_ID)).toBe('一般')
    expect(formatEasyFlowUrgencyLabel('20c0abe7-ee1d-4679-ba7e-6ec5fbaa45bd')).toBe('加急')
    expect(formatEasyFlowUrgencyLabel('714244BB-2694-4D69-851B-9F819E4B7369')).toBe('特急')
    expect(formatEasyFlowUrgencyLabel('')).toBe('一般')
    expect(formatEasyFlowUrgencyLabel('CUSTOM-ID')).toBe('CUSTOM-ID')
  })

  it('groups only multi-task shared mailIds in buildCmbLinkedMailGroups with partner volumes', () => {
    const groups = buildCmbLinkedMailGroups(
      [
        { taskKey: 't1', caseVolume: 'PA01' },
        { taskKey: 't2', caseVolume: 'PA02' },
        { taskKey: 't3', caseVolume: 'PA03' },
        { taskKey: 't4', caseVolume: 'PA04' },
        { taskKey: 't5', caseVolume: 'PA05' },
        { taskKey: 't6', caseVolume: '' },
      ],
      {
        t1: { mailId: 'AAAA-1111' },
        t2: { mailId: 'aaaa-1111' },
        t3: { mailId: 'BBBB-2222' },
        t4: { mailId: '' },
        t5: { mailId: 'CCCC-3333' },
        t6: { mailId: 'cccc-3333' },
      }
    )

    expect(Object.keys(groups).sort()).toEqual(['t1', 't2', 't5', 't6'])
    expect(groups.t1).toEqual({
      groupIndex: 1,
      paletteIndex: 0,
      mailId: 'aaaa-1111',
      taskKeys: ['t1', 't2'],
      partnerCaseVolumes: ['PA02'],
    })
    expect(groups.t2).toEqual({
      groupIndex: 1,
      paletteIndex: 0,
      mailId: 'aaaa-1111',
      taskKeys: ['t1', 't2'],
      partnerCaseVolumes: ['PA01'],
    })
    expect(groups.t5).toEqual({
      groupIndex: 2,
      paletteIndex: 1,
      mailId: 'cccc-3333',
      taskKeys: ['t5', 't6'],
      partnerCaseVolumes: ['t6'],
    })
    expect(groups.t6.partnerCaseVolumes).toEqual(['PA05'])
    expect(groups.t3).toBeUndefined()
    expect(groups.t4).toBeUndefined()
  })

  it('surfaces latest unended duplicate mail as activeMail when primary hit is submitted', () => {
    const resolved = resolveCmbCrossVerifyTaskHit([
      {
        status: 'submitted',
        mailId: 'bf2ca7c1-e566-46e6-8d0d-c7826b55fb0d',
        flowNodeName: '结束',
        sendTime: '2026-12-22',
        createTime: '2026-12-21',
        detail: '原站发文列表命中（结束 · 2026-12-22）',
        finishedAt: '2026-12-22',
      },
      {
        status: 'draft_saved',
        mailId: '11111111-1111-1111-1111-111111111111',
        flowNodeName: '草稿',
        createTime: '2026-12-20',
        detail: '原站发文草稿箱命中',
        finishedAt: '2026-12-20',
      },
      {
        status: 'in_review',
        mailId: '06f097b7-5044-4afe-a722-6f801868ee11',
        flowNodeName: '流程复核',
        createTime: '2026-12-22',
        detail: '原站发文列表命中（审核中：流程复核）',
        finishedAt: '2026-12-22',
      },
    ])

    expect(resolved?.mailId).toBe('bf2ca7c1-e566-46e6-8d0d-c7826b55fb0d')
    expect(resolved?.status).toBe('submitted')
    expect(resolved?.activeMail).toEqual({
      mailId: '06f097b7-5044-4afe-a722-6f801868ee11',
      status: 'in_review',
      flowNodeName: '流程复核',
      createTime: '2026-12-22',
      detail: '原站发文列表命中（审核中：流程复核）',
    })

    const allEnded = resolveCmbCrossVerifyTaskHit([
      {
        status: 'submitted',
        mailId: 'bf2ca7c1-e566-46e6-8d0d-c7826b55fb0d',
        flowNodeName: '结束',
        detail: 'done 1',
        finishedAt: '2026-12-21',
      },
      {
        status: 'submitted',
        mailId: '06f097b7-5044-4afe-a722-6f801868ee11',
        flowNodeName: '结束',
        detail: 'done 2',
        finishedAt: '2026-12-22',
      },
    ])
    expect(allEnded?.mailId).toBe('06f097b7-5044-4afe-a722-6f801868ee11')
    expect(allEnded?.activeMail).toBeUndefined()

    const onlyReview = resolveCmbCrossVerifyTaskHit([
      {
        status: 'in_review',
        mailId: '06f097b7-5044-4afe-a722-6f801868ee11',
        flowNodeName: '流程复核',
        detail: 'reviewing',
        finishedAt: '2026-12-22',
      },
    ])
    expect(onlyReview?.status).toBe('in_review')
    expect(onlyReview?.activeMail).toBeUndefined()
  })
})
