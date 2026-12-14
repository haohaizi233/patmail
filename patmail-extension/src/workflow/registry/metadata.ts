import type { WorkflowCategory, WorkflowMetadata } from './types'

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
  cmb: '招商银行', qihu360: '奇虎360', jihua: '季华实验室', pengcheng: '鹏城实验室',
  geely: '吉利', goertek: '歌尔', midea: '美的'
} as const

type MetadataPreset = Pick<WorkflowMetadata, 'categoryId' | 'operationType'>
  & Partial<Pick<WorkflowMetadata, 'aliases' | 'platforms' | 'tags' | 'applicableRoles' | 'patentTypes' | 'inputs' | 'outputs'>>
  & { customerIds?: (keyof typeof WORKFLOW_CUSTOMERS)[] }

export const SYSTEM_METADATA: Readonly<Record<string, MetadataPreset>> = {
  'pct-reminder': { categoryId: 'mail-processing', operationType: 'hybrid', platforms: ['EASY'], patentTypes: ['PCT'], applicableRoles: ['涉外流程专员'], inputs: ['表格'], outputs: ['邮件草稿'] },
  'pct-pengcheng': { categoryId: 'mail-processing', operationType: 'hybrid', platforms: ['EASY'], patentTypes: ['PCT'], applicableRoles: ['涉外流程专员'], customerIds: ['pengcheng'], aliases: ['鹏城'], inputs: ['表格'], outputs: ['邮件草稿'] },
  'file-manage': { categoryId: 'mail-processing', operationType: 'hybrid', platforms: ['EASY'], aliases: ['自动发文'], applicableRoles: ['国内流程专员'], inputs: ['案件文件'], outputs: ['邮件草稿'] },
  'filing-export': { categoryId: 'data-analytics', operationType: 'readonly', platforms: ['EASY'], applicableRoles: ['国内流程专员'], inputs: ['递交记录'], outputs: ['Excel'] },
  hague: { categoryId: 'patent-application', operationType: 'hybrid', platforms: ['EASY', 'eHague'], aliases: ['WIPO', '海牙', 'Hague', 'eHague'], patentTypes: ['外观设计'], applicableRoles: ['涉外流程专员'], inputs: ['申请材料'], outputs: ['申请草稿', 'Summary'] },
  jihua: { categoryId: 'customer-collaboration', operationType: 'hybrid', customerIds: ['jihua'], platforms: ['季华平台'], aliases: ['季华', '上传'], tags: ['文件上传'], applicableRoles: ['客户专案人员'], inputs: ['案件文件'], outputs: ['上传回执'] },
  billing: { categoryId: 'finance-billing', operationType: 'readonly', customerIds: ['goertek', 'midea'], platforms: ['EASY'], aliases: ['歌尔涉外', '美的涉外', '美的 PCT'], patentTypes: ['PCT'], applicableRoles: ['财务人员'], inputs: ['账单'], outputs: ['Excel'] },
  pctNotice: { categoryId: 'official-sync', operationType: 'hybrid', platforms: ['EASY'], aliases: ['PCT 官文', '官文同步'], patentTypes: ['PCT'], applicableRoles: ['涉外流程专员'], inputs: ['官文'], outputs: ['回传结果'] },
  feeReduce: { categoryId: 'patent-application', operationType: 'hybrid', platforms: ['EASY'], aliases: ['费减'], applicableRoles: ['国内流程专员'], inputs: ['我方文号'], outputs: ['费减递交'] },
  mismatchCheck: { categoryId: 'quality-inspection', operationType: 'readonly', platforms: ['EASY'], applicableRoles: ['国内流程专员'], inputs: ['申请附件'], outputs: ['异常清单'] },
  geelyProposal: { categoryId: 'proposal-management', operationType: 'hybrid', customerIds: ['geely'], platforms: ['EASY', '腾讯企业邮'], applicableRoles: ['客户专案人员'], inputs: ['文号清单', '委托邮件', '交底书 Excel'], outputs: ['建案核对清单', '提案建案回执'] },
  cmbTransfer: { categoryId: 'official-transfer', operationType: 'readonly', customerIds: ['cmb'], platforms: ['EASY'], aliases: ['招行', '招商'], patentTypes: ['CPC'], applicableRoles: ['国内流程专员', '客户专案人员'], inputs: ['CPC 官文'], outputs: ['转文计划'] },
  qihu360Transfer: { categoryId: 'official-transfer', operationType: 'hybrid', customerIds: ['qihu360'], platforms: ['EASY', 'IPMS'], aliases: ['360', '奇虎'], tags: ['跨平台协同'], patentTypes: ['CPC'], applicableRoles: ['国内流程专员', '客户专案人员'], inputs: ['CPC 官文'], outputs: ['转文计划', '提交回执'] },
  lawArticleRemarks: { categoryId: 'official-sync', operationType: 'hybrid', platforms: ['EASY'], aliases: ['引用法条', '法条备注', '处理事项备注'], applicableRoles: ['国内流程专员'], inputs: ['我方文号', 'Excel'], outputs: ['处理事项备注', 'Excel 核对清单'] },
  mideaOaFeedback: { categoryId: 'customer-collaboration', operationType: 'hybrid', customerIds: ['midea'], platforms: ['EASY', '美的 IPMS', '腾讯企业邮'], aliases: ['美的', 'Midea', 'IPMS', 'OA反馈', '复审补正'], tags: ['跨平台协同', 'OA反馈'], patentTypes: ['国内专利'], applicableRoles: ['国内流程专员', '客户专案人员'], inputs: ['管理编号', '文件清单', '官方回执与陈述书'], outputs: ['IPMS 提交回执', '核对清单'] },
  agentQuota: { categoryId: 'data-analytics', operationType: 'hybrid', platforms: ['EASY'], aliases: ['代理人额度统计', '代理人数据统计', '额度统计'], applicableRoles: ['国内流程专员'], inputs: ['EASY 专利查询', '案件清单 Excel'], outputs: ['代理额度统计 Excel', 'CSV'] }
}
