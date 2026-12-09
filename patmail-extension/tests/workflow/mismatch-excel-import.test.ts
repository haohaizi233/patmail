import { describe, expect, it } from 'vitest'
import { xlsxBookBytes } from '../../src/customer/xlsx-table'
import { buildMismatchWorkbookSheets, evaluateMismatchRow } from '../../src/workflow/mismatch-check'
import { parseMismatchSheets, parseMismatchWorkbookBuffer } from '../../src/workflow/mismatch-excel-import'

describe('mismatch-excel-import', () => {
  it('parses legacy EASY export workbook with two-row merged title header', async () => {
    const buffer = xlsxBookBytes([
      {
        name: 'Sheet1',
        rows: [
          ['文件导出清单（2026-12-01 ~ 2026-12-08）'],
          ['我方文号', '客户文号', '附件名称', '案件状态', '上传时间', '申请类型', '客户名称'],
          ['PA260001CN', 'PI2026-0859', 'PI2026-0859_新申请.pdf', '已递交', '2026-12-07', '发明', '客户A'],
          ['PA260002CN-DYS', '', 'PA260002CN-DYS_说明书.docx', '受理', '2026-12-07', '实用新型', '客户B'],
          ['PA260003CN', 'CUS-003', 'PA999999CN_说明书.docx', '在办', '2026-12-07', '发明', '客户C'],
          ['', '', '']
        ]
      }
    ])

    const result = await parseMismatchWorkbookBuffer(buffer)
    expect(result.selectedSheet).toBe('Sheet1')
    expect(result.headerRowNumber).toBe(2)
    expect(result.hasSystemColumn).toBe(false)
    expect(result.skippedEmptyRows).toBe(0)
    expect(result.rows).toHaveLength(3)
    expect(result.rows[0].systemLabel).toBe('离线导入')
    expect(result.rows[0].matchCustomer).toBe('TRUE')
    expect(result.rows[1].matchOur).toBe('TRUE')
    expect(result.rows[2].isMismatch).toBe(true)
  })

  it('prefers 全部筛查结果 sheet when re-importing workflow export and restores system mode', async () => {
    const r1 = evaluateMismatchRow({
      fileId: '1',
      fileName: 'PI2026-0001_说明书.pdf',
      caseVolume: 'PA260001CN',
      customerVolume: 'PI2026-0001'
    }, 'large')
    const r2 = evaluateMismatchRow({
      fileId: '2',
      fileName: 'PA999999CN_说明书.pdf',
      caseVolume: 'PA260002CN',
      customerVolume: 'CUS-002'
    }, 'sme')

    const buffer = xlsxBookBytes(buildMismatchWorkbookSheets([r1, r2], true))
    const result = await parseMismatchWorkbookBuffer(buffer)

    expect(result.selectedSheet).toBe('全部筛查结果')
    expect(result.availableSheets).toEqual(['货不对板排查清单', '全部筛查结果'])
    expect(result.hasSystemColumn).toBe(true)
    expect(result.rows).toHaveLength(2)
    expect(result.rows[0].systemMode).toBe('large')
    expect(result.rows[1].systemMode).toBe('sme')
    expect(result.rows[1].isMismatch).toBe(true)

    const onlyMismatch = await parseMismatchWorkbookBuffer(buffer, { sheetName: '货不对板排查清单' })
    expect(onlyMismatch.selectedSheet).toBe('货不对板排查清单')
    expect(onlyMismatch.rows).toHaveLength(1)
  })

  it('supports English column aliases, skips blank rows, and reports truncation/missing columns', async () => {
    const buffer = xlsxBookBytes([
      {
        name: 'RawExport',
        rows: [
          ['case_volume', 'case_volume_customer', 'file_name', 'customer_name'],
          ['PA260001CN', 'CUS-1', 'PA260001CN_说明书.pdf', '客户1'],
          ['', '', '', '仅备注无文号空行'],
          ['PA260002CN', 'CUS-2', 'PA888888CN_说明书.pdf', '客户2'],
          ['PA260003CN', 'CUS-3', 'PA777777CN_说明书.pdf', '客户3']
        ]
      }
    ])

    const parsed = await parseMismatchWorkbookBuffer(buffer, { maxRows: 3 })
    expect(parsed.rows).toHaveLength(1)
    expect(parsed.skippedEmptyRows).toBe(1)
    expect(parsed.truncated).toBe(true)
    expect(parsed.warnings.some(w => w.includes('上限'))).toBe(true)

    expect(() => parseMismatchSheets([
      { name: 'Invalid', rows: [['客户名称', '备注'], ['A', 'B']] }
    ])).toThrow(/缺少必需列|未在工作簿中识别到有效表头/)
  })
})
