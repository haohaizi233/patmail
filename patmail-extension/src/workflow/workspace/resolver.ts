import { resolveTemplateMatch } from '../templates/matcher'
import { defaultTemplateLayout } from '../templates/schema'
import type { TemplateMatchResult, WorkspaceTemplate } from '../templates/types'
import { computeRegistryFingerprint, computeTemplateRulesFingerprint } from '../templates/version'
import { computeWorkspaceUpdateDiff, emptyUpdateDiff } from './diff'
import { reconcileWorkspaceLayout } from './reconcile'
import {
  defaultTemplateBinding,
  defaultWorkspaceOverrides,
  type ResolvedWorkspace,
  type ResolveWorkspaceInput,
  type WorkspaceConflict,
  type WorkspaceResolutionStatus,
  type WorkspaceTemplateBaseline,
  type WorkspaceUserOverrides,
} from './types'

function resolveIncrementalDefaultPins(options: {
  template: WorkspaceTemplate
  remote: TemplateMatchResult
  baseline: WorkspaceTemplateBaseline | null
  overrides: WorkspaceUserOverrides
  activeSet: ReadonlySet<string>
}): string[] {
  const { template, remote, baseline, overrides, activeSet } = options
  const pinUpdatePolicy = template.rules?.pinUpdatePolicy ?? 'preserve-and-fill'
  if (!baseline || pinUpdatePolicy === 'recalculate') {
    return [...remote.resolvedLayout.pinnedWorkflowIds]
  }
  if (pinUpdatePolicy === 'manual') {
    return (baseline.acceptedDefaultPinnedWorkflowIds ?? baseline.pinnedWorkflowIds).filter(id => activeSet.has(id))
  }

  // preserve-and-fill: keep existing accepted default pins that remain valid and matched,
  // then fill any remaining default pin capacity (user pinnedAdditions do NOT consume system slots).
  const matchedSet = new Set(remote.matchedWorkflowIds)
  const templateHiddenSet = new Set(remote.resolvedLayout.hiddenWorkflowIds)
  const userHiddenSet = new Set(overrides.hiddenWorkflowIds)
  const userRemovedSet = new Set(overrides.pinnedRemovals)
  const maxPins = template.rules?.maxDefaultPins ?? 4

  const accepted = baseline.acceptedDefaultPinnedWorkflowIds ?? baseline.pinnedWorkflowIds
  const kept = accepted.filter(
    id => activeSet.has(id) && matchedSet.has(id) && !templateHiddenSet.has(id)
  )
  const keptSet = new Set(kept)

  const candidates = [...remote.resolvedLayout.pinnedWorkflowIds, ...remote.recommendedWorkflowIds]
  const filled = [...kept]
  for (const id of candidates) {
    if (filled.length >= maxPins) break
    if (
      !keptSet.has(id) &&
      activeSet.has(id) &&
      !templateHiddenSet.has(id) &&
      !userHiddenSet.has(id) &&
      !userRemovedSet.has(id)
    ) {
      keptSet.add(id)
      filled.push(id)
    }
  }
  return filled
}

/**
 * Pure deterministic workspace layout resolver.
 * Never mutates inputs, never accesses Chrome Storage or DOM, and does not depend on wall-clock time.
 */
