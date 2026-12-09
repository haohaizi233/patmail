import { describe, expect, it } from 'vitest'
import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../../src/api/dictionaries/types'
import { workflowWriteStep } from '../../src/background/workflow-write'
import { readXlsxSheets, xlsxBookBytes } from '../../src/customer/xlsx-table'
import { MessageType } from '../../src/shared/message'
import {
  buildMismatchExportFilename,
  buildMismatchWorkbookSheets,
  evaluateMismatchRow,
  extractWenhaoFromFilename,
  resolveMismatchFilterIds,
  summarizeMismatchRows
} from '../../src/workflow/mismatch-check'

describe('extractWenhaoFromFilename', () => {
  it('prioritizes PIyyyy-nnnn format', () => {
    expect(extractWenhaoFromFilename('20260101_PI2026-0859_新申请.pdf')).toBe('PI2026-0859')
    expect(extractWenhaoFromFilename('ABC123-PI2025-0012-新申请文件.docx')).toBe('PI2025-0012')
  })

  it('strips extensions and stops at chinese, space, underscore, or lowercase', () => {
    expect(extractWenhaoFromFilename('PA2622582CND-YS说明书.docx')).toBe('PA2622582CND-YS')
    expect(extractWenhaoFromFilename('PA2622582CN-DYS 新申请.PDF')).toBe('PA2622582CN-DYS')
    expect(extractWenhaoFromFilename('SZ2026001CN_权利要求书.doc')).toBe('SZ2026001CN')
    expect(extractWenhaoFromFilename('PA2026001CN-abc.pdf')).toBe('PA2026001CN')
  })

  it('handles ZTE cut point and 4+ digit new wenhao cut point', () => {
    expect(extractWenhaoFromFilename('PA2026001CN-ZTE1234.pdf')).toBe('PA2026001CN')
    expect(extractWenhaoFromFilename('PA2026001CN-ZTE-中文.pdf')).toBe('PA2026001CN')
    expect(extractWenhaoFromFilename('PA2026001CN-AB1234新申请.pdf')).toBe('PA2026001CN')
    expect(extractWenhaoFromFilename('PA2026001CN-AB12新申请.pdf')).toBe('PA2026001CN-AB12')
  })

  it('keeps dot-prefixed uppercase/digit segments and rejects pure digits or pure letters', () => {
    expect(extractWenhaoFromFilename('PCT2026001.WO1说明书.pdf')).toBe('PCT2026001.WO1')
    expect(extractWenhaoFromFilename('20260101_新申请.pdf')).toBe('')
    expect(extractWenhaoFromFilename('ABC-DEF_说明书.pdf')).toBe('')
  })
})

describe('evaluateMismatchRow & summarizeMismatchRows', () => {
  it('marks customer match as TRUE and leaves our match blank', () => {
    const row = evaluateMismatchRow({
      fileId: 'f1',
      fileName: 'PI2026-0859_新申请.pdf',
      caseVolume: 'PA260001CN',
      customerVolume: 'PI2026-0859',
      caseStatus: '在办',
      uploadTime: '2026-12-01',
      applicationType: '发明',
      customerName: '测试客户'
    }, 'large')

    expect(row.extractedWenhao).toBe('PI2026-0859')
    expect(row.matchCustomer).toBe('TRUE')
    expect(row.matchOur).toBe('')
    expect(row.isMismatch).toBe(false)
  })

  it('falls back to our volume when customer volume differs', () => {
    const row = evaluateMismatchRow({
      fileId: 'f2',
      fileName: 'PA260002CN-DYS_说明书.docx',
      caseVolume: 'PA260002CN-DYS',
      customerVolume: 'CUS-999'
    }, 'sme')

    expect(row.matchCustomer).toBe('FALSE')
    expect(row.matchOur).toBe('TRUE')
    expect(row.isMismatch).toBe(false)
  })

  it('flags mismatch when both comparisons are FALSE or wenhao is empty', () => {
    const r1 = evaluateMismatchRow({
      fileId: 'f3',
      fileName: 'PA999999CN_说明书.docx',
      caseVolume: 'PA260003CN',
      customerVolume: 'CUS-003'
    }, 'large')
    const r2 = evaluateMismatchRow({
      fileId: 'f4',
      fileName: '无文号说明书.docx',
      caseVolume: 'PA260004CN',
      customerVolume: 'CUS-004'
    }, 'large')

    expect(r1.isMismatch).toBe(true)
    expect(r2.isMismatch).toBe(true)

    const summary = summarizeMismatchRows([r1, r2])
    expect(summary).toEqual({
      total: 2,
      customerMatched: 0,
      ourMatched: 0,
      mismatchCount: 2,
      emptyExtractedCount: 1
    })

    const sheets = buildMismatchWorkbookSheets([r1, r2], true)
    expect(sheets).toHaveLength(2)
    expect(sheets[0].name).toBe('货不对板排查清单')
    expect(sheets[0].rows).toHaveLength(3)
    expect(sheets[0].rows[0][0]).toBe('系统')
  })

  it('adds engineered styling/autofilter and round-trips through xlsxBookBytes', async () => {
    const okRow = evaluateMismatchRow({
      fileId: 'f1',
      fileName: 'PI2026-0001_说明书.pdf',
      caseVolume: 'PA260001CN',
      customerVolume: 'PI2026-0001'
    }, 'large')
    const badRow = evaluateMismatchRow({
      fileId: 'f2',
      fileName: 'PA999999CN_说明书.pdf',
      caseVolume: 'PA260002CN',
      customerVolume: 'CUS-002'
    }, 'sme')

    const sheets = buildMismatchWorkbookSheets([okRow, badRow], true)
    expect(sheets[0].styledHeader).toBe(true)
    expect(sheets[0].autoFilter).toBe(true)
    expect(sheets[0].wrapColumns).toEqual([3])
    expect(sheets[1].highlightRows).toEqual([2])

    const bytes = xlsxBookBytes(sheets)
    const decodedXml = new TextDecoder().decode(new Uint8Array(bytes))
    expect(decodedXml).toContain('xl/styles.xml')
    expect(decodedXml).toContain('<autoFilter ref="A1:K3"/>')

    const parsed = await readXlsxSheets(bytes)
    expect(parsed).toHaveLength(2)
    expect(parsed[0].name).toBe('货不对板排查清单')
    expect(parsed[0].rows).toHaveLength(2)
    expect(parsed[1].name).toBe('全部筛查结果')
    expect(parsed[1].rows).toHaveLength(3)
  })

  it('builds sanitized export filenames for online and offline modes', () => {
    expect(buildMismatchExportFilename({
      mode: 'online',
      startDate: '2026-12-01',
      endDate: '2026-12-08'
    })).toBe('货不对板排查清单_2026-12-01_2026-12-08.xlsx')

    expect(buildMismatchExportFilename({
      mode: 'offline',
      sourceFileName: 'Data:export/2026*12.xlsx',
      dateStamp: '2026-12-09'
    })).toBe('货不对板排查清单_离线_Data_export_2026_12_2026-12-09.xlsx')

    expect(buildMismatchExportFilename({
      mode: 'offline',
      dateStamp: '2026-12-09'
    })).toBe('货不对板排查清单_离线_2026-12-09.xlsx')
  })
})

