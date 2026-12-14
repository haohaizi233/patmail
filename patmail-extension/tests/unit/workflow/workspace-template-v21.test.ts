// @vitest-environment jsdom
import { computed, createApp, h, nextTick, ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/shell/components/Bunny.vue', () => ({
  default: { name: 'Bunny', render: () => null },
}))
import WorkflowCenter from '../../../src/app/components/workflow-center/WorkflowCenter.vue'
import { useWorkflowPreferences } from '../../../src/app/composables/useWorkflowPreferences'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'
import { migrateWorkspacePreferencesV1ToV2 } from '../../../src/workflow/preferences/migration'
import {
  defaultWorkspacePreferences,
  loadWorkspacePreferences,
  normalizeWorkspacePreferences,
  updateWorkspacePreferences,
} from '../../../src/workflow/preferences/store'
import { WORKFLOW_CATEGORIES } from '../../../src/workflow/registry/metadata'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import type { WorkflowRecord, WorkflowRegistry } from '../../../src/workflow/registry/types'
import { buildTemplateApplyPatch } from '../../../src/workflow/templates/apply'
import { resolveTemplateMatch } from '../../../src/workflow/templates/matcher'
import { buildBuiltinTemplates } from '../../../src/workflow/templates/registry'
import { defaultDynamicRules, defaultTemplateLayout } from '../../../src/workflow/templates/schema'
import { WORKSPACE_TEMPLATE_SCHEMA_VERSION, type WorkspaceTemplate } from '../../../src/workflow/templates/types'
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

