import { isLawVolume } from '../shared/law-remarks'

export function parseLawRemarkVolumes(input: string): string[] {
  const seen = new Set<string>()
  return input.split(/[\s,，;；、]+/u).filter(volume => {
    const key = volume.toUpperCase()
    if (!isLawVolume(volume) || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function lawRemarkVolumesFromSheet(rows: readonly (readonly string[])[]): string[] {
  for (const [index, row] of rows.slice(0, 2).entries()) {
    const headings = row.map(cell => cell.trim())
    const ownColumn = headings.indexOf('我方文号')
    const column = ownColumn >= 0 ? ownColumn : headings.indexOf('文号')
    if (column >= 0) return parseLawRemarkVolumes(rows.slice(index + 1).map(record => record[column] ?? '').join('\n'))
  }
  return []
}

export const normalizeLawRemark = (text: string): string => text.replace(/\r\n?/g, '\n')

export function appendMissingLaws(original: string, laws: readonly string[]): string {
  const current = normalizeLawRemark(original)
  const existing = new Set(current.split('\n').map(line => line.trim()))
  const missing: string[] = []
  for (const law of laws) {
    for (const line of normalizeLawRemark(law).split('\n')) {
      const clause = line.trim()
      if (!clause || clause === '引用法条' || existing.has(clause)) continue
      missing.push(clause)
      existing.add(clause)
    }
  }
  if (!missing.length) return current
  return (current.trim() ? current.trimEnd() + '\n' : '') + missing.join('\n')
}
