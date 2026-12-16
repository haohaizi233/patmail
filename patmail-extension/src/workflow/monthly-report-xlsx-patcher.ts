import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
  configure,
} from '@zip.js/zip.js'
import {
  computeInventionGrantRate,
  formatMonthlyMonthLabel,
  isDirectorSummaryFilename,
  normalizeMonthlyCustomerName,
  sanitizeWeComFilename,
  type MonthlyCellDiff,
  type MonthlyCustomerMetrics,
  type MonthlyPatchedFileResult,
  type MonthlyReportPayload,
} from './monthly-report'

configure({ useWebWorkers: false })

const SUBS = ['发明', '实用新型', '外观设计'] as const

function colIndexToLetter(colIndex1Based: number): string {
  let n = colIndex1Based
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function colLetterToIndex(col: string): number {
  let out = 0
  for (let i = 0; i < col.length; i += 1) {
    out = out * 26 + (col.charCodeAt(i) - 64)
  }
  return out
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = []
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let match: RegExpExecArray | null
  while ((match = siRe.exec(xml)) !== null) {
    const inner = match[1]
    const parts: string[] = []
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let tMatch: RegExpExecArray | null
    while ((tMatch = tRe.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1]))
    }
    strings.push(parts.join(''))
  }
  return strings
}

function parseXmlAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([\w:]+)="([^"]*)"/g
  let m: RegExpExecArray | null
  while ((m = attrRe.exec(attrText)) !== null) {
    attrs[m[1]] = m[2]
  }
  return attrs
}

export function resolveWorkbookSheetPaths(workbookXml: string, relsXml: string): Record<string, string> {
  const relMap = new Map<string, string>()
  const relRe = /<Relationship\b([^>]*?)\/?>/g
  let m: RegExpExecArray | null
  while ((m = relRe.exec(relsXml)) !== null) {
    const attrs = parseXmlAttrs(m[1])
    if (attrs.Id && attrs.Target) {
      relMap.set(attrs.Id, attrs.Target)
    }
  }

  const out: Record<string, string> = {}
  const sheetRe = /<sheet\b([^>]*?)\/?>/g
  while ((m = sheetRe.exec(workbookXml)) !== null) {
    const attrs = parseXmlAttrs(m[1])
    const name = attrs.name ? decodeXmlEntities(attrs.name) : ''
    const rid = attrs['r:id']
    if (!name || !rid) continue
    const target = relMap.get(rid)
    if (!target) continue
    out[name] = target.startsWith('/') ? target.slice(1) : target.startsWith('xl/') ? target : `xl/${target}`
  }
  return out
}

export interface SheetCellMatrix {
  maxRow: number
  maxCol: number
  get(row1Based: number, col1Based: number): string
}

export function extractSheetMatrix(sheetXml: string, sharedStrings: readonly string[]): SheetCellMatrix {
  const cells = new Map<string, string>()
  let maxRow = 0
  let maxCol = 0
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
  let m: RegExpExecArray | null
  while ((m = cellRe.exec(sheetXml)) !== null) {
    const attrs = parseXmlAttrs(m[1])
    const ref = attrs.r
    if (!ref) continue
    const refMatch = /^([A-Z]+)(\d+)$/i.exec(ref)
    if (!refMatch) continue
    const colIdx = colLetterToIndex(refMatch[1].toUpperCase())
    const rowIdx = Number(refMatch[2])
    if (rowIdx > maxRow) maxRow = rowIdx
    if (colIdx > maxCol) maxCol = colIdx

    const body = m[2] ?? ''
    if (!body) continue
    const type = attrs.t ?? ''
    if (type === 'inlineStr') {
      const tMatches = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
      cells.set(`${rowIdx}:${colIdx}`, tMatches.map(x => decodeXmlEntities(x[1])).join(''))
      continue
    }
    const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)
    if (!vMatch) continue
    const rawVal = decodeXmlEntities(vMatch[1])
    if (type === 's') {
      const idx = Number(rawVal)
      cells.set(`${rowIdx}:${colIdx}`, Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : rawVal)
    } else {
      cells.set(`${rowIdx}:${colIdx}`, rawVal)
    }
  }

  return {
    maxRow,
    maxCol,
    get(row: number, col: number): string {
      return cells.get(`${row}:${col}`) ?? ''
    },
  }
}

