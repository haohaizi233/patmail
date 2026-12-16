import {
  MONTHLY_CUSTOMER_CATALOG,
  emptyMonthlyCustomerMetrics,
  normalizeMonthlyCustomerName,
  type MonthlyAvgDays,
  type MonthlyCustomerMetrics,
  type MonthlyReportPayload,
  type MonthlyTriplet,
} from './monthly-report'
import { createWorkflowBridge } from '../app/services/full-page-bridge'
import type { CustomerMode } from '../settings/customer-mode'
import { MessageType, type MessageBridge } from '../shared/message'
import type { PatentInitData, PatentSearchQuery, PatentSearchRow } from '../api/patent-search-types'
import type {
  NoticeImportQuery,
  NoticeInitData,
  NoticeRow,
  NoticeSearchRequest,
} from '../api/notice-types'
import { PATENT_CASE_TYPE_ID } from '../api/patent-form'
import type { FileSearchTimeoutMs } from '../api/file-search-params'
import type { TreeOption } from '../query/option-tree'

const DEFAULT_GUIDS = {
  inv: '6A637B44-8DBC-462B-9B6A-09B19B94BC42',
  um: '31993036-DF8E-4A30-BBBD-B24E2F8BC31F',
  des: '11774E41-C916-4DEA-8CC9-B8DE31BEA41A',
  bussCp: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7',
  bussPi: 'CD30AACB-1BDA-4B0D-963A-48B8FDBC1E65',
  bussPn: '7DAAA467-3A85-47F9-B885-A770974DD492',
  procStatusDone: '3490D238-E99B-48E7-B0B9-46BF43A7C07F',
  ctrlAp: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A',
  ctrlOa: '8b96378e-05a0-4a8d-b3d1-39af92fddaf5',
  ctrlCert: 'ed35f228-db7c-46e0-b59e-b696064adb25',
  ctrlReqRev: '533e5719-d804-4985-8c03-65497e5ce3dd',
  ctrlRevArg: '96B9ED56-AB51-4B45-A20E-7CF11A8C1484',
  noticeReg: [
    '09800D39-D585-49F3-B9DE-50AC689DE9AB',
    'F71D9BB4-9841-4593-A629-25D5E58A6ACE',
  ],
  noticeRej: [
    '9E982B85-655E-4398-B8C2-E50C51617C1D',
    '8047233C-8E82-47B6-BEDE-9321F98A0065',
    'CBABB06E-5B6E-4A9D-82D5-673E32F9A008',
    '8BCE9E90-61C4-42FF-A1F2-345A92E8E448',
    'D26C11D2-47ED-4E5E-BAF4-582E86027870',
    '4F76D4A5-FF33-475C-9099-BD5467273BBB',
  ],
  noticeRev: [
    '4D2CB2E9-E682-4255-96DF-01B182114CE7',
    '919D74B7-4980-46F5-9E2A-1FE72D1F2BC3',
  ],
} as const

type RuleMatcher = (raw: string) => boolean

const exact = (target: string): RuleMatcher => s => s === target
const prefix = (p: string): RuleMatcher => s => s.startsWith(p)
const contains = (sub: string): RuleMatcher => s => s.includes(sub)

const CUSTOMER_GROUP_RULES: ReadonlyArray<{ group: string; matchers: RuleMatcher[] }> = [
  { group: '东风日产', matchers: [exact('东风汽车有限公司东风日产乘用车公司')] },
  { group: '中国移动', matchers: [prefix('中国移动')] },
  { group: '中建科工', matchers: [prefix('中建')] },
  { group: '中煤科工', matchers: [contains('中煤科工')] },
  { group: '中邮消费金融', matchers: [contains('中邮消费金融')] },
  { group: '云南电网', matchers: [contains('云南电网')] },
  { group: '南方电网', matchers: [prefix('南方电网')] },
  { group: '地质大学', matchers: [prefix('中国地质大学')] },
  { group: '特变电工', matchers: [contains('特变电工')] },
  { group: '特检院', matchers: [contains('特种设备安全检验研究院')] },
  { group: '美的置业', matchers: [prefix('美的置业')] },
  { group: '运达能源', matchers: [prefix('运达能源')] },
  { group: '马上消费金融', matchers: [prefix('马上消费')] },
  { group: '鹏新旭', matchers: [contains('鹏新旭')] },
  {
    group: '美的集团',
    matchers: [
      exact('美的集团'),
      contains('美的家用空调'),
      contains('美的厨房和热水'),
      contains('美的工业技术'),
      contains('美的小家电'),
      contains('合肥美的'),
      contains('美的中央研究院'),
      contains('美的安得智联'),
      contains('麦克罗'),
      contains('美的电商'),
      contains('美的创新平台'),
      contains('美的总部IP'),
      contains('美的AI创新中心'),
      contains('美的洗衣机'),
      contains('美的新能源'),
      contains('美的智能制造研究院'),
      contains('美的美智光电'),
      contains('科陆'),
    ],
  },
  { group: 'OPPO', matchers: [contains('OPPO')] },
  { group: '中兴通讯', matchers: [contains('中兴通讯')] },
  { group: '中电数据', matchers: [contains('中电数据')] },
  { group: '中电金信', matchers: [contains('中电金信')] },
  { group: '五菱', matchers: [prefix('五菱')] },
  { group: '传音', matchers: [contains('传音')] },
  { group: '创维', matchers: [prefix('创维')] },
  { group: '北京大学', matchers: [exact('北京大学')] },
  { group: '元鼎', matchers: [contains('元鼎')] },
  { group: '吉利', matchers: [prefix('浙江吉利')] },
  { group: '宁德时代', matchers: [prefix('宁德时代')] },
  { group: '招商银行', matchers: [prefix('招商银行'), prefix('招银理财')] },
  { group: '汇川', matchers: [contains('汇川')] },
  { group: '研祥', matchers: [contains('研祥')] },
  { group: '赛力斯', matchers: [contains('赛力斯')] },
  { group: '阳光电源', matchers: [contains('阳光电源')] },
  { group: '中石油', matchers: [prefix('中石油')] },
  { group: '公牛集团', matchers: [prefix('公牛')] },
  { group: '前海微众', matchers: [contains('微众')] },
  { group: '国科大杭高院', matchers: [prefix('国科大')] },
  { group: '歌尔', matchers: [prefix('歌尔')] },
  { group: '海康威视', matchers: [contains('海康威视')] },
  { group: '爱奇迹', matchers: [contains('爱奇迹')] },
  { group: '荣耀终端', matchers: [contains('荣耀终端')] },
  { group: '莫界', matchers: [contains('莫界')] },
  { group: '360', matchers: [prefix('360-')] },
  { group: 'TCL', matchers: [prefix('TCL')] },
  { group: '华润怡宝', matchers: [contains('华润怡宝')] },
  { group: '小鹏汽车', matchers: [prefix('小鹏')] },
  { group: '广和通', matchers: [contains('广和通')] },
  { group: '广汽丰田', matchers: [contains('广汽丰田')] },
  { group: '恒洁卫浴', matchers: [prefix('恒洁')] },
  { group: '惠科', matchers: [prefix('惠科')] },
  { group: '汇天', matchers: [contains('汇天')] },
  { group: '深圳先进院', matchers: [contains('深圳先进技术研究院')] },
  { group: '阿维塔', matchers: [contains('阿维塔')] },
  { group: '菲亚兰德', matchers: [contains('菲亚兰德')] },
]

/** 将 EASY 原站客户实体名称归并到月报标准客户简称。 */
export function resolveMonthlyCustomerGroup(rawCustomerName: string): string | null {
  const cleaned = rawCustomerName.trim()
  if (!cleaned) return null
  for (const rule of CUSTOMER_GROUP_RULES) {
    if (rule.matchers.some(fn => fn(cleaned))) {
      return rule.group
    }
  }
  const normalized = normalizeMonthlyCustomerName(cleaned)
  const hit = MONTHLY_CUSTOMER_CATALOG.find(c => c.name === normalized)
  return hit ? hit.name : null
}

export interface MonthlyEasyCaseRow {
  caseId: string
  caseVolume: string
  customerName: string
  applyType: string
  caseStatus: string
  countryName: string
  procCreateTime?: string
  backDate?: string
  docDate?: string
}

export interface MonthlyEasyNoticeRow {
  caseId: string
  caseVolume: string
  customerName: string
  applyTypeLabel: '发明' | '实用新型' | '外观设计' | ''
}

