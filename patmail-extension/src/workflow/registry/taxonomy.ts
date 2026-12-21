import type { WorkflowOceanIconId, WorkflowOceanTone } from './presentation-types'

export type WorkflowRoleId =
  | 'domestic-process'
  | 'international-process'
  | 'customer-specialist'
  | 'finance'
  | 'custom'

export interface WorkflowRoleDefinition {
  id: WorkflowRoleId
  label: string
  description: string
  icon: WorkflowOceanIconId
  tone: WorkflowOceanTone
  legacyLabels: readonly string[]
}

export const WORKFLOW_ROLES: readonly WorkflowRoleDefinition[] = [
  {
    id: 'domestic-process',
    label: '国内流程专员',
    description: '聚焦国内官文转文、自动发文、费减与质量筛查工作流。',
    icon: 'file-folder',
    tone: 'rose',
    legacyLabels: ['国内流程专员'],
  },
  {
    id: 'international-process',
    label: '涉外流程专员',
    description: '聚焦 PCT 提醒、官文同步、海牙新申请与涉外请款工作流。',
    icon: 'hague-globe',
    tone: 'starlight',
    legacyLabels: ['涉外流程专员'],
  },
  {
    id: 'customer-specialist',
    label: '客户专案人员',
    description: '聚焦特定客户专案的跨平台协同、提案建案与官文转文工作流。',
    icon: 'pct-layers',
    tone: 'sky',
    legacyLabels: ['客户专案人员'],
  },
  {
    id: 'finance',
    label: '财务人员',
    description: '聚焦财务请款、汇率核对与账单导出工具。',
    icon: 'billing-coins',
    tone: 'champagne',
    legacyLabels: ['财务人员'],
  },
  {
    id: 'custom',
    label: '自定义工作台',
    description: '保持标准分类秩序的空白自定义起点。',
    icon: 'custom-crystal',
    tone: 'prism',
    legacyLabels: ['自定义工作台'],
  },
] as const

export const WORKFLOW_ROLE_IDS: readonly WorkflowRoleId[] = WORKFLOW_ROLES.map(r => r.id)

const ROLE_BY_ID = new Map<string, WorkflowRoleDefinition>(WORKFLOW_ROLES.map(r => [r.id, r]))
const ROLE_BY_LABEL = new Map<string, WorkflowRoleDefinition>()
for (const role of WORKFLOW_ROLES) {
  ROLE_BY_LABEL.set(role.id, role)
  ROLE_BY_LABEL.set(role.label, role)
  for (const legacy of role.legacyLabels) {
    ROLE_BY_LABEL.set(legacy, role)
  }
}

export function isWorkflowRoleId(value: unknown): value is WorkflowRoleId {
  return typeof value === 'string' && ROLE_BY_ID.has(value)
}

export function normalizeRoleId(raw: string): WorkflowRoleId | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  return ROLE_BY_LABEL.get(trimmed)?.id ?? null
}

export function roleLabel(roleId: string): string {
  return ROLE_BY_ID.get(roleId)?.label ?? ROLE_BY_LABEL.get(roleId)?.label ?? roleId
}

export function roleDefinition(roleId: WorkflowRoleId): WorkflowRoleDefinition {
  return ROLE_BY_ID.get(roleId) ?? WORKFLOW_ROLES[0]
}

export interface WorkflowCustomerDefinition {
  id: string
  name: string
  easyCustomerIds: readonly string[]
  aliases: readonly string[]
  icon: WorkflowOceanIconId
  tone: WorkflowOceanTone
  description: string
}

