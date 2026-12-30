export interface OaPdfLine {
  text: string
  checked: boolean
}

interface Box2D {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

interface Segment2D {
  x1: number
  y1: number
  x2: number
  y2: number
}

interface TextChunk {
  text: string
  x: number
  y: number
}

const SECTION_6_START = /6\s*[.、．]\s*审查的结论性意见/
const SECTION_6_END = /(?:7\s*[.、．]\s*基于上述结论性意见|上述结论性意见的具体分析)/

// 兼容“专利法第9条1款”（省略第二个“第”）、带空格排版以及复合条文“……或者实施细则第29条”。
const LAW_CITATION_RE = /(?:(专利法实施细则|实施细则)|(专利法))\s*第\s*(\d+)\s*条(?:\s*第?\s*(\d+)\s*款)?/g

export function extractPatentLawCitations(text: string): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  const compact = text.replace(/\s+/g, '')
  LAW_CITATION_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = LAW_CITATION_RE.exec(compact)) !== null) {
    const isRule = Boolean(match[1])
    const article = match[3]
    const clause = match[4]
    const prefix = isRule ? '专利法实施细则' : '专利法'
    const normalized = clause ? `${prefix}第${article}条第${clause}款` : `${prefix}第${article}条`
    if (!seen.has(normalized)) {
      seen.add(normalized)
      results.push(normalized)
    }
  }
  return results
}

export function extractCheckedConclusionLaws(lines: readonly OaPdfLine[]): string[] {
  let inSection6 = false
  const laws: string[] = []
  const seen = new Set<string>()
  const pushLaws = (text: string): void => {
    for (const law of extractPatentLawCitations(text)) {
      if (!seen.has(law)) {
        seen.add(law)
        laws.push(law)
      }
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const text = line.text.trim()
    if (!text) continue
    if (!inSection6) {
      if (SECTION_6_START.test(text)) {
        inSection6 = true
      }
      continue
    }
    if (SECTION_6_END.test(text)) {
      break
    }
    if (!line.checked) continue
    // 自由填写或较长结论句可能跨一行（无句号且下一行没有复选框）
    let combined = text
    if (!/[。；;]/.test(combined) && i + 1 < lines.length) {
      const next = lines[i + 1]
      const nextText = next.text.trim()
      if (!next.checked && nextText && !SECTION_6_END.test(nextText) && !/^关于/.test(nextText)) {
        combined += nextText
      }
    }
    pushLaws(combined)
  }
  return laws
}

function multiplyMatrix(a: readonly number[], b: readonly number[]): number[] {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ]
}

function applyMatrix(ctm: readonly number[], x: number, y: number): [number, number] {
  return [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]
}

function parseConstructPathV6(
  rawDraw: unknown,
  ctm: readonly number[],
  boxes: Box2D[],
  segments: Segment2D[],
): void {
  if (!rawDraw || typeof rawDraw !== 'object') return
  const data = Array.isArray(rawDraw) || ArrayBuffer.isView(rawDraw)
    ? Array.from(rawDraw as ArrayLike<number>)
    : []
  if (!data.length) return

  // pdfjs-dist v6 DrawOPS: 0=moveTo(x,y), 1=lineTo(x,y), 2=curveTo(6), 3=quadraticCurveTo(4), 4=closePath
  let points: Array<[number, number]> = []
  let closed = false
  let i = 0
  let curX = 0
  let curY = 0
  let startX = 0
  let startY = 0

  const flushSubpath = (): void => {
    if (closed && points.length >= 4 && points.length <= 6) {
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const [x, y] of points) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
      const w = maxX - minX
      const h = maxY - minY
      if (w >= 6 && w <= 18 && h >= 6 && h <= 18 && Math.abs(w - h) <= 4) {
        boxes.push({ minX, minY, maxX, maxY })
      }
    }
    points = []
    closed = false
  }

  while (i < data.length) {
    const cmd = data[i]
    if (cmd === 0 && i + 2 < data.length) {
      if (points.length > 0) flushSubpath()
      const [x, y] = applyMatrix(ctm, data[i + 1], data[i + 2])
      curX = x
      curY = y
      startX = x
      startY = y
      points.push([x, y])
      i += 3
    } else if (cmd === 1 && i + 2 < data.length) {
      const [x, y] = applyMatrix(ctm, data[i + 1], data[i + 2])
      segments.push({ x1: curX, y1: curY, x2: x, y2: y })
      curX = x
      curY = y
      points.push([x, y])
      i += 3
    } else if (cmd === 2 && i + 6 < data.length) {
      const [x, y] = applyMatrix(ctm, data[i + 5], data[i + 6])
      curX = x
      curY = y
      points.push([x, y])
      i += 7
    } else if (cmd === 3 && i + 4 < data.length) {
      const [x, y] = applyMatrix(ctm, data[i + 3], data[i + 4])
      curX = x
      curY = y
      points.push([x, y])
      i += 5
    } else if (cmd === 4) {
      closed = true
      segments.push({ x1: curX, y1: curY, x2: startX, y2: startY })
      curX = startX
      curY = startY
      flushSubpath()
      i += 1
    } else {
      break
    }
  }
  flushSubpath()
}