export function patchSheetXmlCells(
  sheetXml: string,
  edits: Record<string, number | string>,
  matrixForOld?: SheetCellMatrix
): { xml: string; applied: Array<{ cellRef: string; oldValue: string; newValue: string }> } {
  let xml = sheetXml
  const applied: Array<{ cellRef: string; oldValue: string; newValue: string }> = []

  const stripStringTypeAttr = (openTag: string): string =>
    openTag.replace(/\s+t="(?:s|str|inlineStr)"/g, '')

  for (const [cellRef, rawNewVal] of Object.entries(edits)) {
    const newValStr = String(rawNewVal)
    let oldVal = ''
    if (matrixForOld) {
      const refM = /^([A-Z]+)(\d+)$/i.exec(cellRef)
      if (refM) {
        oldVal = matrixForOld.get(Number(refM[2]), colLetterToIndex(refM[1].toUpperCase()))
      }
    }

    const escapedRef = cellRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    // 1. Self-closing <c r="K3" .../>
    const pSelf = new RegExp(`(<c\\b[^>]*\\br="${escapedRef}"[^>]*?)\\s*/>`)
    if (pSelf.test(xml)) {
      xml = xml.replace(pSelf, (_match: string, open: string) => `${stripStringTypeAttr(open)}><v>${newValStr}</v></c>`)
      applied.push({ cellRef, oldValue: oldVal, newValue: newValStr })
      continue
    }

    // 2. Normal or formula cell <c r="K3" ...>...</c>
    const pFull = new RegExp(`(<c\\b[^>]*\\br="${escapedRef}"[^>]*>)([\\s\\S]*?)(<\\/c>)`)
    const fullMatch = pFull.exec(xml)
    if (fullMatch) {
      const open = stripStringTypeAttr(fullMatch[1])
      const inner = fullMatch[2]
      const close = fullMatch[3]
      let nextInner = inner
      if (/<v\b[^>]*>[\s\S]*?<\/v>/.test(inner)) {
        nextInner = inner.replace(/(<v\b[^>]*>)[\s\S]*?(<\/v>)/, `$1${newValStr}$2`)
      } else if (/<f\b[^>]*>[\s\S]*?<\/f>/.test(inner)) {
        nextInner = inner.replace(/(<f\b[^>]*>[\s\S]*?<\/f>)/, `$1<v>${newValStr}</v>`)
      } else {
        nextInner = `<v>${newValStr}</v>`
      }
      xml = xml.replace(pFull, `${open}${nextInner}${close}`)
      applied.push({ cellRef, oldValue: oldVal, newValue: newValStr })
      continue
    }

    throw new Error(`无法定位单元格 ${cellRef}`)
  }

  return { xml, applied }
}

function findMonthColumn(matrix: SheetCellMatrix, monthLabel: string): number {
  const normalizedTarget = monthLabel.trim()
  for (let r = 1; r <= Math.min(4, matrix.maxRow); r += 1) {
    for (let c = 1; c <= matrix.maxCol; c += 1) {
      if (matrix.get(r, c).trim() === normalizedTarget) return c
    }
  }
  throw new Error(`未在第 1-4 行找到目标月份列「${normalizedTarget}」`)
}

async function readZipEntries(bytes: Uint8Array): Promise<Array<{ filename: string; data: Uint8Array }>> {
  const reader = new ZipReader(new Uint8ArrayReader(bytes))
  try {
    const entries = await reader.getEntries()
    const out: Array<{ filename: string; data: Uint8Array }> = []
    for (const entry of entries) {
      if (entry.directory) continue
      const data = await entry.getData(new Uint8ArrayWriter())
      out.push({ filename: entry.filename, data })
    }
    return out
  } finally {
    await reader.close()
  }
}

async function writeZipEntries(entries: Array<{ filename: string; data: Uint8Array }>): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter())
  for (const entry of entries) {
    await writer.add(entry.filename, new Uint8ArrayReader(entry.data))
  }
  return writer.close()
}

