import { describe, expect, it } from 'vitest'
import { TextReader, TextWriter, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter, configure } from '@zip.js/zip.js'
import {
  MONTHLY_CUSTOMER_CATALOG,
  applyMonthlyPinnedOverrides,
  computeInventionGrantRate,
  emptyMonthlyCustomerMetrics,
  isDirectorSummaryFilename,
  normalizeMonthlyCustomerName,
  sanitizeWeComFilename,
  type MonthlyReportPayload,
} from '../../../src/workflow/monthly-report'
import {
  aggregateMonthlyEasyDatasets,
  buildDatasetsFromTaskMap,
  resolveMonthlyCustomerGroup,
  restoreMonthlyWalCheckpoint,
  runMonthlyEasyPipeline,
  serializeMonthlyWalCheckpoint,
} from '../../../src/workflow/monthly-report-easy-fetcher'
import { MessageType, type ContentRequest, type ContentResponse, type MessageBridge } from '../../../src/shared/message'
import {
  batchPatchMonthlyTemplates,
  extractSheetMatrix,
  patchCustomerMonthlyXlsx,
  patchDirectorSummaryXlsx,
} from '../../../src/workflow/monthly-report-xlsx-patcher'

configure({ useWebWorkers: false })

async function buildMockCustomerXlsx(): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter())
  await writer.add(
    '[Content_Types].xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>`
    )
  )
  await writer.add(
    'xl/workbook.xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="专利申请情况" sheetId="1" r:id="rId1"/><sheet name="委案情况" sheetId="2" r:id="rId2"/><sheet name="期限管理情况" sheetId="3" r:id="rId3"/></sheets></workbook>`
    )
  )
  await writer.add(
    'xl/_rels/workbook.xml.rels',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/></Relationships>`
    )
  )
  await writer.add(
    'xl/sharedStrings.xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>11月</t></si><si><t>国内专利申请量</t></si><si><t>发明</t></si><si><t>实用新型</t></si><si><t>外观设计</t></si><si><t>国内专利授权量</t></si><si><t>新申请委案</t></si><si><t>撰写初稿平均时间</t></si><si><t>答复初稿平均时间</t></si><si><t>一审答复</t></si></sst>`
    )
  )
  await writer.add(
    'xl/worksheets/sheet1.xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2"><c r="L2" t="s"><v>0</v></c></row><row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" t="s"><v>2</v></c><c r="L3" s="9"><v>0</v></c></row><row r="4"><c r="B4" t="s"><v>3</v></c><c r="L4" s="9"/></row><row r="5"><c r="B5" t="s"><v>4</v></c><c r="L5" s="9"><v>2</v></c></row><row r="11"><c r="A11" t="s"><v>5</v></c><c r="B11" t="s"><v>2</v></c><c r="L11" s="9"><v>1</v></c></row><row r="20"><c r="A20" t="s"><v>1</v></c><c r="B20" t="s"><v>2</v></c><c r="L20" s="9"><v>99</v></c></row></sheetData></worksheet>`
    )
  )
  await writer.add(
    'xl/worksheets/sheet2.xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2"><c r="L2" t="s"><v>0</v></c></row><row r="3"><c r="A3" t="s"><v>6</v></c><c r="C3" t="s"><v>2</v></c><c r="L3"><v>0</v></c></row></sheetData></worksheet>`
    )
  )
  await writer.add(
    'xl/worksheets/sheet3.xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2"><c r="L2" t="s"><v>0</v></c></row><row r="3"><c r="A3" t="s"><v>7</v></c><c r="B3" t="s"><v>2</v></c><c r="L3"><v>0</v></c></row><row r="8"><c r="A8" t="s"><v>8</v></c><c r="B8" t="s"><v>9</v></c><c r="L8"/></row></sheetData></worksheet>`
    )
  )
  // Embedded PNG image that MUST survive patching untouched
  await writer.add('xl/media/image1.png', new Uint8ArrayReader(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])))
  return writer.close()
}

