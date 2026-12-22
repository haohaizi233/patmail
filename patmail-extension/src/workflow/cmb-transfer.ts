import type { PatentFile } from '../api/file-search-types'
import { systemScope } from '../recovery/wal-ledger'
import { isRecord } from '../shared/guards'
import type { CmbActiveMailSummary, CmbFnReceipt, CmbSendReceipt } from '../shared/cmb-transfer-channel'

export interface CmbFileRecord {
  fileId: string
  fileNo?: string
  fileName: string
  fileDescription: string
  fileStatus?: string
  caseId?: string
  caseName?: string
  caseVolume: string
  customerVolume?: string
  applicationNo?: string
  customerName?: string
  uploadTime?: string
  officialPostDate?: string
}

export interface CmbSendBranch {
  id: string
  index: number
  label: string
  matchMode: 'keyword' | 'pair'
  keywords: readonly string[]
  mailTypeKeyword: string
  mailTypeId: string
  mailTypeName: string
  needAttachments: boolean
  attachmentKeyword?: string
  replaceReplyText: boolean
  note: string
}

export interface CmbSendTask {
  taskKey: string
  branchId: string
  branchIndex: number
  branchLabel: string
  caseVolume: string
  customerVolume: string
  caseName: string
  applicationNo: string
  mailTypeId: string
  mailTypeName: string
  paired: boolean
  needAttachments: boolean
  attachmentKeyword?: string
  replaceReplyText: boolean
  files: CmbFileRecord[]
  fileDescriptions: string
  uploadTime: string
}

export interface CmbMailConfig {
  fixedSender: string
  fixedTo: string
  fixedCcFirst: string
  fixedBcc: readonly string[]
  signatureName: string
  signatureFallbackHtml?: string
  reviewerId?: string
  reviewerName?: string
  autoAppendCaseContact?: boolean
  fallbackFirstInventor?: boolean
  onlyPdf?: boolean
  postFileTempText: string
  targetFileDesc: string
  salutationFrom: string
  salutationTo: string
  replyReplacement: string
}

export interface CmbConsistencySummary {
  acceptanceCount: number
  filingFeeNoticeCount: number
  acceptanceFeeMatch: boolean
  publicationCount: number
  substantiveCount: number
  pubSubstantiveMatch: boolean
}

export interface CmbTransferPlan {
  markFnRows: CmbFileRecord[]
  sendTasks: CmbSendTask[]
  unpairedNoticeRows: CmbFileRecord[]
  unmatchedRows: CmbFileRecord[]
  consistency: CmbConsistencySummary
}

export interface CmbSheetSpec {
  name: string
  rows: string[][]
}

export const CMB_DEFAULT_QUERY = {
  customerName: '招商银行',
  flowDirection: 'II,OI',
  fileClass: 'cpc',
  fileStatus: 'UN',
  updateStart: '2025-07-01',
} as const

export const CMB_MARK_FN_KEYWORDS: readonly string[] = [
  '驳回决定',
  '缴纳申请费通知书',
  '补正通知书',
  '第N次审查意见通知书',
  '第一次审查意见通知书',
  '第二次审查意见通知书',
]

export const CMB_PAIR_LEFT = '发明专利申请公布通知书'
export const CMB_PAIR_RIGHT = '发明专利申请进入实质审查阶段通知书'

export const CMB_SEND_BRANCHES: readonly CmbSendBranch[] = [
  {
    id: 'branch-1-acceptance',
    index: 1,
    label: '专利申请受理通知书',
    matchMode: 'keyword',
    keywords: ['专利申请受理通知书'],
    mailTypeKeyword: '递交报告',
    mailTypeId: 'd805399d-005d-45c1-ba67-ccad04cd9b1f',
    mailTypeName: '递交报告',
    needAttachments: true,
    attachmentKeyword: '递交文件合并档',
    replaceReplyText: false,
    note: '需从案件所有附件中补挂「递交文件合并档」（模板：招商官文）',
  },
  {
    id: 'branch-2-preliminary',
    index: 2,
    label: '发明专利申请初步审查合格通知书',
    matchMode: 'keyword',
    keywords: ['发明专利申请初步审查合格通知书'],
    mailTypeKeyword: '初步审查',
    mailTypeId: '18b1ec7f-08aa-495a-b013-02123c141c93',
    mailTypeName: '发明专利申请初步审查合格通知书转达',
    needAttachments: false,
    replaceReplyText: false,
    note: '不需要额外选附件',
  },
  {
    id: 'branch-3-pub-substantive',
    index: 3,
    label: '发明专利申请公布 + 进入实质审查（按文号配对）',
    matchMode: 'pair',
    keywords: [CMB_PAIR_LEFT, CMB_PAIR_RIGHT],
    mailTypeKeyword: '实审',
    mailTypeId: '4e4c56bd-7f9f-4bb0-93c8-ae355865da67',
    mailTypeName: '发明专利公布及进入实审通知书&进入实审通知书',
    needAttachments: false,
    replaceReplyText: false,
    note: '按我方文号两两配对，合并为一封发文；缺另一份时留在未配对列表',
  },
  {
    id: 'branch-4-certificate',
    index: 4,
    label: '专利证书',
    matchMode: 'keyword',
    keywords: ['专利证书'],
    mailTypeKeyword: '专利电子证书',
    mailTypeId: '9b7e5dbf-86eb-4ea6-b283-8076caa59b0e',
    mailTypeName: '专利电子证书',
    needAttachments: false,
    replaceReplyText: false,
    note: '匹配「专利证书」及「发明专利证书(签章)」',
  },
  {
    id: 'branch-5-expiration',
    index: 5,
    label: '专利权届满终止通知书',
    matchMode: 'keyword',
    keywords: ['专利权届满终止通知书'],
    mailTypeKeyword: '届满',
    mailTypeId: 'daacc3c1-f9f5-456c-a557-d98e6656a44b',
    mailTypeName: '专利权终止通知书（届满）',
    needAttachments: false,
    replaceReplyText: false,
    note: '不需要额外选附件',
  },
  {
    id: 'branch-6-registration',
    index: 6,
    label: '办理登记手续通知书',
    matchMode: 'keyword',
    keywords: ['办理登记手续通知书'],
    mailTypeKeyword: '办登',
    mailTypeId: 'f5e9386b-7b7c-4d23-aff8-b27e206596a3',
    mailTypeName: '办登授权转达-我所代缴（可先交费）',
    needAttachments: false,
    replaceReplyText: true,
    note: '正文替换回复提示语；无案件联系人时自动兜底第一发明人邮箱',
  },
  {
    id: 'branch-7-reexamination',
    index: 7,
    label: '复审决定书',
    matchMode: 'keyword',
    keywords: ['复审决定书'],
    mailTypeKeyword: '复审决定',
    mailTypeId: 'e240b2db-249e-4748-a176-8d5059d4a13b',
    mailTypeName: '复审决定书',
    needAttachments: false,
    replaceReplyText: false,
    note: '不需要额外选附件',
  },
  {
    id: 'branch-8-formality',
    index: 8,
    label: '手续合格通知书',
    matchMode: 'keyword',
    keywords: ['手续合格通知书'],
    mailTypeKeyword: '手续合格',
    mailTypeId: 'c49e85bb-4d78-4cea-b331-d6addd6f9f88',
    mailTypeName: '手续合格通知书转达',
    needAttachments: false,
    replaceReplyText: false,
    note: '不需要额外选附件',
  },
]