export async function patchCustomerMonthlyXlsx(
  bytes: Uint8Array,
  filename: string,
  targetMonthYm: string,
  metrics: MonthlyCustomerMetrics
): Promise<MonthlyPatchedFileResult> {
  const customerName = normalizeMonthlyCustomerName(filename)
  const monthLabel = formatMonthlyMonthLabel(targetMonthYm)
  const entries = await readZipEntries(bytes)
  const entryMap = new Map(entries.map(e => [e.filename, e]))
  const preservedMedia = entries.some(e => e.filename.includes('media/') || e.filename.includes('drawing'))

  const wbXmlBytes = entryMap.get('xl/workbook.xml')?.data
  const relsBytes = entryMap.get('xl/_rels/workbook.xml.rels')?.data
  if (!wbXmlBytes || !relsBytes) {
    throw new Error(`${filename} 不是有效的 .xlsx 文件（缺少 workbook.xml）`)
  }
  const dec = new TextDecoder('utf-8')
  const enc = new TextEncoder()
  const sheetPaths = resolveWorkbookSheetPaths(dec.decode(wbXmlBytes), dec.decode(relsBytes))
  const ssBytes = entryMap.get('xl/sharedStrings.xml')?.data
  const sharedStrings = ssBytes ? parseSharedStrings(dec.decode(ssBytes)) : []

  const diffs: MonthlyCellDiff[] = []
  const xmlEditsByFile = new Map<string, { edits: Record<string, number | string>; labels: Record<string, string>; sheet: string; matrix: SheetCellMatrix }>()

  const queueEdit = (sheetName: string, matrix: SheetCellMatrix, cellRef: string, val: number, label: string) => {
    const path = sheetPaths[sheetName]
    if (!path) return
    let bucket = xmlEditsByFile.get(path)
    if (!bucket) {
      bucket = { edits: {}, labels: {}, sheet: sheetName, matrix }
      xmlEditsByFile.set(path, bucket)
    }
    bucket.edits[cellRef] = val
    bucket.labels[cellRef] = label
  }

  // 1. 专利申请情况
  if (sheetPaths['专利申请情况'] && entryMap.has(sheetPaths['专利申请情况'])) {
    const sheetXml = dec.decode(entryMap.get(sheetPaths['专利申请情况'])!.data)
    const matrix = extractSheetMatrix(sheetXml, sharedStrings)
    const col = findMonthColumn(matrix, monthLabel)
    const colL = colIndexToLetter(col)
    const LAB_KEY: Record<string, keyof Pick<MonthlyCustomerMetrics, '申请' | 'OA' | '授权' | '驳回' | '复审' | 'PCT' | '海外'>> = {
      国内专利申请量: '申请',
      国内OA答复量: 'OA',
      国内专利授权量: '授权',
      国内专利驳回量: '驳回',
      国内专利复审申请量: '复审',
      PCT申请量: 'PCT',
      海外专利申请量: '海外',
    }
    let curLab = ''
    const seen = new Set<string>()
    for (let r = 1; r <= matrix.maxRow; r += 1) {
      const a = matrix.get(r, 1).trim()
      if (a) {
        if (seen.has(a) && a in LAB_KEY) break
        if (a in LAB_KEY) seen.add(a)
        curLab = a
      }
      const b = matrix.get(r, 2).trim()
      if (!(curLab in LAB_KEY) || !(SUBS as readonly string[]).includes(b)) continue
      const key = LAB_KEY[curLab]
      const subIdx = SUBS.indexOf(b as (typeof SUBS)[number])
      const v = key === 'PCT' ? metrics.PCT[0] : metrics[key][subIdx]
      queueEdit('专利申请情况', matrix, `${colL}${r}`, v ?? 0, `${key}/${b}`)
    }
  }

  // 2. 委案情况
  if (sheetPaths['委案情况'] && entryMap.has(sheetPaths['委案情况'])) {
    const sheetXml = dec.decode(entryMap.get(sheetPaths['委案情况'])!.data)
    const matrix = extractSheetMatrix(sheetXml, sharedStrings)
    const col = findMonthColumn(matrix, monthLabel)
    const colL = colIndexToLetter(col)
    const first = new Set<string>()
    for (let r = 1; r <= matrix.maxRow; r += 1) {
      const a = matrix.get(r, 1).trim()
      const b = matrix.get(r, 2).trim()
      const c = matrix.get(r, 3).trim()
      const rowTxt = `${a}${b}${c}`
      if (rowTxt.includes('新申请委案')) {
        const sub = c || b
        if ((SUBS as readonly string[]).includes(sub) && !first.has(sub)) {
          const idx = SUBS.indexOf(sub as (typeof SUBS)[number])
          queueEdit('委案情况', matrix, `${colL}${r}`, metrics.委CN[idx] ?? 0, `委案CN/${sub}`)
          first.add(sub)
        }
      } else if (b === 'PCT' || c === 'PCT') {
        if (!first.has('PCT')) {
          queueEdit('委案情况', matrix, `${colL}${r}`, metrics.委WO全 ?? 0, '委案WO/PCT')
          first.add('PCT')
        }
      } else if (b === '涉外' || c === '涉外') {
        if (!first.has('涉外')) {
          queueEdit('委案情况', matrix, `${colL}${r}`, metrics.委涉外全 ?? 0, '委案涉外')
          first.add('涉外')
        }
      }
    }
  }

  // 3. 期限管理情况
  if (sheetPaths['期限管理情况'] && entryMap.has(sheetPaths['期限管理情况'])) {
    const sheetXml = dec.decode(entryMap.get(sheetPaths['期限管理情况'])!.data)
    const matrix = extractSheetMatrix(sheetXml, sharedStrings)
    const col = findMonthColumn(matrix, monthLabel)
    const colL = colIndexToLetter(col)
    let curLab = ''
    const seen = new Set<string>()
    for (let r = 1; r <= matrix.maxRow; r += 1) {
      const a = matrix.get(r, 1).trim()
      if (a) curLab = a
      const b = matrix.get(r, 2).trim()
      const tag = `${curLab}/${b}`
      if (seen.has(tag)) continue
      if (curLab === '撰写初稿平均时间' && (SUBS as readonly string[]).includes(b)) {
        const v = metrics.撰写初稿[b as (typeof SUBS)[number]]
        if (v !== undefined) {
          queueEdit('期限管理情况', matrix, `${colL}${r}`, v, `撰写/${b}`)
          seen.add(tag)
        }
      } else if (curLab === '答复初稿平均时间' && (b === '一审答复' || b === 'N审答复')) {
        const v = metrics.答复初稿OA.发明 ?? metrics.答复初稿OA.实用新型 ?? metrics.答复初稿OA.外观设计
        if (v !== undefined) {
          queueEdit('期限管理情况', matrix, `${colL}${r}`, v, `答复/${b}`)
          seen.add(tag)
        }
      } else if (curLab === '答复初稿平均时间' && b === '驳回复审') {
        const v = metrics.答复初稿复审.发明 ?? metrics.答复初稿复审.实用新型 ?? metrics.答复初稿复审.外观设计
        if (v !== undefined) {
          queueEdit('期限管理情况', matrix, `${colL}${r}`, v, '答复/驳回复审')
          seen.add(tag)
        }
      }
    }
  }

  const nextEntries = entries.map(entry => {
    const job = xmlEditsByFile.get(entry.filename)
    if (!job) return entry
    const patched = patchSheetXmlCells(dec.decode(entry.data), job.edits, job.matrix)
    for (const item of patched.applied) {
      diffs.push({
        sheet: job.sheet,
        cellRef: item.cellRef,
        label: job.labels[item.cellRef] ?? item.cellRef,
        oldValue: item.oldValue,
        newValue: item.newValue,
      })
    }
    return { filename: entry.filename, data: enc.encode(patched.xml) }
  })

  const outBytes = await writeZipEntries(nextEntries)
  return {
    filename,
    outputFilename: sanitizeWeComFilename(filename),
    kind: 'customer',
    customerOrDirector: customerName,
    matched: true,
    preservedMedia,
    diffs,
    bytes: outBytes,
  }
}

