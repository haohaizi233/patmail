import { describe, expect, it } from 'vitest'
import {
  MIDEA_EASY_QUERY_TEMPLATE,
  MIDEA_FALLBACK_CTRL_PROC_IDS,
  buildMideaFeedbackWorkbookSheets,
  formatMideaAttachmentFileName,
  isAllowedMideaCtrlProc,
  matchLocalFilesForCase,
  pairEasyReceiptsWithAttachments,
  parseEasyFileListRows,
  parseMideaManagementIdsFromRows,
  resolveAllowedMideaCtrlProcIds,
  resolveMideaFileTypeLabel,
} from '../../src/workflow/midea-oa-feedback'

describe('midea-oa-feedback domain helpers', () => {
  it('extracts management IDs from Data_export rows and filters out -WO foreign cases', () => {
    const rows = [
      ['导出单位', '美的集团'],
      ['序号', '管理编号', '专利名称'],
      [1, 'P202504932-1', '专利A'],
      [2, 'P202504932-WO', '涉外跳过'],
      [3, 'P202105629', '专利B'],
      [4, 'P202105629', '重复去重'],
    ]
    const result = parseMideaManagementIdsFromRows(rows)
    expect(result.valid).toEqual(['P202504932-1', 'P202105629'])
    expect(result.skippedWo).toEqual(['P202504932-WO'])
  })

  it('auto-detects header in first 5 rows of 文件清单 and keeps only receipt descriptions', () => {
    const rows = [
      ['文件清单导出'],
      ['文件描述', '客户文号', '官方发文日', '申请号'],
      ['审查意见通知书', 'P202504932-1', '2026-09-10', '202510001'],
      ['电子申请回执', 'P202504932-1', '2026/9/10', '202510001'],
      ['复审、无效宣告程序中电子文件提交回执', 'P202105629', '2026-09-11', '202110002'],
    ]
    const parsed = parseEasyFileListRows(rows)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toMatchObject({
      caseNumber: 'P202504932-1',
      officialPostDate: '2026-09-10',
      appNo: '202510001',
    })
    expect(parsed[1]).toMatchObject({
      caseNumber: 'P202105629',
      officialPostDate: '2026-09-11',
    })
  })

  it('maps file names to zTree labels and matches attachments by appNo', () => {
    expect(resolveMideaFileTypeLabel('202510001_电子申请回执.pdf')).toBe('官方回执（Official Receipt）')
    expect(resolveMideaFileTypeLabel('202510001_意见陈述书.pdf')).toBe('意见陈述书（OA Response/Argument）')

    const matched = matchLocalFilesForCase('202510001', [
      { name: '202510001_电子申请回执.pdf', relativePath: 'dir/202510001_电子申请回执.pdf' },
      { name: '202510001_补正陈述.pdf', relativePath: 'dir/202510001_补正陈述.pdf' },
      { name: '999999999_无关.pdf', relativePath: 'dir/999999999_无关.pdf' },
    ])
    expect(matched).toHaveLength(2)
    expect(matched.map(m => m.targetTypeLabel)).toEqual([
      '官方回执（Official Receipt）',
      '意见陈述书（OA Response/Argument）',
    ])

    const sheets = buildMideaFeedbackWorkbookSheets(
      [
        {
          id: '1',
          caseNumber: 'P202504932-1',
          officialPostDate: '2026-09-10',
          fileDescription: '电子申请回执',
          appNo: '202510001',
          fileName: 'a.pdf',
          fileId: 'f1',
          source: 'easy',
        },
      ],
      {}
    )
    expect(sheets).toHaveLength(1)
    expect(sheets[0].rows).toHaveLength(2)
  })

  it('pairs EASY receipt rows with companion OA response/argument files while ignoring notices', () => {
    const paired = pairEasyReceiptsWithAttachments(
      [
        {
          fileId: '1',
          fileNo: 'FN-1',
          fileName: '202510001_回执.pdf',
          fileDescription: '电子申请回执',
          customerVolume: 'P202504932-1',
          applicationNo: '202510001',
          officialPostDate: '2026-12-08',
        },
        {
          fileId: '2',
          fileNo: 'FN-2',
          fileName: '202510001_意见陈述书.pdf',
          fileDescription: '意见陈述书',
          customerVolume: 'P202504932-1',
          applicationNo: '202510001',
          officialPostDate: '2026-12-08',
        },
        {
          fileId: '3',
          fileNo: 'FN-3',
          fileName: '202510001_审查意见通知书.pdf',
          fileDescription: '第一次审查意见通知书',
          customerVolume: 'P202504932-1',
          applicationNo: '202510001',
          officialPostDate: '2026-12-01',
        },
        {
          fileId: '4',
          fileNo: 'FN-4',
          fileName: '202510001复审费收据.pdf',
          fileDescription: '复审费用收据',
          customerVolume: 'P202504932-1',
          applicationNo: '202510001',
          officialPostDate: '2026-12-01',
        },
      ],
      'P202504932-1',
      '2026-12-09'
    )

    expect(paired).toHaveLength(1)
    expect(paired[0].easyAttachments).toEqual([
      {
        fileId: '1',
        fileNo: 'FN-1',
        fileName: '202510001_回执.pdf',
        fileDescription: '电子申请回执',
        targetTypeLabel: '官方回执（Official Receipt）',
      },
      {
        fileId: '2',
        fileNo: 'FN-2',
        fileName: '202510001_意见陈述书.pdf',
        fileDescription: '意见陈述书',
        targetTypeLabel: '意见陈述书（OA Response/Argument）',
      },
    ])
  })

  it('pins an EASY row to the IPMS pending task identity used for its round filtering', () => {
    const paired = pairEasyReceiptsWithAttachments(
      [{
        fileId: 'F-1', fileNo: 'N-1', fileName: 'APP-1-receipt.pdf', fileDescription: '电子申请回执',
        customerVolume: 'CASE-1', applicationNo: 'APP-1', officialPostDate: '2026-12-09',
      }],
      'CASE-1',
      '2026-12-09',
      {
        caseNumber: 'CASE-1', appNo: 'APP-1', pendingTaskId: 'ROW-1', workflowInstanceId: 'WF-1', taskId: 'NODE-1',
      }
    )

    expect(paired[0]?.taskIdentity).toEqual({ pendingTaskId: 'ROW-1', workflowInstanceId: 'WF-1', taskId: 'NODE-1' })
  })

  it('filters out historical OA1 receipts when IPMS is in unfiled OA2 (P202209114)', () => {
    const paired = pairEasyReceiptsWithAttachments(
      [
        {
          fileId: '1',
          fileNo: 'A00111149390',
          fileName: 'PA22117543CN-电子申请回执.pdf',
          fileDescription: '电子申请回执',
          customerVolume: 'P202209114',
          applicationNo: '202211216292.3',
          officialPostDate: '2026-11-02',
          uploadTime: '2026-11-02',
        },
        {
          fileId: '2',
          fileNo: 'A00111147819',
          fileName: '202211216292.3-意见陈述书正文-OA1.docx',
          fileDescription: '意见陈述书正文',
          customerVolume: 'P202209114',
          applicationNo: '202211216292.3',
          uploadTime: '2026-11-02',
        },
      ],
      'P202209114',
      '2026-12-09',
      {
        caseNumber: 'P202209114',
        appNo: '202211216292.3',
        workClass: '第二次审查',
        processStartDate: '2026-11-05',
        submitNodeStartDate: '2026-12-09',
      }
    )

    expect(paired).toEqual([])
  })

  it('isolates OA2 receipts and attachments from OA1 history (P202208661)', () => {
    const baseRows = [
      {
        fileId: '1',
        fileNo: 'A00111086539',
        fileName: 'PA22116947CN-电子申请回执.pdf',
        fileDescription: '电子申请回执',
        customerVolume: 'P202208661',
        applicationNo: '202211089725.3',
        officialPostDate: '2026-10-14',
        uploadTime: '2026-10-14',
      },
      {
        fileId: '2',
        fileNo: 'A00111084863',
        fileName: 'P202208661-意见陈述-OA1.docx',
        fileDescription: '意见陈述书正文',
        customerVolume: 'P202208661',
        applicationNo: '202211089725.3',
        uploadTime: '2026-10-14',
      },
      {
        fileId: '3',
        fileNo: 'A00111309721',
        fileName: 'P202208661-意见陈述-OA2.docx',
        fileDescription: '意见陈述书正文',
        customerVolume: 'P202208661',
        applicationNo: '202211089725.3',
        uploadTime: '2026-12-08',
      },
    ]
    const ctx = {
      caseNumber: 'P202208661',
      appNo: '202211089725.3',
      workClass: '第二次审查',
      processStartDate: '2026-10-22',
      submitNodeStartDate: '2026-12-08',
    }

    expect(pairEasyReceiptsWithAttachments(baseRows, 'P202208661', '2026-12-09', ctx)).toEqual([])

    const withOa2Receipt = [
      ...baseRows,
      {
        fileId: '4',
        fileNo: 'A00111310001',
        fileName: 'PA22116947CN-电子申请回执-OA2.pdf',
        fileDescription: '电子申请回执',
        customerVolume: 'P202208661',
        applicationNo: '202211089725.3',
        officialPostDate: '2026-12-09',
        uploadTime: '2026-12-09',
      },
    ]

    const pairedOa2 = pairEasyReceiptsWithAttachments(withOa2Receipt, 'P202208661', '2026-12-09', ctx)
    expect(pairedOa2).toHaveLength(1)
    expect(pairedOa2[0].workClass).toBe('第二次审查')
    expect(pairedOa2[0].easyAttachments?.map(a => a.fileName)).toEqual([
      'PA22116947CN-电子申请回执-OA2.pdf',
      'P202208661-意见陈述-OA2.docx',
    ])
  })

  it('rejects divisional or sibling cases returned by EASY LIKE search (P202207024 vs P202207024-D1)', () => {
    const paired = pairEasyReceiptsWithAttachments(
      [
        {
          fileId: '1',
          fileNo: 'A00111276701',
          fileName: 'PA26116095CND-分案-电子申请回执.pdf',
          fileDescription: '电子申请回执',
          customerVolume: 'P202207024-D1',
          applicationNo: '202611939686.X',
          officialPostDate: '2026-12-01',
          uploadTime: '2026-12-01',
        },
      ],
      'P202207024',
      '2026-12-09',
      {
        caseNumber: 'P202207024',
        appNo: '202211353658.1',
        workClass: '主动撤回',
        processStartDate: '2026-11-18',
        submitNodeStartDate: '2026-12-02',
      }
    )

    expect(paired).toEqual([])
  })

  it('isolates companion attachments by date window even without IPMS context', () => {
    const paired = pairEasyReceiptsWithAttachments(
      [
        {
          fileId: '1',
          fileNo: 'FN-OLD',
          fileName: 'P202208661-电子申请回执.pdf',
          fileDescription: '电子申请回执',
          customerVolume: 'P202208661',
          applicationNo: '202211089725.3',
          officialPostDate: '2026-10-14',
          uploadTime: '2026-10-14',
        },
        {
          fileId: '2',
          fileNo: 'FN-OA1',
          fileName: 'P202208661-意见陈述-OA1.docx',
          fileDescription: '意见陈述书正文',
          customerVolume: 'P202208661',
          applicationNo: '202211089725.3',
          uploadTime: '2026-10-14',
        },
        {
          fileId: '3',
          fileNo: 'FN-OA2',
          fileName: 'P202208661-意见陈述-OA2.docx',
          fileDescription: '意见陈述书正文',
          customerVolume: 'P202208661',
          applicationNo: '202211089725.3',
          uploadTime: '2026-12-08',
        },
      ],
      'P202208661',
      '2026-12-09'
    )

    expect(paired).toHaveLength(1)
    expect(paired[0].easyAttachments?.map(a => a.fileName)).toEqual([
      'P202208661-电子申请回执.pdf',
      'P202208661-意见陈述-OA1.docx',
    ])
  })

  it('resolves only the 4 allowed 处理事项 IDs and falls back to verified GUIDs', () => {
    expect(
      resolveAllowedMideaCtrlProcIds([
        { value: 'id-1', label: '请求复审' },
        { value: 'id-2', label: '处理审查意见' },
        { value: 'id-3', label: '非处理审查意见' },
        { value: 'id-4', label: '主动撤回' },
        { value: 'id-5', label: '复审意见陈述' },
        { value: 'id-6', label: '电话补正' },
        { value: 'id-6', label: '电话补正' },
      ])
    ).toEqual(['id-1', 'id-2', 'id-5', 'id-6'])

    expect(resolveAllowedMideaCtrlProcIds([])).toEqual([...MIDEA_FALLBACK_CTRL_PROC_IDS])
    expect(resolveAllowedMideaCtrlProcIds([{ value: 'other', label: '主动撤回' }])).toEqual([
      ...MIDEA_FALLBACK_CTRL_PROC_IDS,
    ])
  })

  it('filters EASY receipt rows by the 4 allowed 处理事项 values', () => {
    const paired = pairEasyReceiptsWithAttachments(
      [
        {
          fileId: '1',
          fileNo: 'FN-WITHDRAW',
          fileName: 'PA22113134CN-电子申请回执.pdf',
          fileDescription: '电子申请回执',
          ctrlProc: '主动撤回',
          customerVolume: 'P202204024',
          applicationNo: '202211353658.1',
          officialPostDate: '2026-12-09',
        },
        {
          fileId: '2',
          fileNo: 'FN-OA',
          fileName: 'PA2416252CND-电子申请回执.pdf',
          fileDescription: '电子申请回执',
          ctrlProc: '处理审查意见',
          customerVolume: 'P202204024',
          applicationNo: '202211353658.1',
          officialPostDate: '2026-12-09',
        },
        {
          fileId: '3',
          fileNo: 'FN-REEXAM',
          fileName: 'PA2416252CND-复审回执.pdf',
          fileDescription: '复审、无效宣告程序中电子文件提交回执',
          ctrlProc: '请求复审',
          customerVolume: 'P202204024',
          applicationNo: '202211353658.1',
          officialPostDate: '2026-12-09',
        },
        {
          fileId: '4',
          fileNo: 'FN-REEXAM-ARG',
          fileName: 'PA2416252CND-复审陈述回执.pdf',
          fileDescription: '电子申请回执',
          ctrlProc: '复审意见陈述',
          customerVolume: 'P202204024',
          applicationNo: '202211353658.1',
          officialPostDate: '2026-12-09',
        },
        {
          fileId: '5',
          fileNo: 'FN-PHONE',
          fileName: 'PA2416252CND-电话补正回执.pdf',
          fileDescription: '电子申请回执',
          ctrlProc: '电话补正',
          customerVolume: 'P202204024',
          applicationNo: '202211353658.1',
          officialPostDate: '2026-12-09',
        },
      ],
      'P202204024',
      '2026-12-10'
    )

    expect(paired.map(p => p.fileId)).toEqual(['2', '3', '4', '5'])
  })

  it('filters Excel 文件清单 rows by 处理事项 column when present', () => {
    const parsed = parseEasyFileListRows([
      ['文件描述', '客户文号', '官方发文日', '申请号', '处理事项'],
      ['电子申请回执', 'P202204024', '2026-12-09', '202211353658.1', '主动撤回'],
      ['电子申请回执', 'P202406849', '2026-12-09', '202411658543.9', '处理审查意见'],
      ['电子申请回执', 'P202406850', '2026-12-09', '202411658544.0', '电话补正'],
    ])

    expect(parsed.map(p => p.caseNumber)).toEqual(['P202406849', 'P202406850'])
  })

  it('accepts parenthetical stage suffixes in 处理事项 while rejecting non-matching items and strict missing ctrlProc', () => {
    expect(isAllowedMideaCtrlProc('处理审查意见(第一次审查)')).toBe(true)
    expect(isAllowedMideaCtrlProc('请求复审（一次复审）')).toBe(true)
    expect(isAllowedMideaCtrlProc('非处理审查意见')).toBe(false)
    expect(isAllowedMideaCtrlProc('主动撤回')).toBe(false)
    expect(isAllowedMideaCtrlProc('')).toBe(false)

    const rows = [
      {
        fileId: '1',
        fileNo: 'FN-STAGE',
        fileName: 'PA2416252CND-电子申请回执.pdf',
        fileDescription: '电子申请回执',
        ctrlProc: '处理审查意见(第一次审查)',
        customerVolume: 'P202406849',
        applicationNo: '202411658543.9',
        officialPostDate: '2026-12-09',
      },
      {
        fileId: '2',
        fileNo: 'FN-MISSING',
        fileName: 'PA2416252CND-无事项回执.pdf',
        fileDescription: '电子申请回执',
        customerVolume: 'P202406849',
        applicationNo: '202411658543.9',
        officialPostDate: '2026-12-09',
      },
    ]

    expect(
      pairEasyReceiptsWithAttachments(rows, 'P202406849', '2026-12-10', undefined, {
        requireAllowedCtrlProc: true,
      }).map(p => p.fileId)
    ).toEqual(['1'])
  })

  it('embeds 美的OA复审补正递交反馈 query template without download-naming or slow i_ctrl_proc fields', () => {
    const fields = MIDEA_EASY_QUERY_TEMPLATE.resolvedFields as Record<string, string>
    expect(fields).toMatchObject({
      customer_name_vague: '美的',
      case_type: '31D1A147-2931-43B5-94AE-B72B1525BA8A',
      flow_direction: 'II,OI',
      fileclass: 'general',
    })
    expect(fields.filetype).toContain('653003A9-087A-4CDE-846E-511BDABB1422')
    expect(fields.filetemp).toBeUndefined()
    expect(fields.selfilename1).toBeUndefined()
    expect(fields.txtfilename1).toBeUndefined()
    expect(fields.i_ctrl_proc).toBeUndefined()
    expect(MIDEA_EASY_QUERY_TEMPLATE.downloadNaming.newFilename).toBe('app_no;-;file_desc')
  })

  it('formats attachment filenames as app_no-file_desc and deduplicates collisions', () => {
    expect(
      formatMideaAttachmentFileName({
        appNo: '202630315983.9',
        fileDescription: '电子申请回执',
        originalFileName: 'PA2637595CND-分案-电子申请回执.pdf',
      })
    ).toBe('202630315983.9-电子申请回执.pdf')

    expect(
      formatMideaAttachmentFileName({
        appNo: '202630315983.9',
        fileDescription: '递交文件合并档',
        originalFileName: '100006.pdf',
      })
    ).toBe('202630315983.9-递交文件合并档.pdf')

    const paired = pairEasyReceiptsWithAttachments(
      [
        {
          fileId: '1',
          fileNo: 'FN-1',
          fileName: 'PA2637595CND-分案-电子申请回执.pdf',
          fileDescription: '电子申请回执',
          ctrlProc: '处理审查意见',
          customerVolume: 'P202503855-D1',
          applicationNo: '202630315983.9',
          officialPostDate: '2026-12-09',
        },
        {
          fileId: '2',
          fileNo: 'FN-2',
          fileName: '100006.pdf',
          fileDescription: '递交文件合并档',
          ctrlProc: '处理审查意见',
          customerVolume: 'P202503855-D1',
          applicationNo: '202630315983.9',
          uploadTime: '2026-12-09',
        },
        {
          fileId: '3',
          fileNo: 'FN-3',
          fileName: '100007.pdf',
          fileDescription: '递交文件合并档',
          ctrlProc: '处理审查意见',
          customerVolume: 'P202503855-D1',
          applicationNo: '202630315983.9',
          uploadTime: '2026-12-09',
        },
      ],
      'P202503855-D1',
      '2026-12-10',
      undefined,
      { requireAllowedCtrlProc: true, useTemplateNaming: true }
    )

    expect(paired).toHaveLength(1)
    expect(paired[0].easyAttachments?.map(a => a.fileName)).toEqual([
      '202630315983.9-电子申请回执.pdf',
      '202630315983.9-递交文件合并档.pdf',
      '202630315983.9-递交文件合并档-2.pdf',
    ])
  })
})