export const CMB_BUILTIN_SIGNATURES: Readonly<Record<string, string>> = {
  张志梅:
    '<p><span style=";font-family:宋体;font-size:16px"></span></p>' +
    '<div style="text-wrap-mode: wrap; background-color: rgb(255, 255, 255); font-family: 微软雅黑; font-size: 13.3333px;">' +
    '<span style="font-size: 12px; background-color: transparent;"></span>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; text-wrap-mode: wrap; background-color: rgb(255, 255, 255); font-size: 10px; color: rgb(149, 179, 215);">————————————</span><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);"><br/></span></p>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);">Best Regards.</span></p>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);">张志梅（流程管理中心）&nbsp;</span></p>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);">恒程知识产权科技有限公司&nbsp;/ 深圳市世纪恒程知识产权代理事务所&nbsp;</span></p>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);">联系电话：0755-86218128 &nbsp; &nbsp;手机：18871850179</span></p>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);">总部地址：广东省深圳市南山区西丽街道西丽社区打石一路深圳国际创新谷6栋A座6楼</span></p>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);">工作地址：湖北省武汉市东湖新技术开发区高新大道438号宜科中心1801</span></p>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);">深圳（总部）、北京、广州、佛山、武汉、长沙、杭州、济南、成都、无锡</span></p>' +
    '<p style="margin-top:5px;margin-right:0;margin-bottom:5px;margin-left:0;text-indent:0"><span style="letter-spacing: 0px; font-family: 微软雅黑; font-size: 12px; text-wrap-mode: wrap; background-color: rgb(255, 255, 255);"><a href="http://www.hcipi.com" target="_blank" style="font-family: 微软雅黑; text-wrap-mode: wrap; font-size: 12px; text-decoration-line: none !important;">www.hcipi.com</a><span style="font-family: 微软雅黑; text-wrap-mode: wrap; font-size: 12px;">&nbsp;</span></span></p>' +
    '</div>' +
    '<p><span style=";font-family:宋体;font-size:16px"></span></p>' +
    '<p style="text-wrap-mode: wrap; font-size: 14px; background-color: rgb(255, 255, 255); font-family: 微软雅黑;"><span style="color: rgb(192, 192, 192); font-size: 11px;">本邮件及任何附件包含保密信息，如果您不是指定收件人，请联系向您发送本邮件</span><span style="color: rgb(192, 192, 192); font-size: 11px;">的恒程人员，并即刻删除本邮件及任何附件，不得复制或披露其中的任何内容。</span></p>' +
    '<div><span style="color: rgb(192, 192, 192); font-size: 11px;"><br/></span></div>' +
    '<p><span style=";font-family:宋体;font-size:16px"><br clear="all" style="page-break-before:always"/></span><br/></p><p><br/></p>',
}

export function resolveCmbBuiltinSignature(name: string): string {
  return CMB_BUILTIN_SIGNATURES[name.trim()] ?? ''
}

export const CMB_MAIL_DEFAULTS: CmbMailConfig = {
  fixedSender: 'sjhcip23@centips.com<sjhcip23@centips.com>',
  fixedTo: 'zhangmihao2@cmbchina.com<zhangmihao2@cmbchina.com>',
  fixedCcFirst: 'miaoyang_sz@cmbchina.com<miaoyang_sz@cmbchina.com>',
  fixedBcc: [
    'csm24@centips.com<csm24@centips.com>',
    'sjhcip23@centips.com<sjhcip23@centips.com>',
  ],
  signatureName: '张志梅',
  signatureFallbackHtml: CMB_BUILTIN_SIGNATURES['张志梅'],
  reviewerId: '822f9419-8b93-4026-86a7-34ddbf007f63',
  reviewerName: '张志梅',
  autoAppendCaseContact: true,
  fallbackFirstInventor: true,
  onlyPdf: true,
  postFileTempText: '招商官文',
  targetFileDesc: '递交文件合并档',
  salutationFrom: '敬启者',
  salutationTo: '张老师',
  replyReplacement: '如无异议，该邮件无需回复',
}

