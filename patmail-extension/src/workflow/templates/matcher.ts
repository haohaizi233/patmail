import type { WorkflowRecord, WorkflowRegistry } from '../registry/types'
import { defaultDynamicRules, normalizeTemplateLayout } from './schema'
import type {
  TemplateDynamicRules,
  TemplateLayout,
  TemplateMatchResult,
  WorkspaceTemplate,
} from './types'

function hasCondition(rules: TemplateDynamicRules): boolean {
  return (
    rules.categoryIds.length > 0 ||
    rules.customerIds.length > 0 ||
    rules.applicableRoles.length > 0 ||
    rules.platforms.length > 0 ||
    rules.tags.length > 0 ||
    rules.patentTypes.length > 0 ||
    rules.operationTypes.length > 0 ||
    rules.sources.length > 0
  )
}

function matchesRules(record: WorkflowRecord, rules: TemplateDynamicRules): boolean {
  const m = record.metadata
  if (rules.categoryIds.length && !rules.categoryIds.includes(m.categoryId)) return false
  if (rules.customerIds.length && !rules.customerIds.some(id => m.customerIds.includes(id))) return false
  if (rules.applicableRoles.length && !rules.applicableRoles.some(role => m.applicableRoles.includes(role))) return false
  if (rules.platforms.length && !rules.platforms.some(platform => m.platforms.includes(platform))) return false
  if (rules.tags.length && !rules.tags.some(tag => m.tags.includes(tag))) return false
  if (rules.patentTypes.length && !rules.patentTypes.some(pt => m.patentTypes.includes(pt))) return false
  if (rules.operationTypes.length && !rules.operationTypes.includes(m.operationType)) return false
  if (rules.sources.length && !rules.sources.includes(m.source)) return false
  return true
}

function sortMatched(records: WorkflowRecord[], mode: TemplateDynamicRules['defaultSort']): WorkflowRecord[] {
  if (mode === 'name') {
    return [...records].sort((a, b) => a.metadata.title.localeCompare(b.metadata.title, 'zh-Hans'))
  }
  return [...records].sort((a, b) => a.metadata.defaultOrder - b.metadata.defaultOrder)
}

/**
 * Evaluate a snapshot or dynamic template against the live WorkflowRegistry.
 * Dynamic precedence: excludeWorkflowIds > includeWorkflowIds & rule match > default.
 */
export function resolveTemplateMatch(template: WorkspaceTemplate, registry: WorkflowRegistry): TemplateMatchResult {
  const baseLayout = normalizeTemplateLayout(template.layout)
  const categorySet = new Set(registry.categories.map(c => c.id))

  if (template.mode === 'snapshot') {
    const matchedIds = registry.workflows
      .filter(w => !baseLayout.hiddenWorkflowIds.includes(w.metadata.id))
      .map(w => w.metadata.id)
    const missingWorkflowIds = [
      ...new Set([
        ...baseLayout.pinnedWorkflowIds,
        ...baseLayout.favoriteWorkflowIds,
        ...baseLayout.flatWorkflowOrder,
        ...Object.values(baseLayout.workflowOrderByCategory).flat(),
      ]),
    ].filter(id => !registry.get(id))
    const unknownCategoryIds = [
      ...new Set([...baseLayout.categoryOrder, ...baseLayout.hiddenCategoryIds, ...Object.keys(baseLayout.workflowOrderByCategory)]),
    ].filter(id => !categorySet.has(id))

    return {
      template,
      resolvedLayout: baseLayout,
      matchedWorkflowIds: matchedIds,
      excludedWorkflowIds: [...baseLayout.hiddenWorkflowIds],
      missingWorkflowIds,
      unknownCategoryIds,
    }
  }

  const rules = template.rules ?? defaultDynamicRules()
  const excluded = new Set(rules.excludeWorkflowIds)
  const included = new Set(rules.includeWorkflowIds)
  const conditionActive = hasCondition(rules)

  const matchedRecords: WorkflowRecord[] = []
  const excludedWorkflowIds: string[] = []
  for (const record of registry.workflows) {
    const id = record.metadata.id
    if (excluded.has(id)) {
      excludedWorkflowIds.push(id)
      continue
    }
    if (included.has(id) || (conditionActive && matchesRules(record, rules))) {
      matchedRecords.push(record)
    }
  }

  const sorted = sortMatched(matchedRecords, rules.defaultSort)
  const matchedWorkflowIds = sorted.map(r => r.metadata.id)
  const matchedSet = new Set(matchedWorkflowIds)

  const derivedCategories = [...new Set(sorted.map(r => r.metadata.categoryId))]
  const categoryOrder = [
    ...new Set([
      ...baseLayout.categoryOrder.filter(id => categorySet.has(id)),
      ...derivedCategories,
    ]),
  ]

  const pinnedWorkflowIds = [
    ...new Set([
      ...rules.pinnedWorkflowIds.filter(id => !excluded.has(id) && registry.get(id)),
      ...baseLayout.pinnedWorkflowIds.filter(id => !excluded.has(id) && registry.get(id)),
    ]),
  ]
  if (!pinnedWorkflowIds.length) {
    pinnedWorkflowIds.push(...matchedWorkflowIds.slice(0, 4))
  }

  const hiddenWorkflowIds = [
    ...new Set([
      ...baseLayout.hiddenWorkflowIds,
      ...excludedWorkflowIds,
    ]),
  ].filter(id => !included.has(id) || excluded.has(id))

  const workflowOrderByCategory: Record<string, string[]> = { ...baseLayout.workflowOrderByCategory }
  for (const catId of derivedCategories) {
    const existing = workflowOrderByCategory[catId] ?? []
    const inCat = sorted.filter(r => r.metadata.categoryId === catId).map(r => r.metadata.id)
    workflowOrderByCategory[catId] = [...new Set([...existing.filter(id => matchedSet.has(id)), ...inCat])]
  }

  const resolvedLayout: TemplateLayout = {
    ...baseLayout,
    categoryOrder,
    pinnedWorkflowIds,
    hiddenWorkflowIds,
    workflowOrderByCategory,
    flatWorkflowOrder: [...new Set([...baseLayout.flatWorkflowOrder, ...matchedWorkflowIds])],
  }

  const missingWorkflowIds = [
    ...new Set([...rules.includeWorkflowIds, ...rules.excludeWorkflowIds, ...rules.pinnedWorkflowIds]),
  ].filter(id => !registry.get(id))
  const unknownCategoryIds = [
    ...new Set([...rules.categoryIds, ...baseLayout.categoryOrder, ...baseLayout.hiddenCategoryIds]),
  ].filter(id => !categorySet.has(id))

  return {
    template,
    resolvedLayout,
    matchedWorkflowIds,
    excludedWorkflowIds,
    missingWorkflowIds,
    unknownCategoryIds,
  }
}
