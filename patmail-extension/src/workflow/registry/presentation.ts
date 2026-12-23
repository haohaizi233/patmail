import type { WorkflowDefinition } from '../catalog'
import type {
  WorkflowOceanCardView,
  WorkflowOceanHeroStats,
  WorkflowOceanIconId,
  WorkflowOceanMode,
  WorkflowOceanTone
} from './presentation-types'

type WorkflowScreen =
  | 'sea'
  | 'ocean'
  | 'flow'
  | 'jihua'
  | 'hague'
  | 'billing'
  | 'pctNotice'
  | 'feeReduce'
  | 'mismatchCheck'
  | 'geelyProposal'
  | 'cmbTransfer'
  | 'tclTransfer'
  | 'qihu360Transfer'
  | 'qihu360Proposal'
  | 'yunnanGridProposal'
  | 'mideaOaFeedback'
  | 'lawArticleRemarks'
  | 'agentQuota'
  | 'monthlyReport'
  | 'publicationIntake'

interface CatalogPresentationMeta {
  badge: string
  meta: string
  icon: WorkflowOceanIconId
  tone: WorkflowOceanTone
}

const CATALOG_PRESENTATION: Record<string, CatalogPresentationMeta> = {
  'pct-reminder': {
    badge: '自动发文',
    meta: '9 步 · 表格解析 · 合并发文',
    icon: 'pct-bell',
    tone: 'rose'
  },
  'pct-pengcheng': {
    badge: '自动发文',
    meta: '9 步 · 技术负责人主送 · 抄送 IPR',
    icon: 'pct-layers',
    tone: 'lilac'
  },
  'file-manage': {
    badge: '自动发文',
    meta: '8 步 · 客户配置联动 · 映射匹配',
    icon: 'file-folder',
    tone: 'peach'
  },
  'filing-export': {
    badge: '数据导出',
    meta: '5 步 · 退回脉络追溯 · Top10 图表',
    icon: 'filing-export',
    tone: 'glacier'
  }
}

