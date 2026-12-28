import DOMPurify from 'dompurify'
import { MERMAID_THEME, themedDiagram } from './mermaid-theme'

const SVG_NS = 'http://www.w3.org/2000/svg'
const SKIP_TAGS = new Set(['script', 'style'])
const BLOCK_TAGS = new Set(['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

let engine: Promise<typeof import('mermaid')['default']> | undefined
let sequence = 0

function extractPlainTextLines(root: Element): string[] {
  const lines: string[] = []
  let current = ''

  const flush = () => {
    const normalized = current.replace(/\s+/g, ' ').trim()
    if (normalized) lines.push(normalized)
    current = ''
  }

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      current += node.textContent ?? ''
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as Element
    const tag = (el.localName || el.tagName).toLowerCase()
    if (SKIP_TAGS.has(tag)) return
    if (tag === 'br') {
      flush()
      return
    }
    const isBlock = BLOCK_TAGS.has(tag)
    if (isBlock) flush()
    for (const child of Array.from(el.childNodes)) {
      walk(child)
    }
    if (isBlock) flush()
  }

  for (const child of Array.from(root.childNodes)) {
    walk(child)
  }
  flush()
  return lines
}

function parseNumericAttr(el: Element, name: string): number {
  const raw = el.getAttribute(name)
  if (!raw) return 0
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Mermaid 13 emits `<foreignObject>` HTML labels by default after removing
 * top-level `htmlLabels: false`. Convert them into pure SVG `<text>/<tspan>`
 * nodes BEFORE `DOMPurify.sanitize` strips `foreignObject` tags.
 */
export function convertForeignObjectsToSvgText(svg: string): string {
  if (!/foreignobject/i.test(svg)) return svg
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  if (!doc.documentElement || doc.querySelector('parsererror')) return svg

  const foreignObjects = Array.from(doc.querySelectorAll('foreignObject'))
  if (foreignObjects.length === 0) return svg

  for (const fo of foreignObjects) {
    const lines = extractPlainTextLines(fo)
    if (lines.length === 0) {
      fo.remove()
      continue
    }

    const x = parseNumericAttr(fo, 'x')
    const y = parseNumericAttr(fo, 'y')
    const width = parseNumericAttr(fo, 'width')
    const height = parseNumericAttr(fo, 'height')

    const textEl = doc.createElementNS(SVG_NS, 'text')
    const cx = width > 0 && height > 0 ? x + width / 2 : x
    const cy = width > 0 && height > 0 ? y + height / 2 : y

    textEl.setAttribute('x', String(cx))
    textEl.setAttribute('y', String(cy))
    textEl.setAttribute('text-anchor', 'middle')
    textEl.setAttribute('dominant-baseline', 'central')
    textEl.setAttribute('fill', '#604264')
    textEl.setAttribute('class', 'pm-svg-label')

    if (lines.length === 1) {
      textEl.appendChild(doc.createTextNode(lines[0]))
    } else {
      const startDy = -((lines.length - 1) * 0.6)
      lines.forEach((line, index) => {
        const tspan = doc.createElementNS(SVG_NS, 'tspan')
        tspan.setAttribute('x', String(cx))
        tspan.setAttribute('dy', index === 0 ? `${startDy}em` : '1.2em')
        tspan.appendChild(doc.createTextNode(line))
        textEl.appendChild(tspan)
      })
    }

    fo.replaceWith(textEl)
  }

  return new XMLSerializer().serializeToString(doc.documentElement)
}

export function sanitizeMermaidSvg(svg: string): string {
  const converted = convertForeignObjectsToSvgText(svg)
  return DOMPurify.sanitize(converted, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['foreignObject', 'a']
  })
}

/** Locally bundled, loaded only when a document actually contains a diagram. */
export async function renderDiagram(source: string): Promise<string> {
  engine ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize(MERMAID_THEME)
    return mermaid
  }).catch(error => {
    engine = undefined
    throw error
  })
  const mermaid = await engine
  const { svg } = await mermaid.render(`doc-diagram-${++sequence}`, themedDiagram(source))
  return sanitizeMermaidSvg(svg)
}
