// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { convertForeignObjectsToSvgText, sanitizeMermaidSvg } from '../../../src/app/docs/mermaid'

describe('Mermaid 13 foreignObject to SVG text sanitization', () => {
  it('converts a single-line foreignObject label to centered SVG text and strips foreignObject', () => {
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">
      <g class="node" id="n1">
        <rect x="10" y="20" width="120" height="40"/>
        <foreignObject x="10" y="20" width="120" height="40">
          <div xmlns="http://www.w3.org/1999/xhtml"><span class="nodeLabel">文件归档</span></div>
        </foreignObject>
      </g>
    </svg>`

    const converted = convertForeignObjectsToSvgText(rawSvg)
    expect(converted).not.toMatch(/<foreignObject/i)

    const sanitized = sanitizeMermaidSvg(rawSvg)
    const doc = new DOMParser().parseFromString(sanitized, 'image/svg+xml')
    expect(doc.querySelectorAll('foreignObject').length).toBe(0)
    const textEl = doc.querySelector('g.node text.pm-svg-label')
    expect(textEl?.textContent).toBe('文件归档')
    expect(textEl?.getAttribute('x')).toBe('70')
    expect(textEl?.getAttribute('y')).toBe('40')
  })

  it('splits multi-line labels on <br/> and <p> into tspan lines', () => {
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">
      <g class="node" id="n2">
        <foreignObject x="0" y="0" width="160" height="60">
          <div xmlns="http://www.w3.org/1999/xhtml">第一行<br/>第二行<p>第三行</p></div>
        </foreignObject>
      </g>
    </svg>`

    const sanitized = sanitizeMermaidSvg(rawSvg)
    const doc = new DOMParser().parseFromString(sanitized, 'image/svg+xml')
    expect(doc.querySelectorAll('foreignObject').length).toBe(0)
    const tspans = Array.from(doc.querySelectorAll('g.node text tspan'))
    expect(tspans.map(el => el.textContent)).toEqual(['第一行', '第二行', '第三行'])
    expect(tspans[0].getAttribute('dy')).toBe('-1.2em')
    expect(tspans[1].getAttribute('dy')).toBe('1.2em')
    expect(tspans[2].getAttribute('dy')).toBe('1.2em')
  })

  it('strips script/style/anchor tags while keeping safe plain text only', () => {
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">
      <g class="node" id="n3">
        <foreignObject x="0" y="0" width="100" height="40">
          <div xmlns="http://www.w3.org/1999/xhtml">Safe<script>alert(1)</script><style>body{display:none}</style><a href="javascript:alert(1)">Link</a></div>
        </foreignObject>
      </g>
    </svg>`

    const sanitized = sanitizeMermaidSvg(rawSvg)
    expect(sanitized).not.toMatch(/<foreignObject/i)
    expect(sanitized).not.toMatch(/<script/i)
    expect(sanitized).not.toMatch(/<a\b/i)
    expect(sanitized).not.toMatch(/javascript:/i)
    expect(sanitized).not.toMatch(/alert\(1\)/i)
    expect(sanitized).not.toMatch(/display:none/i)

    const doc = new DOMParser().parseFromString(sanitized, 'image/svg+xml')
    expect(doc.querySelector('g.node text')?.textContent).toBe('SafeLink')
  })

  it('removes empty foreignObject elements cleanly', () => {
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <g class="node" id="n4">
        <foreignObject x="0" y="0" width="10" height="10">
          <div xmlns="http://www.w3.org/1999/xhtml">   </div>
        </foreignObject>
      </g>
    </svg>`

    const sanitized = sanitizeMermaidSvg(rawSvg)
    const doc = new DOMParser().parseFromString(sanitized, 'image/svg+xml')
    expect(doc.querySelectorAll('foreignObject').length).toBe(0)
    expect(doc.querySelectorAll('text').length).toBe(0)
  })
})
