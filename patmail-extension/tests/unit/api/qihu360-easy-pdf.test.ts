import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadEasyPdfBytes, isPdfBytes, isZipBytes, lookup360FilePublicationNo } from '../../../src/api/qihu360-easy-pdf'
import { MessageType, type MessageBridge } from '../../../src/shared/message'

async function buildZipBytes(entries: Record<string, Uint8Array | string>): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false })
  for (const [name, content] of Object.entries(entries)) {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
    await writer.add(name, new Uint8ArrayReader(bytes))
  }
  return writer.close()
}

function mockEasyDownloadFetch(fileBytes: Uint8Array): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
    if (url.includes('/AjaxServers/BaseInfo.ashx')) {
      return new Response(
        JSON.stringify({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          file_guid: '11111111-1111-4111-8111-111111111111',
          file_size: fileBytes.length,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.includes('/AjaxServers/FileHandler.ashx')) {
      return new Response(Buffer.from(fileBytes), { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
}

describe('qihu360-easy-pdf OOXML and ZIP handling', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('recognizes %PDF vs PK magic bytes', () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])
    const pk = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    expect(isPdfBytes(pdf)).toBe(true)
    expect(isZipBytes(pdf)).toBe(false)
    expect(isPdfBytes(pk)).toBe(false)
    expect(isZipBytes(pk)).toBe(true)
  })

  it('preserves raw .docx (OOXML PK archive) intact with .docx name or .pdf preferred name', async () => {
    const docxBytes = await buildZipBytes({
      '[Content_Types].xml': '<Types/>',
      'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>说明正文</w:t></w:r></w:p></w:body></w:document>',
    })

    mockEasyDownloadFetch(docxBytes)
    const direct = await downloadEasyPdfBytes('http://183.36.43.66:88', 'F001', 'P2026-PA26-说明.docx')
    expect(direct.fileName).toBe('P2026-PA26-说明.docx')
    expect(direct.bytes).toEqual(docxBytes)

    vi.restoreAllMocks()
    mockEasyDownloadFetch(docxBytes)
    const renamed = await downloadEasyPdfBytes('http://183.36.43.66:88', 'F001', 'P2026-PA26-说明.pdf')
    expect(renamed.fileName).toBe('P2026-PA26-说明.docx')
    expect(renamed.bytes).toEqual(docxBytes)
  })

  it('unwraps .docx from an EASY wrapper ZIP when no .pdf entry exists', async () => {
    const innerDocx = await buildZipBytes({
      '[Content_Types].xml': '<Types/>',
      'word/document.xml': '<w:document/>',
    })
    const wrapperZip = await buildZipBytes({
      'nested/外观设计简要说明.docx': innerDocx,
    })

    mockEasyDownloadFetch(wrapperZip)
    const out = await downloadEasyPdfBytes('http://183.36.43.66:88', 'F002', '外观设计简要说明.docx')
    expect(out.fileName).toBe('外观设计简要说明.docx')
    expect(out.bytes).toEqual(innerDocx)
  })

  it('rejects a JSON error response served with a Word filename', async () => {
    mockEasyDownloadFetch(new TextEncoder().encode('{"success":false,"message":"unavailable"}'))
    await expect(downloadEasyPdfBytes('http://183.36.43.66:88', 'F004', '官文.doc')).rejects.toThrow('不是有效的 PDF 或文档文件')
  })

  it('still prefers .pdf entry inside an EASY wrapper ZIP', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
    const wrapperZip = await buildZipBytes({
      'folder/P2026-PA26-通知书.pdf': pdfBytes,
      'folder/extra.docx': new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    })

    mockEasyDownloadFetch(wrapperZip)
    const out = await downloadEasyPdfBytes('http://183.36.43.66:88', 'F003', 'P2026-PA26-通知书.pdf')
    expect(out.fileName).toBe('P2026-PA26-通知书.pdf')
    expect(out.bytes).toEqual(pdfBytes)
  })

  it('backfills publicationNo only from the exact EASY file for a restored snapshot', async () => {
    const request = vi.fn(async () => ({
      type: MessageType.SearchFilesResult,
      payload: {
        ok: true,
        data: {
          items: [
            { fileId: 'other', fileNo: 'A002', fileName: '其它通知书.pdf', publicationNo: 'CN111111111A' },
            { fileId: 'f1', fileNo: 'A001', fileName: '发明专利申请公布通知书.pdf', publicationNo: 'CN 123270501 A' },
          ],
          total: 2, pageIndex: 1, pageSize: 20, totalPages: 1,
        },
      },
    }))
    const bridge = { request } as MessageBridge
    const task = { fileId: 'f1', fileNo: 'A001', fileName: '发明专利申请公布通知书.pdf', customerVolume: 'P20260172' }

    await expect(lookup360FilePublicationNo(bridge, task)).resolves.toBe('CN 123270501 A')
    expect(request).toHaveBeenCalledWith({
      type: MessageType.SearchFiles,
      payload: {
        query: {
          resolvedFields: { case_volume_customer: 'P20260172', file_name: task.fileName, fileclass: 'cpc' },
          pageIndex: 1,
          pageSize: 20,
        },
        timeoutMs: 60_000,
        batch: true,
      },
    }, undefined)
    await expect(lookup360FilePublicationNo(bridge, { ...task, fileId: 'missing', fileNo: '' })).resolves.toBe('')
  })
})
