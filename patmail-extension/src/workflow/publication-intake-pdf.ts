import type { PublicationPdfKind } from './publication-intake'

export interface PublicationPdfInspection {
  pageCount: number
  page1Text: string
  meaningfulChars: number
  pdfKind: PublicationPdfKind
  imageDataUrl?: string
  blankRender?: boolean
}

const MAX_INLINE_PNG_LENGTH = 600_000

function resolvePdfWasmUrl(): string | undefined {
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function') {
    return chrome.runtime.getURL('pdfjs-wasm/')
  }
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL('pdfjs-wasm/', window.location.href).href
    } catch {
      return undefined
    }
  }
  return undefined
}

function isCanvasBlank(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  if (typeof ctx.getImageData !== 'function') return false
  if (width <= 0 || height <= 0) return true
  const data = ctx.getImageData(0, 0, width, height).data
  const step = 16 // check every 4th pixel (4 channels * 4)
  for (let i = 0; i < data.length; i += step) {
    if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) {
      return false
    }
  }
  return true
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export async function inspectPublicationPdfFirstPage(
  bytes: Uint8Array,
  options?: { forceRenderImage?: boolean }
): Promise<PublicationPdfInspection> {
  await import('./pdf-promise-compat')
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  if (typeof window !== 'undefined') {
    const { default: workerUrl } = await import('./qihu360-pdf.worker?worker&url')
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  }

  const wasmUrl = resolvePdfWasmUrl()
  const task = pdfjs.getDocument({
    // Keep caller bytes intact in case of re-analysis
    data: bytes.slice(),
    ...(wasmUrl ? { wasmUrl } : {}),
    useSystemFonts: true,
    disableFontFace: true,
  })

  try {
    const doc = await task.promise
    const page = await doc.getPage(1)
    const content = await page.getTextContent()
    const page1Text = content.items
      .map(item => ('str' in item ? item.str : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()

    const meaningfulChars = (page1Text.match(/[A-Za-z0-9\u4e00-\u9fff]/g) ?? []).length
    const pdfKind: PublicationPdfKind = meaningfulChars >= 40 ? 'text' : 'image'

    let imageDataUrl: string | undefined
    let blankRender = false
    if (pdfKind === 'image' || options?.forceRenderImage) {
      if (typeof document !== 'undefined') {
        const baseViewport = page.getViewport({ scale: 1 })
        const targetWidth = 1400
        const rawScale = baseViewport.width > 0 ? targetWidth / baseViewport.width : 1.6
        const scale = Math.min(2.2, Math.max(0.4, rawScale))
        const viewport = page.getViewport({ scale })

        const canvas = document.createElement('canvas')
        canvas.width = Math.ceil(viewport.width)
        canvas.height = Math.ceil(viewport.height)
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          await page.render({
            canvas,
            canvasContext: ctx,
            viewport,
          }).promise
          if (isCanvasBlank(ctx, canvas.width, canvas.height)) {
            blankRender = true
          } else {
            const pngUrl = canvas.toDataURL('image/png')
            imageDataUrl = pngUrl.length <= MAX_INLINE_PNG_LENGTH ? pngUrl : canvas.toDataURL('image/jpeg', 0.9)
          }
        }
      }
    }

    return {
      pageCount: doc.numPages,
      page1Text,
      meaningfulChars,
      pdfKind,
      ...(imageDataUrl ? { imageDataUrl } : {}),
      ...(blankRender ? { blankRender: true } : {}),
    }
  } finally {
    await task.destroy()
  }
}
