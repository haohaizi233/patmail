import { readXlsxSheets, type XlsxSheet } from './xlsx-table'

export const TABULAR_FILE_ACCEPT = '.xlsx,.csv,.tsv,.xls'

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const

export function isLegacyBinaryXls(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < OLE2_MAGIC.length) return false
  const bytes = new Uint8Array(buffer, 0, OLE2_MAGIC.length)
  return OLE2_MAGIC.every((magic, idx) => bytes[idx] === magic)
}

export function decodeTabularText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('gb18030').decode(bytes)
  }
}

export function parseDelimitedText(
  rawText: string,
  delimiter: ',' | '\t',
  maxRows?: number
): { rows: string[][]; truncated?: boolean } {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let truncated = false

  const pushRow = (): boolean => {
    row.push(field)
    field = ''
    if (row.some(cell => cell.trim() !== '')) {
      if (maxRows !== undefined && rows.length >= maxRows) {
        truncated = true
        row = []
        return false
      }
      rows.push(row)
    }
    row = []
    return true
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1
      if (!pushRow()) break
    } else if (ch === '\n') {
      if (!pushRow()) break
    } else {
      field += ch
    }
  }

  if (!truncated && (field.length > 0 || row.length > 0)) {
    pushRow()
  }

  return { rows, ...(truncated ? { truncated: true } : {}) }
}

export async function readTabularFileSheets(
  file: { name: string; arrayBuffer(): Promise<ArrayBuffer> },
  options?: { maxRows?: number }
): Promise<XlsxSheet[]> {
  const buffer = await file.arrayBuffer()
  const lower = file.name.toLowerCase()

  if (isLegacyBinaryXls(buffer)) {
    throw new Error('检测到旧版二进制 .xls 文件，请先在 Excel/WPS 中另存为 .xlsx 或 .csv 后再导入。')
  }

  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
    const delimiter: ',' | '\t' = lower.endsWith('.tsv') ? '\t' : ','
    const parsed = parseDelimitedText(decodeTabularText(buffer), delimiter, options?.maxRows)
    return [
      {
        name: file.name,
        rows: parsed.rows,
        ...(parsed.truncated ? { truncated: true } : {}),
      },
    ]
  }

  return readXlsxSheets(buffer, undefined, options)
}
