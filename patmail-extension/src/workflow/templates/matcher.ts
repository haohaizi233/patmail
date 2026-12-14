import { customerDefinition, normalizeRoleId, roleLabel, type WorkflowRoleId } from '../registry/taxonomy'
import type { WorkflowRecord, WorkflowRegistry } from '../registry/types'
import { defaultDynamicRules, normalizeTemplateLayout } from './schema'
import type {
  TemplateDynamicRules,
  TemplateLayout,
  TemplateMatchResult,
  WorkflowMatchReason,
  WorkspaceTemplate,
} from './types'

function effectiveRuleRoleIds(rules: TemplateDynamicRules): WorkflowRoleId[] {
  const fromIds = rules.roleIds ?? []
  const fromLabels = rules.applicableRoles
    .map(normalizeRoleId)
    .filter((r): r is WorkflowRoleId => r !== null)
  return [...new Set([...fromIds, ...fromLabels])]
}

function effectiveTemplateRoleIds(template: WorkspaceTemplate, rules?: TemplateDynamicRules): WorkflowRoleId[] {
  const fromTpl = [
    ...(template.roleIds ?? []),
    ...template.applicableRoles.map(normalizeRoleId).filter((r): r is WorkflowRoleId => r !== null),
  ]
  const fromRules = rules ? effectiveRuleRoleIds(rules) : []
  return [...new Set([...fromTpl, ...fromRules])]
}

function hasCondition(rules: TemplateDynamicRules): boolean {
  return (
    rules.matchAll === true ||
    rules.categoryIds.length > 0 ||
    rules.customerIds.length > 0 ||
    effectiveRuleRoleIds(rules).length > 0 ||
    rules.applicableRoles.length > 0 ||
    rules.platforms.length > 0 ||
    rules.tags.length > 0 ||
    rules.patentTypes.length > 0 ||
    rules.operationTypes.length > 0 ||
    rules.sources.length > 0
  )
}

interface DimensionMatchEvaluation {
  matched: boolean
  reasons: string[]
  matchedDimensions: string[]
}

function evaluateRuleDimensions(
  record: WorkflowRecord,
  rules: TemplateDynamicRules,
  registry: WorkflowRegistry
): DimensionMatchEvaluation {
  const m = record.metadata
  const reasons: string[] = []
  const matchedDimensions: string[] = []

  if (rules.includeCustomWorkflows === false && m.source === 'custom') {
    return { matched: false, reasons: [], matchedDimensions: [] }
  }

  if (rules.categoryIds.length) {
    if (!rules.categoryIds.includes(m.categoryId)) return { matched: false, reasons: [], matchedDimensions: [] }
    const catName = registry.categories.find(c => c.id === m.categoryId)?.name ?? m.categoryId
    matchedDimensions.push('categoryIds')
    reasons.push(`属于「${catName}」业务分类`)
  }

  if (rules.customerIds.length) {
    const matchedCustomers = rules.customerIds.filter(id => m.customerIds.includes(id))
    if (!matchedCustomers.length) return { matched: false, reasons: [], matchedDimensions: [] }
    const names = matchedCustomers.map(id => customerDefinition(id)?.name ?? id).join('、')
    matchedDimensions.push('customerIds')
    reasons.push(`属于「${names}」客户专案`)
  }

  const ruleRoles = effectiveRuleRoleIds(rules)
  if (ruleRoles.length || rules.applicableRoles.length) {
    const matchedRoleIds = ruleRoles.filter(r => m.roleIds.includes(r))
    const matchedLegacy = rules.applicableRoles.filter(r => m.applicableRoles.includes(r))
    if (!matchedRoleIds.length && !matchedLegacy.length) {
      return { matched: false, reasons: [], matchedDimensions: [] }
    }
    const labels = [...new Set([...matchedRoleIds.map(roleLabel), ...matchedLegacy])].join('、')
    matchedDimensions.push('roleIds')
    reasons.push(`适用「${labels}」岗位`)
  }

  if (rules.platforms.length) {
    const hit = rules.platforms.filter(p => m.platforms.includes(p))
    if (!hit.length) return { matched: false, reasons: [], matchedDimensions: [] }
    matchedDimensions.push('platforms')
    reasons.push(`支持平台：${hit.join('、')}`)
  }

  if (rules.tags.length) {
    const hit = rules.tags.filter(t => m.tags.includes(t))
    if (!hit.length) return { matched: false, reasons: [], matchedDimensions: [] }
    matchedDimensions.push('tags')
    reasons.push(`包含标签：${hit.join('、')}`)
  }

  if (rules.patentTypes.length) {
    const hit = rules.patentTypes.filter(pt => m.patentTypes.includes(pt))
    if (!hit.length) return { matched: false, reasons: [], matchedDimensions: [] }
    matchedDimensions.push('patentTypes')
    reasons.push(`适用专利类型：${hit.join('、')}`)
  }

  if (rules.operationTypes.length) {
    if (!rules.operationTypes.includes(m.operationType)) return { matched: false, reasons: [], matchedDimensions: [] }
    matchedDimensions.push('operationTypes')
    reasons.push(`操作类型符合：${m.operationType}`)
  }

  if (rules.sources.length) {
    if (!rules.sources.includes(m.source)) return { matched: false, reasons: [], matchedDimensions: [] }
    matchedDimensions.push('sources')
    reasons.push(`工作流来源：${m.source === 'system' ? '系统' : '自定义'}`)
  }

  if (rules.matchAll === true && reasons.length === 0) {
    matchedDimensions.push('matchAll')
    reasons.push('全量匹配当前可用工作流')
  }

  return { matched: true, reasons, matchedDimensions }
}

