import { defaultWorkflowCatalog, isRunnableWorkflow, isSystemWorkflow, type WorkflowDefinition } from '../catalog'
import { SYSTEM_METADATA, UNCATEGORIZED, WORKFLOW_CATEGORIES, WORKFLOW_CUSTOMERS } from './metadata'
import { buildWorkflowOceanCards } from './presentation'
import { normalizeRoleId, resolveCustomerId, roleLabel, type WorkflowRoleId } from './taxonomy'
import type { WorkflowEntry, WorkflowRecord, WorkflowRegistry, WorkflowSearchFilters, WorkflowSearchResult, WorkspaceRecommendation } from './types'

export function buildWorkflowRegistry(
  workflows: readonly WorkflowDefinition[] = defaultWorkflowCatalog().workflows
): WorkflowRegistry {
  const byId = new Map<string, WorkflowRecord>()
  const categories = new Map(WORKFLOW_CATEGORIES.map(category => [category.id, category]))
  const byCategory = new Map<string, WorkflowRecord[]>()
  const cards = buildWorkflowOceanCards(workflows, {
    isSystem: isSystemWorkflow,
    canUse: flow => isRunnableWorkflow(flow) || flow.id === 'file-manage' || flow.id === 'filing-export' || flow.steps.some(step => Boolean(step.capabilityId)),
    hasGuide: isSystemWorkflow
  })
  for (const [defaultOrder, card] of cards.entries()) {
    if (byId.has(card.id)) throw new Error(`Duplicate workflow ID: ${card.id}`)
    const flow = card.kind === 'catalog' ? workflows[defaultOrder] : undefined
    const source = flow && !isSystemWorkflow(flow) ? 'custom' : 'system'
    const preset = source === 'system' && Object.hasOwn(SYSTEM_METADATA, card.id) ? SYSTEM_METADATA[card.id] : undefined
    if (source === 'system' && (!preset || !categories.has(preset.categoryId) || !card.title || !card.summary)) {
      throw new Error(`Invalid workflow metadata: ${card.id}`)
    }
    const categoryId = preset?.categoryId || (flow?.workspace && categories.has(flow.workspace.categoryId)
      ? flow.workspace.categoryId : UNCATEGORIZED)
    const customerNames = preset?.customerIds?.map(id => WORKFLOW_CUSTOMERS[id]) ?? flow?.workspace?.customerNames ?? []
    const customerIds = preset?.customerIds ?? customerNames.map(name => {
      const resolved = resolveCustomerId(name)
      if (resolved) return resolved
      return `custom:${normalizeWorkflowSearch(name)}`
    })
    const roleIds: WorkflowRoleId[] = preset?.roleIds
      ?? (flow?.workspace?.roleIds ?? []).map(normalizeRoleId).filter((r): r is WorkflowRoleId => r !== null)
    const applicableRoles = roleIds.length > 0
      ? roleIds.map(roleLabel)
      : (preset?.applicableRoles ?? [])
    const recommendation: WorkspaceRecommendation = {
      priority: preset?.recommendation?.priority ?? flow?.workspace?.priority ?? (source === 'system' ? 50 : 20),
      recommendedRoleIds: preset?.recommendation?.recommendedRoleIds ?? [...roleIds],
      recommendedCustomerIds: preset?.recommendation?.recommendedCustomerIds ?? [...customerIds],
      defaultPinForRoleIds: preset?.recommendation?.defaultPinForRoleIds ?? [],
      defaultPinForCustomerIds: preset?.recommendation?.defaultPinForCustomerIds ?? [],
      defaultVisible: preset?.recommendation?.defaultVisible ?? true,
      lifecycle: preset?.recommendation?.lifecycle ?? flow?.workspace?.lifecycle ?? 'active',
    }
    const metadata: WorkflowRecord['metadata'] = {
      id: card.id, title: card.title, shortTitle: card.title, description: card.summary,
      categoryId, customerIds, customerNames,
      tags: [...new Set([card.badge, ...(preset?.tags ?? [])])],
      aliases: preset?.aliases ?? flow?.workspace?.aliases ?? [],
      platforms: preset?.platforms ?? [],
      roleIds,
      applicableRoles,
      patentTypes: preset?.patentTypes ?? [], inputs: preset?.inputs ?? [], outputs: preset?.outputs ?? [],
      operationType: preset?.operationType ?? 'unknown', source, icon: card.icon, tone: card.tone,
      defaultOrder, defaultVisible: recommendation.defaultVisible,
      recommendation,
      ...((preset?.measurement ?? flow?.measurement) ? { measurement: preset?.measurement ?? flow?.measurement } : {}),
    }
    if (card.kind === 'tool' && !card.toolTarget || card.kind === 'catalog' && flow?.id !== card.id) {
      throw new Error(`Invalid workflow entry: ${card.id}`)
    }
    const target: Pick<Extract<WorkflowEntry, { entryType: 'tool' }>, 'entryType' | 'target'>
      | Pick<Extract<WorkflowEntry, { entryType: 'catalog' }>, 'entryType' | 'target'> = card.toolTarget
        ? { entryType: 'tool', target: card.toolTarget }
        : { entryType: 'catalog', target: card.id }
    const requiredCapabilities = flow
      ? [...new Set(flow.steps.map(step => step.capabilityId).filter((cap): cap is string => typeof cap === 'string' && cap.length > 0))]
      : []
    const entry: WorkflowEntry = {
      ...target, workflowId: card.id, requiredCapabilities,
      supportsGuide: card.canGuide, supportsExecution: card.canUse, supportsCopy: card.canCopy,
      supportsEdit: source === 'custom', supportsDelete: card.canRemove
    }
    const record = { metadata, entry, card }
    byId.set(card.id, record)
    const group = byCategory.get(categoryId) ?? []
    group.push(record)
    byCategory.set(categoryId, group)
  }
  return { categories: WORKFLOW_CATEGORIES, workflows: [...byId.values()], get: id => byId.get(id),
    byCategory: categoryId => byCategory.get(categoryId) ?? [] }
}