describe('Workspace Template Engine V2.1 收口补丁', () => {
  const realRegistry = buildWorkflowRegistry(defaultWorkflowCatalog().workflows)

  describe('A. P0 实时布局与持久化状态唯一事实来源（含真实 Vue 组件挂载）', () => {
    it('renders effective pin state after hot-reload and unpinning dynamically added E writes pinnedRemovals (not pinnedAdditions)', async () => {
      const scope = 'easy:v21:p0-component-test'
      const baseRecords = [
        makeRecord('wf-a', { defaultOrder: 1, recommendation: { priority: 90, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } }),
        makeRecord('wf-b', { defaultOrder: 2, recommendation: { priority: 85, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } }),
        makeRecord('wf-c', { defaultOrder: 3, recommendation: { priority: 80, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } }),
      ]
      const regRef = ref<WorkflowRegistry>(makeRegistry(baseRecords))
      const tpl = buildBuiltinTemplates(regRef.value).find(t => t.id === 'sys-role-domestic')!
      const match1 = resolveTemplateMatch(tpl, regRef.value)
      const base1 = baselineFromMatch(tpl, match1, regRef.value, '2026-12-14T00:00:00.000Z')

      // Persist initial 3-pin binding WITHOUT wf-e in persisted pinnedWorkflowIds
      await updateWorkspacePreferences(scope, () => ({
        selectedRoleTemplate: tpl.id,
        pinnedWorkflowIds: ['wf-a', 'wf-b', 'wf-c'],
        templateBinding: {
          templateId: tpl.id,
          updateMode: 'follow',
          appliedTemplateVersion: tpl.version,
          appliedTemplateFingerprint: tpl.rulesFingerprint ?? '',
          lastSeenRegistryFingerprint: base1.registryFingerprint,
          boundAt: '2026-12-14T00:00:00.000Z',
        },
        userOverrides: defaultWorkspaceOverrides(),
        templateBaseline: base1,
      }))

      // Dynamically add wf-e which fills the 4th pin slot via preserve-and-fill,
      // while persisted pinnedWorkflowIds in storage still has only ['wf-a', 'wf-b', 'wf-c']!
      const regWithE = makeRegistry([
        ...baseRecords,
        makeRecord('wf-e', { defaultOrder: 4, recommendation: { priority: 95, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } }),
      ])
      regRef.value = regWithE

      const host = document.createElement('div')
      document.body.appendChild(host)
      let localPrefs!: ReturnType<typeof useWorkflowPreferences>
      const app = createApp({
        setup() {
          localPrefs = useWorkflowPreferences()
          return () =>
            h(WorkflowCenter, {
              registry: regRef.value,
              state: localPrefs,
              active: true,
              building: false,
            })
        },
      })
      app.mount(host)
      await nextTick()
      await localPrefs.update(() => ({
        selectedRoleTemplate: tpl.id,
        pinnedWorkflowIds: ['wf-a', 'wf-b', 'wf-c'],
        templateBinding: {
          templateId: tpl.id,
          updateMode: 'follow',
          appliedTemplateVersion: tpl.version,
          appliedTemplateFingerprint: tpl.rulesFingerprint ?? '',
          lastSeenRegistryFingerprint: base1.registryFingerprint,
          boundAt: '2026-12-14T00:00:00.000Z',
        },
        userOverrides: defaultWorkspaceOverrides(),
        templateBaseline: base1,
      }))
      await nextTick()

      // Card wf-e must appear in pinned section AND its button must say "取消置顶工具 wf-e" (not "置顶")!
      const pinnedSection = host.querySelector('[data-testid="workflow-pinned"]')!
      expect(pinnedSection).not.toBeNull()
      const unpinBtn = pinnedSection.querySelector('button[aria-label="取消置顶工具 wf-e"]') as HTMLButtonElement
      expect(unpinBtn).not.toBeNull()
      expect(unpinBtn.getAttribute('aria-pressed')).toBe('true')

      // Click unpin wf-e
      unpinBtn.click()
      await new Promise(resolve => setTimeout(resolve, 30))
      await nextTick()

      const saved = await loadWorkspacePreferences('local:default')
      expect(saved.userOverrides?.pinnedRemovals).toContain('wf-e')
      expect(saved.userOverrides?.pinnedAdditions).not.toContain('wf-e')
      expect(saved.pinnedWorkflowIds).not.toContain('wf-e')
      expect(host.querySelector('[data-testid="workflow-pinned"] [data-workflow-id="wf-e"]')).toBeNull()

      // Idempotent repeat unpin via store keeps pinnedRemovals clean
      expect(new Set(saved.userOverrides?.pinnedRemovals).size).toBe(saved.userOverrides?.pinnedRemovals.length)
      app.unmount()
      host.remove()
    })
  })

  describe('B. 置顶成员与置顶排序分离', () => {
    it('reordering system default pinned cards only updates pinnedOrder without mutating pinnedAdditions or pinnedRemovals', () => {
      const tpl = buildBuiltinTemplates(realRegistry).find(t => t.id === 'sys-role-domestic')!
      const overrides = {
        ...defaultWorkspaceOverrides(),
        pinnedOrder: ['feeReduce', 'file-manage'],
      }
      const res = resolveWorkspace({
        registry: realRegistry,
        template: tpl,
        binding: { ...defaultTemplateBinding(), templateId: tpl.id, updateMode: 'follow' },
        overrides,
      })
      expect(res.effectivePinnedWorkflowIds.slice(0, 2)).toEqual(['feeReduce', 'file-manage'])
      expect(overrides.pinnedAdditions).toEqual([])
      expect(overrides.pinnedRemovals).toEqual([])
    })
  })

  describe('C. Ranked 默认置顶算法与数量上限', () => {
    it('allows workflows without defaultPinForRoleIds to win ranked default pins and respects maxDefaultPins=0', () => {
      const noExplicitPinWf = makeRecord('no-explicit-flag', {
        defaultOrder: 50,
        recommendation: {
          priority: 130,
          recommendedRoleIds: ['domestic-process'],
          recommendedCustomerIds: [],
          defaultPinForRoleIds: [],
          defaultPinForCustomerIds: [],
          defaultVisible: true,
          lifecycle: 'active',
        },
      })
      const reg = makeRegistry([...realRegistry.workflows, noExplicitPinWf])
      const domestic = buildBuiltinTemplates(reg).find(t => t.id === 'sys-role-domestic')!
      const match = resolveTemplateMatch(domestic, reg)

      expect(match.matchedWorkflowIds).toContain('no-explicit-flag')
      expect(match.recommendedWorkflowIds[0]).toBe('no-explicit-flag')
      expect(match.resolvedLayout.pinnedWorkflowIds).toContain('no-explicit-flag')
      expect(match.matchReasons['no-explicit-flag'].recommendationScore).toBeGreaterThan(100)

      // maxDefaultPins = 0 produces no auto-pins, while user manual pinnedAdditions still work
      const zeroPinTpl: WorkspaceTemplate = {
        ...domestic,
        id: 'tpl-zero-pin',
        rules: { ...domestic.rules!, maxDefaultPins: 0 },
      }
      const zeroMatch = resolveTemplateMatch(zeroPinTpl, reg)
      expect(zeroMatch.resolvedLayout.pinnedWorkflowIds).toEqual([])

      const resolvedWithManualPin = resolveWorkspace({
        registry: reg,
        template: zeroPinTpl,
        binding: { ...defaultTemplateBinding(), templateId: zeroPinTpl.id, updateMode: 'follow' },
        overrides: { ...defaultWorkspaceOverrides(), pinnedAdditions: ['hague'] },
      })
      expect(resolvedWithManualPin.effectivePinnedWorkflowIds).toEqual(['hague'])
    })
  })

  describe('D. preserve-and-fill 增量置顶更新策略', () => {
    it('does not evict A/B/C/D when high-priority E arrives, fills slot if D is disabled, and updates on recalculate', () => {
      const recA = makeRecord('wf-a', { defaultOrder: 1, recommendation: { priority: 80, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recB = makeRecord('wf-b', { defaultOrder: 2, recommendation: { priority: 75, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recC = makeRecord('wf-c', { defaultOrder: 3, recommendation: { priority: 70, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const recD = makeRecord('wf-d', { defaultOrder: 4, recommendation: { priority: 65, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const regV1 = makeRegistry([recA, recB, recC, recD])

      const tplV1 = buildBuiltinTemplates(regV1).find(t => t.id === 'sys-role-domestic')!
      const matchV1 = resolveTemplateMatch(tplV1, regV1)
      const baselineV1 = baselineFromMatch(tplV1, matchV1, regV1, '2026-12-14T00:00:00.000Z')
      expect(baselineV1.acceptedDefaultPinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-d'])

      // Add high-priority wf-e
      const recE = makeRecord('wf-e', { defaultOrder: 5, recommendation: { priority: 100, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'active' } })
      const regV2 = makeRegistry([recA, recB, recC, recD, recE])
      const tplV2 = buildBuiltinTemplates(regV2).find(t => t.id === 'sys-role-domestic')!

      const followRes = resolveWorkspace({
        registry: regV2,
        template: tplV2,
        binding: { ...defaultTemplateBinding(), templateId: tplV2.id, updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: baselineV1,
      })

      // A, B, C, D remain stable; E goes to roleRecommendedWorkflowIds (NOT evicting D)
      expect(followRes.effectivePinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-d'])
      expect(followRes.roleRecommendedWorkflowIds).toContain('wf-e')
      expect(followRes.newWorkflowIds).toEqual(['wf-e'])

      // If D is disabled, E fills the vacated slot
      const recDDisabled = makeRecord('wf-d', { defaultOrder: 4, recommendation: { priority: 65, recommendedRoleIds: ['domestic-process'], recommendedCustomerIds: [], defaultPinForRoleIds: [], defaultPinForCustomerIds: [], defaultVisible: true, lifecycle: 'disabled' } })
      const regV3 = makeRegistry([recA, recB, recC, recDDisabled, recE])
      const filledRes = resolveWorkspace({
        registry: regV3,
        template: tplV2,
        binding: { ...defaultTemplateBinding(), templateId: tplV2.id, updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: baselineV1,
      })
      expect(filledRes.effectivePinnedWorkflowIds).toEqual(['wf-a', 'wf-b', 'wf-c', 'wf-e'])

      // Seen new workflow IDs clear NEW indicator
      const seenRes = resolveWorkspace({
        registry: regV2,
        template: tplV2,
        binding: { ...defaultTemplateBinding(), templateId: tplV2.id, updateMode: 'follow' },
        overrides: { ...defaultWorkspaceOverrides(), seenNewWorkflowIds: ['wf-e'] },
        previousBaseline: baselineV1,
      })
      expect(seenRes.newWorkflowIds).toEqual([])
    })
  })

  describe('E & F. 冻结/手动/回滚语义与保守迁移', () => {
    it('does not fabricate pinnedRemovals during V1->V2 migration and preserves pinnedOrder', () => {
      const v1 = {
        ...defaultWorkspacePreferences('easy:v21:mig'),
        schemaVersion: 1 as const,
        revision: 2,
        selectedRoleTemplate: '国内流程专员',
        pinnedWorkflowIds: ['feeReduce', 'file-manage'],
        flatWorkflowOrder: ['file-manage', 'feeReduce'],
      }
      const migrated = migrateWorkspacePreferencesV1ToV2(v1, realRegistry, '2026-12-14T00:00:00.000Z')
      expect(migrated.preferences.userOverrides?.pinnedRemovals).toEqual([])
      expect(migrated.preferences.userOverrides?.pinnedOrder).toEqual(['feeReduce', 'file-manage'])
      expect(migrated.preferences.templateBaseline?.acceptedDefaultPinnedWorkflowIds).toEqual(['feeReduce', 'file-manage'])

      // Normalize V2 missing pinnedOrder safely
      const normalized = normalizeWorkspacePreferences(
        {
          ...migrated.preferences,
          userOverrides: {
            ...migrated.preferences.userOverrides!,
            pinnedOrder: undefined,
          },
        },
        'easy:v21:mig'
      )
      expect(normalized.userOverrides?.pinnedOrder).toEqual([])

      // Apply patch carries flatWorkflowOrder & pinnedOrder
      const tpl = buildBuiltinTemplates(realRegistry).find(t => t.id === 'sys-role-domestic')!
      const patch = buildTemplateApplyPatch(tpl, migrated.preferences, realRegistry, { mode: 'merge' })
      expect(patch.flatWorkflowOrder?.length).toBeGreaterThan(0)
      expect(patch.userOverrides?.pinnedOrder).toEqual(['feeReduce', 'file-manage'])
    })

    it('supports none/explicit-only defaultPinPolicy', () => {
      const tpl: WorkspaceTemplate = {
        id: 'tpl-explicit-only',
        name: '显式置顶',
        description: '',
        domain: '通用',
        applicableRoles: [],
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
          defaultPinPolicy: 'explicit-only',
          pinnedWorkflowIds: ['feeReduce'],
        },
      }
      const match = resolveTemplateMatch(tpl, realRegistry)
      expect(match.resolvedLayout.pinnedWorkflowIds).toEqual(['feeReduce'])
      expect(computed(() => match.matchedWorkflowIds.length).value).toBeGreaterThan(1)
    })
  })
})