export function resolveWorkspace(input: ResolveWorkspaceInput): ResolvedWorkspace {
  const { registry, template } = input
  const binding = input.binding ?? defaultTemplateBinding()
  const overrides = input.overrides ?? defaultWorkspaceOverrides()
  const baseline = input.previousBaseline ?? null

  const globalAvailableWorkflowIds = registry.workflows
    .filter(w => w.metadata.recommendation.lifecycle === 'active')
    .map(w => w.metadata.id)
  const activeSet = new Set(globalAvailableWorkflowIds)

  const remote = template ? resolveTemplateMatch(template, registry) : null
  const updateMode = binding.templateId ? binding.updateMode : 'follow'

  let status: WorkspaceResolutionStatus = 'unbound'
  if (binding.templateId) {
    if (!template) status = 'missing-template'
    else status = binding.updateMode
  } else if (template) {
    status = binding.updateMode
  }

  let activeBaseLayout = defaultTemplateLayout()
  let effectiveDefaultPinnedWorkflowIds: string[] = []

  if (status === 'follow' && remote && template) {
    effectiveDefaultPinnedWorkflowIds = resolveIncrementalDefaultPins({
      template,
      remote,
      baseline,
      overrides,
      activeSet,
    })
    activeBaseLayout = {
      ...remote.resolvedLayout,
      pinnedWorkflowIds: effectiveDefaultPinnedWorkflowIds,
    }
  } else if ((status === 'manual' || status === 'frozen') && baseline) {
    effectiveDefaultPinnedWorkflowIds = (baseline.acceptedDefaultPinnedWorkflowIds ?? baseline.pinnedWorkflowIds).filter(id =>
      activeSet.has(id)
    )
    activeBaseLayout = {
      preferredLandingView: baseline.preferredLandingView,
      categoryOrder: [...baseline.categoryOrder],
      hiddenCategoryIds: [...baseline.hiddenCategoryIds],
      workflowOrderByCategory: Object.fromEntries(
        Object.entries(baseline.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
      ),
      flatWorkflowOrder: [...baseline.flatWorkflowOrder],
      pinnedWorkflowIds: effectiveDefaultPinnedWorkflowIds,
      favoriteWorkflowIds: [...baseline.favoriteWorkflowIds],
      favoriteOrder: [...baseline.favoriteOrder],
      hiddenWorkflowIds: [...baseline.hiddenWorkflowIds],
      showRecent: baseline.showRecent,
      showRecommendations: baseline.showRecommendations,
    }
  } else if (remote) {
    effectiveDefaultPinnedWorkflowIds = [...remote.resolvedLayout.pinnedWorkflowIds]
    activeBaseLayout = remote.resolvedLayout
  }

  const effectiveLayout = reconcileWorkspaceLayout({
    registry,
    baseLayout: activeBaseLayout,
    overrides,
  })

  const diff =
    status === 'frozen' || status === 'unbound' || status === 'missing-template'
      ? emptyUpdateDiff()
      : computeWorkspaceUpdateDiff({
          registry,
          baseline,
          remote,
          overrides,
          manualMode: status === 'manual',
        })

  const currentTplFingerprint = template
    ? (template.rulesFingerprint ?? computeTemplateRulesFingerprint(template))
    : null
  const currentRegFingerprint = computeRegistryFingerprint(registry)
  const fingerprintChanged = Boolean(
    baseline &&
      ((currentTplFingerprint && baseline.rulesFingerprint !== currentTplFingerprint) ||
        baseline.registryFingerprint !== currentRegFingerprint)
  )

  const hasPendingUpdate =
    status === 'manual' &&
    (diff.hasChanges ||
      (fingerprintChanged &&
        diff.addedWorkflowIds.length + diff.removedWorkflowIds.length + diff.addedDefaultPins.length > 0))

  const unavailableReferences = [
    ...new Set([
      ...overrides.pinnedAdditions,
      ...(overrides.pinnedOrder ?? []),
      ...overrides.favoriteWorkflowIds,
      ...overrides.hiddenWorkflowIds,
      ...overrides.flatWorkflowOrder,
      ...Object.values(overrides.workflowOrderByCategory).flat(),
    ]),
  ].filter(id => !activeSet.has(id))

  const conflicts: WorkspaceConflict[] = [...diff.conflicts]
  if (status === 'missing-template' && binding.templateId) {
    conflicts.push({
      kind: 'missing-template',
      targetId: binding.templateId,
      message: `原绑定模板「${binding.templateId}」已不存在，已保留您当前的个人布局。`,
    })
  }
  for (const id of unavailableReferences) {
    const rec = registry.get(id)
    if (!rec) {
      conflicts.push({
        kind: 'missing-workflow',
        targetId: id,
        message: `工作流引用「${id}」已不存在于当前注册表。`,
      })
    } else if (rec.metadata.recommendation.lifecycle !== 'active') {
      conflicts.push({
        kind: 'disabled-workflow',
        targetId: id,
        message: `工作流「${rec.metadata.title}」当前已停用。`,
      })
    }
  }

  const hiddenCatSet = new Set(effectiveLayout.hiddenCategoryIds)
  const hiddenWfSet = new Set(effectiveLayout.hiddenWorkflowIds)
  const pinnedSet = new Set(effectiveLayout.pinnedWorkflowIds)
  const seenNewSet = new Set(overrides.seenNewWorkflowIds ?? [])

  const effectiveCategories = effectiveLayout.categoryOrder.filter(id => !hiddenCatSet.has(id))
  const effectiveWorkflowIds = globalAvailableWorkflowIds.filter(id => !hiddenWfSet.has(id))

  const recommendedWorkflowIds = remote?.recommendedWorkflowIds ?? []
  const roleRecommendedWorkflowIds = recommendedWorkflowIds.filter(
    id => activeSet.has(id) && !hiddenWfSet.has(id) && !pinnedSet.has(id)
  )
  const newWorkflowIds = diff.addedWorkflowIds.filter(id => activeSet.has(id) && !seenNewSet.has(id))

  return {
    status,
    templateId: template?.id ?? binding.templateId ?? null,
    templateName: template?.name ?? null,
    updateMode,
    hasPendingUpdate,
    globalAvailableWorkflowIds,
    templateMatchedWorkflowIds: remote?.matchedWorkflowIds ?? [],
    recommendedWorkflowIds,
    roleRecommendedWorkflowIds,
    effectiveDefaultPinnedWorkflowIds,
    newWorkflowIds,
    effectiveCategories,
    effectiveWorkflowIds,
    effectivePinnedWorkflowIds: effectiveLayout.pinnedWorkflowIds,
    effectiveFavoriteWorkflowIds: effectiveLayout.favoriteWorkflowIds,
    effectiveLayout,
    matchReasons: remote?.matchReasons ?? {},
    diff,
    conflicts,
    unavailableReferences,
  }
}