export function normalizeWorkflowSearch(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
}

function matchesFilters(workflow: WorkflowRecord, filters: WorkflowSearchFilters): boolean {
  const metadata = workflow.metadata
  return (!filters.categoryId || metadata.categoryId === filters.categoryId)
    && (!filters.customerId || metadata.customerIds.includes(filters.customerId))
    && (!filters.platform || metadata.platforms.includes(filters.platform))
    && (!filters.tag || metadata.tags.includes(filters.tag))
    && (!filters.source || metadata.source === filters.source)
    && (!filters.operationType || metadata.operationType === filters.operationType)
}

export function buildWorkflowSearch(registry: WorkflowRegistry) {
  const categoryNames = new Map(registry.categories.map(category => [category.id, category.name]))
  const index = registry.workflows.map(workflow => {
    const m = workflow.metadata
    const groups = [
      { values: [m.title, m.shortTitle], score: 100 },
      { values: m.customerNames, score: 70 },
      { values: [...m.aliases, m.id], score: 60 },
      { values: [categoryNames.get(m.categoryId) ?? '', ...m.tags, ...m.platforms, ...m.patentTypes, ...m.inputs, ...m.outputs], score: 40 },
      { values: [m.description], score: 10 }
    ]
    return { workflow, title: normalizeWorkflowSearch(m.title), groups: groups.map(group => ({
      score: group.score, values: [...new Set(group.values)].map(text => ({ text, normalized: normalizeWorkflowSearch(text) }))
    })) }
  })
  return (query: string, filters: WorkflowSearchFilters = {}): WorkflowSearchResult[] => {
    const normalized = normalizeWorkflowSearch(query)
    const terms = normalized.split(' ').filter(Boolean)
    const results: WorkflowSearchResult[] = []
    for (const item of index) {
      if (!matchesFilters(item.workflow, filters)) continue
      let score = 0
      let matched = 0
      const reasons = new Set<string>()
      for (const term of terms) {
        const group = item.groups.find(value => value.values.some(field => field.normalized.includes(term)))
        if (!group) break
        const match = group.values.find(field => field.normalized.includes(term))
        if (match) reasons.add(match.text)
        score += group.score
        matched += 1
      }
      if (matched !== terms.length) continue
      if (normalized) score += item.title === normalized ? 2000 : item.title.startsWith(normalized) ? 1000 : 0
      results.push({ workflow: item.workflow, score, matchedFields: [...reasons] })
    }
    return results.sort((a, b) => b.score - a.score || a.workflow.metadata.defaultOrder - b.workflow.metadata.defaultOrder)
  }
}
