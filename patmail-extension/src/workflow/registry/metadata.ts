import { WORKFLOW_CUSTOMER_REGISTRY, type WorkflowRoleId } from './taxonomy'
import type { WorkflowCategory, WorkflowMetadata, WorkspaceRecommendation } from './types'

export const UNCATEGORIZED = 'uncategorized'

const definitions: ReadonlyArray<readonly [string, string, string, WorkflowCategory['icon'], WorkflowCategory['tone']]> = [
  ['official-transfer', '官文转文', '核对官文并规划客户平台转文。', 'file-folder', 'rose'],
  ['official-sync', '官文同步', '比对并同步不同平台的官方来文。', 'pct-cloud', 'sky'],
  ['mail-processing', '批量发文', '整理案件资料、匹配联系人并生成邮件。', 'pct-bell', 'lilac'],
  ['patent-application', '专利申请', '校验申请材料并办理申请和费用减缓。', 'hague-globe', 'starlight'],
  ['proposal-management', '提案建案', '解析委托信息并准备新提案建案。', 'file-folder', 'peach'],
  ['customer-collaboration', '客户平台协同', '在独立客户平台整理和交换文件。', 'jihua-flask', 'lavender'],
  ['finance-billing', '财务请款', '联动查费、核对汇率并生成请款表。', 'billing-coins', 'champagne'],
  ['quality-inspection', '质量检查', '检查文号与附件，筛出异常记录。', 'fee-shield', 'sakura'],
  ['data-analytics', '数据统计', '汇总递交记录，追溯退回原因。', 'filing-export', 'glacier'],
  [UNCATEGORIZED, '未分类', '浏览尚未指定分类的自定义工作流。', 'custom-crystal', 'prism']
]

export const WORKFLOW_CATEGORIES: readonly WorkflowCategory[] = definitions.map(
  ([id, name, description, icon, tone], defaultOrder) =>
    ({ id, name, description, icon, tone, defaultOrder, defaultVisible: true, builtIn: true })
)

export const WORKFLOW_CUSTOMERS = {
  cmb: WORKFLOW_CUSTOMER_REGISTRY.cmb.name,
  qihu360: WORKFLOW_CUSTOMER_REGISTRY.qihu360.name,
  jihua: WORKFLOW_CUSTOMER_REGISTRY.jihua.name,
  pengcheng: WORKFLOW_CUSTOMER_REGISTRY.pengcheng.name,
  geely: WORKFLOW_CUSTOMER_REGISTRY.geely.name,
  goertek: WORKFLOW_CUSTOMER_REGISTRY.goertek.name,
  midea: WORKFLOW_CUSTOMER_REGISTRY.midea.name,
} as const

export type MetadataPreset = Pick<WorkflowMetadata, 'categoryId' | 'operationType'>
  & Partial<Pick<WorkflowMetadata, 'aliases' | 'platforms' | 'tags' | 'applicableRoles' | 'patentTypes' | 'inputs' | 'outputs'>>
  & {
    customerIds?: (keyof typeof WORKFLOW_CUSTOMERS)[]
    roleIds?: WorkflowRoleId[]
    recommendation?: Partial<WorkspaceRecommendation>
  }

