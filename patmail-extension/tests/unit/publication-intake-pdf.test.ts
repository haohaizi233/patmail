import { beforeEach, describe, expect, it, vi } from 'vitest'

const getDocumentMock = vi.fn()

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]): unknown => getDocumentMock(...args),
}))

vi.mock('../../src/workflow/qihu360-pdf.worker?worker&url', () => ({ default: 'mock-worker-url' }))

import { base64ToUint8Array, inspectPublicationPdfFirstPage } from '../../src/workflow/publication-intake-pdf'

function pdfTaskWithText(text: string, numPages = 3) {
  const destroy = vi.fn(async () => {})
  const getViewport = vi.fn(({ scale }: { scale: number }) => ({ width: 100 * scale, height: 140 * scale }))
  const render = vi.fn(() => ({ promise: Promise.resolve() }))
  getDocumentMock.mockReturnValue({
    promise: Promise.resolve({
      numPages,
      getPage: async () => ({
        getTextContent: async () => ({ items: [{ str: text }, { str: '' }] }),
        getViewport,
        render,
      }),
    }),
    destroy,
  })
  return { destroy, getViewport, render }
}

const LONG_TEXT =
  'UNITED STATES PATENT AND TRADEMARK OFFICE PUBLICATION NOTICE US-2025-0296743-A1 ' +
  'FILING OR 371(C) DATE 03/18/2025 FIRST NAMED APPLICANT Huajun YAO CONFIRMATION NO 2539'

describe('publication-intake pdf helpers', () => {
  beforeEach(() => {
    getDocumentMock.mockReset()
  })

  it('decodes base64 into the original bytes', () => {
    const bytes = base64ToUint8Array(btoa('PDF-1.7'))
    expect(Array.from(bytes)).toEqual([80, 68, 70, 45, 49, 46, 55])
    expect(base64ToUint8Array('')).toHaveLength(0)
  })

  it('classifies a text PDF and normalizes first-page text', async () => {
    const task = pdfTaskWithText(`  ${LONG_TEXT.replace(/ /g, '  ')}  `)
    const result = await inspectPublicationPdfFirstPage(new Uint8Array([1, 2, 3]))
    expect(result.pdfKind).toBe('text')
    expect(result.pageCount).toBe(3)
    expect(result.meaningfulChars).toBeGreaterThanOrEqual(40)
    expect(result.page1Text).not.toMatch(/\s{2,}/)
    expect(result.imageDataUrl).toBeUndefined()
    const firstDocArgs = getDocumentMock.mock.calls[0]?.[0] as { wasmUrl?: string } | undefined
    expect(firstDocArgs?.wasmUrl).toMatch(/pdfjs-wasm\/$/)
    expect(task.destroy).toHaveBeenCalledOnce()
  })

  it('classifies an image PDF and renders a preview when canvas is available', async () => {
    const task = pdfTaskWithText('扫描件')
    const ctx = {
      fillStyle: '',
      fillRect: vi.fn(),
    }
    const toDataURL = vi.fn(() => 'data:image/jpeg;base64,xyz')
    const canvas = { width: 0, height: 0, getContext: () => ctx, toDataURL }
    const createElement = vi.spyOn(document, 'createElement').mockReturnValue(canvas as unknown as HTMLElement)
    try {
      const result = await inspectPublicationPdfFirstPage(new Uint8Array([9, 9]))
      expect(result.pdfKind).toBe('image')
      expect(result.meaningfulChars).toBeLessThan(40)
      expect(result.imageDataUrl).toBe('data:image/jpeg;base64,xyz')
      expect(task.render).toHaveBeenCalledOnce()
      expect(ctx.fillRect).toHaveBeenCalledOnce()
      expect(task.destroy).toHaveBeenCalledOnce()
    } finally {
      createElement.mockRestore()
    }
  })

  it('omits the preview when the canvas 2d context is unavailable', async () => {
    pdfTaskWithText('扫描件')
    const canvas = { width: 0, height: 0, getContext: () => null, toDataURL: vi.fn() }
    const createElement = vi.spyOn(document, 'createElement').mockReturnValue(canvas as unknown as HTMLElement)
    try {
      const result = await inspectPublicationPdfFirstPage(new Uint8Array([9]))
      expect(result.pdfKind).toBe('image')
      expect(result.imageDataUrl).toBeUndefined()
      expect(canvas.toDataURL).not.toHaveBeenCalled()
    } finally {
      createElement.mockRestore()
    }
  })

  it('force-renders an image preview for text PDFs when requested', async () => {
    pdfTaskWithText(LONG_TEXT)
    const ctx = { fillStyle: '', fillRect: vi.fn() }
    const canvas = { width: 0, height: 0, getContext: () => ctx, toDataURL: () => 'data:image/jpeg;base64,force' }
    const createElement = vi.spyOn(document, 'createElement').mockReturnValue(canvas as unknown as HTMLElement)
    try {
      const result = await inspectPublicationPdfFirstPage(new Uint8Array([1]), { forceRenderImage: true })
      expect(result.pdfKind).toBe('text')
      expect(result.imageDataUrl).toBe('data:image/jpeg;base64,force')
    } finally {
      createElement.mockRestore()
    }
  })

  it('detects a blank rendered canvas and omits imageDataUrl', async () => {
    pdfTaskWithText('扫描件')
    const whitePixels = new Uint8ClampedArray(200 * 200 * 4).fill(255)
    const ctx = {
      fillStyle: '',
      fillRect: vi.fn(),
      getImageData: vi.fn(() => ({ data: whitePixels })),
    }
    const toDataURL = vi.fn(() => 'data:image/png;base64,should-not-be-used')
    const canvas = { width: 0, height: 0, getContext: () => ctx, toDataURL }
    const createElement = vi.spyOn(document, 'createElement').mockReturnValue(canvas as unknown as HTMLElement)
    try {
      const result = await inspectPublicationPdfFirstPage(new Uint8Array([1]))
      expect(result.blankRender).toBe(true)
      expect(result.imageDataUrl).toBeUndefined()
      expect(toDataURL).not.toHaveBeenCalled()
    } finally {
      createElement.mockRestore()
    }
  })

  it('returns PNG imageDataUrl when rendered canvas contains non-white pixels', async () => {
    pdfTaskWithText('扫描件')
    const pixels = new Uint8ClampedArray(200 * 200 * 4).fill(255)
    pixels[0] = 20
    pixels[1] = 20
    pixels[2] = 20
    const ctx = {
      fillStyle: '',
      fillRect: vi.fn(),
      getImageData: vi.fn(() => ({ data: pixels })),
    }
    const toDataURL = vi.fn((type?: string) => (type === 'image/png' ? 'data:image/png;base64,ink' : 'data:image/jpeg;base64,fallback'))
    const canvas = { width: 0, height: 0, getContext: () => ctx, toDataURL }
    const createElement = vi.spyOn(document, 'createElement').mockReturnValue(canvas as unknown as HTMLElement)
    try {
      const result = await inspectPublicationPdfFirstPage(new Uint8Array([1]))
      expect(result.blankRender).toBeUndefined()
      expect(result.imageDataUrl).toBe('data:image/png;base64,ink')
      expect(toDataURL).toHaveBeenCalledWith('image/png')
    } finally {
      createElement.mockRestore()
    }
  })
})