export interface CmbDescriptionTreeNode {
  value: string
  label: string
  parent?: string
  selectable?: boolean
}

const CMB_DESC_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CMB_DESC_CODE_SUFFIX_RE = /\s*(?:\([^)]+\)|（[^）]+）)$/

/**
 * Resolves a built-in CMB description preset to its unique selectable leaf node
 * in the live EASY file-description tree so RulesPage binds full leaf paths (`专利 / 官方来文 / ...`).
 */
export function resolveCmbBuiltinDescriptionLeaf(
  preset: { fileDescriptionText: string; preferredLeafLabel?: string },
  nodes: readonly CmbDescriptionTreeNode[]
): { id: string; label: string } | null {
  const byId = new Map<string, CmbDescriptionTreeNode>()
  const parentIds = new Set<string>()
  for (const node of nodes) {
    const id = (node.value || '').trim().toLowerCase()
    if (!id) continue
    byId.set(id, node)
    const pid = (node.parent || '').trim().toLowerCase()
    if (pid) parentIds.add(pid)
  }

  const leaves: Array<{ id: string; label: string; base: string; isOfficial: boolean }> = []
  for (const node of nodes) {
    const rawId = (node.value || '').trim()
    const id = rawId.toLowerCase()
    const label = (node.label || '').trim()
    if (!label || !CMB_DESC_GUID_RE.test(rawId) || node.selectable === false || parentIds.has(id)) {
      continue
    }
    const ancestors: string[] = []
    const visited = new Set<string>([id])
    let curPid = (node.parent || '').trim().toLowerCase()
    while (curPid && !visited.has(curPid)) {
      visited.add(curPid)
      const parent = byId.get(curPid)
      if (!parent) break
      ancestors.push((parent.label || '').trim())
      curPid = (parent.parent || '').trim().toLowerCase()
    }
    leaves.push({
      id: rawId,
      label,
      base: label.replace(CMB_DESC_CODE_SUFFIX_RE, '').trim(),
      isOfficial: ancestors.includes('官方来文'),
    })
  }

  const pickSingle = (candidates: typeof leaves): { id: string; label: string } | null => {
    const official = candidates.filter(c => c.isOfficial)
    const pool = official.length > 0 ? official : candidates
    return pool.length === 1 ? { id: pool[0].id, label: pool[0].label } : null
  }

  const preferred = (preset.preferredLeafLabel || '').trim()
  if (preferred) {
    const hit = pickSingle(leaves.filter(l => l.label === preferred))
    if (hit) return hit
  }

  const target = (preset.fileDescriptionText || '').trim()
  if (!target) return null
  const isClean = (label: string) => !label.includes('作废') && !label.includes('签章')

  const exactMatches = leaves.filter(l => l.label === target && isClean(l.label))
  const exactHit = pickSingle(exactMatches)
  if (exactHit) return exactHit

  const baseMatches = leaves.filter(l => l.base === target && isClean(l.label))
  return pickSingle(baseMatches)
}

/**
 * Built-in CMB description -> no-approval EASY mailType mappings for RulesPage ("发文映射").
 */
export const CMB_BUILTIN_DESCRIPTION_MAPPINGS: ReadonlyArray<{
  id: string
  fileDescriptionText: string
  preferredLeafLabel: string
  mailTypeId: string
  mailTypeName: string
  enabled: boolean
  version: number
}> = [
  {
    id: 'builtin-cmb-acceptance',
    fileDescriptionText: '专利申请受理通知书',
    preferredLeafLabel: '专利申请受理通知书(200101)',
    mailTypeId: 'd805399d-005d-45c1-ba67-ccad04cd9b1f',
    mailTypeName: '递交报告',
    enabled: true,
    version: 1,
  },
  {
    id: 'builtin-cmb-preliminary',
    fileDescriptionText: '发明专利申请初步审查合格通知书',
    preferredLeafLabel: '发明专利申请初步审查合格通知书(210304)',
    mailTypeId: '18b1ec7f-08aa-495a-b013-02123c141c93',
    mailTypeName: '发明专利申请初步审查合格通知书转达',
    enabled: true,
    version: 1,
  },
  {
    id: 'builtin-cmb-pub',
    fileDescriptionText: CMB_PAIR_LEFT,
    preferredLeafLabel: '发明专利申请公布通知书(210305)',
    mailTypeId: '4e4c56bd-7f9f-4bb0-93c8-ae355865da67',
    mailTypeName: '发明专利公布及进入实审通知书&进入实审通知书',
    enabled: true,
    version: 1,
  },
  {
    id: 'builtin-cmb-substantive',
    fileDescriptionText: CMB_PAIR_RIGHT,
    preferredLeafLabel: '发明专利申请进入实质审查阶段通知书(210307)',
    mailTypeId: '4e4c56bd-7f9f-4bb0-93c8-ae355865da67',
    mailTypeName: '发明专利公布及进入实审通知书&进入实审通知书',
    enabled: true,
    version: 1,
  },
  {
    id: 'builtin-cmb-cert',
    fileDescriptionText: '专利证书',
    preferredLeafLabel: '专利证书(CERT)',
    mailTypeId: '9b7e5dbf-86eb-4ea6-b283-8076caa59b0e',
    mailTypeName: '专利电子证书',
    enabled: true,
    version: 1,
  },
  {
    id: 'builtin-cmb-expiration',
    fileDescriptionText: '专利权届满终止通知书',
    preferredLeafLabel: '专利权届满终止通知书(20070201)',
    mailTypeId: 'daacc3c1-f9f5-456c-a557-d98e6656a44b',
    mailTypeName: '专利权终止通知书（届满）',
    enabled: true,
    version: 1,
  },
  {
    id: 'builtin-cmb-registration',
    fileDescriptionText: '办理登记手续通知书',
    preferredLeafLabel: '办理登记手续通知书(200602)',
    mailTypeId: 'f5e9386b-7b7c-4d23-aff8-b27e206596a3',
    mailTypeName: '办登授权转达-我所代缴（可先交费）',
    enabled: true,
    version: 1,
  },
  {
    id: 'builtin-cmb-reexam',
    fileDescriptionText: '复审决定书',
    preferredLeafLabel: '复审决定书(200912)',
    mailTypeId: 'e240b2db-249e-4748-a176-8d5059d4a13b',
    mailTypeName: '复审决定书',
    enabled: true,
    version: 1,
  },
  {
    id: 'builtin-cmb-formality',
    fileDescriptionText: '手续合格通知书',
    preferredLeafLabel: '手续合格通知书(200028)',
    mailTypeId: 'c49e85bb-4d78-4cea-b331-d6addd6f9f88',
    mailTypeName: '手续合格通知书转达',
    enabled: true,
    version: 1,
  },
]

