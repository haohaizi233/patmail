import { describe, expect, it } from 'vitest'
import { defaultWorkflowCatalog, type WorkflowDefinition } from '../../../src/workflow/catalog'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import { WORKFLOW_CATEGORIES } from '../../../src/workflow/registry/metadata'
import type { WorkflowRecord, WorkflowRegistry } from '../../../src/workflow/registry/types'
import { buildCustomerTemplate, buildAllCustomerTemplates } from '../../../src/workflow/templates/customer-factory'
import { resolveTemplateMatch } from '../../../src/workflow/templates/matcher'
import { buildBuiltinTemplates } from '../../../src/workflow/templates/registry'
import { defaultDynamicRules, defaultTemplateLayout } from '../../../src/workflow/templates/schema'
import { WORKSPACE_TEMPLATE_SCHEMA_VERSION, type WorkspaceTemplate } from '../../../src/workflow/templates/types'
import { computeTemplateRulesFingerprint } from '../../../src/workflow/templates/version'
import {
  baselineFromMatch,
  clearPersonalLayoutKeepBinding,
  createRollbackSnapshot,
  resetOverrideField,
} from '../../../src/workflow/workspace/reconcile'
import { resolveWorkspace } from '../../../src/workflow/workspace/resolver'
import {
  defaultTemplateBinding,
  defaultWorkspaceOverrides,
  type WorkspaceTemplateBinding,
} from '../../../src/workflow/workspace/types'

