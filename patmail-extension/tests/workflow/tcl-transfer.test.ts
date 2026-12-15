import { describe, expect, it } from 'vitest'
import {
  buildTclArchiveName,
  buildTclExportSheets,
  parseTclDeskSnapshot,
  patentFileToTclRecord,
  recommendedParseTypeForFileClass,
  TCL_DEFAULT_QUERY,
  tclDeskScope,
} from '../../src/workflow/tcl-transfer'

describe('tcl-transfer workflow helpers', () => {
  it('maps PatentFile to TclFileRecord and builds clean archive name', () => {
    const rec = patentFileToTclRecord({
      fileId: '11111111-1111-4111-8111-111111111111',
      fileNo: 'F001',
      fileName: 'PA01-通知书.pdf',
      fileDescription: '缴费通知书',
      caseVolume: 'PA01CN',
      customerVolume: 'A20260001',
      applicationNo: '202610000001.2',
      caseName: '显示装置',
      uploadTime: '2026-12-14',
    })
    expect(rec.caseVolume).toBe('PA01CN')
    expect(rec.customerVolume).toBe('A20260001')
    const name = buildTclArchiveName('中石油官文:2026', new Date(2026, 11, 15, 9, 5, 1))
    expect(name).toBe('中石油官文_2026_20261215-090501.zip')
  })

  it('builds xlsx export sheet with receipt status and round-trips desk snapshot', () => {
    const row = {
      fileId: '11111111-1111-4111-8111-111111111111',
      fileNo: 'F001',
      fileName: 'a.pdf',
      fileDescription: '缴费通知书',
      caseVolume: 'PA01CN',
      customerVolume: 'A1',
      applicationNo: '20261001.1',
      caseName: '电视',
      uploadTime: '2026-12-14',
    }
    const sheets = buildTclExportSheets([row], {
      [row.fileId]: {
        batchKey: 'b1',
        fileIds: [row.fileId],
        archiveName: 'z.zip',
        byteLength: 1024,
        parseType: 'cpc',
        status: 'uploaded',
        steps: [],
        finishedAt: '2026-12-15T01:00:00Z',
      },
    })
    expect(sheets[0]?.rows[1]?.[7]).toBe('已上传 IPMS')

    const scope = tclDeskScope({ easyOrigin: 'http://183.36.43.44:88', operatorId: 'op-1' })
    expect(scope).toContain('183.36.43.44:88')
    const parsed = parseTclDeskSnapshot({
      version: 1,
      savedAt: 10,
      customerName: 'TCL实业',
      updateStart: '2025-09-22',
      updateEnd: '2026-12-15',
      templateId: 'tpl-1',
      parseType: 'ocr',
      keyword: 'PA01',
      files: [row],
      selectedFileIds: [row.fileId],
      receiptsByFileId: {},
      statusMessage: 'ok',
    })
    expect(parsed?.templateId).toBe('tpl-1')
    expect(parsed?.parseType).toBe('ocr')
    expect(parsed?.fileClass).toBe('.zip')
    expect(parsed?.keyword).toBe('PA01')
    expect(parsed?.files).toHaveLength(1)

    expect(TCL_DEFAULT_QUERY.fileClass).toBe('.zip')
    expect(TCL_DEFAULT_QUERY.defaultParseType).toBe('cpc')
    expect(recommendedParseTypeForFileClass('.zip')).toBe('cpc')
    expect(recommendedParseTypeForFileClass('cpc')).toBe('ocr')

    const parsedPdf = parseTclDeskSnapshot({
      version: 1,
      savedAt: 10,
      fileClass: 'cpc',
      files: [row],
    })
    expect(parsedPdf?.fileClass).toBe('cpc')
  })
})
