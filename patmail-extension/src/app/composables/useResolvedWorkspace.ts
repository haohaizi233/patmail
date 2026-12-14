import { computed, ref, watch } from 'vue'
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
  baselineFromMatch,
  clearPersonalLayoutKeepBinding,
  createRollbackSnapshot,
  createUnboundState,
  resetOverrideField,
} from '../../workflow/workspace/reconcile'
import { resolveWorkspace } from '../../workflow/workspace/resolver'
import {
  defaultTemplateBinding,
  defaultWorkspaceOverrides,
  type ResolvedWorkspace,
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
    displayOverrides: { ...o.displayOverrides },
  }
}

function deriveOverridesFromLegacy(prefs: UserWorkspacePreferences): WorkspaceUserOverrides {
  if (prefs.userOverrides) return cloneOverrides(prefs.userOverrides)
  return {
    ...defaultWorkspaceOverrides(),
    pinnedAdditions: [...prefs.pinnedWorkflowIds],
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
  const deferredSnapshot = ref<ResolvedWorkspace | null>(null)
  const pendingDeferredUpdate = ref(false)
  const deferredTemplates = ref<Set<string>>(new Set())

  const currentPrefs = computed(() =>
    options.effectivePreferences ? options.effectivePreferences() : options.preferencesState.preferences.value
  )

  const binding = computed(() => deriveBindingFromLegacy(currentPrefs.value))
  const overrides = computed(() => deriveOverridesFromLegacy(currentPrefs.value))

  const activeTemplate = computed<WorkspaceTemplate | null>(() => {
    const id = binding.value.templateId
    if (!id) return null
    return options.templatesState.allTemplates.value.find(t => t.id === id) ?? null
  })

  const liveResolved = computed<ResolvedWorkspace>(() =>
    resolveWorkspace({
      registry: options.registry(),
      template: activeTemplate.value,
      binding: binding.value,
      overrides: overrides.value,
      previousBaseline: currentPrefs.value.templateBaseline ?? null,
    })
  )

  // Drag & edit protection: freeze external background layout changes while user is dragging/editing.
  watch(
    () => options.isInteractionActive?.() ?? false,
    (active, prev) => {
      if (active && !prev) {
        deferredSnapshot.value = liveResolved.value
        pendingDeferredUpdate.value = false
      } else if (!active && prev) {
        deferredSnapshot.value = null
        pendingDeferredUpdate.value = false
      }
    },
    { flush: 'sync' }
  )

  watch(
    liveResolved,
    () => {
      if (options.isInteractionActive?.()) {
        pendingDeferredUpdate.value = true
      }
    },
    { flush: 'sync' }
  )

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

  const resolved = computed<ResolvedWorkspace>(() => {
    if (options.isInteractionActive?.() && deferredSnapshot.value) {
      return deferredSnapshot.value
    }
    return liveResolved.value
  })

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
    const tpl = activeTemplate.value
    if (!tpl) return
    const registry = options.registry()
    const match = resolveTemplateMatch(tpl, registry)
    const now = new Date().toISOString()
    deferredTemplates.value.delete(tpl.id)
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
      const nextBaseline = baselineFromMatch(tpl, match, registry, now)
      return {
        ...syncLegacyPatch(current, nextBinding, prevOverrides, nextBaseline, tpl),
        lastRollbackSnapshot: rollback,
      }
    })
  }

  function deferUpdate(): void {
    if (activeTemplate.value) {
      deferredTemplates.value.add(activeTemplate.value.id)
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
      return {
        ...syncLegacyPatch(current, s.binding, s.overrides, s.baseline, targetTpl),
        lastRollbackSnapshot: null,
      }
    })
    return true
  }

  async function setUpdateMode(mode: TemplateUpdatePolicy): Promise<void> {
    const tpl = activeTemplate.value
    const registry = options.registry()
    const now = new Date().toISOString()
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const prevOverrides = deriveOverridesFromLegacy(current)
      const nextBinding: WorkspaceTemplateBinding = {
        ...prevBinding,
        updateMode: mode,
      }
      // When freezing without a baseline yet, capture current matched baseline as snapshot
      let nextBaseline = current.templateBaseline ?? null
      if ((mode === 'frozen' || mode === 'manual') && !nextBaseline && tpl) {
        const match = resolveTemplateMatch(tpl, registry)
        nextBaseline = baselineFromMatch(tpl, match, registry, now)
      }
      return syncLegacyPatch(current, nextBinding, prevOverrides, nextBaseline, tpl)
    })
  }

  async function resetField(field: OverrideResetField): Promise<void> {
    const tpl = activeTemplate.value
    await options.preferencesState.update(current => {
      const prevBinding = deriveBindingFromLegacy(current)
      const prevOverrides = deriveOverridesFromLegacy(current)
      const nextOverrides = resetOverrideField(prevOverrides, field)
      return syncLegacyPatch(current, prevBinding, nextOverrides, current.templateBaseline ?? null, tpl)
    })
  }

  async function clearPersonalLayout(): Promise<void> {
    const tpl = activeTemplate.value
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

  function buildToggleOverridePatch(
    current: UserWorkspacePreferences,
    field: 'favoriteWorkflowIds' | 'pinnedWorkflowIds' | 'hiddenWorkflowIds' | 'hiddenCategoryIds',
    id: string
  ): PreferencePatch {
    const tpl = activeTemplate.value
    const prevBinding = deriveBindingFromLegacy(current)
    const prevOverrides = deriveOverridesFromLegacy(current)
    const removing = current[field].includes(id)

    if (field === 'pinnedWorkflowIds') {
      if (removing) {
        prevOverrides.pinnedAdditions = prevOverrides.pinnedAdditions.filter(x => x !== id)
        if (!prevOverrides.pinnedRemovals.includes(id)) prevOverrides.pinnedRemovals.push(id)
      } else {
        prevOverrides.pinnedRemovals = prevOverrides.pinnedRemovals.filter(x => x !== id)
        if (!prevOverrides.pinnedAdditions.includes(id)) prevOverrides.pinnedAdditions.push(id)
      }
    } else if (field === 'hiddenWorkflowIds') {
      if (removing) {
        prevOverrides.hiddenWorkflowIds = prevOverrides.hiddenWorkflowIds.filter(x => x !== id)
        if (!prevOverrides.explicitlyVisibleWorkflowIds.includes(id)) prevOverrides.explicitlyVisibleWorkflowIds.push(id)
      } else {
        prevOverrides.explicitlyVisibleWorkflowIds = prevOverrides.explicitlyVisibleWorkflowIds.filter(x => x !== id)
        if (!prevOverrides.hiddenWorkflowIds.includes(id)) prevOverrides.hiddenWorkflowIds.push(id)
      }
    } else if (field === 'hiddenCategoryIds') {
      if (removing) {
        prevOverrides.hiddenCategoryIds = prevOverrides.hiddenCategoryIds.filter(x => x !== id)
        if (!prevOverrides.explicitlyVisibleCategoryIds.includes(id)) prevOverrides.explicitlyVisibleCategoryIds.push(id)
      } else {
        prevOverrides.explicitlyVisibleCategoryIds = prevOverrides.explicitlyVisibleCategoryIds.filter(x => x !== id)
        if (!prevOverrides.hiddenCategoryIds.includes(id)) prevOverrides.hiddenCategoryIds.push(id)
      }
    } else if (field === 'favoriteWorkflowIds') {
      if (removing) {
        prevOverrides.favoriteWorkflowIds = prevOverrides.favoriteWorkflowIds.filter(x => x !== id)
        prevOverrides.favoriteOrder = prevOverrides.favoriteOrder.filter(x => x !== id)
      } else {
        if (!prevOverrides.favoriteWorkflowIds.includes(id)) prevOverrides.favoriteWorkflowIds.push(id)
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
    const tpl = activeTemplate.value
    const registry = options.registry()
    const prevBinding = deriveBindingFromLegacy(current)
    const prevOverrides = deriveOverridesFromLegacy(current)

    if (typeof idOrProjected === 'string' && typeof targetOrAnchor === 'string') {
      const id = idOrProjected
      const target = targetOrAnchor
      if (group === 'categories') {
        const base = mergeOrder(prevOverrides.categoryOrder, registry.categories.map(c => c.id))
        prevOverrides.categoryOrder = moveInOrder(base, id, target)
      } else if (group === 'pinned') {
        const base = mergeOrder(prevOverrides.pinnedAdditions, current.pinnedWorkflowIds)
        prevOverrides.pinnedAdditions = moveInOrder(base, id, target)
      } else if (group === 'favorites') {
        const base = mergeOrder(prevOverrides.favoriteOrder, current.favoriteWorkflowIds)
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
        const base = mergeOrder(prevOverrides.pinnedAdditions, current.pinnedWorkflowIds)
        prevOverrides.pinnedAdditions = anchor ? applyAnchorMove(base, anchor) : projected
      } else if (group === 'favorites') {
        const base = mergeOrder(prevOverrides.favoriteOrder, current.favoriteWorkflowIds)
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
    const tpl = activeTemplate.value
    const prevBinding = deriveBindingFromLegacy(current)
    const prevOverrides = deriveOverridesFromLegacy(current)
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
    matchReasons: computed(() => resolved.value.matchReasons),
    canRollback: computed(() => Boolean(currentPrefs.value.lastRollbackSnapshot)),
    bindTemplate,
    acceptUpdate,
    deferUpdate,
    rollbackUpdate,
    setUpdateMode,
    resetField,
    clearPersonalLayout,
    unbindTemplate,
    buildToggleOverridePatch,
    buildOrderOverridePatch,
    buildDisplayOverridePatch,
  }
}