function formatSummaryOutputFilename(filename: string, targetMonthYm?: string): string {
  const sanitized = sanitizeWeComFilename(filename)
  if (!targetMonthYm || !/^\d{4}-\d{2}$/.test(targetMonthYm)) return sanitized
  const monthNum = Number(targetMonthYm.slice(5, 7))
  if (!Number.isFinite(monthNum) || monthNum < 1 || monthNum > 12) return sanitized
  return sanitized.replace(/\d+月份/, `${monthNum}月份`)
}

export async function patchDirectorSummaryXlsx(
  bytes: Uint8Array,
  filename: string,
  director: string,
  customers: Record<string, MonthlyCustomerMetrics>,
  targetMonthYm?: string
): Promise<MonthlyPatchedFileResult> {
  const entries = await readZipEntries(bytes)
  const entryMap = new Map(entries.map(e => [e.filename, e]))
  const preservedMedia = entries.some(e => e.filename.includes('media/') || e.filename.includes('drawing'))

  const wbXmlBytes = entryMap.get('xl/workbook.xml')?.data
  const relsBytes = entryMap.get('xl/_rels/workbook.xml.rels')?.data
  if (!wbXmlBytes || !relsBytes) {
    throw new Error(`${filename} 不是有效的 .xlsx 文件（缺少 workbook.xml）`)
  }
  const dec = new TextDecoder('utf-8')
  const enc = new TextEncoder()
  const sheetPaths = resolveWorkbookSheetPaths(dec.decode(wbXmlBytes), dec.decode(relsBytes))
  const summaryPath = sheetPaths['数据汇总']
  if (!summaryPath || !entryMap.has(summaryPath)) {
    throw new Error(`${filename} 未找到「数据汇总」工作表`)
  }

  const ssBytes = entryMap.get('xl/sharedStrings.xml')?.data
  const sharedStrings = ssBytes ? parseSharedStrings(dec.decode(ssBytes)) : []
  const sheetXml = dec.decode(entryMap.get(summaryPath)!.data)
  const matrix = extractSheetMatrix(sheetXml, sharedStrings)

  const edits: Record<string, number> = {}
  const labels: Record<string, string> = {}

  for (let r = 5; r <= matrix.maxRow; r += 1) {
    const rawCustomer = matrix.get(r, 1).trim()
    if (!rawCustomer || rawCustomer === '合计' || rawCustomer === '总计') continue
    const canonical = normalizeMonthlyCustomerName(rawCustomer)
    const m = customers[canonical] ?? customers[rawCustomer]
    if (!m) continue
    const rateVal = computeInventionGrantRate(m)
    const roundedRate = rateVal === null ? 0 : Math.round(rateVal * 10000) / 10000
    const pairs: Array<[string, number, string]> = [
      [`B${r}`, m.申请[0] ?? 0, `${canonical}/申请_发明`],
      [`C${r}`, m.申请[1] ?? 0, `${canonical}/申请_实用`],
      [`D${r}`, m.申请[2] ?? 0, `${canonical}/申请_外观`],
      [`E${r}`, m.OA[0] ?? 0, `${canonical}/OA_发明`],
      [`F${r}`, m.OA[1] ?? 0, `${canonical}/OA_实用`],
      [`G${r}`, m.OA[2] ?? 0, `${canonical}/OA_外观`],
      [`H${r}`, m.授权[0] ?? 0, `${canonical}/授权_发明`],
      [`I${r}`, m.授权[1] ?? 0, `${canonical}/授权_实用`],
      [`J${r}`, m.授权[2] ?? 0, `${canonical}/授权_外观`],
      [`K${r}`, m.驳回[0] ?? 0, `${canonical}/驳回_发明`],
      [`L${r}`, m.驳回[1] ?? 0, `${canonical}/驳回_实用`],
      [`M${r}`, m.驳回[2] ?? 0, `${canonical}/驳回_外观`],
      [`N${r}`, roundedRate, `${canonical}/发明授权率`],
      [`O${r}`, m.复审[0] ?? 0, `${canonical}/复审_发明`],
      [`P${r}`, m.PCT[0] ?? 0, `${canonical}/PCT_发明`],
    ]
    for (const [ref, val, label] of pairs) {
      edits[ref] = val
      labels[ref] = label
    }
  }

  const patched = patchSheetXmlCells(sheetXml, edits, matrix)
  const diffs: MonthlyCellDiff[] = patched.applied.map(item => ({
    sheet: '数据汇总',
    cellRef: item.cellRef,
    label: labels[item.cellRef] ?? item.cellRef,
    oldValue: item.oldValue,
    newValue: item.newValue,
  }))

  const nextEntries = entries.map(entry =>
    entry.filename === summaryPath ? { filename: entry.filename, data: enc.encode(patched.xml) } : entry
  )
  const outBytes = await writeZipEntries(nextEntries)

  return {
    filename,
    outputFilename: formatSummaryOutputFilename(filename, targetMonthYm),
    kind: 'director-summary',
    customerOrDirector: director,
    matched: true,
    preservedMedia,
    diffs,
    bytes: outBytes,
  }
}

