import { describe, expect, it } from 'vitest'
import {
  bisectDateRange,
  buildAgentQuotaCsv,
  buildAgentQuotaExportRows,
  buildAgentQuotaPatentQuery,
  calculateAgentQuota,
  isMatchedExportQueueItem,
  parseAgentQuotaSheetRows,
  parseExcelDate,
  resolveAgentQuotaQueryFilters,
  splitDateRangeByMonth,
} from '../../src/workflow/agent-quota'
import {
  PENDING_EXPORT_MAX_AGE_MS,
  agentQuotaDeskScope,
  decodeCompactCases,
  encodeCompactCases,
  isPendingExportFresh,
  parseAgentQuotaDeskSnapshot,
} from '../../src/workflow/agent-quota-recovery'

describe('agent-quota workflow domain', () => {
  it('parses Excel serial dates and string dates accurately', () => {
    expect(parseExcelDate('46338')).toBe('2026-11-12')
    expect(parseExcelDate('2026-03-05')).toBe('2026-03-05')
    expect(parseExcelDate('2026/3/5')).toBe('2026-03-05')
    expect(parseExcelDate('2026年11月20日')).toBe('2026-11-20')
    expect(parseExcelDate('2026-02-30')).toBeNull()
    expect(parseExcelDate('')).toBeNull()
  })

  it('detects headers in first 3 rows and falls back to 3-column order when headerless', () => {
    const withTitle = parseAgentQuotaSheetRows([
      ['案件清单'],
      ['我方文号', '申请类型', '新申请递交日', '案件代理人'],
      ['PA001', '发明', '46338', '张三'],
    ])
    expect(withTitle.detectedHeaderRow).toBe(2)
    expect(withTitle.records).toEqual([
      { caseVolume: 'PA001', applyType: '发明', filingDate: '2026-11-12', agent: '张三' },
    ])

    const headerless = parseAgentQuotaSheetRows([
      ['李四', '2026-01-15', '外观设计'],
    ])
    expect(headerless.detectedHeaderRow).toBeNull()
    expect(headerless.records).toEqual([
      { caseVolume: '', agent: '李四', filingDate: '2026-01-15', applyType: '外观设计' },
    ])

    expect(() => parseAgentQuotaSheetRows([['案件代理人', '申请类型', '备注']])).toThrow(/缺少必要的列/)
  })

  it('computes monthly cumulative carryover, yearly balances, and negative flags', () => {
    const report = calculateAgentQuota(
      [
        { caseVolume: 'A1', agent: '王五', filingDate: '2026-01-10', applyType: '发明' },
        { caseVolume: 'A2', agent: '王五', filingDate: '2026-01-20', applyType: '实用新型' },
        { caseVolume: 'A3', agent: '王五', filingDate: '2026-02-05', applyType: '外观设计' },
        { caseVolume: 'A4', agent: '王五', filingDate: '2026-03-01', applyType: '发明' }, // > cutoffDate
        { caseVolume: 'B1', agent: '赵六', filingDate: '2026-02-10', applyType: '发明' },
        { caseVolume: 'B2', agent: '赵六', filingDate: '2026-02-11', applyType: '发明' },
        { caseVolume: 'B3', agent: '赵六', filingDate: '2026-02-12', applyType: '实用新型' },
      ],
      {
        monthlyInventUtilityTotal: 2,
        monthlyDesign: 1,
        yearlyLimitTwo: 10,
        yearlyLimitThree: 15,
        startDate: '2026-01-01',
        cutoffDate: '2026-02-28',
      }
    )

    expect(report.months).toEqual(['2026-01', '2026-02'])
    expect(report.validCases).toBe(6)
    expect(report.negativeAgents).toBe(0)

    const wang = report.rows.find(r => r.agent === '王五')!
    expect(wang.months).toEqual([
      { month: '2026-01', inventUtilityRemaining: 0, designRemaining: 1 },
      { month: '2026-02', inventUtilityRemaining: 2, designRemaining: 1 },
    ])
    expect(wang.yearlyTwoRemaining).toBe(8)
    expect(wang.yearlyThreeRemaining).toBe(12)

    const zhao = report.rows.find(r => r.agent === '赵六')!
    expect(zhao.months).toEqual([
      { month: '2026-01', inventUtilityRemaining: 2, designRemaining: 1 },
      { month: '2026-02', inventUtilityRemaining: 1, designRemaining: 2 },
    ])

    const exported = buildAgentQuotaExportRows(report)
    expect(exported.rows[0]).toEqual([
      '案件代理人',
      '2026-01_发明和实用型总剩余',
      '2026-01_外观剩余',
      '2026-02_发明和实用型总剩余',
      '2026-02_外观剩余',
      '两类年度余额',
      '三类年度余额',
    ])
    expect(buildAgentQuotaCsv(report).startsWith('\uFEFF案件代理人,')).toBe(true)
  })

  it('resolves patent query filters and builds comma-separated PatentSearchQuery', () => {
    const resolved = resolveAgentQuotaQueryFilters(
      {
        caseTypeId: '31D1A147-2931-43B5-94AE-B72B1525BA8A',
        countries: [{ value: 'CN', label: '中国' }],
        bussTypes: [
          { value: 'b1', label: '普通新申请' },
          { value: 'b2', label: 'PCT案件进入国家阶段' },
        ],
        ctrlProcs: [{ value: 'c1', label: '新申请' }],
      },
      [{ value: 'c2', label: '客户自撰' }]
    )
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return

    const query = buildAgentQuotaPatentQuery(resolved.filters, '2026-01-01', '2026-12-14')
    expect(query.is_proc).toBe(true)
    expect(query.fields.country).toBe('CN')
    expect(query.fields.business_type).toBe('b1,b2')
    expect(query.fields.i_ctrl_proc).toBe('c1,c2')
    expect(query.displayValues?.i_ctrl_proc).toBe('新申请,客户自撰')
  })

  it('scopes WAL by origin and operatorId and round-trips compact cases', () => {
    expect(agentQuotaDeskScope('http://183.36.43.66:88/', 'zhangsan')).toBe(
      'http://183.36.43.66:88|agent-quota:zhangsan'
    )
    expect(agentQuotaDeskScope('http://183.36.43.44:88')).toBe(
      'http://183.36.43.44:88|agent-quota:anonymous'
    )
    expect(agentQuotaDeskScope('http://183.36.43.66:88', 'zhangsan', 'large')).toBe(
      'http://183.36.43.66:88|agent-quota:large:zhangsan'
    )
    expect(agentQuotaDeskScope('http://183.36.43.44:88', 'zhangsan', 'sme')).toBe(
      'http://183.36.43.44:88|agent-quota:sme:zhangsan'
    )

    const cases = [
      { caseVolume: 'V1', agent: '张三', filingDate: '2026-01-10', applyType: '发明' as const },
      { caseVolume: 'V2', agent: '张三', filingDate: '2026-02-12', applyType: '实用新型' as const },
      { caseVolume: 'V3', agent: '李四', filingDate: '2026-02-15', applyType: '外观设计' as const },
    ]
    const encoded = encodeCompactCases(cases)
    expect(encoded.agents).toEqual(['张三', '李四'])
    expect(encoded.compactCases).toEqual([
      [0, '2026-01-10', 0],
      [0, '2026-02-12', 1],
      [1, '2026-02-15', 2],
    ])

    const decoded = decodeCompactCases(encoded.agents, encoded.compactCases)
    const params = {
      monthlyInventUtilityTotal: 20,
      monthlyDesign: 13,
      yearlyLimitTwo: 240,
      yearlyLimitThree: 400,
      startDate: '2026-01-01',
      cutoffDate: '2026-02-28',
    }
    expect(calculateAgentQuota(decoded, params)).toEqual(calculateAgentQuota(cases, params))
  })

  it('parses WAL snapshots, respects forgotten markers, and checks pendingExport TTL', () => {
    expect(parseAgentQuotaDeskSnapshot({ forgotten: true, version: 1 })).toBeNull()
    expect(parseAgentQuotaDeskSnapshot({ version: 2 })).toBeNull()

    const now = 1_700_000_000_000
    const sampleParams = {
      monthlyInventUtilityTotal: 20,
      monthlyDesign: 13,
      yearlyLimitTwo: 240,
      yearlyLimitThree: 400,
      startDate: '2026-01-01',
      cutoffDate: '2026-12-14',
    }
    const sampleReport = calculateAgentQuota(
      [{ caseVolume: 'V1', agent: '张三', filingDate: '2026-01-10', applyType: '发明' }],
      sampleParams
    )
    const snap = parseAgentQuotaDeskSnapshot({
      version: 1,
      savedAt: now,
      mode: 'large',
      params: sampleParams,
      dataSourceLabel: '大客户（纯接口拉取）',
      agentKeyword: '张',
      onlyNegative: true,
      agents: ['张三'],
      compactCases: [[0, '2026-01-10', 0]],
      previewCases: [{ caseVolume: 'V1', agent: '张三', filingDate: '2026-01-10', applyType: '发明' }],
      report: sampleReport,
      pendingExport: {
        mode: 'large',
        sourceLabel: '大客户（纯接口拉取）',
        targetGuid: 'guid-1',
        knownGuids: ['guid-0'],
        startedAt: now - 5_000,
        submittedAt: now - 4_000,
        remainingRanges: [{ startDate: '2026-02-01', endDate: '2026-02-28', label: '2026-02' }],
        completedRangeLabels: ['2026-01'],
        totalRanges: 2,
        params: sampleParams,
      },
    })

    expect(snap).not.toBeNull()
    expect(snap?.onlyNegative).toBe(true)
    expect(snap?.report).toEqual(sampleReport)
    expect(snap?.pendingExport?.targetGuid).toBe('guid-1')
    expect(snap?.pendingExport?.remainingRanges).toEqual([
      { startDate: '2026-02-01', endDate: '2026-02-28', label: '2026-02' },
    ])
    expect(snap?.pendingExport?.completedRangeLabels).toEqual(['2026-01'])
    expect(snap?.pendingExport?.totalRanges).toBe(2)
    expect(isPendingExportFresh(snap!.pendingExport!, now)).toBe(true)
    expect(isPendingExportFresh(snap!.pendingExport!, now + PENDING_EXPORT_MAX_AGE_MS)).toBe(false)
  })

  it('splits date ranges by month, bisects multi-day ranges, and filters stale queue items', () => {
    expect(splitDateRangeByMonth('2024-01-15', '2024-03-10')).toEqual([
      { startDate: '2024-01-15', endDate: '2024-01-31', label: '2024-01' },
      { startDate: '2024-02-01', endDate: '2024-02-29', label: '2024-02' },
      { startDate: '2024-03-01', endDate: '2024-03-10', label: '2024-03' },
    ])
    expect(splitDateRangeByMonth('2026-05-05', '2026-05-05')).toEqual([
      { startDate: '2026-05-05', endDate: '2026-05-05', label: '2026-05' },
    ])
    expect(splitDateRangeByMonth('2026-06-01', '2026-05-01')).toEqual([])

    expect(bisectDateRange({ startDate: '2026-03-01', endDate: '2026-03-10', label: '2026-03' })).toEqual([
      { startDate: '2026-03-01', endDate: '2026-03-05', label: '03-01~03-05' },
      { startDate: '2026-03-06', endDate: '2026-03-10', label: '03-06~03-10' },
    ])
    expect(bisectDateRange({ startDate: '2026-03-01', endDate: '2026-03-02', label: '03-01~03-02' })).toEqual([
      { startDate: '2026-03-01', endDate: '2026-03-01', label: '03-01~03-01' },
      { startDate: '2026-03-02', endDate: '2026-03-02', label: '03-02~03-02' },
    ])
    expect(bisectDateRange({ startDate: '2026-03-01', endDate: '2026-03-01', label: '03-01~03-01' })).toBeNull()

    const submittedAt = Date.parse('2026-12-14 10:50:00')
    const known = new Set(['guid-old'])
    expect(isMatchedExportQueueItem({ fileGuid: 'guid-old', submittedAt: '2026-12-14 10:51:00' }, known, undefined, submittedAt)).toBe(false)
    expect(isMatchedExportQueueItem({ fileGuid: 'guid-stale', submittedAt: '2026-12-14 10:00:00' }, known, undefined, submittedAt)).toBe(false)
    expect(isMatchedExportQueueItem({ fileGuid: 'guid-new', submittedAt: '2026-12-14 10:50:05' }, known, undefined, submittedAt)).toBe(true)
    expect(isMatchedExportQueueItem({ fileGuid: 'GUID-TARGET', submittedAt: '2026-12-14 10:00:00' }, known, 'guid-target', submittedAt)).toBe(true)
  })
})