export function formatCmbAttachmentName(
  caseVolume: string,
  fileDescription: string,
  origFileName: string
): string {
  const vol = (caseVolume || '').trim()
  const desc = (fileDescription || '').trim()
  const orig = (origFileName || '').trim()
  if (!vol || !desc) return orig
  const extMatch = orig.match(/(\.[a-z0-9]{1,8})$/i)
  const ext = extMatch ? extMatch[1].toLowerCase() : '.pdf'
  const raw = `${vol}-${desc}`
    .replace(/;/g, ' ')
    .split('')
    .map(ch => (/[<>:"/\\|?*]/.test(ch) || ch.charCodeAt(0) < 0x20 ? '_' : ch))
    .join('')
    .replace(/^[. ]+|[. ]+$/g, '')
  const maxBase = Math.max(10, 180 - ext.length)
  return `${raw.slice(0, maxBase)}${ext}`
}

export function patentFileToCmbRecord(file: PatentFile): CmbFileRecord {
  return {
    fileId: file.fileId,
    fileNo: file.fileNo ?? '',
    fileName: file.fileName,
    fileDescription: (file.fileDescription ?? '').trim(),
    fileStatus: file.fileStatus ?? '',
    caseId: file.caseId ?? '',
    caseName: file.caseName ?? '',
    caseVolume: (file.caseVolume ?? '').trim(),
    customerVolume: (file.customerVolume ?? '').trim(),
    applicationNo: (file.applicationNo ?? '').trim(),
    customerName: (file.customerName ?? '').trim(),
    uploadTime: (file.uploadTime ?? '').trim(),
    officialPostDate: (file.officialPostDate ?? '').trim(),
  }
}

function matchesKeyword(desc: string, keyword: string): boolean {
  return desc.includes(keyword)
}

function makeTask(branch: CmbSendBranch, files: CmbFileRecord[], paired: boolean): CmbSendTask {
  const first = files[0]
  return {
    taskKey: `${branch.id}:${files.map(f => f.fileId).join(';')}`,
    branchId: branch.id,
    branchIndex: branch.index,
    branchLabel: branch.label,
    caseVolume: first.caseVolume,
    customerVolume: first.customerVolume ?? '',
    caseName: first.caseName ?? '',
    applicationNo: first.applicationNo ?? '',
    mailTypeId: branch.mailTypeId,
    mailTypeName: branch.mailTypeName,
    paired,
    needAttachments: branch.needAttachments,
    attachmentKeyword: branch.attachmentKeyword,
    replaceReplyText: branch.replaceReplyText,
    files,
    fileDescriptions: files.map(f => f.fileDescription || f.fileName).join(' + '),
    uploadTime: first.uploadTime ?? '',
  }
}

export function classifyCmbFiles(
  rows: readonly CmbFileRecord[],
  opts?: { onlyPdf?: boolean }
): CmbTransferPlan {
  const onlyPdf = opts?.onlyPdf !== false
  const markFnRows: CmbFileRecord[] = []
  const sendTasks: CmbSendTask[] = []
  const unpairedNoticeRows: CmbFileRecord[] = []
  const unmatchedRows: CmbFileRecord[] = []

  const pairLeftByVol = new Map<string, CmbFileRecord[]>()
  const pairRightByVol = new Map<string, CmbFileRecord[]>()
  const pairBranch = CMB_SEND_BRANCHES.find(b => b.matchMode === 'pair')!
  const singleBranches = CMB_SEND_BRANCHES.filter(b => b.matchMode === 'keyword')

  let acceptanceCount = 0
  let filingFeeNoticeCount = 0
  let publicationCount = 0
  let substantiveCount = 0

  const isNonPdfWithExt = (name: string): boolean => {
    const trimmed = name.trim()
    const hasExt = /\.[a-z0-9]{1,8}$/i.test(trimmed)
    return hasExt && !/\.pdf$/i.test(trimmed)
  }

  for (const row of rows) {
    const desc = row.fileDescription.trim()
    const fname = (row.fileName || '').trim()
    if (!desc) {
      unmatchedRows.push(row)
      continue
    }

    // SOP: exclude all receipts (收据)
    if (desc.includes('收据') || fname.includes('收据')) {
      unmatchedRows.push(row)
      continue
    }

    if (CMB_MARK_FN_KEYWORDS.some(kw => matchesKeyword(desc, kw))) {
      if (desc.includes('缴纳申请费通知书')) filingFeeNoticeCount += 1
      markFnRows.push(row)
      continue
    }

    // SOP: only send PDF format for Stage B notices
    if (onlyPdf && isNonPdfWithExt(fname)) {
      unmatchedRows.push(row)
      continue
    }

    if (matchesKeyword(desc, CMB_PAIR_LEFT)) {
      publicationCount += 1
      const vol = row.caseVolume.trim()
      if (!vol) {
        unpairedNoticeRows.push(row)
      } else {
        const list = pairLeftByVol.get(vol) ?? []
        list.push(row)
        pairLeftByVol.set(vol, list)
      }
      continue
    }

    if (matchesKeyword(desc, CMB_PAIR_RIGHT)) {
      substantiveCount += 1
      const vol = row.caseVolume.trim()
      if (!vol) {
        unpairedNoticeRows.push(row)
      } else {
        const list = pairRightByVol.get(vol) ?? []
        list.push(row)
        pairRightByVol.set(vol, list)
      }
      continue
    }

    const matchedBranch = singleBranches.find(branch =>
      branch.keywords.some(kw => matchesKeyword(desc, kw))
    )
    if (matchedBranch) {
      if (matchedBranch.index === 1) acceptanceCount += 1
      sendTasks.push(makeTask(matchedBranch, [row], false))
      continue
    }

    unmatchedRows.push(row)
  }

  const allVolumes = new Set([...pairLeftByVol.keys(), ...pairRightByVol.keys()])
  for (const vol of allVolumes) {
    const lefts = pairLeftByVol.get(vol) ?? []
    const rights = pairRightByVol.get(vol) ?? []
    const pairCount = Math.min(lefts.length, rights.length)
    for (let i = 0; i < pairCount; i += 1) {
      sendTasks.push(makeTask(pairBranch, [lefts[i], rights[i]], true))
    }
    for (let i = pairCount; i < lefts.length; i += 1) {
      unpairedNoticeRows.push(lefts[i])
    }
    for (let i = pairCount; i < rights.length; i += 1) {
      unpairedNoticeRows.push(rights[i])
    }
  }

  sendTasks.sort((a, b) => a.branchIndex - b.branchIndex || a.caseVolume.localeCompare(b.caseVolume))
  return {
    markFnRows,
    sendTasks,
    unpairedNoticeRows,
    unmatchedRows,
    consistency: {
      acceptanceCount,
      filingFeeNoticeCount,
      acceptanceFeeMatch: acceptanceCount === filingFeeNoticeCount,
      publicationCount,
      substantiveCount,
      pubSubstantiveMatch: publicationCount === substantiveCount,
    },
  }
}

function extractEmailAddress(entry: string): string {
  const match = entry.match(/<([^>]+)>/)
  return (match ? match[1] : entry).trim().toLowerCase()
}

function formatRecipientEntry(name: string | undefined, email: string): string {
  const cleanEmail = email.trim()
  const cleanName = (name ?? '').trim()
  if (!cleanEmail) return ''
  if (cleanEmail.includes('<') && cleanEmail.includes('>')) return cleanEmail
  return cleanName ? `${cleanName}<${cleanEmail}>` : cleanEmail
}

export function buildCmbRecipients(
  caseContacts: readonly { name?: string; email: string }[],
  config: CmbMailConfig = CMB_MAIL_DEFAULTS
): { to: string[]; cc: string[]; bcc: string[] } {
  const to = config.fixedTo.trim() ? [config.fixedTo.trim()] : []
  const cc: string[] = []
  const ccSeen = new Set<string>()

  const pushCc = (entry: string) => {
    const trimmed = entry.trim()
    const addr = extractEmailAddress(trimmed)
    if (!addr || ccSeen.has(addr)) return
    ccSeen.add(addr)
    cc.push(trimmed)
  }

  if (config.fixedCcFirst.trim()) {
    pushCc(config.fixedCcFirst)
  }
  for (const contact of caseContacts) {
    const formatted = formatRecipientEntry(contact.name, contact.email)
    if (formatted) pushCc(formatted)
  }

  const bcc: string[] = []
  const bccSeen = new Set<string>()
  for (const item of config.fixedBcc) {
    const trimmed = item.trim()
    const addr = extractEmailAddress(trimmed)
    if (!addr || bccSeen.has(addr)) continue
    bccSeen.add(addr)
    bcc.push(trimmed)
  }

  return { to, cc, bcc }
}

function stripHtmlCellText(cellHtml: string): string {
  return cellHtml
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#160;|&#x0*a0;/gi, ' ')
    .replace(/[\u00a0\u200b\ufeff]/g, ' ')
    .trim()
}

function pruneEmptyTableColumns(html: string): string {
  return html.replace(/<table\b([^>]*)>([\s\S]*?)<\/table>/gi, (fullTable, attrs: string, inner: string) => {
    const rowMatches = [...inner.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)]
    if (rowMatches.length === 0) return fullTable

    const parsedRows = rowMatches.map(m => {
      const cells = [...m[0].matchAll(/<(td|th)\b[^>]*>[\s\S]*?<\/(?:td|th)>/gi)].map(c => c[0])
      return { raw: m[0], cells }
    })

    const colCount = parsedRows[0]?.cells.length ?? 0
    if (colCount <= 1 || parsedRows.some(r => r.cells.length !== colCount)) {
      return fullTable
    }

    const dataRows = parsedRows.length > 1 ? parsedRows.slice(1) : parsedRows
    const keepCol = new Array<boolean>(colCount).fill(false)
    for (let c = 0; c < colCount; c += 1) {
      keepCol[c] = dataRows.some(r => stripHtmlCellText(r.cells[c]) !== '')
    }
    if (keepCol.every(Boolean) || keepCol.every(k => !k)) return fullTable

    let rebuilt = inner.replace(/<colgroup\b([^>]*)>([\s\S]*?)<\/colgroup>/gi, (fullCg, cgAttrs: string, cgInner: string) => {
      const cols = [...cgInner.matchAll(/<col\b[^>]*\/?>/gi)].map(c => c[0])
      if (cols.length !== colCount) return fullCg
      const keptCols = cols.filter((_, idx) => keepCol[idx]).join('')
      return `<colgroup${cgAttrs}>${keptCols}</colgroup>`
    })
    for (const row of parsedRows) {
      const keptCells = row.cells.filter((_, idx) => keepCol[idx]).join('')
      const openTag = row.raw.match(/^<tr\b[^>]*>/i)?.[0] ?? '<tr>'
      rebuilt = rebuilt.replace(row.raw, `${openTag}${keptCells}</tr>`)
    }
    return `<table${attrs}>${rebuilt}</table>`
  })
}

export function transformCmbMailBody(
  html: string,
  options: {
    replaceSalutation?: boolean
    salutationFrom?: string
    salutationTo?: string
    removeEmptyColumns?: boolean
    replaceReplyText?: boolean
    replyReplacement?: string
  } = {}
): string {
  let next = html
  const {
    replaceSalutation = true,
    salutationFrom = CMB_MAIL_DEFAULTS.salutationFrom,
    salutationTo = CMB_MAIL_DEFAULTS.salutationTo,
    removeEmptyColumns = true,
    replaceReplyText = false,
    replyReplacement = CMB_MAIL_DEFAULTS.replyReplacement,
  } = options

  if (replaceSalutation && salutationFrom && salutationTo) {
    next = next.split(salutationFrom).join(salutationTo)
  }
  if (removeEmptyColumns) {
    next = pruneEmptyTableColumns(next)
  }
  if (replaceReplyText && replyReplacement) {
    next = next.replace(/请[在按于][^。<\n]*回复[^。<\n]*[。]?/g, replyReplacement)
  }
  return next
}

export function buildCmbPlanSheets(plan: CmbTransferPlan): CmbSheetSpec[] {
  const fnRows: string[][] = [
    ['我方文号', '客户文号', '申请号', '案件名称', '文件描述', '文件名', '文件状态', '上传时间', '文件ID'],
    ...plan.markFnRows.map(r => [
      r.caseVolume,
      r.customerVolume ?? '',
      r.applicationNo ?? '',
      r.caseName ?? '',
      r.fileDescription,
      r.fileName,
      r.fileStatus ?? '',
      r.uploadTime ?? '',
      r.fileId,
    ]),
  ]

  const sendRows: string[][] = [
    [
      '分支序号',
      '分支名称',
      '是否配对',
      '我方文号',
      '客户文号',
      '申请号',
      '案件名称',
      '文件描述',
      'EASY发文类型',
      'MailTypeGUID',
      '需补挂附件',
      '替换办登回复语',
      '上传时间',
      '文件ID列表',
    ],
    ...plan.sendTasks.map(t => [
      String(t.branchIndex),
      t.branchLabel,
      t.paired ? '两两配对' : '单文件',
      t.caseVolume,
      t.customerVolume,
      t.applicationNo,
      t.caseName,
      t.fileDescriptions,
      t.mailTypeName,
      t.mailTypeId,
      t.needAttachments ? (t.attachmentKeyword ?? '递交文件合并档') : '否',
      t.replaceReplyText ? '是' : '否',
      t.uploadTime,
      t.files.map(f => f.fileId).join(';'),
    ]),
  ]

  const restRows: string[][] = [
    ['分类', '我方文号', '客户文号', '申请号', '案件名称', '文件描述', '文件名', '上传时间', '文件ID'],
    ...plan.unpairedNoticeRows.map(r => [
      '公布/实审未成对',
      r.caseVolume,
      r.customerVolume ?? '',
      r.applicationNo ?? '',
      r.caseName ?? '',
      r.fileDescription,
      r.fileName,
      r.uploadTime ?? '',
      r.fileId,
    ]),
    ...plan.unmatchedRows.map(r => [
      '其他未匹配规则',
      r.caseVolume,
      r.customerVolume ?? '',
      r.applicationNo ?? '',
      r.caseName ?? '',
      r.fileDescription,
      r.fileName,
      r.uploadTime ?? '',
      r.fileId,
    ]),
  ]

  return [
    { name: '待标FN清单', rows: fnRows },
    { name: '8分支发文计划', rows: sendRows },
    { name: '未配对及其他', rows: restRows },
  ]
}

/** Convert `name<email>` / `email<email>` / `email` entries into EASY's `名称(邮箱);` format. */
export function formatCmbEasyRecipients(entries: readonly string[]): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const raw of entries) {
    const text = raw.trim()
    if (!text) continue
    let name = ''
    let email = ''
    const angle = text.match(/^(.*)<([^<>]+)>$/)
    if (angle?.[2]?.includes('@')) {
      name = angle[1].trim()
      email = angle[2].trim()
    } else {
      const paren = text.match(/^(.*)\(([^()]*)\)$/)
      if (paren?.[2]?.includes('@')) {
        name = paren[1].trim()
        email = paren[2].trim()
      } else if (text.includes('@')) {
        email = text.replace(/[;；]/g, '').trim()
      }
    }
    if (!email) continue
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const displayName = (name || email).replace(/[();；]/g, '').trim()
    const cleanEmail = email.replace(/[();；]/g, '').trim()
    parts.push(`${displayName}(${cleanEmail});`)
  }
  return parts.join('')
}