function sortMatched(records: WorkflowRecord[], mode: TemplateDynamicRules['defaultSort']): WorkflowRecord[] {
  if (mode === 'name') {
    return [...records].sort((a, b) => a.metadata.title.localeCompare(b.metadata.title, 'zh-Hans') || a.metadata.id.localeCompare(b.metadata.id))
  }
  if (mode === 'default') {
    return [...records].sort(
      (a, b) =>
        b.metadata.recommendation.priority - a.metadata.recommendation.priority ||
        a.metadata.defaultOrder - b.metadata.defaultOrder ||
        a.metadata.id.localeCompare(b.metadata.id)
    )
  }
  return [...records].sort((a, b) => a.metadata.defaultOrder - b.metadata.defaultOrder || a.metadata.id.localeCompare(b.metadata.id))
}

export const DEFAULT_PIN_RANKING_WEIGHTS = {
  roleMatchBonus: 15,
  customerMatchBonus: 20,
  explicitRolePinBonus: 25,
  explicitCustomerPinBonus: 30,
} as const

function computeRecommendationScore(
  record: WorkflowRecord,
  tplRoles: ReadonlySet<WorkflowRoleId>,
  tplCustomers: ReadonlySet<string>
): number {
  const m = record.metadata
  const rec = m.recommendation
  let score = rec.priority
  if (m.roleIds.some(r => tplRoles.has(r))) score += DEFAULT_PIN_RANKING_WEIGHTS.roleMatchBonus
  if (m.customerIds.some(c => tplCustomers.has(c))) score += DEFAULT_PIN_RANKING_WEIGHTS.customerMatchBonus
  if (rec.defaultPinForRoleIds.some(r => tplRoles.has(r))) score += DEFAULT_PIN_RANKING_WEIGHTS.explicitRolePinBonus
  if (rec.defaultPinForCustomerIds.some(c => tplCustomers.has(c))) score += DEFAULT_PIN_RANKING_WEIGHTS.explicitCustomerPinBonus
  return score
}

export interface DefaultPinCandidatePool {
  policy: 'ranked' | 'explicit-only' | 'none'
  maxPins: number
  explicitIds: string[]
  rankedEligibleIds: string[]
  eligibleSet: ReadonlySet<string>
}