export const SYSTEM_METADATA: Readonly<Record<string, MetadataPreset>> = {
  'pct-reminder': {
    categoryId: 'mail-processing',
    operationType: 'hybrid',
    platforms: ['EASY'],
    patentTypes: ['PCT'],
    roleIds: ['international-process'],
    inputs: ['表格'],
    outputs: ['邮件草稿'],
    recommendation: { priority: 95, defaultPinForRoleIds: ['international-process'], lifecycle: 'active' },
  },
  'pct-pengcheng': {
    categoryId: 'mail-processing',
    operationType: 'hybrid',
    platforms: ['EASY'],
    patentTypes: ['PCT'],
    roleIds: ['international-process'],
    customerIds: ['pengcheng'],
    aliases: ['鹏城'],
    inputs: ['表格'],
    outputs: ['邮件草稿'],
    recommendation: { priority: 85, defaultPinForRoleIds: ['international-process'], defaultPinForCustomerIds: ['pengcheng'], lifecycle: 'active' },
  },
  'file-manage': {
    categoryId: 'mail-processing',
    operationType: 'hybrid',
    platforms: ['EASY'],
    aliases: ['自动发文'],
    roleIds: ['domestic-process'],
    inputs: ['案件文件'],
    outputs: ['邮件草稿'],
    recommendation: { priority: 95, defaultPinForRoleIds: ['domestic-process'], lifecycle: 'active' },
  },
  'filing-export': {
    categoryId: 'data-analytics',
    operationType: 'readonly',
    platforms: ['EASY'],
    roleIds: ['domestic-process'],
    inputs: ['递交记录'],
    outputs: ['Excel'],
    recommendation: { priority: 85, defaultPinForRoleIds: ['domestic-process'], lifecycle: 'active' },
  },
  hague: {
    categoryId: 'patent-application',
    operationType: 'hybrid',
    platforms: ['EASY', 'eHague'],
    aliases: ['WIPO', '海牙', 'Hague', 'eHague'],
    patentTypes: ['外观设计'],
    roleIds: ['international-process'],
    inputs: ['申请材料'],
    outputs: ['申请草稿', 'Summary'],
    recommendation: { priority: 90, defaultPinForRoleIds: ['international-process'], lifecycle: 'active' },
  },
  jihua: {
    categoryId: 'customer-collaboration',
    operationType: 'hybrid',
    customerIds: ['jihua'],
    platforms: ['季华平台'],
    aliases: ['季华', '上传'],
    tags: ['文件上传'],
    roleIds: ['customer-specialist'],
    inputs: ['案件文件'],
    outputs: ['上传回执'],
    recommendation: { priority: 90, defaultPinForCustomerIds: ['jihua'], lifecycle: 'active' },
  },
  billing: {
    categoryId: 'finance-billing',
    operationType: 'readonly',
    customerIds: ['goertek', 'midea'],
    platforms: ['EASY'],
    aliases: ['歌尔涉外', '美的涉外', '美的 PCT'],
    patentTypes: ['PCT'],
    roleIds: ['finance'],
    inputs: ['账单'],
    outputs: ['Excel'],
    recommendation: { priority: 95, defaultPinForRoleIds: ['finance'], defaultPinForCustomerIds: ['goertek'], lifecycle: 'active' },
  },
  pctNotice: {
    categoryId: 'official-sync',
    operationType: 'hybrid',
    platforms: ['EASY'],
    aliases: ['PCT 官文', '官文同步'],
    patentTypes: ['PCT'],
    roleIds: ['international-process'],
    inputs: ['官文'],
    outputs: ['回传结果'],
    recommendation: { priority: 92, defaultPinForRoleIds: ['international-process'], lifecycle: 'active' },
  },
  feeReduce: {
    categoryId: 'patent-application',
    operationType: 'hybrid',
    platforms: ['EASY'],
    aliases: ['费减'],
    roleIds: ['domestic-process'],
    inputs: ['我方文号'],
    outputs: ['费减递交'],
    recommendation: { priority: 90, defaultPinForRoleIds: ['domestic-process'], lifecycle: 'active' },
  },
  mismatchCheck: {
    categoryId: 'quality-inspection',
    operationType: 'readonly',
    platforms: ['EASY'],
    roleIds: ['domestic-process'],
    inputs: ['申请附件'],
    outputs: ['异常清单'],
    recommendation: { priority: 88, defaultPinForRoleIds: ['domestic-process'], lifecycle: 'active' },
  },
  geelyProposal: {
    categoryId: 'proposal-management',
    operationType: 'hybrid',
    customerIds: ['geely'],
    platforms: ['EASY', '腾讯企业邮'],
    roleIds: ['customer-specialist'],
    inputs: ['文号清单', '委托邮件', '交底书 Excel'],
    outputs: ['建案核对清单', '提案建案回执'],
    recommendation: { priority: 92, defaultPinForCustomerIds: ['geely'], lifecycle: 'active' },
  },
  cmbTransfer: {
    categoryId: 'official-transfer',
    operationType: 'readonly',
    customerIds: ['cmb'],
    platforms: ['EASY'],
    aliases: ['招行', '招商'],
    patentTypes: ['CPC'],
    roleIds: ['domestic-process', 'customer-specialist'],
    inputs: ['CPC 官文'],
    outputs: ['转文计划'],
    recommendation: { priority: 75, defaultPinForCustomerIds: ['cmb'], lifecycle: 'active' },
  },
  qihu360Transfer: {
    categoryId: 'official-transfer',
    operationType: 'hybrid',
    customerIds: ['qihu360'],
    platforms: ['EASY', 'IPMS'],
    aliases: ['360', '奇虎'],
    tags: ['跨平台协同'],
    patentTypes: ['CPC'],
    roleIds: ['domestic-process', 'customer-specialist'],
    inputs: ['CPC 官文'],
    outputs: ['转文计划', '提交回执'],
    recommendation: { priority: 82, defaultPinForCustomerIds: ['qihu360'], lifecycle: 'active' },
  },
  lawArticleRemarks: {
    categoryId: 'official-sync',
    operationType: 'hybrid',
    platforms: ['EASY'],
    aliases: ['引用法条', '法条备注', '处理事项备注'],
    roleIds: ['domestic-process'],
    inputs: ['我方文号', 'Excel'],
    outputs: ['处理事项备注', 'Excel 核对清单'],
    recommendation: { priority: 80, lifecycle: 'active' },
  },
  mideaOaFeedback: {
    categoryId: 'customer-collaboration',
    operationType: 'hybrid',
    customerIds: ['midea'],
    platforms: ['EASY', '美的 IPMS', '腾讯企业邮'],
    aliases: ['美的', 'Midea', 'IPMS', 'OA反馈', '复审补正'],
    tags: ['跨平台协同', 'OA反馈'],
    patentTypes: ['国内专利'],
    roleIds: ['domestic-process', 'customer-specialist'],
    inputs: ['管理编号', '文件清单', '官方回执与陈述书'],
    outputs: ['IPMS 提交回执', '核对清单'],
    recommendation: { priority: 84, defaultPinForCustomerIds: ['midea'], lifecycle: 'active' },
  },
  agentQuota: {
    categoryId: 'data-analytics',
    operationType: 'hybrid',
    platforms: ['EASY'],
    aliases: ['代理人额度统计', '代理人数据统计', '额度统计'],
    roleIds: ['domestic-process'],
    inputs: ['EASY 专利查询', '案件清单 Excel'],
    outputs: ['代理额度统计 Excel', 'CSV'],
    recommendation: { priority: 78, lifecycle: 'active' },
  },
}
