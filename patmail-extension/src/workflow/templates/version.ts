import type { WorkflowRegistry } from '../registry/types'
import type { TemplateDynamicRules, TemplateLayout, WorkspaceTemplate } from './types'

export const TEMPLATE_ENGINE_VERSION = 2 as const
export const WORKFLOW_REGISTRY_VERSION = 2 as const

function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i))
    hash = (hash * prime) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, '0')
}

function stableSortSet(values: readonly string[] | undefined): string[] {
  if (!values?.length) return []
  return [...new Set(values)].sort()
}

function stableRecord(obj: Record<string, string[]> | undefined): Record<string, string[]> {
  if (!obj) return {}
  const out: Record<string, string[]> = {}
  for (const key of Object.keys(obj).sort()) {
    out[key] = [...(obj[key] ?? [])]
  }
  return out
}

function canonicalLayout(layout: TemplateLayout): Record<string, unknown> {
  return {
    categoryOrder: [...layout.categoryOrder],
    favoriteOrder: [...layout.favoriteOrder],
    favoriteWorkflowIds: stableSortSet(layout.favoriteWorkflowIds),
    flatWorkflowOrder: [...layout.flatWorkflowOrder],
    hiddenCategoryIds: stableSortSet(layout.hiddenCategoryIds),
    hiddenWorkflowIds: stableSortSet(layout.hiddenWorkflowIds),
    pinnedWorkflowIds: [...layout.pinnedWorkflowIds],
    preferredLandingView: layout.preferredLandingView,
    showRecent: layout.showRecent,
    showRecommendations: layout.showRecommendations,
    workflowOrderByCategory: stableRecord(layout.workflowOrderByCategory),
  }
}

function canonicalRules(rules: TemplateDynamicRules | undefined): Record<string, unknown> | null {
  if (!rules) return null
  return {
    applicableRoles: stableSortSet(rules.applicableRoles),
    categoryIds: stableSortSet(rules.categoryIds),
    customerIds: stableSortSet(rules.customerIds),
    defaultPinPolicy: rules.defaultPinPolicy ?? 'ranked',
    defaultSort: rules.defaultSort,
    excludeWorkflowIds: stableSortSet(rules.excludeWorkflowIds),
    includeCustomWorkflows: rules.includeCustomWorkflows ?? false,
    includeWorkflowIds: stableSortSet(rules.includeWorkflowIds),
    matchAll: rules.matchAll ?? false,
    maxDefaultPins: rules.maxDefaultPins ?? 4,
    operationTypes: stableSortSet(rules.operationTypes),
    patentTypes: stableSortSet(rules.patentTypes),
    pinUpdatePolicy: rules.pinUpdatePolicy ?? 'preserve-and-fill',
    pinnedWorkflowIds: [...rules.pinnedWorkflowIds],
    platforms: stableSortSet(rules.platforms),
    roleIds: stableSortSet(rules.roleIds),
    sources: stableSortSet(rules.sources),
    tags: stableSortSet(rules.tags),
  }
}

/**
 * Compute deterministic behavioral fingerprint for a template.
 * Ignores display-only metadata (name, description, timestamps, version)
 * and object property order, while preserving order-sensitive layout arrays.
 */
export function computeTemplateRulesFingerprint(template: WorkspaceTemplate): string {
  const payload = {
    applicableRoles: stableSortSet(template.applicableRoles),
    customerIds: stableSortSet(template.customerIds),
    defaultUpdateMode: template.defaultUpdateMode ?? 'follow',
    id: template.id,
    layout: canonicalLayout(template.layout),
    mode: template.mode,
    roleIds: stableSortSet(template.roleIds),
    rules: template.mode === 'dynamic' ? canonicalRules(template.rules) : null,
  }
  return `fnv1a:${fnv1a64(JSON.stringify(payload))}`
}

/**
 * Compute presentation-only fingerprint (name, description, icon, tone).
 */
export function computeTemplatePresentationFingerprint(template: WorkspaceTemplate): string {
  const payload = {
    description: template.description,
    domain: template.domain,
    icon: template.icon,
    name: template.name,
    tone: template.tone,
  }
  return `pres:${fnv1a64(JSON.stringify(payload))}`
}

/**
 * Compute deterministic fingerprint of the WorkflowRegistry's business metadata.
 */
export function computeRegistryFingerprint(registry: WorkflowRegistry): string {
  const workflows = [...registry.workflows]
    .sort((a, b) => a.metadata.id.localeCompare(b.metadata.id))
    .map(w => ({
      applicableRoles: stableSortSet(w.metadata.applicableRoles),
      categoryId: w.metadata.categoryId,
      customerIds: stableSortSet(w.metadata.customerIds),
      defaultOrder: w.metadata.defaultOrder,
      defaultPinForCustomerIds: stableSortSet(w.metadata.recommendation.defaultPinForCustomerIds),
      defaultPinForRoleIds: stableSortSet(w.metadata.recommendation.defaultPinForRoleIds),
      defaultVisible: w.metadata.recommendation.defaultVisible,
      id: w.metadata.id,
      lifecycle: w.metadata.recommendation.lifecycle,
      operationType: w.metadata.operationType,
      patentTypes: stableSortSet(w.metadata.patentTypes),
      platforms: stableSortSet(w.metadata.platforms),
      priority: w.metadata.recommendation.priority,
      roleIds: stableSortSet(w.metadata.roleIds),
      source: w.metadata.source,
      tags: stableSortSet(w.metadata.tags),
    }))
  const categories = [...registry.categories]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(c => ({ defaultOrder: c.defaultOrder, defaultVisible: c.defaultVisible, id: c.id }))
  return `reg:${fnv1a64(JSON.stringify({ categories, workflows }))}`
}
