/**
 * Pure RFC 4180 CSV serializer with spreadsheet formula-injection guard and UTF-8 BOM.
 */

export interface CsvColumn<T> {
  label: string
  value: (row: T) => unknown
}

function escapeCsvCell(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  let str = typeof raw === 'object' ? JSON.stringify(raw) : String(raw)
  // Guard against spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

export function buildCsvContent<T>(rows: readonly T[], columns: readonly CsvColumn<T>[]): string {
  const header = columns.map(c => escapeCsvCell(c.label)).join(',')
  const body = rows.map(row => columns.map(c => escapeCsvCell(c.value(row))).join(','))
  return `\uFEFF${[header, ...body].join('\r\n')}`
}

export function exportRowsToCsv<T>(filename: string, rows: readonly T[], columns: readonly CsvColumn<T>[]): void {
  const content = buildCsvContent(rows, columns)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename.endsWith('.csv') ? filename : `${filename}.csv`
  a.click()
  URL.revokeObjectURL(url)
}