export interface MonthlyEasyDatasets {
  /** 新申请 AP 完成（CN，已过滤或待过滤 撤案/未递交） */
  apDone: MonthlyEasyCaseRow[]
  /** OA 处理审查意见（CN，finish_date 当月） */
  oaDone: MonthlyEasyCaseRow[]
  /** 办理登记手续通知书（按发/实/外拆分） */
  noticeReg: MonthlyEasyNoticeRow[]
  /** 美的集团下证书（CN，普通新申请，取得证书，finish_date 当月） */
  mideaCertDone: MonthlyEasyCaseRow[]
  /** 驳回决定通知书（按发/实/外拆分） */
  noticeRej: MonthlyEasyNoticeRow[]
  /** 复审请求受理通知书 */
  noticeRev: MonthlyEasyNoticeRow[]
  /** PCT 国际阶段（app_date 当月） */
  pctCases: MonthlyEasyCaseRow[]
  /** 海外申请 / PCT 进国家阶段（app_date 当月） */
  overseasCases: MonthlyEasyCaseRow[]
  /** 新申请 AP 委案（proc_create_time 当月） */
  entrustAp: MonthlyEasyCaseRow[]
  /** 撰写初稿（AP back_date 当月） */
  draftAp: MonthlyEasyCaseRow[]
  /** 答复初稿 OA（处理审查意见 back_date 当月） */
  replyOa: MonthlyEasyCaseRow[]
  /** 答复初稿复审（请求复审/复审意见陈述 back_date 当月） */
  replyRev: MonthlyEasyCaseRow[]
  /** 阳光电源专用（applicant/applicant_name 包含「阳光」） */
  sungrow?: {
    apDone: MonthlyEasyCaseRow[]
    oaDone: MonthlyEasyCaseRow[]
    noticeReg: MonthlyEasyNoticeRow[]
    noticeRej: MonthlyEasyNoticeRow[]
    noticeRev: MonthlyEasyNoticeRow[]
    pctCases: MonthlyEasyCaseRow[]
    overseasCases: MonthlyEasyCaseRow[]
    entrustAp: MonthlyEasyCaseRow[]
    draftAp: MonthlyEasyCaseRow[]
    replyOa: MonthlyEasyCaseRow[]
    replyRev: MonthlyEasyCaseRow[]
  }
}

function typeIndex(applyType: string): 0 | 1 | 2 | -1 {
  const t = applyType.trim()
  if (t.includes('发明')) return 0
  if (t.includes('实用')) return 1
  if (t.includes('外观')) return 2
  return -1
}

function isExcludedStatus(caseStatus: string): boolean {
  const s = caseStatus.trim()
  return s === '撤案' || s === '未递交'
}

function dedupeKey(row: { caseId: string; caseVolume: string }): string {
  return row.caseId.trim() || row.caseVolume.trim()
}

function countByGroupAndType(
  rows: ReadonlyArray<{ caseId: string; caseVolume: string; customerName: string; applyType: string; caseStatus?: string }>,
  excludeBadStatus: boolean,
  forceGroup?: string,
): Map<string, MonthlyTriplet> {
  const map = new Map<string, [Set<string>, Set<string>, Set<string>]>()
  for (const row of rows) {
    if (excludeBadStatus && row.caseStatus && isExcludedStatus(row.caseStatus)) continue
    const group = forceGroup ?? resolveMonthlyCustomerGroup(row.customerName)
    if (!group) continue
    const idx = typeIndex(row.applyType)
    if (idx === -1) continue
    const key = dedupeKey(row)
    if (!key) continue
    let sets = map.get(group)
    if (!sets) {
      sets = [new Set<string>(), new Set<string>(), new Set<string>()]
      map.set(group, sets)
    }
    sets[idx].add(key)
  }
  const out = new Map<string, MonthlyTriplet>()
  for (const [group, sets] of map.entries()) {
    out.set(group, [sets[0].size, sets[1].size, sets[2].size])
  }
  return out
}

function countDistinctCases(
  rows: ReadonlyArray<{ caseId: string; caseVolume: string; customerName: string; caseStatus?: string }>,
  excludeBadStatus: boolean,
  forceGroup?: string,
): Map<string, number> {
  const map = new Map<string, Set<string>>()
  for (const row of rows) {
    if (excludeBadStatus && row.caseStatus && isExcludedStatus(row.caseStatus)) continue
    const group = forceGroup ?? resolveMonthlyCustomerGroup(row.customerName)
    if (!group) continue
    const key = dedupeKey(row)
    if (!key) continue
    let set = map.get(group)
    if (!set) {
      set = new Set<string>()
      map.set(group, set)
    }
    set.add(key)
  }
  const out = new Map<string, number>()
  for (const [group, set] of map.entries()) out.set(group, set.size)
  return out
}

function parseDateMs(raw?: string): number | null {
  if (!raw) return null
  const text = raw.trim().replace(/\//g, '-')
  if (!text) return null
  const m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2]) - 1
  const d = Number(m[3])
  const hh = Number(m[4] || 0)
  const mm = Number(m[5] || 0)
  const ss = Number(m[6] || 0)
  const dt = Date.UTC(y, mo, d, hh, mm, ss)
  return Number.isFinite(dt) ? dt : null
}

function computeAvgDaysByGroup(
  rows: ReadonlyArray<MonthlyEasyCaseRow>,
  startField: 'procCreateTime' | 'docDate',
  forceGroup?: string,
): Map<string, MonthlyAvgDays> {
  const buckets = new Map<string, [number[], number[], number[]]>()
  for (const row of rows) {
    const group = forceGroup ?? resolveMonthlyCustomerGroup(row.customerName)
    if (!group) continue
    const idx = typeIndex(row.applyType)
    if (idx === -1) continue
    const endMs = parseDateMs(row.backDate)
    const startMs = parseDateMs(row[startField])
    if (endMs === null || startMs === null) continue
    const diffDays = (endMs - startMs) / 86_400_000
    if (!Number.isFinite(diffDays) || diffDays < 0 || diffDays > 3650) continue
    let arr = buckets.get(group)
    if (!arr) {
      arr = [[], [], []]
      buckets.set(group, arr)
    }
    arr[idx].push(diffDays)
  }
  const out = new Map<string, MonthlyAvgDays>()
  const round1 = (vals: number[]): number | undefined =>
    vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : undefined
  for (const [group, [inv, um, des]] of buckets.entries()) {
    const avg: MonthlyAvgDays = {}
    const r0 = round1(inv)
    const r1 = round1(um)
    const r2 = round1(des)
    if (r0 !== undefined) avg.发明 = r0
    if (r1 !== undefined) avg.实用新型 = r1
    if (r2 !== undefined) avg.外观设计 = r2
    out.set(group, avg)
  }
  return out
}

function ensureCustomer(customers: Record<string, MonthlyCustomerMetrics>, name: string): MonthlyCustomerMetrics {
  if (!customers[name]) customers[name] = emptyMonthlyCustomerMetrics()
  return customers[name]
}

function noticeAsTypeRows(rows: ReadonlyArray<MonthlyEasyNoticeRow>) {
  return rows.map(r => ({
    caseId: r.caseId,
    caseVolume: r.caseVolume,
    customerName: r.customerName,
    applyType: r.applyTypeLabel,
  }))
}

