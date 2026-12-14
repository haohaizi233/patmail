import {
  customerDefinition,
  roleLabel,
  templateIdForCustomer,
  WORKFLOW_CUSTOMER_REGISTRY,
} from '../registry/taxonomy'
import type { WorkflowRegistry } from '../registry/types'
import { defaultDynamicRules, defaultTemplateLayout, isSafeTemplateId } from './schema'
import { WORKSPACE_TEMPLATE_SCHEMA_VERSION, type WorkspaceTemplate } from './types'
import { computeTemplateRulesFingerprint } from './version'

const SYSTEM_TIMESTAMP = '2026-12-08T00:00:00.000Z'

function collectKnownCustomerIds(registry: WorkflowRegistry): string[] {
  const seen = new Set<string>(Object.keys(WORKFLOW_CUSTOMER_REGISTRY))
  for (const record of registry.workflows) {
    for (const id of record.metadata.customerIds) {
      if (isSafeTemplateId(id) && !id.startsWith('custom:')) {
        seen.add(id)
      }
    }
  }
  return [...seen]
}

export function buildCustomerTemplate(customerId: string, registry: WorkflowRegistry): WorkspaceTemplate | null {
  if (!isSafeTemplateId(customerId)) return null
  const matching = registry.workflows.filter(
    w => w.metadata.recommendation.lifecycle === 'active' && w.metadata.customerIds.includes(customerId)
  )
  if (matching.length === 0) return null

  const known = customerDefinition(customerId)
  const displayName =
    known?.name ??
    matching[0]?.metadata.customerNames[matching[0].metadata.customerIds.indexOf(customerId)] ??
    customerId

  const roleIds = [...new Set(matching.flatMap(w => w.metadata.roleIds))]
  const effectiveRoles = roleIds.length > 0 ? roleIds : (['customer-specialist'] as const)

  const template: WorkspaceTemplate = {
    id: templateIdForCustomer(customerId),
    name: `${customerId === 'qihu360' ? '360' : displayName} 专案工作台`,
    description: known?.description ?? `面向${displayName}专案的动态工作台模板，新增${displayName}工作流将自动归入。`,
    domain: '客户专案',
    roleIds: [...effectiveRoles],
    applicableRoles: effectiveRoles.map(roleLabel),
    customerIds: [customerId],
    tags: ['系统模板', '客户专案', displayName, '动态规则'],
    icon: known?.icon ?? matching[0]?.metadata.icon ?? 'pct-layers',
    tone: known?.tone ?? matching[0]?.metadata.tone ?? 'sky',
    source: 'system',
    mode: 'dynamic',
    version: 1,
    schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
    readonly: true,
    createdAt: SYSTEM_TIMESTAMP,
    updatedAt: SYSTEM_TIMESTAMP,
    defaultUpdateMode: 'follow',
    generatedBy: 'customer-factory',
    layout: defaultTemplateLayout(),
    rules: {
      ...defaultDynamicRules(),
      customerIds: [customerId],
      maxDefaultPins: 4,
      defaultPinPolicy: 'ranked',
      pinUpdatePolicy: 'preserve-and-fill',
      defaultSort: 'default',
    },
  }

  return {
    ...template,
    rulesFingerprint: computeTemplateRulesFingerprint(template),
  }
}

export function buildAllCustomerTemplates(registry: WorkflowRegistry): WorkspaceTemplate[] {
  const customerIds = collectKnownCustomerIds(registry)
  const templates: WorkspaceTemplate[] = []
  for (const customerId of customerIds) {
    const tpl = buildCustomerTemplate(customerId, registry)
    if (tpl) templates.push(tpl)
  }
  return templates
}
