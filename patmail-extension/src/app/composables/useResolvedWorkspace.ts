import { computed, ref, shallowRef, watch } from 'vue'
import type { AnchorMoveOp } from '../../workflow/drag/types'
import { applyAnchorMove } from '../../workflow/drag/anchor'
import { mergeOrder, moveInOrder } from '../../workflow/preferences/layout'
import { ensurePreferencesMigrated } from '../../workflow/preferences/store'
import type { PreferencePatch, UserWorkspacePreferences } from '../../workflow/preferences/types'
import { resolveLegacyTemplateId } from '../../workflow/registry/taxonomy'
import type { WorkflowRegistry } from '../../workflow/registry/types'
import { resolveTemplateMatch } from '../../workflow/templates/matcher'
import type { TemplateLandingView, TemplateUpdatePolicy, WorkspaceTemplate } from '../../workflow/templates/types'
import { computeRegistryFingerprint, computeTemplateRulesFingerprint } from '../../workflow/templates/version'
import {
  advanceFollowBaseline,
  baselineFromMatch,
  clearPersonalLayoutKeepBinding,
  createRollbackSnapshot,
  createUnboundState,
  resetOverrideField,
} from '../../workflow/workspace/reconcile'
import { resolveIncrementalDefaultPins, resolveWorkspace } from '../../workflow/workspace/resolver'
import {
  defaultTemplateBinding,
  defaultWorkspaceOverrides,
  type ResolvedWorkspace,
  type WorkspaceAction,
  type WorkspaceTemplateBaseline,
  type WorkspaceTemplateBinding,
  type WorkspaceUserOverrides,
} from '../../workflow/workspace/types'
import type { useWorkflowPreferences } from './useWorkflowPreferences'
import type { useWorkspaceTemplates } from './useWorkspaceTemplates'

export type OverrideResetField =
  | 'pins'
  | 'hiddenWorkflows'
  | 'hiddenCategories'
  | 'categoryOrder'
  | 'workflowOrder'
  | 'favorites'
  | 'display'

export type ResolvedOrderGroup = 'categories' | 'pinned' | 'favorites' | 'classic' | `category:${string}`