/** 将从 EASY 网页接口拉取的原始数据集按 11 项校准口径聚合为 MonthlyReportPayload。 */
export function aggregateMonthlyEasyDatasets(
  month: string,
  datasets: MonthlyEasyDatasets,
  source = 'easy-web',
): MonthlyReportPayload {
  const customers: Record<string, MonthlyCustomerMetrics> = {}
  for (const entry of MONTHLY_CUSTOMER_CATALOG) {
    customers[entry.name] = emptyMonthlyCustomerMetrics()
  }

  for (const [g, t] of countByGroupAndType(datasets.apDone, true)) ensureCustomer(customers, g).申请 = t
  for (const [g, t] of countByGroupAndType(datasets.oaDone, false)) ensureCustomer(customers, g).OA = t
  for (const [g, t] of countByGroupAndType(noticeAsTypeRows(datasets.noticeReg), false)) ensureCustomer(customers, g).授权 = t
  for (const [g, t] of countByGroupAndType(noticeAsTypeRows(datasets.noticeRej), false)) ensureCustomer(customers, g).驳回 = t

  for (const [g, cnt] of countDistinctCases(datasets.noticeRev, false)) {
    ensureCustomer(customers, g).复审 = [cnt, 0, 0]
  }
  for (const [g, cnt] of countDistinctCases(datasets.pctCases, false)) {
    ensureCustomer(customers, g).PCT = [cnt, 0, 0]
  }
  for (const [g, cnt] of countDistinctCases(datasets.overseasCases, false)) {
    ensureCustomer(customers, g).海外 = [cnt, 0, 0]
  }

  // 美的集团授权使用「下证书」口径覆写
  const mideaCert = countByGroupAndType(datasets.mideaCertDone, false, '美的集团').get('美的集团')
  if (mideaCert) ensureCustomer(customers, '美的集团').授权 = mideaCert

  // 委案量（CN / WO / 涉外）
  const cnEntrust: MonthlyEasyCaseRow[] = []
  const woEntrust: MonthlyEasyCaseRow[] = []
  const otherEntrust: MonthlyEasyCaseRow[] = []
  for (const row of datasets.entrustAp) {
    if (isExcludedStatus(row.caseStatus)) continue
    const country = row.countryName.trim()
    if (country === '中国' || country.toUpperCase() === 'CN') {
      cnEntrust.push(row)
    } else if (country.includes('世界知识产权') || country.toUpperCase() === 'WO' || country.toUpperCase() === 'PCT') {
      woEntrust.push(row)
    } else if (country) {
      otherEntrust.push(row)
    }
  }
  for (const [g, t] of countByGroupAndType(cnEntrust, true)) {
    const m = ensureCustomer(customers, g)
    m.委CN = t
    m.委CN全 = t[0] + t[1] + t[2]
  }
  for (const [g, cnt] of countDistinctCases(woEntrust, true)) {
    const m = ensureCustomer(customers, g)
    m.委WO = [cnt, 0, 0]
    m.委WO全 = cnt
  }
  for (const [g, cnt] of countDistinctCases(otherEntrust, true)) {
    const m = ensureCustomer(customers, g)
    m.委涉外 = [cnt, 0, 0]
    m.委涉外全 = cnt
  }

  // 初稿平均时间
  for (const [g, avg] of computeAvgDaysByGroup(datasets.draftAp, 'procCreateTime')) {
    ensureCustomer(customers, g).撰写初稿 = avg
  }
  for (const [g, avg] of computeAvgDaysByGroup(datasets.replyOa, 'docDate')) {
    ensureCustomer(customers, g).答复初稿OA = avg
  }
  for (const [g, avg] of computeAvgDaysByGroup(datasets.replyRev, 'docDate')) {
    ensureCustomer(customers, g).答复初稿复审 = avg
  }

  // 阳光电源专用覆写（%阳光% 申请人过滤）
  if (datasets.sungrow) {
    const sg = datasets.sungrow
    const target = emptyMonthlyCustomerMetrics()
    target.申请 = countByGroupAndType(sg.apDone, true, '阳光电源').get('阳光电源') ?? [0, 0, 0]
    target.OA = countByGroupAndType(sg.oaDone, false, '阳光电源').get('阳光电源') ?? [0, 0, 0]
    target.授权 = countByGroupAndType(noticeAsTypeRows(sg.noticeReg), false, '阳光电源').get('阳光电源') ?? [0, 0, 0]
    target.驳回 = countByGroupAndType(noticeAsTypeRows(sg.noticeRej), false, '阳光电源').get('阳光电源') ?? [0, 0, 0]
    const revCnt = countDistinctCases(sg.noticeRev, false, '阳光电源').get('阳光电源') ?? 0
    const pctCnt = countDistinctCases(sg.pctCases, false, '阳光电源').get('阳光电源') ?? 0
    const ovCnt = countDistinctCases(sg.overseasCases, false, '阳光电源').get('阳光电源') ?? 0
    target.复审 = [revCnt, 0, 0]
    target.PCT = [pctCnt, 0, 0]
    target.海外 = [ovCnt, 0, 0]

    const sgCn: MonthlyEasyCaseRow[] = []
    const sgWo: MonthlyEasyCaseRow[] = []
    const sgOther: MonthlyEasyCaseRow[] = []
    for (const row of sg.entrustAp) {
      if (isExcludedStatus(row.caseStatus)) continue
      const c = row.countryName.trim()
      if (c === '中国' || c.toUpperCase() === 'CN') sgCn.push(row)
      else if (c.includes('世界知识产权') || c.toUpperCase() === 'WO' || c.toUpperCase() === 'PCT') sgWo.push(row)
      else if (c) sgOther.push(row)
    }
    target.委CN = countByGroupAndType(sgCn, true, '阳光电源').get('阳光电源') ?? [0, 0, 0]
    target.委CN全 = target.委CN[0] + target.委CN[1] + target.委CN[2]
    target.委WO全 = countDistinctCases(sgWo, true, '阳光电源').get('阳光电源') ?? 0
    target.委WO = [target.委WO全, 0, 0]
    target.委涉外全 = countDistinctCases(sgOther, true, '阳光电源').get('阳光电源') ?? 0
    target.委涉外 = [target.委涉外全, 0, 0]
    target.撰写初稿 = computeAvgDaysByGroup(sg.draftAp, 'procCreateTime', '阳光电源').get('阳光电源') ?? {}
    target.答复初稿OA = computeAvgDaysByGroup(sg.replyOa, 'docDate', '阳光电源').get('阳光电源') ?? {}
    target.答复初稿复审 = computeAvgDaysByGroup(sg.replyRev, 'docDate', '阳光电源').get('阳光电源') ?? {}
    customers['阳光电源'] = target
  }

  return {
    version: 1,
    month,
    generatedAt: new Date().toISOString(),
    source,
    customers,
  }
}

// ============================================================================
// Producer-Consumer Concurrent Streaming Pipeline + WAL Checkpoint Support
// ============================================================================

export type MonthlyEasyTaskStatus = 'pending' | 'running' | 'done' | 'failed' | 'aborted'
export type MonthlyEasyTaskLane = 'light' | 'heavy'

export type MonthlyEasyTaskKind =
  | 'apDone'
  | 'oaDone'
  | 'noticeReg'
  | 'mideaCertDone'
  | 'noticeRej'
  | 'noticeRev'
  | 'pctCases'
  | 'overseasCases'
  | 'entrustAp'
  | 'draftAp'
  | 'replyOa'
  | 'replyRev'
  | 'sgApDone'
  | 'sgOaDone'
  | 'sgNoticeReg'
  | 'sgNoticeRej'
  | 'sgNoticeRev'
  | 'sgPctCases'
  | 'sgOverseasCases'
  | 'sgEntrustAp'
  | 'sgDraftAp'
  | 'sgReplyOa'
  | 'sgReplyRev'

export interface MonthlyEasyTaskData {
  kind: MonthlyEasyTaskKind
  caseRows?: MonthlyEasyCaseRow[]
  noticeRows?: MonthlyEasyNoticeRow[]
}

export interface MonthlyEasyTaskSnapshot {
  key: string
  mode: CustomerMode
  label: string
  category: string
  lane: MonthlyEasyTaskLane
  status: MonthlyEasyTaskStatus
  pagesDone: number
  pagesTotal: number
  rowsFetched: number
  durationMs?: number
  error?: string
  authExpired?: boolean
}

export interface MonthlyEasyStreamUpdate {
  payload: MonthlyReportPayload
  tasks: MonthlyEasyTaskSnapshot[]
  datasetsByTask: Record<string, MonthlyEasyTaskData>
  doneTasks: number
  totalTasks: number
  failedTasks: number
  totalRowsFetched: number
  elapsedMs: number
  activeLabel: string
  wave: 1 | 2
  autoRecoveredCount: number
  retryingCount: number
  activeConcurrency?: Record<string, number>
}

export interface MonthlyEasyWalCheckpoint {
  version: 1
  month: string
  modes: CustomerMode[]
  updatedAt: string
  elapsedMs: number
  autoRecoveredCount: number
  tasks: MonthlyEasyTaskSnapshot[]
  datasetsByTask: Record<string, MonthlyEasyTaskData>
}

export interface FetchMonthlyEasyOptions {
  month: string
  modes: readonly CustomerMode[]
  onProgress?: (label: string, done: number, total: number) => void
  onStreamUpdate?: (update: MonthlyEasyStreamUpdate) => void
  existingDatasetsByTask?: Record<string, MonthlyEasyTaskData>
  onlyTaskKeys?: readonly string[]
  signal?: AbortSignal
  /** 仅测试注入用，默认走 createWorkflowBridge('monthly-report', mode)。 */
  bridgeFactory?: (mode: CustomerMode) => MessageBridge
  /** 仅测试注入用，自定义退避延迟数组。 */
  retryDelaysMs?: readonly number[]
  /** 仅测试注入用，自动容灾二轮补拉前冷却毫秒数（默认 2000ms）。 */
  cooldownMs?: number
}

/** 序列化 WAL 断点：将中断时的 running 任务归一为 pending，防止刷新后卡死。 */
export function serializeMonthlyWalCheckpoint(
  month: string,
  modes: readonly CustomerMode[],
  update: Pick<MonthlyEasyStreamUpdate, 'tasks' | 'datasetsByTask' | 'elapsedMs' | 'autoRecoveredCount'>,
): MonthlyEasyWalCheckpoint {
  const normalizedTasks: MonthlyEasyTaskSnapshot[] = update.tasks.map(t => ({
    ...t,
    status: t.status === 'running' ? 'pending' : t.status,
  }))
  const datasetsClone: Record<string, MonthlyEasyTaskData> = {}
  for (const [k, v] of Object.entries(update.datasetsByTask)) {
    datasetsClone[k] = {
      kind: v.kind,
      ...(v.caseRows ? { caseRows: [...v.caseRows] } : {}),
      ...(v.noticeRows ? { noticeRows: [...v.noticeRows] } : {}),
    }
  }
  return {
    version: 1,
    month,
    modes: modes.length ? [...modes] : ['large'],
    updatedAt: new Date().toISOString(),
    elapsedMs: update.elapsedMs,
    autoRecoveredCount: update.autoRecoveredCount,
    tasks: normalizedTasks,
    datasetsByTask: datasetsClone,
  }
}

