import type { PatentFile } from '../api/file-search-types'

export type Qihu360BranchId = 'rejection' | 'examination' | 'acceptance' | 'general'

export interface Qihu360BranchSpec {
  id: Qihu360BranchId
  label: string
  matchRule: string
  targetAction: string
  workClass: string
  note: string
}

export interface Qihu360FileRecord {
  fileId: string
  fileNo: string
  fileName: string
  fileDescription: string
  fileStatus: string
  caseId: string
  caseName: string
  caseVolume: string
  customerVolume: string
  applicationNo: string
  /** EASY pub_no；旧工作台快照可能没有，解析时可按文件 ID 只读补查。 */
  publicationNo?: string
  applicationType: string
  customerName: string
  uploadTime: string
  officialPostDate: string
}

export interface Qihu360IpmsMatch {
  managerNo: string
  found: boolean
  caseId: string
  statusCode: string
  statusName: string
  workflowName: string
  taskName: string
  appTypeName: string
  appNo: string
  appDate: string
  error?: string
}

export interface Qihu360TransferTask {
  taskKey: string
  branch: Qihu360BranchId
  branchLabel: string
  targetAction: string
  workClass: string
  customerVolume: string
  caseVolume: string
  applicationNo: string
  publicationNo?: string
  applicationType: string
  caseName: string
  fileDescription: string
  fileName: string
  fileStatus: string
  targetNoticeType: string
  requiredFields: string[]
  officialPostDate: string
  uploadTime: string
  reviewRound: number | null
  isDesignCase: boolean
  fileId: string
  fileNo: string
}

export interface Qihu360TransferPlan {
  tasks: Qihu360TransferTask[]
  missingManagerNoRows: Qihu360FileRecord[]
}

export interface Qihu360SheetSpec {
  name: string
  rows: string[][]
}

export const QIHU360_STATUS_OPTIONS = [
  { value: 'UN', label: '未处理 (UN)' },
  { value: 'IN', label: '处理中 (IN)' },
  { value: 'FN', label: '已登回执 (FN)' },
  { value: 'SN', label: '已完成 (SN)' },
  { value: '', label: '全部状态' },
] as const

export function default360UpdateStart(now: Date = new Date()): string {
  return `${now.getFullYear()}-01-01`
}

export const QIHU360_DEFAULT_QUERY = {
  customerName: '360',
  fileClass: 'cpc',
  fileStatus: 'UN',
  updateStart: default360UpdateStart(),
} as const

export const QIHU360_BRANCHES: readonly Qihu360BranchSpec[] = [
  {
    id: 'rejection',
    label: '驳回分支',
    matchRule: '包含「驳回」',
    targetAction: '1409 → btnAddAction (新建答复)',
    workClass: '驳回',
    note: '选择首条记录(single)，填写 OFFICIALSENDDATE 并上传 PDF',
  },
  {
    id: 'examination',
    label: '审查意见分支',
    matchRule: '匹配「第.+次审查意见通知书」',
    targetAction: '1409 → btnAddAction (新建答复)',
    workClass: '第N次审查（跳过优先审查）',
    note: '提取审查轮次；N≥2 且 360 状态已含「N通答复」时自动跳过',
  },
  {
    id: 'acceptance',
    label: '受理通知书分支',
    matchRule: '包含「专利申请受理通知书」',
    targetAction: '0603 → 待我处理 (FINSID.NAME 搜索)',
    workClass: '受理通知书',
    note: '填写 APPNO / APPDATE / CLAIMSCOUNT；外观案件需附简要说明',
  },
  {
    id: 'general',
    label: '普通官文分支',
    matchRule: '其余官文描述',
    targetAction: '1409 → btnFileUpload (Office/OfficeFileUpload)',
    workClass: '普通通知书',
    note: '按映射表匹配 #noticesTypeselect 并回填对应官文字段',
  },
]

const CHINESE_NUMERALS: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
}

const CHINESE_DIGITS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'] as const