const TOOL_CARDS: readonly WorkflowOceanCardView[] = [
  {
    id: 'hague',
    kind: 'tool',
    toolTarget: 'hague',
    title: '海牙新申请',
    summary: '批量校验申请材料与著录信息，多路并行填写草稿，并导出汇总表。',
    meta: '材料核对 · 6 路并行 · Summary 导出',
    badge: '批量申报',
    icon: 'hague-globe',
    tone: 'starlight',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'jihua',
    kind: 'tool',
    toolTarget: 'jihua',
    cardClass: 'jihua-upload-card',
    title: '季华实验室-文件导入',
    summary: '按申请号自动归类文件，直连已登录的季华平台核对案件并批量上传。',
    meta: '自动归类 · 6 路上传 · 逐行回执',
    badge: '文件上传',
    icon: 'jihua-flask',
    tone: 'lavender',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'billing',
    kind: 'tool',
    toolTarget: 'billing',
    cardClass: 'billing-workflow-card',
    title: '请款',
    summary: '支持涉外与 PCT 请款：自动抓取账单联动查费，带人行汇率原式导出。',
    meta: '账单抓取 · 费用联动 · 原式导出',
    badge: '费用请款',
    icon: 'billing-coins',
    tone: 'champagne',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'pctNotice',
    kind: 'tool',
    toolTarget: 'pctNotice',
    cardClass: 'pct-notice-workflow-card',
    title: 'PCT官文下载上传',
    summary: '大小客户双系统并行：比对未导入官文，自动清理前缀并完成两轮回传。',
    meta: '双系统并行 · 增量比对 · 自动回传',
    badge: '官文同步',
    icon: 'pct-cloud',
    tone: 'sky',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'feeReduce',
    kind: 'tool',
    toolTarget: 'feeReduce',
    cardClass: 'fee-reduce-workflow-card',
    title: '请求费用减缓',
    summary: '按我方文号识别处理状态，撰写中案件自动创建费减递交、转档并提初核。',
    meta: '状态筛选 · XML 转档 · 提交初核',
    badge: '费减办理',
    icon: 'fee-shield',
    tone: 'sakura',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'mismatchCheck',
    kind: 'tool',
    toolTarget: 'mismatchCheck',
    cardClass: 'mismatch-check-workflow-card',
    title: '货不对板筛查',
    summary: '核对大客户与中小客户新申请文档附件名与文号是否一致，自动输出异常排查清单。',
    meta: '双系统只读 · 文号提取 · 排查导出',
    badge: '质检筛查',
    icon: 'file-folder',
    tone: 'glacier',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'geelyProposal',
    kind: 'tool',
    toolTarget: 'geelyProposal',
    cardClass: 'geely-proposal-workflow-card',
    title: '吉利新建提案',
    summary: '批量解析吉利委托邮件，推导绝限/代理人/流程，并发查重并导出建案核对清单。',
    meta: '邮件解析 · 绝限推导 · 6 路查重',
    badge: '提案建案',
    icon: 'file-folder',
    tone: 'peach',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'cmbTransfer',
    kind: 'tool',
    toolTarget: 'cmbTransfer',
    cardClass: 'cmb-transfer-workflow-card',
    title: '招商官文转文',
    summary: '流式检索招商银行未处理 CPC 官文，按 6 类标 FN 与 8 分支（含公布+实审配对）生成转文计划。',
    meta: '6 路并发 · 标 FN · 8 分支配对',
    badge: '自动转文',
    icon: 'file-folder',
    tone: 'rose',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'tclTransfer',
    kind: 'tool',
    toolTarget: 'tclTransfer',
    cardClass: 'tcl-transfer-workflow-card',
    title: 'TCL 官文上传 IPMS',
    summary: '动态复用当前已连接 EASY 系统，按命名模板内存打包 TCL实业未处理 CPC 官文，纯接口三步直传 TCL IPMS 智能解析。',
    meta: '纯接口 · 内存打包 · preSign 直传',
    badge: '跨系统上传',
    icon: 'file-folder',
    tone: 'sky',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'qihu360Transfer',
    kind: 'tool',
    toolTarget: 'qihu360Transfer',
    cardClass: 'qihu360-transfer-workflow-card',
    title: '360转文自动化',
    summary: '流式检索 360 未处理 CPC 官文，按驳回/审查意见/受理/普通通知书 4 分支规划 360 IPMS 转文清单。',
    meta: '6 路并发 · 4 分支路由 · 360 IPMS',
    badge: '跨站转文',
    icon: 'file-folder',
    tone: 'sky',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'qihu360Proposal',
    kind: 'tool',
    toolTarget: 'qihu360Proposal',
    cardClass: 'qihu360-proposal-workflow-card',
    title: '360立案',
    summary: '自动从 360 客户 OA 读取新申请委托与交底书附件，经 EASY 查重与双层 WAL 保护批量建案、上传交底书并闭环提审。',
    meta: '360 OA 委托 · EASY 建案 · 闭环提审',
    badge: '自动建案',
    icon: 'file-folder',
    tone: 'sky',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'yunnanGridProposal',
    kind: 'tool',
    toolTarget: 'yunnanGridProposal',
    cardClass: 'yunnan-grid-proposal-workflow-card',
    title: '云南电网立案',
    summary: '批量解析微信委案文案，智能匹配技术交底书并自动随案上传内置查新检索报告，支持一键建案与提审。',
    meta: '微信文案解析 · 智能匹配 · 内置检索报告',
    badge: '自动建案',
    icon: 'file-folder',
    tone: 'peach',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'mideaOaFeedback',
    kind: 'tool',
    toolTarget: 'mideaOaFeedback',
    cardClass: 'midea-oa-feedback-workflow-card',
    title: '美的OA复审补正反馈',
    summary: '直连美的 IPMS（免 VPN）提取待递交管理编号，联动 EASY 查回执、匹配交底/官方回执与意见陈述书并自动逐案反馈。',
    meta: '直连 IPMS · EASY 查回执 · WAL 防重',
    badge: '跨站协同',
    icon: 'file-folder',
    tone: 'sky',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'lawArticleRemarks',
    kind: 'tool',
    toolTarget: 'lawArticleRemarks',
    cardClass: 'law-article-remarks-workflow-card',
    title: '引用法条自动备注',
    summary: '按我方文号预检处理事项来文，把缺少的引用法条写入 EASY 备注。',
    meta: 'Excel 导入 · 批量预检 · EASY 回读',
    badge: '事项备注',
    icon: 'file-folder',
    tone: 'rose',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'agentQuota',
    kind: 'tool',
    toolTarget: 'agentQuota',
    cardClass: 'agent-quota-workflow-card',
    title: '代理人数据统计',
    summary: '复用已登录 EASY 会话纯接口拉取中国专利新申请与客户自撰案件，计算各代理人月度累计剩余与年度余额。',
    meta: '双站直连 · 月度结转 · Excel/CSV 导出',
    badge: '数据统计',
    icon: 'filing-export',
    tone: 'glacier',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'monthlyReport',
    kind: 'tool',
    toolTarget: 'monthlyReport',
    cardClass: 'monthly-report-workflow-card',
    title: '大客户月度报表',
    summary: '对接 IPEasy-D/X 11 项校准口径，支持 4 位总监 × 51 家大客户月报核对与本地 ZIP 内 XML 保真填表（保留嵌入图片与公式）。',
    meta: '双库取数 · 保真 XML 填表 · 成品 ZIP',
    badge: '月度报表',
    icon: 'filing-export',
    tone: 'sakura',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  },
  {
    id: 'publicationIntake',
    kind: 'tool',
    toolTarget: 'publicationIntake',
    cardClass: 'publication-intake-workflow-card',
    title: '收文公布',
    summary: '扫描腾讯企业邮外所来信，按官文 PDF 第 1 页内容识别公布业务（文字型规则提取 + 图片型视觉 AI 兜底），导出公开号、公开日等著录表。',
    meta: '国际部 · 文字+视觉AI · 交叉校验',
    badge: '涉外收文',
    icon: 'hague-globe',
    tone: 'starlight',
    canUse: true,
    canGuide: true,
    canCopy: false,
    canRemove: false
  }
]

