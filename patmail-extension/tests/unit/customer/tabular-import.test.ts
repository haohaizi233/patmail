import { describe, expect, it } from 'vitest'
import {
  isLegacyBinaryXls,
  parseDelimitedText,
  readTabularFileSheets,
  TABULAR_FILE_ACCEPT,
} from '../../../src/customer/tabular-import'
import { xlsxBytes } from '../../../src/customer/xlsx-table'

function fileLike(name: string, bytes: Uint8Array | ArrayBuffer): { name: string; arrayBuffer(): Promise<ArrayBuffer> } {
  const buf = bytes instanceof ArrayBuffer ? bytes : Uint8Array.from(bytes).buffer
  return {
    name,
    arrayBuffer: async () => buf,
  }
}

describe('unified tabular-import', () => {
  it('supports .xlsx, .csv, .tsv, and .xls in accept list', () => {
    expect(TABULAR_FILE_ACCEPT).toBe('.xlsx,.csv,.tsv,.xls')
  })

  it('parses UTF-8 BOM CSV with quoted commas and escaped quotes', () => {
    const csv = '\uFEFF我方文号,备注\r\n"PA2026001","第22条, 第26条"\r\n"PA2026002","含""引号""内容"\r\n'
    const parsed = parseDelimitedText(csv, ',')
    expect(parsed.rows).toEqual([
      ['我方文号', '备注'],
      ['PA2026001', '第22条, 第26条'],
      ['PA2026002', '含"引号"内容'],
    ])
    expect(parsed.truncated).toBeUndefined()
  })

  it('reads CSV and TSV files via readTabularFileSheets and enforces maxRows', async () => {
    const tsv = '案件代理人\t新申请递交日\t申请类型\n张三\t2026-01-15\t发明\n李四\t2026-01-16\t实用新型\n'
    const sheets = await readTabularFileSheets(fileLike('quota.tsv', new TextEncoder().encode(tsv)))
    expect(sheets).toHaveLength(1)
    expect(sheets[0].rows).toHaveLength(3)
    expect(sheets[0].rows[1]).toEqual(['张三', '2026-01-15', '发明'])

    const truncated = await readTabularFileSheets(fileLike('quota.tsv', new TextEncoder().encode(tsv)), { maxRows: 2 })
    expect(truncated[0].truncated).toBe(true)
    expect(truncated[0].rows).toHaveLength(2)
  })

  it('reads standard .xlsx workbooks via readTabularFileSheets', async () => {
    const buf = xlsxBytes([
      ['我方文号'],
      ['PA2026009'],
    ])
    const sheets = await readTabularFileSheets(fileLike('cases.xlsx', buf))
    expect(sheets[0].rows).toEqual([['我方文号'], ['PA2026009']])
  })

  it('detects legacy OLE2 binary .xls files and throws a clear guidance message', async () => {
    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00])
    expect(isLegacyBinaryXls(ole2.buffer)).toBe(true)
    await expect(readTabularFileSheets(fileLike('legacy.xls', ole2))).rejects.toThrow(
      '检测到旧版二进制 .xls 文件，请先在 Excel/WPS 中另存为 .xlsx 或 .csv 后再导入。'
    )
  })
})