/** 从 WAL 断点恢复 MonthlyReportPayload 与可续传的未完成任务 key 列表。 */
export function restoreMonthlyWalCheckpoint(raw: unknown): {
  checkpoint: MonthlyEasyWalCheckpoint
  payload: MonthlyReportPayload
  resumableKeys: string[]
} | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Partial<MonthlyEasyWalCheckpoint> & { forgotten?: boolean }
  if (rec.forgotten || rec.version !== 1 || typeof rec.month !== 'string' || !Array.isArray(rec.tasks) || !rec.datasetsByTask) {
    return null
  }
  const modes: CustomerMode[] = Array.isArray(rec.modes) && rec.modes.length
    ? rec.modes.filter((m): m is CustomerMode => m === 'large' || m === 'sme')
    : ['large']
  const tasks: MonthlyEasyTaskSnapshot[] = rec.tasks.map(t => ({
    ...t,
    status: t.status === 'running' ? 'pending' : t.status,
  }))
  const datasets = buildDatasetsFromTaskMap(rec.datasetsByTask)
  const sourceTag = `easy-web(${modes.map(m => (m === 'large' ? 'IPEasy-D' : 'IPEasy-X')).join('+')})`
  const payload = aggregateMonthlyEasyDatasets(rec.month, datasets, sourceTag)
  const resumableKeys = tasks.filter(t => t.status !== 'done').map(t => t.key)
  return {
    checkpoint: {
      version: 1,
      month: rec.month,
      modes,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
      elapsedMs: typeof rec.elapsedMs === 'number' ? rec.elapsedMs : 0,
      autoRecoveredCount: typeof rec.autoRecoveredCount === 'number' ? rec.autoRecoveredCount : 0,
      tasks,
      datasetsByTask: rec.datasetsByTask,
    },
    payload,
    resumableKeys,
  }
}

/** 按 taskKey 隔离的数据集映射幂等合成为聚合输入，支持局部重跑与双库合并。 */
export function buildDatasetsFromTaskMap(
  datasetsByTask: Readonly<Record<string, MonthlyEasyTaskData>>,
): MonthlyEasyDatasets {
  const merged: MonthlyEasyDatasets = {
    apDone: [],
    oaDone: [],
    noticeReg: [],
    mideaCertDone: [],
    noticeRej: [],
    noticeRev: [],
    pctCases: [],
    overseasCases: [],
    entrustAp: [],
    draftAp: [],
    replyOa: [],
    replyRev: [],
  }
  let sg: NonNullable<MonthlyEasyDatasets['sungrow']> | null = null
  const ensureSg = () => {
    if (!sg) {
      sg = {
        apDone: [],
        oaDone: [],
        noticeReg: [],
        noticeRej: [],
        noticeRev: [],
        pctCases: [],
        overseasCases: [],
        entrustAp: [],
        draftAp: [],
        replyOa: [],
        replyRev: [],
      }
    }
    return sg
  }

  for (const data of Object.values(datasetsByTask)) {
    const cRows = data.caseRows ?? []
    const nRows = data.noticeRows ?? []
    switch (data.kind) {
      case 'apDone': merged.apDone.push(...cRows); break
      case 'oaDone': merged.oaDone.push(...cRows); break
      case 'noticeReg': merged.noticeReg.push(...nRows); break
      case 'mideaCertDone': merged.mideaCertDone.push(...cRows); break
      case 'noticeRej': merged.noticeRej.push(...nRows); break
      case 'noticeRev': merged.noticeRev.push(...nRows); break
      case 'pctCases': merged.pctCases.push(...cRows); break
      case 'overseasCases': merged.overseasCases.push(...cRows); break
      case 'entrustAp': merged.entrustAp.push(...cRows); break
      case 'draftAp': merged.draftAp.push(...cRows); break
      case 'replyOa': merged.replyOa.push(...cRows); break
      case 'replyRev': merged.replyRev.push(...cRows); break
      case 'sgApDone': ensureSg().apDone.push(...cRows); break
      case 'sgOaDone': ensureSg().oaDone.push(...cRows); break
      case 'sgNoticeReg': ensureSg().noticeReg.push(...nRows); break
      case 'sgNoticeRej': ensureSg().noticeRej.push(...nRows); break
      case 'sgNoticeRev': ensureSg().noticeRev.push(...nRows); break
      case 'sgPctCases': ensureSg().pctCases.push(...cRows); break
      case 'sgOverseasCases': ensureSg().overseasCases.push(...cRows); break
      case 'sgEntrustAp': ensureSg().entrustAp.push(...cRows); break
      case 'sgDraftAp': ensureSg().draftAp.push(...cRows); break
      case 'sgReplyOa': ensureSg().replyOa.push(...cRows); break
      case 'sgReplyRev': ensureSg().replyRev.push(...cRows); break
    }
  }
  if (sg) merged.sungrow = sg
  return merged
}

interface MonthShard {
  id: 's1' | 's2' | 's3'
  tag: string
  start: string
  end: string
}

function monthRange(month: string): { start: string; end: string; shards: MonthShard[] } {
  const m = month.trim().match(/^(\d{4})-(\d{2})$/)
  if (!m) throw new Error(`月份格式无效：${month}`)
  const y = Number(m[1])
  const mo = Number(m[2])
  const lastDay = new Date(y, mo, 0).getDate()
  const ym = `${m[1]}-${m[2]}`
  return {
    start: `${ym}-01`,
    end: `${ym}-${String(lastDay).padStart(2, '0')}`,
    shards: [
      { id: 's1', tag: '上旬', start: `${ym}-01`, end: `${ym}-10` },
      { id: 's2', tag: '中旬', start: `${ym}-11`, end: `${ym}-20` },
      { id: 's3', tag: '下旬', start: `${ym}-21`, end: `${ym}-${String(lastDay).padStart(2, '0')}` },
    ],
  }
}

function findOptionValue(list: readonly TreeOption[], matcher: RegExp, fallback: string): string {
  return list.find(o => matcher.test(o.label))?.value ?? fallback
}

function findFileTypeIds(nodes: NoticeInitData['fileTypes'], matcher: RegExp, fallback: readonly string[]): string[] {
  const matched = nodes.filter(n => matcher.test(n.name)).map(n => n.id).filter(Boolean)
  return matched.length ? matched : [...fallback]
}

interface InstanceIds {
  inv: string
  um: string
  des: string
  bussCp: string
  bussPi: string
  bussPn: string
  procDone: string
  ctrlAp: string
  ctrlOa: string
  ctrlCert: string
  ctrlReqRev: string
  ctrlRevArg: string
  noticeReg: string[]
  noticeRej: string[]
  noticeRev: string[]
}

function toEasyCaseRow(row: PatentSearchRow): MonthlyEasyCaseRow {
  return {
    caseId: row.caseId || row.raw.case_id || '',
    caseVolume: row.caseVolume || row.raw.case_volume || '',
    customerName: row.raw.customer_name || '',
    applyType: row.applyType || row.raw.apply_type || '',
    caseStatus: row.caseStatus || row.raw.case_status || '',
    countryName: row.countryName || row.raw.country_name || row.raw.country || '',
    procCreateTime: row.raw.proc_create_time || '',
    backDate: row.raw.back_date || '',
    docDate: row.raw.doc_date || '',
  }
}

function toEasyNoticeRow(
  row: NoticeRow,
  applyTypeLabel: '发明' | '实用新型' | '外观设计' | '',
): MonthlyEasyNoticeRow {
  const str = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : ''
  return {
    caseId: str(row.case_id ?? row.caseId),
    caseVolume: str(row.case_volume ?? row.caseVolume),
    customerName: str(row.customer_name ?? row.customerName),
    applyTypeLabel,
  }
}

const PATENT_COLSEL =
  ';case_id;case_volume;customer_name;apply_type;country_name;case_status;business_type;ctrl_proc;proc_status;proc_create_time;back_date;doc_date;finish_date;app_date;'

const DEFAULT_RETRY_DELAYS_MS = [1000, 2500, 5000] as const

function isAuthExpiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /SESSION_EXPIRED|请先在\s*EASY|未登录|登录失效|重新登录/i.test(msg)
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new Error('请求已取消。'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('请求已取消。'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  signal?: AbortSignal,
  delaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (signal?.aborted) throw new Error('请求已取消。')
    try {
      return await fn(attempt)
    } catch (err) {
      lastErr = err
      // 仅当用户主动取消(signal.aborted)或会话失效时才立即终止；内部超时/REQUEST_ABORTED 必须继续退避重试
      if (signal?.aborted || isAuthExpiredError(err)) throw err
      if (attempt >= delaysMs.length) throw err
      const baseDelay = delaysMs[attempt]
      const jitter = baseDelay > 0 ? Math.floor(Math.random() * 250) : 0
      await sleepWithAbort(baseDelay + jitter, signal)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

interface Semaphore {
  run<T>(fn: () => Promise<T>): Promise<T>
  onTimeout(): void
  onSuccess(): void
  getLimit(): number
}

function createAdaptiveSemaphore(initialMax = 6, minLimit = 2): Semaphore {
  const maxLimit = Math.max(minLimit, initialMax)
  let currentLimit = maxLimit
  let active = 0
  let successStreak = 0
  const waiters: Array<() => void> = []

  const pump = () => {
    while (active < currentLimit && waiters.length > 0) {
      const next = waiters.shift()
      if (next) {
        active++
        next()
      }
    }
  }

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active < currentLimit) {
        active++
      } else {
        await new Promise<void>(resolve => waiters.push(resolve))
      }
      try {
        return await fn()
      } finally {
        active--
        pump()
      }
    },
    onTimeout() {
      successStreak = 0
      currentLimit = Math.max(minLimit, currentLimit - 2)
    },
    onSuccess() {
      successStreak++
      if (successStreak >= 4 && currentLimit < maxLimit) {
        currentLimit = Math.min(maxLimit, currentLimit + 1)
        successStreak = 0
        pump()
      }
    },
    getLimit() {
      return currentLimit
    },
  }
}

