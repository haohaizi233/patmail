import { roleDefinition, roleLabel, type WorkflowRoleId } from '../registry/taxonomy'
import type { WorkflowRegistry } from '../registry/types'
import { buildAllCustomerTemplates } from './customer-factory'
import { defaultDynamicRules, defaultTemplateLayout } from './schema'
import {
  WORKSPACE_TEMPLATE_SCHEMA_VERSION,
  type TemplateDynamicRules,
  type TemplateMode,
  type TemplateUpdatePolicy,
  type WorkspaceTemplate,
} from './types'
import { computeTemplateRulesFingerprint } from './version'

const SYSTEM_TIMESTAMP = '2026-12-08T00:00:00.000Z'

export interface SystemTemplateDefinition {
  id: string
  version: number
  name: string
  description: string
  domain: string
  roleIds: WorkflowRoleId[]
  tags: string[]
  mode: TemplateMode
  defaultUpdateMode: TemplateUpdatePolicy
  rules?: Partial<TemplateDynamicRules>
}

export const SYSTEM_ROLE_TEMPLATE_DEFINITIONS: readonly SystemTemplateDefinition[] = [
  {
    id: 'sys-role-domestic',
    version: 2,
    name: '国内流程专员',
    description: '聚焦国内官文转文、自动发文、费减与质量筛查工作流。',
    domain: '国内专利流程',
    roleIds: ['domestic-process'],
    tags: ['系统模板', '国内流程', '动态规则'],
    mode: 'dynamic',
    defaultUpdateMode: 'follow',
    rules: {
      roleIds: ['domestic-process'],
      applicableRoles: [roleLabel('domestic-process')],
      maxDefaultPins: 4,
      defaultPinPolicy: 'ranked',
      pinUpdatePolicy: 'preserve-and-fill',
      defaultSort: 'default',
    },
  },
  {
    id: 'sys-role-foreign',
    version: 2,
    name: '涉外流程专员',
    description: '聚焦 PCT 提醒、官文同步、海牙新申请与涉外请款工作流。',
    domain: '涉外专利流程',
    roleIds: ['international-process'],
    tags: ['系统模板', '涉外流程', '动态规则'],
    mode: 'dynamic',
    defaultUpdateMode: 'follow',
    rules: {
      roleIds: ['international-process'],
      applicableRoles: [roleLabel('international-process')],
      maxDefaultPins: 4,
      defaultPinPolicy: 'ranked',
      pinUpdatePolicy: 'preserve-and-fill',
      defaultSort: 'default',
    },
  },
  {
    id: 'sys-role-finance',
    version: 2,
    name: '财务人员',
    description: '聚焦财务请款、汇率核对与账单导出工具。',
    domain: '财务请款',
    roleIds: ['finance'],
    tags: ['系统模板', '财务请款', '动态规则'],
    mode: 'dynamic',
    defaultUpdateMode: 'follow',
    rules: {
      roleIds: ['finance'],
      applicableRoles: [roleLabel('finance')],
      maxDefaultPins: 4,
      defaultPinPolicy: 'ranked',
      pinUpdatePolicy: 'preserve-and-fill',
      defaultSort: 'default',
    },
  },
  {
    id: 'sys-role-custom',
    version: 2,
    name: '自定义工作台',
    description: '保持标准分类秩序的空白自定义起点。',
    domain: '通用工作台',
    roleIds: ['custom'],
    tags: ['系统模板', '标准布局'],
    mode: 'snapshot',
    defaultUpdateMode: 'manual',
  },
]

function materializeSystemRoleTemplate(def: SystemTemplateDefinition): WorkspaceTemplate {
  const primaryRole = def.roleIds[0] ?? 'custom'
  const roleMeta = roleDefinition(primaryRole)
  const tpl: WorkspaceTemplate = {
    id: def.id,
    name: def.name,
    description: def.description,
    domain: def.domain,
    roleIds: [...def.roleIds],
    applicableRoles: def.roleIds.map(roleLabel),
    customerIds: [],
    tags: [...def.tags],
    icon: roleMeta.icon,
    tone: roleMeta.tone,
    source: 'system',
    mode: def.mode,
    version: def.version,
    schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
    readonly: true,
    createdAt: SYSTEM_TIMESTAMP,
    updatedAt: SYSTEM_TIMESTAMP,
    defaultUpdateMode: def.defaultUpdateMode,
    generatedBy: 'system-role',
    layout: defaultTemplateLayout(),
    ...(def.mode === 'dynamic'
      ? {
          rules: {
            ...defaultDynamicRules(),
            ...def.rules,
          },
        }
      : {}),
  }
  return {
    ...tpl,
    rulesFingerprint: computeTemplateRulesFingerprint(tpl),
  }
}

export function buildBuiltinTemplates(registry?: WorkflowRegistry): WorkspaceTemplate[] {
  const roleTemplates = SYSTEM_ROLE_TEMPLATE_DEFINITIONS.map(materializeSystemRoleTemplate)
  if (!registry) return roleTemplates

  const customerTemplates = buildAllCustomerTemplates(registry)
  const customIdx = roleTemplates.findIndex(t => t.id === 'sys-role-custom')
  if (customIdx < 0) return [...roleTemplates, ...customerTemplates]
  return [
    ...roleTemplates.slice(0, customIdx),
    ...customerTemplates,
    ...roleTemplates.slice(customIdx),
  ]
}