export function oceanModeForScreen(screen: WorkflowScreen): WorkflowOceanMode {
  if (screen === 'sea') return 'sea'
  if (screen === 'ocean') return 'ocean'
  return 'workbench'
}

export function buildWorkflowOceanCards(
  workflows: readonly WorkflowDefinition[],
  helpers: {
    isSystem: (flow: WorkflowDefinition) => boolean
    canUse: (flow: WorkflowDefinition) => boolean
    hasGuide: (flow: WorkflowDefinition) => boolean
  }
): WorkflowOceanCardView[] {
  const catalogCards: WorkflowOceanCardView[] = workflows.map(flow => {
    const preset = CATALOG_PRESENTATION[flow.id]
    const system = helpers.isSystem(flow)
    return {
      id: flow.id,
      kind: 'catalog',
      title: flow.label,
      summary: flow.summary,
      meta: preset?.meta ?? `${flow.steps.length} 步 · 自定义流程`,
      badge: preset?.badge ?? (system ? '系统流程' : '自定义'),
      icon: preset?.icon ?? 'custom-crystal',
      tone: preset?.tone ?? 'prism',
      canUse: helpers.canUse(flow),
      canGuide: helpers.hasGuide(flow),
      canCopy: true,
      canRemove: !system
    }
  })

  return [...catalogCards, ...TOOL_CARDS]
}

export function buildWorkflowOceanStats(cards: readonly WorkflowOceanCardView[]): WorkflowOceanHeroStats {
  const custom = cards.filter(card => card.canRemove).length
  return {
    total: cards.length,
    systemAndTool: cards.length - custom,
    custom
  }
}
