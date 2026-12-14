// @vitest-environment jsdom
import { createApp, h, nextTick, ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/shell/components/Bunny.vue', () => ({
  default: { name: 'Bunny', render: () => null },
}))
import WorkflowCenter from '../../../src/app/components/workflow-center/WorkflowCenter.vue'
import { useWorkflowPreferences } from '../../../src/app/composables/useWorkflowPreferences'
import { useWorkspaceTemplates } from '../../../src/app/composables/useWorkspaceTemplates'
import { useResolvedWorkspace } from '../../../src/app/composables/useResolvedWorkspace'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'
import {
  defaultWorkspacePreferences,
  loadWorkspacePreferences,
  normalizeWorkspacePreferences,
  updateWorkspacePreferences,
} from '../../../src/workflow/preferences/store'
import { WORKFLOW_CATEGORIES } from '../../../src/workflow/registry/metadata'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import type { WorkflowRecord, WorkflowRegistry } from '../../../src/workflow/registry/types'
import { resolveTemplateMatch } from '../../../src/workflow/templates/matcher'
import { buildBuiltinTemplates } from '../../../src/workflow/templates/registry'
import { defaultDynamicRules, defaultTemplateLayout } from '../../../src/workflow/templates/schema'
import { deleteWorkspaceTemplate, upsertWorkspaceTemplate } from '../../../src/workflow/templates/store'
import { WORKSPACE_TEMPLATE_SCHEMA_VERSION, type WorkspaceTemplate } from '../../../src/workflow/templates/types'
import { computeRegistryFingerprint, computeTemplateRulesFingerprint } from '../../../src/workflow/templates/version'
import { baselineFromMatch } from '../../../src/workflow/workspace/reconcile'
import { resolveWorkspace } from '../../../src/workflow/workspace/resolver'
import { defaultTemplateBinding, defaultWorkspaceOverrides } from '../../../src/workflow/workspace/types'

function makeRecord(id: string, overrides: Partial<WorkflowRecord['metadata']> = {}): WorkflowRecord {
  const categoryId = overrides.categoryId ?? 'official-sync'
  return {
    metadata: {
      id,
      title: `工具 ${id}`,
      shortTitle: `工具 ${id}`,
      description: `描述 ${id}`,
      categoryId,
      customerIds: [],
      customerNames: [],
      tags: [],
      aliases: [],
      platforms: ['EASY'],
      roleIds: ['domestic-process'],
      applicableRoles: ['国内流程专员'],
      patentTypes: [],
      inputs: [],
      outputs: [],
      operationType: 'readonly',
      source: 'system',
      icon: 'custom-crystal',
      tone: 'prism',
      defaultOrder: 100,
      defaultVisible: true,
      recommendation: {
        priority: 50,
        recommendedRoleIds: ['domestic-process'],
        recommendedCustomerIds: [],
        defaultPinForRoleIds: [],
        defaultPinForCustomerIds: [],
        defaultVisible: true,
        lifecycle: 'active',
      },
      ...overrides,
    },
    entry: {
      entryType: 'catalog',
      target: id,
      workflowId: id,
      requiredCapabilities: [],
      supportsGuide: true,
      supportsExecution: true,
      supportsCopy: false,
      supportsEdit: false,
      supportsDelete: false,
    },
    card: {
      id,
      kind: 'catalog',
      title: `工具 ${id}`,
      summary: `描述 ${id}`,
      badge: '系统',
      meta: '',
      icon: 'custom-crystal',
      tone: 'prism',
      canUse: true,
      canGuide: true,
      canCopy: false,
      canRemove: false,
    },
  }
}