export const WORKFLOW_CUSTOMER_REGISTRY = {
  cmb: {
    id: 'cmb',
    name: '招商银行',
    easyCustomerIds: ['cmb', 'CMB', '招商银行'],
    aliases: ['招行', '招商', '招商银行'],
    icon: 'file-folder',
    tone: 'rose',
    description: '面向招商银行官文转文与专案协同的动态模板。',
  },
  tcl: {
    id: 'tcl',
    name: 'TCL实业',
    easyCustomerIds: ['tcl', 'TCL', 'TCL实业'],
    aliases: ['TCL', 'TCL实业', 'TCL IPMS'],
    icon: 'file-folder',
    tone: 'sky',
    description: '面向 TCL实业 官文打包直传 TCL IPMS 的动态模板。',
  },
  qihu360: {
    id: 'qihu360',
    name: '奇虎360',
    easyCustomerIds: ['qihu360', '360', '奇虎360'],
    aliases: ['360', '奇虎', '奇虎 360', '奇虎360'],
    icon: 'pct-layers',
    tone: 'sky',
    description: '面向奇虎 360 官文转文与跨平台协同的动态模板，未来新增 360 工具将自动归入。',
  },
  jihua: {
    id: 'jihua',
    name: '季华实验室',
    easyCustomerIds: ['jihua', '季华实验室'],
    aliases: ['季华', '季华实验室'],
    icon: 'jihua-flask',
    tone: 'lavender',
    description: '面向季华实验室文件交换与平台协同的动态模板。',
  },
  pengcheng: {
    id: 'pengcheng',
    name: '鹏城实验室',
    easyCustomerIds: ['pengcheng', '鹏城实验室'],
    aliases: ['鹏城', '鹏城实验室'],
    icon: 'pct-bell',
    tone: 'lilac',
    description: '面向鹏城实验室 PCT 提醒与专案发文的动态模板。',
  },
  geely: {
    id: 'geely',
    name: '吉利',
    easyCustomerIds: ['geely', 'GEELY', '吉利'],
    aliases: ['吉利', '吉利汽车', 'geely'],
    icon: 'file-folder',
    tone: 'peach',
    description: '面向吉利提案建案与专案流程的动态模板。',
  },
  goertek: {
    id: 'goertek',
    name: '歌尔',
    easyCustomerIds: ['goertek', 'GOERTEK', '歌尔'],
    aliases: ['歌尔', '歌尔股份', 'goertek'],
    icon: 'billing-coins',
    tone: 'champagne',
    description: '面向歌尔涉外请款与专案流程的动态模板。',
  },
  midea: {
    id: 'midea',
    name: '美的',
    easyCustomerIds: ['midea', 'MIDEA', '美的'],
    aliases: ['美的', 'Midea', '美的集团'],
    icon: 'jihua-flask',
    tone: 'sakura',
    description: '面向美的 OA 复审补正反馈与涉外请款的动态模板。',
  },
  yunnanGrid: {
    id: 'yunnanGrid',
    name: '云南电网',
    easyCustomerIds: ['yunnanGrid', '云南电网', '云南电网有限责任公司'],
    aliases: ['云南电网', '云南电网有限责任公司', '南网云南'],
    icon: 'file-folder',
    tone: 'peach',
    description: '面向云南电网微信委案批量立案、交底书智能匹配与查新检索报告随案上传。',
  },
} as const satisfies Record<string, WorkflowCustomerDefinition>

export type BuiltinCustomerId = keyof typeof WORKFLOW_CUSTOMER_REGISTRY

function normalizeCustomerKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, '')
}

const CUSTOMER_LOOKUP = new Map<string, string>()
for (const entry of Object.values(WORKFLOW_CUSTOMER_REGISTRY)) {
  CUSTOMER_LOOKUP.set(normalizeCustomerKey(entry.id), entry.id)
  CUSTOMER_LOOKUP.set(normalizeCustomerKey(entry.name), entry.id)
  for (const easyId of entry.easyCustomerIds) {
    CUSTOMER_LOOKUP.set(normalizeCustomerKey(easyId), entry.id)
  }
  for (const alias of entry.aliases) {
    CUSTOMER_LOOKUP.set(normalizeCustomerKey(alias), entry.id)
  }
}

export function resolveCustomerId(input: string): string | null {
  const key = normalizeCustomerKey(input)
  if (!key) return null
  return CUSTOMER_LOOKUP.get(key) ?? null
}

export function customerDefinition(customerId: string): WorkflowCustomerDefinition | undefined {
  return (WORKFLOW_CUSTOMER_REGISTRY as Record<string, WorkflowCustomerDefinition>)[customerId]
}

const LEGACY_ROLE_TO_TEMPLATE_ID: Record<WorkflowRoleId, string> = {
  'domestic-process': 'sys-role-domestic',
  'international-process': 'sys-role-foreign',
  'customer-specialist': 'sys-role-custom',
  finance: 'sys-role-finance',
  custom: 'sys-role-custom',
}

export function templateIdForRole(roleId: WorkflowRoleId): string {
  return LEGACY_ROLE_TO_TEMPLATE_ID[roleId]
}

export function templateIdForCustomer(customerId: string): string {
  return `sys-customer-${customerId}`
}

export interface LegacyTemplateResolution {
  templateId: string | null
  roleId?: WorkflowRoleId
  customerId?: string
  recognized: boolean
}

export function resolveLegacyTemplateId(legacy: string | null | undefined): LegacyTemplateResolution {
  if (!legacy || typeof legacy !== 'string') {
    return { templateId: null, recognized: false }
  }
  const trimmed = legacy.trim()
  if (!trimmed) {
    return { templateId: null, recognized: false }
  }

  if (trimmed.startsWith('客户专案人员:')) {
    const rawCustomer = trimmed.slice('客户专案人员:'.length).trim()
    const resolvedCustomer = resolveCustomerId(rawCustomer) ?? (rawCustomer || null)
    if (resolvedCustomer) {
      return {
        templateId: templateIdForCustomer(resolvedCustomer),
        roleId: 'customer-specialist',
        customerId: resolvedCustomer,
        recognized: true,
      }
    }
    return { templateId: null, roleId: 'customer-specialist', recognized: false }
  }

  const normalizedRole = normalizeRoleId(trimmed)
  if (normalizedRole) {
    return {
      templateId: templateIdForRole(normalizedRole),
      roleId: normalizedRole,
      recognized: true,
    }
  }

  if (trimmed.startsWith('sys-role-') || trimmed.startsWith('sys-customer-')) {
    const customerId = trimmed.startsWith('sys-customer-') ? trimmed.slice('sys-customer-'.length) : undefined
    return {
      templateId: trimmed,
      ...(customerId ? { customerId } : {}),
      recognized: true,
    }
  }

  return { templateId: trimmed, recognized: true }
}