function makeSyntheticRecord(
  id: string,
  overrides: Partial<WorkflowRecord['metadata']> = {}
): WorkflowRecord {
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
      roleIds: [],
      applicableRoles: [],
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
        recommendedRoleIds: [],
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

function makeRegistryFromRecords(records: WorkflowRecord[]): WorkflowRegistry {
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

describe('Workspace Template Engine V2', () => {
  const realRegistry = buildWorkflowRegistry(defaultWorkflowCatalog().workflows)

  describe('A. Dynamic Matching & Customer Factory', () => {
    it('automatically matches newly registered domestic, foreign, finance, and customer workflows without editing role templates', () => {
      const base = [...realRegistry.workflows]
      const extraDomestic = makeSyntheticRecord('new-domestic-tool', {
        categoryId: 'official-sync',
        roleIds: ['domestic-process'],
        applicableRoles: ['国内流程专员'],
        recommendation: {
          priority: 99,
          recommendedRoleIds: ['domestic-process'],
          recommendedCustomerIds: [],
          defaultPinForRoleIds: ['domestic-process'],
          defaultPinForCustomerIds: [],
          defaultVisible: true,
          lifecycle: 'active',
        },
      })
      const extraForeign = makeSyntheticRecord('new-foreign-tool', {
        categoryId: 'official-sync',
        roleIds: ['international-process'],
        applicableRoles: ['涉外流程专员'],
      })
      const extraFinance = makeSyntheticRecord('new-finance-tool', {
        categoryId: 'finance-billing',
        roleIds: ['finance'],
        applicableRoles: ['财务人员'],
      })
      const extraCustomer = makeSyntheticRecord('new-360-tool', {
        categoryId: 'official-transfer',
        customerIds: ['qihu360'],
        customerNames: ['奇虎360'],
        roleIds: ['customer-specialist'],
        applicableRoles: ['客户专案人员'],
      })

      const nextRegistry = makeRegistryFromRecords([...base, extraDomestic, extraForeign, extraFinance, extraCustomer])
      const builtins = buildBuiltinTemplates(nextRegistry)

      const domMatch = resolveTemplateMatch(builtins.find(t => t.id === 'sys-role-domestic')!, nextRegistry)
      expect(domMatch.matchedWorkflowIds).toContain('new-domestic-tool')
      expect(domMatch.matchedWorkflowIds).not.toContain('new-foreign-tool')
      expect(domMatch.matchReasons['new-domestic-tool'].matched).toBe(true)
      expect(domMatch.matchReasons['new-domestic-tool'].reasons.length).toBeGreaterThan(0)

      const forMatch = resolveTemplateMatch(builtins.find(t => t.id === 'sys-role-foreign')!, nextRegistry)
      expect(forMatch.matchedWorkflowIds).toContain('new-foreign-tool')
      expect(forMatch.matchedWorkflowIds).not.toContain('new-domestic-tool')

      const finMatch = resolveTemplateMatch(builtins.find(t => t.id === 'sys-role-finance')!, nextRegistry)
      expect(finMatch.matchedWorkflowIds).toContain('new-finance-tool')

      const qihuMatch = resolveTemplateMatch(builtins.find(t => t.id === 'sys-customer-qihu360')!, nextRegistry)
      expect(qihuMatch.matchedWorkflowIds).toContain('new-360-tool')
    })

    it('auto-generates deterministic customer templates for registered customers and skips empty customers', () => {
      const customCustomerWf = makeSyntheticRecord('huawei-sync', {
        customerIds: ['huawei'],
        customerNames: ['华为'],
        roleIds: ['customer-specialist'],
        applicableRoles: ['客户专案人员'],
      })
      const nextRegistry = makeRegistryFromRecords([...realRegistry.workflows, customCustomerWf])
      const customerTpls = buildAllCustomerTemplates(nextRegistry)

      expect(customerTpls.some(t => t.id === 'sys-customer-qihu360')).toBe(true)
      expect(customerTpls.some(t => t.id === 'sys-customer-geely')).toBe(true)
      expect(customerTpls.some(t => t.id === 'sys-customer-midea')).toBe(true)
      expect(customerTpls.some(t => t.id === 'sys-customer-huawei')).toBe(true)
      expect(buildCustomerTemplate('nonexistent-customer', nextRegistry)).toBeNull()
    })

    it('enforces lifecycle > exclude > include > rules precedence and empty rule safety', () => {
      const disabledWf = makeSyntheticRecord('disabled-domestic', {
        roleIds: ['domestic-process'],
        applicableRoles: ['国内流程专员'],
        recommendation: {
          priority: 100,
          recommendedRoleIds: ['domestic-process'],
          recommendedCustomerIds: [],
          defaultPinForRoleIds: ['domestic-process'],
          defaultPinForCustomerIds: [],
          defaultVisible: true,
          lifecycle: 'disabled',
        },
      })
      const reg = makeRegistryFromRecords([...realRegistry.workflows, disabledWf])

      const emptyRuleTpl: WorkspaceTemplate = {
        id: 'tpl-empty-rules',
        name: '空规则模板',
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
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
        layout: defaultTemplateLayout(),
        rules: defaultDynamicRules(),
      }
      const emptyRes = resolveTemplateMatch(emptyRuleTpl, reg)
      expect(emptyRes.matchedWorkflowIds).toEqual([])

      const matchAllTpl: WorkspaceTemplate = {
        ...emptyRuleTpl,
        id: 'tpl-match-all',
        rules: {
          ...defaultDynamicRules(),
          matchAll: true,
          includeWorkflowIds: ['disabled-domestic'],
          excludeWorkflowIds: ['hague'],
        },
      }
      const allRes = resolveTemplateMatch(matchAllTpl, reg)
      expect(allRes.matchedWorkflowIds).not.toContain('disabled-domestic')
      expect(allRes.unavailableWorkflowIds).toContain('disabled-domestic')
      expect(allRes.matchReasons['disabled-domestic'].excludedBy).toBe('lifecycle:disabled')
      expect(allRes.matchedWorkflowIds).not.toContain('hague')
      expect(allRes.matchReasons['hague'].excludedBy).toBe('rule:excludeWorkflowIds')
    })

    it('keeps custom workflows without role metadata out of system role templates', () => {
      const customFlow: WorkflowDefinition = {
        id: 'custom-unassigned',
        label: '自定义未分配',
        summary: '测试自定义工作流',
        system: false,
        steps: [],
      }
      const reg = buildWorkflowRegistry([...defaultWorkflowCatalog().workflows, customFlow])
      const domestic = buildBuiltinTemplates(reg).find(t => t.id === 'sys-role-domestic')!
      const res = resolveTemplateMatch(domestic, reg)
      expect(res.matchedWorkflowIds).not.toContain('custom-unassigned')
    })
  })

  describe('B. User Overrides & 3-State Protection', () => {
    it('preserves manual pins, manual unpins, hidden workflows/categories, favorites, and existing order across template updates', () => {
      const domesticTpl = buildBuiltinTemplates(realRegistry).find(t => t.id === 'sys-role-domestic')!
      const matchV1 = resolveTemplateMatch(domesticTpl, realRegistry)
      const baselineV1 = baselineFromMatch(domesticTpl, matchV1, realRegistry, '2026-12-08T00:00:00.000Z')

      const defaultPin0 = matchV1.resolvedLayout.pinnedWorkflowIds[0]
      const overrides = {
        ...defaultWorkspaceOverrides(),
        pinnedAdditions: ['hague'],
        pinnedRemovals: [defaultPin0],
        hiddenWorkflowIds: ['mismatchCheck'],
        hiddenCategoryIds: ['data-analytics'],
        favoriteWorkflowIds: ['feeReduce', 'file-manage'],
        favoriteOrder: ['file-manage', 'feeReduce'],
        categoryOrder: ['patent-application', 'official-transfer'],
        workflowOrderByCategory: {
          'official-sync': ['lawArticleRemarks'],
        },
      }

      // Upgrade registry with a new domestic workflow in official-sync
      const newDomestic = makeSyntheticRecord('domestic-new-2027', {
        categoryId: 'official-sync',
        roleIds: ['domestic-process'],
        applicableRoles: ['国内流程专员'],
      })
      const upgradedRegistry = makeRegistryFromRecords([...realRegistry.workflows, newDomestic])
      const upgradedTpl = buildBuiltinTemplates(upgradedRegistry).find(t => t.id === 'sys-role-domestic')!

      const binding: WorkspaceTemplateBinding = {
        templateId: upgradedTpl.id,
        updateMode: 'follow',
        appliedTemplateVersion: domesticTpl.version,
        appliedTemplateFingerprint: domesticTpl.rulesFingerprint ?? computeTemplateRulesFingerprint(domesticTpl),
        lastSeenRegistryFingerprint: null,
        boundAt: '2026-12-08T00:00:00.000Z',
      }

      const resolved = resolveWorkspace({
        registry: upgradedRegistry,
        template: upgradedTpl,
        binding,
        overrides,
        previousBaseline: baselineV1,
      })

      // Manual pin preserved, manual unpin NEVER re-pinned
      expect(resolved.effectivePinnedWorkflowIds).toContain('hague')
      expect(resolved.effectivePinnedWorkflowIds).not.toContain(defaultPin0)
      // Hidden workflow & category preserved
      expect(resolved.effectiveLayout.hiddenWorkflowIds).toContain('mismatchCheck')
      expect(resolved.effectiveLayout.hiddenCategoryIds).toContain('data-analytics')
      expect(resolved.effectiveCategories).not.toContain('data-analytics')
      // Favorites & order preserved
      expect(resolved.effectiveLayout.favoriteOrder).toEqual(['file-manage', 'feeReduce'])
      // Existing category order preserved at front
      expect(resolved.effectiveLayout.categoryOrder.slice(0, 2)).toEqual(['patent-application', 'official-transfer'])
      // New workflow added to official-sync after user's custom order
      expect(resolved.effectiveLayout.workflowOrderByCategory['official-sync'][0]).toBe('lawArticleRemarks')
      expect(resolved.effectiveLayout.workflowOrderByCategory['official-sync']).toContain('domestic-new-2027')
      expect(resolved.newWorkflowIds).toEqual(['domestic-new-2027'])

      // Single field reset only resets that field
      const resetPins = resetOverrideField(overrides, 'pins')
      expect(resetPins.pinnedAdditions).toEqual([])
      expect(resetPins.pinnedRemovals).toEqual([])
      expect(resetPins.hiddenWorkflowIds).toEqual(['mismatchCheck'])

      const cleared = clearPersonalLayoutKeepBinding()
      expect(cleared.pinnedAdditions).toEqual([])
      expect(cleared.hiddenWorkflowIds).toEqual([])
    })

    it('handles workflow category migration without duplicating across categories', () => {
      const movedRecord = {
        ...realRegistry.get('lawArticleRemarks')!,
        metadata: {
          ...realRegistry.get('lawArticleRemarks')!.metadata,
          categoryId: 'quality-inspection',
        },
      }
      const nextRegistry = makeRegistryFromRecords(
        realRegistry.workflows.map(w => (w.metadata.id === 'lawArticleRemarks' ? movedRecord : w))
      )
      const tpl = buildBuiltinTemplates(nextRegistry).find(t => t.id === 'sys-role-domestic')!
      const overrides = {
        ...defaultWorkspaceOverrides(),
        workflowOrderByCategory: {
          'official-sync': ['lawArticleRemarks', 'pctNotice'],
        },
      }

      const resolved = resolveWorkspace({
        registry: nextRegistry,
        template: tpl,
        binding: { ...defaultTemplateBinding(), templateId: tpl.id, updateMode: 'follow' },
        overrides,
      })

      expect(resolved.effectiveLayout.workflowOrderByCategory['official-sync']).not.toContain('lawArticleRemarks')
      expect(resolved.effectiveLayout.workflowOrderByCategory['quality-inspection']).toContain('lawArticleRemarks')
    })
  })

  describe('C. Update Policies (follow, manual, frozen, rollback)', () => {
    it('supports manual confirmation, frozen snapshot, missing template retention, and rollback', () => {
      const tplV1 = buildBuiltinTemplates(realRegistry).find(t => t.id === 'sys-role-domestic')!
      const matchV1 = resolveTemplateMatch(tplV1, realRegistry)
      const baselineV1 = baselineFromMatch(tplV1, matchV1, realRegistry, '2026-12-08T00:00:00.000Z')

      const newDomestic = makeSyntheticRecord('domestic-manual-test', {
        categoryId: 'official-sync',
        roleIds: ['domestic-process'],
        applicableRoles: ['国内流程专员'],
      })
      const regV2 = makeRegistryFromRecords([...realRegistry.workflows, newDomestic])
      const tplV2 = buildBuiltinTemplates(regV2).find(t => t.id === 'sys-role-domestic')!

      // Manual mode: detects pending update & diff, but keeps baseline until accepted
      const manualResolved = resolveWorkspace({
        registry: regV2,
        template: tplV2,
        binding: {
          templateId: tplV2.id,
          updateMode: 'manual',
          appliedTemplateVersion: tplV1.version,
          appliedTemplateFingerprint: tplV1.rulesFingerprint ?? '',
          lastSeenRegistryFingerprint: baselineV1.registryFingerprint,
          boundAt: '2026-12-08T00:00:00.000Z',
        },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: baselineV1,
      })
      expect(manualResolved.hasPendingUpdate).toBe(true)
      expect(manualResolved.diff.addedWorkflowIds).toEqual(['domestic-manual-test'])
      expect(manualResolved.diff.manualActionRequired).toBe(true)

      // Frozen mode: no pending update, no diff
      const frozenResolved = resolveWorkspace({
        registry: regV2,
        template: tplV2,
        binding: {
          templateId: tplV2.id,
          updateMode: 'frozen',
          appliedTemplateVersion: tplV1.version,
          appliedTemplateFingerprint: tplV1.rulesFingerprint ?? '',
          lastSeenRegistryFingerprint: baselineV1.registryFingerprint,
          boundAt: '2026-12-08T00:00:00.000Z',
        },
        overrides: defaultWorkspaceOverrides(),
        previousBaseline: baselineV1,
      })
      expect(frozenResolved.hasPendingUpdate).toBe(false)
      expect(frozenResolved.diff.hasChanges).toBe(false)

      // Missing template: safe retention of user overrides
      const missingResolved = resolveWorkspace({
        registry: regV2,
        template: null,
        binding: {
          templateId: 'deleted-custom-tpl',
          updateMode: 'follow',
          appliedTemplateVersion: 1,
          appliedTemplateFingerprint: null,
          lastSeenRegistryFingerprint: null,
          boundAt: '2026-12-08T00:00:00.000Z',
        },
        overrides: { ...defaultWorkspaceOverrides(), pinnedAdditions: ['hague'] },
        previousBaseline: baselineV1,
      })
      expect(missingResolved.status).toBe('missing-template')
      expect(missingResolved.effectivePinnedWorkflowIds).toContain('hague')

      // Rollback snapshot preserves exact prior binding/baseline/overrides
      const snap = createRollbackSnapshot(
        { ...defaultTemplateBinding(), templateId: tplV1.id, updateMode: 'follow' },
        baselineV1,
        { ...defaultWorkspaceOverrides(), pinnedAdditions: ['hague'] },
        '2026-12-08T00:00:00.000Z'
      )
      expect(snap.binding.templateId).toBe(tplV1.id)
      expect(snap.overrides.pinnedAdditions).toEqual(['hague'])
    })
  })

  describe('F & G. Real Registry Regression & Performance Stress (100/500/1000 workflows)', () => {
    it('covers all key real workflows in current registry', () => {
      const expectedIds = [
        'lawArticleRemarks',
        'agentQuota',
        'geelyProposal',
        'qihu360Workspace',
        'mideaOaFeedback',
        'hague',
        'billing',
        'pctNotice',
      ]
      for (const id of expectedIds) {
        expect(realRegistry.get(id)).toBeDefined()
      }
    })

    it.each([100, 500, 1000])('resolves %i synthetic workflows deterministically and fast without duplicates', count => {
      const synthetic: WorkflowRecord[] = []
      for (let i = 0; i < count; i++) {
        synthetic.push(
          makeSyntheticRecord(`perf-wf-${i}`, {
            categoryId: WORKFLOW_CATEGORIES[i % (WORKFLOW_CATEGORIES.length - 1)].id,
            roleIds: i % 2 === 0 ? ['domestic-process'] : ['international-process'],
            applicableRoles: i % 2 === 0 ? ['国内流程专员'] : ['涉外流程专员'],
            defaultOrder: i,
          })
        )
      }
      const perfRegistry = makeRegistryFromRecords(synthetic)
      const domestic = buildBuiltinTemplates(perfRegistry).find(t => t.id === 'sys-role-domestic')!

      const start = performance.now()
      const res1 = resolveWorkspace({
        registry: perfRegistry,
        template: domestic,
        binding: { ...defaultTemplateBinding(), templateId: domestic.id, updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
      })
      const elapsed = performance.now() - start

      const res2 = resolveWorkspace({
        registry: perfRegistry,
        template: domestic,
        binding: { ...defaultTemplateBinding(), templateId: domestic.id, updateMode: 'follow' },
        overrides: defaultWorkspaceOverrides(),
      })

      expect(res1.templateMatchedWorkflowIds.length).toBe(count / 2)
      expect(new Set(res1.effectiveLayout.flatWorkflowOrder).size).toBe(count)
      expect(res1.effectiveLayout.flatWorkflowOrder).toEqual(res2.effectiveLayout.flatWorkflowOrder)
      expect(elapsed).toBeLessThan(200)
    })
  })
})