function cloneOverrides(o: WorkspaceUserOverrides): WorkspaceUserOverrides {
  return {
    pinnedAdditions: [...o.pinnedAdditions],
    pinnedRemovals: [...o.pinnedRemovals],
    pinnedOrder: [...(o.pinnedOrder ?? [])],
    hiddenWorkflowIds: [...o.hiddenWorkflowIds],
    explicitlyVisibleWorkflowIds: [...o.explicitlyVisibleWorkflowIds],
    hiddenCategoryIds: [...o.hiddenCategoryIds],
    explicitlyVisibleCategoryIds: [...o.explicitlyVisibleCategoryIds],
    categoryOrder: [...o.categoryOrder],
    workflowOrderByCategory: Object.fromEntries(
      Object.entries(o.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
    ),
    flatWorkflowOrder: [...o.flatWorkflowOrder],
    favoriteWorkflowIds: [...o.favoriteWorkflowIds],
    favoriteOrder: [...o.favoriteOrder],
    seenNewWorkflowIds: [...(o.seenNewWorkflowIds ?? [])],
    displayOverrides: { ...o.displayOverrides },
  }
}

function deriveOverridesFromLegacy(prefs: UserWorkspacePreferences): WorkspaceUserOverrides {
  if (prefs.userOverrides) return cloneOverrides(prefs.userOverrides)
  return {
    ...defaultWorkspaceOverrides(),
    pinnedAdditions: [...prefs.pinnedWorkflowIds],
    pinnedOrder: [...prefs.pinnedWorkflowIds],
    hiddenWorkflowIds: [...prefs.hiddenWorkflowIds],
    hiddenCategoryIds: [...prefs.hiddenCategoryIds],
    categoryOrder: [...prefs.categoryOrder],
    workflowOrderByCategory: Object.fromEntries(
      Object.entries(prefs.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
    ),
    flatWorkflowOrder: [...(prefs.flatWorkflowOrder ?? [])],
    favoriteWorkflowIds: [...prefs.favoriteWorkflowIds],
    favoriteOrder: [...prefs.favoriteOrder],
    displayOverrides: {
      ...(prefs.preferredLandingView !== 'workspace' ? { preferredLandingView: prefs.preferredLandingView } : {}),
      ...(prefs.showRecent ? { showRecent: true } : {}),
      ...(prefs.showRecommendations ? { showRecommendations: true } : {}),
    },
  }
}

function deriveBindingFromLegacy(prefs: UserWorkspacePreferences): WorkspaceTemplateBinding {
  if (prefs.templateBinding) return prefs.templateBinding
  const legacy = resolveLegacyTemplateId(prefs.selectedRoleTemplate)
  if (!legacy.templateId) return defaultTemplateBinding()
  return {
    templateId: legacy.templateId,
    updateMode: legacy.recognized ? 'follow' : 'frozen',
    appliedTemplateVersion: null,
    appliedTemplateFingerprint: null,
    lastSeenRegistryFingerprint: null,
    boundAt: prefs.updatedAt,
  }
}

export function useResolvedWorkspace(options: {
  registry: () => WorkflowRegistry
  preferencesState: ReturnType<typeof useWorkflowPreferences>
  templatesState: ReturnType<typeof useWorkspaceTemplates>
  effectivePreferences?: () => UserWorkspacePreferences
  isInteractionActive?: () => boolean
}) {
  const frozenExternalRegistry = shallowRef<WorkflowRegistry | null>(null)
  const frozenExternalTemplate = shallowRef<WorkspaceTemplate | null | undefined>(undefined)
  const pendingDeferredUpdate = ref(false)
  const deferredTemplates = ref<Set<string>>(new Set())

  const currentPrefs = computed(() =>
    options.effectivePreferences ? options.effectivePreferences() : options.preferencesState.preferences.value
  )

  const binding = computed(() => deriveBindingFromLegacy(currentPrefs.value))
  const overrides = computed(() => deriveOverridesFromLegacy(currentPrefs.value))

  const liveActiveTemplate = computed<WorkspaceTemplate | null>(() => {
    const id = binding.value.templateId
    if (!id) return null
    return options.templatesState.allTemplates.value.find(t => t.id === id) ?? null
  })

  // Hold external registry & template changes while user is dragging/sorting,
  // while still reflecting user's own local preference edits immediately.
  watch(
    () => options.isInteractionActive?.() ?? false,
    (active, prev) => {
      if (active && !prev) {
        frozenExternalRegistry.value = options.registry()
        frozenExternalTemplate.value = liveActiveTemplate.value
        pendingDeferredUpdate.value = false
      } else if (!active && prev) {
        frozenExternalRegistry.value = null
        frozenExternalTemplate.value = undefined
        pendingDeferredUpdate.value = false
      }
    },
    { flush: 'sync' }
  )

  watch(
    [() => options.registry(), liveActiveTemplate],
    () => {
      if (options.isInteractionActive?.()) {
        pendingDeferredUpdate.value = true
      }
    },
    { flush: 'sync' }
  )

  const activeTemplate = computed<WorkspaceTemplate | null>(() => {
    if (options.isInteractionActive?.() && frozenExternalTemplate.value !== undefined) {
      return frozenExternalTemplate.value
    }
    return liveActiveTemplate.value
  })

  const effectiveRegistry = computed<WorkflowRegistry>(() => {
    if (options.isInteractionActive?.() && frozenExternalRegistry.value) {
      return frozenExternalRegistry.value
    }
    return options.registry()
  })

  const liveResolved = computed<ResolvedWorkspace>(() =>
    resolveWorkspace({
      registry: options.registry(),
      template: liveActiveTemplate.value,
      binding: binding.value,
      overrides: overrides.value,
      previousBaseline: currentPrefs.value.templateBaseline ?? null,
    })
  )

  const resolved = computed<ResolvedWorkspace>(() => {
    if (options.isInteractionActive?.() && frozenExternalRegistry.value) {
      return resolveWorkspace({
        registry: effectiveRegistry.value,
        template: activeTemplate.value,
        binding: binding.value,
        overrides: overrides.value,
        previousBaseline: currentPrefs.value.templateBaseline ?? null,
      })
    }
    return liveResolved.value
  })

  // Trigger non-destructive V1 -> V2 migration once when preferences become ready for a scope.
  const migratedScopes = new Set<string>()
  watch(
    [options.preferencesState.ready, options.preferencesState.scope],
    ([ready, scope]) => {
      if (!ready || migratedScopes.has(scope)) return
      const prefs = options.preferencesState.preferences.value
      if (prefs.schemaVersion === 1 || !prefs.templateBinding) {
        migratedScopes.add(scope)
        void ensurePreferencesMigrated(scope, options.registry()).catch(() => {
          migratedScopes.delete(scope)
        })
      } else {
        migratedScopes.add(scope)
      }
    },
    { immediate: true }
  )

  // Persist Follow mode's effective baseline idempotently (never in computed, never during drag, never across scopes).
  let lastPersistedFollowKey = ''
  watch(
    [
      options.preferencesState.ready,
      options.preferencesState.scope,
      () => options.isInteractionActive?.() ?? false,
      liveResolved,
      liveActiveTemplate,
    ],
    ([ready, scope, interacting, resolvedState, tpl]) => {
      if (!ready || interacting || resolvedState.status !== 'follow' || !tpl) return
      const prefs = options.preferencesState.preferences.value
      if (prefs.userScope !== scope) return
      const currentBaseline = prefs.templateBaseline
      if (!currentBaseline || currentBaseline.templateId !== tpl.id) return

      const registry = options.registry()
      const nextBaseline = advanceFollowBaseline(currentBaseline, resolvedState, tpl, registry)
      if (!nextBaseline) return

      const followKey = [
        scope,
        tpl.id,
        nextBaseline.effectiveRulesFingerprint ?? '',
        nextBaseline.effectiveRegistryFingerprint ?? '',
        (nextBaseline.effectiveDefaultPinnedWorkflowIds ?? []).join(','),
      ].join('|')
      if (followKey === lastPersistedFollowKey) return
      lastPersistedFollowKey = followKey

      const expectedScope = scope
      const expectedTplId = tpl.id
      void options.preferencesState
        .update(current => {
          if (
            current.userScope !== expectedScope ||
            options.preferencesState.scope.value !== expectedScope ||
            options.isInteractionActive?.() ||
            current.templateBinding?.updateMode !== 'follow' ||
            current.templateBinding?.templateId !== expectedTplId ||
            current.templateBaseline?.templateId !== expectedTplId
          ) {
            return {}
          }
          const latestRegistry = options.registry()
          const latestTpl = options.templatesState.allTemplates.value.find(t => t.id === expectedTplId) ?? null
          if (!latestTpl) return {}
          const latestBinding = deriveBindingFromLegacy(current)
          const latestOverrides = deriveOverridesFromLegacy(current)
          const reResolved = resolveWorkspace({
            registry: latestRegistry,
            template: latestTpl,
            binding: latestBinding,
            overrides: latestOverrides,
            previousBaseline: current.templateBaseline,
          })
          const updatedBaseline = advanceFollowBaseline(current.templateBaseline, reResolved, latestTpl, latestRegistry)
          if (!updatedBaseline) return {}
          return {
            templateBaseline: updatedBaseline,
            pinnedWorkflowIds: [...reResolved.effectiveLayout.pinnedWorkflowIds],
          }
        })
        .catch(() => {
          if (lastPersistedFollowKey === followKey) lastPersistedFollowKey = ''
        })
    },
    { immediate: true }
  )

  function resolveTemplateForBinding(b: WorkspaceTemplateBinding): WorkspaceTemplate | null {
    if (!b.templateId) return null
    return options.templatesState.allTemplates.value.find(t => t.id === b.templateId) ?? null
  }

  function syncLegacyPatch(
    current: UserWorkspacePreferences,
    nextBinding: WorkspaceTemplateBinding,
    nextOverrides: WorkspaceUserOverrides,
    nextBaseline: UserWorkspacePreferences['templateBaseline'],
    template: WorkspaceTemplate | null
  ): PreferencePatch {
    const resolvedNext = resolveWorkspace({
      registry: options.registry(),
      template,
      binding: nextBinding,
      overrides: nextOverrides,
      previousBaseline: nextBaseline ?? null,
    })
    const layout = resolvedNext.effectiveLayout
    return {
      selectedRoleTemplate: nextBinding.templateId ?? current.selectedRoleTemplate,
      templateBinding: nextBinding,
      userOverrides: nextOverrides,
      templateBaseline: nextBaseline,
      categoryOrder: [...layout.categoryOrder],
      hiddenCategoryIds: [...layout.hiddenCategoryIds],
      workflowOrderByCategory: Object.fromEntries(
        Object.entries(layout.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
      ),
      flatWorkflowOrder: [...layout.flatWorkflowOrder],
      pinnedWorkflowIds: [...layout.pinnedWorkflowIds],
      favoriteWorkflowIds: [...layout.favoriteWorkflowIds],
      favoriteOrder: [...layout.favoriteOrder],
      hiddenWorkflowIds: [...layout.hiddenWorkflowIds],
      preferredLandingView: layout.preferredLandingView,
      showRecent: layout.showRecent,
      showRecommendations: layout.showRecommendations,
    }
  }

  async function bindTemplate(
    template: WorkspaceTemplate,
    updateMode?: TemplateUpdatePolicy,
    preserveOverrides = true
  ): Promise<void> {
    const registry = options.registry()
    const match = resolveTemplateMatch(template, registry)
    const now = new Date().toISOString()
    const mode = updateMode ?? template.defaultUpdateMode ?? (template.mode === 'dynamic' ? 'follow' : 'manual')
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const prevOverrides = deriveOverridesFromLegacy(current)
      const rollback = createRollbackSnapshot(prevBinding, current.templateBaseline ?? null, prevOverrides, now)
      const nextBinding: WorkspaceTemplateBinding = {
        templateId: template.id,
        updateMode: mode,
        appliedTemplateVersion: template.version,
        appliedTemplateFingerprint: template.rulesFingerprint ?? computeTemplateRulesFingerprint(template),
        lastSeenRegistryFingerprint: computeRegistryFingerprint(registry),
        boundAt: now,
      }
      const nextBaseline = baselineFromMatch(template, match, registry, now)
      const nextOverrides = preserveOverrides ? prevOverrides : defaultWorkspaceOverrides()
      return {
        ...syncLegacyPatch(current, nextBinding, nextOverrides, nextBaseline, template),
        lastRollbackSnapshot: rollback,
      }
    })
  }

  async function acceptUpdate(): Promise<void> {
    const tpl = liveActiveTemplate.value
    if (!tpl) return
    const registry = options.registry()
    const match = resolveTemplateMatch(tpl, registry)
    const now = new Date().toISOString()
    deferredTemplates.value.delete(tpl.id)
    const activeSet = new Set(
      registry.workflows
        .filter(w => w.metadata.recommendation.lifecycle === 'active')
        .map(w => w.metadata.id)
    )
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const prevOverrides = deriveOverridesFromLegacy(current)
      const rollback = createRollbackSnapshot(prevBinding, current.templateBaseline ?? null, prevOverrides, now)
      const nextBinding: WorkspaceTemplateBinding = {
        ...prevBinding,
        appliedTemplateVersion: tpl.version,
        appliedTemplateFingerprint: tpl.rulesFingerprint ?? computeTemplateRulesFingerprint(tpl),
        lastSeenRegistryFingerprint: computeRegistryFingerprint(registry),
      }
      const nextPins = resolveIncrementalDefaultPins({
        registry,
        template: tpl,
        remote: match,
        baseline: current.templateBaseline ?? null,
        overrides: prevOverrides,
        activeSet,
      })
      const base = baselineFromMatch(tpl, match, registry, now)
      const nextBaseline: WorkspaceTemplateBaseline = {
        ...base,
        acceptedDefaultPinnedWorkflowIds: [...nextPins],
        effectiveDefaultPinnedWorkflowIds: [...nextPins],
        pinnedWorkflowIds: [...nextPins],
      }
      return {
        ...syncLegacyPatch(current, nextBinding, prevOverrides, nextBaseline, tpl),
        lastRollbackSnapshot: rollback,
      }
    })
  }

  async function recalculateRecommendedPins(): Promise<void> {
    const tpl = liveActiveTemplate.value
    if (!tpl) return
    const registry = options.registry()
    const match = resolveTemplateMatch(tpl, registry)
    const now = new Date().toISOString()
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const prevOverrides = deriveOverridesFromLegacy(current)
      const rollback = createRollbackSnapshot(prevBinding, current.templateBaseline ?? null, prevOverrides, now)
      const nextBaseline = baselineFromMatch(tpl, match, registry, now)
      const nextBinding: WorkspaceTemplateBinding = {
        ...prevBinding,
        appliedTemplateVersion: tpl.version,
        appliedTemplateFingerprint: tpl.rulesFingerprint ?? computeTemplateRulesFingerprint(tpl),
        lastSeenRegistryFingerprint: computeRegistryFingerprint(registry),
      }
      return {
        ...syncLegacyPatch(current, nextBinding, prevOverrides, nextBaseline, tpl),
        lastRollbackSnapshot: rollback,
      }
    })
  }

  async function markNewWorkflowsSeen(ids?: string[]): Promise<void> {
    const targetIds = ids ?? liveResolved.value.newWorkflowIds
    if (!targetIds.length) return
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const prevOverrides = deriveOverridesFromLegacy(current)
      const merged = [...new Set([...(prevOverrides.seenNewWorkflowIds ?? []), ...targetIds])]
      prevOverrides.seenNewWorkflowIds = merged
      const tpl = resolveTemplateForBinding(prevBinding)
      return syncLegacyPatch(current, prevBinding, prevOverrides, current.templateBaseline ?? null, tpl)
    })
  }

  function deferUpdate(): void {
    if (liveActiveTemplate.value) {
      deferredTemplates.value.add(liveActiveTemplate.value.id)
    }
  }

  async function rollbackUpdate(): Promise<boolean> {
    const snap = currentPrefs.value.lastRollbackSnapshot
    if (!snap) return false
    const allTemplates = options.templatesState.allTemplates.value
    await options.preferencesState.update(current => {
      const s = current.lastRollbackSnapshot
      if (!s) return {}
      const targetTpl = s.binding.templateId ? (allTemplates.find(t => t.id === s.binding.templateId) ?? null) : null
      // Ensure rollback stays on the restored layout instead of immediately re-evaluating the newer template in follow mode.
      const restoredBinding: WorkspaceTemplateBinding =
        s.binding.templateId && s.binding.updateMode === 'follow'
          ? { ...s.binding, updateMode: 'manual' }
          : s.binding
      return {
        ...syncLegacyPatch(current, restoredBinding, s.overrides, s.baseline, targetTpl),
        lastRollbackSnapshot: null,
      }
    })
    return true
  }

  async function setUpdateMode(mode: TemplateUpdatePolicy): Promise<void> {
    const registry = options.registry()
    const now = new Date().toISOString()
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const prevOverrides = deriveOverridesFromLegacy(current)
      const tpl = resolveTemplateForBinding(prevBinding)
      const nextBinding: WorkspaceTemplateBinding = {
        ...prevBinding,
        updateMode: mode,
      }
      let nextBaseline: WorkspaceTemplateBaseline | null = current.templateBaseline ?? null

      // When transitioning from Follow into Frozen or Manual, capture a fresh baseline from the CURRENTLY effective layout
      // so freezing never reverts to an older baseline and follow -> manual does not re-flag already-effective changes.
      // IMPORTANT: When transitioning Manual -> Frozen, NEVER overwrite the accepted baseline with unaccepted live changes!
      if ((mode === 'frozen' || mode === 'manual') && tpl && prevBinding.updateMode === 'follow') {
        const currentEffective = resolveWorkspace({
          registry,
          template: tpl,
          binding: prevBinding,
          overrides: prevOverrides,
          previousBaseline: current.templateBaseline ?? null,
        })
        const match = resolveTemplateMatch(tpl, registry)
        const base = baselineFromMatch(tpl, match, registry, now)
        nextBaseline = {
          ...base,
          acceptedDefaultPinnedWorkflowIds: [...currentEffective.effectiveDefaultPinnedWorkflowIds],
          effectiveDefaultPinnedWorkflowIds: [...currentEffective.effectiveDefaultPinnedWorkflowIds],
          pinnedWorkflowIds: [...currentEffective.effectiveDefaultPinnedWorkflowIds],
        }
        nextBinding.appliedTemplateVersion = tpl.version
        nextBinding.appliedTemplateFingerprint = tpl.rulesFingerprint ?? computeTemplateRulesFingerprint(tpl)
        nextBinding.lastSeenRegistryFingerprint = computeRegistryFingerprint(registry)
      }

      return syncLegacyPatch(current, nextBinding, prevOverrides, nextBaseline, tpl)
    })
  }

  async function resetField(field: OverrideResetField): Promise<void> {
    const tpl = liveActiveTemplate.value
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const prevOverrides = deriveOverridesFromLegacy(current)
      const nextOverrides = resetOverrideField(prevOverrides, field)
      return syncLegacyPatch(current, prevBinding, nextOverrides, current.templateBaseline ?? null, tpl)
    })
  }

  async function clearPersonalLayout(): Promise<void> {
    const tpl = liveActiveTemplate.value
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const nextOverrides = clearPersonalLayoutKeepBinding()
      return syncLegacyPatch(current, prevBinding, nextOverrides, current.templateBaseline ?? null, tpl)
    })
  }

  async function unbindTemplate(): Promise<void> {
    await options.preferencesState.update(current => {
      const prevOverrides = deriveOverridesFromLegacy(current)
      const unbound = createUnboundState()
      return {
        ...syncLegacyPatch(current, unbound.binding, prevOverrides, unbound.baseline, null),
        selectedRoleTemplate: null,
      }
    })
  }

  function buildActionOverridePatch(current: UserWorkspacePreferences, action: WorkspaceAction): PreferencePatch {
    const prevBinding = deriveBindingFromLegacy(current)
    const prevOverrides = deriveOverridesFromLegacy(current)
    const tpl = resolveTemplateForBinding(prevBinding)

    if (action.type === 'set-pinned') {
      const id = action.workflowId
      if (action.value) {
        prevOverrides.pinnedRemovals = prevOverrides.pinnedRemovals.filter(x => x !== id)
        if (!prevOverrides.pinnedAdditions.includes(id)) {
          prevOverrides.pinnedAdditions.push(id)
        }
        if (prevOverrides.pinnedOrder.length > 0 && !prevOverrides.pinnedOrder.includes(id)) {
          prevOverrides.pinnedOrder.push(id)
        }
      } else {
        prevOverrides.pinnedAdditions = prevOverrides.pinnedAdditions.filter(x => x !== id)
        if (!prevOverrides.pinnedRemovals.includes(id)) {
          prevOverrides.pinnedRemovals.push(id)
        }
        prevOverrides.pinnedOrder = prevOverrides.pinnedOrder.filter(x => x !== id)
      }
    } else if (action.type === 'set-hidden') {
      const id = action.workflowId
      if (action.value) {
        prevOverrides.explicitlyVisibleWorkflowIds = prevOverrides.explicitlyVisibleWorkflowIds.filter(x => x !== id)
        if (!prevOverrides.hiddenWorkflowIds.includes(id)) {
          prevOverrides.hiddenWorkflowIds.push(id)
        }
      } else {
        prevOverrides.hiddenWorkflowIds = prevOverrides.hiddenWorkflowIds.filter(x => x !== id)
        if (!prevOverrides.explicitlyVisibleWorkflowIds.includes(id)) {
          prevOverrides.explicitlyVisibleWorkflowIds.push(id)
        }
      }
    } else if (action.type === 'set-category-hidden') {
      const id = action.categoryId
      if (action.value) {
        prevOverrides.explicitlyVisibleCategoryIds = prevOverrides.explicitlyVisibleCategoryIds.filter(x => x !== id)
        if (!prevOverrides.hiddenCategoryIds.includes(id)) {
          prevOverrides.hiddenCategoryIds.push(id)
        }
      } else {
        prevOverrides.hiddenCategoryIds = prevOverrides.hiddenCategoryIds.filter(x => x !== id)
        if (!prevOverrides.explicitlyVisibleCategoryIds.includes(id)) {
          prevOverrides.explicitlyVisibleCategoryIds.push(id)
        }
      }
    } else if (action.type === 'set-favorite') {
      const id = action.workflowId
      if (action.value) {
        if (!prevOverrides.favoriteWorkflowIds.includes(id)) {
          prevOverrides.favoriteWorkflowIds.push(id)
        }
      } else {
        prevOverrides.favoriteWorkflowIds = prevOverrides.favoriteWorkflowIds.filter(x => x !== id)
        prevOverrides.favoriteOrder = prevOverrides.favoriteOrder.filter(x => x !== id)
      }
    }

    return syncLegacyPatch(current, prevBinding, prevOverrides, current.templateBaseline ?? null, tpl)
  }

  function buildOrderOverridePatch(
    current: UserWorkspacePreferences,
    group: ResolvedOrderGroup,
    idOrProjected: string | string[],
    targetOrAnchor: string | AnchorMoveOp | null
  ): PreferencePatch {
    const registry = options.registry()
    const prevBinding = deriveBindingFromLegacy(current)
    const prevOverrides = deriveOverridesFromLegacy(current)
    const tpl = resolveTemplateForBinding(prevBinding)

    const currentEffective = resolveWorkspace({
      registry,
      template: tpl,
      binding: prevBinding,
      overrides: prevOverrides,
      previousBaseline: current.templateBaseline ?? null,
    }).effectiveLayout

    if (typeof idOrProjected === 'string' && typeof targetOrAnchor === 'string') {
      const id = idOrProjected
      const target = targetOrAnchor
      if (group === 'categories') {
        const base = mergeOrder(prevOverrides.categoryOrder, registry.categories.map(c => c.id))
        prevOverrides.categoryOrder = moveInOrder(base, id, target)
      } else if (group === 'pinned') {
        // Ordering pinned cards updates ONLY pinnedOrder, never pinnedAdditions/pinnedRemovals!
        const base = mergeOrder(prevOverrides.pinnedOrder, currentEffective.pinnedWorkflowIds)
        prevOverrides.pinnedOrder = moveInOrder(base, id, target)
      } else if (group === 'favorites') {
        const base = mergeOrder(prevOverrides.favoriteOrder, currentEffective.favoriteWorkflowIds)
        prevOverrides.favoriteOrder = moveInOrder(base, id, target)
      } else if (group === 'classic') {
        const base = mergeOrder(prevOverrides.flatWorkflowOrder, registry.workflows.map(w => w.metadata.id))
        prevOverrides.flatWorkflowOrder = moveInOrder(base, id, target)
      } else {
        const catId = group.slice('category:'.length)
        const ids = registry.byCategory(catId).map(w => w.metadata.id)
        const base = mergeOrder(prevOverrides.workflowOrderByCategory[catId] ?? [], ids)
        prevOverrides.workflowOrderByCategory[catId] = moveInOrder(base, id, target)
      }
    } else if (Array.isArray(idOrProjected)) {
      const projected = idOrProjected
      const anchor = targetOrAnchor && typeof targetOrAnchor === 'object' ? targetOrAnchor : null
      if (group === 'categories') {
        const base = mergeOrder(prevOverrides.categoryOrder, registry.categories.map(c => c.id))
        prevOverrides.categoryOrder = anchor ? applyAnchorMove(base, anchor) : mergeOrder(projected, base)
      } else if (group === 'pinned') {
        // Ordering pinned cards updates ONLY pinnedOrder, never pinnedAdditions/pinnedRemovals!
        const base = mergeOrder(prevOverrides.pinnedOrder, currentEffective.pinnedWorkflowIds)
        prevOverrides.pinnedOrder = anchor ? applyAnchorMove(base, anchor) : mergeOrder(projected, base)
      } else if (group === 'favorites') {
        const base = mergeOrder(prevOverrides.favoriteOrder, currentEffective.favoriteWorkflowIds)
        prevOverrides.favoriteOrder = anchor ? applyAnchorMove(base, anchor) : mergeOrder(projected, base)
      } else if (group === 'classic') {
        const base = mergeOrder(prevOverrides.flatWorkflowOrder, registry.workflows.map(w => w.metadata.id))
        prevOverrides.flatWorkflowOrder = anchor ? applyAnchorMove(base, anchor) : mergeOrder(projected, base)
      } else {
        const catId = group.slice('category:'.length)
        const ids = registry.byCategory(catId).map(w => w.metadata.id)
        const base = mergeOrder(prevOverrides.workflowOrderByCategory[catId] ?? [], ids)
        prevOverrides.workflowOrderByCategory[catId] = anchor ? applyAnchorMove(base, anchor) : mergeOrder(projected, base)
      }
    }

    return syncLegacyPatch(current, prevBinding, prevOverrides, current.templateBaseline ?? null, tpl)
  }

  function buildDisplayOverridePatch(
    current: UserWorkspacePreferences,
    patch: { preferredLandingView?: TemplateLandingView; showRecent?: boolean; showRecommendations?: boolean }
  ): PreferencePatch {
    const prevBinding = deriveBindingFromLegacy(current)
    const prevOverrides = deriveOverridesFromLegacy(current)
    const tpl = resolveTemplateForBinding(prevBinding)
    prevOverrides.displayOverrides = { ...prevOverrides.displayOverrides, ...patch }
    return syncLegacyPatch(current, prevBinding, prevOverrides, current.templateBaseline ?? null, tpl)
  }

  return {
    resolved,
    liveResolved,
    activeTemplate,
    binding,
    overrides,
    hasPendingUpdate: computed(
      () => resolved.value.hasPendingUpdate && !(activeTemplate.value && deferredTemplates.value.has(activeTemplate.value.id))
    ),
    pendingDeferredUpdate,
    newWorkflowIds: computed(() => resolved.value.newWorkflowIds),
    roleRecommendedWorkflowIds: computed(() => resolved.value.roleRecommendedWorkflowIds),
    matchReasons: computed(() => resolved.value.matchReasons),
    canRollback: computed(() => Boolean(currentPrefs.value.lastRollbackSnapshot)),
    bindTemplate,
    acceptUpdate,
    deferUpdate,
    rollbackUpdate,
    recalculateRecommendedPins,
    markNewWorkflowsSeen,
    setUpdateMode,
    resetField,
    clearPersonalLayout,
    unbindTemplate,
    buildActionOverridePatch,
    buildOrderOverridePatch,
    buildDisplayOverridePatch,
  }
}
