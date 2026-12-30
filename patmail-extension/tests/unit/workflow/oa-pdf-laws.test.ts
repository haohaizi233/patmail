import { afterEach, describe, expect, it, vi } from 'vitest'

const getDocumentMock = vi.fn()
const MOCK_OPS = { save: 10, restore: 11, transform: 12, constructPath: 91 } as const

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  OPS: MOCK_OPS,
  getDocument: (...args: unknown[]): unknown => getDocumentMock(...args),
}))

vi.mock('../../../src/workflow/qihu360-pdf.worker?worker&url', () => ({ default: 'mock-worker-url' }))

import {
  isLawRemarkPdfLaws,
  isLawRemarkPdfRef,
  isPatentLawCitation,
} from '../../../src/shared/law-remarks'
import {
  extractCheckedConclusionLaws,
  extractCheckedOaLawsFromPdfBytes,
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

function makeTextItem(str: string, x: number, y: number) {
  return { str, transform: [1, 0, 0, 1, x, y] }
}

describe('extractCheckedOaLawsFromPdfBytes', () => {
  afterEach(() => {
    getDocumentMock.mockReset()
    vi.unstubAllGlobals()
  })

  it('parses vector checkboxes, CTM transforms, deduplication, and caps scanning at 3 pages', async () => {
    const page1 = {
      getTextContent: async () => ({
        items: [
          { type: 'markedContent' },
          makeTextItem('   ', 10, 600),
          makeTextItem('6.审查的结论性意见：', 60, 500),
          // Intentionally out-of-order on the same row to exercise sorting and minX update.
          makeTextItem('专利法第 22 条第 3 款规定的创造性。', 140, 460),
          makeTextItem('权利要求 1-5 不具备', 80, 461),
          makeTextItem('说明书不符合专利法第 33 条的规定。', 80, 420),
          makeTextItem('本申请不符合专利法第9条1款的规定。', 80, 380),
        ],
      }),
      getOperatorList: async () => ({
        fnArray: [
          MOCK_OPS.constructPath,
          MOCK_OPS.constructPath,
          MOCK_OPS.save,
          MOCK_OPS.transform,
          MOCK_OPS.constructPath,
          MOCK_OPS.restore,
          MOCK_OPS.restore,
          MOCK_OPS.constructPath,
          MOCK_OPS.constructPath,
        ],
        argsArray: [
          // Checked 10x10 box at [60, 455]..[70, 465] with cross diagonals.
          [
            0,
            [
              new Float32Array([0, 60, 455, 1, 70, 455, 1, 70, 465, 1, 60, 465, 4]),
              new Float32Array([0, 61, 456, 1, 69, 464]),
              new Float32Array([0, 61, 464, 1, 69, 456]),
            ],
          ],
          // Unchecked 10x10 box at [60, 415]..[70, 425] with outside + too-short interior segments.
          [
            0,
            [
              new Float32Array([0, 60, 415, 1, 70, 415, 1, 70, 425, 1, 60, 425, 4]),
              new Float32Array([0, 0, 0, 1, 5, 5]),
              new Float32Array([0, 62, 417, 1, 64, 419]),
            ],
          ],
          [],
          [1, 0, 0, 1, 50, 360],
          // Transformed checked box + near-duplicate box for dedupeBoxes.
          [
            0,
            [
              new Float32Array([0, 10, 15, 1, 20, 15, 1, 20, 25, 1, 10, 25, 4]),
              new Float32Array([0, 10.5, 15.5, 1, 20.5, 15.5, 1, 20.5, 25.5, 1, 10.5, 25.5, 4]),
              new Float32Array([0, 11, 16, 1, 19, 24]),
              new Float32Array([0, 11, 24, 1, 19, 16]),
            ],
          ],
          [],
          // Extra restore on empty stack uses fallback identity matrix.
          [],
          // Non-array args[1].
          [0, null],
          // Edge-case constructPath payloads.
          [
            0,
            [
              null,
              [],
              [0, 10, 10, 0, 20, 20],
              [2, 1, 2, 3, 4, 5, 6],
              [3, 1, 2, 3, 4],
              [99],
              [0, 0, 0, 1, 40, 0, 1, 40, 40, 1, 0, 40, 4],
            ],
          ],
        ],
      }),
    }

    const page2 = {
      getTextContent: async () => ({
        items: [
          makeTextItem('7.基于上述结论性意见，审查员认为：', 60, 700),
          makeTextItem('专利法第 37 条的规定逾期不答复视为撤回', 80, 660),
        ],
      }),
      getOperatorList: async () => ({
        fnArray: [MOCK_OPS.constructPath],
        argsArray: [
          [
            0,
            [
              new Float32Array([0, 60, 655, 1, 70, 655, 1, 70, 665, 1, 60, 665, 4]),
              new Float32Array([0, 61, 656, 1, 69, 664]),
              new Float32Array([0, 61, 664, 1, 69, 656]),
            ],
          ],
        ],
      }),
    }

    const page3 = {
      getTextContent: async () => ({ items: [] }),
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
    }

    const pages = [page1, page2, page3]
    const getPage = vi.fn(async (pageNo: number) => pages[pageNo - 1])
    const destroy = vi.fn(async () => {})
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({ numPages: 4, getPage }),
      destroy,
    })

    const bytes = new Uint8Array([37, 80, 68, 70])
    const laws = await extractCheckedOaLawsFromPdfBytes(bytes)

    expect(laws).toEqual(['专利法第22条第3款', '专利法第9条第1款'])
    expect(getPage.mock.calls).toEqual([[1], [2], [3]])
    expect(destroy).toHaveBeenCalledOnce()
    expect(Array.from(bytes)).toEqual([37, 80, 68, 70])
  })

  it('resolves WASM URL from chrome.runtime.getURL when available', async () => {
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (path: string) => `chrome-extension://test-id/${path}`,
      },
    })
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({ numPages: 0, getPage: vi.fn() }),
      destroy: vi.fn(async () => {}),
    })

    await extractCheckedOaLawsFromPdfBytes(new Uint8Array([1]))
    const args = getDocumentMock.mock.calls[0]?.[0] as { wasmUrl?: string } | undefined
    expect(args?.wasmUrl).toBe('chrome-extension://test-id/pdfjs-wasm/')
  })

  it('resolves WASM URL from valid window.location.href when chrome is absent', async () => {
    vi.stubGlobal('chrome', undefined)
    vi.stubGlobal('window', { location: { href: 'https://example.test/app/index.html' } })
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({ numPages: 0, getPage: vi.fn() }),
      destroy: vi.fn(async () => {}),
    })

    await extractCheckedOaLawsFromPdfBytes(new Uint8Array([1]))
    const args = getDocumentMock.mock.calls[0]?.[0] as { wasmUrl?: string } | undefined
    expect(args?.wasmUrl).toBe('https://example.test/app/pdfjs-wasm/')
  })

  it('omits WASM URL when window.location.href is invalid', async () => {
    vi.stubGlobal('chrome', undefined)
    vi.stubGlobal('window', { location: { href: 'not-a-valid-url' } })
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({ numPages: 0, getPage: vi.fn() }),
      destroy: vi.fn(async () => {}),
    })

    await extractCheckedOaLawsFromPdfBytes(new Uint8Array([1]))
    const args = getDocumentMock.mock.calls[0]?.[0] as { wasmUrl?: string } | undefined
    expect(args?.wasmUrl).toBeUndefined()
  })

  it('omits WASM URL without chrome/window and swallows destroy errors', async () => {
    vi.stubGlobal('chrome', undefined)
    vi.stubGlobal('window', undefined)
    const destroy = vi.fn(async () => {
      throw new Error('destroy failed')
    })
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({ numPages: 0, getPage: vi.fn() }),
      destroy,
    })

    const laws = await extractCheckedOaLawsFromPdfBytes(new Uint8Array([1]))
    const args = getDocumentMock.mock.calls[0]?.[0] as { wasmUrl?: string } | undefined
    expect(laws).toEqual([])
    expect(args?.wasmUrl).toBeUndefined()
    expect(destroy).toHaveBeenCalledOnce()
  })
})