async function buildMockDirectorSummaryXlsx(): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter())
  await writer.add(
    'xl/workbook.xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据汇总" sheetId="1" r:id="rId1"/></sheets></workbook>`
    )
  )
  await writer.add(
    'xl/_rels/workbook.xml.rels',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
    )
  )
  await writer.add(
    'xl/sharedStrings.xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>&#32654;&#30340;&#38598;&#22242;</t></si></sst>`
    )
  )
  await writer.add(
    'xl/worksheets/sheet1.xml',
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="5"><c r="A5" t="s"><v>0</v></c><c r="B5"><v>0</v></c><c r="C5"><v>0</v></c><c r="D5"><v>0</v></c><c r="E5"><v>0</v></c><c r="F5"><v>0</v></c><c r="G5"><v>0</v></c><c r="H5"><v>0</v></c><c r="I5"><v>0</v></c><c r="J5"><v>0</v></c><c r="K5"><v>0</v></c><c r="L5"><v>0</v></c><c r="M5"><v>0</v></c><c r="N5"><f>H5/(H5+K5)</f><v>0</v></c><c r="O5"><v>0</v></c><c r="P5"><v>0</v></c></row></sheetData></worksheet>`
    )
  )
  return writer.close()
}

describe('monthly-report domain & lossless XML patcher', () => {
  it('normalizes customer names, director summaries, WeCom filenames, and grant rates', () => {
    expect(MONTHLY_CUSTOMER_CATALOG.length).toBeGreaterThanOrEqual(50)
    expect(normalizeMonthlyCustomerName('大客户2026年1-12月报表-美的集团 .xlsx')).toBe('美的集团')
    expect(normalizeMonthlyCustomerName('大客户2026年1-12月报表-中国移动(1).xlsx')).toBe('中国移动')
    expect(normalizeMonthlyCustomerName('大客户2026年1-12月报表-中建科工-含PCT涉外.xlsx')).toBe('中建科工')
    expect(isDirectorSummaryFilename('刘冰9月份大客户报表.xlsx')).toBe('刘冰')
    expect(isDirectorSummaryFilename('大客户2026年1-12月报表-吉利.xlsx')).toBeNull()
    expect(sanitizeWeComFilename('大客户2026年1-12月报表-美的集团 .xlsx')).toBe('大客户2026年1-12月报表-美的集团.xlsx')

    const m = emptyMonthlyCustomerMetrics()
    m.授权 = [64, 84, 41]
    m.驳回 = [16, 1, 0]
    expect(computeInventionGrantRate(m)).toBe(0.8)

    const payload: MonthlyReportPayload = {
      version: 1,
      month: '2026-11',
      generatedAt: '2026-12-01T00:00:00Z',
      source: 'test',
      customers: { 美的集团: m },
    }
    const overridden = applyMonthlyPinnedOverrides(payload, { 美的集团: { 驳回: [21, 1, 3] } })
    expect(overridden.customers.美的集团.驳回).toEqual([21, 1, 3])
    expect(overridden.customers.美的集团.授权).toEqual([64, 84, 41])
  })

  it('patches customer xlsx target month cells while preserving embedded media and 2025 comparison block', async () => {
    const template = await buildMockCustomerXlsx()
    const m = emptyMonthlyCustomerMetrics()
    m.申请 = [54, 55, 11]
    m.授权 = [64, 84, 41]
    m.委CN = [18, 9, 2]
    m.撰写初稿 = { 发明: 12.5 }
    m.答复初稿OA = { 发明: 7.25 }

    const res = await patchCustomerMonthlyXlsx(template, '大客户2026年1-12月报表-美的集团 .xlsx', '2026-11', m)
    expect(res.matched).toBe(true)
    expect(res.preservedMedia).toBe(true)
    expect(res.outputFilename).toBe('大客户2026年1-12月报表-美的集团.xlsx')
    expect(res.bytes).toBeDefined()

    const reader = new ZipReader(new Uint8ArrayReader(res.bytes!))
    try {
      const entries = await reader.getEntries()
      const media = entries.find(e => e.filename === 'xl/media/image1.png')
      expect(media).toBeDefined()
      const sheet1Entry = entries.find(e => e.filename === 'xl/worksheets/sheet1.xml')
      if (!sheet1Entry || sheet1Entry.directory) throw new Error('missing sheet1.xml')
      const sheet1Xml = await sheet1Entry.getData(new TextWriter())
      const matrix1 = extractSheetMatrix(sheet1Xml, [])
      expect(matrix1.get(3, 12)).toBe('54')
      expect(matrix1.get(4, 12)).toBe('55')
      expect(matrix1.get(5, 12)).toBe('11')
      expect(matrix1.get(11, 12)).toBe('64')
      // Second block (2025 comparison at row 20) MUST NOT be overwritten
      expect(matrix1.get(20, 12)).toBe('99')

      const sheet3Entry = entries.find(e => e.filename === 'xl/worksheets/sheet3.xml')
      if (!sheet3Entry || sheet3Entry.directory) throw new Error('missing sheet3.xml')
      const sheet3Xml = await sheet3Entry.getData(new TextWriter())
      const matrix3 = extractSheetMatrix(sheet3Xml, [])
      expect(matrix3.get(3, 12)).toBe('12.5')
      expect(matrix3.get(8, 12)).toBe('7.25')
    } finally {
      await reader.close()
    }
  })

  it('patches director summary B..P cells (K/L/M=rejection, N=grant rate) with numeric XML entities and updates month filename', async () => {
    const sumTemplate = await buildMockDirectorSummaryXlsx()
    const custTemplate = await buildMockCustomerXlsx()
    const m = emptyMonthlyCustomerMetrics()
    m.申请 = [54, 55, 11]
    m.OA = [141, 3, 6]
    m.授权 = [64, 84, 41]
    m.驳回 = [21, 1, 3]
    m.复审 = [12, 0, 0]
    m.PCT = [19, 0, 0]

    const sumRes = await patchDirectorSummaryXlsx(sumTemplate, '刘冰9月份大客户报表.xlsx', '刘冰', { 美的集团: m }, '2026-11')
    expect(sumRes.diffs).toHaveLength(15)
    expect(sumRes.outputFilename).toBe('刘冰11月份大客户报表.xlsx')

    const reader = new ZipReader(new Uint8ArrayReader(sumRes.bytes!))
    try {
      const entries = await reader.getEntries()
      const sheetEntry = entries.find(e => e.filename === 'xl/worksheets/sheet1.xml')
      if (!sheetEntry || sheetEntry.directory) throw new Error('missing sheet1.xml')
      const sheetXml = await sheetEntry.getData(new TextWriter())
      expect(sheetXml).toContain('<f>H5/(H5+K5)</f>')
      const matrix = extractSheetMatrix(sheetXml, [])
      expect(matrix.get(5, 2)).toBe('54')
      expect(matrix.get(5, 8)).toBe('64')
      expect(matrix.get(5, 11)).toBe('21')
      expect(matrix.get(5, 14)).toBe('0.7529')
      expect(matrix.get(5, 16)).toBe('19')
    } finally {
      await reader.close()
    }

    const batch = await batchPatchMonthlyTemplates(
      [
        { name: '刘冰/刘冰9月份大客户报表.xlsx', bytes: sumTemplate },
        { name: '刘冰/大客户2026年1-12月报表-美的集团 .xlsx', bytes: custTemplate },
      ],
      { version: 1, month: '2026-11', generatedAt: '2026-12-01T00:00:00Z', source: 'test', customers: { 美的集团: m } }
    )
    expect(batch.results).toHaveLength(2)
    expect(batch.results.every(r => r.matched)).toBe(true)
    expect(batch.results[0].outputFilename).toBe('刘冰/刘冰11月份大客户报表.xlsx')
    expect(batch.zipBytes.length).toBeGreaterThan(200)
  })

  it('resolves EASY customer entities and aggregates all 11 metrics with deduplication and overrides', () => {
    expect(resolveMonthlyCustomerGroup('美的厨房和热水事业部')).toBe('美的集团')
    expect(resolveMonthlyCustomerGroup('中建-深圳')).toBe('中建科工')
    expect(resolveMonthlyCustomerGroup('浙江吉利控股集团')).toBe('吉利')
    expect(resolveMonthlyCustomerGroup('TCL实业制造')).toBe('TCL')
    expect(resolveMonthlyCustomerGroup('360-奇虎')).toBe('360')
    expect(resolveMonthlyCustomerGroup('深圳市特种设备安全检验研究院')).toBe('特检院')
    expect(resolveMonthlyCustomerGroup('未知散户公司')).toBeNull()

    const payload = aggregateMonthlyEasyDatasets('2026-10', {
      apDone: [
        { caseId: 'c1', caseVolume: 'P1', customerName: '浙江吉利控股集团', applyType: '发明', caseStatus: '新申请', countryName: '中国' },
        { caseId: 'c1', caseVolume: 'P1', customerName: '浙江吉利控股集团', applyType: '发明', caseStatus: '新申请', countryName: '中国' },
        { caseId: 'c2', caseVolume: 'P2', customerName: '浙江吉利控股集团', applyType: '实用新型', caseStatus: '撤案', countryName: '中国' },
        { caseId: 'c3', caseVolume: 'P3', customerName: '浙江吉利控股集团', applyType: '外观设计', caseStatus: '新申请', countryName: '中国' },
        { caseId: 'c4', caseVolume: 'P4', customerName: '阿维塔科技', applyType: '发明', caseStatus: '新申请', countryName: '中国' },
      ],
      oaDone: [
        { caseId: 'm1', caseVolume: 'M1', customerName: '美的厨房和热水事业部', applyType: '发明', caseStatus: '审查中', countryName: '中国' },
      ],
      noticeReg: [
        { caseId: 'm-reg', caseVolume: 'MR', customerName: '美的集团', applyTypeLabel: '发明' },
        { caseId: 'g-reg', caseVolume: 'GR', customerName: '浙江吉利控股集团', applyTypeLabel: '外观设计' },
      ],
      mideaCertDone: [
        { caseId: 'm-cert', caseVolume: 'MC', customerName: '美的家用空调', applyType: '实用新型', caseStatus: '授权', countryName: '中国' },
      ],
      noticeRej: [
        { caseId: 'm-rej', caseVolume: 'MJ', customerName: '美的电商', applyTypeLabel: '发明' },
      ],
      noticeRev: [
        { caseId: 'm-rev', caseVolume: 'MV', customerName: '美的集团', applyTypeLabel: '' },
      ],
      pctCases: [
        { caseId: 'm-pct', caseVolume: 'MP', customerName: '美的集团', applyType: '发明', caseStatus: '国际阶段', countryName: 'WO' },
      ],
      overseasCases: [
        { caseId: 'm-ov', caseVolume: 'MO', customerName: '美的集团', applyType: '发明', caseStatus: '进入国家阶段', countryName: '美国' },
      ],
      entrustAp: [
        { caseId: 'e1', caseVolume: 'E1', customerName: '浙江吉利控股集团', applyType: '发明', caseStatus: '新申请', countryName: '中国' },
        { caseId: 'e2', caseVolume: 'E2', customerName: '浙江吉利控股集团', applyType: '发明', caseStatus: '新申请', countryName: 'WO' },
        { caseId: 'e3', caseVolume: 'E3', customerName: '浙江吉利控股集团', applyType: '发明', caseStatus: '新申请', countryName: '美国' },
      ],
      draftAp: [
        { caseId: 'd1', caseVolume: 'D1', customerName: '浙江吉利控股集团', applyType: '发明', caseStatus: '新申请', countryName: '中国', procCreateTime: '2026-10-01', backDate: '2026-10-06' },
        { caseId: 'd2', caseVolume: 'D2', customerName: '浙江吉利控股集团', applyType: '发明', caseStatus: '新申请', countryName: '中国', procCreateTime: '2026-10-01', backDate: '2026-10-11' },
      ],
      replyOa: [
        { caseId: 'o1', caseVolume: 'O1', customerName: '美的集团', applyType: '发明', caseStatus: '审查中', countryName: '中国', docDate: '2026-10-02', backDate: '2026-10-05' },
      ],
      replyRev: [],
      sungrow: {
        apDone: [{ caseId: 's1', caseVolume: 'S1', customerName: '阳光电源股份有限公司', applyType: '发明', caseStatus: '新申请', countryName: '中国' }],
        oaDone: [],
        noticeReg: [{ caseId: 's2', caseVolume: 'S2', customerName: '阳光电源股份有限公司', applyTypeLabel: '发明' }],
        noticeRej: [],
        noticeRev: [],
        pctCases: [],
        overseasCases: [],
        entrustAp: [],
        draftAp: [],
        replyOa: [],
        replyRev: [],
      },
    })

    expect(payload.customers.吉利.申请).toEqual([1, 0, 1])
    expect(payload.customers.吉利.授权).toEqual([0, 0, 1])
    expect(payload.customers.吉利.委CN).toEqual([1, 0, 0])
    expect(payload.customers.吉利.委WO全).toBe(1)
    expect(payload.customers.吉利.委涉外全).toBe(1)
    expect(payload.customers.吉利.撰写初稿.发明).toBe(7.5)
    expect(payload.customers.阿维塔.申请).toEqual([1, 0, 0])
    expect(payload.customers.美的集团.授权).toEqual([0, 1, 0])
    expect(payload.customers.美的集团.答复初稿OA.发明).toBe(3)
    expect(payload.customers.阳光电源.申请).toEqual([1, 0, 0])
    expect(payload.customers.阳光电源.授权).toEqual([1, 0, 0])
  })

  it('idempotently merges task datasets via buildDatasetsFromTaskMap and enforces batch:true, isolation, resume & circuit breaker', async () => {
    const merged = buildDatasetsFromTaskMap({
      'large:apDone': {
        kind: 'apDone',
        caseRows: [{ caseId: 'l1', caseVolume: 'L1', customerName: '浙江吉利控股集团', applyType: '发明', caseStatus: '新申请', countryName: '中国' }],
      },
      'sme:apDone': {
        kind: 'apDone',
        caseRows: [{ caseId: 's1', caseVolume: 'S1', customerName: '阿维塔科技', applyType: '发明', caseStatus: '新申请', countryName: '中国' }],
      },
    })
    expect(merged.apDone).toHaveLength(2)
    expect(merged.sungrow).toBeUndefined()

    const batchFlags: boolean[] = []
    const timeoutsSeen: number[] = []
    const inFlight: Record<'large' | 'sme', number> = { large: 0, sme: 0 }
    const maxInFlight: Record<'large' | 'sme', number> = { large: 0, sme: 0 }
    let pctFailBudget = 99
    let overseasFailBudget = 3 // Wave 1 (1 initial + 2 retries = 3 attempts) all fail with REQUEST_ABORTED, Wave 2 auto-recovers!
    const streamTicks: number[] = []

    const createMockBridge = (mode: 'large' | 'sme', expireSme = false): MessageBridge => ({
      async request(message: ContentRequest): Promise<ContentResponse> {
        inFlight[mode]++
        maxInFlight[mode] = Math.max(maxInFlight[mode], inFlight[mode])
        try {
          if (message.type === MessageType.LoadPatentInit) {
            if (mode === 'sme' && expireSme) {
              return {
                type: MessageType.LoadPatentInitResult,
                payload: { ok: false, error: { code: 'SESSION_EXPIRED', message: '请先在 EASY 原网站登录并检测登录状态。' } },
              }
            }
            return {
              type: MessageType.LoadPatentInitResult,
              payload: {
                ok: true,
                data: {
                  caseTypeId: '31D1A147-2931-43B5-94AE-B72B1525BA8A',
                  countries: [], applyTypes: [], bussTypes: [], caseStatuses: [], ctrlProcs: [], procStatuses: [],
                  caseDirections: [], customerStatuses: [], applyTags: [], reviewStages: [], technicals: [], products: [],
                  branchDepts: [], depts: [], users: [], agencies: [], caseCoefficients: [], customerFroms: [],
                  fromStages: [], generationStatuses: [], protectionCenters: [], applicantTypes: [], sourceTypes: [],
                  customerClasses: [], businessCoops: [], relateTypes: [], savedColumns: [], fieldColumns: {}, warnings: [],
                },
              },
            }
          }
          if (message.type === MessageType.LoadNoticeInit) {
            return {
              type: MessageType.LoadNoticeInitResult,
              payload: {
                ok: true,
                data: {
                  fileTypes: [], agencies: [], applyTypes: [], directions: [], branches: [], countries: [],
                  applyTags: [], users: [], cpcAccounts: [], defaultTzsStartDate: '', handCount: 0, nolaiutoCount: 0, warnings: [],
                },
              },
            }
          }
          if (message.type === MessageType.SearchNotice) {
            await new Promise(r => setTimeout(r, 5))
            return {
              type: MessageType.SearchNoticeResult,
              payload: { ok: true, data: { tab: 'import', rows: [], total: 0, pageIndex: 1, pageSize: 200 } },
            }
          }
          if (message.type === MessageType.SearchPatent) {
            await new Promise(r => setTimeout(r, 5))
            batchFlags.push(message.payload.batch === true)
            if (message.payload.timeoutMs) timeoutsSeen.push(message.payload.timeoutMs)
            const buss = message.payload.query.fields.business_type
            const isLightGeneric = !message.payload.query.fields.applicant
            if (mode === 'large' && isLightGeneric && buss === 'CD30AACB-1BDA-4B0D-963A-48B8FDBC1E65' && pctFailBudget > 0) {
              pctFailBudget--
              return {
                type: MessageType.SearchPatentResult,
                payload: { ok: false, error: { code: 'REQUEST_TIMEOUT', message: '单次模拟超时' } },
              }
            }
            if (mode === 'large' && isLightGeneric && buss === '7DAAA467-3A85-47F9-B885-A770974DD492' && overseasFailBudget > 0) {
              overseasFailBudget--
              return {
                type: MessageType.SearchPatentResult,
                payload: { ok: false, error: { code: 'REQUEST_ABORTED', message: '旧查询已取消或连接中断' } },
              }
            }
            const rows = mode === 'large' && isLightGeneric && buss === 'CD30AACB-1BDA-4B0D-963A-48B8FDBC1E65'
              ? [{
                  caseId: 'pct-1', procId: '', caseTypeId: '', caseVolume: 'PCT1', caseVolumeCustomer: '', caseName: '',
                  applyName: '', applicants: '', picCase: '', foreignPicCase: '', appNo: '', appDate: '2026-10-10',
                  applyType: '发明', caseStatus: '国际阶段', countryName: 'WO', pctAppNo: '', pctAppDate: '',
                  ctrlProc: '', picProc: '', procStatus: '', legalDueDate: '', cusDueDate: '', intDueDate: '',
                  procNote: '', stateIntoDate: '', mentor: '', translate: '', proofread: '', backInventorDate: '', translateCount: '',
                  raw: { case_id: 'pct-1', case_volume: 'PCT1', customer_name: '美的集团', apply_type: '发明', case_status: '国际阶段', country_name: 'WO' },
                }]
              : []
            return {
              type: MessageType.SearchPatentResult,
              payload: { ok: true, data: { rows, total: rows.length, pageIndex: 1, pageSize: 100, totalPages: 1 } },
            }
          }
          return { type: MessageType.Error, payload: { message: 'unsupported' } }
        } finally {
          inFlight[mode]--
        }
      },
    })

    // 1) 单池(sme)会话失效熔断，large 池正常完成；overseasCases 经二轮自动容灾治愈；pctCases 模拟耗尽重试
    const firstRun = await runMonthlyEasyPipeline({
      month: '2026-10',
      modes: ['large', 'sme'],
      retryDelaysMs: [0, 0],
      cooldownMs: 0,
      bridgeFactory: m => createMockBridge(m, true),
      onStreamUpdate: u => streamTicks.push(u.doneTasks),
    })

    expect(batchFlags.length).toBeGreaterThan(0)
    expect(batchFlags.every(Boolean)).toBe(true)
    expect(timeoutsSeen.every(t => t === 60_000 || t === 120_000)).toBe(true)
    expect(maxInFlight.large).toBeGreaterThan(3)
    expect(maxInFlight.large).toBeLessThanOrEqual(6)
    expect(maxInFlight.sme).toBeLessThanOrEqual(6)
    expect(firstRun.activeConcurrency?.large).toBeLessThanOrEqual(6)
    expect(streamTicks.length).toBeGreaterThan(2)
    expect(firstRun.tasks.some(t => t.key === 'large:apDone:s1')).toBe(true)
    expect(firstRun.tasks.some(t => t.key === 'large:apDone:s2')).toBe(true)
    expect(firstRun.tasks.some(t => t.key === 'large:apDone:s3')).toBe(true)
    expect(firstRun.autoRecoveredCount).toBe(1)
    expect(firstRun.tasks.find(t => t.key === 'large:overseasCases')?.status).toBe('done')
    expect(firstRun.tasks.some(t => t.mode === 'sme' && t.status === 'failed' && t.authExpired)).toBe(true)
    expect(firstRun.tasks.find(t => t.key === 'large:pctCases')?.status).toBe('failed')

    // 2) 仅重拉失败项（onlyTaskKeys）增量补全
    pctFailBudget = 0
    const resumed = await runMonthlyEasyPipeline({
      month: '2026-10',
      modes: ['large', 'sme'],
      retryDelaysMs: [0, 0],
      cooldownMs: 0,
      onlyTaskKeys: ['large:pctCases'],
      existingDatasetsByTask: firstRun.datasetsByTask,
      bridgeFactory: m => createMockBridge(m, false),
    })
    expect(resumed.failedTasks).toBe(0)
    expect(resumed.payload.customers.美的集团.PCT).toEqual([1, 0, 0])

    // 3) WAL 断点序列化与恢复：running 任务自动归一为 pending，准确计算 resumableKeys 并跳过已完成任务
    const interruptedUpdate = {
      ...firstRun,
      tasks: firstRun.tasks.map(t => (t.key === 'large:apDone:s1' ? { ...t, status: 'running' as const } : t)),
    }
    const serialized = serializeMonthlyWalCheckpoint('2026-10', ['large', 'sme'], interruptedUpdate)
    expect(serialized.tasks.find(t => t.key === 'large:apDone:s1')?.status).toBe('pending')

    const restored = restoreMonthlyWalCheckpoint(serialized)
    expect(restored).not.toBeNull()
    expect(restored!.resumableKeys).toContain('large:apDone:s1')
    expect(restored!.resumableKeys).toContain('large:pctCases')
    expect(restored!.resumableKeys).not.toContain('large:overseasCases')
  })
})