const GENERAL_NOTICE_EXACT_MAP: Record<string, string> = {
  国际申请进入中国国家阶段初步审查合格通知书: '发明专利申请初步审查合格通知书',
  国际申请进入中国国家阶段通知书: '发明专利申请公布及进入实质审查阶段通知书',
  专利权届满终止通知书: '专利权终止通知书',
  外观设计专利权评价报告: '专利权评价报告',
  '发明专利证书(签章)': '发明专利证书',
  '实用新型专利证书(签章)': '实用新型专利证书',
  '外观设计专利证书(签章)': '外观设计专利证书',
}

export function patentFileTo360Record(file: PatentFile): Qihu360FileRecord {
  return {
    fileId: file.fileId,
    fileNo: file.fileNo ?? '',
    fileName: file.fileName,
    fileDescription: (file.fileDescription ?? '').trim(),
    fileStatus: file.fileStatus ?? '',
    caseId: file.caseId ?? '',
    caseName: (file.caseName ?? '').trim(),
    caseVolume: (file.caseVolume ?? '').trim(),
    customerVolume: (file.customerVolume ?? '').trim(),
    applicationNo: (file.applicationNo ?? '').trim(),
    publicationNo: (file.publicationNo ?? '').trim(),
    applicationType: (file.applicationType ?? '').trim(),
    customerName: (file.customerName ?? '').trim(),
    uploadTime: (file.uploadTime ?? '').trim(),
    officialPostDate: (file.officialPostDate ?? '').trim(),
  }
}

export function determine360Branch(fileDescription: string): Qihu360BranchId {
  const desc = fileDescription.trim()
  if (desc.includes('驳回')) return 'rejection'
  if (/第.+次审查意见通知书/.test(desc)) return 'examination'
  if (desc.includes('专利申请受理通知书')) return 'acceptance'
  return 'general'
}

export function extract360ReviewRound(text: string): number | null {
  const digitMatch = text.match(/第\s*(\d+)\s*次/)
  if (digitMatch) {
    const num = Number(digitMatch[1])
    return Number.isFinite(num) && num > 0 ? num : null
  }
  const cnMatch = text.match(/第\s*([一二三四五六七八九十]+)\s*次/)
  if (!cnMatch) return null
  const token = cnMatch[1]
  if (token in CHINESE_NUMERALS) return CHINESE_NUMERALS[token]
  if (token.startsWith('十') && token.length === 2 && token[1] in CHINESE_NUMERALS) {
    return 10 + CHINESE_NUMERALS[token[1]]
  }
  return null
}

export function numberToChineseRound(round: number): string {
  if (!Number.isInteger(round) || round <= 0) return String(round)
  if (round <= 10) return CHINESE_DIGITS[round]
  if (round < 20) return `十${CHINESE_DIGITS[round - 10]}`
  if (round < 100) {
    const tens = Math.floor(round / 10)
    const unit = round % 10
    return `${CHINESE_DIGITS[tens]}十${unit > 0 ? CHINESE_DIGITS[unit] : ''}`
  }
  return String(round)
}

export function map360GeneralNoticeType(fileDescription: string): string {
  const desc = fileDescription.trim()
  if (desc in GENERAL_NOTICE_EXACT_MAP) {
    return GENERAL_NOTICE_EXACT_MAP[desc]
  }
  if (desc.includes('手续合格通知书')) {
    return '手续合格通知书'
  }
  return desc
}

export function derive360RequiredFields(
  branch: Qihu360BranchId,
  fileDescription: string,
  isDesignCase: boolean
): string[] {
  if (branch === 'rejection' || branch === 'examination') {
    return ['OFFICIALSENDDATE']
  }
  if (branch === 'acceptance') {
    return isDesignCase
      ? ['APPNO', 'APPDATE', '外观设计简要说明']
      : ['APPNO', 'APPDATE', 'CLAIMSCOUNT']
  }
  const desc = fileDescription.trim()
  if (desc.includes('办理登记手续通知书')) {
    return ['REGPAYYEAR', 'REGISTERDATE']
  }
  if (desc.includes('初步审查合格')) {
    return ['FIRSTSTANDARDDATE']
  }
  if (desc === '发明专利申请公布通知书') {
    return ['OPENNO', 'OPENDATE']
  }
  if (desc.includes('公布及进入实质审查') || desc === '国际申请进入中国国家阶段通知书') {
    return ['OPENNO', 'OPENDATE', 'ENTEREXAMDATE']
  }
  if (desc === '发明专利申请进入实质审查阶段通知书') {
    return ['ENTEREXAMDATE']
  }
  if (desc.includes('专利证书')) {
    return ['REGPUBLISHDATE']
  }
  return ['OFFICIALSENDDATE']
}

