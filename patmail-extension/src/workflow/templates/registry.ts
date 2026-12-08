import type { WorkflowRegistry } from '../registry/types'
import {
  WORKSPACE_TEMPLATE_SCHEMA_VERSION,
  type WorkspaceTemplate,
} from './types'
import { defaultDynamicRules, defaultTemplateLayout } from './schema'

const SYSTEM_TIMESTAMP = '2026-12-08T00:00:00.000Z'

export function buildBuiltinTemplates(registry?: WorkflowRegistry): WorkspaceTemplate[] {
  const byRole = (role: string) =>
    registry
      ? registry.workflows.filter(w => w.metadata.applicableRoles.includes(role))
      : []

  const domestic = byRole('国内流程专员')
  const foreign = byRole('涉外流程专员')
  const finance = byRole('财务人员')

  return [
    {
      id: 'sys-role-domestic',
      name: '国内流程专员',
      description: '聚焦国内官文转文、自动发文、费减与质量筛查工作流。',
      domain: '国内专利流程',
      applicableRoles: ['国内流程专员'],
      customerIds: [],
      tags: ['系统模板', '国内流程'],
      icon: 'file-folder',
      tone: 'rose',
      source: 'system',
      mode: 'dynamic',
      version: 1,
      schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
      readonly: true,
      createdAt: SYSTEM_TIMESTAMP,
      updatedAt: SYSTEM_TIMESTAMP,
      layout: {
        ...defaultTemplateLayout(),
        categoryOrder: [...new Set(domestic.map(w => w.metadata.categoryId))],
        pinnedWorkflowIds: domestic.slice(0, 4).map(w => w.metadata.id),
      },
      rules: {
        ...defaultDynamicRules(),
        applicableRoles: ['国内流程专员'],
        pinnedWorkflowIds: domestic.slice(0, 4).map(w => w.metadata.id),
      },
    },
    {
      id: 'sys-role-foreign',
      name: '涉外流程专员',
      description: '聚焦 PCT 提醒、官文同步、海牙新申请与涉外请款工作流。',
      domain: '涉外专利流程',
      applicableRoles: ['涉外流程专员'],
      customerIds: [],
      tags: ['系统模板', '涉外流程'],
      icon: 'hague-globe',
      tone: 'starlight',
      source: 'system',
      mode: 'dynamic',
      version: 1,
      schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
      readonly: true,
      createdAt: SYSTEM_TIMESTAMP,
      updatedAt: SYSTEM_TIMESTAMP,
      layout: {
        ...defaultTemplateLayout(),
        categoryOrder: [...new Set(foreign.map(w => w.metadata.categoryId))],
        pinnedWorkflowIds: foreign.slice(0, 4).map(w => w.metadata.id),
      },
      rules: {
        ...defaultDynamicRules(),
        applicableRoles: ['涉外流程专员'],
        pinnedWorkflowIds: foreign.slice(0, 4).map(w => w.metadata.id),
      },
    },
    {
      id: 'sys-role-finance',
      name: '财务人员',
      description: '聚焦财务请款、汇率核对与账单导出工具。',
      domain: '财务请款',
      applicableRoles: ['财务人员'],
      customerIds: ['goertek', 'midea'],
      tags: ['系统模板', '财务请款'],
      icon: 'billing-coins',
      tone: 'champagne',
      source: 'system',
      mode: 'dynamic',
      version: 1,
      schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
      readonly: true,
      createdAt: SYSTEM_TIMESTAMP,
      updatedAt: SYSTEM_TIMESTAMP,
      layout: {
        ...defaultTemplateLayout(),
        categoryOrder: [...new Set(finance.map(w => w.metadata.categoryId))],
        pinnedWorkflowIds: finance.slice(0, 4).map(w => w.metadata.id),
      },
      rules: {
        ...defaultDynamicRules(),
        applicableRoles: ['财务人员'],
        pinnedWorkflowIds: finance.slice(0, 4).map(w => w.metadata.id),
      },
    },
    {
      id: 'sys-customer-qihu360',
      name: '360 专案工作台',
      description: '面向奇虎 360 官文转文与跨平台协同的动态模板，未来新增 360 工具将自动归入。',
      domain: '客户专案',
      applicableRoles: ['客户专案人员', '国内流程专员'],
      customerIds: ['qihu360'],
      tags: ['系统模板', '奇虎360', '动态规则'],
      icon: 'pct-layers',
      tone: 'sky',
      source: 'system',
      mode: 'dynamic',
      version: 1,
      schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
      readonly: true,
      createdAt: SYSTEM_TIMESTAMP,
      updatedAt: SYSTEM_TIMESTAMP,
      layout: {
        ...defaultTemplateLayout(),
        categoryOrder: ['official-transfer', 'official-sync'],
        pinnedWorkflowIds: ['qihu360Transfer'],
      },
      rules: {
        ...defaultDynamicRules(),
        customerIds: ['qihu360'],
        pinnedWorkflowIds: ['qihu360Transfer'],
      },
    },
    {
      id: 'sys-role-custom',
      name: '自定义工作台',
      description: '保持标准分类秩序的空白自定义起点。',
      domain: '通用工作台',
      applicableRoles: ['自定义工作台'],
      customerIds: [],
      tags: ['系统模板', '标准布局'],
      icon: 'custom-crystal',
      tone: 'prism',
      source: 'system',
      mode: 'snapshot',
      version: 1,
      schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
      readonly: true,
      createdAt: SYSTEM_TIMESTAMP,
      updatedAt: SYSTEM_TIMESTAMP,
      layout: defaultTemplateLayout(),
    },
  ]
}