function isBoxChecked(box: Box2D, segments: readonly Segment2D[]): boolean {
  const pad = 2.5
  const w = box.maxX - box.minX
  const h = box.maxY - box.minY
  let hasPosDiag = false
  let hasNegDiag = false
  for (const seg of segments) {
    const inside1 = seg.x1 >= box.minX - pad && seg.x1 <= box.maxX + pad && seg.y1 >= box.minY - pad && seg.y1 <= box.maxY + pad
    const inside2 = seg.x2 >= box.minX - pad && seg.x2 <= box.maxX + pad && seg.y2 >= box.minY - pad && seg.y2 <= box.maxY + pad
    if (!inside1 || !inside2) continue
    const dx = seg.x2 - seg.x1
    const dy = seg.y2 - seg.y1
    if (Math.abs(dx) < w * 0.45 || Math.abs(dy) < h * 0.45) continue
    if (dx * dy > 0) hasPosDiag = true
    else hasNegDiag = true
    if (hasPosDiag && hasNegDiag) return true
  }
  return false
}

function dedupeBoxes(boxes: readonly Box2D[]): Box2D[] {
  const out: Box2D[] = []
  for (const box of boxes) {
    const dup = out.some(
      existing =>
        Math.abs(existing.minX - box.minX) < 1.5 &&
        Math.abs(existing.minY - box.minY) < 1.5 &&
        Math.abs(existing.maxX - box.maxX) < 1.5 &&
        Math.abs(existing.maxY - box.maxY) < 1.5,
    )
    if (!dup) out.push(box)
  }
  return out
}

function groupTextChunksIntoLines(
  chunks: readonly TextChunk[],
  checkedBoxes: readonly Box2D[],
): OaPdfLine[] {
  const sorted = [...chunks].sort((a, b) => {
    const dy = b.y - a.y
    if (Math.abs(dy) > 4.5) return dy
    return a.x - b.x
  })

  const rows: Array<{ y: number; minX: number; text: string }> = []
  for (const chunk of sorted) {
    const last = rows[rows.length - 1]
    if (last && Math.abs(last.y - chunk.y) <= 4.5) {
      last.text += chunk.text
      if (chunk.x < last.minX) last.minX = chunk.x
    } else {
      rows.push({ y: chunk.y, minX: chunk.x, text: chunk.text })
    }
  }

  return rows.map(row => {
    const checked = checkedBoxes.some(box => {
      const boxCenterY = (box.minY + box.maxY) / 2
      return Math.abs(boxCenterY - row.y) <= 9 && box.minX <= row.minX + 12
    })
    return { text: row.text.trim(), checked }
  })
}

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

export async function extractCheckedOaLawsFromPdfBytes(bytes: Uint8Array): Promise<string[]> {
  await import('./pdf-promise-compat')
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  if (typeof window !== 'undefined') {
    const { default: workerUrl } = await import('./qihu360-pdf.worker?worker&url')
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  }

  const wasmUrl = resolvePdfWasmUrl()
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    ...(wasmUrl ? { wasmUrl } : {}),
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  })

  try {
    const doc = await task.promise
    const maxPages = Math.min(doc.numPages, 3)
    const allLines: OaPdfLine[] = []
    const OPS = pdfjs.OPS

    for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
      const page = await doc.getPage(pageNo)
      const [content, opList] = await Promise.all([page.getTextContent(), page.getOperatorList()])
      const chunks: TextChunk[] = []
      for (const item of content.items) {
        if ('str' in item && item.str.trim()) {
          chunks.push({ text: item.str, x: Number(item.transform[4]), y: Number(item.transform[5]) })
        }
      }

      let ctm: number[] = [1, 0, 0, 1, 0, 0]
      const stack: number[][] = []
      const boxes: Box2D[] = []
      const segments: Segment2D[] = []

      for (let i = 0; i < opList.fnArray.length; i += 1) {
        const fn = opList.fnArray[i]
        const args = opList.argsArray[i] as unknown[]
        if (fn === OPS.save) {
          stack.push(ctm.slice())
        } else if (fn === OPS.restore) {
          ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0]
        } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
          ctm = multiplyMatrix(ctm, args as number[])
        } else if (fn === OPS.constructPath && Array.isArray(args) && args.length >= 2) {
          // pdfjs-dist v6: args = [paintOp, [Float32Array...], bbox]
          const drawList: unknown[] = Array.isArray(args[1]) ? (args[1] as unknown[]) : []
          for (const rawDraw of drawList) {
            parseConstructPathV6(rawDraw, ctm, boxes, segments)
          }
        }
      }

      const uniqueBoxes = dedupeBoxes(boxes)
      const checkedBoxes = uniqueBoxes.filter(box => isBoxChecked(box, segments))
      allLines.push(...groupTextChunksIntoLines(chunks, checkedBoxes))
    }

    return extractCheckedConclusionLaws(allLines)
  } finally {
    await task.destroy().catch(() => undefined)
  }
}