async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!items.length) return
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let cursor = 0
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      if (signal?.aborted) return
      const idx = cursor++
      if (idx >= items.length) return
      await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
}

async function loadInstanceIds(
  bridge: MessageBridge,
  originSem: Semaphore,
  delaysMs: readonly number[],
  signal?: AbortSignal,
): Promise<InstanceIds> {
  const [patRes, noticeRes] = await Promise.all([
    retryWithBackoff(() => originSem.run(() => bridge.request({ type: MessageType.LoadPatentInit }, signal)), signal, delaysMs),
    retryWithBackoff(() => originSem.run(() => bridge.request({ type: MessageType.LoadNoticeInit }, signal)), signal, delaysMs),
  ])
  const pat: PatentInitData | null =
    patRes.type === MessageType.LoadPatentInitResult && patRes.payload.ok ? patRes.payload.data : null
  const notice: NoticeInitData | null =
    noticeRes.type === MessageType.LoadNoticeInitResult && noticeRes.payload.ok ? noticeRes.payload.data : null

  if (patRes.type === MessageType.LoadPatentInitResult && !patRes.payload.ok && patRes.payload.error.code === 'SESSION_EXPIRED') {
    throw new Error(`SESSION_EXPIRED: ${patRes.payload.error.message}`)
  }
  if (noticeRes.type === MessageType.LoadNoticeInitResult && !noticeRes.payload.ok && noticeRes.payload.error.code === 'SESSION_EXPIRED') {
    throw new Error(`SESSION_EXPIRED: ${noticeRes.payload.error.message}`)
  }

  return {
    inv: pat ? findOptionValue(pat.applyTypes, /^发明$/, DEFAULT_GUIDS.inv) : DEFAULT_GUIDS.inv,
    um: pat ? findOptionValue(pat.applyTypes, /^实用新型$/, DEFAULT_GUIDS.um) : DEFAULT_GUIDS.um,
    des: pat ? findOptionValue(pat.applyTypes, /^外观设计$/, DEFAULT_GUIDS.des) : DEFAULT_GUIDS.des,
    bussCp: pat ? findOptionValue(pat.bussTypes, /普通新申请/, DEFAULT_GUIDS.bussCp) : DEFAULT_GUIDS.bussCp,
    bussPi: pat ? findOptionValue(pat.bussTypes, /PCT国际阶段/, DEFAULT_GUIDS.bussPi) : DEFAULT_GUIDS.bussPi,
    bussPn: pat ? findOptionValue(pat.bussTypes, /PCT案件进入国家阶段/, DEFAULT_GUIDS.bussPn) : DEFAULT_GUIDS.bussPn,
    procDone: pat ? findOptionValue(pat.procStatuses, /^完成$/, DEFAULT_GUIDS.procStatusDone) : DEFAULT_GUIDS.procStatusDone,
    ctrlAp: pat ? findOptionValue(pat.ctrlProcs, /^新申请$/, DEFAULT_GUIDS.ctrlAp) : DEFAULT_GUIDS.ctrlAp,
    ctrlOa: pat ? findOptionValue(pat.ctrlProcs, /^处理审查意见$/, DEFAULT_GUIDS.ctrlOa) : DEFAULT_GUIDS.ctrlOa,
    ctrlCert: pat ? findOptionValue(pat.ctrlProcs, /^取得证书$/, DEFAULT_GUIDS.ctrlCert) : DEFAULT_GUIDS.ctrlCert,
    ctrlReqRev: pat ? findOptionValue(pat.ctrlProcs, /^请求复审$/, DEFAULT_GUIDS.ctrlReqRev) : DEFAULT_GUIDS.ctrlReqRev,
    ctrlRevArg: pat ? findOptionValue(pat.ctrlProcs, /^复审意见陈述$/, DEFAULT_GUIDS.ctrlRevArg) : DEFAULT_GUIDS.ctrlRevArg,
    noticeReg: notice ? findFileTypeIds(notice.fileTypes, /办理登记手续通知书/, DEFAULT_GUIDS.noticeReg) : [...DEFAULT_GUIDS.noticeReg],
    noticeRej: notice ? findFileTypeIds(notice.fileTypes, /驳回决定/, DEFAULT_GUIDS.noticeRej) : [...DEFAULT_GUIDS.noticeRej],
    noticeRev: notice ? findFileTypeIds(notice.fileTypes, /复审请求受理通知书/, DEFAULT_GUIDS.noticeRev) : [...DEFAULT_GUIDS.noticeRev],
  }
}

interface StreamFetchPolicy {
  originSem: Semaphore
  baseTimeoutMs: FileSearchTimeoutMs
  pageConcurrency: number
  delaysMs: readonly number[]
}