describe('resolveMismatchFilterIds', () => {
  it('resolves patent, CN, 新申请文档 (excluding XML), 新申请 (excluding 跟进), and 完成', () => {
    const basic: BasicDataSnapshot = {
      kind: 'basic',
      responseKeys: [],
      dictionaries: {
        caseType: {
          key: 'caseType',
          status: 'ready',
          warnings: [],
          options: [{ value: 'CASE-P', label: '专利', metadata: { code: 'P' } }]
        },
        country: {
          key: 'country',
          status: 'ready',
          warnings: [],
          options: [{ value: 'CN', label: '中国', metadata: { countryCode: 'CN' } }]
        },
        ctrlProc: {
          key: 'ctrlProc',
          status: 'ready',
          warnings: [],
          options: [
            { value: 'PROC-FOLLOW', label: '新申请跟进', metadata: { caseTypeId: 'CASE-P' } },
            { value: 'PROC-OTHER', label: '新申请', metadata: { caseTypeId: 'CASE-C' } },
            { value: 'PROC-NEW', label: '新申请', metadata: { caseTypeId: 'CASE-P' } }
          ]
        },
        procStatus: {
          key: 'procStatus',
          status: 'ready',
          warnings: [],
          options: [{ value: 'STATUS-FS', label: '完成', metadata: { code: 'FS' } }]
        }
      }
    }
    const fileType: FileTypeTreeSnapshot = {
      kind: 'fileType',
      caseTypeId: 'CASE-P',
      rootIds: [],
      diagnostics: [],
      nodes: [
        { id: 'FT-XML', name: '新申请文档XML包(666000001_xml)', parentId: '', order: 1, childIds: [] },
        { id: 'FT-DOC', name: '新申请文档(666000001)', parentId: '', order: 2, childIds: [] }
      ]
    }

    const resolved = resolveMismatchFilterIds(basic, fileType)
    expect(resolved.ok).toBe(true)
    expect(resolved.caseTypeId).toBe('CASE-P')
    expect(resolved.customerCountry).toBe('CN')
    expect(resolved.filetypeId).toBe('FT-DOC')
    expect(resolved.ctrlProcId).toBe('PROC-NEW')
    expect(resolved.procStatusId).toBe('STATUS-FS')
  })
})

describe('workflowWriteStep read-only bypass for mismatch-check', () => {
  it('treats SearchFiles and LoadDictionary as read-only (returns null)', () => {
    expect(workflowWriteStep({
      type: MessageType.LoadDictionary,
      payload: { kind: 'basic', force: false }
    }, true, 'mismatch-check')).toBeNull()

    expect(workflowWriteStep({
      type: MessageType.SearchFiles,
      payload: { query: { pageIndex: 1, pageSize: 100, resolvedFields: { customer_country: 'CN' } } }
    }, true, 'mismatch-check')).toBeNull()
  })
})