export const QIHU360_MANUAL_HANDLE_DESCS = [
  '办理手续补正通知书',
  '审查业务专用函',
  '退款审批通知书',
] as const

export function is360ManualHandleDesc(fileDescription: string): boolean {
  const desc = fileDescription.trim()
  return QIHU360_MANUAL_HANDLE_DESCS.some(token => desc.includes(token))
}

export function shouldSkip360Examination(reviewRound: number | null, statusLabel: string): string | null {
  if (reviewRound === null || reviewRound < 2) return null
  const expected = `${numberToChineseRound(reviewRound)}通答复`
  if (statusLabel.includes(expected)) {
    return `360案件已处于「${expected}」，自动跳过`
  }
  return null
}

export function shouldSkip360Task(
  task: Pick<Qihu360TransferTask, 'branch' | 'fileDescription' | 'reviewRound'>,
  statusLabel = ''
): string | null {
  if (is360ManualHandleDesc(task.fileDescription)) {
    return '属于需人工处理官文，自动跳过'
  }
  if (task.fileDescription.includes('办理登记手续通知书') && statusLabel.trim() === '授权办登') {
    return '360案件已处于「授权办登」，自动跳过'
  }
  return shouldSkip360Examination(task.reviewRound, statusLabel)
}

function resolveTargetNoticeType(
  branch: Qihu360BranchId,
  fileDescription: string,
  reviewRound: number | null
): string {
  if (branch === 'rejection') return '驳回决定'
  if (branch === 'acceptance') return '专利申请受理通知书'
  if (branch === 'examination') {
    return reviewRound !== null
      ? `第${numberToChineseRound(reviewRound)}次审查意见通知书`
      : fileDescription.trim()
  }
  return map360GeneralNoticeType(fileDescription)
}

export function classify360Files(rows: readonly Qihu360FileRecord[]): Qihu360TransferPlan {
  const tasks: Qihu360TransferTask[] = []
  const missingManagerNoRows: Qihu360FileRecord[] = []
  const branchMap = new Map<Qihu360BranchId, Qihu360BranchSpec>(
    QIHU360_BRANCHES.map(b => [b.id, b])
  )

  for (const row of rows) {
    if (!row.customerVolume.trim()) {
      missingManagerNoRows.push(row)
      continue
    }
    const branchId = determine360Branch(row.fileDescription)
    const spec = branchMap.get(branchId)!
    const reviewRound = branchId === 'examination'
      ? extract360ReviewRound(row.fileDescription) ?? extract360ReviewRound(row.fileName)
      : null
    const isDesignCase =
      row.applicationType.includes('外观') || /^\d{4}3\d*/.test(row.applicationNo.trim())
    const workClass = branchId === 'examination' && reviewRound !== null
      ? `第${numberToChineseRound(reviewRound)}次审查`
      : spec.workClass

    tasks.push({
      taskKey: `${branchId}:${row.fileId}`,
      branch: branchId,
      branchLabel: spec.label,
      targetAction: spec.targetAction,
      workClass,
      customerVolume: row.customerVolume,
      caseVolume: row.caseVolume,
      applicationNo: row.applicationNo,
      publicationNo: row.publicationNo,
      applicationType: row.applicationType,
      caseName: row.caseName,
      fileDescription: row.fileDescription,
      fileName: row.fileName,
      fileStatus: row.fileStatus,
      targetNoticeType: resolveTargetNoticeType(branchId, row.fileDescription, reviewRound),
      requiredFields: derive360RequiredFields(branchId, row.fileDescription, isDesignCase),
      officialPostDate: row.officialPostDate,
      uploadTime: row.uploadTime,
      reviewRound,
      isDesignCase,
      fileId: row.fileId,
      fileNo: row.fileNo,
    })
  }

  tasks.sort((a, b) => a.customerVolume.localeCompare(b.customerVolume) || a.branch.localeCompare(b.branch))
  return { tasks, missingManagerNoRows }
}