async function fetchPatentPagesStreaming(
  bridge: MessageBridge,
  baseQuery: Omit<PatentSearchQuery, 'pageIndex' | 'pageSize'>,
  policy: StreamFetchPolicy,
  onPage: (rawRows: PatentSearchRow[], pagesDone: number, pagesTotal: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const fetchPage = async (pageIndex: number) => {
    return retryWithBackoff(
      async (attempt) => {
        const timeoutMs: FileSearchTimeoutMs = attempt > 0 || policy.baseTimeoutMs === 120_000 ? 120_000 : 60_000
        const res = await policy.originSem.run(() => bridge.request({
          type: MessageType.SearchPatent,
          payload: {
            query: {
              ...baseQuery,
              pageIndex,
              pageSize: 100,
              colsel: PATENT_COLSEL,
              is_first: true,
            },
            // 必须为 true，防止 client.ts searchPatents 单槽序列号互相取消导致「旧查询已取消」
            batch: true,
            timeoutMs,
          },
        }, signal))
        if (res.type !== MessageType.SearchPatentResult) {
          throw new Error(res.type === MessageType.Error ? res.payload.message : '专利查询失败')
        }
        if (!res.payload.ok) {
          const code = res.payload.error.code
          if (code === 'REQUEST_TIMEOUT' || code === 'REQUEST_ABORTED') {
            policy.originSem.onTimeout()
          }
          throw new Error(`${code === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED: ' : ''}${res.payload.error.message || '专利查询失败'}`)
        }
        policy.originSem.onSuccess()
        return res.payload.data
      },
      signal,
      policy.delaysMs,
    )
  }

  const first = await fetchPage(1)
  const totalPages = Math.max(1, Math.ceil(first.total / 100))
  let pagesDone = 1
  onPage(first.rows, pagesDone, totalPages)
  if (totalPages <= 1) return

  const restPages = Array.from({ length: totalPages - 1 }, (_, i) => i + 2)
  await runBoundedPool(
    restPages,
    policy.pageConcurrency,
    async (pageIndex) => {
      const data = await fetchPage(pageIndex)
      pagesDone++
      onPage(data.rows, pagesDone, totalPages)
    },
    signal,
  )
}

async function fetchNoticePagesStreaming(
  bridge: MessageBridge,
  partial: Partial<NoticeImportQuery>,
  policy: StreamFetchPolicy,
  onPage: (rawRows: NoticeRow[], pagesDone: number, pagesTotal: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const fetchPage = async (status: '0' | '1', pageIndex: number) => {
    return retryWithBackoff(
      async (attempt) => {
        const timeoutMs: FileSearchTimeoutMs = attempt > 0 || policy.baseTimeoutMs === 120_000 ? 120_000 : 60_000
        const query: NoticeSearchRequest = {
          tab: 'import',
          query: {
            case_volume: '',
            is_fuzzy_query_case_volume: false,
            post_date_s: '',
            post_date_e: '',
            filedesc: '',
            status,
            customer_name: '',
            customer_code: '',
            introducer: '',
            sales_help: '',
            applicant_name: '',
            apply_type: '',
            orderby: 'FaWenRQ',
            agency_id: '',
            app_no: '',
            flow_direction: '',
            assayer: '',
            xiazairq_s: '',
            xiazairq_e: '',
            app_area_name: '',
            branch_dept_id: '',
            is_speed_checkd: '',
            customer_country: '',
            apply_tags_id: '',
            hearing_the_case: '',
            is_hz_interfice: false,
            files_is_case: '',
            update_time_s: '',
            update_time_e: '',
            update_time_shmm: '',
            update_time_ehmm: '',
            ...partial,
            pageIndex,
            pageSize: 200,
          },
          timeoutMs,
        }
        const res = await policy.originSem.run(() => bridge.request({ type: MessageType.SearchNotice, payload: query }, signal))
        if (res.type !== MessageType.SearchNoticeResult) {
          throw new Error(res.type === MessageType.Error ? res.payload.message : '来文查询失败')
        }
        if (!res.payload.ok) {
          const code = res.payload.error.code
          if (code === 'REQUEST_TIMEOUT' || code === 'REQUEST_ABORTED') {
            policy.originSem.onTimeout()
          }
          throw new Error(`${code === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED: ' : ''}${res.payload.error.message || '来文查询失败'}`)
        }
        policy.originSem.onSuccess()
        return res.payload.data
      },
      signal,
      policy.delaysMs,
    )
  }

  const [firstDone, firstTodo] = await Promise.all([fetchPage('1', 1), fetchPage('0', 1)])
  const pagesDone1 = Math.max(1, Math.ceil(firstDone.total / 200))
  const pagesDone0 = Math.max(1, Math.ceil(firstTodo.total / 200))
  const totalPages = pagesDone1 + pagesDone0
  let pagesDone = 2
  onPage([...firstDone.rows, ...firstTodo.rows], pagesDone, totalPages)

  const extraPages: Array<{ status: '0' | '1'; pageIndex: number }> = []
  for (let p = 2; p <= pagesDone1; p++) extraPages.push({ status: '1', pageIndex: p })
  for (let p = 2; p <= pagesDone0; p++) extraPages.push({ status: '0', pageIndex: p })
  if (!extraPages.length) return

  await runBoundedPool(
    extraPages,
    policy.pageConcurrency,
    async (item) => {
      const data = await fetchPage(item.status, item.pageIndex)
      pagesDone++
      onPage(data.rows, pagesDone, totalPages)
    },
    signal,
  )
}

interface RawConsumerChunk {
  kind: MonthlyEasyTaskKind
  applyTypeLabel?: '发明' | '实用新型' | '外观设计' | ''
  rawCaseRows?: PatentSearchRow[]
  rawNoticeRows?: NoticeRow[]
}

interface TaskSpec {
  key: string
  mode: CustomerMode
  label: string
  category: string
  lane: MonthlyEasyTaskLane
  kind: MonthlyEasyTaskKind
  run: (
    ids: InstanceIds,
    bridge: MessageBridge,
    policy: StreamFetchPolicy,
    onChunk: (chunk: RawConsumerChunk, pagesDone: number, pagesTotal: number) => void,
    signal?: AbortSignal,
  ) => Promise<void>
}

function buildInstanceTaskSpecs(
  mode: CustomerMode,
  start: string,
  end: string,
  shards: readonly MonthShard[],
): TaskSpec[] {
  const poolShort = mode === 'large' ? 'D' : 'X'
  const patentBase = (fields: Record<string, string>, isProc = true): Omit<PatentSearchQuery, 'pageIndex' | 'pageSize'> => ({
    is_proc: isProc,
    fields: { case_type: PATENT_CASE_TYPE_ID, ...fields },
    checks: isProc ? { is_proc: true } : {},
  })

  const makeNoticeTask = (
    suffix: string,
    label: string,
    category: string,
    kind: MonthlyEasyTaskKind,
    applyTypeLabel: '发明' | '实用新型' | '外观设计' | '',
    buildPartial: (ids: InstanceIds) => Partial<NoticeImportQuery>,
  ): TaskSpec => ({
    key: `${mode}:${suffix}`,
    mode,
    label: `[${poolShort}] ${label}`,
    category,
    lane: 'light',
    kind,
    run: async (ids, bridge, policy, onChunk, signal) => {
      await fetchNoticePagesStreaming(
        bridge,
        buildPartial(ids),
        policy,
        (rawRows, pagesDone, pagesTotal) => onChunk({ kind, applyTypeLabel, rawNoticeRows: rawRows }, pagesDone, pagesTotal),
        signal,
      )
    },
  })

  const makePatentTask = (
    suffix: string,
    label: string,
    category: string,
    lane: MonthlyEasyTaskLane,
    kind: MonthlyEasyTaskKind,
    buildQuery: (ids: InstanceIds) => Omit<PatentSearchQuery, 'pageIndex' | 'pageSize'>,
  ): TaskSpec => ({
    key: `${mode}:${suffix}`,
    mode,
    label: `[${poolShort}] ${label}`,
    category,
    lane,
    kind,
    run: async (ids, bridge, policy, onChunk, signal) => {
      await fetchPatentPagesStreaming(
        bridge,
        buildQuery(ids),
        policy,
        (rawRows, pagesDone, pagesTotal) => onChunk({ kind, rawCaseRows: rawRows }, pagesDone, pagesTotal),
        signal,
      )
    },
  })

  const makeShardedHeavyTasks = (
    baseKey: string,
    baseLabel: string,
    category: string,
    kind: MonthlyEasyTaskKind,
    buildShardQuery: (ids: InstanceIds, shard: MonthShard) => Omit<PatentSearchQuery, 'pageIndex' | 'pageSize'>,
  ): TaskSpec[] =>
    shards.map(shard =>
      makePatentTask(
        `${baseKey}:${shard.id}`,
        `${baseLabel}·${shard.tag}`,
        category,
        'heavy',
        kind,
        ids => buildShardQuery(ids, shard),
      ),
    )

  // 轻任务优先：官文、PCT/海外、美の下证书、复审均值
  const specs: TaskSpec[] = [
    makeNoticeTask('noticeReg:inv', '授权登记·发明', '授权登记', 'noticeReg', '发明', ids => ({ filedesc: ids.noticeReg.join(','), post_date_s: start, post_date_e: end, apply_type: ids.inv })),
    makeNoticeTask('noticeReg:um', '授权登记·实用', '授权登记', 'noticeReg', '实用新型', ids => ({ filedesc: ids.noticeReg.join(','), post_date_s: start, post_date_e: end, apply_type: ids.um })),
    makeNoticeTask('noticeReg:des', '授权登记·外观', '授权登记', 'noticeReg', '外观设计', ids => ({ filedesc: ids.noticeReg.join(','), post_date_s: start, post_date_e: end, apply_type: ids.des })),
    makeNoticeTask('noticeRej:inv', '驳回官文·发明', '驳回量', 'noticeRej', '发明', ids => ({ filedesc: ids.noticeRej.join(','), post_date_s: start, post_date_e: end, apply_type: ids.inv })),
    makeNoticeTask('noticeRej:um', '驳回官文·实用', '驳回量', 'noticeRej', '实用新型', ids => ({ filedesc: ids.noticeRej.join(','), post_date_s: start, post_date_e: end, apply_type: ids.um })),
    makeNoticeTask('noticeRej:des', '驳回官文·外观', '驳回量', 'noticeRej', '外观设计', ids => ({ filedesc: ids.noticeRej.join(','), post_date_s: start, post_date_e: end, apply_type: ids.des })),
    makeNoticeTask('noticeRev', '复审受理官文', '复审', 'noticeRev', '', ids => ({ filedesc: ids.noticeRev.join(','), post_date_s: start, post_date_e: end })),
    makePatentTask('pctCases', 'PCT国际阶段', 'PCT', 'light', 'pctCases', ids => patentBase({ business_type: ids.bussPi, app_date_start: start, app_date_end: end }, false)),
    makePatentTask('overseasCases', '海外/进国家', '海外', 'light', 'overseasCases', ids => patentBase({ business_type: ids.bussPn, app_date_start: start, app_date_end: end }, false)),
    makePatentTask('replyRev', '复审答复均值', '答复均值', 'light', 'replyRev', ids => patentBase({ i_ctrl_proc: `${ids.ctrlReqRev},${ids.ctrlRevArg}`, back_date_start: start, back_date_end: end })),
  ]

  if (mode === 'large') {
    specs.push(
      makePatentTask('mideaCertDone', '美的下证书', '授权(下证书)', 'light', 'mideaCertDone', ids =>
        patentBase({ customer: '美的', country: 'CN', business_type: ids.bussCp, i_ctrl_proc: ids.ctrlCert, finish_date_start: start, finish_date_end: end })),
      makeNoticeTask('sgNoticeReg:inv', '阳光授权·发明', '阳光电源', 'sgNoticeReg', '发明', ids => ({ applicant_name: '阳光', filedesc: ids.noticeReg.join(','), post_date_s: start, post_date_e: end, apply_type: ids.inv })),
      makeNoticeTask('sgNoticeReg:um', '阳光授权·实用', '阳光电源', 'sgNoticeReg', '实用新型', ids => ({ applicant_name: '阳光', filedesc: ids.noticeReg.join(','), post_date_s: start, post_date_e: end, apply_type: ids.um })),
      makeNoticeTask('sgNoticeReg:des', '阳光授权·外观', '阳光电源', 'sgNoticeReg', '外观设计', ids => ({ applicant_name: '阳光', filedesc: ids.noticeReg.join(','), post_date_s: start, post_date_e: end, apply_type: ids.des })),
      makeNoticeTask('sgNoticeRej:inv', '阳光驳回·发明', '阳光电源', 'sgNoticeRej', '发明', ids => ({ applicant_name: '阳光', filedesc: ids.noticeRej.join(','), post_date_s: start, post_date_e: end, apply_type: ids.inv })),
      makeNoticeTask('sgNoticeRej:um', '阳光驳回·实用', '阳光电源', 'sgNoticeRej', '实用新型', ids => ({ applicant_name: '阳光', filedesc: ids.noticeRej.join(','), post_date_s: start, post_date_e: end, apply_type: ids.um })),
      makeNoticeTask('sgNoticeRej:des', '阳光驳回·外观', '阳光电源', 'sgNoticeRej', '外观设计', ids => ({ applicant_name: '阳光', filedesc: ids.noticeRej.join(','), post_date_s: start, post_date_e: end, apply_type: ids.des })),
      makeNoticeTask('sgNoticeRev', '阳光复审受理', '阳光电源', 'sgNoticeRev', '', ids => ({ applicant_name: '阳光', filedesc: ids.noticeRev.join(','), post_date_s: start, post_date_e: end })),
      makePatentTask('sgPctCases', '阳光PCT', '阳光电源', 'light', 'sgPctCases', ids => patentBase({ applicant: '阳光', business_type: ids.bussPi, app_date_start: start, app_date_end: end }, false)),
      makePatentTask('sgOverseasCases', '阳光海外', '阳光电源', 'light', 'sgOverseasCases', ids => patentBase({ applicant: '阳光', business_type: ids.bussPn, app_date_start: start, app_date_end: end }, false)),
      makePatentTask('sgApDone', '阳光申请量', '阳光电源', 'light', 'sgApDone', ids => patentBase({ applicant: '阳光', country: 'CN', i_ctrl_proc: ids.ctrlAp, proc_status: ids.procDone, finish_date_start: start, finish_date_end: end })),
      makePatentTask('sgOaDone', '阳光OA答复', '阳光电源', 'light', 'sgOaDone', ids => patentBase({ applicant: '阳光', country: 'CN', i_ctrl_proc: ids.ctrlOa, finish_date_start: start, finish_date_end: end })),
      makePatentTask('sgEntrustAp', '阳光委案', '阳光电源', 'light', 'sgEntrustAp', ids => patentBase({ applicant: '阳光', i_ctrl_proc: ids.ctrlAp, proc_create_time_start: start, proc_create_time_end: end })),
      makePatentTask('sgDraftAp', '阳光撰写均值', '阳光电源', 'light', 'sgDraftAp', ids => patentBase({ applicant: '阳光', i_ctrl_proc: ids.ctrlAp, back_date_start: start, back_date_end: end })),
      makePatentTask('sgReplyOa', '阳光OA均值', '阳光电源', 'light', 'sgReplyOa', ids => patentBase({ applicant: '阳光', i_ctrl_proc: ids.ctrlOa, back_date_start: start, back_date_end: end })),
      makePatentTask('sgReplyRev', '阳光复审均值', '阳光电源', 'light', 'sgReplyRev', ids => patentBase({ applicant: '阳光', i_ctrl_proc: `${ids.ctrlReqRev},${ids.ctrlRevArg}`, back_date_start: start, back_date_end: end })),
    )
  }

  // 重型全库 ICSearchList：按上/中/下旬 3 切片，消除深度分页退化与 socket 队头阻塞
  specs.push(
    ...makeShardedHeavyTasks('apDone', '国内申请量', '申请量', 'apDone', (ids, shard) =>
      patentBase({ country: 'CN', i_ctrl_proc: ids.ctrlAp, proc_status: ids.procDone, finish_date_start: shard.start, finish_date_end: shard.end })),
    ...makeShardedHeavyTasks('oaDone', 'OA答复量', 'OA答复', 'oaDone', (ids, shard) =>
      patentBase({ country: 'CN', i_ctrl_proc: ids.ctrlOa, finish_date_start: shard.start, finish_date_end: shard.end })),
    ...makeShardedHeavyTasks('entrustAp', '新申请委案', '委案量', 'entrustAp', (ids, shard) =>
      patentBase({ i_ctrl_proc: ids.ctrlAp, proc_create_time_start: shard.start, proc_create_time_end: shard.end })),
    ...makeShardedHeavyTasks('draftAp', '撰写初稿均值', '撰写均值', 'draftAp', (ids, shard) =>
      patentBase({ i_ctrl_proc: ids.ctrlAp, back_date_start: shard.start, back_date_end: shard.end })),
    ...makeShardedHeavyTasks('replyOa', 'OA答复均值', '答复均值', 'replyOa', (ids, shard) =>
      patentBase({ i_ctrl_proc: ids.ctrlOa, back_date_start: shard.start, back_date_end: shard.end })),
  )

  return specs
}

/** 双库并发生产者-消费者流式取数管线：源级信号量限流 + 旬分片 + 二轮自动容灾补拉。 */
export async function runMonthlyEasyPipeline(
  options: FetchMonthlyEasyOptions,
): Promise<MonthlyEasyStreamUpdate> {
  const startedAt = Date.now()
  const modes: CustomerMode[] = options.modes.length ? [...new Set(options.modes)] : ['large']
  const { start, end, shards } = monthRange(options.month)
  const sourceTag = `easy-web(${modes.map(m => (m === 'large' ? 'IPEasy-D' : 'IPEasy-X')).join('+')})`
  const bridgeFactory = options.bridgeFactory ?? ((m: CustomerMode) => createWorkflowBridge('monthly-report', m))
  const delaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const cooldownMs = options.cooldownMs ?? 2000

  const allSpecs = modes.flatMap(m => buildInstanceTaskSpecs(m, start, end, shards))
  const onlySet = options.onlyTaskKeys?.length ? new Set(options.onlyTaskKeys) : null
  const activeSpecs = onlySet ? allSpecs.filter(s => onlySet.has(s.key)) : allSpecs

  const datasetsByTask: Record<string, MonthlyEasyTaskData> = {}
  if (options.existingDatasetsByTask) {
    for (const [k, v] of Object.entries(options.existingDatasetsByTask)) {
      if (onlySet && onlySet.has(k)) continue
      datasetsByTask[k] = {
        kind: v.kind,
        ...(v.caseRows ? { caseRows: [...v.caseRows] } : {}),
        ...(v.noticeRows ? { noticeRows: [...v.noticeRows] } : {}),
      }
    }
  }

  const snapshots = new Map<string, MonthlyEasyTaskSnapshot>()
  for (const spec of allSpecs) {
    const preserved = onlySet && !onlySet.has(spec.key) ? datasetsByTask[spec.key] : undefined
    const preservedRows = (preserved?.caseRows?.length ?? 0) + (preserved?.noticeRows?.length ?? 0)
    snapshots.set(spec.key, {
      key: spec.key,
      mode: spec.mode,
      label: spec.label,
      category: spec.category,
      lane: spec.lane,
      status: onlySet && !onlySet.has(spec.key) ? 'done' : 'pending',
      pagesDone: onlySet && !onlySet.has(spec.key) ? 1 : 0,
      pagesTotal: 1,
      rowsFetched: preservedRows,
    })
  }

  let activeLabel = '初始化双库字典…'
  let wave: 1 | 2 = 1
  let autoRecoveredCount = 0
  let retryingCount = 0
  let lastEmitAt = 0
  let pendingTimer: ReturnType<typeof setTimeout> | null = null

  const originSemaphores = new Map<CustomerMode, Semaphore>()
  const bridges = new Map<CustomerMode, MessageBridge>()
  const instanceIdsMap = new Map<CustomerMode, InstanceIds>()
  const poolAuthExpiredMap = new Map<CustomerMode, { expired: boolean; message: string }>()

  for (const mode of modes) {
    // 双系统各打满 6 并发连接 + AIMD 自适应降压/回升
    originSemaphores.set(mode, createAdaptiveSemaphore(6, 2))
    bridges.set(mode, bridgeFactory(mode))
    poolAuthExpiredMap.set(mode, { expired: false, message: '会话已失效，请重新登录' })
  }

  const buildUpdate = (): MonthlyEasyStreamUpdate => {
    const tasks = allSpecs.map(s => ({ ...snapshots.get(s.key)! }))
    const doneTasks = tasks.filter(t => t.status === 'done').length
    const failedTasks = tasks.filter(t => t.status === 'failed').length
    const totalRowsFetched = tasks.reduce((sum, t) => sum + t.rowsFetched, 0)
    const datasets = buildDatasetsFromTaskMap(datasetsByTask)
    const payload = aggregateMonthlyEasyDatasets(options.month, datasets, sourceTag)
    const activeConcurrency: Record<string, number> = {}
    for (const [m, sem] of originSemaphores.entries()) {
      activeConcurrency[m] = sem.getLimit()
    }
    return {
      payload,
      tasks,
      datasetsByTask,
      doneTasks,
      totalTasks: tasks.length,
      failedTasks,
      totalRowsFetched,
      elapsedMs: Date.now() - startedAt,
      activeLabel,
      wave,
      autoRecoveredCount,
      retryingCount,
      activeConcurrency,
    }
  }

  const flushEmit = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      pendingTimer = null
    }
    lastEmitAt = Date.now()
    const update = buildUpdate()
    options.onProgress?.(update.activeLabel, update.doneTasks + update.failedTasks, update.totalTasks)
    options.onStreamUpdate?.(update)
  }

  const scheduleEmit = (force = false) => {
    if (force) {
      flushEmit()
      return
    }
    const now = Date.now()
    if (now - lastEmitAt >= 220) {
      flushEmit()
      return
    }
    if (!pendingTimer) {
      pendingTimer = setTimeout(() => {
        flushEmit()
      }, 220 - (now - lastEmitAt))
    }
  }

  // 真正解耦的异步 Consumer 队列：Producer 只管入队原始响应，宏任务批量解析并入账 datasetsByTask
  interface QueuedChunk {
    taskKey: string
    label: string
    isWave2: boolean
    pagesDone: number
    pagesTotal: number
    chunk: RawConsumerChunk
  }
  const pendingQueue: QueuedChunk[] = []
  let consumerScheduled = false
  let consumerDraining = false
  const drainWaiters: Array<() => void> = []

  const processConsumerBatch = () => {
    consumerScheduled = false
    consumerDraining = true
    try {
      const batch = pendingQueue.splice(0, pendingQueue.length)
      for (const item of batch) {
        const { taskKey, label, isWave2, pagesDone, pagesTotal, chunk } = item
        const existing = datasetsByTask[taskKey] ?? {
          kind: chunk.kind,
          ...(chunk.rawNoticeRows ? { noticeRows: [] } : { caseRows: [] }),
        }
        if (chunk.rawCaseRows?.length) {
          existing.caseRows = existing.caseRows ?? []
          for (const r of chunk.rawCaseRows) existing.caseRows.push(toEasyCaseRow(r))
        }
        if (chunk.rawNoticeRows?.length) {
          existing.noticeRows = existing.noticeRows ?? []
          const lbl = chunk.applyTypeLabel ?? ''
          for (const r of chunk.rawNoticeRows) existing.noticeRows.push(toEasyNoticeRow(r, lbl))
        }
        datasetsByTask[taskKey] = existing
        const snap = snapshots.get(taskKey)
        if (snap) {
          snap.pagesDone = pagesDone
          snap.pagesTotal = pagesTotal
          snap.rowsFetched = (existing.caseRows?.length ?? 0) + (existing.noticeRows?.length ?? 0)
          activeLabel = `${isWave2 ? '[容灾补拉] ' : ''}${label} (${pagesDone}/${pagesTotal} 页 · ${snap.rowsFetched} 条)`
        }
      }
      if (batch.length > 0) scheduleEmit(false)
    } finally {
      consumerDraining = false
      if (pendingQueue.length > 0) {
        consumerScheduled = true
        setTimeout(processConsumerBatch, 0)
      } else {
        while (drainWaiters.length > 0) {
          const w = drainWaiters.shift()
          if (w) w()
        }
      }
    }
  }

  const enqueueChunk = (item: QueuedChunk) => {
    pendingQueue.push(item)
    if (!consumerScheduled && !consumerDraining) {
      consumerScheduled = true
      setTimeout(processConsumerBatch, 0)
    }
  }

  const drainConsumer = (): Promise<void> => {
    if (pendingQueue.length === 0 && !consumerScheduled && !consumerDraining) {
      return Promise.resolve()
    }
    return new Promise<void>(resolve => drainWaiters.push(resolve))
  }

  scheduleEmit(true)

  const runTask = async (
    spec: TaskSpec,
    policy: StreamFetchPolicy,
    isWave2: boolean,
  ): Promise<void> => {
    const snap = snapshots.get(spec.key)!
    if (options.signal?.aborted) {
      snap.status = 'aborted'
      snap.error = '已取消'
      return
    }
    const authState = poolAuthExpiredMap.get(spec.mode)!
    if (authState.expired) {
      snap.status = 'failed'
      snap.authExpired = true
      snap.error = authState.message
      scheduleEmit(false)
      return
    }

    const ids = instanceIdsMap.get(spec.mode)
    if (!ids) return

    const taskStart = Date.now()
    snap.status = 'running'
    snap.error = undefined
    activeLabel = isWave2 ? `[容灾补拉] ${spec.label}` : `${spec.label} (拉取第 1 页…)`
    scheduleEmit(false)

    try {
      await spec.run(
        ids,
        bridges.get(spec.mode)!,
        policy,
        (chunk, pagesDone, pagesTotal) => {
          enqueueChunk({
            taskKey: spec.key,
            label: spec.label,
            isWave2,
            pagesDone,
            pagesTotal,
            chunk,
          })
        },
        options.signal,
      )
      await drainConsumer()
      if (!datasetsByTask[spec.key]) {
        datasetsByTask[spec.key] = {
          kind: spec.kind,
          ...(spec.kind.includes('Notice') || spec.kind.startsWith('notice') ? { noticeRows: [] } : { caseRows: [] }),
        }
      }
      snap.status = 'done'
      snap.durationMs = Date.now() - taskStart
      if (isWave2) autoRecoveredCount++
      scheduleEmit(true)
    } catch (err) {
      await drainConsumer()
      const msg = err instanceof Error ? err.message : String(err)
      if (options.signal?.aborted) {
        snap.status = 'aborted'
        snap.error = '已取消'
      } else {
        snap.status = 'failed'
        snap.error = msg
        if (isAuthExpiredError(err)) {
          snap.authExpired = true
          authState.expired = true
          authState.message = msg
        }
      }
      snap.durationMs = Date.now() - taskStart
      scheduleEmit(true)
    }
  }

  // Wave 1：双池并行加载字典 -> 同一 6 并发优先级队列（消除轻重屏障，轻任务先发、重分片零空窗补位）
  await Promise.all(
    modes.map(async (mode) => {
      const poolSpecs = activeSpecs.filter(s => s.mode === mode)
      if (!poolSpecs.length) return
      const originSem = originSemaphores.get(mode)!
      const bridge = bridges.get(mode)!
      const authState = poolAuthExpiredMap.get(mode)!

      try {
        activeLabel = `${mode === 'large' ? '大客户池' : '中小客户池'} · 加载系统字典`
        scheduleEmit(false)
        const ids = await loadInstanceIds(bridge, originSem, delaysMs, options.signal)
        instanceIdsMap.set(mode, ids)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const auth = isAuthExpiredError(err)
        const aborted = Boolean(options.signal?.aborted)
        if (auth) {
          authState.expired = true
          authState.message = msg
        }
        for (const spec of poolSpecs) {
          const snap = snapshots.get(spec.key)!
          snap.status = aborted ? 'aborted' : 'failed'
          snap.error = aborted ? '已取消' : msg
          if (auth) snap.authExpired = true
        }
        scheduleEmit(true)
        return
      }

      await runBoundedPool(
        poolSpecs,
        6,
        spec => runTask(
          spec,
          {
            originSem,
            baseTimeoutMs: spec.lane === 'heavy' ? 120_000 : 60_000,
            pageConcurrency: 2,
            delaysMs,
          },
          false,
        ),
        options.signal,
      )
    }),
  )
  await drainConsumer()

  // Wave 2：自动冷却二轮单线程容灾补拉（仅针对非鉴权失效、非用户取消的失败任务）
  if (!options.signal?.aborted) {
    const wave2Specs = activeSpecs.filter(s => {
      const snap = snapshots.get(s.key)!
      return snap.status === 'failed' && !snap.authExpired && instanceIdsMap.has(s.mode)
    })

    if (wave2Specs.length > 0) {
      wave = 2
      retryingCount = wave2Specs.length
      activeLabel = `冷却缓冲中，准备自动容灾补拉 ${wave2Specs.length} 项…`
      scheduleEmit(true)
      try {
        await sleepWithAbort(cooldownMs, options.signal)
      } catch {
        // aborted during cooldown
      }

      if (!options.signal?.aborted) {
        const wave2Delays = delaysMs.slice(0, 2)
        await Promise.all(
          modes.map(async (mode) => {
            const modeWave2 = wave2Specs.filter(s => s.mode === mode)
            if (!modeWave2.length) return
            const originSem = originSemaphores.get(mode)!
            await runBoundedPool(
              modeWave2,
              1,
              spec => runTask(spec, { originSem, baseTimeoutMs: 120_000, pageConcurrency: 1, delaysMs: wave2Delays }, true),
              options.signal,
            )
          }),
        )
        await drainConsumer()
      }
      retryingCount = 0
    }
  }

  const finalUpdate = buildUpdate()
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    pendingTimer = null
  }
  options.onProgress?.(
    finalUpdate.failedTasks > 0 ? `完成（${finalUpdate.failedTasks} 项待补拉）` : '全部完成',
    finalUpdate.doneTasks + finalUpdate.failedTasks,
    finalUpdate.totalTasks,
  )
  options.onStreamUpdate?.(finalUpdate)
  return finalUpdate
}

/** 通过已登录的 EASY 网页会话（IPEasy-D / IPEasy-X）直连拉取大客户月报数据。 */
export async function fetchMonthlyReportFromEasy(options: FetchMonthlyEasyOptions): Promise<MonthlyReportPayload> {
  const update = await runMonthlyEasyPipeline(options)
  if (options.signal?.aborted) {
    throw new Error('已取消拉取。')
  }
  if (update.doneTasks === 0 && update.failedTasks > 0) {
    const firstErr = update.tasks.find(t => t.status === 'failed')?.error || 'EASY 网页取数失败'
    throw new Error(firstErr)
  }
  return update.payload
}