export async function batchPatchMonthlyTemplates(
  inputFiles: Array<{ name: string; bytes: Uint8Array }>,
  payload: MonthlyReportPayload
): Promise<{ results: MonthlyPatchedFileResult[]; zipBytes: Uint8Array }> {
  const expanded: Array<{ name: string; bytes: Uint8Array }> = []
  for (const f of inputFiles) {
    if (/\.zip$/i.test(f.name)) {
      const reader = new ZipReader(new Uint8ArrayReader(f.bytes))
      try {
        const entries = await reader.getEntries()
        for (const entry of entries) {
          if (entry.directory) continue
          if (entry.filename.includes('__MACOSX') || /\.bak/i.test(entry.filename)) continue
          if (!/\.xlsx$/i.test(entry.filename)) continue
          const data = await entry.getData(new Uint8ArrayWriter())
          const cleanRel = entry.filename.replace(/\\/g, '/').replace(/^\/+/, '')
          expanded.push({ name: cleanRel, bytes: data })
        }
      } finally {
        await reader.close()
      }
    } else if (/\.xlsx$/i.test(f.name) && !/\.bak/i.test(f.name)) {
      expanded.push({ name: f.name.replace(/\\/g, '/').replace(/^\/+/, ''), bytes: f.bytes })
    }
  }

  const results: MonthlyPatchedFileResult[] = []
  const zipWriter = new ZipWriter(new Uint8ArrayWriter())
  const seenNames = new Set<string>()

  for (const file of expanded) {
    const slashIdx = file.name.lastIndexOf('/')
    const dirPrefix = slashIdx >= 0 ? file.name.slice(0, slashIdx + 1) : ''
    const baseName = slashIdx >= 0 ? file.name.slice(slashIdx + 1) : file.name
    try {
      const director = isDirectorSummaryFilename(baseName)
      let res: MonthlyPatchedFileResult
      if (director) {
        res = await patchDirectorSummaryXlsx(file.bytes, baseName, director, payload.customers, payload.month)
      } else {
        const cname = normalizeMonthlyCustomerName(baseName)
        const metrics = payload.customers[cname]
        if (!metrics) {
          res = {
            filename: file.name,
            outputFilename: `${dirPrefix}${sanitizeWeComFilename(baseName)}`,
            kind: 'skipped',
            customerOrDirector: cname,
            matched: false,
            preservedMedia: false,
            diffs: [],
            error: `未在取数结果中找到客户「${cname}」`,
          }
          results.push(res)
          continue
        }
        res = await patchCustomerMonthlyXlsx(file.bytes, baseName, payload.month, metrics)
      }
      res.filename = file.name
      res.outputFilename = `${dirPrefix}${res.outputFilename}`
      results.push(res)
      if (res.bytes) {
        let outName = res.outputFilename
        let seq = 2
        while (seenNames.has(outName)) {
          outName = res.outputFilename.replace(/\.xlsx$/i, `_${seq}.xlsx`)
          seq += 1
        }
        seenNames.add(outName)
        await zipWriter.add(outName, new Uint8ArrayReader(res.bytes))
      }
    } catch (err) {
      results.push({
        filename: file.name,
        outputFilename: sanitizeWeComFilename(file.name),
        kind: 'skipped',
        customerOrDirector: normalizeMonthlyCustomerName(file.name),
        matched: false,
        preservedMedia: false,
        diffs: [],
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Also include a manifest JSON for auditability
  const manifest = JSON.stringify(
    {
      month: payload.month,
      generatedAt: new Date().toISOString(),
      files: results.map(r => ({
        filename: r.filename,
        outputFilename: r.outputFilename,
        kind: r.kind,
        matched: r.matched,
        preservedMedia: r.preservedMedia,
        changedCells: r.diffs.length,
        ...(r.error ? { error: r.error } : {}),
      })),
    },
    null,
    2
  )
  await zipWriter.add('monthly-report-manifest.json', new TextReader(manifest))
  const zipBytes = await zipWriter.close()
  return { results, zipBytes }
}