export interface CmbLinkedMailGroupInfo {
  groupIndex: number
  paletteIndex: number
  mailId: string
  taskKeys: string[]
  partnerCaseVolumes: string[]
}

/**
 * Dynamically groups current-plan tasks that share the same `mailId` (from WAL or live cross-verify).
 * Never persists linkage into history so stale records cannot pollute current runs.
 */
export function buildCmbLinkedMailGroups(
  tasks: readonly Pick<CmbSendTask, 'taskKey' | 'caseVolume'>[],
  receiptsByTaskKey: Readonly<Record<string, Pick<CmbSendReceipt, 'mailId'>>>
): Record<string, CmbLinkedMailGroupInfo> {
  const byMailId = new Map<string, Array<Pick<CmbSendTask, 'taskKey' | 'caseVolume'>>>()
  for (const task of tasks) {
    const mailId = (receiptsByTaskKey[task.taskKey]?.mailId ?? '').trim().toLowerCase()
    if (!mailId) continue
    const list = byMailId.get(mailId) ?? []
    list.push(task)
    byMailId.set(mailId, list)
  }

  const out: Record<string, CmbLinkedMailGroupInfo> = {}
  let groupIndex = 0
  for (const [mailId, members] of byMailId.entries()) {
    if (members.length < 2) continue
    groupIndex += 1
    const paletteIndex = (groupIndex - 1) % 4
    const taskKeys = members.map(m => m.taskKey)
    for (const member of members) {
      const partnerCaseVolumes: string[] = []
      const seen = new Set<string>()
      for (const other of members) {
        if (other.taskKey === member.taskKey) continue
        const label = other.caseVolume.trim() || other.taskKey
        if (seen.has(label)) continue
        seen.add(label)
        partnerCaseVolumes.push(label)
      }
      out[member.taskKey] = {
        groupIndex,
        paletteIndex,
        mailId,
        taskKeys,
        partnerCaseVolumes,
      }
    }
  }
  return out
}