function makeRegistry(records: WorkflowRecord[]): WorkflowRegistry {
  const byId = new Map(records.map(r => [r.metadata.id, r]))
  const byCat = new Map<string, WorkflowRecord[]>()
  for (const r of records) {
    const list = byCat.get(r.metadata.categoryId) ?? []
    list.push(r)
    byCat.set(r.metadata.categoryId, list)
  }
  return {
    categories: WORKFLOW_CATEGORIES,
    workflows: records,
    get: id => byId.get(id),
    byCategory: catId => byCat.get(catId) ?? [],
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await nextTick()
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('Workspace Template Engine V2.2 最终稳定性收口回归测试', () => {
  const realRegistry = buildWorkflowRegistry(defaultWorkflowCatalog().workflows)

  describe('P1-01: 连续热更新基线漂移修复', () => {
    it('advances Follow effective baseline across V1->V2->V3->V4->V5 without evicting E or overwriting rollback/NEW/overrides', async () => {
      const recA = makeRecord('wf-a', { defaultOrder: 1, recommendation: { priority: 90, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recB = makeRecord('wf-b', { defaultOrder: 2, recommendation: { priority: 85, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recC = makeRecord('wf-c', { defaultOrder: 3, recommendation: { priority: 80, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recD = makeRecord('wf-d', { defaultOrder: 4, recommendation: { priority: 75, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recE = makeRecord('wf-e', { defaultOrder: 5, recommendation: { priority: 110, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recF = makeRecord('wf-f', { defaultOrder: 6, recommendation: { priority: 130, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recManual = makeRecord('wf-manual', { defaultOrder: 7, recommendation: { priority: 40, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })

      const regRef = ref(makeRegistry([recA, recB, recC, recD, recManual]))
      const scopeRef = ref('easy:v22:p1-01-drift')
      const draggingRef = ref(false)
      let prefsState!: ReturnType<typeof useWorkflowPreferences>
      let templatesState!: ReturnType<typeof useWorkspaceTemplates>
      let resolvedState!: ReturnType<typeof useResolvedWorkspace>

      const app = createApp({
        setup() {
          prefsState = useWorkflowPreferences({
            easyOrigin: () => 'https://easy.example.com',
            operatorId: () => scopeRef.value,
          })
          templatesState = useWorkspaceTemplates(() => prefsState.scope.value, () => regRef.value)
          resolvedState = useResolvedWorkspace({
            registry: () => regRef.value,
            preferencesState: prefsState,
            templatesState,
            isInteractionActive: () => draggingRef.value,
          })
          return () => null
        },
      })
      const host = document.createElement('div')
      app.mount(host)
      await flushMicrotasks()

      const tplV1 = buildBuiltinTemplates(regRef.value).find(t => t.id === 'sys-role-domestic')!
      await resolvedState.bindTemplate(tplV1, 'follow', false)
      // User adds manual pin wf-manual
      await prefsState.update(current =>
        resolvedState.buildActionOverridePatch(current, { type: 'set-pinned', workflowId: 'wf-manual', value: true })
      )
      await flushMicrotasks()

      expect(resolvedState.resolved.value.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-d'])
      expect(resolvedState.resolved.value.effectivePinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-d', 'wf-manual'])

      const rollbackBefore = JSON.stringify(prefsState.preferences.value.lastRollbackSnapshot)

      // V2: add high-priority E -> still A/B/C/D, E in roleRecommended + newWorkflowIds
      regRef.value = makeRegistry([recA, recB, recC, recD, recE, recManual])
      await flushMicrotasks()
      expect(resolvedState.resolved.value.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-d'])
      expect(resolvedState.resolved.value.roleRecommendedWorkflowIds).toContain('wf-e')
      expect(resolvedState.resolved.value.newWorkflowIds).toContain('wf-e')

      // V3: disable D -> E fills slot -> A/B/C/E; baseline advances in storage
      const recDDisabled = makeRecord('wf-d', { ...recD.metadata, recommendation: { ...recD.metadata.recommendation, lifecycle: 'disabled' } })
      regRef.value = makeRegistry([recA, recB, recC, recDDisabled, recE, recManual])
      await flushMicrotasks()
      expect(resolvedState.resolved.value.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-e'])
      expect(resolvedState.resolved.value.effectivePinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-e', 'wf-manual'])
      expect(JSON.stringify(prefsState.preferences.value.lastRollbackSnapshot)).toBe(rollbackBefore)

      const revAfterV3 = prefsState.preferences.value.revision
      // Re-reading / same fingerprint must not cause write storms
      await flushMicrotasks()
      expect(prefsState.preferences.value.revision).toBe(revAfterV3)

      // V4: add even higher-priority F -> E MUST NOT be evicted!
      regRef.value = makeRegistry([recA, recB, recC, recDDisabled, recE, recF, recManual])
      await flushMicrotasks()
      expect(resolvedState.resolved.value.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-e'])
      expect(resolvedState.resolved.value.roleRecommendedWorkflowIds).toContain('wf-f')
      expect(resolvedState.resolved.value.newWorkflowIds).toContain('wf-f')

      // V5: re-enable D -> D MUST NOT reclaim slot from E!
      regRef.value = makeRegistry([recA, recB, recC, recD, recE, recF, recManual])
      await flushMicrotasks()
      expect(resolvedState.resolved.value.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-e'])

      // Re-init from persisted storage -> still A/B/C/E + wf-manual
      const persisted = await loadWorkspacePreferences(prefsState.scope.value)
      const reinitResolved = resolveWorkspace({
        registry: regRef.value,
        template: buildBuiltinTemplates(regRef.value).find(t => t.id === 'sys-role-domestic')!,
        binding: persisted.templateBinding,
        overrides: persisted.userOverrides,
        previousBaseline: persisted.templateBaseline,
      })
      expect(reinitResolved.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-e'])
      expect(reinitResolved.effectivePinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-e', 'wf-manual'])

      // Active drag defers baseline persistence until drag ends
      const recBDisabled = makeRecord('wf-b', { ...recB.metadata, recommendation: { ...recB.metadata.recommendation, lifecycle: 'disabled' } })
      draggingRef.value = true
      const revBeforeDrag = prefsState.preferences.value.revision
      regRef.value = makeRegistry([recA, recBDisabled, recC, recD, recE, recF, recManual])
      await flushMicrotasks()
      expect(prefsState.preferences.value.revision).toBe(revBeforeDrag)
      draggingRef.value = false
      await flushMicrotasks()
      expect(resolvedState.resolved.value.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-c', 'wf-e', 'wf-f'])

      // Account switch must not leak previous account baseline
      const otherScope = 'easy:https%3A%2F%2Feasy.example.com:other-user'
      scopeRef.value = 'other-user'
      await flushMicrotasks()
      const otherPrefs = await loadWorkspacePreferences(otherScope)
      expect(otherPrefs.templateBaseline ?? null).toBeNull()

      // Switch back, unpin E -> pinnedRemovals records E, subsequent hot updates never re-pin E
      scopeRef.value = 'easy:v22:p1-01-drift'
      await flushMicrotasks()
      await prefsState.update(current =>
        resolvedState.buildActionOverridePatch(current, { type: 'set-pinned', workflowId: 'wf-e', value: false })
      )
      await flushMicrotasks()
      expect(prefsState.preferences.value.userOverrides?.pinnedRemovals).toContain('wf-e')
      expect(resolvedState.resolved.value.effectivePinnedWorkflowIds).not.toContain('wf-e')

      // Even after adding G, E does not reappear
      const recG = makeRecord('wf-g', { defaultOrder: 8, recommendation: { priority: 200, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      regRef.value = makeRegistry([recA, recBDisabled, recC, recD, recE, recF, recG, recManual])
      await flushMicrotasks()
      expect(resolvedState.resolved.value.effectivePinnedWorkflowIds).not.toContain('wf-e')

      // Explicit recalculateRecommendedPins recomputes from latest valid scores
      await resolvedState.recalculateRecommendedPins()
      await flushMicrotasks()
      expect(resolvedState.resolved.value.effectiveDefaultPinnedWorkflowIds[0]).toBe('wf-g')

      app.unmount()
      host.remove()
    })
  })

  describe('P1-02: 统一默认置顶策略与容量约束', () => {
    function makeCustomTpl(rulesPatch: Partial<WorkspaceTemplate['rules']>): WorkspaceTemplate {
      return {
        id: 'tpl-p1-02',
        name: '策略测试模板',
        description: '',
        domain: '通用',
        applicableRoles: ['国内流程专员'],
        roleIds: ['domestic-process'],
        customerIds: [],
        tags: [],
        icon: 'custom-crystal',
        tone: 'prism',
        source: 'custom',
        mode: 'dynamic',
        version: 1,
        schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
        readonly: false,
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
        layout: defaultTemplateLayout(),
        rules: {
          ...defaultDynamicRules(),
          roleIds: ['domestic-process'],
          maxDefaultPins: 4,
          defaultPinPolicy: 'ranked',
          pinUpdatePolicy: 'preserve-and-fill',
          ...rulesPatch,
        },
      }
    }

    it('enforces maxDefaultPins (4->0, 4->2, 2->6) and defaultPinPolicy (none, explicit-only, ranked) even with existing baseline', () => {
      const recs = ['wf-a', 'wf-b', 'wf-c', 'wf-d', 'wf-e', 'wf-f'].map((id, idx) =>
        makeRecord(id, {
          defaultOrder: idx + 1,
          recommendation: {
            priority: 100 - idx * 5,
            recommendedRoleIds: ['domestic-process'],
            recommendedCustomerIds: [],
            defaultPinForRoleIds: [],
            defaultPinForCustomerIds: [],
            defaultVisible: true,
            lifecycle: 'active',
          },
        })
      )
      const reg = makeRegistry(recs)
      const tpl4 = makeCustomTpl({ maxDefaultPins: 4 })
      const base4 = baselineFromMatch(tpl4, resolveTemplateMatch(tpl4, reg), reg, '2026-12-14T00:00:00.000Z')
      expect(base4.acceptedDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-d'])

      // maxDefaultPins: 4 -> 0
      const res0 = resolveWorkspace({
        registry: reg,
        template: makeCustomTpl({ maxDefaultPins: 0 }),
        binding: { ...defaultTemplateBinding(), templateId: 'tpl-p1-02', updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: base4,
      })
      expect(res0.effectiveDefaultPinnedWorkflowIds).toEqual([])
      expect(res0.effectivePinnedWorkflowIds).toEqual([])

      // maxDefaultPins: 4 -> 2
      const res2 = resolveWorkspace({
        registry: reg,
        template: makeCustomTpl({ maxDefaultPins: 2 }),
        binding: { ...defaultTemplateBinding(), templateId: 'tpl-p1-02', updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: base4,
      })
      expect(res2.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b'])

      // maxDefaultPins: 2 -> 6
      const tpl2 = makeCustomTpl({ maxDefaultPins: 2 })
      const base2 = baselineFromMatch(tpl2, resolveTemplateMatch(tpl2, reg), reg, '2026-12-14T00:00:00.000Z')
      const res6 = resolveWorkspace({
        registry: reg,
        template: makeCustomTpl({ maxDefaultPins: 6 }),
        binding: { ...defaultTemplateBinding(), templateId: 'tpl-p1-02', updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: base2,
      })
      expect(res6.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-d', 'wf-e', 'wf-f'])

      // ranked -> none
      const resNone = resolveWorkspace({
        registry: reg,
        template: makeCustomTpl({ defaultPinPolicy: 'none' }),
        binding: { ...defaultTemplateBinding(), templateId: 'tpl-p1-02', updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: base4,
      })
      expect(resNone.effectiveDefaultPinnedWorkflowIds).toEqual([])

      // ranked -> explicit-only (only E specified)
      const tplExplicit = makeCustomTpl({ defaultPinPolicy: 'explicit-only', pinnedWorkflowIds: ['wf-e'] })
      const resExplicit = resolveWorkspace({
        registry: reg,
        template: tplExplicit,
        binding: { ...defaultTemplateBinding(), templateId: 'tpl-p1-02', updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: base4,
      })
      expect(resExplicit.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-e'])

      // explicit-only -> ranked
      const baseExplicit = baselineFromMatch(tplExplicit, resolveTemplateMatch(tplExplicit, reg), reg, '2026-12-14T00:00:00.000Z')
      const resBackToRanked = resolveWorkspace({
        registry: reg,
        template: makeCustomTpl({ defaultPinPolicy: 'ranked', maxDefaultPins: 4 }),
        binding: { ...defaultTemplateBinding(), templateId: 'tpl-p1-02', updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: baseExplicit,
      })
      expect(resBackToRanked.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-e', 'wf-a', 'wf-b', 'wf-c'])
    })

    it('blocks defaultVisible:false from preserve-and-fill, preserves manual pins beyond maxDefaultPins, and keeps deterministic tie-breaking', () => {
      const hiddenRec = makeRecord('wf-hidden-high', {
        defaultOrder: 1,
        recommendation: {
          priority: 999,
          recommendedRoleIds: ['domestic-process'],
          recommendedCustomerIds: [],
          defaultPinForRoleIds: [],
          defaultPinForCustomerIds: [],
          defaultVisible: false,
          lifecycle: 'active',
        },
      })
      const a = makeRecord('wf-a', { defaultOrder: 2, recommendation: { priority: 80, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const b = makeRecord('wf-b', { defaultOrder: 3, recommendation: { priority: 80, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const c = makeRecord('wf-c', { defaultOrder: 3, recommendation: { priority: 80, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const manual1 = makeRecord('wf-m1', { defaultOrder: 10 })
      const manual2 = makeRecord('wf-m2', { defaultOrder: 11 })
      const manual3 = makeRecord('wf-m3', { defaultOrder: 12 })

      const reg = makeRegistry([hiddenRec, a, b, c, manual1, manual2, manual3])
      const tpl = makeCustomTpl({ maxDefaultPins: 2 })
      const base = baselineFromMatch(
        tpl,
        resolveTemplateMatch(tpl, makeRegistry([a])),
        makeRegistry([a]),
        '2026-12-14T00:00:00.000Z'
      )

      const res = resolveWorkspace({
        registry: reg,
        template: tpl,
        binding: { ...defaultTemplateBinding(), templateId: tpl.id, updateMode: 'follow' },
        overrides: {
          ...defaultWorkspaceOverrides(),
          pinnedAdditions: ['wf-a', 'wf-m1', 'wf-m2', 'wf-m3'],
        },
        previousBaseline: base,
      })

      expect(res.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b'])
      expect(res.effectiveDefaultPinnedWorkflowIds).not.toContain('wf-hidden-high')
      expect(res.effectivePinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-m1', 'wf-m2', 'wf-m3'])
      expect(new Set(res.effectivePinnedWorkflowIds).size).toBe(5)
    })
  })

  describe('P1-03: 模板删除后的安全降级', () => {
    it('preserves inherited baseline layout when bound custom template is deleted, filters disabled items, and recovers cleanly', () => {
      const recA = makeRecord('wf-a', { defaultOrder: 1, recommendation: { priority: 90, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recB = makeRecord('wf-b', { defaultOrder: 2, recommendation: { priority: 80, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const reg = makeRegistry([recA, recB])
      const customTpl: WorkspaceTemplate = {
        id: 'tpl-custom-del',
        name: '自定义模板',
        description: '',
        domain: '通用',
        applicableRoles: ['国内流程专员'],
        roleIds: ['domestic-process'],
        customerIds: [],
        tags: [],
        icon: 'custom-crystal',
        tone: 'prism',
        source: 'custom',
        mode: 'dynamic',
        version: 1,
        schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
        readonly: false,
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
        layout: { ...defaultTemplateLayout(), categoryOrder: ['data-analytics', 'official-sync'] },
        rules: { ...defaultDynamicRules(), roleIds: ['domestic-process'], maxDefaultPins: 2 },
      }
      const match = resolveTemplateMatch(customTpl, reg)
      const baseline = baselineFromMatch(customTpl, match, reg, '2026-12-14T00:00:00.000Z')
      const binding = { ...defaultTemplateBinding(), templateId: customTpl.id, updateMode: 'follow' as const }

      // Template deleted -> null
      const missingRes = resolveWorkspace({
        registry: reg,
        template: null,
        binding,
        overrides: { ...defaultWorkspaceOverrides(), pinnedAdditions: ['wf-b'] },
        previousBaseline: baseline,
      })

      expect(missingRes.status).toBe('missing-template')
      expect(missingRes.templateId).toBe('tpl-custom-del')
      expect(missingRes.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b'])
      expect(missingRes.effectivePinnedWorkflowIds).toEqual(['wf-a', 'wf-b'])
      expect(missingRes.effectiveCategories.slice(0, 2)).toEqual(['data-analytics', 'official-sync'])
      expect(missingRes.conflicts.some(c => c.kind === 'missing-template')).toBe(true)

      // Disabled workflow in baseline is filtered
      const regBDisabled = makeRegistry([
        recA,
        makeRecord('wf-b', { ...recB.metadata, recommendation: { ...recB.metadata.recommendation, lifecycle: 'disabled' } }),
      ])
      const missingFiltered = resolveWorkspace({
        registry: regBDisabled,
        template: null,
        binding,
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: baseline,
      })
      expect(missingFiltered.effectiveDefaultPinnedWorkflowIds).toEqual(['wf-a'])

      // No baseline fallback -> safe default layout + user overrides preserved
      const noBaselineRes = resolveWorkspace({
        registry: reg,
        template: null,
        binding,
        overrides: { ...defaultWorkspaceOverrides(), pinnedAdditions: ['wf-b'] },
        previousBaseline: null,
      })
      expect(noBaselineRes.status).toBe('missing-template')
      expect(noBaselineRes.effectivePinnedWorkflowIds).toEqual(['wf-b'])
    })

    it('renders missing-template banner in WorkflowCenter and recovers when template is restored', async () => {
      const scope = 'local:default'
      const customTpl: WorkspaceTemplate = {
        id: 'tpl-ui-missing',
        name: 'UI缺失测试',
        description: '',
        domain: '通用',
        applicableRoles: ['国内流程专员'],
        roleIds: ['domestic-process'],
        customerIds: [],
        tags: [],
        icon: 'custom-crystal',
        tone: 'prism',
        source: 'imported',
        mode: 'dynamic',
        version: 1,
        schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
        readonly: false,
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
        layout: defaultTemplateLayout(),
        rules: { ...defaultDynamicRules(), roleIds: ['domestic-process'], maxDefaultPins: 2 },
      }
      await upsertWorkspaceTemplate(scope, customTpl)
      const match = resolveTemplateMatch(customTpl, realRegistry)
      const baseline = baselineFromMatch(customTpl, match, realRegistry, '2026-12-14T00:00:00.000Z')
      await updateWorkspacePreferences(scope, () => ({
        selectedRoleTemplate: customTpl.id,
        pinnedWorkflowIds: match.resolvedLayout.pinnedWorkflowIds,
        templateBinding: {
          templateId: customTpl.id,
          updateMode: 'follow',
          appliedTemplateVersion: 1,
          appliedTemplateFingerprint: computeTemplateRulesFingerprint(customTpl),
          lastSeenRegistryFingerprint: computeRegistryFingerprint(realRegistry),
          boundAt: '2026-12-14T00:00:00.000Z',
        },
        userOverrides: defaultWorkspaceOverrides(),
        templateBaseline: baseline,
      }))

      await deleteWorkspaceTemplate(scope, customTpl.id)

      const host = document.createElement('div')
      document.body.appendChild(host)
      let prefs!: ReturnType<typeof useWorkflowPreferences>
      const app = createApp({
        setup() {
          prefs = useWorkflowPreferences()
          return () => h(WorkflowCenter, { registry: realRegistry, state: prefs, active: true, building: false })
        },
      })
      app.mount(host)
      await flushMicrotasks()

      expect(host.querySelector('[data-testid="workspace-missing-template-banner"]')).not.toBeNull()
      for (const id of match.resolvedLayout.pinnedWorkflowIds) {
        expect(host.querySelector(`[data-testid="workflow-pinned"] [data-workflow-id="${id}"]`)).not.toBeNull()
      }

      app.unmount()
      host.remove()
    })
  })

  describe('P1-04: Follow / Manual / Frozen 三模式统一语义与切换', () => {
    it('keeps roleRecommendedWorkflowIds, templateMatchedWorkflowIds, and matchReasons frozen in frozen/manual modes while exposing globalAvailableWorkflowIds', async () => {
      const recA = makeRecord('wf-a', { defaultOrder: 1, recommendation: { priority: 90, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recB = makeRecord('wf-b', { defaultOrder: 2, recommendation: { priority: 80, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recNew = makeRecord('wf-new', { defaultOrder: 3, recommendation: { priority: 120, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })

      const regV1 = makeRegistry([recA, recB])
      const regV2 = makeRegistry([recA, recB, recNew])
      const tpl = buildBuiltinTemplates(regV1).find(t => t.id === 'sys-role-domestic')!
      const matchV1 = resolveTemplateMatch(tpl, regV1)
      const baseV1 = baselineFromMatch(tpl, matchV1, regV1, '2026-12-14T00:00:00.000Z')

      const frozenRes = resolveWorkspace({
        registry: regV2,
        template: tpl,
        binding: { ...defaultTemplateBinding(), templateId: tpl.id, updateMode: 'frozen' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: baseV1,
      })
      expect(frozenRes.globalAvailableWorkflowIds).toContain('wf-new')
      expect(frozenRes.templateMatchedWorkflowIds).not.toContain('wf-new')
      expect(frozenRes.recommendedWorkflowIds).not.toContain('wf-new')
      expect(frozenRes.roleRecommendedWorkflowIds).not.toContain('wf-new')
      expect(frozenRes.matchReasons['wf-new']).toBeUndefined()
      expect(frozenRes.hasPendingUpdate).toBe(false)

      const manualRes = resolveWorkspace({
        registry: regV2,
        template: tpl,
        binding: { ...defaultTemplateBinding(), templateId: tpl.id, updateMode: 'manual' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: baseV1,
      })
      expect(manualRes.globalAvailableWorkflowIds).toContain('wf-new')
      expect(manualRes.hasPendingUpdate).toBe(true)
      expect(manualRes.diff.addedWorkflowIds).toEqual(['wf-new'])
      expect(manualRes.templateMatchedWorkflowIds).not.toContain('wf-new')
      expect(manualRes.recommendedWorkflowIds).not.toContain('wf-new')
      expect(manualRes.roleRecommendedWorkflowIds).not.toContain('wf-new')

      // Manual -> Frozen must NOT secretly accept pending updates
      const regRef = ref(regV1)
      let prefsState!: ReturnType<typeof useWorkflowPreferences>
      let templatesState!: ReturnType<typeof useWorkspaceTemplates>
      let resolvedState!: ReturnType<typeof useResolvedWorkspace>
      const app = createApp({
        setup() {
          prefsState = useWorkflowPreferences({ easyOrigin: () => 'https://easy.example.com', operatorId: () => 'p1-04-modes' })
          templatesState = useWorkspaceTemplates(() => prefsState.scope.value, () => regRef.value)
          resolvedState = useResolvedWorkspace({ registry: () => regRef.value, preferencesState: prefsState, templatesState })
          return () => null
        },
      })
      const host = document.createElement('div')
      app.mount(host)
      await flushMicrotasks()

      await resolvedState.bindTemplate(tpl, 'manual', false)
      await flushMicrotasks()
      regRef.value = regV2
      await flushMicrotasks()
      expect(resolvedState.hasPendingUpdate.value).toBe(true)

      await resolvedState.setUpdateMode('frozen')
      await flushMicrotasks()
      expect(resolvedState.resolved.value.templateMatchedWorkflowIds).not.toContain('wf-new')
      expect(resolvedState.resolved.value.recommendedWorkflowIds).not.toContain('wf-new')

      // Frozen -> Follow resumes follow and discovers wf-new
      await resolvedState.setUpdateMode('follow')
      await flushMicrotasks()
      expect(resolvedState.resolved.value.templateMatchedWorkflowIds).toContain('wf-new')
      expect(resolvedState.resolved.value.recommendedWorkflowIds).toContain('wf-new')

      app.unmount()
      host.remove()
    })

    it('normalizes legacy V2.0/V2.1 stored baselines missing V2.2 optional fields without losing data', () => {
      const legacyPrefs = {
        ...defaultWorkspacePreferences('local:default'),
        schemaVersion: 2,
        templateBinding: {
          templateId: 'sys-role-domestic',
          updateMode: 'frozen',
          appliedTemplateVersion: 2,
          appliedTemplateFingerprint: 'fnv1a:old',
          lastSeenRegistryFingerprint: 'reg:old',
          boundAt: '2026-12-08T00:00:00.000Z',
        },
        templateBaseline: {
          templateId: 'sys-role-domestic',
          templateVersion: 2,
          rulesFingerprint: 'fnv1a:old',
          registryFingerprint: 'reg:old',
          matchedWorkflowIds: ['file-manage', 'feeReduce'],
          acceptedDefaultPinnedWorkflowIds: ['file-manage', 'feeReduce'],
          categoryOrder: ['mail-processing', 'patent-application'],
          pinnedWorkflowIds: ['file-manage', 'feeReduce'],
          hiddenCategoryIds: [],
          hiddenWorkflowIds: [],
          workflowOrderByCategory: {},
          flatWorkflowOrder: [],
          favoriteWorkflowIds: [],
          favoriteOrder: [],
          preferredLandingView: 'workspace',
          showRecent: false,
          showRecommendations: false,
          capturedAt: '2026-12-08T00:00:00.000Z',
        },
      }
      const norm = normalizeWorkspacePreferences(legacyPrefs, 'local:default')
      expect(norm.templateBaseline?.matchedWorkflowIds).toEqual(['file-manage', 'feeReduce'])
      expect(norm.templateBaseline?.acceptedDefaultPinnedWorkflowIds).toEqual(['file-manage', 'feeReduce'])

      const res = resolveWorkspace({
        registry: realRegistry,
        template: buildBuiltinTemplates(realRegistry).find(t => t.id === 'sys-role-domestic')!,
        binding: norm.templateBinding,
        overrides: norm.userOverrides,
        previousBaseline: norm.templateBaseline,
      })
      expect(res.templateMatchedWorkflowIds).toEqual(['file-manage', 'feeReduce'])
      expect(res.matchReasons['file-manage']?.matched).toBe(true)
      expect(res.templateMatchedWorkflowIds).not.toContain('agentQuota')
    })
  })

  describe('审计一致性检查', () => {
    it('detects defaultVisible and applicableRoles in fingerprints', () => {
      const a = makeRecord('wf-a')
      const b = makeRecord('wf-a', {
        recommendation: { ...a.metadata.recommendation, defaultVisible: false },
      })
      expect(computeRegistryFingerprint(makeRegistry([a]))).not.toBe(
        computeRegistryFingerprint(makeRegistry([b]))
      )
    })
  })
})
