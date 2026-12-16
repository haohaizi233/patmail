export type MonthlyDirector = '刘冰' | '孙艳辉' | '石艳' | '杨亚丽'

export const MONTHLY_DIRECTORS: readonly MonthlyDirector[] = ['刘冰', '孙艳辉', '石艳', '杨亚丽'] as const

/** [发明, 实用新型, 外观设计] */
export type MonthlyTriplet = [number, number, number]

export interface MonthlyAvgDays {
  发明?: number
  实用新型?: number
  外观设计?: number
}

export interface MonthlyCustomerMetrics {
  申请: MonthlyTriplet
  OA: MonthlyTriplet
  授权: MonthlyTriplet
  驳回: MonthlyTriplet
  复审: MonthlyTriplet
  PCT: MonthlyTriplet
  海外: MonthlyTriplet
  委CN: MonthlyTriplet
  委WO: MonthlyTriplet
  委涉外: MonthlyTriplet
  委CN全?: number
  委WO全: number
  委涉外全: number
  撰写初稿: MonthlyAvgDays
  答复初稿OA: MonthlyAvgDays
  答复初稿复审: MonthlyAvgDays
}

export interface MonthlyCustomerCatalogEntry {
  name: string
  director: MonthlyDirector
  db: 'IPEasy-D' | 'IPEasy-X'
  certMode: 'reg' | 'cert'
  yangFilter?: boolean
  aliases?: string[]
}

export interface MonthlyReportPayload {
  version: 1
  month: string
  generatedAt: string
  source: string
  customers: Record<string, MonthlyCustomerMetrics>
}

export type MonthlyPinnedOverrides = Record<string, Partial<MonthlyCustomerMetrics>>

export interface MonthlyCellDiff {
  sheet: string
  cellRef: string
  label: string
  oldValue: string
  newValue: string
}

export interface MonthlyPatchedFileResult {
  filename: string
  outputFilename: string
  kind: 'customer' | 'director-summary' | 'skipped'
  customerOrDirector: string
  matched: boolean
  preservedMedia: boolean
  diffs: MonthlyCellDiff[]
  bytes?: Uint8Array
  error?: string
}