export interface CmbCrossVerifyCandidate {
  status: 'submitted' | 'in_review' | 'draft_saved'
  mailId: string
  flowNodeName?: string
  sendTime?: string
  createTime?: string
  detail: string
  finishedAt: string
}

export interface CmbCrossVerifyResolvedHit extends CmbCrossVerifyCandidate {
  activeMail?: CmbActiveMailSummary
}

/**
 * Selects the primary hit for a task (highest status rank, tie-break latest finishedAt).
 * When the primary hit is already `submitted`, surfaces the latest non-submitted sibling mail
 * as `activeMail` so newer unended duplicate mails are never hidden behind older ended ones.
 */
export function resolveCmbCrossVerifyTaskHit(
  candidates: readonly CmbCrossVerifyCandidate[]
): CmbCrossVerifyResolvedHit | null {
  if (!candidates.length) return null
  const rank = (s: CmbCrossVerifyCandidate['status']): number =>
    s === 'submitted' ? 3 : s === 'in_review' ? 2 : 1

  const byMailId = new Map<string, CmbCrossVerifyCandidate>()
  for (const c of candidates) {
    const id = c.mailId.trim().toLowerCase()
    if (!id) continue
    const prev = byMailId.get(id)
    if (
      !prev ||
      rank(c.status) > rank(prev.status) ||
      (rank(c.status) === rank(prev.status) && c.finishedAt.localeCompare(prev.finishedAt) > 0)
    ) {
      byMailId.set(id, c)
    }
  }
  const unique = [...byMailId.values()]
  if (!unique.length) return null

  const primary = unique
    .slice()
    .sort((a, b) => rank(b.status) - rank(a.status) || b.finishedAt.localeCompare(a.finishedAt))[0]

  if (primary.status !== 'submitted') {
    return { ...primary }
  }

  const primaryId = primary.mailId.trim().toLowerCase()
  const unended = unique
    .filter(c => c.mailId.trim().toLowerCase() !== primaryId && c.status !== 'submitted')
    .sort((a, b) => {
      const aTime = a.createTime || a.finishedAt || ''
      const bTime = b.createTime || b.finishedAt || ''
      return bTime.localeCompare(aTime) || rank(b.status) - rank(a.status)
    })

  const latest = unended[0]
  if (!latest) return { ...primary }

  const activeMail: CmbActiveMailSummary = {
    mailId: latest.mailId,
    status: latest.status === 'draft_saved' ? 'draft_saved' : 'in_review',
    ...(latest.flowNodeName ? { flowNodeName: latest.flowNodeName } : {}),
    ...(latest.createTime ? { createTime: latest.createTime } : {}),
    ...(latest.detail ? { detail: latest.detail } : {}),
  }
  return { ...primary, activeMail }
}