export function build360PlanSheets(
  plan: Qihu360TransferPlan,
  ipmsMatches?: ReadonlyMap<string, Qihu360IpmsMatch>
): Qihu360SheetSpec[] {
  const taskRows: string[][] = [
    [
      '分支',
      '客户文号 (360管理编号)',
      '我方文号',
      '申请号',
      '申请类型',
      '案件名称',
      '文件状态',
      '文件描述',
      '360目标通知书名',
      '需回填字段',
      '审查轮次',
      '外观标记',
      '360目标动作',
      'WORKCLASS',
      '360案件ID',
      '360案件状态',
      '360当前节点',
      '自动跳过判定',
      '官方发文日',
      '上传时间',
      '文件ID',
    ],
    ...plan.tasks.map(t => {
      const match = ipmsMatches?.get(t.customerVolume)
      const skipReason = shouldSkip360Task(t, match?.found ? match.statusName : '') ?? ''
      const matchStatus = !match
        ? ''
        : match.error
          ? `查询异常: ${match.error}`
          : match.found
            ? match.statusName
            : '360系统未找到'
      return [
        t.branchLabel,
        t.customerVolume,
        t.caseVolume,
        t.applicationNo,
        t.applicationType,
        t.caseName,
        t.fileStatus,
        t.fileDescription,
        t.targetNoticeType,
        t.requiredFields.join(', '),
        t.reviewRound !== null ? `第${t.reviewRound}次` : '',
        t.isDesignCase ? '外观(需简要说明)' : '',
        t.targetAction,
        t.workClass,
        match?.found ? match.caseId : '',
        matchStatus,
        match?.found ? (match.taskName || match.workflowName) : '',
        skipReason,
        t.officialPostDate,
        t.uploadTime,
        t.fileId,
      ]
    }),
  ]

  const missingRows: string[][] = [
    ['我方文号', '申请号', '申请类型', '案件名称', '文件状态', '文件描述', '文件名', '上传时间', '文件ID'],
    ...plan.missingManagerNoRows.map(r => [
      r.caseVolume,
      r.applicationNo,
      r.applicationType,
      r.caseName,
      r.fileStatus,
      r.fileDescription,
      r.fileName,
      r.uploadTime,
      r.fileId,
    ]),
  ]

  return [
    { name: '360转文执行计划', rows: taskRows },
    { name: '缺少客户文号', rows: missingRows },
  ]
}

const INVALID_360_FILENAME_CHARS_RE = /[<>:"/\\|?*;\p{Cc}]+/gu

function sanitize360FilePart(raw: string): string {
  return raw.trim().replace(INVALID_360_FILENAME_CHARS_RE, '_').replace(/^[. ]+|[. ]+$/g, '')
}

/**
 * 按 EASY「360命名」下载模板生成上传文件名：`客户文号-我方文号-文件描述.pdf`。
 * 所有字段均为空时回退到原文件名（兜底 `notice.pdf`），总长度控制在 180 字符以内。
 */
export function format360UploadFileName(
  task: Pick<Qihu360TransferTask, 'customerVolume' | 'caseVolume' | 'fileDescription' | 'fileName'>,
  fallbackFileName = ''
): string {
  const sourceName = (fallbackFileName || task.fileName || '').trim()
  const extMatch = /(\.[a-z0-9]{1,8})$/i.exec(sourceName)
  const ext = extMatch ? extMatch[1].toLowerCase() : '.pdf'

  const parts = [task.customerVolume, task.caseVolume, task.fileDescription]
    .map(v => sanitize360FilePart(v || ''))
    .filter(Boolean)

  let stem = parts.join('-')
  if (!stem) {
    const rawBase = extMatch ? sourceName.slice(0, -ext.length) : sourceName
    stem = sanitize360FilePart(rawBase) || 'notice'
  }

  const maxStemLen = Math.max(1, 180 - ext.length)
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[. -]+$/g, '') || 'notice'
  }
  return `${stem}${ext}`
}