export const MONTHLY_CUSTOMER_CATALOG: readonly MonthlyCustomerCatalogEntry[] = [
  // 刘冰（16 家）
  { name: '东风日产', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '中国移动', director: '刘冰', db: 'IPEasy-D', certMode: 'reg', aliases: ['中国移动(1)'] },
  { name: '中建科工', director: '刘冰', db: 'IPEasy-D', certMode: 'reg', aliases: ['中建科工-含PCT涉外'] },
  { name: '中煤科工', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '中邮消费金融', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '云南电网', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '南方电网', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '地质大学', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '特变电工', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '特检院', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '美的置业', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '运达能源', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '马上消费金融', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '鹏新旭', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },
  { name: '美的集团', director: '刘冰', db: 'IPEasy-D', certMode: 'cert' },
  { name: '元鼎', director: '刘冰', db: 'IPEasy-D', certMode: 'reg' },

  // 孙艳辉（14 家）
  { name: 'OPPO', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '中兴通讯', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '中电数据', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '中电金信', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '五菱', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '传音', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '创维', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '北京大学', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '吉利', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '宁德时代', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '招商银行', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '汇川', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '研祥', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '赛力斯', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg' },
  { name: '阳光电源', director: '孙艳辉', db: 'IPEasy-D', certMode: 'reg', yangFilter: true },
  { name: '阿维塔', director: '孙艳辉', db: 'IPEasy-X', certMode: 'reg' },

  // 石艳（10 家）
  { name: '中石油', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '公牛集团', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '前海微众', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '国科大杭高院', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '歌尔', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '海康威视', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '爱奇迹', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '荣耀终端', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '莫界', director: '石艳', db: 'IPEasy-D', certMode: 'reg' },
  { name: '菲亚兰德', director: '石艳', db: 'IPEasy-X', certMode: 'reg' },

  // 杨亚丽（11 家）
  { name: '360', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: 'TCL', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: '华润怡宝', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: '小鹏汽车', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: '广和通', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: '广汽丰田', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: '恒洁卫浴', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: '惠科', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: '汇天', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
  { name: '深圳先进院', director: '杨亚丽', db: 'IPEasy-D', certMode: 'reg' },
] as const

const ALIAS_TO_CANONICAL: Record<string, string> = {
  '中国移动(1)': '中国移动',
  '中建科工-含PCT涉外': '中建科工',
}

export function normalizeMonthlyCustomerName(rawNameOrFile: string): string {
  const base = rawNameOrFile.split(/[\\/]/).pop() ?? rawNameOrFile
  const stripped = base
    .replace(/^大客户\d{4}年1-12月报表-/, '')
    .replace(/\.xlsx$/i, '')
    .replace(/\(\d+\)$/, '')
    .trim()
  return ALIAS_TO_CANONICAL[stripped] ?? stripped
}

export function isDirectorSummaryFilename(filename: string): MonthlyDirector | null {
  const base = filename.split(/[\\/]/).pop() ?? filename
  if (!/\.xlsx$/i.test(base)) return null
  for (const dir of MONTHLY_DIRECTORS) {
    if (base.startsWith(dir) && base.includes('大客户报表')) {
      return dir
    }
  }
  return null
}

export function sanitizeWeComFilename(filename: string): string {
  const idx = filename.lastIndexOf('.')
  if (idx <= 0) return filename.replace(/\s+/g, '')
  const stem = filename.slice(0, idx).replace(/\s+/g, '')
  const ext = filename.slice(idx)
  return `${stem}${ext}`
}

export function computeInventionGrantRate(metrics: MonthlyCustomerMetrics): number | null {
  const granted = metrics.授权[0] ?? 0
  const rejected = metrics.驳回[0] ?? 0
  const denom = granted + rejected
  if (denom <= 0) return null
  return Number((granted / denom).toFixed(4))
}

export function emptyMonthlyCustomerMetrics(): MonthlyCustomerMetrics {
  return {
    申请: [0, 0, 0],
    OA: [0, 0, 0],
    授权: [0, 0, 0],
    驳回: [0, 0, 0],
    复审: [0, 0, 0],
    PCT: [0, 0, 0],
    海外: [0, 0, 0],
    委CN: [0, 0, 0],
    委WO: [0, 0, 0],
    委涉外: [0, 0, 0],
    委WO全: 0,
    委涉外全: 0,
    撰写初稿: {},
    答复初稿OA: {},
    答复初稿复审: {},
  }
}

export function applyMonthlyPinnedOverrides(
  payload: MonthlyReportPayload,
  pinned: MonthlyPinnedOverrides
): MonthlyReportPayload {
  const nextCustomers: Record<string, MonthlyCustomerMetrics> = {}
  for (const [name, m] of Object.entries(payload.customers)) {
    const over = pinned[name]
    nextCustomers[name] = over
      ? {
          ...m,
          ...over,
          撰写初稿: { ...m.撰写初稿, ...(over.撰写初稿 ?? {}) },
          答复初稿OA: { ...m.答复初稿OA, ...(over.答复初稿OA ?? {}) },
          答复初稿复审: { ...m.答复初稿复审, ...(over.答复初稿复审 ?? {}) },
        }
      : m
  }
  return {
    ...payload,
    customers: nextCustomers,
  }
}

export function formatMonthlyMonthLabel(ym: string): string {
  const match = /^\d{4}-(\d{1,2})$/.exec(ym.trim())
  if (!match) return ym
  return `${Number(match[1])}月`
}

export const MONTHLY_REPORT_EXPORT_COLUMNS = [
  '总监',
  '客户名称',
  '数据源',
  '申请_发明',
  '申请_实用',
  '申请_外观',
  'OA_发明',
  'OA_实用',
  'OA_外观',
  '授权_发明',
  '授权_实用',
  '授权_外观',
  '发明授权率',
  '驳回_发明',
  '驳回_实用',
  '驳回_外观',
  '复审_发明',
  'PCT_发明',
  '海外_发明',
  '委案CN_发明',
  '委案CN_实用',
  '委案CN_外观',
  '委案PCT',
  '委案涉外',
  '撰写初稿_发明(天)',
  '撰写初稿_实用(天)',
  '撰写初稿_外观(天)',
  '答复初稿OA(天)',
  '答复初稿复审(天)',
] as const

export function buildMonthlyReportExportRows(
  payload: MonthlyReportPayload
): Array<Record<(typeof MONTHLY_REPORT_EXPORT_COLUMNS)[number], string>> {
  const catalogByName = new Map(MONTHLY_CUSTOMER_CATALOG.map(c => [c.name, c]))
  const rows: Array<Record<(typeof MONTHLY_REPORT_EXPORT_COLUMNS)[number], string>> = []
  const orderedNames = [
    ...MONTHLY_CUSTOMER_CATALOG.map(c => c.name),
    ...Object.keys(payload.customers).filter(n => !catalogByName.has(n)),
  ]
  for (const name of orderedNames) {
    const m = payload.customers[name]
    if (!m) continue
    const cat = catalogByName.get(name)
    const rate = computeInventionGrantRate(m)
    const oaAvg = m.答复初稿OA.发明 ?? m.答复初稿OA.实用新型 ?? m.答复初稿OA.外观设计
    const revAvg = m.答复初稿复审.发明 ?? m.答复初稿复审.实用新型 ?? m.答复初稿复审.外观设计
    rows.push({
      总监: cat?.director ?? '-',
      客户名称: name,
      数据源: cat?.db ?? '-',
      申请_发明: String(m.申请[0] ?? 0),
      申请_实用: String(m.申请[1] ?? 0),
      申请_外观: String(m.申请[2] ?? 0),
      OA_发明: String(m.OA[0] ?? 0),
      OA_实用: String(m.OA[1] ?? 0),
      OA_外观: String(m.OA[2] ?? 0),
      授权_发明: String(m.授权[0] ?? 0),
      授权_实用: String(m.授权[1] ?? 0),
      授权_外观: String(m.授权[2] ?? 0),
      发明授权率: rate === null ? '-' : `${(rate * 100).toFixed(2)}%`,
      驳回_发明: String(m.驳回[0] ?? 0),
      驳回_实用: String(m.驳回[1] ?? 0),
      驳回_外观: String(m.驳回[2] ?? 0),
      复审_发明: String(m.复审[0] ?? 0),
      PCT_发明: String(m.PCT[0] ?? 0),
      海外_发明: String(m.海外[0] ?? 0),
      委案CN_发明: String(m.委CN[0] ?? 0),
      委案CN_实用: String(m.委CN[1] ?? 0),
      委案CN_外观: String(m.委CN[2] ?? 0),
      委案PCT: String(m.委WO全 ?? 0),
      委案涉外: String(m.委涉外全 ?? 0),
      '撰写初稿_发明(天)': m.撰写初稿.发明 !== undefined ? String(m.撰写初稿.发明) : '-',
      '撰写初稿_实用(天)': m.撰写初稿.实用新型 !== undefined ? String(m.撰写初稿.实用新型) : '-',
      '撰写初稿_外观(天)': m.撰写初稿.外观设计 !== undefined ? String(m.撰写初稿.外观设计) : '-',
      '答复初稿OA(天)': oaAvg !== undefined ? String(oaAvg) : '-',
      '答复初稿复审(天)': revAvg !== undefined ? String(revAvg) : '-',
    })
  }
  return rows
}
