/**
 * Deterministic minimal PDF 1.4 binary generator for E2E tests (Phase 10.3-R5 R904).
 * Produces valid PDF bytes readable by real `pdfjs-dist` without any real customer or patent data.
 */
function pdfEscapeText(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

/**
 * @param {string[]} lines
 * @returns {Uint8Array}
 */
export function buildSyntheticPdfBytes(lines) {
  const safeLines = lines.map(l => pdfEscapeText(l))
  const textOps = ['BT', '/F1 12 Tf', '50 760 Td', '16 TL']
  for (let i = 0; i < safeLines.length; i += 1) {
    if (i === 0) {
      textOps.push(`(${safeLines[i]}) Tj`)
    } else {
      textOps.push('T*')
      textOps.push(`(${safeLines[i]}) Tj`)
    }
  }
  textOps.push('ET')
  const streamBody = textOps.join('\n')
  const streamLen = Buffer.byteLength(streamBody, 'latin1')

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ]

  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n`
  pdf += '0000000000 65535 f \n'
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return new Uint8Array(Buffer.from(pdf, 'latin1'))
}