function buildDefaultPinCandidatePool(
  template: WorkspaceTemplate,
  registry: WorkflowRegistry,
  baseLayout: TemplateLayout,
  matchedRecords: WorkflowRecord[],
  excluded: ReadonlySet<string>,
  scores: ReadonlyMap<string, number>
): DefaultPinCandidatePool {
  if (template.mode === 'snapshot') {
    const templateHiddenSet = new Set(baseLayout.hiddenWorkflowIds)
    const explicitIds = [...new Set(baseLayout.pinnedWorkflowIds)].filter(id => {
      const rec = registry.get(id)
      return Boolean(rec && rec.metadata.recommendation.lifecycle === 'active' && !templateHiddenSet.has(id))
    })
    return {
      policy: 'explicit-only',
      maxPins: explicitIds.length,
      explicitIds,
      rankedEligibleIds: [...explicitIds],
      eligibleSet: new Set(explicitIds),
    }
  }

  const rules = template.rules ?? defaultDynamicRules()
  const policy = rules.defaultPinPolicy ?? 'ranked'
  const maxPins = rules.maxDefaultPins ?? 4
  if (policy === 'none' || maxPins === 0) {
    return {
      policy,
      maxPins: 0,
      explicitIds: [],
      rankedEligibleIds: [],
      eligibleSet: new Set<string>(),
    }
  }

  const explicitIds = [
    ...new Set([
      ...rules.pinnedWorkflowIds.filter(id => {
        const rec = registry.get(id)
        return Boolean(rec && rec.metadata.recommendation.lifecycle === 'active' && !excluded.has(id))
      }),
      ...baseLayout.pinnedWorkflowIds.filter(id => {
        const rec = registry.get(id)
        return Boolean(rec && rec.metadata.recommendation.lifecycle === 'active' && !excluded.has(id))
      }),
    ]),
  ]

  if (policy === 'explicit-only') {
    const capped = rules.maxDefaultPins !== undefined ? explicitIds.slice(0, rules.maxDefaultPins) : explicitIds
    return {
      policy,
      maxPins: rules.maxDefaultPins !== undefined ? rules.maxDefaultPins : capped.length,
      explicitIds: capped,
      rankedEligibleIds: [...capped],
      eligibleSet: new Set(capped),
    }
  }

  const explicitSet = new Set(explicitIds)
  const templateHiddenSet = new Set(baseLayout.hiddenWorkflowIds)
  const candidates = matchedRecords
    .filter(
      r =>
        r.metadata.recommendation.defaultVisible !== false &&
        !excluded.has(r.metadata.id) &&
        (!templateHiddenSet.has(r.metadata.id) || explicitSet.has(r.metadata.id))
    )
    .sort(
      (a, b) =>
        (scores.get(b.metadata.id) ?? b.metadata.recommendation.priority) -
          (scores.get(a.metadata.id) ?? a.metadata.recommendation.priority) ||
        a.metadata.defaultOrder - b.metadata.defaultOrder ||
        a.metadata.id.localeCompare(b.metadata.id)
    )
    .map(r => r.metadata.id)

  const rankedEligibleIds: string[] = [...explicitIds]
  const seen = new Set(rankedEligibleIds)
  for (const id of candidates) {
    if (!seen.has(id)) {
      seen.add(id)
      rankedEligibleIds.push(id)
    }
  }

  return {
    policy,
    maxPins,
    explicitIds,
    rankedEligibleIds,
    eligibleSet: new Set(rankedEligibleIds),
  }
}

/**
 * Compute the unified default-pin candidate pool for a template against a registry.
 * Shared by both template matching (preview/apply) and workspace resolution (preserve-and-fill).
 */
export function getDefaultPinCandidatePool(
  template: WorkspaceTemplate,
  registry: WorkflowRegistry,
  match?: TemplateMatchResult
): DefaultPinCandidatePool {
  const resolvedMatch = match ?? resolveTemplateMatch(template, registry)
  const baseLayout = normalizeTemplateLayout(template.layout)
  if (template.mode === 'snapshot') {
    return buildDefaultPinCandidatePool(template, registry, baseLayout, [], new Set(), new Map())
  }
  const rules = template.rules ?? defaultDynamicRules()
  const excluded = new Set(rules.excludeWorkflowIds)
  const matchedRecords: WorkflowRecord[] = []
  const scores = new Map<string, number>()
  for (const id of resolvedMatch.matchedWorkflowIds) {
    const rec = registry.get(id)
    if (rec) {
      matchedRecords.push(rec)
      scores.set(id, resolvedMatch.matchReasons[id]?.recommendationScore ?? rec.metadata.recommendation.priority)
    }
  }
  return buildDefaultPinCandidatePool(template, registry, baseLayout, matchedRecords, excluded, scores)
}

function selectDefaultPinnedIds(
  template: WorkspaceTemplate,
  baseLayout: TemplateLayout,
  matchedRecords: WorkflowRecord[],
  excluded: ReadonlySet<string>,
  registry: WorkflowRegistry,
  scores: ReadonlyMap<string, number>
): string[] {
  const pool = buildDefaultPinCandidatePool(template, registry, baseLayout, matchedRecords, excluded, scores)
  return pool.rankedEligibleIds.slice(0, pool.maxPins)
}

/**
 * Evaluate a snapshot or dynamic template against the live WorkflowRegistry.
 * Precedence: lifecycle restriction > excludeWorkflowIds > includeWorkflowIds > declarative rules > default layout policy.
 */