export interface CmbDeskSnapshot {
  version: 1
  savedAt: number
  customerName: string
  updateStart: string
  updateEnd: string
  submitFlow: boolean
  submitUrgencyId?: string
  submitRemark?: string
  activeTab?: 'send' | 'fn' | 'rest' | 'rules'
  branchFilter?: string
  keyword?: string
  mailConfig?: CmbMailConfig
  files: CmbFileRecord[]
  selectedFnIds: string[]
  selectedTaskKeys: string[]
  fnReceiptsByFileId: Record<string, CmbFnReceipt>
  sendReceiptsByTaskKey: Record<string, CmbSendReceipt>
  statusMessage: string
}

const VALID_CMB_TABS = new Set(['send', 'fn', 'rest', 'rules'])

function parseCmbMailConfig(raw: unknown): CmbMailConfig | undefined {
  if (!isRecord(raw)) return undefined
  const str = (key: keyof CmbMailConfig): string => {
    const value = raw[key]
    if (typeof value === 'string') return value
    const fallback = CMB_MAIL_DEFAULTS[key]
    return typeof fallback === 'string' ? fallback : ''
  }
  const bcc = Array.isArray(raw.fixedBcc)
    ? raw.fixedBcc.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [...CMB_MAIL_DEFAULTS.fixedBcc]
  return {
    fixedSender: str('fixedSender'),
    fixedTo: str('fixedTo'),
    fixedCcFirst: str('fixedCcFirst'),
    fixedBcc: bcc,
    signatureName: str('signatureName'),
    reviewerId: str('reviewerId'),
    reviewerName: str('reviewerName'),
    postFileTempText: str('postFileTempText'),
    targetFileDesc: str('targetFileDesc'),
    salutationFrom: str('salutationFrom'),
    salutationTo: str('salutationTo'),
    replyReplacement: str('replyReplacement'),
  }
}