export function resolveTemplateMatch(template: WorkspaceTemplate, registry: WorkflowRegistry): TemplateMatchResult {
  const baseLayout = normalizeTemplateLayout(template.layout)
  const categorySet = new Set(registry.categories.map(c => c.id))
  const matchReasons: Record<string, WorkflowMatchReason> = {}
  const unavailableWorkflowIds: string[] = []

  if (template.mode === 'snapshot') {
    const matchedIds: string[] = []
    for (const w of registry.workflows) {
      const id = w.metadata.id
      const lifecycle = w.metadata.recommendation.lifecycle
      if (lifecycle !== 'active') {
        unavailableWorkflowIds.push(id)
        matchReasons[id] = {
          workflowId: id,
          matched: false,
          reasons: [lifecycle === 'disabled' ? '工作流已停用' : '工作流已废弃'],
          matchedDimensions: [],
          excludedBy: `lifecycle:${lifecycle}`,
          recommendationScore: 0,
        }
        continue
      }
      if (baseLayout.hiddenWorkflowIds.includes(id)) {
        matchReasons[id] = {
          workflowId: id,
          matched: false,
          reasons: ['已在模板布局中隐藏'],
          matchedDimensions: [],
          excludedBy: 'layout:hiddenWorkflowIds',
          recommendationScore: 0,
        }
        continue
      }
      matchedIds.push(id)
      matchReasons[id] = {
        workflowId: id,
        matched: true,
        reasons: ['静态快照模板包含该工作流'],
        matchedDimensions: ['snapshot'],
        recommendationScore: w.metadata.recommendation.priority,
      }
    }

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
      unavailableWorkflowIds,
      recommendedWorkflowIds: matchedIds,
      missingWorkflowIds,
      unknownCategoryIds,
      matchReasons,
    }
  }

  const rules = template.rules ?? defaultDynamicRules()
  const excluded = new Set(rules.excludeWorkflowIds)
  const included = new Set(rules.includeWorkflowIds)
  const conditionActive = hasCondition(rules)

  const matchedRecords: WorkflowRecord[] = []
  const excludedWorkflowIds: string[] = []

  const tplRoles = new Set(effectiveTemplateRoleIds(template, rules))
  const tplCustomers = new Set([...template.customerIds, ...rules.customerIds])
  const scoreMap = new Map<string, number>()

  for (const record of registry.workflows) {
    const id = record.metadata.id
    const lifecycle = record.metadata.recommendation.lifecycle
    if (lifecycle !== 'active') {
      unavailableWorkflowIds.push(id)
      matchReasons[id] = {
        workflowId: id,
        matched: false,
        reasons: [lifecycle === 'disabled' ? '工作流已停用，不可匹配或执行' : '工作流已废弃'],
        matchedDimensions: [],
        excludedBy: `lifecycle:${lifecycle}`,
        recommendationScore: 0,
      }
      continue
    }

    if (excluded.has(id)) {
      excludedWorkflowIds.push(id)
      matchReasons[id] = {
        workflowId: id,
        matched: false,
        reasons: ['被模板规则明确排除'],
        matchedDimensions: [],
        excludedBy: 'rule:excludeWorkflowIds',
        recommendationScore: 0,
      }
      continue
    }

    if (included.has(id)) {
      const score = computeRecommendationScore(record, tplRoles, tplCustomers) + 100
      scoreMap.set(id, score)
      matchedRecords.push(record)
      matchReasons[id] = {
        workflowId: id,
        matched: true,
        reasons: ['被模板规则明确包含'],
        matchedDimensions: ['includeWorkflowIds'],
        recommendationScore: score,
      }
      continue
    }

    if (conditionActive) {
      const evaluation = evaluateRuleDimensions(record, rules, registry)
      if (evaluation.matched) {
        const score = computeRecommendationScore(record, tplRoles, tplCustomers)
        scoreMap.set(id, score)
        matchedRecords.push(record)
        matchReasons[id] = {
          workflowId: id,
          matched: true,
          reasons: evaluation.reasons,
          matchedDimensions: evaluation.matchedDimensions,
          recommendationScore: score,
        }
        continue
      }
    }

    matchReasons[id] = {
      workflowId: id,
      matched: false,
      reasons: [conditionActive ? '未满足当前动态模板条件' : '模板未配置匹配条件'],
      matchedDimensions: [],
      recommendationScore: 0,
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

  const pinnedWorkflowIds = selectDefaultPinnedIds(template, baseLayout, sorted, excluded, registry, scoreMap)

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

  const recommendedWorkflowIds = [...sorted]
    .sort(
      (a, b) =>
        (scoreMap.get(b.metadata.id) ?? b.metadata.recommendation.priority) -
          (scoreMap.get(a.metadata.id) ?? a.metadata.recommendation.priority) ||
        a.metadata.defaultOrder - b.metadata.defaultOrder ||
        a.metadata.id.localeCompare(b.metadata.id)
    )
    .map(r => r.metadata.id)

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
    unavailableWorkflowIds,
    recommendedWorkflowIds,
    missingWorkflowIds,
    unknownCategoryIds,
    matchReasons,
  }
}