export function cmbDeskScope(account: { easyOrigin: string; operatorId: string } | null): string {
  if (!account) return systemScope('local', 'cmb-transfer:anonymous')
  const op = account.operatorId.trim().toLowerCase() || 'default'
  return systemScope(account.easyOrigin, `cmb-transfer:${op}`)
}

export function parseCmbDeskSnapshot(raw: unknown): CmbDeskSnapshot | null {
  if (!isRecord(raw) || raw.forgotten === true || raw.version !== 1 || !Array.isArray(raw.files)) {
    return null
  }
  const files: CmbFileRecord[] = []
  for (const entry of raw.files) {
    if (!isRecord(entry) || typeof entry.fileId !== 'string' || typeof entry.fileName !== 'string') {
      continue
    }
    files.push(entry as unknown as CmbFileRecord)
  }
  const selectedFnIds = Array.isArray(raw.selectedFnIds)
    ? raw.selectedFnIds.filter((v): v is string => typeof v === 'string')
    : []
  const selectedTaskKeys = Array.isArray(raw.selectedTaskKeys)
    ? raw.selectedTaskKeys.filter((v): v is string => typeof v === 'string')
    : []
  const fnReceiptsByFileId: Record<string, CmbFnReceipt> = {}
  if (isRecord(raw.fnReceiptsByFileId)) {
    for (const [k, v] of Object.entries(raw.fnReceiptsByFileId)) {
      if (isRecord(v) && typeof v.status === 'string') {
        fnReceiptsByFileId[k] = v as unknown as CmbFnReceipt
      }
    }
  }
  const sendReceiptsByTaskKey: Record<string, CmbSendReceipt> = {}
  if (isRecord(raw.sendReceiptsByTaskKey)) {
    for (const [k, v] of Object.entries(raw.sendReceiptsByTaskKey)) {
      if (isRecord(v) && typeof v.taskKey === 'string' && typeof v.status === 'string') {
        sendReceiptsByTaskKey[k] = v as unknown as CmbSendReceipt
      }
    }
  }
  const activeTab = typeof raw.activeTab === 'string' && VALID_CMB_TABS.has(raw.activeTab)
    ? (raw.activeTab as CmbDeskSnapshot['activeTab'])
    : undefined
  return {
    version: 1,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
    customerName: typeof raw.customerName === 'string' ? raw.customerName : CMB_DEFAULT_QUERY.customerName,
    updateStart: typeof raw.updateStart === 'string' ? raw.updateStart : CMB_DEFAULT_QUERY.updateStart,
    updateEnd: typeof raw.updateEnd === 'string' ? raw.updateEnd : '',
    submitFlow: Boolean(raw.submitFlow),
    submitUrgencyId: typeof raw.submitUrgencyId === 'string' ? raw.submitUrgencyId : undefined,
    submitRemark: typeof raw.submitRemark === 'string' ? raw.submitRemark : undefined,
    activeTab,
    branchFilter: typeof raw.branchFilter === 'string' ? raw.branchFilter : undefined,
    keyword: typeof raw.keyword === 'string' ? raw.keyword : undefined,
    mailConfig: parseCmbMailConfig(raw.mailConfig),
    files,
    selectedFnIds,
    selectedTaskKeys,
    fnReceiptsByFileId,
    sendReceiptsByTaskKey,
    statusMessage: typeof raw.statusMessage === 'string' ? raw.statusMessage : '',
  }
}
